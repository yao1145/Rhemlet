import type {
  Diagnostic,
  LocalCompileOptions,
  LocalComputation,
  LocalDynamicConstraints,
  LocalExternal,
  LocalHtmlPolicy,
  LocalMathDisplayIssue,
  LocalNode,
  LocalValueKind,
} from '../../../local/types';
import { localCodeUnitPrefix, type SourceContext } from '../../../local/source/source-context';
import type { InlinePlanLookup } from '../../../local/parsing/fast-markdown';
import type { ParsedLocal } from '../syntax/document-parser';
import type { LocalExpression } from '../../../local/evaluation/expression/compile';
import type { LatexExpression } from '../../../local/evaluation/math/latex';
import type { Entry, ReportDiagnostic, StructureState } from './compiler-structure';
import type { LocalComponentDefinition } from '../../../sdk/types';
import type { TableShape } from './compiler-tables';
import type { SemanticGraph } from './semantic-graph';
import { MACRO_NODE_PREFIX } from '../../../local/evaluation/expression/internal-names';
import {
  diagnosticEnglish,
  localDiagnosticDetails,
  type LocalDiagnosticDetails,
} from '../../../local/configuration/diagnostics';
import { MAX_LOCAL_DIAGNOSTIC_LENGTH, MAX_LOCAL_DIAGNOSTICS } from '../../../contracts/limits';

export interface LocalCompilerParserService {
  parse(source: string, options?: LocalCompileOptions, context?: SourceContext, rowPlans?: InlinePlanLookup): ParsedLocal;
}

/** Successful semantic products from previous revisions; never replays errors. */
export interface LocalCompilerSemanticService {
  expression(source: string): LocalExpression;
  infer(expression: LocalExpression, environment: Record<string, LocalValueKind>): LocalValueKind;
  attributes<T>(key: string): { value: T; origin: number } | undefined;
  rememberAttributes(key: string, origin: number, value: unknown): void;
  binding<T>(key: string): T | undefined;
  rememberBinding(key: string, value: unknown): void;
  latex(source: string): LatexExpression;
}

export type LocalMathDisplayInspector = (source: string, block: boolean) => readonly LocalMathDisplayIssue[];

export interface SemanticCacheStats {
  expressionsCompiled: number; expressionsReused: number;
  typesInferred: number; typesReused: number;
  attributesValidated: number; attributesReused: number;
  bindingsResolved: number; bindingsReused: number;
  formulasCompiled: number; formulasReused: number;
  displaysInspected: number; displaysReused: number;
  entries: number;
}

export interface LocalTrackedSemanticService extends LocalCompilerSemanticService {
  begin(key: string): void;
  display: LocalMathDisplayInspector;
  readonly stats: SemanticCacheStats;
}

export type LocalHtmlDocumentSanitizer = (
  source: string, policy: LocalHtmlPolicy, maxSyntaxNodes: number,
) => { markup: string; diagnostics: Diagnostic[] };

export type LocalHtmlFragmentSanitizer = (
  source: string, policy: LocalHtmlPolicy, maxSyntaxNodes: number,
) => { markup?: string; diagnostics: Diagnostic[] };

export type LocalCompilerPlotMath = import('../../../local/evaluation/math/plot-service').PlotMath;

export interface LocalCompilerCoreServices {
  sourceIndex?: (source: string) => SourceContext['lexical'];
  parserCapabilities?: readonly string[];
  parser?: LocalCompilerParserService;
  ownedCheckpointNodes?: boolean;
  publishDependencies?: boolean;
  semantic?: LocalCompilerSemanticService;
  graph?: SemanticGraph;
  rowPlans?: InlinePlanLookup;
  display?: LocalMathDisplayInspector;
  htmlFragment?: LocalHtmlFragmentSanitizer;
  plotMath?: LocalCompilerPlotMath;
}

