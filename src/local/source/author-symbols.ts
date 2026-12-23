import type { LocalDocument, LocalNode, SourceRange } from '../types';
import type { AuthorAnalysis } from './authoring';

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

const SYMBOL_KIND_ORDER: Readonly<Record<LocalSymbolKind, number>> = {
  heading: 0,
  macro: 1,
  binding: 2,
  function: 3,
};

function copyRange(range: SourceRange): SourceRange {
  return { start: range.start, end: range.end };
}

function validOffset(offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0;
}

function findHitRange(ranges: readonly SourceRange[], offset: number): SourceRange | undefined {
  let boundary: SourceRange | undefined;
  for (const range of ranges) {
    if (offset >= range.start && offset < range.end) return range;
    if (!boundary && offset === range.end && range.end >= range.start) boundary = range;
  }
  return boundary;
}

function rangeHit(range: SourceRange | undefined, offset: number): 'strict' | 'boundary' | false {
  if (!range) return false;
  if (offset >= range.start && offset < range.end) return 'strict';
  if (offset === range.end && range.end >= range.start) return 'boundary';
  return false;
}

function findBindingAt(analysis: AuthorAnalysis, offset: number): {
  readonly binding: AuthorAnalysis['bindings'][number];
  readonly range: SourceRange;
  readonly isDeclaration: boolean;
} | undefined {
  let fallback: {
    readonly binding: AuthorAnalysis['bindings'][number];
    readonly range: SourceRange;
    readonly isDeclaration: boolean;
  } | undefined;
  for (const binding of analysis.bindings) {
    for (const decl of binding.declarations) {
      const hit = rangeHit(decl, offset);
      if (hit === 'strict') return { binding, range: decl, isDeclaration: true };
      if (hit === 'boundary' && !fallback) fallback = { binding, range: decl, isDeclaration: true };
    }
    for (const ref of binding.references) {
      const hit = rangeHit(ref, offset);
      if (hit === 'strict') return { binding, range: ref, isDeclaration: false };
      if (hit === 'boundary' && !fallback) fallback = { binding, range: ref, isDeclaration: false };
    }
  }
  return fallback;
}

function findMacroAt(analysis: AuthorAnalysis, offset: number): {
  readonly macro: NonNullable<AuthorAnalysis['macros']>[number];
  readonly range: SourceRange;
  readonly isDeclaration: boolean;
} | undefined {
  let fallback: {
    readonly macro: NonNullable<AuthorAnalysis['macros']>[number];
    readonly range: SourceRange;
    readonly isDeclaration: boolean;
  } | undefined;
  for (const macro of analysis.macros ?? []) {
    const declRange = macro.nameRange ?? macro.range;
    const declHit = rangeHit(declRange, offset);
    if (declHit === 'strict') return { macro, range: declRange, isDeclaration: true };
    if (declHit === 'boundary' && !fallback) fallback = { macro, range: declRange, isDeclaration: true };
    for (const useRange of macro.uses ?? []) {
      const useHit = rangeHit(useRange, offset);
      if (useHit === 'strict') return { macro, range: useRange, isDeclaration: false };
      if (useHit === 'boundary' && !fallback) fallback = { macro, range: useRange, isDeclaration: false };
    }
  }
  return fallback;
}

function findFunctionAt(analysis: AuthorAnalysis, offset: number): {
  readonly fn: NonNullable<AuthorAnalysis['functions']>[number];
  readonly range: SourceRange;
} | undefined {
  let fallback: {
    readonly fn: NonNullable<AuthorAnalysis['functions']>[number];
    readonly range: SourceRange;
  } | undefined;
  for (const fn of analysis.functions ?? []) {
    for (const call of fn.calls) {
      const hit = rangeHit(call.nameRange, offset);
      if (hit === 'strict') return { fn, range: call.nameRange };
      if (hit === 'boundary' && !fallback) fallback = { fn, range: call.nameRange };
    }
  }
  return fallback;
}

function compareRanges(left: SourceRange, right: SourceRange): number {
  return left.start - right.start || left.end - right.end;
}

