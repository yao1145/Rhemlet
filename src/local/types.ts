import type { LocalConfig, LocalExtensionRequirements, LocalComponentDefinition } from '../sdk/types';
import type { LocalValue, LocalValueKind, SourceRange, LocalHostBindingSchema } from '../contracts/runtime-types';
export type { LocalScalar, LocalField, LocalRecord, LocalTable, LocalLocale, LocalValue, LocalValueKind, SourceRange, LocalHostBindingSchema } from '../contracts/runtime-types';
import type { LocalRuntimeServices } from '../runtime-services/runtime';
import type { LocalComponentStateStorage } from '../runtime-services/component-state';
import type { ComponentNetwork, JsonPayload, NetworkConfig } from '../runtime-services/network';

/** Source-level syntax declaration with UTF-16 offsets. */
export interface LocalVersionDeclaration {
  version: string;
  range: SourceRange;
  features?: readonly 'macros'[];
}

export type LocalDiagnosticParam = string | number | boolean | null;
export type LocalDiagnosticParams = Readonly<Record<string, LocalDiagnosticParam>>;
export interface LocalDiagnosticRelatedRange {
  role: 'definition' | 'use';
  range: SourceRange;
}

/** Display issue relative to a formula body. */
export interface LocalMathDisplayIssue {
  start: number;
  end: number;
  reason: 'unsupported-command' | 'unsupported-environment' | 'budget' | 'syntax';
  message: string;
  code: string;
  messageKey: string;
  params?: LocalDiagnosticParams;
}

export interface Diagnostic {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  range: SourceRange;
  relatedRanges?: readonly LocalDiagnosticRelatedRange[];
  line: number;
  column: number;
  /** Built-in message template key; omitted for host diagnostics. */
  messageKey?: string;
  params?: LocalDiagnosticParams;
  phase?: 'source' | 'parse' | 'semantic' | 'runtime' | 'worker' | 'resource' | 'export' | 'host';
  recoverable?: boolean;
  details?: Readonly<Record<string, string | number | boolean>>;
}

/** Parsed node retaining original source ranges and raw decoded component attributes. */
export interface LocalNode {
  type: string;
  id: string;
  range: SourceRange;
  macroUseRange?: SourceRange;
  macroMathScope?: Readonly<Record<string, string>>;
  macroLiteralAttrs?: readonly string[];
  fallback?: LocalFallbackInfo;
  children?: LocalNode[];
  name?: string;
  attrs?: Record<string, string>;
  literalAttributes?: true;
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number;
  checked?: boolean | null;
  url?: string;
  inlineImageRange?: SourceRange;
  title?: string | null;
  alt?: string;
  width?: number;
  height?: number;
  hostForm?: 'leaf' | 'inline' | 'container';
  lang?: string;
  align?: ('left' | 'center' | 'right' | null)[];
  identifier?: string;
  label?: string;
  synthetic?: boolean;
  syntheticBoundary?: SourceRange;
  islandMeta?: LocalHtmlIslandMeta;
}

export interface LocalHtmlIslandHeading {
  readonly id: string;
  readonly depth: number;
  readonly title: string;
  readonly slug: string;
  readonly range: SourceRange;
}

export interface LocalHtmlIslandMeta {
  readonly blockCount: number;
  readonly estimatedHeight: number;
  readonly hasNamespaceTokens?: boolean;
  readonly hasCodeBlocks?: boolean;
  readonly headingSlugs?: readonly string[];
  readonly headings?: readonly LocalHtmlIslandHeading[];
}

export interface LocalHtmlIslandsOption {
  readonly includeCodeBlocks?: boolean;
  readonly locale?: 'en' | 'zh';
  readonly staticMode?: boolean;
}

/** Structural repair applied in loose mode (half-open UTF-16 ranges). */
export interface LocalRecovery {
  code: string;
  causeRange: SourceRange;
  affectedRange: SourceRange;
  action: 'html-repair' | 'literal-fallback';
  boundary: 'token' | 'fragment' | 'container-end' | 'heading' | 'eof';
}

/** Read-only document value declared by a top-level `<computed>` or `<const>`. */
export interface LocalComputation {
  name: string;
  kind: 'computed' | 'const';
  source: string;
  dependencies: string[];
  type: LocalValueKind;
  nodeId: string;
  range: SourceRange;
  value?: LocalValue;
}

export interface LocalBinding {
  family?: import('../sdk/types').LocalBindingFamily;
  name: string;
  nodeIds: string[];
  type: LocalValueKind;
  initial: LocalValue;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  maxItems?: number;
  owner?: string;
}

/** Runtime membership constraint for an array-backed choice/selection binding. */
export type LocalChoiceConstraint = { binding: string } & (
  | { kind: 'options'; source: string }
  | { kind: 'rows'; sources: { rows: string; key: string; maxRows: number }[]; staticKeys: string[][] }
);

