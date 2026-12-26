import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  compileFailureDiagnostic,
  compileLocal,
  createDiagnosticReport,
  createLocalRuntime,
  formatLocalDiagnostic,
  LocalCompileScheduler,
  startLocalCompileWorker,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalCompileOutcome,
  type LocalCompileResult,
  type LocalCompileWorker,
  type LocalCompileWorkerRequest,
  type LocalNode,
  type LocalSourcePhase,
  type LocalTraceEvent,
} from '../src';
import {
  applySourceEdit,
  LOCAL_RESULT_PATCH_PROTOCOL,
} from '../src/compiler/transport/compile-patch';
import {
  LOCAL_COMPILE_DELAY_MS,
  type LocalCompileMode,
  type LocalCompileRequest,
  type LocalCompileResponse,
  type LocalCompileWorkerControl,
  type LocalCompileWorkerResponse,
  type LocalCompileWorkerScope,
} from '../src/compiler/transport/worker';
import { createLocalCompileSession } from '../src/compiler/frontends/javascript/compile-session';
import {
  compileLocalStreamingTracked,
  LOCAL_STREAMING_MAX_ATTEMPTS,
  type LocalStreamingTrackedCompile,
} from '../src/compiler/core/session/streaming';
import { LocalParseSession } from '../src/local/parsing/parse-session';
import { parseLocal } from '../src/local/parsing/parser';
import { createLocalPerformanceReport } from '../src/local/performance-report';
import { createLocalCompilePool } from '../src/local/transport/worker-pool';
import {
  createLocalExportPlan,
  defineLocalStandaloneBundle,
  readLocalExportResources,
} from '../src/export';
import { LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import { renderLocalStaticDocument } from '../src/react/server';
import { SharedComponentLoader } from '../src/react/component-loader';
import { createLocalConfig } from '../src/sdk/config';
import { defineLocalComponent } from '../src/sdk/manifest';
import { createReactConfig, defineReactComponent } from '../src/react/sdk';
import { STREAMING_SOURCE_CASES, type StreamingSourceCase } from './fixtures/streaming-source';
import { FakeWorker, fullRequest, okResult, patchRequest } from './fixtures/compile-worker';

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

function flatten(nodes: readonly LocalNode[]): LocalNode[] {
  return nodes.flatMap(node => [node, ...flatten(node.children ?? [])]);
}

function compiled(source: string, config = createLocalConfig()) {
  const result = compileLocal(source, { config });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.document;
}

interface FakeScope extends LocalCompileWorkerScope {
  messages: LocalCompileResponse[];
  responses: LocalCompileWorkerResponse[];
}

function createScope(): FakeScope {
  const scope: FakeScope = {
    onmessage: null,
    messages: [],
    responses: [],
    postMessage(message: LocalCompileWorkerResponse): void {
      scope.responses.push(message);
      if ('result' in message) scope.messages.push(message);
    },
  };
  return scope;
}

function requestEvent(data: unknown): MessageEvent<LocalCompileRequest> {
  return { data } as unknown as MessageEvent<LocalCompileRequest>;
}

/** Wires the scheduler directly to the real worker-side handler. */
class BridgedWorker implements LocalCompileWorker {
  onmessage: ((event: MessageEvent<LocalCompileResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;
  private readonly scope: FakeScope;
  private readonly control: LocalCompileWorkerControl;

  constructor() {
    this.scope = createScope();
    this.control = startLocalCompileWorker(this.scope);
    this.scope.postMessage = (message) => {
      this.onmessage?.({ data: message } as unknown as MessageEvent<LocalCompileResponse>);
    };
  }

  postMessage(message: LocalCompileWorkerRequest): void {
    this.scope.onmessage!({ data: message });
  }

  terminate(): void {
    this.control.dispose();
  }
}

/* ------------------------------------------------------------------ */
/* Streaming compilation & forced literal ranges                      */
/* ------------------------------------------------------------------ */

function diagnosticKey(diagnostic: Diagnostic): string {
  return `${diagnostic.code}:${diagnostic.range.start}:${diagnostic.range.end}`;
}

function isDefiniteCode(code: string): boolean {
  return ['local.options', 'local.budget', 'local.version', 'local.html',
    'local.security', 'local.config', 'local.registry', 'local.capability']
    .some(prefix => code === prefix || code.startsWith(`${prefix}.`));
}

function expectRangesWithinSource(outcome: LocalStreamingTrackedCompile, source: string): void {
  const nodes = outcome.result.ok ? flatten(outcome.result.document.nodes) : [];
  const parsed = outcome.parsed ? flatten(outcome.parsed.nodes) : [];
  for (const node of [...nodes, ...parsed]) {
    expect(node.range.start).toBeGreaterThanOrEqual(0);
    expect(node.range.end).toBeGreaterThanOrEqual(node.range.start);
    expect(node.range.end).toBeLessThanOrEqual(source.length);
  }
  for (const diagnostic of [...outcome.result.diagnostics, ...outcome.transientDiagnostics]) {
    expect(diagnostic.range.start).toBeGreaterThanOrEqual(0);
    expect(diagnostic.range.end).toBeGreaterThanOrEqual(diagnostic.range.start);
    expect(diagnostic.range.end).toBeLessThanOrEqual(source.length);
  }
}

function expectDisjointDiagnostics(outcome: LocalStreamingTrackedCompile): void {
  const finalKeys = new Set(outcome.result.diagnostics.map(diagnosticKey));
  for (const transient of outcome.transientDiagnostics) {
    expect(finalKeys.has(diagnosticKey(transient))).toBe(false);
  }
}

const streamingCases = (filter: (sourceCase: StreamingSourceCase) => boolean) =>
  STREAMING_SOURCE_CASES.filter(filter);

describe('streaming snapshot stabilization', () => {
  it.each(['css', 'javascript'])('reports unfinished %s only as a transient streaming diagnostic', tag => {
    const source = `<${tag}>\n`;
    const partial = compileLocalStreamingTracked(source, { enableCss: true, enableJavaScript: true }).result;
    expect(partial).toMatchObject({ status: 'partial', diagnostics: [], transientDiagnostics: [{ code: 'local.author.unclosed' }] });
    expect(compileLocal(source).diagnostics).toContainEqual(expect.objectContaining({ code: 'local.author.unclosed' }));
  });

  const cases = streamingCases(sourceCase => sourceCase.expected === 'partial');

  it.each(cases)('$name: every snapshot stays renderable', (sourceCase) => {
    const seenTransient = new Set<string>();
    for (const snapshot of sourceCase.snapshots) {
      const outcome = compileLocalStreamingTracked(snapshot, sourceCase.options);
      expect(outcome.attempts).toBeGreaterThanOrEqual(1);
      expect(outcome.attempts).toBeLessThanOrEqual(LOCAL_STREAMING_MAX_ATTEMPTS);

      expect(outcome.result.ok).toBe(true);
      expect(outcome.result.status).toBe('partial');
      if (!outcome.result.ok) throw new Error('expected a partial document');
      expect(Array.isArray(outcome.result.document.nodes)).toBe(true);

      expectDisjointDiagnostics(outcome);
      for (const transient of outcome.transientDiagnostics) seenTransient.add(transient.code);
      expectRangesWithinSource(outcome, snapshot);
    }
    for (const code of sourceCase.transientCodes ?? []) {
      expect(seenTransient.has(code)).toBe(true);
    }
  });
});

describe('streaming definite failures', () => {
  const cases = streamingCases(sourceCase => sourceCase.expected === 'failed');

  it.each(cases)('$name: deterministic errors stay fatal', (sourceCase) => {
    for (const snapshot of sourceCase.snapshots) {
      const outcome = compileLocalStreamingTracked(snapshot, sourceCase.options);
      expect(outcome.result.ok).toBe(false);
      expect(outcome.result.status).toBe('failed');
      expect(outcome.result.diagnostics.length).toBeGreaterThan(0);
      for (const diagnostic of outcome.result.diagnostics) {
        expect(diagnostic.severity).toBe('error');
        expect(isDefiniteCode(diagnostic.code)).toBe(true);
      }
      for (const code of sourceCase.finalCodes ?? []) {
        expect(outcome.result.diagnostics.map(diagnostic => diagnostic.code)).toContain(code);
      }
      expectDisjointDiagnostics(outcome);
      expectRangesWithinSource(outcome, snapshot);
    }
  });

  it('keeps transient damage out of a deterministic failure', () => {
    const source = `{{ missing }}\n\n$$${'x'.repeat(50_001)}$$`;
    const outcome = compileLocalStreamingTracked(source);
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe('failed');
    const finalCodes = outcome.result.diagnostics.map(diagnostic => diagnostic.code);
    expect(finalCodes).toContain('local.budget.math');
    expect(finalCodes).not.toContain('local.binding.unknown');
    expect(outcome.transientDiagnostics.map(diagnostic => diagnostic.code)).toContain('local.binding.unknown');
    expectDisjointDiagnostics(outcome);
    expectRangesWithinSource(outcome, source);
  });

  it('does not reclassify option errors as transient', () => {
    const outcome = compileLocalStreamingTracked('hello', { limits: { maxSyntaxNodes: 1 } });
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.diagnostics.map(diagnostic => diagnostic.code)).toEqual(['local.budget']);
    expect(outcome.transientDiagnostics).toEqual([]);
    expect(outcome.literalRanges).toEqual([]);
    expect(outcome.attempts).toBe(1);
  });
});

describe('completed source matches the final compiler', () => {
  const cases = streamingCases(sourceCase => sourceCase.expected === 'partial');

  it.each(cases)('$name: streaming the completed source equals compileLocal', (sourceCase) => {
    const streamed = compileLocalStreamingTracked(sourceCase.finalSource, sourceCase.options);
    const legacy = compileLocal(sourceCase.finalSource, sourceCase.options);

    expect(streamed.result.ok).toBe(true);
    expect(legacy.ok).toBe(true);
    expect(Object.hasOwn(legacy, 'status')).toBe(false);
    expect(streamed.result.status).toBe('partial');
    if (!streamed.result.ok || !legacy.ok) throw new Error('expected both compiles to succeed');

    expect(streamed.literalRanges).toEqual([]);
    expect(streamed.attempts).toBe(1);
    expect(streamed.transientDiagnostics).toEqual([]);
    expect(plain(streamed.result.document)).toEqual(plain(legacy.document));
    expect(streamed.result.diagnostics).toEqual(legacy.diagnostics);
    expect(streamed.result.recoveries).toEqual(legacy.recoveries);
  });
});

describe('legacy behavior stays untouched', () => {
  it('keeps the existing result shape when no phase is requested', () => {
    const result = compileLocal('hello');
    expect(result.ok).toBe(true);
    expect(Object.hasOwn(result, 'status')).toBe(false);
    expect(Object.hasOwn(result, 'transientDiagnostics')).toBe(false);
  });

  it('keeps loose-mode recovery records and warnings unchanged', () => {
    const source = '<card>\n正文\n\n## 后续\n\n后文 **粗体**';
    const loose = compileLocal(source, { strict: false });
    expect(loose.ok).toBe(true);
    if (!loose.ok) throw new Error('expected loose recovery to succeed');
    expect(loose.recoveries).toHaveLength(1);
    expect(loose.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.recovery.unclosed',
      severity: 'warning',
    }));

    const streamed = compileLocalStreamingTracked(source, { strict: false });
    expect(streamed.result.ok).toBe(true);
    if (!streamed.result.ok) throw new Error('expected a partial document');
    expect(streamed.literalRanges).toEqual([]);
    expect(streamed.result.recoveries).toEqual(loose.recoveries);
    expect(plain(streamed.result.document)).toEqual(plain(loose.document));

    const strict = compileLocal(source);
    expect(strict.ok).toBe(false);
    expect(strict.diagnostics.map(diagnostic => diagnostic.code)).toContain('local.tag.unclosed');
    expect(strict.recoveries).toBeUndefined();
  });
});

