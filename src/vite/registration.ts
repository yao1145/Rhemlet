import type { LocalBuildAsset, LocalStandaloneBuild } from '../build';
import { compareCodeUnits, isRecord, normalizePath } from '../build/diagnostics';
import type { LocalReactPackage, LocalReactPresetPackage } from '../react/package';
import type { LocalThemePackage } from '../sdk/theme';
import { LOCAL_REACT_PRESET_PROTOCOL } from '../sdk/version';
import type { DirectoryDiscovery } from './discovery';

/** Plain discovery facts exposed for verification; never functions or config. */
export interface DiscoveryMetadata {
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly themes: readonly { readonly file: string; readonly id: string; readonly name: string }[];
  readonly plugins: readonly { readonly file: string; readonly resources: readonly string[] }[];
  readonly assets: readonly LocalBuildAsset[];
}

export interface DirectoryRegistrationSource {
  readonly code: string;
  readonly forExport: () => string;
  readonly files: readonly string[];
}

export interface ComponentOwner {
  readonly file: string;
  readonly id: string;
  readonly name: string;
}

export interface ThemeOwner {
  readonly file: string;
  readonly id: string;
  readonly name: string;
}

const isComponentEntry = (value: unknown): boolean => isRecord(value)
  && isRecord(value.definition) && typeof value.definition.id === 'string'
  && typeof value.definition.name === 'string' && typeof value.render === 'function';

const isPackageEntry = (value: unknown): value is LocalReactPackage => isRecord(value)
  && Array.isArray(value.components) && value.components.every(isComponentEntry)
  && (value.resources === undefined || Array.isArray(value.resources))
  && (value.themes === undefined || Array.isArray(value.themes))
  && (value.notices === undefined || Array.isArray(value.notices));

/** Resolve the `LocalReactPackage` exported by one `plugin/` entry module. */
export function readLocalReactPackage(namespace: unknown, file: string): LocalReactPackage {
  if (!isRecord(namespace)) throw new Error(`ReactiveMD package entry ${file} did not provide a module namespace.`);
  if (isPackageEntry(namespace.default)) return namespace.default;
  const candidates: LocalReactPackage[] = [];
  const names: string[] = [];
  for (const key of Object.keys(namespace)) {
    const value = key === 'default' ? undefined : namespace[key];
    if (isPackageEntry(value) && !candidates.includes(value)) { candidates.push(value); names.push(key); }
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error(`ReactiveMD package entry ${file} exports more than one distinct LocalReactPackage (${names.join(', ')}); export one default package or exactly one distinct named package.`);
  }
  throw new Error(`ReactiveMD package entry ${file} must export a LocalReactPackage as its default export or as exactly one distinct named export.`);
}

export type LocalEntryPackage =
  | { readonly kind: 'package'; readonly value: LocalReactPackage }
  | { readonly kind: 'preset'; readonly value: LocalReactPresetPackage };

/**
 * Self-contained classifier (inlined into generated browser registration
 * modules via `.toString()`). Do not reference outer module scope here.
 */
