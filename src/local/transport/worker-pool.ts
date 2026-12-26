import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../contracts/limits';
import { mayContainInlineImages } from '../../compiler/core/syntax/inline-images';
import { createLocalCompileSession } from '../compilation/dispatch';
import type { CompilerSelection } from '../compilation/backend';
import { compileTraceStatus } from '../../compiler/core/diagnostics/compile-status';
import { createLocalTraceId, emitLocalTrace, type LocalObserver, type LocalTraceEvent } from '../observability-core';
import type { LocalCompileOptions, LocalSourcePhase } from '../types';
import { decodeFlatCompiledData, FLAT_COMPILED_DATA_PROTOCOL } from '../../compiler/transport/flat-compiled-data';
import { applyLocalResultPatch, cloneLocalCompileResult, diffSourceEdit, LOCAL_RESULT_PATCH_PROTOCOL } from '../../compiler/transport/compile-patch';
import { DEFAULT_LOCAL_WORKER_DOCUMENTS } from '../../compiler/transport/worker-handler';
import { compilePhaseMetrics, localWorkerOptionsKey, now, safeDuration, snapshotCompileOptions } from '../../compiler/transport/worker-job';
import { isCompileResult } from '../../compiler/transport/worker';
import type {
  LocalCompileOutcome, LocalCompileSchedulerOptions, LocalCompileWorker,
  LocalCompileWorkerRequest, LocalCompileWorkerResponse,
} from '../../compiler/transport/worker';

export interface LocalCompilePoolRequest {
  readonly documentId: string;
  readonly revision: number;
  readonly source: string;
  readonly options?: LocalCompileOptions;
  readonly sourcePhase?: LocalSourcePhase;
  readonly priority?: number;
}

export interface LocalCompilePoolOutcome extends LocalCompileOutcome {
  readonly documentId: string;
  readonly revision: number;
  readonly traceId?: string;
}

export interface LocalCompilePoolCounts {
  readonly capacity: number;
  readonly queuedDocuments: number;
  readonly inFlightWorkers: number;
  readonly pendingTasks: number;
  readonly oldestPendingMs: number;
}

export interface LocalCompilePoolReadyEvent {
  readonly status: 'ready' | 'degraded' | 'disposed';
  readonly availableWorkers: number;
  readonly failedWorkers: number;
}

export interface LocalCompilePoolOptions extends CompilerSelection {
  readonly workers: number | 'auto';
  readonly createWorker: (workerId: number) => LocalCompileWorker;
  readonly warmup?: boolean;
  readonly idleDisposeMs?: number;
  readonly maxIdle?: number;
  readonly timeoutMs?: number;
  readonly streamingDelayMs?: number;
  readonly maxPending?: number;
  readonly fallbackCompile?: LocalCompileSchedulerOptions['fallbackCompile'];
  readonly observer?: LocalObserver;
  readonly snapshotPolicy?: 'latest' | 'all';
  readonly onReady?: (event: LocalCompilePoolReadyEvent) => void;
  readonly onPendingChange?: (counts: LocalCompilePoolCounts) => void;
}

export type LocalCompilePoolTaskErrorKind = 'superseded' | 'cancelled' | 'disposed' | 'worker-failed'
  | 'invalid-revision' | 'invalid-request' | 'source-too-large' | 'backpressure';

export class LocalCompilePoolTaskError extends Error {
  constructor(readonly kind: LocalCompilePoolTaskErrorKind) {
    super(`Local compile task ${kind}.`);
    this.name = 'LocalCompilePoolTaskError';
  }
}

export interface LocalCompilePool {
  readonly ready: Promise<LocalCompilePoolReadyEvent>;
  schedule(request: LocalCompilePoolRequest): Promise<LocalCompilePoolOutcome>;
  cancel(documentId: string): void;
  release(documentId: string): void;
  setPriority(documentId: string, priority: number): void;
  hold(): void;
  resume(): void;
  getCounts(): LocalCompilePoolCounts;
  dispose(): void;
}

