import type { Diagnostic, LocalBinding, LocalDocument, LocalNode, LocalValue, LocalValueKind } from '../types';
import { countLocalCodePoints } from '../source/source-context';
import { diagnosticEnglish, localDiagnosticDetails, type LocalDiagnosticDetails } from '../configuration/diagnostics';
import { isKernelDate } from '../../contracts/component-kernel';
import type { KernelValueRule } from '../configuration/kernel-value-rules';
import { isLocalEmail, MAX_LOCAL_EMAIL_LENGTH } from '../../contracts/limits';
import { LocalExpressionError, localValueBudgetIssue } from '../evaluation/expression/compile';

type ValidationResult = { ok: true; value: LocalValue; detail?: undefined } | { ok: false; detail: LocalDiagnosticDetails };
type ExternalCheck =
  | { ok: true; value: LocalValue }
  | { ok: false; key: string; params?: Record<string, string | number | boolean | null> };
export type DynamicRead = { present: false } | { present: true; ok: true; value: LocalValue } | { present: true; ok: false };
type DynamicReader = (node: LocalNode, attribute: 'min' | 'max' | 'required') => DynamicRead;
interface StringDynamic { min?: string; max?: string; required?: boolean; }

const EPSILON = 1e-9;
const invalid = (key: string, params?: Record<string, unknown>): ValidationResult => ({ ok: false, detail: localDiagnosticDetails(key, params) });
const budgetInvalid = (name: string, budget: LocalDiagnosticDetails): ValidationResult =>
  invalid('local.runtime.value.budget', { name, detail: diagnosticEnglish(budget), detailKey: budget.key, ...budget.params });
const attr = (node: LocalNode, name?: string): string | undefined => (name === undefined ? undefined : node.attrs?.[name]);
const staticNumber = (node: LocalNode, name?: string): number | undefined => {
  const raw = attr(node, name);
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(value) ? value : undefined;
};
const isValidArrayMember = (entry: unknown, numeric: boolean): boolean =>
  numeric ? typeof entry === 'number' && Number.isFinite(entry) : typeof entry === 'string';

export const cloneValue = (value: LocalValue): LocalValue => (Array.isArray(value) ? value.slice() : value);
export const compareNames = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
export const freezeArray = (value: LocalValue): LocalValue =>
  Array.isArray(value) && !Object.isFrozen(value) ? Object.freeze([...value]) as unknown as LocalValue : value;
export const valuesEqual = (a: LocalValue | undefined, b: LocalValue | undefined): boolean =>
  Array.isArray(a) || Array.isArray(b)
    ? Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((entry, i) => entry === b[i])
    : a === b;

function validateStringRules(node: LocalNode, name: string, value: string, rules: readonly KernelValueRule[], readDynamic: DynamicReader): ValidationResult {
  const dynamic: StringDynamic = {};
  for (const rule of rules) {
    if (rule.kind === 'date') {
      for (const attribute of ['min', 'max'] as const) {
        if (rule[attribute] === undefined) continue;
        const read = readDynamic(node, attribute);
        if (!read.present) continue;
        if (!read.ok || typeof read.value !== 'string' || !isKernelDate(read.value)) return invalid('local.runtime.value.constraint-date', { name, attribute });
        dynamic[attribute] = read.value;
      }
      const min = dynamic.min ?? attr(node, rule.min);
      const max = dynamic.max ?? attr(node, rule.max);
      if (min && max && isKernelDate(min) && isKernelDate(max) && min > max) return invalid('local.runtime.value.constraint-range', { name });
    }
    if ((rule.kind === 'date' || rule.kind === 'required') && rule.required !== undefined) {
      const read = readDynamic(node, 'required');
      if (read.present) {
        if (!read.ok || typeof read.value !== 'boolean') return invalid('local.runtime.value.constraint', { name, attribute: 'required' });
        dynamic.required = read.value;
      }
    }
  }
  for (const rule of rules) {
    if (rule.kind === 'date') {
      if (!isKernelDate(value)) return invalid('local.runtime.value.date-invalid');
      if (value === '' && (dynamic.required ?? (rule.required !== undefined && attr(node, rule.required) === 'true'))) {
        return invalid('local.runtime.value.date-required');
      }
      const min = dynamic.min ?? attr(node, rule.min);
      const max = dynamic.max ?? attr(node, rule.max);
      if (value !== '' && min && value < min) return invalid('local.runtime.value.date-earlier', { min });
      if (value !== '' && max && value > max) return invalid('local.runtime.value.date-later', { max });
    } else if (rule.kind === 'required') {
      if (value === '' && (dynamic.required ?? attr(node, rule.required) === 'true')) return invalid('local.runtime.value.field-required');
    } else if (rule.kind === 'length') {
      const length = countLocalCodePoints(value);
      const min = staticNumber(node, rule.min);
      const max = staticNumber(node, rule.max);
      if (min !== undefined && min > 0 && value !== '' && length < min) return invalid('local.runtime.value.min-length', { min });
      if (max !== undefined && length > max) return invalid('local.runtime.value.max-length', { max });
    } else if (rule.kind === 'email' && (attr(node, rule.type) ?? 'text') === rule.value && value !== '') {
      if (value.length > MAX_LOCAL_EMAIL_LENGTH) return invalid('local.runtime.value.email-length', { limit: MAX_LOCAL_EMAIL_LENGTH });
      if (!isLocalEmail(value)) return invalid('local.runtime.value.email-invalid');
    }
  }
  return { ok: true, value };
}

