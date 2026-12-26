import type { LocalNode } from '../types';

const isBlankText = (node: LocalNode): boolean => node.type === 'text' && /^\s*$/.test(node.value ?? '');

function ignorable(node: LocalNode): boolean {
  return node.type === 'comment'
    || isBlankText(node)
    || (node.type === 'paragraph' && (node.children ?? []).every(isBlankText));
}

function findSibling(nodes: readonly LocalNode[], from: number, step: -1 | 1): number {
  for (let i = from; i >= 0 && i < nodes.length; i += step) {
    if (!ignorable(nodes[i])) return i;
  }
  return -1;
}

export const previousConditionalSiblingIndex = (nodes: readonly LocalNode[], index: number): number =>
  findSibling(nodes, index - 1, -1);

export const nextConditionalSiblingIndex = (nodes: readonly LocalNode[], index: number): number =>
  findSibling(nodes, index + 1, 1);

export function conditionalBranchIssue(nodes: readonly LocalNode[], index: number): 'without-if' | 'duplicate' | undefined {
  const prev = nodes[previousConditionalSiblingIndex(nodes, index)];
  if (prev?.type === 'component' && prev.name === 'if') return;
  if (prev?.type === 'component' && prev.name === 'else') {
    return prev.attrs?.when === undefined ? 'duplicate' : undefined;
  }
  return 'without-if';
}
