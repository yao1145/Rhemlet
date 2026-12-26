import type { LocalCompileResult, LocalNode } from '../../local/types';

type Primitive = string | number | boolean | null | undefined;
type Entry = [key: string, reference: number];
type RecordData = [0, Primitive] | [1, length: number, entries: Entry[]] | [2, entries: Entry[]];
export interface FlatCompiledData { version: 'flat-v1'; records: RecordData[] }
export const FLAT_COMPILED_DATA_PROTOCOL = 'flat-v1';

const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;
const isPrimitiveValue = (v: unknown): v is Primitive =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === undefined;

/** Keep ordinary documents on the patch transport; a checked baseline can skip identical roots. */
export function needsFlatCompileResult(result: LocalCompileResult, shallowRoots?: readonly LocalNode[]): boolean {
  if (!result.ok) return false;
  const nodes: LocalNode[] = [], depths: number[] = [];
  result.document.nodes.forEach((node, i) => { if (node !== shallowRoots?.[i]) { nodes.push(node); depths.push(0); } });
  while (nodes.length) {
    const node = nodes.pop()!, depth = depths.pop()!;
    if (depth >= 100) return true;
    for (const child of node.children ?? []) { nodes.push(child); depths.push(depth + 1); }
  }
  return false;
}

/** Flat record references keep structured clone depth constant, even on older V8. */
export function encodeFlatCompiledData(value: unknown): FlatCompiledData {
  const records: RecordData[] = [];
  const seen = new Map<object, number>();
  const pending: (object | RecordData)[] = [];
  const ref = (item: unknown): number => {
    if (item !== null && typeof item === 'object') {
      const existing = seen.get(item);
      if (existing !== undefined) return existing;
      const index = records.length;
      const record: RecordData = Array.isArray(item) ? [1, item.length, []] : [2, []];
      seen.set(item, index);
      records.push(record);
      pending.push(item, record);
      return index;
    }
    if (!isPrimitiveValue(item)) throw new TypeError('Unsupported compiler wire value');
    return records.push([0, item]) - 1;
  };
  ref(value);
  while (pending.length) {
    const record = pending.pop() as RecordData;
    const input = pending.pop() as object;
    if (record[0] === 1) {
      const arr = input as unknown[];
      for (let i = 0; i < arr.length; i++) if (Object.hasOwn(arr, i)) record[2].push([String(i), ref(arr[i])]);
    } else {
      const rec = input as Record<string, unknown>, entries = record[1] as Entry[];
      for (const key in rec) if (Object.hasOwn(rec, key)) entries.push([key, ref(rec[key])]);
    }
  }
  return { version: FLAT_COMPILED_DATA_PROTOCOL, records };
}

/** Reject malformed or cyclic graphs before publishing any decoded result. */
export function decodeFlatCompiledData(value: unknown): unknown | null {
  if (!value || typeof value !== 'object') return null;
  const wire = value as Partial<FlatCompiledData>;
  if (wire.version !== FLAT_COMPILED_DATA_PROTOCOL || !Array.isArray(wire.records)
    || !wire.records.length || wire.records.length > 2_000_000) return null;
  const { records } = wire;
  const output: unknown[] = new Array(records.length);
  const edges: number[][] = new Array(records.length);
  let properties = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!Array.isArray(record)) return null;
    if (record[0] === 0) {
      if (record.length !== 2 || !isPrimitiveValue(record[1])) return null;
      output[i] = record[1];
      edges[i] = [];
      continue;
    }
    const isArray = record[0] === 1;
    if ((!isArray && record[0] !== 2) || record.length !== (isArray ? 3 : 2)) return null;
    if (isArray && (!Number.isSafeInteger(record[1]) || (record[1] as number) < 0 || (record[1] as number) > 1_000_000)) return null;
    const entries = isArray ? record[2] : record[1];
    if (!Array.isArray(entries)) return null;
    const keys = new Set<string>(), refs: number[] = [];
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
        || !Number.isSafeInteger(entry[1]) || entry[1] < 0 || entry[1] >= records.length || keys.has(entry[0])) return null;
      if (isArray && (entry[0] === 'length' || !ARRAY_INDEX.test(entry[0]) || Number(entry[0]) >= (record[1] as number))) return null;
      keys.add(entry[0]);
      refs.push(entry[1]);
      if (++properties > 4_000_000) return null;
    }
    output[i] = isArray ? new Array(record[1] as number) : {};
    edges[i] = refs;
  }
  const state = new Uint8Array(records.length);
  const stackIndex = [0], stackChild = [0];
  state[0] = 1;
  let visited = 1;
  while (stackIndex.length) {
    const top = stackIndex.length - 1, children = edges[stackIndex[top]], pos = stackChild[top];
    if (pos === children.length) { state[stackIndex[top]] = 2; stackIndex.pop(); stackChild.pop(); continue; }
    stackChild[top] = pos + 1;
    const next = children[pos];
    if (state[next] === 1) return null;
    if (state[next] === 0) { state[next] = 1; visited++; stackIndex.push(next); stackChild.push(0); }
  }
  if (visited !== records.length) return null;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record[0] === 0) continue;
    if (record[0] === 1) {
      const arr = output[i] as unknown[];
      for (const [k, r] of record[2]) arr[Number(k)] = output[r];
    } else {
      const obj = output[i] as Record<string, unknown>;
      for (const [key, r] of record[1] as Entry[]) {
        if (key === '__proto__') Object.defineProperty(obj, key, { value: output[r], enumerable: true, writable: true, configurable: true });
        else obj[key] = output[r];
      }
    }
  }
  return output[0];
}
