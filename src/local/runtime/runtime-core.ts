import {
  localKey, type Diagnostic, type LocalDocument, type LocalNode, type LocalRuntime,
  type LocalRuntimeOptions, type LocalSnapshot, type LocalSubmissionFieldCheck,
  type LocalSubmissionFieldsResult, type LocalValue,
} from '../types';
import type { DefinitionLookup, LocalStateRetentionDrop } from './retention-core';
import { createNetworkSession, type Json, type NetworkSession } from '../../runtime-services/network';
import {
  compileMetadataExpression, componentStateScope, getCachedExpression, loadRuntimeCore,
  migrateResetTokens, rangeOrderDiagnostic, runtimeDocumentProblem, slotRelationError,
  valueDiagnosticFor, type RuntimeCore,
} from './runtime-document';
import { componentStateKey, localSourceDigest } from '../../runtime-services/identity';
import { retireComponentState, trackComponentStateClaims } from '../../runtime-services/component-state';
import {
  interpolate, LocalExpressionError, localValueBudgetIssue, createTransformStage,
  type TransformStage, type LocalExpression,
} from '../evaluation/expression/compile';
import { currentTransformStage } from '../evaluation/expression/transform-budget';
import { walkLocalNodes } from '../source/source-context';
import { createLocalRuntimeServices, type LocalRuntimeServices } from '../../runtime-services/runtime';
import {
  cloneValue, compareNames, diagnosticFor, freezeArray, parameterDiagnostic,
  validateExternalValue, validateValue, valuesEqual, type DynamicRead,
} from './runtime-values';
import { evaluateComputations } from '../evaluation/computations';
import { diagnosticEnglish, localDiagnosticDetails, type LocalDiagnosticDetails } from '../configuration/diagnostics';
import {
  boundLocalDiagnosticMessage, localLineStarts, LOCAL_VALIDATION_EXPRESSION_CODE,
  LOCAL_VALIDATION_FAILED_CODE, LOCAL_VALIDATION_FALLBACK_MESSAGE, validationDiagnostic,
} from '../evaluation/validation';
import { migrateRuntimeState } from './runtime-migration';
import { readChoiceDomain, reconcileChoice } from './runtime-choices';
import { sameControlRevision } from '../compilation/control-revision';
import { samePresentationRevision } from '../compilation/presentation-revision';

export interface LocalRuntimeUpdateOptions { readonly notify?: boolean; }
export interface LocalRuntimeDocumentUpdate {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly revision: number;
  readonly retained: readonly string[];
  readonly dropped: readonly LocalStateRetentionDrop[];
  readonly diagnostics: readonly Diagnostic[];
}

interface RuntimeController {
  update(next: LocalDocument, notify: boolean): LocalRuntimeDocumentUpdate;
  getNode(id: string): LocalNode | undefined;
  restore(values: Readonly<Record<string, LocalValue>>): Diagnostic[];
  notify(): void;
  getResetRevision(): number;
  bindNetworkExternals(session: NetworkSession, report?: (diagnostics: Diagnostic[]) => void): () => void;
}

const runtimeControllers = new WeakMap<LocalRuntime, RuntimeController>();
const cloneDiagnostic = (d: Diagnostic): Diagnostic => ({ ...d, range: { ...d.range }, ...(d.details ? { details: { ...d.details } } : {}) });
const isObjectRecord = (value: unknown): value is Record<string, LocalValue> => value !== null && typeof value === 'object' && !Array.isArray(value);
const freezeStateArrays = (state: Record<string, LocalValue>): void => {
  for (const [k, v] of Object.entries(state)) if (Array.isArray(v) && !Object.isFrozen(v)) state[k] = freezeArray(v);
};
const frozenEntries = (keys: Iterable<string>, source: Readonly<Record<string, LocalValue>>): Readonly<Record<string, LocalValue>> => {
  const values: Record<string, LocalValue> = {};
  for (const key of keys) {
    const value = source[key];
    values[key] = Array.isArray(value) ? Object.freeze([...value]) as unknown as LocalValue : value;
  }
  return Object.freeze(values);
};
const freezeUpdate = (r: LocalRuntimeDocumentUpdate): LocalRuntimeDocumentUpdate => Object.freeze({
  ok: r.ok, changed: r.changed, revision: r.revision,
  retained: Object.isFrozen(r.retained) ? r.retained : Object.freeze([...r.retained]),
  dropped: Object.freeze(r.dropped.map(entry => Object.freeze({ ...entry }))),
  diagnostics: Object.freeze([...r.diagnostics]),
});
const bindingError = (loaded: RuntimeCore, node: LocalNode, key: string, params?: Record<string, unknown>): Diagnostic[] =>
  [diagnosticFor(loaded.document, node, 'local.runtime.binding', localDiagnosticDetails(key, params))];
