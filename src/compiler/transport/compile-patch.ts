import { localDataEqual } from '../../contracts/data-equal';
export { localDataEqual } from '../../contracts/data-equal';
import type { Diagnostic, LocalCompileResult, LocalDocument, LocalNode, LocalRecovery, SourceRange } from '../../local/types';
import { sourceChange } from '../../local/source/source-change';
import { plainParagraph } from './author-translation';
import { relocateDocument } from '../core/incremental/coordinates';
import { inheritDocumentPresentation, markPresentationRevision, presentationRevision } from '../../local/compilation/presentation-revision';
import { plainCompiledData, setPlainDataProperty } from '../core/publication/compiled-data';
import { editControlLabel, flatNumericControls } from '../core/incremental/control-label-edit';
import { inheritRangeIdentity, recordRangeShift } from '../../local/compilation/range-identity';
import { inheritControlRevision, isControlRevision, markControlRevision } from '../../local/compilation/control-revision';
import { isPatchEdit } from './worker-patch-guard';

export const LOCAL_RESULT_PATCH_PROTOCOL = 'patch-v1';
export type LocalResultPatchProtocol = typeof LOCAL_RESULT_PATCH_PROTOCOL;

export interface LocalSourceEdit { readonly from: number; readonly to: number; readonly insert: string; }
export interface LocalRecordPatch { readonly set?: Record<string, unknown>; readonly remove?: readonly string[]; }
export interface LocalNodePatch {
  readonly id: string;
  readonly node?: LocalNode;
  readonly data?: Omit<LocalNode, 'children'>;
  readonly children?: readonly string[] | null;
  readonly shift?: number;
  readonly subtree?: boolean;
}
export type LocalDocumentRecordKey = 'initialState' | 'bindings' | 'bindingSlots' | 'computations' | 'dependencies' | 'tableShapes';

/** @internal Internal wire optimization, not a public construction contract. */
export type ProsePatch = LocalResultPatch & { readonly document: { readonly prose: { index: number; leaf: string; ids: readonly string[] } } };
export interface LocalDocumentPatch {
  readonly source?: LocalSourceEdit;
  readonly removed?: readonly string[];
  readonly values?: Record<string, unknown>;
  readonly roots?: readonly string[];
  readonly nodes?: readonly LocalNodePatch[];
  readonly records?: Partial<Record<LocalDocumentRecordKey, LocalRecordPatch>>;
}
export interface LocalResultPatch {
  readonly kind: 'result-patch';
  readonly protocol: LocalResultPatchProtocol;
  readonly document: LocalDocumentPatch;
  readonly diagnostics?: Diagnostic[];
  readonly recoveries?: readonly LocalRecovery[] | null;
}
export interface LocalResultPatchCost {
  readonly patchBytes: number;
  readonly fullBytes?: number;
  readonly patchNodes: number;
  readonly fullNodes?: number;
  readonly preferFull: boolean;
  readonly reason?: 'bytes' | 'nodes';
}
export interface LocalResultPatchEncoding { readonly patch: LocalResultPatch; readonly cost: LocalResultPatchCost; }

const COST_RATIO = 1;
const COST_MIN_BYTES = 4096;
const RECORD_KEYS: readonly LocalDocumentRecordKey[] = ['initialState', 'bindings', 'bindingSlots', 'computations', 'dependencies', 'tableShapes'];
const RECORD_KEY_SET = new Set<string>(RECORD_KEYS);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRange = (v: unknown): v is SourceRange =>
  isRecord(v) && typeof v.start === 'number' && Number.isFinite(v.start) && typeof v.end === 'number' && Number.isFinite(v.end);
const isNodeLike = (v: unknown): v is LocalNode => isRecord(v) && typeof v.id === 'string' && typeof v.type === 'string' && isRange(v.range);
const hasDefined = (obj: Record<string, unknown>, key: string): boolean => Object.hasOwn(obj, key) && obj[key] !== undefined;
const readSourceEdit = (v: unknown): LocalSourceEdit | null => isRecord(v) && isPatchEdit(v) ? { from: v.from, to: v.to, insert: v.insert } : null;
const shiftRange = (range: SourceRange, delta: number): SourceRange => ({ start: range.start + delta, end: range.end + delta });
const noFields = (r: LocalNodePatch, ...keys: (keyof LocalNodePatch)[]) => keys.every((k) => r[k] === undefined);

