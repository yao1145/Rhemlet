import { DEFAULT_MAX_LOCAL_PARSE_WORK, MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { inheritDocumentPresentation } from '../../../local/compilation/presentation-revision';
import { replaceControlLabel } from '../../core/incremental/control-label-edit';
import { countRootNodes, shiftNodes } from '../../core/incremental/prose-edit';
import { inheritStaticBlock, markStaticBlock } from '../../../local/compilation/static-block-identity';
import { isolatedReference, relocate, relocateDocument, retainPresentationEdit } from '../../core/incremental/document-edit';
import { macroSyntax, retainMacroSyntax } from '../../core/syntax/authored-syntax';
import { editDefinition } from './references';
import type { RevisionResult } from '../../core/session/compiler';
import type { SyntaxRevision } from '../../core/incremental/revision';
import { locateSequence } from '../../core/syntax/sequence';
import { shiftNodes as shiftSyntax, type GreenNode } from '../../core/syntax/syntax';
import { replaceSpan } from '../../core/incremental/table-edit';
import { createHeadingAnchors } from '../../../local/parsing/heading-anchors';
import type { sourceChange } from '../../../local/source/source-change';
import { walkLocalNodes } from '../../../local/source/source-context';
import type { LocalCompileResult, LocalDocument, LocalNode } from '../../../local/types';

type Change = ReturnType<typeof sourceChange>;
const common = /^[a-zA-Z0-9 ,!?\u3400-\u9fff\u3001\u3002\uff0c\uff01\uff1f]+$/;
const plain = /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d ,!?\u3001\u3002\uff0c\uff01\uff1f]+$/u;
const WORD = /^\p{L}(?:[\p{L}\p{M}\p{N} ]*\p{L})?$/u;
const PROSE_PREFIX = /^\p{L}[\p{L}\p{M}\p{N} ]*[:：]? $/u;

function literal(value: string): boolean {
  if (value.endsWith('.')) {
    if (/^\d+\.$/.test(value)) return false;
    value = value.slice(0, -1);
  }
  return common.test(value) || plain.test(value);
}

interface Layout { readonly leaf: string; readonly width: number; readonly layers: LocalNode[][] }
interface Navigation { readonly explicit: Set<string>; readonly targets: string[]; readonly candidates: LocalNode[] }
const counts = new WeakMap<LocalNode[], Uint32Array>();
const layouts = new WeakMap<LocalNode[], Layout>();
const indexes = new WeakMap<LocalNode[], Navigation>();

function replaceText(node: LocalNode, before: string, source: string, change: Change, accepts = literal): LocalNode | undefined {
  const { start, end } = node.range;
  if (node.type !== 'text' || !node.value || node.value.length > 4096 || node.value !== before.slice(start, end) || !accepts(node.value)) return;
  const value = source.slice(start, end + change.delta);
  if (!accepts(value) || value.startsWith(' ') !== node.value.startsWith(' ')
    || value.endsWith(' ') !== node.value.endsWith(' ') || !value.trim()) return;
  return { ...node, value, range: { start, end: end + change.delta } };
}

function validNavigation(before: LocalDocument, after: LocalDocument, root: LocalNode, replacement: LocalNode): boolean {
  let index = indexes.get(before.nodes);
  if (!index) {
    const nav = new Map<string, { anchor?: string; target?: string }>();
    for (const def of before.componentDefinitions ?? []) {
      const anchor = def.rules?.find(r => r.kind === 'anchor')?.id, target = def.rules?.find(r => r.kind === 'navigation')?.target;
      if (anchor || target) nav.set(def.name, { anchor, target });
    }
    if (!nav.size) return true;
    index = { explicit: new Set(), targets: [], candidates: [] };
    for (const node of walkLocalNodes(before.nodes)) {
      if (node.type !== 'component' && node.type !== 'hostComponent') {
        if (node.type === 'heading' || node.attrs?.id) index.candidates.push(node);
        continue;
      }
      const rule = nav.get(node.name!);
      if (rule?.anchor) { const id = node.attrs?.[rule.anchor]; if (!id) return false; index.explicit.add(id); }
      if (rule?.target) { const target = node.attrs?.[rule.target]; if (!target) return false; index.targets.push(target); }
    }
  }
  const candidates = index.candidates.slice(), at = candidates.findIndex(n => n.id === root.id);
  if (at < 0) return false;
  candidates[at] = replacement;
  const headings = new Set<string>();
  for (const id of createHeadingAnchors(after, 'v', false, [], candidates).ids.values()) {
    const slug = id.slice(2);
    if (index.explicit.has(slug)) return false;
    headings.add(slug);
  }
  if (index.targets.some(t => !headings.has(t) && !index.explicit.has(t))) return false;
  indexes.set(after.nodes, { ...index, candidates });
  return true;
}