describe('stabilized partial documents', () => {
  it('renders removed regions as fallback text with valid ranges', () => {
    const source = '<card title="Streamed">\n\nBody';
    const outcome = compileLocalStreamingTracked(source);
    expect(outcome.result.ok).toBe(true);
    expect(outcome.literalRanges.length).toBeGreaterThan(0);
    if (!outcome.result.ok) throw new Error('expected a partial document');
    const fallback = flatten(outcome.result.document.nodes).filter(node => node.type === 'fallback');
    expect(fallback.length).toBeGreaterThan(0);
    for (const node of fallback) {
      expect(node.range.start).toBeGreaterThanOrEqual(0);
      expect(node.range.end).toBeLessThanOrEqual(source.length);
      expect(node.value).toBe(source.slice(node.range.start, node.range.end));
    }
  });

  it('marks a not-yet-declared binding as transient instead of failing', () => {
    const source = 'Current total: {{ total }}';
    const outcome = compileLocalStreamingTracked(source);
    expect(outcome.result.ok).toBe(true);
    expect(outcome.result.status).toBe('partial');
    expect(outcome.transientDiagnostics.map(diagnostic => diagnostic.code)).toContain('local.binding.unknown');
    expect(outcome.result.diagnostics.map(diagnostic => diagnostic.code)).not.toContain('local.binding.unknown');
  });
});

describe('forced literal source ranges', () => {
  const literalSource = 'before <card title="x">after';

  it('renders an explicit literal range as fallback text', () => {
    const parsed = parseLocal(literalSource, undefined, undefined, undefined, undefined, [{ start: 7, end: 21 }]);
    const fallback = flatten(parsed.nodes).find(node => node.type === 'fallback');
    expect(fallback?.value).toBe(literalSource.slice(7, 21));
    expect(fallback?.range).toEqual({ start: 7, end: 21 });
    expect(parsed.diagnostics).toEqual([]);
  });

  it('clamps, drops empty spans and merges overlaps', () => {
    const parsed = parseLocal('abc', undefined, undefined, undefined, undefined, [
      { start: -4, end: 2 },
      { start: 1, end: 99 },
      { start: 2, end: 2 },
    ]);
    const fallbacks = flatten(parsed.nodes).filter(node => node.type === 'fallback');
    expect(fallbacks.map(node => node.range)).toEqual([{ start: 0, end: 3 }]);
    expect(fallbacks[0].value).toBe('abc');
  });

  it('bypasses session caches for callers that force literal spans', () => {
    const table = '|A|B|\n|-|-|\n|same|same|';
    const session = new LocalParseSession();
    session.parse(table);
    const entries = session.stats.entries;
    const parsed = session.parse(table, undefined, undefined, undefined, [{ start: 0, end: 3 }]);
    expect(flatten(parsed.nodes).some(node => node.type === 'fallback')).toBe(true);
    expect(session.stats.entries).toBe(entries);
    expect(session.parse(table).work?.reusedBlocks ?? 0).toBeGreaterThan(0);
  });
});

describe('determinism', () => {
  it.each(STREAMING_SOURCE_CASES)('$name: identical snapshots repeat exactly', (sourceCase) => {
    for (const snapshot of sourceCase.snapshots) {
      const first = compileLocalStreamingTracked(snapshot, sourceCase.options);
      const second = compileLocalStreamingTracked(snapshot, sourceCase.options);
      expect(plain(second.result)).toEqual(plain(first.result));
      expect(second.transientDiagnostics).toEqual(first.transientDiagnostics);
      expect(second.literalRanges).toEqual(first.literalRanges);
      expect(second.attempts).toBe(first.attempts);
    }
  });
});

