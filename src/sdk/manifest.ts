import { localHash } from './hash';
import { isSafeLocalPattern } from './pattern';
import { parsePositiveNumberLiteral } from '../contracts/number-literal';
import {
  MAX_LOCAL_ARRAY_LENGTH,
  MAX_LOCAL_DATA_DOCUMENT_CELLS,
  MAX_LOCAL_DATA_DOCUMENT_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_PLOT_CURVES,
  MAX_LOCAL_PLOT_POINTS,
  MAX_LOCAL_VALIDATIONS,
} from '../contracts/limits';
import {
  LOCAL_COMPONENT_PROTOCOL,
  type LocalBindingFamily,
  type LocalChildRule,
  type LocalComponentAuthoring,
  type LocalComponentBinding,
  type LocalComponentBindingConstraint,
  type LocalComponentBindingConstraints,
  type LocalComponentBindingKind,
  type LocalComponentCapabilities,
  type LocalComponentChildren,
  type LocalComponentDefinition,
  type LocalDeclaredComponent,
  type LocalComponentDependency,
  type LocalComponentForm,
  type LocalComponentInitialRule,
  type LocalComponentProp,
  type LocalComponentPropKind,
  type LocalComponentReplacement,
  type LocalComponentRequirement,
  type LocalComponentRequires,
  type LocalComponentRule,
  type LocalComponentSlotRelation,
  type LocalComponentStructure,
  type LocalComponentText,
} from './types';
import { parseLocalVersionRange } from './version';

/** Bounded registration budgets for external manifests. */
export const MAX_LOCAL_SDK_COMPONENTS = 64;
export const MAX_LOCAL_SDK_PROPS = 64;
export const MAX_LOCAL_SDK_NAME_LENGTH = 128;
export const MAX_LOCAL_SDK_ID_LENGTH = 160;
export const MAX_LOCAL_SDK_VERSION_LENGTH = 64;
export const MAX_LOCAL_SDK_ENUM_VALUES = 64;
export const MAX_LOCAL_SDK_PATTERN_LENGTH = 512;
export const MAX_LOCAL_SDK_STRING_LENGTH = 4096;
export const MAX_LOCAL_SDK_DEPENDENCIES = 16;
export const MAX_LOCAL_SDK_STYLES = 32;
export const MAX_LOCAL_SDK_STYLE_ID_LENGTH = 256;
/** Aggregate serialized-size budget for one component manifest. */
export const MAX_LOCAL_SDK_MANIFEST_BYTES = 64 * 1024;
export const MAX_LOCAL_SDK_BINDINGS = 16;
export const MAX_LOCAL_SDK_RULES = 32;
export const MAX_LOCAL_SDK_RULE_SLOTS = 16;
export const MAX_LOCAL_SDK_STRUCTURE_ITEMS = 32;

/** Attributes owned implicitly by a declared binding. */
export const LOCAL_BINDING_ATTRIBUTES: ReadonlySet<string> = new Set(['bind', 'initial', 'disabled']);

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ID = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOCALE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const STYLE_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SLOT_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const RESERVED_SLOT_NAMES: ReadonlySet<string> = new Set(['setMany']);
export const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const validatedDefinitions = new WeakSet<object>();

const PROP_KINDS: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'enum', 'table']);
const FORMS: ReadonlySet<string> = new Set(['leaf', 'inline', 'container']);
const BINDING_KINDS: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'null', 'array', 'number-array']);
const FAMILIES: ReadonlySet<string> = new Set([
  'text', 'number', 'boolean', 'choice', 'date', 'timer', 'checklist',
  'tabs', 'diagram', 'multi-select', 'selection', 'steps', 'collection',
]);
const INITIAL_RULES: ReadonlySet<string> = new Set([
  'empty', 'false', 'max-step', 'nearest-zero', 'min', 'first-option', 'first-tab',
  'first-step', 'first-node', 'checked', 'duration', 'empty-array', 'none',
]);
const CHILD_KINDS: ReadonlySet<string> = new Set(['none', 'inline', 'markdown']);
const CHILD_RULES: ReadonlySet<string> = new Set([
  'none', 'any', 'inline', 'raw-body', 'content', 'table', 'plot', 'diagram', 'quiz',
  'options', 'tabs', 'steps', 'components',
]);
const LABELS: ReadonlySet<string> = new Set(['none', 'required', 'optional']);
const TOP_KEYS = new Set([
  'id', 'name', 'version', 'protocol', 'form', 'props', 'bindings', 'children', 'structure',
  'rules', 'slotRelations', 'legacyHost', 'capabilities', 'authoring', 'dependencies', 'styles', 'requires', 'replaces',
]);
const PROP_KEYS = new Set([
  'kind', 'required', 'static', 'dynamic', 'default', 'nullable', 'enum', 'values',
  'pattern', 'min', 'max', 'integer', 'positive', 'allowPositiveNumber', 'color', 'coerce', 'description',
]);
const BINDING_KEYS = new Set([
  'kind', 'family', 'bind', 'initial', 'initialRule', 'required', 'exclusive',
  'constraints', 'options', 'maxItems', 'requiresAttributes', 'compare', 'retain',
]);
const STRUCTURE_KEYS = new Set([
  'rule', 'label', 'parents', 'child', 'children', 'min', 'max', 'inlineOnly',
  'noComponents', 'valueAttribute', 'generatedPrefix', 'forbidSeparator', 'maxItems',
]);
const CONSTRAINT_KEYS = new Set(['min', 'max', 'step']);
const CAPABILITY_KEYS = new Set(['interactive', 'static', 'ssr', 'offline']);
const AUTHORING_KEYS = new Set(['title', 'description', 'category', 'insertText']);
const CHILD_KEYS = new Set(['kind', 'required']);
const DEPENDENCY_KEYS = new Set(['id', 'version']);
const REQUIRES_KEYS = new Set(['kernel']);
const ALLOWED_FAMILIES: Readonly<Record<string, ReadonlySet<string>>> = {
  number: new Set(['number', 'timer']),
  boolean: new Set(['boolean']),
  string: new Set(['text', 'choice', 'date', 'tabs', 'diagram', 'steps', 'selection']),
  array: new Set(['multi-select', 'checklist', 'collection']),
  'number-array': new Set(['collection']),
  null: new Set(['text']),
};
const PROP_FLAGS = ['required', 'static', 'dynamic', 'integer', 'positive', 'allowPositiveNumber', 'color', 'nullable'] as const;
const CANONICAL_PROP_KEYS = [
  'required', 'static', 'dynamic', 'default', 'nullable', 'enum', 'pattern',
  'min', 'max', 'integer', 'positive', 'allowPositiveNumber', 'color', 'coerce',
] as const;
const PROP_TRUE_ONLY = new Set(['required', 'static', 'nullable', 'integer', 'positive', 'allowPositiveNumber', 'color']);
const STRUCTURE_KEYS_ORDERED = [
  'rule', 'label', 'parents', 'child', 'children', 'min', 'max',
  'inlineOnly', 'noComponents', 'valueAttribute', 'generatedPrefix', 'forbidSeparator', 'maxItems',
] as const;

