import type { EditorLocale } from './command-types';
import { activeLocalFontAliases, LOCAL_TEXT_COMPONENT_ID, localTextFontChoices } from '../contracts/font-aliases';
import type { LocalCompileOptions, LocalNode, LocalValue } from '../local/types';
import { localCompileOptionsKey, readLocalCompileOptions, type LocalOptionCheck } from '../assemblies/default-options';
import { parseLocal } from '../local/parsing/parser';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../contracts/limits';
import type { LocalComponentForm, LocalComponentSchema, LocalPropKind, LocalPropSchema } from '../assemblies/default-schema';
import { requiresSourceAttribute } from '../local/source/authoring-requirements';
import {
  DEFAULT_AUTHORING_GROUPS,
  DEFAULT_AUTHORING_ORDER,
  defaultAuthoringGroupLabel,
  defaultAuthoringKeywords,
  defaultComponentAuthoring,
  defaultManifestAuthoring,
  pickDefaultAuthoringText,
} from '../presets/default-authoring';
import { readLocalConfig } from '../assemblies/default-config';
import { componentSchemaFromDefinition } from '../assemblies/default-registry';
import type {
  LocalComponentAuthoring,
  LocalComponentDefinition,
  LocalComponentRequires,
  LocalComponentText,
  LocalConfig,
} from '../sdk/types';
import {
  assertSuppliedTemplateCompiles,
  assertTemplateCompiles,
  parentInsertionWrapper,
  synthesizeInsertText,
  templateProps,
} from './templates';

/**
 * Manifest-derived authoring catalog for the editor.
 *
 * Defaults and external components are projected from the same validated
 * registry without importing React, CSS or browser APIs.
 */

export interface LocalComponentCatalogProp {
  readonly name: string;
  readonly kind: LocalPropKind;
  readonly required: boolean;
  readonly static: boolean;
  readonly dynamic: boolean;
  readonly values?: readonly string[];
  readonly defaultValue?: string | number | boolean | null;
  readonly description?: string;
}

/** Body delivery of a component: parsed Markdown (default) or one lazy raw body. */
export type LocalComponentBodyKind = 'markdown' | 'raw';

interface CommonAuthoringFields {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly categoryLabel: string;
  readonly insertText: string;
  readonly form: LocalComponentForm;
  /** `raw` marks a `raw-body` container (or host `body: 'raw'`); otherwise `markdown`. */
  readonly bodyKind: LocalComponentBodyKind;
  /** True for inline and container forms, which accept a closing tag. */
  readonly paired: boolean;
  readonly parents?: readonly string[];
  readonly allowedChildren?: readonly string[];
  readonly keywords?: readonly string[];
  readonly styles?: readonly string[];
  readonly requires?: LocalComponentRequires;
}

/** One frozen insertion-catalog entry. */
export interface LocalComponentCatalogEntry extends CommonAuthoringFields {
  readonly id: string;
  /** Inline components are inserted without block padding. */
  readonly inline: boolean;
  readonly props: Readonly<Record<string, LocalComponentCatalogProp>>;
}

export interface LocalTagAuthoring extends CommonAuthoringFields {
  readonly props: Readonly<Record<string, LocalAttributeAuthoring>>;
}

export interface LocalAttributeAuthoring {
  readonly name: string;
  readonly kind: LocalPropKind;
  readonly required: boolean;
  readonly static: boolean;
  readonly dynamic: boolean;
  readonly values?: readonly string[];
  readonly defaultValue?: LocalValue;
  readonly pattern?: string;
  readonly description?: string;
}

export interface LocalAuthoringLookup {
  readonly tags: readonly LocalTagAuthoring[];
  tag(name: string): LocalTagAuthoring | undefined;
  attribute(tag: string, attribute: string): LocalAttributeAuthoring | undefined;
}

export interface LocalComponentCatalogGroup {
  readonly id: string;
  readonly label: string;
  readonly entries: readonly LocalComponentCatalogEntry[];
}

export interface LocalComponentCatalogFilter {
  /** Case-insensitive search over name, title, description, category and keywords. */
  readonly query?: string;
  /** Ancestor component names from outermost to innermost. */
  readonly ancestors?: readonly string[];
}

