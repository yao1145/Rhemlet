import { version as engineVersion } from '../../package.json';
import { LOCAL_COMPONENT_PROTOCOL, LOCAL_SDK_VERSION } from '../sdk/version';
import { LOCAL_THEME_PROTOCOL } from '../themes/document-theme';
import { LOCAL_SYNTAX_VERSION, type Diagnostic } from './types';
import { localSourceDigest } from '../runtime-services/identity';
import { formatObservabilityMessage, type LocalObservabilityMessageKey } from './observability-messages';
import { MAX_LOCAL_DIAGNOSTICS } from '../contracts/limits';
import { isLocalDiagnosticCode, localDiagnosticTemplate } from './configuration/diagnostics';
import { isReportOnlyDiagnosticCode } from './observability-codes';
import type { LocalTraceEvent } from './observability-core';
export { createLocalTraceId, emitLocalDiagnostic, emitLocalTrace } from './observability-core';
export type { LocalObserver, LocalTraceEvent } from './observability-core';

export interface LocalDiagnosticReport {
  schema: 'reactive-md-diagnostic/v1';
  generatedAt: string;
  traceId?: string;
  package: { engine: string; sdk: string; syntax: string; component: string; theme: string; editor?: string; react?: string; vite?: string };
  environment: { runtime: 'browser' | 'node' | 'worker'; userAgent?: string; node?: string; platform?: string };
  document: { sourceBytes: number; sourceDigest: string; sourceRevision?: string };
  diagnostics: readonly (Pick<Diagnostic, 'code' | 'severity' | 'range'>
    & Partial<Pick<Diagnostic, 'phase' | 'recoverable' | 'line' | 'column' | 'messageKey' | 'details'>>)[];
  events?: readonly LocalTraceEvent[];
}

export interface DiagnosticReportOptions {
  traceId?: string;
  sourceRevision?: string;
  package?: Partial<LocalDiagnosticReport['package']>;
  diagnostics?: readonly Diagnostic[];
  events?: readonly LocalTraceEvent[];
}

export function createLocalObservabilityDiagnostic(
  code: LocalObservabilityMessageKey,
  details: NonNullable<Diagnostic['details']> = {},
): Diagnostic {
  return {
    code,
    phase: code.startsWith('local.worker.') ? 'worker' : code.startsWith('local.export.') ? 'export' : 'resource',
    severity: code === 'local.worker.stale-response' ? 'warning' : 'error',
    recoverable: true,
    messageKey: code,
    message: formatObservabilityMessage(code, 'en', details),
    details,
    range: { start: 0, end: 0 },
    line: 1,
    column: 1,
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+/@-]{0,63}$/;
const SAFE_COMPONENT_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const SAFE_STATUS = /^(?:ok|failed|stale|timeout|disposed|fallback|retry|cancelled|printed|ready|degraded|superseded|budget-rejected|worker-failed|abandoned)$/;
const SAFE_DIAGNOSTIC_DETAILS = new Set([
  'budget', 'limit', 'actual', 'unit', 'timeoutMs', 'requestId', 'sourceRevision', 'currentRevision', 'stage', 'format', 'mode',
]);
const SAFE_UNITS = new Set(['bytes', 'nodes', 'files', 'depth', 'steps', 'work', 'codeUnits']);
const SAFE_STAGES = new Set(['compile', 'assets', 'bundle', 'render', 'download', 'pdf']);
const SAFE_PHASES = new Set(['source', 'parse', 'semantic', 'runtime', 'worker', 'resource', 'export', 'host']);
const SAFE_EVENT_TYPES = new Set<LocalTraceEvent['type']>([
  'compile-start', 'compile-end', 'worker-request', 'worker-response', 'worker-timeout', 'worker-stale-response',
  'worker-cancel', 'worker-error', 'export-start', 'export-end', 'export-cancel', 'export-error',
  'worker-spawn', 'worker-ready', 'worker-warmup', 'worker-idle', 'component-load-start', 'component-load-end',
  'component-load-wait-end', 'render-mount', 'render-unmount', 'render-retained',
]);
const SAFE_INT_FIELDS = [
  'requestId', 'sourceRevision', 'workerId', 'subscribers', 'durationMs', 'parseMs', 'semanticMs',
  'reuseMs', 'rebuildMs', 'compiledBlocks', 'reusedBlocks', 'queueMs', 'mountedMs', 'unmountMs',
] as const;
const SAFE_ID_FIELDS = ['documentId', 'workerPoolId', 'loadId'] as const;

const isSafeNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function reportDetails(details: Diagnostic['details']): Diagnostic['details'] | undefined {
  if (!details) return undefined;
  const safe: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (!SAFE_DIAGNOSTIC_DETAILS.has(key)) continue;
    const valid = isSafeNonNegInt(value)
      || (typeof value === 'string' && (
        (key === 'unit' && SAFE_UNITS.has(value))
        || (key === 'stage' && SAFE_STAGES.has(value))
        || (key === 'budget' && SAFE_ID.test(value))
        || (key === 'format' && (value === 'html' || value === 'pdf'))
        || (key === 'mode' && (value === 'interactive' || value === 'static'))
      ));
    if (!valid) continue;
    safe[key] = value;
    if (++count >= 12) break;
  }
  return count ? safe : undefined;
}

