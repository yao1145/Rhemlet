import {
  LOCAL_THEME_PROTOCOL,
  isLocalThemeName,
  type LocalThemeDefinition,
} from '../themes/document-theme';
import { LOCAL_STYLE_LAYER_ORDER, LOCAL_THEME_STYLE_LAYER } from '../themes/contract';
import { readLocalFontAliases, type LocalFontAliases } from '../contracts/font-aliases';

/**
 * Preview theme-package contract.
 *
 * A theme package is plain, serializable data: identity plus a bounded list of
 * inline CSS resources scoped to `[data-rmd-theme="name"]` inside `rmd.themes`.
 * Phase one supports inline CSS only (`data:` URLs, no network resources) and
 * rewrites `@font-face` families to deterministic theme-scoped names.
 */

export interface LocalStyleResource {
  readonly id: string;
  readonly css: string;
}

export interface LocalThemePackage extends LocalThemeDefinition {
  /** Stable package identity, independent from the document theme name. */
  readonly id: string;
  /** Package implementation version, for requirement checks. */
  readonly version: string;
  /** Inline CSS resources in stylesheet order. */
  readonly css: readonly LocalStyleResource[];
  readonly fonts?: LocalFontAliases;
}

export interface LocalThemeInput {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  /** Defaults to `reactive-md-theme-1`; any other value is rejected. */
  readonly protocol?: typeof LOCAL_THEME_PROTOCOL;
  /** Defaults to both light and dark; both are required. */
  readonly colorSchemes?: readonly ('light' | 'dark')[];
  readonly css: readonly LocalStyleResource[];
  /** Source aliases available to documents selecting this theme. */
  readonly fonts?: LocalFontAliases;
}

export interface LocalThemeCompositionInput {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly base: LocalThemePackage;
  /** Ordered resources appended after the base theme. */
  readonly overrides: readonly LocalStyleResource[];
  readonly fonts?: LocalFontAliases;
}

const MAX_THEME_PACKAGE_ID_LENGTH = 128;
const MAX_THEME_RESOURCE_COUNT = 32;
const MAX_STYLE_RESOURCE_ID_LENGTH = 128;
const MAX_THEME_RESOURCE_CSS_LENGTH = 262_144;
const MAX_THEME_TOTAL_CSS_LENGTH = 524_288;
const MAX_FONT_FAMILY_NAME_BYTES = 256;

const THEME_PACKAGE_ID = /^[a-z][a-z0-9]*(?:[-./][a-z0-9]+)*$/;
const STYLE_RESOURCE_ID = /^[a-z][a-z0-9._/-]*$/;
const THEME_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const THEME_SCOPE_AT_START = /^\[\s*data-rmd-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\]]*?)\s*\]/;
const HOST_GLOBAL_SELECTOR = /^(?::root|html|body)(?![A-Za-z0-9_-])/i;
const GENERATED_FONT_FAMILY = /^rmd-theme-([a-z][a-z0-9-]*)-font-([0-9a-f]+)$/;

const CONDITIONAL_AT_RULES = new Set(['media', 'supports', 'layer', 'container', 'scope', 'starting-style']);
const GENERIC_FONT_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji',
  'fangsong', '-apple-system', 'blinkmacsystemfont',
]);
const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const SYSTEM_FONT_KEYWORDS = new Set(['caption', 'icon', 'menu', 'message-box', 'small-caption', 'status-bar']);
const FONT_SIZE_KEYWORDS = new Set([
  'xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large', 'smaller', 'larger',
]);
const FONT_FAMILY_PROPS = new Set(['font-family', '--font-sans', '--font-serif', '--font-mono']);
const EMPTY_FONT_FAMILIES: ReadonlyMap<string, string> = new Map();
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const themeError = (path: string, message: string): Error => new Error(`Invalid local theme ${path}: ${message}`);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw themeError(path, 'must be an object.');
  return value;
}

function readBoundedId(value: unknown, path: string, maxLen: number, pattern: RegExp, msg: (v: string) => string): string {
  if (typeof value !== 'string' || value.length === 0) throw themeError(path, 'must be a non-empty string.');
  if (value.length > maxLen) throw themeError(path, `must not exceed ${maxLen} characters.`);
  if (!pattern.test(value)) throw themeError(path, msg(value));
  return value;
}

function readThemeHeader(record: Record<string, unknown>, path: string) {
  const prefix = path === '' ? 'theme.' : `${path}.`;
  const id = readBoundedId(
    record.id, `${prefix}id`, MAX_THEME_PACKAGE_ID_LENGTH, THEME_PACKAGE_ID,
    (v) => `"${v}" must be lowercase, start with a letter and use "-", "." or "/" only as separators.`,
  );
  const name = record.name;
  if (!isLocalThemeName(name)) throw themeError(`${prefix}name`, 'must be a lowercase kebab-case name that starts with a letter.');
  if (name === 'default') throw themeError(`${prefix}name`, 'must not replace the reserved built-in "default" theme.');
  const version = record.version;
  if (typeof version !== 'string' || !THEME_VERSION.test(version)) {
    throw themeError(`${prefix}version`, 'must be a semantic version such as "1.0.0".');
  }
  return { id, name, version };
}

