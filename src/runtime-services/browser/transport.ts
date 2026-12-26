import type { ChannelError, SubmitResult } from '../network';

export const MAX_ENDPOINT_LENGTH = 2048;
export const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
export const CONTROL_OR_SPACE = /[\u0000- \u007f]/;

const textEncoder = new TextEncoder();

export function fail(code: ChannelError['code'], message: string): SubmitResult {
  return { ok: false, error: { code, message } };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requireOptions(value: unknown, label: string): asserts value is object {
  if (value === null || typeof value !== 'object') {
    throw new TypeError(`${label} requires an options object.`);
  }
}

export function requireFn<T>(value: T | undefined, label: string): T | undefined {
  if (value !== undefined && typeof value !== 'function') {
    throw new TypeError(`${label} must be a function.`);
  }
  return value;
}

export function requireInt(
  value: unknown,
  name: string,
  min: 0 | 1,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`${name} must be a ${min === 1 ? 'positive' : 'non-negative'} integer.`);
  }
  return value;
}

export function exceedsBytes(raw: unknown, maxBytes: number): boolean {
  if (typeof raw === 'string') {
    return raw.length > maxBytes || textEncoder.encode(raw).byteLength > maxBytes;
  }
  return (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) && raw.byteLength > maxBytes;
}

export function safeCall(fn: (() => void) | undefined): void {
  try {
    fn?.();
  } catch {
    // Cleanup is best effort.
  }
}

export interface ListenerTarget<T = Event> {
  addEventListener(type: string, listener: (event: T) => void): void;
  removeEventListener(type: string, listener: (event: T) => void): void;
}

export function requireMethods<T extends string>(
  value: unknown,
  methods: readonly T[],
  message: string,
): void {
  if (typeof value !== 'object' || value === null
    || methods.some((name) => typeof (value as Record<string, unknown>)[name] !== 'function')) {
    throw new TypeError(message);
  }
}

export function bindListeners<T = Event>(
  target: ListenerTarget<T>,
  entries: ReadonlyArray<readonly [string, (event: T) => void]>,
): () => void {
  for (const [type, listener] of entries) target.addEventListener(type, listener);
  return () => {
    for (const [type, listener] of entries) target.removeEventListener(type, listener);
  };
}

export function bindAbort(signals: readonly AbortSignal[], onAbort: () => void): () => void {
  for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    for (const signal of signals) signal.removeEventListener('abort', onAbort);
  };
}