describe('streaming diagnostics stay within the snapshot', () => {
  it.each(STREAMING_SOURCE_CASES)('$name: all ranges belong to the source', (sourceCase) => {
    for (const snapshot of sourceCase.snapshots) {
      const outcome = compileLocalStreamingTracked(snapshot, sourceCase.options);
      expectRangesWithinSource(outcome, snapshot);
      for (const range of outcome.literalRanges) {
        expect(range.start).toBeGreaterThanOrEqual(0);
        expect(range.end).toBeGreaterThan(range.start);
        expect(range.end).toBeLessThanOrEqual(snapshot.length);
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* Streaming source phase transport (Session, Scheduler, Worker)      */
/* ------------------------------------------------------------------ */

function statusResult(source: string, status: 'partial' | 'valid'): LocalCompileResult {
  const base = okResult(source);
  if (!base.ok) throw new Error('fixture sources must compile');
  return status === 'partial' ? { ...base, status: 'partial', transientDiagnostics: [] } : { ...base, status };
}

function phasedResponse(
  request: LocalCompileRequest,
  result: LocalCompileResult,
  sourcePhase: LocalSourcePhase,
): LocalCompileWorkerResponse {
  return {
    id: request.id,
    ok: true,
    result,
    duration: 1,
    protocol: LOCAL_RESULT_PATCH_PROTOCOL,
    revision: request.revision ?? 1,
    sourcePhase,
  };
}

function setupStreamingScheduler(options: { delay?: number; createWorker?: () => LocalCompileWorker } = {}) {
  const worker = new FakeWorker();
  const results: LocalCompileOutcome[] = [];
  const pending: boolean[] = [];
  const modes: { mode: LocalCompileMode; detail?: string }[] = [];
  const scheduler = new LocalCompileScheduler({
    createWorker: options.createWorker ?? (() => worker),
    fallbackCompile: (source: string): LocalCompileResult => okResult(source),
    onResult: (outcome) => results.push(outcome),
    onPendingChange: (value) => pending.push(value),
    onModeChange: (mode, detail) => modes.push({ mode, detail }),
    delay: options.delay,
  });
  return { worker, results, pending, modes, scheduler };
}

describe('LocalCompileSession source phases', () => {
  it('keeps the historical result shape when no phase is requested', () => {
    const session = createLocalCompileSession();
    try {
      const result = session.compile('# Title\n\nbody **bold**');
      expect(result).toEqual(compileLocal('# Title\n\nbody **bold**'));
      expect(Object.hasOwn(result, 'status')).toBe(false);
      expect(Object.hasOwn(result, 'transientDiagnostics')).toBe(false);
      expect(session.stats.mode).not.toBe('streaming');
    } finally {
      session.dispose();
    }
  });

  it('resolves an explicit final phase to valid, recovered or failed', () => {
    const session = createLocalCompileSession();
    try {
      const valid = session.compile('# Title\n\nbody', undefined, 'final');
      expect(valid.ok).toBe(true);
      expect(valid.status).toBe('valid');
      expect(Object.hasOwn(valid, 'transientDiagnostics')).toBe(false);

      const looseSource = '<card>\n正文\n\n## 后续\n\n后文 **粗体**';
      const recovered = session.compile(looseSource, { strict: false }, 'final');
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.status).toBe('recovered');
      expect(recovered.recoveries).toHaveLength(1);

      const failed = session.compile('hello', { limits: { maxSyntaxNodes: 1 } }, 'final');
      expect(failed.ok).toBe(false);
      expect(failed.status).toBe('failed');
    } finally {
      session.dispose();
    }
  });

  it('honors options.sourcePhase when no phase argument is given', () => {
    const session = createLocalCompileSession();
    try {
      expect(session.compileShared('hello', { sourcePhase: 'final' })).toMatchObject({ ok: true, status: 'valid' });
      const streaming = session.compileShared('hello', { sourcePhase: 'streaming' });
      expect(streaming.ok && streaming.status).toBe('partial');
      expect(Object.hasOwn(streaming, 'transientDiagnostics')).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('does not let the streaming cache skip option validation', () => {
    const session = createLocalCompileSession();
    try {
      expect(session.compileShared('hello', undefined, 'streaming').ok).toBe(true);
      const invalid = session.compileShared(
        'hello',
        { sourcePhase: 'later' } as unknown as LocalCompileOptions,
        'streaming',
      );
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe('failed');
      expect(invalid.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['local.options.invalid']);
    } finally {
      session.dispose();
    }
  });

  it('rejects an unsupported explicit phase instead of compiling as final', () => {
    const session = createLocalCompileSession();
    try {
      for (const phase of ['streamingg', 'partial', '', null, 1]) {
        const result = session.compile('hello', undefined, phase as unknown as LocalSourcePhase);
        expect(result.ok).toBe(false);
        expect(result.status).toBe('failed');
        expect(result.diagnostics).toEqual([expect.objectContaining({
          code: 'local.options.invalid',
          messageKey: 'local.options.invalid.source-phase',
        })]);
      }
    } finally {
      session.dispose();
    }
  });

  it('returns a streaming snapshot as partial and caches an identical snapshot', () => {
    const session = createLocalCompileSession();
    try {
      const source = 'Current total: {{ total }}';
      const first = session.compileShared(source, undefined, 'streaming');
      expect(first.ok).toBe(true);
      expect(first.status).toBe('partial');
      expect(Array.isArray(first.transientDiagnostics)).toBe(true);
      expect(session.stats.mode).toBe('streaming');
      expect(session.stats.compiledCharacters).toBe(source.length);

      const second = session.compileShared(source, undefined, 'streaming');
      expect(second).toBe(first);
      expect(session.stats.mode).toBe('streaming');
      expect(session.stats.compiledCharacters).toBe(0);

      const published = session.compile(source, undefined, 'streaming');
      expect(published).not.toBe(first);
      expect(published).toEqual(first);
    } finally {
      session.dispose();
    }
  });

  it('accepts a full source replacement between streaming snapshots', () => {
    const session = createLocalCompileSession();
    try {
      const first = session.compileShared('# First\n\nAlpha', undefined, 'streaming');
      expect(first.ok && first.status).toBe('partial');
      if (first.ok) expect(first.document.source).toBe('# First\n\nAlpha');

      const replacement = '# Second\n\nTotal: {{ missing';
      const second = session.compileShared(replacement, undefined, 'streaming');
      expect(second.ok && second.status).toBe('partial');
      if (second.ok) expect(second.document.source).toBe(replacement);
      expect(second.transientDiagnostics?.length).toBeGreaterThan(0);

      const final = session.compileShared('# Second\n\nComplete', undefined, 'final');
      expect(final.ok && final.status).toBe('valid');
      if (final.ok) expect(final.document.source).toBe('# Second\n\nComplete');
    } finally {
      session.dispose();
    }
  });

  it('never lets a streaming snapshot change the final incremental path', () => {
    const session = createLocalCompileSession();
    try {
      const source = 'first **paragraph**\n\nsecond\n\nlast';
      expect(session.compile(source, undefined, 'final')).toMatchObject({ ok: true, status: 'valid' });

      const grown = `${source} plus`;
      expect(session.compile(grown, undefined, 'streaming').status).toBe('partial');

      const final = session.compile(grown, undefined, 'final');
      expect(final.status).toBe('valid');
      expect(final.ok && final.document.source).toBe(grown);
      expect(session.stats.mode).toBe('incremental');

      const legacy = session.compile(grown);
      expect(Object.hasOwn(legacy, 'status')).toBe(false);
      expect(Object.hasOwn(legacy, 'transientDiagnostics')).toBe(false);
      expect(legacy.ok && legacy.document.source).toBe(grown);
    } finally {
      session.dispose();
    }
  });
});

describe('LocalCompileScheduler source phases', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends a streaming snapshot after the debounce and echoes the phase', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('stream', undefined, undefined, 'streaming');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS - 1);
      expect(worker.messages).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(worker.messages).toHaveLength(1);
      const request = fullRequest(worker.requests[0]);
      expect(request.sourcePhase).toBe('streaming');

      worker.receive(phasedResponse(request, statusResult('stream', 'partial'), 'streaming'));
      expect(results).toHaveLength(1);
      expect(results[0].sourcePhase).toBe('streaming');
      expect(results[0].result.status).toBe('partial');
      expect(Array.isArray(results[0].result.transientDiagnostics)).toBe(true);
    } finally {
      scheduler.dispose();
    }
  });

  it('dispatches an explicitly final snapshot without waiting for the debounce', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('half', undefined, undefined, 'streaming');
      scheduler.schedule('half done', undefined, undefined, 'final');
      expect(worker.messages).toHaveLength(1);
      expect(worker.messages[0].source).toBe('half done');
      expect(worker.messages[0].sourcePhase).toBe('final');

      worker.receive(phasedResponse(fullRequest(worker.requests[0]), statusResult('half done', 'valid'), 'final'));
      expect(results).toHaveLength(1);
      expect(results[0].source).toBe('half done');
      expect(results[0].sourcePhase).toBe('final');
    } finally {
      scheduler.dispose();
    }
  });

  it('reports a failed status for explicit-phase transport failures', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('snap', undefined, undefined, 'streaming');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      const request = fullRequest(worker.requests[0]);
      worker.receive({ id: request.id, ok: false, message: 'worker failed' });
      expect(results).toHaveLength(1);
      expect(results[0].sourcePhase).toBe('streaming');
      expect(results[0].result.ok).toBe(false);
      expect(results[0].result.status).toBe('failed');
    } finally {
      scheduler.dispose();
    }
  });

  it('ignores a late streaming response after a final snapshot was scheduled', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('snap', undefined, undefined, 'streaming');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      expect(worker.messages).toHaveLength(1);
      const streaming = worker.messages[0];

      scheduler.schedule('snap final', undefined, undefined, 'final');
      expect(worker.messages).toHaveLength(1);
      expect(results).toHaveLength(0);

      worker.receive(phasedResponse(streaming, statusResult('snap', 'partial'), 'streaming'));
      expect(results).toHaveLength(0);
      expect(worker.messages).toHaveLength(2);
      expect(worker.messages[1].source).toBe('snap final');
      expect(worker.messages[1].sourcePhase).toBe('final');

      worker.receive(phasedResponse(fullRequest(worker.requests[1]), statusResult('snap final', 'valid'), 'final'));
      expect(results).toHaveLength(1);
      expect(results[0].source).toBe('snap final');
      expect(results[0].sourcePhase).toBe('final');
    } finally {
      scheduler.dispose();
    }
  });

  it('never builds a patch baseline from a streaming result', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('base', undefined, undefined, 'final');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      const first = fullRequest(worker.requests[0]);
      expect(first.sourcePhase).toBe('final');
      worker.receive(phasedResponse(first, okResult('base'), 'final'));

      scheduler.schedule('base plus', undefined, undefined, 'streaming');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      expect(worker.requests).toHaveLength(2);
      const streamed = fullRequest(worker.requests[1]);
      expect(streamed.sourcePhase).toBe('streaming');
      worker.receive(phasedResponse(streamed, statusResult('base plus', 'partial'), 'streaming'));

      scheduler.schedule('base plus done', undefined, undefined, 'final');
      expect(worker.requests).toHaveLength(3);
      const complete = fullRequest(worker.requests[2]);
      expect(complete.sourcePhase).toBe('final');
      expect(complete.source).toBe('base plus done');
      worker.receive(phasedResponse(complete, okResult('base plus done'), 'final'));
      expect(results.map((outcome) => outcome.source)).toEqual(['base', 'base plus', 'base plus done']);

      scheduler.schedule('base plus done!', undefined, undefined, 'final');
      expect(worker.requests).toHaveLength(4);
      const patched = patchRequest(worker.requests[3]);
      expect(patched.baseRevision).toBe(complete.revision);
      expect(applySourceEdit('base plus done', patched.edit)).toBe('base plus done!');
    } finally {
      scheduler.dispose();
    }
  });

  it('keeps the legacy wire and outcome shape for phase-less schedules', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('legacy source');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS - 1);
      expect(worker.messages).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(worker.messages).toHaveLength(1);
      const request = fullRequest(worker.requests[0]);
      expect('sourcePhase' in request).toBe(false);

      worker.receive({ id: request.id, ok: true, result: okResult('legacy source'), duration: 1 });
      expect(results).toHaveLength(1);
      expect('sourcePhase' in results[0]).toBe(false);
      expect(Object.hasOwn(results[0].result, 'status')).toBe(false);
    } finally {
      scheduler.dispose();
    }
  });

  it('rejects an unsupported explicit phase before dispatching', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('hello', undefined, undefined, 'streamingg' as unknown as LocalSourcePhase);
      expect(worker.messages).toHaveLength(0);
      expect(results).toHaveLength(1);
      expect('sourcePhase' in results[0]).toBe(false);
      expect(results[0].result.ok).toBe(false);
      expect(results[0].result.status).toBe('failed');
      expect(results[0].result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.source-phase',
      })]);
    } finally {
      scheduler.dispose();
    }
  });

  it('rejects an unsupported options phase before dispatching', () => {
    const { worker, results, scheduler } = setupStreamingScheduler();
    try {
      scheduler.schedule('hello', { sourcePhase: 'streamingg' } as unknown as LocalCompileOptions);
      expect(worker.messages).toHaveLength(0);
      expect(results).toHaveLength(1);
      expect(results[0].result.ok).toBe(false);
      expect(results[0].result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.source-phase',
      })]);
    } finally {
      scheduler.dispose();
    }
  });

  it('rejects an unsupported explicit phase in fallback mode without calling fallbackCompile', () => {
    const results: LocalCompileOutcome[] = [];
    const fallbackCompile = vi.fn((source: string): LocalCompileResult => okResult(source));
    const scheduler = new LocalCompileScheduler({
      createWorker: () => { throw new Error('no workers here'); },
      fallbackCompile,
      onResult: (outcome) => results.push(outcome),
    });
    try {
      scheduler.schedule('hello', undefined, undefined, 'streamingg' as unknown as LocalSourcePhase);
      expect(fallbackCompile).not.toHaveBeenCalled();
      expect(results).toHaveLength(1);
      expect(results[0].mode).toBe('fallback');
      expect(results[0].result.ok).toBe(false);
      expect(results[0].result.status).toBe('failed');
      expect(results[0].result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.source-phase',
      })]);
    } finally {
      scheduler.dispose();
    }
  });

  it('supports streaming and final snapshots in fallback mode', () => {
    const results: LocalCompileOutcome[] = [];
    const scheduler = new LocalCompileScheduler({
      createWorker: () => { throw new Error('no workers here'); },
      onResult: (outcome) => results.push(outcome),
    });
    try {
      scheduler.schedule('Fallback text', undefined, undefined, 'streaming');
      expect(results).toHaveLength(0);
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ mode: 'fallback', sourcePhase: 'streaming', result: { status: 'partial' } });

      scheduler.schedule('Fallback text', undefined, undefined, 'final');
      expect(results).toHaveLength(2);
      expect(results[1]).toMatchObject({ sourcePhase: 'final', result: { status: 'valid' } });

      scheduler.schedule('Fallback text');
      expect(results).toHaveLength(2);
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      expect(results).toHaveLength(3);
      expect('sourcePhase' in results[2]).toBe(false);
      expect(Object.hasOwn(results[2].result, 'status')).toBe(false);
    } finally {
      scheduler.dispose();
    }
  });

  it('passes the declared phase to a custom fallback compile', () => {
    const results: LocalCompileOutcome[] = [];
    const fallbackCompile = vi.fn((source: string): LocalCompileResult => okResult(source));
    const scheduler = new LocalCompileScheduler({
      createWorker: () => { throw new Error('no workers here'); },
      fallbackCompile,
      onResult: (outcome) => results.push(outcome),
    });
    try {
      scheduler.schedule('custom', undefined, undefined, 'streaming');
      vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
      expect(fallbackCompile).toHaveBeenCalledWith('custom', undefined, 'streaming');
      expect(results[0].sourcePhase).toBe('streaming');
    } finally {
      scheduler.dispose();
    }
  });
});

