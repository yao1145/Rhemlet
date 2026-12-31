import {
  DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH,
  DEFAULT_MAX_LOCAL_PARSE_WORK,
  DEFAULT_MAX_LOCAL_RAW_BODY_CHARS,
  DEFAULT_MAX_LOCAL_SYNTAX_NODES,
  MAX_LOCAL_HOST_COMPONENTS,
  MAX_LOCAL_HOST_ENUM_VALUES,
  MAX_LOCAL_HOST_NAME_LENGTH,
  MAX_LOCAL_HOST_PATTERN_LENGTH,
  MAX_LOCAL_RAW_BODY_CHARS,
} from '../../contracts/limits';
import { LOCAL_KERNEL_DECLARATIONS, type LocalComponentSchema } from '../../contracts/schema-core';
import { LOCAL_HTML_NAMES } from '../../contracts/html-names';
import { MAX_LOCAL_SDK_PATTERN_LENGTH } from '../../sdk/manifest';
import { isSafeLocalPattern } from '../../sdk/pattern';
import { localComponentHostBinding } from '../../sdk/props';
import { normalizedComponentFromDefinition } from '../../sdk/registry-core';
import {
  normalizeComponent,
  type KernelStructure,
  type NormalizedComponent,
} from '../../contracts/component-kernel';
import { NO_PARSER_CAPABILITIES, type LocalParserCapabilities } from '../parsing/parser-capabilities';
import { MINIMAL_PRESET_ID } from '../../presets/identity';
import { unmountedOfficialLeafTags } from './official-leaf-syntax';
import { LEGACY_CONFIG_PROTOCOL_V2 } from '../../sdk/version';
import { DEFAULT_COMPILER_PRESET, compilerDefaultAssembly, readCompilerConfig } from '../../sdk/compiler-config';
import { DEFAULT_CAPABILITY_POLICY } from './capability-policy';
import type { LocalComponentDefinition, LocalComponentProp, LocalConfig } from '../../sdk/types';
import type {
  LocalCompileOptions,
  LocalHostBindingSchema,
  LocalHostComponentForm,
  LocalHostComponentSchema,
  LocalHostPropKind,
  LocalHostPropSchema,
  LocalHtmlPolicy,
  LocalSourcePhase,
} from '../types';

import { LOCAL_HTML_FLAGS } from './option-wire-flags';
export { LOCAL_HTML_FLAGS, LOCAL_RECOVERY_STRATEGY_VERSION, type LocalHtmlFlag } from './option-wire-flags';

import { readEmbedding } from './embedding';
import { declaresExpressions, readDocumentExpressionOption, type AnyLocalDocumentExpressionContract } from '../../sdk/document-expressions';

export type LocalOptionCheck =
  | {
      ok: true;
      /** Validated syntax-node budget for this compilation. */
      maxSyntaxNodes: number;
      /** Validated deterministic parser work budget, in abstract units. */
      maxParseWork: number;
      /** Validated nested Markdown container depth budget. */
      maxMarkdownDepth: number;
      /** Validated raw container body budget, in UTF-16 code units. */
      maxRawBodyChars: number;
      /** Effective source phase; omitted keeps final-compilation semantics. */
      sourcePhase?: LocalSourcePhase;
      /** Effective HTML policy; every flag is false by default. */
      html: LocalHtmlPolicy;
      /** Render ordinary Markdown soft line breaks as `break` nodes. */
      markdownBreaks: boolean;
      embedding: NonNullable<ReturnType<typeof readEmbedding>>;
      /** Defaults to `true`; `false` enables isolated recovery. */
      strict: boolean;
      documentExpressions?: AnyLocalDocumentExpressionContract;
      hostComponents: readonly LocalHostComponentSchema[];
      hostByName: ReadonlyMap<string, LocalHostComponentSchema>;
      config?: LocalConfig;
      sdkByName: ReadonlyMap<string, LocalComponentDefinition>;
      registry: readonly LocalComponentDefinition[];
      componentByName: ReadonlyMap<string, LocalComponentDefinition>;
      schemaByName: ReadonlyMap<string, NormalizedComponent>;
      defaultComponentNames: ReadonlySet<string>;
      unmountedLeafNames: ReadonlySet<string>;
      externalComponentNames: ReadonlySet<string>;
      legacyHostNames: ReadonlySet<string>;
      componentConfigKey: string;
      legacyComponentConfigKey?: string;
      preset?: { readonly id: string; readonly version: string };
      capabilities: LocalParserCapabilities;
    }
  | { ok: false; message: string; key: string; detail?: string };

