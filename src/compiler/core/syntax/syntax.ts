import { markStaticBlock } from '../../../local/compilation/static-block-identity';
import type { LocalNode } from '../../../local/types';
import { sequenceItems, type Sequence } from './sequence';

export interface GreenTableBody {
  readonly from: number;
  readonly columns: number;
  readonly rows: Sequence<GreenBlock>;
  readonly syntaxNodes: number;
  readonly lexicalRows: number;
}

export interface GreenNode extends Omit<Readonly<LocalNode>, 'id' | 'range' | 'children' | 'attrs' | 'align' | 'lang' | 'start'> {
  readonly from: number;
  readonly to: number;
  readonly children?: readonly GreenNode[];
  readonly tableBody?: GreenTableBody;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly align?: Readonly<NonNullable<LocalNode['align']>>;
  readonly lexical?: true;
  readonly componentLeaf?: true;
  readonly discardedParagraph?: boolean;
  readonly lang?: string | null;
  readonly start?: number | null;
}

export interface GreenBlock {
  readonly width: number;
  readonly node?: GreenNode;
  readonly syntaxNodes: number;
  readonly hasLexical: boolean;
  readonly hasSemantics: boolean;
  readonly hasAuthorOrDeclarations: boolean;
}

export interface CheckpointNodeFacts {
  hasElse: boolean;
  hasLegacyFence: boolean;
  hasDisplayMath: boolean;
}

export interface LoweringFragment {
  readonly nodes: readonly LocalNode[];
  readonly regionNodes: number;
  readonly syntaxNodes: number;
  readonly facts: Readonly<CheckpointNodeFacts>;
}

export type FlatBlock = Pick<GreenBlock, 'node' | 'width'>;

export function shiftNodes(nodes: readonly GreenNode[], delta: number): readonly GreenNode[] {
  return !delta ? nodes : nodes.map(node => ({
    ...node, from: node.from + delta, to: node.to + delta,
    ...(node.children && { children: shiftNodes(node.children, delta) }),
    ...(node.tableBody && { tableBody: { ...node.tableBody, from: node.tableBody.from + delta } }),
  }));
}

const staticMarkdown = new Set([
  'heading', 'paragraph', 'text', 'emphasis', 'strong', 'delete',
  'inlineCode', 'code', 'blockquote', 'break', 'thematicBreak', 'list', 'listItem', 'htmlIsland',
]);
const DECL_COMPONENTS = new Set(['computed', 'const', 'external', 'dataset']);
const isLexical = (node: GreenNode) => node.lexical === true || node.type === 'interpolation' || node.type === 'inlineMath' || node.type === 'math';
const isReactiveMdFence = (node: GreenNode) => node.type === 'code' && (node.lang ?? '').trim().toLowerCase() === 'reactive-md';

function visitTableRows(
  body: GreenTableBody | undefined, base: number, lexicalOnly: boolean,
  visit: (node: GreenNode, rowStart: number) => boolean | void,
): boolean {
  if (!body || (lexicalOnly && !body.lexicalRows)) return false;
  let rowStart = base + body.from;
  for (const row of sequenceItems(body.rows)) {
    if (row.node && (!lexicalOnly || row.hasLexical) && visit(row.node, rowStart)) return true;
    rowStart += row.width;
  }
  return false;
}

export function syntaxFacts(node: GreenNode): Omit<GreenBlock, 'width' | 'node'> {
  let syntaxNodes = 0, hasLexical = false, hasSemantics = false, hasAuthorOrDeclarations = false;
  for (const pending = [node]; pending.length;) {
    const cur = pending.pop()!;
    syntaxNodes += (cur.discardedParagraph ? 2 : 1) + (cur.tableBody?.syntaxNodes ?? 0);
    hasLexical ||= isLexical(cur) || (cur.tableBody?.lexicalRows ?? 0) > 0;
    hasSemantics ||= !staticMarkdown.has(cur.type) || cur.attrs !== undefined || isReactiveMdFence(cur);
    hasAuthorOrDeclarations ||= cur.type === 'authorCss' || cur.type === 'authorJavaScript' || cur.type === 'extendedHtmlRaw'
      || ((cur.type === 'component' || cur.type === 'hostComponent') && cur.attrs !== undefined
        && (Object.hasOwn(cur.attrs, 'css') || Object.hasOwn(cur.attrs, 'action-id')))
      || (cur.type === 'component' && DECL_COMPONENTS.has(cur.name ?? ''));
    if (cur.children) for (const child of cur.children) pending.push(child);
  }
  return { syntaxNodes, hasLexical, hasSemantics, hasAuthorOrDeclarations };
}

