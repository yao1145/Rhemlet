import { LOCAL_HTML_NAMES } from '../contracts/html-names';
import { LOCAL_KERNEL_DECLARATIONS } from '../contracts/schema-core';
import { DANGEROUS_KEYS, MAX_LOCAL_SDK_COMPONENTS, isPlainRecord, localComponentDigest, readLocalComponentManifest } from './manifest';
import { LOCAL_SDK_VERSION, localVersionSatisfies } from './version';
import type { LocalComponentDefinition, LocalPresetReference } from './types';
import type { LocalCompatProfile } from './compat-profile';

/** Theme-free SDK configuration validation shared by SDK and single-compilation readers. */

/** Aggregate serialized-size budget for one configuration, excluding themes. */
export const MAX_LOCAL_SDK_CONFIG_BYTES = 16 * 1024 * 1024;
export { DANGEROUS_KEYS, isPlainRecord };
export const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'protocol', 'key', 'assembly', 'presets', 'components', 'replacements',
  'registry', 'themes', 'fonts', 'legacyKeys',
]);

export function fail(path: string, message: string): never {
  throw new Error(`Invalid local SDK config (${path}): ${message}`);
}

export function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (DANGEROUS_KEYS.has(key)) fail(path, `field "${key}" is not allowed.`);
    if (!allowed.has(key)) fail(path, `unknown field "${key}".`);
  }
}

/** Read selected preset references against the default identity and compatibility profiles. */
export function readPresetReferences(
  value: unknown,
  preset: LocalPresetReference,
  profiles: readonly LocalCompatProfile[] = [],
): readonly LocalPresetReference[] {
  if (value === undefined) return Object.freeze([preset]);
  if (!Array.isArray(value)) fail('presets', 'must be an array.');
  if (value.length === 0) fail('presets', 'must select at least the default preset.');
  const candidates: LocalPresetReference[] = [];
  for (const candidate of [preset, ...profiles.map((p) => p.preset)]) {
    if (!candidates.some((entry) => entry.id === candidate.id && entry.version === candidate.version)) candidates.push(candidate);
  }
  const seen = new Set<string>();
  const presets: LocalPresetReference[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    let id: string;
    let version: string | undefined;
    if (typeof entry === 'string') {
      id = entry;
    } else if (isPlainRecord(entry)) {
      if (typeof entry.id !== 'string') fail(`presets[${index}].id`, 'must be a string.');
      id = entry.id;
      if (entry.version !== undefined) {
        if (typeof entry.version !== 'string') fail(`presets[${index}].version`, 'must be a string.');
        version = entry.version;
      }
    } else {
      fail(`presets[${index}]`, 'must be a preset id or preset reference.');
    }
    const normalized = id === 'default' ? preset.id : id;
    const matches = candidates.filter((candidate) => candidate.id === normalized);
    const match = version === undefined
      ? (matches.length === 1 ? matches[0] : undefined)
      : matches.find((candidate) => candidate.version === version);
    if (!match) {
      const verText = matches.length > 0 && version !== undefined ? ` version "${version}"` : '';
      fail(`presets[${index}]`, `unsupported preset "${id}"${verText}; local.config.migration-unsupported: no compatibility profile matches this identity.`);
    }
    if (seen.has(match.id)) fail('presets', `"${match.id}" is selected more than once.`);
    if (presets.length > 0 && presets[0].id !== match.id) fail('presets', 'reactive-md-config/v1 selects exactly one default preset identity.');
    seen.add(match.id);
    presets.push(match);
  }
  return Object.freeze(presets);
}

/** Verify the optional legacy component snapshot against installed manifests. */
export function validateCompatProfileComponents(
  profile: LocalCompatProfile,
  installed: readonly LocalComponentDefinition[],
): void {
  if (profile.components === undefined) return;
  const byId = new Map(installed.map((c) => [c.id, c]));
  for (const expected of profile.components) {
    const actual = byId.get(expected.id);
    if (!actual || actual.name !== expected.name || actual.version !== expected.version || localComponentDigest(actual) !== expected.digest) {
      fail('presets', `local.config.migration-unsupported: profile "${profile.name}" cannot map legacy component "${expected.id}".`);
    }
  }
}

function validateDependencies(
  components: readonly LocalComponentDefinition[],
  defaults: readonly LocalComponentDefinition[],
): void {
  const byId = new Map(components.map((c) => [c.id, c]));
  const builtins = new Set(defaults.flatMap((c) => [c.name, c.id]));
  for (const component of components) {
    const kernelRange = component.requires?.kernel;
    if (kernelRange !== undefined && !localVersionSatisfies(LOCAL_SDK_VERSION, kernelRange)) {
      fail('requires', `component "${component.id}" requires kernel ${kernelRange}, but ${LOCAL_SDK_VERSION} is installed.`);
    }
    for (const dep of component.dependencies ?? []) {
      const installed = byId.get(dep.id)?.version ?? (builtins.has(dep.id) ? LOCAL_SDK_VERSION : null);
      if (installed === null) fail('dependencies', `component "${component.id}" requires missing component "${dep.id}".`);
      if (dep.version !== undefined && !localVersionSatisfies(installed, dep.version)) {
        fail('dependencies', `component "${component.id}" requires "${dep.id}" ${dep.version}, but version ${installed} is installed.`);
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: readonly string[]): void => {
    const status = state.get(id);
    if (status === 'done') return;
    if (status === 'visiting') fail('dependencies', `dependency cycle: ${[...path, id].join(' -> ')}.`);
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.dependencies ?? []) {
      if (byId.has(dep.id)) visit(dep.id, [...path, id]);
    }
    state.set(id, 'done');
  };
  for (const id of byId.keys()) visit(id, []);
}

/** Read external component manifests and reject collisions with reserved names. */
export function readComponents(
  value: unknown,
  defaults: readonly LocalComponentDefinition[],
): readonly LocalComponentDefinition[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('components', 'must be an array.');
  if (value.length > MAX_LOCAL_SDK_COMPONENTS) fail('components', `accepts at most ${MAX_LOCAL_SDK_COMPONENTS} external components.`);
  const reserved = new Set<string>([
    ...defaults.map((c) => c.name),
    ...LOCAL_KERNEL_DECLARATIONS.map((s) => s.name),
    ...LOCAL_HTML_NAMES,
    'theme',
  ].map((name) => name.toLowerCase()));
  const ids = new Set(defaults.map((c) => c.id));
  const names = new Set<string>();
  const components = value.map((entry, index) => {
    const component = readLocalComponentManifest(entry);
    if (reserved.has(component.name.toLowerCase())) {
      fail(`components[${index}]`, `name "${component.name}" conflicts with a built-in component, HTML tag or theme declaration.`);
    }
    if (ids.has(component.id)) fail('components', `component id "${component.id}" is declared more than once.`);
    if (names.has(component.name)) fail('components', `component name "${component.name}" is declared more than once.`);
    ids.add(component.id);
    names.add(component.name);
    return component;
  });
  validateDependencies(components, defaults);
  return Object.freeze(components);
}
