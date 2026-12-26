import { localHash } from './hash';
import { readLocalFontAliases } from '../contracts/font-aliases';
import { DANGEROUS_KEYS, defineLocalComponent, isLocalComponentId, isPlainRecord, localComponentDigest } from './manifest';
import type { LocalThemePackage } from './theme';
import { LOCAL_PRESET_PROTOCOL, isLocalVersion } from './version';
import type {
  LocalComponentAuthoring,
  LocalComponentDefinition,
  LocalComponentText,
  LocalPresetAuthoring,
  LocalPresetPackage,
  LocalPresetReference,
} from './types';

/** Preset packages are plain, frozen semantic data. */

const MAX_PRESET_ID_LENGTH = 160;
const MAX_PRESET_COMPONENTS = 256;
const MAX_PRESET_DEPENDENCIES = 32;
const MAX_PRESET_AUTHORING = 256;
const MAX_PRESET_TEXT_LENGTH = 4096;
const PRESET_ID = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const PRESET_KEYS = new Set(['protocol', 'id', 'version', 'components', 'authoring', 'themes', 'dependencies', 'metadata']);
const AUTHORING_KEYS = new Set(['title', 'description', 'category', 'insertText']);
const METADATA_KEYS = new Set(['title', 'description']);
const DEPENDENCY_KEYS = new Set(['id', 'version']);
const validatedPresets = new WeakSet<object>();

function presetError(path: string, message: string): never {
  throw new Error(`Invalid local preset (${path}): ${message}`);
}
const byKey = <T>(key: (item: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

function checkKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(record)) {
    if (DANGEROUS_KEYS.has(key)) presetError(path, `field "${key}" is not allowed.`);
    if (!allowed.has(key)) presetError(path, `unknown field "${key}".`);
  }
}

function readText(value: unknown, path: string): LocalComponentText {
  if (!isPlainRecord(value)) presetError(path, 'must be a locale-keyed string map.');
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort()) {
    if (DANGEROUS_KEYS.has(key)) presetError(path, `locale "${key}" is not allowed.`);
    if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(key)) presetError(path, `locale "${key}" must look like "en" or "zh-CN".`);
    const text = value[key];
    if (typeof text !== 'string' || text.length > MAX_PRESET_TEXT_LENGTH) presetError(path, `locale "${key}" must be a bounded string.`);
    out[key] = text;
  }
  return Object.freeze(out);
}

function readAuthoring(value: unknown): LocalComponentAuthoring {
  if (!isPlainRecord(value)) presetError('authoring', 'must be an object.');
  checkKeys(value, AUTHORING_KEYS, 'authoring');
  const bounded = (v: unknown, path: string, limit: number): string => {
    if (typeof v !== 'string' || v.length > limit) presetError(path, 'must be a bounded string.');
    return v;
  };
  return Object.freeze({
    ...(value.title !== undefined ? { title: readText(value.title, 'authoring.title') } : {}),
    ...(value.description !== undefined ? { description: readText(value.description, 'authoring.description') } : {}),
    ...(value.category !== undefined ? { category: bounded(value.category, 'authoring.category', 64) } : {}),
    ...(value.insertText !== undefined ? { insertText: bounded(value.insertText, 'authoring.insertText', MAX_PRESET_TEXT_LENGTH) } : {}),
  });
}

function readAuthoringList(value: unknown, components: readonly LocalComponentDefinition[]): readonly LocalPresetAuthoring[] {
  if (!Array.isArray(value)) presetError('authoring', 'must be an array.');
  if (value.length > MAX_PRESET_AUTHORING) presetError('authoring', `accepts at most ${MAX_PRESET_AUTHORING} entries.`);
  const known = new Set(components.map((c) => c.id));
  const seen = new Set<string>();
  const entries = value.map((entry, index) => {
    if (!isPlainRecord(entry)) presetError(`authoring[${index}]`, 'must be an object.');
    checkKeys(entry, new Set(['componentId', 'authoring']), `authoring[${index}]`);
    const componentId = entry.componentId;
    if (typeof componentId !== 'string' || !isLocalComponentId(componentId)) {
      presetError(`authoring[${index}].componentId`, 'must be a lowercase namespaced id.');
    }
    if (!known.has(componentId)) presetError(`authoring[${index}].componentId`, `"${componentId}" is not declared by this preset.`);
    if (seen.has(componentId)) presetError('authoring', `component "${componentId}" is declared more than once.`);
    seen.add(componentId);
    return Object.freeze({ componentId, authoring: readAuthoring(entry.authoring) });
  });
  return Object.freeze(entries.sort(byKey((a) => a.componentId)));
}

function readDependencies(value: unknown): readonly LocalPresetReference[] {
  if (!Array.isArray(value)) presetError('dependencies', 'must be an array.');
  if (value.length > MAX_PRESET_DEPENDENCIES) presetError('dependencies', `accepts at most ${MAX_PRESET_DEPENDENCIES} entries.`);
  const seen = new Set<string>();
  const deps = value.map((entry, index) => {
    if (!isPlainRecord(entry)) presetError(`dependencies[${index}]`, 'must be an object.');
    checkKeys(entry, DEPENDENCY_KEYS, `dependencies[${index}]`);
    const { id, version } = entry;
    if (typeof id !== 'string' || !isLocalComponentId(id)) presetError(`dependencies[${index}].id`, 'must be a lowercase namespaced id.');
    if (seen.has(id)) presetError('dependencies', `"${id}" is declared more than once.`);
    seen.add(id);
    if (typeof version !== 'string' || !isLocalVersion(version)) presetError(`dependencies[${index}].version`, 'must be an exact semantic version.');
    return Object.freeze({ id, version });
  });
  return Object.freeze(deps.sort(byKey((a) => a.id)));
}

