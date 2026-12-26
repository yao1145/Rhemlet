import type { LocalDocument, LocalNode, SourceRange } from '../../../local/types';
import type { SourceEdit } from './revision';

export function move(range: SourceRange, from: number, to: number, delta: number): SourceRange {
  if (!delta || range.end <= from) return range;
  return range.start >= to
    ? { start: range.start + delta, end: range.end + delta }
    : { start: range.start, end: range.end + delta };
}

export const shiftRange = (range: SourceRange, offset: number): SourceRange => ({
  start: range.start + offset,
  end: range.end + offset,
});

export function findEnclosingIndex(nodes: readonly LocalNode[], from: number, oldTo: number): number {
  let low = 0, high = nodes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (nodes[mid].range.end < oldTo) low = mid + 1;
    else high = mid;
  }
  const node = nodes[low];
  return node && node.range.start <= from ? low : -1;
}

function relocateEntries<T extends { range: SourceRange }>(
  entries: Record<string, T>, range: (value: SourceRange) => SourceRange,
): Record<string, T> {
  let shifted: Record<string, T> | undefined;
  for (const [key, entry] of Object.entries(entries)) {
    const next = range(entry.range);
    if (entry.range === next) continue;
    shifted ??= { ...entries };
    Object.defineProperty(shifted, key, { value: { ...entry, range: next }, enumerable: true, writable: true, configurable: true });
  }
  return shifted ?? entries;
}

/** Rebase positional metadata for presentation-only changes. */
export function relocateDocument(doc: LocalDocument, source: string, nodes: LocalNode[], edit: SourceEdit): LocalDocument {
  const delta = source.length - doc.source.length;
  if (!delta) return { ...doc, source, nodes };
  const range = (value: SourceRange) => move(value, edit.from, edit.to, delta);
  const validations = doc.validations?.some(item => item.range.end > edit.from)
    ? doc.validations.map(item => ({ ...item, range: range(item.range) })) : doc.validations;
  const dynamicConstraints = doc.dynamicConstraints && Object.fromEntries(
    Object.entries(doc.dynamicConstraints).map(([id, map]) => [id, Object.fromEntries(
      Object.entries(map).map(([name, c]) => [name, c.offset < edit.to ? c : { ...c, offset: c.offset + delta }]),
    )]),
  );
  return {
    ...doc, source, nodes,
    ...(doc.versionDeclaration && { versionDeclaration: { ...doc.versionDeclaration, range: range(doc.versionDeclaration.range) } }),
    ...(doc.themeRange && { themeRange: range(doc.themeRange) }),
    ...(doc.computations && { computations: relocateEntries(doc.computations, range) }),
    ...(doc.externals && { externals: relocateEntries(doc.externals, range) }),
    ...(validations && { validations }),
    ...(dynamicConstraints && { dynamicConstraints }),
  };
}
