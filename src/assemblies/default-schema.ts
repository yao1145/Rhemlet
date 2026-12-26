import type { LocalComponentForm, LocalComponentSchema } from '../contracts/schema-core';
import type { LocalValue } from '../contracts/runtime-types';
import { defineDefaultComponents } from '../presets/default-semantics';
import { componentSchemaFromDefinition } from '../sdk/registry-core';
import { LOCAL_KERNEL_DECLARATIONS, closestName } from '../contracts/schema-core';

export type {
  LocalComponentForm, LocalChildRule, LocalPropKind, LocalPropSchema,
  LocalBindingFamily, LocalBindingSchema, LocalBindingSlotSchema,
  LocalInitialRule, LocalComponentSchema,
} from '../contracts/schema-core';
export { LOCAL_KERNEL_DECLARATIONS, closestName } from '../contracts/schema-core';

/** Static description of the `local-draft-1` component set derived from default manifests. */

const projected = defineDefaultComponents().map(componentSchemaFromDefinition);
const validationIndex = projected.findIndex((c) => c.name === 'validation');
const insertAt = validationIndex < 0 ? projected.length : validationIndex;
const components: readonly LocalComponentSchema[] = Object.freeze([
  ...projected.slice(0, insertAt),
  ...LOCAL_KERNEL_DECLARATIONS,
  ...projected.slice(insertAt),
]);

export const LOCAL_COMPONENTS: Readonly<Record<string, LocalComponentSchema>> = Object.freeze(
  Object.fromEntries(components.map((c) => [c.name, Object.freeze(c)])),
);

export const LOCAL_COMPONENT_NAMES: readonly string[] = Object.freeze(components.map((c) => c.name));

const namesOf = (form: LocalComponentForm) => Object.freeze(components.filter((c) => c.form === form).map((c) => c.name));
const namesByForm: Readonly<Record<LocalComponentForm, readonly string[]>> = Object.freeze({
  leaf: namesOf('leaf'),
  inline: namesOf('inline'),
  container: namesOf('container'),
});

/** Component names with the given tag shape, in declaration order. */
export const localComponentNames = (form: LocalComponentForm): readonly string[] => namesByForm[form];

export const getLocalComponent = (name: string): LocalComponentSchema | undefined =>
  Object.hasOwn(LOCAL_COMPONENTS, name) ? LOCAL_COMPONENTS[name] : undefined;

export const getPropDefault = (component: LocalComponentSchema, prop: string): LocalValue | undefined =>
  component.props[prop]?.default;

export const suggestComponent = (name: string): string | undefined => closestName(name, LOCAL_COMPONENT_NAMES);

export const suggestAttribute = (component: LocalComponentSchema, name: string): string | undefined =>
  closestName(name, Object.keys(component.props));
