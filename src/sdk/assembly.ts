import { legacyAssemblyKey, legacyComponents } from './legacy-config';
import { localHash, localLegacyHash } from './hash';
import { readLocalFontAliases, type LocalFontAliases } from '../contracts/font-aliases';
import { findLocalCompatProfile, type LocalCompatProfile } from './compat-profile';
import {
  isPlainRecord,
  localComponentDigest,
  localComponentRequirement,
  localStructureFromChildren,
  readLocalComponentManifest,
} from './manifest';
import { localPresetDigest, readLocalPresetPackage } from './preset-core';
import type { LocalStyleResource, LocalThemePackage } from './theme';
import {
  LEGACY_CONFIG_PROTOCOL, LEGACY_CONFIG_PROTOCOL_V2,
  LOCAL_ASSEMBLY_PROTOCOL,
  LOCAL_CONFIG_PROTOCOL,
  LOCAL_CONFIG_PROTOCOL_V2,
  LOCAL_SDK_VERSION,
  isLocalVersion,
  localVersionSatisfies,
  parseLocalVersionRange,
} from './version';
import type {
  LocalAssemblySnapshot,
  LocalComponentAuthoring,
  LocalComponentDefinition,
  LocalComponentReplacement,
  LocalComponentRequirement,
  LocalConfig,
  LocalLegacyConfigKey,
  LocalPresetPackage,
  LocalReplacementRecord,
  LocalResolvedPreset,
} from './types';

/** Deterministic assembly resolver shared by SDK and compiler readers. */

export interface ResolvedLocalAssembly {
  readonly presets: readonly LocalResolvedPreset[];
  readonly components: readonly LocalComponentDefinition[];
  readonly replacements: readonly LocalReplacementRecord[];
  readonly registry: readonly LocalComponentDefinition[];
  readonly themes: readonly LocalThemePackage[];
  readonly key: string;
}

type ContributionOrigin = { readonly kind: 'preset'; readonly id: string } | { readonly kind: 'external' };

interface Contribution {
  readonly definition: LocalComponentDefinition;
  readonly origin: ContributionOrigin;
  readonly index: number;
}

interface ActiveContribution extends Contribution {
  readonly position: number;
  readonly authoring?: LocalComponentAuthoring;
}

const SNAPSHOT_KEYS = new Set(['protocol', 'presets', 'components', 'replacementPolicy', 'themes', 'fonts']);
const MAX_ASSEMBLY_PRESETS = 32;
const MAX_ASSEMBLY_COMPONENTS = 256;
const MAX_ASSEMBLY_THEMES = 32;

function fail(path: string, message: string): never {
  throw new Error(`Invalid local SDK config (${path}): ${message}`);
}
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortById = <T>(items: readonly T[], id: (item: T) => string): T[] => [...items].sort((a, b) => compareText(id(a), id(b)));

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareText)) out[key] = stableValue(value[key]);
    return out;
  }
  return value;
}

const sameSemantics = (left: unknown, right: unknown): boolean =>
  JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));

function readSortedItems<T extends { readonly id: string }>(
  value: unknown,
  path: string,
  max: number,
  unit: string,
  reader: (entry: unknown, index: number) => T,
): readonly T[] {
  if (!Array.isArray(value)) fail(path, 'must be an array.');
  if (value.length > max) fail(path, `accepts at most ${max} ${unit}.`);
  return Object.freeze(sortById(value.map((entry, index) => {
    try {
      return reader(entry, index);
    } catch (error) {
      fail(`${path}[${index}]`, error instanceof Error ? error.message : String(error));
    }
  }), (item) => item.id));
}

function readAssemblyPresets(value: unknown): readonly LocalPresetPackage[] {
  const presets = readSortedItems(value, 'assembly.presets', MAX_ASSEMBLY_PRESETS, 'packages', readLocalPresetPackage);
  const seen = new Set<string>();
  for (const preset of presets) {
    if (seen.has(preset.id)) fail('assembly.presets', `preset "${preset.id}" is selected more than once.`);
    seen.add(preset.id);
  }
  return presets;
}

/**
 * Host themes are opaque bounded data here; full SDK readers revalidate them
 * through `defineLocalTheme` without forcing CSS validation on compilers.
 */
