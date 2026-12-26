import {
  applyLocalResultPatch, applySharedLocalResultPatch, cloneLocalCompileResult, diffSourceEdit,
  LOCAL_RESULT_PATCH_PROTOCOL, type LocalResultPatch, type LocalSourceEdit,
} from './compile-patch';
import { decodeFlatCompiledData, FLAT_COMPILED_DATA_PROTOCOL, type FlatCompiledData } from './flat-compiled-data';
import type { Diagnostic, LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from '../../local/types';
import { compileTraceStatus } from '../core/diagnostics/compile-status';
import { createLocalObservabilityDiagnostic } from '../../local/observability';
import { createLocalTraceId, emitLocalDiagnostic, emitLocalTrace, type LocalObserver, type LocalTraceEvent } from '../../local/observability-core';
import type { AuthorAnalysis } from '../../local/source/authoring';
import { validAuthorFunctions } from '../../local/source/author-functions';
import { matchesDeclarationIdentity, readDocumentExpressionOption } from '../../sdk/document-expressions';
import { localCodeUnitPrefix } from '../../local/source/source-context';
import type { LocalCompileSession } from '../../local/compilation/dispatch';
import type { CompilerSelection } from '../../local/compilation/backend';
import type { LocalIncrementalStats } from '../core/session/worker-session';
import {
  compilePhaseMetrics, LOCAL_COMPILE_DELAY_MS, messageOf, now, safeDuration,
  snapshotWorkerOptions, workerOptionsKey,
} from './worker-job-core';
import type { SessionAssembly } from '../../local/configuration/session-assembly';
import type * as FallbackServices from './worker-client-fallback';
import { isPatchEdit } from './worker-patch-guard';

type ClientKeys = Pick<SessionAssembly, 'readConfig' | 'compileKey'>;
export type LocalCompileProtocol = typeof LOCAL_RESULT_PATCH_PROTOCOL;

interface WireContext { id: number; documentId?: string; traceId?: string; requestId?: number; sourceRevision?: number; }
interface CompileRequestBase extends WireContext {
  collectPerformance?: boolean; includeAuthorAnalysis?: boolean; previewFirst?: boolean;
  protocol?: LocalCompileProtocol; revision?: number;
}
export interface LocalCompileRequest extends CompileRequestBase {
  flatResults?: typeof FLAT_COMPILED_DATA_PROTOCOL; reuseSource?: boolean;
  source: string; options?: LocalCompileOptions; sourcePhase?: LocalSourcePhase;
}
export interface LocalCompilePatchRequest extends CompileRequestBase {
  protocol: LocalCompileProtocol; baseRevision: number; revision: number;
  edit: LocalSourceEdit; targetLength?: number; optionsKey?: string;
}
export type LocalCompileWorkerRequest = LocalCompileRequest | LocalCompilePatchRequest;

export interface LocalCompileWorkerMetrics {
  syntaxFallback?: LocalIncrementalStats['syntaxFallback']; fallbackCodeUnits?: number;
  backend?: 'v2' | 'v3'; route?: LocalIncrementalStats['route']; fallbackReason?: string;
  precompiledMs?: number; parseMs?: number; semanticMs?: number; compiledBlocks?: number; reusedBlocks?: number;
  reuseMs?: number; rebuildMs?: number; analysisMs?: number; compileMs?: number;
  patchEncodeMs?: number; patchNodes?: number; patchFallback?: 'cost';
  patchBytes?: number; fullBytes?: number; preparationMs?: number;
}
export interface LocalCompileMetrics {
  queueMs?: number; roundTripMs?: number; applyMs?: number;
  worker?: LocalCompileWorkerMetrics; main?: LocalCompileWorkerMetrics;
}
interface SuccessResponseMeta extends WireContext {
  ok: true; documentExpressionKey?: string; analysis?: AuthorAnalysis; analysisPending?: true;
  duration: number; sourcePhase?: LocalSourcePhase; incremental?: Readonly<LocalIncrementalStats>;
  protocol?: LocalCompileProtocol; revision?: number; metrics?: LocalCompileWorkerMetrics;
}
export interface LocalCompilePatchResponse extends SuccessResponseMeta {
  protocol: LocalCompileProtocol; baseRevision: number; revision: number; patch: LocalResultPatch;
}
export type LocalCompileResponse =
  | (SuccessResponseMeta & { result: LocalCompileResult; sourceOmitted?: true })
  | (WireContext & { ok: false; message: string; retryFull?: boolean; code?: string; revision?: number });
export type LocalCompileFlatResponse = Omit<Extract<LocalCompileResponse, { ok: true }>, 'result'> & { flatResult: FlatCompiledData };
export type LocalCompileWorkerResponse = LocalCompileResponse | LocalCompilePatchResponse | LocalCompileFlatResponse;

export interface LocalCompileWorker {
  postMessage(message: LocalCompileWorkerRequest): void;
  terminate(): void;
  onmessage: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onmessageerror: ((event: any) => void) | null;
}
export type LocalCompileMode = 'worker' | 'fallback';
export interface LocalCompileOutcome {
  documentId?: string; analysis?: AuthorAnalysis; source: string; result: LocalCompileResult;
  duration: number; mode: LocalCompileMode; options?: LocalCompileOptions;
  metrics?: LocalCompileMetrics; revision?: number; sourcePhase?: LocalSourcePhase;
}
export interface LocalCompileSchedulerOptions extends CompilerSelection {
  observer?: LocalObserver; timeoutMs?: number; includeAuthorAnalysis?: boolean;
  createWorker(): LocalCompileWorker;
  fallbackCompile?(source: string, options?: LocalCompileOptions, sourcePhase?: LocalSourcePhase): LocalCompileResult;
  onPreview?(outcome: LocalCompileOutcome): void;
  onResult(outcome: LocalCompileOutcome): void;
  onPendingChange?(pending: boolean): void;
  onModeChange?(mode: LocalCompileMode, detail?: string): void;
  delay?: number; shareResults?: boolean;
}
export interface LocalCompileScheduleOptions { documentId?: string; immediate?: boolean; includeAuthorAnalysis?: boolean; }
export interface LocalCompileEditHint { baseSource: string; edit: LocalSourceEdit; }
export interface AnalysisFrame {
  kind: 'author-analysis'; id: number; documentId?: string; traceId?: string;
  sourceRevision?: number; revision: number; analysis: AuthorAnalysis; analysisMs: number;
}

type LocalFallbackSession = Pick<LocalCompileSession, 'compile' | 'dispose' | 'stats'>;
interface CompileJob {
  sourceRevision: number; traceId: string; documentId?: string; includeAuthorAnalysis: boolean;
  editHint?: LocalCompileEditHint; source: string; options?: LocalCompileOptions; optionsKey: string;
  scheduledAt: number; sourcePhase: LocalSourcePhase; explicitPhase: boolean; invalidPhase?: unknown; recovery?: number;
}
interface InFlightJob {
  preview?: LocalCompileOutcome; id: number; job: CompileJob; startedAt: number;
  revision: number; traceId: string; sourceRevision: number;
}
interface CompileBaseline {
  documentId?: string; source: string; optionsKey: string; revision: number; result: LocalCompileResult;
}
type PatchState = 'unknown' | 'enabled' | 'disabled' | 'legacy';

const DECLARED_KINDS = new Set(['string', 'number', 'boolean', 'null', 'array', 'number-array']);
const MAX_COMPILE_FAILURE_DETAIL = 160;
const DOCUMENT_CONTRACT_FAILURE = 'The compiler did not confirm the requested document expression contract';

const expectedDeclarations = (options?: LocalCompileOptions) => options?.documentExpressionsV2 ?? options?.documentExpressions;
const isPatchResponse = (r: LocalCompileWorkerResponse): r is LocalCompilePatchResponse => r.ok && 'patch' in r && r.patch !== undefined;

const errorDiagnostic = (
  code: string, message: string, messageKey: string, phase: 'host' | 'worker', params?: Record<string, string | number>,
): Diagnostic => ({
  code, message, messageKey, phase, recoverable: false, severity: 'error',
  range: { start: 0, end: 0 }, line: 1, column: 1, ...(params && { params }),
});

function validAnalysis(value: unknown, source: string, options?: LocalCompileOptions): value is AuthorAnalysis {
  if (!value || typeof value !== 'object') return false;
  const { length } = source, data = value as AuthorAnalysis;
  if (data.functions !== undefined) {
    try { if (!options || !validAuthorFunctions(data.functions, source, readDocumentExpressionOption(options))) return false; }
    catch { return false; }
  }
  if (!Array.isArray(data.tokens) || data.tokens.length > length + 1
    || !Array.isArray(data.bindings) || data.bindings.length > length + 1
    || !Array.isArray(data.diagnostics)) return false;
  const validRange = (r: any) => r && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end)
    && r.start >= 0 && r.end >= r.start && r.end <= length;
  let end = 0;
  for (const token of data.tokens) {
    if (!token || typeof token.kind !== 'string' || !validRange(token.range) || token.range.start < end) return false;
    end = token.range.end;
  }
  let count = 0;
  for (const b of data.bindings) {
    if (!b || typeof b.name !== 'string' || !Array.isArray(b.declarations) || !Array.isArray(b.references)) return false;
    if (b.declaredKind !== undefined && (!data.functions || b.declarations.length !== 1 || !DECLARED_KINDS.has(b.declaredKind))) return false;
    count += b.declarations.length + b.references.length;
    if (count > length + 1 || !b.declarations.every(validRange) || !b.references.every(validRange)) return false;
  }
  return true;
}

