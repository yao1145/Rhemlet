import { MAX_LOCAL_DIAGNOSTICS } from '../../contracts/limits';
import { restoreLocalRuntimeValues } from './runtime-core';
import {
  isCurrentSyntaxVersion, LOCAL_SYNTAX_VERSION, type Diagnostic, type LocalDocument,
  type LocalRuntime, type LocalRuntimeOptions, type LocalValue,
} from '../types';
import { localCodeUnitPrefix } from '../source/source-context';
import { localSourceDigest } from '../../runtime-services/identity';
import { sha256Utf16 } from '../../contracts/sha256-utf16';
import { MACRO_SYMBOL_PREFIX } from '../evaluation/expression/internal-names';
import { boundLocalDiagnosticMessage } from '../evaluation/validation';
import { freezeArray } from './runtime-values';

type CreateRuntime = (document: LocalDocument, options?: LocalRuntimeOptions) => LocalRuntime;
export { localSourceDigest };

export const LOCAL_STATE_FORMAT = 'rhemlet-state/v1' as const;
const LEGACY_LOCAL_STATE_FORMAT = 'reactive-md-state/v1' as const;
export const LOCAL_MACRO_STATE_FORMAT = 'rhemlet-macro-state/v1' as const;
const LEGACY_LOCAL_MACRO_STATE_FORMAT = 'reactive-md-macro-state/v1' as const;
const isSupportedStateFormat = (format: unknown): boolean =>
  format === LOCAL_STATE_FORMAT || format === LEGACY_LOCAL_STATE_FORMAT;
const isSupportedMacroStateFormat = (format: unknown): boolean =>
  format === LOCAL_MACRO_STATE_FORMAT || format === LEGACY_LOCAL_MACRO_STATE_FORMAT;

const DEFAULT_MAX_STATE_LENGTH = 1024 * 1024;
const DIGEST_PATTERN = /^fnv1a32:[0-9a-f]{8}$/;
const MACRO_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const TOP_LEVEL_KEYS = new Set(['format', 'syntax', 'sourceDigest', 'parameters', 'generator']);
const GENERATOR_KEYS = new Set(['name', 'version']);
const textEncoder = new TextEncoder();

export interface LocalStateGenerator { name: string; version: string; }
export interface LocalStateFile {
  format: typeof LOCAL_STATE_FORMAT;
  syntax: string;
  sourceDigest: string;
  parameters: Record<string, LocalValue>;
  generator?: LocalStateGenerator;
}
export interface LocalMacroStateFile {
  readonly format: typeof LOCAL_MACRO_STATE_FORMAT;
  readonly sourceDigest: string;
  readonly configKey: string;
  readonly state: Readonly<Record<string, LocalValue>>;
}
export type LocalMacroStateParseResult = { ok: true; file: LocalMacroStateFile } | { ok: false; diagnostics: Diagnostic[] };
export type LocalStateParseResult = { ok: true; file: LocalStateFile } | { ok: false; diagnostics: Diagnostic[] };
export type LocalStateResolution =
  | { ok: true; file: LocalStateFile; state: Readonly<Record<string, LocalValue>> }
  | { ok: false; diagnostics: Diagnostic[] };
export interface LocalStateResolutionOptions {
  maxLength?: number;
  externalValues?: Readonly<Record<string, LocalValue>>;
  macroState?: unknown;
}

const diagnostic = (code: string, message: string): Diagnostic => ({
  code, message: boundLocalDiagnosticMessage(message), severity: 'error',
  range: { start: 0, end: 0 }, line: 1, column: 1,
  ...(code.startsWith('local.state.macro.') ? { messageKey: code } : {}),
});
const pushDiagnostic = (list: Diagnostic[], code: string, message: string) => {
  if (list.length < MAX_LOCAL_DIAGNOSTICS) list.push(diagnostic(code, message));
};
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failResult = (code: string, message: string) => ({ ok: false as const, diagnostics: [diagnostic(code, message)] });
const isWellFormedText = (value: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
const isObjectRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!isObjectRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const isLocalDocument = (doc: LocalDocument | null | undefined): doc is LocalDocument => Boolean(doc && doc.syntax === 'local' && typeof doc.source === 'string');
const publicBindingKeys = (doc: LocalDocument) => Object.keys(doc.bindings).filter(k => !k.startsWith('@'));
const macroBindingKeys = (doc: LocalDocument) => Object.keys(doc.bindings).filter(k => k.startsWith(MACRO_SYMBOL_PREFIX));
const freezeFile = (file: LocalStateFile): LocalStateFile => {
  Object.freeze(file.parameters);
  if (file.generator) Object.freeze(file.generator);
  return Object.freeze(file);
};
const describeValue = (value: unknown) => typeof value === 'string'
  ? `"${value.length > 48 ? `${localCodeUnitPrefix(value, 48)}…` : value}"`
  : value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value;
const payloadLength = (text: string, maxLength: number) => (text.length > maxLength ? text.length : textEncoder.encode(text).byteLength);

function measureSerialized(value: unknown, maxLength: number): number | null {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? payloadLength(serialized, maxLength) : null;
  } catch { return null; }
}