type TraceMetrics = Pick<LocalTraceEvent, 'queueMs' | 'parseMs' | 'semanticMs' | 'reuseMs' | 'rebuildMs' | 'compiledBlocks' | 'reusedBlocks'>;
type Baseline = { readonly revision: number; readonly optionsKey: string; readonly result: Extract<LocalCompileOutcome['result'], { ok: true }> };
type Task = {
  readonly id: number; readonly request: LocalCompilePoolRequest; readonly queuedAt: number;
  readonly optionsKey: string; readonly eligibleAt: number; readonly traceId?: string;
  retry?: 'full' | 'fallback'; priority: number;
  readonly resolve: (outcome: LocalCompilePoolOutcome) => void;
  readonly reject: (error: LocalCompilePoolTaskError) => void;
};
type Flight = { readonly task?: Task; readonly id: number; readonly started: number; readonly timeout: ReturnType<typeof setTimeout>; readonly baseline?: Baseline };
type Slot = { readonly id: number; readonly baselines: Map<string, Baseline>; worker?: LocalCompileWorker; flight?: Flight; idle?: ReturnType<typeof setTimeout>; idleSince?: number; failed: boolean };

const AGING_MS = 100;
const clamp = (v: number | undefined, min: number, max: number, fallback: number) =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v!)) : fallback;
const basePriority = (v?: number) => clamp(v, -10, 10, 0);
const finite = (v: number | undefined, fallback: number) => clamp(v, 0, 2_147_483_647, fallback);
const rejectKind = (kind: LocalCompilePoolTaskErrorKind) => Promise.reject(new LocalCompilePoolTaskError(kind));
const safeCall = <T>(fn: ((arg: T) => void) | undefined, arg: T) => { try { fn?.(arg); } catch { /* Isolate host callbacks. */ } };

function decodeFrameResult(
  frame: Extract<LocalCompileWorkerResponse, { ok: true }>, flight: Flight,
  request: LocalCompilePoolRequest | undefined, traced: boolean,
): { result: LocalCompileOutcome['result']; applyMs?: number } {
  const applyStarted = traced && ('patch' in frame || 'flatResult' in frame) ? now() : undefined;
  let decoded = 'patch' in frame
    ? (flight.baseline && frame.baseRevision === flight.baseline.revision ? applyLocalResultPatch(flight.baseline.result, frame.patch) : null)
    : 'flatResult' in frame ? decodeFlatCompiledData(frame.flatResult) : frame.result;
  if ('sourceOmitted' in frame && frame.sourceOmitted && isCompileResult(decoded) && decoded.ok && decoded.document.source === '' && request) {
    decoded = { ...decoded, document: { ...decoded.document, source: request.source } };
  }
  const applyMs = applyStarted === undefined ? undefined : safeDuration(now() - applyStarted);
  if (!isCompileResult(decoded) || !Number.isFinite(frame.duration) || frame.duration < 0
    || (decoded.ok && decoded.document.source !== (request?.source ?? '')) || frame.sourcePhase !== (request?.sourcePhase ?? 'final')) {
    throw new TypeError('Invalid compile result.');
  }
  return {
    applyMs,
    result: 'patch' in frame && decoded.ok ? { ...decoded, status: decoded.recoveries === undefined ? 'valid' : 'recovered' } : decoded,
  };
}

function buildWorkerRequest(id: number, task: Task | undefined, baseline: Baseline | undefined): LocalCompileWorkerRequest {
  const correlation = {
    id, documentId: task?.request.documentId ?? '', revision: task?.request.revision ?? 0,
    protocol: LOCAL_RESULT_PATCH_PROTOCOL, traceId: task?.traceId, requestId: task?.id,
    sourceRevision: task?.request.revision, ...(task?.traceId ? { collectPerformance: true } : {}),
  } as const;
  return baseline && task
    ? {
        ...correlation, baseRevision: baseline.revision, optionsKey: task.optionsKey, targetLength: task.request.source.length,
        edit: diffSourceEdit(baseline.result.document.source, task.request.source) ?? { from: 0, to: 0, insert: '' },
      }
    : {
        ...correlation, source: task?.request.source ?? '', sourcePhase: task?.request.sourcePhase ?? 'final',
        options: task?.request.options, flatResults: FLAT_COMPILED_DATA_PROTOCOL, reuseSource: true,
      };
}

