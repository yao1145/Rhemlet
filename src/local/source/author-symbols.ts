import type { LocalDocument, LocalNode, SourceRange } from '../types';
import type { AuthorAnalysis } from './authoring';
import { compareRanges } from './authoring-syntax';

export type LocalSymbolKind = 'binding' | 'macro' | 'function' | 'heading';

export interface LocalSymbolLocation {
  readonly kind: LocalSymbolKind;
  readonly name: string;
  readonly range: SourceRange;
  readonly selectionRange?: SourceRange;
}

export interface LocalSymbolReference {
  readonly kind: LocalSymbolKind;
  readonly name: string;
  readonly range: SourceRange;
  readonly isDeclaration: boolean;
}

export interface LocalDocumentSymbol {
  readonly kind: LocalSymbolKind;
  readonly name: string;
  readonly detail?: string;
  readonly level?: number;
  readonly range: SourceRange;
  readonly selectionRange: SourceRange;
}

const INACTIVE_HEADING_PARENTS = new Set([
  'code', 'inlineCode', 'math', 'inlineMath', 'fallback', 'comment',
  'authorCss', 'authorJavaScript', 'extendedHtmlRaw', 'rawBody',
]);
const SYMBOL_KIND_ORDER: Readonly<Record<LocalSymbolKind, number>> = { heading: 0, macro: 1, binding: 2, function: 3 };

const copyRange = (range: SourceRange): SourceRange => ({ start: range.start, end: range.end });
const validOffset = (offset: number): boolean => Number.isSafeInteger(offset) && offset >= 0;

function rangeHit(range: SourceRange | undefined, offset: number): 'strict' | 'boundary' | false {
  if (!range) return false;
  if (offset >= range.start && offset < range.end) return 'strict';
  return offset === range.end && range.end >= range.start ? 'boundary' : false;
}

function findHit<T>(
  items: readonly T[],
  offset: number,
  rangesOf: (item: T) => readonly (readonly [SourceRange, boolean])[],
): { readonly item: T; readonly range: SourceRange; readonly isDeclaration: boolean } | undefined {
  let fallback: { readonly item: T; readonly range: SourceRange; readonly isDeclaration: boolean } | undefined;
  for (const item of items) {
    for (const [range, isDeclaration] of rangesOf(item)) {
      const hit = rangeHit(range, offset);
      if (hit === 'strict') return { item, range, isDeclaration };
      if (hit === 'boundary' && !fallback) fallback = { item, range, isDeclaration };
    }
  }
  return fallback;
}

const findBindingAt = (analysis: AuthorAnalysis, offset: number) =>
  findHit(analysis.bindings, offset, b => [
    ...b.declarations.map(r => [r, true] as const),
    ...b.references.map(r => [r, false] as const),
  ]);

const findMacroAt = (analysis: AuthorAnalysis, offset: number) =>
  findHit(analysis.macros ?? [], offset, m => [
    [m.nameRange ?? m.range, true] as const,
    ...(m.uses ?? []).map(r => [r, false] as const),
  ]);

const findFunctionAt = (analysis: AuthorAnalysis, offset: number) =>
  findHit(analysis.functions ?? [], offset, fn => fn.calls.map(c => [c.nameRange, false] as const));

function headingText(nodes: readonly LocalNode[] | undefined): string {
  if (!nodes?.length) return '';
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath' || node.type === 'fallback') out += node.value ?? '';
    else if (node.type === 'image') out += node.alt ?? '';
    else if (node.type === 'break') out += ' ';
    else if (node.type === 'interpolation') out += `{{ ${node.value ?? ''} }}`;
    else out += headingText(node.children);
  }
  return out.replace(/\s+/g, ' ').trim();
}

function collectHeadingSymbols(nodes: readonly LocalNode[], out: LocalDocumentSymbol[]): void {
  for (const node of nodes) {
    if (INACTIVE_HEADING_PARENTS.has(node.type)) continue;
    if (node.type === 'heading') {
      const range = copyRange(node.range);
      out.push({
        kind: 'heading',
        name: headingText(node.children) || `Heading ${node.depth ?? 1}`,
        ...(typeof node.depth === 'number' ? { level: node.depth } : {}),
        range,
        selectionRange: copyRange(range),
      });
    }
    if (node.children?.length) collectHeadingSymbols(node.children, out);
  }
}