function readAssemblyThemes(value: unknown): readonly LocalThemePackage[] {
  const ids = new Set<string>();
  return readSortedItems(value, 'assembly.themes', MAX_ASSEMBLY_THEMES, 'themes', (entry, index) => {
    const prefix = `assembly.themes[${index}]`;
    if (!isPlainRecord(entry)) fail(prefix, 'must be an object.');
    const { id, name, version } = entry;
    if (typeof id !== 'string' || id.length === 0) fail(`${prefix}.id`, 'must be a non-empty string.');
    if (typeof name !== 'string' || name.length === 0) fail(`${prefix}.name`, 'must be a non-empty string.');
    if (typeof version !== 'string' || !isLocalVersion(version)) fail(`${prefix}.version`, 'must be a semantic version.');
    if (ids.has(id)) fail('assembly.themes', `theme id "${id}" is declared more than once.`);
    ids.add(id);
    const fonts = readLocalFontAliases(entry.fonts, `${prefix}.fonts`);
    return Object.freeze({ ...entry, ...(entry.fonts !== undefined ? { fonts } : {}) }) as unknown as LocalThemePackage;
  });
}

/** Validate and freeze a transported assembly snapshot. */
export function readLocalAssemblySnapshot(value: unknown): LocalAssemblySnapshot {
  if (!isPlainRecord(value)) fail('assembly', 'must be an object.');
  for (const key of Object.keys(value)) {
    if (!SNAPSHOT_KEYS.has(key)) fail('assembly', `unknown field "${key}".`);
  }
  if (value.protocol !== LOCAL_ASSEMBLY_PROTOCOL) fail('assembly.protocol', `must be "${LOCAL_ASSEMBLY_PROTOCOL}".`);
  const replacementPolicy = value.replacementPolicy;
  if (replacementPolicy !== 'allow' && replacementPolicy !== 'forbid') {
    fail('assembly.replacementPolicy', 'must be "allow" or "forbid".');
  }
  const fonts = readLocalFontAliases(value.fonts, 'assembly.fonts');
  return Object.freeze({
    protocol: LOCAL_ASSEMBLY_PROTOCOL,
    presets: readAssemblyPresets(value.presets),
    components: readSortedItems(value.components, 'assembly.components', MAX_ASSEMBLY_COMPONENTS, 'components', readLocalComponentManifest),
    replacementPolicy,
    themes: readAssemblyThemes(value.themes),
    ...(fonts ? { fonts } : {}),
  });
}

function orderPresets(presets: readonly LocalPresetPackage[]): readonly LocalPresetPackage[] {
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const state = new Map<string, 'visiting' | 'done'>();
  const ordered: LocalPresetPackage[] = [];
  const visit = (id: string): void => {
    const status = state.get(id);
    if (status === 'done') return;
    if (status === 'visiting') fail('assembly.presets', `preset dependency cycle at "${id}".`);
    const preset = byId.get(id);
    if (!preset) fail('assembly.presets', `missing preset dependency "${id}".`);
    state.set(id, 'visiting');
    for (const dep of sortById(preset.dependencies ?? [], (item) => item.id)) {
      const target = byId.get(dep.id);
      if (!target) fail('assembly.presets', `preset "${preset.id}" requires missing preset "${dep.id}".`);
      if (!isLocalVersion(dep.version)) fail('assembly.presets', `preset dependency "${dep.id}" must use an exact version.`);
      if (target.version !== dep.version) {
        fail('assembly.presets', `preset "${preset.id}" requires "${dep.id}" ${dep.version}, but ${target.version} is installed.`);
      }
      visit(dep.id);
    }
    state.set(id, 'done');
    ordered.push(preset);
  };
  for (const id of [...byId.keys()].sort(compareText)) visit(id);
  return Object.freeze(ordered);
}

const structureOf = (def: LocalComponentDefinition): unknown =>
  def.structure ?? localStructureFromChildren(def.children) ?? null;