describe('startLocalCompileWorker source phases', () => {
  it('compiles a streaming snapshot to a partial result that echoes the phase', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({ id: 1, source: 'body **bold**', sourcePhase: 'streaming' }));
      expect(scope.messages).toHaveLength(1);
      const response = scope.messages[0];
      expect(response.ok).toBe(true);
      if (!response.ok) return;
      expect(response.sourcePhase).toBe('streaming');
      expect(response.result.status).toBe('partial');
      expect(Array.isArray(response.result.transientDiagnostics)).toBe(true);
      expect(response.incremental?.mode).toBe('streaming');
    } finally {
      control.dispose();
    }
  });

  it('rejects a patch request while the current state is a streaming snapshot', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({
        id: 1, source: 'stream', protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1, sourcePhase: 'streaming',
      }));
      expect(scope.responses[0].ok).toBe(true);

      scope.onmessage!(requestEvent({
        id: 2, protocol: LOCAL_RESULT_PATCH_PROTOCOL, baseRevision: 1, revision: 2,
        edit: { from: 0, to: 0, insert: 'x' }, targetLength: 'xstream'.length,
      }));
      const rejected = scope.responses[1];
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.retryFull).toBe(true);
        expect(rejected.code).toBe('phase-mismatch');
      }

      scope.onmessage!(requestEvent({
        id: 3, source: 'stream plus', protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 3, sourcePhase: 'final',
      }));
      const final = scope.messages.at(-1);
      expect(final?.ok).toBe(true);
      if (!final || !final.ok) return;
      expect(final.sourcePhase).toBe('final');
      expect(final.result.status).toBe('valid');

      scope.onmessage!(requestEvent({
        id: 4, protocol: LOCAL_RESULT_PATCH_PROTOCOL, baseRevision: 3, revision: 4,
        edit: { from: 0, to: 0, insert: '#' }, targetLength: '#stream plus'.length,
      }));
      const patched = scope.responses.at(-1);
      expect(patched?.ok).toBe(true);
      if (patched?.ok && 'patch' in patched) {
        expect(patched.sourcePhase).toBe('final');
        expect(patched.revision).toBe(4);
      }
    } finally {
      control.dispose();
    }
  });

  it('rejects an unsupported source phase without throwing or touching the session', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      expect(() => scope.onmessage!(requestEvent({ id: 1, source: 'phase', sourcePhase: 'later' }))).not.toThrow();
      expect(scope.messages).toHaveLength(0);
      const response = scope.responses[0];
      expect(response.ok).toBe(false);
      if (!response.ok) expect(response.message).toContain('source phase');

      scope.onmessage!(requestEvent({ id: 2, source: 'phase' }));
      const valid = scope.messages[0];
      expect(valid.ok).toBe(true);
      if (valid.ok) expect('sourcePhase' in valid).toBe(false);
    } finally {
      control.dispose();
    }
  });

  it('honors sourcePhase placed on compile options', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({
        id: 1, source: 'body **bold**', protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1,
        options: { sourcePhase: 'streaming' },
      }));
      const response = scope.messages[0];
      expect(response.ok).toBe(true);
      if (!response.ok) return;
      expect(response.sourcePhase).toBe('streaming');
      expect(response.result.status).toBe('partial');

      scope.onmessage!(requestEvent({
        id: 2, protocol: LOCAL_RESULT_PATCH_PROTOCOL, baseRevision: 1, revision: 2,
        edit: { from: 0, to: 0, insert: '#' }, targetLength: '#body **bold**'.length,
      }));
      const rejected = scope.responses.at(-1);
      expect(rejected?.ok).toBe(false);
      if (rejected && !rejected.ok) expect(rejected.code).toBe('phase-mismatch');
    } finally {
      control.dispose();
    }
  });

  it('rejects an unsupported phase on compile options without touching state', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({ id: 1, source: 'phase', options: { sourcePhase: 'later' } }));
      expect(scope.messages).toHaveLength(0);
      const response = scope.responses[0];
      expect(response.ok).toBe(false);
      if (!response.ok) expect(response.message).toContain('source phase');

      scope.onmessage!(requestEvent({ id: 2, source: 'phase' }));
      const valid = scope.messages[0];
      expect(valid.ok).toBe(true);
      if (valid.ok) expect('sourcePhase' in valid).toBe(false);
    } finally {
      control.dispose();
    }
  });
});

