import { plainText } from './source-context';
import type {
  Diagnostic,
  LocalCompileOptions,
  LocalDocument,
  LocalNode,
  LocalValueKind,
  SourceRange,
} from '../types';
import { scanDocumentCall } from '../evaluation/expression/document-call';
import { ITERATION_NAMES } from '../evaluation/expression/syntax';
import { activeLocalFontAliases, LOCAL_TEXT_COMPONENT_ID, localTextFontChoices } from '../../contracts/font-aliases';
import { compileDocumentForAnalysis } from '../../compiler/core/semantics/document-compile';
import { readLocalCompileOptions } from '../../assemblies/default-options';
import type { LocalComponentSchema } from '../../contracts/schema-core';
import { requiresSourceAttribute } from './authoring-requirements';
import {
  closingTagOf,
  decodedAttribute,
  isIdentifierPart,
  isIdentifierStart,
  isWhitespace,
  quotedAttributeEnd,
  readTagAt,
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
  macroDefinitions,
  validBindingName,
  sortedRange,
  collectInactive,
  commentRanges,
  authoringProps,
  buildAnalysisData,
} from './authoring-analysis';

export interface AuthorToken {
  kind: string;
  range: SourceRange;
}

export interface AuthorBinding {
  name: string;
  declarations: SourceRange[];
  references: SourceRange[];
  /** Single schema-declared input kind, when checking document function arguments. */
  declaredKind?: LocalValueKind;
}

export interface AuthorMacroDefinition {
  name: string;
  params: readonly string[];
  outputs: readonly string[];
  range: SourceRange;
  bodyRange: SourceRange;
  /** Exact UTF-16 range of the macro name in `<macro name="...">`. */
  readonly nameRange?: SourceRange;
  /** Exact UTF-16 ranges of every `<use macro="...">` reference to this macro. */
  readonly uses?: readonly SourceRange[];
}

export interface AuthorAnalysis {
  tokens: AuthorToken[];
  bindings: AuthorBinding[];
  diagnostics: Diagnostic[];
  /** Host-declared signatures and their source calls. Absent with no contract. */
  functions?: readonly AuthorFunction[];
  macros?: readonly AuthorMacroDefinition[];
  /** Explicit source theme, when present. */
  theme?: string;
}

export type AuthorCompletionKind = 'tag' | 'attribute' | 'binding' | 'value';
/** New completion kinds require an explicit opt-in to preserve exhaustive maps. */
export type AuthorCompletionWithFunctions = AuthorCompletion | (Omit<AuthorCompletion, 'kind'> & { kind: 'function' });

export interface AuthorCompletion {
  label: string;
  insertText: string;
  range: SourceRange;
  kind: AuthorCompletionKind;
  detail?: string;
  /** UTF-16 position within insertText, e.g. between call parentheses. */
  cursorOffset?: number;
}

export interface AuthorRename {
  source: string;
  edits: { range: SourceRange; text: string }[];
}

const UNSAFE_RENAME_CODES = new Set([
  'local.version.unsupported', 'local.version.malformed', 'local.version.duplicate', 'local.version.placement',
  'local.parse',
  'local.interpolation',
  'local.tag.unclosed',
  'local.tag.mismatch',
  'local.tag.closing',
  'local.tag.shape',
  'local.attribute',
  'local.budget',
]);

function compileDiagnostics(source: string, options?: LocalCompileOptions): Diagnostic[] {
  try {
    return compileDocumentForAnalysis(source, options).diagnostics;
  } catch {
    // A compiler defect must not make the editor unusable; the caller still
    // gets an empty analysis rather than a rejected promise/exception.
    return [];
  }
}

function validAuthoringOptions(options: LocalCompileOptions | undefined): boolean {
  return readLocalCompileOptions(options).ok;
}