function assertReplacementCompatible(target: Contribution, replacement: Contribution): void {
  const base = target.definition;
  const next = replacement.definition;
  const path = `assembly.replacements["${base.id}"]`;
  if (base.id !== next.id || base.name !== next.name) fail(path, 'the replacement must keep the target id and tag name.');
  if (base.form !== next.form) fail(path, 'the replacement must keep the target form.');
  for (const name of Object.keys(base.props)) {
    const nextProp = next.props[name];
    if (!nextProp) fail(path, `the replacement removed prop "${name}".`);
    const { description: _bd, ...baseSem } = base.props[name];
    const { description: _nd, ...nextSem } = nextProp;
    if (!sameSemantics(baseSem, nextSem)) fail(path, `the replacement changed the semantics of prop "${name}".`);
  }
  for (const name of Object.keys(next.props)) {
    if (!Object.hasOwn(base.props, name) && next.props[name].required === true) {
      fail(path, `the replacement added required prop "${name}".`);
    }
  }
  const baseBindings = base.bindings ?? {};
  const nextBindings = next.bindings ?? {};
  const baseSlots = Object.keys(baseBindings).sort(compareText);
  if (!sameSemantics(baseSlots, Object.keys(nextBindings).sort(compareText))) {
    fail(path, 'the replacement must keep the target binding slots unchanged.');
  }
  for (const slot of baseSlots) {
    if (!sameSemantics(baseBindings[slot], nextBindings[slot])) fail(path, `the replacement changed binding slot "${slot}".`);
  }
  if (!sameSemantics(structureOf(base), structureOf(next))) fail(path, 'the replacement changed the target child structure.');
  if (!sameSemantics(base.rules ?? [], next.rules ?? [])) fail(path, 'the replacement changed semantic rules.');
  if (!sameSemantics(base.slotRelations ?? [], next.slotRelations ?? [])) fail(path, 'the replacement changed slot relations.');
  if ((base.legacyHost === true) !== (next.legacyHost === true)) fail(path, 'the replacement changed legacyHost.');
  if ((['interactive', 'static', 'ssr', 'offline'] as const).some((k) => base.capabilities[k] && !next.capabilities[k])) {
    fail(path, 'the replacement downgraded a declared capability.');
  }
}

const replacementMatches = (target: LocalComponentDefinition, replacement: LocalComponentReplacement): boolean =>
  target.id === replacement.id && (replacement.version === undefined
    || (parseLocalVersionRange(replacement.version) !== null && localVersionSatisfies(target.version, replacement.version)));

type PresetAuthoringIndex = ReadonlyMap<string, ReadonlyMap<string, LocalComponentAuthoring>>;

function indexPresetAuthoring(presets: readonly LocalPresetPackage[]): PresetAuthoringIndex {
  const index = new Map<string, ReadonlyMap<string, LocalComponentAuthoring>>();
  for (const preset of presets) {
    if (preset.authoring?.length) {
      index.set(preset.id, new Map(preset.authoring.map((entry) => [entry.componentId, entry.authoring] as const)));
    }
  }
  return index;
}

function mergeAuthoring(
  base: LocalComponentAuthoring | undefined,
  override: LocalComponentAuthoring | undefined,
): LocalComponentAuthoring | undefined {
  if (override === undefined) return base;
  if (base === undefined) return override;
  const out: Record<string, unknown> = {};
  for (const key of ['title', 'description', 'category', 'insertText'] as const) {
    const val = override[key] ?? base[key];
    if (val !== undefined) out[key] = val;
  }
  return Object.freeze(out) as LocalComponentAuthoring;
}

function effectiveAuthoring(c: Contribution, presetAuthoring: PresetAuthoringIndex): LocalComponentAuthoring | undefined {
  const override = c.origin.kind === 'preset' ? presetAuthoring.get(c.origin.id)?.get(c.definition.id) : undefined;
  return mergeAuthoring(c.definition.authoring, override);
}

