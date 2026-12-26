import { withFinalStatus } from '../core/session/source-phase';
import type { SessionAssembly } from '../../local/configuration/session-assembly';
import { cacheAuthorAnalysis, translateAuthorAnalysis, compactProsePatch } from './author-translation';
import { analyzeWorkerResult } from './worker-result-analysis';
import { isPatchEdit } from './worker-patch-guard';
import type { AuthorAnalysis } from '../../local/source/authoring';
import type {
  AnalysisFrame, LocalCompileFlatResponse, LocalCompilePatchRequest, LocalCompilePatchResponse,
  LocalCompileRequest, LocalCompileResponse, LocalCompileWorkerMetrics,
} from './worker';
import type { CompilerSelection } from '../../local/compilation/backend';
import type { LocalIncrementalStats, LocalWorkerCompileSession } from '../core/session/worker-session';
import type { LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from '../../local/types';
import { encodeLocalResultPatchWithCost, LOCAL_RESULT_PATCH_PROTOCOL } from './compile-patch';
import {
  compilePhaseMetrics, LOCAL_COMPILE_PREPARATION_DELAY_MS, messageOf, now, safeDuration,
  snapshotWorkerOptions, workerOptionsKey,
} from './worker-job-core';
import { encodeFlatCompiledData, FLAT_COMPILED_DATA_PROTOCOL, needsFlatCompileResult } from './flat-compiled-data';

export interface LocalCompileWorkerScope {
  onmessage: ((event: any) => void) | null;
  postMessage(message: LocalCompileResponse): void;
}
export interface LocalCompileWorkerControlMessage {
  readonly control: 'dispose' | 'cancel-preparation';
}
export interface LocalCompileWorkerControl {
  dispose(): void;
  cancelPreparation(): void;
  readonly disposed: boolean;
}
export interface LocalCompileWorkerOptions extends CompilerSelection {
  loadPrecompiled?: (documentId: string | undefined, source: string, signal: AbortSignal) =>
    string | undefined | Promise<string | undefined>;
  preparationDelay?: number;
  maxDocuments?: number;
}
export interface WorkerAssembly {
  assembly: SessionAssembly;
  analyzeSource?: typeof import('../../local/source/authoring').analyzeLocalSource;
  readPrecompiled?: (file: string, source: string, options?: LocalCompileOptions) =>
    Promise<{ ok: true; result: LocalCompileResult } | { ok: false }>;
}

export const DEFAULT_LOCAL_WORKER_DOCUMENTS = 8;
export type { LocalWorkerCompileSession } from '../core/session/worker-session';
export { isPatchEdit } from './worker-patch-guard';

interface WorkerState {
  analysis?: AuthorAnalysis;
  documentId?: string;
  source: string;
  revision: number;
  options?: LocalCompileOptions;
  optionsKey: string;
  result: LocalCompileResult;
  deep: boolean;
  flatResults: boolean;
  reuseSource: boolean;
  sourcePhase?: LocalSourcePhase;
}

type TraceHeader = Pick<LocalCompileRequest, 'traceId' | 'requestId' | 'sourceRevision'>;

const isSourcePhase = (v: unknown): v is LocalSourcePhase => v === 'streaming' || v === 'final';
const isControlMessage = (v: unknown): v is LocalCompileWorkerControlMessage =>
  !!v && typeof v === 'object' && ((v as { control?: unknown }).control === 'dispose' || (v as { control?: unknown }).control === 'cancel-preparation');
const traceFields = (request?: TraceHeader) =>
  request?.traceId !== undefined
    ? { traceId: request.traceId, requestId: request.requestId, sourceRevision: request.sourceRevision }
    : undefined;
const declarationsOf = (options?: LocalCompileOptions) => options?.documentExpressionsV2 ?? options?.documentExpressions;
const yieldTask = (): Promise<void> => new Promise((r) => (typeof setTimeout === 'function' ? setTimeout(r, 0) : r()));

const compileWithSession = (
  session: LocalWorkerCompileSession, source: string, options?: LocalCompileOptions,
  sourcePhase?: LocalSourcePhase, collectPerformance?: boolean,
): LocalCompileResult =>
  typeof session.compileShared === 'function'
    ? session.compileShared(source, options, sourcePhase, collectPerformance)
    : session.compile(source, options, sourcePhase);

function postError(
  scope: LocalCompileWorkerScope, id: number, message: string,
  request?: TraceHeader & Pick<LocalCompileRequest, 'documentId' | 'revision'>,
  retry?: { code: string; revision: number | undefined },
): void {
  try {
    const docFields = request?.documentId !== undefined
      ? { documentId: request.documentId, revision: request.revision }
      : retry?.revision !== undefined ? { revision: retry.revision } : undefined;
    scope.postMessage({
      id, ...traceFields(request), ...docFields, ok: false, message,
      ...(retry && { retryFull: true, code: retry.code }),
    });
  } catch { /* broken scope */ }
}

export function startWorkerWithAssembly(
  services: WorkerAssembly,
  scope: LocalCompileWorkerScope | undefined,
  options: LocalCompileWorkerOptions,
  createSession: () => LocalWorkerCompileSession,
  releaseBackend?: () => void,
): LocalCompileWorkerControl {
  const target = scope === undefined ? (globalThis as unknown as LocalCompileWorkerScope) : scope;
  if (!target || typeof target.postMessage !== 'function') {
    throw new TypeError('startLocalCompileWorker requires a worker scope with postMessage');
  }
  const limit = options.maxDocuments ?? DEFAULT_LOCAL_WORKER_DOCUMENTS;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid worker document limit');
  type Context = { scope: LocalCompileWorkerScope; control: LocalCompileWorkerControl };
  const documents = new Map<string, Context>();
  let disposed = false;
  let legacy: Context | undefined;

  const makeContext = (): Context => {
    const inner: LocalCompileWorkerScope = { onmessage: null, postMessage: (msg) => target.postMessage(msg) };
    return { scope: inner, control: startCompileContext(inner, options, createSession(), services) };
  };
  const forEachContext = (fn: (control: LocalCompileWorkerControl) => void) => {
    if (legacy) fn(legacy.control);
    for (const doc of documents.values()) fn(doc.control);
  };
  const cancelPreparation = () => forEachContext((c) => c.cancelPreparation());
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    target.onmessage = null;
    forEachContext((c) => c.dispose());
    legacy = undefined;
    documents.clear();
    releaseBackend?.();
  };

  target.onmessage = (event) => {
    if (disposed) return;
    const request = event?.data;
    if (isControlMessage(request)) return request.control === 'dispose' ? dispose() : cancelPreparation();
    if (typeof request?.documentId !== 'string') {
      (legacy ??= makeContext()).scope.onmessage?.(event);
      return;
    }
    const { documentId, revision } = request;
    if (documentId.length > 256 || (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))) {
      return postError(target, request.id, 'Invalid worker document or revision', request);
    }
    let document = documents.get(documentId);
    if (!document) {
      if (typeof request.source !== 'string') {
        return postError(target, request.id, 'The document baseline is unavailable', request, { code: 'stale-base', revision });
      }
      document = makeContext();
    }
    documents.delete(documentId);
    documents.set(documentId, document);
    if (documents.size > limit) {
      const oldest = documents.keys().next().value!;
      documents.get(oldest)?.control.dispose();
      documents.delete(oldest);
    }
    document.scope.onmessage?.(event);
  };
  return { dispose, cancelPreparation, get disposed() { return disposed; } };
}

