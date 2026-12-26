import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { escapeControlChars } from './document.mjs';
import { CliError, EXIT, errorCode, fsFailure } from './errors.mjs';

export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_ASSET_BYTES = 24 * 1024 * 1024;
export const MAX_ASSETS = 64;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const URL_SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i;
const DATA_IMAGE_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,/i;

/** Keep rejected URLs printable and bounded in diagnostics. */
export function displayAssetUrl(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const end = text.length > 200 ? (/[\uD800-\uDBFF]/.test(text[196]) ? 196 : 197) : text.length;
  return escapeControlChars(text.length > 200 ? `${text.slice(0, end)}...` : text);
}

const assetFailure = (url, detail) => new CliError(
  `Image "${displayAssetUrl(url)}": ${detail} Use --assets omit to export without images, `
  + 'or place the file next to the document (or under --asset-root) and reference it with a relative URL.',
  EXIT.ASSET,
);

/** Validate an image URL before touching the filesystem. */
export function classifyAssetUrl(rawUrl) {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const fail = (reason, message) => ({ ok: false, reason, message });
  if (!url) return fail('empty', 'The image URL is empty or missing.');
  if (CONTROL_CHARACTERS.test(url)) return fail('control', 'The image URL contains NUL or control characters.');
  if (url.includes('\\')) return fail('backslash', 'Backslash paths are not allowed; use a relative URL with "/" separators.');
  if (url.startsWith('//')) return fail('protocol-relative', 'Protocol-relative image URLs are not allowed.');
  if (WINDOWS_DRIVE_PATH.test(url)) return fail('absolute', 'Absolute image paths are not allowed.');
  const scheme = URL_SCHEME.exec(url);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    return name === 'http' || name === 'https'
      ? fail('remote', 'Remote images are never fetched; download the image and use a relative path.')
      : fail('scheme', `The "${name}:" URL scheme is not supported; only relative file assets are allowed.`);
  }
  if (url.startsWith('/')) return fail('absolute', 'Absolute image paths are not allowed.');

  const rawPath = url.split(/[?#]/, 1)[0];
  if (!rawPath) return fail('empty', 'The image URL does not contain a file path.');
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return fail('encoding', 'The image URL contains malformed percent-encoding.');
  }
  if (!decoded) return fail('empty', 'The image URL does not contain a file path.');
  if (CONTROL_CHARACTERS.test(decoded)) return fail('control', 'The decoded image path contains NUL or control characters.');
  if (decoded.includes('\\')) return fail('backslash', 'The decoded image path contains a backslash.');
  if (decoded.startsWith('/') || WINDOWS_DRIVE_PATH.test(decoded) || URL_SCHEME.test(decoded)) {
    return fail('absolute', 'The decoded image path is absolute or uses a URL scheme.');
  }
  return { ok: true, url, path: decoded };
}

function hasAscii(bytes, start, text) {
  if (bytes.length < start + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[start + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Identify a supported raster image by magic bytes, ignoring extensions. */
export function detectImageMime(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP')) return 'image/webp';
  return null;
}

/** Used only to explain why an unrecognized file was rejected. */
export function looksLikeSvg(bytes) {
  if (!bytes?.length) return false;
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096)))
    .toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return head.includes('<svg');
}

/** Collect image nodes in document order, including nested blocks. */
export function collectImageNodes(nodes) {
  const images = [];
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      if (node?.type === 'image') images.push(node);
      if (Array.isArray(node?.children)) walk(node.children);
    }
  };
  walk(nodes);
  return images;
}

export function isPathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function locateAsset(relativePath, roots) {
  let sawOutside = false;
  let sawDirectory = false;
  let sawUnreadable = false;
  for (const entry of roots) {
    let real;
    try {
      real = await realpath(path.resolve(entry.base, relativePath));
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') sawUnreadable = true;
      continue;
    }
    if (!isPathInside(entry.root, real)) { sawOutside = true; continue; }
    const info = await stat(real).catch(() => null);
    if (!info) { sawUnreadable = true; continue; }
    if (!info.isFile()) { sawDirectory = true; continue; }
    return { ok: true, realPath: real, size: info.size };
  }
  if (sawDirectory) return { ok: false, message: 'The resolved path is a directory, not a file.' };
  if (sawOutside) return { ok: false, message: 'The resolved file is outside the allowed roots; path traversal and symlink escapes are not allowed.' };
  if (sawUnreadable) return { ok: false, message: 'The file could not be resolved or inspected.' };
  return { ok: false, message: 'The file was not found relative to the document or --asset-root.' };
}

