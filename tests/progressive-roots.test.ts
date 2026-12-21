import { describe, expect, it, vi, afterEach } from 'vitest';
import { compileLocal } from '../src';
import type { LocalDocument } from '../src/local/types';

type EffectEntry = {
  deps?: unknown[];
  fn: () => void | (() => void);
  cleanup?: () => void;
};

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps?: unknown[]; value: unknown }>;
  effects: EffectEntry[];
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  transitionCalls: number;
  flushSyncCalls: number;
  pendingRerender: boolean;
}

const sameDeps = (a?: unknown[], b?: unknown[]) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

let activeHarness: HarnessState | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    startTransition(fn: () => void) {
      if (activeHarness) activeHarness.transitionCalls += 1;
      fn();
    },
    useSyncExternalStore(_sub: () => () => void, getClient: () => boolean) {
      return getClient();
    },
    useRef(initial: unknown) {
      const h = activeHarness!;
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx];
    },
    useState(initial: unknown) {
      const h = activeHarness!;
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      const set = (next: unknown) => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        if (!Object.is(h.states[idx], value)) {
          h.states[idx] = value;
          h.pendingRerender = true;
        }
      };
      return [h.states[idx], set];
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      const h = activeHarness!;
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = factory();
      h.memos[idx] = { deps, value };
      return value;
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness!;
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        h.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
      }
    },
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    flushSync(fn: () => void) {
      if (activeHarness) activeHarness.flushSyncCalls += 1;
      fn();
    },
  };
});

import { useProgressiveRoots } from '../src/react/rendering/document/use-progressive-roots';

function makeEnv(doc: LocalDocument, root: unknown) {
  return {
    runtime: {},
    dependencies: new Map(Object.entries(doc.dependencies ?? {})),
    rootRef: { current: root },
  } as unknown as Parameters<typeof useProgressiveRoots>[0];
}

function makeFakeWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  let nextFrame = 1;
  const frames = new Map<number, FrameRequestCallback>();
  let nextTimer = 1;
  const timers = new Map<number, () => void>();
  const observers: FakeObserver[] = [];

  class FakeObserver {
    observed: unknown[] = [];
    disconnected = false;
    constructor(public cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      observers.push(this);
    }
    observe(el: unknown) { this.observed.push(el); }
    disconnect() { this.disconnected = true; }
  }

  const fakeWin = {
    innerHeight: 1000,
    scrollY: 0,
    location: { hash: '' },
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as Event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    frames,
    timers,
    observers,
    runNextFrame() {
      const entry = frames.entries().next().value;
      if (!entry) return false;
      frames.delete(entry[0]);
      entry[1](16);
      return true;
    },
    runNextTimer() {
      const entry = timers.entries().next().value;
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1]();
      return true;
    },
    FakeObserver,
  };

  vi.stubGlobal('window', fakeWin);
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  vi.stubGlobal('setTimeout', (cb: () => void) => {
    const id = nextTimer++;
    timers.set(id, cb);
    return id;
  });
  vi.stubGlobal('clearTimeout', (id: number) => {
    timers.delete(id);
  });

  return fakeWin;
}

function makeFakeRoot() {
  const listeners = new Map<string, Set<EventListener>>();
  const gap = { nodeName: 'DIV' };
  return {
    gap,
    querySelectorAll: () => [gap],
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as Event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function compileSections(count: number): LocalDocument {
  const result = compileLocal(Array.from({ length: count }, (_, i) => `## Section ${i}`).join('\n\n'));
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.document;
}

function mountHook(doc: LocalDocument, root: ReturnType<typeof makeFakeRoot>) {
  const env = makeEnv(doc, root);
  const harness: HarnessState = {
    states: [], refs: [], memos: [], effects: [],
    stateCursor: 0, refCursor: 0, memoCursor: 0, effectCursor: 0,
    transitionCalls: 0, flushSyncCalls: 0, pendingRerender: false,
  };
  let lastResult: ReturnType<typeof useProgressiveRoots>;
  const renderOnce = () => {
    activeHarness = harness;
    harness.stateCursor = 0;
    harness.refCursor = 0;
    harness.memoCursor = 0;
    harness.effectCursor = 0;
    harness.pendingRerender = false;
    const prevCleanups = harness.effects.map(e => e.cleanup);
    const prevFns = harness.effects.map(e => e.fn);
    lastResult = useProgressiveRoots(env, doc, true);
    for (let i = 0; i < harness.effects.length; i++) {
      const eff = harness.effects[i];
      if (eff.fn !== prevFns[i]) {
        prevCleanups[i]?.();
        eff.cleanup = eff.fn() ?? undefined;
      }
    }
  };
  const renderSettled = () => {
    let guard = 0;
    do {
      renderOnce();
      if (++guard > 10) throw new Error('Too many rerenders');
    } while (harness.pendingRerender);
  };
  const unmount = () => {
    for (const eff of harness.effects) eff.cleanup?.();
  };
  renderSettled();
  return {
    harness,
    result: () => lastResult,
    rerender: renderSettled,
    unmount,
  };
}

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
});

