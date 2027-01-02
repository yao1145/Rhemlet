/**
 * Author CSS sanitization and scoping for independent documents.
 * Pure string work (safe in Node SSR, Workers, and browsers).
 */

const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;

/** Attribute marking a mounted document root that bounds nested `@scope` rules. */
export const LOCAL_AUTHOR_DOCUMENT_MARKER = '[data-rhm-document]';

const UNSAFE_VALUE_TOKENS = [
  '@import', 'expression(', 'javascript:', 'vbscript:',
  '-moz-binding', 'behavior:', 'image-set(', '-webkit-image-set(',
] as const;

const SCOPED_AT_RULES = new Set(['media', 'supports', 'container', 'starting-style']);
const GLOBAL_AT_RULES = new Set([
  'import', 'charset', 'namespace', 'font-face', 'font-feature-values',
  'font-palette-values', 'keyframes', '-webkit-keyframes', 'page', 'property',
  'counter-style', 'viewport', 'custom-media', 'custom-selector', 'position-try',
  'layer', 'scope',
]);

const MAX_SCOPE_DEPTH = 4;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const REACT_KEY = /^(?:--[\w-]+|[A-Za-z][\w$]*)$/;
const PROPERTY = /^(?:--[A-Za-z0-9_-]+|-{0,2}[A-Za-z][A-Za-z0-9-]*)$/;

export interface AuthorCssDeclaration {
  readonly property: string;
  readonly value: string;
  readonly important: boolean;
}

interface CssChunk {
  readonly prelude: string;
  readonly block: string | null;
  readonly start: number;
  readonly blockStart: number;
}

/** Split a component `css` attribute into React style keys following CSS cascade order. */
export function parseAuthorDeclarations(source: string): Readonly<Record<string, string>> {
  const declarations: Record<string, string> = {};
  const important: Record<string, boolean> = {};
  for (const part of splitTopLevel(stripComments(source), ';')) {
    const declaration = readDeclaration(part);
    if (!declaration) continue;
    const key = reactPropertyName(declaration.property);
    if (!key || !REACT_KEY.test(key) || (important[key] && !declaration.important)) continue;
    important[key] = declaration.important;
    // Delete first so a winning declaration moves to its source position.
    delete declarations[key];
    declarations[key] = declaration.important ? `${declaration.value} !important` : declaration.value;
  }
  return Object.freeze(declarations);
}

/** Serialize repeated declarations that a React style object cannot represent. */
export function serializeAuthorDeclarationFallbacks(source: string): string | undefined {
  const declarations: string[] = [];
  const properties = new Set<string>();
  let repeated = false;
  for (const part of splitTopLevel(stripComments(source), ';')) {
    const declaration = readDeclaration(part);
    if (!declaration) continue;
    repeated ||= properties.has(declaration.property);
    properties.add(declaration.property);
    declarations.push(`${declaration.property}:${declaration.value}${declaration.important ? ' !important' : ''};`);
  }
  return repeated ? declarations.join('') : undefined;
}

/** Split a serialized declaration value from its `!important` suffix. */
export function parseAuthorPriority(value: string): { value: string; important: boolean } {
  const trimmed = value.trim();
  const match = /^([\s\S]*?)\s*!\s*important\s*$/i.exec(trimmed);
  return match ? { value: match[1].trimEnd(), important: true } : { value: trimmed, important: false };
}

/** Scope an author stylesheet to one mounted document using `@scope`. */
export function scopeAuthorStyles(source: string, selector?: string): string {
  const root = selector === undefined ? ':scope' : normalizeScopeSelector(selector);
  if (!root) return '';
  const rules = scopeBlocks(source, 0);
  if (!rules.length) return '';
  const start = selector === undefined ? '' : ` (${root})`;
  return safeForStyleText(`@scope${start} to (${root} ${LOCAL_AUTHOR_DOCUMENT_MARKER}) {\n${indent(rules.join('\n'))}\n}`);
}

/** Locate unsupported global rules without rewriting comments or line endings. */
export function unsupportedAuthorCssRules(source: string, maxIssues: number) {
  const issues: { name: string; start: number; end: number }[] = [];
  const collect = (text: string, offset: number, depth: number): void => {
    if (depth > MAX_SCOPE_DEPTH) return;
    for (const chunk of readChunks(text)) {
      if (issues.length >= maxIssues) return;
      const name = /^@([A-Za-z-]+)/.exec(chunk.prelude)?.[1];
      if (!name) continue;
      const lower = name.toLowerCase();
      if (GLOBAL_AT_RULES.has(lower)) {
        const start = offset + chunk.start;
        issues.push({ name, start, end: start + name.length + 1 });
      } else if (SCOPED_AT_RULES.has(lower) && chunk.block !== null) {
        collect(chunk.block, offset + chunk.blockStart, depth + 1);
      }
    }
  };
  collect(source, 0, 0);
  return issues;
}

