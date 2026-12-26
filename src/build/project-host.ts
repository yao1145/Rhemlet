import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Diagnostic } from '../local/types';
import { readLocalFontAliases, type LocalFontAliases } from '../contracts/font-aliases';
import type { LocalReactHost } from '../react/package';
import {
  discoverDirectories, type DirectoryDiscovery, type DiscoveredPlugin, type DiscoveredTheme,
} from '../vite/discovery';
import {
  createDirectoryRegistration, mergeDiscoveredAssets, type DirectoryRegistrationSource,
} from '../vite/registration';
import { buildDiagnostic, isInside, isRecord, LocalBuildError, messageOf, normalizePath, sortedUnique } from './diagnostics';
import { buildLocalStandaloneBundle, type LocalStandaloneBuild } from './index';
import type { LocalBuildAsset } from './resources';
import { resolveLocalVite, type LocalViteApi, type LocalViteSource } from './vite';

export interface LocalProjectDiscoveryOptions {
  readonly themeDir?: string;
  readonly pluginDir?: string;
}

export interface LocalProjectDiscovery {
  readonly projectRoot: string;
  readonly pluginDir: string;
  readonly themeDir: string;
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly plugins: readonly DiscoveredPlugin[];
  readonly themes: readonly DiscoveredTheme[];
  readonly assets: readonly LocalBuildAsset[];
}

interface CommonHostBuildOptions {
  readonly projectRoot: string;
  readonly cacheDir?: string;
  readonly includeWebviewBundle?: boolean;
  readonly includeStandaloneBundle?: boolean;
  readonly vite?: LocalViteSource;
  /** Optional resolver mapping external bare specifiers to file paths or `file:` URLs. */
  readonly resolveExternal?: (specifier: string) => string | null;
}

export interface LocalProjectHostDirectoryOptions extends CommonHostBuildOptions {
  readonly themeDir?: string;
  readonly pluginDir?: string;
  readonly defaultPreset?: boolean | 'minimal';
  readonly fonts?: LocalFontAliases;
  readonly extensions?: never;
}

export interface LocalProjectHostManualOptions extends CommonHostBuildOptions {
  readonly extensions: string;
  readonly themeDir?: never;
  readonly pluginDir?: never;
  readonly defaultPreset?: never;
  readonly fonts?: never;
}

export type LocalProjectHostBuildOptions = LocalProjectHostDirectoryOptions | LocalProjectHostManualOptions;

export interface LocalProjectHostBuild {
  readonly mode: 'directories' | 'manual';
  readonly projectRoot: string;
  readonly host: LocalReactHost;
  readonly discovery?: LocalProjectDiscovery;
  readonly watchFiles: readonly string[];
  readonly webviewBundle?: string;
  readonly standaloneBundle?: LocalStandaloneBuild;
  readonly standaloneDiagnostics?: readonly Diagnostic[];
}

const VIRTUAL_REGISTRATION = 'virtual:rhemlet/registration';
const VIRTUAL_NODE_HOST = 'virtual:rhm-node-host';
const VIRTUAL_WEBVIEW_HOST = 'virtual:rhm-webview-host';
const RESOLVED = (id: string): string => `\0${id}`;
const EXTERNAL_PACKAGE = /^(?:@rhemlet\/engine|react|react-dom)(?:\/|$)/;
const DEFAULT_THEME_DIR = 'theme';
const DEFAULT_PLUGIN_DIR = 'plugin';

const WEBVIEW_EXTERNAL_EXACT = new Set([
  'react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client',
  '@rhemlet/engine', '@rhemlet/engine/react', '@rhemlet/engine/react/runtime', '@rhemlet/engine/react/minimal',
  '@rhemlet/engine/react/unstyled', '@rhemlet/engine/sdk', '@rhemlet/engine/contracts',
  '@rhemlet/engine/presets/default', '@rhemlet/engine/presets/minimal', '@rhemlet/engine/presets/minimal/react',
  '@rhemlet/engine/runtime', '@rhemlet/engine/runtime/browser',
]);

