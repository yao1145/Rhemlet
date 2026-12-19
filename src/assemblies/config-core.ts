import { readLocalFontAliases } from '../contracts/font-aliases';
import { LOCAL_COMPAT_PROFILES } from '../sdk/compat-profile';
import {
  localConfigFromAssembly,
  readLocalAssemblySnapshot,
  resolveLocalAssembly,
} from '../sdk/assembly';
import { localHash } from '../sdk/hash';
import { localJsonByteLength, readLocalComponentManifest } from '../sdk/manifest';
import { readLocalPresetPackage } from '../sdk/preset';
import { defineLocalTheme } from '../sdk/theme';
import type { LocalThemeInput, LocalThemePackage } from '../sdk/theme';
import {
  LOCAL_ASSEMBLY_PROTOCOL,
  LOCAL_CONFIG_PROTOCOL,
  LOCAL_CONFIG_PROTOCOL_V2,
} from '../sdk/version';
import type {
  LocalAssemblySnapshot,
  LocalConfig,
  LocalConfigInput,
  LocalPresetPackage,
} from '../sdk/types';
import type { Diagnostic, LocalDocument } from '../local/types';
import {
  CONFIG_KEYS,
  MAX_LOCAL_SDK_CONFIG_BYTES,
  checkKeys,
  fail,
  isPlainRecord,
} from '../sdk/config-validation';

/** Bounded theme/resource registration budgets for one configuration. */
export const MAX_LOCAL_SDK_THEMES = 16;
/** Aggregate serialized-size budget for one configuration, including theme CSS. */
export { MAX_LOCAL_SDK_CONFIG_BYTES };

const INPUT_KEYS = new Set(['presets', 'components', 'replacements', 'themes', 'fonts']);

/**
 * Configurations produced by this module are deeply frozen and already
 * validated. Remembering them by identity keeps per-block compile keys cheap
 * without ever trusting an arbitrary caller-supplied object.
 */
const trustedConfigs = new WeakSet<object>();

function readThemePackage(value: unknown): LocalThemePackage {
  if (!isPlainRecord(value)) fail('themes', 'each theme must be an object.');
  checkKeys(value, new Set(['id', 'name', 'version', 'protocol', 'colorSchemes', 'css', 'fonts']), 'theme');
  try {
    return defineLocalTheme(value as unknown as LocalThemeInput);
  } catch (error) {
    fail('theme', error instanceof Error ? error.message : String(error));
  }
}

export function readInputThemes(value: unknown): readonly LocalThemePackage[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('themes', 'must be an array.');
  if (value.length > MAX_LOCAL_SDK_THEMES) fail('themes', `accepts at most ${MAX_LOCAL_SDK_THEMES} themes.`);
  const ids = new Set<string>();
  const names = new Set<string>();
  const themes: LocalThemePackage[] = [];
  for (const entry of value) {
    const theme = readThemePackage(entry);
    if (ids.has(theme.id)) fail('themes', `theme id "${theme.id}" is declared more than once.`);
    if (names.has(theme.name)) fail('themes', `theme name "${theme.name}" is declared more than once.`);
    ids.add(theme.id);
    names.add(theme.name);
    themes.push(theme);
  }
  return Object.freeze(themes.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)));
}

function readPresetInput(value: unknown, index: number, defaultPreset?: LocalPresetPackage): LocalPresetPackage {
  if (typeof value === 'string') {
    if (!defaultPreset) fail(`presets[${index}]`, 'provide a preset package.');
    if (value !== 'default' && value !== defaultPreset.id) {
      fail(`presets[${index}]`, `unsupported preset "${value}"; phase one accepts only the built-in default package.`);
    }
    return defaultPreset;
  }
  if (!isPlainRecord(value)) fail(`presets[${index}]`, 'must be a preset package, "default" or a preset reference.');
  if (value.protocol !== undefined || value.components !== undefined) {
    try {
      return readLocalPresetPackage(value);
    } catch (error) {
      fail(`presets[${index}]`, error instanceof Error ? error.message : String(error));
    }
  }
  if (!defaultPreset) fail(`presets[${index}]`, 'provide a preset package.');
  const id = value.id;
  const version = value.version;
  if (typeof id !== 'string') fail(`presets[${index}].id`, 'must be a string.');
  if (typeof version !== 'string') fail(`presets[${index}].version`, 'must be a string.');
  const normalized = id === 'default' ? defaultPreset.id : id;
  if (normalized !== defaultPreset.id) {
    fail(`presets[${index}]`, `unsupported preset "${id}"; phase one accepts only "${defaultPreset.id}".`);
  }
  if (version !== defaultPreset.version) fail(`presets[${index}].version`, `must be "${defaultPreset.version}".`);
  return defaultPreset;
}