/** Resolve, verify, and inline every image referenced by the compiled document. */
export async function collectInlineAssets({ document, inputPath, assetRoot }) {
  const documentDirectory = path.dirname(path.resolve(inputPath));
  const documentRoot = await realpath(documentDirectory).catch((error) => {
    throw fsFailure('Cannot resolve document directory', documentDirectory, error, EXIT.IO);
  });
  const roots = [{ base: documentDirectory, root: documentRoot }];

  if (assetRoot !== undefined) {
    const abs = path.resolve(assetRoot);
    const info = await stat(abs).catch((error) => { throw fsFailure('Asset root does not exist', abs, error, EXIT.IO); });
    if (!info.isDirectory()) throw new CliError(`Asset root is not a directory: "${abs}".`, EXIT.IO);
    const real = await realpath(abs).catch((error) => { throw fsFailure('Cannot resolve asset root', abs, error, EXIT.IO); });
    roots.push({ base: abs, root: real });
  }

  const byUrl = new Map();
  const contents = new Map();
  let totalBytes = 0;

  for (const node of collectImageNodes(document?.nodes)) {
    if (node.inlineImageRange) continue;
    const classified = classifyAssetUrl(node.url);
    if (!classified.ok) throw assetFailure(node.url, classified.message);
    const key = classified.url;
    if (byUrl.has(key)) continue;

    const located = await locateAsset(classified.path, roots);
    if (!located.ok) throw assetFailure(key, located.message);
    if (located.size > MAX_ASSET_BYTES) {
      throw assetFailure(key, `The file is ${located.size} bytes, larger than the 8 MiB (${MAX_ASSET_BYTES} byte) per-image limit.`);
    }
    const bytes = await readFile(located.realPath).catch(() => { throw assetFailure(key, 'The file exists but could not be read.'); });
    if (bytes.length > MAX_ASSET_BYTES) {
      throw assetFailure(key, `The file grew beyond the 8 MiB (${MAX_ASSET_BYTES} byte) per-image limit while it was read.`);
    }

    const hash = createHash('sha256').update(bytes).digest('hex');
    const existing = contents.get(hash);
    if (existing) { byUrl.set(key, existing); continue; }

    const mime = detectImageMime(bytes);
    if (!mime) {
      throw assetFailure(key, looksLikeSvg(bytes)
        ? 'SVG images are not supported; use PNG, JPEG, GIF or WebP.'
        : 'The file is not a supported raster image; use PNG, JPEG, GIF or WebP (identified from file contents, not the extension).');
    }
    if (contents.size >= MAX_ASSETS) throw assetFailure(key, `The document references more than ${MAX_ASSETS} distinct image assets.`);
    if (totalBytes + bytes.length > MAX_TOTAL_ASSET_BYTES) {
      throw assetFailure(key, `Inlined images would exceed the 24 MiB (${MAX_TOTAL_ASSET_BYTES} byte) total limit (${totalBytes} bytes already accepted, this file is ${bytes.length} bytes).`);
    }
    const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    contents.set(hash, dataUrl);
    totalBytes += bytes.length;
    byUrl.set(key, dataUrl);
  }
  return { byUrl, imageCount: byUrl.size, assetCount: contents.size, totalBytes };
}

/** Host URL policy for the React renderer allowing only verified inlined images. */
export function createAssetPolicy(byUrl) {
  const images = byUrl instanceof Map ? byUrl : new Map();
  return {
    urlPolicy: (url, kind) => kind === 'link'
      || (kind === 'image' && typeof url === 'string' && (DATA_IMAGE_URL.test(url) || images.has(url))),
    imageResolver: (url) => (typeof url !== 'string' ? null : DATA_IMAGE_URL.test(url) ? url : images.get(url) ?? null),
  };
}
