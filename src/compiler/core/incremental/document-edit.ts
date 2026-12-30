import { inheritPresentationRevision, markPresentationRevision } from '../../../local/compilation/presentation-revision';
import { inheritStaticBlock, markStaticBlock, staticBlockIdentity } from '../../../local/compilation/static-block-identity';
import { replaceControlLabel } from './control-label-edit';
import { planFencedMarkdown } from '../../../local/parsing/fast-markdown';
import { SourceContext, walkLocalNodes } from '../../../local/source/source-context';
import { plainCompiledData } from '../publication/compiled-data';
import type { LocalCompileResult, LocalDocument, LocalNode, SourceRange } from '../../../local/types';
import type { ParsedLocal } from '../syntax/document-parser';
import type { SourceEdit } from './revision';
import { move, relocateDocument, shiftRange } from './coordinates';
export { relocateDocument } from './coordinates';

type Success = Extract<LocalCompileResult, { ok: true }>;
interface PatchedBlock { nodes: LocalNode[]; replacement: LocalNode; start: number; end: number }

const editableRoots = new Set(['paragraph', 'heading', 'code', 'table', 'blockquote']);
const presentationNodes = new Set([
  ...editableRoots, 'text', 'inlineCode', 'strong', 'emphasis', 'delete', 'tableRow', 'tableCell',
  'break', 'link', 'list', 'listItem', 'thematicBreak',
]);
const proseEdit = /^[\p{L}\p{M}\p{N} .,!?:;，。！？：；、]*$/u;
const localSyntaxEdit = /^[^\r\n<>\[\]{}\x60]*$/u;
const blankLine = /(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))/g;

const isIndentedCode = (node: LocalNode | undefined, source: string) =>
  node?.type === 'code' && !/^ {0,3}[\x60~]/.test(source.slice(node.range.start, node.range.start + 4));
const lineEndBefore = (source: string, at: number) =>
  source[at - 1] === '\n' ? at - (source[at - 2] === '\r' ? 2 : 1) : source[at - 1] === '\r' ? at - 1 : at;
const wholeLine = (source: string, start: number, end: number) =>
  (start === 0 || lineEndBefore(source, start) < start) && (end === source.length || /[\r\n]/.test(source[end]));
const isReactiveMdFence = (lang?: string | null) => lang?.trim().toLowerCase() === 'reactive-md';
const nodeIdNum = (node: LocalNode) => Number(node.id.slice(6));
const replaceRoots = (nodes: LocalNode[], index: number, replacement: LocalNode, edit: SourceEdit, delta: number) =>
  nodes.map((node, i) => i === index ? replacement : delta ? relocate(node, edit, delta) : node);

function isolated(source: string, start: number, end: number): boolean {
  if (end !== source.length && !/^(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r)/.test(source.slice(end, end + 4))) return false;
  if (start === 0) return true;
  const prevEnd = lineEndBefore(source, start);
  if (prevEnd === start) return false;
  if (prevEnd === 0 || lineEndBefore(source, prevEnd) < prevEnd) return true;
  const prevStart = Math.max(source.lastIndexOf('\r', prevEnd - 1), source.lastIndexOf('\n', prevEnd - 1)) + 1;
  return /^ {0,3}#{1,6}(?:[ \t]|$)/.test(source.slice(prevStart, prevEnd));
}

export function isolatedReference(source: string, start: number, end: number): boolean {
  const terminal = source.length - end <= 2 && /^(?:\r\n?|\n)$/.test(source.slice(end));
  return isolated(source, start, terminal ? source.length : end);
}

/** Update coordinates without changing the canonical IDs or mutating a published snapshot. */
export function relocate(node: LocalNode, edit: SourceEdit, delta: number): LocalNode {
  const m = (r: SourceRange) => move(r, edit.from, edit.to, delta), range = m(node.range);
  if (range === node.range && !node.id.startsWith('macro:')) return node;
  const next: LocalNode = {
    ...node, range,
    ...(node.children?.length && { children: node.children.map(c => relocate(c, edit, delta)) }),
    ...(node.macroUseRange && { macroUseRange: m(node.macroUseRange) }),
    ...(node.inlineImageRange && { inlineImageRange: m(node.inlineImageRange) }),
    ...(node.syntheticBoundary && { syntheticBoundary: m(node.syntheticBoundary) }),
    ...(node.fallback && { fallback: { ...node.fallback, range: m(node.fallback.range) } }),
  };
  if (node.type === 'tableRow' && !staticBlockIdentity(node)) markStaticBlock(node, {});
  inheritStaticBlock(node, next);
  return next;
}

function sameField(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>, keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameField(a[k], b[k]));
}

