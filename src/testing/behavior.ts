import { compileLocal } from '../local/compilation/compiler';
import { createLocalRuntime } from '../local/runtime/runtime';
import type { LocalNode, LocalRuntime, LocalValue } from '../local/types';
import { readLocalConfig } from '../assemblies/default-config';
import { getLocalComponentRegistry } from '../assemblies/default-registry';
import type { LocalComponentDefinition, LocalConfig } from '../sdk/types';
import { failed, passed, skipped } from './cases';
import {
  LOCAL_BEHAVIOR_SPEC_PROTOCOL,
  MAX_LOCAL_COMPLIANCE_SLOTS,
  MAX_LOCAL_COMPLIANCE_SOURCE_LENGTH,
  MAX_LOCAL_COMPLIANCE_STRING_LENGTH,
  MAX_LOCAL_COMPLIANCE_WRITES,
  type LocalBehaviorSpec,
  type LocalBehaviorWriteSpec,
  type LocalComplianceCaseResult,
  type LocalComplianceSuiteResult,
  type LocalComplianceValue,
} from './types';
import {
  COMPONENT_NAME, PUBLIC_NAME, checkKeys, componentRefOf, findComponentNodes, readBoolean,
  readCaseId, readComplianceValue, readComplianceValueRecord, readErrorMessage,
  readNonEmptyString, readString, requireRecord, sameComplianceRecord, sameComplianceValue, suiteResult,
} from './values';

const SPEC_KEYS = new Set(['protocol', 'component', 'source', 'binding', 'writes', 'reset']);
const WRITE_KEYS = new Set(['id', 'slot', 'value', 'values', 'accepted', 'expect']);

function readWrite(value: unknown, index: number, seen: Set<string>): LocalBehaviorWriteSpec {
  const path = `spec.writes[${index}]`;
  const record = requireRecord(value, path);
  checkKeys(record, WRITE_KEYS, path);
  const id = readCaseId(record.id, `${path}.id`, seen, `write.${index}`);
  const accepted = readBoolean(record.accepted, `${path}.accepted`);
  const hasValue = record.value !== undefined;
  const hasValues = record.values !== undefined;
  if (hasValue === hasValues) throw new TypeError(`${path} must declare exactly one of "value" or "values".`);
  let slot: string | undefined;
  if (record.slot !== undefined) {
    if (hasValues) throw new TypeError(`${path}.slot cannot be combined with "values".`);
    slot = readString(record.slot, `${path}.slot`, 128);
    if (!PUBLIC_NAME.test(slot)) throw new TypeError(`${path}.slot is not a declared slot name.`);
  }
  return Object.freeze({
    id, accepted,
    ...(slot === undefined ? {} : { slot }),
    ...(hasValue ? { value: readComplianceValue(record.value, `${path}.value`) } : {}),
    ...(hasValues ? { values: readComplianceValueRecord(record.values, `${path}.values`, MAX_LOCAL_COMPLIANCE_SLOTS) } : {}),
    ...(record.expect === undefined ? {} : { expect: readComplianceValueRecord(record.expect, `${path}.expect`, MAX_LOCAL_COMPLIANCE_SLOTS) }),
  });
}

/** Validate a behavior spec before any document is compiled. */
export function readLocalBehaviorSpec(value: unknown): LocalBehaviorSpec {
  const record = requireRecord(value, 'spec');
  checkKeys(record, SPEC_KEYS, 'spec');
  if (record.protocol !== LOCAL_BEHAVIOR_SPEC_PROTOCOL) throw new TypeError(`spec.protocol must be "${LOCAL_BEHAVIOR_SPEC_PROTOCOL}".`);
  const component = readString(record.component, 'spec.component', 128);
  if (!COMPONENT_NAME.test(component)) throw new TypeError('spec.component must be a lowercase kebab-case tag name.');
  const source = readNonEmptyString(record.source, 'spec.source', MAX_LOCAL_COMPLIANCE_SOURCE_LENGTH);
  let binding: string | undefined;
  if (record.binding !== undefined) {
    binding = readString(record.binding, 'spec.binding', 128);
    if (!PUBLIC_NAME.test(binding)) throw new TypeError('spec.binding must be a public parameter name.');
  }
  let writes: readonly LocalBehaviorWriteSpec[] | undefined;
  if (record.writes !== undefined) {
    if (!Array.isArray(record.writes)) throw new TypeError('spec.writes must be an array.');
    if (record.writes.length > MAX_LOCAL_COMPLIANCE_WRITES) throw new TypeError(`spec.writes accepts at most ${MAX_LOCAL_COMPLIANCE_WRITES} entries.`);
    const seen = new Set<string>();
    writes = Object.freeze(record.writes.map((item, index) => readWrite(item, index, seen)));
  }
  return Object.freeze({
    protocol: LOCAL_BEHAVIOR_SPEC_PROTOCOL, component, source,
    ...(binding === undefined ? {} : { binding }),
    ...(writes === undefined ? {} : { writes }),
    ...(record.reset === undefined ? {} : { reset: readBoolean(record.reset, 'spec.reset') }),
  });
}

