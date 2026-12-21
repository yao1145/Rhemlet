import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MouseEvent } from 'react';
import type { LocalNode } from '../../../local/types';
import type { LocalLocale } from '../../localization';
import { localize } from '../../localization';
import { normalizeLanguage } from '../code/language-name';
import type { highlightCode } from '../code/highlight';

const NS_SENTINEL = '__RMD_NS__';
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const COPY_FEEDBACK_MS = 2_000;
const SAFE_LANGUAGE_CLASS = /^[a-z0-9][a-z0-9+#._-]*$/;

type CodeHighlighter = typeof highlightCode;

const observedHighlighters = new WeakMap<Element, { highlighter: CodeHighlighter }>();
let sharedObserver: IntersectionObserver | null = null;
const idleQueue: HTMLElement[] = [];
let idleScheduled = false;

function highlightIslandCodeElement(block: HTMLElement, highlighter: CodeHighlighter): void {
  if (block.dataset.rmdHighlighted === '1') return;
  const codeEl = block.querySelector('pre.md-code > code');
  if (!codeEl) return;
  const text = codeEl.textContent ?? '';
  const requested = normalizeLanguage(block.dataset.rmdLang);
  const result = highlighter(text, requested);
  block.dataset.rmdHighlighted = '1';
  if (!result.markup) return;
  codeEl.innerHTML = result.markup.__html;
  const classLang = requested ?? result.language;
  const cls = [
    'hljs',
    classLang && SAFE_LANGUAGE_CLASS.test(classLang) ? `language-${classLang}` : '',
  ].filter(Boolean).join(' ');
  if (cls) codeEl.className = cls;
}

function flushIdleQueue(): void {
  idleScheduled = false;
  const deadline = performance.now() + 8;
  while (idleQueue.length > 0 && performance.now() < deadline) {
    const block = idleQueue.shift()!;
    const entry = observedHighlighters.get(block);
    if (!entry || !block.isConnected) continue;
    highlightIslandCodeElement(block, entry.highlighter);
    observedHighlighters.delete(block);
  }
  if (idleQueue.length > 0) scheduleIdleFlush();
}

function scheduleIdleFlush(): void {
  if (idleScheduled) return;
  idleScheduled = true;
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(flushIdleQueue, { timeout: 250 });
  } else {
    setTimeout(flushIdleQueue, 16);
  }
}

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          sharedObserver?.unobserve(el);
          idleQueue.push(el);
        }
        if (idleQueue.length > 0) scheduleIdleFlush();
      },
      { rootMargin: '400px 0px' },
    );
  }
  return sharedObserver;
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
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
  node,
  namespace,
  deferred,
  highlighter,
  mode,
  locale,
  includeSourceLocations = false,
}: HtmlIslandViewProps) {
  const ref = useRef<HTMLDivElement>(null);
  const meta = node.islandMeta;
  const hasNs = meta?.hasNamespaceTokens === true;
  const hasCode = meta?.hasCodeBlocks === true;
  const headings = meta?.headings;
  const rawHtml = node.value ?? '';

  const markup = useMemo(() => {
    let html = hasNs ? rawHtml.replaceAll(NS_SENTINEL, `${namespace}-`) : rawHtml;
    // On the server (where layout effects do not run), embed heading source markers
    // directly when requested. In the browser, toggle them in place via useLayoutEffect
    // so changing `includeSourceLocations` (e.g. closing the mobile outline drawer)
    // never replaces DOM nodes or drops focus/highlight state.
    if (typeof window === 'undefined' && includeSourceLocations && headings && headings.length > 0) {
      for (const heading of headings) {
        const needle = `id="${namespace}-${heading.slug}">`;
        html = html.replace(
          needle,
          `id="${namespace}-${heading.slug}" data-rmd-source-type="heading" data-rmd-source-node="${heading.id}" data-rmd-source-start="${heading.range.start}" data-rmd-source-end="${heading.range.end}">`,
        );
      }
    }
    return { __html: html };
  }, [rawHtml, hasNs, namespace, typeof window === 'undefined' ? includeSourceLocations : false, typeof window === 'undefined' ? headings : undefined]);

  useIsomorphicLayoutEffect(() => {
    const root = ref.current;
    if (!root || !headings || headings.length === 0) return;
    const byId = new Map<string, typeof headings[number]>();
    for (const heading of headings) {
      byId.set(`${namespace}-${heading.slug}`, heading);
    }
    for (const el of root.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]')) {
      const heading = byId.get(el.id);
      if (!heading) continue;
      if (includeSourceLocations) {
        el.dataset.rmdSourceType = 'heading';
        el.dataset.rmdSourceNode = heading.id;
        el.dataset.rmdSourceStart = String(heading.range.start);
        el.dataset.rmdSourceEnd = String(heading.range.end);
      } else if (el.dataset.rmdSourceNode !== undefined) {
        delete el.dataset.rmdSourceType;
        delete el.dataset.rmdSourceNode;
        delete el.dataset.rmdSourceStart;
        delete el.dataset.rmdSourceEnd;
      }
    }
  }, [includeSourceLocations, headings, namespace, markup]);

  useEffect(() => {
    const root = ref.current;
    if (!root || !hasCode || !highlighter) return;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let observed: HTMLElement[] = [];
    const observer = getSharedObserver();

    // Defer code-block scanning & syntax highlighting until after the first
    // two paint frames so initial DOM-to-paint latency stays completely clean.
    raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      raf2 = requestAnimationFrame(() => {
        if (cancelled || !root.isConnected) return;
        const blocks = root.querySelectorAll<HTMLElement>('[data-rmd-island-code="1"]');
        if (!blocks.length) return;
        if (!observer) {
          for (const block of blocks) highlightIslandCodeElement(block, highlighter);
          return;
        }
        observed = Array.from(blocks);
        for (const block of observed) {
          if (block.dataset.rmdHighlighted === '1') continue;
          observedHighlighters.set(block, { highlighter });
          observer.observe(block);
        }
      });
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (observer) {
        for (const block of observed) {
          observer.unobserve(block);
          observedHighlighters.delete(block);
        }
      }
    };
  }, [hasCode, highlighter, markup]);

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>('.md-code-block-copy');
    if (!button) return;
    const block = button.closest<HTMLElement>('.md-code-block');
    const code = block?.querySelector('pre.md-code > code')?.textContent ?? '';
    const feedback = block?.querySelector<HTMLElement>('.md-code-block-feedback');
    const feedbackText = feedback?.querySelector<HTMLElement>('.md-code-block-feedback-text');
    void copyText(code).then((ok) => {
      const state = ok ? 'success' : 'error';
      button.dataset.copyState = state;
      if (feedback) feedback.dataset.state = state;
      if (feedbackText) {
        feedbackText.textContent = ok
          ? localize(locale, 'Copied', '已复制')
          : localize(locale, 'Copy failed', '复制失败');
      }
      setTimeout(() => {
        if (!button.isConnected) return;
        button.dataset.copyState = 'idle';
        if (feedback) feedback.dataset.state = 'idle';
        if (feedbackText) feedbackText.textContent = '';
      }, COPY_FEEDBACK_MS);
    });
  }, [locale]);

  const style = deferred && meta?.estimatedHeight
    ? { containIntrinsicBlockSize: `auto ${meta.estimatedHeight}px` }
    : undefined;

  return (
    <div
      ref={ref}
      className="rmd-html-island"
      data-rmd-html-island=""
      data-rmd-island-deferred={deferred ? '' : undefined}
      style={style}
      onClick={hasCode && mode === 'interactive' ? handleClick : undefined}
      dangerouslySetInnerHTML={markup}
    />
  );
});