type RuleFieldSpec =
  | 'attr' | 'optAttr' | 'num' | 'count' | 'optBool' | 'bool' | 'names' | 'nonemptyNames' | 'headerSets'
  | { readonly kind: 'bounded'; readonly limit: number; readonly optional?: true }
  | { readonly kind: 'str'; readonly limit: number; readonly optional?: true }
  | { readonly kind: 'enum'; readonly values: readonly string[]; readonly optional?: true }
  | { readonly kind: 'defaultBool'; readonly value: boolean };

const b = (limit: number, optional?: true): RuleFieldSpec => ({ kind: 'bounded', limit, ...(optional ? { optional } : {}) });
const s = (limit: number, optional?: true): RuleFieldSpec => ({ kind: 'str', limit, ...(optional ? { optional } : {}) });
const e = (values: readonly string[], optional?: true): RuleFieldSpec => ({ kind: 'enum', values, ...(optional ? { optional } : {}) });
const dBool = (value: boolean): RuleFieldSpec => ({ kind: 'defaultBool', value });

const RULE_SPECS: Readonly<Record<string, Readonly<Record<string, RuleFieldSpec>>>> = {
  'numeric-range': {
    min: 'optAttr', max: 'optAttr', step: 'optAttr',
    order: e(['nondecreasing', 'increasing'], true),
    integer: 'optAttr', positiveInteger: 'optAttr',
  },
  'text-length': { min: 'optAttr', max: 'optAttr' },
  'date-bounds': { min: 'optAttr', max: 'optAttr', required: 'optAttr' },
  nonempty: { attribute: 'attr' },
  'progress-bounds': { value: 'attr', max: 'attr', defaultMax: 'num' },
  'timer-duration': { attribute: 'attr', default: 'num' },
  'option-count': { max: 'optAttr' },
  'required-one-of': { attributes: 'nonemptyNames' },
  'selection-requires': { key: 'attr', attributes: 'names' },
  'inline-body': { strict: 'optBool' },
  'no-components': {},
  'math-body': {},
  'inline-math-reads': {},
  'single-table': { fallbackSingle: 'optBool' },
  'options-body': {
    child: 'attr', valueAttribute: 'attr', unique: dBool(true),
    max: b(MAX_LOCAL_ARRAY_LENGTH, true), forbidSeparator: s(4, true),
  },
  'value-sequence': {
    child: 'attr', valueAttribute: 'attr', min: 'count',
    generatedPrefix: s(MAX_LOCAL_SDK_NAME_LENGTH), unique: dBool(true),
    duplicateCode: s(MAX_LOCAL_SDK_NAME_LENGTH, true),
  },
  'only-children': {
    children: 'names', min: 'count', max: b(MAX_LOCAL_ARRAY_LENGTH, true),
    maxCode: s(MAX_LOCAL_SDK_NAME_LENGTH, true), onlyCode: s(MAX_LOCAL_SDK_NAME_LENGTH, true),
  },
  'diagram-body': { node: 'attr', edge: 'attr', id: 'attr', from: 'attr', to: 'attr', label: 'optAttr' },
  'quiz-body': {
    type: 'attr', answer: 'attr', tolerance: 'attr', child: 'attr', valueAttribute: 'attr',
    max: b(MAX_LOCAL_ARRAY_LENGTH, true),
  },
  'checklist-body': { itemLimit: b(MAX_LOCAL_ARRAY_LENGTH) },
  'dynamic-constraints': { attributes: 'names' },
  'require-full-interpolation': { attributes: 'names' },
  'scoped-expressions': { attributes: 'names', scope: e(['row', 'validation']) },
  'row-values': { rows: 'attr', key: 'attr', child: 'attr', childValue: 'attr' },
  'validation-rule': {
    when: 'attr', fields: 'attr', message: 'attr',
    placement: e(['container', 'prose']), max: b(MAX_LOCAL_VALIDATIONS),
  },
  anchor: { id: 'attr' },
  navigation: { target: 'attr' },
  'data-table': {
    rows: 'attr', key: 'attr', child: 'attr', childValue: 'attr', label: 'attr', maxRows: 'attr',
    defaultMaxRows: b(MAX_LOCAL_DATA_TABLE_ROWS), documentRows: b(MAX_LOCAL_DATA_DOCUMENT_ROWS),
    documentCells: b(MAX_LOCAL_DATA_DOCUMENT_CELLS), maxColumns: b(MAX_LOCAL_DATA_TABLE_COLUMNS),
  },
  'plot-math': {
    min: 'attr', max: 'attr', samples: 'attr', samplesAlias: 'optAttr',
    curves: b(MAX_LOCAL_PLOT_CURVES), points: b(MAX_LOCAL_PLOT_POINTS),
  },
  'chart-table': { chartKind: 'attr', x: 'attr', y: 'attr' },
  'timeline-table': { headerSets: 'headerSets' },
  'table-selection': { key: 'attr', bindings: 'names' },
  retain: { value: 'bool' },
  'self-binding-read': { mode: e(['always', 'attribute']), attribute: 'optAttr' },
  'value-date': { min: 'optAttr', max: 'optAttr', required: 'optAttr' },
  'value-length': { min: 'optAttr', max: 'optAttr', email: 'optAttr', emailType: s(MAX_LOCAL_SDK_NAME_LENGTH, true) },
  'value-required': { required: 'attr' },
  'value-email': { type: 'optAttr', value: s(MAX_LOCAL_SDK_NAME_LENGTH, true) },
};

function fail(path: string, message: string): never {
  throw new Error(`Invalid local component manifest (${path}): ${message}`);
}

/** UTF-8 byte length of JSON-compatible data, bounded by the caller. */
export function localJsonByteLength(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return Number.POSITIVE_INFINITY;
    return typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length * 2;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (DANGEROUS_KEYS.has(key)) fail(path, `field "${key}" is not allowed.`);
    if (!allowed.has(key)) fail(path, `unknown field "${key}".`);
  }
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean.');
  return value;
}

function readString(value: unknown, path: string, limit = MAX_LOCAL_SDK_STRING_LENGTH): string {
  if (typeof value !== 'string') fail(path, 'must be a string.');
  if (value.length > limit) fail(path, `exceeds the ${limit}-character limit.`);
  return value;
}

function readFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number.');
  return value;
}

