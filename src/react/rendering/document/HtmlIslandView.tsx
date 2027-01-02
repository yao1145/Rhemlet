import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MouseEvent } from 'react';
import type { LocalNode } from '../../../local/types';
import { localize, type LocalLocale } from '../../localization';
import { normalizeLanguage } from '../code/language-name';
import type { highlightCode } from '../code/highlight';

const NS_SENTINEL = '__RHM_NS__';
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const COPY_FEEDBACK_MS = 2_000;
const SAFE_LANGUAGE_CLASS = /^[a-z0-9][a-z0-9+#._-]*$/;

type CodeHighlighter = typeof highlightCode;
const observedHighlighters = new WeakMap<Element, CodeHighlighter>();
let sharedObserver: IntersectionObserver | null = null;
const idleQueue: HTMLElement[] = [];
let idleScheduled = false;

function highlightIslandCodeElement(block: HTMLElement, highlighter: CodeHighlighter): void {
  if (block.dataset.rhmHighlighted === '1') return;
  const codeEl = block.querySelector('pre.md-code > code');
  if (!codeEl) return;
  const requested = normalizeLanguage(block.dataset.rhmLang);
  const result = highlighter(codeEl.textContent ?? '', requested);
  block.dataset.rhmHighlighted = '1';
  if (!result.markup) return;
  codeEl.innerHTML = result.markup.__html;
  const classLang = requested ?? result.language;
  codeEl.className = classLang && SAFE_LANGUAGE_CLASS.test(classLang) ? `hljs language-${classLang}` : 'hljs';
}

function scheduleIdleFlush(): void {
  if (idleScheduled) return;
  idleScheduled = true;
  const flush = () => {
    idleScheduled = false;
    const deadline = performance.now() + 8;
    while (idleQueue.length && performance.now() < deadline) {
      const block = idleQueue.shift()!, highlighter = observedHighlighters.get(block);
      if (!highlighter || !block.isConnected) continue;
      highlightIslandCodeElement(block, highlighter);
      observedHighlighters.delete(block);
    }
    if (idleQueue.length) scheduleIdleFlush();
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(flush, { timeout: 250 });
  else setTimeout(flush, 16);
}

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  return sharedObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      sharedObserver?.unobserve(entry.target);
      idleQueue.push(entry.target as HTMLElement);
    }
    if (idleQueue.length) scheduleIdleFlush();
  }, { rootMargin: '400px 0px' });
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch { return false; }
}

export interface HtmlIslandViewProps {
  readonly node: LocalNode;
  readonly namespace: string;
  readonly deferred: boolean;
  readonly highlighter?: CodeHighlighter;
  readonly mode: 'interactive' | 'static';
  readonly locale: LocalLocale;
  readonly includeSourceLocations?: boolean;
}

export const HtmlIslandView = memo(function HtmlIslandView({
  node, namespace, deferred, highlighter, mode, locale, includeSourceLocations = false,
}: HtmlIslandViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const copyTimersRef = useRef(new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(true);
  const meta = node.islandMeta, hasNs = meta?.hasNamespaceTokens === true, hasCode = meta?.hasCodeBlocks === true;
  const headings = meta?.headings, rawHtml = node.value ?? '', isServer = typeof window === 'undefined';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of copyTimersRef.current.values()) clearTimeout(timer);
      copyTimersRef.current.clear();
    };
  }, []);

  const markup = useMemo(() => {
    let html = hasNs ? rawHtml.replaceAll(NS_SENTINEL, `${namespace}-`) : rawHtml;
    if (isServer && includeSourceLocations && headings?.length) {
      for (const h of headings) {
        html = html.replace(
          `id="${namespace}-${h.slug}">`,
          `id="${namespace}-${h.slug}" data-rhm-source-type="heading" data-rhm-source-node="${h.id}" data-rhm-source-start="${h.range.start}" data-rhm-source-end="${h.range.end}">`,
        );
      }
    }
    return { __html: html };
  }, [rawHtml, hasNs, namespace, isServer ? includeSourceLocations : false, isServer ? headings : undefined]);

  useIsomorphicLayoutEffect(() => {
    const root = ref.current;
    if (!root || !headings?.length) return;
    const byId = new Map(headings.map(h => [`${namespace}-${h.slug}`, h]));
    for (const el of root.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]')) {
      const heading = byId.get(el.id);
      if (!heading) continue;
      if (includeSourceLocations) {
        Object.assign(el.dataset, { rhmSourceType: 'heading', rhmSourceNode: heading.id, rhmSourceStart: String(heading.range.start), rhmSourceEnd: String(heading.range.end) });
      } else if (el.dataset.rhmSourceNode !== undefined) {
        for (const key of ['rhmSourceType', 'rhmSourceNode', 'rhmSourceStart', 'rhmSourceEnd'] as const) delete el.dataset[key];
      }
    }
  }, [includeSourceLocations, headings, namespace, markup]);

  useEffect(() => {
    const root = ref.current;
    if (!root || !hasCode || !highlighter) return;
    let cancelled = false, raf1 = 0, raf2 = 0, observed: HTMLElement[] = [];
    const observer = getSharedObserver();
    raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      raf2 = requestAnimationFrame(() => {
        if (cancelled || !root.isConnected) return;
        const blocks = root.querySelectorAll<HTMLElement>('[data-rhm-island-code="1"]');
        if (!blocks.length) return;
        if (!observer) { for (const block of blocks) highlightIslandCodeElement(block, highlighter); return; }
        observed = Array.from(blocks);
        for (const block of observed) {
          if (block.dataset.rhmHighlighted !== '1') { observedHighlighters.set(block, highlighter); observer.observe(block); }
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      for (const block of observed) { observer?.unobserve(block); observedHighlighters.delete(block); }
    };
  }, [hasCode, highlighter, markup]);

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const button = (event.target instanceof Element ? event.target : null)?.closest<HTMLButtonElement>('.md-code-block-copy');
    if (!button) return;
    const block = button.closest<HTMLElement>('.md-code-block');
    const feedback = block?.querySelector<HTMLElement>('.md-code-block-feedback');
    const feedbackText = feedback?.querySelector<HTMLElement>('.md-code-block-feedback-text');
    void copyText(block?.querySelector('pre.md-code > code')?.textContent ?? '').then((ok) => {
      if (!mountedRef.current || !button.isConnected) return;
      const set = (state: string, text: string) => {
        button.dataset.copyState = state;
        if (feedback) feedback.dataset.state = state;
        if (feedbackText) feedbackText.textContent = text;
      };
      const timers = copyTimersRef.current;
      const previous = timers.get(button);
      if (previous !== undefined) clearTimeout(previous);
      set(ok ? 'success' : 'error', ok ? localize(locale, 'Copied', '已复制') : localize(locale, 'Copy failed', '复制失败'));
      timers.set(button, setTimeout(() => {
        timers.delete(button);
        if (mountedRef.current && button.isConnected) set('idle', '');
      }, COPY_FEEDBACK_MS));
    });
  }, [locale]);

  return (
    <div
      ref={ref} className="rhm-html-island" data-rhm-html-island="" data-rhm-island-deferred={deferred ? '' : undefined}
      style={deferred && meta?.estimatedHeight ? { containIntrinsicBlockSize: `auto ${meta.estimatedHeight}px` } : undefined}
      onClick={hasCode && mode === 'interactive' ? handleClick : undefined}
      dangerouslySetInnerHTML={markup}
    />
  );
});
