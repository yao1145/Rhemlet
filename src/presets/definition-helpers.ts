import { MAX_LOCAL_ARRAY_LENGTH } from '../contracts/limits';
import {
  LOCAL_COMPONENT_PROTOCOL,
  type LocalComponentBinding,
  type LocalComponentCapabilities,
  type LocalComponentDefinition,
  type LocalComponentProp,
  type LocalComponentRule,
  type LocalComponentStructure,
} from '../sdk/types';
import { LOCAL_SDK_VERSION } from '../sdk/version';

export const VERSION = LOCAL_SDK_VERSION;

export const props = {
  text: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'string', coerce: 'text', ...extra }),
  /** Strict string with no text coercion; used for expression-bearing props. */
  expressionText: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'string', ...extra }),
  dynamicText: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'string', dynamic: true, ...extra }),
  staticText: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'string', static: true, ...extra }),
  number: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'number', ...extra }),
  boolean: (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'boolean', ...extra }),
  choice: (values: readonly string[], extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({
    kind: 'enum',
    enum: values,
    ...extra,
  }),
};

export const label = (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => props.text(extra);
export const optionalLabel = (): LocalComponentProp => props.text();
export const optionalTitle = (): LocalComponentProp => props.text();
export const disabled = (): LocalComponentProp => props.boolean({ dynamic: true, default: false });
export const color = (): LocalComponentProp => props.staticText({ color: true });

export function caps(): LocalComponentCapabilities {
  return Object.freeze({ interactive: true, static: true, ssr: true, offline: true });
}

export function binding(
  kind: LocalComponentBinding['kind'],
  family: LocalComponentBinding['family'],
  initialRule: LocalComponentBinding['initialRule'],
  extra: Partial<LocalComponentBinding> = {},
): LocalComponentBinding {
  return Object.freeze({
    kind,
    family,
    bind: 'bind',
    initial: 'initial',
    initialRule,
    ...extra,
  } as LocalComponentBinding);
}

export function slot(
  name: string,
  initialRule: LocalComponentBinding['initialRule'],
  extra: Partial<LocalComponentBinding> = {},
): LocalComponentBinding {
  return Object.freeze({
    kind: 'number',
    family: 'number',
    bind: `bind-${name}`,
    initial: `initial-${name}`,
    initialRule,
    exclusive: true,
    ...extra,
  } as LocalComponentBinding);
}

export const numericConstraints = (min: string, max: string, step = 'step') => ({
  min: { prop: min },
  max: { prop: max },
  step: { prop: step },
} as const);

export function structure(value: LocalComponentStructure): LocalComponentStructure {
  return Object.freeze(value);
}

export function rules(...list: LocalComponentRule[]): readonly LocalComponentRule[] {
  return Object.freeze(list.map((rule) => Object.freeze(rule)));
}

export function definition(
  name: string,
  form: LocalComponentDefinition['form'],
  value: Omit<LocalComponentDefinition, 'id' | 'name' | 'version' | 'protocol' | 'form' | 'capabilities'>,
): LocalComponentDefinition {
  return {
    id: `reactive-md/${name}`,
    name,
    version: VERSION,
    protocol: LOCAL_COMPONENT_PROTOCOL,
    form,
    capabilities: caps(),
    ...value,
  };
}

export function optionsComponent(name: string, def: LocalComponentDefinition['form'] = 'container'): LocalComponentDefinition {
  return definition(name, def, {
    props: { label: label(), options: props.expressionText(), disabled: disabled(), color: color() },
    bindings: { value: binding('string', 'choice', 'first-option') },
    structure: structure({
      rule: 'options',
      label: 'required',
      child: 'option',
      children: ['option'],
      min: 1,
      max: MAX_LOCAL_ARRAY_LENGTH,
      valueAttribute: 'value',
    }),
    rules: rules(
      {
        kind: 'options-body',
        child: 'option',
        valueAttribute: 'value',
        unique: true,
        max: MAX_LOCAL_ARRAY_LENGTH,
      },
      { kind: 'require-full-interpolation', attributes: ['options'] },
      { kind: 'scoped-expressions', attributes: ['options'], scope: 'row' },
    ),
  });
}
