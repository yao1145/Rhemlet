import { isMacroCall, isMacroDefinition } from '../parsing/macro-syntax';
import type { Diagnostic, LocalDocument, LocalNode, LocalValueKind, SourceRange } from '../types';
import { RESERVED_NAMES } from '../evaluation/expression/compile';
import { ITERATION_NAMES } from '../evaluation/expression/syntax';
import type { LocalComponentSchema, LocalPropSchema } from '../../contracts/schema-core';
import {
  closingTagOf,
  decodedAttribute,
  expressionIdentifiers,
  rawInterpolations,
  readTagAt,
  type IdentifierRange,
} from './authoring-syntax';
import { localLatexReferences } from '../evaluation/math/latex';
import { LOCAL_HTML_NAMES } from '../../contracts/html-names';
import { HTML_TABLE_NAMES } from '../html/html-table-names';
import { authorFunctions, recordAuthorCall, type AuthorFunction } from './author-functions';
import { LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2 } from '../../sdk/document-expressions';

import type { AuthorAnalysis, AuthorBinding, AuthorMacroDefinition, AuthorToken } from './authoring';
import type { LocalOptionCheck } from '../configuration/options-core';
import { parseDocumentSyntax, type ParsedLocal } from '../../compiler/core/syntax/document-parser';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Mirrors the compiler's repeated-name guard. */
const MAX_NAME_LENGTH = 128;
const MACRO_AUTHOR_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MACRO_AUTHOR_ARGUMENT = /^[a-z][a-z0-9]*$/;

export function macroDefinitions(source: string, nodes: readonly LocalNode[], registry: ReadonlyMap<string, LocalComponentSchema>): AuthorMacroDefinition[] {
  const definitions = new Map<string, AuthorMacroDefinition>();
  const signature = (raw = '') => [...new Set(raw.split(',').map(name => name.trim())
    .filter(name => MACRO_AUTHOR_ARGUMENT.test(name) && name.length <= MAX_NAME_LENGTH && !RESERVED_NAMES.has(name)))].slice(0, 20);
  for (const node of nodes) {
    if (!isMacroDefinition(node, registry)) continue;
    const name = node.attrs?.name ?? '';
    if (name.length > MAX_NAME_LENGTH || !MACRO_AUTHOR_NAME.test(name) || definitions.has(name)) continue;
    const opening = readTagAt(source, node.range.start);
    const closing = opening && closingTagOf(source, node, opening.end);
    if (!opening || !closing) continue;
    const nameAttribute = opening.attrs.find(attr => attr.name === 'name' && attr.valueRange);
    definitions.set(name, {
      name,
      params: signature(node.attrs?.params).filter(param => param !== 'macro'),
      outputs: signature(node.attrs?.outputs),
      range: sortedRange(node.range),
      bodyRange: { start: opening.end, end: closing.start },
      ...(nameAttribute?.valueRange ? { nameRange: sortedRange(nameAttribute.valueRange) } : {}),
    });
    if (definitions.size === 50) break;
  }
  if (definitions.size === 0) return [];
  const usesByName = new Map<string, SourceRange[]>();
  const visitUses = (list: readonly LocalNode[]): void => {
    for (const node of list) {
      if (INACTIVE_NODE_TYPES.has(node.type)) continue;
      if (isMacroCall(node, registry)) {
        const opening = readTagAt(source, node.range.start);
        const macroAttr = opening?.attrs.find(attr => attr.name === 'macro' && attr.valueRange);
        if (macroAttr?.valueRange) {
          const macroName = decodedAttribute(source, macroAttr.valueRange).text;
          if (definitions.has(macroName)) {
            const listForName = usesByName.get(macroName);
            const useRange = sortedRange(macroAttr.valueRange);
            if (listForName) listForName.push(useRange);
            else usesByName.set(macroName, [useRange]);
          }
        }
      }
      if (node.children?.length) visitUses(node.children);
    }
  };
  visitUses(nodes);
  return [...definitions.values()].map((definition) => {
    const uses = usesByName.get(definition.name);
    if (!uses?.length) return definition;
    uses.sort((left, right) => left.start - right.start || left.end - right.end);
    return { ...definition, uses };
  });
}

const INACTIVE_NODE_TYPES = new Set([
  'code', 'inlineCode', 'math', 'inlineMath', 'fallback', 'comment', 'footnoteDefinition',
  'authorCss', 'authorJavaScript', 'extendedHtmlRaw',
  // A raw-body container body is opaque source: no tags, attributes,
  // interpolations, bindings, comments or completions come from it.
  'rawBody',
]);

/** Parse-level failures leave parts of the document opaque, so renaming is unsafe. */
export function validBindingName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_NAME_LENGTH && IDENTIFIER.test(name) && !RESERVED_NAMES.has(name);
}

