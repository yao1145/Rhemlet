import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Diagnostic } from '../local/types';
import { localCodeUnitPrefix } from '../local/source/source-context';
import type { LocalConfig } from '../sdk/types';
import type { LocalStyleResource, LocalThemePackage } from '../sdk/theme';
import { LOCAL_STYLE_LAYER_ORDER } from '../themes/contract';
import { buildDiagnostic, compareCodeUnits, isInside, isRecord, posixRelative } from './diagnostics';
import { sha256, sha256Bytes, utf8ByteLength } from './digest';

const STYLE_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const MAX_STYLE_ID_LENGTH = 256;
const REMOTE_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const DATA_URL = /^data:/i;
const MIB = 1024 * 1024;

/** Bound every resource read, inline expansion and output stylesheet. */
export interface LocalBuildBudgets {
  readonly maxResources: number;
  readonly maxCssBytes: number;
  readonly maxFileBytes: number;
  readonly maxInlinedBytes: number;
  readonly maxFiles: number;
  readonly maxImportDepth: number;
}

export const DEFAULT_LOCAL_BUILD_BUDGETS: LocalBuildBudgets = Object.freeze({
  maxResources: 128, maxCssBytes: 4 * MIB, maxFileBytes: 8 * MIB,
  maxInlinedBytes: 24 * MIB, maxFiles: 256, maxImportDepth: 16,
});

const ABSOLUTE_BUDGETS: LocalBuildBudgets = Object.freeze({
  maxResources: 512, maxCssBytes: 32 * MIB, maxFileBytes: 32 * MIB,
  maxInlinedBytes: 64 * MIB, maxFiles: 1024, maxImportDepth: 32,
});

export interface LocalStyleResourceInput { readonly id: string; readonly css?: string; readonly path?: string; readonly base?: string; }
export type LocalResourceOrigin = 'component' | 'resource' | 'theme';
export interface LocalBuildResource { readonly id: string; readonly css: string; readonly digest: string; readonly bytes: number; readonly origin: LocalResourceOrigin; }
export interface LocalBuildAsset { readonly path: string; readonly digest: string; readonly bytes: number; readonly mime: string; }
export interface CollectedLocalResources {
  readonly resources: readonly LocalBuildResource[];
  readonly assets: readonly LocalBuildAsset[];
  readonly css: string;
  readonly diagnostics: readonly Diagnostic[];
}
export interface ResourceCollectionInput {
  readonly config: LocalConfig;
  readonly declared: readonly LocalStyleResourceInput[];
  readonly themes?: readonly string[];
  readonly root: string;
  readonly allowlist: readonly string[];
  readonly budgets: LocalBuildBudgets;
}