describe('scheduler and worker source phases end-to-end', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('streams with the requested phase and completes with a status-bearing final result', () => {
    const worker = new BridgedWorker();
    const results: LocalCompileOutcome[] = [];
    const scheduler = new LocalCompileScheduler({
      createWorker: () => worker,
      onResult: (outcome) => results.push(outcome),
      delay: 10,
    });
    try {
      const source = '# Title\n\nBody **text**';
      scheduler.schedule(source, undefined, undefined, 'streaming');
      vi.advanceTimersByTime(10);
      expect(results).toHaveLength(1);
      expect(results[0].sourcePhase).toBe('streaming');
      expect(results[0].result.ok).toBe(true);
      if (results[0].result.ok) {
        expect(results[0].result.status).toBe('partial');
        expect(Array.isArray(results[0].result.transientDiagnostics)).toBe(true);
      }

      scheduler.schedule(source, undefined, undefined, 'final');
      expect(results).toHaveLength(2);
      expect(results[1].sourcePhase).toBe('final');
      expect(results[1].result.ok && results[1].result.status).toBe('valid');

      scheduler.schedule(source);
      vi.advanceTimersByTime(10);
      expect(results).toHaveLength(3);
      expect('sourcePhase' in results[2]).toBe(false);
      expect(Object.hasOwn(results[2].result, 'status')).toBe(false);
    } finally {
      scheduler.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* React streaming rendering                                          */
/* ------------------------------------------------------------------ */

describe('LocalReactiveDocument streaming source phase', () => {
  const PARTIAL = [
    '<panel title="Plan">',
    '<slider bind="people" label="People" initial="2" min="1" max="10">',
    '',
    'Monthly cost: {{ people * 100 }}',
  ].join('\n');
  const COMPLETE = `${PARTIAL}\n</panel>`;

  it('renders an unclosed component snapshot as readable fallback', () => {
    const html = renderToStaticMarkup(<LocalReactiveDocument source={PARTIAL} sourcePhase="streaming" />);
    expect(html).toContain('data-local-fallback');
    expect(html).toContain('&lt;panel title=&quot;Plan&quot;&gt;');
    expect(html).toContain('Monthly cost:');
    expect(html).not.toContain('local-inactive');
    expect(html).not.toContain('syntax errors');
    expect(html).toContain('data-render-mode="static"');
    expect(html).not.toContain('role="slider"');
  });

  it('renders the completed document with normal control markup at final', () => {
    const html = renderToStaticMarkup(<LocalReactiveDocument source={COMPLETE} sourcePhase="final" />);
    expect(html).not.toContain('local-inactive');
    expect(html).not.toContain('data-local-fallback');
    expect(html).toContain('md-panel local-panel');
    expect(html).toContain('role="slider"');
    expect(html).toContain('local-interpolation">200');
  });

  it('keeps a final snapshot readable when the host asks for static output', () => {
    const html = renderToStaticMarkup(<LocalReactiveDocument source={COMPLETE} sourcePhase="final" mode="static" />);
    expect(html).toContain('local-static');
    expect(html).toContain('data-local-static-value="">2');
    expect(html).toContain('local-interpolation">200');
    expect(html).not.toContain('role="slider"');
  });

  it('renders repeated identical streaming snapshots and a final transition without errors', () => {
    const snapshot = <LocalReactiveDocument source={PARTIAL} sourcePhase="streaming" />;
    const first = renderToStaticMarkup(snapshot);
    expect(first).toBe(renderToStaticMarkup(snapshot));
    expect(first).toContain('data-local-fallback');

    const final = renderToStaticMarkup(<LocalReactiveDocument source={COMPLETE} sourcePhase="final" mode="static" />);
    expect(final).not.toContain('data-local-fallback');
    expect(final).not.toContain('local-inactive');
    expect(final).toContain('local-interpolation">200');
  });

  it('keeps source visible when compile limits prevent a streaming preview', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument source={PARTIAL} sourcePhase="streaming" compileOptions={{ limits: { maxSyntaxNodes: 0 } }} />,
    );
    expect(html).toContain('data-local-fallback');
    expect(html).not.toContain('role="alert"');
  });

  it.each(['streaming', 'final'] as const)('shows recoverable source literally in %s', (sourcePhase) => {
    const compileOptions = { strict: false };
    const quiz = '<select bind="choice" label="Pick">\n<option';
    for (const [source, expected] of [
      ['<!-- reactive-md: local-draft-4', '&lt;!-- reactive-md: local-draft-4'],
      [quiz, '&lt;option'],
      ['# Keep this\n\n{{ missing }}', '{{ missing }}'],
      ['# Keep this\n\n{{ 1 / 0 }}', '{{ 1 / 0 }}'],
      ['<alert tone="{{ \'xyz\' }}">Body</alert>', '&lt;alert tone='],
      ['<data-table label="Table" rows="{{ [1,1] }}" key="{{ item }}">\n<column label="Col" value="{{ item }}">\n</data-table>', '&lt;data-table'],
      ['<select bind="chosen" label="Choose" initial="yes">\n<option value="yes">{{ 1 / 0 }}</option>\n</select>', '&lt;select'],
      ['<plot>\n$$ y = 1 / 0 $$\n</plot>', '$$ y = 1 / 0 $$'],
    ]) {
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={source} sourcePhase={sourcePhase} compileOptions={compileOptions} />,
      );
      expect(html).toContain('data-local-fallback');
      expect(html).toContain(expected);
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain('Cannot compute');
      if (source.startsWith('# Keep this')) expect(html).toMatch(/<h1[^>]*>/);
    }
  });

  it.each(['streaming', 'final'] as const)('shows the fatal panel for a complete invalid version in %s', (sourcePhase) => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument source="<!-- reactive-md: local-draft-99 -->" sourcePhase={sourcePhase} compileOptions={{ strict: false }} />,
    );
    expect(html).toContain('local-inactive');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('data-local-fallback');
  });

  it('keeps omitted-phase output identical to an explicit final phase', () => {
    expect(renderToStaticMarkup(<LocalReactiveDocument source={COMPLETE} />))
      .toBe(renderToStaticMarkup(<LocalReactiveDocument source={COMPLETE} sourcePhase="final" />));
  });

  it('honors compileOptions.sourcePhase when the prop is omitted', () => {
    const html = renderToStaticMarkup(<LocalReactiveDocument source={PARTIAL} compileOptions={{ sourcePhase: 'streaming' }} />);
    expect(html).toContain('data-local-fallback');
    expect(html).toContain('data-render-mode="static"');
    expect(html).not.toContain('local-inactive');
  });

  it('lets the prop win over compileOptions.sourcePhase', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument source={COMPLETE} sourcePhase="final" compileOptions={{ sourcePhase: 'streaming' }} />,
    );
    expect(html).not.toContain('data-local-fallback');
    expect(html).toContain('role="slider"');
  });

  it('fails closed for an unsupported runtime sourcePhase prop', () => {
    const html = renderToStaticMarkup(
      <LocalReactiveDocument source={COMPLETE} sourcePhase={'streamingg' as unknown as LocalSourcePhase} />,
    );
    expect(html).toContain('local-inactive');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="slider"');
  });

  it('accepts a transient diagnostics callback without changing the rendered document', () => {
    const seen: unknown[] = [];
    const html = renderToStaticMarkup(
      <LocalReactiveDocument
        source={PARTIAL}
        sourcePhase="streaming"
        onTransientDiagnostics={(diagnostics) => seen.push(diagnostics)}
      />,
    );
    expect(seen).toEqual([]);
    expect(html).toContain('data-local-fallback');
    expect(html).not.toContain('local-inactive');
  });
});

