import { localCompileOptionsKey, readLocalCompileOptions } from '../assemblies/default-options';
import { createLocalConfig, getDefaultLocalConfig } from '../assemblies/default-config';
import {
  BUILTIN_FUNCTIONS,
  RESERVED_NAMES,
  VARIABLE_FUNCTION_NAMES,
  type BuiltinName,
} from '../contracts/expression-vocabulary';
import { activeLocalFontAliases, localTextFontChoices } from '../contracts/font-aliases';
import {
  DEFAULT_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_DATA_DOCUMENT_CELLS,
  MAX_LOCAL_DATA_DOCUMENT_ROWS,
  MAX_LOCAL_VALUE_CHARACTERS,
} from '../contracts/limits';
import { LOCAL_DIAGNOSTIC_CODES, localDiagnosticTemplate } from '../local/configuration/diagnostics';
import { ARITY } from '../local/evaluation/expression/syntax';
import { MAX_TRANSFORM_DEPTH, MAX_TRANSFORM_ITERATIONS } from '../local/evaluation/expression/values';
import { MAX_FIELD_NAME } from '../local/evaluation/structured';
import { LOCAL_SYNTAX_VERSION, type LocalCompileOptions, type LocalValue } from '../local/types';
import { defaultPreset } from '../presets/default';
import { minimalPreset } from '../presets/minimal';
import { localAssemblySeal } from '../sdk/assembly';
import type { LocalConfig } from '../sdk/types';
import { LOCAL_ENGINE_VERSION, LOCAL_SDK_VERSION } from '../sdk/version';
import {
  createLocalAuthoringLookup,
  createLocalComponentCatalogForOptions,
  type LocalComponentBodyKind,
  type LocalComponentCatalogEntry,
} from './catalog';
import type { EditorLocale } from './command-types';
import type { LocalComponentForm, LocalPropKind } from '../assemblies/default-schema';

/** Machine-readable capability manifest format identifier. */
export const LOCAL_CAPABILITY_MANIFEST_FORMAT = 'reactive-md-capabilities/v1' as const;

export type LocalCapabilityPresetLabel = 'default' | 'minimal' | 'none' | 'custom';

export interface LocalCapabilityManifestOptions {
  readonly compileOptions?: LocalCompileOptions;
  readonly locale?: EditorLocale;
  readonly theme?: string;
  readonly preset?: LocalCapabilityPresetLabel;
  readonly includeExamples?: boolean;
  readonly includeDiagnostics?: boolean;
}

export interface LocalCapabilityPresetInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

export interface LocalCapabilityThemeInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly colorSchemes: readonly ('light' | 'dark')[];
  readonly fonts: readonly string[];
}

export interface LocalCapabilityConfigFlags {
  readonly enableCss: boolean;
  readonly enableJavaScript: boolean;
  readonly enableExtendedHtml: boolean;
  readonly strict: boolean;
}

export interface LocalCapabilityConfig {
  readonly preset: LocalCapabilityPresetLabel;
  readonly compileOptionsKey: string;
  readonly hostConfigKey: string;
  readonly assemblySeal: string;
  readonly presets: readonly LocalCapabilityPresetInfo[];
  readonly themes: readonly LocalCapabilityThemeInfo[];
  readonly fonts: readonly string[];
  readonly flags: LocalCapabilityConfigFlags;
}

export interface LocalCapabilitySyntax {
  readonly revision: typeof LOCAL_SYNTAX_VERSION;
  readonly prologueDirective: {
    readonly optional: true;
    readonly example: string;
    readonly legacyMacrosExample: string;
  };
  readonly macros: {
    readonly enabledByDefault: true;
    readonly legacyDirective: string;
    readonly conflictCode: 'local.macro.conflict';
    readonly precedence: 'project-component-unless-explicit-macros';
    readonly tags: readonly ['macro', 'use'];
    readonly limits: {
      readonly maxDefinitions: 50;
      readonly maxSignature: 20;
      readonly maxInstances: 200;
      readonly maxDepth: 8;
    };
  };
  readonly fieldScope: {
    readonly itemBinding: 'item';
    readonly indexBinding: 'index';
    readonly recordAccessSyntax: "item['fieldName']";
    readonly appliesTo: readonly string[];
    readonly excludedFrom: readonly string[];
    readonly rules: readonly string[];
  };
  readonly typedDatasets: {
    readonly enableAttribute: 'types';
    readonly columnTypes: readonly ['string', 'number', 'boolean'];
    readonly emptyCellValue: null;
    readonly untypedFallback: string;
    readonly tableTransforms: {
      readonly filter: {
        readonly signature: string;
        readonly preservesTable: true;
        readonly bindsItemAndIndex: true;
      };
      readonly sortBy: {
        readonly signature: string;
        readonly directions: readonly ['asc', 'desc'];
        readonly stable: true;
        readonly preservesTable: true;
        readonly bindsItemAndIndex: true;
      };
      readonly map: {
        readonly signature: string;
        readonly returnsArray: true;
        readonly bindsItemAndIndex: true;
      };
      readonly summarize: {
        readonly signature: string;
        readonly bindsItemAndIndex: false;
        readonly measureColumnType: 'number';
        readonly groupingOrder: 'first-seen';
        readonly skipsNullMeasures: true;
        readonly returnColumns: readonly { readonly name: string; readonly type: string }[];
      };
    };
    readonly budgets: {
      readonly maxRows: number;
      readonly defaultDataTableMaxRows: number;
      readonly maxColumns: number;
      readonly maxFieldNameLength: number;
      readonly maxDocumentRows: number;
      readonly maxDocumentCells: number;
      readonly maxValueCharacters: number;
      readonly maxTransformDepth: number;
      readonly maxTransformIterations: number;
    };
    readonly importApi: {
      readonly entry: 'reactive-md/authoring';
      readonly function: 'importLocalDataset';
      readonly formats: readonly ['csv', 'json'];
      readonly defaultTableName: 'samples';
      readonly fallbackKeyColumn: 'rowId';
    };
  };
}