/**
 * Analyze syntax, declarations/references and (by default) compiler diagnostics.
 * A supplied document must come from the same source and compile options;
 * stale-source documents are ignored. Editors with separate diagnostics may
 * omit their compilation via `diagnostics: false`.
 */
export function analyzeLocalSource(source: string, options?: LocalCompileOptions,
  settings: {document?: LocalDocument; diagnostics?: boolean} = {}): AuthorAnalysis {
  if (typeof source !== 'string') return { tokens: [], bindings: [], diagnostics: [] };
  const check = readLocalCompileOptions(options);
  const diagnostics = settings.diagnostics === false ? [] : compileDiagnostics(source, options);
  if (!check.ok) return { tokens: [], bindings: [], diagnostics };
  return analyzeCheckedSource(source, check, settings, diagnostics);
}

interface PrefixAttribute extends RawAttribute {
  nameStart: number;
  nameEnd: number;
}

interface TagPrefix {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  inValue: boolean;
  currentAttribute?: PrefixAttribute;
  attrs: PrefixAttribute[];
  partialStart: number;
}

function readTagPrefix(source: string, tagStart: number, limit: number): TagPrefix | null {
  const match = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)/.exec(source.slice(tagStart, Math.min(source.length, limit + 1)));
  if (!match) return null;
  const closing = Boolean(match[1]);
  const name = match[2];
  const nameEnd = tagStart + match[0].length;
  const attrs: PrefixAttribute[] = [];
  let inValue = false;
  let currentAttribute: PrefixAttribute | undefined;
  let selfClosing = false;
  if (!closing) {
    let cursor = nameEnd;
    while (cursor < limit) {
      while (cursor < limit && isWhitespace(source[cursor])) cursor += 1;
      if (cursor >= limit) break;
      if (source[cursor] === '/') {
        selfClosing = true;
        cursor += 1;
        continue;
      }
      const attrMatch = /^[A-Za-z][A-Za-z0-9_-]*/.exec(source.slice(cursor, limit));
      if (!attrMatch) {
        cursor += 1;
        continue;
      }
      const attrName = attrMatch[0];
      const nameStart = cursor;
      cursor += attrName.length;
      const nameEndAttr = cursor;
      let lookahead = cursor;
      while (lookahead < limit && isWhitespace(source[lookahead])) lookahead += 1;
      if (source[lookahead] !== '=') {
        attrs.push({ name: attrName, nameStart, nameEnd: nameEndAttr, nameRange: { start: nameStart, end: nameEndAttr } });
        cursor = nameEndAttr;
        continue;
      }
      cursor = lookahead + 1;
      while (cursor < limit && isWhitespace(source[cursor])) cursor += 1;
      const quote = source[cursor];
      if (quote === '"' || quote === "'") {
        const quoteStart = cursor;
        const valueStart = cursor + 1;
        const close = quotedAttributeEnd(source, quote, valueStart, limit);
        if (close < 0) {
          const attribute: PrefixAttribute = {
            name: attrName,
            nameStart,
            nameEnd: nameEndAttr,
            nameRange: { start: nameStart, end: nameEndAttr },
            valueRange: { start: valueStart, end: limit },
            quoteStart,
            quoteEnd: limit,
          };
          attrs.push(attribute);
          currentAttribute = attribute;
          inValue = true;
          cursor = limit;
          break;
        }
        attrs.push({
          name: attrName,
          nameStart,
          nameEnd: nameEndAttr,
          nameRange: { start: nameStart, end: nameEndAttr },
          valueRange: { start: valueStart, end: close },
          quoteStart,
          quoteEnd: close,
        });
        cursor = close + 1;
        continue;
      }
      const valueStart = cursor;
      while (cursor < limit && !isWhitespace(source[cursor])) cursor += 1;
      attrs.push({
        name: attrName,
        nameStart,
        nameEnd: nameEndAttr,
        nameRange: { start: nameStart, end: nameEndAttr },
        valueRange: { start: valueStart, end: cursor },
        unquoted: true,
      });
    }
  }

  let partialStart = -1;
  if (!inValue) {
    let start = limit;
    while (start > nameEnd && /[A-Za-z0-9_-]/.test(source[start - 1])) start -= 1;
    if (start > nameEnd && isWhitespace(source[start - 1])) partialStart = start;
  }
  return { name, closing, selfClosing, inValue, currentAttribute, attrs, partialStart };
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
  for (let index = starts.length - 1; index >= 0; index -= 1) {
    const start = starts[index];
    if (start >= offset) continue;
    const tag = readTagAt(source, start);
    if (tag && offset <= tag.end) return start;
    if (tag && tag.end < offset) break;
  }
  // An unfinished tag has no node. Walk back to the nearest unclosed `<`.
  let cursor = offset;
  while (cursor > 0) {
    const start = source.lastIndexOf('<', cursor - 1);
    if (start < 0) return -1;
    if (source[start - 1] === '\\') {
      cursor = start;
      continue;
    }
    const next = source[start + 1];
    if (next !== '/' && !isIdentifierStart(next)) {
      cursor = start;
      continue;
    }
    if (htmlTagEnd(source, start, offset, true) >= 0) {
      cursor = start;
      continue;
    }
    return start;
  }
  return -1;
}

