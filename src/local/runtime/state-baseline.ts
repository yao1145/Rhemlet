import { MACRO_SYMBOL_PREFIX } from '../evaluation/expression/internal-names';
import type { Diagnostic, LocalDocument, LocalValue } from '../types';
import { resolveStateWithRuntime, type LocalStateFile } from './state-core';

export interface LocalStateBaselineResult {
  document: LocalDocument;
  state: Readonly<Record<string, LocalValue>>;
}

export type LocalStateBaselineOutcome =
  | { ok: true; baseline: LocalStateBaselineResult }
  | { ok: false; diagnostics: Diagnostic[] };

function cloneValue(value: LocalValue): LocalValue {
  return Array.isArray(value) ? value.slice() : value;
}

/**
 * Rebase public binding defaults onto a validated exported state. The exported
 * document then has one baseline for first render, refresh and Reset instead of
 * silently resetting a shared export to values the author did not select.
 */
export function resolveStateBaseline(
  createRuntime: Parameters<typeof resolveStateWithRuntime>[0],
  document: LocalDocument,
  state: LocalStateFile,
  macroState?: unknown,
): LocalStateBaselineOutcome {
  const resolved = resolveStateWithRuntime(createRuntime, document, state, { macroState });
  if (!resolved.ok) return resolved;

  // Related slots reset together. Keep their authored values if one slot
  // already resets to an authored value because it is private.
  const authoredResetKeys = new Set(Object.keys(resolved.state).filter(key => key.startsWith(MACRO_SYMBOL_PREFIX)));
  const related = new Map<string, string[]>();
  if (authoredResetKeys.size) {
    for (const { nodeId, lower, upper } of document.kernel?.slotRelations ?? []) {
      const slots = document.bindingSlots?.[nodeId];
      const lowerKey = slots?.[lower];
      const upperKey = slots?.[upper];
      if (!lowerKey || !upperKey) continue;
      const lowerPeers = related.get(lowerKey) ?? [];
      lowerPeers.push(upperKey);
      related.set(lowerKey, lowerPeers);
      const upperPeers = related.get(upperKey) ?? [];
      upperPeers.push(lowerKey);
      related.set(upperKey, upperPeers);
    }
    for (const key of authoredResetKeys) {
      for (const peer of related.get(key) ?? []) authoredResetKeys.add(peer);
    }
  }

  const bindings: LocalDocument['bindings'] = {};
  const initialState: Record<string, LocalValue> = { ...document.initialState };
  for (const [key, binding] of Object.entries(document.bindings)) {
    if (authoredResetKeys.has(key) || !Object.hasOwn(resolved.state, key)) {
      bindings[key] = binding;
      continue;
    }
    bindings[key] = { ...binding, initial: cloneValue(resolved.state[key]) };
    initialState[key] = cloneValue(resolved.state[key]);
  }

  return {
    ok: true,
    baseline: {
      document: { ...document, bindings, initialState },
      state: resolved.state,
    },
  };
}
