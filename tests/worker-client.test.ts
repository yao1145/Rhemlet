import { describe, expect, it, vi } from 'vitest';
import { WorkerClientScheduler, type LocalCompileOutcome } from '../src/compiler/transport/worker-client-core';
import { LocalCompileScheduler, localCompileOptionsKey, localWorkerOptionsKey } from '../src/worker-client';
import { localCompileOptionsKey as sessionCompileKey } from '../src/compiler/session';
import { standardTransportKeys } from '../src/assemblies/standard-option-keys';
import { localCompileOptionsKey as rootCompileKey } from '../src/assemblies/default-options';
import { localWorkerOptionsKey as rootWorkerKey } from '../src/compiler/transport/worker-job';
import * as fallback from '../src/compiler/transport/worker-client-fallback';
import { FakeWorker, okResult } from './fixtures/compile-worker';

const noWorker = (): never => { throw new Error('Worker not available'); };
function gate() {
  let resolve!: (module: typeof fallback) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<typeof fallback>((r, j) => { resolve = r; reject = j; });
  return { load: vi.fn(() => promise), resolve, reject };
}

describe('Standard browser Worker client', () => {
  it('keeps the healthy worker independent of the main-thread fallback', () => {
    const worker = new FakeWorker(), backend = gate();
    const scheduler = new WorkerClientScheduler({ createWorker: () => worker, onResult: vi.fn() }, backend.load, standardTransportKeys);
    scheduler.schedule('hello', undefined, undefined, 'final');
    expect(backend.load).not.toHaveBeenCalled();
    expect(worker.requests[0]).toMatchObject({ source: 'hello', sourcePhase: 'final' });
    scheduler.dispose();
  });

  it('retains only the latest job during a delayed fallback import and reports author analysis', async () => {
    const backend = gate(), outcomes: LocalCompileOutcome[] = [], pending: boolean[] = [];
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, includeAuthorAnalysis: true,
      onResult: result => outcomes.push(result), onPendingChange: state => pending.push(state) }, backend.load, standardTransportKeys);
    scheduler.schedule('obsolete', undefined, undefined, 'final');
    scheduler.schedule('latest', undefined, undefined, 'final');
    expect(outcomes).toEqual([]);
    expect(backend.load).toHaveBeenCalledTimes(1);
    backend.resolve(fallback);
    await Promise.resolve();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ source: 'latest', mode: 'fallback', result: { ok: true }, analysis: expect.any(Object) });
    expect(pending).toEqual([true, false]);
    scheduler.dispose();
  });

  it('replays the newest request once when a previously healthy worker crashes', async () => {
    const backend = gate(), worker = new FakeWorker(), outcomes: LocalCompileOutcome[] = [];
    const scheduler = new WorkerClientScheduler({ createWorker: () => worker, onResult: result => outcomes.push(result) }, backend.load, standardTransportKeys);
    scheduler.schedule('in flight', undefined, undefined, 'final');
    worker.fail('worker crashed');
    scheduler.schedule('replacement', undefined, undefined, 'final');
    expect(backend.load).toHaveBeenCalledTimes(1);
    backend.resolve(fallback); await Promise.resolve();
    expect(outcomes.map(x => [x.source, x.mode, x.result.ok])).toEqual([['replacement', 'fallback', true]]);
    scheduler.dispose();
  });

  it.each(['cancel', 'dispose'] as const)('does not publish a stale result after %s during a download', async (method) => {
    const backend = gate(), onResult = vi.fn();
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, onResult }, backend.load, standardTransportKeys);
    scheduler.schedule('old', undefined, undefined, 'final');
    scheduler[method]();
    backend.resolve(fallback);
    await Promise.resolve();
    expect(onResult).not.toHaveBeenCalled();
    if (method === 'cancel') {
      scheduler.schedule('new', undefined, undefined, 'final');
      expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'new', result: expect.objectContaining({ ok: true }) }));
    }
    scheduler.dispose();
  });

  it('reports failure and may retry the backend on a subsequent job', async () => {
    const first = gate(), next = gate(), outcomes: LocalCompileOutcome[] = [];
    const loader = vi.fn().mockImplementationOnce(first.load).mockImplementationOnce(next.load);
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, onResult: result => outcomes.push(result) }, loader, standardTransportKeys);
    scheduler.schedule('first', undefined, undefined, 'final');
    first.reject(new Error('chunk unavailable')); await Promise.resolve();
    expect(outcomes[0]).toMatchObject({ source: 'first', mode: 'fallback', result: { ok: false } });
    scheduler.schedule('second', undefined, undefined, 'final');
    next.resolve(fallback); await Promise.resolve();
    expect(outcomes[1]).toMatchObject({ source: 'second', result: { ok: true } });
    scheduler.dispose();
  });

  it('delivers a custom synchronous fallback without importing any built-in backend', () => {
    const backend = gate(), onResult = vi.fn();
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, fallbackCompile: src => okResult(src), onResult }, backend.load, standardTransportKeys);
    scheduler.schedule('local', undefined, undefined, 'final');
    expect(onResult).toHaveBeenCalledOnce();
    expect(backend.load).not.toHaveBeenCalled();
    scheduler.dispose();
  });

  it('exposes a real dynamic no-Worker fallback and bit-identical option keys', async () => {
    const outcome = new Promise<LocalCompileOutcome>((resolve) => {
      const scheduler = new LocalCompileScheduler({ createWorker: noWorker, onResult: result => { resolve(result); scheduler.dispose(); } });
      scheduler.schedule('hello', undefined, undefined, 'final');
    });
    expect(await outcome).toMatchObject({ mode: 'fallback', result: { ok: true, document: { source: 'hello' } } });
    for (const opts of [undefined, { strict: false }, { limits: { maxRawBodyChars: 128 } }]) {
      expect(localCompileOptionsKey(opts)).toBe(rootCompileKey(opts));
      expect(sessionCompileKey(opts)).toBe(rootCompileKey(opts));
      expect(localWorkerOptionsKey(opts)).toBe(rootWorkerKey(opts));
    }
  });
});