const valueError = (loaded: RuntimeCore, node: LocalNode, detail: LocalDiagnosticDetails): Diagnostic[] =>
  [diagnosticFor(loaded.document, node, 'local.runtime.value', detail)];
const rangeError = (loaded: RuntimeCore, node: LocalNode): Diagnostic[] =>
  valueError(loaded, node, localDiagnosticDetails('local.runtime.value.range-order'));

function selectExternals(loaded: RuntimeCore, source: Readonly<Record<string, LocalValue>>): Record<string, LocalValue> {
  const values: Record<string, LocalValue> = {};
  for (const [name, meta] of Object.entries(loaded.document.externals ?? {})) {
    if (!Object.hasOwn(source, name)) continue;
    const checked = validateExternalValue(meta.type, source[name]);
    if (checked.ok) values[name] = checked.value;
  }
  return values;
}

/** Read the current canonical node for view metadata; never exposes runtime state. */
export const localRuntimeNode = (runtime: LocalRuntime, id: string): LocalNode | undefined =>
  runtimeControllers.get(runtime)?.getNode(id);

/** State-file paths validate and match the payload before entering this transaction. */
export function restoreLocalRuntimeValues(runtime: LocalRuntime, values: Readonly<Record<string, LocalValue>>): Diagnostic[] {
  const controller = runtimeControllers.get(runtime);
  if (controller) return controller.restore(values);
  const entries = Object.entries(values);
  if (entries.some(([key]) => key.startsWith('@'))) {
    throw new TypeError('Private state restoration requires a runtime created by createLocalRuntime.');
  }
  const current = runtime.getParameters();
  const choices = new Set(runtime.document.choiceConstraints?.map(c => c.binding));
  const slots = new Set(Object.values(runtime.document.bindingSlots ?? {}).flatMap(g => Object.values(g)));
  return runtime.setParameters(Object.fromEntries(entries.filter(([k, v]) => choices.has(k) || slots.has(k) || !valuesEqual(current[k], v))));
}

/** Adopt a freshly compiled document without discarding the runtime object. */
export function updateLocalRuntime(runtime: LocalRuntime, next: LocalDocument, options?: LocalRuntimeUpdateOptions): LocalRuntimeDocumentUpdate {
  const controller = runtimeControllers.get(runtime);
  if (!controller) throw new TypeError('updateLocalRuntime requires a runtime created by createLocalRuntime.');
  return controller.update(next, options?.notify !== false);
}

/** Flush a staged document update to subscribers after React commits. */
export const notifyLocalRuntime = (runtime: LocalRuntime): void => { runtimeControllers.get(runtime)?.notify(); };

/** Ordinary binding writes keep this counter stable. */
export const localRuntimeResetRevision = (runtime: LocalRuntime): number | undefined => runtimeControllers.get(runtime)?.getResetRevision();

/** Connect a view-scoped network session to a Rhemlet runtime. */
export const bindLocalNetworkExternals = (
  runtime: LocalRuntime, session: NetworkSession, report?: (diagnostics: Diagnostic[]) => void,
): (() => void) => runtimeControllers.get(runtime)?.bindNetworkExternals(session, report) ?? (() => {});

