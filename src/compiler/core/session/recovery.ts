import type { SessionAssembly } from '../../../local/configuration/session-assembly';
import { compileTracked, type LocalCompilerServices } from '../semantics/tracked';
import { normalizeSourceRanges, type ParsedLocal } from '../syntax/document-parser';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import type { Diagnostic, LocalCompileOptions, LocalCompileResult, LocalNode, LocalRecovery, SourceRange } from '../../../local/types';

export const LOCAL_STREAMING_MAX_ATTEMPTS = 6;

export interface LocalStreamingTrackedCompile {
  result: LocalCompileResult;
  parsed?: ParsedLocal;
  transientDiagnostics: readonly Diagnostic[];
  literalRanges: readonly SourceRange[];
  attempts: number;
  timings: Record<string, number>;
}

const DEFINITE_PREFIXES = [
  'local.options', 'local.budget', 'local.version', 'local.embedding',
  'local.parse', 'local.security', 'local.config', 'local.registry', 'local.capability',
];
const DEFINITE_CODES = new Set(['local.macro.depth', 'local.macro.conflict', 'local.macro.recursion']);

const isDefiniteDiagnostic = ({ severity, code }: Diagnostic, source: string) =>
  typeof source !== 'string' || (severity === 'error' && (code.startsWith('local.html.') || DEFINITE_CODES.has(code)
    || DEFINITE_PREFIXES.some(p => code === p || code.startsWith(`${p}.`))));

function partitionDiagnostics(diagnostics: readonly Diagnostic[], source: string) {
  const definite: Diagnostic[] = [], transient: Diagnostic[] = [];
  for (const d of diagnostics) (isDefiniteDiagnostic(d, source) ? definite : transient).push(d);
  return { definite, transient };
}

const diagnosticId = (d: Diagnostic) => `${d.code}:${d.range.start}:${d.range.end}`;
const compareDiagnostics = (a: Diagnostic, b: Diagnostic) =>
  a.range.start - b.range.start || a.range.end - b.range.end || a.line - b.line || a.column - b.column
  || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);

function mergeDiagnostics(groups: readonly (readonly Diagnostic[])[]): Diagnostic[] {
  const seen = new Map<string, Diagnostic>();
  for (const group of groups) for (const d of group) { const k = diagnosticId(d); if (!seen.has(k)) seen.set(k, d); }
  return [...seen.values()].sort(compareDiagnostics);
}

function diagnosticsForPartial(groups: readonly (readonly Diagnostic[])[], all: Diagnostic[]) {
  const isUnfinished = ({ code }: Diagnostic) => code === 'local.author.unclosed' || code === 'local.version.malformed';
  const diagnostics = all.filter(d => !isUnfinished(d)), reported = new Set(diagnostics.map(diagnosticId));
  return { diagnostics, transientDiagnostics: mergeDiagnostics([...groups, all.filter(isUnfinished)]).filter(d => !reported.has(diagnosticId(d))) };
}

const sameRanges = (a: readonly SourceRange[], b: readonly SourceRange[]) =>
  a.length === b.length && a.every((r, i) => r.start === b[i].start && r.end === b[i].end);

function literalRangeForDiagnostic(d: Diagnostic, source: string, nodes: readonly LocalNode[]): SourceRange {
  const length = source.length, start = Math.max(0, Math.min(length, d.range.start)), end = Math.max(start, Math.min(length, d.range.end));
  const owner = nodes.find(n => n.range.start <= start && n.range.end >= end);
  if (owner) return { start: owner.range.start, end: owner.range.end };
  let lineStart = start, lineEnd = start;
  while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
  while (lineEnd < length && source[lineEnd] !== '\n') lineEnd++;
  if (lineEnd < length) lineEnd++;
  return lineEnd > lineStart ? { start: lineStart, end: lineEnd } : { start, end: length };
}

function extendLiteralRanges(
  current: readonly SourceRange[], diagnostics: readonly Diagnostic[],
  parsed: ParsedLocal | undefined, source: string, forceToEof: boolean,
): SourceRange[] {
  const nodes = parsed?.nodes ?? [];
  const next = normalizeSourceRanges([...current, ...diagnostics.map(d => literalRangeForDiagnostic(d, source, nodes))], source.length);
  const earliest = diagnostics.reduce((min, d) => Math.min(min, d.range.start), source.length);
  return forceToEof || sameRanges(next, current)
    ? normalizeSourceRanges([...(forceToEof ? next : current), { start: earliest, end: source.length }], source.length) : next;
}

function streamingParserOptions(options: LocalCompileOptions | undefined): LocalCompileOptions | undefined {
  if (options === undefined) return { sourcePhase: 'streaming' };
  if (options === null || typeof options !== 'object' || Array.isArray(options)) return options;
  const declared = (options as { sourcePhase?: unknown }).sourcePhase;
  return declared !== undefined && declared !== 'streaming' && declared !== 'final' ? options : { ...options, sourcePhase: 'streaming' };
}

export const compileStreaming = (
  assembly: SessionAssembly, source: string, options?: LocalCompileOptions, services?: LocalCompilerServices, collectPerformance = false,
): LocalStreamingTrackedCompile => compileRecovering(assembly, source, streamingParserOptions(options), services, collectPerformance, true);