/** `detail` stays observer-only free text and is never copied into a report. */
export function safeLocalTraceEvent(event: LocalTraceEvent): LocalTraceEvent | undefined {
  if (!event || typeof event.traceId !== 'string' || !SAFE_ID.test(event.traceId)
    || !SAFE_EVENT_TYPES.has(event.type) || !isSafeNonNegInt(event.timestamp)) return undefined;
  const safe: Record<string, unknown> = { type: event.type, traceId: event.traceId.slice(0, 96), timestamp: event.timestamp };
  for (const key of SAFE_INT_FIELDS) if (isSafeNonNegInt(event[key])) safe[key] = event[key];
  for (const key of SAFE_ID_FIELDS) if (typeof event[key] === 'string' && SAFE_ID.test(event[key])) safe[key] = event[key];
  if (event.sourcePhase === 'streaming' || event.sourcePhase === 'final') safe.sourcePhase = event.sourcePhase;
  if (event.environment === 'development' || event.environment === 'production') safe.environment = event.environment;
  if (typeof event.componentName === 'string' && SAFE_COMPONENT_NAME.test(event.componentName)) safe.componentName = event.componentName;
  if (typeof event.componentVersion === 'string' && SAFE_VERSION.test(event.componentVersion)) safe.componentVersion = event.componentVersion;
  if (typeof event.code === 'string' && SAFE_ID.test(event.code)) safe.code = event.code;
  if (typeof event.status === 'string' && SAFE_STATUS.test(event.status)) safe.status = event.status;
  if (typeof event.stage === 'string' && SAFE_STAGES.has(event.stage)) safe.stage = event.stage;
  return safe as unknown as LocalTraceEvent;
}

