import { plainText } from './source-context';
import type { Diagnostic, LocalCompileOptions, LocalDocument, LocalNode, LocalValueKind, SourceRange } from '../types';
import { scanDocumentCall } from '../evaluation/expression/document-call';
import { ITERATION_NAMES } from '../evaluation/expression/syntax';
import { activeLocalFontAliases, LOCAL_TEXT_COMPONENT_ID, localTextFontChoices } from '../../contracts/font-aliases';
import { compileDocumentForAnalysis } from '../../compiler/core/semantics/document-compile';
import { readLocalCompileOptions } from '../../assemblies/default-options';
import type { LocalComponentSchema } from '../../contracts/schema-core';
import { requiresSourceAttribute } from './authoring-requirements';
import {
  closingTagOf,
  compareRanges,
  decodedAttribute,
  isIdentifierPart,
  isIdentifierStart,
  isWhitespace,
  readTagAt,
  scanInterpolationClose,
  scanTagAttributes,
  type RawAttribute,
  type RawInterpolation,
  type RawTag,
} from './authoring-syntax';
import { htmlTagEnd } from '../html/html-policy';
import { parseLocal } from '../parsing/parser';
import { authorFunctions, type AuthorFunction } from './author-functions';
import { LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2 } from '../../sdk/document-expressions';
import {
  analyzeCheckedSource,
  authoringProps,
  buildAnalysisData,
  collectInactive,
  commentRanges,
  macroDefinitions,
  sortedRange,
  validBindingName,
} from './authoring-analysis';

export interface AuthorToken {
  kind: string;
  range: SourceRange;
}

export interface AuthorBinding {
  name: string;
  declarations: SourceRange[];
  references: SourceRange[];
  declaredKind?: LocalValueKind;
}

export interface AuthorMacroDefinition {
  name: string;
  params: readonly string[];
  outputs: readonly string[];
  range: SourceRange;
  bodyRange: SourceRange;
  readonly nameRange?: SourceRange;
  readonly uses?: readonly SourceRange[];
}

export interface AuthorAnalysis {
  tokens: AuthorToken[];
  bindings: AuthorBinding[];
  diagnostics: Diagnostic[];
  functions?: readonly AuthorFunction[];
  macros?: readonly AuthorMacroDefinition[];
  theme?: string;
}

export type AuthorCompletionKind = 'tag' | 'attribute' | 'binding' | 'value';
export type AuthorCompletionWithFunctions = AuthorCompletion | (Omit<AuthorCompletion, 'kind'> & { kind: 'function' });

export interface AuthorCompletion {
  label: string;
  insertText: string;
  range: SourceRange;
  kind: AuthorCompletionKind;
  detail?: string;
  cursorOffset?: number;
}

export interface AuthorRename {
  source: string;
  edits: { range: SourceRange; text: string }[];
}

const UNSAFE_RENAME_CODES = new Set([
  'local.version.unsupported', 'local.version.malformed', 'local.version.duplicate', 'local.version.placement',
  'local.parse', 'local.interpolation', 'local.tag.unclosed', 'local.tag.mismatch',
  'local.tag.closing', 'local.tag.shape', 'local.attribute', 'local.budget',
]);
const NO_CSS_ATTR_TAGS = new Set([
  'computed', 'const', 'external', 'dataset', 'validation', 'option', 'column', 'edge', 'step',
]);

function compileDiagnostics(source: string, options?: LocalCompileOptions): Diagnostic[] {
  try { return compileDocumentForAnalysis(source, options).diagnostics; }
  catch { return []; }
}

/** Analyze syntax, declarations/references, and (by default) compiler diagnostics. */
export function analyzeLocalSource(
  source: string, options?: LocalCompileOptions,
  settings: { document?: LocalDocument; diagnostics?: boolean } = {},
): AuthorAnalysis {
  if (typeof source !== 'string') return { tokens: [], bindings: [], diagnostics: [] };
  const check = readLocalCompileOptions(options);
  const diagnostics = settings.diagnostics === false ? [] : compileDiagnostics(source, options);
  if (!check.ok) return { tokens: [], bindings: [], diagnostics };
  return analyzeCheckedSource(source, check, settings, diagnostics);
}

