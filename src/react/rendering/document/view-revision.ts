import type { Diagnostic, LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../../../local/types';
import type { LocalThemeDefinition } from '../../../themes/document-theme';
import { useRef } from 'react';
import { sameRangeIdentity } from '../../../local/compilation/range-identity';
import type { LocalComponentDefinition } from '../../../sdk/types';
import { collectNodeDependencies, EMPTY_DEPENDENCY_INDEX, type DependencyIndex, type NodeDependencies } from '../../../local/compilation/dependencies';
import { walkLocalNodes } from '../../../local/source/source-context';
import { anchorRuleAttributes } from '../../../local/parsing/heading-anchors';
import { validationDiagnosticNodeId, validationRangeKey, validationRuleIndicesByRange } from '../../../local/evaluation/validation';

export interface AnchorProjection { readonly nodes: readonly LocalNode[]; readonly metadata: string; }
export interface FootnoteProjection { readonly nodes: readonly LocalNode[]; }
export interface DependencyLookup { get(nodeId: string): NodeDependencies | undefined; }
export interface BlockComparisonInputs {
  readonly node: LocalNode; readonly visible: boolean; readonly resetToken: number;
  readonly env: unknown; readonly depValues: readonly LocalValue[] | null;
}

const sameItems = <T,>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = Object.is) =>
  a.length === b.length && a.every((item, i) => eq(item, b[i]));
const diagnosticKey = (d: Diagnostic) => `${d.code}\u0000${d.range.start}\u0000${d.range.end}\u0000${d.message}`;
const localValueKey = (v: LocalValue | undefined) =>
  Array.isArray(v) ? `a[${v.map(e => JSON.stringify(e)).join(',')}]` : `${typeof v}:${JSON.stringify(v)}`;

function dynamicAnchorValues(document: LocalDocument): string {
  const initialState = document.initialState ?? {}, metadata = document.computations ?? {};
  const initial = Object.keys(initialState).sort().map(k => `${k}=${localValueKey(initialState[k])}\u0001`).join('');
  const computations = Object.keys(metadata).sort().map(k => {
    const c = metadata[k];
    return c ? `${k}\u0000${c.kind}\u0000${c.source}\u0000${localValueKey(c.value)}\u0002` : '';
  }).join('');
  return `${initial}\u0003${computations}`;
}

