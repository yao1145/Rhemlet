import { readLocalFontAliases } from '../contracts/font-aliases';
import { LOCAL_COMPAT_PROFILES } from '../sdk/compat-profile';
import { migrateConfig } from '../sdk/legacy-config';
import { localConfigFromAssembly, readLocalAssemblySnapshot, resolveLocalAssembly } from '../sdk/assembly';
export { invalidConfigKey } from '../sdk/hash';
import { localJsonByteLength, readLocalComponentManifest } from '../sdk/manifest';
import { readLocalPresetPackage } from '../sdk/preset';
import { defineLocalTheme, type LocalThemeInput, type LocalThemePackage } from '../sdk/theme';
import { LEGACY_CONFIG_PROTOCOL, LOCAL_ASSEMBLY_PROTOCOL, LOCAL_CONFIG_PROTOCOL, LOCAL_CONFIG_PROTOCOL_V2 } from '../sdk/version';
import type { LocalAssemblySnapshot, LocalConfig, LocalConfigInput, LocalPresetPackage } from '../sdk/types';
import type { Diagnostic, LocalDocument } from '../local/types';
import { CONFIG_KEYS, MAX_LOCAL_SDK_CONFIG_BYTES, checkKeys, fail, isPlainRecord } from '../sdk/config-validation';

/** Bounded theme/resource registration budgets for one configuration. */
export const MAX_LOCAL_SDK_THEMES = 16;
export { MAX_LOCAL_SDK_CONFIG_BYTES };

const INPUT_KEYS = new Set(['presets', 'components', 'replacements', 'themes', 'fonts']);
const THEME_KEYS = new Set(['id', 'name', 'version', 'protocol', 'colorSchemes', 'css', 'fonts']);
const trustedConfigs = new WeakSet<object>();
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function wrap<T>(path: string, fn: () => T): T {
  try { return fn(); } catch (error) { throw fail(path, error instanceof Error ? error.message : String(error)); }
}

export function readInputThemes(value: unknown): readonly LocalThemePackage[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('themes', 'must be an array.');
  if (value.length > MAX_LOCAL_SDK_THEMES) fail('themes', `accepts at most ${MAX_LOCAL_SDK_THEMES} themes.`);
  const ids = new Set<string>();
  const names = new Set<string>();
  return Object.freeze(value.map((entry) => {
    if (!isPlainRecord(entry)) fail('themes', 'each theme must be an object.');
    checkKeys(entry, THEME_KEYS, 'theme');
    const theme = wrap('theme', () => defineLocalTheme(entry as unknown as LocalThemeInput));
    if (ids.has(theme.id)) fail('themes', `theme id "${theme.id}" is declared more than once.`);
    if (names.has(theme.name)) fail('themes', `theme name "${theme.name}" is declared more than once.`);
    ids.add(theme.id);
    names.add(theme.name);
    return theme;
  }).sort((a, b) => cmp(a.id, b.id)));
}

function readPresetInput(value: unknown, index: number, defaultPreset?: LocalPresetPackage): LocalPresetPackage {
  const path = `presets[${index}]`;
  if (typeof value === 'string') {
    if (!defaultPreset) fail(path, 'provide a preset package.');
    if (value !== 'default' && value !== defaultPreset.id) {
      fail(path, `unsupported preset "${value}"; phase one accepts only the built-in default package.`);
    }
    return defaultPreset;
  }
  if (!isPlainRecord(value)) fail(path, 'must be a preset package, "default" or a preset reference.');
  if (value.protocol !== undefined || value.components !== undefined) {
    return wrap(path, () => readLocalPresetPackage(value));
  }
  if (!defaultPreset) fail(path, 'provide a preset package.');
  if (typeof value.id !== 'string') fail(`${path}.id`, 'must be a string.');
  if (typeof value.version !== 'string') fail(`${path}.version`, 'must be a string.');
  if ((value.id === 'default' ? defaultPreset.id : value.id) !== defaultPreset.id) {
    fail(path, `unsupported preset "${value.id}"; phase one accepts only "${defaultPreset.id}".`);
  }
  if (value.version !== defaultPreset.version) fail(`${path}.version`, `must be "${defaultPreset.version}".`);
  return defaultPreset;
}

