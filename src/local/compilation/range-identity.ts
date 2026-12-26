import type { LocalDocument, LocalNode } from '../types';

const identities = new WeakMap<LocalNode, object>();
const revisions = new WeakMap<LocalDocument, object>();
const translated = new WeakSet<LocalNode>();

export function rangeIdentity(node: LocalNode): object {
  let identity = identities.get(node);
  if (identity === undefined) identities.set(node, identity = {});
  return identity;
}

export function sameRangeIdentity(before: LocalNode, after: LocalNode): boolean {
  const identity = identities.get(before);
  return identity !== undefined && identities.get(after) === identity;
}

/** Internal: only for clones made by a verified suffix translation. */
export function inheritRangeIdentity(before: LocalNode, after: LocalNode): void {
  identities.set(after, rangeIdentity(before));
  translated.add(after);
}

export const isTranslated = (node: LocalNode): boolean => translated.has(node);

export function recordRangeShift(before: LocalDocument, after: LocalDocument, changed: boolean): void {
  const revision = changed ? {} : revisions.get(before);
  if (revision) revisions.set(after, revision);
}

export function hasRangeShift(document: LocalDocument, previous?: LocalDocument): boolean {
  const revision = revisions.get(document);
  return revision !== undefined && (!previous || revisions.get(previous) !== revision);
}
