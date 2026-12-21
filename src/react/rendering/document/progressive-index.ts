import type { LocalDocument, LocalNode } from '../../../local/types';
import type { RenderEnv } from './view-render-context';

export const PAGE = 16;

// Matches intrinsicProseLines in render-nodes.tsx: roughly 64 narrow Latin
// glyphs or 32 wide CJK ideographs fit on one reading line.
const LINE_UNITS = 64;

function isWideCodeUnit(code: number): boolean {
  return (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff01 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6);
}

// Estimate wrapped visual lines from visible text without counting link URLs
// or markup attributes. Stops as soon as maxLines is reached.
function estimateInlineLines(nodes: LocalNode[] | undefined, maxLines: number): number {
  if (!nodes?.length || maxLines <= 1) return 1;
  let lines = 1;
  let colUnits = 0;
  const stack: LocalNode[] = [];
  for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]);
  while (stack.length) {
    const child = stack.pop()!;
    if (child.type === 'break') {
      if (++lines >= maxLines) return maxLines;
      colUnits = 0;
      continue;
    }
    if (child.type === 'text' || child.type === 'inlineCode' || child.type === 'rawBody') {
      const value = child.value ?? '';
      for (let i = 0; i < value.length; i++) {
        colUnits += isWideCodeUnit(value.charCodeAt(i)) ? 2 : 1;
        if (colUnits >= LINE_UNITS) {
          if (++lines >= maxLines) return maxLines;
          colUnits = 0;
        }
      }
      continue;
    }
    if (child.children?.length) {
      for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]);
    }
  }
  return lines;
}

function listItemHalfUnits(item: LocalNode, maxHalfUnits: number): number {
  const children = item.children;
  if (!children?.length) return 1;
  let halfUnits = 0;
  for (const child of children) {
    if (child.type === 'paragraph') {
      halfUnits += estimateInlineLines(child.children, maxHalfUnits - halfUnits);
    } else {
      halfUnits += openingCost(child, Math.ceil((maxHalfUnits - halfUnits) / 2)) * 2;
    }
    if (halfUnits >= maxHalfUnits) return maxHalfUnits;
  }
  return Math.max(1, halfUnits);
}

// The budget uses roughly 36px per unit. Estimate visible wrapped lines for
// prose (not raw bytes: long links and markup need not consume visible space).
// Stop scanning once this block alone has covered the remaining viewport.
function openingCost(node: LocalNode, remaining: number): number {
  if (remaining <= 0) return 0;
  switch (node.type) {
    case 'htmlIsland':
      return Math.max(1, Math.ceil((node.islandMeta?.estimatedHeight ?? 600) / 36));
    case 'component':
      return node.name === 'validation' ? 0 : 2 + 2 * Math.min(6, node.children?.length ?? 0);
    case 'table':
      return Math.max(1, node.children?.length ?? 0);
    case 'blockquote': {
      let total = 0;
      for (const child of node.children ?? []) {
        total += openingCost(child, remaining - total);
        if (total >= remaining) return remaining;
      }
      return Math.max(1, total);
    }
    case 'list': {
      const items = node.children ?? [];
      if (items.length >= remaining * 2) return remaining;
      let halfUnits = 0;
      const maxHalfUnits = remaining * 2;
      for (const item of items) {
        halfUnits += listItemHalfUnits(item, maxHalfUnits - halfUnits);
        if (halfUnits >= maxHalfUnits) return remaining;
      }
      return Math.max(1, Math.ceil(halfUnits / 2));
    }
    case 'paragraph':
      return Math.ceil(estimateInlineLines(node.children, remaining * 2) / 2);
    case 'code': {
      let lines = 1;
      const value = node.value ?? '';
      for (let at = value.indexOf('\n'); at >= 0; at = value.indexOf('\n', at + 1)) {
        if (++lines >= remaining * 2) break;
      }
      return Math.ceil(lines / 2);
    }
    default:
      return 1;
  }
}

/**
 * Declarations and runtime values are global; only their visual projections
 * can wait. Index nested control owners once, without assuming source order.
 */
export function indexProgressiveRoots(document: LocalDocument, dependencies: RenderEnv['dependencies'], viewportHeight = 0) {
  const owners = new Map<string, number[]>();
  const roots = new Map<string, number>();
  const bindings = Object.entries(document.bindings);
  const stack: LocalNode[] = [];
  if (bindings.length) for (const [index, root] of document.nodes.entries()) {
    stack.push(root);
    while (stack.length) {
      const node = stack.pop()!;
      roots.set(node.id, index);
      if (node.children) for (const child of node.children) stack.push(child);
    }
  }
  for (const [key, binding] of bindings) {
    const indices: number[] = [];
    for (const id of binding.nodeIds) {
      const index = roots.get(id);
      if (index !== undefined) indices.push(index);
    }
    owners.set(key, indices);
  }

  // Count nested controls and containers too. A panel of form fields can
  // occupy an entire viewport even though the panel is only one root.
  let budget = Math.max(PAGE, Math.ceil(viewportHeight / 36));
  const ready = new Set<number>();
  const queue: number[] = [];
  const add = (index: number) => {
    if (ready.has(index)) return;
    ready.add(index);
    queue.push(index);
  };
  for (let index = 0; budget > 0 && index < document.nodes.length; index++) {
    add(index);
    budget -= openingCost(document.nodes[index], budget);
  }

  // Resolve forward declarations, computed reads, and cycles without
  // exposing an incomplete dependency graph during the first interaction.
  const seen = new Set<string>();
  const keys: string[] = [];
  while (queue.length) {
    const reads = dependencies.get(document.nodes[queue.pop()!].id);
    if (reads == null) return { first: null };
    for (const key of reads) keys.push(key);
    while (keys.length) {
      const key = keys.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const i of owners.get(key) ?? []) add(i);
      const computed = document.computations?.[key];
      if (computed?.dependencies) for (const other of computed.dependencies) keys.push(other);
    }
  }
  return { first: ready.size === document.nodes.length ? null : ready };
}
