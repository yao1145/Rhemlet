/**
 * Versioned, bounded component state protocol and in-memory state registry.
 * Multi-instance writing is explicit; there is no cross-tab synchronization.
 */

import type { Diagnostic } from '../local/types';
import { MAX_LOCAL_DIAGNOSTICS } from '../contracts/limits';
import { componentStateKey, resolveDocumentId } from './identity';
import { normalizeRandomState, type LocalRandomState } from './random';

export const LOCAL_COMPONENT_STATE_FORMAT = 'rhemlet-component-state/v1' as const;
const LEGACY_LOCAL_COMPONENT_STATE_FORMAT = 'reactive-md-component-state/v1' as const;
export const LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT = 'rhemlet-component-state-document/v1' as const;
const LEGACY_LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT = 'reactive-md-component-state-document/v1' as const;
const isSupportedComponentStateFormat = (format: unknown): boolean =>
  format === LOCAL_COMPONENT_STATE_FORMAT || format === LEGACY_LOCAL_COMPONENT_STATE_FORMAT;
const isSupportedComponentStateDocumentFormat = (format: unknown): boolean =>
  format === LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT || format === LEGACY_LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT;

export const MAX_COMPONENT_STATE_BYTES = 16 * 1024;
export const MAX_COMPONENT_STATE_TOTAL_BYTES = 256 * 1024;
export const MAX_COMPONENT_STATE_DEPTH = 16;
export const MAX_COMPONENT_STATE_ITEMS = 10_000;
export const MAX_COMPONENT_STATE_STRING = 100_000;
export const MAX_COMPONENT_STATE_DOCUMENT_INPUT = 1024 * 1024;

const MAX_COMPONENT_NAME = 128;
const MAX_COMPONENT_VERSION = 64;
const MAX_STATE_KEY = 512;
const MAX_STATE_VERSION = 1_000_000;
const MAX_CONFIG_KEY = 128;
const CONTROL_TEXT = /[\u0000-\u001f\u007f-\u009f]/;
const ALLOWED_RECORD_KEYS = new Set([
  'format', 'component', 'componentVersion', 'stateVersion',
  'key', 'documentId', 'data', 'random',
]);

const textEncoder = new TextEncoder();

export type LocalComponentStateData =
  | null
  | boolean
  | number
  | string
  | readonly LocalComponentStateData[]
  | { readonly [key: string]: LocalComponentStateData };

export interface LocalComponentStateRecord {
  readonly format: typeof LOCAL_COMPONENT_STATE_FORMAT;
  readonly component: string;
  readonly componentVersion: string;
  readonly stateVersion: number;
  readonly key: string;
  readonly documentId?: string;
  readonly data: LocalComponentStateData;
  readonly random?: LocalRandomState;
}

export interface LocalComponentStateDocument {
  readonly format: typeof LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT;
  /** Semantic configuration that produced these records; omitted on legacy sidecars. */
  readonly configKey?: string;
  readonly records: Readonly<Record<string, LocalComponentStateRecord>>;
}

export interface LocalComponentStateSaveResult {
  readonly ok: boolean;
  readonly diagnostics: Diagnostic[];
  readonly record?: LocalComponentStateRecord;
}

export interface LocalComponentStateRestoreResult {
  readonly accepted: readonly string[];
  readonly skipped: readonly string[];
  readonly diagnostics: Diagnostic[];
}

export interface LocalComponentStateHandleInput {
  readonly nodeId: string;
  readonly component: string;
  readonly componentVersion: string;
  readonly stateKey?: string;
  /** Default state version when `save` does not override it. */
  readonly stateVersion?: number;
}

export interface LocalComponentStateHandle {
  readonly key: string;
  readonly component: string;
  readonly componentVersion: string;
  readonly duplicate: boolean;
  load(): LocalComponentStateRecord | null;
  save(data: unknown, options?: { version?: number; random?: LocalRandomState }): LocalComponentStateSaveResult;
  clear(): void;
}