export interface LocalCapabilityComponentProp {
  readonly name: string;
  readonly kind: LocalPropKind;
  readonly required: boolean;
  readonly static: boolean;
  readonly dynamic: boolean;
  readonly values?: readonly string[];
  readonly defaultValue?: LocalValue;
  readonly description?: string;
}

export interface LocalCapabilityComponent {
  readonly name: string;
  readonly id: string;
  readonly kind: 'component' | 'declaration';
  readonly form: LocalComponentForm;
  readonly bodyKind: LocalComponentBodyKind;
  readonly paired: boolean;
  readonly inline: boolean;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly categoryLabel: string;
  readonly parents?: readonly string[];
  readonly allowedChildren?: readonly string[];
  readonly props: Readonly<Record<string, LocalCapabilityComponentProp>>;
}

export type LocalCapabilityFunctionCategory =
  | 'math'
  | 'conversion'
  | 'array'
  | 'format'
  | 'string'
  | 'date'
  | 'dataset'
  | 'transform';

export interface LocalCapabilityFunctionParameter {
  readonly name: string;
  readonly type: string;
  readonly optional?: boolean;
  readonly variadic?: boolean;
  readonly defaultValue?: LocalValue;
}

export interface LocalCapabilityBuiltinFunction {
  readonly name: BuiltinName;
  readonly category: LocalCapabilityFunctionCategory;
  readonly signature: string;
  readonly parameters: readonly LocalCapabilityFunctionParameter[];
  readonly returns: string;
  readonly minArity: number;
  /** `null` indicates a variadic function with no fixed upper arity bound. */
  readonly maxArity: number | null;
  readonly reusableAsBindingName: boolean;
  readonly returnColumns?: readonly string[];
}

export interface LocalCapabilityHostFunction {
  readonly name: string;
  readonly version: string;
  readonly protocol: 'reactive-md-document-expressions/v1' | 'reactive-md-document-expressions/v2';
  readonly parameters: readonly { readonly name: string; readonly kind: 'number' }[];
  readonly result: 'number';
  readonly signature: string;
  readonly dependencies: readonly { readonly name: string; readonly kind: string }[];
}

export interface LocalCapabilityFunctions {
  readonly builtin: readonly LocalCapabilityBuiltinFunction[];
  readonly host: readonly LocalCapabilityHostFunction[];
  readonly reservedNames: readonly string[];
  readonly variableFunctionNames: readonly string[];
}

export interface LocalCapabilityDiagnostic {
  readonly code: string;
  readonly template?: string;
}

export interface LocalCapabilityExample {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly source: string;
}

export interface LocalCapabilityManifest {
  readonly format: typeof LOCAL_CAPABILITY_MANIFEST_FORMAT;
  readonly engineVersion: typeof LOCAL_ENGINE_VERSION;
  readonly sdkVersion: typeof LOCAL_SDK_VERSION;
  readonly syntaxVersion: typeof LOCAL_SYNTAX_VERSION;
  readonly locale: EditorLocale;
  readonly config: LocalCapabilityConfig;
  readonly syntax: LocalCapabilitySyntax;
  readonly components: readonly LocalCapabilityComponent[];
  readonly functions: LocalCapabilityFunctions;
  readonly diagnostics?: readonly LocalCapabilityDiagnostic[];
  readonly examples?: readonly LocalCapabilityExample[];
}

interface BuiltinMetadata {
  readonly category: LocalCapabilityFunctionCategory;
  readonly signature: string;
  readonly parameters: readonly LocalCapabilityFunctionParameter[];
  readonly returns: string;
  readonly returnColumns?: readonly string[];
}

