import { createHash } from 'node:crypto';
import { readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatLocalDiagnostic } from '../local/configuration/diagnostics';
import type { AuthorAnalysis } from '../local/source/authoring';
import { localQuickFixForDiagnostic } from '../local/source/author-fixes';
import type {
  Diagnostic,
  LocalCompileOptions,
  LocalDocument,
  LocalLocale,
  LocalNode,
  LocalScalar,
  LocalValue,
} from '../local/types';
import { createLocalConfig, getDefaultLocalConfig } from '../assemblies/default-config';
import { minimalPreset } from '../presets/minimal';
import { buildLocalProjectHost } from '../build/project-host';
import {
  LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2,
  type AnyLocalDocumentExpressionContract,
} from '../sdk/document-expressions';
import type { LocalConfig } from '../sdk/types';
import type {
  LocalAgentAssetCheck,
  LocalAgentDiagnostic,
  LocalAgentPreset,
  LocalAgentProjectOptions,
  LocalDocumentExpressionsInput,
  SerializedLocalScalar,
  SerializedLocalValue,
} from './types';

const MAX_CONTRACT_BYTES = 64 * 1024;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 24 * 1024 * 1024;
const MAX_ASSETS = 64;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const URL_SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i;

const PRESET_VALUES = new Set<LocalAgentPreset>(['default', 'minimal', 'none']);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mergeProjectOptions(
  defaults: LocalAgentProjectOptions | undefined,
  input: LocalAgentProjectOptions | undefined,
): LocalAgentProjectOptions {
  return {
    ...(defaults ?? {}),
    ...(input ?? {}),
  };
}

export async function readSourceInput(
  input: { readonly source?: string; readonly filePath?: string },
  label = 'document',
): Promise<{ readonly source: string; readonly resolvedPath?: string }> {
  if (input.source !== undefined && input.filePath !== undefined) {
    throw new TypeError(`Provide either "source" or "filePath" for ${label}, not both.`);
  }
  if (input.source !== undefined) {
    if (typeof input.source !== 'string') {
      throw new TypeError(`"source" for ${label} must be a string.`);
    }
    return { source: input.source };
  }
  if (input.filePath !== undefined) {
    if (typeof input.filePath !== 'string' || input.filePath.trim() === '') {
      throw new TypeError(`"filePath" for ${label} must be a non-empty string.`);
    }
    const resolvedPath = path.resolve(input.filePath);
    const source = await readFile(resolvedPath, 'utf8');
    return { source, resolvedPath };
  }
  throw new TypeError(`Either "source" or "filePath" is required for ${label}.`);
}

async function readContractInput(
  contractInput: LocalDocumentExpressionsInput,
): Promise<{ documentExpressions?: AnyLocalDocumentExpressionContract; documentExpressionsV2?: AnyLocalDocumentExpressionContract }> {
  let raw: unknown = contractInput;
  if (typeof contractInput === 'string') {
    const resolved = path.resolve(contractInput);
    const info = await stat(resolved);
    if (!info.isFile()) throw new TypeError(`Document expression contract is not a file: "${resolved}".`);
    if (info.size > MAX_CONTRACT_BYTES) {
      throw new RangeError(`Document expression contract exceeds ${MAX_CONTRACT_BYTES} bytes.`);
    }
    const text = await readFile(resolved, 'utf8');
    raw = JSON.parse(text);
  }
  if (!isPlainObject(raw)) {
    throw new TypeError('Document expression contract must be a JSON object or file path.');
  }
  return raw.protocol === LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2
    ? { documentExpressionsV2: raw as unknown as AnyLocalDocumentExpressionContract as never }
    : { documentExpressions: raw as unknown as AnyLocalDocumentExpressionContract as never };
}

export interface ResolvedProjectCompileContext {
  readonly compileOptions: LocalCompileOptions;
  readonly config: LocalConfig;
  readonly preset?: LocalAgentPreset;
  readonly locale: LocalLocale;
  readonly theme?: string;
}

