import type { LocalValue, LocalValueKind, SourceRange } from './runtime-types';

export type KernelComponentForm = 'leaf' | 'inline' | 'container';
export type KernelLabel = 'none' | 'required' | 'optional';

export type KernelInitialRule =
  | 'empty' | 'false' | 'nearest-zero' | 'min' | 'max-step'
  | 'first-option' | 'first-tab' | 'first-step' | 'first-node'
  | 'checked' | 'duration' | 'empty-array' | 'none';

export type KernelChildRule =
  | 'none' | 'any' | 'inline'
  /** Container body delivered as one lazy `rawBody` node; Markdown is never parsed. */
  | 'raw-body' | 'content' | 'table' | 'plot' | 'diagram'
  | 'quiz' | 'options' | 'tabs' | 'steps' | 'components';

export interface KernelPropSchema {
  kind: 'string' | 'number' | 'boolean' | 'enum' | 'table';
  required?: boolean;
  static?: boolean;
  dynamic?: boolean;
  values?: readonly string[];
  enum?: readonly string[];
  /** Also accept finite positive numeric literals as strings for enum props. */
  allowPositiveNumber?: boolean;
  default?: LocalValue;
  integer?: boolean;
  positive?: boolean;
  min?: number;
  max?: number;
  color?: boolean;
  pattern?: string;
  /** Coerce a scalar interpolation to display text instead of requiring a string. */
  coerce?: 'text';
  /** Allow an explicit null default/prop value. */
  nullable?: boolean;
}

export type KernelBindingConstraint = { readonly literal: number } | { readonly prop: string };

export interface KernelBindingSchema {
  kind: LocalValueKind;
  /** Family semantics stay kernel-owned; components do not add new families. */
  family: string;
  /** Attribute that names the public binding (default "bind"). */
  bind: string;
  /** Attribute that supplies an explicit initial value (default "initial"). */
  initial: string;
  initialRule: KernelInitialRule;
  options?: readonly string[];
  constraints?: {
    min?: KernelBindingConstraint;
    max?: KernelBindingConstraint;
    step?: KernelBindingConstraint;
  };
  required?: boolean;
  exclusive?: boolean;
  maxItems?: KernelBindingConstraint;
  /** Register the binding only when every listed attribute is present. */
  requiresAttributes?: readonly string[];
  /** Attributes whose literal/expression must match between shared owners. */
  compare?: readonly string[];
  /** False excludes the binding from state retention (timers, checklists). */
  retain?: boolean;
}

export interface KernelStructure {
  rule: KernelChildRule;
  label?: KernelLabel;
  parents?: readonly string[];
  child?: string;
  children?: readonly string[];
  min?: number;
  max?: number;
  inlineOnly?: boolean;
  noComponents?: boolean;
  valueAttribute?: string;
  generatedPrefix?: string;
  forbidSeparator?: string;
  maxItems?: number;
  /* Tolerant aliases accepted from the registry lowering. */
  items?: readonly string[];
  minItems?: number;
  maxItemsCount?: number;
  valuePrefix?: string;
  markdown?: 'inline' | 'block' | 'any';
  allowComponents?: boolean;
  single?: 'markdown-table' | 'formula-block';
  content?: 'markdown' | 'task-list';
}

