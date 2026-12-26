import type { LocalCompileResult, LocalNode } from '../../../local/types';
import type { ParsedLocal } from '../syntax/document-parser';
import type { sourceChange } from '../../../local/source/source-change';
import { findEnclosingIndex, shiftRange } from './coordinates';

type Success = Extract<LocalCompileResult, { ok: true }>;

export function countRootNodes(roots: readonly LocalNode[]): Uint32Array {
  const counts = new Uint32Array(roots.length + 1), stack: LocalNode[] = [];
  for (let i = 0; i < roots.length; i++) {
    let count = counts[i];
    stack.push(roots[i]);
    while (stack.length) {
      const node = stack.pop()!;
      count++;
      if (node.children) stack.push(...node.children);
    }
    counts[i + 1] = count;
  }
  return counts;
}

const proseCharacters = /^[\p{L}\p{M}\p{N} \t.,!?，。！？、]*$/u;
const proseTypes = new Set(['paragraph', 'heading', 'text', 'strong', 'emphasis', 'delete', 'interpolation']);
const isolatedLine = (source: string, start: number, end: number) =>
  (start === 0 || /\r?\n\r?\n$/.test(source.slice(Math.max(0, start - 4), start)))
  && (end === source.length || /^\r?\n\r?\n/.test(source.slice(end, end + 4)));

function reconcile(before: LocalNode, after: LocalNode, offset: number, shared: { count: number }): LocalNode | undefined {
  if (!proseTypes.has(before.type) || before.type !== after.type || before.depth !== after.depth
    || (before.type !== 'text' && before.value !== after.value) || before.children?.length !== after.children?.length) return;
  let children = before.children;
  if (before.children && after.children) {
    for (let i = 0; i < before.children.length; i++) {
      const child = reconcile(before.children[i], after.children[i], offset, shared);
      if (!child) return;
      if (child !== before.children[i]) { if (children === before.children) children = before.children.slice(); children![i] = child; }
    }
  }
  const range = shiftRange(after.range, offset);
  if (children === before.children && before.value === after.value && range.start === before.range.start && range.end === before.range.end) {
    shared.count++;
    return before;
  }
  return { ...before, range, ...(children && { children }), ...(after.type === 'text' && { value: after.value }) };
}

export function shiftNodes(nodes: LocalNode[], start: number, offset: number, onRoot?: (before: LocalNode, after: LocalNode) => void): void {
  const shift = (node: LocalNode): LocalNode => ({
    ...node, range: shiftRange(node.range, offset),
    ...(node.children && { children: node.children.map(shift) }),
    ...(node.fallback && { fallback: { ...node.fallback, range: shiftRange(node.fallback.range, offset) } }),
    ...(node.islandMeta?.headings?.length && {
      islandMeta: { ...node.islandMeta, headings: node.islandMeta.headings.map(h => ({ ...h, range: shiftRange(h.range, offset) })) },
    }),
  });
  for (let i = start; i < nodes.length; i++) {
    const next = shift(nodes[i]);
    onRoot?.(nodes[i], next);
    nodes[i] = next;
  }
}

export function editProseLine(
  previous: Success, source: string, edit: ReturnType<typeof sourceChange>, lastContextEnd: number, counts: Uint32Array,
  parse: (text: string) => ParsedLocal, onShiftRoot?: (before: LocalNode, after: LocalNode) => void,
): { result: Success; sharedNodes: number; characters: number; index: number } | undefined {
  const before = previous.document.source, roots = previous.document.nodes;
  if ((edit.delta !== 0 && edit.from < lastContextEnd) || edit.oldTo - edit.from > 512 || edit.newTo - edit.from > 512
    || !proseCharacters.test(before.slice(edit.from, edit.oldTo)) || !proseCharacters.test(source.slice(edit.from, edit.newTo))) return;
  const index = findEnclosingIndex(roots, edit.from, edit.oldTo), root = roots[index];
  if (!root || (root.type !== 'paragraph' && root.type !== 'heading')) return;
  const { start, end } = root.range, nextEnd = end + edit.delta;
  if (end - start > 4096 || nextEnd - start > 4096 || nextEnd <= start
    || !isolatedLine(before, start, end) || !isolatedLine(source, start, nextEnd) || /[\r\n\[<>\\`]/.test(before.slice(start, end))) return;
  const text = source.slice(start, nextEnd), parsed = parse(text), paragraph = parsed.nodes[0];
  if (parsed.diagnostics.length || parsed.recoveries?.length || parsed.nodes.length !== 1
    || paragraph.range.start !== 0 || paragraph.range.end !== text.length || parsed.syntaxNodes !== counts[index + 1] - counts[index]) return;
  const shared = { count: 0 }, replacement = reconcile(root, paragraph, start, shared);
  if (!replacement) return;
  const nodes = roots.slice();
  nodes[index] = replacement;
  if (edit.delta) shiftNodes(nodes, index + 1, edit.delta, onShiftRoot);
  const sharedNodes = counts[index] + shared.count + (edit.delta ? 0 : counts[roots.length] - counts[index + 1]);
  return { result: { ...previous, document: { ...previous.document, source, nodes } }, sharedNodes, characters: text.length, index };
}