function interpolationContext(source: string, offset: number): RawInterpolation | null {
  let from = offset;
  while (from > 0) {
    const open = source.lastIndexOf('{{', from - 1);
    if (open < 0) return null;
    if (source[open - 1] === '\\') {
      from = open;
      continue;
    }
    let quote = '';
    let cursor = open + 2;
    let close = -1;
    for (; cursor < source.length - 1; cursor += 1) {
      const character = source[cursor];
      if (quote) {
        if (character === '\\') cursor += 1;
        else if (character === quote) quote = '';
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '}' && source[cursor + 1] === '}') {
        close = cursor;
        break;
      }
    }
    if (close >= 0 && close + 2 <= offset) {
      from = open;
      continue;
    }
    return { start: open, end: close < 0 ? source.length : close + 2, innerStart: open + 2, innerEnd: close < 0 ? source.length : close };
  }
  return null;
}

function insideExpressionString(source: string, start: number, end: number): boolean {
  let quote = '';
  for (let index = start; index < end; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
    }
  }
  return quote !== '';
}

function rangeInside(ranges: SourceRange[], offset: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle];
    if (offset < range.start) high = middle - 1;
    else if (offset >= range.end) low = middle + 1;
    else return true;
  }
  return false;
}

/** Extend a replacement range over an existing valid suffix, not arbitrary text. */
function completionRange(source: string, start: number, offset: number, label: string): SourceRange {
  const prefix = source.slice(start, offset);
  const rest = prefix && label.startsWith(prefix) ? label.slice(prefix.length) : '';
  const end = rest && source.startsWith(rest, offset) ? offset + rest.length : offset;
  return { start, end };
}