function readIdentifier(value: unknown, path: string): string {
  const text = readString(value, path, MAX_LOCAL_SDK_NAME_LENGTH);
  if (!NAME.test(text)) fail(path, 'must use lowercase kebab-case.');
  return text;
}

function readNamespacedId(value: unknown, path: string, message: string): string {
  if (typeof value !== 'string' || value.length > MAX_LOCAL_SDK_ID_LENGTH || !ID.test(value)) fail(path, message);
  return value;
}

function readOptionalVersionRange(value: unknown, path: string, message: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = parseLocalVersionRange(value);
  if (parsed === null) fail(path, message);
  return parsed.source;
}

function readPositiveCount(value: unknown, path: string): number {
  const numeric = readFiniteNumber(value, path);
  if (!Number.isInteger(numeric) || numeric < 0) fail(path, 'must be a nonnegative integer.');
  return numeric;
}

function readBoundedCount(value: unknown, path: string, limit: number): number {
  const numeric = readPositiveCount(value, path);
  if (numeric > limit) fail(path, `cannot exceed the kernel limit ${limit}.`);
  return numeric;
}

function readUniqueStrings(
  value: unknown,
  path: string,
  opts: { max: number; maxItem: number; nonEmptyList?: boolean; nonEmptyItem?: boolean; message: string; dupMessage?: (v: string) => string },
): readonly string[] {
  if (!Array.isArray(value) || (opts.nonEmptyList && value.length === 0)) fail(path, opts.message);
  if (value.length > opts.max) fail(path, `accepts at most ${opts.max} values.`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = readString(item, path, opts.maxItem);
    if (opts.nonEmptyItem && text.length === 0) fail(path, 'values must be non-empty.');
    if (seen.has(text)) fail(path, opts.dupMessage ? opts.dupMessage(text) : `value "${text}" is declared more than once.`);
    seen.add(text);
    out.push(text);
  }
  return out;
}

function readTextMap(value: unknown, path: string): LocalComponentText {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort()) {
    if (DANGEROUS_KEYS.has(key)) fail(path, `locale "${key}" is not allowed.`);
    if (!LOCALE.test(key)) fail(path, `locale "${key}" must look like "en" or "zh-CN".`);
    out[key] = readString(value[key], `${path}.${key}`, 256);
  }
  return out;
}

function readAuthoring(value: unknown, path: string): LocalComponentAuthoring {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, AUTHORING_KEYS, path);
  return {
    ...(value.title !== undefined ? { title: readTextMap(value.title, `${path}.title`) } : {}),
    ...(value.description !== undefined ? { description: readTextMap(value.description, `${path}.description`) } : {}),
    ...(value.category !== undefined ? { category: readString(value.category, `${path}.category`, 64) } : {}),
    ...(value.insertText !== undefined ? { insertText: readString(value.insertText, `${path}.insertText`, MAX_LOCAL_SDK_STRING_LENGTH) } : {}),
  };
}

function readChildren(value: unknown, form: LocalComponentForm, path: string): LocalComponentChildren {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, CHILD_KEYS, path);
  if (typeof value.kind !== 'string' || !CHILD_KINDS.has(value.kind)) {
    fail(`${path}.kind`, 'must be "none", "inline" or "markdown".');
  }
  const kind = value.kind as LocalComponentChildren['kind'];
  const required = value.required !== undefined ? readBoolean(value.required, `${path}.required`) : false;
  if (form === 'leaf' && kind !== 'none') fail(path, 'a leaf component cannot declare body content.');
  if (form === 'inline' && kind === 'markdown') fail(path, 'an inline component cannot declare Markdown block content.');
  if (required && kind === 'none') fail(path, 'cannot require body content of kind "none".');
  return { kind, ...(required ? { required: true } : {}) };
}

/** Map a legacy `children` declaration to the equivalent public structure. */
export function localStructureFromChildren(children: LocalComponentChildren | undefined): LocalComponentStructure | undefined {
  if (children === undefined) return undefined;
  if (children.kind === 'none') return Object.freeze({ rule: 'none', label: 'none' });
  const req = children.required ? { min: 1 } : {};
  return children.kind === 'inline'
    ? Object.freeze({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true, ...req })
    : Object.freeze({ rule: 'any', label: 'none', ...req });
}

function readNameList(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) fail(path, 'must be an array of component names.');
  if (value.length > MAX_LOCAL_SDK_STRUCTURE_ITEMS) {
    fail(path, `accepts at most ${MAX_LOCAL_SDK_STRUCTURE_ITEMS} names.`);
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of value) {
    const name = readIdentifier(item, path);
    if (seen.has(name)) fail(path, `name "${name}" is declared more than once.`);
    seen.add(name);
    names.push(name);
  }
  return names;
}

function readNonEmptyString(value: unknown, path: string, limit: number): string {
  const text = readString(value, path, limit);
  if (text.length === 0) fail(path, 'must not be empty.');
  return text;
}

function readStructure(value: unknown, form: LocalComponentForm, path: string): LocalComponentStructure {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, STRUCTURE_KEYS, path);
  if (typeof value.rule !== 'string' || !CHILD_RULES.has(value.rule)) fail(`${path}.rule`, 'is not a supported child rule.');
  const rule = value.rule as LocalChildRule;
  if (rule === 'raw-body' && form !== 'container') fail(path, '"raw-body" requires form "container".');
  if (form === 'leaf' && rule !== 'none') fail(path, 'a leaf component cannot declare body content.');
  if (form === 'inline' && rule !== 'none' && rule !== 'inline' && rule !== 'any') {
    fail(path, 'an inline component only supports "none", "inline" or "any".');
  }
  const out: Record<string, unknown> = { rule };
  if (value.label !== undefined) {
    if (typeof value.label !== 'string' || !LABELS.has(value.label)) fail(`${path}.label`, 'must be "none", "required" or "optional".');
    out.label = value.label;
  }
  if (value.parents !== undefined) out.parents = readNameList(value.parents, `${path}.parents`);
  if (value.child !== undefined) out.child = readIdentifier(value.child, `${path}.child`);
  if (value.children !== undefined) out.children = readNameList(value.children, `${path}.children`);
  if (value.min !== undefined) out.min = readBoundedCount(value.min, `${path}.min`, MAX_LOCAL_ARRAY_LENGTH);
  if (value.max !== undefined) out.max = readBoundedCount(value.max, `${path}.max`, MAX_LOCAL_ARRAY_LENGTH);
  if (typeof out.min === 'number' && typeof out.max === 'number' && out.min > out.max) fail(path, '"min" cannot exceed "max".');
  if (value.inlineOnly !== undefined) out.inlineOnly = readBoolean(value.inlineOnly, `${path}.inlineOnly`);
  if (value.noComponents !== undefined) out.noComponents = readBoolean(value.noComponents, `${path}.noComponents`);
  if (value.valueAttribute !== undefined) out.valueAttribute = readIdentifier(value.valueAttribute, `${path}.valueAttribute`);
  if (value.generatedPrefix !== undefined) out.generatedPrefix = readNonEmptyString(value.generatedPrefix, `${path}.generatedPrefix`, MAX_LOCAL_SDK_NAME_LENGTH);
  if (value.forbidSeparator !== undefined) out.forbidSeparator = readNonEmptyString(value.forbidSeparator, `${path}.forbidSeparator`, 4);
  if (value.maxItems !== undefined) out.maxItems = readBoundedCount(value.maxItems, `${path}.maxItems`, MAX_LOCAL_ARRAY_LENGTH);
  return out as unknown as LocalComponentStructure;
}

