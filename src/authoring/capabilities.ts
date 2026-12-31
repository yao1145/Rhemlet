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
export const LOCAL_CAPABILITY_MANIFEST_FORMAT = 'rhemlet-capabilities/v1' as const;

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

type DeepReadonly<T> = T extends readonly unknown[]
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

const LEGACY_MACROS_DIRECTIVE = `<!-- rhemlet: ${LOCAL_SYNTAX_VERSION} + macros -->` as string;

const SYNTAX_DEFINITION = {
  revision: LOCAL_SYNTAX_VERSION,
  prologueDirective: {
    optional: true as const,
    example: `<!-- rhemlet: ${LOCAL_SYNTAX_VERSION} -->` as string,
    legacyMacrosExample: LEGACY_MACROS_DIRECTIVE,
  },
  macros: {
    enabledByDefault: true as const,
    legacyDirective: LEGACY_MACROS_DIRECTIVE,
    conflictCode: 'local.macro.conflict' as const,
    precedence: 'project-component-unless-explicit-macros' as const,
    tags: ['macro', 'use'] as readonly ['macro', 'use'],
    limits: {
      maxDefinitions: 50 as const,
      maxSignature: 20 as const,
      maxInstances: 200 as const,
      maxDepth: 8 as const,
    },
  },
  fieldScope: {
    itemBinding: 'item' as const,
    indexBinding: 'index' as const,
    recordAccessSyntax: "item['fieldName']" as const,
    appliesTo: ['filter', 'map', 'sortBy', 'derive', 'data-table/column', 'chart/column'] as readonly string[],
    excludedFrom: ['select', 'summarize'] as readonly string[],
    rules: [
      "Use string literal bracket keys such as item['fieldName'] to read typed dataset fields.",
      'Nested transforms shadow outer item and index bindings.',
      'Outer document bindings remain visible inside transform callbacks unless shadowed by item or index.',
    ] as readonly string[],
  },
  typedDatasets: {
    enableAttribute: 'types' as const,
    columnTypes: ['string', 'number', 'boolean'] as readonly ['string', 'number', 'boolean'],
    emptyCellValue: null,
    untypedFallback: 'Omitting types preserves draft-4 text queries (lookup, row, column).' as string,
    tableTransforms: {
      filter: {
        signature: 'filter(source, condition)' as string,
        preservesTable: true as const,
        bindsItemAndIndex: true as const,
      },
      sortBy: {
        signature: 'sortBy(source, key, order?)' as string,
        directions: ['asc', 'desc'] as readonly ['asc', 'desc'],
        stable: true as const,
        preservesTable: true as const,
        bindsItemAndIndex: true as const,
      },
      map: {
        signature: 'map(source, projection)' as string,
        returnsArray: true as const,
        bindsItemAndIndex: true as const,
      },
      select: {
        signature: 'select(table, columnLiteral, ...columnLiterals)' as string,
        preservesTable: true as const,
        bindsItemAndIndex: false as const,
      },
      derive: {
        signature: 'derive(table, columnLiteral, expression)' as string,
        preservesTable: true as const,
        bindsItemAndIndex: true as const,
      },
      summarize: {
        signature: 'summarize(table, groupColumnLiteral, measureColumnLiteral)' as string,
        bindsItemAndIndex: false as const,
        measureColumnType: 'number' as const,
        groupingOrder: 'first-seen' as const,
        skipsNullMeasures: true as const,
        returnColumns: [
          { name: 'group', type: 'same-as-group-column' },
          { name: 'count', type: 'number' },
          { name: 'sum', type: 'number' },
          { name: 'average', type: 'number | null' },
        ] as readonly { readonly name: string; readonly type: string }[],
      },
    },
    budgets: {
      maxRows: MAX_LOCAL_DATA_TABLE_ROWS as number,
      defaultDataTableMaxRows: DEFAULT_LOCAL_DATA_TABLE_ROWS as number,
      maxColumns: MAX_LOCAL_DATA_TABLE_COLUMNS as number,
      maxFieldNameLength: MAX_FIELD_NAME as number,
      maxDocumentRows: MAX_LOCAL_DATA_DOCUMENT_ROWS as number,
      maxDocumentCells: MAX_LOCAL_DATA_DOCUMENT_CELLS as number,
      maxValueCharacters: MAX_LOCAL_VALUE_CHARACTERS as number,
      maxTransformDepth: MAX_TRANSFORM_DEPTH as number,
      maxTransformIterations: MAX_TRANSFORM_ITERATIONS as number,
    },
    importApi: {
      entry: '@rhemlet/engine/authoring' as const,
      function: 'importLocalDataset' as const,
      formats: ['csv', 'json'] as readonly ['csv', 'json'],
      defaultTableName: 'samples' as const,
      fallbackKeyColumn: 'rowId' as const,
    },
  },
};

