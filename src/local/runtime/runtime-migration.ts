import {
  constraintDefinition, rangeOrderDiagnostic, slotRelationError, valueDiagnosticFor, type RuntimeCore,
} from './runtime-document';
import type { Diagnostic, LocalDocument, LocalValue } from '../types';
import { MACRO_SYMBOL_PREFIX } from '../evaluation/expression/internal-names';
import { cloneValue, compareNames, validateValue } from './runtime-values';
import { planRetention, type DefinitionLookup, type LocalStateRetentionDrop } from './retention-core';

/** Migrate control state onto a new document while preserving dynamically narrowed unchanged bindings. */
export function migrateRuntimeState(
  core: RuntimeCore,
  state: Record<string, LocalValue>,
  next: LocalDocument,
  nextCore: RuntimeCore,
  lookup: DefinitionLookup,
  prospectiveReader: (overrides: Readonly<Record<string, LocalValue>>, loaded: RuntimeCore, values: Record<string, LocalValue>) => Parameters<typeof validateValue>[3],
): {
  values: Record<string, LocalValue>;
  retained: string[];
  dropped: LocalStateRetentionDrop[];
  diagnostics: Diagnostic[];
} {
  const plan = planRetention({ previous: core.document, state, next }, lookup);
  const values: Record<string, LocalValue> = {};
  const sameMacroSource = next.macroConfigKey !== undefined && next.macroConfigKey === core.document.macroConfigKey
    && next.source === core.document.source;
  for (const [key, binding] of Object.entries(next.bindings)) {
    values[key] = cloneValue(sameMacroSource && key.startsWith(MACRO_SYMBOL_PREFIX) && Object.hasOwn(state, key)
      ? state[key] : binding.initial);
  }

  const droppedByName = new Map(plan.dropped.map(entry => [entry.name, Object.freeze({ ...entry })]));
  const dropInvalid = (name: string) => droppedByName.set(name, Object.freeze({ name, reason: 'invalid' }));
  const diagnostics: Diagnostic[] = [];
  const accepted: Record<string, LocalValue> = {};
  const acceptedNames: string[] = [];
  const narrowed = new Set<string>();
  let previousRead: ReturnType<typeof prospectiveReader> | undefined;

  const keepsNarrowedValue = (name: string): boolean => {
    const previous = core.document.bindings[name];
    const controls = core.controls.get(name) ?? [];
    if (!previous || !controls.some(node => core.document.dynamicConstraints?.[node.id])) return false;
    previousRead ??= prospectiveReader({}, core, state);
    return !validateValue(previous, controls, plan.values[name], previousRead, core.valueRules).ok
      && constraintDefinition(core, name) === constraintDefinition(nextCore, name);
  };

  for (const name of plan.retained) {
    const binding = next.bindings[name];
    if (!binding) continue;
    if (keepsNarrowedValue(name)) {
      narrowed.add(name);
      accepted[name] = cloneValue(plan.values[name]);
      acceptedNames.push(name);
      continue;
    }
    const result = validateValue(binding, nextCore.controls.get(name) ?? [], plan.values[name], prospectiveReader(plan.values, nextCore, values), nextCore.valueRules);
    if (!result.ok) { diagnostics.push(valueDiagnosticFor(nextCore, binding, result.detail)); dropInvalid(name); continue; }
    accepted[name] = cloneValue(result.value);
    acceptedNames.push(name);
  }

  const atomic = { ...values, ...accepted };
  const affected = new Set(acceptedNames.flatMap(name => [...(nextCore.publicSlotOwners.get(name) ?? [])]));
  let retained: string[];
  if (![...affected].sort().some(nodeId => slotRelationError(nextCore, nodeId, atomic))) {
    Object.assign(values, accepted);
    retained = acceptedNames;
  } else {
    retained = [];
    for (const name of acceptedNames) {
      const previous = values[name];
      values[name] = accepted[name];
      const bad = [...(nextCore.publicSlotOwners.get(name) ?? [])].sort().filter(id => slotRelationError(nextCore, id, values));
      for (const id of bad) diagnostics.push(rangeOrderDiagnostic(nextCore, id));
      if (bad.length) { values[name] = previous; dropInvalid(name); }
      else retained.push(name);
    }
  }

  const resetBinding = (key: string): void => {
    const binding = next.bindings[key];
    if (!binding) return;
    values[key] = cloneValue(binding.initial);
    const index = retained.indexOf(key);
    if (index >= 0) retained.splice(index, 1);
    dropInvalid(key);
  };

  for (const [nodeId, relations] of nextCore.slotRelations) {
    if (!slotRelationError(nextCore, nodeId, values)) continue;
    for (const { lower, upper } of relations) { resetBinding(lower); resetBinding(upper); }
    diagnostics.push(rangeOrderDiagnostic(nextCore, nodeId));
    if (slotRelationError(nextCore, nodeId, values)) return { values: {}, retained: [], dropped: [], diagnostics: [] };
  }

  for (;;) {
    const read = prospectiveReader({}, nextCore, values);
    const rejected: string[] = [];
    for (const name of retained) {
      if (narrowed.has(name)) continue;
      const binding = next.bindings[name];
      const checked = validateValue(binding, nextCore.controls.get(name) ?? [], values[name], read, nextCore.valueRules);
      if (!checked.ok) { diagnostics.push(valueDiagnosticFor(nextCore, binding, checked.detail)); rejected.push(name); }
    }
    if (!rejected.length) break;
    for (const name of rejected) resetBinding(name);
  }

  return {
    values,
    retained: retained.sort(),
    dropped: [...droppedByName.values()].sort((a, b) => compareNames(a.name, b.name)),
    diagnostics,
  };
}