/** Count nodes reserved during the lexical pass (including discarded inline paragraphs). */
export function countLexicalNodes(node: GreenNode): number {
  let total = 0;
  const visit = (cur: GreenNode): number => {
    let sub = 0;
    for (const child of cur.children ?? []) sub += visit(child);
    visitTableRows(cur.tableBody, 0, true, row => { sub += visit(row); });
    if (isLexical(cur)) { total += sub + 1 + Number(!!cur.discardedParagraph); return 0; }
    return sub + 1;
  };
  visit(node);
  return total;
}

/** Locate the exact (maxSyntaxNodes + 1)-th node using the two-phase postorder allocation. */
export function findSyntaxNodeOverflow(
  blocks: Sequence<GreenBlock> | readonly GreenBlock[], maxSyntaxNodes: number, hasLexical: boolean, firstId = 0,
): { start: number; end: number } | undefined {
  let serial = firstId, found: { start: number; end: number } | undefined;
  const reserved = hasLexical ? new Set<GreenNode>() : undefined;
  const take = (node: GreenNode, base: number): boolean => {
    if (serial >= maxSyntaxNodes) { found = { start: base + node.from, end: base + node.to }; return true; }
    serial++;
    return false;
  };
  const claim = (node: GreenNode, base: number): boolean => !reserved?.has(node)
    && ((node.children?.some(c => claim(c, base)) ?? false) || visitTableRows(node.tableBody, base, false, claim)
      || (!!node.discardedParagraph && take(node, base)) || take(node, base));
  const reserve = (node: GreenNode, base: number): boolean =>
    (node.children?.some(c => reserve(c, base)) ?? false) || visitTableRows(node.tableBody, base, true, reserve)
    || (isLexical(node) && (claim(node, base) || (reserved!.add(node), false)));
  const scan = (fn: (node: GreenNode, base: number) => boolean, lexicalOnly: boolean): boolean => {
    let start = 0;
    for (const block of Array.isArray(blocks) ? blocks : sequenceItems(blocks as Sequence<GreenBlock>)) {
      if (block.node && (!lexicalOnly || block.hasLexical) && fn(block.node, start)) return true;
      start += block.width;
    }
    return false;
  };
  if (hasLexical && scan(reserve, true)) return found;
  scan(claim, false);
  return found;
}