/** Assembly services injected by the caller. */
export interface LocalOptionSources {
  readonly defaults: readonly LocalComponentDefinition[];
  readonly preset?: { readonly id: string; readonly version: string };
  readonly defaultConfigKey: string;
  readonly defaultLegacyKeys: LocalConfig['legacyKeys'];
  readonly readConfig: (value: unknown, defaults: readonly LocalComponentDefinition[]) => LocalConfig;
  readonly configKey: (config: LocalConfig) => string;
  readonly capabilities?: LocalParserCapabilities;
}

const STANDARD_PRESET = DEFAULT_COMPILER_PRESET;
const HOST_COMPONENTS_KEY = 'local.options.invalid.host-components';
const HOST_BODY_KEY = 'local.options.invalid.host-body';
const HOST_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const HOST_PROP_KINDS: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'enum', 'table']);
const HOST_FORMS: ReadonlySet<string> = new Set(['leaf', 'inline', 'container']);
const HOST_BINDING_KINDS: ReadonlySet<string> = new Set(['string', 'number', 'boolean']);
const HOST_BINDING_FIELDS = new Set(['kind', 'initialRule', 'min', 'max', 'step', 'options', 'exclusive']);
const HOST_INITIAL_RULES = new Set(['empty', 'false', 'nearest-zero', 'min', 'first-option']);
/** Attributes a host binding owns implicitly; host props may not redeclare them. */
const HOST_BINDING_ATTRIBUTES = new Set(['bind', 'initial', 'disabled']);

const LIMIT_SPECS = {
  maxSyntaxNodes: { key: 'local.options.invalid.max-syntax-nodes', fallback: DEFAULT_MAX_LOCAL_SYNTAX_NODES },
  maxParseWork: { key: 'local.options.invalid.max-parse-work', fallback: DEFAULT_MAX_LOCAL_PARSE_WORK },
  maxMarkdownDepth: { key: 'local.options.invalid.max-markdown-depth', fallback: DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH },
  maxRawBodyChars: {
    key: 'local.options.invalid.max-raw-body-chars',
    fallback: DEFAULT_MAX_LOCAL_RAW_BODY_CHARS,
    max: MAX_LOCAL_RAW_BODY_CHARS,
  },
} as const;
type LimitKey = keyof typeof LIMIT_SPECS;