function readPlainStringList(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) fail(path, 'must be an array of strings.');
  if (value.length > MAX_LOCAL_SDK_STRUCTURE_ITEMS) fail(path, `accepts at most ${MAX_LOCAL_SDK_STRUCTURE_ITEMS} values.`);
  return value.map((item) => readString(item, path, MAX_LOCAL_SDK_NAME_LENGTH));
}

function readRule(value: unknown, path: string): LocalComponentRule {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  const kind = value.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(RULE_SPECS, kind)) fail(`${path}.kind`, 'is not a supported rule.');
  const spec = RULE_SPECS[kind];
  checkKeys(value, new Set(['kind', ...Object.keys(spec)]), path);
  const out: Record<string, unknown> = { kind };
  for (const [key, field] of Object.entries(spec)) {
    const raw = value[key];
    const fp = `${path}.${key}`;
    if (typeof field === 'string') {
      if (field === 'optAttr') { if (raw !== undefined) out[key] = readIdentifier(raw, fp); }
      else if (field === 'attr') out[key] = readIdentifier(raw, fp);
      else if (field === 'num') out[key] = readFiniteNumber(raw, fp);
      else if (field === 'count') out[key] = readPositiveCount(raw, fp);
      else if (field === 'bool') out[key] = readBoolean(raw, fp);
      else if (field === 'optBool') { if (raw !== undefined) out[key] = readBoolean(raw, fp); }
      else if (field === 'names') out[key] = readNameList(raw, fp);
      else if (field === 'nonemptyNames') {
        const list = readNameList(raw, fp);
        if (!list.length) fail(fp, 'must list at least one attribute.');
        out[key] = list;
      } else {
        if (!Array.isArray(raw)) fail(fp, 'must be an array.');
        out[key] = raw.map((entry, index) => readPlainStringList(entry, `${fp}[${index}]`));
      }
      continue;
    }
    if (field.kind === 'defaultBool') {
      out[key] = raw === undefined ? field.value : readBoolean(raw, fp);
      continue;
    }
    if (field.optional && raw === undefined) continue;
    if (field.kind === 'bounded') out[key] = readBoundedCount(raw, fp, field.limit);
    else if (field.kind === 'str') out[key] = readString(raw, fp, field.limit);
    else {
      if (typeof raw !== 'string' || !field.values.includes(raw)) {
        fail(fp, `must be ${field.values.map((v) => `"${v}"`).join(' or ')}.`);
      }
      out[key] = raw;
    }
  }
  return out as unknown as LocalComponentRule;
}

function readList<T>(value: unknown, path: string, max: number, readItem: (item: unknown, path: string) => T): readonly T[] {
  if (!Array.isArray(value)) fail(path, 'must be an array.');
  if (value.length > max) fail(path, `accepts at most ${max} ${path === 'rules' ? 'rules' : path === 'slotRelations' ? 'relations' : 'entries'}.`);
  return value.map((item, index) => readItem(item, `${path}[${index}]`));
}

function readSlotRelation(raw: unknown, lead: string): LocalComponentSlotRelation {
  if (!isPlainRecord(raw)) fail(lead, 'must be an object.');
  checkKeys(raw, new Set(['lower', 'upper']), lead);
  return { lower: readIdentifier(raw.lower, `${lead}.lower`), upper: readIdentifier(raw.upper, `${lead}.upper`) };
}

function readCapabilities(value: unknown, path: string): LocalComponentCapabilities {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, CAPABILITY_KEYS, path);
  const flag = (key: keyof LocalComponentCapabilities) => value[key] === undefined ? false : readBoolean(value[key], `${path}.${key}`);
  return { interactive: flag('interactive'), static: flag('static'), ssr: flag('ssr'), offline: flag('offline') };
}