/* ------------------------------------------------------------------ */
/* Observability, diagnostic reports & performance reports            */
/* ------------------------------------------------------------------ */

describe('local observability', () => {
  it('emits only public diagnostic severities in reports', () => {
    const diagnostic = compileLocal('{{ missing }}').diagnostics[0];
    const diagnostics = [
      { ...diagnostic, severity: 'error' },
      { ...diagnostic, severity: 'warning' },
    ] satisfies Diagnostic[];
    const unsupported = ['info', 'fatal'].map(severity => ({ ...diagnostic, severity })) as Diagnostic[];
    const report = createDiagnosticReport('source', { diagnostics: [...diagnostics, ...unsupported] });
    expect(report.diagnostics.map(item => item.severity)).toEqual(['error', 'warning']);
  });

  it('keeps source-derived messages and attributes out of reports by default', () => {
    const source = '{{ privateBinding }}';
    const original = compileLocal(source).diagnostics[0];
    const report = createDiagnosticReport(source, { diagnostics: [{
      ...original,
      message: 'privateBinding appears in this message',
      params: { name: 'privateBinding' },
      details: { budget: 'maxCssBytes', limit: 12, actual: 16, unit: 'bytes', owner: 'C:/Users/name/private.css' },
    }] });
    expect(JSON.stringify(report)).not.toContain('privateBinding');
    expect(JSON.stringify(report)).not.toContain('C:/Users/name');
    expect(report.document.sourceBytes).toBe(source.length);
    expect(report.package.syntax).toBe('local-draft-4');
    expect(report.diagnostics[0]).toMatchObject({
      phase: 'semantic', recoverable: false,
      details: { budget: 'maxCssBytes', limit: 12, actual: 16, unit: 'bytes' },
    });
  });

  it('reports syntax budget usage through the observer without changing the result', () => {
    const options = { limits: { maxSyntaxNodes: 1 } };
    const source = '# Heading\n\nSome text';
    const result = compileLocal(source, options);
    const events: LocalTraceEvent[] = [];
    const diagnostics: Diagnostic[] = [];
    expect(compileLocal(source, { ...options, observer: {
      onDiagnostic(diagnostic) {
        diagnostics.push({ ...diagnostic, range: { ...diagnostic.range } });
        diagnostic.range.start = 123;
        throw new Error('observer failure');
      },
      onTrace: event => events.push(event),
    } })).toEqual(result);
    expect(diagnostics[0]).toMatchObject({ phase: 'resource', details: { budget: 'maxSyntaxNodes', limit: 1, actual: 2, unit: 'nodes' } });
    expect(result.diagnostics[0].details).toMatchObject({ budget: 'maxSyntaxNodes', actual: 2 });
    expect(events.map(event => event.type)).toEqual(['compile-start', 'compile-end']);
    expect(events[0].traceId).toBe(events[1].traceId);
    expect(compileLocal('text', { observer: { onTrace: event => events.push(event) } }).ok).toBe(true);
    expect(events[2].traceId).not.toBe(events[0].traceId);
  });

  it('attributes superseded responses to the original request and times out the current one', () => {
    vi.useFakeTimers();
    const requests: LocalCompileWorkerRequest[] = [];
    const worker: LocalCompileWorker = {
      postMessage: request => requests.push(request),
      terminate: vi.fn(),
      onmessage: null, onerror: null, onmessageerror: null,
    };
    const events: LocalTraceEvent[] = [];
    const diagnostics: Diagnostic[] = [];
    const onResult = vi.fn();
    const scheduler = new LocalCompileScheduler({
      createWorker: () => worker, onResult, delay: 0, timeoutMs: 20,
      observer: { onTrace: event => events.push(event), onDiagnostic: diagnostic => diagnostics.push(diagnostic) },
    });
    try {
      scheduler.schedule('old', undefined, undefined, 'final');
      const old = requests[0];
      expect(old.requestId).toBe(old.id);
      scheduler.schedule('new', undefined, undefined, 'final');
      const savedHandler = worker.onmessage;
      savedHandler?.({ data: { id: old.id, traceId: old.traceId, sourceRevision: old.sourceRevision, ok: true, result: compileLocal('old'), duration: 1 } });
      expect(onResult).not.toHaveBeenCalled();
      expect(events.find(event => event.type === 'worker-stale-response')).toMatchObject({
        traceId: old.traceId, requestId: old.id, sourceRevision: old.sourceRevision,
      });
      const current = requests[1];
      vi.advanceTimersByTime(20);
      expect(onResult).toHaveBeenCalledOnce();
      expect(onResult.mock.calls[0][0]).toMatchObject({ source: 'new', mode: 'fallback' });
      expect(diagnostics.map(diagnostic => diagnostic.code)).toEqual(['local.worker.stale-response', 'local.worker.timeout']);
      expect(formatLocalDiagnostic(diagnostics[1], 'zh')).toContain('20');
      savedHandler?.({ data: { id: current.id, traceId: current.traceId, sourceRevision: current.sourceRevision, ok: true, result: compileLocal('new'), duration: 1 } });
      expect(events.filter(event => event.type === 'worker-stale-response')).toHaveLength(2);
      expect(diagnostics.map(diagnostic => diagnostic.code)).toEqual([
        'local.worker.stale-response', 'local.worker.timeout', 'local.worker.stale-response',
      ]);
    } finally {
      scheduler.dispose();
      vi.useRealTimers();
    }
  });

  it('reports oversized sources and bounds recent events without including source text', () => {
    const source = 'private source '.repeat(80_000);
    const events: LocalTraceEvent[] = Array.from({ length: 80 }, (_, index) => ({
      type: 'worker-request', traceId: `trace-${index}`, requestId: index, timestamp: index,
    }));
    const report = createDiagnosticReport(source, { events });
    expect(report.document.sourceBytes).toBe(source.length);
    expect(report.environment).toMatchObject({ runtime: 'node', node: process.versions.node, platform: process.platform });
    expect(report.events).toHaveLength(50);
    expect(report.events?.[0].traceId).toBe('trace-30');
    expect(JSON.stringify(report)).not.toContain('private source');
    expect(new TextEncoder().encode(JSON.stringify(report)).length).toBeLessThanOrEqual(64 * 1024);
  });

  it('stops result delivery when a diagnostic observer disposes the scheduler', () => {
    const worker: LocalCompileWorker = {
      postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null, onmessageerror: null,
    };
    const onResult = vi.fn();
    let request: LocalCompileWorkerRequest;
    worker.postMessage = message => { request = message; };
    const scheduler = new LocalCompileScheduler({
      createWorker: () => worker, onResult,
      observer: { onDiagnostic: () => scheduler.dispose() },
    });
    scheduler.schedule('{{ missing }}', undefined, undefined, 'final');
    const handler = worker.onmessage;
    handler?.({ data: { id: request!.id, ok: true, result: compileLocal('{{ missing }}'), duration: 1 } });
    expect(onResult).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('formats a worker compile failure with its bounded underlying reason in both locales', () => {
    const diagnostic = compileFailureDiagnostic(new Error('boom: the worker stack disappeared'));
    expect(diagnostic.code).toBe('local.worker.compile');
    expect(diagnostic.params?.detail).toBe('boom: the worker stack disappeared');

    const en = formatLocalDiagnostic(diagnostic, 'en');
    const zh = formatLocalDiagnostic(diagnostic, 'zh');
    expect(en).toContain('boom: the worker stack disappeared');
    expect(zh).toContain('boom: the worker stack disappeared');
    expect(en.length).toBeLessThanOrEqual(2_000);
    expect(zh.length).toBeLessThanOrEqual(2_000);
  });

  it('bounds a long worker failure reason and keeps it out of diagnostic reports', () => {
    const secret = `boom-${'private-token-'.repeat(400)}`;
    const diagnostic = compileFailureDiagnostic(new Error(secret));
    const detail = String(diagnostic.params?.detail ?? '');
    expect(detail.length).toBeLessThanOrEqual(160);
    expect(detail.startsWith('boom-private-token-')).toBe(true);

    const en = formatLocalDiagnostic(diagnostic, 'en');
    const zh = formatLocalDiagnostic(diagnostic, 'zh');
    expect(en.length).toBeLessThan(400);
    expect(zh.length).toBeLessThan(400);
    expect(en).toContain('boom-private-token-');
    expect(zh).toContain('boom-private-token-');

    const report = createDiagnosticReport('document', { diagnostics: [diagnostic] });
    expect(JSON.stringify(report)).not.toContain('private-token-');
    expect(report.diagnostics[0]).toMatchObject({
      code: 'local.worker.compile',
      messageKey: 'local.worker.compile.detail',
    });
  });

  it('keeps the generic template when the exception carries no text', () => {
    const diagnostic = compileFailureDiagnostic(new Error(''));
    expect(diagnostic.messageKey).toBe('local.worker.compile');
    expect(diagnostic.params).toBeUndefined();
    expect(formatLocalDiagnostic(diagnostic, 'en')).toBe('The background compiler could not complete this request.');
    expect(formatLocalDiagnostic(diagnostic, 'zh')).toBe('编译 Worker 无法完成此请求。');
  });

  it('keeps export cancellation events with bounded statuses in reports', () => {
    const base = { type: 'export-cancel' as const, traceId: 'trace-export-1', timestamp: 10, stage: 'download' };
    const report = createDiagnosticReport('document', {
      events: [
        { ...base, status: 'cancelled' },
        { ...base, status: 'printed' },
        { ...base, status: 'anything-else' },
        { ...base, type: 'export-unknown' as LocalTraceEvent['type'] },
      ],
    });
    expect(report.events?.map(event => event.status)).toEqual(['cancelled', 'printed', undefined]);
    expect(report.events?.every(event => event.type === 'export-cancel')).toBe(true);
  });

  it('keeps export resource failure codes in reports and still drops unknown codes and free text', () => {
    const invalid = readLocalExportResources([
      { id: 'remote.css', css: '.a { background: url(https://example.com/x.png); }' },
    ]).diagnostics;
    const conflict = readLocalExportResources([
      { id: 'same.css', css: '.a { color: red; }' },
      { id: 'same.css', css: '.a { color: blue; }' },
    ]).diagnostics;
    const unknownCode: Diagnostic = {
      code: 'local.extension.unknown-report-code',
      message: 'secret free code',
      severity: 'error',
      range: { start: 0, end: 0 },
      line: 1,
      column: 1,
    };
    const hostCode: Diagnostic = { ...unknownCode, code: 'host.free-text', message: 'secret free text' };
    const report = createDiagnosticReport('document', {
      diagnostics: [...invalid, ...conflict, unknownCode, hostCode],
    });
    expect(report.diagnostics.map(diagnostic => diagnostic.code)).toEqual([
      'local.extension.resource-invalid',
      'local.extension.resource-conflict',
    ]);
    expect(report.diagnostics.every(diagnostic => diagnostic.phase === 'export' && diagnostic.severity === 'error')).toBe(true);
    expect(JSON.stringify(report)).not.toContain('secret free');
  });

  it('reports a bounded worker startup failure once on the first fallback task', () => {
    const reason = `factory exploded: ${'private-startup-token-'.repeat(20)}`;
    const events: LocalTraceEvent[] = [];
    const results: LocalCompileOutcome[] = [];
    const scheduler = new LocalCompileScheduler({
      createWorker: () => { throw new Error(reason); },
      fallbackCompile: source => compileLocal(source),
      onResult: outcome => results.push(outcome),
      observer: { onTrace: event => events.push(event) },
    });
    try {
      scheduler.schedule('first', undefined, undefined, 'final');
      scheduler.schedule('second', undefined, undefined, 'final');
      expect(results.map(outcome => outcome.source)).toEqual(['first', 'second']);

      const startup = events.filter(event => event.type === 'worker-error');
      expect(startup).toHaveLength(1);
      const firstStart = events.find(event => event.type === 'compile-start')!;
      expect(startup[0]).toMatchObject({
        type: 'worker-error',
        code: 'local.worker.startup',
        status: 'failed',
        traceId: firstStart.traceId,
        sourceRevision: firstStart.sourceRevision,
      });
      const detail = startup[0].detail;
      expect(detail).toBeTypeOf('string');
      expect(detail!.length).toBeLessThanOrEqual(160);
      expect(detail!.startsWith('factory exploded: private-startup-token-')).toBe(true);

      const report = createDiagnosticReport('document', { events });
      expect(JSON.stringify(report)).not.toContain('private-startup-token-');
      const reported = report.events?.find(event => event.code === 'local.worker.startup');
      expect(reported).toMatchObject({ type: 'worker-error', status: 'failed', traceId: firstStart.traceId });
      expect(reported && Object.hasOwn(reported, 'detail')).toBe(false);
    } finally {
      scheduler.dispose();
    }
  });
});

describe('fixed export diagnostics in reports', () => {
  it('keeps preflight bundle and resource failures', () => {
    const config = createLocalConfig();
    const plan = createLocalExportPlan({
      document: compiled('plain text', config),
      config,
      target: 'offline',
      requiredResources: ['missing.css'],
    });
    expect(plan.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining([
      'local.extension.bundle-missing',
      'local.extension.resource-missing',
    ]));

    const report = createDiagnosticReport('plain text', { diagnostics: plan.diagnostics });
    expect(report.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining([
      'local.extension.bundle-missing',
      'local.extension.resource-missing',
    ]));
  });

  it('keeps package seal failures', () => {
    const config = createLocalConfig();
    const bundle = defineLocalStandaloneBundle('window.sdkReady = true;', config);
    const plan = createLocalExportPlan({
      document: compiled('plain text', config),
      config,
      target: 'offline',
      bundle: { ...bundle, script: 'window.sdkReady = false;' },
    });
    expect(plan.diagnostics.map(item => item.code)).toContain('local.extension.bundle-integrity');

    const report = createDiagnosticReport('plain text', { diagnostics: plan.diagnostics });
    expect(report.diagnostics.map(item => item.code)).toContain('local.extension.bundle-integrity');
  });

  it('keeps SSR failures without copying their free-text reason into the report', () => {
    const definition = defineLocalComponent({
      id: 'test/report-note',
      name: 'report-note',
      version: '1.0.0',
      protocol: 'reactive-md-component/v1',
      form: 'leaf',
      props: {},
      capabilities: { interactive: true, static: true, ssr: true, offline: false },
    });
    const config = createLocalConfig({ components: [definition] });
    const reactConfig = createReactConfig(config, {
      components: [defineReactComponent(definition, {
        render: () => <span>note</span>,
        renderStatic: () => { throw new Error('secret SSR free text'); },
      })],
    });
    const source = '<report-note>';
    const document = compiled(source, config);
    const runtime = createLocalRuntime(document);
    try {
      const rendered = renderLocalStaticDocument({ document, runtime, reactConfig });
      expect(rendered.ok).toBe(false);
      expect(rendered.diagnostics.map(item => item.code)).toContain('local.extension.ssr-render');

      const report = createDiagnosticReport(source, { diagnostics: rendered.diagnostics });
      expect(report.diagnostics.map(item => item.code)).toContain('local.extension.ssr-render');
      expect(JSON.stringify(report)).not.toContain('secret SSR free text');
    } finally {
      runtime.dispose();
    }
  });
});

describe('local performance report regressions', () => {
  const perfContext = { traceId: 'trace-perf', documentId: 'doc-perf', sourceRevision: 7, timestamp: 1 } as const;
  const zeroOutcomes = () => ({ succeeded: 0, failed: 0, cancelled: 0, budgetRejected: 0, successfulMs: 0 });

  it('counts one resolver call and attributes the wait to each subscribed revision', async () => {
    const events: LocalTraceEvent[] = [];
    const observer = { onTrace: (event: LocalTraceEvent) => events.push(event) };
    let resolve!: (value: string) => void;
    let calls = 0;
    const loader = new SharedComponentLoader(() => {
      calls++;
      return new Promise<string>(done => { resolve = done; });
    }, (definition: { name: string }) => definition.name, (_, value) => value);
    const definition = { name: 'test-card' };
    const a = { observer, traceId: 'trace-a', documentId: 'a', sourceRevision: 1 };
    const b = { observer, traceId: 'trace-b', documentId: 'b', sourceRevision: 2 };
    const removeA = loader.subscribe(definition, () => {}, a);
    const removeB = loader.subscribe(definition, () => {}, b);
    const ready = new Promise<void>(done => loader.subscribe(definition, done, b));
    await Promise.resolve();
    removeA();
    resolve('ready');
    await ready;
    removeB();
    expect(calls).toBe(1);
    const report = createLocalPerformanceReport(events);
    expect(report.components).toMatchObject([{ name: 'test-card', requests: 1, succeeded: 1, peakSubscribers: 3 }]);
    expect(report.revisions.find(item => item.documentId === 'a')?.componentLoads).toMatchObject({ cancelled: 1 });
    expect(report.revisions.find(item => item.documentId === 'b')?.componentLoads).toMatchObject({ succeeded: 1 });
  });

  it('records phase timings in a default Worker fallback and distinguishes worker pools', async () => {
    const events: LocalTraceEvent[] = [];
    const observer = { onTrace: (event: LocalTraceEvent) => events.push(event) };
    const newPool = () => createLocalCompilePool({ workers: 1, observer, createWorker: () => { throw new Error('unavailable'); } });
    const first = newPool();
    const second = newPool();
    try {
      await first.schedule({ documentId: 'a', revision: 1, source: 'First' });
      await second.schedule({ documentId: 'b', revision: 1, source: 'Second', sourcePhase: 'streaming' });
      const report = createLocalPerformanceReport(events);
      expect(report.revisions).toHaveLength(2);
      expect(report.revisions).toEqual(expect.arrayContaining(['a', 'b'].map(documentId => expect.objectContaining({
        documentId, parseMs: expect.any(Number), semanticMs: expect.any(Number),
      }))));
      expect(report.pools).toMatchObject(Array.from({ length: 2 }, () => ({ readyMs: expect.any(Number), status: 'degraded' })));
      expect(report.workers).toMatchObject(Array.from({ length: 2 }, () => ({ workerId: 1, spawnMs: expect.any(Number) })));
      const pools = new Set(events.map(event => event.workerPoolId));
      expect(pools.size).toBe(2);
      expect(pools.has(undefined)).toBe(false);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('loads a component without reading the observation clock when tracing is off', async () => {
    const loader = new SharedComponentLoader(() => 'ready', (definition: { name: string }) => definition.name, (_, value) => value);
    const readClock = vi.spyOn(performance, 'now');
    const definition = { name: 'test-card' };
    try {
      await new Promise<void>(resolve => loader.subscribe(definition, resolve));
      expect(loader.snapshot(definition)).toEqual({ status: 'ready', component: 'ready' });
      expect(readClock).not.toHaveBeenCalled();
    } finally {
      readClock.mockRestore();
    }
  });

  it('counts a timeout followed by a successful fallback as one success', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'worker-timeout', requestId: 7, status: 'timeout', durationMs: 4, workerId: 1 },
      { ...perfContext, type: 'worker-response', requestId: 7, status: 'ok', durationMs: 9, queueMs: 2, workerId: 2 },
    ]);
    expect(revisions).toHaveLength(1);
    expect(revisions[0].compile).toEqual({ succeeded: 1, failed: 0, cancelled: 0, budgetRejected: 0, successfulMs: 9 });
  });

  it('counts a timeout followed by a fallback compile-end as one success', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'worker-timeout', requestId: 12, status: 'timeout', durationMs: 4 },
      { ...perfContext, type: 'compile-end', requestId: 12, status: 'ok', durationMs: 8 },
    ]);
    expect(revisions[0].compile).toEqual({ ...zeroOutcomes(), succeeded: 1, successfulMs: 8 });
  });

  it('counts an abandoned requestId response as cancelled', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'worker-response', requestId: 8, status: 'abandoned', durationMs: 5 },
    ]);
    expect(revisions[0].compile).toEqual({ ...zeroOutcomes(), cancelled: 1 });
  });

  it('does not count a retry response that carries a requestId', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'worker-response', requestId: 9, status: 'retry', durationMs: 5 },
    ]);
    expect(revisions[0].compile).toEqual(zeroOutcomes());
  });

  it('keeps only the last non-retry outcome for a requestId', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'worker-timeout', requestId: 11, status: 'timeout', durationMs: 4 },
      { ...perfContext, type: 'worker-response', requestId: 11, status: 'ok', durationMs: 4, parseMs: 1 },
      { ...perfContext, type: 'worker-response', requestId: 11, status: 'retry', durationMs: 5 },
      { ...perfContext, type: 'worker-error', requestId: 11, status: 'failed', durationMs: 6 },
    ]);
    expect(revisions[0].compile).toEqual({ ...zeroOutcomes(), failed: 1 });
    expect(revisions[0].parseMs).toBeUndefined();
  });

  it('aggregates mount and mounted durations per revision', () => {
    const { revisions, eventCount } = createLocalPerformanceReport([
      { ...perfContext, type: 'render-mount', componentName: 'test-card', environment: 'production', durationMs: 3 },
      { ...perfContext, type: 'render-unmount', componentName: 'test-card', environment: 'production', mountedMs: 7, unmountMs: 2 },
    ]);
    expect(eventCount).toBe(2);
    expect(revisions[0]).toMatchObject({ mountMs: 3, mountedMs: 7, unmountMs: 2, productionMounts: 1, developmentMounts: 0 });
    expect(revisions[0].componentRender).toEqual({ mountMs: 3, mountedMs: 7, unmountMs: 2 });
  });

  it('still counts events without a requestId per event', () => {
    const { revisions } = createLocalPerformanceReport([
      { ...perfContext, type: 'compile-end', status: 'ok', durationMs: 4, parseMs: 1 },
      { ...perfContext, type: 'worker-response', status: 'budget-rejected', durationMs: 10 },
      { ...perfContext, type: 'worker-cancel', status: 'superseded' },
      { ...perfContext, type: 'worker-response', status: 'failed', durationMs: 3 },
      { ...perfContext, type: 'worker-timeout', status: 'timeout', durationMs: 1 },
    ]);
    expect(revisions[0].compile).toEqual({
      succeeded: 1, failed: 2, cancelled: 1, budgetRejected: 1, successfulMs: 4,
    });
    expect(revisions[0].parseMs).toBe(1);
  });
});