const isWebviewExternal = (id: string): boolean => WEBVIEW_EXTERNAL_EXACT.has(id) || id.startsWith('@rhemlet/engine/plugins/');
const canonicalPath = async (file: string): Promise<string> => realpath(resolve(file)).catch(() => resolve(file));

function readRelativePath(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`buildLocalProjectHost ${key} must be a non-empty relative path.`);
  }
  const trimmed = value.trim();
  const normalized = normalizePath(trimmed);
  if (/^[a-z]+:\/\//i.test(trimmed) || normalized.startsWith('//') || isAbsolute(trimmed)
    || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')) {
    throw new TypeError(`buildLocalProjectHost ${key} must be a relative path inside projectRoot.`);
  }
  return trimmed;
}

async function resolveProjectEntry(projectRoot: string, entry: string): Promise<string> {
  const candidate = resolve(projectRoot, readRelativePath(entry, 'extensions'));
  if (!isInside(projectRoot, candidate)) {
    throw new Error(`Project extensions entry "${entry}" resolves outside the project root.`);
  }
  if (!existsSync(candidate)) return candidate;
  const real = await realpath(candidate);
  if (!isInside(projectRoot, real)) {
    throw new Error(`Project extensions entry "${entry}" resolves outside the project root through a symbolic link.`);
  }
  return real;
}

interface PackageLocation {
  readonly root: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

let cachedPackage: PackageLocation | null | undefined;
const currentModuleFileUrl = (): string | null => {
  try { return typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:') ? import.meta.url : null; }
  catch { return null; }
};

function locateRhemletPackage(): PackageLocation | null {
  if (cachedPackage !== undefined) return cachedPackage;
  const moduleUrl = currentModuleFileUrl();
  if (!moduleUrl) return (cachedPackage = null);
  let directory: string;
  try { directory = dirname(fileURLToPath(moduleUrl)); }
  catch { return (cachedPackage = null); }
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(directory, 'package.json');
    if (existsSync(candidate)) {
      try {
        const metadata = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; exports?: unknown };
        if (metadata.name === '@rhemlet/engine' && isRecord(metadata.exports)) {
          return (cachedPackage = { root: directory, exports: metadata.exports });
        }
      } catch { /* Continue walking toward the package root. */ }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return (cachedPackage = null);
}

function resolvePackageExport(pkg: PackageLocation, specifier: string): string | null {
  const target = pkg.exports[specifier === '@rhemlet/engine' ? '.' : `./${specifier.slice('@rhemlet/engine/'.length)}`];
  const rel = typeof target === 'string' ? target : isRecord(target) && typeof target.import === 'string' ? target.import : null;
  return rel ? pathToFileURL(resolve(pkg.root, rel)).href : null;
}

function resolveExternalModuleUrl(
  specifier: string,
  projectRoot: string,
  customResolver?: (specifier: string) => string | null,
): string | null {
  if (customResolver) {
    const custom = customResolver(specifier);
    if (custom !== null) return custom.startsWith('file:') ? custom : isAbsolute(custom) ? pathToFileURL(custom).href : custom;
  }
  const projectPackage = join(projectRoot, 'package.json');
  if (specifier === '@rhemlet/engine' || specifier.startsWith('@rhemlet/engine/')) {
    const own = locateRhemletPackage();
    const fromOwn = own ? resolvePackageExport(own, specifier) : null;
    if (fromOwn) return fromOwn;
    try {
      const req = createRequire(projectPackage);
      try {
        const pkgJsonPath = req.resolve('@rhemlet/engine/package.json');
        const metadata = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { exports?: unknown };
        const fromPkg = isRecord(metadata.exports) ? resolvePackageExport({ root: dirname(pkgJsonPath), exports: metadata.exports }, specifier) : null;
        if (fromPkg) return fromPkg;
      } catch { /* Fall back to direct Node resolution. */ }
      return pathToFileURL(req.resolve(specifier)).href;
    } catch { return null; }
  }
  for (const anchor of [projectPackage, currentModuleFileUrl()].filter((v): v is string => v !== null)) {
    try { return pathToFileURL(createRequire(anchor).resolve(specifier)).href; }
    catch { /* Try the next anchor. */ }
  }
  return null;
}

function readSingleChunk(result: unknown, label: string): string {
  if (Array.isArray(result) || !isRecord(result) || !Array.isArray(result.output)) {
    throw new Error(`Unexpected Rhemlet ${label} build output.`);
  }
  const files = result.output as unknown[];
  const chunks = files.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'chunk');
  if (chunks.length !== 1 || files.length !== 1 || typeof chunks[0].code !== 'string') {
    throw new Error(`The Rhemlet ${label} must build to one single module.`);
  }
  return chunks[0].code;
}

async function toDiscoverySummary(
  projectRoot: string,
  raw: DirectoryDiscovery,
  options: LocalProjectDiscoveryOptions,
): Promise<LocalProjectDiscovery> {
  const themeDir = await canonicalPath(resolve(projectRoot, options.themeDir ?? DEFAULT_THEME_DIR));
  const pluginDir = await canonicalPath(resolve(projectRoot, options.pluginDir ?? DEFAULT_PLUGIN_DIR));
  return Object.freeze({
    projectRoot: normalizePath(projectRoot),
    pluginDir: normalizePath(pluginDir),
    themeDir: normalizePath(themeDir),
    directories: Object.freeze(raw.directories.map(normalizePath)),
    files: Object.freeze(raw.files.map(normalizePath)),
    plugins: raw.plugins,
    themes: raw.themes,
    assets: raw.assets,
  });
}

/** Discover `theme/` and `plugin/` extensions inside a trusted project root. */
export async function discoverLocalProjectExtensions(
  projectRoot: string,
  options: LocalProjectDiscoveryOptions = {},
): Promise<LocalProjectDiscovery> {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    throw new TypeError('discoverLocalProjectExtensions requires a project root path.');
  }
  const root = await canonicalPath(projectRoot);
  return toDiscoverySummary(root, await discoverDirectories(root, options), options);
}

