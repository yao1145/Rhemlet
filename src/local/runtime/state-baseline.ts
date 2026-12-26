import { MACRO_SYMBOL_PREFIX } from '../evaluation/expression/internal-names';
import type { Diagnostic, LocalDocument, LocalValue } from '../types';
import { cloneValue } from './runtime-values';
import { resolveStateWithRuntime, type LocalStateFile } from './state-core';

export interface LocalStateBaselineResult {
  document: LocalDocument;
  state: Readonly<Record<string, LocalValue>>;
}

export type LocalStateBaselineOutcome =
  | { ok: true; baseline: LocalStateBaselineResult }
  | { ok: false; diagnostics: Diagnostic[] };

/** Rebase public binding defaults onto a validated exported state. */
export function resolveStateBaseline(
  createRuntime: Parameters<typeof resolveStateWithRuntime>[0],
  document: LocalDocument,
  state: LocalStateFile,
  macroState?: unknown,
): LocalStateBaselineOutcome {
  const resolved = resolveStateWithRuntime(createRuntime, document, state, { macroState });
  if (!resolved.ok) return resolved;

  const authoredResetKeys = new Set(Object.keys(resolved.state).filter(key => key.startsWith(MACRO_SYMBOL_PREFIX)));
  if (authoredResetKeys.size) {
    const related = new Map<string, string[]>();
    const link = (a: string, b: string) => { const list = related.get(a) ?? []; list.push(b); related.set(a, list); };
    for (const { nodeId, lower, upper } of document.kernel?.slotRelations ?? []) {
      const slots = document.bindingSlots?.[nodeId];
      if (slots?.[lower] && slots?.[upper]) { link(slots[lower], slots[upper]); link(slots[upper], slots[lower]); }
    }
    for (const key of authoredResetKeys) for (const peer of related.get(key) ?? []) authoredResetKeys.add(peer);
  }

  const bindings: LocalDocument['bindings'] = {};
  const initialState: Record<string, LocalValue> = { ...document.initialState };
  for (const [key, binding] of Object.entries(document.bindings)) {
    if (authoredResetKeys.has(key) || !Object.hasOwn(resolved.state, key)) { bindings[key] = binding; continue; }
    bindings[key] = { ...binding, initial: cloneValue(resolved.state[key]) };
    initialState[key] = cloneValue(resolved.state[key]);
  }
  return { ok: true, baseline: { document: { ...document, bindings, initialState }, state: resolved.state } };
}