const BUILTIN_METADATA: Readonly<Record<BuiltinName, BuiltinMetadata>> = {
  abs: {
    category: 'math',
    signature: 'abs(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  sqrt: {
    category: 'math',
    signature: 'sqrt(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  floor: {
    category: 'math',
    signature: 'floor(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  ceil: {
    category: 'math',
    signature: 'ceil(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  round: {
    category: 'math',
    signature: 'round(x, digits?)',
    parameters: [
      { name: 'x', type: 'number' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 0 },
    ],
    returns: 'number',
  },
  min: {
    category: 'math',
    signature: 'min(x, ...ys)',
    parameters: [
      { name: 'x', type: 'number' },
      { name: 'ys', type: 'number', optional: true, variadic: true },
    ],
    returns: 'number',
  },
  max: {
    category: 'math',
    signature: 'max(x, ...ys)',
    parameters: [
      { name: 'x', type: 'number' },
      { name: 'ys', type: 'number', optional: true, variadic: true },
    ],
    returns: 'number',
  },
  pow: {
    category: 'math',
    signature: 'pow(base, exponent)',
    parameters: [
      { name: 'base', type: 'number' },
      { name: 'exponent', type: 'number' },
    ],
    returns: 'number',
  },
  sin: {
    category: 'math',
    signature: 'sin(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  cos: {
    category: 'math',
    signature: 'cos(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  tan: {
    category: 'math',
    signature: 'tan(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  asin: {
    category: 'math',
    signature: 'asin(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  acos: {
    category: 'math',
    signature: 'acos(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  atan: {
    category: 'math',
    signature: 'atan(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  exp: {
    category: 'math',
    signature: 'exp(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  log: {
    category: 'math',
    signature: 'log(x)',
    parameters: [{ name: 'x', type: 'number' }],
    returns: 'number',
  },
  len: {
    category: 'conversion',
    signature: 'len(value)',
    parameters: [{ name: 'value', type: 'string | string[] | number[] | table' }],
    returns: 'number',
  },
  contains: {
    category: 'conversion',
    signature: 'contains(container, target)',
    parameters: [
      { name: 'container', type: 'string | string[] | number[]' },
      { name: 'target', type: 'string | number' },
    ],
    returns: 'boolean',
  },
  clamp: {
    category: 'math',
    signature: 'clamp(value, lower, upper)',
    parameters: [
      { name: 'value', type: 'number' },
      { name: 'lower', type: 'number' },
      { name: 'upper', type: 'number' },
    ],
    returns: 'number',
  },
  number: {
    category: 'conversion',
    signature: 'number(value)',
    parameters: [{ name: 'value', type: 'string' }],
    returns: 'number',
  },
  string: {
    category: 'conversion',
    signature: 'string(value)',
    parameters: [{ name: 'value', type: 'string | number | boolean | null' }],
    returns: 'string',
  },
  sum: {
    category: 'array',
    signature: 'sum(numbers)',
    parameters: [{ name: 'numbers', type: 'number[]' }],
    returns: 'number',
  },
  average: {
    category: 'array',
    signature: 'average(numbers)',
    parameters: [{ name: 'numbers', type: 'number[]' }],
    returns: 'number | null',
  },
  minOf: {
    category: 'array',
    signature: 'minOf(numbers)',
    parameters: [{ name: 'numbers', type: 'number[]' }],
    returns: 'number | null',
  },
  maxOf: {
    category: 'array',
    signature: 'maxOf(numbers)',
    parameters: [{ name: 'numbers', type: 'number[]' }],
    returns: 'number | null',
  },
  range: {
    category: 'array',
    signature: 'range(start, end, step?)',
    parameters: [
      { name: 'start', type: 'number' },
      { name: 'end', type: 'number' },
      { name: 'step', type: 'number', optional: true, defaultValue: 1 },
    ],
    returns: 'number[]',
  },
  join: {
    category: 'array',
    signature: 'join(items, separator?)',
    parameters: [
      { name: 'items', type: 'string[] | number[]' },
      { name: 'separator', type: 'string', optional: true, defaultValue: ',' },
    ],
    returns: 'string',
  },
  split: {
    category: 'array',
    signature: 'split(text, separator)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'separator', type: 'string' },
    ],
    returns: 'string[]',
  },
  formatNumber: {
    category: 'format',
    signature: 'formatNumber(value, digits?, locale?, grouping?)',
    parameters: [
      { name: 'value', type: 'number | null' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 2 },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
      { name: 'grouping', type: 'boolean', optional: true, defaultValue: true },
    ],
    returns: 'string',
  },
  formatPercent: {
    category: 'format',
    signature: 'formatPercent(value, digits?, locale?)',
    parameters: [
      { name: 'value', type: 'number | null' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 0 },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
    ],
    returns: 'string',
  },
  formatScientific: {
    category: 'format',
    signature: 'formatScientific(value, digits?, locale?)',
    parameters: [
      { name: 'value', type: 'number | null' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 2 },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
    ],
    returns: 'string',
  },
  formatCurrency: {
    category: 'format',
    signature: 'formatCurrency(value, currency?, digits?, locale?)',
    parameters: [
      { name: 'value', type: 'number | null' },
      { name: 'currency', type: 'string', optional: true, defaultValue: 'USD' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 2 },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
    ],
    returns: 'string',
  },
  trim: {
    category: 'string',
    signature: 'trim(text)',
    parameters: [{ name: 'text', type: 'string' }],
    returns: 'string',
  },
  lower: {
    category: 'string',
    signature: 'lower(text)',
    parameters: [{ name: 'text', type: 'string' }],
    returns: 'string',
  },
  upper: {
    category: 'string',
    signature: 'upper(text)',
    parameters: [{ name: 'text', type: 'string' }],
    returns: 'string',
  },
  startsWith: {
    category: 'string',
    signature: 'startsWith(text, search)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'search', type: 'string' },
    ],
    returns: 'boolean',
  },
  endsWith: {
    category: 'string',
    signature: 'endsWith(text, search)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'search', type: 'string' },
    ],
    returns: 'boolean',
  },
  replace: {
    category: 'string',
    signature: 'replace(text, search, replacement)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'search', type: 'string' },
      { name: 'replacement', type: 'string' },
    ],
    returns: 'string',
  },
  slice: {
    category: 'string',
    signature: 'slice(text, start, end?)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'start', type: 'number' },
      { name: 'end', type: 'number', optional: true },
    ],
    returns: 'string',
  },
  ifBlank: {
    category: 'string',
    signature: 'ifBlank(text, fallback)',
    parameters: [
      { name: 'text', type: 'string' },
      { name: 'fallback', type: 'string' },
    ],
    returns: 'string',
  },
  dateCompare: {
    category: 'date',
    signature: 'dateCompare(left, right)',
    parameters: [
      { name: 'left', type: 'string' },
      { name: 'right', type: 'string' },
    ],
    returns: 'number',
  },
  dateDiff: {
    category: 'date',
    signature: 'dateDiff(left, right, unit?)',
    parameters: [
      { name: 'left', type: 'string' },
      { name: 'right', type: 'string' },
      { name: 'unit', type: 'string', optional: true, defaultValue: 'days' },
    ],
    returns: 'number',
  },
  dateAdd: {
    category: 'date',
    signature: 'dateAdd(date, amount, unit?)',
    parameters: [
      { name: 'date', type: 'string' },
      { name: 'amount', type: 'number' },
      { name: 'unit', type: 'string', optional: true, defaultValue: 'days' },
    ],
    returns: 'string',
  },
  formatDate: {
    category: 'date',
    signature: 'formatDate(date, locale?)',
    parameters: [
      { name: 'date', type: 'string' },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
    ],
    returns: 'string',
  },
  filter: {
    category: 'transform',
    signature: 'filter(source, condition)',
    parameters: [
      { name: 'source', type: 'string[] | number[] | table' },
      { name: 'condition', type: 'boolean' },
    ],
    returns: 'string[] | number[] | table',
  },
  map: {
    category: 'transform',
    signature: 'map(source, projection)',
    parameters: [
      { name: 'source', type: 'string[] | number[] | table' },
      { name: 'projection', type: 'string | number' },
    ],
    returns: 'string[] | number[]',
  },
  sortBy: {
    category: 'transform',
    signature: 'sortBy(source, key, order?)',
    parameters: [
      { name: 'source', type: 'string[] | number[] | table' },
      { name: 'key', type: 'string | number' },
      { name: 'order', type: "'asc' | 'desc'", optional: true, defaultValue: 'asc' },
    ],
    returns: 'string[] | number[] | table',
  },
  summarize: {
    category: 'transform',
    signature: 'summarize(table, groupColumnLiteral, measureColumnLiteral)',
    parameters: [
      { name: 'table', type: 'table' },
      { name: 'groupColumnLiteral', type: 'string' },
      { name: 'measureColumnLiteral', type: 'string' },
    ],
    returns: 'table',
    returnColumns: ['group', 'count', 'sum', 'average'],
  },
  lookup: {
    category: 'dataset',
    signature: 'lookup(dataset, selectorLiteral, columnLiteral?)',
    parameters: [
      { name: 'dataset', type: 'dataset' },
      { name: 'selectorLiteral', type: 'string | number' },
      { name: 'columnLiteral', type: 'string | number', optional: true },
    ],
    returns: 'string | string[] | null',
  },
  row: {
    category: 'dataset',
    signature: 'row(dataset, selector)',
    parameters: [
      { name: 'dataset', type: 'dataset' },
      { name: 'selector', type: 'string | number' },
    ],
    returns: 'string[]',
  },
  column: {
    category: 'dataset',
    signature: 'column(dataset, selector)',
    parameters: [
      { name: 'dataset', type: 'dataset' },
      { name: 'selector', type: 'string | number' },
    ],
    returns: 'string[]',
  },
};

