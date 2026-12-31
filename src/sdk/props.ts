import type { LocalField, LocalHostBindingSchema, LocalScalar, LocalTable, LocalValue } from '../contracts/runtime-types';
import { isLocalColor } from '../contracts/color-values';
import {
  MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_DATA_TABLE_COLUMNS, MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_HOST_NAME_LENGTH, MAX_LOCAL_STRING_LENGTH, MAX_LOCAL_VALUE_CHARACTERS,
} from '../contracts/limits';
import { parseNumberLiteral, parsePositiveNumberLiteral } from '../contracts/number-literal';
import type { LocalComponentDefinition, LocalComponentProp } from './types';

/** Typed, resolved values handed to a component implementation. */
export type LocalResolvedProps = Readonly<Record<string, string | number | boolean | LocalTable | null>>;

function isTableObject(value: unknown): value is LocalTable {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'table';
}

function freezeTableSnapshot(
  definition: LocalComponentDefinition,
  name: string,
  value: unknown,
): LocalTable {
  if (!isTableObject(value)) {
    throw propError(definition, name, 'expected a table.');
  }
  const { fields, rows } = value;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > MAX_LOCAL_DATA_TABLE_COLUMNS
    || !fields.every((f) => f && typeof f.name === 'string' && f.name.length > 0 && f.name.length <= MAX_LOCAL_HOST_NAME_LENGTH
      && (f.type === 'number' || f.type === 'string' || f.type === 'boolean'))
    || new Set(fields.map((f) => f.name)).size !== fields.length
    || !Array.isArray(rows) || rows.length > MAX_LOCAL_DATA_TABLE_ROWS
    || rows.length * fields.length > MAX_LOCAL_ARRAY_LENGTH) {
    throw propError(definition, name, 'received an invalid table schema or dimensions.');
  }
  if (Object.isFrozen(value) && Object.isFrozen(fields) && Object.isFrozen(rows)
    && fields.every((f) => Object.isFrozen(f)) && rows.every((r) => Array.isArray(r) && Object.isFrozen(r))) {
    return value;
  }
  const frozenFields: readonly LocalField[] = Object.freeze(fields.map(({ name: fieldName, type }) => Object.freeze({ name: fieldName, type })));
  let characters = frozenFields.reduce((total, field) => total + field.name.length, 0);
  const frozenRows: readonly (readonly LocalScalar[])[] = Object.freeze(rows.map((row) => {
    if (!Array.isArray(row) || row.length !== frozenFields.length) {
      throw propError(definition, name, 'received a table row with invalid width.');
    }
    return Object.freeze(row.map((cell, i) => {
      const expected = frozenFields[i].type;
      if (cell !== null && (typeof cell !== expected || (typeof cell === 'number' && !Number.isFinite(cell)))) {
        throw propError(definition, name, `received an invalid value in column "${frozenFields[i].name}".`);
      }
      if (typeof cell === 'string' && (cell.length > MAX_LOCAL_STRING_LENGTH || (characters += cell.length) > MAX_LOCAL_VALUE_CHARACTERS)) {
        throw propError(definition, name, 'table text exceeds the character budget.');
      }
      return cell as LocalScalar;
    }));
  }));
  return Object.freeze({ kind: 'table' as const, fields: frozenFields, rows: frozenRows });
}

/** Effective scalar binding constraints after resolving prop references. */
export interface LocalResolvedBindingConstraints {
  min?: number;
  max?: number;
  step?: number;
}

type LocalPropRuntime = {
  evaluate(expression: string): LocalValue;
  text(template: string): string;
};

/** All attribute names owned implicitly by a manifest's declared bindings. */
export function localBindingAttributeNames(definition: LocalComponentDefinition): ReadonlySet<string> {
  const names = new Set<string>();
  for (const binding of Object.values(definition.bindings ?? {})) {
    names.add(binding.bind);
    names.add(binding.initial);
  }
  return names;
}

function hasInterpolation(raw: string): boolean {
  for (let i = 0; i < raw.length - 1; i += 1) {
    if (raw[i] === '\\') { i += 1; continue; }
    if (raw[i] === '{' && raw[i + 1] === '{') return true;
  }
  return false;
}

function fullExpression(raw: string): string | null {
  const text = raw.trim();
  if (text.length < 5 || !text.startsWith('{{') || !text.endsWith('}}')) return null;
  const inner = text.slice(2, -2);
  if (inner.includes('{{') || inner.includes('}}')) return null;
  const expr = inner.trim();
  return expr === '' ? null : expr;
}

const propError = (definition: LocalComponentDefinition, name: string, message: string): Error =>
  new Error(`Local component <${definition.name}> prop "${name}" ${message}`);

