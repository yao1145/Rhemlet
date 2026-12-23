import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Diagnostic } from '../local/types';
import { readLocalFontAliases, type LocalFontAliases } from '../contracts/font-aliases';
import type { LocalReactHost } from '../react/package';
import {
  discoverDirectories,
  type DiscoveredPlugin,
  type DiscoveredTheme,
} from '../vite/discovery';
import {
  createDirectoryRegistration,
  mergeDiscoveredAssets,
  type DirectoryRegistrationSource,
} from '../vite/registration';
import { buildDiagnostic, LocalBuildError } from './diagnostics';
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

export interface LocalProjectHostDirectoryOptions {
  readonly projectRoot: string;
  readonly themeDir?: string;
  readonly pluginDir?: string;
  readonly defaultPreset?: boolean | 'minimal';
  readonly fonts?: LocalFontAliases;
  readonly extensions?: never;
  readonly cacheDir?: string;
  readonly includeWebviewBundle?: boolean;
  readonly includeStandaloneBundle?: boolean;
  readonly vite?: LocalViteSource;
  /** Optional resolver mapping external bare specifiers to file paths or `file:` URLs. */
  readonly resolveExternal?: (specifier: string) => string | null;
}

export interface LocalProjectHostManualOptions {
  readonly projectRoot: string;
  readonly extensions: string;
  readonly themeDir?: never;
  readonly pluginDir?: never;
  readonly defaultPreset?: never;
  readonly fonts?: never;
  readonly cacheDir?: string;
  readonly includeWebviewBundle?: boolean;
  readonly includeStandaloneBundle?: boolean;
  readonly vite?: LocalViteSource;
  /** Optional resolver mapping external bare specifiers to file paths or `file:` URLs. */
  readonly resolveExternal?: (specifier: string) => string | null;
}

export type LocalProjectHostBuildOptions =
  | LocalProjectHostDirectoryOptions
  | LocalProjectHostManualOptions;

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

const VIRTUAL_REGISTRATION = 'virtual:reactive-md/registration';
const VIRTUAL_NODE_HOST = 'virtual:rmd-node-host';
const VIRTUAL_WEBVIEW_HOST = 'virtual:rmd-webview-host';
const RESOLVED = (id: string): string => `\0${id}`;
const EXTERNAL_PACKAGE = /^(?:reactive-md|react|react-dom)(?:\/|$)/;
const DEFAULT_THEME_DIR = 'theme';
const DEFAULT_PLUGIN_DIR = 'plugin';

const WEBVIEW_EXTERNAL_EXACT = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  'reactive-md',
  'reactive-md/react',
  'reactive-md/react/runtime',
  'reactive-md/react/minimal',
  'reactive-md/react/unstyled',
  'reactive-md/sdk',
  'reactive-md/contracts',
  'reactive-md/presets/default',
  'reactive-md/presets/minimal',
  'reactive-md/presets/minimal/react',
  'reactive-md/runtime',
  'reactive-md/runtime/browser',
]);

function normalize(file: string): string {
  return file.replaceAll('\\', '/');
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

function isWebviewExternal(id: string): boolean {
  return WEBVIEW_EXTERNAL_EXACT.has(id) || id.startsWith('reactive-md/plugins/');
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareCodeUnits);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function canonicalPath(file: string): Promise<string> {
  const normalized = resolve(file);
  try {
    return await realpath(normalized);
  } catch {
    return normalized;
  }
}

function readRelativePath(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`buildLocalProjectHost ${key} must be a non-empty relative path.`);
  }
  const trimmed = value.trim();
  const normalized = normalize(trimmed);
  if (/^[a-z]+:\/\//i.test(trimmed)
    || normalized.startsWith('//')
    || isAbsolute(trimmed)
    || normalized.startsWith('/')
    || /^[A-Za-z]:\//.test(normalized)
    || normalized.split('/').includes('..')) {
    throw new TypeError(`buildLocalProjectHost ${key} must be a relative path inside projectRoot.`);
  }
  return trimmed;
}