function readColorSchemes(value: unknown, path: string): readonly ('light' | 'dark')[] {
  if (value === undefined) return Object.freeze(['light', 'dark'] as const);
  if (!Array.isArray(value)) throw themeError(path, 'must be an array of "light" and "dark".');
  const schemes: ('light' | 'dark')[] = [];
  for (const entry of value) {
    if (entry !== 'light' && entry !== 'dark') throw themeError(path, 'may only contain "light" and "dark".');
    if (schemes.includes(entry)) throw themeError(path, `must not repeat "${entry}".`);
    schemes.push(entry);
  }
  if (!schemes.includes('light') || !schemes.includes('dark')) throw themeError(path, 'must declare both "light" and "dark".');
  return Object.freeze(schemes);
}

/* ------------------------------------------------------------------ */
/* CSS scanning primitives                                             */
/* ------------------------------------------------------------------ */

function skipWs(css: string, start: number): number {
  let index = start;
  while (index < css.length && /\s/.test(css[index])) index += 1;
  return index;
}

function skipString(css: string, start: number): number {
  const quote = css[start];
  for (let index = start + 1; index < css.length; index += 1) {
    if (css[index] === '\\') { index += 1; continue; }
    if (css[index] === quote) return index + 1;
  }
  return css.length;
}

function skipComment(css: string, start: number): number {
  if (css[start] !== '/' || css[start + 1] !== '*') return -1;
  const end = css.indexOf('*/', start + 2);
  return end < 0 ? css.length : end + 2;
}

function skipTrivia(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    if (/\s/.test(input[index])) { index += 1; continue; }
    const afterComment = skipComment(input, index);
    if (afterComment >= 0) { index = afterComment; continue; }
    break;
  }
  return index;
}

function skipBalanced(css: string, start: number, open: string, close: string, depth = 0, inclusive = true): number {
  for (let index = start; index < css.length; index += 1) {
    const ch = css[index];
    if (ch === '"' || ch === "'") { index = skipString(css, index) - 1; continue; }
    const afterComment = skipComment(css, index);
    if (afterComment >= 0) { index = afterComment - 1; continue; }
    if (ch === open) depth += 1;
    else if (ch === close && --depth === 0) return inclusive ? index + 1 : index;
  }
  return css.length;
}

/** Skip a string, comment, or balanced `(...)` / `[...]`. Returns -1 otherwise. */
function skipAtom(css: string, index: number): number {
  const ch = css[index];
  if (ch === '"' || ch === "'") return skipString(css, index);
  const afterComment = skipComment(css, index);
  if (afterComment >= 0) return afterComment;
  if (ch === '(' || ch === '[') return skipBalanced(css, index, ch, ch === '(' ? ')' : ']');
  return -1;
}

const findBlockEnd = (css: string, start: number): number => skipBalanced(css, start, '{', '}', 1, false);

function readUrlValue(css: string, start: number, path: string): { value: string; end: number } {
  let cursor = skipWs(css, start + 3);
  if (css[cursor] !== '(') throw themeError(path, 'has a malformed url() value.');
  cursor = skipWs(css, cursor + 1);
  const quote = css[cursor];
  if (quote === '"' || quote === "'") {
    const close = css.indexOf(quote, cursor + 1);
    if (close < 0) throw themeError(path, 'has an unterminated url() string.');
    const value = css.slice(cursor + 1, close);
    cursor = skipWs(css, close + 1);
    if (css[cursor] !== ')') throw themeError(path, 'has a malformed url() value.');
    return { value: value.trim(), end: cursor + 1 };
  }
  const close = css.indexOf(')', cursor);
  if (close < 0) throw themeError(path, 'has an unterminated url() value.');
  return { value: css.slice(cursor, close).trim(), end: close + 1 };
}

function readFunctionBody(css: string, start: number, name: string, path: string): string {
  const open = css.indexOf('(', start);
  if (open < 0) throw themeError(path, `has a malformed ${name}() value.`);
  const end = skipBalanced(css, open, '(', ')');
  if (end <= open + 1 || css[end - 1] !== ')') throw themeError(path, `has an unterminated ${name}() value.`);
  return css.slice(open + 1, end - 1);
}

function assertImageSetEntries(body: string, path: string): void {
  for (let index = 0; index < body.length;) {
    const ch = body[index];
    if (ch === '"' || ch === "'") {
      const end = skipString(body, index);
      if (end > body.length || body[end - 1] !== ch) throw themeError(path, 'has an unterminated image-set() string.');
      if (!/^data:/i.test(body.slice(index + 1, end - 1).trim())) {
        throw themeError(path, 'image-set() entries must be inline data: URLs; network and file URLs are not allowed.');
      }
      index = end;
      continue;
    }
    const afterComment = skipComment(body, index);
    index = afterComment >= 0 ? afterComment : index + 1;
  }
}