export type LocalCapabilitySyntax = DeepReadonly<typeof SYNTAX_DEFINITION>;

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
  readonly protocol: 'rhemlet-document-expressions/v1' | 'rhemlet-document-expressions/v2';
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

const req = (name: string, type: string): LocalCapabilityFunctionParameter => ({ name, type });
const opt = (name: string, type: string, defaultValue?: LocalValue): LocalCapabilityFunctionParameter =>
  defaultValue === undefined ? { name, type, optional: true } : { name, type, optional: true, defaultValue };
const rest = (name: string, type: string): LocalCapabilityFunctionParameter => ({ name, type, optional: true, variadic: true });

const fn = (
  category: LocalCapabilityFunctionCategory,
  signature: string,
  parameters: readonly LocalCapabilityFunctionParameter[],
  returns: string,
  returnColumns?: readonly string[],
): BuiltinMetadata => ({ category, signature, parameters, returns, ...(returnColumns ? { returnColumns } : {}) });

const unaryMath = (name: string): BuiltinMetadata => fn('math', `${name}(x)`, [req('x', 'number')], 'number');
const variadicMath = (name: string): BuiltinMetadata => fn('math', `${name}(x, ...ys)`, [req('x', 'number'), rest('ys', 'number')], 'number');
const unaryString = (name: string): BuiltinMetadata => fn('string', `${name}(text)`, [req('text', 'string')], 'string');
const stringPred = (name: string): BuiltinMetadata => fn('string', `${name}(text, search)`, [req('text', 'string'), req('search', 'string')], 'boolean');
const arrayStat = (name: string, returns: string): BuiltinMetadata => fn('array', `${name}(numbers)`, [req('numbers', 'number[]')], returns);
const datasetSlice = (name: string): BuiltinMetadata => fn('dataset', `${name}(dataset, selector)`, [req('dataset', 'dataset'), req('selector', 'string | number')], 'string[]');

