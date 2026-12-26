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
  choice: (values: readonly string[], extra: Partial<LocalComponentProp> = {}): LocalComponentProp => ({ kind: 'enum', enum: values, ...extra }),
};

export const label = (extra: Partial<LocalComponentProp> = {}): LocalComponentProp => props.text(extra);
export const optionalLabel = (): LocalComponentProp => props.text();
export const optionalTitle = (): LocalComponentProp => props.text();
export const disabled = (): LocalComponentProp => props.boolean({ dynamic: true, default: false });
export const color = (): LocalComponentProp => props.staticText({ color: true });

export const caps = (): LocalComponentCapabilities =>
  Object.freeze({ interactive: true, static: true, ssr: true, offline: true });

export const binding = (
  kind: LocalComponentBinding['kind'],
  family: LocalComponentBinding['family'],
  initialRule: LocalComponentBinding['initialRule'],
  extra: Partial<LocalComponentBinding> = {},
): LocalComponentBinding =>
  Object.freeze({ kind, family, bind: 'bind', initial: 'initial', initialRule, ...extra } as LocalComponentBinding);

export const slot = (
  name: string,
  initialRule: LocalComponentBinding['initialRule'],
  extra: Partial<LocalComponentBinding> = {},
): LocalComponentBinding =>
  Object.freeze({ kind: 'number', family: 'number', bind: `bind-${name}`, initial: `initial-${name}`, initialRule, exclusive: true, ...extra } as LocalComponentBinding);

export const numericConstraints = (min: string, max: string, step = 'step') =>
  ({ min: { prop: min }, max: { prop: max }, step: { prop: step } } as const);

export const structure = (value: LocalComponentStructure): LocalComponentStructure => Object.freeze(value);
export const rules = (...list: LocalComponentRule[]): readonly LocalComponentRule[] => Object.freeze(list.map((r) => Object.freeze(r)));

export const INLINE_STRUCT = structure({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true });
export const LEAF_NONE = structure({ rule: 'none', label: 'none' });
export const LEAF_LABEL = structure({ rule: 'none', label: 'required' });
export const ANY_NONE = structure({ rule: 'any', label: 'none' });
export const INLINE_RULES = rules({ kind: 'inline-body', strict: true }, { kind: 'no-components' });
export const REQ_INTERP = (attributes: readonly string[]): LocalComponentRule => ({ kind: 'require-full-interpolation', attributes });
export const SCOPED = (attributes: readonly string[], scope: 'row' | 'validation'): LocalComponentRule => ({ kind: 'scoped-expressions', attributes, scope });
export const SELECTION_BINDING = { value: binding('string', 'selection', 'none', { requiresAttributes: ['key'] }) };

export const definition = (
  name: string,
  form: LocalComponentDefinition['form'],
  value: Omit<LocalComponentDefinition, 'id' | 'name' | 'version' | 'protocol' | 'form' | 'capabilities'>,
): LocalComponentDefinition => ({
  id: `reactive-md/${name}`, name, version: VERSION, protocol: LOCAL_COMPONENT_PROTOCOL, form, capabilities: caps(), ...value,
});

export function optionsComponent(name: string, def: LocalComponentDefinition['form'] = 'container'): LocalComponentDefinition {
  return definition(name, def, {
    props: { label: label(), options: props.expressionText(), disabled: disabled(), color: color() },
    bindings: { value: binding('string', 'choice', 'first-option') },
    structure: structure({ rule: 'options', label: 'required', child: 'option', children: ['option'], min: 1, max: MAX_LOCAL_ARRAY_LENGTH, valueAttribute: 'value' }),
    rules: rules(
      { kind: 'options-body', child: 'option', valueAttribute: 'value', unique: true, max: MAX_LOCAL_ARRAY_LENGTH },
      REQ_INTERP(['options']),
      SCOPED(['options'], 'row'),
    ),
  });
}

export function sequenceComponent(name: string, child: string, family: 'tabs' | 'steps'): LocalComponentDefinition {
  const prefix = `${child}-`;
  return definition(name, 'container', {
    props: { label: optionalLabel() },
    bindings: { value: binding('string', family, `first-${child}` as 'first-tab' | 'first-step', { exclusive: true }) },
    structure: structure({ rule: family, label: 'optional', child, children: [child], min: 1, valueAttribute: 'value', generatedPrefix: prefix }),
    rules: rules({ kind: 'value-sequence', child, valueAttribute: 'value', min: 1, generatedPrefix: prefix, unique: true }),
  });
}

export const stepChildComponent = (name: string, parent: string): LocalComponentDefinition =>
  definition(name, 'container', {
    props: { label: label(), value: props.staticText() },
    structure: structure({ rule: 'any', label: 'required', parents: [parent] }),
  });