export function createRuntimeWithRegistry(lookup: DefinitionLookup, document: LocalDocument, options?: LocalRuntimeOptions): LocalRuntime {
  const problem = runtimeDocumentProblem(document);
  if (problem) throw new Error(problem);

  const ownsServices = options?.services === undefined;
  const networkSession = createNetworkSession(options?.network);
  const submissionFields = new Map<string, Map<LocalSubmissionFieldCheck, string>>();
  const sourceDigest = localSourceDigest(document.source);
  const expressions = new Map<string, LocalExpression>();
  const metadataExpressions = new Map<string, LocalExpression>();
  let core = loadRuntimeCore(document, metadataExpressions, lookup);

  const knownStateKeys = (): ReadonlySet<string> => new Set(
    [...walkLocalNodes(core.document.nodes)]
      .filter(node => node.name !== undefined)
      .map(node => componentStateKey({ documentId: options?.documentId, sourceDigest, nodeId: node.id, stateKey: node.attrs?.['state-key'] })),
  );
  const services: LocalRuntimeServices = options?.services ?? createLocalRuntimeServices({
    documentId: options?.documentId, sourceDigest, randomSeed: options?.randomSeed, componentState: options?.componentState,
    ...(options?.componentStateStorage !== undefined ? { componentStateStorage: options.componentStateStorage } : {}),
    ...(options?.componentStateWriteDelayMs !== undefined ? { componentStateWriteDelayMs: options.componentStateWriteDelayMs } : {}),
    configKey: options?.configKey ?? (document.extensions ? document.componentConfigKey : undefined),
    legacyConfigKeys: options?.legacyConfigKeys ?? (document.legacyComponentConfigKey
      && (options?.configKey === undefined || options.configKey === document.componentConfigKey)
      ? [document.legacyComponentConfigKey] : []),
    ...(ownsServices ? { knownStateKeys } : {}),
  });
  const reconcileStateClaims = ownsServices ? trackComponentStateClaims(services.state, id => componentStateScope(core, id)) : undefined;

  const externalState: Record<string, LocalValue> = options?.externalValues ? selectExternals(core, options.externalValues) : {};
  const mappedExternals = new Map<Record<string, LocalValue>, () => void>();
  const externalValuesFor = (loaded: RuntimeCore): Record<string, LocalValue> => {
    const values = selectExternals(loaded, externalState);
    for (const layer of mappedExternals.keys()) Object.assign(values, selectExternals(loaded, layer));
    return values;
  };

  const readDynamic = (
    node: LocalNode, attribute: 'min' | 'max' | 'required',
    env: Record<string, LocalValue>, loaded: RuntimeCore, stage: TransformStage,
  ): DynamicRead => {
    const meta = loaded.document.dynamicConstraints?.[node.id]?.[attribute];
    if (!meta) return { present: false };
    const compiled = compileMetadataExpression(meta.source, metadataExpressions);
    if (!compiled.expression) return { present: true, ok: false };
    try {
      const value = compiled.expression.evaluate(env, stage);
      const num = meta.numeric;
      if (num && (typeof value !== 'number' || !Number.isFinite(value)
        || (num.integer === true && !Number.isInteger(value))
        || (num.min !== undefined && value < num.min) || (num.max !== undefined && value > num.max))) {
        return { present: true, ok: false };
      }
      return { present: true, ok: true, value };
    } catch { return { present: true, ok: false }; }
  };

  let state: Record<string, LocalValue> = core.initial;
  let revision = 0;
  let evaluationEnv: Record<string, LocalValue> = {};
  let snapshotState: Record<string, LocalValue> = {};
  let snapshot: LocalSnapshot | undefined;
  let disposed = false;
  let validationCache: { revision: number; diagnostics: readonly Diagnostic[] } | null = null;
  const listeners = new Set<() => void>();
  let tokens = new Map<string, number>();
  let resetRevision = 0;

  const ensure = (): void => { if (disposed) throw new Error('The local interaction runtime has been disposed.'); };
  const notify = (): void => { for (const listener of listeners) listener(); };
  const bump = (shouldNotify = true): void => { revision += 1; snapshot = undefined; if (shouldNotify) notify(); };
  const parameterValue = (loaded: RuntimeCore, name: string): LocalValue | undefined =>
    !name.startsWith('@') && Object.hasOwn(loaded.document.bindings, name) && Object.hasOwn(state, name) ? state[name] : undefined;

  const computeLayer = (loaded: RuntimeCore, controlsState: Record<string, LocalValue>, stage: TransformStage) => {
    if (!loaded.computationNames.length && loaded.document.externals === undefined) {
      const layer = { ...controlsState };
      return { environment: layer, snapshotState: layer };
    }
    const externalValues = externalValuesFor(loaded);
    const missing = new Map<string, LocalExpressionError>();
    for (const name of Object.keys(loaded.document.externals ?? {})) {
      if (!Object.hasOwn(externalValues, name)) missing.set(name, new LocalExpressionError('external-missing', `External data "${name}" is not available.`, 0));
    }
    const inputs = { ...controlsState, ...externalValues };
    const evaluated = loaded.computationNames.length
      ? evaluateComputations(loaded.computationMetadata, loaded.computationOrder, loaded.computationExpressions, inputs, loaded.constValues, missing, stage, loaded.inputKinds)
      : undefined;
    const environment = evaluated ? evaluated.environment : { ...inputs };
    for (const [key, error] of evaluated ? [...loaded.constErrors, ...loaded.cycleErrors] : missing) {
      if (!Object.hasOwn(environment, key)) {
        Object.defineProperty(environment, key, { enumerable: true, configurable: true, get() { throw error; } });
      }
    }
    return { environment, snapshotState: evaluated ? { ...inputs, ...evaluated.values } : { ...inputs } };
  };

  const prepareChoices = (
    loaded: RuntimeCore, input: Record<string, LocalValue>,
    explicit: readonly string[] = [], stage: TransformStage = createTransformStage(),
  ) => {
    let values = input;
    let layer: ReturnType<typeof computeLayer> | undefined;
    const diagnostics: Diagnostic[] = [];
    const written = new Set(explicit);
    for (const constraint of loaded.document.choiceConstraints ?? []) {
      const name = constraint.binding;
      if (!Object.hasOwn(loaded.document.bindings, name)) continue;
      const binding = loaded.document.bindings[name];
      layer ??= computeLayer(loaded, values, stage);
      const domain = readChoiceDomain(constraint, layer.environment, source => compileMetadataExpression(source, metadataExpressions).expression, stage);
      const result = reconcileChoice(binding, constraint, values[name], domain, written.has(name));
      if (!result.ok) {
        diagnostics.push(valueDiagnosticFor(loaded, binding,
          localDiagnosticDetails(domain === null ? 'local.runtime.choice.unavailable' : 'local.runtime.choice.member')));
      } else if (!valuesEqual(result.value, values[name])) {
        if (values === input) values = { ...input };
        values[name] = result.value;
        if (loaded.computationNames.length) layer = undefined;
        else layer.environment[name] = layer.snapshotState[name] = result.value;
      }
    }
    return { values, layer: layer ?? computeLayer(loaded, values, stage), diagnostics, stage };
  };

  const adoptChoices = ({ values, layer }: ReturnType<typeof prepareChoices>): void => {
    state = values;
    evaluationEnv = layer.environment;
    snapshotState = layer.snapshotState;
  };

  const prospectiveReader = (overrides: Readonly<Record<string, LocalValue>>, loaded = core, controlsState = state) => {
    let trial: ReturnType<typeof prepareChoices> | undefined;
    return (node: LocalNode, attribute: 'min' | 'max' | 'required'): DynamicRead => {
      if (!loaded.document.dynamicConstraints?.[node.id]?.[attribute]) return { present: false };
      trial ??= prepareChoices(loaded, { ...controlsState, ...overrides }, Object.keys(overrides));
      return readDynamic(node, attribute, trial.layer.environment, loaded, trial.stage);
    };
  };

  const commit = (next: Record<string, LocalValue>, explicit?: readonly string[]): Diagnostic[] => {
    const prepared = prepareChoices(core, next, explicit);
    if (prepared.diagnostics.length) return prepared.diagnostics;
    if (explicit && prepared.values !== next && Object.keys(prepared.values).every(k => valuesEqual(state[k], prepared.values[k]))) return [];
    adoptChoices(prepared);
    bump();
    return [];
  };

  const writeExternals = (values: Readonly<Record<string, LocalValue>>, target = externalState): Diagnostic[] => {
    ensure();
    if (!isObjectRecord(values)) throw new TypeError('setExternalValues requires an object of external values.');
    const diagnostics: Diagnostic[] = [];
    const pushError = (key: string, params?: Record<string, unknown>) => {
      const detail = localDiagnosticDetails(key, params);
      diagnostics.push(parameterDiagnostic('local.runtime.external', diagnosticEnglish(detail), detail));
    };
    const normalized: Record<string, LocalValue> = {};
    const keys = Object.keys(values).sort();
    const externalMeta = core.document.externals ?? {};
    for (const key of keys) {
      if (key === '__proto__') { diagnostics.push(parameterDiagnostic('local.runtime.external', 'External names cannot be "__proto__".')); continue; }
      const meta = Object.hasOwn(externalMeta, key) ? externalMeta[key] : undefined;
      if (!meta) { pushError('local.runtime.external', { name: key }); continue; }
      const result = validateExternalValue(meta.type, values[key]);
      if (!result.ok) { pushError(result.key, { name: key, ...(result.params ?? {}) }); continue; }
      normalized[key] = result.value;
    }
    if (diagnostics.length || !keys.some(k => !valuesEqual(target[k], normalized[k]))) return diagnostics;
    Object.assign(target, normalized);
    commit(state);
    return [];
  };

  const bindNetworkExternals = (session: NetworkSession, report?: (diagnostics: Diagnostic[]) => void): (() => void) => {
    if (disposed) return () => {};
    const layer: Record<string, LocalValue> = {};
    const release = session.bindExternalValues(values => {
      if (disposed || !mappedExternals.has(layer)) return;
      const diagnostics = writeExternals(values, layer);
      if (diagnostics.length) report?.(diagnostics);
    });
    if (!release) return () => {};
    mappedExternals.set(layer, release);
    return () => {
      if (!mappedExternals.delete(layer)) return;
      release();
      if (!disposed && Object.keys(layer).length) commit(state);
    };
  };

  const writeParameters = (values: Readonly<Record<string, LocalValue>>, restore = false): Diagnostic[] => {
    ensure();
    const loaded = core;
    const diagnostics: Diagnostic[] = [];
    const pushParam = (message: string) => diagnostics.push(parameterDiagnostic('local.runtime.parameter', message));
    const normalized: Record<string, LocalValue> = {};
    const keys = Object.keys(values).sort();
    const read = prospectiveReader(values);
    for (const key of keys) {
      if (key === '__proto__') { pushParam('Parameter names cannot be "__proto__".'); continue; }
      if (!restore && key.startsWith('@')) { pushParam(`Internal parameter "${key}" cannot be written by name.`); continue; }
      if (!Object.hasOwn(loaded.document.bindings, key)) { pushParam(`Unknown parameter "${key}".`); continue; }
      const binding = loaded.document.bindings[key];
      const owners = loaded.controls.get(key) ?? [];
      if (restore && valuesEqual(state[key], values[key])
        && ((values[key] === '' && binding.initial === '') || owners.every(n => !loaded.document.dynamicConstraints?.[n.id]))) {
        normalized[key] = state[key];
        continue;
      }
      const result = validateValue(binding, owners, values[key], read, loaded.valueRules);
      if (!result.ok) diagnostics.push(valueDiagnosticFor(loaded, binding, result.detail));
      else normalized[key] = cloneValue(result.value);
    }
    if (diagnostics.length || !keys.some(k => !valuesEqual(state[k], normalized[k]))) return diagnostics;

    const next: Record<string, LocalValue> = { ...state, ...normalized };
    const affected = new Set<string>();
    for (const key of keys) {
      for (const nodeId of restore ? loaded.document.bindings[key].nodeIds : loaded.publicSlotOwners.get(key) ?? []) {
        if (loaded.slotKeys.has(nodeId)) affected.add(nodeId);
      }
    }
    for (const nodeId of [...affected].sort()) if (slotRelationError(loaded, nodeId, next)) diagnostics.push(rangeOrderDiagnostic(loaded, nodeId));
    return diagnostics.length ? diagnostics : commit(next, keys);
  };

  const evaluateValidations = (): Diagnostic[] => {
    const stage = createTransformStage();
    const loaded = core;
    const diagnostics: Diagnostic[] = [];
    const source = typeof loaded.document.source === 'string' ? loaded.document.source : '';
    for (const item of loaded.validationRules) {
      const push = (code: string, message: string) =>
        diagnostics.push(validationDiagnostic(source, loaded.validationLineStarts, item.rule, code, boundLocalDiagnosticMessage(message)));
      if (item.error) { push(LOCAL_VALIDATION_EXPRESSION_CODE, `Validation expression is invalid: ${item.error.message}`); continue; }
      if (!item.expression) continue;
      let value: LocalValue;
      try { value = item.expression.evaluate(evaluationEnv, stage); }
      catch (error) { push(LOCAL_VALIDATION_EXPRESSION_CODE, `Validation expression failed: ${error instanceof Error ? error.message : String(error)}`); continue; }
      if (typeof value !== 'boolean') push(LOCAL_VALIDATION_EXPRESSION_CODE, 'Validation expression must evaluate to a boolean.');
      else if (!value) {
        let message = LOCAL_VALIDATION_FALLBACK_MESSAGE;
        try { message = interpolate(item.rule.message, evaluationEnv, stage); } catch { /* fallback */ }
        push(LOCAL_VALIDATION_FAILED_CODE, message);
      }
    }
    return diagnostics;
  };

  const adoptPresentation = (next: LocalDocument, shouldNotify: boolean): LocalRuntimeDocumentUpdate => {
    core = { ...core, document: next };
    revision += 1;
    if (snapshot) snapshot = { revision, state: snapshot.state };
    if (shouldNotify) notify();
    return freezeUpdate({ ok: true, changed: true, revision, retained: core.publicNames, dropped: [], diagnostics: [] });
  };
  const emptyUpdate = (ok: boolean): LocalRuntimeDocumentUpdate =>
    freezeUpdate({ ok, changed: false, revision, retained: [], dropped: [], diagnostics: [] });

  const update = (next: LocalDocument, shouldNotify: boolean): LocalRuntimeDocumentUpdate => {
    ensure();
    if (next === core.document) return emptyUpdate(true);
    if (sameControlRevision(core.document, next)) {
      next.nodes.forEach((node, i) => {
        if (node === core.document.nodes[i]) return;
        core.nodeIndex.set(node.id, node);
        core.controls.get(core.bindingByNode.get(node.id)!)![0] = node;
      });
      return adoptPresentation(next, shouldNotify);
    }
    if (samePresentationRevision(core.document, next)) {
      if (next.computations) core.computationMetadata = next.computations;
      if (core.validationRules.length && next.validations) {
        core.validationLineStarts = localLineStarts(next.source);
        core.validationRules = core.validationRules.map((item, i) => ({ ...item, rule: next.validations![i] }));
      }
      next.nodes.forEach((root, i) => {
        if (root === core.document.nodes[i]) return;
        core.nodeIndex.set(root.id, root);
        if (root.children?.length) for (const child of walkLocalNodes(root.children)) core.nodeIndex.set(child.id, child);
      });
      for (const nodes of core.controls.values()) for (let i = 0; i < nodes.length; i++) nodes[i] = core.nodeIndex.get(nodes[i].id)!;
      return adoptPresentation(next, shouldNotify);
    }
    if (runtimeDocumentProblem(next)) return emptyUpdate(false);
    let nextCore: RuntimeCore;
    let migrated: ReturnType<typeof migrateRuntimeState>;
    let prepared: ReturnType<typeof prepareChoices>;
    try {
      nextCore = loadRuntimeCore(next, metadataExpressions, lookup);
      migrated = migrateRuntimeState(core, state, next, nextCore, lookup, prospectiveReader);
      if (!Object.keys(migrated.values).length && Object.keys(next.bindings).length) return emptyUpdate(false);
      prepared = prepareChoices(nextCore, migrated.values);
    } catch { return emptyUpdate(false); }

    for (const source of [externalState, ...mappedExternals.keys()]) {
      const nextExternals = selectExternals(nextCore, source);
      for (const name of Object.keys(source)) delete source[name];
      Object.assign(source, nextExternals);
    }
    tokens = migrateResetTokens(tokens, core, nextCore);
    core = nextCore;
    reconcileStateClaims?.();
    adoptChoices(prepared);
    validationCache = null;
    bump(shouldNotify);

    const retained: string[] = [];
    const dropped = [...migrated.dropped];
    for (const name of migrated.retained) {
      if (valuesEqual(migrated.values[name], state[name])) retained.push(name);
      else dropped.push({ name, reason: 'invalid' });
    }
    return freezeUpdate({
      ok: true, changed: true, revision, retained,
      dropped: dropped.sort((a, b) => compareNames(a.name, b.name)),
      diagnostics: migrated.diagnostics,
    });
  };

  const runtime: LocalRuntime = {
    network: networkSession.network,
    get document() { return core.document; },
    services,

    snapshot() {
      ensure();
      if (!snapshot) {
        const shared = snapshotState === state;
        if (!shared) freezeStateArrays(snapshotState);
        snapshot = { revision, state: Object.freeze(shared ? { ...state } : snapshotState) };
      }
      return snapshot;
    },

    get(node, slot) {
      ensure();
      const canonical = core.nodeIndex.get(node.id);
      if (!canonical) return null;
      const key = slot === undefined
        ? (core.slotKeys.get(canonical.id)?.value ?? core.bindingByNode.get(canonical.id) ?? localKey(canonical))
        : core.slotKeys.get(canonical.id)?.[slot];
      return key && Object.hasOwn(state, key) ? cloneValue(state[key]) : null;
    },

    set(node, value, slot) {
      ensure();
      const loaded = core;
      const canonical = loaded.nodeIndex.get(node.id);
      if (!canonical) return bindingError(loaded, node, 'local.runtime.binding.no-writable');
      const slots = loaded.slotKeys.get(canonical.id);
      let key: string | undefined;
      if (slot === undefined) {
        if (slots && !slots.value) return bindingError(loaded, canonical, 'local.runtime.binding.needs-slot');
        key = slots?.value ?? loaded.bindingByNode.get(canonical.id) ?? localKey(canonical);
      } else {
        key = slots?.[slot];
        if (!key) return bindingError(loaded, canonical, 'local.runtime.binding.unknown-slot', { slot });
      }
      const binding = Object.hasOwn(loaded.document.bindings, key) ? loaded.document.bindings[key] : undefined;
      if (!binding) return bindingError(loaded, canonical, 'local.runtime.binding.no-writable');
      const result = validateValue(binding, loaded.controls.get(key) ?? [], value, prospectiveReader({ [key]: value }), loaded.valueRules);
      if (!result.ok) return valueError(loaded, canonical, result.detail);
      const nextValue = cloneValue(result.value);
      if (valuesEqual(state[key], nextValue)) return [];
      if (!loaded.computationNames.length && !loaded.document.choiceConstraints?.length
        && loaded.document.externals === undefined && !loaded.slotRelations.has(canonical.id) && Object.hasOwn(state, key)) {
        if (snapshotState !== state) {
          if (state === loaded.initial) state = { ...state };
          freezeStateArrays(state);
        }
        if (Array.isArray(nextValue)) Object.freeze(nextValue);
        state[key] = nextValue;
        evaluationEnv = snapshotState = state;
        bump();
        return [];
      }
      const next = { ...state, [key]: nextValue };
      return slotRelationError(loaded, canonical.id, next) ? rangeError(loaded, canonical) : commit(next, [key]);
    },

    setMany(node, values) {
      ensure();
      const loaded = core;
      const canonical = loaded.nodeIndex.get(node.id);
      if (!canonical) return bindingError(loaded, node, 'local.runtime.binding.no-writable');
      const slots = loaded.slotKeys.get(canonical.id);
      if (!slots) return bindingError(loaded, canonical, 'local.runtime.binding.no-multi-slot');
      const entries = Object.entries(values);
      if (!entries.length) return [];
      const next: Record<string, LocalValue> = { ...state };
      const read = prospectiveReader(Object.fromEntries(entries.map(([s, v]) => [slots[s], v])), loaded);
      for (const [slot, value] of entries) {
        const key = slots[slot];
        if (!key || !Object.hasOwn(loaded.document.bindings, key)) return bindingError(loaded, canonical, 'local.runtime.binding.unknown-slot', { slot });
        const result = validateValue(loaded.document.bindings[key], loaded.controls.get(key) ?? [], value, read, loaded.valueRules);
        if (!result.ok) return valueError(loaded, canonical, result.detail);
        next[key] = cloneValue(result.value);
      }
      if (slotRelationError(loaded, canonical.id, next)) return rangeError(loaded, canonical);
      return entries.every(([s, v]) => valuesEqual(state[slots[s]], v)) ? [] : commit(next, entries.map(([s]) => slots[s]));
    },

    parameterNames() { ensure(); return core.publicNames; },
    getParameter(name) { ensure(); const v = parameterValue(core, name); return v === undefined ? undefined : cloneValue(v); },
    getParameters() { ensure(); return frozenEntries(core.publicNames, state); },

    readSubmissionFields(fields): LocalSubmissionFieldsResult {
      ensure();
      const loaded = core;
      if (!fields.length) return { ok: false, field: '', reason: 'unavailable' };
      const values = new Map<string, LocalValue>();
      const stage = createTransformStage();
      const readConstraint = (n: LocalNode, a: 'min' | 'max' | 'required'): DynamicRead => readDynamic(n, a, evaluationEnv, loaded, stage);
      for (const field of fields) {
        const value = parameterValue(loaded, field);
        if (value === undefined || values.has(field)) return { ok: false, field, reason: 'unavailable' };
        const checked = validateValue(loaded.document.bindings[field], loaded.controls.get(field) ?? [], value, readConstraint, loaded.valueRules);
        if (!checked.ok) {
          const req = checked.detail.key === 'local.runtime.value.field-required' || checked.detail.key === 'local.runtime.value.date-required';
          return { ok: false, field, reason: req ? 'required' : 'invalid' };
        }
        values.set(field, value);
      }
      const payload: Record<string, Json> = Object.create(null);
      for (const [field, value] of values) {
        for (const [check, nodeId] of submissionFields.get(field) ?? []) {
          if (!loaded.controls.get(field)?.some(n => n.id === nodeId)) continue;
          const reason = check(cloneValue(value));
          if (reason) return { ok: false, field, reason };
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) return { ok: false, field, reason: 'invalid' };
        payload[field] = Array.isArray(value) ? Object.freeze([...value]) : value;
      }
      return { ok: true, payload: Object.freeze(payload) };
    },

    registerSubmissionField(node, check) {
      if (disposed) return () => {};
      const key = core.slotKeys.get(node.id)?.value ?? core.bindingByNode.get(node.id);
      if (!key || key.startsWith('@')) return () => {};
      let checks = submissionFields.get(key);
      if (!checks) submissionFields.set(key, checks = new Map());
      checks.set(check, node.id);
      return () => {
        checks.delete(check);
        if (!checks.size && submissionFields.get(key) === checks) submissionFields.delete(key);
      };
    },

    setParameter(name, value) {
      ensure();
      const values: Record<string, LocalValue> = Object.create(null);
      values[name] = value;
      return writeParameters(values);
    },

    setParameters(values) {
      ensure();
      if (!isObjectRecord(values)) throw new TypeError('setParameters requires an object of parameter values.');
      return writeParameters(values);
    },

    getExternal(name) {
      ensure();
      return Object.hasOwn(core.document.externals ?? {}, name) && Object.hasOwn(snapshotState, name) ? cloneValue(snapshotState[name]) : undefined;
    },
    getExternalValues() { ensure(); const ext = externalValuesFor(core); return frozenEntries(Object.keys(ext), ext); },
    setExternalValues(values) { return writeExternals(values); },

    evaluate(expression) {
      ensure();
      const value = getCachedExpression(expression, expressions).evaluate(evaluationEnv, currentTransformStage() ?? createTransformStage());
      return Array.isArray(value) ? value.slice() : value;
    },

    validate() {
      ensure();
      if (!validationCache || validationCache.revision !== revision) validationCache = { revision, diagnostics: evaluateValidations() };
      return validationCache.diagnostics.map(cloneDiagnostic);
    },

    text(template) { ensure(); return interpolate(template, evaluationEnv, currentTransformStage() ?? createTransformStage()); },

    reset(node) {
      ensure();
      const canonical = core.nodeIndex.get(node.id);
      if (!canonical) return;
      const ids = new Set([...walkLocalNodes([canonical])].map(n => n.id));
      const next: Record<string, LocalValue> = { ...state };
      for (const [key, binding] of Object.entries(core.document.bindings)) {
        if (!(core.controls.get(key) ?? []).some(n => ids.has(n.id))) continue;
        const budget = localValueBudgetIssue(binding.initial);
        if (budget) throw new LocalExpressionError('expression-budget', `Parameter "${key}": ${diagnosticEnglish(budget)}`, 0);
        next[key] = cloneValue(binding.initial);
      }
      for (const id of ids) tokens.set(id, (tokens.get(id) ?? 0) + 1);
      resetRevision += 1;
      commit(next);
    },

    resetToken(node) { ensure(); const canonical = core.nodeIndex.get(node.id); return canonical ? (tokens.get(canonical.id) ?? 0) : 0; },
    subscribe(listener) { ensure(); listeners.add(listener); return () => { listeners.delete(listener); }; },

    dispose() {
      if (disposed) return;
      disposed = true;
      networkSession.dispose();
      for (const release of mappedExternals.values()) release();
      if (ownsServices) { retireComponentState(services.state); services.scheduler.dispose(); }
      else services.state.flush();
      for (const c of [mappedExternals, submissionFields, listeners, expressions, metadataExpressions,
        core.computationExpressions, core.constErrors, core.cycleErrors, tokens]) c.clear();
      core.validationRules.length = 0;
    },
  };

  runtimeControllers.set(runtime, {
    update,
    getNode: id => core.nodeIndex.get(id),
    restore: values => writeParameters(values, true),
    getResetRevision: () => resetRevision,
    bindNetworkExternals,
    notify() { if (!disposed) notify(); },
  });

  adoptChoices(prepareChoices(core, state));
  snapshot = undefined;
  bindNetworkExternals(networkSession);
  return runtime;
}
