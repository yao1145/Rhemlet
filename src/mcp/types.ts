import type { LocalCapabilityManifest } from '../authoring/capabilities';
import type { AuthorBinding, AuthorMacroDefinition } from '../local/source/authoring';
import type { AuthorQuickFix } from '../local/source/author-fixes';
import type { LocalDocumentSymbol } from '../local/source/author-symbols';
import type { LocalStateFile } from '../local/runtime/state';
import type {
  Diagnostic,
  LocalCompileOptions,
  LocalDiagnosticRelatedRange,
  LocalField,
  LocalLocale,
  LocalSourcePhase,
  LocalValue,
} from '../local/types';
import type { LocalExportTarget } from '../export';
import type { LocalPdfSupportReport } from '../pdf';
import type {
  LocalDocumentExpressionContract,
  LocalDocumentExpressionContractV2,
} from '../sdk/document-expressions';

/** Machine-readable format identifier for programmatic agent tool results. */
export const LOCAL_AGENT_TOOLS_FORMAT = 'reactive-md-agent-tools/v1' as const;

/** Machine-readable format identifier for the ReactiveMD MCP server. */
export const LOCAL_MCP_SERVER_FORMAT = 'reactive-md-mcp/v1' as const;

/** Supported MCP protocol revisions in preference order. */
export const LOCAL_MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;

export type LocalMcpProtocolVersion = (typeof LOCAL_MCP_PROTOCOL_VERSIONS)[number];
export type LocalAgentPreset = 'default' | 'minimal' | 'none';
export type LocalDocumentExpressionsInput =
  | string
  | LocalDocumentExpressionContract
  | LocalDocumentExpressionContractV2;

export interface LocalAgentProjectOptions {
  readonly preset?: LocalAgentPreset;
  readonly projectRoot?: string;
  readonly themeDir?: string;
  readonly pluginDir?: string;
  readonly extensions?: string;
  readonly documentExpressions?: LocalDocumentExpressionsInput;
  readonly locale?: LocalLocale;
  readonly theme?: string;
  readonly compileOptions?: LocalCompileOptions;
}

export interface LocalAgentCapabilitiesInput extends LocalAgentProjectOptions {
  readonly includeExamples?: boolean;
  readonly includeDiagnostics?: boolean;
  readonly componentName?: string;
  readonly functionName?: string;
  readonly category?: string;
  readonly summaryOnly?: boolean;
}

export interface LocalAgentCapabilitiesSummary {
  readonly format: LocalCapabilityManifest['format'];
  readonly engineVersion: LocalCapabilityManifest['engineVersion'];
  readonly sdkVersion: LocalCapabilityManifest['sdkVersion'];
  readonly syntaxVersion: LocalCapabilityManifest['syntaxVersion'];
  readonly locale: LocalLocale;
  readonly config: LocalCapabilityManifest['config'];
  readonly syntax: LocalCapabilityManifest['syntax'];
  readonly componentNames: readonly string[];
  readonly builtinFunctionNames: readonly string[];
  readonly hostFunctionNames: readonly string[];
  readonly componentCount: number;
  readonly functionCount: number;
}

export interface LocalAgentCapabilitiesResult {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly filtered: boolean;
  readonly summaryOnly: boolean;
  readonly manifest?: LocalCapabilityManifest;
  readonly summary?: LocalAgentCapabilitiesSummary;
  readonly components?: LocalCapabilityManifest['components'];
  readonly functions?: {
    readonly builtin: LocalCapabilityManifest['functions']['builtin'];
    readonly host: LocalCapabilityManifest['functions']['host'];
  };
}

export interface LocalAgentDiagnostic {
  readonly code: string;
  readonly severity: Diagnostic['severity'];
  readonly message: string;
  readonly range: { readonly start: number; readonly end: number };
  readonly line: number;
  readonly column: number;
  readonly relatedRanges?: readonly LocalDiagnosticRelatedRange[];
  readonly quickFix?: AuthorQuickFix;
}

export interface LocalAgentCheckInput extends LocalAgentProjectOptions {
  readonly source?: string;
  readonly filePath?: string;
  readonly sourcePhase?: LocalSourcePhase;
  readonly strict?: boolean;
  readonly revision?: string | number;
  readonly includeQuickFixes?: boolean;
  readonly includeSymbols?: boolean;
}