interface ValidatedMode {
  readonly kind: 'directories' | 'manual';
  readonly entry?: string;
  readonly themeDir?: string;
  readonly pluginDir?: string;
  readonly defaultPreset?: boolean | 'minimal';
  readonly fonts?: LocalFontAliases;
}

function validateBuildOptions(options: LocalProjectHostBuildOptions): ValidatedMode {
  if (!isRecord(options)) throw new TypeError('buildLocalProjectHost options must be an object.');
  if (typeof options.projectRoot !== 'string' || !options.projectRoot.trim()) {
    throw new TypeError('buildLocalProjectHost requires a projectRoot path.');
  }
  const record = options as unknown as Record<string, unknown>;
  const has = (key: string) => Object.hasOwn(record, key) && record[key] !== undefined;
  if (has('extensions') && (has('themeDir') || has('pluginDir') || has('defaultPreset') || has('fonts'))) {
    throw new TypeError('buildLocalProjectHost options cannot mix "extensions" with "themeDir", "pluginDir", "defaultPreset" or "fonts".');
  }
  if (has('defaultPreset') && typeof record.defaultPreset !== 'boolean' && record.defaultPreset !== 'minimal') {
    throw new TypeError('buildLocalProjectHost defaultPreset must be a boolean or "minimal".');
  }
  if (has('extensions')) return { kind: 'manual', entry: readRelativePath(record.extensions, 'extensions') };
  const fonts = readLocalFontAliases(record.fonts, 'buildLocalProjectHost fonts');
  return {
    kind: 'directories',
    ...(has('themeDir') ? { themeDir: readRelativePath(record.themeDir, 'themeDir') } : {}),
    ...(has('pluginDir') ? { pluginDir: readRelativePath(record.pluginDir, 'pluginDir') } : {}),
    ...(has('defaultPreset') ? { defaultPreset: record.defaultPreset as boolean | 'minimal' } : {}),
    ...(fonts ? { fonts } : {}),
  };
}