/** Resolve the primary declaration for a symbol at `offset`. */
export function localDefinitionAt(analysis: AuthorAnalysis, offset: number): LocalSymbolLocation | undefined {
  if (!analysis || !validOffset(offset)) return undefined;
  const bindingHit = findBindingAt(analysis, offset);
  if (bindingHit) {
    if (bindingHit.item.declarations.length !== 1) return undefined;
    const range = copyRange(bindingHit.item.declarations[0]);
    return { kind: 'binding', name: bindingHit.item.name, range, selectionRange: copyRange(range) };
  }
  const macroHit = findMacroAt(analysis, offset);
  if (!macroHit) return undefined;
  const range = copyRange(macroHit.item.nameRange ?? macroHit.item.range);
  return { kind: 'macro', name: macroHit.item.name, range, selectionRange: copyRange(range) };
}

/** Collect declarations and references for the symbol at `offset`. */
export function localReferencesAt(
  analysis: AuthorAnalysis,
  offset: number,
  options?: { readonly includeDeclaration?: boolean },
): readonly LocalSymbolReference[] {
  if (!analysis || !validOffset(offset)) return [];
  const includeDeclaration = options?.includeDeclaration ?? true;
  const sortRefs = (items: LocalSymbolReference[]) => items.sort((a, b) => compareRanges(a.range, b.range));

  const bindingHit = findBindingAt(analysis, offset);
  if (bindingHit) {
    const { item: binding } = bindingHit;
    const byRange = new Map<string, LocalSymbolReference>();
    const push = (range: SourceRange, isDeclaration: boolean) => {
      const key = `${range.start}:${range.end}`;
      if (!byRange.has(key)) byRange.set(key, { kind: 'binding', name: binding.name, range: copyRange(range), isDeclaration });
    };
    if (includeDeclaration) for (const decl of binding.declarations) push(decl, true);
    for (const ref of binding.references) push(ref, false);
    return sortRefs([...byRange.values()]);
  }

  const macroHit = findMacroAt(analysis, offset);
  if (macroHit) {
    const { item: macro } = macroHit;
    const items: LocalSymbolReference[] = includeDeclaration
      ? [{ kind: 'macro', name: macro.name, range: copyRange(macro.nameRange ?? macro.range), isDeclaration: true }]
      : [];
    for (const useRange of macro.uses ?? []) {
      items.push({ kind: 'macro', name: macro.name, range: copyRange(useRange), isDeclaration: false });
    }
    return sortRefs(items);
  }

  const fnHit = findFunctionAt(analysis, offset);
  return fnHit
    ? sortRefs(fnHit.item.calls.map(call => ({ kind: 'function', name: fnHit.item.name, range: copyRange(call.nameRange), isDeclaration: false })))
    : [];
}

/** Return the rename target range when `offset` sits on a uniquely declared binding. */
export function localPrepareRenameAt(
  analysis: AuthorAnalysis,
  offset: number,
): { readonly name: string; readonly range: SourceRange } | undefined {
  if (!analysis || !validOffset(offset)) return undefined;
  const bindingHit = findBindingAt(analysis, offset);
  if (!bindingHit || bindingHit.item.declarations.length !== 1) return undefined;
  return { name: bindingHit.item.name, range: copyRange(bindingHit.range) };
}

/** Collect headings, macros, declared bindings and called host functions, sorted by `range.start`. */
export function localDocumentSymbols(
  analysis: AuthorAnalysis,
  document?: LocalDocument,
): readonly LocalDocumentSymbol[] {
  const symbols: LocalDocumentSymbol[] = [];
  if (document?.nodes?.length) collectHeadingSymbols(document.nodes, symbols);
  if (analysis) {
    for (const macro of analysis.macros ?? []) {
      const detail = [...macro.params, ...macro.outputs.map(output => `bind-${output}`)].join(', ');
      symbols.push({
        kind: 'macro', name: macro.name, ...(detail ? { detail } : {}),
        range: copyRange(macro.range), selectionRange: copyRange(macro.nameRange ?? macro.range),
      });
    }
    for (const binding of analysis.bindings) {
      if (!binding.declarations.length) continue;
      const range = copyRange(binding.declarations[0]);
      symbols.push({
        kind: 'binding', name: binding.name,
        ...(binding.declaredKind ? { detail: binding.declaredKind } : {}),
        range, selectionRange: copyRange(range),
      });
    }
    for (const fn of analysis.functions ?? []) {
      if (!fn.calls.length) continue;
      const first = fn.calls[0];
      symbols.push({
        kind: 'function', name: fn.name, detail: fn.signature,
        range: copyRange(first.range), selectionRange: copyRange(first.nameRange),
      });
    }
  }
  return symbols.sort((a, b) =>
    compareRanges(a.range, b.range)
    || SYMBOL_KIND_ORDER[a.kind] - SYMBOL_KIND_ORDER[b.kind]
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
