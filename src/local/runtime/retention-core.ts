import { walkLocalNodes } from '../source/source-context';
import { kernelDocumentMetadata } from '../configuration/kernel-value-rules';
import type { LocalComponentDefinition } from '../../sdk/types';
import type { Diagnostic, LocalBinding, LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../types';

export type DefinitionLookup = (name: string) => LocalComponentDefinition | undefined;
export type LocalStateRetentionReason = 'internal' | 'unknown' | 'unretainable' | 'type' | 'initial' | 'invalid';
export interface LocalStateRetentionDrop { name: string; reason: LocalStateRetentionReason; }
export interface LocalStateRetentionInput {
  previous: LocalDocument;
  state: Readonly<Record<string, LocalValue>>;
  next: LocalDocument;
}
export interface LocalRetainedState {
  values: Readonly<Record<string, LocalValue>>;
  retained: readonly string[];
  dropped: readonly LocalStateRetentionDrop[];
}
export interface LocalStateRetentionResult {
  retained: readonly string[];
  dropped: readonly LocalStateRetentionDrop[];
  diagnostics: readonly Diagnostic[];
}

interface RetainableBinding { type: LocalBinding['type']; initialDefinition: string; }

const drop = (name: string, reason: LocalStateRetentionReason): LocalStateRetentionDrop => Object.freeze({ name, reason });

function declaredInitialAttribute(document: LocalDocument, node: LocalNode, name: string, lookup: DefinitionLookup): string | undefined {
  const definition = node.name ? lookup(node.name) : undefined;
  const slots = document.bindingSlots?.[node.id];
  if (definition?.bindings) {
    for (const [slot, binding] of Object.entries(definition.bindings)) {
      if (node.attrs?.[binding.bind] === name || (slot !== 'value' && slots?.[slot] === name)) {
        return binding.retain === false ? undefined : binding.initial;
      }
    }
    return undefined;
  }
  return node.attrs?.bind === name || (slots !== undefined && Object.values(slots).includes(name)) ? 'initial' : undefined;
}

function retainableBindings(document: LocalDocument, lookup: DefinitionLookup): Map<string, RetainableBinding> {
  const nodeIndex = new Map<string, LocalNode>();
  for (const node of walkLocalNodes(document.nodes)) nodeIndex.set(node.id, node);
  const metadata = kernelDocumentMetadata(document);
  const exclusions = new Set(metadata?.retentionExclusions ?? []);
  const result = new Map<string, RetainableBinding>();
  for (const [name, binding] of Object.entries(document.bindings)) {
    const controls = binding.nodeIds.flatMap(id => nodeIndex.get(id) ?? []);
    if (!controls.length || name.startsWith('@') || exclusions.has(name)) continue;
    let attrs: string[];
    if (metadata === undefined) {
      const resolved = controls.map(node => declaredInitialAttribute(document, node, name, lookup));
      if (resolved.some(attr => attr === undefined)) continue;
      attrs = resolved as string[];
    } else {
      const initial = metadata.bindingAttributes?.[name]?.initial ?? 'initial';
      attrs = controls.map(() => initial);
    }
    const explicitInitials = controls
      .flatMap((node, i) => (Object.hasOwn(node.attrs ?? {}, attrs[i]) ? [node.attrs![attrs[i]]] : []))
      .sort();
    result.set(name, { type: binding.type, initialDefinition: JSON.stringify([binding.initial, explicitInitials]) });
  }
  return result;
}

export function planRetention(input: LocalStateRetentionInput, lookup: DefinitionLookup): LocalRetainedState {
  const previous = retainableBindings(input.previous, lookup);
  const next = retainableBindings(input.next, lookup);
  const values: Record<string, LocalValue> = {};
  const retained: string[] = [];
  const dropped: LocalStateRetentionDrop[] = [];
  for (const name of Object.keys(input.state).sort()) {
    const before = previous.get(name);
    const after = next.get(name);
    const reason: LocalStateRetentionReason | undefined = name.startsWith('@') ? 'internal'
      : !Object.hasOwn(input.previous.bindings, name) || !Object.hasOwn(input.next.bindings, name) ? 'unknown'
      : !before || !after ? 'unretainable'
      : before.type !== after.type ? 'type'
      : before.initialDefinition !== after.initialDefinition ? 'initial'
      : undefined;
    if (reason) { dropped.push(drop(name, reason)); continue; }
    const value = input.state[name];
    values[name] = Array.isArray(value) ? Object.freeze([...value]) as unknown as LocalValue : value;
    retained.push(name);
  }
  return Object.freeze({ values: Object.freeze(values), retained: Object.freeze(retained), dropped: Object.freeze(dropped) });
}

const freezeResult = (
  retained: readonly string[],
  dropped: readonly LocalStateRetentionDrop[],
  diagnostics: readonly Diagnostic[],
): LocalStateRetentionResult => Object.freeze({
  retained: Object.freeze([...retained]),
  dropped: Object.freeze(dropped.map(entry => Object.freeze({ ...entry }))),
  diagnostics: Object.freeze([...diagnostics]),
});

export function applyLocalStateRetention(runtime: LocalRuntime, retained: LocalRetainedState): LocalStateRetentionResult {
  const names = Object.keys(retained.values).sort();
  if (!runtime.setParameters(retained.values).length) return freezeResult(names, retained.dropped, []);
  // Atomic write failed; reapply individually in passes so cross-parameter constraints settle.
  const applied: string[] = [];
  let pending = names;
  let failures: Diagnostic[] = [];
  while (pending.length) {
    const rejected: string[] = [];
    failures = [];
    for (const name of pending) {
      const result = runtime.setParameter(name, retained.values[name]);
      if (result.length) { rejected.push(name); failures.push(...result); }
      else applied.push(name);
    }
    if (rejected.length === pending.length) break;
    pending = rejected;
  }
  const dropped = [...retained.dropped, ...pending.map(name => drop(name, 'invalid'))]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return freezeResult(applied.sort(), dropped, failures);
}
