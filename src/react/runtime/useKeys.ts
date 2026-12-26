import { useEffect, useRef, type RefObject } from 'react';

export interface LocalKeyOptions {
  readonly disabled?: boolean;
  readonly ignoreEditable?: boolean;
  readonly preventDefault?: boolean | 'handled';
  readonly repeat?: boolean;
}

export type LocalKeyBindings = Readonly<Record<string, (event: KeyboardEvent) => void>>;

const EDITABLE_SELECTOR = 'input,textarea,select,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';

export const isEditableTarget = (target: EventTarget | null): boolean =>
  typeof Element !== 'undefined' && target instanceof Element && target.closest(EDITABLE_SELECTOR) !== null;

/** Focus-scoped keyboard handling for one element. */
export function useKeys(
  ref: RefObject<HTMLElement | null>, bindings: LocalKeyBindings, options?: LocalKeyOptions,
): void {
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const { disabled = false, ignoreEditable = true, preventDefault = 'handled', repeat = false } = options ?? {};

  useEffect(() => {
    const element = ref.current;
    if (element === null || disabled) return;
    const handler = (event: KeyboardEvent): void => {
      if ((!repeat && event.repeat) || (ignoreEditable && isEditableTarget(event.target))) return;
      const run = bindingsRef.current[event.key]
        ?? (event.key.length === 1 ? bindingsRef.current[event.key.toLowerCase()] : undefined);
      if (run === undefined) return;
      if (preventDefault === true || preventDefault === 'handled') event.preventDefault();
      run(event);
    };
    element.addEventListener('keydown', handler);
    return () => element.removeEventListener('keydown', handler);
  }, [ref, disabled, ignoreEditable, preventDefault, repeat]);
}