function declaredOptionPhase(options: LocalCompileOptions | undefined): unknown {
  try { return options && typeof options === 'object' && !Array.isArray(options) ? (options as { sourcePhase?: unknown }).sourcePhase : undefined; }
  catch { return undefined; }
}

function createJob(
  keys: ClientKeys, source: string, options: LocalCompileOptions | undefined, sourcePhase?: LocalSourcePhase,
): Omit<CompileJob, 'traceId' | 'sourceRevision' | 'includeAuthorAnalysis'> {
  const snapshot = snapshotWorkerOptions(keys, options);
  const declared = sourcePhase !== undefined ? sourcePhase : declaredOptionPhase(options);
  const validPhase = declared === 'streaming' || declared === 'final' ? declared : undefined;
  return {
    source, options: snapshot, optionsKey: workerOptionsKey(keys, snapshot), scheduledAt: now(),
    sourcePhase: validPhase === 'streaming' ? 'streaming' : 'final',
    explicitPhase: declared !== undefined,
    ...(declared !== undefined && validPhase === undefined && { invalidPhase: declared }),
  };
}

const sameJob = (a: CompileJob, b: CompileJob): boolean =>
  a.source === b.source && a.documentId === b.documentId && a.includeAuthorAnalysis === b.includeAuthorAnalysis
  && a.optionsKey === b.optionsKey && a.sourcePhase === b.sourcePhase
  && a.explicitPhase === b.explicitPhase && a.invalidPhase === b.invalidPhase;

