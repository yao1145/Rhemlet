import type { LocalCompileResult, LocalDocument, LocalNode } from '../../../local/types';
import type { sourceChange } from '../../../local/source/source-change';
import { findEnclosingIndex } from './coordinates';

type Success = Extract<LocalCompileResult, { ok: true }>;

const safeLabel = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,!?:()_-]*$/u;
const lineSeparators = /^(?:\r?\n)+$/;
const quotedAttribute = /([a-z][a-z0-9-]*)[ \t]*=[ \t]*(?:"([^"\\<>\r\n]*)"|'([^'\\<>\r\n]*)')/gy;

export function isScalarBinding(doc: LocalDocument, node: LocalNode): boolean {
  const bind = node.attrs?.bind;
  if ((node.name !== 'slider' && node.name !== 'number') || node.children?.length
    || typeof bind !== 'string' || bind.startsWith('@') || !Object.hasOwn(doc.bindings, bind)) return false;
  const binding = doc.bindings[bind];
  return binding.type === 'number' && binding.nodeIds.length === 1 && binding.nodeIds[0] === node.id;
}

export function flatNumericControls(result: Success): boolean {
  const doc = result.document;
  if (doc.nodes.length < 2 || doc.nodes.length !== Object.keys(doc.bindings).length
    || doc.capabilities || doc.macroConfigKey || doc.themeRange || doc.dynamicConstraints
    || doc.validations || doc.externals || doc.computations || doc.choiceConstraints || doc.bindingSlots) return false;
  let end = 0;
  for (const node of doc.nodes) {
    if (node.type !== 'component' || node.fallback || !isScalarBinding(doc, node)
      || (node.range.start !== end && !lineSeparators.test(doc.source.slice(end, node.range.start)))
      || (end !== 0 && node.range.start === end)) return false;
    end = node.range.end;
  }
  return end === doc.source.length || lineSeparators.test(doc.source.slice(end));
}

function labelRange(text: string, name: string): { start: number; end: number; value: string } | undefined {
  const opener = `<${name}`;
  if (!text.startsWith(opener)) return;
  let offset = opener.length, label: { start: number; end: number; value: string } | undefined;
  while (offset < text.length) {
    const before = offset;
    while (text[offset] === ' ' || text[offset] === '\t') offset++;
    if (text.length - offset <= 2 && /^(?:\/?>)$/.test(text.slice(offset))) return label;
    if (before === offset) return;
    quotedAttribute.lastIndex = offset;
    const attr = quotedAttribute.exec(text);
    if (!attr) return;
    offset = quotedAttribute.lastIndex;
    if (attr[1] !== 'label') continue;
    if (label) return;
    const value = attr[2] ?? attr[3];
    label = { start: offset - 1 - value.length, end: offset - 1, value };
  }
}

export function editControlLabel(previous: Success, source: string, edit: ReturnType<typeof sourceChange>):
  { result: Success; sharedNodes: number; characters: number; index: number } | undefined {
  const roots = previous.document.nodes, index = findEnclosingIndex(roots, edit.from, edit.oldTo);
  const replacement = index >= 0 ? replaceControlLabel(roots[index], previous.document.source, source, edit) : undefined;
  if (!replacement) return;
  const nodes = roots.slice();
  nodes[index] = replacement;
  if (edit.delta) {
    for (let i = index + 1; i < nodes.length; i++) {
      const prior = nodes[i];
      nodes[i] = { ...prior, range: { start: prior.range.start + edit.delta, end: prior.range.end + edit.delta } };
    }
  }
  return { result: { ...previous, document: { ...previous.document, source, nodes } },
    sharedNodes: edit.delta ? index : roots.length - 1, characters: replacement.range.end - replacement.range.start, index };
}

export function replaceControlLabel(
  node: LocalNode, previousSource: string, source: string, edit: ReturnType<typeof sourceChange>,
): LocalNode | undefined {
  const { start, end } = node.range, length = end - start, nextLength = length + edit.delta;
  if (length > 4096 || nextLength > 4096 || nextLength <= 0) return;
  const label = labelRange(previousSource.slice(start, end), node.name!);
  if (!label || label.value !== node.attrs?.label || !safeLabel.test(label.value)
    || edit.from < start + label.start || edit.oldTo > start + label.end) return;
  const value = source.slice(start + label.start, start + label.end + edit.delta);
  if (safeLabel.test(value)) return { ...node, attrs: { ...node.attrs, label: value }, range: { start, end: end + edit.delta } };
}