const DEFAULT_THEME_INFO: LocalCapabilityThemeInfo = {
  id: 'reactive-md/theme-default',
  name: 'default',
  version: LOCAL_ENGINE_VERSION,
  colorSchemes: ['light', 'dark'],
  fonts: [],
};

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function presetNameFromId(id: string): string {
  const slash = id.indexOf('/');
  return slash >= 0 && slash < id.length - 1 ? id.slice(slash + 1) : id;
}

const PRESET_LABELS = new Set<LocalCapabilityPresetLabel>(['default', 'minimal', 'none', 'custom']);

function inferConfigPresetLabel(
  compileOptions: LocalCompileOptions | undefined,
  resolvedConfig: LocalConfig,
): LocalCapabilityPresetLabel {
  const hasHostComponents = Array.isArray(compileOptions?.hostComponents) && compileOptions.hostComponents.length > 0;
  if (compileOptions?.config === undefined) {
    return hasHostComponents ? 'custom' : 'default';
  }
  const { presets } = resolvedConfig;
  if (presets.length === 0) return 'none';
  if (presets.length === 1 && presets[0].id === defaultPreset.id) return 'default';
  if (presets.length === 1 && presets[0].id === minimalPreset.id) return 'minimal';
  return 'custom';
}

function resolvePresetCompileOptions(
  compileOptions: LocalCompileOptions | undefined,
  explicitPreset: LocalCapabilityPresetLabel | undefined,
): LocalCompileOptions | undefined {
  if (explicitPreset === undefined) return compileOptions;
  if (!PRESET_LABELS.has(explicitPreset)) {
    throw new TypeError(`Invalid preset "${String(explicitPreset)}". Use default, minimal, none, or custom.`);
  }
  const hasConfig = compileOptions?.config !== undefined;
  const hasHostComponents = Array.isArray(compileOptions?.hostComponents) && compileOptions.hostComponents.length > 0;
  if (explicitPreset === 'custom') {
    if (!hasConfig && !hasHostComponents) {
      throw new TypeError('Preset "custom" requires compileOptions.config or compileOptions.hostComponents.');
    }
    return compileOptions;
  }
  if (hasConfig) return compileOptions;
  if (explicitPreset === 'default') return compileOptions;
  const presets = explicitPreset === 'minimal' ? [minimalPreset] : [];
  const config = createLocalConfig({ presets });
  return { ...compileOptions, config };
}

