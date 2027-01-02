import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync, realpathSync, type Dirent, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createLocalConfig } from '../assemblies/default-config';
import type { LocalConfig } from '../sdk/types';
import {
  defineLocalTheme, type LocalStyleResource, type LocalThemeInput, type LocalThemePackage,
} from '../sdk/theme';
import {
  compareCodeUnits, isInside, isRecord, messageOf, posixRelative, sortedUnique,
} from '../build/diagnostics';
import {
  DEFAULT_LOCAL_BUILD_BUDGETS, collectLocalBuildResources,
  type LocalBuildAsset, type LocalBuildBudgets, type LocalStyleResourceInput,
} from '../build/resources';

export interface DiscoveryOptions {
  readonly themeDir?: string;
  readonly pluginDir?: string;
}

export interface DiscoveredTheme {
  readonly file: string;
  readonly theme: LocalThemePackage;
}

export interface DiscoveredPlugin {
  readonly file: string;
  readonly resources: readonly LocalStyleResource[];
}

export interface DirectoryDiscovery {
  /** Label a discovered path relative to its canonical project, never the process cwd. */
  readonly projectPath: (file: string) => string;
  readonly themes: readonly DiscoveredTheme[];
  readonly plugins: readonly DiscoveredPlugin[];
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly assets: readonly LocalBuildAsset[];
}

const DEFAULT_THEME_DIR = 'theme';
const DEFAULT_PLUGIN_DIR = 'plugin';
const THEME_STYLESHEET = 'theme.css';
const THEME_METADATA = 'theme.json';
const COMPONENT_STYLESHEET = 'component.css';
const PLUGIN_ENTRIES = Object.freeze(['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'mts', 'mjs'].map((e) => (e.startsWith('index.') ? e : `index.${e}`)));
const THEME_METADATA_KEYS = new Set(['id', 'name', 'version', 'protocol', 'colorSchemes', 'fonts']);

/** Resolve symlinks and Windows 8.3 short names using the nearest existing ancestor. */
export function canonicalPath(file: string): string {
  const absolute = resolve(file);
  if (existsSync(absolute)) {
    try { return realpathSync.native(absolute); } catch { /* Fall back to the nearest existing ancestor. */ }
  }
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(canonicalPath(parent), basename(absolute));
}

async function canonicalRoot(root: string): Promise<string> {
  if (typeof root !== 'string' || !root) throw new TypeError('discoverDirectories requires a project root path.');
  return canonicalPath(root);
}

async function resolveScanDirectory(root: string, value: string | undefined, fallback: string, label: string): Promise<string> {
  const candidate = value ?? fallback;
  if (typeof candidate !== 'string' || !candidate.trim()) throw new TypeError(`${label} must be a non-empty directory path.`);
  const directory = resolve(root, candidate);
  if (!isInside(root, directory)) throw new Error(`${label} "${candidate}" resolves outside the project root.`);
  let real: string;
  try { real = realpathSync.native(directory); }
  catch { return directory; }
  if (!isInside(root, real)) throw new Error(`${label} "${candidate}" resolves outside the project root through a symbolic link.`);
  return real;
}

async function childDirectories(directory: string): Promise<string[]> {
  let entries: Dirent[];
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw new Error(`Cannot scan ${directory}: ${messageOf(error)}`);
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name)).sort(compareCodeUnits);
}

const isFile = (file: string): Promise<boolean> => stat(file).then((info) => info.isFile(), () => false);

