/**
 * Browser adapter for the component-state persistence port.
 * Reads `localStorage` lazily so server builds can import this module safely.
 */

import type { LocalComponentStateDocument, LocalComponentStateStorage } from '../component-state';
import { MAX_COMPONENT_STATE_DOCUMENT_INPUT } from '../component-state';
import { normalizeDocumentId } from '../identity';

export * from './duplex';
export * from './http-sse';

/** The subset of the Web Storage API this adapter needs. */
export interface LocalWebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CreateLocalBrowserStateStorageOptions {
  /** Document identity used to scope the storage key. */
  readonly documentId: string;
  /** Defaults to `globalThis.localStorage`. */
  readonly storage?: LocalWebStorageLike;
  /** Defaults to `rhemlet:component-state:v1:`. */
  readonly keyPrefix?: string;
}

export interface LocalBrowserStateStorage extends LocalComponentStateStorage {
  /** The exact key this backend reads and writes. */
  readonly key: string;
}

export const LOCAL_COMPONENT_STATE_STORAGE_PREFIX = 'rhemlet:component-state:v1:';
const LEGACY_LOCAL_COMPONENT_STATE_STORAGE_PREFIX = 'reactive-md:component-state:v1:';
const MAX_KEY_PREFIX_LENGTH = 128;

/** Anything that can write pending component state now. */
export interface ComponentStateFlushTarget {
  flush(): void;
}

interface PageLifecycleTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface VisibilityLifecycleTarget extends PageLifecycleTarget {
  readonly visibilityState: string;
}

export interface ComponentStatePageLifecycle {
  /** Window-like object that receives `pagehide`; defaults to the global window. */
  readonly page?: PageLifecycleTarget;
  /** Document-like object that receives `visibilitychange`; defaults to the global document. */
  readonly document?: VisibilityLifecycleTarget;
}

/** Flush pending component-state writes on `pagehide` or hidden `visibilitychange`. */
export function flushComponentStateOnPageHide(
  target: ComponentStateFlushTarget,
  lifecycle: ComponentStatePageLifecycle = {},
): () => void {
  const scope = globalThis as unknown as Partial<PageLifecycleTarget> & { readonly document?: VisibilityLifecycleTarget };
  const page = lifecycle.page ?? (typeof scope.addEventListener === 'function' ? scope as PageLifecycleTarget : undefined);
  const document_ = lifecycle.document ?? (typeof scope.document?.addEventListener === 'function' ? scope.document : undefined);
  if (page === undefined || document_ === undefined) return () => {};
  const flush = (): void => target.flush();
  const onVisibilityChange = (): void => {
    if (document_.visibilityState === 'hidden') flush();
  };
  page.addEventListener('pagehide', flush);
  document_.addEventListener('visibilitychange', onVisibilityChange);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    page.removeEventListener('pagehide', flush);
    document_.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

function browserStorage(): LocalWebStorageLike {
  let candidate: unknown;
  try {
    candidate = (globalThis as { localStorage?: unknown }).localStorage;
  } catch (error) {
    throw new TypeError(`localStorage is unavailable in this context: ${error instanceof Error ? error.message : String(error)}`);
  }
  const storage = candidate as Partial<LocalWebStorageLike> | null;
  if (storage === null || typeof storage !== 'object'
    || typeof storage.getItem !== 'function'
    || typeof storage.setItem !== 'function'
    || typeof storage.removeItem !== 'function') {
    throw new TypeError('localStorage is unavailable in this context; pass options.storage instead.');
  }
  return storage as LocalWebStorageLike;
}

/** Persist one document's component-state sidecar in Web Storage (no cross-tab sync). */
export function createLocalBrowserStateStorage(
  options: CreateLocalBrowserStateStorageOptions,
): LocalBrowserStateStorage {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createLocalBrowserStateStorage requires an options object.');
  }
  const documentId = normalizeDocumentId(options.documentId);
  if (documentId === undefined) {
    throw new TypeError('createLocalBrowserStateStorage requires a valid documentId.');
  }
  const keyPrefix = options.keyPrefix ?? LOCAL_COMPONENT_STATE_STORAGE_PREFIX;
  if (typeof keyPrefix !== 'string' || keyPrefix.length === 0 || keyPrefix.length > MAX_KEY_PREFIX_LENGTH) {
    throw new TypeError(`keyPrefix must be a non-empty string of at most ${MAX_KEY_PREFIX_LENGTH} characters.`);
  }
  const storage = options.storage ?? browserStorage();
  const key = `${keyPrefix}${documentId}`;
  const legacyKey = keyPrefix === LOCAL_COMPONENT_STATE_STORAGE_PREFIX
    ? `${LEGACY_LOCAL_COMPONENT_STATE_STORAGE_PREFIX}${documentId}`
    : undefined;

  return Object.freeze({
    key,
    read: (): unknown => {
      const current = storage.getItem(key);
      if (current !== null || legacyKey === undefined) return current;
      const legacy = storage.getItem(legacyKey);
      if (legacy !== null) {
        try {
          storage.setItem(key, legacy);
          storage.removeItem(legacyKey);
        } catch {
          // Keep returning the legacy payload even when migration writes fail.
        }
      }
      return legacy;
    },
    write(document: LocalComponentStateDocument): void {
      const text = JSON.stringify(document);
      if (text.length > MAX_COMPONENT_STATE_DOCUMENT_INPUT) {
        throw new RangeError(`The serialized component state exceeds the ${MAX_COMPONENT_STATE_DOCUMENT_INPUT}-character storage budget.`);
      }
      storage.setItem(key, text);
    },
    remove(): void {
      // Drop the fallback first so a failed clear cannot expose an older save.
      if (legacyKey !== undefined) storage.removeItem(legacyKey);
      storage.removeItem(key);
    },
  });
}