export type KernelRule =
  /* attribute relations */
  | { kind: 'required-one-of'; attributes: readonly string[] }
  | { kind: 'numeric-range'; min?: string; max?: string; step?: string; order?: 'nondecreasing' | 'increasing'; integer?: string; positiveInteger?: string }
  | { kind: 'text-length'; min?: string; max?: string }
  | { kind: 'date-bounds'; min?: string; max?: string; required?: string }
  | { kind: 'nonempty'; attribute: string }
  | { kind: 'progress-bounds'; value: string; max: string; defaultMax: number }
  | { kind: 'timer-duration'; attribute: string; default: number }
  | { kind: 'option-count'; max?: string }
  | { kind: 'selection-requires'; key: string; attributes: readonly string[] }
  /* body / children */
  | { kind: 'inline-body'; strict?: boolean }
  | { kind: 'no-components' }
  | { kind: 'single-table'; fallbackSingle?: boolean }
  | { kind: 'math-body' }
  | { kind: 'options-body'; child: string; valueAttribute: string; unique: boolean; max?: number; forbidSeparator?: string }
  | { kind: 'value-sequence'; child: string; valueAttribute: string; min: number; generatedPrefix: string; unique: boolean; duplicateCode?: string }
  | { kind: 'only-children'; children: readonly string[]; min: number; max?: number; maxCode?: string; onlyCode?: string }
  | { kind: 'diagram-body'; node: string; edge: string; id: string; from: string; to: string; label?: string }
  | { kind: 'quiz-body'; type: string; answer: string; tolerance: string; child: string; valueAttribute: string; max?: number }
  | { kind: 'checklist-body'; itemLimit: number }
  /* expression scopes */
  | { kind: 'dynamic-constraints'; attributes: readonly string[] }
  | { kind: 'require-full-interpolation'; attributes: readonly string[] }
  | { kind: 'scoped-expressions'; attributes: readonly string[]; scope: 'row' | 'validation' }
  | { kind: 'row-values'; rows: string; key: string; child: string; childValue: string }
  | { kind: 'validation-rule'; when: string; fields: string; message: string; placement: 'container' | 'prose'; max: number }
  /* navigation */
  | { kind: 'anchor'; id: string }
  | { kind: 'navigation'; target: string }
  /* data / visuals */
  | {
      kind: 'data-table';
      rows: string; key: string; child: string; childValue: string; label: string;
      maxRows: string; defaultMaxRows: number; documentRows: number; documentCells: number; maxColumns: number;
    }
  | { kind: 'plot-math'; min: string; max: string; samples: string; samplesAlias?: string; curves: number; points: number }
  | { kind: 'chart-table'; chartKind: string; x: string; y: string }
  | { kind: 'timeline-table'; headerSets: readonly (readonly string[])[] }
  | { kind: 'table-selection'; key: string; bindings: readonly string[] }
  /* state / dependencies */
  | { kind: 'retain'; value: boolean }
  | { kind: 'self-binding-read'; mode: 'always' | 'attribute'; attribute?: string }
  | { kind: 'inline-math-reads' }
  /* runtime value rules */
  | { kind: 'value-date'; min?: string; max?: string; required?: string }
  | { kind: 'value-length'; min?: string; max?: string; email?: string; emailType?: string }
  | { kind: 'value-email'; type?: string; value?: string }
  | { kind: 'value-required'; required: string };

export interface KernelSlotRelation {
  readonly lower: string;
  readonly upper: string;
}

/** Legacy `LocalComponentSchema.slots` entry shape, kept for compatibility. */
export interface KernelLegacySlot {
  readonly name: string;
  readonly bind: string;
  readonly initial: string;
  readonly kind: LocalValueKind;
  readonly family: string;
  readonly exclusive?: boolean;
  readonly initialRule?: string;
}

/** Structural view of a component schema the kernel needs. */
export interface KernelComponentSchema {
  name: string;
  form: KernelComponentForm;
  props: Readonly<Record<string, KernelPropSchema>>;
  /** Compatibility view: the scalar `value` binding. */
  binding?: KernelBindingSchema;
  /** Record of scalar and named-slot bindings. */
  bindings?: Readonly<Record<string, KernelBindingSchema>>;
  /** Compatibility view of named slots. */
  slots?: readonly KernelLegacySlot[];
  structure?: KernelStructure;
  rules?: readonly KernelRule[];
  slotRelations?: readonly KernelSlotRelation[];
  /** Legacy compatibility projections. */
  childRule?: string;
  label?: KernelLabel;
  parent?: readonly string[];
  initialRule?: string;
  /** Diagnostic profile for phase-one host/config input adapters. */
  legacyHost?: boolean;
}

/** The single normalized component model consumed by the compiler and runtime. */
export interface NormalizedComponent {
  readonly name: string;
  readonly form: KernelComponentForm;
  readonly props: Readonly<Record<string, KernelPropSchema>>;
  readonly bindings: Readonly<Record<string, KernelBindingSchema>>;
  readonly structure: KernelStructure;
  readonly rules: readonly KernelRule[];
  readonly slotRelations: readonly KernelSlotRelation[];
  readonly legacyHost: boolean;
}

export interface KernelDefinitionFields {
  readonly structure?: KernelStructure;
  readonly rules?: readonly KernelRule[];
  readonly bindings?: Readonly<Record<string, KernelBindingSchema>>;
  readonly slotRelations?: readonly KernelSlotRelation[];
  readonly legacyHost?: boolean;
}