export interface LocalAgentCheckResult {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly revision?: string | number;
  readonly sourceDigest: string;
  readonly sourcePhase: LocalSourcePhase;
  readonly strict: boolean;
  readonly status?: 'partial' | 'valid' | 'recovered' | 'failed';
  readonly requiresRuntime: boolean;
  readonly usedComponents: readonly string[];
  readonly diagnostics: readonly LocalAgentDiagnostic[];
  readonly transientDiagnostics?: readonly LocalAgentDiagnostic[];
  readonly symbols?: readonly LocalDocumentSymbol[];
  readonly bindings?: readonly AuthorBinding[];
  readonly macros?: readonly AuthorMacroDefinition[];
}

export type SerializedLocalScalar = string | number | boolean | null;

export interface SerializedLocalColumn {
  readonly name: string;
  readonly type: LocalField['type'];
}

export interface SerializedLocalTable {
  readonly kind: 'table';
  readonly columns: readonly SerializedLocalColumn[];
  readonly rows: readonly (readonly SerializedLocalScalar[])[];
}

export interface SerializedLocalRecordField {
  readonly name: string;
  readonly type: LocalField['type'];
  readonly value: SerializedLocalScalar;
}

export interface SerializedLocalRecord {
  readonly kind: 'record';
  readonly fields: readonly SerializedLocalRecordField[];
}

export type SerializedLocalValue =
  | SerializedLocalScalar
  | readonly string[]
  | readonly number[]
  | SerializedLocalTable
  | SerializedLocalRecord;

export interface LocalAgentEvaluateStepInput {
  readonly label?: string;
  readonly parameters?: Readonly<Record<string, LocalValue>>;
  readonly externalValues?: Readonly<Record<string, LocalValue>>;
  readonly expressions: readonly string[];
  readonly templates?: readonly string[];
}

export interface LocalAgentEvaluateInput extends LocalAgentProjectOptions {
  readonly source?: string;
  readonly filePath?: string;
  readonly revision?: string | number;
  readonly parameters?: Readonly<Record<string, LocalValue>>;
  readonly externalValues?: Readonly<Record<string, LocalValue>>;
  readonly expressions?: readonly string[];
  readonly templates?: readonly string[];
  readonly steps?: readonly LocalAgentEvaluateStepInput[];
}

export interface LocalAgentExpressionOutcome {
  readonly ok: boolean;
  readonly value?: SerializedLocalValue;
  readonly error?: string;
}

export interface LocalAgentEvaluateStepResult {
  readonly label?: string;
  readonly parameters: Readonly<Record<string, SerializedLocalValue>>;
  readonly parameterDiagnostics: readonly LocalAgentDiagnostic[];
  readonly externalDiagnostics: readonly LocalAgentDiagnostic[];
  readonly validationDiagnostics: readonly LocalAgentDiagnostic[];
  readonly values: Readonly<Record<string, LocalAgentExpressionOutcome>>;
  readonly templates?: Readonly<Record<string, string>>;
}

export interface LocalAgentEvaluateResult {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly revision?: string | number;
  readonly sourceDigest: string;
  readonly diagnostics: readonly LocalAgentDiagnostic[];
  readonly initialParameters: Readonly<Record<string, SerializedLocalValue>>;
  readonly steps: readonly LocalAgentEvaluateStepResult[];
}

export interface LocalAgentAssetCheck {
  readonly url: string;
  readonly ok: boolean;
  readonly mime?: string;
  readonly bytes?: number;
  readonly reason?: string;
}

export interface LocalAgentPreflightExportInput extends LocalAgentProjectOptions {
  readonly source?: string;
  readonly filePath?: string;
  readonly target: LocalExportTarget;
  readonly revision?: string | number;
  readonly parameters?: Readonly<Record<string, LocalValue>>;
  readonly stateFile?: string | LocalStateFile;
  readonly checkPdfSupport?: boolean;
  readonly assetRoot?: string;
  readonly requiredResources?: readonly string[];
}

