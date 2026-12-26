import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useLocalize } from '../../localization';
import { normalizeLanguage } from './language-name';
import type { CodeHighlight, CodeHighlighter } from './highlight';

const COPY_FEEDBACK_MS = 2_000;
const HIGHLIGHT_ROOT_MARGIN = '400px 0px';
const IDLE_TIMEOUT_MS = 1_500;
const IDLE_FRAME_BUDGET_MS = 4;
const FALLBACK_IDLE_DELAY_MS = 120;
const EAGER_BLOCKS_PER_BURST = 4;
const EAGER_CHARS_PER_BURST = 2_000;
const SAFE_LANGUAGE_CLASS = /^[a-z0-9][a-z0-9+#._-]*$/;
const plainHighlight: CodeHighlight = {};

const subscribeNever = () => () => {};
const getClientSnapshot = () => false;
const getServerSnapshot = () => true;

let eagerBurstBlocks = 0;
let eagerBurstChars = 0;
let eagerBurstResetScheduled = false;

function claimEagerHighlight(length: number): boolean {
  if (eagerBurstBlocks >= EAGER_BLOCKS_PER_BURST || eagerBurstChars + length > EAGER_CHARS_PER_BURST) return false;
  eagerBurstBlocks += 1;
  eagerBurstChars += length;
  if (!eagerBurstResetScheduled) {
    eagerBurstResetScheduled = true;
    queueMicrotask(() => { eagerBurstBlocks = eagerBurstChars = 0; eagerBurstResetScheduled = false; });
  }
  return true;
}

interface PendingHighlight {
  element: Element | null;
  prewarm?: () => void;
  activate: (fromIdle: boolean) => void;
}
type IdleHandle = { kind: 'ric'; id: number } | { kind: 'timeout'; id: ReturnType<typeof setTimeout> };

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
    if (idleHandle.kind === 'ric' && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle.id);
    else if (idleHandle.kind === 'timeout') clearTimeout(idleHandle.id);
    idleHandle = null;
  }
}

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  sharedObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const pending = pendingElements.get(entry.target);
      if (pending) { cancelPending(pending); pending.activate(false); }
    }
  }, { rootMargin: HIGHLIGHT_ROOT_MARGIN });
  return sharedObserver;
}

function ensureIdleScheduled(): void {
  if (idleHandle !== null || pendingQueue.size === 0) return;
  idleHandle = typeof requestIdleCallback === 'function'
    ? { kind: 'ric', id: requestIdleCallback(flushIdleQueue, { timeout: IDLE_TIMEOUT_MS }) }
    : { kind: 'timeout', id: setTimeout(() => flushIdleQueue(), FALLBACK_IDLE_DELAY_MS) };
}

function flushIdleQueue(deadline?: IdleDeadline): void {
  idleHandle = null;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const start = now();
  let processed = 0;
  while (pendingQueue.size > 0) {
    if (processed > 0 && (deadline ? deadline.timeRemaining() : IDLE_FRAME_BUDGET_MS - (now() - start)) < 1) break;
    const next = pendingQueue.values().next().value;
    if (!next) break;
    cancelPending(next);
    next.prewarm?.();
    next.activate(true);
    if (!deadline && ++processed >= 2) break;
    if (deadline) processed += 1;
  }
  if (pendingQueue.size > 0) ensureIdleScheduled();
}

function registerDeferredHighlight(element: Element | null, prewarm: (() => void) | undefined, activate: (fromIdle: boolean) => void): () => void {
  const entry: PendingHighlight = { element, prewarm, activate };
  pendingQueue.add(entry);
  if (element !== null) {
    const previous = pendingElements.get(element);
    if (previous) cancelPending(previous);
    pendingElements.set(element, entry);
    getSharedObserver()?.observe(element);
  }
  ensureIdleScheduled();
  return () => cancelPending(entry);
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const active = document.activeElement;
  const selection = typeof window === 'undefined' ? null : window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.tabIndex = -1;
  Object.assign(area.style, { position: 'fixed', top: '-1000px', left: '-1000px', opacity: '0' });
  document.body.appendChild(area);
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, area.value.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    if (active && typeof (active as HTMLElement).focus === 'function') {
      try { (active as HTMLElement).focus({ preventScroll: true }); } catch { /* Best-effort restore. */ }
    }
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { return legacyCopy(text); }
  }
  return legacyCopy(text);
}