function readProp(value: unknown, path: string): LocalComponentProp {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, PROP_KEYS, path);
  if (typeof value.kind !== 'string' || !PROP_KINDS.has(value.kind)) {
    fail(`${path}.kind`, 'must be "string", "number", "boolean", "enum" or "table".');
  }
  const typedKind = value.kind as LocalComponentPropKind;
  const out: Record<string, unknown> = { kind: typedKind };
  for (const flag of PROP_FLAGS) {
    if (value[flag] !== undefined) out[flag] = readBoolean(value[flag], `${path}.${flag}`);
  }
  if (out.static === true && out.dynamic === true) fail(path, 'cannot be both static and dynamic.');
  if (typedKind === 'table') {
    if (out.static === true) fail(path, '"table" props are always dynamic and cannot be static.');
    if (out.dynamic === false) fail(path, '"table" props are always dynamic and cannot set dynamic: false.');
    if (value.default !== undefined) fail(`${path}.default`, 'is not supported for kind "table".');
    out.dynamic = true;
  }
  if (value.coerce !== undefined) {
    if (value.coerce !== 'text') fail(`${path}.coerce`, 'must be "text".');
    if (typedKind !== 'string') fail(`${path}.coerce`, 'is only valid for kind "string".');
    out.coerce = 'text';
  }
  const rawEnum = value.enum !== undefined ? value.enum : value.values;
  if (typedKind !== 'enum') {
    if (rawEnum !== undefined) fail(path, `"enum" is only valid for kind "enum", not "${typedKind}".`);
    if (out.allowPositiveNumber !== undefined) fail(path, '"allowPositiveNumber" is only valid for kind "enum".');
  } else {
    if (value.enum !== undefined && value.values !== undefined) fail(path, 'use "enum" or "values", not both.');
    out.enum = readUniqueStrings(rawEnum, `${path}.enum`, {
      max: MAX_LOCAL_SDK_ENUM_VALUES, maxItem: MAX_LOCAL_SDK_NAME_LENGTH, nonEmptyList: true,
      message: 'must be a non-empty string array.',
    });
  }
  if (typedKind !== 'string') {
    if (value.pattern !== undefined) fail(path, `"pattern" is only valid for kind "string", not "${typedKind}".`);
  } else if (value.pattern !== undefined) {
    const pattern = readString(value.pattern, `${path}.pattern`, MAX_LOCAL_SDK_PATTERN_LENGTH);
    try { new RegExp(pattern); } catch { fail(`${path}.pattern`, 'is not a valid regular expression.'); }
    if (!isSafeLocalPattern(pattern)) {
      fail(`${path}.pattern`, 'uses unsupported regex syntax; nested quantifiers, quantified alternation, backreferences and lookarounds are rejected.');
    }
    out.pattern = pattern;
  }
  if (typedKind !== 'number') {
    if (value.min !== undefined || value.max !== undefined) fail(path, '"min" and "max" are only valid for kind "number".');
    if (out.integer === true) fail(path, '"integer" is only valid for kind "number".');
    if (out.positive === true) fail(path, '"positive" is only valid for kind "number".');
  } else {
    if (value.min !== undefined) out.min = readFiniteNumber(value.min, `${path}.min`);
    if (value.max !== undefined) out.max = readFiniteNumber(value.max, `${path}.max`);
    if (typeof out.min === 'number' && typeof out.max === 'number' && out.min > out.max) fail(path, '"min" cannot exceed "max".');
  }
  if (out.color === true && typedKind !== 'string') fail(path, '"color" is only valid for kind "string".');
  if (value.description !== undefined) out.description = readTextMap(value.description, `${path}.description`);
  if (value.default !== undefined) {
    const fallback = value.default;
    const dp = `${path}.default`;
    if (fallback === null) {
      if (out.nullable !== true) fail(dp, 'is null but the prop is not nullable.');
      out.default = null;
    } else if (typedKind === 'string') {
      const text = readString(fallback, dp);
      if (typeof out.pattern === 'string' && !new RegExp(out.pattern).test(text)) fail(dp, `does not match pattern ${out.pattern}.`);
      out.default = text;
    } else if (typedKind === 'number') {
      const numeric = readFiniteNumber(fallback, dp);
      if (out.integer === true && !Number.isInteger(numeric)) fail(dp, 'must be an integer.');
      if (out.positive === true && !(numeric > 0)) fail(dp, 'must be greater than zero.');
      if (typeof out.min === 'number' && numeric < out.min) fail(dp, `is below the minimum ${out.min}.`);
      if (typeof out.max === 'number' && numeric > out.max) fail(dp, `exceeds the maximum ${out.max}.`);
      out.default = numeric;
    } else if (typedKind === 'boolean') {
      out.default = readBoolean(fallback, dp);
    } else {
      const text = readString(fallback, dp, MAX_LOCAL_SDK_NAME_LENGTH);
      if (!(out.enum as readonly string[]).includes(text) && !(out.allowPositiveNumber && parsePositiveNumberLiteral(text) !== undefined)) {
        fail(dp, `"${text}" is not an allowed enum value.`);
      }
      out.default = text;
    }
  }
  return out as unknown as LocalComponentProp;
}

function readConstraint(value: unknown, path: string): LocalComponentBindingConstraint {
  if (!isPlainRecord(value)) fail(path, 'must be an object with "literal" or "prop".');
  const keys = Object.keys(value);
  if (keys.length !== 1) fail(path, 'must contain exactly one of "literal" or "prop".');
  const key = keys[0];
  if (DANGEROUS_KEYS.has(key)) fail(path, `field "${key}" is not allowed.`);
  if (key === 'literal') return { literal: readFiniteNumber(value.literal, `${path}.literal`) };
  if (key === 'prop') return { prop: readIdentifier(value.prop, `${path}.prop`) };
  fail(path, `unknown field "${key}"; use "literal" or "prop".`);
}

function assertNumberPropRef(
  constraint: LocalComponentBindingConstraint,
  props: Readonly<Record<string, LocalComponentProp>>,
  path: string,
): LocalComponentProp | undefined {
  if (!('prop' in constraint)) return undefined;
  const prop = props[constraint.prop];
  if (prop === undefined) fail(path, `references undeclared prop "${constraint.prop}".`);
  if (prop.kind !== 'number') fail(path, `references prop "${constraint.prop}", which is not a number.`);
  return prop;
}

function readConstraints(
  value: unknown,
  props: Readonly<Record<string, LocalComponentProp>>,
  kind: LocalComponentBindingKind,
  path: string,
): LocalComponentBindingConstraints {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, CONSTRAINT_KEYS, path);
  const out: { min?: LocalComponentBindingConstraint; max?: LocalComponentBindingConstraint; step?: LocalComponentBindingConstraint } = {};
  for (const key of ['min', 'max', 'step'] as const) {
    if (value[key] === undefined) continue;
    const constraint = readConstraint(value[key], `${path}.${key}`);
    assertNumberPropRef(constraint, props, `${path}.${key}`);
    if (key === 'step' && 'literal' in constraint && !(constraint.literal > 0)) fail(`${path}.step`, 'must be greater than 0.');
    out[key] = constraint;
  }
  if (kind !== 'number' && (out.min || out.max || out.step)) fail(path, '"min", "max" and "step" are only valid for number bindings.');
  if (out.min && 'literal' in out.min && out.max && 'literal' in out.max && out.min.literal > out.max.literal) fail(path, '"min" cannot exceed "max".');
  return out;
}

const DEFAULT_INITIAL_BY_FAMILY: Readonly<Record<string, LocalComponentInitialRule>> = {
  choice: 'first-option', tabs: 'first-tab', steps: 'first-step', diagram: 'first-node', selection: 'none',
};

function initialRulesFor(kind: LocalComponentBindingKind, family: LocalBindingFamily): ReadonlySet<string> {
  if (kind === 'number') return new Set(family === 'timer' ? ['duration', 'min', 'nearest-zero'] : ['min', 'nearest-zero', 'max-step']);
  if (kind === 'boolean') return new Set(['false']);
  if (kind === 'null') return new Set(['empty']);
  if (kind === 'array') return new Set(family === 'checklist' ? ['checked', 'empty-array'] : ['empty-array']);
  if (kind === 'number-array') return new Set(['empty-array']);
  if (family === 'choice' || family === 'selection') return new Set(['first-option', 'none']);
  return new Set([DEFAULT_INITIAL_BY_FAMILY[family] ?? 'empty']);
}

function defaultInitialRule(kind: LocalComponentBindingKind, family: LocalBindingFamily): LocalComponentInitialRule {
  if (kind === 'number') return family === 'timer' ? 'duration' : 'nearest-zero';
  if (kind === 'boolean') return 'false';
  if (kind === 'array') return family === 'checklist' ? 'checked' : 'empty-array';
  if (kind === 'number-array') return 'empty-array';
  if (kind === 'null') return 'empty';
  return DEFAULT_INITIAL_BY_FAMILY[family] ?? 'empty';
}