async function buildHostArtifact(
  projectRoot: string,
  target: 'node' | 'webview',
  source: { readonly entryRoot?: string; readonly manualEntry?: string; readonly registration?: DirectoryRegistrationSource; readonly watchFiles?: Set<string>; readonly resolveExternal?: (specifier: string) => string | null },
  vite: LocalViteApi,
): Promise<string> {
  const { registration, manualEntry, entryRoot, watchFiles, resolveExternal } = source;
  const virtualId = target === 'node' ? VIRTUAL_NODE_HOST : VIRTUAL_WEBVIEW_HOST;
  const entry = registration ? VIRTUAL_REGISTRATION : normalizePath(manualEntry ?? '');
  const result = await vite.build({
    root: projectRoot,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    ...(target === 'node' ? { ssr: { noExternal: true } } : { appType: 'custom', define: { 'process.env.NODE_ENV': JSON.stringify('production') } }),
    oxc: { jsx: { development: false } },
    plugins: [{
      name: `rhemlet-project-${target}-host`,
      enforce: 'pre',
      resolveId(id: string) {
        if (id === virtualId) return RESOLVED(virtualId);
        if (registration && id === VIRTUAL_REGISTRATION) return RESOLVED(VIRTUAL_REGISTRATION);
        if (target === 'node' && EXTERNAL_PACKAGE.test(id)) {
          const resolved = resolveExternalModuleUrl(id, projectRoot, resolveExternal);
          if (resolved) return { id: resolved, external: true };
        }
        if (target === 'webview' && isWebviewExternal(id)) return { id, external: true };
        return null;
      },
      load(id: string) {
        if (registration && id === RESOLVED(VIRTUAL_REGISTRATION)) return registration.forExport();
        if (id !== RESOLVED(virtualId)) return null;
        return target === 'node'
          ? `import { host } from ${JSON.stringify(entry)};\nexport { host };\nexport const { config, reactConfig, resources, notices } = host;\nexport const root = ${JSON.stringify(entryRoot)};\nexport const allowlist = [root];`
          : `import { host } from ${JSON.stringify(entry)};\nconst payload = Object.freeze({ host, config: host.config, reactConfig: host.reactConfig, resources: host.resources, css: host.css, notices: host.notices });\nglobalThis.__RHM_PROJECT_HOST__ = payload;\nif (typeof globalThis.__RHM_ON_PROJECT_HOST__ === 'function') globalThis.__RHM_ON_PROJECT_HOST__(payload);`;
      },
      ...(watchFiles ? { moduleParsed: (info: { id: string }) => { if (!info.id.startsWith('\0')) watchFiles.add(normalizePath(info.id.split('?')[0])); } } : {}),
    }],
    build: target === 'node'
      ? { write: false, ssr: true, minify: false, rolldownOptions: { input: virtualId, output: { format: 'es', codeSplitting: false } } }
      : {
          write: false, emptyOutDir: false, copyPublicDir: false, modulePreload: false,
          target: 'es2022', minify: 'oxc', sourcemap: false, cssCodeSplit: false,
          rolldownOptions: {
            input: virtualId,
            external: (id: string) => isWebviewExternal(id),
            output: { format: 'iife', codeSplitting: false, name: 'RhemletProjectHost', globals: (id: string) => `globalThis.__RHM_WEBVIEW_MODULES__[${JSON.stringify(id)}]` },
          },
        },
  });
  return readSingleChunk(result, target === 'node' ? 'project host' : 'webview host bundle');
}

