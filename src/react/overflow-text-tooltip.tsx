import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTooltipLayoutEffect, useTooltipPopover } from './tooltip-layer';

interface TruncatedText { anchor: Element; text: string }

function textOf(element: Element): string {
  const explicit = element.getAttribute('data-rmd-overflow-text');
  if (explicit !== null) return explicit.trim();
  // innerText ignores display:none descendants such as closed tooltip bubbles.
  if (typeof HTMLElement !== 'undefined' && element instanceof HTMLElement) return element.innerText.trim();
  return (element.textContent ?? '').trim();
}

function truncated(element: Element): boolean {
  if (element.hasAttribute('data-rmd-overflow-text')) return true;
  return getComputedStyle(element).textOverflow === 'ellipsis'
    && element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1;
}

function firstTruncated(elements: Iterable<Element>): TruncatedText | null {
  for (const element of elements) {
    if (!truncated(element)) continue;
    const text = textOf(element);
    if (text) return { anchor: element, text };
  }
  return null;
}

function findText(root: HTMLElement, target: EventTarget | null): TruncatedText | null {
  if (!(target instanceof Element) || !root.contains(target) || target.closest('.local-tooltip')) return null;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    for (const label of target.labels ?? []) {
      const hit = firstTruncated([label, ...label.querySelectorAll('*')]);
      if (hit) return hit;
    }
  }
  for (let element: Element | null = target; element && element !== root; element = element.parentElement) {
    const hit = firstTruncated([element]);
    if (hit) return hit;
    if (element.matches('button, label, [role="option"], [role="radio"], [tabindex]')) {
      const childHit = firstTruncated(element.querySelectorAll('*'));
      if (childHit) return childHit;
    }
  }
  return null;
}

/** One delegated tooltip per default document, shared by all clipped labels. */
export function OverflowTextTooltip({ rootRef, enabled }: {
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
}) {
  const id = `${useId()}-overflow-text`;
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<TruncatedText | null>(null);
  const [position, setPosition] = useState({ left: 8, top: 8, ready: false });
  useTooltipPopover(bubbleRef, enabled && tip !== null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !enabled) return;
    let active: TruncatedText | null = null;
    let pending: Element | null = null;
    let descriptionTarget: Element | null = null;
    let focusedTarget: Element | null = null;
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const titles = new Map<Element, string>();

    const hide = () => {
      clearTimeout(showTimer); clearTimeout(closeTimer);
      if (descriptionTarget) {
        const remaining = (descriptionTarget.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(token => token && token !== id);
        if (remaining.length) descriptionTarget.setAttribute('aria-describedby', remaining.join(' '));
        else descriptionTarget.removeAttribute('aria-describedby');
      }
      descriptionTarget = null;
      for (const [element, title] of titles) if (!element.hasAttribute('title')) element.setAttribute('title', title);
      titles.clear(); active = null; pending = null;
      if (!disposed) setTip(null);
    };
    const closeSoon = () => { clearTimeout(closeTimer); closeTimer = setTimeout(hide, 100); };
    const inspect = (target: EventTarget | null) => {
      if (target instanceof Node && bubbleRef.current?.contains(target)) { clearTimeout(closeTimer); return; }
      const found = findText(root, target);
      if (!found) { closeSoon(); return; }
      clearTimeout(closeTimer);
      if (active?.anchor === found.anchor || pending === found.anchor) return;
      hide(); pending = found.anchor;
      showTimer = setTimeout(() => {
        if (!root.contains(found.anchor) || !truncated(found.anchor)) return;
        active = { anchor: found.anchor, text: textOf(found.anchor) };
        pending = null;
        const label = found.anchor.closest('label');
        descriptionTarget = found.anchor.closest('button, input, [role="option"], [role="radio"], [tabindex]')
          ?? label?.control ?? found.anchor;
        const ids = (descriptionTarget.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
        descriptionTarget.setAttribute('aria-describedby', [...new Set([...ids, id])].join(' '));
        // Suppress native title tooltips while the styled bubble is active.
        for (let element: Element | null = found.anchor; element && element !== root; element = element.parentElement) {
          const title = element.getAttribute('title');
          if (title !== null) { titles.set(element, title); element.removeAttribute('title'); }
        }
        setPosition({ left: 8, top: 8, ready: false });
        setTip(active);
      }, 180);
    };
    const onOut = (event: MouseEvent | FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (active?.anchor.contains(next) || bubbleRef.current?.contains(next))) return;
      closeSoon();
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && bubbleRef.current?.contains(event.target)) return;
      if (pending) {
        const rect = pending.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth) return;
      }
      hide();
    };
    const observer = new MutationObserver(() => {
      if (active && (!root.contains(active.anchor) || active.anchor.getClientRects().length === 0 || textOf(active.anchor) !== active.text)) hide();
    });
    observer.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden'] });
    const listeners: [EventTarget, string, EventListener, boolean?][] = [
      [root, 'mouseover', event => { if (focusedTarget !== document.activeElement) inspect(event.target); }],
      [root, 'mousemove', event => {
        const mouse = event as MouseEvent;
        if (!focusedTarget || (!mouse.movementX && !mouse.movementY)) return;
        focusedTarget = null; inspect(mouse.target);
      }],
      [root, 'mouseout', event => { if (focusedTarget !== document.activeElement) onOut(event as MouseEvent); }],
      [root, 'focusin', event => { focusedTarget = event.target instanceof Element ? event.target : null; inspect(event.target); }],
      [root, 'focusout', event => { focusedTarget = null; onOut(event as FocusEvent); }],
      [window, 'keydown', event => { if ((event as KeyboardEvent).key === 'Escape') hide(); }, true],
      [root, 'scroll', onScroll, true],
      [window, 'resize', hide],
      [window, 'scroll', onScroll, true],
    ];
    for (const [target, type, handler, capture] of listeners) target.addEventListener(type, handler, capture);
    return () => {
      disposed = true; hide(); observer.disconnect();
      for (const [target, type, handler, capture] of listeners) target.removeEventListener(type, handler, capture);
    };
  }, [enabled, id, rootRef]);

  useTooltipLayoutEffect(() => {
    if (!tip || !bubbleRef.current) return;
    const anchor = tip.anchor.getBoundingClientRect();
    const bubble = bubbleRef.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - bubble.width - 8));
    const below = anchor.bottom + 8;
    const top = below + bubble.height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - bubble.height - 8);
    setPosition({ left, top, ready: true });
  }, [tip]);

  if (!enabled || !tip) return null;
  return (
    <div ref={bubbleRef} id={id} role="tooltip" popover="manual" className="rmd-overflow-tooltip" data-rmd-overflow-tooltip=""
      style={{ left: position.left, top: position.top, visibility: position.ready ? 'visible' : 'hidden' }}>
      {tip.text}
    </div>
  );
}