function invalidPatch(): never {
  throw new TypeError('Invalid local compile result patch');
}

function copyPlain(source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) setPlainDataProperty(out, key, source[key]);
  return out;
}

export function cloneLocalCompileResult<T>(value: T): T {
  return plainCompiledData(value, false);
}

export function diffSourceEdit(before: string, after: string): LocalSourceEdit | null {
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) return null;
  const { from, oldTo, newTo } = sourceChange(before, after);
  return { from, to: oldTo, insert: after.slice(from, newTo) };
}

export function applySourceEdit(source: string, edit: LocalSourceEdit): string | null {
  const parsed = readSourceEdit(edit);
  if (!parsed || typeof source !== 'string' || parsed.to > source.length) return null;
  return source.slice(0, parsed.from) + parsed.insert + source.slice(parsed.to);
}

function nodeFields(node: LocalNode): Record<string, unknown> {
  const { children: _, ...fields } = node;
  return fields as Record<string, unknown>;
}

function sameFields(left: LocalNode, right: LocalNode, skipRange = false): boolean {
  const l = left as unknown as Record<string, unknown>, r = right as unknown as Record<string, unknown>;
  const keep = (k: string) => k !== 'children' && (!skipRange || k !== 'range');
  const lk = Object.keys(l).filter(keep), rk = Object.keys(r).filter(keep);
  return lk.length === rk.length && lk.every((k) => Object.hasOwn(r, k) && localDataEqual(l[k], r[k]));
}

function sameChildIds(left: LocalNode, right: LocalNode): boolean {
  const a = left.children, b = right.children;
  return a === undefined || b === undefined ? a === b : a.length === b.length && a.every((c, i) => c.id === b[i].id);
}

function rangeShift(next: LocalNode, base: LocalNode): number | null {
  if (!isRange(next.range) || !isRange(base.range)) return null;
  const delta = next.range.start - base.range.start;
  return next.range.end === base.range.end + delta && sameFields(next, base, true)
    && (delta !== 0 || localDataEqual(next.range, base.range)) ? delta : null;
}

function childrenMatchShift(next: LocalNode, base: LocalNode, delta: number): boolean {
  const a = next.children, b = base.children;
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((child, i) =>
    child === b[i] ? delta === 0 : rangeShift(child, b[i]) === delta && childrenMatchShift(child, b[i], delta));
}

function indexNodes(nodes: readonly LocalNode[]): Map<string, LocalNode> {
  const index = new Map<string, LocalNode>(), stack = [...nodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    index.set(node.id, node);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return index;
}

function collectNodePatches(
  node: LocalNode, base: LocalNode | undefined,
  findBase: (id: string) => LocalNode | undefined, out: LocalNodePatch[],
): void {
  if (node === base) return;
  if (base === undefined) { out.push({ id: node.id, node }); return; }
  const delta = rangeShift(node, base);
  if (delta !== null && childrenMatchShift(node, base, delta)) {
    if (delta !== 0) out.push({ id: node.id, shift: delta, subtree: true });
    return;
  }
  const record: { id: string; data?: Omit<LocalNode, 'children'>; children?: readonly string[] | null; shift?: number } = { id: node.id };
  if (delta === null && !sameFields(node, base)) record.data = nodeFields(node) as unknown as Omit<LocalNode, 'children'>;
  else if (delta) record.shift = delta;
  if (!sameChildIds(node, base)) record.children = node.children === undefined ? null : node.children.map((c) => c.id);
  const at = out.length;
  node.children?.forEach((child, i) => {
    const prior = base.children?.[i];
    collectNodePatches(child, prior?.id === child.id ? prior : findBase(child.id), findBase, out);
  });
  if (Object.keys(record).length > 1) out.splice(at, 0, record);
  else if (out.length > at) out.splice(at, 0, { id: node.id });
}

function diffRecord(base: unknown, next: Record<string, unknown>): LocalRecordPatch | null {
  if (!isRecord(base)) return { set: next };
  const set: Record<string, unknown> = {};
  for (const k of Object.keys(next)) if (!Object.hasOwn(base, k) || !localDataEqual(base[k], next[k])) setPlainDataProperty(set, k, next[k]);
  const remove = Object.keys(base).filter((k) => !Object.hasOwn(next, k));
  const hasSet = Object.keys(set).length > 0;
  return hasSet || remove.length ? { ...(hasSet && { set }), ...(remove.length > 0 && { remove }) } : null;
}

interface SerializedEstimate { bytes: number; nodes: number }
const serializedEstimates = new WeakMap<object, SerializedEstimate>();

function jsonStringBytes(value: string): number {
  let bytes = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 34 || code === 92) bytes += 2;
    else if (code < 32) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
    else if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; } else bytes += 6;
    } else bytes += code >= 0xdc00 && code <= 0xdfff ? 6 : 3;
  }
  return bytes;
}