/** Build a trusted project's Rhemlet host outside the Vite dev server lifecycle. */
export async function buildLocalProjectHost(options: LocalProjectHostBuildOptions): Promise<LocalProjectHostBuild> {
  const mode = validateBuildOptions(options);
  const projectRoot = await canonicalPath(options.projectRoot);
  const diagnostics: Diagnostic[] = [];
  const vite = await resolveLocalVite(options.vite, diagnostics);
  if (!vite) throw new LocalBuildError('The project host build could not load Vite.', diagnostics);

  let discovery: LocalProjectDiscovery | undefined;
  let registration: DirectoryRegistrationSource | undefined;
  let manualEntry: string | undefined;
  const watchFiles = new Set<string>();

  if (mode.kind === 'directories') {
    const raw = await discoverDirectories(projectRoot, {
      ...(mode.themeDir === undefined ? {} : { themeDir: mode.themeDir }),
      ...(mode.pluginDir === undefined ? {} : { pluginDir: mode.pluginDir }),
    });
    discovery = await toDiscoverySummary(projectRoot, raw, mode);
    for (const file of discovery.files) watchFiles.add(file);
    registration = createDirectoryRegistration(raw, 'project-host', { defaultPreset: mode.defaultPreset, fonts: mode.fonts });
  } else {
    manualEntry = await resolveProjectEntry(projectRoot, mode.entry as string);
    watchFiles.add(normalizePath(manualEntry));
  }

  const baseTemp = options.cacheDir ? resolve(options.cacheDir) : tmpdir();
  if (options.cacheDir) await mkdir(baseTemp, { recursive: true });
  const tempDir = await mkdtemp(join(baseTemp, 'rhm-project-host-'));
  try {
    const hostCode = await buildHostArtifact(projectRoot, 'node', {
      entryRoot: tempDir, manualEntry, registration, watchFiles, resolveExternal: options.resolveExternal,
    }, vite);
    const hostEntry = join(tempDir, 'index.mjs');
    await writeFile(hostEntry, hostCode, 'utf8');

    const loaded = await import(pathToFileURL(hostEntry).href) as { host?: LocalReactHost };
    if (!loaded.host || typeof loaded.host !== 'object') {
      throw new Error('The built project host module did not export a valid "host".');
    }
    const webviewBundle = options.includeWebviewBundle
      ? await buildHostArtifact(projectRoot, 'webview', { manualEntry, registration }, vite)
      : undefined;

    let standaloneBundle: LocalStandaloneBuild | undefined;
    let standaloneDiagnostics: readonly Diagnostic[] | undefined;
    if (options.includeStandaloneBundle) {
      try {
        const built = await buildLocalStandaloneBundle({ entry: hostEntry, vite });
        standaloneBundle = discovery ? mergeDiscoveredAssets(built, discovery.assets) : built;
      } catch (error) {
        if (error instanceof LocalBuildError && error.diagnostics.length > 0
          && error.diagnostics.every((item) => item.code === 'local.extension.export-capability')) {
          standaloneDiagnostics = error.diagnostics;
        } else {
          throw error;
        }
      }
    }
    return Object.freeze({
      mode: mode.kind,
      projectRoot: normalizePath(projectRoot),
      host: loaded.host,
      ...(discovery ? { discovery } : {}),
      watchFiles: Object.freeze(sortedUnique(watchFiles)),
      ...(webviewBundle !== undefined ? { webviewBundle } : {}),
      ...(standaloneBundle !== undefined ? { standaloneBundle } : {}),
      ...(standaloneDiagnostics !== undefined ? { standaloneDiagnostics } : {}),
    });
  } catch (error) {
    if (error instanceof LocalBuildError) throw error;
    throw new LocalBuildError(`The project host build failed: ${messageOf(error)}`, [buildDiagnostic('local.build.vite', messageOf(error))]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