type DiagDetails = Readonly<Record<string, string | number | boolean>>;
interface CssContext {
  readonly root: string;
  readonly allowlist: readonly string[];
  readonly budgets: LocalBuildBudgets;
  readonly diagnostics: Diagnostic[];
  readonly assets: Map<string, LocalBuildAsset>;
  readonly reportedBudgets: Set<string>;
  files: number;
  inlinedBytes: number;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.avif': 'image/avif', '.css': 'text/css', '.eot': 'application/vnd.ms-fontobject',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.otf': 'font/otf', '.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

const mimeFor = (file: string): string => {
  const dot = file.lastIndexOf('.');
  return dot < 0 ? 'application/octet-stream' : MIME_BY_EXTENSION[file.slice(dot).toLowerCase()] ?? 'application/octet-stream';
};

const pushDiag = (ctx: CssContext, code: string, message: string, details?: DiagDetails): null => {
  ctx.diagnostics.push(buildDiagnostic(code, message, details));
  return null;
};

const reportBudgetOnce = (ctx: CssContext, flag: string, message: string, details: DiagDetails): void => {
  if (ctx.reportedBudgets.has(flag)) return;
  ctx.reportedBudgets.add(flag);
  ctx.diagnostics.push(buildDiagnostic('local.build.resource-budget', message, details));
};

const isQuote = (ch: string | undefined) => ch === '"' || ch === "'";
const skipSpace = (css: string, i: number) => { while (i < css.length && /\s/.test(css[i])) i += 1; return i; };
const commentEnd = (css: string, start: number) => { const close = css.indexOf('*/', start + 2); return close < 0 ? -1 : close + 2; };

function findStringEnd(css: string, start: number): number {
  const quote = css[start];
  for (let i = start + 1; i < css.length; i += 1) {
    if (css[i] === '\\') i += 1;
    else if (css[i] === quote) return i + 1;
  }
  return -1;
}

function findBalancedEnd(css: string, start: number): number {
  let depth = 0;
  for (let i = start; i < css.length; i += 1) {
    const ch = css[i];
    if (isQuote(ch)) { const end = findStringEnd(css, i); if (end < 0) return -1; i = end - 1; }
    else if (ch === '/' && css[i + 1] === '*') { const end = commentEnd(css, i); if (end < 0) return -1; i = end - 1; }
    else if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/** Read host-supplied budget overrides; invalid entries fall back individually. */
export function readLocalBuildBudgets(value: unknown, diagnostics: Diagnostic[]): LocalBuildBudgets {
  if (value === undefined) return DEFAULT_LOCAL_BUILD_BUDGETS;
  if (!isRecord(value)) {
    diagnostics.push(buildDiagnostic('local.build.budget', 'budgets must be an object.'));
    return DEFAULT_LOCAL_BUILD_BUDGETS;
  }
  const read = (key: keyof LocalBuildBudgets, allowZero = false): number => {
    const candidate = value[key];
    if (candidate === undefined) return DEFAULT_LOCAL_BUILD_BUDGETS[key];
    const valid = typeof candidate === 'number' && Number.isSafeInteger(candidate) && (allowZero ? candidate >= 0 : candidate > 0);
    if (!valid || candidate > ABSOLUTE_BUDGETS[key]) {
      diagnostics.push(buildDiagnostic('local.build.budget', `budgets.${key} must be ${allowZero ? 'a nonnegative' : 'a positive'} integer at most ${ABSOLUTE_BUDGETS[key]}.`));
      return DEFAULT_LOCAL_BUILD_BUDGETS[key];
    }
    return candidate;
  };
  return Object.freeze({
    maxResources: read('maxResources'), maxCssBytes: read('maxCssBytes'), maxFileBytes: read('maxFileBytes'),
    maxInlinedBytes: read('maxInlinedBytes', true), maxFiles: read('maxFiles'), maxImportDepth: read('maxImportDepth', true),
  });
}

const canonicalResourceInput = (r: LocalStyleResourceInput) => JSON.stringify({ id: r.id, css: r.css, path: r.path, base: r.base });

/** Validate explicit { id, css | path } resource declarations. */
export function readLocalStyleResourceInputs(value: unknown, path: string, diagnostics: Diagnostic[]): LocalStyleResourceInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    diagnostics.push(buildDiagnostic('local.build.resource-invalid', `${path} must be an array of { id, css | path } resources.`));
    return [];
  }
  const byId = new Map<string, LocalStyleResourceInput>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index], lead = `${path}[${index}]`;
    const fail = (code: string, message: string) => { diagnostics.push(buildDiagnostic(code, message)); };
    if (!isRecord(entry)) { fail('local.build.resource-invalid', `${lead} must be an object.`); continue; }
    const { id, css, path: filePath, base } = entry;
    if (typeof id !== 'string' || !id || id.length > MAX_STYLE_ID_LENGTH || !STYLE_ID.test(id)) {
      fail('local.build.resource-invalid', `${lead}.id must be a bounded style-resource id.`); continue;
    }
    const hasCss = css !== undefined;
    if (hasCss === (filePath !== undefined)) { fail('local.build.resource-invalid', `${lead} must declare exactly one of "css" or "path".`); continue; }
    if (hasCss && typeof css !== 'string') { fail('local.build.resource-invalid', `${lead}.css must be a string.`); continue; }
    if (!hasCss && (typeof filePath !== 'string' || !filePath)) { fail('local.build.resource-invalid', `${lead}.path must be a non-empty string.`); continue; }
    if (base !== undefined && (typeof base !== 'string' || !base)) { fail('local.build.resource-invalid', `${lead}.base must be a non-empty root-relative directory.`); continue; }
    const resource: LocalStyleResourceInput = Object.freeze({
      id, ...(hasCss ? { css: css as string } : { path: filePath as string }), ...(base !== undefined && { base: base as string }),
    });
    const previous = byId.get(id);
    if (previous) {
      if (canonicalResourceInput(previous) !== canonicalResourceInput(resource)) {
        fail('local.build.resource-conflict', `Resource "${id}" is declared more than once with different contents.`);
      }
      continue;
    }
    byId.set(id, resource);
  }
  return [...byId.values()];
}

