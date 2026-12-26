import type { LocalCompileOptions } from '../../local/types';
import { declaresExpressions, declarationOptions, readDocumentExpressionOption } from '../../sdk/document-expressions';
import { MAX_LOCAL_HOST_COMPONENTS, MAX_LOCAL_HOST_ENUM_VALUES } from '../../contracts/limits';
import { LOCAL_HTML_FLAGS } from '../../local/configuration/option-wire-flags';
import type { SessionAssembly } from '../../local/configuration/session-assembly';
import { readEmbedding } from '../../local/configuration/embedding';
import type { LocalIncrementalStats } from '../core/session/worker-session';

export const LOCAL_COMPILE_DELAY_MS = 150;
export const LOCAL_COMPILE_PREPARATION_DELAY_MS = 200;

const LIMIT_KEYS = ['maxSyntaxNodes', 'maxParseWork', 'maxMarkdownDepth', 'maxRawBodyChars'] as const;
const SCALAR_KEYS = ['markdownBreaks', 'sourcePhase', 'strict'] as const;
const ISLAND_KEYS = ['includeCodeBlocks', 'locale', 'staticMode'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function pickOwn(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(source, key)) out[key] = source[key];
  return out;
}

export const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
export const now = (): number => typeof performance !== 'undefined' ? performance.now() : Date.now();
export const safeDuration = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

export function compilePhaseMetrics(stats: Partial<LocalIncrementalStats>) {
  const { parseMs, semanticMs, reuseMs, rebuildMs } = stats.stages ?? {};
  return {
    ...(stats.backend && { backend: stats.backend }),
    ...(stats.route && { route: stats.route }),
    ...(stats.fallbackReason && { fallbackReason: stats.fallbackReason }),
    ...(stats.syntaxFallback && { syntaxFallback: stats.syntaxFallback }),
    ...(stats.fallbackCodeUnits !== undefined && { fallbackCodeUnits: stats.fallbackCodeUnits }),
    ...(stats.compiledBlocks !== undefined && { compiledBlocks: stats.compiledBlocks }),
    ...(stats.reusedBlocks !== undefined && { reusedBlocks: stats.reusedBlocks }),
    ...(parseMs !== undefined && { parseMs: safeDuration(parseMs) }),
    ...(semanticMs !== undefined && { semanticMs: safeDuration(semanticMs) }),
    ...(reuseMs !== undefined && { reuseMs: safeDuration(reuseMs) }),
    ...(rebuildMs !== undefined && { rebuildMs: safeDuration(rebuildMs) }),
  };
}

function snapshotHostComponents(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  if (value.length > MAX_LOCAL_HOST_COMPONENTS) return new Array<unknown>(MAX_LOCAL_HOST_COMPONENTS + 1);
  return value.map((entry) => {
    if (!isObject(entry)) return entry;
    if (!isObject(entry.props)) return { ...entry, props: entry.props };
    const propsCopy: Record<string, unknown> = {};
    for (const [name, prop] of Object.entries(entry.props)) {
      propsCopy[name] = isObject(prop)
        ? { ...prop, ...(Array.isArray(prop.enum) && prop.enum.length <= MAX_LOCAL_HOST_ENUM_VALUES && { enum: [...prop.enum] }) }
        : prop;
    }
    return { ...entry, props: propsCopy };
  });
}

/** Snapshot routing, budget, and host component options; preserve invalid values for diagnostics. */
export function snapshotWorkerOptions(
  assembly: Pick<SessionAssembly, 'readConfig'>,
  options: LocalCompileOptions | undefined,
): LocalCompileOptions | undefined {
  if (options === undefined) return undefined;
  try {
    if (!isObject(options)) return options;
    const copy = pickOwn(options, [...LOCAL_HTML_FLAGS, ...SCALAR_KEYS]);
    if (Object.hasOwn(options, 'htmlIslands')) {
      const islands = options.htmlIslands;
      if (typeof islands === 'boolean' || islands === undefined) copy.htmlIslands = islands;
      else if (isObject(islands)) copy.htmlIslands = pickOwn(islands, ISLAND_KEYS);
    }
    if (Object.hasOwn(options, 'embedding')) copy.embedding = options.embedding === undefined ? undefined : readEmbedding(options.embedding);
    if (Object.hasOwn(options, 'limits')) copy.limits = isObject(options.limits) ? pickOwn(options.limits, LIMIT_KEYS) : options.limits;
    if (Object.hasOwn(options, 'hostComponents')) copy.hostComponents = snapshotHostComponents(options.hostComponents);
    if (declaresExpressions(options)) {
      try { Object.assign(copy, declarationOptions(readDocumentExpressionOption(options))); }
      catch { copy.documentExpressions = null; }
    }
    if (Object.hasOwn(options, 'config')) {
      try { copy.config = assembly.readConfig(options.config); }
      catch { copy.config = options.config; }
    }
    return copy as unknown as LocalCompileOptions;
  } catch {
    return options;
  }
}

function limitsKeyPart(options: LocalCompileOptions | undefined): string {
  try {
    if (!isObject(options) || !isObject(options.limits)) return '';
    const { limits } = options;
    return LIMIT_KEYS.slice(1).map((k) =>
      Object.hasOwn(limits, k) && limits[k] !== undefined ? `:${typeof limits[k]}:${String(limits[k])}` : ':-',
    ).join('');
  } catch { return ':unreadable'; }
}

function htmlIslandsKeyPart(options: LocalCompileOptions | undefined): string {
  try {
    const islands = isObject(options) ? options.htmlIslands : undefined;
    if (islands === true) return ':hi=1';
    if (isObject(islands)) return `:hi=${islands.includeCodeBlocks !== false ? 1 : 0}:${String(islands.locale ?? 'en')}:${islands.staticMode ? 1 : 0}`;
    return '';
  } catch { return ''; }
}

export function workerOptionsKey(
  assembly: Pick<SessionAssembly, 'compileKey'>,
  options: LocalCompileOptions | undefined,
): string {
  let base = assembly.compileKey(options);
  if (base === 'invalid') {
    try { base = `invalid:${JSON.stringify(options)}`; }
    catch { base = 'invalid'; }
  }
  return `${base}${limitsKeyPart(options)}${htmlIslandsKeyPart(options)}`;
}