function resolveContributions(
  contributions: readonly Contribution[],
  replacementPolicy: 'allow' | 'forbid',
  presetAuthoring: PresetAuthoringIndex,
): { readonly active: readonly ActiveContribution[]; readonly replacements: readonly LocalReplacementRecord[] } {
  const groups = new Map<string, Contribution[]>();
  for (const c of contributions) {
    const group = groups.get(c.definition.id);
    if (group) group.push(c);
    else groups.set(c.definition.id, [c]);
  }
  const active: ActiveContribution[] = [];
  const replacements: LocalReplacementRecord[] = [];
  for (const rawGroup of groups.values()) {
    // Prefer a matching structural column already contributed by another official pack.
    const chartColumn = rawGroup.find((item) => item.definition.id === 'rhemlet/column'
      && item.origin.kind === 'preset' && item.origin.id === 'rhemlet/chart'
      && item.definition.replaces === undefined);
    const sharedColumn = chartColumn && rawGroup.find((item) => item !== chartColumn
      && item.origin.kind === 'preset' && item.origin.id.startsWith('rhemlet/')
      && item.definition.replaces === undefined
      && localComponentDigest(item.definition) === localComponentDigest(chartColumn.definition)
      && JSON.stringify(effectiveAuthoring(item, presetAuthoring)) === JSON.stringify(effectiveAuthoring(chartColumn, presetAuthoring)));
    const group = sharedColumn ? rawGroup.filter((item) => item !== chartColumn) : rawGroup;
    const id = group[0].definition.id;
    if (group.length === 1) {
      const only = group[0];
      if (only.definition.replaces !== undefined) {
        fail('assembly.replacements', replacementPolicy === 'forbid'
          ? `replacement for "${only.definition.id}" is forbidden.`
          : `replacement for "${only.definition.id}" has no base contribution.`);
      }
      const authoring = effectiveAuthoring(only, presetAuthoring);
      active.push({ ...only, position: only.index, ...(authoring !== undefined ? { authoring } : {}) });
      continue;
    }
    const replacers = group.filter((item) => item.definition.replaces !== undefined);
    if (replacementPolicy === 'forbid' && replacers.length > 0) fail('assembly.replacements', `replacement for "${id}" is forbidden.`);
    if (replacers.length === 0) fail('assembly.components', `component id "${id}" is declared more than once.`);
    if (replacers.length > 1) fail('assembly.replacements', `component id "${id}" has more than one replacement.`);
    if (group.length > 2) fail('assembly.replacements', `component id "${id}" has ambiguous base contributions.`);
    const replacement = replacers[0];
    const target = group.find((item) => item !== replacement);
    if (!target) fail('assembly.replacements', `component id "${id}" must have exactly one base.`);
    if (target.definition.replaces !== undefined) fail('assembly.replacements', `component id "${id}" uses a replacement chain.`);
    if (!replacementMatches(target.definition, replacement.definition.replaces as LocalComponentReplacement)) {
      fail('assembly.replacements', `replacement for "${target.definition.id}" does not match base version ${target.definition.version}.`);
    }
    assertReplacementCompatible(target, replacement);
    const authoring = mergeAuthoring(effectiveAuthoring(target, presetAuthoring), effectiveAuthoring(replacement, presetAuthoring));
    active.push({ ...replacement, position: target.index, ...(authoring !== undefined ? { authoring } : {}) });
    replacements.push(Object.freeze({
      id: target.definition.id,
      name: target.definition.name,
      fromVersion: target.definition.version,
      toVersion: replacement.definition.version,
      fromDigest: localComponentDigest(target.definition),
      toDigest: localComponentDigest(replacement.definition),
      ...(target.origin.kind === 'preset' ? { fromPreset: target.origin.id } : {}),
      ...(replacement.origin.kind === 'preset' ? { toPreset: replacement.origin.id } : {}),
    }));
  }
  active.sort((a, b) => a.position - b.position);
  return { active: Object.freeze(active), replacements: Object.freeze(sortById(replacements, (item) => item.id)) };
}