interface SlotBinding { readonly slot: string; readonly parameter: string; readonly node: LocalNode; readonly public: boolean }

const toKernel = (value: LocalComplianceValue): LocalValue => (Array.isArray(value) ? value.slice() : value) as LocalValue;
const toObserved = (value: LocalValue | undefined): LocalComplianceValue =>
  (Array.isArray(value) ? Object.freeze(value.slice()) : value ?? null) as LocalComplianceValue;
const readSlot = (runtime: LocalRuntime, slot: SlotBinding): LocalValue | undefined =>
  slot.public ? runtime.getParameter(slot.parameter) : runtime.get(slot.node, slot.slot === 'value' ? undefined : slot.slot);
const readParameters = (runtime: LocalRuntime, slots: readonly SlotBinding[]): Record<string, LocalComplianceValue> =>
  Object.fromEntries(slots.map((slot) => [slot.parameter, toObserved(readSlot(runtime, slot))]));
const observedOf = (values: Readonly<Record<string, LocalComplianceValue>>): Record<string, LocalComplianceValue> =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [`value.${k}`, v]));

function collectSlots(definition: LocalComponentDefinition, node: LocalNode): SlotBinding[] {
  const slots: SlotBinding[] = [];
  for (const [slot, binding] of Object.entries(definition.bindings ?? {})) {
    if (binding.requiresAttributes?.some((attr) => !Object.hasOwn(node.attrs ?? {}, attr))) continue;
    const param = node.attrs?.[binding.bind];
    const named = typeof param === 'string' && param !== '';
    slots.push({ slot, parameter: named ? param : slot, public: named, node });
  }
  return slots;
}