function estimateSerialized(value: unknown, active = new Set<object>()): SerializedEstimate {
  if (value === null) return { bytes: 4, nodes: 0 };
  const t = typeof value;
  if (t === 'string') return { bytes: jsonStringBytes(value as string), nodes: 0 };
  if (t === 'number') return { bytes: Number.isFinite(value) ? String(value).length : 4, nodes: 0 };
  if (t === 'boolean') return { bytes: value === true ? 4 : 5, nodes: 0 };
  if (t !== 'object') return { bytes: 0, nodes: 0 };
  const obj = value as object;
  const cached = serializedEstimates.get(obj);
  if (cached) return cached;
  if (active.has(obj)) return { bytes: 0, nodes: 0 };
  active.add(obj);
  let bytes = 2, nodes = isNodeLike(value) ? 1 : 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = estimateSerialized(value[i], active);
      bytes += (i > 0 ? 1 : 0) + (item.bytes || 4);
      nodes += item.nodes;
    }
  } else {
    let count = 0;
    for (const key in obj as Record<string, unknown>) {
      if (!Object.hasOwn(obj, key)) continue;
      const child = (obj as Record<string, unknown>)[key];
      if (child === undefined) continue;
      const item = estimateSerialized(child, active);
      bytes += (count++ > 0 ? 1 : 0) + jsonStringBytes(key) + 1 + item.bytes;
      nodes += item.nodes;
    }
  }
  active.delete(obj);
  const est = { bytes, nodes };
  serializedEstimates.set(obj, est);
  return est;
}

function smallerThanDocument(next: LocalCompileResult, bytes: number, payloadNodes: number): boolean {
  const budget = 4096, enumerable = Object.prototype.propertyIsEnumerable;
  if (!next.ok || payloadNodes >= budget || !enumerable.call(next, 'document')
    || typeof next.document.source !== 'string' || !enumerable.call(next.document, 'source')
    || !Array.isArray(next.document.nodes) || !enumerable.call(next.document, 'nodes')) return false;
  let lowerBound = next.document.source.length;
  const pending: LocalNode[] = [], seen = new Set<LocalNode>();
  for (const root of next.document.nodes) {
    pending.push(root);
    while (pending.length) {
      const node = pending.pop()!;
      if (seen.size >= budget || seen.has(node) || !isNodeLike(node) || !enumerable.call(node, 'id') || !enumerable.call(node, 'type')) return false;
      seen.add(node);
      lowerBound += 19 + node.id.length + node.type.length;
      if (seen.size > payloadNodes && lowerBound > bytes) return true;
      if (node.children && enumerable.call(node, 'children')) {
        if (!Array.isArray(node.children) || pending.length + node.children.length > budget) return false;
        pending.push(...node.children);
      }
    }
  }
  return false;
}

function measureResultPatchCost(patch: LocalResultPatch, next: LocalCompileResult): LocalResultPatchCost {
  const records = patch.document.nodes ?? [];
  try {
    const patchEst = estimateSerialized(patch);
    const sourceLen = next.ok && typeof next.document.source === 'string' ? next.document.source.length : 0;
    if (patchEst.bytes <= Math.max(sourceLen, COST_MIN_BYTES)) {
      return { patchBytes: patchEst.bytes, patchNodes: records.length, preferFull: false };
    }
    const payloadNodes = records.reduce((n, r) => n + (r.node !== undefined ? estimateSerialized(r.node).nodes : r.data !== undefined ? 1 : 0), 0);
    if (smallerThanDocument(next, patchEst.bytes * COST_RATIO, payloadNodes * COST_RATIO)) {
      return { patchBytes: patchEst.bytes, patchNodes: records.length, preferFull: false };
    }
    const fullEst = estimateSerialized(next);
    const bytesUnfavorable = patchEst.bytes * COST_RATIO >= fullEst.bytes;
    const nodesUnfavorable = fullEst.nodes > 0 && payloadNodes * COST_RATIO >= fullEst.nodes;
    return {
      patchBytes: patchEst.bytes, fullBytes: fullEst.bytes, patchNodes: records.length, fullNodes: fullEst.nodes,
      preferFull: bytesUnfavorable || nodesUnfavorable,
      ...(bytesUnfavorable ? { reason: 'bytes' as const } : nodesUnfavorable ? { reason: 'nodes' as const } : {}),
    };
  } catch {
    return { patchBytes: 0, patchNodes: records.length, preferFull: false };
  }
}

