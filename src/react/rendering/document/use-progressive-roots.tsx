import { startTransition, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { LocalDocument } from '../../../local/types';
import type { RenderEnv } from './view-render-context';
import { indexProgressiveRoots, PAGE } from './progressive-index';

const PLACEHOLDER_ROW_PX = 64;
const subscribe = () => () => {};
const client = () => typeof window !== 'undefined' && typeof requestAnimationFrame === 'function';
const server = () => false;

/** Progressively mount off-screen roots on large interactive client documents. */
export function useProgressiveRoots(env: RenderEnv, doc: LocalDocument, enabled: boolean) {
  const browser = useSyncExternalStore(subscribe, client, server);
  const mounted = useRef({ browser, runtime: env.runtime, doc });
  const [completed, setCompleted] = useState<LocalDocument | null>(null);
  const totalBlocks = useMemo(
    () => doc.nodes.reduce((sum, n) => sum + (n.type === 'htmlIsland' ? (n.islandMeta?.blockCount ?? 1) : 1), 0),
    [doc.nodes],
  );
  const eligible = completed !== doc && enabled && browser && mounted.current.browser && totalBlocks > PAGE * 3
    && !window.location.hash && (mounted.current.runtime !== env.runtime || mounted.current.doc === doc);
  const plan = useMemo(() => eligible ? indexProgressiveRoots(doc, env.dependencies, window.innerHeight) : null, [eligible, doc, env.dependencies]);
  const ready = plan?.first, rootRef = env.rootRef;

  useLayoutEffect(() => {
    const previous = mounted.current;
    if (previous.doc === doc && previous.runtime === env.runtime) return;
    mounted.current = { browser: previous.runtime !== env.runtime && browser, runtime: env.runtime, doc };
    setCompleted(null);
  }, [doc, env.runtime, browser]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!plan?.first || !root) return;
    let active = true, frame = 0;
    const finish = () => { if (!active) return; active = false; cancelAnimationFrame(frame); observer?.disconnect(); flushSync(() => setCompleted(doc)); };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) finish(); });
    for (const gap of root.querySelectorAll(':scope > [data-rmd-deferred]')) observer?.observe(gap);
    frame = requestAnimationFrame(() => { if (active) startTransition(() => setCompleted(doc)); });
    const listeners: [EventTarget, string, EventListener, boolean?][] = [
      [window, 'beforeprint', finish], [window, 'hashchange', finish], [root, 'rmd:reveal', finish],
      [root, 'click', (e) => { if (e.target instanceof Element && e.target.closest('a[href^="#"]')) finish(); }, true],
      [root, 'keydown', (e) => { if ((e as KeyboardEvent).key === 'Tab') finish(); }, true],
    ];
    for (const [target, type, fn, capture] of listeners) target.addEventListener(type, fn, capture);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      for (const [target, type, fn, capture] of listeners) target.removeEventListener(type, fn, capture);
    };
  }, [plan, rootRef, doc]);

  if (!ready) return undefined;
  return (index: number): ReactNode | undefined => {
    if (ready.has(index)) return undefined;
    if (index % PAGE && !ready.has(index - 1)) return null;
    let end = index + 1;
    while (end < doc.nodes.length && end % PAGE && !ready.has(end)) end++;
    return <div key={`deferred:${index}`} aria-hidden="true" data-rmd-deferred={index - (index % PAGE)}
      style={{ height: (end - index) * PLACEHOLDER_ROW_PX, overflowAnchor: 'none' }} />;
  };
}
