import { readLocalConfig } from '../assemblies/default-config';
import { getLocalComponentRegistry } from '../assemblies/default-registry';
import { localComponentDigest } from '../sdk/manifest';
import type { LocalComponentDefinition } from '../sdk/types';
import { failed, localCase } from './cases';
import {
  LOCAL_COMPLIANCE_PROTOCOL,
  type LocalCapabilityEvidence,
  type LocalComplianceCapability,
  type LocalComplianceCaseResult,
  type LocalComplianceDiagnostic,
  type LocalComplianceParityMismatch,
  type LocalComplianceParityResult,
  type LocalComplianceReport,
  type LocalComplianceReportInput,
  type LocalComplianceStatus,
  type LocalComplianceSuiteResult,
  type LocalComplianceSummary,
} from './types';
import { componentRefOf, readEnumList, readErrorMessage, sameComplianceRecord } from './values';

const CAPABILITY_ORDER: readonly LocalComplianceCapability[] = ['interactive', 'static', 'ssr', 'offline'];
const CAPABILITY_SET = new Set<string>(CAPABILITY_ORDER);
const STATUS_SET = new Set<string>(['passed', 'failed', 'skipped', 'unsupported']);
const SUITE_SET = new Set<string>(['manifest', 'behavior', 'react', 'browser']);
const FALLBACK_STATUS_ORDER: readonly LocalComplianceStatus[] = ['failed', 'unsupported', 'skipped'];

const declaredCapabilities = (definition: LocalComponentDefinition): readonly LocalComplianceCapability[] =>
  Object.freeze(CAPABILITY_ORDER.filter((capability) => definition.capabilities[capability] === true));

function readSuites(value: unknown): readonly LocalComplianceSuiteResult[] {
  if (!Array.isArray(value)) throw new TypeError('report.suites must be an array.');
  if (value.length > 16) throw new TypeError('report.suites accepts at most 16 suites.');
  value.forEach((suite: Partial<LocalComplianceSuiteResult> | null, index) => {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) {
      throw new TypeError(`report.suites[${index}] must be a suite result.`);
    }
    if (suite.protocol !== LOCAL_COMPLIANCE_PROTOCOL) {
      throw new TypeError(`report.suites[${index}] has an unsupported protocol.`);
    }
    if (typeof suite.suite !== 'string' || !SUITE_SET.has(suite.suite)) {
      throw new TypeError(`report.suites[${index}] has an unknown suite name.`);
    }
    if (!Array.isArray(suite.cases) || suite.cases.length > 512) {
      throw new TypeError(`report.suites[${index}].cases must be an array.`);
    }
    for (const item of suite.cases) {
      if (!item || typeof item.id !== 'string' || typeof item.status !== 'string' || !STATUS_SET.has(item.status)) {
        throw new TypeError(`report.suites[${index}] contains an invalid case.`);
      }
    }
  });
  return value as readonly LocalComplianceSuiteResult[];
}

function mergeCases(suites: readonly LocalComplianceSuiteResult[]): LocalComplianceCaseResult[] {
  const merged: LocalComplianceCaseResult[] = [];
  const seen = new Set<string>();
  for (const suite of suites) {
    for (const item of suite.cases) {
      if (seen.has(item.id)) {
        merged.push(failed('report.duplicate-case', 'manifest',
          `Case id "${item.id}" appears more than once; evidence is ambiguous.`));
      } else {
        seen.add(item.id);
        merged.push(item);
      }
    }
  }
  return merged;
}

function capabilityEvidence(
  capability: LocalComplianceCapability,
  cases: readonly LocalComplianceCaseResult[],
): LocalCapabilityEvidence {
  const related = cases.filter((item) => item.capabilities?.includes(capability));
  const passedCases = related.filter((item) => item.status === 'passed');
  if (passedCases.length > 0) {
    return Object.freeze({ capability, status: 'passed' as const, cases: Object.freeze(passedCases.map((item) => item.id)) });
  }
  const status = FALLBACK_STATUS_ORDER.find((candidate) => related.some((item) => item.status === candidate)) ?? 'unsupported';
  const reason = related.length === 0
    ? `No compliance suite executed a case for "${capability}".`
    : `Declared capability "${capability}" has no passed evidence (${status}).`;
  return Object.freeze({ capability, status, cases: Object.freeze(related.map((item) => item.id)), reason });
}

function summarize(cases: readonly LocalComplianceCaseResult[]): LocalComplianceSummary {
  const counts = { passed: 0, failed: 0, skipped: 0, unsupported: 0 };
  for (const item of cases) {
    counts[item.status === 'passed' || item.status === 'failed' || item.status === 'skipped' ? item.status : 'unsupported'] += 1;
  }
  return Object.freeze(counts);
}