export function encodeLocalResultPatchWithCost(base: LocalCompileResult, next: LocalCompileResult): LocalResultPatchEncoding | null {
  const patch = encodeLocalResultPatch(base, next);
  return patch ? { patch, cost: measureResultPatchCost(patch, next) } : null;
}

export function encodeLocalResultPatch(base: LocalCompileResult, next: LocalCompileResult): LocalResultPatch | null {
  try {
    if (!base.ok || !next.ok || !isRecord(base.document) || !isRecord(next.document)) return null;
    const baseDoc = base.document, nextDoc = next.document;
    const document: {
      source?: LocalSourceEdit; removed?: string[]; values?: Record<string, unknown>;
      roots?: readonly string[]; nodes?: readonly LocalNodePatch[];
      records?: Partial<Record<LocalDocumentRecordKey, LocalRecordPatch>>;
    } = {};
    if (typeof baseDoc.source === 'string' && typeof nextDoc.source === 'string') {
      const edit = diffSourceEdit(baseDoc.source, nextDoc.source);
      if (edit !== null) document.source = edit;
    } else if (baseDoc.source !== nextDoc.source) return null;

    const removed: string[] = [];
    const values: Record<string, unknown> = {};
    const records: Partial<Record<LocalDocumentRecordKey, LocalRecordPatch>> = {};
    for (const key of new Set([...Object.keys(baseDoc), ...Object.keys(nextDoc)])) {
      if (key === 'source' || key === 'nodes' || RECORD_KEY_SET.has(key)) continue;
      const hasNext = hasDefined(nextDoc, key), hasBase = hasDefined(baseDoc, key);
      if (!hasNext) { if (hasBase) removed.push(key); }
      else if (!hasBase || !localDataEqual(baseDoc[key], nextDoc[key])) values[key] = nextDoc[key];
    }
    for (const key of RECORD_KEYS) {
      const hasNext = hasDefined(nextDoc, key), hasBase = hasDefined(baseDoc, key);
      const baseValue = hasBase ? baseDoc[key] : undefined, nextValue = hasNext ? nextDoc[key] : undefined;
      if (baseValue === nextValue) continue;
      if (!hasNext) { if (hasBase) removed.push(key); continue; }
      if (!isRecord(nextValue)) { if (!hasBase || !localDataEqual(baseValue, nextValue)) values[key] = nextValue; }
      else if (!hasBase) records[key] = { set: nextValue };
      else if (!isRecord(baseValue)) values[key] = nextValue;
      else { const diff = diffRecord(baseValue, nextValue); if (diff) records[key] = diff; }
    }

    const baseNodes = Array.isArray(baseDoc.nodes) ? baseDoc.nodes : [];
    const nextNodes = Array.isArray(nextDoc.nodes) ? nextDoc.nodes : [];
    let rootsChanged = baseNodes.length !== nextNodes.length;
    const nodePatches: LocalNodePatch[] = [];
    let baseIndex: Map<string, LocalNode> | undefined;
    const findBase = (id: string) => (baseIndex ??= indexNodes(baseNodes)).get(id);
    nextNodes.forEach((node, i) => {
      const prior = baseNodes[i];
      if (prior?.id === node.id) collectNodePatches(node, prior, findBase, nodePatches);
      else { rootsChanged = true; collectNodePatches(node, findBase(node.id), findBase, nodePatches); }
    });
    if (rootsChanged) document.roots = nextNodes.map((n) => n.id);
    if (nodePatches.length) document.nodes = nodePatches;
    if (removed.length) document.removed = removed;
    if (Object.keys(values).length) document.values = values;
    if (Object.keys(records).length) document.records = records;

    const recoveries = base.recoveries === undefined
      ? (next.recoveries === undefined ? undefined : { recoveries: next.recoveries })
      : (next.recoveries !== undefined && localDataEqual(base.recoveries, next.recoveries) ? undefined : { recoveries: next.recoveries ?? null });

    return {
      kind: 'result-patch', protocol: LOCAL_RESULT_PATCH_PROTOCOL, document,
      ...(!localDataEqual(base.diagnostics, next.diagnostics) && { diagnostics: next.diagnostics }),
      ...recoveries,
    };
  } catch {
    return null;
  }
}