function normalizeBinding(
  binding: KernelBindingSchema,
  name: string,
  fallbackRule?: KernelInitialRule,
): KernelBindingSchema {
  const legacy = binding as KernelBindingSchema & { readonly min?: number; readonly max?: number; readonly step?: number };
  const hasLegacyBounds = legacy.min !== undefined || legacy.max !== undefined || legacy.step !== undefined;
  const constraints = binding.constraints ?? (hasLegacyBounds ? {
    ...(legacy.min !== undefined ? { min: { literal: legacy.min } } : {}),
    ...(legacy.max !== undefined ? { max: { literal: legacy.max } } : {}),
    ...(legacy.step !== undefined ? { step: { literal: legacy.step } } : {}),
  } : undefined);
  const family = binding.family
    ?? (binding.kind === 'number' ? 'number'
      : binding.kind === 'boolean' ? 'boolean'
        : binding.kind === 'array' ? 'multi-select'
          : binding.options?.length ? 'choice' : 'text');
  const defaultRule: KernelInitialRule = name === 'value'
    ? (binding.kind === 'boolean' ? 'false' : binding.kind === 'number' ? 'nearest-zero' : 'empty')
    : 'nearest-zero';
  return {
    ...binding,
    family,
    bind: binding.bind ?? 'bind',
    initial: binding.initial ?? 'initial',
    initialRule: binding.initialRule ?? fallbackRule ?? defaultRule,
    ...(constraints ? { constraints } : {}),
  };
}

/** The scalar `value` binding of a normalized component. */
export const kernelValueBinding = (schema: NormalizedComponent): KernelBindingSchema | undefined =>
  schema.bindings.value;

/** Named slot bindings in declaration order, excluding `value`. */
export const kernelSlotBindings = (
  schema: NormalizedComponent,
): readonly (KernelBindingSchema & { slot: string })[] =>
  Object.entries(schema.bindings)
    .filter(([name]) => name !== 'value')
    .map(([slot, binding]) => ({ ...binding, slot }));

/** Declared order relations between slots (e.g. range start <= end). */
export const kernelSlotRelations = (schema: NormalizedComponent): readonly KernelSlotRelation[] =>
  schema.slotRelations;

/** Structure of a normalized component. */
export const kernelStructure = (schema: NormalizedComponent): KernelStructure => schema.structure;

export const kernelRules = (schema: KernelComponentSchema): readonly KernelRule[] => schema.rules ?? [];

export const kernelRule = <K extends KernelRule['kind']>(
  schema: KernelComponentSchema,
  kind: K,
): Extract<KernelRule, { kind: K }> | undefined =>
  kernelRules(schema).find((rule): rule is Extract<KernelRule, { kind: K }> => rule.kind === kind);

export const kernelRulesOf = <K extends KernelRule['kind']>(
  schema: KernelComponentSchema,
  kind: K,
): Extract<KernelRule, { kind: K }>[] =>
  kernelRules(schema).filter((rule): rule is Extract<KernelRule, { kind: K }> => rule.kind === kind);

/** Phase-one manifest input adapters keep their diagnostic wording. */
export const kernelUsesLegacyDiagnostics = (schema: KernelComponentSchema): boolean =>
  schema.legacyHost === true;

function addBindingAttrs(props: Record<string, KernelPropSchema>, binding: KernelBindingSchema): void {
  if (!Object.hasOwn(props, binding.bind)) props[binding.bind] = { kind: 'string', static: true };
  if (!Object.hasOwn(props, binding.initial)) {
    const kind = binding.kind === 'number' || binding.kind === 'boolean' ? binding.kind : 'string';
    props[binding.initial] = { kind, static: true };
  }
}