export function sortedRange(range: SourceRange): SourceRange {
  return { start: range.start, end: range.end };
}

interface AnalysisData {
  tokens: AuthorToken[];
  bindings: AuthorBinding[];
  references: IdentifierRange[];
  mathReferences: IdentifierRange[];
}

export function collectInactive(nodes: LocalNode[], out: SourceRange[] = []): SourceRange[] {
  for (const node of nodes) {
    if (INACTIVE_NODE_TYPES.has(node.type)) out.push(sortedRange(node.range));
    if (node.type !== 'fallback' && node.children) collectInactive(node.children, out);
  }
  return out;
}

// Comments are dropped by the public parser. Shield literal regions and tag
// attributes before recovering their source ranges for highlighting/completion.
export function commentRanges(source: string, nodes: LocalNode[]): SourceRange[] {
  const shields = collectInactive(nodes);
  const visit = (list: LocalNode[]): void => {
    for (const node of list) {
      if (node.type === 'component' || node.type === 'hostComponent') {
        const tag = readTagAt(source, node.range.start);
        if (tag) shields.push({ start: tag.start, end: tag.end });
      }
      if (node.type !== 'fallback' && node.children) visit(node.children);
    }
  };
  visit(nodes);
  shields.sort((a, b) => a.start - b.start || b.end - a.end);
  const result: SourceRange[] = [];
  let cursor = 0;
  let shieldIndex = 0;
  while (cursor < source.length) {
    const start = source.indexOf('<!--', cursor);
    if (start < 0) break;
    while (shieldIndex < shields.length && shields[shieldIndex].end <= start) shieldIndex++;
    const shield = shields[shieldIndex];
    if (shield && shield.start <= start) { cursor = shield.end; continue; }
    const close = source.indexOf('-->', start + 4);
    const end = close < 0 ? source.length : close + 3;
    result.push({ start, end });
    cursor = end;
  }
  return result;
}

export function authoringProps(name: string, hostComponents: readonly LocalComponentSchema[]): Readonly<Record<string, LocalPropSchema>> | undefined {
  return hostComponents.find(component => component.name === name)?.props;
}