function recordAsset(ctx: CssContext, file: string, bytes: Uint8Array, mime: string): void {
  const path = posixRelative(ctx.root, file);
  if (!ctx.assets.has(path)) ctx.assets.set(path, Object.freeze({ path, digest: sha256Bytes(bytes), bytes: bytes.byteLength, mime }));
}

async function resolveAllowedPath(candidate: string, ctx: CssContext, label: string, kind: 'file' | 'directory'): Promise<string | null> {
  if (!isInside(ctx.root, candidate)) return pushDiag(ctx, 'local.build.resource-traversal', `${label} resolves outside the declared root.`);
  let real: string;
  try { real = await realpath(candidate); } catch { return pushDiag(ctx, 'local.build.resource-missing', `${label} does not exist.`); }
  if (!isInside(ctx.root, real)) return pushDiag(ctx, 'local.build.resource-traversal', `${label} resolves outside the declared root through a symbolic link.`);
  if (!ctx.allowlist.some((dir) => isInside(dir, real))) return pushDiag(ctx, 'local.build.resource-traversal', `${label} is not inside the declared allowlist.`);
  let info;
  try { info = await stat(real); } catch { return pushDiag(ctx, 'local.build.resource-missing', `${label} is not readable.`); }
  if (kind === 'directory') return info.isDirectory() ? real : pushDiag(ctx, 'local.build.resource-invalid', `${label} is not a directory.`);
  if (!info.isFile()) return pushDiag(ctx, 'local.build.resource-invalid', `${label} is not a regular file.`);
  if (ctx.files >= ctx.budgets.maxFiles || info.size > ctx.budgets.maxFileBytes) {
    const overFiles = ctx.files >= ctx.budgets.maxFiles;
    reportBudgetOnce(ctx, 'file', `Resource collection exceeds ${ctx.budgets.maxFiles} files or a ${ctx.budgets.maxFileBytes}-byte file.`, {
      budget: overFiles ? 'maxFiles' : 'maxFileBytes',
      limit: overFiles ? ctx.budgets.maxFiles : ctx.budgets.maxFileBytes,
      actual: overFiles ? ctx.files + 1 : info.size,
      unit: overFiles ? 'files' : 'bytes',
      owner: posixRelative(ctx.root, real),
    });
    return null;
  }
  ctx.files += 1;
  return real;
}

function rejectRemoteOrAbsolute(value: string, ctx: CssContext, label: string, remoteLabel: string): boolean {
  if (value.startsWith('//')) { pushDiag(ctx, 'local.build.resource-remote', `${label} references the ${remoteLabel} "${value}".`); return true; }
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) { pushDiag(ctx, 'local.build.resource-traversal', `${label} references the absolute path "${value}".`); return true; }
  if (!REMOTE_SCHEME.test(value)) return false;
  const shown = value.length > 160 ? `${localCodeUnitPrefix(value, 160)}…` : value;
  pushDiag(ctx, 'local.build.resource-remote', `${label} references the remote ${remoteLabel === 'remote URL' ? 'URL' : 'resource'} "${shown}".`);
  return true;
}

function readCssUrl(css: string, start: number): { value: string; end: number } | null {
  let cursor = skipSpace(css, start + 3);
  if (css[cursor] !== '(') return null;
  cursor = skipSpace(css, cursor + 1);
  if (isQuote(css[cursor])) {
    const end = findStringEnd(css, cursor);
    if (end < 0) return null;
    const value = css.slice(cursor + 1, end - 1).trim();
    cursor = skipSpace(css, end);
    return css[cursor] === ')' ? { value, end: cursor + 1 } : null;
  }
  const close = css.indexOf(')', cursor);
  return close < 0 ? null : { value: css.slice(cursor, close).trim(), end: close + 1 };
}

