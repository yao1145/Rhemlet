import { useEffect, useRef, type RefObject } from 'react';

export type LocalSwipeDirection = 'left' | 'right' | 'up' | 'down';
export type LocalSwipeAxis = 'horizontal' | 'vertical' | 'both';

export interface LocalSwipeOptions {
  readonly threshold?: number;
  readonly axis?: LocalSwipeAxis;
  readonly preventScroll?: boolean;
  readonly disabled?: boolean;
  readonly pointerTypes?: readonly ('mouse' | 'pen' | 'touch')[];
}

export interface LocalSwipeHandlers {
  onSwipe(direction: LocalSwipeDirection, event: PointerEvent): void;
}

/** Pure direction classifier. Returns null until movement exceeds `threshold`. */
export function classifySwipe(
  deltaX: number, deltaY: number, axis: LocalSwipeAxis = 'both', threshold = 24,
): LocalSwipeDirection | null {
  const horizontal = Math.abs(deltaX);
  const vertical = Math.abs(deltaY);
  if (Math.max(horizontal, vertical) < threshold) return null;
  if (horizontal >= vertical) return axis === 'vertical' ? null : deltaX < 0 ? 'left' : 'right';
  return axis === 'horizontal' ? null : deltaY < 0 ? 'up' : 'down';
}

/** Pointer/touch swipe recognition for one element. */
export function useSwipe(
  ref: RefObject<HTMLElement | null>, handlers: LocalSwipeHandlers, options?: LocalSwipeOptions,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const threshold = Math.max(1, options?.threshold ?? 24);
  const axis = options?.axis ?? 'both';
  const preventScroll = options?.preventScroll ?? false;
  const disabled = options?.disabled ?? false;
  const pointerTypeKey = options?.pointerTypes?.join(',') ?? '';

  useEffect(() => {
    const element = ref.current;
    if (element === null || disabled) return;
    const acceptedTypes = pointerTypeKey ? pointerTypeKey.split(',') : undefined;
    const previousTouchAction = element.style.touchAction;
    if (preventScroll) element.style.touchAction = 'none';

    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let fired = false;

    const onPointerDown = (event: PointerEvent): void => {
      if (!event.isPrimary || (acceptedTypes && !acceptedTypes.includes(event.pointerType))) return;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      fired = false;
      try { element.setPointerCapture(event.pointerId); } catch { /* Not supported everywhere. */ }
    };
    const onPointerMove = (event: PointerEvent): void => {
      if (pointerId !== event.pointerId || fired) return;
      const deltaX = event.clientX - startX;
      const deltaY = event.clientY - startY;
      const horizontal = Math.abs(deltaX);
      const vertical = Math.abs(deltaY);
      if (Math.max(horizontal, vertical) < threshold) return;
      // Consume wrong-axis gestures so a later perpendicular move cannot trigger a swipe.
      if ((axis === 'horizontal' && vertical > horizontal) || (axis === 'vertical' && horizontal > vertical)) {
        fired = true;
        return;
      }
      const direction = classifySwipe(deltaX, deltaY, axis, threshold);
      if (direction === null) return;
      fired = true;
      if (preventScroll) event.preventDefault();
      handlersRef.current.onSwipe(direction, event);
    };
    const finish = (event: PointerEvent): void => {
      if (pointerId !== event.pointerId) return;
      pointerId = null;
      fired = false;
      try { if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
    };
    const listeners: [string, (event: PointerEvent) => void, AddEventListenerOptions?][] = [
      ['pointerdown', onPointerDown],
      ['pointermove', onPointerMove, { passive: false }],
      ['pointerup', finish],
      ['pointercancel', finish],
    ];
    for (const [type, handler, opts] of listeners) element.addEventListener(type, handler as EventListener, opts);
    return () => {
      for (const [type, handler] of listeners) element.removeEventListener(type, handler as EventListener);
      element.style.touchAction = previousTouchAction;
    };
  }, [ref, threshold, axis, preventScroll, disabled, pointerTypeKey]);
}