export function lowerSyntax(
  blocks: Sequence<GreenBlock> | FlatBlock[], hasLexical: boolean,
  window?: { firstSpan: number; from: number; to: number; firstId: number },
  markStatic = false,
  output?: { ownedAttrs?: Record<string, string>[]; facts: CheckpointNodeFacts; regionNodes?: number; syntaxNodes?: number },
  fragments?: ReadonlyMap<FlatBlock, LoweringFragment>,
): LocalNode[] {
  let serial = window?.firstId ?? 0;
  const reserved = hasLexical ? new Map<GreenNode, LocalNode>() : undefined;
  const fragmentBases = fragments && new Map<FlatBlock, number>();
  const nextId = () => 'local-' + serial++;
  const copyAttrs = (node: GreenNode): Record<string, string> => {
    const attrs = Object.assign(Object.create(null), node.attrs) as Record<string, string>;
    output?.ownedAttrs?.push(attrs);
    return attrs;
  };
  const lowerFragment = (fragment: LoweringFragment, lexicalBase: number, base: number): LocalNode[] => {
    const markdownBase = serial - fragment.regionNodes;
    serial += fragment.syntaxNodes - fragment.regionNodes;
    const place = (node: LocalNode): LocalNode => {
      const n = Number(node.id.slice(6));
      return {
        ...node, id: 'local-' + (n + (n < fragment.regionNodes ? lexicalBase : markdownBase)),
        range: { start: node.range.start + base, end: node.range.end + base },
        ...(node.children && { children: node.children.map(place) }),
      };
    };
    return fragment.nodes.map(place);
  };
  const materialize = (node: GreenNode, base: number): LocalNode => {
    // Plain text needs neither a reserved ID lookup nor document fact tracking.
    if (node.type === 'text') {
      return { type: 'text', id: nextId(), range: { start: base + node.from, end: base + node.to }, value: node.value };
    }
    const existing = reserved?.get(node);
    if (existing) return existing;
    const range = { start: base + node.from, end: base + node.to };
    if (output) {
      if (node.type === 'component' && node.name === 'else') output.facts.hasElse = true;
      else if (isReactiveMdFence(node)) output.facts.hasLegacyFence = true;
      else if (node.type === 'math' || node.type === 'inlineMath') output.facts.hasDisplayMath = true;
    }
    if (node.componentLeaf) {
      return { type: node.type, id: nextId(), range, name: node.name!, ...(node.hostForm && { hostForm: node.hostForm }), attrs: copyAttrs(node), children: [] };
    }
    switch (node.type) {
      case 'paragraph': case 'heading': case 'strong': case 'emphasis':
      case 'delete': case 'blockquote': case 'linkReference':
      case 'tableCell': case 'tableRow': {
        const children = node.children!.map(child => materialize(child, base));
        const id = nextId();
        return node.type === 'heading' ? { type: node.type, id, range, depth: node.depth, children } : { type: node.type, id, range, children };
      }
      case 'interpolation': case 'math': case 'inlineMath': case 'inlineCode':
        return { type: node.type, id: nextId(), range, value: node.value };
    }
    const { type, from: _f, to: _t, lexical: _l, componentLeaf: _c, discardedParagraph, attrs, align, children, tableBody, ...fields } = node;
    let lowered = children?.map(child => materialize(child, base));
    if (tableBody) {
      lowered ??= [];
      visitTableRows(tableBody, base, false, (row, rowStart) => { lowered!.push(materialize(row, rowStart)); });
    }
    if (discardedParagraph) serial++;
    return {
      type, id: nextId(), range, ...fields,
      ...(attrs && { attrs: copyAttrs(node) }),
      ...(align && { align: [...align] }),
      ...(lowered && { children: lowered }),
    } as LocalNode;
  };
  const reserve = (node: GreenNode, base: number): void => {
    for (const child of node.children ?? []) reserve(child, base);
    visitTableRows(node.tableBody, base, true, (row, rowStart) => { reserve(row, rowStart); });
    if (isLexical(node)) reserved!.set(node, materialize(node, base));
  };
  if ((hasLexical || fragments) && !Array.isArray(blocks)) {
    let start = 0;
    for (const block of sequenceItems(blocks)) {
      const fragment = fragments?.get(block);
      if (fragment) { fragmentBases!.set(block, serial); serial += fragment.regionNodes; }
      else if (block.node && block.hasLexical) reserve(block.node, start);
      start += block.width;
    }
  }
  if (output) output.regionNodes = serial;
  let start = window?.from ?? 0;
  const result: LocalNode[] = [];
  for (const block of Array.isArray(blocks) ? blocks : sequenceItems(blocks, window?.firstSpan)) {
    if (window && start >= window.to) break;
    const fragment = fragments?.get(block);
    if (fragment) {
      if (output) {
        output.facts.hasElse ||= fragment.facts.hasElse;
        output.facts.hasLegacyFence ||= fragment.facts.hasLegacyFence;
        output.facts.hasDisplayMath ||= fragment.facts.hasDisplayMath;
      }
      result.push(...lowerFragment(fragment, fragmentBases!.get(block)!, start));
    } else if (block.node) {
      const node = materialize(block.node, start);
      if (markStatic) markStaticBlock(node, block);
      result.push(node);
    }
    start += block.width;
  }
  if (output) output.syntaxNodes = serial;
  return result;
}