async function resolveProjectEntry(projectRoot: string, entry: string): Promise<string> {
  const relativeEntry = readRelativePath(entry, 'extensions');
  const candidate = resolve(projectRoot, relativeEntry);
  if (!isInside(projectRoot, candidate)) {
    throw new Error(`Project extensions entry "${entry}" resolves outside the project root.`);
  }
  if (existsSync(candidate)) {
    const real = await realpath(candidate);
    if (!isInside(projectRoot, real)) {
      throw new Error(`Project extensions entry "${entry}" resolves outside the project root through a symbolic link.`);
    }
    return real;
  }
  return candidate;
}

interface PackageLocation {
  readonly root: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

let cachedPackage: PackageLocation | null | undefined;

function currentModuleFileUrl(): string | null {
  try {
    const url = import.meta?.url;
    return typeof url === 'string' && url.startsWith('file:') ? url : null;
  } catch {
    return null;
  }
}

function locateReactiveMdPackage(): PackageLocation | null {
  if (cachedPackage !== undefined) return cachedPackage;
  const moduleUrl = currentModuleFileUrl();
  if (!moduleUrl) {
    cachedPackage = null;
    return null;
  }
  let directory: string;
  try {
    directory = dirname(fileURLToPath(moduleUrl));
  } catch {
    cachedPackage = null;
    return null;
  }
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(directory, 'package.json');
    if (existsSync(candidate)) {
      try {
        const metadata = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; exports?: unknown };
        if (metadata.name === 'reactive-md' && isRecord(metadata.exports)) {
          cachedPackage = { root: directory, exports: metadata.exports };
          return cachedPackage;
        }
      } catch { /* Continue walking toward the package root. */ }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  cachedPackage = null;
  return null;
}

function resolvePackageExport(pkg: PackageLocation, specifier: string): string | null {
  const subpath = specifier === 'reactive-md' ? '.' : `./${specifier.slice('reactive-md/'.length)}`;
  const target = pkg.exports[subpath];
  if (typeof target === 'string') return pathToFileURL(resolve(pkg.root, target)).href;
  if (isRecord(target) && typeof target.import === 'string') {
    return pathToFileURL(resolve(pkg.root, target.import)).href;
  }
  return null;
}

function resolveExternalModuleUrl(
  specifier: string,
  projectRoot: string,
  customResolver?: (specifier: string) => string | null,
): string | null {
  if (customResolver) {
    const custom = customResolver(specifier);
    if (custom !== null) {
      if (custom.startsWith('file:')) return custom;
      return isAbsolute(custom) ? pathToFileURL(custom).href : custom;
    }
  }
  const projectPackage = join(projectRoot, 'package.json');
  if (specifier === 'reactive-md' || specifier.startsWith('reactive-md/')) {
    const ownPackage = locateReactiveMdPackage();
    if (ownPackage) {
      const resolved = resolvePackageExport(ownPackage, specifier);
      if (resolved) return resolved;
    }
    try {
      const req = createRequire(projectPackage);
      try {
        const pkgJsonPath = req.resolve('reactive-md/package.json');
        const metadata = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { exports?: unknown };
        if (isRecord(metadata.exports)) {
          const resolved = resolvePackageExport({ root: dirname(pkgJsonPath), exports: metadata.exports }, specifier);
          if (resolved) return resolved;
        }
      } catch { /* Fall back to direct Node resolution. */ }
      return pathToFileURL(req.resolve(specifier)).href;
    } catch {
      return null;
    }
  }
  const anchors = [projectPackage];
  const moduleUrl = currentModuleFileUrl();
  if (moduleUrl) anchors.push(moduleUrl);
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      return pathToFileURL(req.resolve(specifier)).href;
    } catch { /* Try the next resolution anchor. */ }
  }
  return null;
}

function readSingleChunk(result: unknown, label: string): string {
  if (Array.isArray(result) || !isRecord(result) || !Array.isArray(result.output)) {
    throw new Error(`Unexpected ReactiveMD ${label} build output.`);
  }
  const files = result.output as unknown[];
  const chunks = files.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'chunk');
  if (chunks.length !== 1 || files.length !== 1 || typeof chunks[0].code !== 'string') {
    throw new Error(`The ReactiveMD ${label} must build to one single module.`);
  }
  return chunks[0].code;
}

