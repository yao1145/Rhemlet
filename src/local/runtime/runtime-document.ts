import { isTable, isRecord, snapshot } from '../evaluation/structured';
import {
  isCurrentSyntaxVersion, LOCAL_SYNTAX_VERSION, type Diagnostic, type LocalBinding, type LocalComputation,
  type LocalDocument, type LocalNode, type LocalValidation, type LocalValue, type LocalValueKind,
} from '../types';
import {
  compileExpression, createTransformStage, LocalExpressionError,
  localValueBudgetError, localValueBudgetIssue, type LocalExpression,
} from '../evaluation/expression/compile';
import type { DefinitionLookup } from './retention-core';
import type { KernelComponentSchema } from '../../contracts/component-kernel';
import { kernelDocumentMetadata, kernelValueRules, type KernelValueRule } from '../configuration/kernel-value-rules';
import { cloneValue, diagnosticFor, normalizeComputationError, parameterDiagnostic } from './runtime-values';
import { walkLocalNodes } from '../source/source-context';
import { diagnosticEnglish, localDiagnosticDetails, type LocalDiagnosticDetails } from '../configuration/diagnostics';
import { documentInputKinds, orderComputations } from '../evaluation/computations';
import { isLocalValidation, localLineStarts } from '../evaluation/validation';
import { componentContract, uniqueStateNode } from '../../runtime-services/component-identity';
import { normalizeStateKey } from '../../runtime-services/identity';

export const RUNTIME_EXPRESSION_CACHE_LIMIT = 200;

interface RuntimeValidationRule {
  rule: LocalValidation;
  expression: LocalExpression | null;
  error: LocalExpressionError | null;
}

/** Structural part of a runtime derived from one document. */
export interface RuntimeCore {
  document: LocalDocument;
  nodeIndex: Map<string, LocalNode>;
  controls: Map<string, LocalNode[]>;
  slotKeys: Map<string, Record<string, string>>;
  publicNames: readonly string[];
  publicSlotOwners: Map<string, Set<string>>;
  initial: Record<string, LocalValue>;
  valueRules: ReadonlyMap<string, readonly KernelValueRule[]>;
  legacyValueRules: boolean;
  bindingByNode: ReadonlyMap<string, string>;
  slotRelations: ReadonlyMap<string, readonly { lower: string; upper: string }[]>;
  computationMetadata: Record<string, LocalComputation>;
  computationNames: string[];
  computationOrder: string[];
  cyclicComputations: string[];
  computationExpressions: Map<string, LocalExpression>;
  constValues: Record<string, LocalValue>;
  inputKinds: Readonly<Record<string, LocalValueKind>>;
  constErrors: Map<string, LocalExpressionError>;
  cycleErrors: Map<string, LocalExpressionError>;
  validationRules: RuntimeValidationRule[];
  validationLineStarts: number[];
}

/** Position-free fingerprint of everything that constrains one binding. */
export function constraintDefinition(loaded: RuntimeCore, name: string): string | undefined {
  const binding = loaded.document.bindings[name];
  if (!binding) return undefined;
  const { nodeIds: _n, owner: _o, ...facts } = binding;
  const controls = (loaded.controls.get(name) ?? []).map(node => ({
    name: node.name ?? null,
    attrs: node.attrs ?? {},
    dynamic: Object.fromEntries(Object.entries(loaded.document.dynamicConstraints?.[node.id] ?? {})
      .map(([key, item]) => [key, item ? { source: item.source, numeric: item.numeric ?? null } : null])),
    rules: loaded.valueRules.get(node.id) ?? null,
  }));
  return JSON.stringify({ facts, legacy: loaded.legacyValueRules, controls });
}