function readMaxLength(options?: { maxLength?: number }): number {
  if (options === undefined) return DEFAULT_MAX_STATE_LENGTH;
  if (options === null || typeof options !== 'object') throw new TypeError('parseLocalState options must be an object.');
  const { maxLength } = options;
  if (maxLength === undefined) return DEFAULT_MAX_STATE_LENGTH;
  if (typeof maxLength !== 'number' || !Number.isSafeInteger(maxLength) || maxLength <= 0) {
    throw new RangeError('maxLength must be a finite positive integer.');
  }
  return maxLength;
}

function normalizeStateValue(value: unknown): { ok: true; value: LocalValue } | { ok: false; message: string } {
  if (typeof value === 'string') return isWellFormedText(value) ? { ok: true, value } : { ok: false, message: 'contains malformed Unicode.' };
  if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false, message: 'must be a finite number.' };
  if (typeof value === 'boolean' || value === null) return { ok: true, value };
  if (Array.isArray(value)) {
    const kind = value.length === 0 ? 'string' : typeof value[0];
    const clone: (string | number)[] = [];
    for (const entry of value) {
      if (kind === 'string' && typeof entry === 'string') {
        if (!isWellFormedText(entry)) return { ok: false, message: 'contains malformed Unicode.' };
        clone.push(entry);
      } else if (kind === 'number' && typeof entry === 'number' && Number.isFinite(entry)) clone.push(entry);
      else return { ok: false, message: 'must be an array of strings or finite numbers of one kind.' };
    }
    return { ok: true, value: Object.freeze(clone) as unknown as LocalValue };
  }
  return { ok: false, message: 'must be a string, finite number, boolean, null or homogeneous primitive array.' };
}

function normalizeGenerator(generator: LocalStateGenerator): LocalStateGenerator {
  if (!isObjectRecord(generator) || typeof generator.name !== 'string' || typeof generator.version !== 'string') {
    throw new TypeError('generator must have string name and version.');
  }
  if (!isWellFormedText(generator.name) || !isWellFormedText(generator.version)) {
    throw new TypeError('generator name and version must be well-formed Unicode strings.');
  }
  return Object.freeze({ name: generator.name, version: generator.version });
}

/** Parse bounded plain data before comparing the sidecar to a compiled document. */
export function parseLocalMacroState(input: unknown, options?: { maxLength?: number }): LocalMacroStateParseResult {
  const invalid = (message: string): LocalMacroStateParseResult => failResult('local.state.macro.invalid', message);
  try {
    const maxLength = readMaxLength(options);
    const length = typeof input === 'string' ? payloadLength(input, maxLength) : measureSerialized(input, maxLength);
    if (length === null || length > maxLength) return invalid('The macro state file exceeds the state size limit or is not JSON.');
    const value: unknown = typeof input === 'string' ? JSON.parse(input) : input;
    if (!isPlainRecord(value) || Object.keys(value).length !== 4 || !isSupportedMacroStateFormat(value.format)
      || typeof value.sourceDigest !== 'string' || !MACRO_DIGEST_PATTERN.test(value.sourceDigest)
      || typeof value.configKey !== 'string' || !MACRO_DIGEST_PATTERN.test(value.configKey) || !isPlainRecord(value.state)) {
      return invalid('Invalid macro state format, digest, configuration or binding record.');
    }
    const state: Record<string, LocalValue> = {};
    for (const key of Object.keys(value.state).sort()) {
      if (!key.startsWith(MACRO_SYMBOL_PREFIX)) return invalid('Macro state accepts only private macro bindings.');
      const normalized = normalizeStateValue(value.state[key]);
      if (!normalized.ok) return invalid(`Invalid macro binding "${key}" ${normalized.message}`);
      state[key] = normalized.value;
    }
    return { ok: true, file: Object.freeze({ format: LOCAL_MACRO_STATE_FORMAT, sourceDigest: value.sourceDigest, configKey: value.configKey, state: Object.freeze(state) }) };
  } catch { return invalid('Cannot read the macro state file.'); }
}