function resolvePresetLabel(
  compileOptions: LocalCompileOptions | undefined,
  resolvedConfig: LocalConfig,
  explicit?: LocalCapabilityPresetLabel,
): LocalCapabilityPresetLabel {
  const inferred = inferConfigPresetLabel(compileOptions, resolvedConfig);
  if (explicit === undefined) return inferred;
  if (explicit === inferred) return explicit;
  const hasConfig = compileOptions?.config !== undefined;
  const hasHostComponents = Array.isArray(compileOptions?.hostComponents) && compileOptions.hostComponents.length > 0;
  if (explicit === 'custom' && (hasHostComponents || (hasConfig && resolvedConfig.components.length > 0))) {
    return 'custom';
  }
  if (explicit === 'default' && !hasConfig && hasHostComponents) {
    return 'default';
  }
  throw new TypeError(
    `Capability manifest preset "${explicit}" contradicts compileOptions.config preset "${inferred}".`,
  );
}

function buildThemes(resolvedConfig: LocalConfig): LocalCapabilityThemeInfo[] {
  const byName = new Map<string, LocalCapabilityThemeInfo>();
  byName.set(DEFAULT_THEME_INFO.name, {
    id: DEFAULT_THEME_INFO.id,
    name: DEFAULT_THEME_INFO.name,
    version: DEFAULT_THEME_INFO.version,
    colorSchemes: [...DEFAULT_THEME_INFO.colorSchemes],
    fonts: [...DEFAULT_THEME_INFO.fonts],
  });
  for (const theme of resolvedConfig.themes) {
    if (byName.has(theme.name)) continue;
    byName.set(theme.name, {
      id: theme.id,
      name: theme.name,
      version: theme.version,
      colorSchemes: [...(theme.colorSchemes ?? [])],
      fonts: Object.keys(theme.fonts ?? {}).sort(compareText),
    });
  }
  return [...byName.values()];
}

function buildSyntax(): LocalCapabilitySyntax {
  return {
    revision: LOCAL_SYNTAX_VERSION,
    prologueDirective: {
      optional: true,
      example: `<!-- reactive-md: ${LOCAL_SYNTAX_VERSION} -->`,
      legacyMacrosExample: `<!-- reactive-md: ${LOCAL_SYNTAX_VERSION} + macros -->`,
    },
    macros: {
      enabledByDefault: true,
      legacyDirective: `<!-- reactive-md: ${LOCAL_SYNTAX_VERSION} + macros -->`,
      conflictCode: 'local.macro.conflict',
      precedence: 'project-component-unless-explicit-macros',
      tags: ['macro', 'use'],
      limits: {
        maxDefinitions: 50,
        maxSignature: 20,
        maxInstances: 200,
        maxDepth: 8,
      },
    },
    fieldScope: {
      itemBinding: 'item',
      indexBinding: 'index',
      recordAccessSyntax: "item['fieldName']",
      appliesTo: ['filter', 'map', 'sortBy', 'data-table/column', 'chart/column'],
      excludedFrom: ['summarize'],
      rules: [
        'Use string literal bracket keys such as item[\'fieldName\'] to read typed dataset fields.',
        'Nested transforms shadow outer item and index bindings.',
        'Outer document bindings remain visible inside transform callbacks unless shadowed by item or index.',
      ],
    },
    typedDatasets: {
      enableAttribute: 'types',
      columnTypes: ['string', 'number', 'boolean'],
      emptyCellValue: null,
      untypedFallback: 'Omitting types preserves draft-4 text queries (lookup, row, column).',
      tableTransforms: {
        filter: {
          signature: 'filter(source, condition)',
          preservesTable: true,
          bindsItemAndIndex: true,
        },
        sortBy: {
          signature: 'sortBy(source, key, order?)',
          directions: ['asc', 'desc'],
          stable: true,
          preservesTable: true,
          bindsItemAndIndex: true,
        },
        map: {
          signature: 'map(source, projection)',
          returnsArray: true,
          bindsItemAndIndex: true,
        },
        summarize: {
          signature: 'summarize(table, groupColumnLiteral, measureColumnLiteral)',
          bindsItemAndIndex: false,
          measureColumnType: 'number',
          groupingOrder: 'first-seen',
          skipsNullMeasures: true,
          returnColumns: [
            { name: 'group', type: 'same-as-group-column' },
            { name: 'count', type: 'number' },
            { name: 'sum', type: 'number' },
            { name: 'average', type: 'number | null' },
          ],
        },
      },
      budgets: {
        maxRows: MAX_LOCAL_DATA_TABLE_ROWS,
        defaultDataTableMaxRows: DEFAULT_LOCAL_DATA_TABLE_ROWS,
        maxColumns: MAX_LOCAL_DATA_TABLE_COLUMNS,
        maxFieldNameLength: MAX_FIELD_NAME,
        maxDocumentRows: MAX_LOCAL_DATA_DOCUMENT_ROWS,
        maxDocumentCells: MAX_LOCAL_DATA_DOCUMENT_CELLS,
        maxValueCharacters: MAX_LOCAL_VALUE_CHARACTERS,
        maxTransformDepth: MAX_TRANSFORM_DEPTH,
        maxTransformIterations: MAX_TRANSFORM_ITERATIONS,
      },
      importApi: {
        entry: 'reactive-md/authoring',
        function: 'importLocalDataset',
        formats: ['csv', 'json'],
        defaultTableName: 'samples',
        fallbackKeyColumn: 'rowId',
      },
    },
  };
}