function sameShiftedNode(left: LocalNode, right: LocalNode, edit: SourceEdit, delta: number): boolean {
  if (left === right) return true;
  if (left.id !== right.id || left.type !== right.type || left.fallback || right.fallback
    || !sameField(move(left.range, edit.from, edit.to, delta), right.range)) return false;
  const keys = Object.keys(left) as (keyof LocalNode)[];
  return keys.length === Object.keys(right).length && keys.every(key => {
    if (!Object.hasOwn(right, key)) return false;
    if (key === 'range') return true;
    if (key === 'macroUseRange' || key === 'syntheticBoundary' || key === 'inlineImageRange') {
      const range = left[key];
      return sameField(range && move(range, edit.from, edit.to, delta), right[key]);
    }
    if (key === 'children') return left.children?.length === right.children?.length
      && (left.children?.every((c, i) => sameShiftedNode(c, right.children![i], edit, delta)) ?? true);
    return sameField(left[key], right[key]);
  });
}

/** The shared session may publish authored nodes once their dictionaries are plain. */
export class DocumentNodePublisher {
  private readonly nodes = new WeakMap<LocalNode, LocalNode>();
  private readonly attributes = new WeakMap<Record<string, string>, Record<string, string>>();

  publish(result: LocalCompileResult): LocalCompileResult {
    if (!result.ok || result.diagnostics.length || result.recoveries?.length
      || result.document.capabilities || result.document.extensions) return plainCompiledData(result);
    const nodes = result.document.nodes.map(node => { if (!staticBlockIdentity(node)) markStaticBlock(node, {}); return this.node(node); });
    const owned = new Set<object>([nodes]);
    const deps = result.document.dependencies;
    if (deps && Object.getPrototypeOf(deps) === Object.prototype) owned.add(deps);
    return plainCompiledData({ ...result, document: { ...result.document, nodes } }, true, owned);
  }

  private node(input: LocalNode): LocalNode {
    const cached = this.nodes.get(input);
    if (cached) return cached;
    let attrs = input.attrs, children = input.children;
    if (attrs && Object.getPrototypeOf(attrs) !== Object.prototype) {
      let ordinary = this.attributes.get(attrs);
      if (!ordinary) {
        ordinary = { ...attrs };
        if (Object.isFrozen(attrs)) Object.freeze(ordinary);
        this.attributes.set(attrs, ordinary);
      }
      attrs = ordinary;
    }
    if (children?.length) {
      for (let i = 0; i < children.length; i++) {
        const child = this.node(children[i]);
        if (child !== children[i]) { if (children === input.children) children = children.slice(); children[i] = child; }
      }
    }
    const result = attrs !== input.attrs || children !== input.children
      ? { ...input, ...(attrs && { attrs }), ...(children && { children }) } : input;
    inheritStaticBlock(input, result);
    this.nodes.set(input, result);
    return result;
  }
}

export function preserveDocumentPublication(
  before: LocalDocument | undefined, after: LocalDocument, edit: SourceEdit, delta: number,
): void {
  after.nodes = after.nodes.map((node, index) => {
    const old = before?.nodes[index];
    if (old === node) return node;
    if (old?.id === node.id) {
      const identity = staticBlockIdentity(old);
      if (identity && identity === staticBlockIdentity(node)) {
        return old.range.start === node.range.start && old.range.end === node.range.end ? old : node;
      }
      if (old.range.start === node.range.start && old.range.end === node.range.end && sameField(old, node)) return old;
      if (delta && sameShiftedNode(old, node, edit, delta)) { inheritStaticBlock(old, node); if (staticBlockIdentity(node)) return node; }
    }
    markStaticBlock(node, {});
    return node;
  });
  if (!before) { markPresentationRevision(after, false); return; }
  let sameMetadata = true;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)] as (keyof LocalDocument)[])) {
    if (key === 'source' || key === 'nodes') continue;
    if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key) || !sameField(before[key], after[key])) sameMetadata = false;
    else (after as unknown as Record<string, unknown>)[key] = before[key];
  }
  if (sameMetadata && before.nodes.length === after.nodes.length
    && before.nodes.every((n, i) => n.id === after.nodes[i].id && n.type === after.nodes[i].type)) inheritPresentationRevision(before, after);
  else markPresentationRevision(after, false);
}

function reconcile(before: LocalNode, after: LocalNode, start: number, previous: LocalNode | undefined, semantic: boolean): LocalNode | undefined {
  if ((!semantic && !presentationNodes.has(before.type)) || before.type !== after.type
    || before.fallback || before.synthetic || before.children?.length !== after.children?.length) return;
  const { id: _oi, range: oldRange, children: oldChildren, ...oldFields } = before;
  const { id: _ni, range: newRange, children: newChildren, ...newFields } = after;
  const valueCanChange = previous && (before.type === 'text' || before.type === 'code' || before.type === 'inlineCode'
    || (semantic && (before.type === 'interpolation' || before.type === 'rawBody')));
  const attrsCanChange = previous && semantic && (before.type === 'component' || before.type === 'hostComponent')
    && sameField(Object.keys(before.attrs ?? {}).sort(), Object.keys(after.attrs ?? {}).sort());
  const keys = Object.keys(oldFields) as Array<keyof typeof oldFields>;
  if (keys.length !== Object.keys(newFields).length || keys.some(k => !Object.hasOwn(newFields, k)
    || !(k === 'value' && valueCanChange || k === 'attrs' && attrsCanChange) && !sameField(oldFields[k], newFields[k]))) return;
  const range = shiftRange(newRange, start);
  if (!previous && (oldRange.start !== range.start || oldRange.end !== range.end)) return;
  let children: LocalNode[] | undefined;
  if (oldChildren && newChildren) {
    children = [];
    for (let i = 0; i < oldChildren.length; i++) {
      const child = reconcile(oldChildren[i], newChildren[i], start, previous?.children?.[i], semantic);
      if (!child) return;
      children.push(child);
    }
  }
  if (oldRange.start === range.start && oldRange.end === range.end && sameField(oldFields, newFields)
    && (!children || children.every((c, i) => c === oldChildren![i]))) return before;
  return { ...newFields, id: before.id, range, ...(children && { children }) };
}