export function createLocalMacroStateFile(document: LocalDocument, snapshot: Readonly<Record<string, LocalValue>>): LocalMacroStateFile {
  if (!document.macroConfigKey) throw new TypeError('Macro state requires a compiled macro document.');
  const state: Record<string, LocalValue> = {};
  for (const key of macroBindingKeys(document)) {
    if (!Object.hasOwn(snapshot, key)) throw new TypeError(`Missing macro binding "${key}".`);
    state[key] = snapshot[key];
  }
  const captured = parseLocalMacroState({
    format: LOCAL_MACRO_STATE_FORMAT, sourceDigest: sha256Utf16(document.source), configKey: document.macroConfigKey, state,
  });
  if (!captured.ok) throw new TypeError(captured.diagnostics[0].message);
  return captured.file;
}

export const captureLocalMacroState = (runtime: LocalRuntime): LocalMacroStateFile =>
  createLocalMacroStateFile(runtime.document, runtime.snapshot().state);

/** Capture every public binding from a runtime state. */
export function createLocalStateFile(
  document: LocalDocument, state: Readonly<Record<string, LocalValue>>, generator?: LocalStateGenerator,
): LocalStateFile {
  if (!isLocalDocument(document)) throw new TypeError('createLocalStateFile requires a compiled local document.');
  if (!isObjectRecord(state)) throw new TypeError('createLocalStateFile requires a state object.');
  const publicKeys = publicBindingKeys(document).sort();
  const publicSet = new Set(publicKeys);
  const captured = new Map<string, LocalValue>();
  for (const key of Object.keys(state)) {
    if (Object.hasOwn(document.computations ?? {}, key)) continue;
    if (key.startsWith('@')) {
      if (!Object.hasOwn(document.bindings, key)) throw new Error(`Cannot persist parameter "${key}": it is not a binding of this document.`);
      continue;
    }
    if (!publicSet.has(key)) throw new Error(`Cannot persist parameter "${key}": it is not a public binding of this document.`);
    const result = normalizeStateValue(state[key]);
    if (!result.ok) throw new TypeError(`Cannot persist parameter "${key}": the value ${result.message}`);
    captured.set(key, result.value);
  }
  const parameters: Record<string, LocalValue> = {};
  for (const key of publicKeys) {
    if (!captured.has(key)) throw new Error(`Cannot persist the document: parameter "${key}" is missing from the supplied state.`);
    parameters[key] = captured.get(key) as LocalValue;
  }
  return freezeFile({
    format: LOCAL_STATE_FORMAT, syntax: LOCAL_SYNTAX_VERSION, sourceDigest: localSourceDigest(document.source), parameters,
    ...(generator !== undefined ? { generator: normalizeGenerator(generator) } : {}),
  });
}