/** Collect anchor and footnote projections before React mounts roots. */
export function projectDocumentStructure(
  document: LocalDocument,
  installed?: readonly LocalComponentDefinition[],
): { anchors: AnchorProjection; footnotes: FootnoteProjection } {
  const anchors: LocalNode[] = [], footnotes: LocalNode[] = [];
  const attributes = anchorRuleAttributes(document, installed);
  let dynamicHeading = false;
  for (const node of walkLocalNodes(document.nodes)) {
    if (node.type === 'heading') {
      anchors.push(node);
      if (!dynamicHeading && node.children) {
        for (const child of walkLocalNodes(node.children)) if (child.type === 'interpolation') { dynamicHeading = true; break; }
      }
    } else if (node.type === 'component' || node.type === 'hostComponent') {
      const attribute = attributes.get(node.name ?? '');
      if (attribute !== undefined && typeof node.attrs?.[attribute] === 'string') anchors.push(node);
    } else if (typeof node.attrs?.id === 'string') {
      anchors.push(node);
    }
    if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') footnotes.push(node);
  }
  const rules = anchors.length ? JSON.stringify([...attributes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : '';
  return {
    anchors: { nodes: anchors, metadata: `${dynamicHeading ? dynamicAnchorValues(document) : ''}\u0003${rules}` },
    footnotes: { nodes: footnotes },
  };
}

export const projectAnchors = (document: LocalDocument, installed?: readonly LocalComponentDefinition[]): AnchorProjection =>
  projectDocumentStructure(document, installed).anchors;

export function sameAnchorProjection(previous: AnchorProjection, next: AnchorProjection): boolean {
  if (previous.metadata !== next.metadata || previous.nodes.length !== next.nodes.length) return false;
  let translated = false;
  for (let i = 0; i < previous.nodes.length; i++) {
    const before = previous.nodes[i], after = next.nodes[i];
    if (before === after) continue;
    if (!sameRangeIdentity(before, after)) return false;
    translated = true;
  }
  return !translated || previous.nodes.every(node => node.type === 'heading' && node.attrs?.id === undefined);
}

export const projectFootnotes = (document: LocalDocument): FootnoteProjection => projectDocumentStructure(document).footnotes;
export const sameFootnoteProjection = (previous: FootnoteProjection, next: FootnoteProjection): boolean =>
  sameItems(previous.nodes, next.nodes, (a, b) => a === b);

/** Content equality for a persisted or recomputed dependency index. */
export function dependencyIndexEqual(previous: DependencyIndex, next: DependencyIndex): boolean {
  if (previous === next) return true;
  if (previous.size !== next.size) return false;
  for (const [id, values] of next) {
    const other = previous.get(id);
    if (other === undefined) return false;
    if (other !== values && (other === null || values === null || !sameItems(other, values, (a, b) => a === b))) return false;
  }
  return true;
}

export function validationProjectionKey(document: LocalDocument): string {
  const rules = Array.isArray(document.validations) ? document.validations : [];
  const ruleKey = rules.map(r => `${r.nodeId}\u0000${r.expression}\u0000${r.message}\u0000${(r.fields ?? []).join(',')}\u0001`).join('');
  const bindingKey = Object.keys(document.bindings).sort().map(name => {
    const b = document.bindings[name];
    return `${name}\u0000${b.type}\u0000${(b.nodeIds ?? []).join(',')}\u0000${(b.options ?? []).join(',')}\u0003`;
  }).join('');
  return `${ruleKey}\u0002${bindingKey}`;
}

export function validationDiagnosticKey(
  document: LocalDocument,
  diagnostics: readonly Pick<Diagnostic, 'code' | 'message' | 'range' | 'details'>[],
): string {
  const ruleByRange = validationRuleIndicesByRange(Array.isArray(document.validations) ? document.validations : []);
  return diagnostics.map(item =>
    `${validationDiagnosticNodeId(item) ?? ruleByRange.get(validationRangeKey(item.range)) ?? item.range.start}:${item.code}\u0000${item.message}`,
  ).join('\u0001');
}

export const blockInputsEqual = (
  previous: BlockComparisonInputs,
  next: BlockComparisonInputs,
  sameProjection = previous.node === next.node && previous.env === next.env,
): boolean => sameProjection && previous.visible === next.visible && previous.resetToken === next.resetToken
  && previous.depValues !== null && next.depValues !== null && sameItems(previous.depValues, next.depValues);

export function runtimeRevision(runtime: LocalRuntime): number {
  try { return runtime.snapshot().revision; } catch { return 0; }
}

export function themesSignature(themes?: readonly LocalThemeDefinition[]): string {
  if (!Array.isArray(themes) || !themes.length) return '';
  try {
    return themes.map(t => t && typeof t === 'object'
      ? `${t.name}\u0000${t.protocol}\u0000${Array.isArray(t.colorSchemes) ? t.colorSchemes.join('\u0001') : ''}`
      : '').join('\u0002');
  } catch { return ''; }
}

export const diagnosticsSignature = (diagnostics: Diagnostic[]): string => diagnostics.map(diagnosticKey).join('\u0001');

/** Merge diagnostic groups without reporting the same warning twice. */
export function composeDiagnostics(...groups: Diagnostic[][]): Diagnostic[] {
  const seen = new Set<string>(), merged: Diagnostic[] = [];
  for (const group of groups) {
    for (const item of group) {
      const key = diagnosticKey(item);
      if (!seen.has(key)) { seen.add(key); merged.push(item); }
    }
  }
  return merged;
}

export function useProjectedMemo<P, T>(
  document: LocalDocument, project: (document: LocalDocument) => P,
  equal: (previous: P, next: P) => boolean, compute: (projection: P) => T, identity: object = document,
): T {
  const cache = useRef<{ identity: object; projection: P; value: T } | null>(null);
  let entry = cache.current;
  if (!entry || entry.identity !== identity) {
    const projection = project(document);
    entry = cache.current = { identity, projection, value: entry && equal(entry.projection, projection) ? entry.value : compute(projection) };
  }
  return entry.value;
}

export function useDependencyIndex(document: LocalDocument, installed: readonly LocalComponentDefinition[]): DependencyLookup {
  const cache = useRef<{
    document: LocalDocument | null; installed: readonly LocalComponentDefinition[] | null;
    index: DependencyIndex; persisted?: LocalDocument['dependencies']; lookup: DependencyLookup;
  } | null>(null);
  const entry = cache.current ??= {
    document: null, installed: null, index: EMPTY_DEPENDENCY_INDEX,
    lookup: {
      get(nodeId) {
        const data = cache.current?.persisted;
        return data
          ? (Object.prototype.propertyIsEnumerable.call(data, nodeId) ? data[nodeId] : undefined)
          : cache.current?.index.get(nodeId);
      },
    },
  };
  if (entry.installed === installed && document.dependencies !== undefined && entry.document?.dependencies === document.dependencies) {
    entry.document = document;
  } else if (entry.document !== document || entry.installed !== installed) {
    entry.persisted = document.dependencies;
    try { entry.index = entry.persisted ? EMPTY_DEPENDENCY_INDEX : collectNodeDependencies(document, installed); }
    catch { entry.index = EMPTY_DEPENDENCY_INDEX; }
    entry.document = document;
    entry.installed = installed;
  }
  return entry.lookup;
}

export function cloneParameterValues(values: Readonly<Record<string, LocalValue>>): Record<string, LocalValue> {
  const copy: Record<string, LocalValue> = {};
  for (const [key, value] of Object.entries(values)) copy[key] = Array.isArray(value) ? value.slice() : value;
  return copy;
}

const parameterValueEqual = (a: LocalValue | undefined, b: LocalValue | undefined): boolean =>
  Array.isArray(a) || Array.isArray(b)
    ? Array.isArray(a) && Array.isArray(b) && sameItems<string | number>(a, b, (x, y) => x === y)
    : a === b;

export function parameterRecordsEqual(a: Readonly<Record<string, LocalValue>>, b: Readonly<Record<string, LocalValue>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && parameterValueEqual(a[key], b[key]));
}