function buildComponents(
  compileOptions: LocalCompileOptions | undefined,
  locale: EditorLocale,
  theme: string | undefined,
  componentByName: ReadonlyMap<string, { readonly id: string }>,
): { components: LocalCapabilityComponent[]; catalog: readonly LocalComponentCatalogEntry[] } {
  const lookup = createLocalAuthoringLookup(compileOptions, locale, theme);
  let catalog: readonly LocalComponentCatalogEntry[] = [];
  try {
    catalog = createLocalComponentCatalogForOptions(compileOptions, locale);
  } catch {
    catalog = [];
  }
  const catalogByName = new Map(catalog.map((entry) => [entry.name, entry] as const));

  const components = lookup.tags
    .map((tag): LocalCapabilityComponent => {
      const catalogEntry = catalogByName.get(tag.name);
      const manifest = componentByName.get(tag.name);
      const props: Record<string, LocalCapabilityComponentProp> = {};
      for (const propName of Object.keys(tag.props).sort(compareText)) {
        const prop = tag.props[propName];
        props[propName] = {
          name: prop.name,
          kind: prop.kind,
          required: prop.required,
          static: prop.static,
          dynamic: prop.dynamic,
          ...(prop.values !== undefined ? { values: [...prop.values] } : {}),
          ...(prop.defaultValue !== undefined ? { defaultValue: prop.defaultValue } : {}),
          ...(prop.description !== undefined ? { description: prop.description } : {}),
        };
      }
      return {
        name: tag.name,
        id: manifest?.id ?? catalogEntry?.id ?? `reactive-md/declaration-${tag.name}`,
        kind: manifest ? 'component' : 'declaration',
        form: tag.form,
        bodyKind: tag.bodyKind,
        paired: tag.paired,
        inline: catalogEntry?.inline ?? tag.form === 'inline',
        title: tag.title,
        description: tag.description,
        category: tag.category,
        categoryLabel: tag.categoryLabel,
        ...(tag.parents !== undefined ? { parents: [...tag.parents] } : {}),
        ...(tag.allowedChildren !== undefined ? { allowedChildren: [...tag.allowedChildren] } : {}),
        props,
      };
    })
    .sort((left, right) => compareText(left.name, right.name));

  return { components, catalog };
}

function buildBuiltinFunctions(): LocalCapabilityBuiltinFunction[] {
  return BUILTIN_FUNCTIONS.map((name) => {
    const [minArity, max] = ARITY[name];
    const meta = BUILTIN_METADATA[name];
    return {
      name,
      category: meta.category,
      signature: meta.signature,
      parameters: meta.parameters.map((param) => ({ ...param })),
      returns: meta.returns,
      minArity,
      maxArity: max === Number.MAX_SAFE_INTEGER ? null : max,
      reusableAsBindingName: VARIABLE_FUNCTION_NAMES.has(name),
      ...(meta.returnColumns !== undefined ? { returnColumns: [...meta.returnColumns] } : {}),
    };
  });
}

function diagnosticTemplateForCode(code: string, locale: EditorLocale): string | undefined {
  const direct = localDiagnosticTemplate(code, locale);
  if (direct !== undefined) return direct;
  if (code.startsWith('local.expression.')) {
    return localDiagnosticTemplate(`error.${code.slice('local.expression.'.length)}`, locale);
  }
  return localDiagnosticTemplate(`error.${code}`, locale);
}