function readPresetInputs(value: unknown, defaultPreset?: LocalPresetPackage): readonly LocalPresetPackage[] {
  if (value === undefined) return Object.freeze(defaultPreset ? [defaultPreset] : []);
  if (!Array.isArray(value)) fail('presets', 'must be an array.');
  const presets: LocalPresetPackage[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const preset = readPresetInput(value[index], index, defaultPreset);
    if (seen.has(preset.id)) fail('presets', `preset "${preset.id}" is selected more than once.`);
    seen.add(preset.id);
    presets.push(preset);
  }
  return Object.freeze([...presets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

function readInputComponents(value: unknown): readonly ReturnType<typeof readLocalComponentManifest>[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('components', 'must be an array.');
  const components = value.map((entry, index) => {
    try {
      return readLocalComponentManifest(entry);
    } catch (error) {
      fail(`components[${index}]`, error instanceof Error ? error.message : String(error));
    }
  });
  return Object.freeze(components.sort((left, right) => {
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    const leftReplacement = left.replaces === undefined ? 0 : 1;
    const rightReplacement = right.replaces === undefined ? 0 : 1;
    if (leftReplacement !== rightReplacement) return leftReplacement - rightReplacement;
    if (left.version !== right.version) return left.version < right.version ? -1 : 1;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  }));
}

function readReplacementPolicy(value: unknown): 'allow' | 'forbid' {
  if (value === undefined) return 'allow';
  if (value !== 'allow' && value !== 'forbid') fail('replacements', 'must be "allow" or "forbid".');
  return value;
}

function buildAssembly(input: unknown, path: string, defaultPreset?: LocalPresetPackage): LocalAssemblySnapshot {
  if (!isPlainRecord(input)) fail(path, 'must be an object.');
  checkKeys(input, INPUT_KEYS, path);
  const fonts = readLocalFontAliases(input.fonts, 'fonts');
  const assembly: LocalAssemblySnapshot = Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: readPresetInputs(input.presets, defaultPreset),
    components: readInputComponents(input.components),
    replacementPolicy: readReplacementPolicy(input.replacements),
    themes: readInputThemes(input.themes),
    ...(fonts ? { fonts } : {}),
  });
  if (localJsonByteLength(assembly) > MAX_LOCAL_SDK_CONFIG_BYTES) {
    fail(path, `serialized size exceeds the ${MAX_LOCAL_SDK_CONFIG_BYTES}-byte budget.`);
  }
  return assembly;
}

function normalizeAssembly(assembly: LocalAssemblySnapshot): LocalAssemblySnapshot {
  return Object.freeze({
    ...assembly,
    presets: Object.freeze(assembly.presets.map((preset) => readLocalPresetPackage(preset))),
    themes: readInputThemes(assembly.themes),
  });
}

function buildConfigFromAssembly(assembly: LocalAssemblySnapshot): LocalConfig {
  const normalized = normalizeAssembly(assembly);
  const resolved = resolveLocalAssembly(normalized, {
    legacyProfiles: LOCAL_COMPAT_PROFILES,
  });
  const config = localConfigFromAssembly(normalized, resolved);
  trustedConfigs.add(config);
  return config;
}

export function createAssemblyConfig(input: LocalConfigInput, defaultPreset?: LocalPresetPackage): LocalConfig {
  return buildConfigFromAssembly(buildAssembly(input, 'config', defaultPreset));
}

function legacyAliasKeys(config: LocalConfig): ReadonlySet<string> {
  return new Set(config.legacyKeys.map((entry) => entry.key));
}

/** Older compiled documents have no fingerprint and retain contract-based checks. */
export function validateDocumentConfig(document: LocalDocument, config: LocalConfig): Diagnostic[] {
  const installed = readAssemblyConfig(config);
  const documentKey = document.componentConfigKey;
  if (documentKey === undefined) return [];
  if (documentKey === installed.key || legacyAliasKeys(installed).has(documentKey)) return [];
  return [{ code: 'local.extension.config-mismatch', severity: 'error',
    message: 'The document compiler configuration differs from the installed renderer. Recompile with the same host.config used by host.reactConfig (including Worker requests).',
    range: { start: 0, end: 0 }, line: 1, column: 1 }];
}

/** Validate a portable assembly. Standard supplies the legacy v1 reader. */
export function readAssemblyConfig(value: unknown, legacy?: (value: Record<string, unknown>) => LocalConfig): LocalConfig {
  if (typeof value === 'object' && value !== null && trustedConfigs.has(value)) return value as LocalConfig;
  if (!isPlainRecord(value)) fail('config', 'must be an object.');
  checkKeys(value, CONFIG_KEYS, 'config');
  if (value.protocol === LOCAL_CONFIG_PROTOCOL && legacy) {
    const config = legacy(value);
    trustedConfigs.add(config);
    return config;
  }
  if (value.protocol !== LOCAL_CONFIG_PROTOCOL_V2) {
    const expected = legacy
      ? `must be "${LOCAL_CONFIG_PROTOCOL_V2}" (or legacy "${LOCAL_CONFIG_PROTOCOL}").`
      : `must be "${LOCAL_CONFIG_PROTOCOL_V2}".`;
    fail('config.protocol', expected);
  }
  return buildConfigFromAssembly(readLocalAssemblySnapshot(value.assembly));
}

export function invalidConfigKey(value: unknown): string {
  try {
    return 'invalid:' + localHash(JSON.stringify(value));
  } catch {
    return 'invalid';
  }
}