function startCompileContext(
  target: LocalCompileWorkerScope,
  options: LocalCompileWorkerOptions,
  session: LocalWorkerCompileSession,
  { assembly, readPrecompiled, analyzeSource }: WorkerAssembly,
): LocalCompileWorkerControl {
  const preparationDelay = typeof options.preparationDelay === 'number' && Number.isFinite(options.preparationDelay)
    ? Math.max(0, options.preparationDelay) : LOCAL_COMPILE_PREPARATION_DELAY_MS;
  const canPrepareAsync = typeof session.prepareAsync === 'function';

  let current: WorkerState | null = null;
  let pendingLoad: AbortController | undefined;
  let lastRevision = 0;
  let disposed = false;
  let preparationTimer: ReturnType<typeof setTimeout> | null = null;
  let preparationSignal: { aborted: boolean } | null = null;
  let preparationToken = 0;
  let preparationMs: number | undefined;

  const cancelPreparation = (): void => {
    preparationToken += 1;
    if (preparationSignal) { preparationSignal.aborted = true; preparationSignal = null; }
    if (preparationTimer !== null) { clearTimeout(preparationTimer); preparationTimer = null; }
  };

  const runPreparation = async (token: number): Promise<void> => {
    if (disposed || token !== preparationToken || typeof session.prepareAsync !== 'function') return;
    const signal = { aborted: false };
    preparationSignal = signal;
    const started = now();
    let prepared = false;
    try { prepared = await session.prepareAsync(signal, yieldTask); }
    catch { /* opportunistic */ }
    finally {
      if (preparationSignal === signal) preparationSignal = null;
      if (prepared && !signal.aborted && !disposed && token === preparationToken) preparationMs = safeDuration(now() - started);
    }
  };

  const schedulePreparation = (): void => {
    if (disposed || !canPrepareAsync || ('hasPendingPreparation' in session && session.hasPendingPreparation === false)) return;
    cancelPreparation();
    const token = preparationToken;
    preparationTimer = setTimeout(() => { preparationTimer = null; void runPreparation(token); }, preparationDelay);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pendingLoad?.abort();
    pendingLoad = undefined;
    current = null;
    cancelPreparation();
    try { session.dispose(); } catch { /* already unusable */ }
    target.onmessage = null;
  };

  const workerMetrics = (compileMs: number, extra?: LocalCompileWorkerMetrics): LocalCompileWorkerMetrics => ({
    compileMs, ...compilePhaseMetrics(session.stats),
    ...(preparationMs !== undefined && { preparationMs }), ...extra,
  });

  const resolveRevision = (value: unknown): number => {
    const candidate = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
    return candidate !== null && candidate > lastRevision ? candidate : lastRevision + 1;
  };

  const publish = (
    request: LocalCompileRequest | LocalCompilePatchRequest,
    response: Extract<LocalCompileResponse, { ok: true }> | LocalCompileFlatResponse | LocalCompilePatchResponse,
    state: WorkerState,
    analyze?: () => AuthorAnalysis,
  ): boolean => {
    try {
      const split = analyze && request.previewFirst && state.result.ok && state.sourcePhase !== 'streaming'
        && response.protocol === LOCAL_RESULT_PATCH_PROTOCOL && response.revision === request.revision;
      if (split) {
        response.analysisPending = true;
        target.postMessage(response as LocalCompileResponse);
        if (disposed || current !== state) return true;
      }
      if (analyze) {
        const started = now();
        const analysis = analyze();
        const analysisMs = safeDuration(now() - started);
        if (split) {
          const frame: AnalysisFrame = {
            kind: 'author-analysis', id: request.id, documentId: request.documentId,
            traceId: request.traceId, sourceRevision: request.sourceRevision,
            revision: state.revision, analysis, analysisMs,
          };
          target.postMessage(frame as unknown as LocalCompileResponse);
          return true;
        }
        response.analysis = analysis;
        response.metrics = { ...response.metrics, analysisMs };
      }
      target.postMessage(response as LocalCompileResponse);
      return true;
    } catch (error) {
      postError(target, request.id, `Could not return the compile result: ${messageOf(error)}`, request);
      return false;
    }
  };

  const respondFull = (
    request: LocalCompileRequest | LocalCompilePatchRequest,
    revision: number, compileMs: number, negotiated: boolean,
    includeAnalysis = false, extraMetrics?: LocalCompileWorkerMetrics,
  ): boolean => {
    const state = current;
    if (!state) return false;
    const duration = safeDuration(compileMs);
    const incremental: Readonly<LocalIncrementalStats> = extraMetrics?.route === 'precompiled'
      ? { ...session.stats, route: 'precompiled' } : session.stats;
    const metrics = workerMetrics(duration, extraMetrics);
    const declarations = declarationsOf(state.options);
    const response: Extract<LocalCompileResponse, { ok: true }> = {
      id: request.id, ...traceFields(request), ok: true, result: state.result, duration, incremental,
      ...(declarations && { documentExpressionKey: declarations.key }),
      ...(state.sourcePhase !== undefined && { sourcePhase: state.sourcePhase }),
      ...(negotiated
        ? { ...(state.documentId !== undefined && { documentId: state.documentId }), protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision, metrics }
        : state.documentId !== undefined && { documentId: state.documentId, revision: request.revision, metrics }),
    };
    const analyze = includeAnalysis ? () => {
      const analysis = analyzeWorkerResult(assembly, state.source, state.options, state.result, analyzeSource);
      if (negotiated && metrics.backend === 'v3' && !metrics.fallbackReason && metrics.route !== 'precompiled'
        && !declarations && !state.deep && state.sourcePhase !== 'streaming') {
        state.analysis = cacheAuthorAnalysis(state.result, analysis);
      }
      return analysis;
    } : undefined;
    if (state.reuseSource && response.result.ok && state.source.length > 100_000 && response.result.document.source === state.source) {
      response.sourceOmitted = true;
      response.result = { ...response.result, document: { ...response.result.document, source: '' } };
    }
    if (state.deep && state.flatResults) {
      try {
        const { result, ...header } = response;
        return publish(request, { ...header, flatResult: encodeFlatCompiledData(result) }, state, analyze);
      } catch (error) {
        postError(target, request.id, `Could not return the compile result: ${messageOf(error)}`, request);
        return false;
      }
    }
    return publish(request, response, state, analyze);
  };

  target.onmessage = (event) => {
    const request = event?.data;
    if (isControlMessage(request)) return request.control === 'dispose' ? dispose() : cancelPreparation();
    if (!request || typeof request.id !== 'number') return;

    pendingLoad?.abort();
    pendingLoad = undefined;
    if (typeof request.source === 'string') {
      const full = request as LocalCompileRequest;
      const snapshot = snapshotWorkerOptions(assembly, full.options);
      const requestedPhase = full.sourcePhase !== undefined ? full.sourcePhase : (snapshot as { sourcePhase?: unknown } | undefined)?.sourcePhase;
      if (requestedPhase !== undefined && !isSourcePhase(requestedPhase)) {
        return postError(target, full.id, 'The requested source phase is not supported: expected "streaming" or "final"', full);
      }
      const sourcePhase = requestedPhase as LocalSourcePhase | undefined;
      cancelPreparation();
      const optionsKey = workerOptionsKey(assembly, snapshot);
      const negotiated = full.protocol === LOCAL_RESULT_PATCH_PROTOCOL;
      const revision = full.documentId === undefined ? resolveRevision(full.revision) : full.revision!;
      const stripDecl = (o?: LocalCompileOptions) => workerOptionsKey(assembly, { ...o, documentExpressions: undefined, documentExpressionsV2: undefined });
      const complete = (restored?: LocalCompileResult, precompiledMs = 0): void => {
        const started = now();
        try {
          const sameDeclBase = session.supportsDocumentExpressionUpdates
            && declarationsOf(current?.options) && declarationsOf(snapshot)
            && current!.optionsKey !== optionsKey && stripDecl(current!.options) === stripDecl(snapshot);
          if (current !== null && (current.documentId !== full.documentId || (current.optionsKey !== optionsKey && !sameDeclBase))) {
            try { session.clear(); } catch { /* session without clear simply recompiles */ }
          }
          const result = restored ?? compileWithSession(session, full.source, snapshot, sourcePhase, full.collectPerformance === true);
          const compileMs = restored ? 0 : safeDuration(now() - started);
          lastRevision = revision;
          current = {
            source: full.source, documentId: full.documentId, revision, options: snapshot, optionsKey, result,
            deep: needsFlatCompileResult(result), flatResults: full.flatResults === FLAT_COMPILED_DATA_PROTOCOL,
            reuseSource: full.reuseSource === true, ...(sourcePhase !== undefined && { sourcePhase }),
          };
          if (respondFull(full, revision, compileMs, negotiated, full.includeAuthorAnalysis === true,
            restored ? { precompiledMs, route: 'precompiled' } : undefined) && !restored) {
            schedulePreparation();
          }
        } catch (error) {
          postError(target, full.id, messageOf(error), full);
        }
      };

      const load = readPrecompiled && !current && sourcePhase !== 'streaming' ? options.loadPrecompiled : undefined;
      const ready = session.ready;
      if (!load && !ready) return complete();
      const controller = new AbortController();
      pendingLoad = controller;
      const started = now();
      void (async () => {
        let restored: LocalCompileResult | undefined;
        try {
          const file = await load?.(full.documentId, full.source, controller.signal);
          if (file && readPrecompiled && !controller.signal.aborted) {
            const read = await readPrecompiled(file, full.source, snapshot);
            if (read.ok) restored = withFinalStatus(read.result, sourcePhase);
          }
        } catch { /* source remains authoritative */ }
        const precompiledMs = safeDuration(now() - started);
        if (ready) {
          try { await ready; } catch (error) {
            if (!disposed && !controller.signal.aborted) { pendingLoad = undefined; postError(target, full.id, messageOf(error), full); }
            return;
          }
        }
        if (disposed || controller.signal.aborted) return;
        pendingLoad = undefined;
        complete(restored, precompiledMs);
      })();
      return;
    }

    if (request.protocol !== LOCAL_RESULT_PATCH_PROTOCOL) return;
    cancelPreparation();
    const patchRequest = request as LocalCompilePatchRequest & { compactProse?: true };
    const state = current;
    const retry = (message: string, code: string) =>
      postError(target, patchRequest.id, message, patchRequest, { code, revision: state?.revision });
    if (!state) return retry('No complete compile is available to patch', 'stale-base');
    const declarations = declarationsOf(state.options);
    if (declarations && patchRequest.optionsKey !== state.optionsKey) return retry('Document expressions require the exact baseline options signature', 'options-mismatch');
    if ((state.sourcePhase ?? 'final') !== 'final') return retry('The baseline was compiled from a streaming snapshot', 'phase-mismatch');
    if (typeof patchRequest.baseRevision !== 'number' || patchRequest.baseRevision !== state.revision) return retry('The requested base revision is not current', 'stale-base');
    if (patchRequest.optionsKey !== undefined && patchRequest.optionsKey !== state.optionsKey) return retry('The options signature changed since the baseline', 'options-mismatch');
    if (!isPatchEdit(patchRequest.edit)) return retry('The source edit is invalid', 'invalid-edit');
    const { edit } = patchRequest;
    if (edit.to > state.source.length) return retry('The source edit does not fit the baseline', 'invalid-edit');
    const nextSource = state.source.slice(0, edit.from) + edit.insert + state.source.slice(edit.to);
    if (typeof patchRequest.targetLength === 'number' && nextSource.length !== patchRequest.targetLength) return retry('The source edit produced an unexpected length', 'invalid-edit');
    const revision = patchRequest.documentId === undefined ? resolveRevision(patchRequest.revision) : patchRequest.revision;
    if (revision <= state.revision) return retry('The new revision must follow its baseline', 'stale-base');

    const started = now();
    try {
      const result = compileWithSession(session, nextSource, state.options, state.sourcePhase, patchRequest.collectPerformance === true);
      const compileMs = safeDuration(now() - started);
      const { revision: baseRevision, result: baseResult } = state;
      lastRevision = revision;
      current = {
        ...state, analysis: undefined, source: nextSource, revision, result,
        deep: needsFlatCompileResult(result, !state.deep && baseResult.ok ? baseResult.document.nodes : undefined),
      };
      let encoding: ReturnType<typeof encodeLocalResultPatchWithCost> = null;
      let patchEncodeMs = 0;
      if (result.ok && baseResult.ok && !current.deep && !state.deep) {
        const encodeStarted = now();
        encoding = encodeLocalResultPatchWithCost(baseResult, result);
        patchEncodeMs = safeDuration(now() - encodeStarted);
      }
      const patch = encoding?.patch ?? null;
      if (!patch || encoding!.cost.preferFull) {
        const extra = encoding?.cost.preferFull ? {
          patchEncodeMs, patchFallback: 'cost' as const, patchBytes: encoding.cost.patchBytes,
          ...(encoding.cost.fullBytes !== undefined && { fullBytes: encoding.cost.fullBytes }),
        } : undefined;
        if (respondFull(patchRequest, revision, compileMs, true, patchRequest.includeAuthorAnalysis === true, extra)) schedulePreparation();
        return;
      }
      const metrics = workerMetrics(compileMs, { patchEncodeMs, patchNodes: patch.document.nodes?.length ?? 0 });
      const response: LocalCompilePatchResponse = {
        id: patchRequest.id, ...traceFields(patchRequest), ok: true,
        ...(declarations && { documentExpressionKey: declarations.key }),
        ...(state.documentId !== undefined && { documentId: state.documentId }),
        protocol: LOCAL_RESULT_PATCH_PROTOCOL, baseRevision, revision, patch,
        duration: compileMs, incremental: session.stats,
        ...(state.sourcePhase !== undefined && { sourcePhase: state.sourcePhase }),
        metrics,
      };
      const eligible = metrics.backend === 'v3' && !metrics.fallbackReason && !declarations
        && state.documentId === patchRequest.documentId && state.optionsKey === patchRequest.optionsKey;
      const next = current;
      const analyze = patchRequest.includeAuthorAnalysis === true ? () => {
        const projected = eligible && state.analysis && metrics.route === 'presentation'
          ? translateAuthorAnalysis(state.analysis, baseResult, result, patch, edit) : undefined;
        const analysis = projected ?? analyzeWorkerResult(assembly, nextSource, state.options, result, analyzeSource);
        if (eligible) next.analysis = cacheAuthorAnalysis(result, analysis);
        return analysis;
      } : undefined;
      if (eligible && metrics.route === 'presentation' && patchRequest.compactProse === true) {
        const compact = compactProsePatch(baseResult, result, patch, edit);
        if (compact) { response.patch = compact; metrics.patchNodes = 1; }
      }
      if (publish(patchRequest, response, next, analyze)) schedulePreparation();
    } catch (error) {
      postError(target, patchRequest.id, messageOf(error), patchRequest);
    }
  };

  return { dispose, cancelPreparation, get disposed() { return disposed; } };
}