type OptionError = { ok: false; message: string; key: string; detail?: string };
type HostError = { ok: false; message: string; key: string; detail: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasDefined = (record: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(record, key) && record[key] !== undefined;

const invalidHost = (detail: string, key = HOST_COMPONENTS_KEY): HostError => ({
  ok: false,
  message: `Compile option hostComponents is invalid: ${detail}`,
  key,
  detail,
});

function readOptionalBoolean(
  record: Record<string, unknown>,
  name: string,
  key: string,
  fallback: boolean,
): { ok: true; value: boolean } | OptionError {
  if (!hasDefined(record, name)) return { ok: true, value: fallback };
  const value = record[name];
  return typeof value === 'boolean'
    ? { ok: true, value }
    : { ok: false, message: `Compile option ${name} must be a boolean.`, key };
}

function readLimit(limits: Record<string, unknown>, name: LimitKey): { ok: true; value: number } | OptionError {
  const spec = LIMIT_SPECS[name];
  if (!hasDefined(limits, name)) return { ok: true, value: spec.fallback };
  const value = limits[name];
  const max = 'max' in spec ? spec.max : undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    const suffix = max !== undefined ? ` no greater than ${max}` : '';
    return {
      ok: false,
      message: `Compile option limits.${name} must be a positive safe integer${suffix}.`,
      key: spec.key,
    };
  }
  return { ok: true, value };
}

function readUniqueStringArray(
  values: unknown,
  label: string,
  itemLabel: string,
  rejectEmpty: boolean,
): { ok: true; values: string[] } | HostError {
  if (!Array.isArray(values) || values.length === 0) {
    return invalidHost(`${label} must be a non-empty string array.`);
  }
  if (values.length > MAX_LOCAL_HOST_ENUM_VALUES) {
    return invalidHost(`${label} accepts at most ${MAX_LOCAL_HOST_ENUM_VALUES} values.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || (rejectEmpty && item === '')) {
      return invalidHost(`${label} must be a non-empty string array.`);
    }
    if (item.length > MAX_LOCAL_HOST_NAME_LENGTH) {
      return invalidHost(`${itemLabel} exceeds the ${MAX_LOCAL_HOST_NAME_LENGTH}-character limit.`);
    }
    if (seen.has(item)) return invalidHost(`${itemLabel} "${item}" is declared more than once.`);
    seen.add(item);
    out.push(item);
  }
  return { ok: true, values: out };
}

/** Validate and rebuild one optional host binding declaration. */
function readHostBinding(
  raw: unknown,
  lead: string,
): { ok: true; binding: LocalHostBindingSchema | undefined } | HostError {
  if (raw === undefined) return { ok: true, binding: undefined };
  if (!isRecord(raw)) return invalidHost(`${lead} "binding" must be an object.`);
  for (const key of Object.keys(raw)) {
    if (!HOST_BINDING_FIELDS.has(key)) return invalidHost(`${lead} "binding" has unknown field "${key}".`);
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !HOST_BINDING_KINDS.has(kind)) {
    const shown = typeof kind === 'string' ? `"${kind}"` : String(kind);
    return invalidHost(`${lead} "binding.kind" has unsupported kind ${shown}.`);
  }
  const binding: {
    kind: 'string' | 'number' | 'boolean';
    initialRule?: 'empty' | 'false' | 'nearest-zero' | 'min' | 'first-option';
    min?: number;
    max?: number;
    step?: number;
    options?: readonly string[];
    exclusive?: boolean;
  } = { kind: kind as 'string' | 'number' | 'boolean' };
  if (hasDefined(raw, 'exclusive')) {
    if (typeof raw.exclusive !== 'boolean') return invalidHost(`${lead} "binding.exclusive" must be a boolean.`);
    binding.exclusive = raw.exclusive;
  }
  if (hasDefined(raw, 'initialRule')) {
    if (typeof raw.initialRule !== 'string' || !HOST_INITIAL_RULES.has(raw.initialRule)) {
      return invalidHost(`${lead} "binding.initialRule" is not supported.`);
    }
    binding.initialRule = raw.initialRule as NonNullable<LocalHostBindingSchema['initialRule']>;
  }
  for (const field of ['min', 'max', 'step'] as const) {
    if (!hasDefined(raw, field)) continue;
    if (binding.kind !== 'number') return invalidHost(`${lead} "binding.${field}" is only valid for number bindings.`);
    const value = raw[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return invalidHost(`${lead} "binding.${field}" must be a finite number.`);
    }
    binding[field] = value;
  }
  const hasOptions = hasDefined(raw, 'options');
  if (hasOptions) {
    if (binding.kind !== 'string') return invalidHost(`${lead} "binding.options" is only valid for string bindings.`);
    const options = readUniqueStringArray(raw.options, `${lead} "binding.options"`, `${lead} "binding.options" value`, true);
    if (!options.ok) return options;
    binding.options = options.values;
  }
  if (binding.kind === 'number') {
    if (binding.step !== undefined && !(binding.step > 0)) {
      return invalidHost(`${lead} "binding.step" must be greater than 0.`);
    }
    if (binding.min !== undefined && binding.max !== undefined && binding.min > binding.max) {
      return invalidHost(`${lead} "binding.min" cannot exceed "binding.max".`);
    }
    if (binding.initialRule !== undefined && binding.initialRule !== 'min' && binding.initialRule !== 'nearest-zero') {
      return invalidHost(`${lead} "binding.initialRule" must be "min" or "nearest-zero" for number bindings.`);
    }
    binding.initialRule ??= 'nearest-zero';
  } else {
    const rule = binding.kind === 'boolean' ? 'false' : hasOptions ? 'first-option' : 'empty';
    const label = binding.kind === 'boolean' ? 'boolean' : hasOptions ? 'choice' : 'string';
    if (binding.initialRule !== undefined && binding.initialRule !== rule) {
      return invalidHost(`${lead} "binding.initialRule" must be "${rule}" for ${label} bindings.`);
    }
    binding.initialRule ??= rule;
  }
  return { ok: true, binding };
}

/** Validate and normalize host component schemas into plain cloneable data. */
function readLocalHostComponents(
  value: unknown,
  defaults: readonly LocalComponentDefinition[],
):
  | { ok: true; hostComponents: readonly LocalHostComponentSchema[]; hostByName: ReadonlyMap<string, LocalHostComponentSchema> }
  | HostError {
  const hostComponents: LocalHostComponentSchema[] = [];
  const hostByName = new Map<string, LocalHostComponentSchema>();
  if (value === undefined) return { ok: true, hostComponents, hostByName };
  if (!Array.isArray(value)) return invalidHost('must be an array.');
  if (value.length > MAX_LOCAL_HOST_COMPONENTS) {
    return invalidHost(`accepts at most ${MAX_LOCAL_HOST_COMPONENTS} components.`);
  }
  const reserved = new Set<string>(['theme']);
  for (const definition of defaults) reserved.add(definition.name.toLowerCase());
  for (const declaration of LOCAL_KERNEL_DECLARATIONS) reserved.add(declaration.name.toLowerCase());
  for (const name of LOCAL_HTML_NAMES) reserved.add(name.toLowerCase());

  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    const lead = `hostComponents[${index}]`;
    if (!isRecord(entry)) return invalidHost(`${lead} must be an object.`);
    const name = entry.name;
    if (typeof name !== 'string') return invalidHost(`${lead} "name" must be a string.`);
    if (name.length > MAX_LOCAL_HOST_NAME_LENGTH) {
      return invalidHost(`${lead} "name" exceeds the ${MAX_LOCAL_HOST_NAME_LENGTH}-character limit.`);
    }
    if (!HOST_NAME.test(name)) return invalidHost(`${lead} "name" ${name} must use lowercase kebab-case.`);
    const lowerName = name.toLowerCase();
    if (reserved.has(lowerName)) {
      return invalidHost(`${lead} "name" ${name} conflicts with a built-in component, HTML tag or theme.`);
    }
    if (hostByName.has(lowerName)) return invalidHost(`${lead} "name" ${name} is declared more than once.`);
    if (typeof entry.form !== 'string' || !HOST_FORMS.has(entry.form)) {
      return invalidHost(`${lead} "form" must be "leaf", "inline" or "container".`);
    }
    const form = entry.form as LocalHostComponentForm;
    let body: 'markdown' | 'raw' | undefined;
    if (hasDefined(entry, 'body')) {
      if (entry.body !== 'markdown' && entry.body !== 'raw') {
        return invalidHost(`${lead} "body" must be "markdown" or "raw".`, HOST_BODY_KEY);
      }
      if (form !== 'container') {
        return invalidHost(`${lead} "body" is only valid for a container component.`, HOST_BODY_KEY);
      }
      body = entry.body;
    }
    const bindingCheck = readHostBinding(entry.binding, lead);
    if (!bindingCheck.ok) return bindingCheck;
    const hostBinding = bindingCheck.binding;
    if (!isRecord(entry.props)) return invalidHost(`${lead} "props" must be an object.`);
    const props: Record<string, LocalHostPropSchema> = {};
    for (const [propName, raw] of Object.entries(entry.props)) {
      if (!HOST_NAME.test(propName)) {
        return invalidHost(`${lead} property "${propName}" must use lowercase kebab-case.`);
      }
      if (hostBinding && HOST_BINDING_ATTRIBUTES.has(propName)) {
        return invalidHost(`${lead} property "${propName}" is reserved by the host binding.`);
      }
      if (!isRecord(raw)) return invalidHost(`${lead} property "${propName}" must be an object.`);
      const kind = raw.kind;
      if (typeof kind !== 'string' || !HOST_PROP_KINDS.has(kind)) {
        const shown = typeof kind === 'string' ? `"${kind}"` : String(kind);
        return invalidHost(`property "${propName}" has unsupported kind ${shown}.`);
      }
      const prop: {
        kind: LocalHostPropKind;
        required?: boolean;
        static?: boolean;
        enum?: readonly string[];
        pattern?: string;
      } = { kind: kind as LocalHostPropKind };
      for (const flag of ['required', 'static'] as const) {
        if (!hasDefined(raw, flag)) continue;
        if (typeof raw[flag] !== 'boolean') {
          return invalidHost(`${lead} property "${propName}" "${flag}" must be a boolean.`);
        }
        prop[flag] = raw[flag];
      }
      if (kind === 'table' && prop.static === true) {
        return invalidHost(`${lead} property "${propName}" "table" props are always dynamic and cannot be static.`);
      }
      const hasEnum = hasDefined(raw, 'enum');
      if (kind !== 'enum') {
        if (hasEnum) return invalidHost(`${lead} property "${propName}" has "enum" but kind is "${kind}".`);
      } else {
        const options = readUniqueStringArray(
          raw.enum,
          `${lead} property "${propName}" "enum"`,
          `${lead} property "${propName}" enum value`,
          false,
        );
        if (!options.ok) return options;
        prop.enum = options.values;
      }
      const hasPattern = hasDefined(raw, 'pattern');
      if (kind !== 'string') {
        if (hasPattern) return invalidHost(`${lead} property "${propName}" has "pattern" but kind is "${kind}".`);
      } else if (hasPattern) {
        const pattern = raw.pattern;
        if (typeof pattern !== 'string') {
          return invalidHost(`${lead} property "${propName}" "pattern" must be a string.`);
        }
        if (pattern.length > MAX_LOCAL_HOST_PATTERN_LENGTH) {
          return invalidHost(`${lead} property "${propName}" "pattern" exceeds the ${MAX_LOCAL_HOST_PATTERN_LENGTH}-character limit.`);
        }
        try {
          new RegExp(pattern);
        } catch {
          return invalidHost(`${lead} property "${propName}" "pattern" is not a valid regular expression.`);
        }
        if (!isSafeLocalPattern(pattern)) {
          return invalidHost(
            `${lead} property "${propName}" "pattern" uses unsupported regex syntax; nested quantifiers, quantified alternation, backreferences and lookarounds are rejected.`,
          );
        }
        prop.pattern = pattern;
      }
      props[propName] = prop;
    }
    const component: LocalHostComponentSchema = {
      name,
      form,
      props,
      ...(hostBinding ? { binding: hostBinding } : {}),
      ...(body ? { body } : {}),
    };
    hostComponents.push(component);
    hostByName.set(name, component);
  }
  return { ok: true, hostComponents, hostByName };
}

/** Escape one literal for embedding in a linear-time-safe alternation. */
const escapeSdkEnumValue = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lower one SDK prop to the internal host schema shape. */
function lowerSdkProp(prop: LocalComponentProp): LocalHostPropSchema {
  if (prop.kind === 'table') {
    const required = prop.required === true && prop.default === undefined;
    return { kind: 'table', ...(required ? { required: true } : {}) };
  }
  const isStatic = prop.static === true || prop.dynamic === false;
  const required = prop.required === true && prop.default === undefined;
  if (prop.kind === 'enum' && prop.allowPositiveNumber) {
    // Keep union compatibility; the kernel schema still validates both branches.
    return { kind: 'string', ...(required ? { required: true } : {}), ...(isStatic ? { static: true } : {}) };
  }
  if (prop.kind === 'enum') {
    const pattern = `^(?:${(prop.enum ?? []).map(escapeSdkEnumValue).join('|')})$`;
    if (pattern.length <= MAX_LOCAL_SDK_PATTERN_LENGTH) {
      return { kind: 'string', ...(prop.required === true ? { required: true } : {}), ...(isStatic ? { static: true } : {}), pattern };
    }
  }
  return {
    kind: prop.kind,
    ...(required ? { required: true } : {}),
    ...(isStatic ? { static: true } : {}),
    ...(prop.enum ? { enum: [...prop.enum] } : {}),
    ...(prop.pattern !== undefined ? { pattern: prop.pattern } : {}),
  };
}

/** Internal structure a host schema's `body` declaration lowers to. */
const hostKernelStructure = (schema: LocalHostComponentSchema): KernelStructure | undefined =>
  schema.form === 'container' && schema.body === 'raw' ? { rule: 'raw-body', label: 'none' } : undefined;

function lowerConfigComponents(config: LocalConfig) {
  const hostComponents: LocalHostComponentSchema[] = [];
  const hostByName = new Map<string, LocalHostComponentSchema>();
  const sdkByName = new Map<string, LocalComponentDefinition>();
  for (const definition of config.components) {
    const props = Object.fromEntries(
      Object.entries(definition.props).map(([name, prop]) => [name, lowerSdkProp(prop)]),
    );
    const binding = localComponentHostBinding(definition);
    const schema: LocalHostComponentSchema = {
      name: definition.name,
      form: definition.form,
      props,
      ...(binding ? { binding } : {}),
      ...(definition.form === 'container' && definition.structure?.rule === 'raw-body' ? { body: 'raw' as const } : {}),
    };
    hostComponents.push(schema);
    hostByName.set(definition.name, schema);
    sdkByName.set(definition.name, definition);
  }
  return { hostComponents, hostByName, sdkByName };
}

function buildRegistryLookups(
  registry: readonly LocalComponentDefinition[],
  schemas: ReadonlyMap<string, NormalizedComponent>,
) {
  const componentByName = new Map(registry.map((definition) => [definition.name, definition]));
  const schemaByName = new Map(schemas);
  for (const schema of LOCAL_KERNEL_DECLARATIONS) {
    if (!schemaByName.has(schema.name)) schemaByName.set(schema.name, normalizeComponent(schema));
  }
  return { componentByName, schemaByName };
}

const baseModels = (registry: readonly LocalComponentDefinition[]): Map<string, NormalizedComponent> =>
  new Map(registry.map((definition) => [definition.name, normalizedComponentFromDefinition(definition)]));

/**
 * Shared option validation used by both the compatibility entry and single
 * compilation. Only the assembled defaults, preset identity and configuration
 * reader differ between callers.
 */
export function readOptionCheck(
  options: LocalCompileOptions | undefined,
  sources: LocalOptionSources,
): LocalOptionCheck {
  const defaults = sources.defaults;
  const defaultNames = new Set(defaults.map((definition) => definition.name));
  if (options !== undefined && !isRecord(options)) {
    return { ok: false, message: 'Compile options must be an object.', key: 'local.options.invalid.object' };
  }
  const record = (options ?? {}) as unknown as Record<string, unknown>;
  const embedding = readEmbedding(Object.hasOwn(record, 'embedding') ? record.embedding : undefined);
  if (!embedding) return { ok: false, key: 'local.options.invalid.embedding', message: 'Invalid embedding compile options.' };

  const html = { ...DEFAULT_CAPABILITY_POLICY };
  for (const flag of LOCAL_HTML_FLAGS) {
    const check = readOptionalBoolean(record, flag, 'local.options.invalid.html-flag', html[flag]);
    if (!check.ok) return check;
    html[flag] = check.value;
  }
  const breaksCheck = readOptionalBoolean(record, 'markdownBreaks', 'local.options.invalid.markdown-breaks', false);
  if (!breaksCheck.ok) return breaksCheck;
  const strictCheck = readOptionalBoolean(record, 'strict', 'local.options.invalid.strict', true);
  if (!strictCheck.ok) return strictCheck;

  let sourcePhase: LocalSourcePhase | undefined;
  if (Object.hasOwn(record, 'sourcePhase')) {
    const value = record.sourcePhase;
    if (value !== undefined && value !== 'streaming' && value !== 'final') {
      return {
        ok: false,
        message: 'Compile option sourcePhase must be "streaming" or "final".',
        key: 'local.options.invalid.source-phase',
      };
    }
    if (value === 'streaming' || value === 'final') sourcePhase = value;
  }

  let documentExpressions: AnyLocalDocumentExpressionContract | undefined;
  if (declaresExpressions(record)) {
    try {
      documentExpressions = readDocumentExpressionOption(record);
      if (documentExpressions && (!strictCheck.value || sourcePhase === 'streaming' || embedding !== readEmbedding(undefined))) {
        throw new TypeError('Expected a strict, final document without a custom embedding profile.');
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Invalid contract';
      return { ok: false, key: 'local.options.invalid.document-expressions', message: 'Invalid document expressions: ' + detail, detail };
    }
  }

  const limits = {
    maxSyntaxNodes: DEFAULT_MAX_LOCAL_SYNTAX_NODES,
    maxParseWork: DEFAULT_MAX_LOCAL_PARSE_WORK,
    maxMarkdownDepth: DEFAULT_MAX_LOCAL_MARKDOWN_DEPTH,
    maxRawBodyChars: DEFAULT_MAX_LOCAL_RAW_BODY_CHARS,
  };
  if (record.limits !== undefined) {
    if (!isRecord(record.limits)) {
      return { ok: false, message: 'Compile option limits must be an object.', key: 'local.options.invalid.limits' };
    }
    for (const key of Object.keys(record.limits)) {
      if (!Object.hasOwn(LIMIT_SPECS, key) && record.limits[key] !== undefined) {
        return {
          ok: false,
          message: `Compile option limits.${key} is not supported.`,
          key: 'local.options.invalid.limits-unknown',
          detail: key,
        };
      }
    }
    for (const name of Object.keys(LIMIT_SPECS) as LimitKey[]) {
      const check = readLimit(record.limits, name);
      if (!check.ok) return check;
      limits[name] = check.value;
    }
  }

  const hasConfig = hasDefined(record, 'config');
  const hasHostComponents = hasDefined(record, 'hostComponents');
  if (hasConfig && hasHostComponents) {
    return {
      ok: false,
      message: 'Compile option config cannot be combined with hostComponents.',
      key: 'local.options.invalid.config-conflict',
    };
  }

  let config: LocalConfig | undefined;
  let hostComponents: readonly LocalHostComponentSchema[] = [];
  let hostByName: ReadonlyMap<string, LocalHostComponentSchema> = new Map();
  let sdkByName: ReadonlyMap<string, LocalComponentDefinition> = new Map();
  let registry: readonly LocalComponentDefinition[] = defaults;
  let schemas = baseModels(defaults);
  let externalComponentNames: ReadonlySet<string> = new Set();
  let legacyHostNames: ReadonlySet<string> = new Set();

  if (hasConfig) {
    try {
      config = sources.readConfig(record.config, defaults);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Compile option config is invalid: ${detail}`, key: 'local.options.invalid.config', detail };
    }
    ({ hostComponents, hostByName, sdkByName } = lowerConfigComponents(config));
    registry = config.registry;
    schemas = baseModels(registry);
    externalComponentNames = new Set(config.components.map((definition) => definition.name));
  } else if (hasHostComponents) {
    const hosts = readLocalHostComponents(record.hostComponents, defaults);
    if (!hosts.ok) return hosts;
    ({ hostComponents, hostByName } = hosts);
    for (const [name, schema] of hosts.hostByName) {
      const structure = hostKernelStructure(schema);
      schemas.set(name, normalizeComponent(
        { ...(schema as unknown as LocalComponentSchema), legacyHost: true },
        structure ? { structure } : undefined,
      ));
    }
    externalComponentNames = new Set(hosts.hostByName.keys());
    legacyHostNames = new Set(hosts.hostByName.keys());
  }

  const { componentByName, schemaByName } = buildRegistryLookups(registry, schemas);
  return {
    ok: true,
    ...limits,
    ...(sourcePhase ? { sourcePhase } : {}),
    html,
    markdownBreaks: breaksCheck.value,
    embedding,
    strict: strictCheck.value,
    ...(documentExpressions ? { documentExpressions } : {}),
    hostComponents,
    hostByName,
    ...(config ? { config } : {}),
    sdkByName,
    registry,
    componentByName,
    schemaByName,
    defaultComponentNames: defaultNames,
    unmountedLeafNames: config?.presets.some((preset) => preset.id === MINIMAL_PRESET_ID)
      ? unmountedOfficialLeafTags((name) => schemaByName.has(name))
      : new Set<string>(),
    externalComponentNames,
    legacyHostNames,
    componentConfigKey: config ? sources.configKey(config) : sources.defaultConfigKey,
    legacyComponentConfigKey: (config?.legacyKeys ?? sources.defaultLegacyKeys)
      .find(entry => entry.profile === LEGACY_CONFIG_PROTOCOL_V2)?.key,
    capabilities: sources.capabilities ?? NO_PARSER_CAPABILITIES,
    ...(sources.preset ? { preset: sources.preset } : {}),
  };
}

/**
 * Read semantic compile options for one compilation.
 *
 * Without `defaults` the returned registry is empty: the minimal compiler
 * installs no components and only kernel grammar declarations. A standard
 * factory passes the assembled default manifests explicitly.
 */
export function readCompilerOptions(
  options?: LocalCompileOptions,
  defaults: readonly LocalComponentDefinition[] = [],
  capabilities?: LocalParserCapabilities,
): LocalOptionCheck {
  const preset = defaults.length > 0 ? STANDARD_PRESET : undefined;
  const assembly = compilerDefaultAssembly(defaults);
  return readOptionCheck(options, {
    defaults,
    ...(preset ? { preset: preset } : {}),
    defaultConfigKey: assembly.key,
    defaultLegacyKeys: assembly.legacyKeys,
    readConfig: readCompilerConfig,
    configKey: (config) => config.key,
    ...(capabilities ? { capabilities } : {}),
  });
}

/**
 * Semantic component-configuration key of a validated check. Equal to the
 * legacy `localComponentConfigKey` for the same presets and external manifests;
 * themes and display-only configuration never change it.
 */
export function compilerComponentConfigKey(check: Extract<LocalOptionCheck, { ok: true }>): string {
  return check.componentConfigKey;
}