function parseLocalStateUnsafe(input: unknown, maxLength: number): LocalStateParseResult {
  const diagnostics: Diagnostic[] = [];
  const fail = (code: string, message: string) => pushDiagnostic(diagnostics, code, message);
  const sizeMsg = `The state payload exceeds the ${maxLength}-byte limit.`;
  let payload: unknown = input;
  if (typeof input === 'string') {
    if (payloadLength(input, maxLength) > maxLength) return failResult('local.state.size', sizeMsg);
    if (!isWellFormedText(input)) return failResult('local.state.utf', 'The state payload contains malformed Unicode.');
    try { payload = JSON.parse(input); }
    catch (error) { return failResult('local.state.json', `The state payload is not valid JSON: ${errorText(error)}`); }
  } else {
    const length = measureSerialized(input, maxLength);
    if (length === null) return failResult('local.state.shape', 'The state payload must be a JSON object.');
    if (length > maxLength) return failResult('local.state.size', sizeMsg);
  }
  if (!isPlainRecord(payload)) return failResult('local.state.shape', 'The state payload must be a JSON object.');
  if (Object.getOwnPropertySymbols(payload).length) fail('local.state.shape', 'The state payload cannot use symbol keys.');
  for (const key of Object.keys(payload)) if (!TOP_LEVEL_KEYS.has(key)) fail('local.state.key', `Unknown top-level state key "${key}".`);
  if (!isSupportedStateFormat(payload.format)) fail('local.state.format', `Unsupported state format ${describeValue(payload.format)}; expected "${LOCAL_STATE_FORMAT}".`);
  if (!isCurrentSyntaxVersion(payload.syntax)) fail('local.state.syntax', `Unsupported state syntax ${describeValue(payload.syntax)}; expected "${LOCAL_SYNTAX_VERSION}".`);
  const sourceDigest = payload.sourceDigest;
  if (typeof sourceDigest !== 'string' || !DIGEST_PATTERN.test(sourceDigest)) {
    fail('local.state.digest', 'sourceDigest must match "fnv1a32:" followed by 8 lowercase hexadecimal digits.');
  }

  const parameters: Record<string, LocalValue> = {};
  if (!isPlainRecord(payload.parameters)) fail('local.state.parameters', 'parameters must be a JSON object of public binding values.');
  else for (const key of Object.keys(payload.parameters).sort()) {
    if (key === '__proto__') fail('local.state.parameter.prototype', 'Parameter names cannot be "__proto__".');
    else if (key.startsWith('@')) fail('local.state.parameter.internal', `Internal parameter "${key}" cannot be persisted.`);
    else {
      const result = normalizeStateValue(payload.parameters[key]);
      if (!result.ok) fail('local.state.parameter.value', `Parameter "${key}" ${result.message}`);
      else parameters[key] = result.value;
    }
  }

  let generator: LocalStateGenerator | undefined;
  if (Object.hasOwn(payload, 'generator')) {
    const raw = payload.generator;
    if (!isPlainRecord(raw)) fail('local.state.generator', 'generator must be an object with string name and version.');
    else {
      for (const key of Object.keys(raw)) if (!GENERATOR_KEYS.has(key)) fail('local.state.generator', `generator has unknown key "${key}".`);
      if (typeof raw.name !== 'string' || typeof raw.version !== 'string') fail('local.state.generator', 'generator must have string name and version.');
      else if (!isWellFormedText(raw.name) || !isWellFormedText(raw.version)) fail('local.state.utf', 'generator contains malformed Unicode.');
      else generator = Object.freeze({ name: raw.name, version: raw.version });
    }
  }

  return diagnostics.length
    ? { ok: false, diagnostics }
    : { ok: true, file: freezeFile({ format: LOCAL_STATE_FORMAT, syntax: LOCAL_SYNTAX_VERSION, sourceDigest: sourceDigest as string, parameters, ...(generator ? { generator } : {}) }) };
}

/** Parse a serialized state file (or an already parsed value). */
export function parseLocalState(input: string | unknown, options?: { maxLength?: number }): LocalStateParseResult {
  const maxLength = readMaxLength(options);
  try { return parseLocalStateUnsafe(input, maxLength); }
  catch (error) { return failResult('local.state.invalid', `Cannot read the local state: ${errorText(error)}`); }
}

function readStateValues(
  document: LocalDocument, input: unknown, options?: Pick<LocalStateResolutionOptions, 'maxLength' | 'macroState'>,
): LocalStateResolution {
  const parsed = parseLocalState(input, options);
  if (!parsed.ok) return parsed;
  if (!isLocalDocument(document) || !Array.isArray(document.nodes) || !document.bindings) {
    return failResult('local.state.document', 'resolveLocalState requires a compiled local document.');
  }
  if (parsed.file.sourceDigest !== localSourceDigest(document.source)) {
    return failResult('local.state.source', 'This state file was created for a different document (source digest mismatch).');
  }
  const expected = new Set(publicBindingKeys(document));
  const diagnostics: Diagnostic[] = [];
  for (const key of Object.keys(parsed.file.parameters)) {
    if (!expected.has(key)) pushDiagnostic(diagnostics, 'local.state.parameter.unknown', `The state contains unknown parameter "${key}" for this document.`);
  }
  for (const key of expected) {
    if (!Object.hasOwn(parsed.file.parameters, key)) pushDiagnostic(diagnostics, 'local.state.parameter.missing', `The state is missing parameter "${key}".`);
  }
  if (diagnostics.length) return { ok: false, diagnostics };
  if (options?.macroState !== undefined) {
    const parsedMacro = parseLocalMacroState(options.macroState, options);
    if (!parsedMacro.ok) return parsedMacro;
    const macro = parsedMacro.file;
    if (macro.sourceDigest !== sha256Utf16(document.source)) return failResult('local.state.macro.source', 'The macro state belongs to a different source.');
    if (macro.configKey !== document.macroConfigKey && macro.configKey !== document.legacyMacroConfigKey) {
      return failResult('local.state.macro.config', 'The macro state belongs to a different compilation configuration.');
    }
    const keys = macroBindingKeys(document);
    if (keys.length !== Object.keys(macro.state).length || keys.some(k => !Object.hasOwn(macro.state, k))) {
      return failResult('local.state.macro.bindings', 'The macro state does not match the private bindings of this document.');
    }
    return { ok: true, file: parsed.file, state: { ...parsed.file.parameters, ...macro.state } };
  }
  return { ok: true, file: parsed.file, state: parsed.file.parameters };
}