const phaseFields = (job: CompileJob): { sourcePhase?: LocalSourcePhase } =>
  job.invalidPhase === undefined && (job.sourcePhase === 'streaming' || job.explicitPhase)
    ? { sourcePhase: job.sourcePhase } : {};

const failureResult = (job: CompileJob, diagnostic: Diagnostic): LocalCompileResult =>
  job.explicitPhase ? { ok: false, diagnostics: [diagnostic], status: 'failed' } : { ok: false, diagnostics: [diagnostic] };

const invalidSourcePhaseResult = (): LocalCompileResult => ({
  ok: false, status: 'failed',
  diagnostics: [errorDiagnostic('local.options.invalid', 'Compile option sourcePhase must be "streaming" or "final".', 'local.options.invalid.source-phase', 'host')],
});

export function isCompileResult(value: unknown): value is LocalCompileResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as { ok?: unknown; diagnostics?: unknown; document?: unknown };
  return typeof r.ok === 'boolean' && Array.isArray(r.diagnostics) && (!r.ok || (!!r.document && typeof r.document === 'object'));
}

function compileFailureDetail(error: unknown): string {
  const text = messageOf(error).trim();
  return text.length > MAX_COMPILE_FAILURE_DETAIL ? `${localCodeUnitPrefix(text, MAX_COMPILE_FAILURE_DETAIL - 1)}…` : text;
}

const workerContractFailure = (options?: LocalCompileOptions): string =>
  options?.documentExpressionsV2
    ? `${DOCUMENT_CONTRACT_FAILURE} (v2). Refresh the page and Worker assets together; patch-v1 does not negotiate functions.`
    : DOCUMENT_CONTRACT_FAILURE;

const documentContractMatches = (options: LocalCompileOptions | undefined, result: LocalCompileResult): boolean =>
  !result.ok || (!!result.document && matchesDeclarationIdentity(result.document, expectedDeclarations(options)));

function detachAndTerminate(worker: LocalCompileWorker): void {
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  try { worker.terminate(); } catch { /* already gone */ }
}

const buildOutcome = (
  job: CompileJob, result: LocalCompileResult, duration: number, mode: LocalCompileMode,
  metrics: LocalCompileMetrics, extra?: Pick<LocalCompileOutcome, 'analysis' | 'revision'>,
): LocalCompileOutcome => ({
  source: job.source, result, duration, mode,
  ...(job.options !== undefined && { options: job.options }),
  ...phaseFields(job), metrics, ...extra,
});

export function compileFailureDiagnostic(error: unknown): Diagnostic {
  const detail = compileFailureDetail(error);
  return errorDiagnostic(
    'local.worker.compile', detail ? `Compilation failed: ${detail}` : 'Compilation failed',
    detail ? 'local.worker.compile.detail' : 'local.worker.compile', 'worker', detail ? { detail } : undefined,
  );
}

/** Debounces edits, keeps at most one compile in flight, negotiates `patch-v1`, and falls back on worker failure. */
export class WorkerClientScheduler {
  private fallbackServices: typeof FallbackServices | undefined;
  private loadingFallback = false;
  private readonly options: LocalCompileSchedulerOptions;
  private readonly delay: number;
  private worker: LocalCompileWorker | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private queued: CompileJob | null = null;
  private inFlight: InFlightJob | null = null;
  private fallbackSession: { documentId?: string; optionsKey: string; session: LocalFallbackSession } | null = null;
  private baseline: CompileBaseline | null = null;
  private patchState: PatchState = 'unknown';
  private startupFailure: string | null = null;
  private nextId = 1;
  private nextRevision = 1;
  private nextSourceRevision = 1;
  private currentSourceRevision = 0;
  private cancelledThroughSourceRevision = 0;
  private pending = false;
  private disposed = false;
  private readonly requestContexts = new Map<number, { traceId: string; sourceRevision: number }>();
  private readonly obsoleteRequestIds = new Set<number>();
  private readonly reportedStaleRequestIds = new Set<number>();