function containsContextualSyntax(text: string, root: LocalNode, component: boolean): boolean {
  const literal: SourceRange[] = [];
  const collect = (node: LocalNode): void => {
    const { range } = node;
    if (node.type === 'inlineCode' || (node.type === 'link' && /^\[[^\[\]\r\n]*\]\(/.test(text.slice(range.start - root.range.start, range.end - root.range.start)))) {
      literal.push(range);
    } else node.children?.forEach(collect);
  };
  collect(root);
  let index = 0;
  for (const match of text.matchAll(component ? /\[/g : /[\[<{}]/g)) {
    const at = root.range.start + match.index;
    while (index < literal.length && literal[index].end <= at) index++;
    if (!literal[index] || at < literal[index].start) return true;
  }
  return false;
}

function editLeafPresentation(doc: LocalDocument, source: string, edit: SourceEdit): PatchedBlock | undefined {
  const index = doc.nodes.findIndex(n => n.range.start < edit.from && n.range.end >= edit.to), node = doc.nodes[index];
  if (node?.type !== 'component' || (node.name !== 'number' && node.name !== 'slider')
    || node.children?.length || node.fallback || !node.id.startsWith('local-')) return;
  const delta = source.length - doc.source.length;
  const replacement = replaceControlLabel(node, doc.source, source, { from: edit.from, oldTo: edit.to, newTo: edit.from + edit.inserted, delta });
  return replacement && { replacement, nodes: replaceRoots(doc.nodes, index, replacement, edit, delta), start: replacement.range.start, end: replacement.range.end };
}

function tableRowEdit(table: LocalNode, before: string, source: string, edit: SourceEdit, delta: number, parse: (source: string) => ParsedLocal) {
  const rows = table.children, width = rows?.[0]?.children?.length;
  const index = width && rows ? rows.findIndex(r => r.range.start < edit.from && r.range.end >= edit.to) : -1;
  if (index <= 0 || !rows || !width) return;
  const row = rows[index], { start, end } = row.range, nextEnd = end + delta;
  const oldText = before.slice(start, end), newText = source.slice(start, nextEnd);
  if (newText.length > 8192 || oldText.length > 8192 || oldText[0] !== '|' || oldText.at(-1) !== '|' || containsContextualSyntax(oldText, row, false)) return;
  const prefix = '|' + ' x |'.repeat(width) + '\n|' + ' - |'.repeat(width) + '\n';
  const parseRow = (text: string) => {
    const parsed = parse(prefix + text), parsedRow = parsed.nodes[0]?.children?.[1];
    return !parsed.diagnostics.length && parsed.nodes.length === 1 && parsed.nodes[0].type === 'table'
      && parsed.nodes[0].children?.length === 2 && parsedRow?.range.end === prefix.length + text.length ? parsedRow : undefined;
  };
  const previous = parseRow(oldText), offset = start - prefix.length;
  if (!previous || !reconcile(row, previous, offset, undefined, false)) return;
  const current = parseRow(newText), nextRow = current && reconcile(row, current, offset, previous, false);
  return nextRow && {
    replacement: { ...table, range: { start: table.range.start, end: table.range.end + delta }, children: replaceRoots(rows, index, nextRow, edit, delta) },
    start, end: nextEnd,
  };
}

function editBlock(
  nodes: LocalNode[], before: string, source: string, edit: SourceEdit, parse: (source: string) => ParsedLocal, semantic: boolean,
): PatchedBlock | undefined {
  const index = nodes.findIndex(n => (editableRoots.has(n.type) || (semantic && (n.type === 'component' || n.type === 'hostComponent')))
    && n.id.startsWith('local-') && n.range.start <= edit.from && n.range.end >= edit.to);
  if (index === -1) return;
  const root = nodes[index], { start, end } = root.range, delta = source.length - before.length, nextEnd = end + delta;
  const removed = before.slice(edit.from, edit.to), inserted = source.slice(edit.from, edit.from + edit.inserted);
  const safeEdit = semantic ? localSyntaxEdit : proseEdit;
  if (root.type !== 'code' && (!safeEdit.test(removed) || !safeEdit.test(inserted))) return;
  if (root.type === 'table' && !semantic) {
    const row = tableRowEdit(root, before, source, edit, delta, parse);
    if (row) return { ...row, nodes: replaceRoots(nodes, index, row.replacement, edit, delta) };
  }
  if (end - start > 16_384 || nextEnd - start > 16_384) return;
  const oldText = before.slice(start, end), newText = source.slice(start, nextEnd);
  if (oldText.includes('<!--') || newText.includes('<!--')) return;
  if (root.type === 'code') {
    const infoEnd = oldText.search(/[\r\n]/);
    if (edit.from - start >= 3 && edit.to - start <= infoEnd && !/[\r\n]/.test(inserted)
      && isolated(before, start, end) && isolated(source, start, nextEnd)
      && /^(?:\x60{3}(?!\x60)|~{3}(?!~))/.test(oldText) && oldText.slice(0, 3) === newText.slice(0, 3) && !/[\x60~]/.test(newText[3])) {
      const block = parse(newText), node = block.nodes[0];
      if (block.nodes.length === 1 && node.type === 'code' && !isReactiveMdFence(node.lang) && !isReactiveMdFence(root.lang)
        && node.range.end === newText.length && block.syntaxNodes === 1 && !block.diagnostics.length) {
        const replacement = { ...node, id: root.id, range: { start, end: nextEnd } };
        return { replacement, nodes: replaceRoots(nodes, index, replacement, edit, delta), start, end: nextEnd };
      }
    }
    if ((start > 0 && source[start - 1] !== '\n' && source[start - 1] !== '\r') || /[\r\n`~]/.test(removed + inserted)
      || edit.from - start <= infoEnd || edit.to - start > Math.max(oldText.lastIndexOf('\n'), oldText.lastIndexOf('\r'))) return;
  } else {
    const explicitQuote = root.type === 'blockquote' && oldText.split(/\r\n?|\n/).every(line => /^ {0,3}>/.test(line));
    const boundary = root.type === 'component' || root.type === 'hostComponent' || explicitQuote ? wholeLine : isolated;
    if (containsContextualSyntax(oldText, root, semantic) || !boundary(before, start, end) || !boundary(source, start, nextEnd)) return;
  }
  const parseBlock = (text: string): { node: LocalNode; count: number | undefined } | undefined => {
    if (root.type === 'code') {
      const plan = planFencedMarkdown(text);
      return plan && { node: plan.emit((type, s, e, extra) => ({ type, id: root.id, range: { start: s, end: e }, ...extra }))[0], count: plan.nodeCount };
    }
    const parsed = parse(text), node = parsed.nodes[0];
    return !parsed.diagnostics.length && !parsed.recoveries?.length && parsed.nodes.length === 1
      && node.range.start === 0 && node.range.end === text.length ? { node, count: parsed.syntaxNodes } : undefined;
  };
  const oldBlock = parseBlock(oldText);
  if (!oldBlock || !reconcile(root, oldBlock.node, start, undefined, semantic)) return;
  const newBlock = parseBlock(newText);
  const replacement = newBlock && newBlock.count === oldBlock.count && reconcile(root, newBlock.node, start, oldBlock.node, semantic);
  return replacement ? { replacement, nodes: replaceRoots(nodes, index, replacement, edit, delta), start, end: nextEnd } : undefined;
}

function updateDocumentSyntax(parsed: ParsedLocal, nodes: LocalNode[], edit: SourceEdit, delta: number): ParsedLocal {
  const range = (value: SourceRange) => move(value, edit.from, edit.to, delta);
  return {
    ...parsed, nodes,
    ...(parsed.versionDeclaration && { versionDeclaration: { ...parsed.versionDeclaration, range: range(parsed.versionDeclaration.range) } }),
    ...(parsed.themeRange && { themeRange: range(parsed.themeRange) }),
  };
}

export function editDocumentBlock(
  previous: Success, source: string, edit: SourceEdit, parse: (source: string) => ParsedLocal, stockNumericLabels: boolean, syntax?: ParsedLocal,
): { result: Success; replacement?: LocalNode; start: number; end: number } | undefined {
  const doc = previous.document;
  if (doc.capabilities || doc.extensions || doc.html) return;
  const patch = (syntax && editTrivia(syntax, doc, source, edit))
    ?? (stockNumericLabels ? editLeafPresentation(doc, source, edit) : undefined)
    ?? editBlock(doc.nodes, doc.source, source, edit, parse, false);
  if (!patch) return;
  if (patch.replacement && doc.componentDefinitions?.some(d => d.rules?.some(r => r.kind === 'anchor' || r.kind === 'navigation'))) {
    for (const node of walkLocalNodes([patch.replacement])) if (node.type === 'heading') return;
  }
  if (patch.replacement) markStaticBlock(patch.replacement, {});
  return { result: { ...previous, document: relocateDocument(doc, source, patch.nodes, edit) }, replacement: patch.replacement, start: patch.start, end: patch.end };
}

function editReferenceDefinition(
  parsed: ParsedLocal, before: string, source: string, edit: SourceEdit,
  parse: (source: string) => ParsedLocal, maxNodes: number, referenceTheme?: () => string | undefined,
) {
  const { nodes, regionNodes, syntaxNodes, themeRange } = parsed;
  if (regionNodes === undefined || syntaxNodes === undefined || parsed.diagnostics.length || parsed.recoveries?.length || parsed.versionDeclaration) return;
  const target = nodes.findIndex(r => r.range.start <= edit.from && r.range.end >= edit.to), oldRoot = nodes[target];
  if (!oldRoot || (oldRoot.type !== 'definition' && oldRoot.type !== 'paragraph')) return;
  const { start, end } = oldRoot.range, delta = source.length - before.length, nextEnd = end + delta;
  if (end - start > 2048 || nextEnd - start > 2048 || !isolatedReference(before, start, end) || !isolatedReference(source, start, nextEnd)) return;
  const previous = before.slice(start, end), current = source.slice(start, nextEnd);
  const candidate = /^\[([a-z0-9-]{1,64})\]:[ \t]+[^\r\n<>{}$\x60\\]*$/i;
  const oldLabel = candidate.exec(previous)?.[1], newLabel = candidate.exec(current)?.[1];
  if (!oldLabel || !newLabel) return;
  if (themeRange || parsed.theme) {
    const theme = referenceTheme?.();
    if (!themeRange || !theme || parsed.theme !== theme || themeRange.start !== 0 || regionNodes < 1 || regionNodes > syntaxNodes
      || before.slice(0, themeRange.end) !== '<theme name="' + theme + '">') return;
    const sep = before.startsWith('\r\n\r\n', themeRange.end) ? 4 : before.startsWith('\n\n', themeRange.end) ? 2 : 0;
    const boundary = themeRange.end + sep;
    if (!sep || edit.from < boundary || !nodes.length || nodes[0].range.start < boundary
      || nodes.at(-1)!.range.end > before.length || before.slice(0, boundary) !== source.slice(0, boundary)) return;
  }
  if (oldRoot.type === 'definition' && oldLabel.toLowerCase() === newLabel.toLowerCase()) {
    const line = parse(current), node = line.nodes[0];
    if (line.syntaxNodes === 1 && line.regionNodes === 0 && !line.diagnostics.length && !line.recoveries?.length
      && line.nodes.length === 1 && node.type === 'definition' && node.range.start === 0 && node.range.end === current.length) {
      const replacement = { ...node, id: oldRoot.id, range: { start, end: nextEnd } };
      return { parsed: updateDocumentSyntax(parsed, replaceRoots(nodes, target, replacement, edit, delta), edit, delta), start, end: nextEnd, spans: 1 };
    }
  }
  const selected = new Map<number, number>(), repeated = new Map<string, number>(), offsets: number[] = [], parts: string[] = [];
  let length = 0, cursor = 0;
  for (const [i, root] of nodes.entries()) {
    const { range } = root;
    if (range.start < cursor || before.slice(cursor, range.start).includes('[')) return;
    cursor = range.end;
    const text = before.slice(range.start, range.end);
    if (!text.includes('[')) continue;
    if (root.type === 'component' && text.startsWith('<') && text.lastIndexOf('[') < text.indexOf('>')) continue;
    if ((root.type !== 'paragraph' && root.type !== 'definition') || !isolatedReference(before, range.start, range.end)
      || /[\r\n<>{}$\x60]/.test(text) || selected.size >= 128) return;
    if (root.type === 'paragraph' && i !== target && !text.includes(']:')) {
      const prior = repeated.get(text);
      if (prior !== undefined) { selected.set(i, prior); continue; }
      repeated.set(text, parts.length);
    }
    if (length + text.length > 8192) return;
    selected.set(i, parts.length);
    offsets.push(length);
    parts.push(text);
    length += text.length + 2;
  }
  const slot = selected.get(target);
  if (slot === undefined || before.slice(cursor).includes('[')) return;
  const old = parse(parts.join('\n\n'));
  parts[slot] = current;
  const next = parse(parts.join('\n\n'));
  if (old.syntaxNodes === undefined || next.syntaxNodes === undefined
    || [old, next].some(t => t.regionNodes !== 0 || t.diagnostics.length || t.recoveries?.length || t.nodes.length !== parts.length || t.themeRange || t.versionDeclaration)) return;
  let shift = 0;
  const roots: LocalNode[] = [];
  for (const [i, root] of nodes.entries()) {
    const piece = selected.get(i);
    if (piece === undefined) { roots.push(shiftMarkdown(root, regionNodes, 0, shift, edit, delta, i > target)); continue; }
    const a = old.nodes[piece], b = next.nodes[piece];
    if (a.range.start !== offsets[piece] || b.range.start !== offsets[piece] + (piece > slot ? delta : 0)
      || b.range.end - b.range.start !== parts[piece].length || !reconcile(root, a, root.range.start - offsets[piece], undefined, true)) return;
    const prior = [...walkLocalNodes([root])], idBase = nodeIdNum(root) - nodeIdNum(a);
    let at = 0;
    for (const node of walkLocalNodes([a])) { const id = nodeIdNum(node) + idBase; if (id < regionNodes || prior[at++].id !== 'local-' + id) return; }
    shift += (nodeIdNum(b) - (piece ? nodeIdNum(next.nodes[piece - 1]) : -1)) - (nodeIdNum(a) - (piece ? nodeIdNum(old.nodes[piece - 1]) : -1));
    roots.push(rebaseReference(b, nodeIdNum(root) + shift - nodeIdNum(b), root.range.start + (i > target ? delta : 0) - b.range.start));
  }
  if (syntaxNodes + shift > maxNodes) return;
  return { parsed: { ...updateDocumentSyntax(parsed, roots, edit, delta), syntaxNodes: syntaxNodes + shift, hasSemanticNodes: undefined }, start: 0, end: source.length, spans: selected.size };
}

const rebaseReference = (node: LocalNode, idShift: number, rangeShift: number): LocalNode => ({
  ...node, id: 'local-' + (nodeIdNum(node) + idShift), range: shiftRange(node.range, rangeShift),
  ...(node.children && { children: node.children.map(c => rebaseReference(c, idShift, rangeShift)) }),
});

function shiftMarkdown(
  node: LocalNode, regionNodes: number, regionDelta: number, markdownDelta: number, edit: SourceEdit, delta: number, suffix: boolean,
): LocalNode {
  if (!regionDelta && !markdownDelta && (!suffix || !delta)) return node;
  const id = nodeIdNum(node), shift = id < regionNodes ? (suffix ? regionDelta : 0) : regionDelta + markdownDelta;
  const range = suffix ? move(node.range, edit.from, edit.to, delta) : node.range;
  if (id < regionNodes && !shift && range === node.range) return node;
  let children: LocalNode[] | undefined;
  if (node.children) for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i], shifted = shiftMarkdown(child, regionNodes, regionDelta, markdownDelta, edit, delta, suffix);
    if (child !== shifted) (children ??= node.children.slice())[i] = shifted;
  }
  return !shift && range === node.range && !children ? node : { ...node, id: 'local-' + (id + shift), range, ...(children && { children }) };
}

export function editDocumentSyntax(
  parsed: ParsedLocal, before: string, source: string, edit: SourceEdit, parse: (source: string) => ParsedLocal,
  maxNodes: number, features?: { append: boolean; references: boolean; referenceTheme?: () => string | undefined },
): { parsed: ParsedLocal; start: number; end: number; spans: number } | undefined {
  const patch = editBlock(parsed.nodes, before, source, edit, parse, true);
  if (patch) return { parsed: updateDocumentSyntax(parsed, patch.nodes, edit, source.length - before.length), start: patch.start, end: patch.end, spans: 1 };
  return (features?.references ? editReferenceDefinition(parsed, before, source, edit, parse, maxNodes, features.referenceTheme) : undefined)
    || editHtmlIsland(parsed, before, source, edit, parse, maxNodes)
    || editWindow(parsed, before, source, edit, parse, maxNodes, !!features?.append);
}

function editHtmlIsland(
  parsed: ParsedLocal, before: string, source: string, edit: SourceEdit,
  parse: (source: string) => ParsedLocal, maxNodes: number,
): { parsed: ParsedLocal; start: number; end: number; spans: number } | undefined {
  const { nodes, regionNodes, syntaxNodes } = parsed;
  if (regionNodes === undefined || syntaxNodes === undefined || parsed.diagnostics.length || parsed.recoveries?.length
    || edit.from < (parsed.themeRange?.end ?? 0) || edit.from < (parsed.versionDeclaration?.range.end ?? 0)) return;
  const index = nodes.findIndex(n => n.type === 'htmlIsland' && n.range.start <= edit.from && edit.to <= n.range.end);
  if (index === -1) return;
  const island = nodes[index];
  if (!island.id.startsWith('local-')) return;
  const islandId = nodeIdNum(island);
  if (islandId < regionNodes) return;
  const { start, end } = island.range, delta = source.length - before.length, nextEnd = end + delta;
  if (end - start > 32_768 || nextEnd - start > 32_768 || nextEnd < start) return;
  if ((start > 0 && before[start - 1] !== '\n' && before[start - 1] !== '\r')
    || (end < before.length && before[end] !== '\n' && before[end] !== '\r')) return;
  const changed = before.slice(edit.from, edit.to) + source.slice(edit.from, edit.from + edit.inserted);
  const newText = source.slice(start, nextEnd);
  if (/[<>{}$\x60~[\]]/.test(changed) || changed.includes('<!--')
    || (newText.includes('[') && nodes.some(n => n.type === 'definition'))) return;
  const next = parse(newText);
  if (!next.nodes.length || next.diagnostics.length || next.recoveries?.length || next.versionDeclaration || next.themeRange
    || next.regionNodes !== 0 || next.syntaxNodes === undefined || next.hasAuthorOrDeclarations
    || next.checkpointFacts?.hasLegacyFence || next.checkpointFacts?.hasElse) return;
  const count = syntaxNodes + next.syntaxNodes - 1;
  if (count > maxNodes) return;
  for (const node of walkLocalNodes(next.nodes)) {
    if (!node.id.startsWith('local-') || node.macroUseRange || node.inlineImageRange || node.syntheticBoundary || node.fallback) return;
    const localId = nodeIdNum(node);
    if (!Number.isInteger(localId) || localId < 0 || localId >= next.syntaxNodes) return;
    node.id = 'local-' + (islandId + localId);
    node.range = shiftRange(node.range, start);
  }
  const markdownDelta = next.syntaxNodes - 1;
  const roots = [
    ...nodes.slice(0, index),
    ...next.nodes,
    ...nodes.slice(index + 1).map(n => shiftMarkdown(n, regionNodes, 0, markdownDelta, edit, delta, true)),
  ];
  if (island.islandMeta?.headingSlugs?.length) {
    const removed = new Map<string, number>();
    for (const h of island.islandMeta.headings ?? []) {
      removed.set(h.slug, (removed.get(h.slug) ?? 0) + 1);
    }
    const remainingSlugs = island.islandMeta.headingSlugs.filter(slug => {
      const n = removed.get(slug) ?? 0;
      if (n > 0) { removed.set(slug, n - 1); return false; }
      return true;
    });
    if (remainingSlugs.length > 0) {
      const survivingIndex = roots.findIndex(
        (n, i) => (i < index || i >= index + next.nodes.length) && n.type === 'htmlIsland' && n.islandMeta,
      );
      if (survivingIndex !== -1) {
        const surviving = roots[survivingIndex];
        const nextSurviving: LocalNode = { ...surviving, islandMeta: { ...surviving.islandMeta!, headingSlugs: remainingSlugs } };
        inheritStaticBlock(surviving, nextSurviving);
        roots[survivingIndex] = nextSurviving;
      }
    }
  }
  return {
    parsed: {
      ...updateDocumentSyntax(parsed, roots, edit, delta),
      syntaxNodes: count,
      checkpointFacts: undefined,
      hasAuthorOrDeclarations: undefined,
      hasAuthorContent: undefined,
      hasSemanticNodes: undefined,
    },
    start, end: nextEnd, spans: next.nodes.length,
  };
}

function editWindow(
  parsed: ParsedLocal, before: string, source: string, edit: SourceEdit, parse: (source: string) => ParsedLocal, maxNodes: number, allowAppend: boolean,
) {
  const { nodes, regionNodes, syntaxNodes } = parsed;
  if (regionNodes === undefined || syntaxNodes === undefined
    || edit.from < (parsed.themeRange?.end ?? 0) || edit.from < (parsed.versionDeclaration?.range.end ?? 0)) return;
  const delta = source.length - before.length;
  let start = 0, end = before.length;
  const base = Math.max(0, edit.from - 16384);
  for (const split of before.slice(base, edit.to + 16384).matchAll(blankLine)) {
    const left = base + split.index, right = left + split[0].length;
    if (right <= edit.from) start = right;
    if (left >= edit.to) { end = left; break; }
  }
  const terminal = nodes.at(-1);
  if (allowAppend && edit.from === before.length && edit.to === before.length && terminal?.type === 'paragraph'
    && terminal.range.end === before.length && terminal.id === 'local-' + (syntaxNodes - 1)
    && terminal.children?.every(c => c.type === 'text' || c.type === 'link') && !/[<>{}`]/.test(before.slice(terminal.range.start))
    && /^(?:\r?\n){2}(?:#{1,6} )?[\p{L}\p{N}][\p{L}\p{M}\p{N} #.,!?\r\n]*$/u.test(source.slice(edit.from))) start = end = before.length;
  if (end - start > 16384 || (start === 0 && end === before.length)) return;
  let first = nodes.findIndex(n => n.range.end > start);
  if (first < 0) first = nodes.length;
  let last = first;
  while (last < nodes.length && nodes[last].range.start < end) last++;
  if (nodes[first]?.range.start < start || nodes[last - 1]?.range.end > end
    || isIndentedCode(nodes[first - 1], before) || isIndentedCode(nodes[last], before)) return;
  const oldText = before.slice(start, end), newText = source.slice(start, end + delta);
  const contextual = /<!--|(?:^|[\r\n]) {0,3}(?:~{3,}|\x60{3,}|\$\$)|<(?:theme|macro|use|script|style)\b/i;
  const changed = before.slice(edit.from, edit.to) + source.slice(edit.from, edit.from + edit.inserted);
  if (contextual.test(oldText) || contextual.test(newText) || oldText.includes('[') || (newText.includes('[') && newText.includes(']'))
    || /[<$\x60]/.test(changed) || (/[{}]/.test(changed) && (/[{}]{2}/.test(oldText) || /[{}]{2}/.test(newText)))
    || (changed.includes('>') && (oldText.includes('<') || newText.includes('<')))) return;
  if ((nodes[first - 1]?.type === 'list' || nodes[last]?.type === 'list')
    && (/^(?:[ \t\r\n]|[-*+]|\d+[.)])/.test(newText) || !newText.trim())) return;
  const old = parse(oldText);
  if (old.diagnostics.length || old.recoveries?.length || old.nodes.length !== last - first
    || old.nodes.some((n, i) => !reconcile(nodes[first + i], n, start, undefined, true))) return;
  const next = parse(newText);
  if ((last < nodes.length && (isIndentedCode(nodes[last - 1], before) || isIndentedCode(next.nodes.at(-1), newText)))
    || next.diagnostics.some(item => item.code !== 'local.attribute' || item.range.end >= newText.length)
    || next.recoveries?.length || next.versionDeclaration || next.themeRange
    || old.regionNodes === undefined || next.regionNodes === undefined || old.syntaxNodes === undefined || next.syntaxNodes === undefined) return;
  const count = syntaxNodes + next.syntaxNodes - old.syntaxNodes;
  if (count > maxNodes) return;
  const regionDelta = next.regionNodes - old.regionNodes;
  let regionBase: number | undefined, markdownBase: number | undefined, index = 0;
  const original = [...walkLocalNodes(nodes.slice(first, last))];
  for (const node of walkLocalNodes(old.nodes)) {
    const local = nodeIdNum(node), offset = nodeIdNum(original[index++]) - local;
    if (local < old.regionNodes) { regionBase ??= offset; if (regionBase !== offset) return; }
    else { markdownBase ??= offset + old.regionNodes; if (markdownBase !== offset + old.regionNodes) return; }
  }
  if (next.regionNodes && regionBase === undefined) return;
  if (markdownBase === undefined) {
    markdownBase = regionNodes;
    for (let i = first - 1; i >= 0; i--) { const id = nodeIdNum(nodes[i]); if (id >= regionNodes) { markdownBase = id + 1; break; } }
  }
  for (const node of walkLocalNodes(next.nodes)) {
    const local = nodeIdNum(node);
    node.id = 'local-' + (local < next.regionNodes ? regionBase! + local : markdownBase + regionDelta + local - next.regionNodes);
    node.range = shiftRange(node.range, start);
  }
  const markdownDelta = count - syntaxNodes - regionDelta;
  const outside = (n: LocalNode, suffix: boolean) => shiftMarkdown(n, regionNodes, regionDelta, suffix ? markdownDelta : 0, edit, delta, suffix);
  const updated = updateDocumentSyntax(parsed, [
    ...nodes.slice(0, first).map(n => outside(n, false)), ...next.nodes, ...nodes.slice(last).map(n => outside(n, true)),
  ], edit, delta);
  if (next.diagnostics.length) {
    const lineOffset = new SourceContext(source).lineIndexAt(start);
    updated.diagnostics = next.diagnostics.map(item => ({ ...item, line: item.line + lineOffset, range: shiftRange(item.range, start) }));
  }
  return {
    parsed: { ...updated, syntaxNodes: count, regionNodes: regionNodes + regionDelta,
      checkpointFacts: undefined, hasAuthorOrDeclarations: undefined, hasAuthorContent: undefined, hasSemanticNodes: undefined },
    start, end: end + delta, spans: next.nodes.length,
  };
}

export function retainPresentationEdit(
  parsed: ParsedLocal, replacement: LocalNode | undefined, edit: SourceEdit, delta: number,
): ParsedLocal | undefined {
  if (!replacement) return updateDocumentSyntax(parsed, parsed.nodes.map(n => relocate(n, edit, delta)), edit, delta);
  const index = parsed.nodes.findIndex(n => n.id === replacement.id);
  return index === -1 ? undefined : updateDocumentSyntax(parsed, replaceRoots(parsed.nodes, index, replacement, edit, delta), edit, delta);
}

function editTrivia(parsed: ParsedLocal, doc: LocalDocument, source: string, edit: SourceEdit) {
  if (!/^[ \t\r\n]*$/.test(source.slice(edit.from, edit.from + edit.inserted)) || !/^[ \t\r\n]*$/.test(doc.source.slice(edit.from, edit.to))) return;
  const index = parsed.nodes.findIndex(n => n.range.end > edit.from);
  const left = parsed.nodes[(index < 0 ? parsed.nodes.length : index) - 1], right = parsed.nodes[index];
  const delta = source.length - doc.source.length;
  const shift = (start: number, end: number) => ({ start, end, replacement: undefined, nodes: doc.nodes.map(n => relocate(n, edit, delta)) });
  if (right?.type === 'heading' && left?.type !== 'list' && edit.to <= right.range.start && doc.source[right.range.start] === '#') {
    let start = right.range.start;
    while (start > 0 && doc.source[start - 1] === ' ') start--;
    if (start <= edit.from && right.range.start - start <= 3 && isolated(doc.source, start, right.range.end)
      && /^ {0,3}$/.test(source.slice(start, right.range.start + delta))) return shift(start, right.range.start + delta);
  }
  if (left?.type !== 'component' || (left.range.start > 0 && lineEndBefore(doc.source, left.range.start) === left.range.start)) return;
  const start = left.range.end, end = right?.range.start ?? doc.source.length;
  const gap = /^[ \t]*(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))+$/;
  if (edit.to <= end && end - start <= 512 && (end === doc.source.length || !/[ \t]/.test(doc.source[end]))
    && gap.test(doc.source.slice(start, end)) && gap.test(source.slice(start, end + delta))) return shift(start, end + delta);
}