export function validateProjectFlags(options: LocalAgentProjectOptions): void {
  if (options.preset !== undefined && !PRESET_VALUES.has(options.preset)) {
    throw new TypeError(`Invalid preset "${String(options.preset)}". Use default, minimal, or none.`);
  }
  if (!options.projectRoot && (options.themeDir || options.pluginDir || options.extensions)) {
    throw new TypeError('themeDir, pluginDir, and extensions require projectRoot.');
  }
  if (options.extensions && (options.themeDir || options.pluginDir || options.preset !== undefined)) {
    throw new TypeError('extensions cannot be combined with themeDir, pluginDir, or preset.');
  }
  if (options.locale !== undefined && options.locale !== 'en' && options.locale !== 'zh') {
    throw new TypeError(`Invalid locale "${String(options.locale)}". Use en or zh.`);
  }
}

export async function resolveCompileContext(
  defaults: LocalAgentProjectOptions | undefined,
  input: LocalAgentProjectOptions | undefined,
): Promise<ResolvedProjectCompileContext> {
  const merged = mergeProjectOptions(defaults, input);
  validateProjectFlags(merged);
  const locale: LocalLocale = merged.locale === 'zh' ? 'zh' : 'en';

  let compileOptions: LocalCompileOptions = merged.compileOptions ? { ...merged.compileOptions } : {};
  let config: LocalConfig | undefined = compileOptions.config;
  let preset: LocalAgentPreset | undefined = merged.preset;

  if (merged.projectRoot) {
    const projectRoot = path.resolve(merged.projectRoot);
    const info = await stat(projectRoot).catch(() => null);
    if (!info?.isDirectory()) {
      throw new Error(`Project root directory does not exist: "${projectRoot}".`);
    }
    const base = { projectRoot, includeWebviewBundle: false, includeStandaloneBundle: false };
    const buildOptions = merged.extensions
      ? { ...base, extensions: merged.extensions }
      : {
          ...base,
          ...(merged.themeDir ? { themeDir: merged.themeDir } : {}),
          ...(merged.pluginDir ? { pluginDir: merged.pluginDir } : {}),
          defaultPreset: merged.preset === 'minimal' ? 'minimal' as const : merged.preset !== 'none',
        };
    const project = await buildLocalProjectHost(buildOptions);
    compileOptions = {
      ...compileOptions,
      ...(project.host.compileOptions ?? { config: project.host.config }),
    };
    config = compileOptions.config ?? project.host.config;
    preset = undefined;
  } else if (!config) {
    if (merged.preset === 'minimal') {
      config = createLocalConfig({ presets: [minimalPreset] });
      compileOptions = { ...compileOptions, config };
      preset = 'minimal';
    } else if (merged.preset === 'none') {
      config = createLocalConfig({ presets: [] });
      compileOptions = { ...compileOptions, config };
      preset = 'none';
    } else {
      config = getDefaultLocalConfig();
      preset = 'default';
    }
  }

  if (merged.documentExpressions !== undefined) {
    const slot = await readContractInput(merged.documentExpressions);
    compileOptions = {
      ...compileOptions,
      ...(slot.documentExpressions ? { documentExpressions: slot.documentExpressions as never } : {}),
      ...(slot.documentExpressionsV2 ? { documentExpressionsV2: slot.documentExpressionsV2 as never } : {}),
    };
  }

  return {
    compileOptions,
    config,
    ...(preset !== undefined ? { preset } : {}),
    locale,
    ...(merged.theme !== undefined ? { theme: merged.theme } : {}),
  };
}

function serializeScalar(value: LocalScalar): SerializedLocalScalar {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  return String(value);
}

/** Serialize any LocalValue deterministically into JSON-safe structured output. */
export function serializeLocalValue(value: LocalValue): SerializedLocalValue {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'number' ? (Number.isFinite(item) ? item : 0) : item)) as string[] | number[];
  }
  if (value && typeof value === 'object') {
    if (value.kind === 'table') {
      return {
        kind: 'table',
        columns: value.fields.map((field) => ({ name: field.name, type: field.type })),
        rows: value.rows.map((row) => row.map(serializeScalar)),
      };
    }
    if (value.kind === 'record') {
      return {
        kind: 'record',
        fields: value.fields.map((field, index) => ({
          name: field.name,
          type: field.type,
          value: serializeScalar(value.values[index] ?? null),
        })),
      };
    }
  }
  return serializeScalar(value as LocalScalar);
}