/**
 * Discover `theme/` and `plugin/` extensions inside a trusted project root.
 * Reuses the same scanner, budgets, symlink checks and CSS inlining as the Vite adapter.
 */
export async function discoverLocalProjectExtensions(
  projectRoot: string,
  options: LocalProjectDiscoveryOptions = {},
): Promise<LocalProjectDiscovery> {
  if (typeof projectRoot !== 'string' || projectRoot.trim().length === 0) {
    throw new TypeError('discoverLocalProjectExtensions requires a project root path.');
  }
  const root = await canonicalPath(projectRoot);
  const discovery = await discoverDirectories(root, options);
  const themeDir = await canonicalPath(resolve(root, options.themeDir ?? DEFAULT_THEME_DIR));
  const pluginDir = await canonicalPath(resolve(root, options.pluginDir ?? DEFAULT_PLUGIN_DIR));
  return Object.freeze({
    projectRoot: normalize(root),
    pluginDir: normalize(pluginDir),
    themeDir: normalize(themeDir),
    directories: Object.freeze(discovery.directories.map(normalize)),
    files: Object.freeze(discovery.files.map(normalize)),
    plugins: discovery.plugins,
    themes: discovery.themes,
    assets: discovery.assets,
  });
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
  if (!isRecord(options)) {
    throw new TypeError('buildLocalProjectHost options must be an object.');
  }
  if (typeof options.projectRoot !== 'string' || options.projectRoot.trim().length === 0) {
    throw new TypeError('buildLocalProjectHost requires a projectRoot path.');
  }
  const record = options as unknown as Record<string, unknown>;
  const hasExtensions = Object.hasOwn(record, 'extensions') && record.extensions !== undefined;
  const hasThemeDir = Object.hasOwn(record, 'themeDir') && record.themeDir !== undefined;
  const hasPluginDir = Object.hasOwn(record, 'pluginDir') && record.pluginDir !== undefined;
  const hasDefaultPreset = Object.hasOwn(record, 'defaultPreset') && record.defaultPreset !== undefined;
  const hasFonts = Object.hasOwn(record, 'fonts') && record.fonts !== undefined;
  if (hasExtensions && (hasThemeDir || hasPluginDir || hasDefaultPreset || hasFonts)) {
    throw new TypeError(
      'buildLocalProjectHost options cannot mix "extensions" with "themeDir", "pluginDir", "defaultPreset" or "fonts".',
    );
  }
  if (hasDefaultPreset && typeof record.defaultPreset !== 'boolean' && record.defaultPreset !== 'minimal') {
    throw new TypeError('buildLocalProjectHost defaultPreset must be a boolean or "minimal".');
  }
  if (hasExtensions) {
    return { kind: 'manual', entry: readRelativePath(record.extensions, 'extensions') };
  }
  const fonts = readLocalFontAliases(record.fonts, 'buildLocalProjectHost fonts');
  return {
    kind: 'directories',
    ...(hasThemeDir ? { themeDir: readRelativePath(record.themeDir, 'themeDir') } : {}),
    ...(hasPluginDir ? { pluginDir: readRelativePath(record.pluginDir, 'pluginDir') } : {}),
    ...(hasDefaultPreset ? { defaultPreset: record.defaultPreset as boolean | 'minimal' } : {}),
    ...(fonts ? { fonts } : {}),
  };
}

interface HostBuildInput {
  readonly projectRoot: string;
  readonly entryRoot: string;
  readonly manualEntry?: string;
  readonly registration?: DirectoryRegistrationSource;
  readonly watchFiles: Set<string>;
  readonly resolveExternal?: (specifier: string) => string | null;
}