function readPropNameList(
  value: unknown,
  props: Readonly<Record<string, LocalComponentProp>>,
  path: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const list = readNameList(value, path);
  for (const name of list) {
    if (!Object.hasOwn(props, name)) fail(path, `references undeclared prop "${name}".`);
  }
  return list;
}

function readBinding(
  value: unknown,
  props: Readonly<Record<string, LocalComponentProp>>,
  path: string,
  structuralOptions = false,
): LocalComponentBinding {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, BINDING_KEYS, path);
  if (typeof value.kind !== 'string' || !BINDING_KINDS.has(value.kind)) {
    fail(`${path}.kind`, 'must be "string", "number", "boolean", "array", "number-array" or "null".');
  }
  const typedKind = value.kind as LocalComponentBindingKind;
  if (typeof value.family !== 'string' || !FAMILIES.has(value.family)) {
    fail(`${path}.family`, 'must be a supported binding family.');
  }
  const typedFamily = value.family as LocalBindingFamily;
  if (!ALLOWED_FAMILIES[typedKind]?.has(typedFamily)) {
    fail(`${path}.family`, `"${typedFamily}" is not supported for a ${typedKind} binding.`);
  }
  let options: readonly string[] | undefined;
  if (value.options !== undefined) {
    if (typedKind !== 'string') fail(`${path}.options`, 'is only valid for a string binding.');
    if (typedFamily !== 'choice') fail(`${path}.options`, 'requires family "choice".');
    options = readUniqueStrings(value.options, `${path}.options`, {
      max: MAX_LOCAL_SDK_ENUM_VALUES, maxItem: MAX_LOCAL_SDK_NAME_LENGTH, nonEmptyList: true, nonEmptyItem: true,
      message: 'must be a non-empty string array.',
    });
  }
  if (typedKind === 'string' && typedFamily === 'choice' && options === undefined && !structuralOptions) {
    fail(`${path}.options`, 'is required for a choice binding.');
  }
  const bind = readIdentifier(value.bind, `${path}.bind`);
  const initial = readIdentifier(value.initial, `${path}.initial`);
  if (bind === initial) fail(path, '"bind" and "initial" must name different attributes.');
  if (RESERVED_SLOT_NAMES.has(bind) || RESERVED_SLOT_NAMES.has(initial)) fail(path, 'binding attributes cannot use a reserved slot name.');
  if (Object.hasOwn(props, bind) || Object.hasOwn(props, initial)) fail(path, 'binding attributes are reserved and cannot be declared as props.');
  const initialRule = value.initialRule === undefined
    ? defaultInitialRule(typedKind, typedFamily)
    : typeof value.initialRule === 'string' && INITIAL_RULES.has(value.initialRule)
      ? value.initialRule as LocalComponentInitialRule
      : fail(`${path}.initialRule`, 'is not a supported initial rule.');
  if (!initialRulesFor(typedKind, typedFamily).has(initialRule)) {
    fail(`${path}.initialRule`, `is not supported for a ${typedKind} ${typedFamily} binding.`);
  }
  if (value.required !== undefined) readBoolean(value.required, `${path}.required`);
  if (value.exclusive !== undefined) readBoolean(value.exclusive, `${path}.exclusive`);
  if (value.retain !== undefined) readBoolean(value.retain, `${path}.retain`);
  const constraints = value.constraints === undefined ? undefined : readConstraints(value.constraints, props, typedKind, `${path}.constraints`);
  let maxItems: LocalComponentBindingConstraint | undefined;
  if (value.maxItems !== undefined) {
    if (typedKind !== 'array' && typedKind !== 'number-array') fail(`${path}.maxItems`, 'is only valid for array or number-array bindings.');
    maxItems = readConstraint(value.maxItems, `${path}.maxItems`);
    const prop = assertNumberPropRef(maxItems, props, `${path}.maxItems`);
    if (prop?.dynamic === true) fail(`${path}.maxItems`, 'requires a static numeric property.');
    if (!prop && 'literal' in maxItems && (!Number.isInteger(maxItems.literal) || maxItems.literal < 0)) {
      fail(`${path}.maxItems`, 'must be a nonnegative integer.');
    }
  }
  const requiresAttributes = readPropNameList(value.requiresAttributes, props, `${path}.requiresAttributes`);
  const compare = readPropNameList(value.compare, props, `${path}.compare`);
  return {
    kind: typedKind,
    family: typedFamily,
    bind,
    initial,
    initialRule,
    ...(value.required === true ? { required: true } : {}),
    ...(value.exclusive === true ? { exclusive: true } : {}),
    ...(options ? { options } : {}),
    ...(constraints ? { constraints } : {}),
    ...(maxItems ? { maxItems } : {}),
    ...(requiresAttributes ? { requiresAttributes } : {}),
    ...(compare ? { compare } : {}),
    ...(value.retain === false ? { retain: false } : {}),
  };
}

function readDependency(value: unknown, path: string): LocalComponentDependency {
  if (!isPlainRecord(value)) fail(path, 'must be an object.');
  checkKeys(value, DEPENDENCY_KEYS, path);
  const id = readNamespacedId(value.id, `${path}.id`, 'must be a lowercase namespaced id.');
  const version = readOptionalVersionRange(value.version, `${path}.version`, 'must be an exact version or a supported range (exact, ^, ~, >=, <=, >, <).');
  return { id, ...(version ? { version } : {}) };
}

function readRequires(value: unknown): LocalComponentRequires {
  if (!isPlainRecord(value)) fail('requires', 'must be an object.');
  checkKeys(value, REQUIRES_KEYS, 'requires');
  const kernel = readOptionalVersionRange(value.kernel, 'requires.kernel', 'must be a supported kernel version range (exact, ^, ~, >=, <=, >, <).');
  return { ...(kernel ? { kernel } : {}) };
}

function readReplacement(value: unknown, ownId: string): LocalComponentReplacement {
  if (!isPlainRecord(value)) fail('replaces', 'must be an object.');
  checkKeys(value, DEPENDENCY_KEYS, 'replaces');
  const id = readNamespacedId(value.id, 'replaces.id', 'must be a lowercase namespaced id.');
  if (id !== ownId) fail('replaces.id', 'must equal the declaring manifest id.');
  const version = readOptionalVersionRange(value.version, 'replaces.version', 'must be an exact version or a supported range (exact, ^, ~, >=, <=, >, <).');
  return { id, ...(version ? { version } : {}) };
}

