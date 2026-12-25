import type { LocalSourceEdit } from './compile-patch';

export function isPatchEdit(value: unknown): value is LocalSourceEdit {
  if (!value || typeof value !== 'object') return false;
  const edit = value as { from?: unknown; to?: unknown; insert?: unknown };
  return typeof edit.from === 'number' && Number.isSafeInteger(edit.from)
    && typeof edit.to === 'number' && Number.isSafeInteger(edit.to)
    && edit.from >= 0 && edit.to >= edit.from
    && typeof edit.insert === 'string';
}