function clearTimer(ref: MutableRefObject<ReturnType<typeof setTimeout> | null>): void {
  if (ref.current !== null) { clearTimeout(ref.current); ref.current = null; }
}

type CopyFeedback = 'idle' | 'success' | 'error';

const COPY_ICONS: Record<CopyFeedback, ReactNode> = {
  success: <path d="M20 6 9 17l-5-5" />,
  error: <><circle cx="12" cy="12" r="9" /><path d="M12 8v5" /><path d="M12 16.5h.01" /></>,
  idle: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
};

export interface CodeBlockViewProps {
  value: string;
  language?: string;
  mode: 'interactive' | 'static';
  /** Renderer-validated P0 HTML attributes, never raw source attributes. */
  htmlProps?: Record<string, string>;
}

export function CodeBlockCore({ value, language, mode, htmlProps, highlighter }: CodeBlockViewProps & {
  highlighter?: CodeHighlighter;
}): ReactElement {
  const t = useLocalize();
  const requested = normalizeLanguage(language);
  const isServerOrHydrating = useSyncExternalStore(subscribeNever, getClientSnapshot, getServerSnapshot);
  const canDefer = mode === 'interactive' && !isServerOrHydrating && typeof window !== 'undefined' && typeof IntersectionObserver !== 'undefined';
  const peek = highlighter?.peek;
  const cached = useMemo<CodeHighlight | undefined>(
    () => !highlighter ? plainHighlight : (peek ? peek(value, requested) : undefined),
    [highlighter, peek, value, requested],
  );
  const [activated, setActivated] = useState<boolean>(() => !canDefer || cached !== undefined || claimEagerHighlight(value.length));
  const shouldHighlight = !canDefer || activated || cached !== undefined;
  const highlight = useMemo<CodeHighlight>(
    () => cached ?? (!highlighter || !shouldHighlight ? plainHighlight : highlighter(value, requested)),
    [cached, highlighter, shouldHighlight, value, requested],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [feedback, setFeedback] = useState<{ value: string; state: CopyFeedback }>({ value, state: 'idle' });
  const valueRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  valueRef.current = value;

  useEffect(() => {
    if (shouldHighlight || !highlighter) return;
    return registerDeferredHighlight(containerRef.current, peek ? () => { highlighter(value, requested); } : undefined, (fromIdle) => {
      if (fromIdle) startTransition(() => setActivated(true));
      else setActivated(true);
    });
  }, [shouldHighlight, highlighter, peek, value, requested]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; clearTimer(timerRef); };
  }, []);

  useEffect(() => {
    clearTimer(timerRef);
    setFeedback(current => current.value === value ? current : { value, state: 'idle' });
  }, [value]);

  const copy = useCallback(async (): Promise<void> => {
    const expected = value;
    clearTimer(timerRef);
    const ok = await writeClipboard(expected);
    if (!mountedRef.current || valueRef.current !== expected) return;
    setFeedback({ value: expected, state: ok ? 'success' : 'error' });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) setFeedback(current => current.value === expected ? { value: expected, state: 'idle' } : current);
    }, COPY_FEEDBACK_MS);
  }, [value]);

  const feedbackState: CopyFeedback = feedback.value === value ? feedback.state : 'idle';
  const label = language?.trim() || highlight.language || t('Text', '文本');
  const classLanguage = requested ?? highlight.language;
  const codeClass = [
    highlight.markup ? 'hljs' : '',
    classLanguage && SAFE_LANGUAGE_CLASS.test(classLanguage) ? `language-${classLanguage}` : '',
  ].filter(Boolean).join(' ') || undefined;
  const feedbackText = feedbackState === 'success' ? t('Copied', '已复制')
    : feedbackState === 'error' ? t('Copy failed', '复制失败') : '';

  return (
    <div ref={containerRef} className="md-code-block" data-code-mode={mode}>
      <div className="md-code-block-toolbar">
        <span className="md-code-block-language">{label}</span>
        {mode === 'interactive' && (
          <>
            <span className="md-code-block-feedback" data-state={feedbackState} role="status" aria-live="polite">
              <span key={feedbackState} className="md-code-block-feedback-text">{feedbackText}</span>
            </span>
            <button
              type="button" className="md-code-block-copy" data-rhm-appearance="custom"
              data-copy-state={feedbackState} aria-label={t('Copy code', '复制代码')} onClick={() => { void copy(); }}
            >
              <span key={feedbackState} className="md-code-block-copy-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                  {COPY_ICONS[feedbackState]}
                </svg>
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