/* --------------------------------------------------------------- declaration */

function readDeclaration(text: string): AuthorCssDeclaration | null {
  const colon = firstTopLevelColon(text);
  if (colon < 1) return null;
  let property = text.slice(0, colon).trim();
  const rawValue = text.slice(colon + 1).trim();
  if (!PROPERTY.test(property) || !rawValue) return null;
  if (!property.startsWith('--')) property = property.toLowerCase();
  const parsed = parseAuthorPriority(rawValue);
  if (!safeDeclarationValue(parsed.value) || (!parsed.important && /!\s*important\b/i.test(parsed.value))) return null;
  return { property, value: parsed.value, important: parsed.important };
}

function reactPropertyName(property: string): string | null {
  if (property.startsWith('--')) return property;
  const bare = property.replace(/^-+/, '');
  if (!bare) return null;
  const camel = bare.replace(/-+([a-z0-9])/g, (_match, ch: string) => ch.toUpperCase());
  return property.startsWith('-') ? camel.charAt(0).toUpperCase() + camel.slice(1) : camel;
}

function hasUnsafeCssFragment(decoded: string): boolean {
  const lower = decoded.toLowerCase();
  if (UNSAFE_VALUE_TOKENS.some(token => lower.includes(token))) return true;
  return urlArguments(decoded).some(url => !DATA_IMAGE.test(url.replace(/\s+/g, '')));
}

function safeDeclarationValue(value: string): boolean {
  if (!value || CONTROL_CHARACTERS.test(value)) return false;
  const outer = scanOutside(value);
  return !outer.separator && !outer.unbalanced && !hasUnsafeCssFragment(decodeCssEscapes(value));
}

function scanOutside(value: string): { separator: boolean; unbalanced: boolean } {
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(value, i);
      if (end > value.length) return { separator: false, unbalanced: true };
      i = end - 1;
    } else if (ch === '(' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === ']') {
      if (--depth < 0) return { separator: true, unbalanced: true };
    } else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      return { separator: true, unbalanced: false };
    }
  }
  return { separator: false, unbalanced: depth !== 0 };
}

/** Contents of every `url(...)` occurrence, quotes removed. */
function urlArguments(value: string): string[] {
  const found: string[] = [];
  const pattern = /url\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    let i = match.index + match[0].length;
    let quote = '';
    let arg = '';
    while (i < value.length) {
      const ch = value[i];
      if (quote) {
        if (ch === '\\' && i + 1 < value.length) { arg += value[i + 1]; i += 2; continue; }
        if (ch === quote) quote = '';
        else arg += ch;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ')') break;
      else arg += ch;
      i++;
    }
    found.push(arg.trim());
  }
  return found;
}

function decodeCssEscapes(value: string): string {
  return value.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([\s\S]))/g, (_match, hex: string, ch: string) => {
    if (!hex) return ch ?? '';
    const code = Number.parseInt(hex, 16);
    return code === 0 || code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code);
  });
}

/* --------------------------------------------------------------- stylesheet */

function scopeBlocks(source: string, depth: number): string[] {
  if (depth > MAX_SCOPE_DEPTH) return [];
  const rules: string[] = [];
  for (const chunk of readChunks(stripComments(source))) {
    if (chunk.block === null) continue;
    if (chunk.prelude.startsWith('@')) {
      const name = /^@([A-Za-z-]+)/.exec(chunk.prelude)?.[1]?.toLowerCase();
      if (!name || GLOBAL_AT_RULES.has(name) || !SCOPED_AT_RULES.has(name)) continue;
      const params = safeAtRuleParams(chunk.prelude.slice(name.length + 1));
      if (params === null) continue;
      const inner = scopeBlocks(chunk.block, depth + 1);
      if (inner.length) rules.push(`${params ? `@${name} ${params}` : `@${name}`} {\n${indent(inner.join('\n'))}\n}`);
      continue;
    }
    const selectors = splitTopLevel(chunk.prelude, ',').map(s => s.trim()).filter(scopedSelector);
    if (!selectors.length) continue;
    const declarations = splitTopLevel(chunk.block, ';')
      .map(readDeclaration)
      .filter((d): d is AuthorCssDeclaration => d !== null)
      .map(d => `${d.property}: ${d.value}${d.important ? ' !important' : ''};`);
    if (declarations.length) rules.push(`${selectors.join(', ')} {\n${indent(declarations.join('\n'))}\n}`);
  }
  return rules;
}

