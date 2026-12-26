/**
 * Stable identities for document- and component-scoped runtime services.
 * Node ids (`local-<serial>`) are never used as persistent identities alone.
 */

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const textEncoder = new TextEncoder();

const STATE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DOCUMENT_ID_PATTERN = /^[^\u0000-\u001f\u007f]{1,256}$/;

export interface LocalDocumentIdentityInput {
  /** Host-supplied stable identity. Falls back to the source digest. */
  readonly documentId?: string;
  /** Deterministic digest of the current source. */
  readonly sourceDigest: string;
}

export interface LocalComponentIdentityInput extends LocalDocumentIdentityInput {
  readonly nodeId: string;
  readonly stateKey?: string;
}

export interface LocalComponentSeedInput {
  /** Explicit component prop; wins over every host default. */
  readonly explicitSeed?: number;
  /** Host document seed. */
  readonly documentSeed: number;
  readonly componentId: string;
  readonly nodeId: string;
  readonly stateKey?: string;
}

const normalizeMatch = (raw: unknown, pattern: RegExp): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return pattern.test(trimmed) ? trimmed : undefined;
};

const stateScope = (nodeId: string, stateKey?: string): string => {
  const normalized = normalizeStateKey(stateKey);
  return normalized === undefined ? `node:${nodeId}` : `state:${normalized}`;
};

const hex32 = (value: string): string => fnv1a32(value).toString(16).padStart(8, '0');

/** FNV-1a over UTF-8 bytes. Integrity helper only, never a signature. */
export function fnv1a32(value: string): number {
  const bytes = textEncoder.encode(value);
  let hash = FNV_OFFSET_BASIS | 0;
  for (let i = 0; i < bytes.length; i += 1) hash = Math.imul(hash ^ bytes[i], FNV_PRIME);
  return hash >>> 0;
}

/** The same digest format used by `reactive-md-state/v1`. */
export function localSourceDigest(source: string): string {
  if (typeof source !== 'string') throw new TypeError('localSourceDigest requires a source string.');
  return `fnv1a32:${hex32(source)}`;
}

export const normalizeDocumentId = (raw: unknown): string | undefined => normalizeMatch(raw, DOCUMENT_ID_PATTERN);
export const normalizeStateKey = (raw: unknown): string | undefined => normalizeMatch(raw, STATE_KEY_PATTERN);
export const resolveDocumentId = (input: LocalDocumentIdentityInput): string =>
  normalizeDocumentId(input.documentId) ?? input.sourceDigest;

export function componentStateKey(input: LocalComponentIdentityInput): string {
  const documentId = resolveDocumentId(input);
  const encoded = encodeURIComponent(documentId);
  // Keep generated keys within MAX_STATE_KEY even for long or non-ASCII ids.
  const documentPart = encoded.length <= 256 ? encoded : `h${hex32(documentId)}`;
  return `doc:${documentPart}:${stateScope(input.nodeId, input.stateKey)}`;
}

/** Derive an independent 32-bit seed. Pure: call order never matters. */
export const deriveSeed = (seed: number, label: string): number => fnv1a32(`${seed >>> 0}:${label}`);

export function resolveComponentSeed(input: LocalComponentSeedInput): number {
  if (typeof input.explicitSeed === 'number' && Number.isFinite(input.explicitSeed)) {
    return Math.trunc(input.explicitSeed) >>> 0;
  }
  return deriveSeed(input.documentSeed, `${input.componentId}|${stateScope(input.nodeId, input.stateKey)}`);
}

export const toUint32 = (value: number): number => Number.isFinite(value) ? Math.trunc(value) >>> 0 : 0;
