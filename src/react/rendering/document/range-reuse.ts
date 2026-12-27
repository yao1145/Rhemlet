import type { LocalNode, LocalRuntime } from '../../../local/types';
import { isTranslated, rangeIdentity, sameRangeIdentity } from '../../../local/compilation/range-identity';
import { localRuntimeNode } from '../../../local/runtime/runtime-core';
import type { LocalReactConfig } from '../../sdk-core';
import { isStockView } from '../../stock-view';

const independent = new Set([
  'heading', 'paragraph', 'text', 'rawBody', 'emphasis', 'strong', 'delete', 'inlineCode',
  'blockquote', 'break', 'thematicBreak', 'list', 'listItem', 'link', 'code', 'interpolation',
  'table', 'tableRow', 'tableCell', 'math', 'inlineMath', 'comment', 'definition',
]);

/** Per installed config. Unknown, deferred, slot, HTML, host and recovery nodes take the normal path. */
export function createRangeReuse(config: LocalReactConfig, recoverRenderErrors = false) {
  const allowed = new Set(config.implementations.filter(isStockView).map(v => v.definition.name));
  const cache = new WeakMap<object, boolean>(), anchorIndependent = new WeakMap<object, boolean>();
  const accepts = (node: LocalNode, anchorsChanged: boolean): boolean => {
    if (anchorsChanged && (node.type === 'heading' || node.type === 'link' || node.name === 'jump'
      || node.name === 'anchor' || (node.type !== 'component' && node.attrs))) return false;
    if (node.macroUseRange || (node.attrs?.id !== undefined && node.type !== 'component')) return false;
    // Recovery can display authored source and report absolute positions for these views.
    // Refresh their scopes after a translation; unrelated prose remains reusable.
    if (recoverRenderErrors && (node.type === 'component' || node.type === 'interpolation'
      || node.type === 'math' || node.type === 'inlineMath')) return false;
    if (node.type === 'component' ? !allowed.has(node.name ?? '') : !independent.has(node.type)) return false;
    return !node.children || node.children.every(child => accepts(child, anchorsChanged));
  };
  return (before: LocalNode, after: LocalNode, anchorsChanged = false): boolean => {
    if (before !== after && !sameRangeIdentity(before, after)) return false;
    const memo = anchorsChanged ? anchorIndependent : cache, token = rangeIdentity(after);
    const known = memo.get(token);
    if (known !== undefined) return known;
    const valid = accepts(after, anchorsChanged);
    memo.set(token, valid);
    return valid;
  };
}

export function syncSourceRange(el: Element, node: LocalNode): void {
  const start = String(node.range.start), end = String(node.range.end);
  if (el.getAttribute('data-rhm-source-start') !== start) el.setAttribute('data-rhm-source-start', start);
  if (el.getAttribute('data-rhm-source-end') !== end) el.setAttribute('data-rhm-source-end', end);
}

export function refreshTranslatedLocations(root: HTMLElement, runtime: LocalRuntime): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-rhm-source-node]')) {
    const id = el.getAttribute('data-rhm-source-node');
    const node = id && localRuntimeNode(runtime, id);
    if (!node || !isTranslated(node) || node.type !== el.getAttribute('data-rhm-source-type') || el.closest('.local-document') !== root) continue;
    syncSourceRange(el, node);
  }
}