describe('useProgressiveRoots scheduling', () => {
  it('observes deferred gaps immediately and transitions on the next animation frame without reading scrollY', () => {
    const win = makeFakeWindow();
    let scrollYRead = false;
    Object.defineProperty(win, 'scrollY', {
      get() { scrollYRead = true; return 0; },
    });
    const root = makeFakeRoot();
    const doc = compileSections(100);
    const mounted = mountHook(doc, root);

    // First render keeps deferred roots hidden, observes gaps asynchronously, and schedules one rAF.
    expect(scrollYRead).toBe(false);
    expect(mounted.result()).toBeTypeOf('function');
    expect(mounted.harness.transitionCalls).toBe(0);
    expect(win.observers).toHaveLength(1);
    expect(win.observers[0].observed).toEqual([root.gap]);
    expect(win.frames.size).toBe(1);
    expect(win.timers.size).toBe(0);

    // Next rAF starts the single completion transition directly without an extra setTimeout clamp.
    expect(win.runNextFrame()).toBe(true);
    mounted.rerender();
    expect(mounted.harness.transitionCalls).toBe(1);
    expect(mounted.result()).toBeUndefined();
    expect(win.timers.size).toBe(0);
  });

  it('completes large documents in one rAF transition without forcing layout on mount', () => {
    const win = makeFakeWindow();
    let scrollYRead = false;
    Object.defineProperty(win, 'scrollY', {
      get() { scrollYRead = true; return 0; },
    });
    const root = makeFakeRoot();
    const doc = compileSections(500);
    const mounted = mountHook(doc, root);

    expect(scrollYRead).toBe(false);
    expect(mounted.result()).toBeTypeOf('function');
    expect(mounted.result()!(450)).not.toBeUndefined();

    win.runNextFrame();
    mounted.rerender();
    expect(mounted.harness.transitionCalls).toBe(1);
    expect(mounted.result()).toBeUndefined();
  });

  it('completes immediately via finish() triggers and cancels pending frames and observers', () => {
    for (const trigger of ['rmd:reveal', 'beforeprint', 'hashchange', 'tab', 'io'] as const) {
      const win = makeFakeWindow();
      const root = makeFakeRoot();
      const doc = compileSections(300);
      const mounted = mountHook(doc, root);

      expect(mounted.result()).toBeTypeOf('function');
      if (trigger === 'io') {
        expect(win.observers[0].observed).toEqual([root.gap]);
        win.observers[0].cb([{ isIntersecting: true }]);
      } else if (trigger === 'rmd:reveal') {
        root.dispatch('rmd:reveal');
      } else if (trigger === 'tab') {
        root.dispatch('keydown', { key: 'Tab' });
      } else {
        win.dispatch(trigger);
      }
      mounted.rerender();

      expect(mounted.harness.flushSyncCalls).toBe(1);
      expect(mounted.result()).toBeUndefined();
      expect(win.frames.size).toBe(0);
      expect(win.observers[0].disconnected).toBe(true);
      expect(win.listenerCount('beforeprint')).toBe(0);
      expect(win.listenerCount('hashchange')).toBe(0);
      expect(root.listenerCount('rmd:reveal')).toBe(0);
    }
  });

  it('cleans up rAF, observer, and listeners on unmount', () => {
    const win = makeFakeWindow();
    const root = makeFakeRoot();
    const doc = compileSections(300);
    const mounted = mountHook(doc, root);

    expect(win.frames.size).toBe(1);
    mounted.unmount();
    expect(win.frames.size).toBe(0);
    expect(win.observers[0].disconnected).toBe(true);
    expect(win.listenerCount('beforeprint')).toBe(0);
  });
});