export interface CompileState extends StructureState {
  semantic?: LocalCompilerSemanticService;
  graph?: SemanticGraph;
  macroExpansion?: boolean;
  symbolKinds?: Record<string, LocalValueKind>;
  display?: LocalMathDisplayInspector;
  htmlFragment?: LocalHtmlFragmentSanitizer;
  plotMath?: LocalCompilerPlotMath;
  source: string;
  lineStarts: number[];
  nodes: LocalNode[];
  diagnostics: Diagnostic[];
  definitionsByName: ReadonlyMap<string, LocalComponentDefinition>;
  entries: Entry[];
  tableShapes: Map<string, TableShape | null>;
  bindingSlots: Record<string, Record<string, string>>;
  bindingKinds: Record<string, LocalValueKind>;
  computationKinds: Record<string, LocalValueKind>;
  computations: Record<string, LocalComputation>;
  externals: Record<string, LocalExternal>;
  externalKinds: Record<string, LocalValueKind>;
  dynamicConstraints: Record<string, LocalDynamicConstraints>;
  expressionKinds: Map<string, LocalValueKind | null>;
}

/** Replay a semantic product for unchanged authored input and symbol reads. */
export function semanticTask<T>(
  state: Pick<CompileState, 'graph' | 'source' | 'report'>,
  stage: string, node: LocalNode, evaluate: (report: ReportDiagnostic) => T,
  inputs: readonly unknown[] = [],
  relocatable = true,
): T {
  if (!state.graph) return evaluate(state.report);
  const expanded = node.id.startsWith(MACRO_NODE_PREFIX);
  const key = relocatable && !expanded ? state.graph.location(stage, node.range) : stage + ':' + node.id;
  return state.graph.run(key,
    [state.source.slice(node.range.start, node.range.end),
      ...(expanded ? [JSON.stringify([node.attrs, node.value, node.macroLiteralAttrs, node.macroMathScope])] : []),
      ...inputs], state.report, evaluate);
}

/** Global Markdown definitions can change a reference-bearing subtree's shape. */
export function semanticBodyKey(state: Pick<CompileState, 'source' | 'macroExpansion'>, node: LocalNode): string | undefined {
  const text = state.source.slice(node.range.start, node.range.end);
  if (!text.includes('[') && !(state.macroExpansion
    && (node.id.startsWith(MACRO_NODE_PREFIX) || /<use(?:[\s/>])/i.test(text)))) return;
  return JSON.stringify(node, (key, value) => key === 'range' ? undefined : value);
}

export function lineIndexAt(lineStarts: readonly number[], offset: number, length: number): number {
  const target = Math.max(0, Math.min(length, offset));
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (lineStarts[middle] <= target) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function buildDiagnostic(
  code: string,
  text: string,
  severity: 'error' | 'warning',
  safeStart: number,
  safeEnd: number,
  lineIndex: number,
  lineStart: number,
  resolved: LocalDiagnosticDetails | undefined,
  phase: Diagnostic['phase'],
  recoverable: boolean,
  relatedRanges?: Diagnostic['relatedRanges'],
): Diagnostic {
  const bounded = localDiagnosticDetails(resolved?.key ?? code, resolved?.params);
  return {
    code,
    message: text.length > MAX_LOCAL_DIAGNOSTIC_LENGTH
      ? `${localCodeUnitPrefix(text, MAX_LOCAL_DIAGNOSTIC_LENGTH - 1)}…`
      : text,
    severity,
    range: { start: safeStart, end: safeEnd },
    ...(relatedRanges?.length ? { relatedRanges } : {}),
    line: lineIndex + 1,
    column: safeStart - lineStart + 1,
    messageKey: bounded.key,
    phase,
    recoverable,
    ...(bounded.params ? { params: bounded.params } : {}),
  };
}

/** Host schemas are validated before parsing; an unmatched node only warns. */
export function reportWarning(
  state: CompileState,
  code: string,
  message: string | LocalDiagnosticDetails,
  start: number,
  end = start + 1,
  details?: LocalDiagnosticDetails,
): void {
  if (state.diagnostics.length >= MAX_LOCAL_DIAGNOSTICS) return;
  const resolved = typeof message === 'string' ? details : message;
  const text = typeof message === 'string' ? message : diagnosticEnglish(message);
  const safeStart = Math.max(0, Math.min(state.source.length, start));
  const safeEnd = Math.max(safeStart, Math.min(state.source.length, Math.max(safeStart, end)));
  const lineIndex = lineIndexAt(state.lineStarts, safeStart, state.source.length);
  state.diagnostics.push(buildDiagnostic(
    code, text, 'warning', safeStart, safeEnd, lineIndex, state.lineStarts[lineIndex],
    resolved, code.includes('budget') ? 'resource' : 'semantic', true,
  ));
}
