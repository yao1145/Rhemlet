import type { LocalDocument, LocalNode } from '../types';

type FootnoteNode = LocalNode & { identifier?: string; label?: string };

export interface LocalFootnoteReferenceSite {
  node: LocalNode;
  id: string;
}

export interface LocalFootnoteEntry {
  identifier: string;
  number: number;
  definition: LocalNode;
  id: string;
  references: LocalFootnoteReferenceSite[];
}

export interface LocalFootnoteSite {
  id: string;
  entry: LocalFootnoteEntry | null;
  label: string;
}

export interface LocalFootnoteIndex {
  entries: LocalFootnoteEntry[];
  siteFor(node: LocalNode): LocalFootnoteSite | undefined;
}

const textField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

const unwrapMarker = (value: string): string => {
  const match = /^\[\^([\s\S]*)\]$/.exec(value.trim());
  return match ? match[1] : value;
};

function pickField(node: LocalNode, primary: 'identifier' | 'label', secondary: 'identifier' | 'label'): string {
  const fields = node as FootnoteNode;
  const stored = textField(node.value);
  return textField(fields[primary])
    ?? textField(fields[secondary])
    ?? textField(node.attrs?.[primary])
    ?? textField(node.attrs?.[secondary])
    ?? (stored ? unwrapMarker(stored) : '');
}

/** Normalize a footnote identifier by collapsing whitespace and folding case. */
export function normalizeFootnoteIdentifier(value: string): string {
  return value.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase().toLowerCase();
}

/** Normalized, non-empty identifier used to pair references and definitions. */
export function footnoteIdentifier(node: LocalNode): string {
  return normalizeFootnoteIdentifier(pickField(node, 'identifier', 'label'));
}

/** Original display label shown to readers (never used to build a DOM id). */
export function footnoteLabelText(node: LocalNode): string {
  return pickField(node, 'label', 'identifier').trim().replace(/\s+/g, ' ');
}

/** Collect definitions and references for one document instance in first-reference order. */
export function collectLocalFootnotes(document: LocalDocument, instanceId: string): LocalFootnoteIndex {
  const definitions = new Map<string, LocalNode>();
  const topReferences: LocalNode[] = [];
  const nestedReferences = new Map<LocalNode, LocalNode[]>();
  const pending: { nodes: LocalNode[]; index: number; owner?: LocalNode }[] = [{ nodes: document.nodes, index: 0 }];

  while (pending.length) {
    const frame = pending[pending.length - 1];
    if (frame.index === frame.nodes.length) { pending.pop(); continue; }
    const node = frame.nodes[frame.index++];
    if (node.type === 'footnoteDefinition') {
      const identifier = footnoteIdentifier(node);
      if (identifier && !definitions.has(identifier)) definitions.set(identifier, node);
      if (node.children) pending.push({ nodes: node.children, index: 0, owner: node });
      continue;
    }
    if (node.type === 'footnoteReference') {
      if (frame.owner) {
        const list = nestedReferences.get(frame.owner);
        if (list) list.push(node);
        else nestedReferences.set(frame.owner, [node]);
      } else {
        topReferences.push(node);
      }
      continue;
    }
    if (node.children) pending.push({ nodes: node.children, index: 0, owner: frame.owner });
  }

  const entries: LocalFootnoteEntry[] = [];
  const entryById = new Map<string, LocalFootnoteEntry>();
  const sites = new Map<LocalNode, LocalFootnoteSite>();
  const occurrences = new Map<string, number>();

  const activate = (identifier: string): LocalFootnoteEntry | null => {
    const definition = definitions.get(identifier);
    if (!definition) return null;
    const existing = entryById.get(identifier);
    if (existing) return existing;
    const number = entries.length + 1;
    const entry: LocalFootnoteEntry = { identifier, number, definition, id: `${instanceId}-fn-${number}`, references: [] };
    entries.push(entry);
    entryById.set(identifier, entry);
    return entry;
  };

  const resolve = (node: LocalNode): void => {
    const identifier = footnoteIdentifier(node);
    const entry = identifier ? activate(identifier) : null;
    const label = footnoteLabelText(node);
    if (!entry) { sites.set(node, { id: '', entry: null, label }); return; }
    const occurrence = (occurrences.get(identifier) ?? 0) + 1;
    occurrences.set(identifier, occurrence);
    const id = `${instanceId}-fnref-${entry.number}-${occurrence}`;
    entry.references.push({ node, id });
    sites.set(node, { id, entry, label });
  };

  for (const node of topReferences) resolve(node);
  for (let i = 0; i < entries.length; i += 1) {
    for (const node of nestedReferences.get(entries[i].definition) ?? []) resolve(node);
  }

  return { entries, siteFor: (node) => sites.get(node) };
}