function runWrite(runtime: LocalRuntime, node: LocalNode, write: LocalBehaviorWriteSpec, index: number, slotIndex: Map<string, SlotBinding>): LocalComplianceCaseResult[] {
  const id = write.id ?? `write.${index}`;
  const slots = [...slotIndex.values()];
  const beforeRevision = runtime.snapshot().revision;
  const beforeValues = readParameters(runtime, slots);
  const diagnostics: { code: string; message: string }[] = [];
  const mutableArrays: { parameter: string; value: (string | number)[] }[] = [];
  let result: readonly { code: string; message: string }[] = [];

  try {
    const entries = write.values !== undefined ? Object.entries(write.values) : [[write.slot ?? 'value', write.value ?? null] as const];
    const kernelValues: Record<string, LocalValue> = {};
    for (const [slot, value] of entries) {
      const target = slotIndex.get(slot);
      if (!target) { diagnostics.push({ code: 'testing.spec', message: `Spec writes unknown slot "${slot}".` }); continue; }
      const kernel = toKernel(value);
      if (Array.isArray(kernel)) mutableArrays.push({ parameter: target.parameter, value: kernel as (string | number)[] });
      kernelValues[slot] = kernel;
    }
    if (diagnostics.length > 0) result = diagnostics;
    else if (write.values !== undefined) result = runtime.setMany(node, kernelValues);
    else result = runtime.set(node, kernelValues[write.slot ?? 'value'], (write.slot ?? 'value') === 'value' ? undefined : write.slot);
  } catch (error) {
    result = [{ code: 'testing.behavior', message: readErrorMessage(error) }];
  }

  const actualAccepted = result.length === 0;
  const afterRevision = runtime.snapshot().revision;
  const afterValues = readParameters(runtime, slots);
  const changed = !sameComplianceRecord(beforeValues, afterValues);
  const issues: string[] = [];

  if (actualAccepted !== write.accepted) {
    issues.push(`Expected the write to be ${write.accepted ? 'accepted' : 'rejected'}, but it was ${actualAccepted ? 'accepted' : 'rejected'}.`);
  }
  if (actualAccepted && changed && afterRevision <= beforeRevision) issues.push('An accepted change did not advance the runtime revision.');
  if (actualAccepted && !changed && afterRevision !== beforeRevision) issues.push('A no-op accepted write advanced the runtime revision.');
  for (const [param, expected] of Object.entries(write.expect ?? {})) {
    if (actualAccepted && !sameComplianceValue(afterValues[param], expected)) {
      issues.push(`Parameter "${param}" is ${JSON.stringify(afterValues[param])}, expected ${JSON.stringify(expected)}.`);
    } else if (!actualAccepted && !sameComplianceValue(beforeValues[param], expected) && !sameComplianceValue(afterValues[param], expected)) {
      issues.push(`Parameter "${param}" did not retain the expected value ${JSON.stringify(expected)}.`);
    }
  }

  const cases: LocalComplianceCaseResult[] = [
    issues.length === 0
      ? passed(`behavior.write.${id}`, 'behavior', { observed: { accepted: actualAccepted, changed, revision: afterRevision, ...observedOf(afterValues) } })
      : failed(`behavior.write.${id}`, 'behavior', issues.join(' '), result),
  ];

  if (!actualAccepted) {
    const rollbackIssues: string[] = [];
    if (afterRevision !== beforeRevision) rollbackIssues.push(`Revision changed from ${beforeRevision} to ${afterRevision}.`);
    if (!sameComplianceRecord(beforeValues, afterValues)) rollbackIssues.push('A rejected write changed public parameters.');
    cases.push(rollbackIssues.length === 0
      ? passed(`behavior.rollback.${id}`, 'behavior', { observed: { revision: afterRevision } })
      : failed(`behavior.rollback.${id}`, 'behavior', rollbackIssues.join(' ')));
  }

  if (actualAccepted && mutableArrays.length > 0) {
    const copyIssues: string[] = [];
    for (const mutable of mutableArrays) {
      if (mutable.value.length > 0) mutable.value[0] = typeof mutable.value[0] === 'number' ? 999_999 : '__mutated__';
      if (!sameComplianceValue(readParameters(runtime, slots)[mutable.parameter], afterValues[mutable.parameter])) {
        copyIssues.push(`Mutating the written array changed stored parameter "${mutable.parameter}".`);
      }
      const read = readSlot(runtime, slots.find((slot) => slot.parameter === mutable.parameter)!);
      if (Array.isArray(read) && read.length > 0) {
        (read as (string | number)[])[0] = typeof read[0] === 'number' ? -999_999 : '__read_mutated__';
        if (!sameComplianceValue(readParameters(runtime, slots)[mutable.parameter], afterValues[mutable.parameter])) {
          copyIssues.push(`Mutating a returned array changed stored parameter "${mutable.parameter}".`);
        }
      }
    }
    cases.push(copyIssues.length === 0 ? passed(`behavior.copy.${id}`, 'behavior') : failed(`behavior.copy.${id}`, 'behavior', copyIssues.join(' ')));
  }
  return cases;
}