/** Copy an explicitly allowlisted, bounded field set. Free text can contain source. */
export function createDiagnosticReport(source: string, options: DiagnosticReportOptions = {}): LocalDiagnosticReport {
  if (typeof source !== 'string') throw new TypeError('Diagnostic reports require a source string.');
  const workerGlobal = typeof self !== 'undefined' && typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function';
  const runtime = workerGlobal ? 'worker' : typeof window !== 'undefined' ? 'browser' : 'node';
  const nodeEnv = (globalThis as { process?: { versions?: { node?: string }; platform?: string } }).process;
  const environment: LocalDiagnosticReport['environment'] = runtime === 'node'
    ? {
        runtime,
        ...(nodeEnv?.versions?.node ? { node: nodeEnv.versions.node.slice(0, 64) } : {}),
        ...(nodeEnv?.platform ? { platform: nodeEnv.platform.slice(0, 64) } : {}),
      }
    : {
        runtime,
        ...(typeof navigator !== 'undefined'
          ? { userAgent: navigator.userAgent.slice(0, 512), platform: navigator.platform.slice(0, 64) }
          : {}),
      };
  const safePackage = Object.fromEntries(Object.entries(options.package ?? {}).filter(([key, value]) =>
    (key === 'editor' || key === 'react' || key === 'vite') && typeof value === 'string' && SAFE_VERSION.test(value),
  ));
  const safeDiagnostics = (Array.isArray(options.diagnostics) ? options.diagnostics : []).slice(0, Math.min(MAX_LOCAL_DIAGNOSTICS, 1_000))
    .flatMap((diagnostic) => {
      if (!diagnostic || !(isLocalDiagnosticCode(diagnostic.code) || isReportOnlyDiagnosticCode(diagnostic.code))
        || (diagnostic.severity !== 'error' && diagnostic.severity !== 'warning')
        || !diagnostic.range || !Number.isSafeInteger(diagnostic.range.start) || !Number.isSafeInteger(diagnostic.range.end)) return [];
      const start = Math.max(0, Math.min(source.length, diagnostic.range.start));
      const end = Math.max(start, Math.min(source.length, diagnostic.range.end));
      const details = reportDetails(diagnostic.details);
      return [{
        code: diagnostic.code,
        severity: diagnostic.severity,
        ...(diagnostic.phase && SAFE_PHASES.has(diagnostic.phase) ? { phase: diagnostic.phase } : {}),
        ...(typeof diagnostic.recoverable === 'boolean' ? { recoverable: diagnostic.recoverable } : {}),
        range: { start, end },
        ...(Number.isSafeInteger(diagnostic.line) && diagnostic.line > 0 ? { line: diagnostic.line } : {}),
        ...(Number.isSafeInteger(diagnostic.column) && diagnostic.column > 0 ? { column: diagnostic.column } : {}),
        ...(typeof diagnostic.messageKey === 'string' && localDiagnosticTemplate(diagnostic.messageKey) !== undefined
          ? { messageKey: diagnostic.messageKey } : {}),
        ...(details ? { details } : {}),
      }];
    });
  const safeTraceId = options.traceId && SAFE_ID.test(options.traceId) ? options.traceId : undefined;
  const safeRevision = typeof options.sourceRevision === 'string' && SAFE_ID.test(options.sourceRevision) ? options.sourceRevision : undefined;
  const safeEvents = (Array.isArray(options.events) ? options.events : []).slice(-50).flatMap(event => {
    const safe = safeLocalTraceEvent(event);
    return safe ? [safe] : [];
  });
  const encoder = new TextEncoder();
  const report: LocalDiagnosticReport = {
    schema: 'reactive-md-diagnostic/v1',
    generatedAt: new Date().toISOString(),
    ...(safeTraceId ? { traceId: safeTraceId } : {}),
    package: {
      engine: engineVersion, sdk: LOCAL_SDK_VERSION, syntax: LOCAL_SYNTAX_VERSION,
      component: LOCAL_COMPONENT_PROTOCOL, theme: LOCAL_THEME_PROTOCOL, ...safePackage,
    },
    environment,
    document: { sourceBytes: encoder.encode(source).byteLength, sourceDigest: localSourceDigest(source), ...(safeRevision ? { sourceRevision: safeRevision } : {}) },
    diagnostics: safeDiagnostics,
    ...(safeEvents.length ? { events: safeEvents } : {}),
  };
  while (encoder.encode(JSON.stringify(report)).byteLength > 64 * 1024) {
    if (report.events?.length) report.events = report.events.slice(1);
    else if (report.diagnostics.length) report.diagnostics = report.diagnostics.slice(0, -1);
    else throw new RangeError('The diagnostic report exceeded its size limit.');
  }
  return report;
}