export interface LocalAgentPreflightExportResult {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly target: LocalExportTarget;
  readonly revision?: string | number;
  readonly sourceDigest: string;
  readonly requiresRuntime: boolean;
  readonly usedComponents: readonly string[];
  readonly diagnostics: readonly LocalAgentDiagnostic[];
  readonly extensions?: {
    readonly protocol: string;
    readonly components: readonly {
      readonly id: string;
      readonly name: string;
      readonly version: string;
      readonly digest: string;
    }[];
  };
  readonly resources: readonly {
    readonly id: string;
    readonly digest?: string;
  }[];
  readonly assets?: readonly LocalAgentAssetCheck[];
  readonly pdfSupport?: LocalPdfSupportReport;
}

export interface LocalAgentImportDatasetInput extends LocalAgentProjectOptions {
  readonly content?: string;
  readonly filePath?: string;
  readonly format: 'csv' | 'json';
  readonly name?: string;
  readonly key?: string;
  readonly types?: readonly LocalField['type'][];
}

export interface LocalAgentImportDatasetResult {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly source: string;
  readonly sourceDigest: string;
  readonly diagnostics: readonly LocalAgentDiagnostic[];
}

export interface LocalAgentTextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface LocalAgentQuickFixSelector {
  readonly diagnosticIndex?: number;
  readonly diagnosticCode?: string;
}

export interface LocalAgentApplyEditsInput extends LocalAgentProjectOptions {
  readonly source?: string;
  readonly filePath?: string;
  readonly write?: boolean;
  readonly expectedSourceDigest: string;
  readonly expectedRevision?: string | number;
  readonly edits?: readonly LocalAgentTextEdit[];
  readonly applyQuickFix?: LocalAgentQuickFixSelector;
}

export interface LocalAgentApplyEditsSuccess {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: boolean;
  readonly appliedEdits: readonly LocalAgentTextEdit[];
  readonly previousSourceDigest: string;
  readonly sourceDigest: string;
  readonly source: string;
  readonly diagnostics: readonly LocalAgentDiagnostic[];
  readonly wrote?: boolean;
}

export interface LocalAgentApplyEditsStale {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: false;
  readonly reason: 'stale-revision';
  readonly expectedSourceDigest: string;
  readonly actualSourceDigest: string;
  readonly expectedRevision?: string | number;
}

export interface LocalAgentApplyEditsRejected {
  readonly format: typeof LOCAL_AGENT_TOOLS_FORMAT;
  readonly ok: false;
  readonly reason: 'invalid-edits' | 'no-quick-fix';
  readonly message: string;
  readonly previousSourceDigest: string;
}

export type LocalAgentApplyEditsResult =
  | LocalAgentApplyEditsSuccess
  | LocalAgentApplyEditsStale
  | LocalAgentApplyEditsRejected;

export interface LocalAgentToolkit {
  capabilities(input?: LocalAgentCapabilitiesInput): Promise<LocalAgentCapabilitiesResult>;
  checkDocument(input: LocalAgentCheckInput): Promise<LocalAgentCheckResult>;
  evaluateDocument(input: LocalAgentEvaluateInput): Promise<LocalAgentEvaluateResult>;
  preflightExport(input: LocalAgentPreflightExportInput): Promise<LocalAgentPreflightExportResult>;
  importDataset(input: LocalAgentImportDatasetInput): Promise<LocalAgentImportDatasetResult>;
  applyEdits(input: LocalAgentApplyEditsInput): Promise<LocalAgentApplyEditsResult>;
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface LocalMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface LocalMcpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface LocalMcpServerOptions extends LocalAgentProjectOptions {
  readonly name?: string;
  readonly version?: string;
}

export interface LocalMcpServer {
  readonly format: typeof LOCAL_MCP_SERVER_FORMAT;
  readonly toolkit: LocalAgentToolkit;
  readonly tools: readonly LocalMcpToolDefinition[];
  readonly resources: readonly LocalMcpResourceDefinition[];
  handleMessage(rawMessage: string | JsonRpcRequest): Promise<JsonRpcResponse | null>;
}

export interface LocalMcpStdioServerOptions extends LocalMcpServerOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
}

export interface LocalMcpStdioServer {
  readonly server: LocalMcpServer;
  readonly closed: Promise<void>;
  close(): void;
}