function headingText(nodes: readonly LocalNode[] | undefined): string {
  if (!nodes?.length) return '';
  let out = '';
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'inlineMath':
      case 'fallback':
        out += node.value ?? '';
        break;
      case 'image':
        out += node.alt ?? '';
        break;
      case 'break':
        out += ' ';
        break;
      case 'interpolation':
        out += `{{ ${node.value ?? ''} }}`;
        break;
      default:
        out += headingText(node.children);
        break;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function collectHeadingSymbols(nodes: readonly LocalNode[], out: LocalDocumentSymbol[]): void {
  for (const node of nodes) {
    if (INACTIVE_HEADING_PARENTS.has(node.type)) continue;
    if (node.type === 'heading') {
      const text = headingText(node.children);
      const range = copyRange(node.range);
      out.push({
        kind: 'heading',
        name: text || `Heading ${node.depth ?? 1}`,
        ...(typeof node.depth === 'number' ? { level: node.depth } : {}),
        range,
        selectionRange: copyRange(range),
      });
    }
    if (node.children?.length) collectHeadingSymbols(node.children, out);
  }
}

/**
 * Resolve the primary declaration for a symbol at `offset`.
 * Ambiguous bindings (more than one declaration) and host-declared functions
 * without a source declaration range return `undefined`.
 */
export function localDefinitionAt(analysis: AuthorAnalysis, offset: number): LocalSymbolLocation | undefined {
  if (!analysis || !validOffset(offset)) return undefined;
  const bindingHit = findBindingAt(analysis, offset);
  if (bindingHit) {
    if (bindingHit.binding.declarations.length !== 1) return undefined;
    const target = copyRange(bindingHit.binding.declarations[0]);
    return {
      kind: 'binding',
      name: bindingHit.binding.name,
      range: target,
      selectionRange: copyRange(target),
    };
  }
  const macroHit = findMacroAt(analysis, offset);
  if (macroHit) {
    const target = copyRange(macroHit.macro.nameRange ?? macroHit.macro.range);
    return {
      kind: 'macro',
      name: macroHit.macro.name,
      range: target,
      selectionRange: copyRange(target),
    };
  }
  // Host functions are declared outside the Markdown document and have no source range.
  return undefined;
}

/**
 * Collect declarations and references for the symbol at `offset`.
 */
export function localReferencesAt(
  analysis: AuthorAnalysis,
  offset: number,
  options?: { readonly includeDeclaration?: boolean },
): readonly LocalSymbolReference[] {
  if (!analysis || !validOffset(offset)) return [];
  const includeDeclaration = options?.includeDeclaration ?? true;

  const bindingHit = findBindingAt(analysis, offset);
  if (bindingHit) {
    const { binding } = bindingHit;
    const byRange = new Map<string, LocalSymbolReference>();
    if (includeDeclaration) {
      for (const decl of binding.declarations) {
        byRange.set(`${decl.start}:${decl.end}`, {
          kind: 'binding',
          name: binding.name,
          range: copyRange(decl),
          isDeclaration: true,
        });
      }
    }
    for (const ref of binding.references) {
      const key = `${ref.start}:${ref.end}`;
      if (!byRange.has(key)) {
        byRange.set(key, {
          kind: 'binding',
          name: binding.name,
          range: copyRange(ref),
          isDeclaration: false,
        });
      }
    }
    return [...byRange.values()].sort((left, right) => compareRanges(left.range, right.range));
  }

  const macroHit = findMacroAt(analysis, offset);
  if (macroHit) {
    const { macro } = macroHit;
    const items: LocalSymbolReference[] = [];
    if (includeDeclaration) {
      items.push({
        kind: 'macro',
        name: macro.name,
        range: copyRange(macro.nameRange ?? macro.range),
        isDeclaration: true,
      });
    }
    for (const useRange of macro.uses ?? []) {
      items.push({
        kind: 'macro',
        name: macro.name,
        range: copyRange(useRange),
        isDeclaration: false,
      });
    }
    return items.sort((left, right) => compareRanges(left.range, right.range));
  }

  const fnHit = findFunctionAt(analysis, offset);
  if (fnHit) {
    return fnHit.fn.calls
      .map((call): LocalSymbolReference => ({
        kind: 'function',
        name: fnHit.fn.name,
        range: copyRange(call.nameRange),
        isDeclaration: false,
      }))
      .sort((left, right) => compareRanges(left.range, right.range));
  }

  return [];
}

/**
 * Return the rename target range when `offset` sits on a uniquely declared binding.
 */
export function localPrepareRenameAt(
  analysis: AuthorAnalysis,
  offset: number,
): { readonly name: string; readonly range: SourceRange } | undefined {
  if (!analysis || !validOffset(offset)) return undefined;
  const bindingHit = findBindingAt(analysis, offset);
  if (!bindingHit || bindingHit.binding.declarations.length !== 1) return undefined;
  const matched = findHitRange(
    [...bindingHit.binding.declarations, ...bindingHit.binding.references],
    offset,
  );
  if (!matched) return undefined;
  return { name: bindingHit.binding.name, range: copyRange(matched) };
}

/**
 * Collect headings, macros, declared bindings and called host functions, sorted by `range.start`.
 */
export function localDocumentSymbols(
  analysis: AuthorAnalysis,
  document?: LocalDocument,
): readonly LocalDocumentSymbol[] {
  const symbols: LocalDocumentSymbol[] = [];
  if (document?.nodes?.length) collectHeadingSymbols(document.nodes, symbols);
  if (analysis) {
    for (const macro of analysis.macros ?? []) {
      const signature = [
        ...macro.params,
        ...macro.outputs.map((output) => `bind-${output}`),
      ].join(', ');
      symbols.push({
        kind: 'macro',
        name: macro.name,
        ...(signature ? { detail: signature } : {}),
        range: copyRange(macro.range),
        selectionRange: copyRange(macro.nameRange ?? macro.range),
      });
    }
    for (const binding of analysis.bindings) {
      if (binding.declarations.length === 0) continue;
      const decl = copyRange(binding.declarations[0]);
      symbols.push({
        kind: 'binding',
        name: binding.name,
        ...(binding.declaredKind ? { detail: binding.declaredKind } : {}),
        range: decl,
        selectionRange: copyRange(decl),
      });
    }
    for (const fn of analysis.functions ?? []) {
      if (fn.calls.length === 0) continue;
      const first = fn.calls[0];
      symbols.push({
        kind: 'function',
        name: fn.name,
        detail: fn.signature,
        range: copyRange(first.range),
        selectionRange: copyRange(first.nameRange),
      });
    }
  }
  symbols.sort((left, right) =>
    compareRanges(left.range, right.range)
    || SYMBOL_KIND_ORDER[left.kind] - SYMBOL_KIND_ORDER[right.kind]
    || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return symbols;
}