export interface LocalComponentStateRegistry {
  readonly documentId: string;
  readonly sourceDigest: string;
  key(input: Omit<LocalComponentStateHandleInput, 'component' | 'componentVersion' | 'stateVersion'>): string;
  handle(input: LocalComponentStateHandleInput): LocalComponentStateHandle;
  load(key: string): LocalComponentStateRecord | null;
  clear(key: string): void;
  snapshot(): LocalComponentStateDocument;
  restore(input: unknown): LocalComponentStateRestoreResult;
  /** Write any pending sidecar now instead of waiting for `writeDelayMs`. */
  flush(): void;
  /** Latest 100 registry diagnostics in chronological order. */
  diagnostics(): readonly Diagnostic[];
  subscribe(listener: () => void): () => void;
}

/** Persistence port; never syncs across tabs and never reads after creation. */
export interface LocalComponentStateStorage {
  read(): unknown;
  write(document: LocalComponentStateDocument): void;
  remove(): void;
}

export type LocalComponentStateParseResult =
  | {
    readonly ok: true;
    readonly document: LocalComponentStateDocument;
    readonly records: Readonly<Record<string, LocalComponentStateRecord>>;
    readonly diagnostics: Diagnostic[];
    readonly skipped: readonly string[];
  }
  | { readonly ok: false; readonly diagnostics: Diagnostic[] };

const diagnostic = (code: string, message: string, severity: 'error' | 'warning' = 'error'): Diagnostic => ({
  code, message, severity, range: { start: 0, end: 0 }, line: 1, column: 1,
});
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const jsonBytes = (value: unknown): number => textEncoder.encode(JSON.stringify(value)).length;
const invalid = (code: string, message: string): { ok: false; diagnostics: Diagnostic[] } =>
  ({ ok: false, diagnostics: [diagnostic(code, message)] });
