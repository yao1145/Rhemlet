import { useEffect, useState, type RefObject } from 'react';
import type { LocalColorScheme } from '../../../themes/document-theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';
type ResolvedColorScheme = 'light' | 'dark';

const explicitScheme = (value: string | null | undefined): ResolvedColorScheme | null =>
  value === 'light' || value === 'dark' ? value : null;

function hostColorScheme(root: HTMLElement): ResolvedColorScheme | null {
  const own = explicitScheme(root.getAttribute('data-theme'));
  if (own) return own;
  for (let el = root.parentElement; el; el = el.parentElement) {
    const scheme = explicitScheme(el.getAttribute('data-color-scheme')) ?? explicitScheme(el.getAttribute('data-theme'));
    if (scheme) return scheme;
  }
  return null;
}

function systemColorScheme(): ResolvedColorScheme | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try { return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'; } catch { return null; }
}

function toggleMediaListener(query: MediaQueryList, listener: () => void, add: boolean): void {
  const modern = add ? 'addEventListener' : 'removeEventListener';
  const legacy = add ? 'addListener' : 'removeListener';
  if (typeof query[modern] === 'function') query[modern]('change', listener);
  else if (typeof query[legacy] === 'function') query[legacy](listener);
}

/** Resolve the effective color scheme, starting light for SSR/hydration when `auto`. */
export function useResolvedColorScheme(rootRef: RefObject<HTMLElement | null>, requested: LocalColorScheme): ResolvedColorScheme {
  const explicit = explicitScheme(requested);
  const [resolved, setResolved] = useState<ResolvedColorScheme>('light');

  useEffect(() => {
    if (explicit) { setResolved(explicit); return; }
    const root = rootRef.current;
    if (!root || typeof window === 'undefined') { setResolved('light'); return; }
    const update = () => setResolved(hostColorScheme(root) ?? systemColorScheme() ?? 'light');
    update();

    let observers: MutationObserver[] = [];
    if (typeof MutationObserver === 'function') {
      try {
        const watch = (target: Element, attributeFilter: string[]) => {
          const observer = new MutationObserver(update);
          observer.observe(target, { attributes: true, attributeFilter });
          observers.push(observer);
        };
        watch(root, ['data-theme']);
        for (let el = root.parentElement; el; el = el.parentElement) watch(el, ['data-color-scheme', 'data-theme']);
      } catch {
        for (const o of observers) o.disconnect();
        observers = [];
      }
    }

    let query: MediaQueryList | null = null;
    if (typeof window.matchMedia === 'function') {
      try { query = window.matchMedia(DARK_QUERY); toggleMediaListener(query, update, true); } catch { query = null; }
    }
    return () => {
      for (const o of observers) o.disconnect();
      if (query) toggleMediaListener(query, update, false);
    };
  }, [explicit, rootRef]);

  return explicit ?? resolved;
}
