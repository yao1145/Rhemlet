import { createLocalRuntime } from './runtime';
import { localDataEqual } from '../../contracts/data-equal';
import type { LocalDocument, LocalRuntime, LocalRuntimeOptions } from '../types';

export interface LocalRuntimePoolOptions {
  readonly idleDisposeMs?: number;
  readonly maxIdle?: number;
}
export interface LocalRuntimeLease {
  readonly runtime: LocalRuntime;
  release(): void;
}
export interface LocalRuntimePool {
  acquire(document: LocalDocument, options?: LocalRuntimeOptions): LocalRuntimeLease;
  dispose(): void;
}

interface Entry {
  runtime: LocalRuntime;
  options: LocalRuntimeOptions;
  leases: number;
  timer?: ReturnType<typeof setTimeout>;
}

const equalOptions = (a: LocalRuntimeOptions, b: LocalRuntimeOptions): boolean =>
  [...new Set([...Object.keys(a), ...Object.keys(b)] as (keyof LocalRuntimeOptions)[])].every(key => Object.is(a[key], b[key]));

export function createLocalRuntimePool({ idleDisposeMs = 0, maxIdle = 8 }: LocalRuntimePoolOptions = {}): LocalRuntimePool {
  if (!Number.isInteger(maxIdle) || maxIdle < 0 || !Number.isFinite(idleDisposeMs) || idleDisposeMs < 0 || idleDisposeMs > 2_147_483_647) {
    throw new RangeError('Invalid runtime pool capacity or idle delay.');
  }
  const entries = new Set<Entry>();
  const idle = new Set<Entry>();
  let disposed = false;

  const remove = (entry: Entry): void => {
    entries.delete(entry);
    idle.delete(entry);
    clearTimeout(entry.timer);
    entry.runtime.dispose();
  };

  return {
    acquire(document, options = {}) {
      if (disposed) throw new Error('The local runtime pool is disposed.');
      let entry = [...entries].find(c => c.runtime.document.source === document.source
        && equalOptions(c.options, options) && localDataEqual(c.runtime.document, document));
      if (!entry) entries.add(entry = { runtime: createLocalRuntime(document, options), options: { ...options }, leases: 0 });
      idle.delete(entry);
      clearTimeout(entry.timer);
      entry.leases++;
      let released = false;
      return {
        runtime: entry.runtime,
        release() {
          if (released || (released = true, --entry.leases)) return;
          if (disposed) { remove(entry); return; }
          idle.add(entry);
          entry.timer = setTimeout(() => remove(entry), idleDisposeMs);
          while (idle.size > maxIdle) remove(idle.values().next().value!);
        },
      };
    },
    dispose() {
      disposed = true;
      for (const entry of idle) remove(entry);
    },
  };
}