/** Merge compatibility schema with phase-two fields and synthesize binding-owned attributes. */
export function kernelSchemaFor(
  schema: KernelComponentSchema,
  definition?: KernelDefinitionFields,
): KernelComponentSchema {
  const props: Record<string, KernelPropSchema> = { ...schema.props };
  const bindings = definition?.bindings ?? schema.bindings;
  const scalar = bindings?.value ?? schema.binding;
  const slotBindings: readonly KernelBindingSchema[] = bindings
    ? Object.entries(bindings).filter(([name]) => name !== 'value').map(([, b]) => b)
    : (schema.slots ?? []).map((slot) => ({
        kind: slot.kind,
        family: slot.family,
        bind: slot.bind,
        initial: slot.initial,
        initialRule: (slot.initialRule as KernelInitialRule | undefined) ?? 'nearest-zero',
      }));
  if (scalar) {
    addBindingAttrs(props, scalar);
    if (!Object.hasOwn(props, 'disabled')) props.disabled = { kind: 'boolean', dynamic: true, default: false };
  }
  for (const b of slotBindings) addBindingAttrs(props, b);
  const structure = definition?.structure ?? schema.structure;
  const rules = definition?.rules ?? schema.rules;
  const slotRelations = definition?.slotRelations ?? schema.slotRelations;
  return {
    ...schema,
    props,
    ...(structure ? { structure } : {}),
    ...(rules ? { rules } : {}),
    ...(bindings ? { bindings } : {}),
    ...(slotRelations ? { slotRelations } : {}),
    ...(definition?.legacyHost === true || schema.legacyHost === true ? { legacyHost: true } : {}),
  };
}

/** Normalize one component at the configuration entry. */
export function normalizeComponent(
  schema: KernelComponentSchema,
  definition?: KernelDefinitionFields,
): NormalizedComponent {
  const merged = kernelSchemaFor(schema, definition);
  const bindings: Record<string, KernelBindingSchema> = {};
  const inputBindings = definition?.bindings ?? schema.bindings;
  if (inputBindings) {
    for (const [name, b] of Object.entries(inputBindings)) {
      bindings[name] = normalizeBinding(b, name, name === 'value' ? schema.initialRule as KernelInitialRule | undefined : undefined);
    }
  } else if (schema.binding) {
    bindings.value = normalizeBinding(schema.binding, 'value', schema.initialRule as KernelInitialRule | undefined);
  }
  for (const slot of schema.slots ?? []) {
    if (bindings[slot.name] !== undefined) continue;
    bindings[slot.name] = normalizeBinding({
      kind: slot.kind,
      family: slot.family,
      bind: slot.bind,
      initial: slot.initial,
      ...(slot.exclusive !== undefined ? { exclusive: slot.exclusive } : {}),
      ...(slot.initialRule !== undefined ? { initialRule: slot.initialRule as KernelInitialRule } : {}),
    } as KernelBindingSchema, slot.name);
  }
  const props: Record<string, KernelPropSchema> = {};
  for (const [name, prop] of Object.entries(merged.props)) {
    const values = prop.values ?? prop.enum;
    if (values === undefined) { props[name] = prop; continue; }
    const { enum: _enum, ...rest } = prop;
    props[name] = { ...rest, values };
  }
  const structure: KernelStructure = merged.structure ?? {
    rule: (merged.childRule as KernelChildRule | undefined)
      ?? (merged.form === 'leaf' ? 'none' : merged.form === 'inline' ? 'inline' : 'any'),
    label: merged.label ?? 'none',
    ...(merged.parent ? { parents: merged.parent } : {}),
  };
  return Object.freeze({
    name: merged.name,
    form: merged.form,
    props: Object.freeze(props),
    bindings: Object.freeze(bindings),
    structure,
    rules: merged.rules ?? [],
    slotRelations: merged.slotRelations ?? [],
    legacyHost: merged.legacyHost === true,
  });
}

export interface KernelAttrState {
  raw: string;
  value?: LocalValue;
  dynamic: boolean;
  expression?: string;
  offset: number;
  expressionOffset?: number;
}

export type KernelAttrMap = Record<string, KernelAttrState>;

export interface KernelDiagnosticIssue {
  code: string;
  message: string;
  start: number;
  end?: number;
  key: string;
  params?: Readonly<Record<string, string | number | boolean | null>>;
}

function staticAttr<T extends 'number' | 'string'>(
  schema: KernelComponentSchema,
  attrs: KernelAttrMap,
  name: string | undefined,
  kind: T,
): (T extends 'number' ? number : string) | undefined {
  if (name === undefined) return undefined;
  const info = attrs[name];
  const val = info ? (info.dynamic ? undefined : info.value) : schema.props[name]?.default;
  return typeof val === kind ? val as T extends 'number' ? number : string : undefined;
}

