import { declaresExpressions } from './sdk/document-expressions';
import { sha256Utf16 } from './contracts/sha256-utf16';
import { localComponentConfigKey } from './assemblies/default-config';
import { getLocalComponentRegistry } from './assemblies/default-registry';
import { readLocalCompileOptionsWithCapabilities } from './assemblies/default-option-check';
import { NO_PARSER_CAPABILITIES } from './local/parsing/parser-capabilities';
import { validateLocalComponentContracts } from './export/requirements';
import { compatibleDocumentExpressions } from './export/document-expressions';
import { LOCAL_ENGINE_VERSION } from './sdk/version';
import { isCurrentSyntaxVersion, LEGACY_SYNTAX_VERSION, LOCAL_SYNTAX_VERSION, type LocalCompileOptions, type LocalCompileResult } from './local/types';
import { standardTransportKeys } from './assemblies/standard-option-keys';
import { workerOptionsKey } from './compiler/transport/worker-job-core';

// IR validation needs registry and option identity, never a parser, renderer or Wasm.
const readLocalCompileOptions = (options?: LocalCompileOptions) => readLocalCompileOptionsWithCapabilities(options, NO_PARSER_CAPABILITIES);
const localWorkerOptionsKey = (options?: LocalCompileOptions) => workerOptionsKey(standardTransportKeys, options);

export const LOCAL_PRECOMPILED_FORMAT = 'rhemlet-ir/v1' as const;
export const OFFLINE_IR_PIN = '__RHM_OFFLINE_IR_SHA256_V1_4AEFE7316D__';

type Success = Extract<LocalCompileResult, { ok: true }>;
type Miss = 'version' | 'source' | 'registry' | 'options' | 'corrupt';
export type LocalPrecompiledRead = { ok: true; result: Success } | { ok: false; reason: Miss };

const MAX_CHARS = 32 * 1024 * 1024;
const SENTINEL = '\0rmd';
const miss = (reason: Miss): LocalPrecompiledRead => ({ ok: false, reason });

function encode(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && Object.hasOwn(value, SENTINEL)) throw new TypeError('Reserved IR property');
  if (value === undefined) return { [SENTINEL]: 'undefined' };
  if (Object.is(value, -0)) return { [SENTINEL]: '-0' };
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Invalid IR number');
  return value;
}

function decode(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const child = record[key];
      if (!child || typeof child !== 'object' || !Object.hasOwn(child, SENTINEL)) continue;
      const tag = (child as Record<string, unknown>)[SENTINEL];
      if (Object.keys(child).length !== 1 || (tag !== 'undefined' && tag !== '-0')) throw new Error('Invalid IR tag');
      record[key] = tag === '-0' ? -0 : undefined;
    }
  }
  return value;
}

const hash = async (input: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))), b => b.toString(16).padStart(2, '0')).join('');

async function identity(source: string, options?: LocalCompileOptions) {
  if (options?.sourcePhase === 'streaming' || !readLocalCompileOptions(options).ok) {
    throw new TypeError('Expected valid final compilation options');
  }
  const [sourceDigest, optionsDigest, registryDigest] = await Promise.all([
    hash(JSON.stringify(source)),
    hash(JSON.stringify([localWorkerOptionsKey(options), options?.sourcePhase])),
    hash(JSON.stringify(localComponentConfigKey(options?.config))),
  ]);
  return { sourceDigest, optionsDigest, registryDigest };
}

function compatible(result: Success, options?: LocalCompileOptions): boolean {
  const doc = result.document;
  const parsed = readLocalCompileOptions(options);
  const policy = doc.capabilities?.policy ?? doc.html;
  if (!parsed.ok || parsed.sourcePhase === 'streaming') return false;
  if (result.status !== undefined && (parsed.sourcePhase !== 'final' || (result.status !== 'valid' && result.status !== 'recovered'))) return false;
  if (policy && (policy.enableJavaScript !== parsed.html.enableJavaScript
    || policy.enableExtendedHtml !== parsed.html.enableExtendedHtml || policy.enableCss !== parsed.html.enableCss)) return false;
  if (doc.syntax !== 'local' || !isCurrentSyntaxVersion(doc.syntaxVersion)
    || !Array.isArray(doc.nodes) || !doc.bindings || !doc.initialState || !Array.isArray(result.diagnostics)
    || (doc.componentConfigKey !== undefined && doc.componentConfigKey !== localComponentConfigKey(options?.config))) return false;
  const installed = getLocalComponentRegistry(options?.config);
  return compatibleDocumentExpressions(doc, parsed.documentExpressions, installed) && !validateLocalComponentContracts({
    document: doc, installed, externalNames: new Set(options?.config?.components.map(item => item.name)),
  }).length;
}