interface SuffixTranslation { readonly from: number; readonly limit: number; valid: boolean }

function shiftSubtree(node: LocalNode, delta: number, suffix?: SuffixTranslation): LocalNode {
  const { range } = node;
  if (!isRange(range)) invalidPatch();
  const fields: LocalNode = { ...node, range: shiftRange(range, delta) };
  if (node.children) fields.children = node.children.map((c) => shiftSubtree(c, delta, suffix));
  else if (Object.hasOwn(fields, 'children')) delete fields.children;
  if (suffix?.valid) {
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
      || range.start < suffix.from || range.start > range.end || range.end > suffix.limit) suffix.valid = false;
    else inheritRangeIdentity(node, fields);
  }
  return fields;
}

function applyProsePatch(
  base: Extract<LocalCompileResult, { ok: true }>,
  patch: LocalDocumentPatch & { prose?: unknown },
): LocalCompileResult | null {
  const { source: edit, prose } = patch, before = base.document;
  if (!edit || !isRecord(prose) || typeof prose.index !== 'number' || typeof prose.leaf !== 'string'
    || !Array.isArray(prose.ids) || Object.keys(patch).length !== 2
    || before.macroConfigKey || before.html || before.capabilities
    || before.documentExpressions || before.documentExpressionsV2) return null;
  const { index, ids, leaf } = prose;
  if (!Number.isSafeInteger(index) || index < 0 || index >= before.nodes.length || ids.length !== before.nodes.length - index) return null;
  const root = before.nodes[index], text = plainParagraph(root, before.source), source = applySourceEdit(before.source, edit);
  if (!text || source === null || text.id !== leaf || root.id !== ids[0] || edit.from < root.range.start || edit.to > root.range.end) return null;
  const delta = source.length - before.source.length;
  const range = { start: root.range.start, end: root.range.end + delta };
  const replacement = { ...root, range, children: [{ ...text, range: { ...range }, value: source.slice(range.start, range.end) }] };
  if (!delta || !plainParagraph(replacement, source)) return null;
  const nodes = before.nodes.slice();
  nodes[index] = replacement;
  const proof: SuffixTranslation = { from: edit.to, limit: before.source.length, valid: true };
  for (let i = index + 1; i < nodes.length; i++) {
    if (nodes[i].id !== ids[i - index]) return null;
    nodes[i] = shiftSubtree(nodes[i], delta, proof);
    if (!proof.valid) return null;
  }
  const document = relocateDocument(before, source, nodes, { from: edit.from, to: edit.to, inserted: edit.insert.length });
  recordRangeShift(before, document, true);
  if (!presentationRevision(before)) markPresentationRevision(before, false);
  inheritDocumentPresentation(before, document, replacement);
  return { ...base, document };
}

function tryControlLabelPatch(base: Extract<LocalCompileResult, { ok: true }>, patch: LocalResultPatch): LocalCompileResult | null {
  if (base.diagnostics.length || base.recoveries !== undefined
    || patch.kind !== 'result-patch' || patch.protocol !== LOCAL_RESULT_PATCH_PROTOCOL
    || patch.diagnostics !== undefined || patch.recoveries !== undefined) return null;
  const { source, nodes, roots, values, records, removed } = patch.document;
  if (!source || !Array.isArray(nodes) || !nodes.length
    || roots !== undefined || values !== undefined || records !== undefined || removed !== undefined
    || !(isControlRevision(base.document) || flatNumericControls(base))) return null;
  const edited = applySourceEdit(base.document.source, source);
  if (edited === null) return null;
  const { from, to, insert } = source, delta = insert.length - (to - from);
  const change = editControlLabel(base, edited, { from, oldTo: to, newTo: from + insert.length, delta });
  if (!change) return null;
  const changed = change.result.document.nodes[change.index];
  const expectedShifts = delta ? base.document.nodes.length - change.index - 1 : 0;
  const [first, ...rest] = nodes;
  if (nodes.length !== expectedShifts + 1 || !first || first.id !== changed.id
    || !noFields(first, 'node', 'children', 'shift', 'subtree') || !localDataEqual(first.data, nodeFields(changed))
    || !rest.every((e, i) => e?.id === base.document.nodes[change.index + 1 + i].id
      && e.shift === delta && e.subtree === true && noFields(e, 'node', 'data', 'children'))) return null;
  if (!isControlRevision(base.document)) markControlRevision(base.document);
  inheritControlRevision(base.document, change.result.document);
  return change.result;
}

