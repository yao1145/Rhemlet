import type { LocalNode } from '../types';

type Registry = ReadonlyMap<string, unknown>;

export const isMacroDefinition = (node: LocalNode, registry: Registry): boolean =>
  node.type === 'component' && node.name === 'macro' && !registry.has(node.name);

export const isMacroCall = (node: LocalNode, registry: Registry): boolean =>
  node.type === 'component' && node.name === 'use' && !registry.has('use');

export function containsMacros(source: string, nodes: readonly LocalNode[], registry: Registry): boolean {
  if (!source.includes('<macro') && !source.includes('<use')) return false;
  const visit = (node: LocalNode): boolean =>
    isMacroDefinition(node, registry) || isMacroCall(node, registry) || !!node.children?.some(visit);
  return nodes.some(visit);
}