/** Write the successful final result with the exact options used to produce it. */
export async function serializeLocalPrecompiled(result: Success, options?: LocalCompileOptions): Promise<string> {
  if (!result.ok || !compatible(result, options)) {
    const hasExpr = (options && declaresExpressions(options))
      || (result.ok && (result.document.documentExpressions || result.document.documentExpressionsV2));
    throw new TypeError(hasExpr
      ? 'Document expressions require matching final IR, dependencies and declaration options.'
      : 'Expected compatible final IR');
  }
  const payload = JSON.stringify(result, encode);
  const header = {
    format: LOCAL_PRECOMPILED_FORMAT, engine: LOCAL_ENGINE_VERSION, syntax: LOCAL_SYNTAX_VERSION,
    ...await identity(result.document.source, options), checksum: await hash(payload),
  };
  const file = `${JSON.stringify(header)}\n${payload}`;
  if (file.length > MAX_CHARS) throw new RangeError('Precompiled document exceeds size limit');
  return file;
}

/** Read a trusted build artifact; on any miss compile the original source instead. */
export async function readLocalPrecompiled(file: string, source: string, options?: LocalCompileOptions): Promise<LocalPrecompiledRead> {
  try {
    if (options && declaresExpressions(options) && !readLocalCompileOptions(options).ok) return miss('options');
    const split = file.indexOf('\n');
    if (file.length > MAX_CHARS || split <= 0 || split > 2048) return miss('corrupt');
    const header = JSON.parse(file.slice(0, split));
    if (header.format !== LOCAL_PRECOMPILED_FORMAT || header.engine !== LOCAL_ENGINE_VERSION || !isCurrentSyntaxVersion(header.syntax)) {
      return miss('version');
    }
    const ids = await identity(source, options);
    for (const [actual, expected, reason] of [
      [header.sourceDigest, ids.sourceDigest, 'source'],
      [header.registryDigest, ids.registryDigest, 'registry'],
      [header.optionsDigest, ids.optionsDigest, 'options'],
    ] as const) if (actual !== expected) return miss(reason);
    const payload = file.slice(split + 1);
    if (await hash(payload) !== header.checksum) return miss('corrupt');
    const result = JSON.parse(payload, decode) as Success;
    return result.ok === true && result.document.source === source && compatible(result, options) ? { ok: true, result } : miss('corrupt');
  } catch { return miss('corrupt'); }
}

const offlineKey = (options?: LocalCompileOptions, syntax: string = LOCAL_SYNTAX_VERSION): string => JSON.stringify([
  LOCAL_PRECOMPILED_FORMAT, LOCAL_ENGINE_VERSION, syntax,
  localWorkerOptionsKey(options), options?.sourcePhase, localComponentConfigKey(options?.config),
]);

/** For the trusted HTML builder only. A codec miss must not prevent export. */
export function sealOfflineIr(result: LocalCompileResult, source: string, options?: LocalCompileOptions) {
  try {
    if (!result.ok || result.document.source !== source || !compatible(result, options)) return;
    const file = JSON.stringify([offlineKey(options), result], encode);
    if (file.length <= MAX_CHARS) return { file, pin: sha256Utf16(file) };
  } catch { /* Non-portable data keeps the source path. */ }
}

/** The exporter substitutes the pin in executable code, never in the payload. */
export function readOfflineIr(file: string | undefined, source: string, options?: LocalCompileOptions): Success | undefined {
  try {
    if (typeof file !== 'string' || file.length > MAX_CHARS || sha256Utf16(file) !== OFFLINE_IR_PIN) return;
    const [key, result] = JSON.parse(file, decode) as [string, Success];
    if (key !== offlineKey(options) && key !== offlineKey(options, LEGACY_SYNTAX_VERSION)) return;
    if (result.ok === true && result.document.source === source && compatible(result, options)) return result;
  } catch { /* Do not allow a missing/corrupt/incompatible sidecar to break hydration. */ }
}