function scopedSelector(selector: string): boolean {
  if (selector === '' || selector.length > 512) return false;
  if (/[{}@;\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(selector)) return false;
  const decoded = decodeCssEscapes(selector);
  return !/:root\b/i.test(decoded)
    && !/(^|[\s>+~,])(?:html|body)(?:$|[\s.#:[>+~,])/i.test(decoded);
}

function safeAtRuleParams(params: string): string | null {
  const trimmed = params.trim();
  if (!trimmed) return '';
  if (/[{}]/.test(trimmed) || CONTROL_CHARACTERS.test(trimmed)) return null;
  return hasUnsafeCssFragment(decodeCssEscapes(trimmed)) ? null : trimmed;
}

function normalizeScopeSelector(selector: string): string {
  const trimmed = selector.trim();
  if (!trimmed || trimmed.length > 512 || /[{}<>@;\u0000-\u001f\u007f]|\/\*|[\s>+~,]$/.test(trimmed)) return '';
  const open: string[] = [];
  for (const ch of trimmed) {
    if (ch === '[' || ch === '(') open.push(ch);
    else if (ch === ']' || ch === ')') {
      if (open.pop() !== (ch === ']' ? '[' : '(')) return '';
    }
  }
  return open.length ? '' : trimmed;
}

const safeForStyleText = (css: string): string =>
  css.replace(/\u0000/g, '\ufffd').replace(/<(?=\/style[\t\n\f\r />])/gi, '\\3c ');

const indent = (text: string): string =>
  text.split('\n').map(line => (line ? `  ${line}` : line)).join('\n');

/* --------------------------------------------------------------- scanning */

/** Returns index past closing quote, or `text.length + 1` when unterminated. */
function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i + 1;
  }
  return text.length + 1;
}

function commentEnd(text: string, start: number): number {
  const close = text.indexOf('*/', start + 2);
  return close < 0 ? -1 : close + 2;
}

function stripComments(source: string): string {
  let out = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const end = Math.min(source.length, skipQuoted(source, i));
      out += source.slice(i, end);
      i = end;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = commentEnd(source, i);
      i = end < 0 ? source.length : end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function scanTopLevel(text: string, stop: (ch: string, index: number) => boolean): void {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = Math.min(text.length, skipQuoted(text, i)) - 1;
    } else if (ch === '(' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && stop(ch, i)) {
      return;
    }
  }
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(text, (ch, i) => {
    if (ch === separator) { parts.push(text.slice(start, i)); start = i + 1; }
    return false;
  });
  parts.push(text.slice(start));
  return parts;
}

function firstTopLevelColon(text: string): number {
  let found = -1;
  scanTopLevel(text, (ch, i) => {
    if (ch === ':') { found = i; return true; }
    return false;
  });
  return found;
}

function blockEnd(source: string, open: number): number {
  let level = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = Math.min(source.length, skipQuoted(source, i)) - 1;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = commentEnd(source, i);
      if (end < 0) return -1;
      i = end - 1;
    } else if (ch === '{') {
      level++;
    } else if (ch === '}' && --level === 0) {
      return i;
    }
  }
  return -1;
}

/** Read a stylesheet into top-level statements and blocks while preserving raw offsets. */
function readChunks(source: string): CssChunk[] {
  const chunks: CssChunk[] = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length) {
      if (/\s/.test(source[i])) i++;
      else if (source[i] === '/' && source[i + 1] === '*') {
        const end = commentEnd(source, i);
        i = end < 0 ? source.length : end;
      } else break;
    }
    if (i >= source.length) break;
    const start = i;
    let terminator = '';
    while (i < source.length) {
      const ch = source[i];
      if (ch === '"' || ch === "'") {
        i = Math.min(source.length, skipQuoted(source, i));
      } else if (ch === '/' && source[i + 1] === '*') {
        const end = commentEnd(source, i);
        i = end < 0 ? source.length : end;
      } else if (ch === '{' || ch === ';' || ch === '}') {
        terminator = ch;
        break;
      } else {
        i++;
      }
    }
    const prelude = source.slice(start, i).trim();
    if (terminator === '{') {
      const close = blockEnd(source, i);
      if (prelude) chunks.push({ prelude, block: close < 0 ? null : source.slice(i + 1, close), start, blockStart: i + 1 });
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (prelude) chunks.push({ prelude, block: null, start, blockStart: i });
    if (!terminator) break;
    i++;
  }
  return chunks;
}