/** Host-provided read-only declaration from `<external>`. */
export interface LocalExternal {
  name: string;
  type: LocalValueKind;
  nodeId: string;
  range: SourceRange;
}

export interface LocalDynamicConstraint {
  source: string;
  offset: number;
  numeric?: { min?: number; max?: number; integer?: boolean };
}

export interface LocalDynamicConstraints {
  min?: LocalDynamicConstraint;
  max?: LocalDynamicConstraint;
  required?: LocalDynamicConstraint;
}

/** Advisory cross-field rule; invalid rules leave fields editable. */
export interface LocalValidation {
  nodeId: string;
  expression: string;
  dependencies: string[];
  message: string;
  fields: string[];
  range: SourceRange;
}

export type LocalCompiledValueRule =
  | { kind: 'date'; min?: string; max?: string; required?: string }
  | { kind: 'length'; min?: string; max?: string; email?: string; emailType?: string }
  | { kind: 'required'; required: string }
  | { kind: 'email'; type: string; value: string };

export interface LocalKernelSlotRelation {
  nodeId: string;
  lower: string;
  upper: string;
}

/** Serializable kernel metadata lowered at compile time. */
export interface LocalDocumentKernel {
  valueRules: Readonly<Record<string, readonly LocalCompiledValueRule[]>>;
  slotRelations: readonly LocalKernelSlotRelation[];
  retentionExclusions: readonly string[];
  bindingAttributes?: Readonly<Record<string, { bind: string; initial: string }>>;
  dependencyRules?: Readonly<Record<string, {
    selfBinding?: { mode: 'always' | 'attribute'; attribute?: string };
    inlineMathReads?: boolean;
  }>>;
}

export type LocalSourcePhase = 'streaming' | 'final';
export type LocalCompileStatus = 'partial' | 'valid' | 'recovered' | 'failed';

/** Plain, serializable compiler output document. */
export interface LocalDocument {
  syntax: 'local';
  source: string;
  requiresRuntime?: boolean;
  usedComponents?: readonly string[];
  componentConfigKey?: string;
  macroConfigKey?: string;
  /** Equivalent pre-rename keys computed from the validated compiler configuration. */
  legacyComponentConfigKey?: string;
  legacyMacroConfigKey?: string;
  documentExpressions?: import('../sdk/document-expressions').LocalDocumentExpressionIdentity;
  documentExpressionsV2?: import('../sdk/document-expressions').LocalDocumentExpressionIdentityV2;
  syntaxVersion?: typeof LOCAL_SYNTAX_VERSION | typeof LEGACY_SYNTAX_VERSION;
  html?: LocalHtmlPolicy;
  capabilities?: LocalDocumentCapabilities;
  versionDeclaration?: LocalVersionDeclaration;
  nodes: LocalNode[];
  initialState: Record<string, LocalValue>;
  bindings: Record<string, LocalBinding>;
  theme?: string;
  themeRange?: SourceRange;
  bindingSlots?: Record<string, Record<string, string>>;
  computations?: Record<string, LocalComputation>;
  validations?: LocalValidation[];
  externals?: Record<string, LocalExternal>;
  dynamicConstraints?: Record<string, LocalDynamicConstraints>;
  choiceConstraints?: LocalChoiceConstraint[];
  dependencies?: Readonly<Record<string, readonly string[] | null>>;
  tableShapes?: Readonly<Record<string, { readonly header: readonly string[]; readonly rowIds: readonly (readonly string[])[] }>>;
  extensions?: LocalExtensionRequirements;
  componentDefinitions?: readonly LocalComponentDefinition[];
  kernel?: LocalDocumentKernel;
}

/** Host-owned budgets for a single compilation. */
export interface LocalCompileLimits {
  readonly maxSyntaxNodes?: number;
  readonly maxParseWork?: number;
  readonly maxMarkdownDepth?: number;
  readonly maxRawBodyChars?: number;
}

export interface LocalHtmlOptions {
  readonly enableCss?: boolean;
  readonly enableJavaScript?: boolean;
  readonly enableExtendedHtml?: boolean;
}

export interface LocalHtmlPolicy {
  readonly enableCss: boolean;
  readonly enableJavaScript: boolean;
  readonly enableExtendedHtml: boolean;
}

export interface LocalAuthorBlock {
  readonly text: string;
  readonly range: SourceRange;
}

export interface LocalDocumentCapabilities {
  readonly policy: LocalHtmlPolicy;
  readonly styles: readonly LocalAuthorBlock[];
  readonly scripts: readonly LocalAuthorBlock[];
  readonly componentStyles: Readonly<Record<string, string>>;
  readonly actionTargets: Readonly<Record<string, string>>;
}

export type LocalHostPropKind = 'string' | 'number' | 'boolean' | 'enum' | 'table';
export interface LocalHostPropSchema {
  readonly kind: LocalHostPropKind;
  readonly required?: boolean;
  readonly static?: boolean;
  readonly enum?: readonly string[];
  readonly pattern?: string;
}