function readDynamicNumber(readDynamic: DynamicReader, node: LocalNode, attribute: 'min' | 'max'): { ok: true; value?: number } | { ok: false } {
  const read = readDynamic(node, attribute);
  if (!read.present) return { ok: true };
  return read.ok && typeof read.value === 'number' && Number.isFinite(read.value) ? { ok: true, value: read.value } : { ok: false };
}

export function validateValue(
  binding: LocalBinding, nodes: LocalNode[], value: LocalValue, readDynamic: DynamicReader,
  valueRules?: ReadonlyMap<string, readonly KernelValueRule[]>,
): ValidationResult {
  const { name } = binding;
  switch (binding.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return invalid('local.runtime.value.finite-number', { name });
      const step = binding.step ?? 1;
      let base = binding.min ?? 0;
      for (const node of nodes) {
        const min = readDynamicNumber(readDynamic, node, 'min');
        if (!min.ok) return invalid('local.runtime.value.constraint', { name, attribute: 'min' });
        if (min.value !== undefined) {
          base = min.value;
          if (value < min.value) return invalid('local.runtime.value.min', { name, min: min.value });
        }
        const max = readDynamicNumber(readDynamic, node, 'max');
        if (!max.ok) return invalid('local.runtime.value.constraint', { name, attribute: 'max' });
        if (max.value !== undefined && value > max.value) return invalid('local.runtime.value.max', { name, max: max.value });
        if (min.value !== undefined && max.value !== undefined && min.value > max.value) return invalid('local.runtime.value.constraint-range', { name });
      }
      if (binding.min !== undefined && value < binding.min) return invalid('local.runtime.value.min', { name, min: binding.min });
      if (binding.max !== undefined && value > binding.max) return invalid('local.runtime.value.max', { name, max: binding.max });
      return step > 0 && !onStep(value, base, step) ? invalid('local.runtime.value.step', { name, step, base }) : { ok: true, value };
    }
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : invalid('local.runtime.value.boolean', { name });
    case 'string': {
      if (typeof value !== 'string') return invalid('local.runtime.value.string', { name });
      const budget = localValueBudgetIssue(value);
      if (budget) return budgetInvalid(name, budget);
      for (const node of nodes) {
        const rules = valueRules?.get(node.id);
        if (!rules?.length) continue;
        const result = validateStringRules(node, name, value, rules, readDynamic);
        if (!result.ok) return result;
      }
      return binding.options?.length && !binding.options.includes(value)
        ? invalid('local.runtime.value.option', { value, options: binding.options.join(', ') })
        : { ok: true, value };
    }
    case 'array':
    case 'number-array': {
      const numeric = binding.type === 'number-array';
      if (!Array.isArray(value)) return invalid(numeric ? 'local.runtime.value.number-array' : 'local.runtime.value.array', { name });
      const budget = localValueBudgetIssue(value);
      if (budget) return budgetInvalid(name, budget);
      if (!value.every(entry => isValidArrayMember(entry, numeric))) {
        return invalid(numeric ? 'local.runtime.value.number-array-members' : 'local.runtime.value.array-members', { name });
      }
      let out: string[] | number[];
      if (numeric || binding.family === 'collection') {
        out = value.slice() as string[] | number[];
      } else {
        const chosen = new Set<string>();
        for (const entry of value as string[]) {
          if (binding.options && !binding.options.includes(entry)) return invalid('local.runtime.value.checklist-option', { value: entry });
          chosen.add(entry);
        }
        out = binding.options ? binding.options.filter(id => chosen.has(id)) : [...chosen];
      }
      return binding.maxItems !== undefined && out.length > binding.maxItems
        ? invalid('local.runtime.value.max-items', { name, max: binding.maxItems })
        : { ok: true, value: out };
    }
    case 'null':
      return value === null ? { ok: true, value } : invalid('local.runtime.value.null', { name });
  }
  return invalid('local.runtime.value.unsupported-type', { name });
}