export function classifyLocalEntryPackage(
  namespace: unknown,
  file: string,
  presetProtocol: string,
): LocalEntryPackage {
  const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const comp = (v: unknown): boolean => rec(v) && rec(v.definition) && typeof v.definition.id === 'string' && typeof v.definition.name === 'string' && typeof v.render === 'function';
  const preset = (v: unknown): v is LocalReactPresetPackage => rec(v) && v.protocol === presetProtocol && rec(v.preset) && Array.isArray(v.components) && v.components.every(comp) && (v.resources === undefined || Array.isArray(v.resources)) && (v.notices === undefined || Array.isArray(v.notices));
  const pkg = (v: unknown): v is LocalReactPackage => rec(v) && Array.isArray(v.components) && v.components.every(comp) && (v.resources === undefined || Array.isArray(v.resources)) && (v.themes === undefined || Array.isArray(v.themes)) && (v.notices === undefined || Array.isArray(v.notices));
  if (!rec(namespace)) throw new Error(`ReactiveMD package entry ${file} did not provide a module namespace.`);
  const keys = Object.hasOwn(namespace, 'default') ? ['default', ...Object.keys(namespace).filter((k) => k !== 'default')] : Object.keys(namespace);
  const distinct: { readonly name: string; readonly value: unknown }[] = [];
  const seen = new Set<object>();
  for (const name of keys) {
    const value = namespace[name];
    if (typeof value === 'object' && value !== null && !seen.has(value)) { seen.add(value); distinct.push({ name, value }); }
  }
  for (const entry of distinct) {
    if (!rec(entry.value)) continue;
    const declaresPreset = Object.hasOwn(entry.value, 'preset') || (Object.hasOwn(entry.value, 'protocol') && Array.isArray(entry.value.components));
    if (!declaresPreset && entry.value.protocol !== presetProtocol) continue;
    if (entry.value.protocol !== presetProtocol) {
      throw new Error(`ReactiveMD package entry ${file} export "${entry.name}" declares unsupported React preset protocol ${JSON.stringify(entry.value.protocol)}; expected "${presetProtocol}".`);
    }
    if (!preset(entry.value)) {
      throw new Error(`ReactiveMD package entry ${file} export "${entry.name}" declares protocol "${presetProtocol}" but is not a valid LocalReactPresetPackage.`);
    }
  }
  const presets = distinct.filter((e) => preset(e.value));
  const packages = distinct.filter((e) => !preset(e.value) && pkg(e.value));
  if (presets.length > 0 && packages.length > 0) {
    throw new Error(`ReactiveMD package entry ${file} exports both a LocalReactPresetPackage ("${presets[0].name}") and a LocalReactPackage ("${packages[0].name}"); export exactly one package or preset package.`);
  }
  const candidates = presets.length > 0 ? presets : packages;
  const preferred = distinct.find((e) => e.name === 'default');
  const chosen = preferred !== undefined && candidates.includes(preferred) ? preferred : candidates.length === 1 ? candidates[0] : undefined;
  if (chosen !== undefined) {
    return presets.length > 0
      ? { kind: 'preset', value: chosen.value as LocalReactPresetPackage }
      : { kind: 'package', value: chosen.value as LocalReactPackage };
  }
  if (candidates.length > 1) {
    const kind = presets.length > 0 ? 'LocalReactPresetPackage' : 'LocalReactPackage';
    throw new Error(`ReactiveMD package entry ${file} exports more than one distinct ${kind} (${candidates.map((e) => e.name).join(', ')}); export one default package or exactly one distinct named package.`);
  }
  throw new Error(`ReactiveMD package entry ${file} must export a LocalReactPackage or LocalReactPresetPackage as its default export or as exactly one distinct named export.`);
}

/**
 * Reject duplicate component/theme identities across entries. Self-contained
 * so generated registration modules can inline it via `.toString()`.
 */
export function assertUniqueRegistration(components: readonly ComponentOwner[], themes: readonly ThemeOwner[]): void {
  const check = (items: readonly { file: string; id: string; name: string }[], idLabel: string, nameLabel: (n: string) => string) => {
    const ids = new Map<string, string>();
    const names = new Map<string, string>();
    for (const item of items) {
      const priorId = ids.get(item.id);
      if (priorId !== undefined) throw new Error(`ReactiveMD ${idLabel} "${item.id}" is declared by ${priorId} and ${item.file}.`);
      ids.set(item.id, item.file);
      const priorName = names.get(item.name);
      if (priorName !== undefined) throw new Error(`ReactiveMD ${nameLabel(item.name)} is declared by ${priorName} and ${item.file}.`);
      names.set(item.name, item.file);
    }
  };
  check(components, 'component id', (n) => `component tag <${n}>`);
  check(themes, 'theme id', (n) => `theme name "${n}"`);
}