/** Stabilize a loose final preview with the same literal recovery as a stream. */
export function compileRecovering(
  assembly: SessionAssembly, source: string, options: LocalCompileOptions | undefined,
  services: LocalCompilerServices | undefined, collectPerformance: boolean, streaming = false,
): LocalStreamingTrackedCompile {
  let literalRanges: SourceRange[] = [], tracked: ReturnType<typeof compileTracked> | undefined, attempts = 0;
  const collected: Diagnostic[][] = [], timings: Record<string, number> = {};
  const addTimings = (t: Record<string, number>) => {
    for (const [k, v] of Object.entries(t)) if (typeof v === 'number' && Number.isFinite(v)) timings[k] = (timings[k] ?? 0) + v;
  };
  const finishOk = (pass: ReturnType<typeof compileTracked>, ranges: readonly SourceRange[]): LocalStreamingTrackedCompile => {
    const base = pass.result as Extract<LocalCompileResult, { ok: true }>;
    let result = base, transientDiagnostics: readonly Diagnostic[] = [];
    if (streaming) {
      const partial = diagnosticsForPartial(collected, base.diagnostics);
      result = { ...base, status: 'partial', ...partial };
      transientDiagnostics = partial.transientDiagnostics;
    } else if (collected.length) {
      const diagnostics = mergeDiagnostics([...collected, base.diagnostics]);
      const recoveries: LocalRecovery[] = [...base.recoveries ?? []];
      for (const d of diagnostics) {
        if (d.severity !== 'error') continue;
        const range = ranges.find(r => r.start <= d.range.start && r.end >= d.range.start);
        if (range) recoveries.push({ code: d.code, causeRange: d.range, affectedRange: range, action: 'literal-fallback', boundary: 'fragment' });
      }
      result = { ...base, diagnostics, recoveries };
    }
    return { result, ...(pass.parsed && { parsed: pass.parsed }), transientDiagnostics, literalRanges: [...ranges], attempts, timings };
  };
  const finishDefinite = (
    pass: ReturnType<typeof compileTracked>, definite: Diagnostic[], transient: Diagnostic[], ranges: readonly SourceRange[],
  ): LocalStreamingTrackedCompile => {
    const mergedTransient = mergeDiagnostics([...collected, transient]);
    return {
      result: streaming ? {
        ok: false, diagnostics: definite, ...(pass.result.recoveries && { recoveries: [...pass.result.recoveries] }),
        status: 'failed', transientDiagnostics: mergedTransient,
      } : { ...pass.result, diagnostics: mergeDiagnostics([...collected, pass.result.diagnostics]) },
      ...(pass.parsed && { parsed: pass.parsed }),
      transientDiagnostics: mergedTransient, literalRanges: [...ranges], attempts, timings,
    };
  };

  for (let attempt = 1; attempt <= LOCAL_STREAMING_MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    tracked = compileTracked(assembly, source, options, services, literalRanges, collectPerformance);
    addTimings(tracked.timings);
    if (tracked.result.ok) return finishOk(tracked, literalRanges);
    const { definite, transient } = partitionDiagnostics(tracked.result.diagnostics, source);
    if (definite.length) return finishDefinite(tracked, definite, transient, literalRanges);
    collected.push(transient);
    if (attempt === LOCAL_STREAMING_MAX_ATTEMPTS) break;
    const next = extendLiteralRanges(literalRanges, transient, tracked.parsed, source, attempt >= LOCAL_STREAMING_MAX_ATTEMPTS - 1);
    if (sameRanges(next, literalRanges)) break;
    literalRanges = next;
  }

  const coversAll = literalRanges.length === 1 && literalRanges[0].start === 0 && literalRanges[0].end === source.length;
  if (typeof source === 'string' && source.length <= MAX_LOCAL_DOCUMENT_LENGTH && !coversAll) {
    const whole = [{ start: 0, end: source.length }];
    const full = compileTracked(assembly, source, options, services, whole, collectPerformance);
    addTimings(full.timings);
    attempts++;
    if (full.result.ok) return finishOk(full, whole);
    const { definite, transient } = partitionDiagnostics(full.result.diagnostics, source);
    if (definite.length) return finishDefinite(full, definite, transient, whole);
    literalRanges = whole;
  }

  const mergedTransient = mergeDiagnostics(collected);
  const failureDiagnostics = tracked && !tracked.result.ok && tracked.result.diagnostics.length ? [...tracked.result.diagnostics]
    : mergedTransient.length ? mergedTransient
      : [{ code: 'local.parse', message: 'The streaming snapshot could not be compiled.', severity: 'error' as const, range: { start: 0, end: 0 }, line: 1, column: 1 }];
  return {
    result: {
      ok: false, diagnostics: failureDiagnostics,
      ...(tracked?.result.recoveries && { recoveries: [...tracked.result.recoveries] }),
      ...(streaming && { status: 'failed', transientDiagnostics: mergedTransient }),
    },
    ...(tracked?.parsed && { parsed: tracked.parsed }),
    transientDiagnostics: mergedTransient, literalRanges: [...literalRanges], attempts, timings,
  };
}