export function buildAnalysisData(source: string, nodes: LocalNode[], registry: ReadonlyMap<string, LocalComponentSchema>,
  metadata?: Pick<LocalDocument, 'computations' | 'themeRange'>, functions?: AuthorFunction[]): AnalysisData {
  // Rendering removes declarations from nodes. Their source ranges let author
  // tools recover the original tags without parsing the document again.
  const recovered: LocalNode[] = [];
  if (metadata?.themeRange) recovered.push({type:'component',name:'theme',id:'author-theme',range:metadata.themeRange});
  for (const entry of Object.values(metadata?.computations ?? {})) {
    recovered.push({type:'component',name:entry.kind,id:entry.nodeId,range:entry.range});
  }
  const typedDatasets = new Set(nodes.filter(node => node.name === 'dataset' && node.attrs?.types !== undefined)
    .map(node => node.attrs!.name));
  const roots = recovered.length ? nodes.concat(recovered) : nodes;
  const visitedTags = new Set<number>();
  const tokens: AuthorToken[] = [];
  const declarations = new Map<string, SourceRange[]>();
  const declaredKinds = functions ? new Map<string, LocalValueKind>() : undefined;
  const references: IdentifierRange[] = [];
  const mathReferences: IdentifierRange[] = [];
  let macroBody = false;
  const recordReference = (reference: IdentifierRange) => {
    if (!macroBody) references.push(reference);
  };

  const addDeclaration = (name: string, range: SourceRange, kind?: LocalValueKind): void => {
    if (macroBody) return;
    if (kind) declaredKinds?.set(name, kind);
    const list = declarations.get(name);
    if (list) list.push(sortedRange(range));
    else declarations.set(name, [sortedRange(range)]);
  };

  const visitComponent = (node: LocalNode, _parent?: string): void => {
    if (visitedTags.has(node.range.start)) return;
    const tag = readTagAt(source, node.range.start);
    if (!tag || tag.closing) return;
    visitedTags.add(node.range.start);
    tokens.push({ kind: 'tag', range: sortedRange(tag.nameRange) });
    const component = registry.get(node.name!);
    const slots = component?.bindings && Object.values(component.bindings);
    for (const attribute of tag.attrs) {
      tokens.push({ kind: 'attribute', range: sortedRange(attribute.nameRange) });
      if (!attribute.valueRange) continue;
      const prop = component?.props[attribute.name];
      const macroUse = isMacroCall(node, registry);
      const bindAttribute = slots?.find(binding => binding.bind === attribute.name
        && (binding.requiresAttributes ?? []).every(name => tag.attrs.some(attr => attr.name === name)));
      const namedValue = (node.name === 'computed' || node.name === 'const' || node.name === 'external'
        || node.name === 'dataset' && node.attrs?.types !== undefined) && attribute.name === 'name';
      const rawValue = source.slice(attribute.valueRange.start, attribute.valueRange.end);
      const decoded = decodedAttribute(source, attribute.valueRange);
      if (component?.rules?.some(rule => rule.kind === 'validation-rule' && rule.fields === attribute.name)) {
        for (const match of decoded.text.matchAll(/\S+/g)) {
          if (!validBindingName(match[0])) continue;
          const range = { start: decoded.offsets[match.index], end: decoded.offsets[match.index + match[0].length] };
          recordReference({ name: match[0], range });
          tokens.push({ kind: 'binding', range });
        }
        continue;
      }
      const mappedOutput = macroUse && attribute.name.startsWith('bind-');
      const segments = (prop && !prop.static) || (macroUse && !mappedOutput && attribute.name !== 'macro')
        ? rawInterpolations(decoded.text, 0, decoded.text.length)
        : [];
      if (functions?.[0]?.protocol === LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2
        && (node.name === 'computed' || node.name === 'const') && attribute.name === 'value') {
        const open = decoded.text.search(/\S/);
        if (open >= 0 && decoded.text.startsWith('{{', open)) {
          const end = segments[0]?.innerEnd ?? decoded.text.length;
          if (!segments.length || !decoded.text.slice(segments[0].end).trim()) {
            recordAuthorCall(functions, decoded.text, open + 2, end, decoded.offsets);
          }
        }
      }
      if (segments.length > 0) {
        const rowScope = component?.rules?.some(rule => rule.kind === 'scoped-expressions'
          && rule.scope === 'row' && rule.attributes.includes(attribute.name)
          || rule.kind === 'row-values' && rule.key === attribute.name)
          && !component.rules.some(rule => rule.kind === 'options-body' && attribute.name === 'options'
            || rule.kind === 'chart-table' && attribute.name === 'rows');
        let cursor = 0;
        for (const segment of segments) {
          if (segment.start > cursor) {
            tokens.push({ kind: 'string', range: { start: decoded.offsets[cursor], end: decoded.offsets[segment.start] } });
          }
          tokens.push({ kind: 'expression', range: { start: decoded.offsets[segment.start], end: decoded.offsets[segment.end] } });
          for (const reference of expressionIdentifiers(decoded.text, segment.innerStart, segment.innerEnd, false, typedDatasets)) {
            if (rowScope && ITERATION_NAMES.has(reference.name)) continue;
            recordReference({
              ...reference,
              range: { start: decoded.offsets[reference.range.start], end: decoded.offsets[reference.range.end] },
              ...(rowScope && !reference.scope ? { scope: 'iteration' } : {}),
            });
          }
          cursor = segment.end;
        }
        if (cursor < decoded.text.length) {
          tokens.push({ kind: 'string', range: { start: decoded.offsets[cursor], end: attribute.valueRange.end } });
        }
        continue;
      }
      if ((bindAttribute || namedValue || mappedOutput) && validBindingName(rawValue)) {
        tokens.push({ kind: 'binding', range: sortedRange(attribute.valueRange) });
        addDeclaration(rawValue, attribute.valueRange, bindAttribute?.kind);
      } else if (attribute.valueRange.end > attribute.valueRange.start) {
        tokens.push({ kind: 'string', range: sortedRange(attribute.valueRange) });
      }
    }
    const close = closingTagOf(source, node, tag.end);
    if (close) tokens.push({ kind: 'tag', range: sortedRange(close.nameRange) });
  };

  const walk = (list: LocalNode[], parent?: string): void => {
    for (const node of list) {
      if ((node.type === 'component' || node.type === 'hostComponent') && node.name) visitComponent(node, parent);
      else if (node.type === 'interpolation') {
        tokens.push({ kind: 'expression', range: sortedRange(node.range) });
        const start = node.range.start + 2;
        const end = Math.max(start, node.range.end - 2);
        const raw = source.slice(start, end);
        if (functions) recordAuthorCall(functions, source, start, end);
        const tablePipes = raw.includes('\\|') && raw.trim().replace(/\\\|/g, '|') === node.value;
        for (const reference of expressionIdentifiers(source, start, end, tablePipes, typedDatasets)) recordReference(reference);
      } else if (node.type === 'math' || node.type === 'inlineMath') {
        tokens.push({ kind: 'math', range: sortedRange(node.range) });
        if (registry.get(parent ?? '')?.rules?.some(rule => rule.kind === 'inline-math-reads') && node.type === 'math') {
          const start = node.range.start + 2;
          try {
            for (const reference of localLatexReferences(source.slice(start, node.range.end - 2))) {
              const item = { name: reference.name, range: {
                start: start + reference.range.start, end: start + reference.range.end,
              } };
              recordReference(item);
              if (!macroBody) mathReferences.push(item);
            }
          } catch { /* Formula diagnostics come from the compiler. */ }
        }
      } else if (node.type === 'code' || node.type === 'inlineCode') {
        tokens.push({ kind: 'code', range: sortedRange(node.range) });
      } else if (node.type === 'comment') {
        tokens.push({ kind: 'comment', range: sortedRange(node.range) });
      }
      // Native HTML becomes div/heading/strong/etc. nodes. Recover only tags
      // represented by active nodes; code, comments and fallback stay opaque.
      if (!INACTIVE_NODE_TYPES.has(node.type) && source[node.range.start] === '<' && !visitedTags.has(node.range.start)) {
        const tag = readTagAt(source, node.range.start);
        if (tag && !tag.closing && (LOCAL_HTML_NAMES.has(tag.name.toLowerCase()) || HTML_TABLE_NAMES.has(tag.name.toLowerCase()))) {
          visitComponent({...node,name:tag.name}, parent);
        }
      }
      if (node.type !== 'fallback' && node.children) {
        const outer = macroBody;
        macroBody ||= isMacroDefinition(node, registry);
        walk(node.children, node.name);
        macroBody = outer;
      }
    }
  };
  walk(roots);
  for (const range of commentRanges(source, roots)) tokens.push({ kind: 'comment', range });

  // Tokens are lexical and must never overlap: attribute values split around
  // interpolation segments, and component tags contribute only names.
  tokens.sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);
  const ordered: AuthorToken[] = [];
  for (const token of tokens) {
    if (token.range.end <= token.range.start) continue;
    const previous = ordered[ordered.length - 1];
    if (previous && token.range.start < previous.range.end) continue;
    ordered.push(token);
  }

  const byName = new Map<string, Map<string, SourceRange>>();
  for (const { name, range } of references) {
    if (!declarations.has(name)) continue;
    let ranges = byName.get(name);
    if (!ranges) byName.set(name, ranges = new Map());
    ranges.set(range.start + ':' + range.end, sortedRange(range));
  }
  const bindings: AuthorBinding[] = [];
  for (const [name, ranges] of declarations) {
    const ownReferences = [...(byName.get(name)?.values() ?? [])];
    ownReferences.sort((a, b) => a.start - b.start || a.end - b.end);
    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    const binding: AuthorBinding = { name, declarations: ranges, references: ownReferences };
    const kind = ranges.length === 1 && declaredKinds?.get(name);
    if (kind) binding.declaredKind = kind;
    bindings.push(binding);
  }
  bindings.sort((a, b) => a.declarations[0].start - b.declarations[0].start || a.name.localeCompare(b.name));
  return { tokens: ordered, bindings, references, mathReferences };
}