/** Serialize discovery facts without functions or derived config. */
export function discoveryMetadata(discovery: DirectoryDiscovery, label = normalizePath): DiscoveryMetadata {
  return {
    files: Object.freeze(discovery.files.map(label)),
    directories: Object.freeze(discovery.directories.map(label)),
    themes: Object.freeze(discovery.themes.map((item) => Object.freeze({ file: label(item.file), id: item.theme.id, name: item.theme.name }))),
    plugins: Object.freeze(discovery.plugins.map((item) => Object.freeze({ file: label(item.file), resources: Object.freeze(item.resources.map((r) => r.id)) }))),
    assets: Object.freeze(discovery.assets.map(({ path, digest, bytes, mime }) => Object.freeze({ path, digest, bytes, mime }))),
  };
}

export interface DirectoryRegistrationOptions {
  readonly useAliasedReactHost?: boolean;
  readonly prepared?: boolean;
  readonly defaultPreset?: boolean | 'minimal';
  readonly fonts?: import('../contracts/font-aliases').LocalFontAliases;
}

/** Generate the single registration module used by every consumer. */
export function createDirectoryRegistration(
  discovery: DirectoryDiscovery,
  styleId: string,
  options: DirectoryRegistrationOptions = {},
): DirectoryRegistrationSource {
  return Object.freeze({
    code: registrationCode(discovery, styleId, options, normalizePath),
    forExport: () => registrationCode(discovery, 'export', { ...options, prepared: false }, discovery.projectPath),
    files: Object.freeze(discovery.files.map(normalizePath)),
  });
}