function readStyles(value: unknown): readonly string[] {
  if (!Array.isArray(value)) fail('styles', 'must be an array of style-resource ids.');
  if (value.length > MAX_LOCAL_SDK_STYLES) fail('styles', `accepts at most ${MAX_LOCAL_SDK_STYLES} resources.`);
  const seen = new Set<string>();
  return value.map((raw, index) => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LOCAL_SDK_STYLE_ID_LENGTH) {
      fail(`styles[${index}]`, `must be a non-empty string of at most ${MAX_LOCAL_SDK_STYLE_ID_LENGTH} characters.`);
    }
    if (!STYLE_ID.test(raw)) fail(`styles[${index}]`, 'must be a bounded resource id.');
    if (seen.has(raw)) fail('styles', `resource "${raw}" is declared more than once.`);
    seen.add(raw);
    return raw;
  });
}

/**
 * Validate and normalize one component manifest. Unknown fields, unsafe
 * regexes, conflicting prop modes and invalid defaults are rejected; the
 * result is fresh, bounded, JSON-only data.
 */
export function readLocalComponentManifest(value: unknown): LocalComponentDefinition {
  if (typeof value === 'object' && value !== null && validatedDefinitions.has(value)) {
    return value as LocalComponentDefinition;
  }
  if (!isPlainRecord(value)) fail('manifest', 'must be an object.');
  checkKeys(value, TOP_KEYS, 'manifest');
  const id = readNamespacedId(value.id, 'id', 'must be a lowercase namespaced id such as "example/rating".');
  const name = readIdentifier(value.name, 'name');
  const version = value.version;
  if (typeof version !== 'string' || version.length > MAX_LOCAL_SDK_VERSION_LENGTH || !VERSION.test(version)) {
    fail('version', 'must be a semantic version such as 1.0.0.');
  }
  if (value.protocol !== LOCAL_COMPONENT_PROTOCOL) fail('protocol', `must be "${LOCAL_COMPONENT_PROTOCOL}".`);
  if (typeof value.form !== 'string' || !FORMS.has(value.form)) fail('form', 'must be "leaf", "inline" or "container".');
  const form = value.form as LocalComponentForm;
  if (!isPlainRecord(value.props)) fail('props', 'must be an object.');
  const propNames = Object.keys(value.props).sort();
  if (propNames.length > MAX_LOCAL_SDK_PROPS) fail('props', `accepts at most ${MAX_LOCAL_SDK_PROPS} properties.`);
  const props: Record<string, LocalComponentProp> = {};
  for (const propName of propNames) {
    if (DANGEROUS_KEYS.has(propName)) fail('props', `property "${propName}" is not allowed.`);
    if (!NAME.test(propName) || propName.length > MAX_LOCAL_SDK_NAME_LENGTH) fail('props', `property "${propName}" must use lowercase kebab-case.`);
    props[propName] = readProp(value.props[propName], `props.${propName}`);
  }

  let bindings: LocalComponentDefinition['bindings'];
  if (value.bindings !== undefined) {
    if (!isPlainRecord(value.bindings)) fail('bindings', 'must be an object.');
    const bindingKeys = Object.keys(value.bindings);
    if (bindingKeys.length === 0) fail('bindings', 'must declare at least one binding slot.');
    if (bindingKeys.length > MAX_LOCAL_SDK_BINDINGS) fail('bindings', `accepts at most ${MAX_LOCAL_SDK_BINDINGS} slots.`);
    const slots: Record<string, LocalComponentBinding> = {};
    const attributes = new Set<string>();
    const structuralOptions = form === 'container' && Array.isArray(value.rules)
      && value.rules.some((rule) => isPlainRecord(rule) && rule.kind === 'options-body');
    for (const key of bindingKeys) {
      if (DANGEROUS_KEYS.has(key)) fail('bindings', `field "${key}" is not allowed.`);
      if (!SLOT_NAME.test(key)) fail('bindings', `slot "${key}" must be a letter followed by letters or digits.`);
      if (RESERVED_SLOT_NAMES.has(key)) fail('bindings', `slot "${key}" is reserved by the runtime.`);
      const binding = readBinding(value.bindings[key], props, `bindings.${key}`, structuralOptions);
      if (key !== 'value' && (binding.kind !== 'number' || binding.family !== 'number')) {
        fail(`bindings.${key}`, 'numeric named slots support kind "number" with family "number" in this contract.');
      }
      if (key !== 'value' && isPlainRecord(value.bindings[key]) && value.bindings[key].exclusive === false) {
        fail(`bindings.${key}.exclusive`, 'named slots require exclusive ownership in this contract.');
      }
      for (const attribute of [binding.bind, binding.initial]) {
        if (attributes.has(attribute)) fail('bindings', `attribute "${attribute}" is claimed by more than one binding.`);
        attributes.add(attribute);
      }
      slots[key] = key === 'value' ? binding : { ...binding, exclusive: true };
    }
    bindings = slots;
  }

  const children = value.children === undefined ? undefined : readChildren(value.children, form, 'children');
  if (value.children !== undefined && value.structure !== undefined) {
    fail('manifest', 'cannot declare both "children" and "structure"; use "structure".');
  }
  const structure = value.structure !== undefined
    ? readStructure(value.structure, form, 'structure')
    : localStructureFromChildren(children);
  const rules = value.rules === undefined ? undefined : readList(value.rules, 'rules', MAX_LOCAL_SDK_RULES, readRule);
  for (const [index, rule] of (rules ?? []).entries()) {
    if (rule.kind !== 'required-one-of') continue;
    for (const attribute of rule.attributes) {
      if (!Object.hasOwn(props, attribute)) fail(`rules[${index}].attributes`, `refers to undeclared attribute "${attribute}".`);
    }
  }
  const slotRelations = value.slotRelations === undefined ? undefined : readList(value.slotRelations, 'slotRelations', MAX_LOCAL_SDK_BINDINGS, readSlotRelation);
  if (value.legacyHost !== undefined) readBoolean(value.legacyHost, 'legacyHost');
  const capabilities = readCapabilities(value.capabilities, 'capabilities');
  const authoring = value.authoring === undefined ? undefined : readAuthoring(value.authoring, 'authoring');
  const styles = value.styles === undefined ? undefined : readStyles(value.styles);
  const requires = value.requires === undefined ? undefined : readRequires(value.requires);
  const replaces = value.replaces === undefined ? undefined : readReplacement(value.replaces, id);
  let dependencies: readonly LocalComponentDependency[] | undefined;
  if (value.dependencies !== undefined) {
    const seen = new Set<string>();
    dependencies = readList(value.dependencies, 'dependencies', MAX_LOCAL_SDK_DEPENDENCIES, (item, lead) => {
      const dependency = readDependency(item, lead);
      if (seen.has(dependency.id)) fail('dependencies', `"${dependency.id}" is declared more than once.`);
      seen.add(dependency.id);
      return dependency;
    });
  }

  const definition: LocalComponentDefinition = {
    id, name, version, protocol: LOCAL_COMPONENT_PROTOCOL, form, props,
    ...(bindings ? { bindings } : {}),
    ...(children ? { children } : {}),
    ...(structure && !children ? { structure } : {}),
    ...(rules ? { rules } : {}),
    ...(slotRelations ? { slotRelations } : {}),
    ...(value.legacyHost === true ? { legacyHost: true } : {}),
    capabilities,
    ...(authoring ? { authoring } : {}),
    ...(styles ? { styles } : {}),
    ...(requires ? { requires } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(replaces ? { replaces } : {}),
  };
  if (localJsonByteLength(definition) > MAX_LOCAL_SDK_MANIFEST_BYTES) {
    fail('manifest', `serialized size exceeds the ${MAX_LOCAL_SDK_MANIFEST_BYTES}-byte budget.`);
  }
  const frozen = deepFreeze(definition);
  validatedDefinitions.add(frozen);
  return frozen;
}

/** Preserve the broad signature for heterogeneous registries and old helper functions. */
export function defineLocalComponent(input: LocalComponentDefinition): LocalComponentDefinition;
/** Opt in with `defineLocalComponent<typeof props>` for typed React renderers. */
export function defineLocalComponent<const P extends LocalComponentDefinition['props']>(
  input: LocalComponentDefinition & { readonly props: P },
): LocalDeclaredComponent<P>;
export function defineLocalComponent(input: LocalComponentDefinition): LocalComponentDefinition {
  return readLocalComponentManifest(input);
}

/** Validated manifests contain only deeply frozen ordinary data. */
export function isValidatedLocalComponentManifest(value: object): boolean {
  return validatedDefinitions.has(value);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as Record<string, unknown>)[key]);
  return Object.freeze(value);
}