function runFallbackCompile(options: LocalCompilePoolOptions, task: Task, traced: boolean) {
  const { source, options: compileOptions, sourcePhase } = task.request;
  if (options.fallbackCompile) return { result: options.fallbackCompile(source, compileOptions, sourcePhase), phases: undefined };
  const session = createLocalCompileSession(options);
  try {
    const result = traced
      ? cloneLocalCompileResult(session.compileShared(source, compileOptions, sourcePhase, true))
      : session.compile(source, compileOptions, sourcePhase);
    return { result, phases: compilePhaseMetrics(session.stats) };
  } finally { session.dispose(); }
}

/** A bounded multi-document queue. Each slot runs one compile flight at a time. */
export function createLocalCompilePool(options: LocalCompilePoolOptions): LocalCompilePool {
  const capacity = options.workers === 'auto' ? Math.max(1, Math.min(4, globalThis.navigator?.hardwareConcurrency || 2)) : options.workers;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 32) {
    throw new RangeError('Worker pool capacity must be between 1 and 32.');
  }
  const maxPending = Math.max(1, Math.floor(finite(options.maxPending, 128)));
  const maxIdle = Math.min(capacity, Math.floor(finite(options.maxIdle, capacity)));
  const timeoutMs = Math.max(1, finite(options.timeoutMs, 10_000));
  const streamingDelayMs = finite(options.streamingDelayMs, 75);
  const idleDisposeMs = options.idleDisposeMs === undefined ? undefined : finite(options.idleDisposeMs, 0);
  const slots: Slot[] = Array.from({ length: capacity }, (_, i) => ({ id: i + 1, failed: false, baselines: new Map() }));
  const pending = new Set<Task>();
  const revisions = new Map<string, number>();
  let queue = new Set<Task>();
  let held = false, closed = false, started = false, starting = false, queuedDrain = false, readyReported = false;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  let lastCounts = '';
  let workerPoolId: string | undefined;
  let resolveReady!: (event: LocalCompilePoolReadyEvent) => void;
  const ready = new Promise<LocalCompilePoolReadyEvent>(resolve => { resolveReady = resolve; });
  const traceEnabled = () => Boolean(options.observer?.onTrace);
  const readinessStartedAt = traceEnabled() ? now() : undefined;
  const dropBaselines = (documentId: string) => { for (const slot of slots) slot.baselines.delete(documentId); };
  const elapsed = (since?: number) => (since === undefined ? undefined : safeDuration(now() - since));
  const requeue = (task: Task) => { if (pending.has(task)) queue = new Set([task, ...queue]); };
  const clearIdle = (slot: Slot) => { clearTimeout(slot.idle); slot.idle = undefined; };

  function counts(): LocalCompilePoolCounts {
    let oldest = Infinity;
    for (const task of pending) oldest = Math.min(oldest, task.queuedAt);
    return {
      capacity,
      queuedDocuments: new Set([...queue].map(t => t.request.documentId)).size,
      inFlightWorkers: slots.filter(s => s.flight?.task).length,
      pendingTasks: pending.size,
      oldestPendingMs: pending.size ? safeDuration(now() - oldest) : 0,
    };
  }

  function notify(): void {
    if (!options.onPendingChange) return;
    const value = counts();
    const key = `${value.queuedDocuments}:${value.inFlightWorkers}:${value.pendingTasks}`;
    if (lastCounts === key) return;
    lastCounts = key;
    safeCall(options.onPendingChange, value);
  }

  function trace(
    type: LocalTraceEvent['type'], slot?: Slot, task?: Task, status?: string, durationMs?: number, metrics?: TraceMetrics,
  ): void {
    if (!traceEnabled()) return;
    emitLocalTrace(options.observer, {
      type, traceId: task?.traceId ?? createLocalTraceId(), timestamp: Date.now(),
      workerPoolId: workerPoolId ??= createLocalTraceId(), workerId: slot?.id,
      documentId: task?.request.documentId, sourceRevision: task?.request.revision,
      requestId: task?.id, sourcePhase: task?.request.sourcePhase, status, durationMs, ...metrics,
    });
  }

  const traceFlight = (type: LocalTraceEvent['type'], slot: Slot, flight: Flight, status?: string, metrics?: TraceMetrics) => {
    if (traceEnabled()) trace(type, slot, flight.task, status, safeDuration(now() - flight.started), metrics);
  };

  function reportReady(): void {
    if (readyReported || (!closed && (!started || starting || slots.some(s => s.flight && !s.flight.task)))) return;
    readyReported = true;
    const failedWorkers = slots.filter(s => s.failed).length;
    const event: LocalCompilePoolReadyEvent = {
      status: closed ? 'disposed' : failedWorkers ? 'degraded' : 'ready',
      availableWorkers: slots.filter(s => s.worker).length,
      failedWorkers,
    };
    resolveReady(event);
    trace('worker-ready', undefined, undefined, event.status, elapsed(readinessStartedAt));
    queueMicrotask(() => safeCall(options.onReady, event));
  }

  function fail(task: Task, kind: LocalCompilePoolTaskErrorKind): void {
    if (!pending.delete(task)) return;
    queue.delete(task);
    task.reject(new LocalCompilePoolTaskError(kind));
    const slot = slots.find(s => s.flight?.task === task);
    if (slot || kind === 'cancelled') dropBaselines(task.request.documentId);
    trace('worker-cancel', slot, task, kind);
  }

  function resolve(task: Task, outcome: LocalCompileOutcome): void {
    if (!pending.delete(task)) return;
    task.resolve({
      ...outcome, documentId: task.request.documentId, revision: task.request.revision,
      ...(task.traceId ? { traceId: task.traceId } : {}),
    });
  }

  function fallback(task: Task): void {
    if (!pending.has(task)) return;
    task.retry = 'fallback';
    if (held) { requeue(task); return; }
    const before = now();
    trace('worker-request', undefined, task, 'fallback');
    if (!pending.has(task)) return;
    if (held) { requeue(task); return; }
    try {
      const { result, phases } = runFallbackCompile(options, task, traceEnabled());
      const duration = safeDuration(now() - before);
      if (!pending.has(task)) return;
      const queueMs = safeDuration(before - task.queuedAt);
      const { source, options: compileOptions, sourcePhase } = task.request;
      resolve(task, {
        source, result, options: compileOptions, duration, mode: 'fallback', sourcePhase,
        metrics: { queueMs, ...(phases ? { main: { compileMs: duration, ...phases } } : {}) },
      });
      if (traceEnabled()) trace('worker-response', undefined, task, compileTraceStatus(result), duration, { queueMs, ...phases });
    } catch { fail(task, 'worker-failed'); }
  }

  function reportIdle(slot: Slot): void {
    const idleSince = slot.idleSince;
    slot.idleSince = undefined;
    if (idleSince !== undefined) trace('worker-idle', slot, undefined, undefined, elapsed(idleSince));
  }

  function closeWorker(slot: Slot): void {
    clearIdle(slot);
    const worker = slot.worker;
    slot.worker = undefined;
    slot.baselines.clear();
    reportIdle(slot);
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    try { worker.terminate(); } catch { /* The slot already owns no worker. */ }
  }

  function finish(slot: Slot): Flight | undefined {
    const flight = slot.flight;
    if (flight) clearTimeout(flight.timeout);
    slot.flight = undefined;
    if (flight && slot.worker && traceEnabled()) slot.idleSince = now();
    return flight;
  }

  function workerFailed(slot: Slot, type: 'worker-error' | 'worker-timeout'): void {
    const flight = finish(slot);
    slot.failed = true;
    closeWorker(slot);
    trace(flight && !flight.task ? 'worker-warmup' : type, slot, flight?.task,
      type === 'worker-timeout' ? 'timeout' : 'failed', elapsed(flight?.started));
    if (flight?.task) fallback(flight.task);
    reportReady();
    requestDrain();
  }

  function receive(slot: Slot, frame: LocalCompileWorkerResponse | undefined): void {
    const flight = slot.flight;
    if (!flight || !frame) return;
    const task = flight.task;
    const request = task?.request;
    if (frame.id !== flight.id || frame.documentId !== (request?.documentId ?? '') || frame.revision !== (request?.revision ?? 0)) {
      trace('worker-stale-response', slot, task, 'stale');
      return;
    }
    if (task && !pending.has(task)) {
      finish(slot);
      traceFlight('worker-response', slot, flight, 'abandoned');
      requestDrain();
      return;
    }
    let decoded: ReturnType<typeof decodeFrameResult> | undefined;
    if (frame.ok) {
      try { decoded = decodeFrameResult(frame, flight, request, traceEnabled()); } catch { /* retry or fail */ }
    }
    if (!frame.ok || !decoded) {
      if ((frame.ok || frame.retryFull) && task && flight.baseline) {
        slot.baselines.delete(task.request.documentId);
        finish(slot);
        traceFlight('worker-response', slot, flight, 'retry');
        if (!closed && pending.has(task)) { task.retry = 'full'; dispatch(slot, task); }
        else requestDrain();
      } else workerFailed(slot, 'worker-error');
      return;
    }
    finish(slot);
    const { result, applyMs } = decoded;
    const duration = safeDuration(now() - flight.started);
    if (task && request) {
      dropBaselines(request.documentId);
      if (result.ok && request.sourcePhase === 'final' && frame.protocol === LOCAL_RESULT_PATCH_PROTOCOL) {
        slot.baselines.set(request.documentId, { revision: request.revision, optionsKey: task.optionsKey, result: cloneLocalCompileResult(result) });
        if (slot.baselines.size > DEFAULT_LOCAL_WORKER_DOCUMENTS) slot.baselines.delete(slot.baselines.keys().next().value!);
      }
      const queueMs = safeDuration(flight.started - task.queuedAt);
      resolve(task, {
        source: request.source, result, options: request.options, mode: 'worker', duration: frame.duration,
        sourcePhase: request.sourcePhase, metrics: { worker: frame.metrics, roundTripMs: duration, applyMs, queueMs },
      });
      if (traceEnabled()) {
        const m = frame.metrics;
        trace('worker-response', slot, task, compileTraceStatus(result), duration, {
          queueMs, parseMs: m?.parseMs, semanticMs: m?.semanticMs, reuseMs: m?.reuseMs,
          rebuildMs: m?.rebuildMs, compiledBlocks: m?.compiledBlocks, reusedBlocks: m?.reusedBlocks,
        });
      }
    } else trace('worker-warmup', slot, undefined, 'ok', duration);
    reportReady();
    requestDrain();
  }

  function dispatch(slot: Slot, task?: Task): void {
    if (task && held) { requeue(task); requestDrain(); return; }
    clearIdle(slot);
    const id = ++sequence;
    const base = task?.request.sourcePhase === 'final' && task.retry !== 'full' ? slot.baselines.get(task.request.documentId) : undefined;
    const baseline = base?.optionsKey === task?.optionsKey ? base : undefined;
    const request = buildWorkerRequest(id, task, baseline);
    slot.flight = { task, id, baseline, started: now(), timeout: setTimeout(() => workerFailed(slot, 'worker-timeout'), timeoutMs) };
    const stale = () => closed || slot.flight?.id !== id;
    reportIdle(slot);
    if (stale()) return;
    if (task) trace('worker-request', slot, task);
    if (stale()) return;
    if (task && !pending.has(task)) { finish(slot); return; }
    if (task && held) { finish(slot); requeue(task); requestDrain(); return; }
    try { slot.worker!.postMessage(request); }
    catch { if (slot.flight?.id === id) workerFailed(slot, 'worker-error'); }
  }

  function spawn(slot: Slot): void {
    const before = traceEnabled() ? now() : undefined;
    try {
      const worker = options.createWorker(slot.id);
      if (closed) { worker.terminate(); return; }
      slot.worker = worker;
      if (before !== undefined) slot.idleSince = now();
      worker.onmessage = event => { if (slot.worker === worker) receive(slot, event?.data); };
      worker.onerror = worker.onmessageerror = () => { if (slot.worker === worker) workerFailed(slot, 'worker-error'); };
      trace('worker-spawn', slot, undefined, 'ok', elapsed(before));
    } catch {
      trace('worker-spawn', slot, undefined, 'failed', elapsed(before));
      workerFailed(slot, 'worker-error');
    }
  }

  const requestDrain = () => { if (!closed && !queuedDrain) { queuedDrain = true; queueMicrotask(drain); } };

  function drain(): void {
    queuedDrain = false;
    if (closed) return;
    clearTimeout(wakeup);
    if (!started) {
      started = starting = true;
      for (const slot of slots) {
        if (closed) return;
        spawn(slot);
        if (options.warmup && slot.worker) dispatch(slot);
      }
      starting = false;
      reportReady();
    }
    let nextWakeup = Infinity;
    for (const slot of slots) {
      if (closed) return;
      if (held) break;
      if (slot.flight || (slot.failed && slots.some(other => !other.failed))) continue;
      const time = now();
      const active = new Set(slots.flatMap(other => other.flight?.task?.request.documentId ?? []));
      const seen = new Set<string>();
      let next: Task | undefined;
      let score = -Infinity;
      for (const task of queue) {
        const { documentId } = task.request;
        if (active.has(documentId) || seen.has(documentId)) continue;
        seen.add(documentId);
        if (task.eligibleAt > time) { nextWakeup = Math.min(nextWakeup, task.eligibleAt); continue; }
        const value = task.priority + (time - task.queuedAt) / AGING_MS;
        if (value > score) { next = task; score = value; }
      }
      if (!next) continue;
      queue.delete(next);
      if (next.retry === 'fallback') { fallback(next); requestDrain(); continue; }
      if (!slot.worker && !slot.failed) spawn(slot);
      if (closed) return;
      if (slot.worker) dispatch(slot, next);
      else { fallback(next); requestDrain(); }
    }
    for (const [i, slot] of slots.filter(s => s.worker && !s.flight).entries()) {
      if (i >= maxIdle) closeWorker(slot);
      else if (idleDisposeMs !== undefined && slot.idle === undefined) slot.idle = setTimeout(() => closeWorker(slot), idleDisposeMs);
    }
    if (nextWakeup < Infinity) wakeup = setTimeout(requestDrain, Math.ceil(Math.max(0, nextWakeup - now())));
    notify();
  }

  const cancel = (documentId: string) => {
    dropBaselines(documentId);
    for (const task of [...pending]) if (task.request.documentId === documentId) fail(task, 'cancelled');
    requestDrain();
  };

  requestDrain();
  return {
    ready,
    schedule(input) {
      if (closed) return rejectKind('disposed');
      const { documentId, revision, source } = input;
      if (typeof documentId !== 'string' || !documentId.trim() || documentId.length > 256 || typeof source !== 'string') return rejectKind('invalid-request');
      if (source.length > MAX_LOCAL_DOCUMENT_LENGTH && !mayContainInlineImages(source)) return rejectKind('source-too-large');
      if (!Number.isSafeInteger(revision) || revision < 0 || revision <= (revisions.get(documentId) ?? -1)) return rejectKind('invalid-revision');
      const compileOptions = snapshotCompileOptions(input.options);
      const sourcePhase = input.sourcePhase ?? compileOptions?.sourcePhase ?? 'final';
      if (sourcePhase !== 'final' && sourcePhase !== 'streaming') return rejectKind('invalid-request');
      const older = options.snapshotPolicy === 'all' ? [] : [...pending].filter(t =>
        t.request.documentId === documentId && (sourcePhase === 'final' || t.request.sourcePhase === 'streaming'));
      if (pending.size - older.length >= maxPending) return rejectKind('backpressure');
      revisions.set(documentId, revision);
      const id = ++sequence;
      const queuedAt = now();
      const promise = new Promise<LocalCompilePoolOutcome>((res, rej) => {
        const task: Task = {
          id, request: { ...input, options: compileOptions, sourcePhase }, priority: basePriority(input.priority),
          queuedAt, optionsKey: localWorkerOptionsKey(compileOptions),
          eligibleAt: queuedAt + (sourcePhase === 'streaming' ? streamingDelayMs : 0),
          traceId: traceEnabled() ? createLocalTraceId() : undefined, resolve: res, reject: rej,
        };
        queue.add(task);
        pending.add(task);
      });
      for (const task of older) fail(task, 'superseded');
      requestDrain();
      return promise;
    },
    cancel,
    release(documentId) { cancel(documentId); revisions.delete(documentId); },
    setPriority(documentId, priority) {
      for (const task of queue) if (task.request.documentId === documentId) task.priority = basePriority(priority);
      if (queue.size) requestDrain();
    },
    hold() { if (!closed && !held) { held = true; clearTimeout(wakeup); } },
    resume() { if (!closed && held) { held = false; requestDrain(); } },
    getCounts: counts,
    dispose() {
      if (closed) return;
      closed = true;
      clearTimeout(wakeup);
      for (const task of pending) fail(task, 'disposed');
      for (const slot of slots) {
        const flight = finish(slot);
        if (flight && !flight.task) traceFlight('worker-warmup', slot, flight, 'disposed');
        closeWorker(slot);
      }
      revisions.clear();
      reportReady();
      notify();
    },
  };
}
