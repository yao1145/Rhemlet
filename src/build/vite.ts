import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Diagnostic } from '../local/types';
import { buildDiagnostic, isRecord, messageOf, normalizePath } from './diagnostics';
import { utf8ByteLength } from './digest';
import { createLocalStandaloneEntrySource, VIRTUAL_HOST_ENTRY, VIRTUAL_HOST_MODULE } from './entry';

/** Minimal Vite peer surface; Vite's own types never enter the public SDK. */
export interface LocalViteApi {
  build(config: unknown): Promise<unknown>;
}

export type LocalViteSource = LocalViteApi | (() => Promise<LocalViteApi>);

const MAX_SCRIPT_BYTES = 32 * 1024 * 1024;
const NODE_BUILTIN_MARKER = 'rhemlet-node-builtin: ';
const NODE_BUILTINS = new Set<string>(builtinModules.flatMap((name) => [name, `node:${name}`]));

const FORBIDDEN_SCRIPT_TOKENS: readonly (readonly [RegExp, string])[] = [
  [/\bimport\s*\.\s*meta\b/, 'import.meta'],
  [/\bimport\s*\(/, 'a dynamic import'],
  [/\bnew\s+(?:(?:window|self|globalThis)\s*\.\s*)?(?:Shared)?Worker\s*\(/, 'a Worker'],
  [/\bimportScripts\s*\(/, 'importScripts()'],
  [/\bnavigator\s*\.\s*serviceWorker\b/, 'a service worker'],
  [/(?<![.\w$])(?:fetch|XMLHttpRequest)\s*\([^)]*\)(?!\s*\{)/, 'a network request'],
  [/\b(?:window|self|globalThis)\s*\.\s*(?:fetch|XMLHttpRequest)\s*\(/, 'a network request'],
  [/(?:from|import)\s*\(?\s*["'](?:https?:)?\/\//, 'a remote module'],
];

function browserSafetyDetail(error: unknown): string | null {
  const message = messageOf(error);
  const index = message.indexOf(NODE_BUILTIN_MARKER);
  if (index < 0) return null;
  const end = message.indexOf('\n', index);
  return message.slice(index + NODE_BUILTIN_MARKER.length, end < 0 ? undefined : end).replace(/\u001b\[[0-9;]*m/g, '');
}

/** Load the optional Vite peer through a dynamic import, or accept an injected facade. */
export async function resolveLocalVite(source: LocalViteSource | undefined, diagnostics: Diagnostic[]): Promise<LocalViteApi | null> {
  let candidate: LocalViteApi | undefined;
  try {
    candidate = typeof source === 'function' ? await source() : source;
  } catch (error) {
    diagnostics.push(buildDiagnostic('local.build.vite', `The Vite facade failed to load: ${messageOf(error)}`));
    return null;
  }
  if (candidate !== undefined) {
    if (!isRecord(candidate) || typeof candidate.build !== 'function') {
      diagnostics.push(buildDiagnostic('local.build.vite', 'The injected Vite facade must expose build(config).'));
      return null;
    }
    return candidate;
  }
  try {
    const module = await import('vite') as { build?: unknown };
    if (typeof module.build !== 'function') {
      diagnostics.push(buildDiagnostic('local.build.vite', 'The installed Vite package does not export build().'));
      return null;
    }
    return module as unknown as LocalViteApi;
  } catch (error) {
    diagnostics.push(buildDiagnostic('local.build.vite', `The optional Vite peer is required to build a standalone bundle: ${messageOf(error)}`));
    return null;
  }
}

function validateOutput(result: unknown, diagnostics: Diagnostic[]): string | null {
  const fail = (message: string) => { diagnostics.push(buildDiagnostic('local.build.script', message)); return null; };
  if (Array.isArray(result) && result.length !== 1) return fail(`Vite produced ${result.length} build outputs; exactly one is required.`);
  const output = Array.isArray(result) ? result[0] : result;
  if (!isRecord(output) || !Array.isArray(output.output)) return fail('Vite did not return a completed single-output build.');

  const files = output.output as unknown[];
  const assets = files.filter((file) => isRecord(file) && file.type === 'asset');
  if (assets.length > 0) {
    const names = assets.map((a) => (isRecord(a) && typeof a.fileName === 'string' ? a.fileName : 'unnamed')).slice(0, 8).join(', ');
    return fail(`The standalone build emitted ${assets.length} asset(s) instead of one inline script (${names}). Pass CSS and files as explicit resources.`);
  }
  const chunks = files.filter((file) => isRecord(file) && file.type === 'chunk');
  if (chunks.length !== 1) return fail(`The standalone build emitted ${chunks.length} chunks; exactly one is required.`);
  const chunk = chunks[0];
  if (!isRecord(chunk) || typeof chunk.code !== 'string') return fail('The standalone build did not return script text.');
  for (const key of ['imports', 'dynamicImports', 'implicitlyLoadedBefore']) {
    const value = Array.isArray(chunk[key]) ? (chunk[key] as unknown[]).filter((name) => name !== chunk.fileName) : chunk[key];
    if (Array.isArray(value) && value.length > 0) {
      return fail(`The standalone script still contains ${key} (${value.length}); it is not self-contained.`);
    }
  }
  if (!chunk.code.trim()) return fail('The standalone script is empty.');
  if (utf8ByteLength(chunk.code) > MAX_SCRIPT_BYTES) return fail(`The standalone script exceeds the ${MAX_SCRIPT_BYTES}-byte budget.`);
  for (const [pattern, label] of FORBIDDEN_SCRIPT_TOKENS) {
    if (pattern.test(chunk.code)) {
      return fail(`The standalone script contains ${label}; offline bundles must not fetch code or resources at runtime.`);
    }
  }
  return chunk.code;
}

export interface BuildStandaloneScriptInput {
  readonly root: string;
  readonly hostEntry: string;
  readonly configKey: string;
}

/** Bundle the explicit host entry into one IIFE script with no chunks or assets. */
export async function buildLocalStandaloneScript(
  input: BuildStandaloneScriptInput,
  vite: LocalViteApi,
  diagnostics: Diagnostic[],
): Promise<string | null> {
  const hostId = normalizePath(input.hostEntry);
  const normalizeId = (id: string): string => normalizePath(id.split('?')[0]);
  const plugin = {
    name: 'rhemlet-standalone-host',
    enforce: 'pre',
    resolveId(id: string, importer?: string): string | null {
      if (id.startsWith('node:') || NODE_BUILTINS.has(id)) {
        throw new Error(`${NODE_BUILTIN_MARKER}"${id}"${importer ? ` (imported by ${importer})` : ''} cannot be bundled for a browser build. Host modules run in the browser; compute build-only paths in the build script or use new URL('.', import.meta.url) for root.`);
      }
      if (id === VIRTUAL_HOST_ENTRY) return `\0${VIRTUAL_HOST_ENTRY}`;
      if (id === VIRTUAL_HOST_MODULE) return hostId;
      if (id.startsWith('file:')) {
        try { return fileURLToPath(id); } catch { return null; }
      }
      return null;
    },
    load: (id: string): string | null => (id === `\0${VIRTUAL_HOST_ENTRY}` ? createLocalStandaloneEntrySource(input.configKey) : null),
    transform(code: string, id: string): { code: string; map: null } | null {
      const normalized = normalizeId(id);
      const kernel = normalized.includes('/@rhemlet/engine/dist-library/') || normalized.includes('/Rhemlet/dist-library/') || normalized.includes('/ReactiveMD/dist-library/');
      if (!kernel && /\bnew\s+(?:(?:window|self|globalThis)\s*\.\s*)?(?:Shared)?Worker\s*\(/.test(code)) {
        throw new Error(`Offline extension modules cannot construct a Worker: ${id}`);
      }
      if (normalized === hostId && code.includes('import.meta.url')) {
        return { code: code.split('import.meta.url').join(JSON.stringify('file:///rhemlet-host.mjs')), map: null };
      }
      return null;
    },
  };
  let result: unknown;
  try {
    result = await vite.build({
      configFile: false,
      root: input.root,
      logLevel: 'silent',
      publicDir: false,
      appType: 'custom',
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        Worker: 'undefined',
        SharedWorker: 'undefined',
        'import.meta.url': JSON.stringify('file:///rhemlet-host.mjs'),
      },
      plugins: [plugin],
      build: {
        write: false,
        emptyOutDir: false,
        copyPublicDir: false,
        modulePreload: false,
        target: 'es2022',
        minify: 'oxc',
        sourcemap: false,
        cssCodeSplit: false,
        assetsInlineLimit: 0,
        rolldownOptions: {
          preserveEntrySignatures: 'strict',
          input: VIRTUAL_HOST_ENTRY,
          output: { format: 'iife', codeSplitting: false, name: 'RhemletStandaloneHost', entryFileNames: 'rhemlet-standalone-host.js' },
        },
      },
    });
  } catch (error) {
    const safety = browserSafetyDetail(error);
    diagnostics.push(safety
      ? buildDiagnostic('local.build.host-browser', `The standalone host is not browser-safe: ${safety}`)
      : buildDiagnostic('local.build.vite', `The Vite build failed: ${messageOf(error)}`));
    return null;
  }
  return validateOutput(result, diagnostics);
}
