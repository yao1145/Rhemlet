import { isScalarBinding, replaceControlLabel } from './control-label-edit';
import { findEnclosingIndex } from './coordinates';
import { shiftNodes } from './prose-edit';
import { walkLocalNodes } from '../../../local/source/source-context';
import type { sourceChange } from '../../../local/source/source-change';
import type { LocalDocument, LocalNode } from '../../../local/types';

/** Plain stock panels with independently bound leaf controls. */
export function nestedNumericControls(document: LocalDocument): boolean {
  let panels = 0, controls = 0;
  for (const node of walkLocalNodes(document.nodes)) {
    if (node.type !== 'component' || node.fallback) return false;
    if (node.name === 'panel') {
      if (Object.keys(node.attrs ?? {}).length || !node.children?.length) return false;
      panels++;
    } else if (isScalarBinding(document, node)) controls++;
    else return false;
  }
  return panels > 0 && controls > 0 && controls === Object.keys(document.bindings).length;
}

export function editNestedControlLabel(
  document: LocalDocument, source: string, edit: ReturnType<typeof sourceChange>,
): { nodes: LocalNode[]; index: number } | undefined {
  function patch(nodes: LocalNode[]): { nodes: LocalNode[]; index: number } | undefined {
    const index = findEnclosingIndex(nodes, edit.from, edit.oldTo);
    if (index < 0) return;
    const node = nodes[index];
    const replacement = node.name === 'panel'
      ? (() => {
        const inner = patch(node.children!);
        return inner && { ...node, children: inner.nodes, range: { start: node.range.start, end: node.range.end + edit.delta } };
      })()
      : replaceControlLabel(node, document.source, source, edit);
    if (!replacement) return;
    const revised = nodes.slice();
    revised[index] = replacement;
    if (edit.delta) shiftNodes(revised, index + 1, edit.delta);
    return { nodes: revised, index };
  }
  return patch(document.nodes);
}