/** Verify a state file against a compiled document through a throwaway runtime. */
export function resolveStateWithRuntime(
  createLocalRuntime: CreateRuntime, document: LocalDocument, input: string | unknown, options?: LocalStateResolutionOptions,
): LocalStateResolution {
  try {
    const requested = readStateValues(document, input, options);
    if (!requested.ok) return requested;
    let temporary: LocalRuntime;
    try { temporary = createLocalRuntime(document, { externalValues: options?.externalValues }); }
    catch (error) { return failResult('local.state.document', `Cannot validate this document: ${errorText(error)}`); }
    try {
      const errors = restoreLocalRuntimeValues(temporary, requested.state);
      if (errors.length) return { ok: false, diagnostics: errors };
      const snap = temporary.snapshot().state;
      const state: Record<string, LocalValue> = {};
      for (const key of Object.keys(requested.state).sort()) state[key] = freezeArray(snap[key]);
      return { ok: true, file: requested.file, state: Object.freeze(state) };
    } finally { temporary.dispose(); }
  } catch (error) { return failResult('local.state.invalid', `Cannot resolve the local state: ${errorText(error)}`); }
}

/** Validate and apply public parameters and optional macro values as one runtime transaction. */
export function applyLocalState(
  runtime: LocalRuntime, file: LocalStateFile, options?: Pick<LocalStateResolutionOptions, 'maxLength' | 'macroState'>,
): Diagnostic[] {
  try {
    const requested = readStateValues(runtime.document, file, options);
    return requested.ok ? restoreLocalRuntimeValues(runtime, requested.state) : requested.diagnostics;
  } catch (error) { return [diagnostic('local.state.invalid', `Cannot apply the local state: ${errorText(error)}`)]; }
}

export const exportLocalState = (runtime: LocalRuntime, generator?: LocalStateGenerator): LocalStateFile =>
  createLocalStateFile(runtime.document, runtime.getParameters(), generator);

export function importLocalState(
  runtime: LocalRuntime, input: string | unknown, options?: Pick<LocalStateResolutionOptions, 'maxLength' | 'macroState'>,
): Diagnostic[] {
  const parsed = parseLocalState(input, options);
  return parsed.ok ? applyLocalState(runtime, parsed.file, options) : parsed.diagnostics;
}

/** Produce stable JSON in a canonical key order. */
export function serializeLocalState(file: LocalStateFile): string {
  if (!isObjectRecord(file)) throw new TypeError('serializeLocalState requires a state file.');
  if (!isObjectRecord(file.parameters)) throw new TypeError('serializeLocalState requires an object of parameters.');
  const parameters: Record<string, LocalValue> = Object.create(null);
  for (const key of Object.keys(file.parameters).sort()) {
    if (key === '__proto__' || key.startsWith('@')) throw new TypeError(`Cannot serialize parameter "${key}".`);
    const result = normalizeStateValue(file.parameters[key]);
    if (!result.ok) throw new TypeError(`Cannot serialize parameter "${key}": the value ${result.message}`);
    parameters[key] = result.value;
  }
  const output: Record<string, unknown> = { format: file.format, syntax: file.syntax, sourceDigest: file.sourceDigest, parameters };
  if (file.generator !== undefined) {
    const { name, version } = normalizeGenerator(file.generator);
    output.generator = { name, version };
  }
  return JSON.stringify(output);
}
