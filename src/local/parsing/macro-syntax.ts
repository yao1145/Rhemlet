import type { LocalNode } from '../types';

type Registry = ReadonlyMap<string, unknown>;

export function isMacroDefinition(node: LocalNode, registry: Registry): boolean {
  return node.type === 'component' && node.name === 'macro' && !registry.has(node.name);
}

export function isMacroCall(node: LocalNode, registry: Registry): boolean {
  return node.type === 'component' && node.name === 'use' && !registry.has('use');
}

// Skip the tree walk for ordinary documents. Only parsed tags count, so code
// samples and opaque bodies never activate expansion or private state.
export function containsMacros(source: string, nodes: readonly LocalNode[], registry: Registry): boolean {
  if (!source.includes('<macro') && !source.includes('<use')) return false;
  function visit(node: LocalNode): boolean {
    return isMacroDefinition(node, registry) || isMacroCall(node, registry) || !!node.children?.some(visit);
  }
  return nodes.some(visit);
}