/** Semantic readers treat preset themes as opaque bounded data. */
function readThemeList(value: unknown): readonly LocalThemePackage[] {
  if (!Array.isArray(value)) presetError('themes', 'must be an array.');
  const ids = new Set<string>();
  const names = new Set<string>();
  const themes = value.map((entry, index) => {
    if (!isPlainRecord(entry)) presetError(`themes[${index}]`, 'must be an object.');
    const { id, name, version } = entry;
    if (typeof id !== 'string' || id.length === 0) presetError(`themes[${index}].id`, 'must be a non-empty string.');
    if (typeof name !== 'string' || name.length === 0) presetError(`themes[${index}].name`, 'must be a non-empty string.');
    if (typeof version !== 'string' || !isLocalVersion(version)) presetError(`themes[${index}].version`, 'must be a semantic version.');
    if (ids.has(id)) presetError('themes', `theme id "${id}" is declared more than once.`);
    if (names.has(name)) presetError('themes', `theme name "${name}" is declared more than once.`);
    ids.add(id);
    names.add(name);
    const fonts = readLocalFontAliases(entry.fonts, `themes[${index}].fonts`);
    return Object.freeze({ ...entry, ...(entry.fonts !== undefined ? { fonts } : {}) }) as unknown as LocalThemePackage;
  });
  return Object.freeze(themes.sort(byKey((a) => a.id)));
}

/** Validate, clone and freeze one preset package. */
export function readLocalPresetPackage(value: unknown): LocalPresetPackage {
  if (isPlainRecord(value) && validatedPresets.has(value)) return value as unknown as LocalPresetPackage;
  if (!isPlainRecord(value)) presetError('preset', 'must be an object.');
  checkKeys(value, PRESET_KEYS, 'preset');
  if (value.protocol !== LOCAL_PRESET_PROTOCOL) presetError('protocol', `must be "${LOCAL_PRESET_PROTOCOL}".`);
  const { id, version } = value;
  if (typeof id !== 'string' || id.length > MAX_PRESET_ID_LENGTH || !PRESET_ID.test(id)) presetError('id', 'must be a lowercase namespaced id.');
  if (typeof version !== 'string' || !isLocalVersion(version)) presetError('version', 'must be a semantic version such as "1.0.0".');
  if (!Array.isArray(value.components)) presetError('components', 'must be an array.');
  if (value.components.length > MAX_PRESET_COMPONENTS) presetError('components', `accepts at most ${MAX_PRESET_COMPONENTS} components.`);
  const ids = new Set<string>();
  const names = new Set<string>();
  const components = value.components.map((entry, index) => {
    let component: LocalComponentDefinition;
    try {
      component = defineLocalComponent(entry as LocalComponentDefinition);
    } catch (error) {
      presetError(`components[${index}]`, error instanceof Error ? error.message : String(error));
    }
    if (ids.has(component.id)) presetError('components', `component id "${component.id}" is declared more than once.`);
    if (names.has(component.name)) presetError('components', `component name "${component.name}" is declared more than once.`);
    ids.add(component.id);
    names.add(component.name);
    return component;
  });
  const authoring = value.authoring === undefined ? undefined : readAuthoringList(value.authoring, components);
  const themes = value.themes === undefined ? undefined : readThemeList(value.themes);
  const dependencies = value.dependencies === undefined ? undefined : readDependencies(value.dependencies);
  let metadata: LocalPresetPackage['metadata'];
  if (value.metadata !== undefined) {
    if (!isPlainRecord(value.metadata)) presetError('metadata', 'must be an object.');
    checkKeys(value.metadata, METADATA_KEYS, 'metadata');
    metadata = Object.freeze({
      ...(value.metadata.title === undefined ? {} : { title: readText(value.metadata.title, 'metadata.title') }),
      ...(value.metadata.description === undefined ? {} : { description: readText(value.metadata.description, 'metadata.description') }),
    });
  }
  const sourceComponents = value.components as readonly LocalComponentDefinition[];
  const componentsOut = Object.isFrozen(sourceComponents)
    && sourceComponents.length === components.length
    && sourceComponents.every((entry, index) => entry === components[index])
    ? sourceComponents
    : Object.freeze(components);
  const preset: LocalPresetPackage = Object.freeze({
    protocol: LOCAL_PRESET_PROTOCOL, id, version, components: componentsOut,
    ...(authoring ? { authoring } : {}),
    ...(themes ? { themes } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(metadata ? { metadata } : {}),
  });
  validatedPresets.add(preset);
  return preset;
}

/** Public factory mirroring `defineLocalComponent`. */
export const defineLocalPreset = (input: LocalPresetPackage): LocalPresetPackage => readLocalPresetPackage(input);

/** Semantic preset digest excluding authoring, metadata, themes and declaration order. */
export function localPresetDigest(preset: LocalPresetPackage): string {
  const validated = readLocalPresetPackage(preset);
  return localHash(JSON.stringify({
    protocol: LOCAL_PRESET_PROTOCOL,
    id: validated.id,
    version: validated.version,
    components: validated.components.map((c) => ({ id: c.id, version: c.version, digest: localComponentDigest(c) })).sort(byKey((a) => a.id)),
    dependencies: (validated.dependencies ?? []).map((d) => ({ id: d.id, version: d.version })).sort(byKey((a) => a.id)),
  }));
}