function validateActiveRegistry(active: readonly ActiveContribution[]): void {
  const names = new Map<string, ActiveContribution>();
  const byId = new Map(active.map((item) => [item.definition.id, item.definition]));
  for (const item of active) {
    const def = item.definition;
    const prev = names.get(def.name);
    if (prev !== undefined) {
      fail('assembly.components', prev.origin.kind === 'preset' || item.origin.kind === 'preset'
        ? `name "${def.name}" conflicts with a built-in component "${prev.definition.id}".`
        : `component name "${def.name}" is declared more than once by "${prev.definition.id}" and "${def.id}".`);
    }
    names.set(def.name, item);
    const kernel = def.requires?.kernel;
    if (kernel !== undefined && !localVersionSatisfies(LOCAL_SDK_VERSION, kernel)) {
      fail('assembly.components', `component "${def.id}" requires kernel ${kernel}, but ${LOCAL_SDK_VERSION} is installed.`);
    }
    for (const dep of def.dependencies ?? []) {
      const installed = byId.get(dep.id);
      if (!installed) fail('assembly.dependencies', `component "${def.id}" requires missing component "${dep.id}".`);
      if (dep.version !== undefined && !localVersionSatisfies(installed.version, dep.version)) {
        fail('assembly.dependencies', `component "${def.id}" requires "${dep.id}" ${dep.version}, but version ${installed.version} is installed.`);
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: readonly string[]): void => {
    const status = state.get(id);
    if (status === 'done') return;
    if (status === 'visiting') fail('assembly.dependencies', `dependency cycle: ${[...path, id].join(' -> ')}.`);
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.dependencies ?? []) {
      if (byId.has(dep.id)) visit(dep.id, [...path, id]);
    }
    state.set(id, 'done');
  };
  for (const id of [...byId.keys()].sort(compareText)) visit(id, []);
}

function mergeThemes(presets: readonly LocalPresetPackage[], hostThemes: readonly LocalThemePackage[]): readonly LocalThemePackage[] {
  const byId = new Map<string, LocalThemePackage>();
  const byName = new Map<string, LocalThemePackage>();
  const add = (theme: LocalThemePackage, origin: string): void => {
    if (byId.has(theme.id)) fail('assembly.themes', `theme id "${theme.id}" is declared by both ${origin} and another source.`);
    if (byName.has(theme.name)) fail('assembly.themes', `theme name "${theme.name}" is declared by both ${origin} and another source.`);
    byId.set(theme.id, theme);
    byName.set(theme.name, theme);
  };
  for (const preset of presets) for (const theme of preset.themes ?? []) add(theme, `preset:${preset.id}`);
  for (const theme of hostThemes) add(theme, 'external');
  return Object.freeze(sortById([...byId.values()], (theme) => theme.id));
}

const componentSummary = (components: readonly LocalComponentDefinition[], includeName: boolean) =>
  sortById(components.map((c) => ({
    id: c.id, ...(includeName ? { name: c.name } : {}), version: c.version, digest: localComponentDigest(c),
  })), (item) => item.id);

/** Stable semantic configuration key. */
export const localAssemblyKey = (
  presets: readonly LocalResolvedPreset[],
  registry: readonly LocalComponentDefinition[],
  replacements: readonly LocalReplacementRecord[],
): string => localHash(JSON.stringify({
  protocol: LOCAL_CONFIG_PROTOCOL_V2,
  presets: sortById(presets, (item) => item.id),
  registry: componentSummary(registry, true),
  replacements: sortById(replacements, (item) => item.id),
}));

/** Legacy v1 key alias for the default-only profile. */
export const localLegacyV1Key = (
  preset: { readonly id: string; readonly version: string },
  components: readonly LocalComponentDefinition[],
  protocol: string = LOCAL_CONFIG_PROTOCOL,
): string => {
  const payload = JSON.stringify({
    protocol,
    presets: [{ id: preset.id, version: preset.version }],
    components: protocol === LEGACY_CONFIG_PROTOCOL ? legacyComponents(components) : componentSummary(components, false),
  });
  return protocol === LEGACY_CONFIG_PROTOCOL ? localLegacyHash(payload) : localHash(payload);
};

export interface ResolveAssemblyOptions {
  readonly legacyProfiles?: readonly LocalCompatProfile[];
}

/** Resolve a validated snapshot into a frozen registry and semantic identity. */
export function resolveLocalAssembly(
  snapshot: LocalAssemblySnapshot,
  options: ResolveAssemblyOptions = {},
): ResolvedLocalAssembly & { readonly legacyKeys: readonly LocalLegacyConfigKey[] } {
  const ordered = orderPresets(snapshot.presets);
  const contributions: Contribution[] = [];
  for (const preset of ordered) {
    for (const definition of preset.components) {
      contributions.push({ definition, origin: { kind: 'preset', id: preset.id }, index: contributions.length });
    }
  }
  for (const definition of sortById(snapshot.components, (item) => item.id)) {
    contributions.push({ definition, origin: { kind: 'external' }, index: contributions.length });
  }
  const resolved = resolveContributions(contributions, snapshot.replacementPolicy, indexPresetAuthoring(ordered));
  validateActiveRegistry(resolved.active);
  const registry = Object.freeze(resolved.active.map((item) =>
    item.authoring === undefined || item.authoring === item.definition.authoring
      ? item.definition
      : readLocalComponentManifest({ ...item.definition, authoring: item.authoring })));
  const components = Object.freeze(sortById(
    resolved.active.filter((item) => item.origin.kind === 'external').map((item) => item.definition),
    (item) => item.id,
  ));
  const presets = Object.freeze(sortById(ordered.map((preset) => ({
    id: preset.id, version: preset.version, digest: localPresetDigest(preset),
  })), (item) => item.id));
  const themes = mergeThemes(ordered, snapshot.themes);
  const key = localAssemblyKey(presets, registry, resolved.replacements);
  const legacyProfile = options.legacyProfiles !== undefined && ordered.length === 1 && resolved.replacements.length === 0
    ? findLocalCompatProfile({ id: ordered[0].id, version: ordered[0].version }, options.legacyProfiles)
    : undefined;
  const legacyRule = legacyProfile?.legacyKeys[0];
  const legacyKeys = legacyProfile && legacyRule
    ? [Object.freeze({ profile: legacyRule.profile, key: localLegacyV1Key(legacyProfile.preset, components, legacyRule.profile) })]
    : [];
  legacyKeys.push(Object.freeze({
    profile: LEGACY_CONFIG_PROTOCOL_V2,
    key: legacyAssemblyKey(ordered, registry, resolved.replacements, resolved.replacements.length ? contributions.map(c => c.definition) : []),
  }));
  return Object.freeze({ presets, components, replacements: resolved.replacements, registry, themes, key, legacyKeys: Object.freeze(legacyKeys) });
}

/** Build the frozen public configuration view from one resolved assembly. */
export const localConfigFromAssembly = (
  assembly: LocalAssemblySnapshot,
  resolved: ResolvedLocalAssembly & { readonly legacyKeys: readonly LocalLegacyConfigKey[] },
  legacyKeys: readonly LocalLegacyConfigKey[] = resolved.legacyKeys,
): LocalConfig => Object.freeze({
  protocol: LOCAL_CONFIG_PROTOCOL_V2,
  assembly,
  key: resolved.key,
  presets: resolved.presets,
  components: resolved.components,
  replacements: resolved.replacements,
  registry: resolved.registry,
  themes: resolved.themes,
  ...(assembly.fonts ? { fonts: assembly.fonts } : {}),
  legacyKeys: Object.freeze(legacyKeys),
});

/** Compact, transportable identity of one resolved assembly. */
export interface LocalAssemblyIdentity {
  readonly protocol: 'rhemlet-assembly-seal/v1';
  readonly configKey: string;
  readonly presets: readonly LocalResolvedPreset[];
  readonly components: readonly LocalComponentRequirement[];
  readonly replacements: readonly LocalReplacementRecord[];
  readonly legacyKeys: readonly LocalLegacyConfigKey[];
  readonly fontDigest?: string;
}

type AssemblyIdentityInput = {
  readonly key: string;
  readonly presets: readonly LocalResolvedPreset[];
  readonly registry: readonly LocalComponentDefinition[];
  readonly replacements: readonly LocalReplacementRecord[];
  readonly legacyKeys: readonly LocalLegacyConfigKey[];
  readonly fonts?: LocalFontAliases;
};

export const localAssemblyIdentity = (input: AssemblyIdentityInput): LocalAssemblyIdentity => Object.freeze({
  protocol: 'rhemlet-assembly-seal/v1',
  configKey: input.key,
  presets: Object.freeze(sortById(input.presets, (item) => item.id)),
  components: Object.freeze(sortById(input.registry.map(localComponentRequirement), (item) => item.id)),
  replacements: Object.freeze(sortById(input.replacements, (item) => item.id)),
  legacyKeys: Object.freeze(sortById(input.legacyKeys, (item) => item.key)),
  ...(input.fonts ? { fontDigest: localHash(JSON.stringify(input.fonts)) } : {}),
});

/** Deterministic digest over the assembly identity. */
export const localAssemblySeal = (input: AssemblyIdentityInput): string =>
  localHash(JSON.stringify(localAssemblyIdentity(input)));

/** Accept both the primary v2 key and its supported legacy aliases. */
export const localConfigKeyMatches = (input: AssemblyIdentityInput, key: string): boolean =>
  input.key === key || input.legacyKeys.some((entry) => entry.key === key);

export type { LocalStyleResource };