function registrationCode(
  discovery: DirectoryDiscovery,
  styleId: string,
  options: DirectoryRegistrationOptions,
  label: (file: string) => string,
): string {
  const installDefaultPreset = options.defaultPreset === undefined || options.defaultPreset === true;
  const minimal = options.defaultPreset === 'minimal';
  const imports = discovery.plugins
    .map((item, index) => `import * as __rmdPlugin${index} from ${JSON.stringify(normalizePath(item.file))};`)
    .join('\n');
  const pluginTable = discovery.plugins
    .map((item, index) => `  { file: ${JSON.stringify(label(item.file))}, namespace: __rmdPlugin${index}, resources: ${JSON.stringify(item.resources)} }`)
    .join(',\n');
  const hostModule = minimal ? 'reactive-md/react/minimal' : options.prepared ? 'reactive-md/react/prepared' : (options.useAliasedReactHost ? 'reactive-md/react' : 'reactive-md/react/worker-render');
  return `${imports}
import { ${options.prepared && !minimal ? 'createPreparedWorkerHost as createReactHost' : 'createReactHost'} } from ${JSON.stringify(hostModule)};
${minimal ? 'import { minimalReactPresetPackage } from "reactive-md/presets/minimal/react";' : ''}

const __rmdClassifyEntry = ${classifyLocalEntryPackage.toString().replace(/^export\s+/, '')};
const __rmdAssertUnique = ${assertUniqueRegistration.toString().replace(/^export\s+/, '')};
const __rmdInstallDefaultPreset = ${JSON.stringify(installDefaultPreset)};
const __rmdPresetProtocol = ${JSON.stringify(LOCAL_REACT_PRESET_PROTOCOL)};
const __rmdThemeEntries = ${JSON.stringify(discoveredThemes(discovery, label))};
const __rmdPluginEntries = [
${pluginTable}
];
export let discovery = ${JSON.stringify(discoveryMetadata(discovery, label))};
export const extensions = Object.freeze({});

function __rmdCompose(directoryEntries) {
  const packages = [];
  const presets = ${minimal ? '[minimalReactPresetPackage]' : '__rmdInstallDefaultPreset ? ["default"] : []'};
  const components = ${minimal ? 'minimalReactPresetPackage.components.map(({ definition }) => ({ file: "reactive-md/presets/minimal/react", id: definition.id, name: definition.name }))' : '[]'};
  const themeOwners = [];
  const collectComponents = (list, file, kind) => {
    for (const component of list) {
      const definition = component && component.definition;
      if (!definition || typeof definition.id !== "string" || typeof definition.name !== "string") {
        throw new Error("ReactiveMD " + kind + " entry " + file + " contains a component without a manifest id and name.");
      }
      components.push({ file, id: definition.id, name: definition.name });
    }
  };
  for (const entry of __rmdPluginEntries) {
    const found = __rmdClassifyEntry(entry.namespace, entry.file, __rmdPresetProtocol);
    if (found.kind === "preset") {
      const preset = found.value;
      presets.push({ ...preset, resources: [...(preset.resources ?? []), ...entry.resources] });
      collectComponents(preset.components, entry.file, "preset");
    } else {
      const pkg = found.value;
      packages.push({ ...pkg, resources: [...(pkg.resources ?? []), ...entry.resources] });
      collectComponents(pkg.components, entry.file, "package");
      for (const theme of pkg.themes ?? []) themeOwners.push({ file: entry.file, id: theme.id, name: theme.name });
    }
  }
  for (const entry of directoryEntries) themeOwners.push({ file: entry.file, id: entry.theme.id, name: entry.theme.name });
  __rmdAssertUnique(components, themeOwners);
  const notices = __rmdPluginEntries.flatMap(entry => Array.isArray(entry.namespace.notices) ? entry.namespace.notices : []);
  const themes = directoryEntries.map((entry) => entry.theme);
  const resources = __rmdPluginEntries.flatMap(entry => entry.resources);
  return { host: createReactHost({ packages, themes, notices, presets, resources, fonts: ${JSON.stringify(options.fonts)} }) };
}

let __rmdState = __rmdCompose(__rmdThemeEntries);
export let host = __rmdState.host, config = host.config, reactConfig = host.reactConfig, resources = host.resources, css = host.css, notices = host.notices;
let __rmdStyle;
if (typeof document !== "undefined") {
  __rmdStyle = document.createElement("style");
  __rmdStyle.dataset.reactiveMdHost = ${JSON.stringify(styleId)};
  __rmdStyle.textContent = css;
  document.head.append(__rmdStyle);
}
if (import.meta.hot) {
  import.meta.hot.dispose(() => { __rmdStyle?.remove(); });
  import.meta.hot.on("reactive-md:themes", (payload) => {
    if (!payload || !Array.isArray(payload.themes)) return;
    __rmdState = __rmdCompose(payload.themes);
    host = __rmdState.host;
    ({ config, reactConfig, resources, css, notices } = host);
    if (payload.discovery !== undefined) discovery = payload.discovery;
    if (__rmdStyle) __rmdStyle.textContent = css;
  });
}
`;
}

/** Merge scanner assets into the offline build result without replacing collector assets. */
export function mergeDiscoveredAssets(bundle: LocalStandaloneBuild, assets: readonly LocalBuildAsset[]): LocalStandaloneBuild {
  if (assets.length === 0) return bundle;
  const byPath = new Map(bundle.assets.map((asset) => [asset.path, asset] as const));
  let added = false;
  for (const asset of assets) {
    const existing = byPath.get(asset.path);
    if (existing) {
      if (existing.digest !== asset.digest || existing.bytes !== asset.bytes || existing.mime !== asset.mime) {
        throw new Error(`ReactiveMD asset ${asset.path} has conflicting contents.`);
      }
      continue;
    }
    byPath.set(asset.path, asset);
    added = true;
  }
  if (!added) return bundle;
  const merged = Object.freeze([...byPath.values()].sort((a, b) => compareCodeUnits(a.path, b.path)));
  return Object.freeze({ ...bundle, assets: merged, manifest: Object.freeze({ ...bundle.manifest, inlinedAssets: merged }) });
}

/** Theme entries from one snapshot, for the development refresh payload. */
export const discoveredThemes = (
  discovery: DirectoryDiscovery,
  label = normalizePath,
): readonly { readonly file: string; readonly theme: LocalThemePackage }[] =>
  Object.freeze(discovery.themes.map((item) => Object.freeze({ file: label(item.file), theme: item.theme })));