const catalogError = (message: string): Error =>
  new Error(`Invalid local component catalog: ${message}`);

const localized = (value: LocalComponentText | undefined, locale: EditorLocale, fallback: string): string =>
  pickDefaultAuthoringText(value, locale, fallback);

function scalarDefault(value: unknown): string | number | boolean | null | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
    ? value
    : undefined;
}

const bodyKindOf = (structure: { readonly rule?: string } | undefined): LocalComponentBodyKind =>
  structure?.rule === 'raw-body' ? 'raw' : 'markdown';

function projectSchemaProps<T extends LocalComponentCatalogProp | LocalAttributeAuthoring>(
  schema: LocalComponentSchema | undefined,
  narrowScalar: boolean,
): Record<string, T> {
  const props: Record<string, T> = {};
  if (!schema) return props;
  for (const [name, prop] of Object.entries(schema.props) as [string, LocalPropSchema][]) {
    const defaultValue = narrowScalar ? scalarDefault(prop.default) : prop.default;
    props[name] = Object.freeze({
      name,
      kind: prop.kind,
      required: requiresSourceAttribute(schema, name, prop),
      static: prop.static === true,
      dynamic: prop.dynamic === true,
      ...(prop.values ? { values: Object.freeze([...prop.values]) } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    }) as T;
  }
  return props;
}

/** Overlay declared per-prop descriptions onto the schema projection. */
function overlayPropDescriptions(
  definition: LocalComponentDefinition,
  props: Record<string, LocalComponentCatalogProp>,
  locale: EditorLocale,
): Record<string, LocalComponentCatalogProp> {
  for (const [name, prop] of Object.entries(definition.props)) {
    const description = localized(prop.description, locale, '');
    if (description === '') continue;
    props[name] = Object.freeze({
      ...(props[name] ?? {
        name,
        kind: prop.kind,
        required: prop.required === true,
        static: prop.static === true,
        dynamic: prop.dynamic === true,
      }),
      description,
    });
  }
  return props;
}

function freezeCommon<P>(
  input: Omit<CommonAuthoringFields, 'paired'> & { props: Readonly<Record<string, P>> },
): CommonAuthoringFields & { readonly props: Readonly<Record<string, P>> } {
  return {
    name: input.name,
    form: input.form,
    bodyKind: input.bodyKind,
    paired: input.form !== 'leaf',
    title: input.title,
    description: input.description,
    category: input.category,
    categoryLabel: input.categoryLabel,
    insertText: input.insertText,
    props: Object.freeze({ ...input.props }),
    ...(input.parents !== undefined ? { parents: Object.freeze([...input.parents]) } : {}),
    ...(input.allowedChildren !== undefined ? { allowedChildren: Object.freeze([...input.allowedChildren]) } : {}),
    ...(input.keywords !== undefined ? { keywords: Object.freeze([...input.keywords]) } : {}),
    ...(input.styles !== undefined ? { styles: Object.freeze([...input.styles]) } : {}),
    ...(input.requires !== undefined ? { requires: Object.freeze({ ...input.requires }) } : {}),
  };
}

function structuralFields(schema: LocalComponentSchema): {
  parents?: readonly string[];
  allowedChildren?: readonly string[];
} {
  const { structure } = schema;
  return {
    ...(structure?.parents?.length ? { parents: structure.parents } : {}),
    ...(structure?.children?.length ? { allowedChildren: structure.children } : {}),
  };
}

function sameLocalizedText(
  left: LocalComponentText | undefined,
  right: LocalComponentText | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return keys.length === rightKeys.length && keys.every((k, i) => k === rightKeys[i] && left[k] === right[k]);
}

/**
 * Only keep authoring fields that actually differ from the default preset's
 * canonical manifest copy so preset defaults preserve richer localized data.
 */
function authoringOverride(definition: LocalComponentDefinition): LocalComponentAuthoring | undefined {
  const { authoring } = definition;
  if (!authoring || !defaultComponentAuthoring(definition.name)) return authoring;
  const baseline = defaultManifestAuthoring(definition.name);
  const out: {
    title?: LocalComponentText;
    description?: LocalComponentText;
    category?: string;
    insertText?: string;
  } = {};
  if (authoring.title !== undefined && !sameLocalizedText(authoring.title, baseline?.title)) {
    out.title = authoring.title;
  }
  if (authoring.description !== undefined && !sameLocalizedText(authoring.description, baseline?.description)) {
    out.description = authoring.description;
  }
  if (authoring.category !== undefined && authoring.category !== baseline?.category) {
    out.category = authoring.category;
  }
  if (authoring.insertText !== undefined && authoring.insertText !== baseline?.insertText) {
    out.insertText = authoring.insertText;
  }
  return Object.keys(out).length === 0 ? undefined : Object.freeze(out);
}

function resolveDefinitionMeta(definition: LocalComponentDefinition, locale: EditorLocale) {
  const data = defaultComponentAuthoring(definition.name);
  const authoring = definition.authoring;
  const override = authoringOverride(definition);
  const suppliedRaw = override?.insertText;
  const supplied = data
    ? (suppliedRaw !== undefined
        ? (suppliedRaw.trim() !== '' ? suppliedRaw : undefined)
        : (localized(data.insertText, locale, data.insertText.en ?? '') || undefined))
    : (suppliedRaw !== undefined && suppliedRaw.trim() !== '' ? suppliedRaw : undefined);

  const title = localized(data ? (override?.title ?? data.title) : authoring?.title, locale, definition.name);
  const descriptionRaw = localized(data ? (override?.description ?? data.description) : authoring?.description, locale, '');
  const categoryRaw = data ? (override?.category ?? data.category) : (authoring?.category ?? '');
  const category = data ? categoryRaw : (categoryRaw.trim() !== '' ? categoryRaw : 'extension');

  return {
    data,
    authoring,
    supplied,
    title,
    descriptionRaw,
    categoryRaw,
    category,
    categoryLabel: defaultAuthoringGroupLabel(category, locale),
    inline: data ? data.inline === true : definition.form === 'inline',
    keywords: defaultAuthoringKeywords(definition.name),
  };
}

function resolvedInsertText(definition: LocalComponentDefinition, locale: EditorLocale): string {
  return resolveDefinitionMeta(definition, locale).supplied
    ?? synthesizeInsertText(definition, templateProps(definition));
}

function findParentWrapper(
  parents: readonly string[] | undefined,
  getContainerTemplate: (name: string) => string | undefined,
): { before: string; after: string } | undefined {
  if (!parents?.length) return undefined;
  for (const name of parents) {
    const template = getContainerTemplate(name);
    if (template === undefined) continue;
    const context = parentInsertionWrapper(name, template);
    if (context) return context;
  }
  return undefined;
}

function parentContext(
  definition: LocalComponentDefinition,
  byName: ReadonlyMap<string, LocalComponentDefinition>,
  locale: EditorLocale,
): { before: string; after: string } | undefined {
  return findParentWrapper(componentSchemaFromDefinition(definition).structure?.parents, (name) => {
    const parent = byName.get(name);
    if (parent?.form !== 'container') return undefined;
    try {
      return resolvedInsertText(parent, locale);
    } catch {
      return undefined;
    }
  });
}

/**
 * Parent-context helper for hosts holding frozen catalog entries (conformance
 * reporting). Uses each parent entry's already-localized template.
 */
export function localCatalogParentContext(
  entry: LocalComponentCatalogEntry,
  entries: readonly LocalComponentCatalogEntry[],
): { before: string; after: string } | undefined {
  return findParentWrapper(entry.parents, (name) => {
    const parent = entries.find((candidate) => candidate.name === name);
    return parent?.form === 'container' ? parent.insertText : undefined;
  });
}

function entryFromDefinition(
  definition: LocalComponentDefinition,
  locale: EditorLocale,
  options: LocalCompileOptions | undefined,
  byName: ReadonlyMap<string, LocalComponentDefinition>,
  validateTemplates: boolean,
): LocalComponentCatalogEntry {
  const schema = componentSchemaFromDefinition(definition);
  const meta = resolveDefinitionMeta(definition, locale);
  let insertText: string;
  try {
    insertText = meta.supplied ?? synthesizeInsertText(definition, templateProps(definition));
    if (validateTemplates) {
      const validate = meta.supplied !== undefined ? assertSuppliedTemplateCompiles : assertTemplateCompiles;
      validate(insertText, options, `component "${definition.name}"`, parentContext(definition, byName, locale));
    }
  } catch (error) {
    throw catalogError(error instanceof Error ? error.message : String(error));
  }

  return Object.freeze({
    // Default preset catalog ids stay the bare tag name; external entries keep their manifest id.
    id: meta.data ? definition.name : definition.id,
    inline: meta.inline,
    ...freezeCommon({
      name: definition.name,
      title: meta.title,
      description: meta.descriptionRaw || meta.title,
      category: meta.category,
      categoryLabel: meta.categoryLabel,
      insertText,
      form: definition.form,
      bodyKind: bodyKindOf(schema.structure),
      ...structuralFields(schema),
      ...(meta.keywords !== undefined ? { keywords: meta.keywords } : {}),
      props: overlayPropDescriptions(definition, projectSchemaProps(schema, true), locale),
      ...(definition.styles !== undefined ? { styles: definition.styles } : {}),
      ...(definition.requires !== undefined ? { requires: definition.requires } : {}),
    }),
  });
}

function catalogFromDefinitions(
  definitions: readonly LocalComponentDefinition[],
  externalNames: ReadonlySet<string>,
  locale: EditorLocale,
  options: LocalCompileOptions | undefined,
  validateTemplates: boolean,
): LocalComponentCatalogEntry[] {
  const byName = new Map(definitions.map((d) => [d.name, d] as const));
  const entries: LocalComponentCatalogEntry[] = [];
  const seen = new Set<string>();

  // Preserve fixed default-preset ordering (extended entries come first).
  for (const name of DEFAULT_AUTHORING_ORDER) {
    const definition = byName.get(name);
    if (!definition || definition.authoring === undefined) continue;
    entries.push(entryFromDefinition(definition, locale, options, byName, false));
    seen.add(name);
  }
  for (const definition of definitions) {
    if (seen.has(definition.name)) continue;
    const isExternal = externalNames.has(definition.name);
    if (definition.authoring === undefined && !isExternal) continue;
    entries.push(entryFromDefinition(definition, locale, options, byName, validateTemplates && isExternal));
    seen.add(definition.name);
  }
  return entries;
}

type LocalOptionSuccess = Extract<LocalOptionCheck, { ok: true }>;

function catalogMetadataKey(definition: LocalComponentDefinition, locale: EditorLocale): string {
  const meta = resolveDefinitionMeta(definition, locale);
  const structure = componentSchemaFromDefinition(definition).structure ?? null;
  const propDescriptions: Record<string, LocalComponentText | undefined> = {};
  for (const [name, prop] of Object.entries(definition.props)) {
    propDescriptions[name] = prop.description;
  }
  return JSON.stringify({
    name: definition.name,
    id: definition.id,
    form: definition.form,
    title: meta.title,
    description: meta.descriptionRaw,
    category: meta.data ? meta.category : meta.categoryRaw,
    categoryLabel: defaultAuthoringGroupLabel(
      meta.data ? meta.category : (meta.authoring?.category ?? 'extension'),
      locale,
    ),
    insertText: meta.supplied ?? null,
    inline: meta.inline,
    bodyKind: bodyKindOf(structure ?? undefined),
    keywords: meta.keywords ?? null,
    manifest: meta.authoring ?? null,
    preset: meta.data ?? null,
    propDescriptions,
    structure,
    styles: definition.styles ?? null,
    requires: definition.requires ?? null,
  });
}

/**
 * Stable signature covering all catalog-visible metadata, including authoring
 * copy excluded from `localCompileOptionsKey`.
 */
export function localComponentCatalogKey(
  options?: LocalCompileOptions,
  locale: EditorLocale = 'en',
): string {
  const check = readLocalCompileOptions(options);
  if (!check.ok) return `invalid|${locale}`;
  const definitions = check.registry.map((definition) => catalogMetadataKey(definition, locale));
  return `${localCompileOptionsKey(options)}|${locale}|${definitions.join('\u0000')}`;
}

function catalogForCheck(
  check: LocalOptionSuccess,
  locale: EditorLocale,
  options: LocalCompileOptions | undefined,
  validateTemplates: boolean,
): readonly LocalComponentCatalogEntry[] {
  return Object.freeze(
    catalogFromDefinitions(check.registry, check.externalComponentNames, locale, options, validateTemplates),
  );
}

function catalogForConfig(
  config: LocalConfig,
  locale: EditorLocale,
  validateTemplates: boolean,
): readonly LocalComponentCatalogEntry[] {
  const options = { config: readLocalConfig(config) };
  const check = readLocalCompileOptions(options);
  if (!check.ok) throw catalogError(check.message);
  return catalogForCheck(check, locale, options, validateTemplates);
}

/** Frozen insertion catalog for a configuration; invalid configs throw. */
export function createLocalComponentCatalog(
  config: LocalConfig,
  locale: EditorLocale = 'en',
): readonly LocalComponentCatalogEntry[] {
  return catalogForConfig(config, locale, true);
}

/** Internal catalog builder that skips compiling external insertion templates. */
export function createLocalComponentCatalogUnchecked(
  config: LocalConfig,
  locale: EditorLocale = 'en',
): readonly LocalComponentCatalogEntry[] {
  return catalogForConfig(config, locale, false);
}

/** Catalog for `LocalCompileOptions`; returns an empty catalog on invalid options. */
export function createLocalComponentCatalogForOptions(
  options?: LocalCompileOptions,
  locale: EditorLocale = 'en',
): readonly LocalComponentCatalogEntry[] {
  const check = readLocalCompileOptions(options);
  return check.ok ? catalogForCheck(check, locale, options, true) : Object.freeze([]);
}

/** Group catalog entries; known categories keep authoring order, custom ones follow in first-seen order. */
export function localComponentCatalogGroups(
  entries: readonly LocalComponentCatalogEntry[],
): readonly LocalComponentCatalogGroup[] {
  const knownOrder = new Map<string, number>(DEFAULT_AUTHORING_GROUPS.map((group, index) => [group.id, index]));
  const groups = new Map<string, { id: string; label: string; entries: LocalComponentCatalogEntry[] }>();
  for (const entry of entries) {
    let group = groups.get(entry.category);
    if (!group) {
      group = { id: entry.category, label: entry.categoryLabel, entries: [] };
      groups.set(entry.category, group);
    }
    group.entries.push(entry);
  }
  return Object.freeze(
    [...groups.values()]
      .map((group, index) => ({ ...group, index, rank: knownOrder.get(group.id) ?? Number.MAX_SAFE_INTEGER }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((group) => Object.freeze({ id: group.id, label: group.label, entries: Object.freeze(group.entries) })),
  );
}

/** Filter catalog entries by enclosing ancestors and literal case-insensitive query. */
export function filterLocalComponentCatalog(
  entries: readonly LocalComponentCatalogEntry[],
  filter: LocalComponentCatalogFilter = {},
): readonly LocalComponentCatalogEntry[] {
  const ancestors = filter.ancestors ?? [];
  const allowed = ancestors.length > 0
    ? entries.find((entry) => entry.name === ancestors[ancestors.length - 1])?.allowedChildren
    : undefined;
  const term = (filter.query ?? '').trim().toLowerCase();
  return Object.freeze(entries.filter((entry) => {
    if (entry.parents?.length && !entry.parents.some((name) => ancestors.includes(name))) return false;
    if (allowed?.length && !allowed.includes(entry.name)) return false;
    if (term === '') return true;
    return [entry.name, entry.title, entry.description, entry.categoryLabel, ...(entry.keywords ?? [])]
      .some((value) => value.toLowerCase().includes(term));
  }));
}

/** Plain-text help: component description followed by declared property help. */
export function localComponentHelp(entry: LocalComponentCatalogEntry): string {
  const lines = entry.description !== '' ? [entry.description] : [];
  for (const prop of Object.values(entry.props)) {
    if (prop.description !== undefined) lines.push(`${prop.name}: ${prop.description}`);
  }
  return lines.join('\n');
}

/** Ancestor components at `offset`, outermost to innermost. */
export function localCatalogAncestors(
  source: string,
  offset: number,
  options?: LocalCompileOptions,
): readonly string[] {
  if (typeof source !== 'string' || !Number.isFinite(offset) || !readLocalCompileOptions(options).ok) {
    return Object.freeze([]);
  }
  const limit = Math.max(0, Math.min(source.length, Math.floor(offset)));
  let found: readonly string[] = Object.freeze([]);
  if (limit === source.length || source.length > MAX_LOCAL_DOCUMENT_LENGTH
    || !/<[A-Za-z]/.test(source.slice(0, limit + 2))) return found;
  let parsed: ReturnType<typeof parseLocal>;
  try {
    parsed = parseLocal(source, options);
  } catch {
    return found;
  }
  const visit = (nodes: readonly LocalNode[], ancestors: readonly string[]): void => {
    for (const node of nodes) {
      if ((node.type === 'component' || node.type === 'hostComponent')
        && node.name !== undefined && node.range.start <= limit && limit < node.range.end) {
        const next = Object.freeze([...ancestors, node.name]);
        found = next;
        if (node.children) visit(node.children, next);
      } else if (node.type !== 'fallback' && node.children) {
        visit(node.children, ancestors);
      }
    }
  };
  visit(parsed.nodes, Object.freeze([]));
  return found;
}

function makeLookup(tags: readonly LocalTagAuthoring[]): LocalAuthoringLookup {
  const byName = new Map(tags.map((tag) => [tag.name, tag] as const));
  return Object.freeze({
    tags: Object.freeze([...tags]),
    tag: (name: string) => byName.get(name),
    attribute: (tag: string, attribute: string) => byName.get(tag)?.props[attribute],
  });
}

/** Tag, attribute and description lookup matching the compiler's accepted components. */
export function createLocalAuthoringLookup(
  options?: LocalCompileOptions,
  locale: EditorLocale = 'en',
  theme?: string,
): LocalAuthoringLookup {
  const check = readLocalCompileOptions(options);
  if (!check.ok) return makeLookup([]);

  let catalog: readonly LocalComponentCatalogEntry[] = [];
  try {
    // An invalid supplied template must not hide tags; conformance reports it separately.
    catalog = catalogForCheck(check, locale, options, false);
  } catch {
    catalog = Object.freeze([]);
  }
  const entryByName = new Map(catalog.map((entry) => [entry.name, entry] as const));

  const tags = [...check.schemaByName].map(([name, schema]): LocalTagAuthoring => {
    const entry = entryByName.get(name);
    const props = projectSchemaProps<LocalAttributeAuthoring>(schema, false);
    for (const [attribute, prop] of Object.entries(entry?.props ?? {})) {
      props[attribute] = Object.freeze({ ...props[attribute], ...prop });
    }
    if (name === 'text' && check.componentByName.get(name)?.id === LOCAL_TEXT_COMPONENT_ID && props.font?.kind === 'enum') {
      const aliases = activeLocalFontAliases(check.config, theme);
      props.font = Object.freeze({ ...props.font, values: Object.freeze(localTextFontChoices(aliases, props.font.values)) });
    }
    return Object.freeze(freezeCommon({
      name,
      form: schema.form,
      bodyKind: bodyKindOf(schema.structure),
      title: entry?.title ?? name,
      description: entry?.description ?? '',
      category: entry?.category ?? 'component',
      categoryLabel: entry?.categoryLabel ?? 'component',
      insertText: entry?.insertText ?? '',
      props,
      ...(entry?.parents !== undefined ? { parents: entry.parents } : {}),
      ...(entry?.allowedChildren !== undefined ? { allowedChildren: entry.allowedChildren } : {}),
      ...(entry?.keywords !== undefined ? { keywords: entry.keywords } : {}),
      ...(entry?.styles !== undefined ? { styles: entry.styles } : {}),
      ...(entry?.requires !== undefined ? { requires: entry.requires } : {}),
    }));
  });

  return makeLookup(tags);
}
