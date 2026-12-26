import type { LocalDocument, LocalNode } from '../../../local/types';
import type { RenderEnv } from './view-render-context';

export const PAGE = 16;
const LINE_UNITS = 64;

const isWide = (c: number) =>
  (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff)
  || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff01 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6);

function estimateInlineLines(nodes: LocalNode[] | undefined, maxLines: number): number {
  if (!nodes?.length || maxLines <= 1) return 1;
  let lines = 1, colUnits = 0;
  const stack = nodes.slice().reverse();
  while (stack.length) {
    const child = stack.pop()!;
    if (child.type === 'break') {
      if (++lines >= maxLines) return maxLines;
      colUnits = 0;
    } else if (child.type === 'text' || child.type === 'inlineCode' || child.type === 'rawBody') {
      const value = child.value ?? '';
      for (let i = 0; i < value.length; i++) {
        colUnits += isWide(value.charCodeAt(i)) ? 2 : 1;
        if (colUnits >= LINE_UNITS) { if (++lines >= maxLines) return maxLines; colUnits = 0; }
      }
    } else if (child.children?.length) {
      for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]);
    }
  }
  return lines;
}

function listItemHalfUnits(item: LocalNode, maxHalfUnits: number): number {
  if (!item.children?.length) return 1;
  let halfUnits = 0;
  for (const child of item.children) {
    halfUnits += child.type === 'paragraph'
      ? estimateInlineLines(child.children, maxHalfUnits - halfUnits)
      : openingCost(child, Math.ceil((maxHalfUnits - halfUnits) / 2)) * 2;
    if (halfUnits >= maxHalfUnits) return maxHalfUnits;
  }
  return Math.max(1, halfUnits);
}

function openingCost(node: LocalNode, remaining: number): number {
  if (remaining <= 0) return 0;
  switch (node.type) {
    case 'htmlIsland': return Math.max(1, Math.ceil((node.islandMeta?.estimatedHeight ?? 600) / 36));
    case 'component': return node.name === 'validation' ? 0 : 2 + 2 * Math.min(6, node.children?.length ?? 0);
    case 'table': return Math.max(1, node.children?.length ?? 0);
    case 'paragraph': return Math.ceil(estimateInlineLines(node.children, remaining * 2) / 2);
    case 'blockquote': {
      let total = 0;
      for (const child of node.children ?? []) { if ((total += openingCost(child, remaining - total)) >= remaining) return remaining; }
      return Math.max(1, total);
    }
    case 'list': {
      const items = node.children ?? [], maxHalf = remaining * 2;
      if (items.length >= maxHalf) return remaining;
      let half = 0;
      for (const item of items) { if ((half += listItemHalfUnits(item, maxHalf - half)) >= maxHalf) return remaining; }
      return Math.max(1, Math.ceil(half / 2));
    }
    case 'code': {
      let lines = 1;
      const value = node.value ?? '';
      for (let at = value.indexOf('\n'); at >= 0 && ++lines < remaining * 2; at = value.indexOf('\n', at + 1));
      return Math.ceil(lines / 2);
    }
    default: return 1;
  }
}

/** Index nested control owners once so off-screen projections can mount progressively. */
export function indexProgressiveRoots(document: LocalDocument, dependencies: RenderEnv['dependencies'], viewportHeight = 0) {
  const owners = new Map<string, number[]>(), roots = new Map<string, number>();
  const bindings = Object.entries(document.bindings);
  if (bindings.length) {
    for (const [index, root] of document.nodes.entries()) {
      const stack = [root];
      while (stack.length) {
        const node = stack.pop()!;
        roots.set(node.id, index);
        if (node.children) stack.push(...node.children);
      }
    }
  }
  for (const [key, binding] of bindings) {
    owners.set(key, binding.nodeIds.flatMap(id => { const i = roots.get(id); return i === undefined ? [] : [i]; }));
  }

  let budget = Math.max(PAGE, Math.ceil(viewportHeight / 36));
  const ready = new Set<number>(), queue: number[] = [];
  const add = (i: number) => { if (!ready.has(i)) { ready.add(i); queue.push(i); } };
  for (let i = 0; budget > 0 && i < document.nodes.length; i++) { add(i); budget -= openingCost(document.nodes[i], budget); }

  const seen = new Set<string>(), keys: string[] = [];
  while (queue.length) {
    const reads = dependencies.get(document.nodes[queue.pop()!].id);
    if (reads == null) return { first: null };
    keys.push(...reads);
    while (keys.length) {
      const key = keys.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const i of owners.get(key) ?? []) add(i);
      const deps = document.computations?.[key]?.dependencies;
      if (deps) keys.push(...deps);
    }
  }
  return { first: ready.size === document.nodes.length ? null : ready };
}
