import type { LocalDocument, LocalNode } from '../types';

interface PresentationRevision {
  readonly identity: object;
  /** Anchor and footnote projections survive ordinary prose edits. */
  readonly projection: object;
  readonly roots?: readonly LocalNode[];
  readonly renderRoots?: LocalNode[];
}

const revisions = new WeakMap<LocalDocument, PresentationRevision>();

export const markPresentationRevision = (document: LocalDocument, trackRoots: boolean): void => {
  revisions.set(document, { identity: {}, projection: {}, roots: trackRoots ? document.nodes : undefined });
};

export function inheritDocumentPresentation(before: LocalDocument, after: LocalDocument, replacement?: LocalNode): void {
  const revision = revisions.get(before);
  if (!revision) return;
  const previous = revision.renderRoots ?? before.nodes;
  const renderRoots = replacement ? previous.slice() : previous;
  if (replacement) renderRoots[after.nodes.indexOf(replacement)] = replacement;
  const projection = !replacement || replacement.type === 'paragraph' || replacement.type === 'code'
    || replacement.type === 'table' ? revision.projection : {};
  revisions.set(after, { identity: revision.identity, projection, renderRoots });
}

export function inheritPresentationRevision(before: LocalDocument, after: LocalDocument, changedRoot?: number): void {
  const revision = revisions.get(before);
  if (!revision) return;
  if (revision.roots && changedRoot !== undefined) {
    const roots = revision.roots.slice();
    roots[changedRoot] = after.nodes[changedRoot];
    revisions.set(after, { ...revision, roots });
  } else {
    revisions.set(after, { identity: revision.identity, projection: {} });
  }
}

export const presentationRevision = (document: LocalDocument): PresentationRevision | undefined => revisions.get(document);
export const samePresentationRevision = (before: LocalDocument, after: LocalDocument): boolean => {
  const previous = revisions.get(before);
  return previous !== undefined && previous.identity === revisions.get(after)?.identity;
};