/** Resolve the row source without evaluating controls or requiring a complete expression. */
function fieldCompletions(source: string, offset: number, start: number, roots: LocalNode[]): AuthorCompletion[] | undefined {
  const expression = source.slice(start, offset);
  const field = /\b([a-zA-Z_]\w*)(?:\s*\[\s*\d+\s*\])?\s*\[\s*(['"])([^'"\]\n]*)$/.exec(expression);
  if (!field || insideExpressionString(expression, 0, field.index)) return;
  let target = field[1];
  if (target === 'item') {
    const callbacks = expression.slice(0, field.index).matchAll(/\b(?:filter|map|sortBy)\s*\(\s*(\w+)\s*,/g);
    const callback = Array.from(callbacks).at(-1);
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
          insertText: column.label.replaceAll('\\', '\\\\').replaceAll(field[2], '\\' + field[2]),
        }));
    }
    if (node.name !== 'const' && node.name !== 'computed') return;
    target = /^\s*\{\{\s*(?:(?:filter|sortBy)\s*\(\s*)*(\w+)/.exec(node.attrs?.value ?? '')?.[1] ?? '';
  }
}

function bindingCompletions(source: string, offset: number, context: RawInterpolation, bindings: AuthorBinding[]): AuthorCompletion[] {
  if (insideExpressionString(source, context.innerStart, offset)) return [];
  let start = offset;
  while (start > context.innerStart && isIdentifierPart(source[start - 1])) start -= 1;
  if (source[start - 1] === '.') return [];
  const prefix = source.slice(start, offset);
  if (prefix && !isIdentifierStart(prefix[0])) return [];
  return bindings
    .filter((binding) => binding.name.startsWith(prefix))
    .map((binding) => ({
      label: binding.name,
      insertText: binding.name,
      range: completionRange(source, start, offset, binding.name),
      kind: 'binding' as const,
      detail: `${binding.declarations.length} declaration${binding.declarations.length === 1 ? '' : 's'}, ${binding.references.length} reference${binding.references.length === 1 ? '' : 's'}`,
    }));
}

function valueCompletions(source: string, offset: number, prefix: TagPrefix,
  hostComponents: readonly LocalComponentSchema[], textFonts: readonly string[] | undefined): AuthorCompletion[] {
  const attribute = prefix.currentAttribute;
  if (!attribute) return [];
  const prop = authoringProps(prefix.name, hostComponents)?.[attribute.name];
  if (!prop || prop.kind !== 'enum' || !prop.values) return [];
  const valueStart = attribute.valueRange?.start ?? offset;
  const valuePrefix = source.slice(valueStart, offset);
  const values = prefix.name === 'text' && attribute.name === 'font' && textFonts ? textFonts : prop.values;
  return values
    .filter((value) => value.startsWith(valuePrefix))
    .map((value) => ({
      label: value,
      insertText: value,
      range: completionRange(source, valueStart, offset, value),
      kind: 'value' as const,
      detail: `${attribute.name} value`,
    }));
}

function attributeCompletions(source: string, offset: number, prefix: TagPrefix,
  hostComponents: readonly LocalComponentSchema[]): AuthorCompletion[] {
  if (prefix.closing || prefix.inValue || prefix.partialStart < 0) return [];
  const component = hostComponents.find(item => item.name === prefix.name);
  if (!component) return [];
  const { props } = component;
  const partial = source.slice(prefix.partialStart, offset);
  if (partial && !/^[A-Za-z0-9_-]*$/.test(partial)) return [];
  const present = new Set(
    prefix.attrs
      .filter((attribute) => attribute.nameEnd < prefix.partialStart)
      .map((attribute) => attribute.name),
  );
  const authorable = { ...props };
  if (!['computed', 'const', 'external', 'dataset', 'validation', 'option', 'column', 'edge', 'step'].includes(prefix.name)
    && !Object.hasOwn(props, 'css')) {
    authorable.css = { kind: 'string', static: true };
  }
  if (prefix.name === 'counter' && !Object.hasOwn(props, 'action-id')) {
    authorable['action-id'] = { kind: 'string', static: true };
  }
  return Object.entries(authorable)
    .filter(([name]) => !present.has(name) && name.startsWith(partial))
    .map(([name, prop]) => ({
      label: name,
      insertText: name,
      range: completionRange(source, prefix.partialStart, offset, name),
      kind: 'attribute' as const,
      detail: requiresSourceAttribute(component, name, prop, present) ? `${prop.kind}, required` : prop.kind,
    }));
}

function tagCompletions(source: string, offset: number,
  hostComponents: readonly LocalComponentSchema[]): AuthorCompletion[] {
  const windowStart = Math.max(0, offset - 256);
  const slice = source.slice(windowStart, offset);
  const match = /<\/?([A-Za-z][A-Za-z0-9-]*)?$/.exec(slice);
  if (!match) return [];
  const start = windowStart + match.index;
  if (source[start] !== '<' || source[start - 1] === '\\') return [];
  const closing = source[start + 1] === '/';
  const nameStart = start + (closing ? 2 : 1);
  if (nameStart > offset) return [];
  const partial = match[1] ?? '';
  // All names and shapes come from the same registry snapshot as parsing.
  const hostNames = closing
    ? hostComponents.filter((component) => component.form !== 'leaf').map((component) => component.name)
    : hostComponents.map((component) => component.name);
  const authorNames = ['css', 'javascript'].filter(name => !hostComponents.some(component => component.name === name));
  return [...hostNames, ...authorNames]
    .filter((name) => name.startsWith(partial))
    .map((name) => ({
      label: name,
      insertText: !closing && authorNames.includes(name)
        && source[completionRange(source, nameStart, offset, name).end] !== '>'
        ? `${name}>\n\n</${name}>`
        : name,
      range: completionRange(source, nameStart, offset, name),
      kind: 'tag' as const,
      detail: closing ? 'closing tag' : authorNames.includes(name) ? 'document declaration' : 'component',
    }));
}

function macroUseCompletions(source: string, offset: number, prefix: TagPrefix,
  macros: readonly AuthorMacroDefinition[]): AuthorCompletion[] {
  if (prefix.inValue) {
    if (prefix.currentAttribute?.name !== 'macro') return [];
    const start = prefix.currentAttribute.valueRange?.start ?? offset;
    return macros.filter(macro => macro.name.startsWith(source.slice(start, offset))).map(macro => ({
      label: macro.name, insertText: macro.name, range: completionRange(source, start, offset, macro.name),
      kind: 'value', detail: [...macro.params, ...macro.outputs.map(name => 'bind-' + name)].join(', '),
    }));
  }
  if (prefix.closing || prefix.partialStart < 0) return [];
  const macroAttribute = prefix.attrs.find(attr => attr.name === 'macro' && attr.valueRange);
  const value = macroAttribute?.valueRange;
  const macro = value ? macros.find(item => item.name === decodedAttribute(source, value).text) : undefined;
  const present = new Set(prefix.attrs.filter(attr => attr.nameEnd < prefix.partialStart).map(attr => attr.name));
  const names = macro ? [...macro.params, ...macro.outputs.map(name => 'bind-' + name)] : ['macro'];
  return names.filter(name => !present.has(name) && name.startsWith(source.slice(prefix.partialStart, offset))).map(name => ({
    label: name, insertText: name, range: completionRange(source, prefix.partialStart, offset, name),
    kind: 'attribute', detail: name.startsWith('bind-') ? 'optional output' : 'required',
  }));
}

/**
 * Complete tags, schema attributes, enum values and declared binding names at
 * `offset`. Replacement ranges cover an already-typed valid suffix so applying
 * a suggestion never duplicates letters. Inactive regions yield no results.
 */
export function completeLocalSource(
  source: string, offset: number, options: LocalCompileOptions | undefined, settings: { includeFunctions: true },
): AuthorCompletionWithFunctions[];
export function completeLocalSource(source: string, offset: number, options?: LocalCompileOptions): AuthorCompletion[];
export function completeLocalSource(
  source: string,
  offset: number,
  options?: LocalCompileOptions,
  settings?: { includeFunctions: true },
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
  if (rangeInside(inactive, limit) || (limit === source.length && inactive.some(range => range.end === limit && range.start < limit))) return [];
  const definition = macros.find(macro => macro.bodyRange.start <= limit && limit < macro.bodyRange.end);
  const scope = definition ? parsed.nodes.find(node => node.range.start === definition.range.start)?.children ?? [] : parsed.nodes;
  const data = buildAnalysisData(source, scope, check.schemaByName);
  const bindings = definition
    ? [...data.bindings, ...definition.params.map(name => ({ name, declarations: [], references: [] }))]
    : data.bindings;

  // Recover the actual outer expression before consulting the editing
  // fallback. A literal "{{" in its string argument is never a new call.
  const active = data.tokens.find(t => t.kind === 'expression'
    && t.range.start + 2 <= limit && limit <= t.range.end - 2)?.range;
  const interpolation = active
    ? { ...active, innerStart: active.start + 2, innerEnd: active.end - 2 }
    : interpolationContext(source, limit);
  if (interpolation && !rangeInside(inactive, interpolation.start)) {
    const fields = fieldCompletions(source, limit, interpolation.innerStart, scope);
    if (fields) return fields;
    if (!active) {
      const unclosed = parsed.diagnostics.find(d => d.code === 'local.interpolation'
        && d.range.start < interpolation.start && limit <= d.range.end
        && d.range.start > source.lastIndexOf('\n', limit - 1));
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
            const expression = fn.name + suffix;
            const call = scanDocumentCall(expression);
            if (call?.close !== undefined && expression.slice(call.close + 1).trim()) continue;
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
      const text = check.schemaByName.get('text');
      const font = text?.props.font;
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
      const closing = match[1] === '/';
      const partial = match[2];
      const start = limit - partial.length;
      if (!check.schemaByName.has('macro') && 'macro'.startsWith(partial)) {
        tags.push({ label: 'macro', kind: 'tag', insertText: 'macro', range: completionRange(source, start, limit, 'macro') });
      }
      if (macroCalls && !closing && 'use'.startsWith(partial)) for (const macro of macros) {
        const replace = completionRange(source, start, limit, 'use');
        if (source[replace.end] === '>') continue;
        const args = macro.params.map(name => ' ' + name + '=""').join('');
        tags.push({
          label: 'use ' + macro.name, kind: 'tag', range: replace,
          insertText: 'use macro="' + macro.name + '"' + args + '>',
        });
      }
    }
  }
  if (tags.length > 0) return tags;
  if (tagStart >= 0) {
    const prefix = readTagPrefix(source, tagStart, limit);
    if (prefix) {
      if (macroCalls && prefix.name === 'use') return macroUseCompletions(source, limit, prefix, macros);
      return attributeCompletions(source, limit, prefix, hostComponents);
    }
  }
  return [];
}

function applyEdits(source: string, edits: { range: SourceRange; text: string }[]): string {
  let result = '';
  let cursor = 0;
  for (const edit of edits) {
    result += source.slice(cursor, edit.range.start) + edit.text;
    cursor = edit.range.end;
  }
  return result + source.slice(cursor);
}

/**
 * Rename a declared binding and every active reference. Literal attribute
 * text, Markdown text, strings inside expressions, code, display math, comments
 * and fallback regions are preserved. Plot parameters retain their computed
 * meaning. Invalid names, collisions and structural
 * parse failures are rejected.
 */
export function renameLocalBinding(
  source: string,
  oldName: string,
  newName: string,
  options?: LocalCompileOptions,
): AuthorRename {
  if (typeof source !== 'string' || typeof oldName !== 'string' || typeof newName !== 'string') {
    throw new Error('Rename requires string arguments.');
  }
  const check = readLocalCompileOptions(options);
  if (!check.ok) {
    throw new Error('Bindings cannot be renamed with invalid compile options.');
  }
  if (!validBindingName(newName)) {
    throw new Error(`"${newName}" is not a valid binding name. Use [A-Za-z_][A-Za-z0-9_]* and avoid reserved names.`);
  }
  const parsed = parseLocal(source, options);
  const data = buildAnalysisData(source, parsed.nodes, check.schemaByName);
  const binding = data.bindings.find((item) => item.name === oldName);
  if (!binding || binding.declarations.length === 0) {
    throw new Error(`Binding "${oldName}" is not declared in this document.`);
  }
  if (oldName === newName) return { source, edits: [] };
  if (check.documentExpressions?.functions.some(fn => fn.dependencies.some(dep => dep.name === oldName || dep.name === newName))) {
    throw new Error('A host function captures this binding. Update the host declaration before renaming it.');
  }
  if (data.bindings.some((item) => item.name === newName)) {
    throw new Error(`Binding "${newName}" already exists.`);
  }
  const unsafe = compileDiagnostics(source, options).some(
    (diagnostic) => diagnostic.severity === 'error' && UNSAFE_RENAME_CODES.has(diagnostic.code),
  );
  if (unsafe) {
    throw new Error('The document cannot be renamed safely while parse errors remain.');
  }
  if (data.references.some(reference => reference.name === oldName && reference.scope === 'unknown')) {
    throw new Error('The binding cannot be renamed safely while an expression has unresolved references.');
  }
  if (ITERATION_NAMES.has(newName)
    && data.references.some(reference => reference.name === oldName && reference.scope === 'iteration')) {
    throw new Error(`Binding "${newName}" would be shadowed by an iteration scope.`);
  }
  const seen = new Set<string>();
  const ranges: SourceRange[] = [];
  for (const range of [...binding.declarations, ...binding.references]) {
    const key = `${range.start}:${range.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push(sortedRange(range));
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const mathRanges = new Set(data.mathReferences.filter(item => item.name === oldName).map(item => `${item.range.start}:${item.range.end}`));
  const edits = ranges.map((range) => ({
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
  const attrs = tag.attrs.map((attribute) => {
    const attrName = source.slice(attribute.nameRange.start, attribute.nameRange.end);
    if (attribute.valueRange === undefined) return attrName;
    if (attribute.quoteStart !== undefined && attribute.quoteEnd !== undefined) {
      return `${attrName}=${source.slice(attribute.quoteStart, attribute.quoteEnd + 1)}`;
    }
    return attrName;
  });
  const head = attrs.length > 0 ? `<${name} ${attrs.join(' ')}` : `<${name}`;
  return tag.selfClosing ? `${head} />` : `${head}>`;
}

/**
 * Conservatively normalize whitespace inside recognized reactive tags:
 * single spaces between attributes, no spaces around `=`, no space before `>`,
 * canonical closing tags. Quotes, attribute order and values are untouched.
 * Markdown, newlines, indentation, code, math and fallback regions are not
 * modified. Any compile error leaves the document unchanged.
 */
export function formatLocalSource(source: string, options?: LocalCompileOptions): string {
  if (typeof source !== 'string') return source;
  if (!validAuthoringOptions(options)) return source;
  let compiled: ReturnType<typeof compileDocumentForAnalysis>;
  try {
    compiled = compileDocumentForAnalysis(source, options);
  } catch {
    return source;
  }
  if (compiled.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) return source;
  const parsed = parseLocal(source, options);
  const edits: { start: number; end: number; text: string }[] = [];

  const visit = (nodes: LocalNode[]): void => {
    for (const node of nodes) {
      if ((node.type === 'component' || node.type === 'hostComponent') && node.name) {
        const tag = readTagAt(source, node.range.start);
        if (tag && !tag.closing && !/[\r\n]/.test(source.slice(tag.start, tag.end))) {
          const text = formatOpeningTag(source, tag);
          if (text !== source.slice(tag.start, tag.end)) {
            edits.push({ start: tag.start, end: tag.end, text });
          }
        }
        if (tag) {
          const close = closingTagOf(source, node, tag.end);
          if (close && !/[\r\n]/.test(source.slice(close.start, close.end))) {
            const name = source.slice(close.nameRange.start, close.nameRange.end);
            const text = `</${name}>`;
            if (text !== source.slice(close.start, close.end)) {
              edits.push({ start: close.start, end: close.end, text });
            }
          }
        }
      }
      if (node.type !== 'fallback' && node.children) visit(node.children);
    }
  };
  visit(parsed.nodes);

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let result = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    result += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return result + source.slice(cursor);
}