export function analyzeCheckedSource(
  source: string, check: Extract<LocalOptionCheck, { ok: true }>,
  settings: { document?: LocalDocument }, diagnostics: Diagnostic[], authored?: ParsedLocal,
): AuthorAnalysis {
  const supplied = settings.document?.source === source ? settings.document : undefined;
  const document = authored ?? (supplied && !supplied.macroConfigKey && !source.includes('<dataset')
    ? supplied : parseDocumentSyntax(source, check));
  const functions = check.documentExpressions && authorFunctions(check.documentExpressions);
  const data = buildAnalysisData(source, document.nodes, check.schemaByName, document, functions);
  if (functions) {
    // Parse recovery reports only active openings. A raw search here would
    // accidentally turn fenced code, opaque containers or prose into calls.
    for (const diagnostic of 'diagnostics' in document ? document.diagnostics : []) {
      if (diagnostic.code !== 'local.interpolation') continue;
      const { start, end } = diagnostic.range;
      if (!source.startsWith('{{', start)) continue;
      const line = source.indexOf('\n', start);
      recordAuthorCall(functions, source, start + 2, line < 0 ? end : Math.min(end, line));
    }
    for (const fn of functions) fn.calls.sort((a, b) => a.range.start - b.range.start);
  }
  const macros = macroDefinitions(source, document.nodes, check.schemaByName);
  return {
    tokens: data.tokens,
    bindings: data.bindings,
    ...(functions ? { functions } : {}),
    diagnostics: diagnostics,
    ...(macros.length ? { macros } : {}),
    ...(document.themeRange && document.theme ? { theme: document.theme } : {}),
  };
}