function literalProse(root: LocalNode, before: string): boolean {
  const { start, end } = root.range;
  if (root.type === 'paragraph') {
    if (root.children?.length === 1) return root.children[0].range.start === start && root.children[0].range.end === end;
    return !!root.children?.length && root.children.every(item =>
      item.type === 'interpolation' || (item.type === 'text' && !!item.value && literal(item.value)));
  }
  return root.type === 'heading' && !!root.children?.length
    && /^#{1,6}[ \t]+$/.test(before.slice(start, root.children[0].range.start))
    && root.children.every(c => c.type === 'text' || c.type === 'interpolation');
}

function styledWord(path: LocalNode[], source: string, previous: string, change: Change): LocalNode | undefined {
  if (path.length < 3 || path[0].type !== 'paragraph' || path[0].range.end - path[0].range.start > 4096
    || !path.slice(1, -1).every(n => n.type === 'strong' || n.type === 'emphasis' || n.type === 'delete')
    || /[\r\n\[<\\&:@]/.test(previous.slice(path[0].range.start, path[0].range.end))) return;
  const leaf = path.at(-1)!;
  if (!leaf.value || !WORD.test(leaf.value)) return;
  const next = replaceText(leaf, previous, source, change);
  return next?.value && WORD.test(next.value) ? next : undefined;
}

const isTableBody = ([root, table, row, cell]: LocalNode[], len: number) =>
  len === 5 && root.type === 'component' && root.name === 'table'
  && Object.keys(root.attrs ?? {}).every(name => name === 'label')
  && table.type === 'table' && row.type === 'tableRow' && table.children?.[0] !== row
  && cell.type === 'tableCell' && cell.children?.length === 1;

function isMarkdownContainer(doc: LocalDocument, node: LocalNode): boolean {
  if (node.type !== 'component' && node.type !== 'hostComponent') return false;
  const def = doc.componentDefinitions?.find(item => item.name === node.name);
  return def?.form === 'container' && def.structure?.rule === 'any' && !def.legacyHost && !def.bindings
    && (def.rules ?? []).every(r => r.kind === 'require-full-interpolation' || r.kind === 'self-binding-read');
}

function hasPresentationLabel(doc: LocalDocument, node: LocalNode): boolean {
  if (node.type !== 'component' && node.type !== 'hostComponent') return false;
  const def = doc.componentDefinitions?.find(item => item.name === node.name);
  const label = def?.props.label, binding = def?.bindings?.value;
  if (def?.form !== 'leaf' || def.structure?.rule !== 'none' || def.legacyHost
    || label?.kind !== 'string' || label.pattern !== undefined || label.color || label.enum
    || !def.bindings || Object.keys(def.bindings).length !== 1
    || binding?.family !== 'number' || binding.bind !== 'bind' || binding.initial !== 'initial' || binding.compare?.includes('label')
    || Object.values(binding.constraints ?? {}).some(v => 'prop' in v && v.prop === 'label')) return false;
  return (def.rules ?? []).every(r =>
    r.kind === 'dynamic-constraints' ? !r.attributes.includes('label') : r.kind === 'numeric-range' && !Object.values(r).includes('label'));
}

/** Mirror a validated literal or label in the authored tree. */
export function advancePresentation(revision: SyntaxRevision, leaf: LocalNode, delta: number): SyntaxRevision | undefined {
  const span = locateSequence(revision.tree, leaf.range.start);
  if (!span?.item.node) return;
  const start = leaf.range.start - span.start, end = leaf.range.end - span.start - delta;
  function update(node: GreenNode): GreenNode | undefined {
    if (node.tableBody || node.from > start || node.to < end) return;
    const to = node.to + delta;
    if (node.from === start && node.to === end && node.type === leaf.type) {
      if (node.type === 'text') return { ...node, to, value: leaf.value };
      if (node.type === 'definition') return { ...node, to, url: leaf.url, title: leaf.title };
      if (node.componentLeaf && node.name === leaf.name && node.attrs?.label && leaf.attrs?.label) {
        return { ...node, to, attrs: { ...node.attrs, label: leaf.attrs.label } };
      }
    }
    const index = node.children?.findIndex(c => c.from <= start && c.to >= end) ?? -1;
    const updated = index >= 0 ? update(node.children![index]) : undefined;
    return updated && { ...node, to, children: [...node.children!.slice(0, index), updated, ...shiftSyntax(node.children!.slice(index + 1), delta)] };
  }
  const node = update(span.item.node);
  return node && { ...revision, tree: replaceSpan(revision.tree, span.index, { ...span.item, node, width: span.item.width + delta }) };
}

function retainAuthoredEdit(
  before: LocalDocument, after: LocalDocument, leaf: LocalNode, changed: LocalNode,
  edit: { from: number; to: number; inserted: number }, delta: number,
): void {
  const syntax = macroSyntax(before);
  if (!syntax) return;
  const { start, end } = leaf.range;
  const contains = (node: LocalNode) => node.range.start <= start && end <= node.range.end;
  function replace(node: LocalNode): LocalNode | undefined {
    const range = { start: node.range.start, end: node.range.end + delta };
    if (node.type === leaf.type && node.range.start === start && node.range.end === end) {
      if (node.type === 'text' && node.value === leaf.value) return { ...node, range, value: changed.value };
      if (node.type === 'definition' && node.url === leaf.url && node.title === leaf.title) return { ...node, range, url: changed.url, title: changed.title };
      if (node.name === leaf.name && node.attrs?.label === leaf.attrs?.label && changed.attrs?.label !== undefined) {
        return { ...node, range, attrs: { ...node.attrs, label: changed.attrs.label } };
      }
      return;
    }
    const child = node.children?.find(contains), next = child && replace(child);
    return next && { ...node, range, children: node.children!.map(item => item === child ? next : delta ? relocate(item, edit, delta) : item) };
  }
  const owner = syntax.nodes.find(contains), replacement = owner && replace(owner);
  const parsed = replacement && retainPresentationEdit(syntax, replacement, edit, delta);
  if (parsed) retainMacroSyntax(after, parsed);
}

const isStructuralRecovery = (code: string) => code === 'local.recovery.unclosed'
  || code === 'local.recovery.mismatch' || code === 'local.recovery.stray-close'
  || code === 'local.html.repair' || code === 'local.html.literal';
const unaffectedBy = (r: { start: number; end: number }, change: Change) =>
  r.end <= change.from || (change.delta === 0 && change.oldTo <= r.start);

/** Publish a path copy only for value-only changes in the final grammar. */
export function editPresentation(
  previous: LocalCompileResult, source: string, change: Change, blocks: number, profile: boolean, loose = false,
  maxParseWork = DEFAULT_MAX_LOCAL_PARSE_WORK,
): (RevisionResult & { sharedNodes?: number; leaf: LocalNode }) | undefined {
  if (!previous.ok || previous.transientDiagnostics?.length
    || change.oldTo - change.from + change.newTo - change.from > 512 || source.length > MAX_LOCAL_DOCUMENT_LENGTH
    || source.length * 80 > maxParseWork) return;
  const doc = previous.document;
  if (doc.capabilities || doc.html) return;
  const before = doc.source, { delta } = change;
  const edit = { from: change.from, to: change.oldTo, inserted: change.newTo - change.from };
  const path: LocalNode[] = [], indices: number[] = [];
  for (let layer: LocalNode[] | undefined = doc.nodes; layer?.length;) {
    const index = layer.findIndex(n => n.range.start <= change.from && n.range.end >= change.oldTo);
    const node: LocalNode | undefined = layer[index];
    if (!node || !node.id.startsWith('local-') || node.synthetic || node.fallback || node.macroUseRange) return;
    indices.push(index);
    path.push(node);
    layer = node.children;
  }
  const root = path[0], leaf = path.at(-1);
  if (!leaf) return;
  if (previous.diagnostics.length || previous.recoveries?.length) {
    // A literal edit strictly inside an ordinary top-level paragraph cannot
    // change tag matching or the resynchronizing heading. Keep recovery records
    // only when their source ranges and diagnostic coordinates remain unchanged.
    if (!loose || !previous.recoveries?.length || root.type !== 'paragraph'
      || path.length !== 2 || root.children?.length !== 1 || leaf.type !== 'text'
      || change.from <= leaf.range.start || change.oldTo >= leaf.range.end
      || previous.diagnostics.some(d => d.severity !== 'warning' || !isStructuralRecovery(d.code)
        || !unaffectedBy(d.range, change))
      || previous.recoveries.some(r => !isStructuralRecovery(r.code)
        || !unaffectedBy(r.causeRange, change) || !unaffectedBy(r.affectedRange, change))) return;
  }
  let depth = 0;
  while (depth < path.length - 1 && isMarkdownContainer(doc, path[depth])) depth++;
  const block = path[depth];
  let next: LocalNode | undefined;
  if (root === leaf && leaf.type === 'definition' && !doc.extensions) {
    const { start, end } = leaf.range;
    if (!isolatedReference(before, start, end)) return;
    const fields = editDefinition(before.slice(start, end), source.slice(start, end + delta));
    if (fields) next = { ...leaf, ...fields, range: { start, end: end + delta } };
  } else if (block === leaf && leaf.attrs?.bind && !leaf.attrs.bind.startsWith('@') && hasPresentationLabel(doc, leaf)) {
    next = replaceControlLabel(leaf, before, source, change);
  } else if ((path.length === depth + 2 && (depth === 0 || block.type === 'paragraph') && literalProse(block, before)) || isTableBody(path, path.length)) {
    next = replaceText(leaf, before, source, change);
  } else if (block.type === 'paragraph' && block.children?.[0] === leaf && block.range.start === leaf.range.start && block.children[1]?.type === 'strong') {
    next = replaceText(leaf, before, source, change, v => PROSE_PREFIX.test(v));
  } else if (leaf.type === 'text') {
    next = styledWord(depth ? path.slice(depth) : path, source, before, change);
  }
  if (!next) return;
  const changedLeaf = next;
  const previousLayout = layouts.get(doc.nodes), layout = previousLayout?.leaf === leaf.id ? previousLayout : undefined;
  const restore = delta && layout?.width === next.range.end - next.range.start ? layout : undefined;
  const pureMarkdown = !doc.macroConfigKey && !doc.usedComponents?.length;
  const copy = (nodes: LocalNode[], level: number, replacement: LocalNode) => {
    const index = indices[level], result = (restore?.layers[level] ?? nodes).slice();
    result[index] = replacement;
    if (restore || !delta) return result;
    if (pureMarkdown && nodes === doc.nodes) shiftNodes(result, index + 1, delta, inheritStaticBlock);
    else for (let i = 0; i < nodes.length; i++) if (i !== index) result[i] = relocate(nodes[i], edit, delta);
    return result;
  };
  for (let i = path.length - 2; i >= 0; i--) {
    const parent = path[i];
    next = { ...parent, children: copy(parent.children!, i + 1, next), range: { start: parent.range.start, end: parent.range.end + delta } };
  }
  const nodes = copy(doc.nodes, 0, next);
  const document = relocateDocument(doc, source, nodes, edit);
  if (root.type === 'heading' && !validNavigation(doc, document, root, next)) return;
  if (doc.macroConfigKey) retainAuthoredEdit(doc, document, leaf, changedLeaf, edit, delta);
  if (delta && nodes.length > 1) {
    layouts.set(nodes, { leaf: leaf.id, width: leaf.range.end - leaf.range.start, layers: [doc.nodes.slice(), ...path.slice(0, -1).map(n => n.children!)] });
  } else if (!delta && layout) layouts.set(nodes, layout);
  markStaticBlock(next, {});
  inheritDocumentPresentation(doc, document, next);
  let sharedNodes: number | undefined;
  if (profile) {
    const prefix = counts.get(doc.nodes) ?? (!delta ? countRootNodes(doc.nodes) : undefined);
    if (prefix) counts.set(nodes, prefix);
    if (!delta) sharedNodes = prefix![nodes.length] - path.length;
    else if (!doc.macroConfigKey) {
      sharedNodes = prefix ? prefix[indices[0]] : countRootNodes(doc.nodes.slice(0, indices[0]))[indices[0]];
      for (let i = 1; i < indices.length; i++) if (indices[i]) sharedNodes += countRootNodes(path[i - 1].children!.slice(0, indices[i]))[indices[i]];
    } else {
      let shared = 0;
      const visit = (a: LocalNode, b: LocalNode) => { if (a === b) shared++; a.children?.forEach((c, i) => visit(c, b.children![i])); };
      nodes.forEach((n, i) => visit(doc.nodes[i], n));
      sharedNodes = shared;
    }
  }
  return {
    supported: true, result: { ...previous, document }, sharedNodes, leaf: changedLeaf,
    work: { semantics: 'reused', reparsedFrom: leaf.range.start, reparsedTo: leaf.range.end + delta,
      scannedCodeUnits: leaf.range.end + delta - leaf.range.start, parsedSpans: 1, reusedSpans: Math.max(0, blocks - 1) },
  };
}