export function getCachedExpression(source: string, cache: Map<string, LocalExpression>): LocalExpression {
  let compiled = cache.get(source);
  if (!compiled) {
    compiled = compileExpression(source);
    if (cache.size >= RUNTIME_EXPRESSION_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    cache.set(source, compiled);
  }
  return compiled;
}

export function compileMetadataExpression(
  source: string, cache: Map<string, LocalExpression>,
): { expression: LocalExpression; error: null } | { expression: null; error: LocalExpressionError } {
  try { return { expression: getCachedExpression(source, cache), error: null }; }
  catch (error) { return { expression: null, error: normalizeComputationError(error) }; }
}

export function loadRuntimeCore(document: LocalDocument, expressions: Map<string, LocalExpression>, lookup: DefinitionLookup): RuntimeCore {
  const nodeIndex = new Map<string, LocalNode>([...walkLocalNodes(document.nodes)].map(n => [n.id, n]));
  const slotKeys = new Map<string, Record<string, string>>(Object.entries(document.bindingSlots ?? {}).map(([id, s]) => [id, { ...s }]));
  const initial: Record<string, LocalValue> = {};
  const controls = new Map<string, LocalNode[]>();
  const bindingByNode = new Map<string, string>();
  const publicNames: string[] = [];

  for (const [key, binding] of Object.entries(document.bindings)) {
    const isPrivate = key.startsWith('@');
    if (!isPrivate) publicNames.push(key);
    const budget = localValueBudgetIssue(binding.initial);
    if (budget) throw new LocalExpressionError('expression-budget', `Parameter "${key}": ${diagnosticEnglish(budget)}`, 0);
    initial[key] = cloneValue(binding.initial);
    const nodes: LocalNode[] = [];
    for (const id of binding.nodeIds) {
      const node = nodeIndex.get(id);
      if (node) nodes.push(node);
      if (!slotKeys.has(id)) {
        const cur = bindingByNode.get(id);
        if (cur === undefined || (cur.startsWith('@') && !isPrivate)) bindingByNode.set(id, key);
      }
    }
    controls.set(key, nodes);
  }
  Object.freeze(publicNames.sort());

  const metadata = kernelDocumentMetadata(document);
  const valueRules = new Map<string, readonly KernelValueRule[]>(Object.entries(metadata?.valueRules ?? {}));
  const legacyValueRules = metadata === undefined;
  if (legacyValueRules) {
    for (const nodes of controls.values()) {
      for (const node of nodes) {
        const def = node.name && lookup(node.name);
        if (def) valueRules.set(node.id, kernelValueRules(def as unknown as KernelComponentSchema));
      }
    }
  }

  const slotRelations = new Map<string, { lower: string; upper: string }[]>();
  if (metadata) {
    for (const { nodeId, lower, upper } of metadata.slotRelations) {
      const slots = slotKeys.get(nodeId);
      if (!slots?.[lower] || !slots?.[upper]) continue;
      let list = slotRelations.get(nodeId);
      if (!list) slotRelations.set(nodeId, list = []);
      list.push({ lower: slots[lower], upper: slots[upper] });
    }
  } else {
    for (const [id, s] of slotKeys) if (s.start && s.end) slotRelations.set(id, [{ lower: s.start, upper: s.end }]);
  }

  const publicSlotOwners = new Map<string, Set<string>>();
  for (const [id, slots] of slotKeys) {
    for (const key of Object.values(slots)) {
      if (key.startsWith('@')) continue;
      let owners = publicSlotOwners.get(key);
      if (!owners) publicSlotOwners.set(key, owners = new Set());
      owners.add(id);
    }
  }

  const computationMetadata = (document.computations ?? {}) as Record<string, LocalComputation>;
  const computationNames = Object.keys(computationMetadata);
  const computationExpressions = new Map<string, LocalExpression>();
  for (const [name, meta] of Object.entries(computationMetadata)) {
    if (meta.kind === 'const' && Object.hasOwn(meta, 'value')) continue;
    const compiled = compileMetadataExpression(meta.source, expressions);
    if (compiled.expression) computationExpressions.set(name, compiled.expression);
  }
  const { order: computationOrder, cyclic: cyclicComputations } = orderComputations(computationMetadata);
  const constStage = createTransformStage();
  const constValues: Record<string, LocalValue> = {};
  const constErrors = new Map<string, LocalExpressionError>();
  for (const name of computationOrder) {
    const meta = computationMetadata[name];
    if (meta?.kind !== 'const') continue;
    const hasStatic = Object.hasOwn(meta, 'value');
    const compiled = hasStatic ? undefined : computationExpressions.get(name);
    if (!hasStatic && !compiled) {
      constErrors.set(name, new LocalExpressionError('expression-eval', `Constant "${name}" cannot be evaluated.`, 0));
      continue;
    }
    try {
      const value = hasStatic ? meta.value as LocalValue : compiled!.evaluate({ ...constValues }, constStage);
      const budget = localValueBudgetError(value);
      if (budget) constErrors.set(name, new LocalExpressionError('expression-budget', `Constant "${name}": ${budget}`, 0));
      else constValues[name] = hasStatic && (isTable(value) || isRecord(value)) ? snapshot(value) : cloneValue(value);
    } catch (error) { constErrors.set(name, normalizeComputationError(error)); }
  }
  const cycleErrors = new Map(cyclicComputations.map(name => [
    name, new LocalExpressionError('expression-cycle', `Computation "${name}" is part of a dependency cycle.`, 0),
  ]));

  const validationRules: RuntimeValidationRule[] = (Array.isArray(document.validations) ? document.validations : [])
    .filter(isLocalValidation)
    .map(rule => ({ rule, ...compileMetadataExpression(rule.expression, expressions) }));
  const validationLineStarts = validationRules.length
    ? localLineStarts(typeof document.source === 'string' ? document.source : '')
    : [];

  return {
    document, nodeIndex, controls, slotKeys, publicNames, publicSlotOwners, initial,
    valueRules, legacyValueRules, slotRelations, bindingByNode,
    computationMetadata, computationNames, computationOrder, cyclicComputations,
    computationExpressions, constValues, inputKinds: documentInputKinds(document), constErrors, cycleErrors,
    validationRules, validationLineStarts,
  };
}

export function runtimeDocumentProblem(document: LocalDocument | null | undefined): string | null {
  if (!document || document.syntax !== 'local') return 'createLocalRuntime requires a local interaction document.';
  if ((document.syntaxVersion !== undefined && !isCurrentSyntaxVersion(document.syntaxVersion))
    || (document.versionDeclaration && !isCurrentSyntaxVersion(document.versionDeclaration.version))) {
    return `createLocalRuntime requires ${LOCAL_SYNTAX_VERSION}; migrate the source before constructing a runtime.`;
  }
  return null;
}

const runtimeValueDiagnostic = (core: RuntimeCore, node: LocalNode | undefined, detail: LocalDiagnosticDetails): Diagnostic =>
  node ? diagnosticFor(core.document, node, 'local.runtime.value', detail)
    : parameterDiagnostic('local.runtime.value', diagnosticEnglish(detail));

export function valueDiagnosticFor(core: RuntimeCore, binding: LocalBinding, detail: LocalDiagnosticDetails): Diagnostic {
  const node = (core.controls.get(binding.name) ?? [])[0]
    ?? (binding.owner ? core.nodeIndex.get(binding.owner) : undefined)
    ?? (binding.nodeIds[0] ? core.nodeIndex.get(binding.nodeIds[0]) : undefined);
  return runtimeValueDiagnostic(core, node, detail);
}

/** Reject a range whose lower slot would cross its upper slot before any commit. */
export const slotRelationError = (core: RuntimeCore, nodeId: string, next: Record<string, LocalValue>): boolean =>
  Boolean(core.slotRelations.get(nodeId)?.some(({ lower, upper }) =>
    typeof next[lower] === 'number' && typeof next[upper] === 'number' && (next[lower] as number) > (next[upper] as number)));

export const rangeOrderDiagnostic = (core: RuntimeCore, nodeId: string): Diagnostic =>
  runtimeValueDiagnostic(core, core.nodeIndex.get(nodeId), localDiagnosticDetails('local.runtime.value.range-order'));

export function componentStateScope(core: RuntimeCore, nodeId: string): string | undefined {
  const node = core.nodeIndex.get(nodeId);
  return node && JSON.stringify([node.type, node.name, normalizeStateKey(node.attrs?.['state-key']),
    componentContract(core.document, node.name)]);
}

/** Reset epochs are live UI state, not persisted data. Drop removed instances. */
export function migrateResetTokens(tokens: Map<string, number>, previous: RuntimeCore, next: RuntimeCore): Map<string, number> {
  if (!tokens.size) return tokens;
  const retained = new Map<string, number>();
  for (const [id, epoch] of tokens) {
    const before = previous.nodeIndex.get(id);
    if (!before) continue;
    const key = normalizeStateKey(before.attrs?.['state-key']);
    let after = next.nodeIndex.get(id);
    if (key !== normalizeStateKey(after?.attrs?.['state-key'])) {
      if (!key || uniqueStateNode(previous.document, key) !== before) continue;
      after = uniqueStateNode(next.document, key);
    }
    if (after && after.name === before.name && after.type === before.type
      && componentContract(previous.document, before.name) === componentContract(next.document, after.name)) {
      retained.set(after.id, epoch);
    }
  }
  return retained;
}