function buildDiagnostics(locale: EditorLocale): LocalCapabilityDiagnostic[] {
  return [...LOCAL_DIAGNOSTIC_CODES].sort(compareText).map((code) => {
    const template = diagnosticTemplateForCode(code, locale);
    return template === undefined ? { code } : { code, template };
  });
}

function buildExamples(
  preset: LocalCapabilityPresetLabel,
  schemaByName: ReadonlySet<string>,
  componentByName: ReadonlyMap<string, { readonly id: string; readonly name: string }>,
  catalog: readonly LocalComponentCatalogEntry[],
  hostFunctions: readonly LocalCapabilityHostFunction[],
  locale: EditorLocale,
): LocalCapabilityExample[] {
  const zh = locale === 'zh';
  const examples: LocalCapabilityExample[] = [];
  const hasSlider = componentByName.has('slider');

  if (hasSlider) {
    examples.push({
      id: 'basic-controls',
      title: zh ? '基础交互控件' : 'Basic controls',
      description: zh
        ? '声明滑块绑定并在正文中插入响应式值。'
        : 'Declare a slider binding and interpolate its value in Markdown.',
      source: '<slider bind="count" label="Count" min="0" max="10" step="1" initial="3">\n\nSelected value: {{ count }}',
    });
  } else if (preset === 'minimal' || preset === 'none') {
    examples.push({
      id: 'minimal-core',
      title: zh ? '核心常量与计算' : 'Minimal core declarations',
      description: zh
        ? '仅使用内核声明定义常量、计算值和插值。'
        : 'Use kernel declarations for constants, computed bindings and interpolation.',
      source: '<const name="price" value="{{ 25 }}">\n<const name="quantity" value="{{ 4 }}">\n<computed name="subtotal" value="{{ price * quantity }}">\n\nSubtotal: {{ subtotal }}',
    });
  }

  if (!schemaByName.has('macro') && !schemaByName.has('use')) {
    examples.push({
      id: 'default-macro',
      title: zh ? '默认宏定义与调用' : 'Default macro definition and call',
      description: zh
        ? '使用默认启用的 <macro> 和 <use> 复用参数化内容。'
        : 'Reuse parameterized content with default-enabled <macro> and <use>.',
      source: [
        '<macro name="summary-card" params="title,amount,rate">',
        '  <computed name="total" value="{{ round(amount * (1 + rate), 2) }}">',
        '',
        '  **{{ title }}**: {{ total }}',
        '</macro>',
        '',
        '<use macro="summary-card" title="Order" amount="{{ 100 }}" rate="{{ 0.08 }}">',
      ].join('\n'),
    });
  }

  if (
    schemaByName.has('dataset')
    && schemaByName.has('data-table')
    && schemaByName.has('column')
    && schemaByName.has('chart')
  ) {
    examples.push({
      id: 'typed-dataset-summarize',
      title: zh ? '类型化数据集与汇总' : 'Typed dataset and summarize',
      description: zh
        ? '声明带 types 的数据表，并用 summarize、data-table 和 chart 展示分组统计。'
        : 'Declare a typed dataset and present grouped totals with summarize, data-table and chart.',
      source: [
        '<dataset name="sales" key="id" types="string,string,number">',
        '',
        '| id | region | amount |',
        '| --- | --- | --- |',
        '| r1 | North | 120 |',
        '| r2 | South | 80 |',
        '| r3 | North | 60 |',
        '',
        '</dataset>',
        '',
        '<computed name="summary" value="{{ summarize(sales, \'region\', \'amount\') }}">',
        '',
        '<data-table label="Regional Summary" rows="{{ summary }}" key="{{ item[\'group\'] }}">',
        '<column label="Region" value="{{ item[\'group\'] }}">',
        '<column label="Total" value="{{ item[\'sum\'] }}">',
        '</data-table>',
        '',
        '<chart kind="bar" title="Sales by Region" rows="{{ summary }}" x="Region" y="Sum">',
        '<column label="Region" value="{{ item[\'group\'] }}">',
        '<column label="Sum" value="{{ item[\'sum\'] }}">',
        '</chart>',
      ].join('\n'),
    });
  }

  if (hostFunctions.length > 0) {
    const fn = hostFunctions[0];
    const hasNumber = componentByName.has('number');
    const deps = fn.dependencies.map((dep) => (
      hasNumber
        ? `<number bind="${dep.name}" label="${dep.name}" initial="10">`
        : `<const name="${dep.name}" value="{{ 10 }}">`
    ));
    const args = fn.parameters.map((_, index) => String(index + 1)).join(', ');
    const call = `${fn.name}(${args})`;
    const body = fn.protocol === 'reactive-md-document-expressions/v1'
      ? [`Result: {{ ${call} }}`]
      : (() => {
          const depNames = new Set(fn.dependencies.map((dep) => dep.name));
          let resultName = 'result';
          let suffix = 1;
          while (depNames.has(resultName)) {
            resultName = `output${suffix === 1 ? '' : suffix}`;
            suffix += 1;
          }
          if (!schemaByName.has('computed')) {
            return [`Result: {{ ${call} }}`];
          }
          return [
            `<computed name="${resultName}" value="{{ ${call} }}">`,
            '',
            `Result: {{ ${resultName} }}`,
          ];
        })();
    examples.push({
      id: 'host-function',
      title: zh ? '宿主表达式函数' : 'Host expression function',
      description: zh
        ? `调用已协商的宿主函数 ${fn.name}。`
        : `Call the negotiated host function ${fn.name}.`,
      source: [
        ...deps,
        ...(deps.length > 0 ? [''] : []),
        ...body,
      ].join('\n'),
    });
  }

  const customComponents = [...componentByName.values()]
    .filter((entry) => !entry.id.startsWith('reactive-md/'))
    .sort((left, right) => compareText(left.name, right.name));
  if (customComponents.length > 0) {
    const names = customComponents.map((entry) => entry.name);
    const catalogEntry = customComponents
      .map((entry) => catalog.find((item) => item.name === entry.name))
      .find((item) => item !== undefined && (!item.parents || item.parents.length === 0) && item.insertText.trim().length > 0);
    if (catalogEntry) {
      examples.push({
        id: 'custom-component',
        title: zh ? '自定义扩展组件' : 'Custom extension component',
        description: zh
          ? `已注册自定义组件：${names.join(', ')}。`
          : `Registered custom components: ${names.join(', ')}.`,
        source: catalogEntry.insertText,
      });
    }
  }

  return examples;
}