const attrOffset = (attrs: KernelAttrMap, fallback: number, name?: string): number =>
  name === undefined ? fallback : attrs[name]?.offset ?? fallback;

/** Evaluate the declarative attribute-relation rules of one component. */
export function kernelAttributeIssues(
  schema: KernelComponentSchema,
  attrs: KernelAttrMap,
  nodeRange: SourceRange,
): KernelDiagnosticIssue[] {
  const issues: KernelDiagnosticIssue[] = [];
  const component = schema.name;
  const report = (
    code: string,
    message: string,
    start: number,
    key: string,
    params?: Readonly<Record<string, string | number | boolean | null>>,
  ): void => {
    issues.push({ code, message, start, key, ...(params ? { params } : {}) });
  };

  for (const rule of kernelRules(schema)) {
    switch (rule.kind) {
      case 'required-one-of': {
        if (rule.attributes.some((attr) => Object.hasOwn(attrs, attr))) break;
        const attributes = rule.attributes.join(', ');
        issues.push({
          code: 'local.attribute.required',
          key: 'attribute.requiredOneOf',
          message: `Component <${component}> requires at least one of: ${attributes}.`,
          start: nodeRange.start,
          end: nodeRange.end,
          params: { component, attributes },
        });
        break;
      }
      case 'numeric-range': {
        const min = staticAttr(schema, attrs, rule.min, 'number');
        const max = staticAttr(schema, attrs, rule.max, 'number');
        if (min !== undefined && max !== undefined && (rule.order === 'increasing' ? !(min < max) : min > max)) {
          const inc = rule.order === 'increasing';
          report(
            'local.constraint',
            inc ? `${component} ${rule.min ?? 'min'} must be less than ${rule.max ?? 'max'}.` : `Component <${component}> min cannot exceed max.`,
            attrOffset(attrs, nodeRange.start, rule.min),
            inc ? 'local.constraint.plot-range' : 'local.constraint.number-min-max',
            inc ? undefined : { component },
          );
        }
        const step = staticAttr(schema, attrs, rule.step, 'number');
        if (step !== undefined && (!(step > 0) || !Number.isFinite(step))) {
          report('local.constraint', `Component <${component}> step must be greater than 0.`, attrOffset(attrs, nodeRange.start, rule.step), 'local.constraint.number-step', { component });
        }
        const intVal = staticAttr(schema, attrs, rule.integer, 'number');
        if (rule.integer !== undefined && intVal !== undefined && !Number.isInteger(intVal)) {
          report('local.constraint', `Attribute ${rule.integer} must be a whole number.`, attrOffset(attrs, nodeRange.start, rule.integer), 'local.constraint.integer', { name: rule.integer, component });
        }
        const posVal = staticAttr(schema, attrs, rule.positiveInteger, 'number');
        if (rule.positiveInteger !== undefined && posVal !== undefined && (!Number.isInteger(posVal) || posVal <= 0)) {
          report('local.constraint', `Attribute ${rule.positiveInteger} must be a positive whole number.`, attrOffset(attrs, nodeRange.start, rule.positiveInteger), 'local.constraint.positive-integer', { name: rule.positiveInteger, component });
        }
        break;
      }
      case 'text-length': {
        const minimum = staticAttr(schema, attrs, rule.min, 'number') ?? 0;
        const maximum = staticAttr(schema, attrs, rule.max, 'number');
        if (maximum !== undefined && maximum < minimum) {
          report('local.constraint', 'max-length cannot be less than min-length.', attrOffset(attrs, nodeRange.start, rule.max), 'local.constraint.length-order');
        }
        break;
      }
      case 'date-bounds': {
        const min = staticAttr(schema, attrs, rule.min, 'string');
        const max = staticAttr(schema, attrs, rule.max, 'string');
        if (min !== undefined && !isKernelDate(min)) {
          report('local.attribute.type', `Date lower bound ${min} is not a valid YYYY-MM-DD.`, attrOffset(attrs, nodeRange.start, rule.min), 'local.attribute.type.date-lower', { value: min });
        }
        if (max !== undefined && !isKernelDate(max)) {
          report('local.attribute.type', `Date upper bound ${max} is not a valid YYYY-MM-DD.`, attrOffset(attrs, nodeRange.start, rule.max), 'local.attribute.type.date-upper', { value: max });
        }
        if (min && max && min > max) {
          report('local.constraint', 'Date min cannot be later than max.', attrOffset(attrs, nodeRange.start, rule.min), 'local.constraint.date-order');
        }
        break;
      }
      case 'nonempty': {
        const info = attrs[rule.attribute];
        if (!info || info.dynamic) break;
        const text = typeof info.value === 'string' ? info.value : String(info.raw ?? '');
        if (!text.trim()) {
          report('local.constraint', `Attribute ${rule.attribute} of <${component}> cannot be empty.`, info.offset, `local.constraint.${component}-${rule.attribute}`, { name: rule.attribute, component });
        }
        break;
      }
      case 'progress-bounds': {
        const max = staticAttr(schema, attrs, rule.max, 'number') ?? rule.defaultMax;
        const info = attrs[rule.value];
        if (info && !info.dynamic && typeof info.value === 'number' && (info.value < 0 || info.value > max)) {
          report('local.constraint', `progress value must be between 0 and ${max}, got ${info.value}.`, info.offset, 'local.constraint.progress-range', { max, value: info.value });
        }
        break;
      }
      case 'timer-duration': {
        const duration = staticAttr(schema, attrs, rule.attribute, 'number') ?? rule.default;
        if (!Number.isInteger(duration) || duration <= 0) {
          report('local.constraint', 'timer duration must be a positive whole number of seconds.', attrOffset(attrs, nodeRange.start, rule.attribute), 'local.constraint.timer-duration');
        }
        break;
      }
      case 'option-count': {
        const maximum = staticAttr(schema, attrs, rule.max, 'number');
        if (maximum !== undefined && (!Number.isInteger(maximum) || maximum < 0)) {
          report('local.constraint', `${component} ${rule.max} must be a nonnegative whole number.`, attrOffset(attrs, nodeRange.start, rule.max), `local.constraint.${component}`);
        }
        break;
      }
      case 'selection-requires': {
        if (Object.hasOwn(attrs, rule.key)) break;
        for (const attr of rule.attributes) {
          const info = attrs[attr];
          if (info) {
            report('local.selection.key', `<${component}> ${attr} requires a key attribute naming the selection column.`, info.offset, 'local.selection.key.required', { component, name: attr });
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return issues;
}

const DISPLAY_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** A bounded YYYY-MM-DD check independent of the compiler's date helpers. */
export function isKernelDate(value: string): boolean {
  if (value === '') return true;
  const match = DISPLAY_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0);
  return day <= DAYS_IN_MONTH[month - 1] + (leap ? 1 : 0);
}

export interface KernelNumericConstraints {
  min?: number;
  max?: number;
  step: number;
  dynamicMin?: string;
  dynamicMax?: string;
}

function constraintLiteral(
  schema: KernelComponentSchema,
  attrs: KernelAttrMap,
  constraint: KernelBindingConstraint | undefined,
): number | undefined {
  if (constraint === undefined) return undefined;
  if ('literal' in constraint) return constraint.literal;
  return staticAttr(schema, attrs, constraint.prop, 'number');
}

/** Effective numeric constraints of a binding. */
export function kernelNumericConstraints(
  schema: KernelComponentSchema,
  binding: KernelBindingSchema,
  attrs: KernelAttrMap,
): KernelNumericConstraints {
  const c = binding.constraints;
  if (!c) return { step: 1 };
  const min = constraintLiteral(schema, attrs, c.min);
  const max = constraintLiteral(schema, attrs, c.max);
  const step = constraintLiteral(schema, attrs, c.step) ?? 1;
  const dynamicOf = (constraint?: KernelBindingConstraint): string | undefined => {
    if (!constraint || !('prop' in constraint)) return undefined;
    const info = attrs[constraint.prop];
    return info?.dynamic ? (info.expression ?? '').trim() : undefined;
  };
  const dynamicMin = dynamicOf(c.min);
  const dynamicMax = dynamicOf(c.max);
  return {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    step: step > 0 ? step : 1,
    ...(dynamicMin !== undefined ? { dynamicMin } : {}),
    ...(dynamicMax !== undefined ? { dynamicMax } : {}),
  };
}

/** Resolve a `maxItems` constraint to a literal cap. */
export const kernelMaxItems = (
  schema: KernelComponentSchema,
  binding: KernelBindingSchema,
  attrs: KernelAttrMap,
): number | undefined => constraintLiteral(schema, attrs, binding.maxItems);

/** Bounds are compatible only when both sides are the same literal or expression. */
export function kernelSameNumericBound(a: KernelNumericConstraints, b: KernelNumericConstraints, bound: 'min' | 'max'): boolean {
  const dynamicA = bound === 'min' ? a.dynamicMin : a.dynamicMax;
  const dynamicB = bound === 'min' ? b.dynamicMin : b.dynamicMax;
  return dynamicA !== undefined || dynamicB !== undefined ? dynamicA === dynamicB : a[bound] === b[bound];
}

export function kernelDescribeConstraints(c: KernelNumericConstraints): string {
  const fmt = (dyn: string | undefined, lit: number | undefined, inf: string) =>
    dyn !== undefined ? `{{ ${dyn} }}` : lit === undefined ? inf : String(lit);
  return `[${fmt(c.dynamicMin, c.min, '-∞')}, ${fmt(c.dynamicMax, c.max, '∞')}] / ${c.step}`;
}

export function kernelOnStep(value: number, base: number, step: number): boolean {
  const q = (value - base) / step;
  return Math.abs(q - Math.round(q)) <= 1e-9 * Math.max(1, Math.abs(q));
}

export function kernelNearestZero(min: number | undefined, max: number | undefined, step: number): number | null {
  const base = min ?? 0;
  const lower = min === undefined ? Number.NEGATIVE_INFINITY : Math.ceil((min - base) / step);
  const upper = max === undefined ? Number.POSITIVE_INFINITY : Math.floor((max - base) / step);
  if (lower > upper) return null;
  const target = -base / step;
  let best: number | null = null;
  for (const candidate of [Math.floor(target), Math.ceil(target)]) {
    const index = Math.min(upper, Math.max(lower, candidate));
    if (!Number.isFinite(index)) continue;
    if (best === null) { best = index; continue; }
    const value = base + index * step;
    const current = base + best * step;
    if (Math.abs(value) < Math.abs(current) || (Math.abs(value) === Math.abs(current) && value < current)) best = index;
  }
  if (best === null) return null;
  const value = base + best * step;
  return (min !== undefined && value < min) || (max !== undefined && value > max) ? null : value;
}

/** Derive the default initial value for any binding without tag names. */
export function kernelDefaultInitial(
  rule: KernelInitialRule,
  constraints: KernelNumericConstraints | undefined,
  options: readonly string[],
): { value: LocalValue } | { error: 'no-step' | 'cannot-derive' } {
  const local = constraints ?? { step: 1 };
  switch (rule) {
    case 'empty':
    case 'none':
      return { value: '' };
    case 'false':
      return { value: false };
    case 'min':
      return { value: constraints?.min ?? 0 };
    case 'duration':
      return { value: constraints?.max ?? 60 };
    case 'first-option':
    case 'first-tab':
    case 'first-step':
    case 'first-node':
      return { value: options[0] ?? '' };
    case 'checked':
    case 'empty-array':
      return { value: [] };
    case 'nearest-zero': {
      const value = kernelNearestZero(local.min, local.max, local.step);
      return value === null ? { error: 'no-step' } : { value };
    }
    case 'max-step': {
      const base = local.min ?? 0;
      const value = base + Math.max(0, Math.floor(((local.max ?? base) - base) / local.step + 1e-9)) * local.step;
      return { value: Math.min(local.max ?? value, Math.max(local.min ?? value, value)) };
    }
    default:
      return { error: 'cannot-derive' };
  }
}

export type KernelProjectionKind = 'options' | 'tabs' | 'steps' | 'selection' | 'diagram-nodes' | 'checklist';

const PROJECTION_BY_FAMILY: Readonly<Record<string, KernelProjectionKind>> = {
  choice: 'options', 'multi-select': 'options', tabs: 'tabs', steps: 'steps',
  selection: 'selection', diagram: 'diagram-nodes', checklist: 'checklist',
};

/** Binding family -> projection kind. Family semantics are kernel-owned. */
export const kernelProjectionForFamily = (family: string): KernelProjectionKind | undefined =>
  Object.hasOwn(PROJECTION_BY_FAMILY, family) ? PROJECTION_BY_FAMILY[family] : undefined;
