import { isValidatedLocalComponentManifest } from '../../../sdk/manifest';
import { isPublishedDependencyIndex } from './dependency-index';

/** Write an ordinary own data property without invoking an inherited setter. */
export function setPlainDataProperty(target: object, key: string, value: unknown): void {
  if (!(key in target)) {
    (target as Record<string, unknown>)[key] = value;
  } else {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  }
}

/**
 * Publish compiler-owned data as ordinary records and arrays. Internal maps can
 * keep null prototypes; React Server Component props require ordinary records.
 * Keep undefined fields, shared references and existing frozen metadata intact.
 */
export function plainCompiledData<T>(value: T, preserveFrozen = true, owned?: ReadonlySet<object>): T {
  if (value === null || typeof value !== 'object') return value;
  const seen = new Map<object, object>();
  // Adjacent input/output pairs avoid one work-item allocation per object.
  const pending: object[] = [];
  const toFreeze: object[] | undefined = preserveFrozen ? [] : undefined;
  const allocate = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input;
    if (owned !== undefined && owned.has(input)) return input;
    const existing = seen.get(input);
    if (existing !== undefined) return existing;
    const isArray = Array.isArray(input);
    const frozen = preserveFrozen && Object.isFrozen(input);
    // Certified manifests and dependency indexes are always frozen plain objects.
    if (frozen && !isArray && (isValidatedLocalComponentManifest(input) || isPublishedDependencyIndex(input))) return input;
    const output = isArray ? new Array(input.length) : {};
    seen.set(input, output);
    if (frozen) toFreeze!.push(output);
    pending.push(input, output);
    return output;
  };
  const result = allocate(value);
  while (pending.length) {
    const output = pending.pop()!;
    const input = pending.pop()!;
    if (Array.isArray(input)) {
      const outputArr = output as unknown[];
      for (let i = 0; i < input.length; i++) {
        if (Object.hasOwn(input, i)) outputArr[i] = allocate(input[i]);
      }
    } else {
      const inputRec = input as Record<string, unknown>;
      const outputRec = output as Record<string, unknown>;
      for (const key in inputRec) {
        if (!Object.hasOwn(inputRec, key)) continue;
        const next = allocate(inputRec[key]);
        if (key === '__proto__') {
          Object.defineProperty(outputRec, key, { value: next, enumerable: true, configurable: true, writable: true });
        } else {
          outputRec[key] = next;
        }
      }
    }
  }
  if (toFreeze !== undefined) {
    for (let i = 0; i < toFreeze.length; i++) Object.freeze(toFreeze[i]);
  }
  return result as T;
}
