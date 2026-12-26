import defaultPreset from '../presets/default';
import { findLocalCompatProfile, localCompatProfiles, type LocalCompatProfile } from '../sdk/compat-profile';
import { localConfigFromAssembly, localLegacyV1Key, resolveLocalAssembly } from '../sdk/assembly';
import { readLocalPresetPackage } from '../sdk/preset';
import { LOCAL_ASSEMBLY_PROTOCOL } from '../sdk/version';
import type { LocalAssemblySnapshot, LocalConfig, LocalConfigInput, LocalPresetInput, LocalPresetReference } from '../sdk/types';
import type { Diagnostic, LocalDocument } from '../local/types';
import { fail, readComponents, readPresetReferences, validateCompatProfileComponents } from '../sdk/config-validation';
import { createAssemblyConfig, readAssemblyConfig, invalidConfigKey, readInputThemes, validateDocumentConfig } from './config-core';

export { MAX_LOCAL_SDK_THEMES, MAX_LOCAL_SDK_CONFIG_BYTES } from './config-core';

/** Identifiers the default preset contributes in phase one. */
export const DEFAULT_PRESET_ID = defaultPreset.id;
export const DEFAULT_PRESET_VERSION = defaultPreset.version;

const DEFAULT_PRESET_IDENTITY: LocalPresetReference = Object.freeze({ id: DEFAULT_PRESET_ID, version: DEFAULT_PRESET_VERSION });

/** Create an immutable, validated instance configuration. */
export const createLocalConfig = (input: LocalConfigInput = {}): LocalConfig => createAssemblyConfig(input, defaultPreset);

let defaultConfig: LocalConfig | undefined;

/** Shared, immutable default assembly for internal compiler and view entry points. */
export const getDefaultLocalConfig = (): LocalConfig => (defaultConfig ??= createLocalConfig());

declare const __RHM_DEFAULT_COMPONENT_KEY__: string;

/** Fingerprint of the manifests that the compiler actually used. */
export function localComponentConfigKey(config?: LocalConfig): string {
  if (config !== undefined) return readLocalConfig(config).key;
  return typeof __RHM_DEFAULT_COMPONENT_KEY__ === 'string' ? __RHM_DEFAULT_COMPONENT_KEY__ : getDefaultLocalConfig().key;
}

export const validateLocalDocumentConfig = (document: LocalDocument, config?: LocalConfig): Diagnostic[] =>
  validateDocumentConfig(document, config === undefined ? getDefaultLocalConfig() : readLocalConfig(config));

/** Read a v1 configuration through an explicit compatibility profile. */
function readLegacyConfig(value: Record<string, unknown>, profiles: readonly LocalCompatProfile[]): LocalConfig {
  const selected = readPresetReferences(value.presets, DEFAULT_PRESET_IDENTITY, profiles)[0] ?? DEFAULT_PRESET_IDENTITY;
  const profile = findLocalCompatProfile(selected, profiles);
  if (!profile) {
    fail('presets', `local.config.migration-unsupported: no compatibility profile matches preset "${selected.id}" ${selected.version}.`);
  }
  const legacyRule = profile.legacyKeys[0];
  if (!legacyRule) fail('presets', `local.config.migration-unsupported: profile "${profile.name}" has no legacy key mapping.`);
  validateCompatProfileComponents(profile, defaultPreset.components);
  const preset = profile.preset.id === defaultPreset.id && profile.preset.version === defaultPreset.version
    ? defaultPreset
    : readLocalPresetPackage({ ...defaultPreset, id: profile.preset.id, version: profile.preset.version });
  const components = readComponents(value.components, defaultPreset.components);
  if (components.some((c) => c.replaces !== undefined)) fail('config', `replaces is not supported by ${String(value.protocol)}.`);
  const assembly: LocalAssemblySnapshot = Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: Object.freeze([preset]),
    components,
    replacementPolicy: 'forbid',
    themes: readInputThemes(value.themes),
  });
  const resolved = resolveLocalAssembly(assembly, { legacyProfiles: profiles });
  const legacyKey = localLegacyV1Key(profile.preset, resolved.components, legacyRule.profile);
  const legacyKeys = resolved.legacyKeys.some((e) => e.key === legacyKey)
    ? resolved.legacyKeys
    : [...resolved.legacyKeys, Object.freeze({ profile: legacyRule.profile, key: legacyKey })];
  return localConfigFromAssembly(assembly, resolved, legacyKeys);
}

/** Revalidate arbitrary configuration data; derived fields are rebuilt from the assembly. */
export const readLocalConfig = (value: unknown, additionalProfiles: readonly LocalCompatProfile[] = []): LocalConfig =>
  readAssemblyConfig(value, (legacy) => readLegacyConfig(legacy, localCompatProfiles(additionalProfiles)));

/** Cache/transport key that never throws; invalid payloads stay distinct. */
export function localConfigKey(value: unknown): string {
  try { return readLocalConfig(value).key; } catch { return invalidConfigKey(value); }
}

/** Worker-side copy: valid configs are frozen; invalid ones pass through for reporting. */
export function snapshotLocalConfig(value: unknown): unknown {
  try { return readLocalConfig(value); } catch { return value; }
}

export type { LocalPresetInput };
