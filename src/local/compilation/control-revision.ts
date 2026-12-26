import type { LocalDocument } from '../types';

// Proof kept off public documents and transport payloads.
const revisions = new WeakMap<LocalDocument, object>();

export const markControlRevision = (document: LocalDocument): void => { revisions.set(document, {}); };
export const inheritControlRevision = (before: LocalDocument, after: LocalDocument): void => {
  const revision = revisions.get(before);
  if (revision) revisions.set(after, revision);
};
export const isControlRevision = (document: LocalDocument): boolean => revisions.has(document);
export const controlRevisionIdentity = (document: LocalDocument): object => revisions.get(document) ?? document;
export const sameControlRevision = (before: LocalDocument, after: LocalDocument): boolean => {
  const revision = revisions.get(before);
  return revision !== undefined && revision === revisions.get(after);
};