function readPresetInputs(value: unknown, defaultPreset?: LocalPresetPackage): readonly LocalPresetPackage[] {
  if (value === undefined) return Object.freeze(defaultPreset ? [defaultPreset] : []);
  if (!Array.isArray(value)) fail('presets', 'must be an array.');
  const seen = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const preset = readPresetInput(entry, index, defaultPreset);
    if (seen.has(preset.id)) fail('presets', `preset "${preset.id}" is selected more than once.`);
    seen.add(preset.id);
    return preset;
  }).sort((a, b) => cmp(a.id, b.id)));
}

function readInputComponents(value: unknown): readonly ReturnType<typeof readLocalComponentManifest>[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('components', 'must be an array.');
  return Object.freeze(value
    .map((entry, index) => wrap(`components[${index}]`, () => readLocalComponentManifest(entry)))
    .sort((a, b) => cmp(a.id, b.id)
      || (a.replaces === undefined ? 0 : 1) - (b.replaces === undefined ? 0 : 1)
      || cmp(a.version, b.version)
      || cmp(a.name, b.name)));
}

function buildConfigFromAssembly(assembly: LocalAssemblySnapshot): LocalConfig {
  const normalized: LocalAssemblySnapshot = Object.freeze({
    ...assembly,
    presets: Object.freeze(assembly.presets.map((preset) => readLocalPresetPackage(preset))),
    themes: readInputThemes(assembly.themes),
  });
  const config = localConfigFromAssembly(normalized, resolveLocalAssembly(normalized, { legacyProfiles: LOCAL_COMPAT_PROFILES }));
  trustedConfigs.add(config);
  return config;
}

export function createAssemblyConfig(input: LocalConfigInput, defaultPreset?: LocalPresetPackage): LocalConfig {
  const raw: unknown = input;
  if (!isPlainRecord(raw)) fail('config', 'must be an object.');
  checkKeys(raw, INPUT_KEYS, 'config');
  const replacementPolicy = raw.replacements ?? 'allow';
  if (replacementPolicy !== 'allow' && replacementPolicy !== 'forbid') fail('replacements', 'must be "allow" or "forbid".');
  const fonts = readLocalFontAliases(raw.fonts, 'fonts');
  const assembly: LocalAssemblySnapshot = Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: readPresetInputs(raw.presets, defaultPreset),
    components: readInputComponents(raw.components),
    replacementPolicy,
    themes: readInputThemes(raw.themes),
    ...(fonts ? { fonts } : {}),
  });
  if (localJsonByteLength(assembly) > MAX_LOCAL_SDK_CONFIG_BYTES) {
    fail('config', `serialized size exceeds the ${MAX_LOCAL_SDK_CONFIG_BYTES}-byte budget.`);
  }
  return buildConfigFromAssembly(assembly);
}

/** Older compiled documents have no fingerprint and retain contract-based checks. */
export function validateDocumentConfig(document: LocalDocument, config: LocalConfig): Diagnostic[] {
  const installed = readAssemblyConfig(config);
  const documentKey = document.componentConfigKey;
  if (documentKey === undefined || documentKey === installed.key || installed.legacyKeys.some((e) => e.key === documentKey)) {
    return [];
  }
  return [{
    code: 'local.extension.config-mismatch', severity: 'error',
    message: 'The document compiler configuration differs from the installed renderer. Recompile with the same host.config used by host.reactConfig (including Worker requests).',
    range: { start: 0, end: 0 }, line: 1, column: 1,
  }];
}

/** Validate a portable assembly. Standard supplies the legacy v1 reader. */
export function readAssemblyConfig(value: unknown, legacy?: (value: Record<string, unknown>) => LocalConfig): LocalConfig {
  if (typeof value === 'object' && value !== null && trustedConfigs.has(value)) return value as LocalConfig;
  if (!isPlainRecord(value)) fail('config', 'must be an object.');
  checkKeys(value, CONFIG_KEYS, 'config');
  const normalized = migrateConfig(value);
  if ((normalized.protocol === LOCAL_CONFIG_PROTOCOL || normalized.protocol === LEGACY_CONFIG_PROTOCOL) && legacy) {
    const config = legacy(normalized);
    trustedConfigs.add(config);
    return config;
  }
  if (normalized.protocol !== LOCAL_CONFIG_PROTOCOL_V2) {
    fail('config.protocol', legacy ? `must be "${LOCAL_CONFIG_PROTOCOL_V2}" (or legacy "${LOCAL_CONFIG_PROTOCOL}" / "${LEGACY_CONFIG_PROTOCOL}").` : `must be "${LOCAL_CONFIG_PROTOCOL_V2}".`);
  }
  return buildConfigFromAssembly(readLocalAssemblySnapshot(normalized.assembly));
}