/**
 * Produce a deterministic, JSON-serializable, frozen capability manifest for
 * the active `LocalCompileOptions` without touching the DOM, React, CSS or Node.
 */
export function createLocalCapabilityManifest(
  options: LocalCapabilityManifestOptions = {},
): LocalCapabilityManifest {
  const effectiveCompileOptions = resolvePresetCompileOptions(options.compileOptions, options.preset);
  const locale: EditorLocale = options.locale === 'zh' ? 'zh' : 'en';
  const theme = options.theme;
  const includeExamples = options.includeExamples !== false;
  const includeDiagnostics = options.includeDiagnostics !== false;

  const check = readLocalCompileOptions(effectiveCompileOptions);
  if (!check.ok) {
    throw new Error(`Invalid compile options for capability manifest: ${check.message}`);
  }

  const resolvedConfig = check.config ?? getDefaultLocalConfig();
  const preset = resolvePresetLabel(effectiveCompileOptions, resolvedConfig, options.preset);
  const themes = buildThemes(resolvedConfig);
  if (theme !== undefined && !themes.some((entry) => entry.name === theme)) {
    throw new TypeError(
      `Unknown theme "${theme}". Registered themes: ${themes.map((entry) => entry.name).join(', ')}.`,
    );
  }
  const aliases = activeLocalFontAliases(resolvedConfig, theme);
  const contract = check.documentExpressions;
  const hostFunctions: LocalCapabilityHostFunction[] = contract
    ? contract.functions.map((fn) => {
        const parameters = 'parameter' in fn ? [fn.parameter] : fn.parameters;
        return {
          name: fn.name,
          version: fn.version,
          protocol: contract.protocol,
          parameters: parameters.map((param) => ({ name: param.name, kind: param.kind })),
          result: fn.result,
          signature: `${fn.name}(${parameters.map((param) => `${param.name}: ${param.kind}`).join(', ')}): ${fn.result}`,
          dependencies: fn.dependencies.map((dep) => ({ name: dep.name, kind: dep.kind })),
        };
      })
    : [];

  const { components, catalog } = buildComponents(effectiveCompileOptions, locale, theme, check.componentByName);
  const schemaNames = new Set(check.schemaByName.keys());

  const manifest: LocalCapabilityManifest = {
    format: LOCAL_CAPABILITY_MANIFEST_FORMAT,
    engineVersion: LOCAL_ENGINE_VERSION,
    sdkVersion: LOCAL_SDK_VERSION,
    syntaxVersion: LOCAL_SYNTAX_VERSION,
    locale,
    config: {
      preset,
      compileOptionsKey: localCompileOptionsKey(effectiveCompileOptions),
      hostConfigKey: resolvedConfig.key,
      assemblySeal: localAssemblySeal(resolvedConfig),
      presets: resolvedConfig.presets.map((entry) => ({
        id: entry.id,
        name: presetNameFromId(entry.id),
        version: entry.version,
        digest: entry.digest,
      })),
      themes,
      fonts: [...localTextFontChoices(aliases)],
      flags: {
        enableCss: check.html.enableCss,
        enableJavaScript: check.html.enableJavaScript,
        enableExtendedHtml: check.html.enableExtendedHtml,
        strict: check.strict,
      },
    },
    syntax: buildSyntax(),
    components,
    functions: {
      builtin: buildBuiltinFunctions(),
      host: hostFunctions,
      reservedNames: [...RESERVED_NAMES].sort(compareText),
      variableFunctionNames: [...VARIABLE_FUNCTION_NAMES].sort(compareText),
    },
    ...(includeDiagnostics ? { diagnostics: buildDiagnostics(locale) } : {}),
    ...(includeExamples ? { examples: buildExamples(preset, schemaNames, check.componentByName, catalog, hostFunctions, locale) } : {}),
  };

  return deepFreeze(manifest);
}
