import type { KernelBindingSchema, KernelComponentSchema } from '../contracts/component-kernel';
import { normalizeComponent, type NormalizedComponent } from '../contracts/component-kernel';
import type { LocalComponentSchema, LocalBindingSlotSchema, LocalPropSchema } from '../contracts/schema-core';
import { localStructureFromChildren } from './manifest';
import type { LocalComponentBinding, LocalComponentDefinition, LocalComponentProp, LocalComponentStructure } from './types';

/** Pure manifest-to-schema projection (no preset, configuration or theme imports). */

const schemaCache = new WeakMap<object, LocalComponentSchema>();
const normalizedCache = new WeakMap<object, NormalizedComponent>();
const PROP_KEYS = [
  'required', 'static', 'dynamic', 'default', 'nullable', 'pattern',
  'min', 'max', 'integer', 'positive', 'allowPositiveNumber', 'color', 'coerce',
] as const;
const TRUE_ONLY = new Set(['required', 'static', 'nullable', 'integer', 'positive', 'allowPositiveNumber', 'color']);

function schemaProp(prop: LocalComponentProp): LocalPropSchema {
  const out: Record<string, unknown> = { kind: prop.kind };
  for (const key of PROP_KEYS) {
    const val = prop[key];
    if (val === undefined || (TRUE_ONLY.has(key) && val !== true)) continue;
    out[key] = val;
  }
  if (prop.enum) out.values = [...prop.enum];
  return out as unknown as LocalPropSchema;
}

const schemaBinding = (binding: LocalComponentBinding): KernelBindingSchema => ({
  kind: binding.kind,
  family: binding.family,
  bind: binding.bind,
  initial: binding.initial,
  initialRule: binding.initialRule,
  required: binding.required === true,
  ...(binding.exclusive === true ? { exclusive: true } : {}),
  ...(binding.options ? { options: binding.options } : {}),
  ...(binding.constraints ? { constraints: binding.constraints } : {}),
  ...(binding.maxItems ? { maxItems: binding.maxItems } : {}),
  ...(binding.requiresAttributes ? { requiresAttributes: binding.requiresAttributes } : {}),
  ...(binding.compare ? { compare: binding.compare } : {}),
  ...(binding.retain === false ? { retain: false } : {}),
});

const bindingAttributeProp = (binding: LocalComponentBinding, attribute: string): LocalPropSchema => ({
  kind: attribute !== binding.bind && (binding.kind === 'number' || binding.kind === 'boolean') ? binding.kind : 'string',
  static: true,
});

function childRuleOf(structure: LocalComponentStructure | undefined, form: LocalComponentDefinition['form']): LocalComponentSchema['childRule'] {
  if (structure === undefined) return form === 'leaf' ? 'none' : 'any';
  if (structure.rule !== 'components') return structure.rule as LocalComponentSchema['childRule'];
  return structure.child === 'card' ? 'cards' : structure.child === 'disclosure' ? 'disclosures' : structure.child === 'column' ? 'columns' : 'any';
}

/** Project a public manifest onto the legacy `LocalComponentSchema` view. */
export function componentSchemaFromDefinition(definition: LocalComponentDefinition): LocalComponentSchema {
  const cached = schemaCache.get(definition);
  if (cached !== undefined) return cached;
  const bindings = definition.bindings ?? {};
  const structure = definition.structure ?? localStructureFromChildren(definition.children);
  const valueBinding = bindings.value;
  const namedSlots: LocalBindingSlotSchema[] = Object.entries(bindings)
    .filter(([name]) => name !== 'value')
    .map(([name, b]) => Object.freeze({
      name, bind: b.bind, initial: b.initial, kind: b.kind, family: b.family,
      exclusive: b.exclusive === true, initialRule: b.initialRule,
    }));
  const propTable: Record<string, LocalPropSchema> = {};
  for (const [name, prop] of Object.entries(definition.props)) propTable[name] = schemaProp(prop);
  for (const b of Object.values(bindings)) {
    for (const attribute of [b.bind, b.initial]) {
      if (Object.hasOwn(propTable, attribute)) continue;
      if (attribute === b.initial && (b.initialRule === 'checked' || b.initialRule === 'duration')) continue;
      propTable[attribute] = bindingAttributeProp(b, attribute);
    }
  }
  const schema: LocalComponentSchema = Object.freeze({
    name: definition.name,
    form: definition.form,
    props: Object.freeze(propTable),
    ...(valueBinding ? { binding: Object.freeze(schemaBinding(valueBinding)) } : {}),
    ...(Object.keys(bindings).length ? { bindings: Object.freeze({ ...bindings }) } : {}),
    ...(namedSlots.length ? { slots: Object.freeze(namedSlots) } : {}),
    ...(structure ? { structure } : {}),
    ...(definition.rules ? { rules: definition.rules as unknown as NonNullable<KernelComponentSchema['rules']> } : {}),
    ...(definition.slotRelations ? { slotRelations: definition.slotRelations } : {}),
    ...(definition.legacyHost === true ? { legacyHost: true } : {}),
    childRule: childRuleOf(structure, definition.form),
    label: structure?.label ?? 'none',
    ...(structure?.parents ? { parent: structure.parents } : {}),
    ...(valueBinding ? { initialRule: valueBinding.initialRule } : {}),
  });
  schemaCache.set(definition, schema);
  return schema;
}

/** Cached alias used by callers that already hold a manifest. */
export const localComponentSchema = (definition: LocalComponentDefinition): LocalComponentSchema =>
  componentSchemaFromDefinition(definition);

/** Normalize a public manifest exactly once for compilation. */
export function normalizedComponentFromDefinition(definition: LocalComponentDefinition): NormalizedComponent {
  const cached = normalizedCache.get(definition);
  if (cached !== undefined) return cached;
  const structure = definition.structure ?? localStructureFromChildren(definition.children);
  const normalized = normalizeComponent(
    { name: definition.name, form: definition.form, props: definition.props, childRule: childRuleOf(structure, definition.form) },
    {
      ...(structure ? { structure } : {}),
      ...(definition.rules ? { rules: definition.rules } : {}),
      ...(definition.bindings ? { bindings: definition.bindings } : {}),
      ...(definition.slotRelations ? { slotRelations: definition.slotRelations } : {}),
      ...(definition.legacyHost ? { legacyHost: true } : {}),
    },
  );
  normalizedCache.set(definition, normalized);
  return normalized;
}
