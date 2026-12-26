import { useEffect, useLayoutEffect, type RefObject } from 'react';

type PopoverElement = HTMLElement & { showPopover?: () => void; hidePopover?: () => void };

/** Layout effect that stays silent during server rendering. */
export const useTooltipLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function isPopoverOpen(element: Element): boolean {
  try { return element.matches(':popover-open'); } catch { return false; }
}

/** Keeps a `popover="manual"` bubble in the top layer while `open`. */
export function useTooltipPopover(bubbleRef: RefObject<HTMLElement | null>, open: boolean): void {
  useTooltipLayoutEffect(() => {
    const bubble = bubbleRef.current as PopoverElement | null;
    if (!bubble?.showPopover) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (open) {
        if (!isPopoverOpen(bubble)) bubble.showPopover();
      } else if (isPopoverOpen(bubble)) {
        // Wait for fade-out before dropping back into a clipped ancestor.
        timer = setTimeout(() => { try { bubble.hidePopover?.(); } catch { /* detached */ } }, 200);
      }
    } catch { /* unsupported or detached */ }
    return () => { if (timer !== undefined) clearTimeout(timer); };
  }, [bubbleRef, open]);
}