export type LocalHostComponentForm = 'leaf' | 'inline' | 'container';

export interface LocalHostComponentSchema {
  readonly name: string;
  readonly form: LocalHostComponentForm;
  readonly props: Readonly<Record<string, LocalHostPropSchema>>;
  readonly binding?: LocalHostBindingSchema;
  readonly body?: 'markdown' | 'raw';
}

export interface LocalEmbeddingOptions {
  readonly expressions?: 'evaluate' | 'literal';
  readonly onUnsupported?: 'error' | 'fallback';
  readonly allowImages?: boolean;
  readonly allowInteractive?: boolean;
  readonly allowExternalSlots?: boolean;
}

export interface LocalFallbackInfo {
  readonly code: string;
  readonly range: SourceRange;
  readonly reasonKey?: string;
}

export interface LocalCompileOptions extends LocalHtmlOptions {
  readonly documentExpressions?: import('../sdk/document-expressions').LocalDocumentExpressionContract;
  readonly documentExpressionsV2?: import('../sdk/document-expressions').LocalDocumentExpressionContractV2;
  readonly embedding?: LocalEmbeddingOptions;
  readonly observer?: import('./observability').LocalObserver;
  readonly limits?: LocalCompileLimits;
  readonly markdownBreaks?: boolean;
  readonly hostComponents?: readonly LocalHostComponentSchema[];
  readonly config?: LocalConfig;
  readonly strict?: boolean;
  readonly sourcePhase?: LocalSourcePhase;
  readonly htmlIslands?: boolean | LocalHtmlIslandsOption;
}

export type LocalCompileResult =
  | {
      ok: true;
      document: LocalDocument;
      diagnostics: Diagnostic[];
      recoveries?: LocalRecovery[];
      status?: Exclude<LocalCompileStatus, 'failed'>;
      transientDiagnostics?: Diagnostic[];
    }
  | {
      ok: false;
      diagnostics: Diagnostic[];
      recoveries?: LocalRecovery[];
      status?: 'failed';
      transientDiagnostics?: Diagnostic[];
    };

export interface LocalSnapshot { revision: number; state: Readonly<Record<string, LocalValue>> }

export interface LocalRuntimeOptions {
  readonly network?: NetworkConfig;
  readonly externalValues?: Readonly<Record<string, LocalValue>>;
  readonly documentId?: string;
  readonly randomSeed?: number;
  readonly componentState?: unknown;
  readonly componentStateStorage?: LocalComponentStateStorage;
  readonly componentStateWriteDelayMs?: number;
  readonly configKey?: string;
  readonly legacyConfigKeys?: readonly string[];
  readonly services?: LocalRuntimeServices;
}

export interface LocalRuntime {
  document: LocalDocument;
  readonly network?: ComponentNetwork;
  readonly services?: LocalRuntimeServices;
  snapshot(): LocalSnapshot;
  get(node: LocalNode, slot?: string): LocalValue;
  set(node: LocalNode, value: LocalValue, slot?: string): Diagnostic[];
  setMany(node: LocalNode, values: Readonly<Record<string, LocalValue>>): Diagnostic[];
  parameterNames(): readonly string[];
  getParameter(name: string): LocalValue | undefined;
  getParameters(): Readonly<Record<string, LocalValue>>;
  readSubmissionFields?(fields: readonly string[]): LocalSubmissionFieldsResult;
  registerSubmissionField?(node: LocalNode, check: LocalSubmissionFieldCheck): () => void;
  setParameter(name: string, value: LocalValue): Diagnostic[];
  setParameters(values: Readonly<Record<string, LocalValue>>): Diagnostic[];
  getExternal(name: string): LocalValue | undefined;
  getExternalValues(): Readonly<Record<string, LocalValue>>;
  setExternalValues(values: Readonly<Record<string, LocalValue>>): Diagnostic[];
  evaluate(expression: string): LocalValue;
  validate(): Diagnostic[];
  text(template: string): string;
  reset(node: LocalNode): void;
  resetToken(node: LocalNode): number;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export type LocalSubmissionFieldProblem = 'invalid' | 'required';
export type LocalSubmissionFieldCheck = (value: LocalValue) => LocalSubmissionFieldProblem | undefined;
export type LocalSubmissionFieldsResult =
  | { ok: true; payload: JsonPayload }
  | { ok: false; field: string; reason: 'unavailable' | LocalSubmissionFieldProblem };

export const localKey = (node: LocalNode): string => node.attrs?.bind ?? `@${node.id}`;

/** The local syntax revision accepted and rendered by this build. */
export const LOCAL_SYNTAX_VERSION = 'v1' as const;
export const LEGACY_SYNTAX_VERSION = 'local-draft-4' as const;

/** Both spellings identify the same syntax. Keep the original source for state digests. */
export function isCurrentSyntaxVersion(version: unknown): boolean {
  return version === LOCAL_SYNTAX_VERSION || version === LEGACY_SYNTAX_VERSION;
}