interface TagPrefix {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  inValue: boolean;
  currentAttribute?: RawAttribute;
  attrs: RawAttribute[];
  partialStart: number;
}

function readTagPrefix(source: string, tagStart: number, limit: number): TagPrefix | null {
  const match = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)/.exec(source.slice(tagStart, Math.min(source.length, limit + 1)));
  if (!match) return null;
  const closing = Boolean(match[1]);
  const nameEnd = tagStart + match[0].length;
  const scanned = closing
    ? { attrs: [] as RawAttribute[], selfClosing: false, openAttribute: undefined }
    : scanTagAttributes(source, nameEnd, limit);
  const inValue = scanned.openAttribute !== undefined;
  let partialStart = -1;
  if (!inValue) {
    let start = limit;
    while (start > nameEnd && /[A-Za-z0-9_-]/.test(source[start - 1])) start--;
    if (start > nameEnd && isWhitespace(source[start - 1])) partialStart = start;
  }
  return {
    name: match[2], closing, selfClosing: scanned.selfClosing, inValue,
    currentAttribute: scanned.openAttribute, attrs: scanned.attrs, partialStart,
  };
}

function findOpeningTagStart(source: string, offset: number, nodes: LocalNode[]): number {
  const starts: number[] = [];
  const collect = (list: LocalNode[]): void => {
    for (const node of list) {
      if (node.type === 'component') starts.push(node.range.start);
      if (node.type !== 'fallback' && node.children) collect(node.children);
    }
  };
  collect(nodes);
  starts.sort((a, b) => a - b);
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = starts[i];
    if (start >= offset) continue;
    const tag = readTagAt(source, start);
    if (tag && offset <= tag.end) return start;
    if (tag && tag.end < offset) break;
  }
  for (let cursor = offset; cursor > 0;) {
    const start = source.lastIndexOf('<', cursor - 1);
    if (start < 0) return -1;
    const next = source[start + 1];
    if (source[start - 1] !== '\\' && (next === '/' || isIdentifierStart(next)) && htmlTagEnd(source, start, offset, true) < 0) {
      return start;
    }
    cursor = start;
  }
  return -1;
}

function interpolationContext(source: string, offset: number): RawInterpolation | null {
  for (let from = offset; from > 0;) {
    const open = source.lastIndexOf('{{', from - 1);
    if (open < 0) return null;
    if (source[open - 1] === '\\') { from = open; continue; }
    const close = scanInterpolationClose(source, open, source.length);
    if (close >= 0 && close + 2 <= offset) { from = open; continue; }
    const end = close < 0 ? source.length : close + 2;
    return { start: open, end, innerStart: open + 2, innerEnd: close < 0 ? source.length : close };
  }
  return null;
}

function insideExpressionString(source: string, start: number, end: number): boolean {
  let quote = '';
  for (let i = start; i < end; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
  }
  return quote !== '';
}

function rangeInside(ranges: SourceRange[], offset: number): boolean {
  let low = 0, high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = ranges[mid];
    if (offset < range.start) high = mid - 1;
    else if (offset >= range.end) low = mid + 1;
    else return true;
  }
  return false;
}

/** Extend a replacement range over an existing valid suffix to avoid duplicating characters. */
function completionRange(source: string, start: number, offset: number, label: string): SourceRange {
  const prefix = source.slice(start, offset);
  const rest = prefix && label.startsWith(prefix) ? label.slice(prefix.length) : '';
  return { start, end: rest && source.startsWith(rest, offset) ? offset + rest.length : offset };
}

