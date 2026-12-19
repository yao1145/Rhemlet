import defaultPreset from '../presets/default';
import { findLocalCompatProfile, localCompatProfiles, type LocalCompatProfile } from '../sdk/compat-profile';
import { localConfigFromAssembly, localLegacyV1Key, resolveLocalAssembly } from '../sdk/assembly';
import { readLocalPresetPackage } from '../sdk/preset';
import { LOCAL_ASSEMBLY_PROTOCOL } from '../sdk/version';
import type {
  LocalAssemblySnapshot, LocalConfig, LocalConfigInput, LocalPresetInput, LocalPresetPackage, LocalPresetReference,
} from '../sdk/types';
import type { Diagnostic, LocalDocument } from '../local/types';
import { fail, readComponents, readPresetReferences, validateCompatProfileComponents } from '../sdk/config-validation';
import { createAssemblyConfig, readAssemblyConfig, invalidConfigKey, readInputThemes, validateDocumentConfig } from './config-core';

export { MAX_LOCAL_SDK_THEMES, MAX_LOCAL_SDK_CONFIG_BYTES } from './config-core';

/** Identifiers the default preset contributes in phase one. */
export const DEFAULT_PRESET_ID = defaultPreset.id;
export const DEFAULT_PRESET_VERSION = defaultPreset.version;

const DEFAULT_PRESET_IDENTITY: LocalPresetReference = Object.freeze({
  id: DEFAULT_PRESET_ID,
  version: DEFAULT_PRESET_VERSION,
});

/** Create an immutable, validated instance configuration. */
export function createLocalConfig(input: LocalConfigInput = {}): LocalConfig {
  return createAssemblyConfig(input, defaultPreset);
}

let defaultConfig: LocalConfig | undefined;

/** Shared, immutable default assembly for internal compiler and view entry points. */
export function getDefaultLocalConfig(): LocalConfig {
  return defaultConfig ??= createLocalConfig();
}

// A release build has already validated this exact immutable default preset.
// Custom inputs still go through readLocalConfig; source and watch builds
// compute the key from their live assembly.
declare const __RMD_DEFAULT_COMPONENT_KEY__: string;

/** Fingerprint of the manifests that the compiler actually used. */
export function localComponentConfigKey(config?: LocalConfig): string {
  if (config !== undefined) return readLocalConfig(config).key;
  return typeof __RMD_DEFAULT_COMPONENT_KEY__ === 'string' ? __RMD_DEFAULT_COMPONENT_KEY__ : getDefaultLocalConfig().key;
}

export function validateLocalDocumentConfig(document: LocalDocument, config?: LocalConfig): Diagnostic[] {
  return validateDocumentConfig(document, config === undefined ? getDefaultLocalConfig() : readLocalConfig(config));
}

/**
 * Build the semantic preset for a profile hit. The current built-in package is
 * reused only when the profile identity is the current default; otherwise the
 * profile identity names the same verified default semantics.
 */
function presetForCompatProfile(profile: LocalCompatProfile): LocalPresetPackage {
  if (profile.preset.id === defaultPreset.id && profile.preset.version === defaultPreset.version) {
    return defaultPreset;
  }
  return readLocalPresetPackage({
    ...defaultPreset,
    id: profile.preset.id,
    version: profile.preset.version,
  });
}

/**
 * Read a v1 configuration through a compatibility profile. v1 never carried
 * replacements or custom presets; both become migration errors instead of
 * being silently accepted.
 */
function readLegacyConfig(
  value: Record<string, unknown>,
  profiles: readonly LocalCompatProfile[],
): LocalConfig {
  const requested = readPresetReferences(value.presets, DEFAULT_PRESET_IDENTITY, profiles);
  const selected = requested[0] ?? DEFAULT_PRESET_IDENTITY;
  const profile = findLocalCompatProfile(selected, profiles);
  if (profile === undefined) {
    fail(
      'presets',
      `local.config.migration-unsupported: no compatibility profile matches preset "${selected.id}" ${selected.version}.`,
    );
  }
  const legacyRule = profile.legacyKeys[0];
  if (legacyRule === undefined) {
    fail(
      'presets',
      `local.config.migration-unsupported: profile "${profile.name}" has no legacy key mapping.`,
    );
  }
  validateCompatProfileComponents(profile, defaultPreset.components);
  const preset = presetForCompatProfile(profile);
  const components = readComponents(value.components, defaultPreset.components);
  if (components.some((component) => component.replaces !== undefined)) {
    fail('config', 'replaces is not supported by reactive-md-config/v1.');
  }
  const themes = readInputThemes(value.themes);
  const assembly: LocalAssemblySnapshot = Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: Object.freeze([preset]),
    components,
    replacementPolicy: 'forbid',
    themes,
  });
  const resolved = resolveLocalAssembly(assembly, { legacyProfiles: profiles });
  const legacyKey = localLegacyV1Key(profile.preset, resolved.components);
  const legacyKeys = [
    ...resolved.legacyKeys,
    ...(resolved.legacyKeys.some((entry) => entry.key === legacyKey)
      ? []
      : [Object.freeze({ profile: legacyRule.profile, key: legacyKey })]),
  ];
  const config = localConfigFromAssembly(assembly, resolved, legacyKeys);
  return config;
}

/**
 * Revalidate arbitrary configuration data, including a Worker snapshot or a
 * hand-built payload. Supplied derived fields are ignored and rebuilt from the
 * assembly snapshot.
 *
 * `additionalProfiles` extends the SDK-built-in compatibility table with
 * explicit data. It never infers a legacy identity from the current SDK
 * version.
 */
export function readLocalConfig(
  value: unknown,
  additionalProfiles: readonly LocalCompatProfile[] = [],
): LocalConfig {
  return readAssemblyConfig(value, legacy => readLegacyConfig(legacy, localCompatProfiles(additionalProfiles)));
}

/** Cache/transport key that never throws; invalid payloads stay distinct. */
export function localConfigKey(value: unknown): string {
  try {
    return readLocalConfig(value).key;
  } catch {
    return invalidConfigKey(value);
  }
}

/**
 * Worker-side copy. A valid configuration is revalidated into fresh frozen
 * data; an invalid one is passed through so the compiler can report it.
 */
export function snapshotLocalConfig(value: unknown): unknown {
  try {
    return readLocalConfig(value);
  } catch {
    return value;
  }
}

export type { LocalPresetInput };