async function readThemeMetadata(file: string): Promise<Record<string, unknown> | null> {
  let info: Stats;
  try { info = await stat(file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Error(`Theme metadata ${file} is not readable: ${messageOf(error)}`);
  }
  if (!info.isFile()) return null;
  if (info.size > DEFAULT_LOCAL_BUILD_BUDGETS.maxFileBytes) {
    throw new Error(`Theme metadata ${file} exceeds the ${DEFAULT_LOCAL_BUILD_BUDGETS.maxFileBytes}-byte budget.`);
  }
  const text = await readFile(file, 'utf8').catch((error) => { throw new Error(`Theme metadata ${file} is not readable: ${messageOf(error)}`); });
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (error) { throw new Error(`Invalid theme metadata ${file}: ${messageOf(error)}`); }
  if (!isRecord(value)) throw new Error(`Invalid theme metadata ${file}: must be a JSON object.`);
  for (const key of Object.keys(value)) {
    if (!THEME_METADATA_KEYS.has(key)) throw new Error(`Invalid theme metadata ${file}: unsupported key "${key}".`);
  }
  return value;
}

async function inlineStylesheet(
  file: string, id: string, root: string, config: LocalConfig, budgets: LocalBuildBudgets,
): Promise<{ css: string; assets: readonly LocalBuildAsset[] }> {
  const declared: readonly LocalStyleResourceInput[] = Object.freeze([Object.freeze({ id, path: posixRelative(root, file) })]);
  const collected = await collectLocalBuildResources({ config, declared, root, allowlist: Object.freeze([root]), budgets });
  if (collected.diagnostics.length > 0) {
    throw new Error(`Cannot inline ${file}:\n${collected.diagnostics.map((item) => `[${item.code}] ${item.message}`).join('\n')}`);
  }
  const resource = collected.resources.find((item) => item.id === id);
  if (!resource) throw new Error(`Cannot inline ${file}: the stylesheet was not collected.`);
  return { css: resource.css, assets: collected.assets };
}

function buildThemeInput(folder: string, resourceId: string, css: string, metadata: Record<string, unknown> | null): LocalThemeInput {
  const field = (key: string): unknown => (metadata !== null && Object.hasOwn(metadata, key) ? metadata[key] : undefined);
  const optional = (key: string) => { const v = field(key); return v === undefined ? {} : { [key]: v }; };
  return {
    id: field('id') ?? `local/theme/${folder}`,
    name: field('name') ?? folder,
    version: field('version') ?? '0.0.0',
    ...optional('protocol'), ...optional('colorSchemes'), ...optional('fonts'),
    css: [{ id: resourceId, css }],
  } as unknown as LocalThemeInput;
}

function assertUniqueThemeField(themes: readonly DiscoveredTheme[], sources: Map<string, string>, field: 'name' | 'id'): void {
  const seen = new Map<string, string>();
  for (const discovered of themes) {
    const source = sources.get(discovered.file) ?? discovered.file;
    const value = discovered.theme[field];
    const previous = seen.get(value);
    if (previous !== undefined) throw new Error(`Theme ${field} "${value}" is declared by both ${previous} and ${source}.`);
    seen.set(value, source);
  }
}

/** Discover themes and plugins beneath a project root without evaluating plugin code. */
export async function discoverDirectories(root: string, options: DiscoveryOptions = {}): Promise<DirectoryDiscovery> {
  const projectRoot = await canonicalRoot(root);
  const themeRoot = await resolveScanDirectory(projectRoot, options.themeDir, DEFAULT_THEME_DIR, 'themeDir');
  const pluginRoot = await resolveScanDirectory(projectRoot, options.pluginDir, DEFAULT_PLUGIN_DIR, 'pluginDir');
  const budgets = DEFAULT_LOCAL_BUILD_BUDGETS;
  const config = createLocalConfig();
  const files = new Set<string>();
  const directories = new Set<string>([themeRoot, pluginRoot]);
  const assets = new Map<string, LocalBuildAsset>();
  const themes: DiscoveredTheme[] = [];
  const plugins: DiscoveredPlugin[] = [];
  const themeSources = new Map<string, string>();

  const recordAssets = (collectedAssets: readonly LocalBuildAsset[]) => {
    for (const asset of collectedAssets) {
      const previous = assets.get(asset.path);
      if (previous !== undefined) {
        if (previous.digest !== asset.digest || previous.bytes !== asset.bytes || previous.mime !== asset.mime) {
          throw new Error(`Resource ${asset.path} was read with conflicting contents.`);
        }
      } else {
        assets.set(asset.path, asset);
      }
      files.add(resolve(projectRoot, asset.path));
    }
  };

  const themeDirectories = await childDirectories(themeRoot);
  for (const directory of themeDirectories) {
    directories.add(directory);
    const stylesheet = join(directory, THEME_STYLESHEET);
    if (!(await isFile(stylesheet))) continue;
    const folder = basename(directory);
    const resourceId = `directory-theme/${folder}.css`;
    const inlined = await inlineStylesheet(stylesheet, resourceId, projectRoot, config, budgets);
    files.add(stylesheet);
    recordAssets(inlined.assets);
    const metadataFile = join(directory, THEME_METADATA);
    const metadata = await readThemeMetadata(metadataFile);
    files.add(metadataFile);
    let theme: LocalThemePackage;
    try { theme = defineLocalTheme(buildThemeInput(folder, resourceId, inlined.css, metadata)); }
    catch (error) { throw new Error(`Invalid theme ${metadata === null ? stylesheet : metadataFile}: ${messageOf(error)}`); }
    themes.push(Object.freeze({ file: stylesheet, theme }));
    themeSources.set(stylesheet, metadata === null ? stylesheet : metadataFile);
  }
  themes.sort((left, right) => compareCodeUnits(left.file, right.file));
  assertUniqueThemeField(themes, themeSources, 'name');
  assertUniqueThemeField(themes, themeSources, 'id');

  const pluginDirectories = await childDirectories(pluginRoot);
  for (const directory of pluginDirectories) {
    directories.add(directory);
    const entries: string[] = [];
    for (const name of PLUGIN_ENTRIES) {
      const candidate = join(directory, name);
      if (await isFile(candidate)) entries.push(candidate);
    }
    if (entries.length === 0) continue;
    if (entries.length > 1) throw new Error(`Plugin directory ${directory} declares more than one entry: ${entries.join(', ')}.`);
    const entry = entries[0];
    files.add(entry);
    const stylesheet = join(directory, COMPONENT_STYLESHEET);
    files.add(stylesheet);
    const resources: LocalStyleResource[] = [];
    if (await isFile(stylesheet)) {
      const resourceId = `directory-plugin/${basename(directory)}.css`;
      const inlined = await inlineStylesheet(stylesheet, resourceId, projectRoot, config, budgets);
      recordAssets(inlined.assets);
      resources.push(Object.freeze({ id: resourceId, css: inlined.css }));
    }
    plugins.push(Object.freeze({ file: entry, resources: Object.freeze(resources) }));
  }
  plugins.sort((left, right) => compareCodeUnits(left.file, right.file));

  return Object.freeze({
    projectPath: (file: string) => posixRelative(projectRoot, file) || '.',
    themes: Object.freeze(themes),
    plugins: Object.freeze(plugins),
    files: Object.freeze(sortedUnique(files)),
    directories: Object.freeze(sortedUnique(directories)),
    assets: Object.freeze([...assets.values()].sort((left, right) => compareCodeUnits(left.path, right.path))),
  });
}
