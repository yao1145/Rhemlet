import type { LocalComponentDefinition } from '../../../sdk/types';
import type { NormalizedComponent } from '../../../contracts/component-kernel';
import { readEmbedding } from '../../../local/configuration/embedding';
import type { SinglePassDefaults as Checked } from '../../core/session/compiler';
import { NO_PARSER_CAPABILITIES } from '../../../local/parsing/parser-capabilities';

declare const __RHM_V3_DEFAULTS__: string;

export function freezeManifest(value: unknown) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) freezeManifest((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
}

type PackedRow = [string, Partial<NormalizedComponent>];

export function expandSchemas(rows: PackedRow[], definitions: ReadonlyMap<string, LocalComponentDefinition>) {
  const schemas = new Map<string, NormalizedComponent>();
  for (const [name, override] of rows) {
    const base = definitions.get(name);
    const restored = base ? {
      name, form: override.form ?? base.form,
      props: override.props ? { ...base.props, ...override.props } : base.props,
      bindings: override.bindings ?? base.bindings, structure: override.structure ?? base.structure,
      rules: override.rules ?? base.rules, slotRelations: override.slotRelations ?? base.slotRelations,
      legacyHost: override.legacyHost ?? base.legacyHost,
    } : override;
    schemas.set(name, Object.freeze(restored) as NormalizedComponent);
  }
  return schemas;
}

export function coldDefaults(componentConfigKey: string): Checked {
  const { schemas, ...data } = JSON.parse(__RHM_V3_DEFAULTS__) as Checked & { schemas: PackedRow[] };
  if (data.componentConfigKey !== componentConfigKey) throw new Error('Compiler V3 preset mismatch');
  const componentByName = new Map(data.registry.map(item => [item.name, item]));
  return {
    ...data, componentByName, schemaByName: expandSchemas(schemas, componentByName),
    defaultComponentNames: new Set(componentByName.keys()),
    hostByName: new Map(), sdkByName: new Map(),
    unmountedLeafNames: new Set(), externalComponentNames: new Set(), legacyHostNames: new Set(),
    capabilities: NO_PARSER_CAPABILITIES, embedding: readEmbedding(undefined)!,
  };
}