const BUILTIN_METADATA: Readonly<Record<BuiltinName, BuiltinMetadata>> = {
  abs: unaryMath('abs'),
  sqrt: unaryMath('sqrt'),
  floor: unaryMath('floor'),
  ceil: unaryMath('ceil'),
  round: fn('math', 'round(x, digits?)', [req('x', 'number'), opt('digits', 'number', 0)], 'number'),
  min: variadicMath('min'),
  max: variadicMath('max'),
  pow: fn('math', 'pow(base, exponent)', [req('base', 'number'), req('exponent', 'number')], 'number'),
  sin: unaryMath('sin'),
  cos: unaryMath('cos'),
  tan: unaryMath('tan'),
  asin: unaryMath('asin'),
  acos: unaryMath('acos'),
  atan: unaryMath('atan'),
  exp: unaryMath('exp'),
  log: unaryMath('log'),
  len: fn('conversion', 'len(value)', [req('value', 'string | string[] | number[] | table')], 'number'),
  contains: fn('conversion', 'contains(container, target)', [req('container', 'string | string[] | number[]'), req('target', 'string | number')], 'boolean'),
  clamp: fn('math', 'clamp(value, lower, upper)', [req('value', 'number'), req('lower', 'number'), req('upper', 'number')], 'number'),
  number: fn('conversion', 'number(value)', [req('value', 'string')], 'number'),
  string: fn('conversion', 'string(value)', [req('value', 'string | number | boolean | null')], 'string'),
  sum: arrayStat('sum', 'number'),
  average: arrayStat('average', 'number | null'),
  minOf: arrayStat('minOf', 'number | null'),
  maxOf: arrayStat('maxOf', 'number | null'),
  variance: fn('array', 'variance(numbers, mode?)', [req('numbers', 'number[]'), opt('mode', "'sample' | 'population'", 'sample')], 'number | null'),
  stddev: fn('array', 'stddev(numbers, mode?)', [req('numbers', 'number[]'), opt('mode', "'sample' | 'population'", 'sample')], 'number | null'),
  median: arrayStat('median', 'number | null'),
  quantile: fn('array', 'quantile(numbers, p)', [req('numbers', 'number[]'), req('p', 'number')], 'number | null'),
  range: fn('array', 'range(start, end, step?)', [req('start', 'number'), req('end', 'number'), opt('step', 'number', 1)], 'number[]'),
  join: fn('array', 'join(items, separator?)', [req('items', 'string[] | number[]'), opt('separator', 'string', ',')], 'string'),
  split: fn('array', 'split(text, separator)', [req('text', 'string'), req('separator', 'string')], 'string[]'),
  formatNumber: fn('format', 'formatNumber(value, digits?, locale?, grouping?)', [req('value', 'number | null'), opt('digits', 'number', 2), opt('locale', 'string', 'en-US'), opt('grouping', 'boolean', true)], 'string'),
  formatPercent: fn('format', 'formatPercent(value, digits?, locale?)', [req('value', 'number | null'), opt('digits', 'number', 0), opt('locale', 'string', 'en-US')], 'string'),
  formatScientific: fn('format', 'formatScientific(value, digits?, locale?)', [req('value', 'number | null'), opt('digits', 'number', 2), opt('locale', 'string', 'en-US')], 'string'),
  formatCurrency: fn('format', 'formatCurrency(value, currency?, digits?, locale?)', [req('value', 'number | null'), opt('currency', 'string', 'USD'), opt('digits', 'number', 2), opt('locale', 'string', 'en-US')], 'string'),
  trim: unaryString('trim'),
  lower: unaryString('lower'),
  upper: unaryString('upper'),
  startsWith: stringPred('startsWith'),
  endsWith: stringPred('endsWith'),
  replace: fn('string', 'replace(text, search, replacement)', [req('text', 'string'), req('search', 'string'), req('replacement', 'string')], 'string'),
  slice: fn('string', 'slice(text, start, end?)', [req('text', 'string'), req('start', 'number'), opt('end', 'number')], 'string'),
  ifBlank: fn('string', 'ifBlank(text, fallback)', [req('text', 'string'), req('fallback', 'string')], 'string'),
  dateCompare: fn('date', 'dateCompare(left, right)', [req('left', 'string'), req('right', 'string')], 'number'),
  dateDiff: fn('date', 'dateDiff(left, right, unit?)', [req('left', 'string'), req('right', 'string'), opt('unit', 'string', 'days')], 'number'),
  dateAdd: fn('date', 'dateAdd(date, amount, unit?)', [req('date', 'string'), req('amount', 'number'), opt('unit', 'string', 'days')], 'string'),
  formatDate: fn('date', 'formatDate(date, locale?)', [req('date', 'string'), opt('locale', 'string', 'en-US')], 'string'),
  filter: fn('transform', 'filter(source, condition)', [req('source', 'string[] | number[] | table'), req('condition', 'boolean')], 'string[] | number[] | table'),
  map: fn('transform', 'map(source, projection)', [req('source', 'string[] | number[] | table'), req('projection', 'string | number')], 'string[] | number[]'),
  sortBy: fn('transform', 'sortBy(source, key, order?)', [req('source', 'string[] | number[] | table'), req('key', 'string | number'), opt('order', "'asc' | 'desc'", 'asc')], 'string[] | number[] | table'),
  select: fn('transform', 'select(table, columnLiteral, ...columnLiterals)', [req('table', 'table'), req('columnLiteral', 'string'), rest('columnLiterals', 'string')], 'table'),
  derive: fn('transform', 'derive(table, columnLiteral, expression)', [req('table', 'table'), req('columnLiteral', 'string'), req('expression', 'number | string | boolean | null')], 'table'),
  summarize: fn('transform', 'summarize(table, groupColumnLiteral, measureColumnLiteral)', [req('table', 'table'), req('groupColumnLiteral', 'string'), req('measureColumnLiteral', 'string')], 'table', ['group', 'count', 'sum', 'average']),
  lookup: fn('dataset', 'lookup(dataset, selectorLiteral, columnLiteral?)', [req('dataset', 'dataset'), req('selectorLiteral', 'string | number'), opt('columnLiteral', 'string | number')], 'string | string[] | null'),
  row: datasetSlice('row'),
  column: datasetSlice('column'),
};

const DEFAULT_THEME_INFO: LocalCapabilityThemeInfo = {
  id: 'rhemlet/theme-default',
  name: 'default',
  version: LOCAL_ENGINE_VERSION,
  colorSchemes: ['light', 'dark'],
  fonts: [],
};

