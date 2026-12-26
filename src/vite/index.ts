import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Plugin, type ResolvedConfig, type ViteDevServer } from 'vite';
import { buildLocalStandaloneBundle, LocalBuildError } from '../build';
import { isRecord, messageOf, normalizePath } from '../build/diagnostics';
import type { LocalReactHost } from '../react/package';
import { readLocalFontAliases, type LocalFontAliases } from '../contracts/font-aliases';
import { discoverDirectories, type DirectoryDiscovery } from './discovery';
import {
  createDirectoryRegistration, discoveredThemes, discoveryMetadata,
  mergeDiscoveredAssets, type DirectoryRegistrationSource,
} from './registration';

/** Directory mode: discover `theme/` and `plugin/` entries relative to the Vite root. */
export interface ReactiveMdDirectoryOptions {
  readonly themeDir?: string;
  readonly pluginDir?: string;
  readonly defaultPreset?: boolean | 'minimal';
  readonly includeMinimal?: boolean;
  readonly fonts?: LocalFontAliases;
}

/** Manual mode: one local module exporting `host = createReactHost(...)`. */
export interface ReactiveMdExtensionsOptions {
  readonly extensions: string;
}

export type ReactiveMdViteOptions = ReactiveMdDirectoryOptions | ReactiveMdExtensionsOptions;

const HOST = 'virtual:reactive-md/host';
const PREPARED_HOST = 'virtual:reactive-md/prepared-host';
const BUNDLE = 'virtual:reactive-md/bundle';
const REGISTRATION = 'virtual:reactive-md/registration';
const MINIMAL_HOST = 'virtual:reactive-md-minimal-host';
const MINIMAL_BUNDLE = 'virtual:reactive-md-minimal-bundle';
const MINIMAL_REGISTRATION = 'virtual:reactive-md/registration-minimal';
const RESOLVED = (id: string): string => `\0${id}`;
const VIRTUAL_MODULES: readonly string[] = [
  HOST, PREPARED_HOST, BUNDLE, REGISTRATION, MINIMAL_HOST, MINIMAL_BUNDLE, MINIMAL_REGISTRATION,
];
const PLUGIN_ENTRY = /^index\.(?:ts|tsx|js|jsx|mts|mjs)$/;
const OPTION_KEYS = new Set(['extensions', 'themeDir', 'pluginDir', 'defaultPreset', 'includeMinimal', 'fonts']);

type RegistrationMode =
  | { readonly kind: 'manual'; readonly entry: string }
  | {
    readonly kind: 'directories';
    readonly themeDir?: string;
    readonly pluginDir?: string;
    readonly defaultPreset?: boolean | 'minimal';
    readonly includeMinimal?: boolean;
    readonly fonts?: LocalFontAliases;
  };

const shortHash = (input: string): string => createHash('sha256').update(input).digest('hex').slice(0, 16);
const insidePath = (file: string, directory: string): boolean => file === directory || file.startsWith(`${directory}/`);

function readLocalModule(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /^[a-z]+:\/\//i.test(value)) {
    throw new TypeError('reactiveMd requires a local extensions module.');
  }
  return value.trim();
}

function readRelativeDirectory(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`reactiveMd ${key} must be a non-empty directory path.`);
  }
  const path = value.trim();
  const normalized = normalizePath(path);
  if (/^[a-z]+:\/\//i.test(path) || isAbsolute(path) || normalized.startsWith('/')
    || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')) {
    throw new TypeError(`reactiveMd ${key} must be a relative directory inside the Vite root.`);
  }
  return path;
}