  constructor(
    options: LocalCompileSchedulerOptions,
    private readonly fallback: typeof FallbackServices | (() => Promise<typeof FallbackServices>),
    private readonly keys: ClientKeys,
  ) {
    if (typeof fallback !== 'function') this.fallbackServices = fallback;
    this.options = options;
    this.delay = typeof options.delay === 'number' && Number.isFinite(options.delay) ? Math.max(0, options.delay) : LOCAL_COMPILE_DELAY_MS;
    try {
      const worker = options.createWorker();
      worker.onmessage = (event) => this.receive(event.data);
      worker.onerror = (event) => {
        const msg = event && typeof (event as { message?: unknown }).message === 'string' ? String((event as { message: string }).message) : '';
        this.handleWorkerFailure(msg || 'The compile worker encountered an error');
      };
      worker.onmessageerror = () => this.handleWorkerFailure('The compile worker could not deliver the compile result');
      this.worker = worker;
    } catch (error) {
      this.worker = null;
      this.startupFailure = compileFailureDetail(error);
      options.onModeChange?.('fallback', `Could not start the compile worker: ${messageOf(error)}`);
    }
  }

  schedule(
    source: string, options?: LocalCompileOptions, hint?: LocalCompileEditHint,
    sourcePhase?: LocalSourcePhase, dispatch?: LocalCompileScheduleOptions,
  ): void {
    if (this.disposed) return;
    const job: CompileJob = {
      ...createJob(this.keys, source, options, sourcePhase),
      documentId: dispatch?.documentId,
      includeAuthorAnalysis: dispatch?.includeAuthorAnalysis ?? this.options.includeAuthorAnalysis === true,
      sourceRevision: this.nextSourceRevision++,
      traceId: createLocalTraceId(),
    };
    this.currentSourceRevision = job.sourceRevision;
    if (this.inFlight && !sameJob(this.inFlight.job, job)) this.obsoleteRequestIds.add(this.inFlight.id);
    if (hint && typeof hint.baseSource === 'string' && isPatchEdit(hint.edit) && hint.edit.to <= hint.baseSource.length
      && hint.baseSource.slice(0, hint.edit.from) + hint.edit.insert + hint.baseSource.slice(hint.edit.to) === source) {
      job.editHint = { baseSource: hint.baseSource, edit: { ...hint.edit } };
    }
    this.queued = job;
    this.clearTimer();
    if (job.sourcePhase === 'streaming') this.baseline = null;
    this.setPending(true);
    if (this.queued !== job) return;
    if (dispatch?.immediate !== true && (job.sourcePhase === 'streaming' || !job.explicitPhase)) {
      this.timer = setTimeout(() => { this.timer = null; this.drain(); }, this.delay);
    } else this.drain();
  }