const PRESET_LABELS = new Set<LocalCapabilityPresetLabel>(['default', 'minimal', 'none', 'custom']);

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function presetNameFromId(id: string): string {
  const slash = id.indexOf('/');
  return slash >= 0 && slash < id.length - 1 ? id.slice(slash + 1) : id;
}

function hasHostComponents(options: LocalCompileOptions | undefined): boolean {
  return Array.isArray(options?.hostComponents) && options.hostComponents.length > 0;
}

function inferConfigPresetLabel(
  compileOptions: LocalCompileOptions | undefined,
  resolvedConfig: LocalConfig,
): LocalCapabilityPresetLabel {
  if (compileOptions?.config === undefined) return hasHostComponents(compileOptions) ? 'custom' : 'default';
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
  if (explicitPreset === 'custom') {
    if (!hasConfig && !hasHostComponents(compileOptions)) {
      throw new TypeError('Preset "custom" requires compileOptions.config or compileOptions.hostComponents.');
    }
    return compileOptions;
  }
  if (hasConfig || explicitPreset === 'default') return compileOptions;
  const presets = explicitPreset === 'minimal' ? [minimalPreset] : [];
  return { ...compileOptions, config: createLocalConfig({ presets }) };
}

function resolvePresetLabel(
  compileOptions: LocalCompileOptions | undefined,
  resolvedConfig: LocalConfig,
  explicit?: LocalCapabilityPresetLabel,
): LocalCapabilityPresetLabel {
  const inferred = inferConfigPresetLabel(compileOptions, resolvedConfig);
  if (explicit === undefined || explicit === inferred) return inferred;
  const hasConfig = compileOptions?.config !== undefined;
  const hostComponents = hasHostComponents(compileOptions);
  if (explicit === 'custom' && (hostComponents || (hasConfig && resolvedConfig.components.length > 0))) {
    return 'custom';
  }
  if (explicit === 'default' && !hasConfig && hostComponents) return 'default';
  throw new TypeError(`Capability manifest preset "${explicit}" contradicts compileOptions.config preset "${inferred}".`);
}

function buildThemes(resolvedConfig: LocalConfig): LocalCapabilityThemeInfo[] {
  const byName = new Map<string, LocalCapabilityThemeInfo>([
    [DEFAULT_THEME_INFO.name, { ...DEFAULT_THEME_INFO, colorSchemes: [...DEFAULT_THEME_INFO.colorSchemes], fonts: [] }],
  ]);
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
        id: manifest?.id ?? catalogEntry?.id ?? `rhemlet/declaration-${tag.name}`,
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
  return localDiagnosticTemplate(code, locale)
    ?? (code.startsWith('local.expression.')
      ? localDiagnosticTemplate(`error.${code.slice('local.expression.'.length)}`, locale)
      : localDiagnosticTemplate(`error.${code}`, locale));
}

function buildDiagnostics(locale: EditorLocale): LocalCapabilityDiagnostic[] {
  return [...LOCAL_DIAGNOSTIC_CODES].sort(compareText).map((code) => {
    const template = diagnosticTemplateForCode(code, locale);
    return template === undefined ? { code } : { code, template };
  });
}