function fieldCompletions(source: string, offset: number, start: number, roots: LocalNode[]): AuthorCompletion[] | undefined {
  const expression = source.slice(start, offset);
  const field = /\b([a-zA-Z_]\w*)(?:\s*\[\s*\d+\s*\])?\s*\[\s*(['"])([^'"\]\n]*)$/.exec(expression);
  if (!field || insideExpressionString(expression, 0, field.index)) return;
  let target = field[1];
  if (target === 'item') {
    const callback = Array.from(expression.slice(0, field.index).matchAll(/\b(?:filter|map|sortBy|derive)\s*\(\s*(\w+)\s*,/g)).at(-1);
    if (callback) target = callback[1];
    else {
      const view = roots.find(node => (node.name === 'data-table' || node.name === 'chart')
        && node.range.start <= offset && node.range.end >= offset);
      target = /^\s*\{\{\s*(\w+)/.exec(view?.attrs?.rows ?? '')?.[1] ?? '';
    }
  }
  const declarations = new Map(roots.filter(node => node.type === 'component' && node.attrs?.name)
    .map(node => [node.attrs!.name, node]));
  const seen = new Set<string>();
  while (target && !seen.has(target)) {
    seen.add(target);
    const node = declarations.get(target);
    if (!node) return;
    if (node.name === 'dataset' && node.attrs?.types) {
      const columns = node.children?.find(child => child.type === 'table')?.children?.[0]?.children ?? [];
      const types = node.attrs.types.split(',');
      const prefix = field[3];
      return columns.map((cell, i) => ({ label: plainText(cell).trim(), detail: types[i]?.trim() }))
        .filter(column => column.label.startsWith(prefix))
        .map(column => ({
          ...column, kind: 'value', range: completionRange(source, offset - prefix.length, offset, column.label),
          insertText: column.label.replaceAll('\\', '\\\\').replaceAll(field[2], `\\${field[2]}`),
        }));
    }
    if (node.name !== 'const' && node.name !== 'computed') return;
    target = /^\s*\{\{\s*(?:(?:filter|sortBy|select|derive)\s*\(\s*)*(\w+)/.exec(node.attrs?.value ?? '')?.[1] ?? '';
  }
}

function bindingCompletions(source: string, offset: number, context: RawInterpolation, bindings: AuthorBinding[]): AuthorCompletion[] {
  if (insideExpressionString(source, context.innerStart, offset)) return [];
  let start = offset;
  while (start > context.innerStart && isIdentifierPart(source[start - 1])) start--;
  if (source[start - 1] === '.') return [];
  const prefix = source.slice(start, offset);
  if (prefix && !isIdentifierStart(prefix[0])) return [];
  return bindings.filter(b => b.name.startsWith(prefix)).map(b => ({
    label: b.name, insertText: b.name, range: completionRange(source, start, offset, b.name), kind: 'binding',
    detail: `${b.declarations.length} declaration${b.declarations.length === 1 ? '' : 's'}, ${b.references.length} reference${b.references.length === 1 ? '' : 's'}`,
  }));
}

function valueCompletions(
  source: string, offset: number, prefix: TagPrefix,
  hostComponents: readonly LocalComponentSchema[], textFonts: readonly string[] | undefined,
): AuthorCompletion[] {
  const attribute = prefix.currentAttribute;
  if (!attribute) return [];
  const prop = authoringProps(prefix.name, hostComponents)?.[attribute.name];
  if (!prop || prop.kind !== 'enum' || !prop.values) return [];
  const start = attribute.valueRange?.start ?? offset;
  const valuePrefix = source.slice(start, offset);
  const values = prefix.name === 'text' && attribute.name === 'font' && textFonts ? textFonts : prop.values;
  return values.filter(v => v.startsWith(valuePrefix)).map(v => ({
    label: v, insertText: v, range: completionRange(source, start, offset, v), kind: 'value', detail: `${attribute.name} value`,
  }));
}

function attributeCompletions(
  source: string, offset: number, prefix: TagPrefix, hostComponents: readonly LocalComponentSchema[],
): AuthorCompletion[] {
  if (prefix.closing || prefix.inValue || prefix.partialStart < 0) return [];
  const component = hostComponents.find(item => item.name === prefix.name);
  if (!component) return [];
  const partial = source.slice(prefix.partialStart, offset);
  if (partial && !/^[A-Za-z0-9_-]*$/.test(partial)) return [];
  const present = new Set(prefix.attrs.filter(a => a.nameRange.end < prefix.partialStart).map(a => a.name));
  const authorable = { ...component.props };
  if (!NO_CSS_ATTR_TAGS.has(prefix.name) && !Object.hasOwn(component.props, 'css')) {
    authorable.css = { kind: 'string', static: true };
  }
  if (prefix.name === 'counter' && !Object.hasOwn(component.props, 'action-id')) {
    authorable['action-id'] = { kind: 'string', static: true };
  }
  return Object.entries(authorable).filter(([name]) => !present.has(name) && name.startsWith(partial)).map(([name, prop]) => ({
    label: name, insertText: name, range: completionRange(source, prefix.partialStart, offset, name), kind: 'attribute',
    detail: requiresSourceAttribute(component, name, prop, present) ? `${prop.kind}, required` : prop.kind,
  }));
}

function tagCompletions(source: string, offset: number, hostComponents: readonly LocalComponentSchema[]): AuthorCompletion[] {
  const windowStart = Math.max(0, offset - 256);
  const match = /<\/?([A-Za-z][A-Za-z0-9-]*)?$/.exec(source.slice(windowStart, offset));
  if (!match) return [];
  const start = windowStart + match.index;
  if (source[start] !== '<' || source[start - 1] === '\\') return [];
  const closing = source[start + 1] === '/';
  const nameStart = start + (closing ? 2 : 1);
  if (nameStart > offset) return [];
  const partial = match[1] ?? '';
  const hostNames = (closing ? hostComponents.filter(c => c.form !== 'leaf') : hostComponents).map(c => c.name);
  const authorNames = ['css', 'javascript'].filter(name => !hostComponents.some(c => c.name === name));
  return [...hostNames, ...authorNames].filter(name => name.startsWith(partial)).map(name => {
    const isAuthor = authorNames.includes(name);
    const range = completionRange(source, nameStart, offset, name);
    return {
      label: name,
      insertText: !closing && isAuthor && source[range.end] !== '>' ? `${name}>\n\n</${name}>` : name,
      range, kind: 'tag',
      detail: closing ? 'closing tag' : isAuthor ? 'document declaration' : 'component',
    };
  });
}

function macroUseCompletions(source: string, offset: number, prefix: TagPrefix, macros: readonly AuthorMacroDefinition[]): AuthorCompletion[] {
  if (prefix.inValue) {
    if (prefix.currentAttribute?.name !== 'macro') return [];
    const start = prefix.currentAttribute.valueRange?.start ?? offset;
    return macros.filter(m => m.name.startsWith(source.slice(start, offset))).map(m => ({
      label: m.name, insertText: m.name, range: completionRange(source, start, offset, m.name),
      kind: 'value', detail: [...m.params, ...m.outputs.map(name => `bind-${name}`)].join(', '),
    }));
  }
  if (prefix.closing || prefix.partialStart < 0) return [];
  const value = prefix.attrs.find(a => a.name === 'macro' && a.valueRange)?.valueRange;
  const macro = value ? macros.find(item => item.name === decodedAttribute(source, value).text) : undefined;
  const present = new Set(prefix.attrs.filter(a => a.nameRange.end < prefix.partialStart).map(a => a.name));
  const names = macro ? [...macro.params, ...macro.outputs.map(name => `bind-${name}`)] : ['macro'];
  return names.filter(name => !present.has(name) && name.startsWith(source.slice(prefix.partialStart, offset))).map(name => ({
    label: name, insertText: name, range: completionRange(source, prefix.partialStart, offset, name),
    kind: 'attribute', detail: name.startsWith('bind-') ? 'optional output' : 'required',
  }));
}

/** Complete tags, schema attributes, enum values, and declared binding names at `offset`. */
export function completeLocalSource(
  source: string, offset: number, options: LocalCompileOptions | undefined, settings: { includeFunctions: true },
): AuthorCompletionWithFunctions[];
export function completeLocalSource(source: string, offset: number, options?: LocalCompileOptions): AuthorCompletion[];
export function completeLocalSource(
  source: string, offset: number, options?: LocalCompileOptions, settings?: { includeFunctions: true },
): AuthorCompletionWithFunctions[] {
  if (typeof source !== 'string' || !Number.isFinite(offset)) return [];
  const check = readLocalCompileOptions(options);
  if (!check.ok) return [];
  const limit = Math.max(0, Math.min(source.length, Math.floor(offset)));
  const hostComponents = [...check.schemaByName.values()];
  const parsed = parseLocal(source, options);
  const macroCalls = !check.schemaByName.has('use');
  const macros = macroDefinitions(source, parsed.nodes, check.schemaByName);
  const inactive = [...collectInactive(parsed.nodes), ...commentRanges(source, parsed.nodes)].sort((a, b) => a.start - b.start);
  if (rangeInside(inactive, limit) || (limit === source.length && inactive.some(r => r.end === limit && r.start < limit))) return [];
  const definition = macros.find(m => m.bodyRange.start <= limit && limit < m.bodyRange.end);
  const scope = definition ? parsed.nodes.find(n => n.range.start === definition.range.start)?.children ?? [] : parsed.nodes;
  const data = buildAnalysisData(source, scope, check.schemaByName);
  const bindings = definition
    ? [...data.bindings, ...definition.params.map(name => ({ name, declarations: [], references: [] }))]
    : data.bindings;

  const active = data.tokens.find(t => t.kind === 'expression' && t.range.start + 2 <= limit && limit <= t.range.end - 2)?.range;
  const interpolation = active
    ? { ...active, innerStart: active.start + 2, innerEnd: active.end - 2 }
    : interpolationContext(source, limit);
  if (interpolation && !rangeInside(inactive, interpolation.start)) {
    const fields = fieldCompletions(source, limit, interpolation.innerStart, scope);
    if (fields) return fields;
    if (!active) {
      const unclosed = parsed.diagnostics.find(d => d.code === 'local.interpolation'
        && d.range.start < interpolation.start && limit <= d.range.end && d.range.start > source.lastIndexOf('\n', limit - 1));
      if (unclosed && insideExpressionString(source, unclosed.range.start + 2, limit)) return [];
    }
    const tagStart = findOpeningTagStart(source, limit, parsed.nodes);
    let allowFunction = !!check.documentExpressions;
    if (tagStart >= 0) {
      const prefix = readTagPrefix(source, tagStart, limit);
      if (prefix?.inValue && prefix.currentAttribute) {
        const prop = authoringProps(prefix.name, hostComponents)?.[prefix.currentAttribute.name];
        if (prop?.static || (!prop && ['css', 'action-id'].includes(prefix.currentAttribute.name))) return [];
        const valueStart = prefix.currentAttribute.valueRange?.start;
        allowFunction = check.documentExpressions?.protocol === LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2
          && (prefix.name === 'const' || prefix.name === 'computed') && prefix.currentAttribute.name === 'value'
          && valueStart !== undefined && !source.slice(valueStart, interpolation.start).trim();
        if (valueStart !== undefined && source.slice(valueStart, limit).includes('&')) {
          const decoded = decodedAttribute(source, { start: interpolation.innerStart, end: limit });
          if (insideExpressionString(decoded.text, 0, decoded.text.length)) return [];
        }
      }
    }
    const items: AuthorCompletionWithFunctions[] = bindingCompletions(source, limit, interpolation, bindings);
    if (settings?.includeFunctions && allowFunction && check.documentExpressions) {
      let start = limit;
      while (start > interpolation.innerStart && isIdentifierPart(source[start - 1])) start--;
      const prefix = source.slice(start, limit);
      if (start >= interpolation.innerStart && !source.slice(interpolation.innerStart, start).trim()) {
        for (const fn of authorFunctions(check.documentExpressions)) {
          if (!fn.name.startsWith(prefix)) continue;
          const range = completionRange(source, start, limit, fn.name);
          const suffix = source.slice(range.end, interpolation.innerEnd);
          const existing = /^\s*\(/.test(suffix);
          if (active && !existing && suffix.trim()) continue;
          if (active && existing) {
            const call = scanDocumentCall(fn.name + suffix);
            if (call?.close !== undefined && (fn.name + suffix).slice(call.close + 1).trim()) continue;
          }
          items.push({
            label: fn.name, kind: 'function', range, detail: fn.signature,
            insertText: fn.name + (existing ? '' : '()'),
            ...(existing ? {} : { cursorOffset: fn.name.length + 1 }),
          });
        }
      }
    }
    return items;
  }

  const tagStart = findOpeningTagStart(source, limit, parsed.nodes);
  if (tagStart >= 0) {
    const prefix = readTagPrefix(source, tagStart, limit);
    if (prefix?.inValue) {
      if (macroCalls && prefix.name === 'use') return macroUseCompletions(source, limit, prefix, macros);
      const font = check.schemaByName.get('text')?.props.font;
      const textFonts = prefix.name === 'text' && font?.kind === 'enum'
        && check.componentByName.get('text')?.id === LOCAL_TEXT_COMPONENT_ID
        ? localTextFontChoices(activeLocalFontAliases(check.config, parsed.theme), font.values) : undefined;
      return valueCompletions(source, limit, prefix, hostComponents, textFonts);
    }
  }
  const tags = tagCompletions(source, limit, hostComponents);
  if (macroCalls || !check.schemaByName.has('macro')) {
    const match = /<(\/?)([a-z-]*)$/.exec(source.slice(Math.max(0, limit - 256), limit));
    if (match && source[limit - match[0].length - 1] !== '\\') {
      const partial = match[2];
      const start = limit - partial.length;
      if (!check.schemaByName.has('macro') && 'macro'.startsWith(partial)) {
        tags.push({ label: 'macro', kind: 'tag', insertText: 'macro', range: completionRange(source, start, limit, 'macro') });
      }
      if (macroCalls && match[1] !== '/' && 'use'.startsWith(partial)) {
        for (const macro of macros) {
          const replace = completionRange(source, start, limit, 'use');
          if (source[replace.end] === '>') continue;
          tags.push({
            label: `use ${macro.name}`, kind: 'tag', range: replace,
            insertText: `use macro="${macro.name}"${macro.params.map(name => ` ${name}=""`).join('')}>`,
          });
        }
      }
    }
  }
  if (tags.length) return tags;
  if (tagStart >= 0) {
    const prefix = readTagPrefix(source, tagStart, limit);
    if (prefix) return macroCalls && prefix.name === 'use'
      ? macroUseCompletions(source, limit, prefix, macros)
      : attributeCompletions(source, limit, prefix, hostComponents);
  }
  return [];
}

function applyEdits(source: string, edits: readonly { range: SourceRange; text: string }[]): string {
  let result = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.range.start < cursor) continue;
    result += source.slice(cursor, edit.range.start) + edit.text;
    cursor = edit.range.end;
  }
  return result + source.slice(cursor);
}

/** Rename a declared binding and every active reference, rejecting unsafe cases. */
export function renameLocalBinding(
  source: string, oldName: string, newName: string, options?: LocalCompileOptions,
): AuthorRename {
  if (typeof source !== 'string' || typeof oldName !== 'string' || typeof newName !== 'string') {
    throw new Error('Rename requires string arguments.');
  }
  const check = readLocalCompileOptions(options);
  if (!check.ok) throw new Error('Bindings cannot be renamed with invalid compile options.');
  if (!validBindingName(newName)) {
    throw new Error(`"${newName}" is not a valid binding name. Use [A-Za-z_][A-Za-z0-9_]* and avoid reserved names.`);
  }
  const parsed = parseLocal(source, options);
  const data = buildAnalysisData(source, parsed.nodes, check.schemaByName);
  const binding = data.bindings.find(item => item.name === oldName);
  if (!binding?.declarations.length) throw new Error(`Binding "${oldName}" is not declared in this document.`);
  if (oldName === newName) return { source, edits: [] };
  if (check.documentExpressions?.functions.some(fn => fn.dependencies.some(dep => dep.name === oldName || dep.name === newName))) {
    throw new Error('A host function captures this binding. Update the host declaration before renaming it.');
  }
  if (data.bindings.some(item => item.name === newName)) throw new Error(`Binding "${newName}" already exists.`);
  if (compileDiagnostics(source, options).some(d => d.severity === 'error' && UNSAFE_RENAME_CODES.has(d.code))) {
    throw new Error('The document cannot be renamed safely while parse errors remain.');
  }
  if (data.references.some(r => r.name === oldName && r.scope === 'unknown')) {
    throw new Error('The binding cannot be renamed safely while an expression has unresolved references.');
  }
  if (ITERATION_NAMES.has(newName) && data.references.some(r => r.name === oldName && r.scope === 'iteration')) {
    throw new Error(`Binding "${newName}" would be shadowed by an iteration scope.`);
  }
  const seen = new Set<string>();
  const ranges: SourceRange[] = [];
  for (const range of [...binding.declarations, ...binding.references]) {
    const key = `${range.start}:${range.end}`;
    if (!seen.has(key)) { seen.add(key); ranges.push(sortedRange(range)); }
  }
  ranges.sort(compareRanges);
  const mathRanges = new Set(data.mathReferences.filter(item => item.name === oldName).map(item => `${item.range.start}:${item.range.end}`));
  const edits = ranges.map(range => ({
    range: sortedRange(range),
    text: mathRanges.has(`${range.start}:${range.end}`) ? `\\mathrm{${newName}}` : newName,
  }));
  const renamed = applyEdits(source, edits);
  if (compileDocumentForAnalysis(source, options).ok && !compileDocumentForAnalysis(renamed, options).ok) {
    throw new Error('Rename could not preserve all binding references; the source was left unchanged.');
  }
  return { source: renamed, edits };
}

function formatOpeningTag(source: string, tag: RawTag): string {
  const name = source.slice(tag.nameRange.start, tag.nameRange.end);
  const attrs = tag.attrs.map(attr => {
    const attrName = source.slice(attr.nameRange.start, attr.nameRange.end);
    return attr.valueRange !== undefined && attr.quoteStart !== undefined && attr.quoteEnd !== undefined
      ? `${attrName}=${source.slice(attr.quoteStart, attr.quoteEnd + 1)}`
      : attrName;
  });
  const head = attrs.length ? `<${name} ${attrs.join(' ')}` : `<${name}`;
  return tag.selfClosing ? `${head} />` : `${head}>`;
}

/** Conservatively normalize whitespace inside recognized reactive tags. */
export function formatLocalSource(source: string, options?: LocalCompileOptions): string {
  if (typeof source !== 'string' || !readLocalCompileOptions(options).ok) return source;
  let compiled: ReturnType<typeof compileDocumentForAnalysis>;
  try { compiled = compileDocumentForAnalysis(source, options); }
  catch { return source; }
  if (compiled.diagnostics.some(d => d.severity === 'error')) return source;
  const edits: { range: SourceRange; text: string }[] = [];
  const push = (start: number, end: number, text: string): void => {
    if (text !== source.slice(start, end)) edits.push({ range: { start, end }, text });
  };
  const visit = (nodes: LocalNode[]): void => {
    for (const node of nodes) {
      if ((node.type === 'component' || node.type === 'hostComponent') && node.name) {
        const tag = readTagAt(source, node.range.start);
        if (tag && !tag.closing && !/[\r\n]/.test(source.slice(tag.start, tag.end))) {
          push(tag.start, tag.end, formatOpeningTag(source, tag));
        }
        const close = tag && closingTagOf(source, node, tag.end);
        if (close && !/[\r\n]/.test(source.slice(close.start, close.end))) {
          push(close.start, close.end, `</${source.slice(close.nameRange.start, close.nameRange.end)}>`);
        }
      }
      if (node.type !== 'fallback' && node.children) visit(node.children);
    }
  };
  visit(parseLocal(source, options).nodes);
  edits.sort((a, b) => compareRanges(a.range, b.range));
  return applyEdits(source, edits);
}