  cancel(): void {
    if (this.disposed) return;
    const inFlight = this.inFlight;
    const retiring = inFlight !== null && !this.isCancelled(inFlight.job);
    this.cancelledThroughSourceRevision = this.nextSourceRevision - 1;
    this.currentSourceRevision = 0;
    this.clearTimer();
    this.queued = null;
    this.resetProtocol();
    this.disposeFallbackSession();
    this.setPending(false);
    if (retiring && !this.disposed) this.traceWorker(inFlight, 'worker-cancel', { status: 'cancelled' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.inFlight && !this.isCancelled(this.inFlight.job)) this.traceWorker(this.inFlight, 'worker-cancel', { status: 'disposed' });
    this.releaseFlight();
    this.clearTimer();
    this.queued = null;
    this.resetProtocol();
    this.requestContexts.clear();
    this.obsoleteRequestIds.clear();
    this.reportedStaleRequestIds.clear();
    const worker = this.worker;
    this.worker = null;
    if (worker) detachAndTerminate(worker);
    this.pending = false;
    this.disposeFallbackSession();
  }

  private drain(): void {
    if (this.disposed || this.loadingFallback || this.timer !== null || this.inFlight !== null) return;
    const job = this.queued;
    if (job === null) return this.setPending(false);
    this.queued = null;
    this.compile(job);
  }

  private compile(job: CompileJob): void {
    if (job.invalidPhase !== undefined) {
      this.deliver(job, buildOutcome(job, invalidSourcePhaseResult(), 0, this.worker ? 'worker' : 'fallback', { queueMs: safeDuration(now() - job.scheduledAt) }));
      return this.finishRun();
    }
    const worker = this.worker;
    if (!worker) return this.compileFallback(job);
    if (job.sourcePhase === 'streaming') this.baseline = null;
    const id = this.nextId++, revision = this.nextRevision++, startedAt = now();
    const { traceId, sourceRevision } = job, baseline = this.baseline;
    const usePatch = job.sourcePhase === 'final' && this.patchState === 'enabled' && baseline !== null
      && baseline.documentId === job.documentId && baseline.optionsKey === job.optionsKey;
    const header: WireContext & Pick<CompileRequestBase, 'collectPerformance'> = {
      id, traceId, requestId: id, sourceRevision,
      ...(this.options.observer?.onTrace && { collectPerformance: true }),
      ...(job.documentId !== undefined && { documentId: job.documentId }),
    };
    const request: LocalCompileWorkerRequest = usePatch
      ? {
          ...header, protocol: LOCAL_RESULT_PATCH_PROTOCOL, baseRevision: baseline.revision, revision,
          ...(this.options.shareResults && { compactProse: true as const }),
          edit: job.editHint?.baseSource === baseline.source ? job.editHint.edit : diffSourceEdit(baseline.source, job.source) ?? { from: 0, to: 0, insert: '' },
          targetLength: job.source.length, optionsKey: job.optionsKey,
        }
      : {
          ...header, source: job.source, ...(job.options !== undefined && { options: job.options }),
          protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision, flatResults: FLAT_COMPILED_DATA_PROTOCOL,
          reuseSource: true, ...phaseFields(job),
        };
    const flight: InFlightJob = { id, job, startedAt, revision, traceId, sourceRevision };
    this.inFlight = flight;
    const configured = this.options.timeoutMs;
    const timeoutMs = typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? Math.min(2_147_483_647, Math.ceil(configured)) : 30_000;
    this.requestContexts.set(id, { traceId, sourceRevision });
    while (this.requestContexts.size > 128) {
      const oldest = this.requestContexts.keys().next().value!;
      this.requestContexts.delete(oldest);
      this.obsoleteRequestIds.delete(oldest);
      this.reportedStaleRequestIds.delete(oldest);
    }
    this.timeout = setTimeout(() => {
      if (this.inFlight?.id !== id) return;
      const diagnostic = { ...createLocalObservabilityDiagnostic('local.worker.timeout', { timeoutMs, requestId: id, sourceRevision }), phase: 'worker' as const };
      this.obsoleteRequestIds.add(id);
      this.handleWorkerFailure(diagnostic.message, diagnostic);
    }, timeoutMs);
    this.traceWorker(flight, 'worker-request');
    if (this.disposed || this.inFlight !== flight) return;
    if (this.isCancelled(job)) return this.endFlight();
    if (job.includeAuthorAnalysis) {
      request.includeAuthorAnalysis = true;
      if (this.options.onPreview && job.sourcePhase === 'final') request.previewFirst = true;
    }
    try { worker.postMessage(request); }
    catch (error) {
      this.obsoleteRequestIds.add(id);
      this.handleWorkerFailure(`Could not send the source to the compile worker: ${messageOf(error)}`);
    }
  }

  private compileFallback(job: CompileJob, requestId?: number): void {
    if (this.fallbackServices || (this.options.fallbackCompile && !job.includeAuthorAnalysis)) return this.runFallback(job, requestId);
    if (typeof this.fallback !== 'function') return;
    this.loadingFallback = true;
    const settle = (loadFailure?: { error: unknown }, services?: typeof FallbackServices) => {
      this.loadingFallback = false;
      if (this.disposed) return;
      if (services) this.fallbackServices = services;
      if (!this.isCurrentJob(job)) return this.finishRun();
      this.runFallback(job, requestId, loadFailure);
    };
    void this.fallback().then((s) => settle(undefined, s), (error: unknown) => settle({ error }));
  }

  private runFallback(job: CompileJob, requestId?: number, loadFailure?: { error: unknown }): void {
    if (this.disposed) return;
    if (job.sourcePhase === 'streaming') this.baseline = null;
    const started = now();
    const traceBase = { ...(requestId !== undefined && { requestId }), traceId: job.traceId, sourceRevision: job.sourceRevision };
    if (!this.isCurrentJob(job)) return this.finishRun();
    emitLocalTrace(this.options.observer, { type: 'compile-start', ...traceBase, timestamp: Date.now(), status: 'fallback' });
    if (!this.isCurrentJob(job)) return this.finishRun();
    let result: LocalCompileResult;
    try {
      if (loadFailure) throw loadFailure.error;
      const compile = this.options.fallbackCompile ?? ((src: string, opts?: LocalCompileOptions, phase?: LocalSourcePhase) => {
        if (this.fallbackSession?.documentId !== job.documentId || this.fallbackSession?.optionsKey !== job.optionsKey) {
          this.disposeFallbackSession();
          this.fallbackSession = { documentId: job.documentId, optionsKey: job.optionsKey, session: this.fallbackServices!.createLocalCompileSession(this.options) };
        }
        return this.fallbackSession.session.compile(src, opts, phase);
      });
      result = job.explicitPhase
        ? compile(job.source, job.options, job.sourcePhase)
        : job.options === undefined ? compile(job.source) : compile(job.source, job.options);
      if (!documentContractMatches(job.options, result)) result = failureResult(job, compileFailureDiagnostic(DOCUMENT_CONTRACT_FAILURE));
    } catch (error) {
      result = failureResult(job, compileFailureDiagnostic(error));
    }
    const duration = safeDuration(now() - started);
    if (!this.isCurrentJob(job)) return this.finishRun();
    if (this.startupFailure !== null) {
      const detail = this.startupFailure;
      this.startupFailure = null;
      emitLocalTrace(this.options.observer, { type: 'worker-error', ...traceBase, timestamp: Date.now(), status: 'failed', code: 'local.worker.startup', ...(detail && { detail }) });
      if (!this.isCurrentJob(job)) return this.finishRun();
    }
    emitLocalTrace(this.options.observer, { type: 'compile-end', ...traceBase, timestamp: Date.now(), durationMs: duration, status: compileTraceStatus(result) });
    if (!this.isCurrentJob(job)) return this.finishRun();
    const metrics: LocalCompileMetrics = {
      queueMs: safeDuration(started - job.scheduledAt),
      ...(!this.options.fallbackCompile && this.fallbackSession && { main: { compileMs: duration, ...compilePhaseMetrics(this.fallbackSession.session.stats) } }),
    };
    const extra = job.includeAuthorAnalysis && this.fallbackServices
      ? { analysis: this.fallbackServices.analyzeResult(job.source, job.options, result) } : undefined;
    this.deliver(job, buildOutcome(job, result, duration, 'fallback', metrics, extra));
    this.finishRun();
  }

  private receive(wireResponse: LocalCompileWorkerResponse | AnalysisFrame): void {
    if (this.disposed || !wireResponse || typeof wireResponse !== 'object') return;
    const inFlight = this.inFlight;
    if ('kind' in wireResponse) {
      if (wireResponse.kind !== 'author-analysis' || !inFlight?.preview
        || wireResponse.id !== inFlight.id || wireResponse.documentId !== inFlight.job.documentId
        || wireResponse.revision !== inFlight.revision || wireResponse.traceId !== inFlight.traceId
        || wireResponse.sourceRevision !== inFlight.sourceRevision) return;
      const { preview, job } = inFlight;
      this.releaseFlight();
      if (this.isCurrentJob(job)) {
        const analysis = validAnalysis(wireResponse.analysis, job.source, job.options) ? wireResponse.analysis : undefined;
        this.deliver(job, { ...preview, analysis, metrics: { ...preview.metrics!, worker: { ...preview.metrics!.worker, analysisMs: safeDuration(wireResponse.analysisMs) } } });
      }
      return this.finishRun();
    }
    if (!inFlight || wireResponse.id !== inFlight.id) {
      if (Number.isSafeInteger(wireResponse.id) && wireResponse.id > 0 && this.obsoleteRequestIds.has(wireResponse.id)) {
        const ctx = this.requestContexts.get(wireResponse.id);
        if (ctx && ctx.sourceRevision > this.cancelledThroughSourceRevision) {
          this.reportStale(wireResponse.id, ctx.traceId, ctx.sourceRevision, this.queued?.sourceRevision);
        }
      }
      return;
    }
    if (this.isCancelled(inFlight.job)) return this.endFlight();
    if ((wireResponse.requestId !== undefined && wireResponse.requestId !== inFlight.id)
      || (wireResponse.traceId !== undefined && wireResponse.traceId !== inFlight.traceId)
      || (wireResponse.sourceRevision !== undefined && wireResponse.sourceRevision !== inFlight.sourceRevision)
      || wireResponse.documentId !== inFlight.job.documentId) {
      this.reportStale(inFlight.id, inFlight.traceId, inFlight.sourceRevision, this.queued?.sourceRevision);
      return this.handleWorkerFailure('The compile worker returned a response with a mismatched request context.');
    }
    if (inFlight.preview) {
      if (!wireResponse.ok) this.handleWorkerFailure(wireResponse.message);
      return;
    }

    const { job } = inFlight;
    const { response, result, failure, revision, applyMs } = this.decodeResponse(job, wireResponse);
    const roundTripMs = safeDuration(now() - inFlight.startedAt), queueMs = safeDuration(inFlight.startedAt - job.scheduledAt);
    const queued = this.queued, superseded = queued !== null && !sameJob(queued, job);
    const previewFirst = response.ok && response.analysisPending === true && result?.ok && !superseded
      && job.includeAuthorAnalysis && this.options.onPreview && revision === inFlight.revision
      && response.protocol === LOCAL_RESULT_PATCH_PROTOCOL && job.sourcePhase === 'final';
    if (!previewFirst) this.releaseFlight();
    if (this.options.observer?.onTrace) {
      if (failure !== null) this.traceWorker(inFlight, 'worker-error', { durationMs: roundTripMs, queueMs, status: 'failed', code: 'local.worker.compile' });
      else {
        const m = response.ok ? response.metrics : undefined;
        this.traceWorker(inFlight, 'worker-response', {
          durationMs: roundTripMs, queueMs, status: result ? compileTraceStatus(result) : 'retry',
          parseMs: m?.parseMs, semanticMs: m?.semanticMs, reuseMs: m?.reuseMs,
          rebuildMs: m?.rebuildMs, compiledBlocks: m?.compiledBlocks, reusedBlocks: m?.reusedBlocks,
        });
      }
    }
    if (this.disposed) return;
    if (this.isCancelled(job)) { if (this.inFlight === inFlight) this.releaseFlight(); return this.finishRun(); }
    if (superseded) {
      this.obsoleteRequestIds.add(inFlight.id);
      this.reportStale(inFlight.id, inFlight.traceId, inFlight.sourceRevision, queued.sourceRevision);
    } else if (queued !== null && this.queued === queued) this.dropQueued(job);

    const baseMetrics: LocalCompileMetrics = { queueMs, roundTripMs, ...(applyMs > 0 && { applyMs }) };
    if (result !== null) {
      if (!superseded) {
        const analysis = response.ok && job.includeAuthorAnalysis && validAnalysis(response.analysis, job.source, job.options) ? response.analysis : undefined;
        const outcome = buildOutcome(
          job, result, safeDuration(response.ok ? response.duration : 0), 'worker',
          { ...baseMetrics, ...(response.ok && response.metrics && { worker: response.metrics }) },
          { ...(analysis !== undefined && { analysis }), ...(revision !== undefined && { revision }) },
        );
        if (previewFirst) {
          inFlight.preview = outcome;
          if (this.isCurrentJob(job)) {
            this.options.onPreview!({ ...outcome, documentId: job.documentId, result: this.options.shareResults ? result : cloneLocalCompileResult(result) });
          }
          return;
        }
        this.deliver(job, outcome);
      }
      return this.finishRun();
    }
    if (failure !== null) {
      if (!superseded) this.failJob(job, failure, { queueMs, roundTripMs });
      return this.finishRun();
    }
    if (!superseded) {
      const recovery = this.recoverWithFullResult(job);
      if (recovery === 'dispatched') return;
      if (recovery !== 'abandoned') {
        this.patchState = 'disabled';
        this.baseline = null;
        this.failJob(job, 'The compile worker could not apply an incremental result patch', baseMetrics);
      }
    } else if (this.inFlight === null) this.resetProtocol();
    this.finishRun();
  }

  private decodeResponse(job: CompileJob, wireResponse: LocalCompileWorkerResponse) {
    let applyMs = 0;
    let response: LocalCompileResponse | LocalCompilePatchResponse;
    if (wireResponse.ok && 'flatResult' in wireResponse) {
      const started = now(), decoded = decodeFlatCompiledData(wireResponse.flatResult);
      applyMs = safeDuration(now() - started);
      response = isCompileResult(decoded)
        ? { ...wireResponse, result: decoded }
        : { id: wireResponse.id, ok: false, retryFull: true, message: 'Invalid flat compile result' };
    } else response = wireResponse;

    let result: LocalCompileResult | null = null, failure: string | null = null, revision: number | undefined;
    if (!response.ok) {
      if (response.retryFull !== true) failure = response.message;
    } else if (response.documentExpressionKey !== expectedDeclarations(job.options)?.key) {
      this.baseline = null;
      failure = workerContractFailure(job.options);
    } else if (isPatchResponse(response)) {
      const started = now(), applied = this.applyResponsePatch(job, response);
      applyMs = safeDuration(now() - started);
      if (applied !== null) { result = applied; revision = response.revision; }
    } else {
      const full = response as Extract<LocalCompileResponse, { ok: true }>;
      if (full.sourceOmitted && full.result?.ok && full.result.document?.source === '') {
        full.result = { ...full.result, document: { ...full.result.document, source: job.source } };
      }
      if (!isCompileResult(full.result)) failure = 'The compile worker returned an invalid result';
      else if (!documentContractMatches(job.options, full.result)) { this.baseline = null; failure = workerContractFailure(job.options); }
      else {
        result = full.result;
        revision = typeof full.revision === 'number' ? full.revision : undefined;
        if (job.sourcePhase === 'streaming' || full.sourcePhase === 'streaming') this.baseline = null;
        else if (full.protocol === LOCAL_RESULT_PATCH_PROTOCOL && typeof full.revision === 'number' && Number.isSafeInteger(full.revision)) {
          this.patchState = 'enabled';
          this.baseline = full.result.ok ? this.makeBaseline(job, full.revision, full.result) : null;
        } else {
          this.patchState = 'legacy';
          this.baseline = null;
        }
      }
    }
    return { response, result, failure, revision, applyMs };
  }

  private applyResponsePatch(job: CompileJob, response: LocalCompilePatchResponse): LocalCompileResult | null {
    const baseline = this.baseline;
    if (job.sourcePhase !== 'final' || !baseline || baseline.documentId !== job.documentId || baseline.optionsKey !== job.optionsKey
      || !Number.isSafeInteger(response.revision) || response.revision <= baseline.revision
      || response.baseRevision !== baseline.revision || response.protocol !== LOCAL_RESULT_PATCH_PROTOCOL) return null;
    const applied = this.options.shareResults === true
      ? applySharedLocalResultPatch(baseline.result, response.patch)
      : applyLocalResultPatch(baseline.result, response.patch);
    if (!applied?.ok || applied.document.source !== job.source || !documentContractMatches(job.options, applied)) return null;
    let result: LocalCompileResult = applied;
    if (job.explicitPhase) result = { ...applied, status: applied.recoveries === undefined ? 'valid' : 'recovered' };
    else if (applied.status !== undefined) { const { status: _, ...legacy } = applied; result = legacy; }
    this.baseline = this.makeBaseline(job, response.revision, result);
    return result;
  }

  private recoverWithFullResult(job: CompileJob): 'dispatched' | 'spent' | 'abandoned' {
    if (this.worker === null || (job.recovery ?? 0) >= 1) return 'spent';
    if (this.disposed || this.inFlight !== null || !this.isCurrentJob(job)) return 'abandoned';
    this.resetProtocol();
    this.compile({ ...job, recovery: (job.recovery ?? 0) + 1 });
    return 'dispatched';
  }

  private handleWorkerFailure(
    detail: string,
    diagnostic: Diagnostic = { ...createLocalObservabilityDiagnostic('local.worker.error'), recoverable: true },
  ): void {
    if (this.disposed) return;
    const inFlight = this.inFlight;
    this.releaseFlight();
    this.resetProtocol();
    if (inFlight) this.obsoleteRequestIds.add(inFlight.id);
    if (this.worker) {
      const worker = this.worker;
      this.worker = null;
      detachAndTerminate(worker);
      this.options.onModeChange?.('fallback', detail);
    }
    if (this.disposed) return;
    if (inFlight) {
      this.traceWorker(inFlight, diagnostic.code === 'local.worker.timeout' ? 'worker-timeout' : 'worker-error', {
        code: diagnostic.code, durationMs: safeDuration(now() - inFlight.startedAt),
      });
    }
    if (this.disposed) return;
    if (inFlight === null || !this.isCancelled(inFlight.job)) emitLocalDiagnostic(this.options.observer, diagnostic);
    if (this.disposed) return;
    if (inFlight && !this.isCancelled(inFlight.job) && (this.queued === null || sameJob(this.queued, inFlight.job))) {
      if (this.queued !== null) this.dropQueued(inFlight.job);
      this.compileFallback(inFlight.job, inFlight.id);
    }
    this.finishRun();
  }

  private deliver(job: CompileJob, outcome: LocalCompileOutcome): void {
    if (!this.isCurrentJob(job)) return;
    const retained = this.baseline !== null && this.baseline.result === outcome.result;
    const result = this.options.shareResults === true || !retained ? outcome.result : cloneLocalCompileResult(outcome.result);
    for (const diagnostic of [...result.diagnostics, ...(result.transientDiagnostics ?? [])]) {
      if (!this.isCurrentJob(job)) return;
      emitLocalDiagnostic(this.options.observer, diagnostic);
    }
    if (!this.isCurrentJob(job)) return;
    this.options.onResult({ ...outcome, result, ...(job.documentId !== undefined && { documentId: job.documentId }) });
  }

  private traceWorker(
    flight: InFlightJob, type: LocalTraceEvent['type'],
    details: Pick<LocalTraceEvent, 'durationMs' | 'status' | 'code' | 'queueMs'
      | 'parseMs' | 'semanticMs' | 'reuseMs' | 'rebuildMs' | 'compiledBlocks' | 'reusedBlocks'> = {},
  ): void {
    if (!this.options.observer?.onTrace) return;
    emitLocalTrace(this.options.observer, {
      type, traceId: flight.traceId, requestId: flight.id, sourceRevision: flight.sourceRevision,
      sourcePhase: flight.job.sourcePhase, timestamp: Date.now(), ...details,
    });
  }

  private reportStale(requestId: number, traceId: string, sourceRevision: number, currentRevision?: number): void {
    if (this.disposed || this.reportedStaleRequestIds.has(requestId)) return;
    this.reportedStaleRequestIds.add(requestId);
    const code = 'local.worker.stale-response';
    const diagnostic = {
      ...createLocalObservabilityDiagnostic(code, { requestId, sourceRevision, ...(currentRevision !== undefined && { currentRevision }) }),
      phase: 'worker' as const,
    };
    emitLocalTrace(this.options.observer, { type: 'worker-stale-response', traceId, requestId, sourceRevision, timestamp: Date.now(), code });
    if (!this.disposed) emitLocalDiagnostic(this.options.observer, diagnostic);
  }

  private makeBaseline(job: CompileJob, revision: number, result: LocalCompileResult): CompileBaseline {
    return { documentId: job.documentId, source: job.source, optionsKey: job.optionsKey, revision, result };
  }
  private failJob(job: CompileJob, message: string, metrics: LocalCompileMetrics): void {
    this.deliver(job, buildOutcome(job, failureResult(job, compileFailureDiagnostic(message)), 0, 'worker', metrics));
  }
  private isCurrentJob(job: CompileJob): boolean { return !this.disposed && job.sourceRevision === this.currentSourceRevision; }
  private isCancelled(job: CompileJob): boolean { return job.sourceRevision <= this.cancelledThroughSourceRevision; }
  private dropQueued(job: CompileJob): void { this.queued = null; this.clearTimer(); this.currentSourceRevision = job.sourceRevision; }
  private resetProtocol(): void { this.baseline = null; this.patchState = 'unknown'; }
  private disposeFallbackSession(): void { this.fallbackSession?.session.dispose(); this.fallbackSession = null; }
  private releaseFlight(): void { if (this.timeout !== null) clearTimeout(this.timeout); this.timeout = null; this.inFlight = null; }
  private endFlight(): void { this.releaseFlight(); this.finishRun(); }
  private setPending(pending: boolean): void { if (this.pending !== pending) { this.pending = pending; this.options.onPendingChange?.(pending); } }
  private clearTimer(): void { if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; } }
  private finishRun(): void {
    if (this.disposed) return;
    this.drain();
    if (this.disposed) return;
    this.setPending(
      (this.loadingFallback && this.currentSourceRevision !== 0) || this.timer !== null || this.queued !== null
      || (this.inFlight !== null && !this.isCancelled(this.inFlight.job)),
    );
  }
}
