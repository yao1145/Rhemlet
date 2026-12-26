/** Document-wide compilation services for the checkpoint compiler and recovery. */
import type { LocalCompileOptions, LocalCompileResult, SourceRange } from '../../../local/types';
import { compileLocalCore, invalidOptionsResult } from './compiler-core';
import { compileTraceStatus } from '../diagnostics/compile-status';
import { createLocalTraceId, emitLocalDiagnostic, emitLocalTrace } from '../../../local/observability-core';
import type { SessionAssembly } from '../../../local/configuration/session-assembly';
import type { ParsedLocal } from '../syntax/document-parser';
import type { LocalCompilerCoreServices, LocalTrackedSemanticService, SemanticCacheStats } from './compiler-services';
import type { InlinePlanLookup } from '../../../local/parsing/fast-markdown';
import type { SourceContext } from '../../../local/source/source-context';

export interface LocalCompilerServices {
  parser?: { parse(source: string, options?: LocalCompileOptions, context?: SourceContext, rowPlans?: InlinePlanLookup, literalRanges?: readonly SourceRange[]): ParsedLocal };
  semantic?: LocalTrackedSemanticService;
  rowPlans?: InlinePlanLookup;
}

const nowMs = () => globalThis.performance?.now?.() ?? Date.now();

export function compileTracked(
  assembly: SessionAssembly,
  source: string,
  options?: LocalCompileOptions,
  services?: LocalCompilerServices,
  literalRanges?: readonly SourceRange[],
  collectPerformance = false,
): { result: LocalCompileResult; parsed?: ParsedLocal; semantic?: SemanticCacheStats; timings: Record<string, number>; } {
  let parsed: ParsedLocal | undefined;
  const started = nowMs();
  const timings: Record<string, number> = {};
  let previous = started;
  let parsedAt: number | undefined;
  const mark = (name: string) => {
    if (name === 'parse-start') { if (collectPerformance) previous = nowMs(); return; }
    const time = nowMs();
    timings[name] = time - previous;
    previous = time;
    if (collectPerformance && name === 'parseMs') parsedAt = time;
    if (parsedAt !== undefined && name === 'mathDisplayMs') timings.semanticMs = time - parsedAt;
  };
  services?.semantic?.begin(assembly.compileKey(options));
  const result = compileLocalInternal(assembly, source, options, tree => { parsed = tree; }, services, mark, literalRanges);
  timings.totalMs = nowMs() - started;
  return { result, parsed, ...(services?.semantic ? { semantic: services.semantic.stats } : {}), timings };
}

function coreServices(assembly: SessionAssembly, services?: LocalCompilerServices): LocalCompilerCoreServices {
  return {
    ...(services?.parser ? { parser: services.parser } : {}),
    ...(services?.semantic ? { semantic: services.semantic } : {}),
    ...(services?.rowPlans ? { rowPlans: services.rowPlans } : {}),
    display: assembly.semantics.display && services?.semantic
      ? (source, block) => services.semantic!.display(source, block)
      : assembly.semantics.display,
    htmlFragment: assembly.semantics.htmlFragment,
    plotMath: assembly.semantics.plotMath,
  };
}

export function compileLocalInternal(
  assembly: SessionAssembly,
  source: string,
  options?: LocalCompileOptions,
  capture?: (tree: ParsedLocal) => void,
  services?: LocalCompilerServices,
  mark?: (name: string) => void,
  literalRanges?: readonly SourceRange[],
): LocalCompileResult {
  const optionCheck = assembly.readOptions(options);
  return optionCheck.ok
    ? compileLocalCore(source, options, optionCheck, coreServices(assembly, services), capture, mark, literalRanges)
    : invalidOptionsResult(optionCheck);
}

/** Shared observed-compilation envelope without owning a parser or a cache. */
export function compileObserved(
  options: LocalCompileOptions | undefined,
  compile: (mark?: (stage: string) => void) => LocalCompileResult,
): LocalCompileResult {
  const observer = options?.observer;
  const traceId = observer?.onTrace ? createLocalTraceId() : undefined;
  const started = traceId ? nowMs() : 0;
  let parseStartedAt: number | undefined;
  let parsedAt: number | undefined;
  let semanticEndedAt: number | undefined;
  const mark = traceId ? (stage: string) => {
    if (stage === 'parse-start') parseStartedAt = nowMs();
    else if (stage === 'parseMs') parsedAt = nowMs();
    else if (stage === 'mathDisplayMs') semanticEndedAt = nowMs();
  } : undefined;
  if (traceId) emitLocalTrace(observer, { type: 'compile-start', traceId, timestamp: Date.now() });
  const result = compile(mark);
  if (observer?.onDiagnostic) {
    for (const diagnostic of result.diagnostics) emitLocalDiagnostic(observer, diagnostic);
    for (const diagnostic of result.transientDiagnostics ?? []) emitLocalDiagnostic(observer, diagnostic);
  }
  if (traceId) {
    emitLocalTrace(observer, {
      type: 'compile-end', traceId, timestamp: Date.now(), status: compileTraceStatus(result),
      durationMs: Math.max(0, Math.round(nowMs() - started)),
      ...(parseStartedAt === undefined || parsedAt === undefined ? {} : { parseMs: Math.max(0, Math.round(parsedAt - parseStartedAt)) }),
      ...(parsedAt === undefined || semanticEndedAt === undefined ? {} : { semanticMs: Math.max(0, Math.round(semanticEndedAt - parsedAt)) }),
    });
  }
  return result;
}