function evaluateProp(
  definition: LocalComponentDefinition,
  name: string,
  expression: string,
  runtime: Pick<LocalPropRuntime, 'evaluate'>,
): unknown {
  try {
    return runtime.evaluate(expression);
  } catch (error) {
    throw propError(definition, name, `expression failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function checkNumber(definition: LocalComponentDefinition, name: string, prop: LocalComponentProp, value: number): number {
  if (!Number.isFinite(value)) throw propError(definition, name, 'must be a finite number.');
  if (prop.integer === true && !Number.isInteger(value)) throw propError(definition, name, 'must be an integer.');
  if (prop.positive === true && !(value > 0)) throw propError(definition, name, 'must be greater than zero.');
  if (prop.min !== undefined && value < prop.min) throw propError(definition, name, `must be at least ${prop.min}.`);
  if (prop.max !== undefined && value > prop.max) throw propError(definition, name, `must be at most ${prop.max}.`);
  return value;
}

function checkText(definition: LocalComponentDefinition, name: string, prop: LocalComponentProp, value: string): string {
  if (prop.kind === 'enum') {
    const allowed = prop.enum ?? [];
    if (!allowed.includes(value) && !(prop.allowPositiveNumber && parsePositiveNumberLiteral(value) !== undefined)) {
      throw propError(definition, name, `must be one of ${allowed.join(' / ')}${prop.allowPositiveNumber ? ' or a positive number' : ''}, got "${value}".`);
    }
  } else if (prop.pattern !== undefined) {
    let accepted = true;
    try { accepted = new RegExp(prop.pattern).test(value); } catch { accepted = false; }
    if (!accepted) throw propError(definition, name, `must match pattern ${prop.pattern}.`);
  }
  if (prop.color === true && value !== '' && !isLocalColor(value)) {
    throw propError(definition, name, `must be a standard CSS named color or #RGB/#RRGGBB, got "${value}".`);
  }
  return value;
}

function resolveProp(
  definition: LocalComponentDefinition,
  name: string,
  prop: LocalComponentProp,
  raw: string | undefined,
  runtime: LocalPropRuntime,
): string | number | boolean | LocalTable | null {
  if (raw === undefined) {
    if (prop.required === true && prop.default === undefined) throw propError(definition, name, 'is required but was not provided.');
    if (prop.default === undefined || prop.default === null) return null;
    if (prop.kind === 'number') return checkNumber(definition, name, prop, prop.default as number);
    return prop.kind === 'boolean' ? prop.default as boolean : checkText(definition, name, prop, prop.default as string);
  }
  const interpolated = hasInterpolation(raw);
  if (interpolated) {
    if (prop.static === true) throw propError(definition, name, 'is static and cannot contain interpolations.');
    if (prop.dynamic === false) throw propError(definition, name, 'does not accept interpolations.');
  }
  const expression = fullExpression(raw);

  if (prop.kind === 'table') {
    if (expression === null) {
      throw propError(definition, name, 'requires one full table interpolation.');
    }
    const evaluated = evaluateProp(definition, name, expression, runtime);
    return freezeTableSnapshot(definition, name, evaluated);
  }

  if (prop.kind === 'string' || prop.kind === 'enum') {
    if (expression !== null) {
      const evaluated = evaluateProp(definition, name, expression, runtime);
      let value: string;
      if (prop.coerce === 'text' && prop.kind === 'string') {
        if (evaluated === null) value = '';
        else if (typeof evaluated === 'string') value = evaluated;
        else if (typeof evaluated === 'number' || typeof evaluated === 'boolean') value = String(evaluated);
        else throw propError(definition, name, `expected a scalar, got ${typeof evaluated}.`);
      } else if (typeof evaluated !== 'string') {
        throw propError(definition, name, `expected a string, got ${typeof evaluated}.`);
      } else {
        value = evaluated;
      }
      return checkText(definition, name, prop, value);
    }
    return checkText(definition, name, prop, interpolated ? runtime.text(raw) : raw);
  }

  if (prop.kind === 'number') {
    if (expression !== null) {
      const evaluated = evaluateProp(definition, name, expression, runtime);
      if (typeof evaluated !== 'number' || !Number.isFinite(evaluated)) throw propError(definition, name, 'expected a finite number.');
      return checkNumber(definition, name, prop, evaluated);
    }
    if (interpolated) throw propError(definition, name, 'requires a number literal or one full numeric interpolation.');
    const literal = parseNumberLiteral(raw);
    if (literal === null) throw propError(definition, name, `requires a number, got "${raw}".`);
    return checkNumber(definition, name, prop, literal);
  }

  if (expression !== null) {
    const evaluated = evaluateProp(definition, name, expression, runtime);
    if (typeof evaluated !== 'boolean') throw propError(definition, name, 'expected a boolean.');
    return evaluated;
  }
  if (interpolated) throw propError(definition, name, 'requires true, false, or one full boolean interpolation.');
  const text = raw.trim();
  if (text === 'true' || text === 'false') return text === 'true';
  throw propError(definition, name, `requires true or false, got "${raw}".`);
}

/** Normalize a component's authored attributes against its manifest. */
export function resolveLocalComponentProps(
  definition: LocalComponentDefinition,
  attrs: Record<string, string>,
  runtime: LocalPropRuntime,
): LocalResolvedProps {
  if (!definition || typeof definition !== 'object') throw new TypeError('resolveLocalComponentProps requires a component definition.');
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) throw new TypeError(`Local component <${definition.name}> attributes must be an object.`);
  const bindingAttributes = localBindingAttributeNames(definition);
  for (const name of Object.keys(attrs)) {
    if (!bindingAttributes.has(name) && !Object.hasOwn(definition.props, name)) {
      throw new Error(`Local component <${definition.name}> does not declare attribute "${name}".`);
    }
  }
  const output: Record<string, string | number | boolean | LocalTable | null> = {};
  for (const name of Object.keys(definition.props)) {
    const raw = Object.hasOwn(attrs, name) && typeof attrs[name] === 'string' ? attrs[name] : undefined;
    output[name] = resolveLocalComponentProp(definition, name, raw, runtime);
  }
  return Object.freeze(output);
}