export function serializeValueRecord(
  record: Readonly<Record<string, LocalValue>>,
): Record<string, SerializedLocalValue> {
  const out: Record<string, SerializedLocalValue> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = serializeLocalValue(record[key]);
  }
  return out;
}

export function formatAgentDiagnostics(
  source: string,
  diagnostics: readonly Diagnostic[],
  locale: LocalLocale,
  analysis?: AuthorAnalysis,
): LocalAgentDiagnostic[] {
  return diagnostics.map((diagnostic) => {
    const quickFix = analysis ? localQuickFixForDiagnostic(source, analysis, diagnostic) : undefined;
    return {
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: formatLocalDiagnostic(diagnostic, locale),
      range: { start: diagnostic.range.start, end: diagnostic.range.end },
      line: diagnostic.line,
      column: diagnostic.column,
      ...(diagnostic.relatedRanges?.length
        ? {
            relatedRanges: diagnostic.relatedRanges.map((related) => ({
              role: related.role,
              range: { start: related.range.start, end: related.range.end },
            })),
          }
        : {}),
      ...(quickFix ? { quickFix } : {}),
    };
  });
}

function hasAscii(bytes: Uint8Array, start: number, text: string): boolean {
  if (bytes.length < start + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[start + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 3) return null;
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP')) return 'image/webp';
  return null;
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function collectImageNodes(nodes: readonly LocalNode[]): LocalNode[] {
  const images: LocalNode[] = [];
  const walk = (list: readonly LocalNode[] | undefined) => {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      if (node?.type === 'image') images.push(node);
      if (Array.isArray(node?.children)) walk(node.children);
    }
  };
  walk(nodes);
  return images;
}

function classifyAssetUrl(rawUrl: unknown): { ok: true; url: string; path: string } | { ok: false; reason: string } {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!url) return { ok: false, reason: 'The image URL is empty or missing.' };
  if (CONTROL_CHARS.test(url)) return { ok: false, reason: 'The image URL contains control characters.' };
  if (url.includes('\\')) return { ok: false, reason: 'Backslash paths are not allowed.' };
  if (url.startsWith('//')) return { ok: false, reason: 'Protocol-relative image URLs are not allowed.' };
  if (WINDOWS_DRIVE_PATH.test(url) || url.startsWith('/')) return { ok: false, reason: 'Absolute image paths are not allowed.' };
  const scheme = URL_SCHEME.exec(url);
  if (scheme) return { ok: false, reason: `Unsupported URL scheme "${scheme[1].toLowerCase()}:".` };
  const rawPath = url.split(/[?#]/, 1)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, reason: 'Malformed percent-encoding in image URL.' };
  }
  if (!decoded || CONTROL_CHARS.test(decoded) || decoded.includes('\\')
    || decoded.startsWith('/') || WINDOWS_DRIVE_PATH.test(decoded) || URL_SCHEME.test(decoded)) {
    return { ok: false, reason: 'Decoded image path is invalid or absolute.' };
  }
  return { ok: true, url, path: decoded };
}

/** Validate relative local raster images referenced by a document without base64-encoding. */
export async function checkRelativeImages(
  document: LocalDocument,
  documentFilePath: string,
  assetRoot?: string,
): Promise<{ readonly checks: readonly LocalAgentAssetCheck[]; readonly diagnostics: readonly LocalAgentDiagnostic[] }> {
  const docDir = path.dirname(path.resolve(documentFilePath));
  const docRealRoot = await realpath(docDir);
  const roots: { base: string; root: string }[] = [{ base: docDir, root: docRealRoot }];
  if (assetRoot !== undefined) {
    const abs = path.resolve(assetRoot);
    const info = await stat(abs).catch(() => null);
    if (!info?.isDirectory()) {
      return {
        checks: [],
        diagnostics: [{
          code: 'local.asset.root',
          severity: 'error',
          message: `Asset root does not exist or is not a directory: "${abs}".`,
          range: { start: 0, end: 0 },
          line: 1,
          column: 1,
        }],
      };
    }
    roots.push({ base: abs, root: await realpath(abs) });
  }

  const seen = new Set<string>();
  const hashes = new Set<string>();
  const checks: LocalAgentAssetCheck[] = [];
  const diagnostics: LocalAgentDiagnostic[] = [];
  let totalBytes = 0;

  for (const node of collectImageNodes(document.nodes)) {
    if (node.inlineImageRange) continue;
    const classified = classifyAssetUrl(node.url);
    if (!classified.ok) {
      checks.push({ url: String(node.url ?? ''), ok: false, reason: classified.reason });
      diagnostics.push({
        code: 'local.asset.policy',
        severity: 'error',
        message: classified.reason,
        range: { start: node.range.start, end: node.range.end },
        line: 1,
        column: 1,
      });
      continue;
    }
    if (seen.has(classified.url)) continue;
    seen.add(classified.url);

    let matched: { realPath: string; size: number } | undefined;
    let sawOutside = false;
    let sawDirectory = false;
    for (const rootEntry of roots) {
      const real = await realpath(path.resolve(rootEntry.base, classified.path)).catch(() => null);
      if (!real) continue;
      if (!isPathInside(rootEntry.root, real)) { sawOutside = true; continue; }
      const info = await stat(real).catch(() => null);
      if (!info) continue;
      if (!info.isFile()) { sawDirectory = true; continue; }
      matched = { realPath: real, size: info.size };
      break;
    }
    if (!matched) {
      const reason = sawDirectory
        ? 'The resolved image path is a directory.'
        : sawOutside
          ? 'The resolved image path escapes the allowed root.'
          : 'The image file was not found relative to the document.';
      checks.push({ url: classified.url, ok: false, reason });
      diagnostics.push({
        code: 'local.asset.missing',
        severity: 'error',
        message: `Image "${classified.url}": ${reason}`,
        range: { start: node.range.start, end: node.range.end },
        line: 1,
        column: 1,
      });
      continue;
    }
    if (matched.size > MAX_ASSET_BYTES) {
      const reason = `Image exceeds the ${MAX_ASSET_BYTES}-byte per-image limit.`;
      checks.push({ url: classified.url, ok: false, bytes: matched.size, reason });
      diagnostics.push({
        code: 'local.asset.size',
        severity: 'error',
        message: `Image "${classified.url}": ${reason}`,
        range: { start: node.range.start, end: node.range.end },
        line: 1,
        column: 1,
      });
      continue;
    }
    const bytes = await readFile(matched.realPath);
    const mime = detectImageMime(bytes);
    if (!mime) {
      const reason = 'File is not a supported raster image (PNG, JPEG, GIF, or WebP).';
      checks.push({ url: classified.url, ok: false, bytes: bytes.length, reason });
      diagnostics.push({
        code: 'local.asset.format',
        severity: 'error',
        message: `Image "${classified.url}": ${reason}`,
        range: { start: node.range.start, end: node.range.end },
        line: 1,
        column: 1,
      });
      continue;
    }
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!hashes.has(hash)) {
      if (hashes.size >= MAX_ASSETS) {
        const reason = `Document references more than ${MAX_ASSETS} distinct image assets.`;
        checks.push({ url: classified.url, ok: false, mime, bytes: bytes.length, reason });
        diagnostics.push({
          code: 'local.asset.count',
          severity: 'error',
          message: reason,
          range: { start: node.range.start, end: node.range.end },
          line: 1,
          column: 1,
        });
        continue;
      }
      if (totalBytes + bytes.length > MAX_TOTAL_ASSET_BYTES) {
        const reason = `Referenced images exceed the ${MAX_TOTAL_ASSET_BYTES}-byte total limit.`;
        checks.push({ url: classified.url, ok: false, mime, bytes: bytes.length, reason });
        diagnostics.push({
          code: 'local.asset.total-size',
          severity: 'error',
          message: reason,
          range: { start: node.range.start, end: node.range.end },
          line: 1,
          column: 1,
        });
        continue;
      }
      hashes.add(hash);
      totalBytes += bytes.length;
    }
    checks.push({ url: classified.url, ok: true, mime, bytes: bytes.length });
  }
  return { checks, diagnostics };
}

export async function atomicWriteTextFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export function cloneJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
