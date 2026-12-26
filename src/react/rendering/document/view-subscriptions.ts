import { collectSubtreeResetTokens, type NodeDependencies } from '../../../local/compilation/dependencies';
import { localRuntimeResetRevision } from '../../../local/runtime/runtime-core';
import type { LocalDocument, LocalRuntime, LocalSnapshot } from '../../../local/types';
import { sameControlRevision } from '../../../local/compilation/control-revision';
import { samePresentationRevision } from '../../../local/compilation/presentation-revision';

const emptyResetTokens: ReadonlyMap<string, number> = new Map();
type Listener = () => void;

/** Share one runtime subscription and index mounted block listeners by binding. */
export function createLocalBlockSubscriptions(runtime: LocalRuntime) {
  const all = new Set<Listener>(), wildcards = new Set<Listener>(), byBinding = new Map<string, Set<Listener>>();
  let unsubscribe: (() => void) | undefined;
  let previous: ReturnType<typeof position>;
  let resetProjection: { document: LocalDocument; revision: number; tokens: ReadonlyMap<string, number> } | undefined;

  const getSnapshot = (): LocalSnapshot | null => { try { return runtime.snapshot(); } catch { return null; } };
  const position = () => ({ snapshot: getSnapshot(), document: runtime.document, resetRevision: localRuntimeResetRevision(runtime) });

  function dispatch() {
    const next = position(), last = previous;
    previous = next;
    if (last.snapshot && next.snapshot && next.snapshot.state === last.snapshot.state && next.resetRevision === last.resetRevision
      && (sameControlRevision(last.document, next.document) || samePresentationRevision(last.document, next.document))) return;
    if (next.document !== last.document || next.resetRevision !== last.resetRevision || !next.snapshot || !last.snapshot) {
      for (const listener of [...all]) listener();
      return;
    }
    if (next.snapshot === last.snapshot) return;
    const changed = new Set(wildcards);
    for (const [key, listeners] of byBinding) {
      if (!Object.is(next.snapshot.state[key], last.snapshot.state[key])) for (const listener of listeners) changed.add(listener);
    }
    for (const listener of changed) listener();
  }

  function subscribe(dependencies: NodeDependencies, listener: Listener): () => void {
    if (!all.size) {
      previous = position();
      try { unsubscribe = runtime.subscribe(dispatch); } catch { return () => {}; }
    }
    all.add(listener);
    if (dependencies === null) wildcards.add(listener);
    else for (const key of dependencies) {
      let listeners = byBinding.get(key);
      if (!listeners) byBinding.set(key, listeners = new Set());
      listeners.add(listener);
    }
    return () => {
      if (!all.delete(listener)) return;
      if (dependencies === null) wildcards.delete(listener);
      else for (const key of dependencies) {
        const listeners = byBinding.get(key);
        if (listeners?.delete(listener) && !listeners.size) byBinding.delete(key);
      }
      if (!all.size) { unsubscribe?.(); unsubscribe = undefined; }
    };
  }

  function getResetTokens(): ReadonlyMap<string, number> {
    const revision = localRuntimeResetRevision(runtime);
    if (revision === 0) return emptyResetTokens;
    if (revision === undefined) return collectSubtreeResetTokens(runtime);
    if (resetProjection?.document !== runtime.document || resetProjection.revision !== revision) {
      resetProjection = { document: runtime.document, revision, tokens: collectSubtreeResetTokens(runtime) };
    }
    return resetProjection.tokens;
  }

  return { getSnapshot, getResetTokens, subscribe };
}

export type LocalBlockSubscriptions = ReturnType<typeof createLocalBlockSubscriptions>;
