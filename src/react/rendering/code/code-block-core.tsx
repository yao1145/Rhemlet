import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import { useLocalize } from '../../localization';
import { normalizeLanguage } from './language-name';
import type { CodeHighlight, CodeHighlighter } from './highlight';

const COPY_FEEDBACK_MS = 2_000;
const HIGHLIGHT_ROOT_MARGIN = '400px 0px';
const IDLE_TIMEOUT_MS = 1_500;
const IDLE_FRAME_BUDGET_MS = 4;
const FALLBACK_IDLE_DELAY_MS = 120;
// Highlight the first few uncached code blocks in a render burst synchronously
// so documents with a handful of code blocks (and above-the-fold blocks) avoid
// an extra React commit, while large bursts (e.g. 100+ blocks) defer off-screen.
const EAGER_BLOCKS_PER_BURST = 4;
const EAGER_CHARS_PER_BURST = 2_000;
const plainHighlight: CodeHighlight = {};

const subscribeNever = () => () => {};
const getClientSnapshot = () => false;
const getServerSnapshot = () => true;

let eagerBurstBlocks = 0;
let eagerBurstChars = 0;
let eagerBurstResetScheduled = false;

function claimEagerHighlight(length: number): boolean {
  if (eagerBurstBlocks >= EAGER_BLOCKS_PER_BURST || eagerBurstChars + length > EAGER_CHARS_PER_BURST) {
    return false;
  }
  eagerBurstBlocks += 1;
  eagerBurstChars += length;
  if (!eagerBurstResetScheduled) {
    eagerBurstResetScheduled = true;
    queueMicrotask(() => {
      eagerBurstBlocks = 0;
      eagerBurstChars = 0;
      eagerBurstResetScheduled = false;
    });
  }
  return true;
}

interface PendingHighlight {
  element: Element | null;
  prewarm?: () => void;
  activate: (fromIdle: boolean) => void;
}

type IdleHandle =
  | { kind: 'ric'; id: number }
  | { kind: 'timeout'; id: ReturnType<typeof setTimeout> };

const pendingElements = new Map<Element, PendingHighlight>();
const pendingQueue = new Set<PendingHighlight>();
let sharedObserver: IntersectionObserver | null = null;
let idleHandle: IdleHandle | null = null;

function cancelPending(entry: PendingHighlight): void {
  pendingQueue.delete(entry);
  if (entry.element !== null && pendingElements.get(entry.element) === entry) {
    pendingElements.delete(entry.element);
    sharedObserver?.unobserve(entry.element);
    if (pendingElements.size === 0 && sharedObserver !== null) {
      sharedObserver.disconnect();
      sharedObserver = null;
    }
  }
  if (pendingQueue.size === 0 && idleHandle !== null) {
    if (idleHandle.kind === 'ric' && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleHandle.id);
    } else if (idleHandle.kind === 'timeout') {
      clearTimeout(idleHandle.id);
    }
    idleHandle = null;
  }
}

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (sharedObserver === null) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pending = pendingElements.get(entry.target);
          if (!pending) continue;
          cancelPending(pending);
          pending.activate(false);
        }
      },
      { rootMargin: HIGHLIGHT_ROOT_MARGIN },
    );
  }
  return sharedObserver;
}

function ensureIdleScheduled(): void {
  if (idleHandle !== null || pendingQueue.size === 0) return;
  if (typeof requestIdleCallback === 'function') {
    idleHandle = {
      kind: 'ric',
      id: requestIdleCallback(flushIdleQueue, { timeout: IDLE_TIMEOUT_MS }),
    };
  } else {
    idleHandle = {
      kind: 'timeout',
      id: setTimeout(() => flushIdleQueue(), FALLBACK_IDLE_DELAY_MS),
    };
  }
}

function flushIdleQueue(deadline?: IdleDeadline): void {
  idleHandle = null;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const start = now();
  let processed = 0;
  while (pendingQueue.size > 0) {
    if (processed > 0) {
      const remaining = deadline
        ? deadline.timeRemaining()
        : IDLE_FRAME_BUDGET_MS - (now() - start);
      if (remaining < 1) break;
    }
    const next = pendingQueue.values().next().value;
    if (!next) break;
    cancelPending(next);
    next.prewarm?.();
    next.activate(true);
    processed += 1;
    // Without an IdleDeadline (setTimeout fallback), keep each tick small so
    // off-screen highlighting never forms a long task.
    if (!deadline && processed >= 2) break;
  }
  if (pendingQueue.size > 0) {
    ensureIdleScheduled();
  }
}

function registerDeferredHighlight(
  element: Element | null,
  prewarm: (() => void) | undefined,
  activate: (fromIdle: boolean) => void,
): () => void {
  const entry: PendingHighlight = { element, prewarm, activate };
  pendingQueue.add(entry);
  if (element !== null) {
    const previous = pendingElements.get(element);
    if (previous) cancelPending(previous);
    pendingElements.set(element, entry);
    getSharedObserver()?.observe(element);
  }
  ensureIdleScheduled();
  return () => {
    cancelPending(entry);
  };
}

/* ------------------------------------------------------------------ copy */

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || document.body === null) return false;

  const active = document.activeElement;
  const selection = typeof window === 'undefined' ? null : window.getSelection();
  const ranges: Range[] = [];
  if (selection !== null) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      ranges.push(selection.getRangeAt(index).cloneRange());
    }
  }

  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.tabIndex = -1;
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);

  let copied = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, area.value.length);
    copied = typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    area.remove();
    if (active !== null && typeof (active as HTMLElement).focus === 'function') {
      try {
        (active as HTMLElement).focus({ preventScroll: true });
      } catch {
        // Focus restoration is best effort; the copy result already stands.
      }
    }
    if (selection !== null) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
  return copied;
}