export function applySharedLocalResultPatch(base: LocalCompileResult, patch: LocalResultPatch): LocalCompileResult | null {
  try {
    if (base.ok && isRecord(patch) && isRecord(patch.document) && !('prose' in patch.document)) {
      const fast = tryControlLabelPatch(base, patch);
      if (fast) return fast;
    }
  } catch { /* Fall through to regular patch validation. */ }
  return applyResultPatch(base, patch, true);
}

function applyRecordPatch(base: unknown, patch: unknown): Record<string, unknown> {
  if (!isRecord(patch) || (patch.set !== undefined && !isRecord(patch.set))
    || (patch.remove !== undefined && !Array.isArray(patch.remove))) invalidPatch();
  const output = isRecord(base) ? copyPlain(base) : base === undefined ? {} : invalidPatch();
  if (patch.set) for (const [k, v] of Object.entries(patch.set)) setPlainDataProperty(output, k, cloneLocalCompileResult(v));
  if (patch.remove) {
    for (const k of patch.remove as unknown[]) {
      if (typeof k !== 'string') invalidPatch();
      delete output[k];
    }
  }
  return output;
}

export function applyLocalResultPatch(base: LocalCompileResult, patch: LocalResultPatch): LocalCompileResult | null {
  return applyResultPatch(base, patch, false);
}