async function buildNodeHostCode(input: HostBuildInput, vite: LocalViteApi): Promise<string> {
  const { projectRoot, entryRoot, manualEntry, registration, watchFiles, resolveExternal } = input;
  const entry = registration ? VIRTUAL_REGISTRATION : normalize(manualEntry ?? '');
  const result = await vite.build({
    root: projectRoot,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    ssr: { noExternal: true },
    oxc: { jsx: { development: false } },
    plugins: [{
      name: 'reactive-md-project-node-host',
      enforce: 'pre',
      resolveId(id: string) {
        if (id === VIRTUAL_NODE_HOST) return RESOLVED(VIRTUAL_NODE_HOST);
        if (registration && id === VIRTUAL_REGISTRATION) return RESOLVED(VIRTUAL_REGISTRATION);
        if (EXTERNAL_PACKAGE.test(id)) {
          const resolved = resolveExternalModuleUrl(id, projectRoot, resolveExternal);
          if (resolved) return { id: resolved, external: true };
        }
        return null;
      },
      load(id: string) {
        if (registration && id === RESOLVED(VIRTUAL_REGISTRATION)) return registration.forExport();
        if (id !== RESOLVED(VIRTUAL_NODE_HOST)) return null;
        return `import { host } from ${JSON.stringify(entry)};
export { host };
export const { config, reactConfig, resources, notices } = host;
export const root = ${JSON.stringify(entryRoot)};
export const allowlist = [root];`;
      },
      moduleParsed(info: { id: string }) {
        if (!info.id.startsWith('\0')) watchFiles.add(normalize(info.id.split('?')[0]));
      },
    }],
    build: {
      write: false,
      ssr: true,
      minify: false,
      rolldownOptions: {
        input: VIRTUAL_NODE_HOST,
        output: { format: 'es', codeSplitting: false },
      },
    },
  });
  return readSingleChunk(result, 'project host');
}

async function buildWebviewHostScript(
  projectRoot: string,
  source: { readonly manualEntry?: string; readonly registration?: DirectoryRegistrationSource },
  vite: LocalViteApi,
): Promise<string> {
  const { manualEntry, registration } = source;
  const entry = registration ? VIRTUAL_REGISTRATION : normalize(manualEntry ?? '');
  const result = await vite.build({
    root: projectRoot,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    appType: 'custom',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    oxc: { jsx: { development: false } },
    plugins: [{
      name: 'reactive-md-project-webview-host',
      enforce: 'pre',
      resolveId(id: string) {
        if (id === VIRTUAL_WEBVIEW_HOST) return RESOLVED(VIRTUAL_WEBVIEW_HOST);
        if (registration && id === VIRTUAL_REGISTRATION) return RESOLVED(VIRTUAL_REGISTRATION);
        if (isWebviewExternal(id)) return { id, external: true };
        return null;
      },
      load(id: string) {
        if (registration && id === RESOLVED(VIRTUAL_REGISTRATION)) return registration.forExport();
        if (id !== RESOLVED(VIRTUAL_WEBVIEW_HOST)) return null;
        return `import { host } from ${JSON.stringify(entry)};
const payload = Object.freeze({
  host,
  config: host.config,
  reactConfig: host.reactConfig,
  resources: host.resources,
  css: host.css,
  notices: host.notices,
});
globalThis.__RMD_PROJECT_HOST__ = payload;
if (typeof globalThis.__RMD_ON_PROJECT_HOST__ === 'function') {
  globalThis.__RMD_ON_PROJECT_HOST__(payload);
}`;
      },
    }],
    build: {
      write: false,
      emptyOutDir: false,
      copyPublicDir: false,
      modulePreload: false,
      target: 'es2022',
      minify: 'oxc',
      sourcemap: false,
      cssCodeSplit: false,
      rolldownOptions: {
        input: VIRTUAL_WEBVIEW_HOST,
        external: (id: string) => isWebviewExternal(id),
        output: {
          format: 'iife',
          codeSplitting: false,
          name: 'ReactiveMDProjectHost',
          globals: (id: string) => `globalThis.__RMD_WEBVIEW_MODULES__[${JSON.stringify(id)}]`,
        },
      },
    },
  });
  return readSingleChunk(result, 'webview host bundle');
}

/**
 * Build a trusted project's ReactiveMD host outside the Vite dev server lifecycle.
 *
 * Temporary build files live in `options.cacheDir` (or an ephemeral directory under
 * `os.tmpdir()`), never inside `projectRoot`, and are deleted before returning.
 */
