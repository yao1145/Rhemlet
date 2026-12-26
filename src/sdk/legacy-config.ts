import { localLegacyHash } from './hash';
import { canonicalLocalComponent, isPlainRecord } from './manifest';
import type { LocalComponentDefinition, LocalPresetPackage, LocalReplacementRecord } from './types';
import {
  LEGACY_CONFIG_PROTOCOL, LEGACY_CONFIG_PROTOCOL_V2, LOCAL_ASSEMBLY_PROTOCOL,
  LOCAL_COMPONENT_PROTOCOL, LOCAL_CONFIG_PROTOCOL_V2, LOCAL_PRESET_PROTOCOL,
} from './version';

// Only rewrite contract fields. User strings, defaults, expressions and metadata
// may legitimately contain either spelling.
const currentId = (id: unknown) => typeof id === 'string' ? id.replace(/^reactive-md\//, 'rhemlet/') : id;
const oldId = (id: string) => id.replace(/^rhemlet\//, 'reactive-md/');
const mapList = (items: unknown, convert: (item: unknown) => unknown) =>
  Array.isArray(items) ? items.map(convert) : items;
const reference = (item: unknown) => isPlainRecord(item) ? { ...item, id: currentId(item.id) } : item;

function component(value: unknown): unknown {
  if (!isPlainRecord(value) || value.protocol !== 'reactive-md-component/v1') return value;
  return {
    ...value, protocol: LOCAL_COMPONENT_PROTOCOL, id: currentId(value.id),
    ...(value.dependencies !== undefined && { dependencies: mapList(value.dependencies, reference) }),
    ...(value.replaces !== undefined && { replaces: reference(value.replaces) }),
    ...(value.styles !== undefined && { styles: mapList(value.styles, currentId) }),
  };
}

function theme(value: unknown): unknown {
  if (!isPlainRecord(value) || value.protocol !== 'reactive-md-theme-1') return value;
  return {
    ...value, protocol: 'rhemlet-theme-1', id: currentId(value.id),
    css: mapList(value.css, resource => {
      if (!isPlainRecord(resource) || typeof resource.css !== 'string') return resource;
      const css = resource.css.replace(/\bdata-rmd-/g, 'data-rhm-').replace(/(--|\.)rmd-/g, '$1rhm-')
        .replace(/\brmd\.(reset|defaults|components|themes|overrides)\b/g, 'rhm.$1');
      return { ...resource, id: currentId(resource.id), css };
    }),
  };
}

function preset(value: unknown): unknown {
  if (!isPlainRecord(value) || value.protocol !== 'reactive-md-preset/v1') return value;
  return {
    ...value, protocol: LOCAL_PRESET_PROTOCOL, id: currentId(value.id),
    components: mapList(value.components, component),
    ...(value.dependencies !== undefined && { dependencies: mapList(value.dependencies, reference) }),
    ...(value.themes !== undefined && { themes: mapList(value.themes, theme) }),
    ...(value.authoring !== undefined && { authoring: mapList(value.authoring, entry =>
      isPlainRecord(entry) ? { ...entry, componentId: currentId(entry.componentId) } : entry) }),
  };
}

/** Normalize before running the same manifest, budget and dependency checks as a new config. */
export function migrateConfig(value: Record<string, unknown>): Record<string, unknown> {
  if (value.protocol === LEGACY_CONFIG_PROTOCOL) {
    return {
      ...value,
      presets: value.presets === undefined ? [{ id: 'reactive-md/default', version: '0.7.0' }] : value.presets,
      components: mapList(value.components, component),
      themes: mapList(value.themes, theme),
    };
  }
  if (value.protocol !== LEGACY_CONFIG_PROTOCOL_V2 || !isPlainRecord(value.assembly)
    || value.assembly.protocol !== 'reactive-md-assembly/v1') return value;
  const assembly = value.assembly;
  return {
    ...value, protocol: LOCAL_CONFIG_PROTOCOL_V2,
    assembly: {
      ...assembly, protocol: LOCAL_ASSEMBLY_PROTOCOL,
      presets: mapList(assembly.presets, preset),
      components: mapList(assembly.components, component),
      themes: mapList(assembly.themes, theme),
    },
  };
}

// Reconstruct the old canonical identity from validated definitions, never
// from a caller-provided key or an unvalidated list of aliases.
const digestCache = new WeakMap<LocalComponentDefinition, string>();
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const oldReference = <T extends { id: string }>(item: T) => ({ ...item, id: oldId(item.id) });

function oldDigest(definition: LocalComponentDefinition): string {
  const cached = digestCache.get(definition);
  if (cached) return cached;
  const manifest = canonicalLocalComponent(definition) as Record<string, unknown>;
  manifest.protocol = 'reactive-md-component/v1';
  manifest.id = oldId(definition.id);
  if (definition.styles) manifest.styles = definition.styles.map(oldId);
  if (definition.dependencies) manifest.dependencies = definition.dependencies.map(oldReference).sort(byId);
  if (definition.replaces) manifest.replaces = oldReference(definition.replaces);
  const digest = localLegacyHash(JSON.stringify(manifest));
  digestCache.set(definition, digest);
  return digest;
}

export function legacyComponents(components: readonly LocalComponentDefinition[], includeName = false) {
  return components.map(c => ({
    id: oldId(c.id), ...(includeName && { name: c.name }), version: c.version, digest: oldDigest(c),
  })).sort(byId);
}

function oldPreset(p: LocalPresetPackage) {
  const id = oldId(p.id);
  const digest = localLegacyHash(JSON.stringify({
    protocol: 'reactive-md-preset/v1', id, version: p.version,
    components: legacyComponents(p.components),
    dependencies: (p.dependencies ?? []).map(d => ({ id: oldId(d.id), version: d.version })).sort(byId),
  }));
  return { id, version: p.version, digest };
}

export function legacyAssemblyKey(
  presets: readonly LocalPresetPackage[],
  registry: readonly LocalComponentDefinition[],
  replacements: readonly LocalReplacementRecord[],
  definitions: readonly LocalComponentDefinition[],
): string {
  const replaced = replacements.map(record => {
    // The replacement and its base can share the same version.
    const base = definitions.find(c => c.id === record.id && c.replaces === undefined)!;
    const replacement = registry.find(c => c.id === record.id)!;
    return {
      ...record, id: oldId(record.id),
      fromDigest: oldDigest(base), toDigest: oldDigest(replacement),
      ...(record.fromPreset && { fromPreset: oldId(record.fromPreset) }),
      ...(record.toPreset && { toPreset: oldId(record.toPreset) }),
    };
  });
  return localLegacyHash(JSON.stringify({
    protocol: LEGACY_CONFIG_PROTOCOL_V2, presets: presets.map(oldPreset).sort(byId),
    registry: legacyComponents(registry, true), replacements: replaced.sort(byId),
  }));
}
