import { localConfigFromAssembly, localLegacyV1Key, readLocalAssemblySnapshot, resolveLocalAssembly } from './assembly';
import { findLocalCompatProfile, localCompatProfiles, type LocalCompatProfile } from './compat-profile';
import { localJsonByteLength } from './manifest';
import { defineLocalPreset } from './preset-core';
import { CONFIG_KEYS, MAX_LOCAL_SDK_CONFIG_BYTES, checkKeys, fail, isPlainRecord, readComponents, readPresetReferences, validateCompatProfileComponents } from './config-validation';
import { LOCAL_ASSEMBLY_PROTOCOL, LOCAL_CONFIG_PROTOCOL, LOCAL_CONFIG_PROTOCOL_V2, LOCAL_PRESET_PROTOCOL } from './version';
import { DEFAULT_PRESET_ID, DEFAULT_PRESET_VERSION } from './default-identity';
import type { LocalAssemblySnapshot, LocalComponentDefinition, LocalConfig, LocalPresetPackage } from './types';

/** Semantic SDK-configuration reader for single compilation (theme-free). */

export const DEFAULT_COMPILER_PRESET = Object.freeze({
  id: DEFAULT_PRESET_ID,
  version: DEFAULT_PRESET_VERSION,
}) as { readonly id: string; readonly version: string };

const ASSEMBLY_KEYS = new Set(['protocol', 'presets', 'components', 'replacementPolicy', 'themes', 'fonts']);
const presetCache = new WeakMap<object, LocalPresetPackage>();
const keyCache = new WeakMap<object, string>();

function presetFor(
  defaults: readonly LocalComponentDefinition[],
  identity: { readonly id: string; readonly version: string } = DEFAULT_COMPILER_PRESET,
): LocalPresetPackage | undefined {
  if (defaults.length === 0) return undefined;
  const isDefault = identity.id === DEFAULT_COMPILER_PRESET.id && identity.version === DEFAULT_COMPILER_PRESET.version;
  if (isDefault) {
    const cached = presetCache.get(defaults);
    if (cached) return cached;
  }
  const preset = defineLocalPreset({ protocol: LOCAL_PRESET_PROTOCOL, id: identity.id, version: identity.version, components: defaults });
  if (isDefault) presetCache.set(defaults, preset);
  return preset;
}

const makeAssembly = (preset: LocalPresetPackage | undefined, components: readonly LocalComponentDefinition[]): LocalAssemblySnapshot =>
  Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: Object.freeze(preset ? [preset] : []),
    components,
    replacementPolicy: 'forbid',
    themes: Object.freeze([]),
  });

function finalizeConfig(
  assembly: LocalAssemblySnapshot,
  defaults: readonly LocalComponentDefinition[],
  profiles: readonly LocalCompatProfile[],
  legacyKey?: string,
  legacyKeyProfile = 'reactive-md-config/v1',
): LocalConfig {
  const resolved = resolveLocalAssembly(assembly, { legacyProfiles: defaults.length > 0 ? profiles : [] });
  const legacyKeys = [
    ...resolved.legacyKeys,
    ...(legacyKey !== undefined && !resolved.legacyKeys.some((entry) => entry.key === legacyKey)
      ? [Object.freeze({ profile: legacyKeyProfile, key: legacyKey })]
      : []),
  ];
  const config = localConfigFromAssembly(assembly, resolved, legacyKeys);
  if (localJsonByteLength(assembly) > MAX_LOCAL_SDK_CONFIG_BYTES) {
    fail('config', `serialized size exceeds the ${MAX_LOCAL_SDK_CONFIG_BYTES}-byte budget.`);
  }
  return config;
}

/** Validate configuration data for compilation; derived fields are rebuilt from the assembly. */
export function readCompilerConfig(
  value: unknown,
  defaults: readonly LocalComponentDefinition[] = [],
  additionalProfiles: readonly LocalCompatProfile[] = [],
): LocalConfig {
  const profiles = localCompatProfiles(additionalProfiles);
  if (!isPlainRecord(value)) fail('config', 'must be an object.');
  checkKeys(value, CONFIG_KEYS, 'config');
  if (value.protocol === LOCAL_CONFIG_PROTOCOL_V2) {
    if (!isPlainRecord(value.assembly)) fail('assembly', 'must be an object.');
    checkKeys(value.assembly, ASSEMBLY_KEYS, 'assembly');
    if (value.assembly.protocol !== LOCAL_ASSEMBLY_PROTOCOL) fail('assembly.protocol', `must be "${LOCAL_ASSEMBLY_PROTOCOL}".`);
    return finalizeConfig(readLocalAssemblySnapshot(value.assembly), defaults, profiles);
  }
  if (value.protocol !== LOCAL_CONFIG_PROTOCOL) {
    fail('config.protocol', `must be "${LOCAL_CONFIG_PROTOCOL_V2}" (or legacy "${LOCAL_CONFIG_PROTOCOL}").`);
  }
  const selected = readPresetReferences(value.presets, DEFAULT_COMPILER_PRESET, profiles)[0] ?? DEFAULT_COMPILER_PRESET;
  const profile = findLocalCompatProfile(selected, profiles);
  if (!profile) {
    fail('presets', `local.config.migration-unsupported: no compatibility profile matches preset "${selected.id}" ${selected.version}.`);
  }
  const legacyRule = profile.legacyKeys[0];
  if (!legacyRule) {
    fail('presets', `local.config.migration-unsupported: profile "${profile.name}" has no legacy key mapping.`);
  }
  validateCompatProfileComponents(profile, defaults);
  const components = readComponents(value.components, defaults);
  if (components.some((c) => c.replaces !== undefined)) fail('config', 'replaces is not supported by reactive-md-config/v1.');
  const assembly = makeAssembly(presetFor(defaults, profile.preset), components);
  const legacyKey = defaults.length > 0 ? localLegacyV1Key(profile.preset, components) : undefined;
  return finalizeConfig(assembly, defaults, profiles, legacyKey, legacyRule.profile);
}

/** Default semantic key for one assembled compiler profile. */
export function compilerDefaultConfigKey(defaults: readonly LocalComponentDefinition[]): string {
  const cached = keyCache.get(defaults);
  if (cached !== undefined) return cached;
  const key = resolveLocalAssembly(makeAssembly(presetFor(defaults), Object.freeze([]))).key;
  keyCache.set(defaults, key);
  return key;
}