export async function buildLocalProjectHost(
  options: LocalProjectHostBuildOptions,
): Promise<LocalProjectHostBuild> {
  const mode = validateBuildOptions(options);
  const projectRoot = await canonicalPath(options.projectRoot);
  const diagnostics: Diagnostic[] = [];
  const vite = await resolveLocalVite(options.vite, diagnostics);
  if (!vite) {
    throw new LocalBuildError('The project host build could not load Vite.', diagnostics);
  }

  let discovery: LocalProjectDiscovery | undefined;
  let registration: DirectoryRegistrationSource | undefined;
  let manualEntry: string | undefined;
  const watchFiles = new Set<string>();

  if (mode.kind === 'directories') {
    const rawDiscovery = await discoverDirectories(projectRoot, {
      ...(mode.themeDir === undefined ? {} : { themeDir: mode.themeDir }),
      ...(mode.pluginDir === undefined ? {} : { pluginDir: mode.pluginDir }),
    });
    const themeDir = await canonicalPath(resolve(projectRoot, mode.themeDir ?? DEFAULT_THEME_DIR));
    const pluginDir = await canonicalPath(resolve(projectRoot, mode.pluginDir ?? DEFAULT_PLUGIN_DIR));
    discovery = Object.freeze({
      projectRoot: normalize(projectRoot),
      pluginDir: normalize(pluginDir),
      themeDir: normalize(themeDir),
      directories: Object.freeze(rawDiscovery.directories.map(normalize)),
      files: Object.freeze(rawDiscovery.files.map(normalize)),
      plugins: rawDiscovery.plugins,
      themes: rawDiscovery.themes,
      assets: rawDiscovery.assets,
    });
    for (const file of discovery.files) watchFiles.add(file);
    registration = createDirectoryRegistration(rawDiscovery, 'project-host', {
      defaultPreset: mode.defaultPreset,
      fonts: mode.fonts,
    });
  } else {
    manualEntry = await resolveProjectEntry(projectRoot, mode.entry as string);
    watchFiles.add(normalize(manualEntry));
  }

  const baseTemp = options.cacheDir ? resolve(options.cacheDir) : tmpdir();
  if (options.cacheDir) await mkdir(baseTemp, { recursive: true });
  const tempDir = await mkdtemp(join(baseTemp, 'rmd-project-host-'));
  try {
    const hostCode = await buildNodeHostCode({
      projectRoot,
      entryRoot: tempDir,
      manualEntry,
      registration,
      watchFiles,
      resolveExternal: options.resolveExternal,
    }, vite);
    const hostEntry = join(tempDir, 'index.mjs');
    await writeFile(hostEntry, hostCode, 'utf8');

    const loaded = await import(pathToFileURL(hostEntry).href) as { host?: LocalReactHost };
    if (!loaded.host || typeof loaded.host !== 'object') {
      throw new Error('The built project host module did not export a valid "host".');
    }

    const webviewBundle = options.includeWebviewBundle
      ? await buildWebviewHostScript(projectRoot, { manualEntry, registration }, vite)
      : undefined;

    let standaloneBundle: LocalStandaloneBuild | undefined;
    let standaloneDiagnostics: readonly Diagnostic[] | undefined;
    if (options.includeStandaloneBundle) {
      try {
        const built = await buildLocalStandaloneBundle({
          entry: hostEntry,
          vite,
        });
        standaloneBundle = discovery
          ? mergeDiscoveredAssets(built, discovery.assets)
          : built;
      } catch (error) {
        if (error instanceof LocalBuildError
          && error.diagnostics.length > 0
          && error.diagnostics.every((item) => item.code === 'local.extension.export-capability')) {
          standaloneDiagnostics = error.diagnostics;
        } else {
          throw error;
        }
      }
    }

    return Object.freeze({
      mode: mode.kind,
      projectRoot: normalize(projectRoot),
      host: loaded.host,
      ...(discovery ? { discovery } : {}),
      watchFiles: Object.freeze(sortedUnique(watchFiles)),
      ...(webviewBundle !== undefined ? { webviewBundle } : {}),
      ...(standaloneBundle !== undefined ? { standaloneBundle } : {}),
      ...(standaloneDiagnostics !== undefined ? { standaloneDiagnostics } : {}),
    });
  } catch (error) {
    if (error instanceof LocalBuildError) throw error;
    throw new LocalBuildError(`The project host build failed: ${messageOf(error)}`, [
      buildDiagnostic('local.build.vite', messageOf(error)),
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