function applyResultPatch(base: LocalCompileResult, patch: LocalResultPatch, shared: boolean): LocalCompileResult | null {
  try {
    if (!base.ok || !isRecord(patch) || patch.kind !== 'result-patch' || patch.protocol !== LOCAL_RESULT_PATCH_PROTOCOL) return null;
    const dp = patch.document;
    if (!isRecord(dp)) return null;
    if ('prose' in dp) {
      return base.diagnostics.length || base.recoveries !== undefined || patch.diagnostics !== undefined || patch.recoveries !== undefined
        ? null : applyProsePatch(base, dp);
    }
    const baseDoc = base.document;
    if (!isRecord(baseDoc) || typeof baseDoc.source !== 'string') return null;

    const document = copyPlain(baseDoc);
    if (dp.removed !== undefined) {
      if (!Array.isArray(dp.removed)) return null;
      for (const k of dp.removed) { if (typeof k !== 'string' || k === 'nodes' || k === 'source') return null; delete document[k]; }
    }
    if (dp.values !== undefined) {
      if (!isRecord(dp.values)) return null;
      for (const [k, v] of Object.entries(dp.values)) { if (k === 'nodes' || k === 'source') return null; setPlainDataProperty(document, k, cloneLocalCompileResult(v)); }
    }
    if (dp.records !== undefined) {
      if (!isRecord(dp.records)) return null;
      for (const k of Object.keys(dp.records)) {
        if (!RECORD_KEY_SET.has(k)) return null;
        const rp = dp.records[k as LocalDocumentRecordKey];
        if (rp !== undefined) document[k] = applyRecordPatch(baseDoc[k], rp);
      }
    }

    let source = baseDoc.source, suffix: SuffixTranslation | undefined, hasShift = false;
    if (dp.source !== undefined) {
      const edit = readSourceEdit(dp.source), edited = edit && applySourceEdit(source, edit);
      if (!edit || edited === null) return null;
      if (shared && source.length !== edited.length && !base.diagnostics.length && !base.recoveries && !patch.diagnostics && !patch.recoveries) {
        suffix = { from: edit.to, limit: source.length, valid: true };
      }
      source = edited;
    }
    document.source = source;
    const sourceDelta = source.length - base.document.source.length;

    const baseNodes = Array.isArray(baseDoc.nodes) ? baseDoc.nodes as LocalNode[] : [];
    const baseIndex = indexNodes(baseNodes);
    const patchById = new Map<string, LocalNodePatch>();
    if (dp.nodes !== undefined) {
      if (!Array.isArray(dp.nodes)) return null;
      for (const entry of dp.nodes) {
        if (!isRecord(entry) || typeof entry.id !== 'string' || patchById.has(entry.id)) return null;
        patchById.set(entry.id, entry as unknown as LocalNodePatch);
      }
    }
    if (dp.roots !== undefined && (!Array.isArray(dp.roots) || dp.roots.some((id) => typeof id !== 'string'))) return null;
    const roots = dp.roots ?? baseNodes.map((n) => n.id);

    const cache = new Map<string, LocalNode>(), applying = new Set<string>();
    const resolve = (id: string): LocalNode => {
      const cached = cache.get(id);
      if (cached !== undefined) return cached;
      if (applying.has(id)) invalidPatch();
      const record = patchById.get(id), baseNode = baseIndex.get(id);
      if (record === undefined) {
        if (baseNode === undefined) invalidPatch();
        cache.set(id, baseNode);
        return baseNode;
      }
      if (!isRecord(record)) invalidPatch();
      if (record.node !== undefined) {
        if (!noFields(record, 'data', 'children', 'shift') || record.subtree || !isNodeLike(record.node) || record.node.id !== id) invalidPatch();
        const replacement = cloneLocalCompileResult(record.node);
        cache.set(id, replacement);
        return replacement;
      }
      if ((baseNode === undefined && record.data === undefined)
        || (record.subtree !== undefined && record.subtree !== true)
        || (record.shift !== undefined && !Number.isSafeInteger(record.shift))
        || (record.data !== undefined && record.shift !== undefined)
        || (record.children !== undefined && record.children !== null
          && (!Array.isArray(record.children) || record.children.some((c) => typeof c !== 'string')))) invalidPatch();
      applying.add(id);
      let output: LocalNode;
      if (record.subtree === true) {
        if (baseNode === undefined || record.shift === undefined || !noFields(record, 'data', 'children')) invalidPatch();
        const proof = suffix && sourceDelta === record.shift ? suffix : undefined;
        if (proof) { proof.valid = true; hasShift = true; }
        output = shiftSubtree(baseNode, record.shift, proof);
      } else {
        let fields: Record<string, unknown>;
        if (record.data !== undefined) {
          if (!isRecord(record.data)) invalidPatch();
          fields = cloneLocalCompileResult(record.data) as unknown as Record<string, unknown>;
          delete fields.children;
          if (fields.id !== id) invalidPatch();
        } else {
          if (baseNode === undefined) invalidPatch();
          fields = nodeFields(baseNode);
          if (record.shift !== undefined) {
            if (!isRange(fields.range)) invalidPatch();
            fields.range = shiftRange(fields.range, record.shift);
          }
        }
        const nextChildIds = record.children !== undefined ? record.children : baseNode?.children?.map((c) => c.id);
        if (nextChildIds === null) delete fields.children;
        else if (nextChildIds !== undefined) fields.children = nextChildIds.map(resolve);
        output = fields as unknown as LocalNode;
      }
      applying.delete(id);
      cache.set(id, output);
      return output;
    };

    const nodes = roots.map(resolve);
    if (shared) recordRangeShift(base.document, document as unknown as LocalDocument, hasShift);
    document.nodes = dp.roots === undefined && dp.nodes === undefined ? baseDoc.nodes : nodes;
    const diagnostics = patch.diagnostics === undefined
      ? base.diagnostics : Array.isArray(patch.diagnostics) ? cloneLocalCompileResult(patch.diagnostics) : invalidPatch();
    if (patch.recoveries !== undefined && patch.recoveries !== null && !Array.isArray(patch.recoveries)) return null;
    const recoveries = patch.recoveries === undefined
      ? base.recoveries : patch.recoveries === null ? undefined : cloneLocalCompileResult([...patch.recoveries]);
    return {
      ok: true, document: document as unknown as LocalDocument, diagnostics,
      ...(base.status !== undefined && { status: base.status }),
      ...(recoveries !== undefined && { recoveries }),
    };
  } catch {
    return null;
  }
}
