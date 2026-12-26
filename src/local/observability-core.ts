import type { Diagnostic, LocalSourcePhase } from './types';

export interface LocalTraceEvent {
  readonly type: 'compile-start' | 'compile-end' | 'worker-request' | 'worker-response'
    | 'worker-timeout' | 'worker-stale-response' | 'worker-cancel' | 'worker-error'
    | 'worker-spawn' | 'worker-ready' | 'worker-warmup' | 'worker-idle'
    | 'component-load-start' | 'component-load-end' | 'component-load-wait-end' | 'render-mount' | 'render-unmount' | 'render-retained'
    | 'export-start' | 'export-end' | 'export-cancel' | 'export-error';
  readonly traceId: string;
  readonly requestId?: number;
  readonly sourceRevision?: number;
  readonly sourcePhase?: LocalSourcePhase;
  readonly documentId?: string;
  readonly workerId?: number;
  readonly workerPoolId?: string;
  readonly loadId?: string;
  readonly componentName?: string;
  readonly componentVersion?: string;
  readonly subscribers?: number;
  readonly environment?: 'development' | 'production';
  readonly timestamp: number;
  readonly durationMs?: number;
  readonly parseMs?: number;
  readonly semanticMs?: number;
  readonly reuseMs?: number;
  readonly rebuildMs?: number;
  readonly compiledBlocks?: number;
  readonly reusedBlocks?: number;
  readonly queueMs?: number;
  readonly mountedMs?: number;
  readonly unmountMs?: number;
  readonly code?: string;
  readonly status?: string;
  readonly stage?: string;
  /** Observer-only free text; diagnostic reports omit it. */
  readonly detail?: string;
}

export interface LocalObserver {
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  onTrace?: (event: LocalTraceEvent) => void;
}

const PHASE_PREFIXES: readonly (readonly [string, NonNullable<Diagnostic['phase']>])[] = [
  ['local.budget', 'resource'],
  ['local.parse', 'parse'],
  ['local.tag', 'parse'],
  ['local.html', 'parse'],
  ['local.runtime', 'runtime'],
  ['local.worker', 'worker'],
  ['local.export', 'export'],
  ['host.', 'host'],
];

export function createLocalTraceId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `rmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function emitLocalTrace(observer: LocalObserver | undefined, event: LocalTraceEvent): void {
  try { observer?.onTrace?.({ ...event }); } catch { /* Isolate host callbacks. */ }
}

export function emitLocalDiagnostic(observer: LocalObserver | undefined, diagnostic: Diagnostic): void {
  if (!observer?.onDiagnostic) return;
  const phase = diagnostic.phase ?? PHASE_PREFIXES.find(([prefix]) => diagnostic.code.startsWith(prefix))?.[1] ?? 'semantic';
  const copy = {
    ...diagnostic,
    phase,
    recoverable: diagnostic.recoverable ?? diagnostic.severity === 'warning',
    ...(diagnostic.range ? { range: { ...diagnostic.range } } : {}),
    ...(diagnostic.params ? { params: { ...diagnostic.params } } : {}),
    ...(diagnostic.details ? { details: { ...diagnostic.details } } : {}),
  };
  try { observer.onDiagnostic(copy); } catch { /* Isolate host callbacks. */ }
}
