/**
 * Compatibility catalog of default React-free editor components projected from
 * `src/presets/default-authoring.ts`.
 */

import {
  DEFAULT_AUTHORING_GROUPS,
  DEFAULT_AUTHORING_ORDER,
  DEFAULT_COMPONENT_AUTHORING,
  defaultAuthoringKeywords,
  pickDefaultAuthoringText,
  type DefaultAuthoringGroupId,
} from '../presets/default-authoring';
import type { EditorLocale } from './command-types';

export type NativeComponentGroupId = DefaultAuthoringGroupId;

export interface NativeComponentGroup {
  id: NativeComponentGroupId;
  label: string;
}

export interface NativeComponentDefinition {
  id: string;
  label: string;
  description: string;
  group: NativeComponentGroupId;
  keywords: string[];
  inline?: boolean;
  template: string;
}

export interface NativeComponentCatalog {
  groups: readonly NativeComponentGroup[];
  components: readonly NativeComponentDefinition[];
}

const nativeGroups = (locale: EditorLocale): readonly NativeComponentGroup[] =>
  Object.freeze(DEFAULT_AUTHORING_GROUPS.map((group) => ({
    id: group.id,
    label: pickDefaultAuthoringText(group.title, locale, group.id),
  })));

function nativeComponent(name: string, locale: EditorLocale): NativeComponentDefinition {
  const data = DEFAULT_COMPONENT_AUTHORING[name];
  return {
    id: name,
    label: pickDefaultAuthoringText(data.title, locale, name),
    description: pickDefaultAuthoringText(data.description, locale, name),
    group: data.category,
    keywords: [...(defaultAuthoringKeywords(name) ?? [])],
    ...(data.inline === true ? { inline: true } : {}),
    template: pickDefaultAuthoringText(data.insertText, locale, data.insertText.en ?? ''),
  };
}

const isExtended = (component: NativeComponentDefinition): boolean =>
  DEFAULT_COMPONENT_AUTHORING[component.id]?.extended === true;

export const NATIVE_COMPONENT_GROUPS: readonly NativeComponentGroup[] = nativeGroups('en');
export const NATIVE_COMPONENT_GROUPS_ZH: readonly NativeComponentGroup[] = nativeGroups('zh');
export const NATIVE_COMPONENTS: readonly NativeComponentDefinition[] = DEFAULT_AUTHORING_ORDER.map((n) => nativeComponent(n, 'en'));
export const NATIVE_COMPONENTS_ZH: readonly NativeComponentDefinition[] = DEFAULT_AUTHORING_ORDER.map((n) => nativeComponent(n, 'zh'));

/** Legacy extended subset derived from the same preset data. */
export const EXTENDED_NATIVE_COMPONENTS: readonly NativeComponentDefinition[] = NATIVE_COMPONENTS.filter(isExtended);

/** Chinese copy for the legacy extended subset. */
export const EXTENDED_NATIVE_COMPONENT_COPY_ZH: Readonly<Record<string, {
  readonly label: string;
  readonly description: string;
  readonly keywords: readonly string[];
  readonly template: string;
}>> = Object.freeze(Object.fromEntries(
  NATIVE_COMPONENTS_ZH.filter(isExtended).map((c) => [c.id, Object.freeze({
    label: c.label,
    description: c.description,
    keywords: Object.freeze([...c.keywords]),
    template: c.template,
  })] as const),
));

/** Localized catalog; keywords include both English and Chinese terms. */
export function getNativeComponentCatalog(locale: EditorLocale = 'en'): NativeComponentCatalog {
  return locale === 'zh'
    ? { groups: NATIVE_COMPONENT_GROUPS_ZH, components: NATIVE_COMPONENTS_ZH }
    : { groups: NATIVE_COMPONENT_GROUPS, components: NATIVE_COMPONENTS };
}

function normalizeBindBase(rawBase: string): string {
  const cleaned = rawBase.trim().replace(/[^A-Za-z0-9_]/g, '_');
  if (!cleaned) return 'value';
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function uniqueBindName(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}${suffix}`)) suffix += 1;
  return `${base}${suffix}`;
}

/** Resolve `{{bind:base}}` tokens to fresh names, leaving selection/caret tokens intact. */
export function renderNativeSnippet(
  component: NativeComponentDefinition,
  source: string,
  selectedText?: string,
): string {
  void selectedText;
  const used = new Set(source.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  const rendered = new Map<string, string>();
  return component.template.replace(/\{\{bind:([^{}]+)\}\}/g, (_token: string, rawBase: string) => {
    const key = rawBase.trim();
    const existing = rendered.get(key);
    if (existing) return existing;
    const name = uniqueBindName(normalizeBindBase(key), used);
    used.add(name);
    rendered.set(key, name);
    return name;
  });
}