function readOptions(value: unknown): RegistrationMode {
  if (value === undefined) return { kind: 'directories' };
  if (!isRecord(value)) throw new TypeError('reactiveMd options must be an object.');
  for (const key of Object.keys(value)) {
    if (!OPTION_KEYS.has(key)) throw new TypeError(`reactiveMd does not accept the "${key}" option.`);
  }
  const has = (key: string) => Object.hasOwn(value, key);
  if (has('extensions') && ['themeDir', 'pluginDir', 'defaultPreset', 'includeMinimal', 'fonts'].some(has)) {
    throw new TypeError('reactiveMd options cannot mix "extensions" with "themeDir", "pluginDir", "defaultPreset", "includeMinimal" or "fonts".');
  }
  if (has('defaultPreset') && typeof value.defaultPreset !== 'boolean' && value.defaultPreset !== 'minimal') {
    throw new TypeError('reactiveMd defaultPreset must be a boolean or "minimal".');
  }
  if (has('includeMinimal') && typeof value.includeMinimal !== 'boolean') {
    throw new TypeError('reactiveMd includeMinimal must be a boolean.');
  }
  if (has('extensions')) return { kind: 'manual', entry: readLocalModule(value.extensions) };
  const fonts = readLocalFontAliases(value.fonts, 'reactiveMd fonts');
  return {
    kind: 'directories',
    ...(has('themeDir') ? { themeDir: readRelativeDirectory(value.themeDir, 'themeDir') } : {}),
    ...(has('pluginDir') ? { pluginDir: readRelativeDirectory(value.pluginDir, 'pluginDir') } : {}),
    ...(has('defaultPreset') ? { defaultPreset: value.defaultPreset as boolean | 'minimal' } : {}),
    ...(has('includeMinimal') ? { includeMinimal: value.includeMinimal as boolean } : {}),
    ...(fonts ? { fonts } : {}),
  };
}

function useAliasedReactHost(aliases: ResolvedConfig['resolve']['alias']): boolean {
  const facade = 'reactive-md/react', narrow = 'reactive-md/react/worker-render';
  const matches = (find: string | RegExp, id: string) =>
    typeof find === 'string' ? id === find || id.startsWith(`${find}/`) : id.search(find) !== -1;
  const old = aliases.find((alias) => matches(alias.find, facade));
  if (!old || (typeof old.find === 'string' ? old.find !== facade : matches(old.find, narrow))) return false;
  const next = aliases.find((alias) => matches(alias.find, narrow));
  return !next || next === old || matches(next.find, facade);
}

function packageEntries(): string[] {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    try {
      const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      if (metadata.name === 'reactive-md') {
        return Object.entries(metadata.exports as Record<string, unknown>)
          .filter(([, value]) => isRecord(value) && 'import' in value)
          .map(([name]) => (name === '.' ? 'reactive-md' : `reactive-md/${name.slice(2)}`));
      }
    } catch { /* Continue to the installed package root. */ }
    directory = dirname(directory);
  }
  throw new Error('Cannot locate the installed reactive-md package exports.');
}

interface HostBuildSource {
  readonly entry?: string;
  readonly registration?: DirectoryRegistrationSource;
}

async function buildNodeHost(root: string, source: HostBuildSource, watch?: (file: string) => void) {
  const { registration } = source;
  const nodeBuild = await build({
    root, configFile: false, logLevel: 'warn', publicDir: false,
    ssr: { noExternal: true }, oxc: { jsx: { development: false } },
    plugins: [{
      name: 'reactive-md-node-host',
      resolveId(id) {
        if (id === 'virtual:rmd-node-host') return '\0rmd-node-host';
        if (registration && id === REGISTRATION) return RESOLVED(REGISTRATION);
        return null;
      },
      load(id) {
        if (registration && id === RESOLVED(REGISTRATION)) return registration.forExport();
        if (id !== '\0rmd-node-host') return null;
        const entry = registration ? REGISTRATION : normalizePath(source.entry ?? '');
        return `import {host} from ${JSON.stringify(entry)};\nexport {host};\nexport const {config,reactConfig,resources,notices}=host;\nexport const root=${JSON.stringify(root)};\nexport const allowlist=[root];`;
      },
      moduleParsed(info) { if (!info.id.startsWith('\0')) watch?.(normalizePath(info.id.split('?')[0])); },
    }],
    build: {
      write: false, ssr: true, minify: false,
      rolldownOptions: {
        input: 'virtual:rmd-node-host',
        external: [/^reactive-md(?:\/|$)/, /^react(?:\/|$)/, /^react-dom(?:\/|$)/],
        output: { format: 'es', codeSplitting: false },
      },
    },
  });
  if (Array.isArray(nodeBuild) || !('output' in nodeBuild)) throw new Error('Unexpected ReactiveMD host build output.');
  const chunks = nodeBuild.output.filter((item) => item.type === 'chunk');
  if (chunks.length !== 1 || nodeBuild.output.length !== 1) throw new Error('The host must build to one ESM module with inline resources.');
  return chunks[0].code;
}

