import type { LocalNode } from '../local/types';
import type { LocalComponentDefinition } from '../sdk/types';
import {
  LOCAL_COMPLIANCE_PROTOCOL,
  MAX_LOCAL_COMPLIANCE_ARRAY_LENGTH,
  MAX_LOCAL_COMPLIANCE_STRING_LENGTH,
  type LocalComplianceCaseResult,
  type LocalComplianceComponentRef,
  type LocalComplianceSuite,
  type LocalComplianceSuiteResult,
  type LocalComplianceValue,
} from './types';

/**
 * Bounded value/spec helpers shared by every compliance suite. Invalid spec
 * data throws a TypeError with a path; it never degrades into a failed case.
 */

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const COMPONENT_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const PUBLIC_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new TypeError(`${path} must be a plain object.`);
  return value;
}

export function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (DANGEROUS_KEYS.has(key)) throw new TypeError(`${path} must not contain "${key}".`);
    if (!allowed.has(key)) throw new TypeError(`${path} has unknown field "${key}".`);
  }
}

export function readString(value: unknown, path: string, limit = MAX_LOCAL_COMPLIANCE_STRING_LENGTH): string {
  if (typeof value !== 'string') throw new TypeError(`${path} must be a string.`);
  if (value.length > limit) throw new TypeError(`${path} exceeds ${limit} characters.`);
  return value;
}

export function readNonEmptyString(value: unknown, path: string, limit = MAX_LOCAL_COMPLIANCE_STRING_LENGTH): string {
  const text = readString(value, path, limit);
  if (text.trim() === '') throw new TypeError(`${path} must not be empty.`);
  return text;
}

export function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${path} must be a boolean.`);
  return value;
}

export function readFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${path} must be a finite number.`);
  return value;
}

export function readInteger(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const numeric = readFiniteNumber(value, path);
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) {
    throw new TypeError(`${path} must be an integer between ${min} and ${max}.`);
  }
  return numeric;
}

/** Validate one public compliance value and return a defensive copy. */
export function readComplianceValue(value: unknown, path: string): LocalComplianceValue {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return readFiniteNumber(value, path);
  if (typeof value === 'string') return readString(value, path);
  if (Array.isArray(value)) {
    if (value.length > MAX_LOCAL_COMPLIANCE_ARRAY_LENGTH) {
      throw new TypeError(`${path} exceeds ${MAX_LOCAL_COMPLIANCE_ARRAY_LENGTH} entries.`);
    }
    if (value.every((item) => typeof item === 'string')) {
      return Object.freeze(value.map((item) => readString(item, path))) as readonly string[];
    }
    if (value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
      return Object.freeze(value.slice()) as readonly number[];
    }
    throw new TypeError(`${path} must be an array of strings or an array of finite numbers.`);
  }
  throw new TypeError(`${path} must be a scalar or a flat string/number array.`);
}

export function readComplianceValueRecord(
  value: unknown,
  path: string,
  maxEntries: number,
): Readonly<Record<string, LocalComplianceValue>> {
  const record = requireRecord(value, path);
  const keys = Object.keys(record);
  if (keys.length === 0) throw new TypeError(`${path} must not be empty.`);
  if (keys.length > maxEntries) throw new TypeError(`${path} accepts at most ${maxEntries} entries.`);
  const out: Record<string, LocalComplianceValue> = {};
  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) throw new TypeError(`${path} must not contain "${key}".`);
    if (!PUBLIC_NAME.test(key) || key.length > 128) throw new TypeError(`${path}.${key} is not a valid public name.`);
    out[key] = readComplianceValue(record[key], `${path}.${key}`);
  }
  return Object.freeze(out);
}

export function readStringList(value: unknown, path: string, maxEntries: number): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array of strings.`);
  if (value.length > maxEntries) throw new TypeError(`${path} accepts at most ${maxEntries} entries.`);
  return Object.freeze(value.map((item) => readString(item, path)));
}

export function readEnumList<T extends string>(
  value: unknown,
  path: string,
  allowed: ReadonlySet<string>,
  label: string,
): readonly T[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array.`);
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !allowed.has(entry)) throw new TypeError(`${path} contains an unknown ${label}.`);
    if (seen.has(entry)) throw new TypeError(`${path} repeats "${entry}".`);
    seen.add(entry);
    out.push(entry as T);
  }
  return Object.freeze(out);
}

export function sameComplianceValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => Object.is(item, right[index]));
  }
  return Object.is(left, right);
}

export function sameComplianceRecord(
  left: Readonly<Record<string, LocalComplianceValue>>,
  right: Readonly<Record<string, LocalComplianceValue>>,
): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && sameComplianceValue(left[key], right[key]));
}

/** Keep spec parity keys stable and reject duplicate case ids. */
export function readCaseId(value: unknown, path: string, seen: Set<string>, fallback: string): string {
  const id = value === undefined ? fallback : readString(value, path, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new TypeError(`${path} must use letters, digits, ".", "_" or "-".`);
  }
  if (seen.has(id)) throw new TypeError(`${path} duplicates case id "${id}".`);
  seen.add(id);
  return id;
}

export function readErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

export function componentRefOf(definition: LocalComponentDefinition): LocalComplianceComponentRef {
  return Object.freeze({ id: definition.id, name: definition.name, version: definition.version });
}

export function suiteResult(
  suite: LocalComplianceSuite,
  configKey: string,
  component: LocalComplianceComponentRef | null,
  cases: readonly LocalComplianceCaseResult[],
): LocalComplianceSuiteResult {
  return Object.freeze({
    protocol: LOCAL_COMPLIANCE_PROTOCOL,
    suite,
    configKey,
    component,
    cases: Object.freeze(cases),
  });
}

export function findComponentNodes(nodes: readonly LocalNode[], name: string): LocalNode[] {
  const found: LocalNode[] = [];
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type !== 'text' && node.name === name) found.push(node);
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return found;
}