/** Execute a component's public binding behavior. */
export function runLocalBehaviorCompliance(input: LocalBehaviorSpec | unknown, configInput: LocalConfig | unknown): LocalComplianceSuiteResult {
  const spec = readLocalBehaviorSpec(input);
  const config = readLocalConfig(configInput);
  const definition = getLocalComponentRegistry(config).find((item) => item.name === spec.component);
  const cases: LocalComplianceCaseResult[] = [];
  const finish = (component: ReturnType<typeof componentRefOf> | null) => suiteResult('behavior', config.key, component, cases);

  if (!definition) { cases.push(failed('behavior.component', 'behavior', `Component <${spec.component}> is not installed in this configuration.`)); return finish(null); }
  const ref = componentRefOf(definition);
  const compiled = compileLocal(spec.source, { config });
  if (!compiled.ok) {
    cases.push(failed('behavior.compile', 'behavior', 'The compliance source did not compile.', compiled.diagnostics), skipped('behavior.execute', 'behavior', 'Skipped because the source did not compile.'));
    return finish(ref);
  }
  cases.push(passed('behavior.compile', 'behavior'));

  const nodes = findComponentNodes(compiled.document.nodes, spec.component);
  if (nodes.length !== 1) { cases.push(failed('behavior.node', 'behavior', `Expected exactly one <${spec.component}> node, found ${nodes.length}.`)); return finish(ref); }
  const node = nodes[0];
  cases.push(passed('behavior.node', 'behavior'));

  const slots = collectSlots(definition, node);
  if (Object.keys(definition.bindings ?? {}).length === 0) {
    cases.push(skipped('behavior.bindings', 'behavior', 'The manifest declares no bindings.'));
    if ((spec.writes ?? []).length > 0) cases.push(failed('behavior.writes', 'behavior', 'Write cases were supplied for a component without bindings.'));
    cases.push(skipped('behavior.interactive', 'behavior', 'No bindings: interactive behavior must be executed by the browser suite.', ['interactive']));
    return finish(ref);
  }
  if (slots.length === 0) { cases.push(failed('behavior.bindings', 'behavior', 'The source does not bind any declared slot.')); return finish(ref); }
  if (spec.binding !== undefined && !slots.some((slot) => slot.parameter === spec.binding)) {
    cases.push(failed('behavior.parameter', 'behavior', `The source does not bind parameter "${spec.binding}".`));
    return finish(ref);
  }
  cases.push(passed('behavior.bindings', 'behavior', { observed: Object.fromEntries(slots.map((s) => [s.slot, s.parameter])) }));

  const slotIndex = new Map(slots.map((slot) => [slot.slot, slot]));
  const runtime = createLocalRuntime(compiled.document);
  try {
    const initial = readParameters(runtime, slots);
    cases.push(passed('behavior.initial', 'behavior', { observed: { revision: runtime.snapshot().revision, ...observedOf(initial) } }));

    const writes = spec.writes ?? [];
    if (writes.length === 0) cases.push(skipped('behavior.writes', 'behavior', 'No write cases were supplied.'));
    let acceptedChanges = 0;
    let rejectedWrites = 0;
    writes.forEach((write, index) => {
      const before = readParameters(runtime, slots);
      cases.push(...runWrite(runtime, node, write, index, slotIndex));
      if (write.accepted && !sameComplianceRecord(before, readParameters(runtime, slots))) acceptedChanges += 1;
      if (!write.accepted) rejectedWrites += 1;
    });

    const resetEnabled = spec.reset !== false;
    if (resetEnabled) {
      const tokenBefore = runtime.resetToken(node);
      const revBefore = runtime.snapshot().revision;
      runtime.reset(node);
      const tokenAfter = runtime.resetToken(node);
      const revAfter = runtime.snapshot().revision;
      const resetValues = readParameters(runtime, slots);
      const issues: string[] = [];
      if (!sameComplianceRecord(initial, resetValues)) issues.push('Reset did not restore the authored initial values.');
      if (!(tokenAfter > tokenBefore)) issues.push('Reset did not advance the reset token.');
      if (!(revAfter > revBefore)) issues.push('Reset did not advance the runtime revision.');
      cases.push(issues.length === 0
        ? passed('behavior.reset', 'behavior', { observed: { revision: revAfter, token: tokenAfter, ...observedOf(resetValues) } })
        : failed('behavior.reset', 'behavior', issues.join(' ')));
    } else {
      cases.push(skipped('behavior.reset', 'behavior', 'Reset checks were disabled by the spec.'));
    }

    cases.push(acceptedChanges > 0 && rejectedWrites > 0 && resetEnabled
      ? passed('behavior.interactive', 'behavior', { capabilities: ['interactive'] })
      : skipped('behavior.interactive', 'behavior', 'Interactive evidence requires at least one accepted change, one rejected write and an executed reset.', ['interactive']));
  } finally {
    runtime.dispose();
  }
  return finish(ref);
}

export const BEHAVIOR_LIMITS = Object.freeze({
  maxWrites: MAX_LOCAL_COMPLIANCE_WRITES,
  maxSlots: MAX_LOCAL_COMPLIANCE_SLOTS,
  maxStringLength: MAX_LOCAL_COMPLIANCE_STRING_LENGTH,
});