async function buildHost(config: ResolvedConfig, source: HostBuildSource, watch: (file: string) => void) {
  const code = await buildNodeHost(config.root, source, watch);
  const directory = join(config.root, '.reactive-md');
  await mkdir(directory, { recursive: true });
  const hostEntry = join(directory, `host-${createHash('sha256').update(code).digest('hex')}.mjs`);
  await writeFile(hostEntry, code);
  try {
    return await buildLocalStandaloneBundle({ entry: hostEntry });
  } catch (error) {
    if (error instanceof LocalBuildError && error.diagnostics.length > 0
      && error.diagnostics.every((item) => item.code === 'local.extension.export-capability')) {
      return { error: error.message, diagnostics: error.diagnostics };
    }
    throw error;
  }
}

/** Load the same directory registration in a trusted Node project for CLI export. */
export async function loadLocalDirectoryHost(
  projectRoot: string,
  options: ReactiveMdDirectoryOptions & { readonly interactive?: boolean } = {},
) {
  const { interactive, ...directoryOptions } = options;
  const mode = readOptions(directoryOptions);
  if (mode.kind !== 'directories') throw new TypeError('A directory host requires directory options.');
  const root = resolve(projectRoot);
  const discovery = await discoverDirectories(root, mode);
  const registration = createDirectoryRegistration(discovery, 'export', { defaultPreset: mode.defaultPreset, fonts: mode.fonts });
  const code = await buildNodeHost(root, { registration });
  const directory = await mkdtemp(join(root, '.reactive-md-host-'));
  const entry = join(directory, 'index.mjs');
  try {
    await writeFile(entry, code);
    const { host } = await import(pathToFileURL(entry).href) as { host: LocalReactHost };
    const bundle = interactive ? mergeDiscoveredAssets(await buildLocalStandaloneBundle({ entry }), discovery.assets) : undefined;
    return { host, bundle };
  } finally {
    try { await unlink(entry); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    finally { await rmdir(directory); }
  }
}

interface DirectoryState {
  readonly discovery: DirectoryDiscovery;
  readonly registration: DirectoryRegistrationSource;
  readonly minimalRegistration?: DirectoryRegistrationSource;
  readonly themeRoot: string;
  readonly pluginRoot: string;
  readonly files: ReadonlySet<string>;
}

const HOST_REEXPORT = (target: string) =>
  `export { host, config, reactConfig, resources, css, notices, discovery, extensions } from ${JSON.stringify(target)};`;

/** Optional Node-only Vite adapter supporting directory and manual registration modes. */
export function reactiveMd(options: ReactiveMdViteOptions = {}): Plugin {
  const mode = readOptions(options);
  let config: ResolvedConfig;
  let manualEntry: string | undefined;
  let themeRoot = '';
  let pluginRoot = '';
  let state: DirectoryState | undefined;
  let knownFiles: ReadonlySet<string> = new Set();
  let generation = 0;
  let inflight: { readonly generation: number; readonly promise: Promise<DirectoryState> } | undefined;
  const pending: { full?: Promise<Awaited<ReturnType<typeof buildHost>>>; minimal?: Promise<Awaited<ReturnType<typeof buildHost>>> } = {};
  const watched = new Set<string>();
  const includeMinimal = mode.kind === 'directories' && mode.includeMinimal === true;
  const themeOption = mode.kind === 'directories' ? mode.themeDir : undefined;
  const pluginOption = mode.kind === 'directories' ? mode.pluginDir : undefined;

  const invalidateAll = () => {
    generation += 1;
    state = undefined;
    inflight = undefined;
    pending.full = undefined;
    pending.minimal = undefined;
  };

  async function loadSnapshot(): Promise<DirectoryState> {
    const discovery = await discoverDirectories(config.root, Object.freeze({
      ...(themeOption === undefined ? {} : { themeDir: themeOption }),
      ...(pluginOption === undefined ? {} : { pluginDir: pluginOption }),
    }));
    const base = shortHash(config.root);
    const fonts = mode.kind === 'directories' ? mode.fonts : undefined;
    const registration = createDirectoryRegistration(discovery, base, {
      defaultPreset: mode.kind === 'directories' ? mode.defaultPreset : undefined,
      fonts, useAliasedReactHost: useAliasedReactHost(config.resolve.alias),
    });
    const minimalRegistration = includeMinimal
      ? createDirectoryRegistration(discovery, `${base}-minimal`, { defaultPreset: 'minimal', fonts })
      : undefined;
    return Object.freeze({
      discovery, registration,
      ...(minimalRegistration === undefined ? {} : { minimalRegistration }),
      themeRoot: resolve(config.root, themeOption ?? 'theme'),
      pluginRoot: resolve(config.root, pluginOption ?? 'plugin'),
      files: new Set(discovery.files.map(normalizePath)),
    });
  }

  function snapshot(): Promise<DirectoryState> {
    if (state) return Promise.resolve(state);
    const current = generation;
    if (inflight?.generation === current) return inflight.promise;
    const promise = loadSnapshot().then((value) => {
      if (current !== generation) return snapshot();
      state = value;
      knownFiles = value.files;
      return value;
    });
    const record = { generation: current, promise };
    inflight = record;
    promise.finally(() => { if (inflight === record) inflight = undefined; }).catch(() => {});
    return promise;
  }

  function classify(file: string): 'style' | 'structure' | 'none' {
    if (mode.kind !== 'directories') return 'none';
    const target = normalizePath(file);
    if (insidePath(target, normalizePath(pluginRoot))) {
      const name = target.slice(target.lastIndexOf('/') + 1);
      return PLUGIN_ENTRY.test(name) || name === 'component.css' || knownFiles.has(target) ? 'structure' : 'none';
    }
    if (insidePath(target, normalizePath(themeRoot))) return target.toLowerCase().endsWith('.json') ? 'structure' : 'style';
    return knownFiles.has(target) ? 'structure' : 'none';
  }

  function invalidateVirtualModules(server: ViteDevServer, ids: readonly string[]): void {
    for (const id of ids) {
      const mod = server.moduleGraph.getModuleById(RESOLVED(id));
      if (mod) server.moduleGraph.invalidateModule(mod);
    }
  }

  function fullReload(server: ViteDevServer): void {
    invalidateAll();
    invalidateVirtualModules(server, VIRTUAL_MODULES);
    server.ws.send({ type: 'full-reload' });
  }

  async function refreshThemeStyles(server: ViteDevServer): Promise<void> {
    invalidateAll();
    let current: DirectoryState;
    try { current = await snapshot(); }
    catch (error) { server.config.logger.error(`[reactive-md] ${messageOf(error)}`); return; }
    server.watcher.add([...current.discovery.files]);
    invalidateVirtualModules(server, VIRTUAL_MODULES);
    server.ws.send({
      type: 'custom', event: 'reactive-md:themes',
      data: { themes: discoveredThemes(current.discovery), discovery: discoveryMetadata(current.discovery) },
    });
    for (const id of [BUNDLE, MINIMAL_BUNDLE]) {
      const mod = server.moduleGraph.getModuleById(RESOLVED(id));
      if (mod) await server.reloadModule(mod);
    }
  }

  function buildBundle(slot: 'full' | 'minimal') {
    if (pending[slot]) return pending[slot]!;
    const task = (async () => {
      if (slot === 'full' && mode.kind === 'manual') {
        return buildHost(config, { entry: manualEntry }, (file) => watched.add(file));
      }
      const current = await snapshot();
      const registration = slot === 'minimal' ? current.minimalRegistration : current.registration;
      if (!registration) throw new Error('reactiveMd includeMinimal is required for the minimal bundle.');
      for (const file of current.discovery.files) watched.add(normalizePath(file));
      const built = await buildHost(config, { registration }, (file) => watched.add(file));
      return 'error' in built ? built : mergeDiscoveredAssets(built, current.discovery.assets);
    })();
    pending[slot] = task;
    task.catch(() => { if (pending[slot] === task) pending[slot] = undefined; });
    return task;
  }

  const addExistingWatchFiles = (ctx: { addWatchFile(id: string): void }, files: Iterable<string>) => {
    for (const file of files) if (existsSync(file)) ctx.addWatchFile(normalizePath(file));
  };

  return {
    name: 'reactive-md',
    config: () => ({
      optimizeDeps: { exclude: packageEntries(), include: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client'] },
      resolve: { dedupe: ['react', 'react-dom'] },
    }),
    configResolved(value) {
      config = value;
      if (mode.kind === 'manual') {
        manualEntry = resolve(config.root, mode.entry);
        watched.add(normalizePath(manualEntry));
      } else {
        themeRoot = resolve(config.root, themeOption ?? 'theme');
        pluginRoot = resolve(config.root, pluginOption ?? 'plugin');
      }
    },
    configureServer(server) {
      if (mode.kind !== 'directories') return;
      server.watcher.add([themeRoot, pluginRoot]);
      const onDirectory = (directory: string): void => {
        const target = normalizePath(directory);
        if (insidePath(target, normalizePath(themeRoot)) || insidePath(target, normalizePath(pluginRoot))) fullReload(server);
      };
      const onFile = (file: string): void => {
        const kind = classify(file);
        if (kind === 'structure' || (normalizePath(file).endsWith('/theme.css') && insidePath(normalizePath(file), normalizePath(themeRoot)))) fullReload(server);
        else if (kind === 'style') void refreshThemeStyles(server);
      };
      const events: readonly (readonly [string, (path: string) => void])[] = [
        ['addDir', onDirectory], ['unlinkDir', onDirectory], ['add', onFile], ['unlink', onFile],
      ];
      for (const [event, handler] of events) server.watcher.on(event, handler);
      server.httpServer?.once('close', () => {
        for (const [event, handler] of events) server.watcher.off(event, handler);
      });
      void snapshot().then((current) => {
        server.watcher.add([...current.discovery.directories, ...current.discovery.files]);
      }).catch(() => {});
    },
    resolveId(id) {
      if (id === HOST || id === PREPARED_HOST || id === BUNDLE) return RESOLVED(id);
      if (mode.kind !== 'directories') return null;
      if (id === REGISTRATION || (includeMinimal && (id === MINIMAL_HOST || id === MINIMAL_BUNDLE || id === MINIMAL_REGISTRATION))) {
        return RESOLVED(id);
      }
      return null;
    },
    async load(id) {
      if (id === RESOLVED(PREPARED_HOST)) {
        if (mode.kind === 'manual') return `export * from ${JSON.stringify(HOST)};`;
        const current = await snapshot();
        addExistingWatchFiles(this, current.discovery.files);
        return createDirectoryRegistration(current.discovery, `prepared-${shortHash(config.root)}`, {
          defaultPreset: mode.defaultPreset, fonts: mode.fonts, prepared: true,
        }).code;
      }
      if (id === RESOLVED(HOST) && mode.kind === 'manual') {
        const entry = manualEntry as string;
        this.addWatchFile(entry);
        return `import * as extensions from ${JSON.stringify(normalizePath(entry))};\nconst {host}=extensions;\nexport {host,extensions}; export const {config,reactConfig,resources,css,notices}=host;\nexport const discovery=undefined;\nlet style;\nif(typeof document!=='undefined'){\n style=document.createElement('style');style.dataset.reactiveMdHost=${JSON.stringify(shortHash(entry))};\n style.textContent=host.css;document.head.append(style);\n}\nif(import.meta.hot)import.meta.hot.dispose(()=>style?.remove());`;
      }
      if (mode.kind === 'directories' && (
        id === RESOLVED(HOST) || id === RESOLVED(REGISTRATION)
        || (includeMinimal && id === RESOLVED(MINIMAL_HOST)) || id === RESOLVED(MINIMAL_REGISTRATION)
      )) {
        const current = await snapshot();
        if (id === RESOLVED(MINIMAL_REGISTRATION) && current.minimalRegistration === undefined) {
          return 'throw new Error("reactiveMd includeMinimal is not enabled; the minimal host is unavailable.");';
        }
        addExistingWatchFiles(this, current.discovery.files);
        if (id === RESOLVED(HOST)) return HOST_REEXPORT(REGISTRATION);
        if (id === RESOLVED(MINIMAL_HOST)) return HOST_REEXPORT(MINIMAL_REGISTRATION);
        return id === RESOLVED(REGISTRATION) ? current.registration.code : current.minimalRegistration!.code;
      }
      if (id !== RESOLVED(BUNDLE) && id !== RESOLVED(MINIMAL_BUNDLE)) return null;
      const built = await buildBundle(id === RESOLVED(MINIMAL_BUNDLE) ? 'minimal' : 'full');
      addExistingWatchFiles(this, watched);
      if (mode.kind === 'manual') return `export default ${JSON.stringify(built)};`;
      return `let bundle=${JSON.stringify(built)};\nexport {bundle as default};\nif(import.meta.hot)import.meta.hot.accept(next=>{if(next)bundle=next.default;});`;
    },
    async generateBundle() {
      const built = await buildBundle('full');
      if ('error' in built) {
        this.emitFile({ type: 'asset', fileName: 'reactive-md-export.json', source: JSON.stringify(built, null, 2) });
      } else {
        const { script, ...metadata } = built;
        this.emitFile({ type: 'asset', fileName: 'reactive-md-standalone.js', source: script });
        this.emitFile({ type: 'asset', fileName: 'reactive-md-export.json', source: JSON.stringify({ ...metadata, scriptFile: 'reactive-md-standalone.js' }, null, 2) });
      }
    },
    watchChange(id) {
      const file = normalizePath(id);
      if (mode.kind === 'directories' && classify(file) !== 'none') invalidateAll();
      else if (watched.has(file)) { pending.full = undefined; pending.minimal = undefined; }
    },
    async handleHotUpdate(context): Promise<void | []> {
      const file = normalizePath(context.file);
      if (mode.kind === 'manual') {
        if (!watched.has(file)) return;
        pending.full = undefined;
        invalidateVirtualModules(context.server, [HOST, PREPARED_HOST, BUNDLE]);
        context.server.ws.send({ type: 'full-reload' });
        return [];
      }
      const kind = classify(context.file);
      if (kind === 'structure' || (kind !== 'style' && watched.has(file))) { fullReload(context.server); return []; }
      if (kind === 'style') { await refreshThemeStyles(context.server); return []; }
    },
  };
}

export default reactiveMd;