const totalSizeDiagnostic = (): Diagnostic => diagnostic(
  'local.runtime.state.total-size',
  `Component state exceeds the ${MAX_COMPONENT_STATE_TOTAL_BYTES}-byte document limit.`,
);
const duplicateKeyDiagnostic = (key: string): Diagnostic => diagnostic(
  'local.runtime.state.duplicate-key',
  `Component state key "${key}" is used by more than one component instance.`,
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isWellFormedText(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

const isBoundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

const isConfigKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_CONFIG_KEY
  && !CONTROL_TEXT.test(value) && isWellFormedText(value);

function cloneData(value: unknown, depth: number): LocalComponentStateData {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('numbers must be finite');
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_COMPONENT_STATE_STRING) {
      throw new RangeError(`strings exceed ${MAX_COMPONENT_STATE_STRING} characters`);
    }
    if (!isWellFormedText(value)) throw new TypeError('strings must be well-formed Unicode');
    return value;
  }
  if (depth >= MAX_COMPONENT_STATE_DEPTH) throw new RangeError(`nesting exceeds ${MAX_COMPONENT_STATE_DEPTH} levels`);
  if (Array.isArray(value)) {
    if (value.length > MAX_COMPONENT_STATE_ITEMS) throw new RangeError(`arrays exceed ${MAX_COMPONENT_STATE_ITEMS} items`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError('arrays cannot use symbol keys');
    return value.map((entry) => cloneData(entry, depth + 1));
  }
  if (isPlainRecord(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError('objects cannot use symbol keys');
    const keys = Object.keys(value);
    if (keys.length > MAX_COMPONENT_STATE_ITEMS) throw new RangeError(`objects exceed ${MAX_COMPONENT_STATE_ITEMS} keys`);
    const output: Record<string, LocalComponentStateData> = {};
    for (const key of keys) {
      if (key === '__proto__') throw new TypeError('the key "__proto__" is not allowed');
      if (key.length > MAX_COMPONENT_STATE_STRING) throw new RangeError(`keys exceed ${MAX_COMPONENT_STATE_STRING} characters`);
      if (!isWellFormedText(key)) throw new TypeError('keys must be well-formed Unicode');
      output[key] = cloneData(value[key], depth + 1);
    }
    return output;
  }
  throw new TypeError('values must be JSON-safe primitives, arrays or plain objects');
}

const cloneRecord = (record: LocalComponentStateRecord): LocalComponentStateRecord => Object.freeze({
  ...record,
  data: cloneData(record.data, 0),
  ...(record.random === undefined ? {} : { random: normalizeRandomState(record.random) ?? record.random }),
});

function normalizeRecord(value: unknown):
  | { ok: true; record: LocalComponentStateRecord }
  | { ok: false; diagnostics: Diagnostic[] } {
  if (!isPlainRecord(value)) {
    return invalid('local.runtime.state.shape', 'A component state record must be a plain object.');
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_RECORD_KEYS.has(key)) {
      return invalid('local.runtime.state.key', `Unknown component state key "${key}".`);
    }
  }
  if (!isSupportedComponentStateFormat(value.format)) {
    return invalid('local.runtime.state.format', `Unsupported component state format; expected "${LOCAL_COMPONENT_STATE_FORMAT}".`);
  }
  const { component, componentVersion, stateVersion, key, documentId } = value;
  const textChecks: ReadonlyArray<readonly [unknown, number, string, string]> = [
    [component, MAX_COMPONENT_NAME, 'local.runtime.state.component', 'Component name'],
    [componentVersion, MAX_COMPONENT_VERSION, 'local.runtime.state.component-version', 'Component version'],
    [key, MAX_STATE_KEY, 'local.runtime.state.key-name', 'State key'],
  ];
  for (const [field, max, code, label] of textChecks) {
    if (!isBoundedText(field, max)) return invalid(code, `${label} must be a non-empty string.`);
  }
  if (typeof stateVersion !== 'number' || !Number.isInteger(stateVersion)
    || stateVersion < 0 || stateVersion > MAX_STATE_VERSION) {
    return invalid('local.runtime.state.version', 'State version must be a non-negative integer.');
  }
  if (documentId !== undefined && !isBoundedText(documentId, 256)) {
    return invalid('local.runtime.state.document', 'State documentId must be a non-empty string.');
  }
  let data: LocalComponentStateData;
  try {
    data = cloneData(value.data, 0);
  } catch (error) {
    return invalid('local.runtime.state.data', `Invalid component state data: ${errorMessage(error)}.`);
  }
  const random = value.random === undefined ? undefined : normalizeRandomState(value.random) ?? undefined;
  if (value.random !== undefined && random === undefined) {
    return invalid('local.runtime.state.random', 'Invalid random state.');
  }
  const record: LocalComponentStateRecord = {
    format: LOCAL_COMPONENT_STATE_FORMAT,
    component: component as string,
    componentVersion: componentVersion as string,
    stateVersion,
    key: key as string,
    ...(documentId === undefined ? {} : { documentId }),
    data,
    ...(random === undefined ? {} : { random }),
  };
  if (jsonBytes(record) > MAX_COMPONENT_STATE_BYTES) {
    return invalid('local.runtime.state.size', `Component state exceeds the ${MAX_COMPONENT_STATE_BYTES}-byte limit.`);
  }
  return { ok: true, record: Object.freeze(record) };
}

function parseDocumentInput(input: unknown):
  | {
    ok: true;
    configKey?: string;
    records: Record<string, LocalComponentStateRecord>;
    diagnostics: Diagnostic[];
    skipped: string[];
  }
  | { ok: false; diagnostics: Diagnostic[] } {
  let payload = input;
  if (typeof input === 'string') {
    if (input.length > MAX_COMPONENT_STATE_DOCUMENT_INPUT) {
      return invalid('local.runtime.state.size', 'The component state payload is too large.');
    }
    try { payload = JSON.parse(input); } catch {
      return invalid('local.runtime.state.json', 'The component state payload is not valid JSON.');
    }
  }
  if (!isPlainRecord(payload)) {
    return invalid('local.runtime.state.shape', 'The component state document must be a plain object.');
  }
  if (!isSupportedComponentStateDocumentFormat(payload.format)) {
    return invalid('local.runtime.state.document-format', `Unsupported component state document format; expected "${LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT}".`);
  }
  const configKey = payload.configKey;
  if (configKey !== undefined && !isConfigKey(configKey)) {
    return invalid('local.runtime.state.config-key', 'The component state configKey must be a non-empty bounded string.');
  }
  if (!isPlainRecord(payload.records)) {
    return invalid('local.runtime.state.records', 'Component state records must be a plain object.');
  }
  const records: Record<string, LocalComponentStateRecord> = {};
  const diagnostics: Diagnostic[] = [];
  const skipped: string[] = [];
  const skip = (key: string, ...issues: Diagnostic[]): void => {
    skipped.push(key);
    diagnostics.push(...issues);
  };
  let totalBytes = 0;
  for (const key of Object.keys(payload.records)) {
    const normalized = normalizeRecord(payload.records[key]);
    if (!normalized.ok) {
      skip(key, ...normalized.diagnostics);
      continue;
    }
    if (normalized.record.key !== key) {
      skip(key, diagnostic('local.runtime.state.key-mismatch', `Component state record "${key}" declares a different key "${normalized.record.key}".`));
      continue;
    }
    const bytes = jsonBytes(normalized.record);
    if (totalBytes + bytes > MAX_COMPONENT_STATE_TOTAL_BYTES) {
      skip(key, totalSizeDiagnostic());
      continue;
    }
    totalBytes += bytes;
    records[key] = normalized.record;
  }
  return { ok: true, ...(configKey === undefined ? {} : { configKey }), records, diagnostics, skipped };
}

/** Validate a sidecar without creating a registry. */
export function parseLocalComponentStateDocument(input: unknown): LocalComponentStateParseResult {
  const parsed = parseDocumentInput(input);
  if (!parsed.ok) return parsed;
  const records = Object.freeze(parsed.records);
  return {
    ok: true,
    document: Object.freeze({
      format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
      ...(parsed.configKey === undefined ? {} : { configKey: parsed.configKey }),
      records,
    }),
    records,
    diagnostics: parsed.diagnostics,
    skipped: parsed.skipped,
  };
}

export interface CreateLocalComponentStateRegistryOptions {
  readonly documentId?: string;
  readonly sourceDigest: string;
  readonly initial?: unknown;
  readonly storage?: LocalComponentStateStorage;
  /** Coalesce persistence writes in milliseconds. Defaults to 0 (synchronous). */
  readonly writeDelayMs?: number;
  readonly knownKeys?: ReadonlySet<string> | (() => ReadonlySet<string>);
  readonly configKey?: string;
  readonly legacyConfigKeys?: readonly string[];
}

interface StateClaim { readonly nodeId: string; readonly scope?: string }
interface StateClaims {
  readonly owners: Map<string, StateClaim>;
  scopeFor?: (nodeId: string) => string | undefined;
  retire?: () => void;
}
const claims = new WeakMap<LocalComponentStateRegistry, StateClaims>();

/** Runtime-owned state only. Host-supplied services can outlive any one preview. */
export function retireComponentState(registry: LocalComponentStateRegistry): void {
  claims.get(registry)?.retire?.();
}

/** Reconcile only active writers, using the runtime's existing node indices. */
export function trackComponentStateClaims(
  registry: LocalComponentStateRegistry,
  scopeFor: (nodeId: string) => string | undefined,
): () => void {
  const state = claims.get(registry);
  if (!state) return () => {};
  state.scopeFor = scopeFor;
  return () => {
    for (const [key, owner] of state.owners) {
      if (owner.scope !== scopeFor(owner.nodeId)) state.owners.delete(key);
    }
  };
}

export function createLocalComponentStateRegistry(
  options: CreateLocalComponentStateRegistryOptions,
): LocalComponentStateRegistry {
  const documentId = resolveDocumentId(options);
  const sourceDigest = options.sourceDigest;
  let knownKeys = options.knownKeys;
  const configKey = options.configKey;
  if (configKey !== undefined && !isConfigKey(configKey)) {
    throw new TypeError('configKey must be a non-empty bounded string.');
  }
  const legacyConfigKeys = Object.freeze((options.legacyConfigKeys ?? []).filter(isConfigKey));
  const writeDelayMs = options.writeDelayMs ?? 0;
  if (typeof writeDelayMs !== 'number' || !Number.isFinite(writeDelayMs) || writeDelayMs < 0) {
    throw new TypeError('writeDelayMs must be a non-negative finite number.');
  }
  const records = new Map<string, LocalComponentStateRecord>();
  const owners = new Map<string, StateClaim>();
  const state: StateClaims = { owners };
  const recordScopes = new WeakMap<LocalComponentStateRecord, string>();
  const duplicateKeys = new Set<string>();
  const listeners = new Set<() => void>();
  const diagnostics: Diagnostic[] = [];
  const remember = (issues: Diagnostic | Diagnostic[]): void => {
    const recent = Array.isArray(issues) ? issues.slice(-MAX_LOCAL_DIAGNOSTICS) : [issues];
    const overflow = diagnostics.length + recent.length - MAX_LOCAL_DIAGNOSTICS;
    if (overflow > 0) diagnostics.splice(0, overflow);
    diagnostics.push(...recent);
  };
  let storage = options.storage;
  let retired = false;
  let storageFailure: string | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistPending = false;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const totalBytes = (excluding?: string): number => {
    let total = 0;
    for (const [key, record] of records) {
      if (key !== excluding) total += jsonBytes(record);
    }
    return total;
  };
  const persistSidecar = (): boolean => {
    if (storage === undefined) return true;
    try {
      const document = registry.snapshot();
      if (Object.keys(document.records).length === 0) storage.remove();
      else storage.write(document);
      storageFailure = null;
      return true;
    } catch (error) {
      const message = errorMessage(error);
      if (message !== storageFailure) {
        storageFailure = message;
        remember(diagnostic('local.runtime.state.storage', `The component state could not be persisted: ${message}`, 'warning'));
      }
      return false;
    }
  };
  const flushPersist = (): void => {
    if (!persistPending) return;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (persistSidecar()) persistPending = false;
  };
  const schedulePersist = (): void => {
    if (storage === undefined) return;
    if (writeDelayMs <= 0) {
      persistSidecar();
      return;
    }
    persistPending = true;
    if (persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersist();
    }, Math.min(writeDelayMs, 2_147_483_647));
  };
  const commit = (): void => {
    // Mark the write before notifying: a subscriber may flush or dispose immediately.
    schedulePersist();
    notify();
  };

  const registry: LocalComponentStateRegistry = {
    documentId,
    sourceDigest,
    key: (input) => componentStateKey({ documentId, sourceDigest, nodeId: input.nodeId, stateKey: input.stateKey }),

    handle(input): LocalComponentStateHandle {
      const key = registry.key({ nodeId: input.nodeId, stateKey: input.stateKey });
      const owner = owners.get(key) ?? { nodeId: input.nodeId, scope: state.scopeFor?.(input.nodeId) };
      const duplicate = owner.nodeId !== input.nodeId;
      if (duplicate) {
        if (!duplicateKeys.has(key)) {
          duplicateKeys.add(key);
          if (duplicateKeys.size > MAX_LOCAL_DIAGNOSTICS) duplicateKeys.delete(duplicateKeys.values().next().value!);
          remember(duplicateKeyDiagnostic(key));
        }
      } else if (!retired) {
        owners.set(key, owner);
      }

      const compatible = (record: LocalComponentStateRecord): boolean => {
        if (record.component !== input.component || record.componentVersion !== input.componentVersion) return false;
        const scope = recordScopes.get(record);
        return scope === undefined || scope === owner.scope;
      };
      const owned = (): boolean => !duplicate && owners.get(key) === owner;

      return Object.freeze<LocalComponentStateHandle>({
        key,
        component: input.component,
        componentVersion: input.componentVersion,
        duplicate,
        load(): LocalComponentStateRecord | null {
          if (!owned()) return null;
          const record = records.get(key);
          if (!record || !compatible(record)) return null;
          if (owner.scope !== undefined) recordScopes.set(record, owner.scope);
          return cloneRecord(record);
        },
        save(data, saveOptions): LocalComponentStateSaveResult {
          if (duplicate) return { ok: false, diagnostics: [duplicateKeyDiagnostic(key)] };
          if (owners.get(key) !== owner) {
            return {
              ok: false,
              diagnostics: [diagnostic('local.runtime.state.stale-handle', `The component owning state key "${key}" was removed or moved.`, 'warning')],
            };
          }
          const normalized = normalizeRecord({
            format: LOCAL_COMPONENT_STATE_FORMAT,
            component: input.component,
            componentVersion: input.componentVersion,
            stateVersion: saveOptions?.version ?? input.stateVersion ?? 0,
            key,
            documentId,
            data,
            ...(saveOptions?.random === undefined ? {} : { random: saveOptions.random }),
          });
          if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
          if (totalBytes(key) + jsonBytes(normalized.record) > MAX_COMPONENT_STATE_TOTAL_BYTES) {
            return { ok: false, diagnostics: [totalSizeDiagnostic()] };
          }
          if (owner.scope !== undefined) recordScopes.set(normalized.record, owner.scope);
          records.set(key, normalized.record);
          commit();
          return { ok: true, diagnostics: [], record: cloneRecord(normalized.record) };
        },
        clear(): void {
          if (!owned()) return;
          const record = records.get(key);
          if (record && compatible(record) && records.delete(key)) commit();
        },
      });
    },

    load(key): LocalComponentStateRecord | null {
      const record = records.get(key);
      return record === undefined ? null : cloneRecord(record);
    },

    clear(key): void {
      if (!retired && records.delete(key)) commit();
    },

    snapshot(): LocalComponentStateDocument {
      const output: Record<string, LocalComponentStateRecord> = {};
      for (const [key, record] of records) output[key] = cloneRecord(record);
      return Object.freeze({
        format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
        ...(configKey === undefined ? {} : { configKey }),
        records: Object.freeze(output),
      });
    },

    restore(input): LocalComponentStateRestoreResult {
      if (retired) {
        return {
          accepted: [],
          skipped: [],
          diagnostics: [diagnostic('local.runtime.state.stale-handle', 'The component state registry is no longer active.', 'warning')],
        };
      }
      const parsed = parseDocumentInput(input);
      if (!parsed.ok) {
        remember(parsed.diagnostics);
        return { accepted: [], skipped: [], diagnostics: parsed.diagnostics };
      }
      if (parsed.configKey !== undefined && configKey !== undefined
        && parsed.configKey !== configKey && !legacyConfigKeys.includes(parsed.configKey)) {
        const skipped = [...new Set([...parsed.skipped, ...Object.keys(parsed.records)])];
        parsed.diagnostics.push(diagnostic(
          'local.runtime.state.config-mismatch',
          `Saved component state belongs to configuration "${parsed.configKey}", not "${configKey}".`,
          'warning',
        ));
        remember(parsed.diagnostics);
        return { accepted: [], skipped, diagnostics: parsed.diagnostics };
      }
      const accepted: string[] = [];
      const known = typeof knownKeys === 'function' ? knownKeys() : knownKeys;
      let occupied = records.size ? totalBytes() : undefined;
      const skip = (key: string, issue: Diagnostic): void => {
        parsed.skipped.push(key);
        parsed.diagnostics.push(issue);
      };
      for (const [key, record] of Object.entries(parsed.records)) {
        if (record.documentId !== undefined && record.documentId !== documentId) {
          skip(key, diagnostic('local.runtime.state.document-mismatch', `Saved state key "${key}" belongs to a different document.`));
          continue;
        }
        if (known !== undefined && !known.has(key)) {
          skip(key, diagnostic('local.runtime.state.unknown-component', `Saved state key "${key}" does not match any component in this document.`));
          continue;
        }
        if (occupied !== undefined) {
          const previous = records.get(key);
          const next = occupied + jsonBytes(record) - (previous ? jsonBytes(previous) : 0);
          if (next > MAX_COMPONENT_STATE_TOTAL_BYTES) {
            skip(key, totalSizeDiagnostic());
            continue;
          }
          occupied = next;
        }
        records.set(key, record);
        accepted.push(key);
      }
      if (parsed.diagnostics.length) remember(parsed.diagnostics);
      if (accepted.length) notify();
      return { accepted, skipped: parsed.skipped, diagnostics: parsed.diagnostics };
    },

    flush(): void {
      if (!retired) flushPersist();
    },

    diagnostics: () => Object.freeze([...diagnostics]),

    subscribe(listener): () => void {
      if (retired) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  state.retire = () => {
    if (retired) return;
    retired = true;
    owners.clear();
    listeners.clear();
    duplicateKeys.clear();
    state.scopeFor = undefined;
    knownKeys = undefined;
    flushPersist();
    storage = undefined;
    persistPending = false;
  };
  claims.set(registry, state);

  let initial = options.initial;
  if (initial === undefined && storage !== undefined) {
    try {
      const stored = storage.read();
      if (stored !== null) initial = stored;
    } catch (error) {
      remember(diagnostic('local.runtime.state.storage', `The component state could not be read: ${errorMessage(error)}`, 'warning'));
    }
  }
  if (initial !== undefined) registry.restore(initial);

  return Object.freeze(registry);
}