/** Resolve one declared prop using the same contract as document rendering. */
export function resolveLocalComponentProp(
  definition: LocalComponentDefinition,
  name: string,
  raw: string | undefined,
  runtime: LocalPropRuntime,
  literal = false,
): string | number | boolean | LocalTable | null {
  const prop = definition.props[name];
  if (!prop) throw propError(definition, name, 'is not declared.');
  if (literal && raw !== undefined && prop.kind === 'string') return checkText(definition, name, prop, raw);
  const scoped = definition.rules?.some((rule) =>
    (rule.kind === 'scoped-expressions' && rule.attributes.includes(name))
    || (rule.kind === 'row-values' && (rule.rows === name || rule.key === name)));
  if (scoped && raw !== undefined && (prop.kind === 'string' || prop.kind === 'enum')) return raw;
  return resolveProp(definition, name, prop, raw, runtime);
}

function constraintValue(
  definition: LocalComponentDefinition,
  attrs: Record<string, string>,
  constraint: { readonly literal: number } | { readonly prop: string } | undefined,
): number | undefined {
  if (constraint === undefined) return undefined;
  if ('literal' in constraint) return constraint.literal;
  const prop = definition.props[constraint.prop];
  if (prop?.kind !== 'number') return undefined;
  const raw = Object.hasOwn(attrs, constraint.prop) ? attrs[constraint.prop] : undefined;
  if (typeof raw === 'string') return hasInterpolation(raw) ? undefined : parseNumberLiteral(raw) ?? undefined;
  return typeof prop.default === 'number' ? prop.default : undefined;
}

/** Compiler-side view of a number binding's literal and prop-reference constraints. */
export function resolveLocalComponentBindingConstraints(
  definition: LocalComponentDefinition,
  attrs: Record<string, string>,
): LocalResolvedBindingConstraints {
  const constraints = definition.bindings?.value?.kind === 'number' ? definition.bindings.value.constraints : undefined;
  if (!constraints) return {};
  const min = constraintValue(definition, attrs, constraints.min);
  const max = constraintValue(definition, attrs, constraints.max);
  const step = constraintValue(definition, attrs, constraints.step);
  return {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined && step > 0 ? { step } : {}),
  };
}

/** Lower one manifest binding to the existing host binding shape. */
export function localComponentHostBinding(definition: LocalComponentDefinition): LocalHostBindingSchema | undefined {
  const binding = definition.bindings?.value;
  if (!binding || (binding.kind !== 'number' && binding.kind !== 'string' && binding.kind !== 'boolean')) return undefined;
  const initialRule = (['empty', 'false', 'first-option', 'min', 'nearest-zero'] as const).find((rule) => rule === binding.initialRule);
  const literal = (v?: { readonly literal: number } | { readonly prop: string }) => v && 'literal' in v ? v.literal : undefined;
  const min = literal(binding.constraints?.min);
  const max = literal(binding.constraints?.max);
  const step = literal(binding.constraints?.step);
  return {
    kind: binding.kind,
    ...(initialRule ? { initialRule } : {}),
    ...(binding.options ? { options: [...binding.options] } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(binding.kind === 'number' ? { step: step ?? 1 } : {}),
  };
}