function readCssImport(css: string, start: number): { specifier: string; end: number; conditional: boolean } | null {
  const match = /^@import\b/i.exec(css.slice(start, start + 8));
  if (!match) return null;
  let cursor = skipSpace(css, start + match[0].length), specifier: string;
  if (isQuote(css[cursor])) {
    const end = findStringEnd(css, cursor);
    if (end < 0) return null;
    specifier = css.slice(cursor + 1, end - 1).trim();
    cursor = end;
  } else if (/^url\s*\(/i.test(css.slice(cursor, cursor + 16))) {
    const url = readCssUrl(css, cursor);
    if (!url) return null;
    specifier = url.value;
    cursor = url.end;
  } else return null;
  let conditional = false;
  while (cursor < css.length) {
    const ch = css[cursor];
    const next = isQuote(ch) ? findStringEnd(css, cursor)
      : ch === '/' && css[cursor + 1] === '*' ? commentEnd(css, cursor)
      : ch === '(' ? findBalancedEnd(css, cursor) : -2;
    if (next === -1) return null;
    if (next >= 0) { cursor = next; continue; }
    if (ch === ';') return { specifier, end: cursor + 1, conditional };
    if (!/\s/.test(ch)) conditional = true;
    cursor += 1;
  }
  return null;
}

function validateImageSet(body: string, diagnostics: Diagnostic[], label: string): void {
  for (let i = 0; i < body.length;) {
    const ch = body[i];
    if (ch === '/' && body[i + 1] === '*') { const end = commentEnd(body, i); i = end < 0 ? body.length : end; }
    else if ((ch === 't' || ch === 'T') && /^type\s*\(/i.test(body.slice(i, i + 8))) {
      const open = body.indexOf('(', i), close = open < 0 ? -1 : findBalancedEnd(body, open);
      i = close < 0 ? body.length : close;
    } else if (isQuote(ch)) {
      const end = findStringEnd(body, i);
      if (end < 0) { diagnostics.push(buildDiagnostic('local.build.resource-invalid', `${label} has an unterminated image-set() string.`)); return; }
      if (!DATA_URL.test(body.slice(i + 1, end - 1).trim())) {
        diagnostics.push(buildDiagnostic('local.build.resource-remote', `${label} has a non-inline image-set() entry; URL resolution is only supported through url().`));
      }
      i = end;
    } else i += 1;
  }
}

async function loadCssFile(file: string, ctx: CssContext, stack: readonly string[]): Promise<string | null> {
  if (stack.length > ctx.budgets.maxImportDepth) {
    return pushDiag(ctx, 'local.build.resource-budget', `CSS imports exceed the ${ctx.budgets.maxImportDepth}-level depth budget.`,
      { budget: 'maxImportDepth', limit: ctx.budgets.maxImportDepth, actual: stack.length, unit: 'depth', owner: posixRelative(ctx.root, file) });
  }
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch { return pushDiag(ctx, 'local.build.resource-missing', `CSS resource "${posixRelative(ctx.root, file)}" is not readable.`); }
  recordAsset(ctx, file, new TextEncoder().encode(text), 'text/css');
  return resolveCss(text, dirname(file), [...stack, file], ctx);
}

async function readBinaryAsset(file: string, ctx: CssContext, label: string): Promise<string | null> {
  let bytes: Uint8Array;
  try { bytes = await readFile(file); } catch { return pushDiag(ctx, 'local.build.resource-missing', `${label} is not readable.`); }
  if (ctx.inlinedBytes + bytes.byteLength > ctx.budgets.maxInlinedBytes) {
    reportBudgetOnce(ctx, 'inlined', `Inlined resources exceed the ${ctx.budgets.maxInlinedBytes}-byte budget.`,
      { budget: 'maxInlinedBytes', limit: ctx.budgets.maxInlinedBytes, actual: ctx.inlinedBytes + bytes.byteLength, unit: 'bytes' });
    return null;
  }
  ctx.inlinedBytes += bytes.byteLength;
  const mime = mimeFor(file);
  recordAsset(ctx, file, bytes, mime);
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

async function resolveUrl(value: string, baseDir: string | null, ctx: CssContext, label: string): Promise<string | null> {
  if (!value) return pushDiag(ctx, 'local.build.resource-invalid', `${label} has an empty url().`);
  if (DATA_URL.test(value) || value.startsWith('#')) return value;
  if (rejectRemoteOrAbsolute(value, ctx, label, 'protocol-relative remote resource')) return null;
  if (value.includes('\\')) return pushDiag(ctx, 'local.build.resource-invalid', `${label} uses an unsupported escaped url().`);
  if (baseDir === null) return pushDiag(ctx, 'local.build.resource-unresolved', `${label} has a relative url() without a base directory.`);
  const target = `${label} url("${value}")`, file = await resolveAllowedPath(resolve(baseDir, value), ctx, target, 'file');
  return file ? readBinaryAsset(file, ctx, target) : null;
}

/** Inline local `@import` and `url()` targets in one stylesheet. */
async function resolveCss(css: string, baseDir: string | null, stack: readonly string[], ctx: CssContext): Promise<string> {
  if (css.toLowerCase().includes('</style')) { pushDiag(ctx, 'local.build.resource-invalid', 'CSS must not contain a closing style tag.'); return css; }
  let output = '', index = 0, depth = 0;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      const next = commentEnd(css, index);
      output += css.slice(index, next < 0 ? css.length : next);
      index = next < 0 ? css.length : next;
      continue;
    }
    if (isQuote(ch)) {
      const end = findStringEnd(css, index);
      if (end < 0) { pushDiag(ctx, 'local.build.resource-invalid', 'CSS has an unterminated string.'); output += css.slice(index); break; }
      output += css.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '\\') {
      pushDiag(ctx, 'local.build.resource-invalid', 'CSS must not use escapes outside strings; escaped tokens can disguise url() or @import.');
      output += css.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '{' || ch === '}') { depth = ch === '{' ? depth + 1 : Math.max(0, depth - 1); output += ch; index += 1; continue; }
    const boundary = index === 0 || !/[\w-]/.test(css[index - 1]);

    if (boundary && depth === 0 && ch === '@' && /^@import\b/i.test(css.slice(index, index + 8))) {
      const parsed = readCssImport(css, index);
      if (!parsed) { pushDiag(ctx, 'local.build.resource-invalid', 'CSS has a malformed @import.'); output += '/* rejected @import */'; index += 7; continue; }
      if (parsed.conditional) pushDiag(ctx, 'local.build.resource-unsupported', '@import with layer, support or media conditions is not supported; inline the stylesheet instead.');
      const { specifier } = parsed;
      if (DATA_URL.test(specifier)) pushDiag(ctx, 'local.build.resource-unsupported', '@import must name a local CSS file, not a data: URL.');
      else if (!rejectRemoteOrAbsolute(specifier, ctx, '@import', 'remote URL')) {
        if (baseDir === null) pushDiag(ctx, 'local.build.resource-unresolved', `@import "${specifier}" has no base directory.`);
        else {
          const file = await resolveAllowedPath(resolve(baseDir, specifier), ctx, `@import "${specifier}"`, 'file');
          if (file && stack.includes(file)) pushDiag(ctx, 'local.build.resource-cycle', `@import cycle through "${specifier}".`);
          else if (file) { const inlined = await loadCssFile(file, ctx, stack); if (inlined !== null) output += `\n${inlined}\n`; }
        }
      }
      index = parsed.end;
      continue;
    }

    if (boundary && (ch === 'u' || ch === 'U') && /^url\s*\(/i.test(css.slice(index, index + 12))) {
      const url = readCssUrl(css, index);
      if (!url) {
        pushDiag(ctx, 'local.build.resource-invalid', 'CSS has a malformed url().');
        output += 'url("")';
        const close = css.indexOf(')', index);
        index = close < 0 ? css.length : close + 1;
        continue;
      }
      const inline = DATA_URL.test(url.value) || url.value.startsWith('#');
      const resolved = inline ? css.slice(index, url.end) : await resolveUrl(url.value, baseDir, ctx, 'CSS');
      output += resolved === null ? 'url("")' : (inline ? resolved : `url("${resolved}")`);
      index = url.end;
      continue;
    }

    if (boundary && (ch === 'i' || ch === 'I' || ch === '-')) {
      const match = /^(?:-webkit-)?image-set\s*\(/i.exec(css.slice(index, index + 32));
      if (match) {
        const open = index + match[0].length - 1, end = findBalancedEnd(css, open);
        if (end < 0) { pushDiag(ctx, 'local.build.resource-invalid', 'CSS has an unterminated image-set().'); output += css.slice(index); break; }
        const resolvedBody = await resolveCss(css.slice(open + 1, end - 1), baseDir, stack, ctx);
        validateImageSet(resolvedBody, ctx.diagnostics, 'CSS');
        output += `${match[0]}${resolvedBody})`;
        index = end;
        continue;
      }
    }
    output += ch;
    index += 1;
  }
  return output;
}

async function resolveDeclared(input: LocalStyleResourceInput, ctx: CssContext): Promise<string | null> {
  if (input.path !== undefined) {
    const file = await resolveAllowedPath(resolve(ctx.root, input.path), ctx, `resource "${input.id}"`, 'file');
    return file ? loadCssFile(file, ctx, []) : null;
  }
  const baseDir = input.base !== undefined ? await resolveAllowedPath(resolve(ctx.root, input.base), ctx, `resource "${input.id}" base`, 'directory') : null;
  return input.base !== undefined && !baseDir ? null : resolveCss(input.css ?? '', baseDir, [], ctx);
}

function selectedThemes(config: LocalConfig, names: readonly string[] | undefined, diagnostics: Diagnostic[]): readonly LocalThemePackage[] {
  if (names === undefined) return config.themes;
  const byName = new Map(config.themes.map((t) => [t.name, t] as const)), seen = new Set<string>(), selected: LocalThemePackage[] = [];
  for (const name of names) {
    if (seen.has(name)) { diagnostics.push(buildDiagnostic('local.build.theme', `Theme "${name}" is selected more than once.`)); continue; }
    seen.add(name);
    if (name === 'default') continue;
    const theme = byName.get(name);
    if (!theme) diagnostics.push(buildDiagnostic('local.extension.theme-missing', `Theme ${name} is not installed for this build.`));
    else selected.push(theme);
  }
  return selected;
}

/** Collect explicit component CSS, extra host resources and selected theme CSS in deterministic order. */
export async function collectLocalBuildResources(input: ResourceCollectionInput): Promise<CollectedLocalResources> {
  const diagnostics: Diagnostic[] = [];
  const ctx: CssContext = {
    root: input.root, allowlist: input.allowlist, budgets: input.budgets,
    diagnostics, assets: new Map(), reportedBudgets: new Set(), files: 0, inlinedBytes: 0,
  };
  const declared = new Map(input.declared.map((r) => [r.id, r] as const));
  const order: string[] = [], origins = new Map<string, LocalResourceOrigin>(), required: string[] = [];
  const push = (id: string, origin: LocalResourceOrigin) => { if (!origins.has(id)) { origins.set(id, origin); order.push(id); } };
  for (const c of input.config.registry) for (const style of c.styles ?? []) { required.push(style); push(style, 'component'); }
  for (const r of input.declared) push(r.id, 'resource');
  const byThemeId = new Map<string, LocalStyleResource>();
  for (const theme of selectedThemes(input.config, input.themes, diagnostics)) {
    for (const r of theme.css) {
      push(r.id, 'theme');
      const existing = byThemeId.get(r.id);
      if (existing) {
        if (existing.css !== r.css) pushDiag(ctx, 'local.build.resource-conflict', `Theme resource "${r.id}" is declared by more than one theme with different contents.`);
      } else byThemeId.set(r.id, r);
    }
  }
  if (order.length > input.budgets.maxResources) {
    reportBudgetOnce(ctx, 'resources', `Resource collection exceeds the ${input.budgets.maxResources}-resource budget.`,
      { budget: 'maxResources', limit: input.budgets.maxResources, actual: order.length, unit: 'files' });
  }

  const resources: LocalBuildResource[] = [];
  let cssBytes = 0;
  for (const id of order.slice(0, input.budgets.maxResources)) {
    const declaration = declared.get(id), themeResource = byThemeId.get(id);
    const css = declaration ? await resolveDeclared(declaration, ctx) : themeResource ? await resolveCss(themeResource.css, null, [], ctx) : null;
    if (css === null) continue;
    const bytes = utf8ByteLength(css);
    cssBytes += bytes;
    if (cssBytes > input.budgets.maxCssBytes) {
      reportBudgetOnce(ctx, 'css', `Collected CSS exceeds the ${input.budgets.maxCssBytes}-byte budget.`,
        { budget: 'maxCssBytes', limit: input.budgets.maxCssBytes, actual: cssBytes, unit: 'bytes', owner: id });
    }
    const digest = sha256(css);
    resources.push(Object.freeze({ id, css, digest, bytes, origin: origins.get(id) ?? 'resource' }));
    if (declaration && themeResource && sha256(themeResource.css) !== digest) {
      pushDiag(ctx, 'local.build.resource-conflict', `Resource "${id}" is declared by both the host and a theme with different contents.`);
    }
  }

  const present = new Set(resources.map((r) => r.id));
  for (const id of required) if (!present.has(id)) pushDiag(ctx, 'local.extension.resource-missing', `Required component style resource ${id} is missing from the build.`);

  const assets = [...ctx.assets.values()].sort((a, b) => compareCodeUnits(a.path, b.path));
  return Object.freeze({
    resources: Object.freeze(resources),
    assets: Object.freeze(assets),
    css: `${LOCAL_STYLE_LAYER_ORDER}\n${resources.map((r) => r.css).join('\n')}`,
    diagnostics: Object.freeze(diagnostics),
  });
}