function uniqueResultName(used: ReadonlySet<string>): string {
  let name = 'result';
  for (let suffix = 1; used.has(name); suffix += 1) {
    name = `output${suffix === 1 ? '' : suffix}`;
  }
  return name;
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
  const add = (id: string, enTitle: string, zhTitle: string, enDesc: string, zhDesc: string, lines: string | string[]) => {
    examples.push({
      id,
      title: zh ? zhTitle : enTitle,
      description: zh ? zhDesc : enDesc,
      source: Array.isArray(lines) ? lines.join('\n') : lines,
    });
  };

  if (componentByName.has('slider')) {
    add(
      'basic-controls',
      'Basic controls',
      '基础交互控件',
      'Declare a slider binding and interpolate its value in Markdown.',
      '声明滑块绑定并在正文中插入响应式值。',
      '<slider bind="count" label="Count" min="0" max="10" step="1" initial="3">\n\nSelected value: {{ count }}',
    );
  } else if (preset === 'minimal' || preset === 'none') {
    add(
      'minimal-core',
      'Minimal core declarations',
      '核心常量与计算',
      'Use kernel declarations for constants, computed bindings and interpolation.',
      '仅使用内核声明定义常量、计算值和插值。',
      '<const name="price" value="{{ 25 }}">\n<const name="quantity" value="{{ 4 }}">\n<computed name="subtotal" value="{{ price * quantity }}">\n\nSubtotal: {{ subtotal }}',
    );
  }

  if (!schemaByName.has('macro') && !schemaByName.has('use')) {
    add(
      'default-macro',
      'Default macro definition and call',
      '默认宏定义与调用',
      'Reuse parameterized content with default-enabled <macro> and <use>.',
      '使用默认启用的 <macro> 和 <use> 复用参数化内容。',
      [
        '<macro name="summary-card" params="title,amount,rate">',
        '  <computed name="total" value="{{ round(amount * (1 + rate), 2) }}">',
        '',
        '  **{{ title }}**: {{ total }}',
        '</macro>',
        '',
        '<use macro="summary-card" title="Order" amount="{{ 100 }}" rate="{{ 0.08 }}">',
      ],
    );
  }

  if (['dataset', 'data-table', 'column', 'chart'].every((name) => schemaByName.has(name))) {
    add(
      'typed-dataset-summarize',
      'Typed dataset and summarize',
      '类型化数据集与汇总',
      'Declare a typed dataset and present grouped totals with summarize, data-table and chart.',
      '声明带 types 的数据表，并用 summarize、data-table 和 chart 展示分组统计。',
      [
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
        "<computed name=\"summary\" value=\"{{ summarize(sales, 'region', 'amount') }}\">",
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
      ],
    );
  }

  if (hostFunctions.length > 0) {
    const hostFn = hostFunctions[0];
    const hasNumber = componentByName.has('number');
    const deps = hostFn.dependencies.map((dep) =>
      hasNumber
        ? `<number bind="${dep.name}" label="${dep.name}" initial="10">`
        : `<const name="${dep.name}" value="{{ 10 }}">`,
    );
    const call = `${hostFn.name}(${hostFn.parameters.map((_, i) => String(i + 1)).join(', ')})`;
    const body = hostFn.protocol === 'rhemlet-document-expressions/v1' || !schemaByName.has('computed')
      ? [`Result: {{ ${call} }}`]
      : (() => {
          const resultName = uniqueResultName(new Set(hostFn.dependencies.map((dep) => dep.name)));
          return [`<computed name="${resultName}" value="{{ ${call} }}">`, '', `Result: {{ ${resultName} }}`];
        })();
    add(
      'host-function',
      'Host expression function',
      '宿主表达式函数',
      `Call the negotiated host function ${hostFn.name}.`,
      `调用已协商的宿主函数 ${hostFn.name}。`,
      [...deps, ...(deps.length > 0 ? [''] : []), ...body],
    );
  }

  const customComponents = [...componentByName.values()]
    .filter((entry) => !entry.id.startsWith('rhemlet/'))
    .sort((left, right) => compareText(left.name, right.name));
  if (customComponents.length > 0) {
    const names = customComponents.map((entry) => entry.name).join(', ');
    const catalogEntry = customComponents
      .map((entry) => catalog.find((item) => item.name === entry.name))
      .find((item) => item && (!item.parents || item.parents.length === 0) && item.insertText.trim().length > 0);
    if (catalogEntry) {
      add(
        'custom-component',
        'Custom extension component',
        '自定义扩展组件',
        `Registered custom components: ${names}.`,
        `已注册自定义组件：${names}。`,
        catalogEntry.insertText,
      );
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
    throw new TypeError(`Unknown theme "${theme}". Registered themes: ${themes.map((entry) => entry.name).join(', ')}.`);
  }
  const aliases = activeLocalFontAliases(resolvedConfig, theme);
  const contract = check.documentExpressions;
  const hostFunctions: LocalCapabilityHostFunction[] = contract
    ? contract.functions.map((hostFn) => {
        const parameters = 'parameter' in hostFn ? [hostFn.parameter] : hostFn.parameters;
        return {
          name: hostFn.name,
          version: hostFn.version,
          protocol: contract.protocol,
          parameters: parameters.map((param) => ({ name: param.name, kind: param.kind })),
          result: hostFn.result,
          signature: `${hostFn.name}(${parameters.map((param) => `${param.name}: ${param.kind}`).join(', ')}): ${hostFn.result}`,
          dependencies: hostFn.dependencies.map((dep) => ({ name: dep.name, kind: dep.kind })),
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
    syntax: SYNTAX_DEFINITION,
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