export const normalizeComputationError = (error: unknown): LocalExpressionError =>
  error instanceof LocalExpressionError
    ? error
    : new LocalExpressionError('expression-eval', error instanceof Error ? error.message : String(error), 0);

/** Validate one host external value against its declared type and budgets. */
export function validateExternalValue(kind: LocalValueKind, value: LocalValue): ExternalCheck {
  const fail = (expected: string): ExternalCheck => ({ ok: false, key: 'local.runtime.external-value', params: { kind: expected } });
  const checkBudget = (v: string | string[] | number[]): ExternalCheck => {
    const budget = localValueBudgetIssue(v);
    return budget
      ? { ok: false, key: 'local.runtime.external-budget', params: { detailKey: budget.key, ...(budget.params ?? {}) } }
      : { ok: true, value: Array.isArray(v) ? v.slice() as string[] | number[] : v };
  };
  if (kind === 'string') return typeof value === 'string' ? checkBudget(value) : fail('string');
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value) ? { ok: true, value } : fail('number');
  if (kind === 'boolean') return typeof value === 'boolean' ? { ok: true, value } : fail('boolean');
  if (kind === 'array' || kind === 'number-array') {
    const numeric = kind === 'number-array';
    return Array.isArray(value) && value.every(entry => isValidArrayMember(entry, numeric))
      ? checkBudget(value as string[] | number[])
      : fail(numeric ? 'number-array' : 'string-array');
  }
  return fail(String(kind));
}

export function onStep(value: number, base: number, step: number): boolean {
  const quotient = (value - base) / step;
  return Math.abs(quotient - Math.round(quotient)) <= EPSILON * Math.max(1, Math.abs(quotient));
}

const runtimeDiagnosticBase = (code: string, message: string, detail?: LocalDiagnosticDetails) => ({
  code, message, severity: 'error' as const, phase: 'runtime' as const, recoverable: true,
  ...(detail ? { messageKey: detail.key, ...(detail.params ? { params: detail.params } : {}) } : {}),
});

export function diagnosticFor(document: LocalDocument, node: LocalNode, code: string, detail: LocalDiagnosticDetails): Diagnostic {
  const start = Math.max(0, Math.min(document.source.length, node.range.start));
  const prefix = document.source.slice(0, start).split('\n');
  return {
    ...runtimeDiagnosticBase(code, diagnosticEnglish(detail), detail),
    range: { start, end: Math.max(start + 1, Math.min(document.source.length, node.range.end)) },
    line: prefix.length,
    column: (prefix.at(-1) ?? '').length + 1,
  };
}

export const parameterDiagnostic = (code: string, message: string, detail?: LocalDiagnosticDetails): Diagnostic => ({
  ...runtimeDiagnosticBase(code, message, detail),
  range: { start: 0, end: 0 },
  line: 1,
  column: 1,
});