async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard
    && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return legacyCopy(text);
    }
  }
  return legacyCopy(text);
}

/* ------------------------------------------------------------- component */

type CopyFeedback = 'idle' | 'success' | 'error';

interface CopyFeedbackState {
  /** The source value the feedback belongs to. */
  value: string;
  state: CopyFeedback;
}

export interface CodeBlockViewProps {
  value: string;
  language?: string;
  mode: 'interactive' | 'static';
  /** Renderer-validated P0 HTML attributes, never raw source attributes. */
  htmlProps?: Record<string, string>;
}

const SAFE_LANGUAGE_CLASS = /^[a-z0-9][a-z0-9+#._-]*$/;

export function CodeBlockCore({ value, language, mode, htmlProps, highlighter }: CodeBlockViewProps & {
  highlighter?: CodeHighlighter;
}): ReactElement {
  const t = useLocalize();
  const requested = normalizeLanguage(language);
  const isServerOrHydrating = useSyncExternalStore(
    subscribeNever,
    getClientSnapshot,
    getServerSnapshot,
  );
  const canDefer = mode === 'interactive'
    && !isServerOrHydrating
    && typeof window !== 'undefined'
    && typeof IntersectionObserver !== 'undefined';

  const peek = highlighter?.peek;
  const cached = useMemo<CodeHighlight | undefined>(() => {
    if (!highlighter) return plainHighlight;
    return peek ? peek(value, requested) : undefined;
  }, [highlighter, peek, value, requested]);

  const [activated, setActivated] = useState<boolean>(() => (
    !canDefer || cached !== undefined || claimEagerHighlight(value.length)
  ));
  const shouldHighlight = !canDefer || activated || cached !== undefined;

  const highlight = useMemo<CodeHighlight>(() => {
    if (cached !== undefined) return cached;
    if (!highlighter || !shouldHighlight) return plainHighlight;
    return highlighter(value, requested);
  }, [cached, highlighter, shouldHighlight, value, requested]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [feedback, setFeedback] = useState<CopyFeedbackState>({ value, state: 'idle' });
  const valueRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    if (shouldHighlight || !highlighter) return;
    const prewarm = peek
      ? () => { highlighter(value, requested); }
      : undefined;
    return registerDeferredHighlight(containerRef.current, prewarm, (fromIdle) => {
      if (fromIdle) {
        startTransition(() => setActivated(true));
      } else {
        setActivated(true);
      }
    });
  }, [shouldHighlight, highlighter, peek, value, requested]);

  valueRef.current = value;
  // A stale success label never survives into a different source value, even
  // for the frame before the reset effect runs.
  const feedbackState: CopyFeedback = feedback.value === value ? feedback.state : 'idle';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // A new source value belongs to a new block state: drop any old feedback and
  // invalidate in-flight copies before they can report against the new value.
  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setFeedback(current => current.value === value ? current : { value, state: 'idle' });
  }, [value]);

  const copy = useCallback(async (): Promise<void> => {
    const expected = value;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const ok = await writeClipboard(expected);
    if (!mountedRef.current || valueRef.current !== expected) return;
    setFeedback({ value: expected, state: ok ? 'success' : 'error' });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!mountedRef.current) return;
      setFeedback((current) => (
        current.value === expected ? { value: expected, state: 'idle' } : current
      ));
    }, COPY_FEEDBACK_MS);
  }, [value]);

  const label = language !== undefined && language.trim() !== '' ? language.trim() : highlight.language ?? t('Text', '文本');
  const classLanguage = requested ?? highlight.language;
  const codeClass = [
    highlight.markup ? 'hljs' : '',
    classLanguage && SAFE_LANGUAGE_CLASS.test(classLanguage) ? `language-${classLanguage}` : '',
  ].filter((item) => item !== '').join(' ') || undefined;

  const feedbackText = feedbackState === 'success'
    ? t('Copied', '已复制')
    : feedbackState === 'error' ? t('Copy failed', '复制失败') : '';

  return (
    <div ref={containerRef} className="md-code-block" data-code-mode={mode}>
      <div className="md-code-block-toolbar">
        <span className="md-code-block-language">{label}</span>
        {mode === 'interactive' && (
          <>
            <span
              className="md-code-block-feedback"
              data-state={feedbackState}
              role="status"
              aria-live="polite"
            >
              <span key={feedbackState} className="md-code-block-feedback-text">
                {feedbackText}
              </span>
            </span>
            <button
              type="button"
              className="md-code-block-copy"
              data-rmd-appearance="custom"
              data-copy-state={feedbackState}
              aria-label={t('Copy code', '复制代码')}
              onClick={() => {
                void copy();
              }}
            >
              <span key={feedbackState} className="md-code-block-copy-icon" aria-hidden="true">
                {feedbackState === 'success' ? (
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                ) : feedbackState === 'error' ? (
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 8v5" />
                    <path d="M12 16.5h.01" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                    <rect x="9" y="9" width="11" height="11" rx="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                )}
              </span>
              {t('Copy', '复制')}
            </button>
          </>
        )}
      </div>
      <pre className="md-code" {...htmlProps}>
        {highlight.markup
          ? <code className={codeClass} dangerouslySetInnerHTML={highlight.markup} />
          : <code className={codeClass}>{value}</code>}
      </pre>
    </div>
  );
}