function canonicalProp(prop: LocalComponentProp): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: prop.kind };
  for (const key of CANONICAL_PROP_KEYS) {
    const val = prop[key];
    if (val === undefined || (PROP_TRUE_ONLY.has(key) && val !== true)) continue;
    out[key] = key === 'enum' ? [...(val as readonly string[])] : val;
  }
  return out;
}

function canonicalConstraint(constraint: LocalComponentBindingConstraint): Record<string, unknown> {
  return 'literal' in constraint ? { literal: constraint.literal } : { prop: constraint.prop };
}

function canonicalBinding(binding: LocalComponentBinding): Record<string, unknown> {
  const c = binding.constraints;
  return {
    kind: binding.kind,
    family: binding.family,
    bind: binding.bind,
    initial: binding.initial,
    initialRule: binding.initialRule,
    ...(binding.required === true ? { required: true } : {}),
    ...(binding.exclusive === true ? { exclusive: true } : {}),
    ...(binding.options ? { options: [...binding.options] } : {}),
    ...(c ? { constraints: {
      ...(c.min ? { min: canonicalConstraint(c.min) } : {}),
      ...(c.max ? { max: canonicalConstraint(c.max) } : {}),
      ...(c.step ? { step: canonicalConstraint(c.step) } : {}),
    } } : {}),
    ...(binding.maxItems ? { maxItems: canonicalConstraint(binding.maxItems) } : {}),
    ...(binding.requiresAttributes ? { requiresAttributes: [...binding.requiresAttributes] } : {}),
    ...(binding.compare ? { compare: [...binding.compare] } : {}),
    ...(binding.retain === false ? { retain: false } : {}),
  };
}

function pickCloned(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const val = source[key];
    if (val !== undefined) out[key] = Array.isArray(val) ? val.map((item) => Array.isArray(item) ? [...item] : item) : val;
  }
  return out;
}

/**
 * Deterministic, key-order-independent view of a normalized manifest.
 * Authoring metadata and per-prop descriptions are excluded from compile digests.
 */
export function canonicalLocalComponent(definition: LocalComponentDefinition): unknown {
  const props: Record<string, unknown> = {};
  for (const name of Object.keys(definition.props).sort()) props[name] = canonicalProp(definition.props[name]);
  const bindings: Record<string, unknown> = {};
  for (const name of Object.keys(definition.bindings ?? {}).sort()) bindings[name] = canonicalBinding(definition.bindings![name]);
  const { interactive, static: isStatic, ssr, offline } = definition.capabilities;
  return {
    protocol: definition.protocol,
    id: definition.id,
    name: definition.name,
    version: definition.version,
    form: definition.form,
    props,
    ...(definition.bindings ? { bindings } : {}),
    ...(definition.children
      ? { children: { kind: definition.children.kind, ...(definition.children.required ? { required: true } : {}) } }
      : {}),
    ...(definition.structure ? { structure: pickCloned(definition.structure as unknown as Record<string, unknown>, STRUCTURE_KEYS_ORDERED) } : {}),
    ...(definition.rules ? { rules: definition.rules.map((rule) => {
      const source = rule as unknown as Record<string, unknown>;
      return pickCloned(source, Object.keys(source).sort());
    }) } : {}),
    ...(definition.slotRelations ? { slotRelations: definition.slotRelations.map((r) => ({ ...r })) } : {}),
    capabilities: { interactive, static: isStatic, ssr, offline },
    ...(definition.styles ? { styles: [...definition.styles] } : {}),
    ...(definition.requires?.kernel ? { requires: { kernel: definition.requires.kernel } } : {}),
    ...(definition.dependencies
      ? { dependencies: definition.dependencies.map((item) => ({ ...item })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) }
      : {}),
    ...(definition.replaces
      ? { replaces: { id: definition.replaces.id, ...(definition.replaces.version ? { version: definition.replaces.version } : {}) } }
      : {}),
  };
}

const digestCache = new WeakMap<object, string>();

/** Stable semantic digest of one manifest. */
export function localComponentDigest(definition: LocalComponentDefinition): string {
  const normalized = validatedDefinitions.has(definition) ? definition : readLocalComponentManifest(definition);
  const cached = digestCache.get(normalized);
  if (cached !== undefined) return cached;
  const digest = localHash(JSON.stringify(canonicalLocalComponent(normalized)));
  digestCache.set(normalized, digest);
  return digest;
}

/** Plain requirement record used by compiled documents and export checks. */
export function localComponentRequirement(definition: LocalComponentDefinition): LocalComponentRequirement {
  return Object.freeze({ id: definition.id, name: definition.name, version: definition.version, digest: localComponentDigest(definition) });
}

/** Read-only check used by registry validation and tests. */
export function isLocalComponentName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_LOCAL_SDK_NAME_LENGTH && NAME.test(value);
}

/** Read-only namespaced-id check shared by presets and replacement records. */
export function isLocalComponentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_LOCAL_SDK_ID_LENGTH && ID.test(value);
}
