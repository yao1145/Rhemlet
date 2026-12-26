import { MAX_LOCAL_HOST_COMPONENTS } from '../contracts/limits';
import { declaresExpressions, readDocumentExpressionOption } from '../sdk/document-expressions';
import { localFontAvailabilityKey } from '../contracts/font-aliases';
import { embeddingKey } from '../local/configuration/embedding';
import { LOCAL_HTML_FLAGS, LOCAL_RECOVERY_STRATEGY_VERSION } from '../local/configuration/option-wire-flags';
import type { LocalCompileOptions } from '../local/types';
import { DEFAULT_CAPABILITY_POLICY } from '../local/configuration/capability-policy';
import type { SemanticCapabilities, SessionAssembly } from '../local/configuration/session-assembly';
export type { SemanticCapabilities, SessionAssembly } from '../local/configuration/session-assembly';
import { invalidConfigKey } from '../sdk/hash';

export const createSessionAssembly = (
  readConfig: SessionAssembly['readConfig'],
  readOptions: SessionAssembly['readOptions'],
  stockDefinition: SessionAssembly['stockDefinition'],
  semantics: SemanticCapabilities,
): SessionAssembly => Object.freeze({
  readConfig, readOptions, stockDefinition, semantics: Object.freeze(semantics),
  compileKey: (options?: LocalCompileOptions) => compileOptionsKey(options, true, readConfig),
  runtimeKey: (options?: LocalCompileOptions) => compileOptionsKey(options, false, readConfig),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const MAX_SIGNATURE_ITEMS = 256;
const MAX_SIGNATURE_NODES = 4096;
const functionIds = new WeakMap<object, number>();
const symbolIds = new Map<symbol, number>();
const unreadableIds = new WeakMap<object, number>();
let serial = 0;

function objectId<K extends object | symbol>(map: WeakMap<object, number> | Map<symbol, number>, key: K): number {
  let id = (map as Map<unknown, number>).get(key);
  if (id === undefined) {
    id = ++serial;
    (map as Map<unknown, number>).set(key, id);
  }
  return id;
}

const unreadableIdentity = (value: unknown): string =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'
    ? `unreadable#${objectId(unreadableIds, value as object)}`
    : `unreadable:${typeof value}:${String(value)}`;

/** Structural signature distinguishing BigInts, cycles and sampled oversized collections. */
function hostComponentsSignature(value: unknown): string {
  const stack: object[] = [];
  let nodes = 0;
  const encode = (input: unknown): string => {
    if (++nodes > MAX_SIGNATURE_NODES) throw new RangeError('signature budget');
    switch (typeof input) {
      case 'string': return `s${JSON.stringify(input)}`;
      case 'number': return `n${Object.is(input, -0) ? '-0' : String(input)}`;
      case 'boolean': return input ? 'b1' : 'b0';
      case 'undefined': return 'u';
      case 'bigint': return `g${input.toString()}`;
      case 'symbol': return `y${objectId(symbolIds, input)}`;
      case 'function': return `f${objectId(functionIds, input)}`;
      default: break;
    }
    if (input === null) return 'null';
    const obj = input as object;
    const ref = stack.indexOf(obj);
    if (ref >= 0) return `r${ref}`;
    stack.push(obj);
    try {
      if (Array.isArray(obj)) {
        const oversize = obj.length > MAX_SIGNATURE_ITEMS;
        const limit = oversize ? Math.min(obj.length, 8) : obj.length;
        const body = Array.from({ length: limit }, (_, i) => encode(obj[i])).join(',');
        return `a${oversize ? '#' : ''}${obj.length}[${body}${limit ? ',' : ''}]`;
      }
      const keys = Object.keys(obj);
      if (keys.length > MAX_SIGNATURE_ITEMS) {
        return `o#${keys.length}{${keys.slice(0, 8).map(encode).join(',')}${keys.length ? ',' : ''}}`;
      }
      keys.sort();
      return `o{${keys.map((k) => `${encode(k)}:${encode((obj as Record<string, unknown>)[k])}`).join(',')}${keys.length ? ',' : ''}}`;
    } finally {
      stack.pop();
    }
  };
  try { return encode(value); } catch { return unreadableIdentity(value); }
}

const triFlag = (value: unknown, missing = '-'): string =>
  value === undefined ? missing : value === true ? '1' : value === false ? '0' : '!';

export function compileOptionsKey(options: LocalCompileOptions | undefined, includeCapabilities: boolean, readLocalConfig: SessionAssembly['readConfig']): string {
  const opts = options ?? {};
  if (!isRecord(opts)) return 'invalid';
  const flags = includeCapabilities
    ? LOCAL_HTML_FLAGS.map((flag) => triFlag(Object.hasOwn(opts, flag) ? opts[flag] : undefined, DEFAULT_CAPABILITY_POLICY[flag] ? '1' : '0')).join('')
    : '';
  let limitsKey = '';
  if (Object.hasOwn(opts, 'limits')) {
    const limits = opts.limits;
    if (limits === undefined) limitsKey = 'default';
    else if (!isRecord(limits)) limitsKey = 'invalid';
    else {
      const part = (name: string) => (!Object.hasOwn(limits, name) || limits[name] === undefined ? 'default' : String(limits[name]));
      limitsKey = ['maxSyntaxNodes', 'maxParseWork', 'maxMarkdownDepth', 'maxRawBodyChars'].map(part).join(':');
    }
  }
  let hostSignature = '';
  if (Object.hasOwn(opts, 'hostComponents') && opts.hostComponents !== undefined) {
    const hc = opts.hostComponents;
    try {
      if (Array.isArray(hc)) {
        if (hc.length > 0) {
          hostSignature = hc.length > MAX_LOCAL_HOST_COMPONENTS
            ? `:hosts=oversize:${hc.length}`
            : `:hosts=${hostComponentsSignature(hc)}`;
        }
      } else {
        hostSignature = `:hosts=${hostComponentsSignature(hc)}`;
      }
    } catch {
      hostSignature = `:hosts=${unreadableIdentity(hc)}`;
    }
  }
  const breaks = triFlag(Object.hasOwn(opts, 'markdownBreaks') ? opts.markdownBreaks : undefined);
  const rawStrict = Object.hasOwn(opts, 'strict') ? opts.strict : undefined;
  const strict = rawStrict === undefined || rawStrict === true ? 'strict=1'
    : rawStrict === false ? `strict=0:recovery=${LOCAL_RECOVERY_STRATEGY_VERSION}` : 'strict=!';
  let configKey = '';
  if (Object.hasOwn(opts, 'config') && opts.config !== undefined) {
    try {
      const config = readLocalConfig(opts.config);
      const fonts = includeCapabilities ? localFontAvailabilityKey(config) : '';
      configKey = `:config=${config.key}${fonts ? `:fonts=${fonts}` : ''}`;
    } catch {
      configKey = `:config=${invalidConfigKey(opts.config)}`;
    }
  }
  const embedding = includeCapabilities && Object.hasOwn(opts, 'embedding') ? embeddingKey(opts.embedding) : '';
  const key = `${flags}:${limitsKey}:${breaks}:${strict}${hostSignature}${configKey}${embedding}`;
  if (!declaresExpressions(opts)) return key;
  try {
    const contract = readDocumentExpressionOption(opts);
    return contract ? key + ':document-expressions=' + contract.key : key;
  } catch {
    return key + ':document-expressions=invalid';
  }
}