function collectDiagnostics(
  cases: readonly LocalComplianceCaseResult[],
  missingEvidence: readonly LocalCapabilityEvidence[],
): readonly LocalComplianceDiagnostic[] {
  const out: LocalComplianceDiagnostic[] = [];
  const seen = new Set<string>();
  const add = (diagnostic: LocalComplianceDiagnostic): void => {
    const key = `${diagnostic.code}\u0000${diagnostic.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(diagnostic);
    }
  };
  for (const item of cases) {
    if (item.status !== 'failed') continue;
    if (item.diagnostics.length === 0) add({ code: 'testing.case-failed', message: item.message ?? item.id });
    else item.diagnostics.forEach(add);
  }
  for (const evidence of missingEvidence) {
    if (evidence.status === 'passed') continue;
    add({
      code: 'testing.capability-evidence',
      message: evidence.reason ?? `No passed evidence for capability "${evidence.capability}".`,
    });
  }
  return Object.freeze(out);
}

/**
 * Aggregate suite results into one report.
 *
 * A declared capability is satisfied only by a passed case that names it.
 */
export function createLocalComplianceReport(input: LocalComplianceReportInput): LocalComplianceReport {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('createLocalComplianceReport requires an options object.');
  }
  const config = readLocalConfig(input.config);
  const registry = getLocalComponentRegistry(config);
  const isName = typeof input.component === 'string';
  const requested = isName ? input.component : input.component.id;
  const definition = isName
    ? registry.find((item) => item.name === input.component)
    : registry.find((item) => item.id === (input.component as { id: string }).id || item.name === (input.component as { name: string }).name);
  if (!definition) {
    return Object.freeze({
      protocol: LOCAL_COMPLIANCE_PROTOCOL,
      ok: false,
      complete: false,
      configKey: config.key,
      component: null,
      capabilities: Object.freeze([]),
      cases: Object.freeze([]),
      summary: Object.freeze({ passed: 0, failed: 0, skipped: 0, unsupported: 0 }),
      diagnostics: Object.freeze([{
        code: 'testing.component-missing',
        message: `Component "${requested}" is not installed in this configuration.`,
      }]),
    });
  }

  const validSuites: LocalComplianceSuiteResult[] = [];
  const mismatches: LocalComplianceCaseResult[] = [];
  const manifestDigest = localComponentDigest(definition);
  for (const [index, suite] of readSuites(input.suites).entries()) {
    const { component } = suite;
    const expectedKey = suite.suite === 'manifest' ? manifestDigest : config.key;
    if (!component || component.id !== definition.id || component.name !== definition.name
      || component.version !== definition.version || suite.configKey !== expectedKey) {
      mismatches.push(failed(`report.suite-contract.${index}`, 'manifest',
        'Suite evidence belongs to another component, version or configuration.',
        [{ code: 'testing.suite-contract', message: 'Run the suite with the same installed component and configuration.' }]));
    } else validSuites.push(suite);
  }
  const cases = [...mergeCases(validSuites), ...mismatches];
  const required = input.capabilities === undefined
    ? declaredCapabilities(definition)
    : readEnumList<LocalComplianceCapability>(input.capabilities, 'report.capabilities', CAPABILITY_SET, 'capability');
  const requiredSet = new Set(required);
  const evidence = CAPABILITY_ORDER
    .filter((capability) => requiredSet.has(capability))
    .map((capability) => capabilityEvidence(capability, cases));
  const requireCapabilities = input.requireCapabilities !== false;
  const missing = requireCapabilities ? evidence.filter((item) => item.status !== 'passed') : [];
  const hasFailedCase = cases.some((item) => item.status === 'failed');

  return Object.freeze({
    protocol: LOCAL_COMPLIANCE_PROTOCOL,
    ok: !hasFailedCase && missing.length === 0,
    complete: !hasFailedCase && requireCapabilities && declaredCapabilities(definition).every((capability) =>
      requiredSet.has(capability) && evidence.some((item) => item.capability === capability && item.status === 'passed')),
    configKey: config.key,
    component: componentRefOf(definition),
    capabilities: Object.freeze(evidence),
    cases: Object.freeze(cases),
    summary: summarize(cases),
    diagnostics: collectDiagnostics(cases, missing),
  });
}

/** Compare two suite results case by case. */
export function compareLocalComplianceParity(
  left: LocalComplianceSuiteResult,
  right: LocalComplianceSuiteResult,
): LocalComplianceParityResult {
  const leftCases = new Map(left.cases.map((item) => [item.id, item]));
  const rightCases = new Map(right.cases.map((item) => [item.id, item]));
  const mismatches: LocalComplianceParityMismatch[] = [];
  for (const id of [...new Set([...leftCases.keys(), ...rightCases.keys()])].sort()) {
    const a = leftCases.get(id);
    const b = rightCases.get(id);
    let message: string | undefined;
    if (!a || !b) message = `Case "${id}" exists only in the ${a ? 'left' : 'right'} result.`;
    else if (a.status !== b.status) message = `Status differs: ${a.status} vs ${b.status}.`;
    else {
      const leftCaps = [...(a.capabilities ?? [])].sort().join(',');
      const rightCaps = [...(b.capabilities ?? [])].sort().join(',');
      if (leftCaps !== rightCaps) message = `Capability evidence differs: [${leftCaps}] vs [${rightCaps}].`;
      else if (!sameComplianceRecord(a.observed ?? {}, b.observed ?? {})) message = 'Observed values differ.';
    }
    if (message !== undefined) mismatches.push(Object.freeze({ case: id, message }));
  }
  return Object.freeze({ ok: mismatches.length === 0, mismatches: Object.freeze(mismatches) });
}

/** Exposed for hosts that want one-line diagnostics without reading cases. */
export function describeLocalComplianceCase(item: LocalComplianceCaseResult): string {
  const message = item.message ?? item.diagnostics.map((diagnostic) => diagnostic.message).join(' ');
  return message ? `${item.id}: ${message}` : item.id;
}

/** Defensive helper used by adapters that catch asynchronous errors. */
export function localErrorCase(
  id: string,
  suite: LocalComplianceSuiteResult['suite'],
  error: unknown,
): LocalComplianceCaseResult {
  const message = readErrorMessage(error);
  return localCase({ id, suite, status: 'failed', message, diagnostics: [{ code: 'testing.suite-error', message }] });
}