/** Reject CSS that could escape the inline stylesheet or fetch a remote resource. */
function assertSafeCss(css: string, path: string, allowFragments = false): void {
  if (css.toLowerCase().includes('</style')) throw themeError(path, 'must not contain a closing style tag.');
  for (let index = 0; index < css.length;) {
    const ch = css[index];
    if (ch === '"' || ch === "'") { index = skipString(css, index); continue; }
    const afterComment = skipComment(css, index);
    if (afterComment >= 0) { index = afterComment; continue; }
    if (ch === '\\') {
      throw themeError(path, 'must not use CSS escapes outside strings; escaped tokens can disguise url() or @import.');
    }
    if (ch === '@' && /^@import\b/i.test(css.slice(index, index + 8))) {
      throw themeError(path, 'must not use @import; inline every resource.');
    }
    if ((ch === 'i' || ch === 'I' || ch === '-') && /^(?:-webkit-)?image-set\s*\(/i.test(css.slice(index, index + 24))) {
      assertImageSetEntries(readFunctionBody(css, index, 'image-set', path), path);
    } else if ((ch === 'u' || ch === 'U') && /^url\s*\(/i.test(css.slice(index, index + 12))) {
      const url = readUrlValue(css, index, path);
      if (!/^data:/i.test(url.value) && !(allowFragments && url.value.startsWith('#'))) {
        throw themeError(path, 'may only reference data: URLs; network and file URLs are not allowed.');
      }
      index = url.end;
      continue;
    } else if ((ch === 'e' || ch === 'E') && /^expression\s*\(/i.test(css.slice(index, index + 16))) {
      throw themeError(path, 'must not use CSS expression().');
    }
    index += 1;
  }
}

/** Network-free literal CSS for component resources as well as theme packages. */
export function isLocalInlineCss(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4 * 1024 * 1024) return false;
  try { assertSafeCss(value, 'css', true); return true; } catch { return false; }
}

interface ValueSegment { readonly start: number; readonly end: number; }

/** Split on top-level commas while preserving offsets and skipping escaped/grouped tokens. */
function splitValueSegments(value: string, respectEscapes = false): ValueSegment[] {
  const segments: ValueSegment[] = [];
  let start = 0;
  for (let index = 0; index < value.length;) {
    const next = skipAtom(value, index);
    if (next >= 0) { index = next; continue; }
    if (respectEscapes && value[index] === '\\') { index += 2; continue; }
    if (value[index] === ',') {
      segments.push({ start, end: index });
      start = index + 1;
    }
    index += 1;
  }
  segments.push({ start, end: value.length });
  return segments;
}

const splitSelectors = (prelude: string): string[] =>
  splitValueSegments(prelude, true).map((seg) => prelude.slice(seg.start, seg.end));

function assertHasNoSiblingSelectors(selector: string, rootEnd: number): void {
  const pattern = /:has\s*\(/g;
  const lower = selector.toLowerCase();
  for (let match = pattern.exec(lower); match; match = pattern.exec(lower)) {
    pattern.lastIndex = match.index + 1;
    if (match.index >= rootEnd) continue;
    const open = match.index + match[0].length - 1;
    const end = skipBalanced(selector, open, '(', ')');
    const body = selector.slice(open + 1, Math.max(open + 1, end - 1));
    if (splitSelectors(body).some((part) => /^\s*[+~]/.test(part))) {
      throw themeError('theme.css', `selector "${selector.trim()}" uses :has() with a sibling combinator that can escape the theme root.`);
    }
  }
}

function assertNoSiblingEscape(selector: string): void {
  const trimmed = selector.trim();
  if (trimmed === '') return;
  if (trimmed[0] === '+' || trimmed[0] === '~') {
    throw themeError('theme.css', `selector "${trimmed}" begins with a sibling combinator and cannot be scoped.`);
  }
  const scope = THEME_SCOPE_AT_START.exec(trimmed);
  if (!scope) return;
  let index = scope[0].length;
  while (index < trimmed.length) {
    const ch = trimmed[index];
    if (/[\s+~>,]/.test(ch)) break;
    const next = ch === '[' || ch === '(' ? skipAtom(trimmed, index) : -1;
    index = next >= 0 ? next : index + 1;
  }
  const combinator = skipTrivia(trimmed, index);
  if (trimmed[combinator] === '+' || trimmed[combinator] === '~') {
    throw themeError('theme.css', `selector "${trimmed}" uses a sibling combinator that can escape the theme root.`);
  }
  assertHasNoSiblingSelectors(trimmed, index);
}

function scopeSelectorList(prelude: string, name: string): string {
  const selectors = splitSelectors(prelude).map((s) => s.trim()).filter(Boolean);
  if (selectors.length === 0) return prelude.trim();
  const root = `[data-rmd-theme="${name}"]`;
  return selectors.map((selector) => {
    if (HOST_GLOBAL_SELECTOR.test(selector)) {
      throw themeError('theme.css', `selector "${selector}" targets the host document; scope it under the theme root instead.`);
    }
    assertNoSiblingEscape(selector);
    const existing = THEME_SCOPE_AT_START.exec(selector);
    return existing ? `${root}${selector.slice(existing[0].length)}` : `${root} ${selector}`;
  }).join(', ');
}

/* ------------------------------------------------------------------ */
/* Font-family encoding and value rewriting                            */
/* ------------------------------------------------------------------ */

const normalizeFontFamily = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();
const isCssTrivia = (value: string): boolean => skipTrivia(value, 0) === value.length;

function generatedFontFamily(themeName: string, family: string): string {
  const hex = Array.from(UTF8_ENCODER.encode(family), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `rmd-theme-${themeName}-font-${hex}`;
}

function readGeneratedFontFamily(value: string): { themeName: string; original: string } | null {
  const match = GENERATED_FONT_FAMILY.exec(value);
  if (!match || match[2].length % 2 !== 0) return null;
  const bytes = new Uint8Array(match[2].length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(match[2].slice(i * 2, i * 2 + 2), 16);
  try {
    const original = UTF8_DECODER.decode(bytes);
    if (original.length === 0 || normalizeFontFamily(original) !== original) return null;
    return { themeName: match[1], original };
  } catch {
    return null;
  }
}

interface CssValueToken {
  readonly type: 'ident' | 'string' | 'function' | 'number' | 'dimension' | 'percentage' | 'delimiter' | 'comma';
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly stringValue: string;
}

const isIdentChar = (ch: string | undefined): boolean =>
  ch !== undefined && (/[A-Za-z0-9_-]/.test(ch) || (ch.codePointAt(0) as number) >= 0x80);

function isIdentStart(css: string, index: number): boolean {
  const ch = css[index];
  if (ch === undefined) return false;
  if (/[A-Za-z_]/.test(ch) || (ch.codePointAt(0) as number) >= 0x80) return true;
  return ch === '-' && (isIdentChar(css[index + 1]) || css[index + 1] === '-');
}

function startsNumber(css: string, index: number): boolean {
  const ch = css[index];
  const next = css[index + 1];
  if (ch >= '0' && ch <= '9') return true;
  if (ch === '.') return next >= '0' && next <= '9';
  return (ch === '+' || ch === '-') && ((next >= '0' && next <= '9') || next === '.');
}

function tokenizeCssValue(value: string): CssValueToken[] {
  const tokens: CssValueToken[] = [];
  const push = (type: CssValueToken['type'], start: number, end: number, name = '', stringValue = '') =>
    tokens.push({ type, text: value.slice(start, end), start, end, name, stringValue });
  for (let index = 0; index < value.length;) {
    const ch = value[index];
    if (/\s/.test(ch)) { index += 1; continue; }
    const afterComment = skipComment(value, index);
    if (afterComment >= 0) { index = afterComment; continue; }
    const start = index;
    if (ch === '"' || ch === "'") {
      const end = skipString(value, index);
      push('string', start, end, '', value.slice(start + 1, Math.max(start + 1, end - 1)));
      index = end;
    } else if (ch === ',') {
      push('comma', start, ++index);
    } else if (startsNumber(value, index)) {
      let end = index + (ch === '+' || ch === '-' ? 1 : 0);
      while (value[end] >= '0' && value[end] <= '9') end += 1;
      if (value[end] === '.') { end += 1; while (value[end] >= '0' && value[end] <= '9') end += 1; }
      if (value[end] === 'e' || value[end] === 'E') {
        const expStart = end++;
        if (value[end] === '+' || value[end] === '-') end += 1;
        const digitsStart = end;
        while (value[end] >= '0' && value[end] <= '9') end += 1;
        if (end === digitsStart) end = expStart;
      }
      let type: CssValueToken['type'] = 'number';
      if (value[end] === '%') { end += 1; type = 'percentage'; }
      else if (isIdentStart(value, end)) { end += 1; while (isIdentChar(value[end])) end += 1; type = 'dimension'; }
      push(type, start, end);
      index = end;
    } else if (isIdentStart(value, index)) {
      let end = index + 1;
      while (isIdentChar(value[end])) end += 1;
      const name = value.slice(index, end).toLowerCase();
      if (value[end] === '(') {
        const tokenEnd = Math.min(skipBalanced(value, end, '(', ')'), value.length);
        push('function', start, tokenEnd, name);
        index = tokenEnd;
      } else {
        push('ident', start, end, name);
        index = end;
      }
    } else if (ch === '(') {
      const end = Math.min(skipBalanced(value, index, '(', ')'), value.length);
      push('function', start, end);
      index = end;
    } else {
      push('delimiter', start, ++index);
    }
  }
  return tokens;
}

function parseCssFamily(segment: string): { readonly key: string; readonly start: number; readonly end: number } | null {
  const tokens = tokenizeCssValue(segment);
  if (tokens.length === 0) return null;
  if (tokens.length === 1 && tokens[0].type === 'string') {
    const key = normalizeFontFamily(tokens[0].stringValue);
    return key === '' ? null : { key, start: tokens[0].start, end: tokens[0].end };
  }
  if (tokens[0].type === 'string') return null;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'ident') return null;
    if (i > 0 && !isCssTrivia(segment.slice(tokens[i - 1].end, tokens[i].start))) return null;
  }
  if (tokens.length === 1 && (CSS_WIDE_KEYWORDS.has(tokens[0].name) || GENERIC_FONT_FAMILIES.has(tokens[0].name))) return null;
  const key = normalizeFontFamily(tokens.map((t) => t.text).join(' '));
  return key === '' ? null : { key, start: tokens[0].start, end: tokens[tokens.length - 1].end };
}

function splitTrailingImportant(value: string): { body: string; important: string } {
  const tokens = tokenizeCssValue(value);
  if (tokens.length < 2) return { body: value, important: '' };
  const last = tokens[tokens.length - 1];
  const marker = tokens[tokens.length - 2];
  if (last.type !== 'ident' || last.name !== 'important' || marker.type !== 'delimiter' || marker.text !== '!'
    || !isCssTrivia(value.slice(marker.end, last.start))) {
    return { body: value, important: '' };
  }
  return { body: value.slice(0, marker.start), important: value.slice(marker.start) };
}

interface TextReplacement { readonly start: number; readonly end: number; readonly text: string; }

function applyReplacements(value: string, replacements: readonly TextReplacement[]): string {
  if (replacements.length === 0) return value;
  let result = '';
  let index = 0;
  for (const r of [...replacements].sort((a, b) => a.start - b.start)) {
    if (r.start < index) continue;
    result += value.slice(index, r.start) + r.text;
    index = r.end;
  }
  return result + value.slice(index);
}

function rewriteFontFamilyList(value: string, families: ReadonlyMap<string, string>, depth = 0): string {
  if (families.size === 0) return value;
  if (depth > 64) throw themeError('theme.css', 'font-family fallback nesting exceeds 64 levels.');
  const { body, important } = splitTrailingImportant(value);
  const replacements: TextReplacement[] = [];
  for (const segment of splitValueSegments(body)) {
    const part = body.slice(segment.start, segment.end);
    const parsed = parseCssFamily(part);
    if (parsed) {
      const target = families.get(parsed.key);
      if (target) replacements.push({ start: segment.start + parsed.start, end: segment.start + parsed.end, text: `"${target}"` });
      continue;
    }
    const tokens = tokenizeCssValue(part);
    if (tokens.length === 0) continue;
    if (tokens.length === 1 && tokens[0].type === 'ident'
      && (GENERIC_FONT_FAMILIES.has(tokens[0].name) || CSS_WIDE_KEYWORDS.has(tokens[0].name))) continue;
    if (tokens.length === 1 && tokens[0].type === 'function' && tokens[0].name === 'var') {
      const token = tokens[0];
      const open = token.text.indexOf('(');
      const argsText = token.text.slice(open + 1, -1);
      const argsList = splitValueSegments(argsText);
      const variable = tokenizeCssValue(argsText.slice(0, argsList[0].end));
      if (!token.text.endsWith(')') || variable.length !== 1 || variable[0].type !== 'ident' || !variable[0].text.startsWith('--')) {
        throw themeError('theme.css', 'font-family var() must start with a custom property name.');
      }
      if (argsList.length > 1) {
        const fallbackStart = argsList[0].end + 1;
        replacements.push({
          start: segment.start + token.start + open + 1 + fallbackStart,
          end: segment.start + token.end - 1,
          text: rewriteFontFamilyList(argsText.slice(fallbackStart), families, depth + 1),
        });
      }
      continue;
    }
    throw themeError('theme.css', 'unsupported font-family syntax; use literal families or var() with a family-list fallback.');
  }
  return applyReplacements(body, replacements) + important;
}

function findFontFamilyStart(value: string): number | null {
  const tokens = tokenizeCssValue(value);
  if (tokens.length === 0) return null;
  if (tokens.length === 1 && tokens[0].type === 'ident'
    && (SYSTEM_FONT_KEYWORDS.has(tokens[0].name) || CSS_WIDE_KEYWORDS.has(tokens[0].name))) return null;
  const sizeIndex = tokens.findIndex((token, index) => {
    if ((token.type === 'dimension' && !/(?:deg|grad|rad|turn)$/i.test(token.text)) || token.type === 'percentage') return true;
    if (token.type === 'ident' && FONT_SIZE_KEYWORDS.has(token.name)) return true;
    if (token.type === 'number' && Number(token.text) === 0) return true;
    if (token.type === 'function') {
      const next = tokens[index + 1];
      return ['calc', 'min', 'max', 'clamp'].includes(token.name)
        || (token.name === 'var' && next?.type === 'delimiter' && next.text === '/');
    }
    return false;
  });
  if (sizeIndex < 0) return null;
  let familyIndex = sizeIndex + 1;
  if (tokens[familyIndex]?.type === 'delimiter' && tokens[familyIndex].text === '/') familyIndex += 2;
  return familyIndex < tokens.length ? tokens[familyIndex].start : null;
}

function rewriteFontShorthand(value: string, families: ReadonlyMap<string, string>): string {
  if (families.size === 0) return value;
  const { body, important } = splitTrailingImportant(value);
  const familyStart = findFontFamilyStart(body);
  if (familyStart === null) {
    const tokens = tokenizeCssValue(body);
    if (tokens.length === 1 && tokens[0].type === 'ident'
      && (SYSTEM_FONT_KEYWORDS.has(tokens[0].name) || CSS_WIDE_KEYWORDS.has(tokens[0].name))) return value;
    if (tokens.length === 1 && tokens[0].type === 'function' && tokens[0].name === 'var'
      && splitValueSegments(tokens[0].text.slice(tokens[0].text.indexOf('(') + 1, -1)).length === 1) return value;
    throw themeError('theme.css', 'unsupported font shorthand; use an explicit font size (including calc/min/max/clamp) and a family list.');
  }
  return body.slice(0, familyStart) + rewriteFontFamilyList(body.slice(familyStart), families) + important;
}

interface DeclarationSpan { readonly name: string; readonly valueStart: number; readonly valueEnd: number; }

function scanDeclarations(body: string, includeNested = false, depth = 0): DeclarationSpan[] {
  if (depth > 64) throw themeError('theme.css', 'nested font declarations exceed 64 levels.');
  const declarations: DeclarationSpan[] = [];
  const descend = (open: number): number => {
    const end = findBlockEnd(body, open + 1);
    if (includeNested) {
      for (const item of scanDeclarations(body.slice(open + 1, end), true, depth + 1)) {
        declarations.push({ name: item.name, valueStart: open + 1 + item.valueStart, valueEnd: open + 1 + item.valueEnd });
      }
    }
    return Math.min(end + 1, body.length);
  };
  for (let index = skipTrivia(body, 0); index < body.length; index = skipTrivia(body, index)) {
    if (body[index] === ';' || body[index] === '}') { index += 1; continue; }
    if (body[index] === '{') { index = descend(index); continue; }
    let cursor = index;
    while (cursor < body.length) {
      const next = skipAtom(body, cursor);
      if (next >= 0) { cursor = next; continue; }
      if (/[:;{}]/.test(body[cursor])) break;
      cursor += 1;
    }
    if (cursor >= body.length) break;
    if (body[cursor] !== ':') { index = body[cursor] === '{' ? descend(cursor) : cursor + 1; continue; }
    const propertyTokens = tokenizeCssValue(body.slice(index, cursor));
    const property = propertyTokens.length === 1 && propertyTokens[0].type === 'ident' ? propertyTokens[0] : undefined;
    const authoredName = property?.text ?? '';
    const valueStart = cursor + 1;
    let valueEnd = valueStart;
    while (valueEnd < body.length) {
      const next = skipAtom(body, valueEnd);
      if (next >= 0) { valueEnd = next; continue; }
      if (body[valueEnd] === '{' && authoredName.startsWith('--')) { valueEnd = findBlockEnd(body, valueEnd + 1) + 1; continue; }
      if (/[;{}]/.test(body[valueEnd])) break;
      valueEnd += 1;
    }
    if (body[valueEnd] === '{') { index = descend(valueEnd); continue; }
    if (property) {
      const name = authoredName.startsWith('--') ? authoredName : authoredName.toLowerCase();
      declarations.push({ name, valueStart, valueEnd });
    }
    index = body[valueEnd] === ';' ? valueEnd + 1 : valueEnd;
  }
  return declarations;
}

function rewriteDeclarationBody(body: string, families: ReadonlyMap<string, string>): string {
  if (families.size === 0) return body;
  const replacements: TextReplacement[] = [];
  for (const decl of scanDeclarations(body, true)) {
    const isFamily = FONT_FAMILY_PROPS.has(decl.name);
    if (!isFamily && decl.name !== 'font') continue;
    const value = body.slice(decl.valueStart, decl.valueEnd);
    const rewritten = isFamily ? rewriteFontFamilyList(value, families) : rewriteFontShorthand(value, families);
    if (rewritten !== value) replacements.push({ start: decl.valueStart, end: decl.valueEnd, text: rewritten });
  }
  return applyReplacements(body, replacements);
}

function scanRulePreludeEnd(css: string, start: number): number {
  let cursor = start;
  while (cursor < css.length) {
    const next = skipAtom(css, cursor);
    if (next >= 0) { cursor = next; continue; }
    if (/[;{}]/.test(css[cursor])) break;
    cursor += 1;
  }
  return cursor;
}

function visitFontFaces(css: string, path: string, visit: (body: string, path: string) => void): void {
  for (let index = 0; index < css.length;) {
    const ch = css[index];
    if (/\s/.test(ch) || ch === ';' || ch === '}') { index += 1; continue; }
    const afterComment = skipComment(css, index);
    if (afterComment >= 0) { index = afterComment; continue; }
    if (ch === '{') { index = findBlockEnd(css, index + 1) + 1; continue; }
    const cursor = scanRulePreludeEnd(css, index);
    if (cursor >= css.length) break;
    if (css[cursor] !== '{') { index = cursor + 1; continue; }
    const end = findBlockEnd(css, cursor + 1);
    const head = css.slice(index, cursor).trim();
    if (head.startsWith('@')) {
      const atName = (/^@([A-Za-z-]+)/.exec(head)?.[1] ?? '').toLowerCase();
      if (atName === 'font-face') visit(css.slice(cursor + 1, end), path);
      else if (CONDITIONAL_AT_RULES.has(atName)) visitFontFaces(css.slice(cursor + 1, end), path, visit);
    }
    index = Math.min(end + 1, css.length);
  }
}

function parseFontFaceFamily(body: string, path: string, strict: boolean) {
  const declarations = scanDeclarations(body).filter((d) => d.name === 'font-family');
  if (declarations.length !== 1) {
    throw themeError(
      path,
      !strict ? '@font-face must declare exactly one font-family descriptor.'
        : declarations.length === 0 ? '@font-face must declare a font-family descriptor.'
          : '@font-face may declare font-family only once.',
    );
  }
  const decl = declarations[0];
  const { body: core, important } = splitTrailingImportant(body.slice(decl.valueStart, decl.valueEnd));
  if (strict && important !== '') throw themeError(path, '@font-face descriptors must not use !important.');
  if (splitValueSegments(core).length !== 1) throw themeError(path, '@font-face font-family must be a single family name, not a list.');
  const parsed = parseCssFamily(core);
  if (!parsed) {
    throw themeError(
      path,
      strict
        ? '@font-face font-family must be one quoted or unquoted family name; generic families, keywords, var() and other functions are not allowed.'
        : '@font-face has an unsupported font-family descriptor.',
    );
  }
  if (strict && UTF8_ENCODER.encode(readGeneratedFontFamily(parsed.key)?.original ?? parsed.key).length > MAX_FONT_FAMILY_NAME_BYTES) {
    throw themeError(path, `@font-face font-family must not exceed ${MAX_FONT_FAMILY_NAME_BYTES} UTF-8 bytes.`);
  }
  return { decl, parsed };
}

function buildFontFamilyMap(
  resources: readonly LocalStyleResource[],
  themeName: string,
  path: string,
): ReadonlyMap<string, string> {
  const families = new Map<string, string>();
  for (const resource of resources) {
    visitFontFaces(resource.css, path, (body, facePath) => {
      const declared = parseFontFaceFamily(body, facePath, true).parsed.key;
      const original = readGeneratedFontFamily(declared)?.original ?? declared;
      const target = generatedFontFamily(themeName, original);
      const existing = families.get(declared);
      if (existing !== undefined && existing !== target) {
        throw themeError(facePath, `@font-face family "${declared}" maps to more than one name.`);
      }
      families.set(declared, target);
      families.set(original, target);
    });
  }
  return families;
}

function rewriteFontFaceBody(body: string, families: ReadonlyMap<string, string>, path: string): string {
  const { decl, parsed } = parseFontFaceFamily(body, path, false);
  const target = families.get(parsed.key);
  if (target === undefined) throw themeError(path, `@font-face family "${parsed.key}" was not registered.`);
  return applyReplacements(body, [{ start: decl.valueStart + parsed.start, end: decl.valueStart + parsed.end, text: `"${target}"` }]);
}

const layerPrelude = (prelude: string): string =>
  prelude.replace(/\/\*[\s\S]*?\*\//g, ' ').trim()
    .replace(/^@layer\b/i, '@layer').replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ');

function transformCss(
  css: string,
  name: string,
  families: ReadonlyMap<string, string> = EMPTY_FONT_FAMILIES,
  nestedLayer = false,
): string {
  let result = '';
  for (let index = 0; index < css.length;) {
    const afterComment = skipComment(css, index);
    if (afterComment >= 0) { result += css.slice(index, afterComment); index = afterComment; continue; }
    const ch = css[index];
    if (/\s/.test(ch) || ch === ';' || ch === '}') { result += ch; index += 1; continue; }
    const cursor = scanRulePreludeEnd(css, index);
    if (cursor >= css.length) { result += css.slice(index); break; }
    const prelude = css.slice(index, cursor);
    const delimiter = css[cursor];
    if (delimiter === ';' || delimiter === '}') {
      const layer = layerPrelude(prelude);
      if (!nestedLayer && (layer === '@layer rmd.themes' || `${layer};` === LOCAL_STYLE_LAYER_ORDER)) {
        index = cursor + 1;
        continue;
      }
      result += prelude + delimiter;
      index = cursor + 1;
      continue;
    }
    const end = findBlockEnd(css, cursor + 1);
    const body = css.slice(cursor + 1, end);
    const head = prelude.trim();
    if (head.startsWith('@')) {
      const atName = (/^@([A-Za-z-]+)/.exec(head)?.[1] ?? '').toLowerCase();
      if (atName === 'import') throw themeError('theme.css', 'must not use @import.');
      if (atName === 'keyframes' || atName.endsWith('-keyframes')) {
        throw themeError('theme.css', `@${atName} declares a global name; phase one only supports document-scoped CSS.`);
      }
      if (atName === 'font-face') result += `${head} {${rewriteFontFaceBody(body, families, 'theme.css')}}`;
      else if (atName === 'layer' && !nestedLayer && layerPrelude(head) === '@layer rmd.themes') {
        result += transformCss(body, name, families, true).trim();
      } else {
        const inner = CONDITIONAL_AT_RULES.has(atName) ? transformCss(body, name, families, nestedLayer || atName === 'layer') : body;
        result += `${head} {${inner}}`;
      }
    } else {
      result += `${scopeSelectorList(head, name)} {${rewriteDeclarationBody(body, families)}}`;
    }
    index = Math.min(end + 1, css.length);
  }
  return result;
}

const scopeCss = (css: string, name: string, families: ReadonlyMap<string, string> = EMPTY_FONT_FAMILIES): string =>
  `${LOCAL_STYLE_LAYER_ORDER}\n@layer ${LOCAL_THEME_STYLE_LAYER} {\n${transformCss(css, name, families).trim()}\n}`;

function readStyleResources(value: unknown, path: string): readonly LocalStyleResource[] {
  if (!Array.isArray(value)) throw themeError(path, 'must be an array of { id, css } resources.');
  if (value.length > MAX_THEME_RESOURCE_COUNT) throw themeError(path, `may contain at most ${MAX_THEME_RESOURCE_COUNT} resources.`);
  const ids = new Set<string>();
  let totalLength = 0;
  return Object.freeze(value.map((entry: unknown, index) => {
    const lead = `${path}[${index}]`;
    const record = requireRecord(entry, lead);
    const id = readBoundedId(
      record.id, `${lead}.id`, MAX_STYLE_RESOURCE_ID_LENGTH, STYLE_RESOURCE_ID,
      (v) => `"${v}" must start with a letter and use letters, digits, ".", "_", "-" or "/".`,
    );
    if (ids.has(id)) throw themeError(`${lead}.id`, `"${id}" is declared more than once.`);
    ids.add(id);
    const css = record.css;
    if (typeof css !== 'string') throw themeError(`${lead}.css`, 'must be a string.');
    if (css.length > MAX_THEME_RESOURCE_CSS_LENGTH) throw themeError(`${lead}.css`, `must not exceed ${MAX_THEME_RESOURCE_CSS_LENGTH} characters.`);
    totalLength += css.length;
    if (totalLength > MAX_THEME_TOTAL_CSS_LENGTH) throw themeError(path, `must not exceed ${MAX_THEME_TOTAL_CSS_LENGTH} characters in total.`);
    assertSafeCss(css, `${lead}.css`);
    return Object.freeze({ id, css });
  }));
}

function scopeResources(resources: readonly LocalStyleResource[], name: string, families: ReadonlyMap<string, string>): readonly LocalStyleResource[] {
  let total = 0;
  const scoped = resources.map((resource, index) => {
    const css = scopeCss(resource.css, name, families);
    if (css.length > MAX_THEME_RESOURCE_CSS_LENGTH) {
      throw themeError(`theme.css[${index}].css`, `scoped CSS must not exceed ${MAX_THEME_RESOURCE_CSS_LENGTH} characters.`);
    }
    total += css.length;
    return Object.freeze({ id: resource.id, css });
  });
  if (total > MAX_THEME_TOTAL_CSS_LENGTH) throw themeError('theme.css', `scoped CSS must not exceed ${MAX_THEME_TOTAL_CSS_LENGTH} characters in total.`);
  return Object.freeze(scoped);
}

function rewriteFontAliases(fonts: LocalFontAliases | undefined, families: ReadonlyMap<string, string>): LocalFontAliases | undefined {
  if (!fonts || families.size === 0) return fonts;
  return Object.freeze(Object.fromEntries(Object.entries(fonts).map(([alias, family]) =>
    [alias, families.get(normalizeFontFamily(family)) ?? family])));
}

function freezePackage(input: LocalThemePackage): LocalThemePackage {
  return Object.freeze({
    id: input.id,
    name: input.name,
    version: input.version,
    protocol: input.protocol,
    colorSchemes: Object.freeze([...input.colorSchemes]),
    ...(input.fonts ? { fonts: input.fonts } : {}),
    css: Object.freeze(input.css.map((resource) => Object.freeze({ id: resource.id, css: resource.css }))),
  });
}

function readPackage(value: unknown, path: string): LocalThemePackage {
  const record = requireRecord(value, path);
  const { id, name, version } = readThemeHeader(record, path);
  if (record.protocol !== LOCAL_THEME_PROTOCOL) throw themeError(`${path}.protocol`, `must be "${LOCAL_THEME_PROTOCOL}".`);
  const colorSchemes = readColorSchemes(record.colorSchemes, `${path}.colorSchemes`);
  const css = readStyleResources(record.css, `${path}.css`);
  return freezePackage({ id, name, version, protocol: LOCAL_THEME_PROTOCOL, colorSchemes, css, fonts: readLocalFontAliases(record.fonts, `${path}.fonts`) });
}

/** Validate, scope and freeze a theme package. */
export function defineLocalTheme(input: LocalThemeInput): LocalThemePackage {
  const record = requireRecord(input as unknown, 'input');
  const { id, name, version } = readThemeHeader(record, '');
  const protocol = record.protocol === undefined ? LOCAL_THEME_PROTOCOL : record.protocol;
  if (protocol !== LOCAL_THEME_PROTOCOL) throw themeError('theme.protocol', `must be "${LOCAL_THEME_PROTOCOL}".`);
  const colorSchemes = readColorSchemes(record.colorSchemes, 'theme.colorSchemes');
  const resources = readStyleResources(record.css, 'theme.css');
  const families = buildFontFamilyMap(resources, name, 'theme.css');
  const css = scopeResources(resources, name, families);
  return freezePackage({
    id, name, version, protocol: LOCAL_THEME_PROTOCOL, colorSchemes, css,
    fonts: rewriteFontAliases(readLocalFontAliases(record.fonts, 'theme.fonts'), families),
  });
}

/**
 * Compose a base theme with ordered overrides under a new theme name,
 * retargeting base selectors and isolated `@font-face` families.
 */
export function composeLocalTheme(input: LocalThemeCompositionInput): LocalThemePackage {
  const record = requireRecord(input as unknown, 'input');
  const { id, name, version } = readThemeHeader(record, '');
  const base = readPackage(record.base, 'theme.base');
  const overrides = readStyleResources(record.overrides, 'theme.overrides');
  const ids = new Set(base.css.map((resource) => resource.id));
  for (const resource of overrides) {
    if (ids.has(resource.id)) throw themeError('theme.overrides', `resource "${resource.id}" is already declared by the base theme.`);
    ids.add(resource.id);
  }
  const combined = [...base.css, ...overrides];
  const families = buildFontFamilyMap(combined, name, 'theme.css');
  const css = scopeResources(combined, name, families);
  const overridesFonts = readLocalFontAliases(record.fonts, 'theme.fonts');
  const fonts = overridesFonts ? readLocalFontAliases({ ...base.fonts, ...overridesFonts }, 'theme.fonts') : base.fonts;
  return freezePackage({
    id, name, version, protocol: base.protocol, colorSchemes: base.colorSchemes, css,
    fonts: rewriteFontAliases(fonts, families),
  });
}

/** Validate and concatenate the package stylesheet in resource order. */
export function collectLocalThemeCss(theme: LocalThemePackage): string {
  return defineLocalTheme(theme).css.map((resource) => resource.css).join('\n');
}
