import { LOCAL_TEXT_FONT_CHOICES } from '../contracts/font-aliases';
import { defineLocalComponent } from '../sdk/manifest';
import type { LocalComponentAuthoring, LocalComponentDefinition } from '../sdk/types';
import {
  ANY_NONE, INLINE_RULES, INLINE_STRUCT, LEAF_LABEL, LEAF_NONE, REQ_INTERP,
  binding, color, definition, disabled, label, numericConstraints,
  optionsComponent, optionalTitle, props, rules, structure,
} from './definition-helpers';

const textField = (name: string, extraProps: Record<string, ReturnType<typeof props.text>>, email = false) =>
  definition(name, 'leaf', {
    props: {
      label: label(), ...extraProps,
      required: props.boolean({ dynamic: true, default: false }),
      'min-length': props.number({ integer: true, min: 0, default: 0 }),
      'max-length': props.number({ integer: true, min: 0 }),
      disabled: disabled(),
    },
    bindings: { value: binding('string', 'text', 'empty') },
    structure: LEAF_LABEL,
    rules: rules(
      { kind: 'text-length', min: 'min-length', max: 'max-length' },
      { kind: 'dynamic-constraints', attributes: ['required'] },
      email
        ? { kind: 'value-length', min: 'min-length', max: 'max-length', email: 'type', emailType: 'email' }
        : { kind: 'value-length', min: 'min-length', max: 'max-length' },
      { kind: 'value-required', required: 'required' },
    ),
  });

const numericField = (
  name: string,
  initialRule: 'nearest-zero' | 'min',
  boundDefaults: { min?: number; max?: number; color?: boolean },
) =>
  definition(name, 'leaf', {
    props: {
      label: label(),
      min: props.number({ dynamic: true, ...(boundDefaults.min !== undefined ? { default: boundDefaults.min } : {}) }),
      max: props.number({ dynamic: true, ...(boundDefaults.max !== undefined ? { default: boundDefaults.max } : {}) }),
      step: props.number({ positive: true, default: 1 }),
      disabled: disabled(),
      ...(boundDefaults.color ? { color: color() } : {}),
    },
    bindings: { value: binding('number', 'number', initialRule, { constraints: numericConstraints('min', 'max') }) },
    structure: LEAF_LABEL,
    rules: rules({ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }, { kind: 'dynamic-constraints', attributes: ['min', 'max'] }),
  });

const branchComponent = (name: string, required: boolean) =>
  definition(name, 'container', {
    props: { when: props.boolean({ dynamic: true, ...(required ? { required: true } : {}) }) },
    structure: ANY_NONE,
    rules: rules(REQ_INTERP(['when'])),
  });

/** Raw semantic inputs for the 19 minimal components, shared with the default preset. */
export const MINIMAL_COMPONENT_INPUTS = Object.freeze({
  input: textField('input', { type: props.choice(['text', 'email'], { static: true, default: 'text' }), placeholder: props.text() }, true),
  textarea: textField('textarea', { placeholder: props.text(), rows: props.number({ integer: true, positive: true, default: 4 }) }),
  number: numericField('number', 'nearest-zero', {}),
  slider: numericField('slider', 'min', { min: 0, max: 100, color: true }),
  toggle: definition('toggle', 'leaf', {
    props: { label: label(), disabled: disabled(), color: color() },
    bindings: { value: binding('boolean', 'boolean', 'false') },
    structure: LEAF_LABEL,
  }),
  date: definition('date', 'leaf', {
    props: { label: label(), min: props.dynamicText(), max: props.dynamicText(), required: props.boolean({ dynamic: true, default: false }), disabled: disabled() },
    bindings: { value: binding('string', 'date', 'empty') },
    structure: LEAF_LABEL,
    rules: rules(
      { kind: 'date-bounds', min: 'min', max: 'max' },
      { kind: 'dynamic-constraints', attributes: ['min', 'max', 'required'] },
      { kind: 'value-date', min: 'min', max: 'max', required: 'required' },
    ),
  }),
  select: optionsComponent('select'),
  option: definition('option', 'container', {
    props: { value: props.staticText({ required: true }) },
    structure: INLINE_STRUCT,
    rules: INLINE_RULES,
  }),
  jump: definition('jump', 'inline', {
    props: { to: props.staticText({ required: true }), appearance: props.choice(['link', 'button'], { static: true, default: 'link' }), color: color() },
    structure: INLINE_STRUCT,
    rules: rules({ kind: 'inline-body', strict: true }, { kind: 'no-components' }, { kind: 'navigation', target: 'to' }),
  }),
  anchor: definition('anchor', 'leaf', {
    props: { id: props.staticText({ required: true }) },
    structure: LEAF_NONE,
    rules: rules({ kind: 'anchor', id: 'id' }),
  }),
  text: definition('text', 'inline', {
    props: {
      color: color(),
      size: props.choice(['sm', 'md', 'lg', 'xl'], {
        static: true,
        allowPositiveNumber: true,
        description: { en: 'A theme size or a positive number in pixels, such as 20.', zh: '主题字号或以像素为单位的正数，例如 20。' },
      }),
      font: props.choice(LOCAL_TEXT_FONT_CHOICES, { static: true }),
    },
    structure: INLINE_STRUCT,
    rules: rules({ kind: 'required-one-of', attributes: ['color', 'size', 'font'] }, { kind: 'inline-body', strict: true }, { kind: 'no-components' }),
  }),
  section: definition('section', 'container', {
    props: { color: props.staticText({ required: true, color: true }) },
    structure: ANY_NONE,
  }),
  panel: definition('panel', 'container', {
    props: { title: optionalTitle(), reset: props.boolean({ default: true }) },
    structure: ANY_NONE,
    rules: rules({ kind: 'self-binding-read', mode: 'always' }),
  }),
  card: definition('card', 'container', {
    props: { title: optionalTitle() },
    structure: ANY_NONE,
  }),
  grid: definition('grid', 'container', {
    props: { columns: props.number({ integer: true, min: 1, max: 4, default: 2 }) },
    structure: structure({ rule: 'components', label: 'none', child: 'card', children: ['card'], min: 1 }),
    rules: rules({ kind: 'only-children', children: ['card'], min: 1 }),
  }),
  if: branchComponent('if', true),
  else: branchComponent('else', false),
  alert: definition('alert', 'container', {
    props: { title: optionalTitle(), tone: props.choice(['info', 'success', 'warning', 'error'], { dynamic: true, default: 'info' }) },
    structure: ANY_NONE,
  }),
  badge: definition('badge', 'inline', {
    props: { tone: props.choice(['neutral', 'success', 'warning'], { dynamic: true, default: 'neutral' }), color: color() },
    structure: INLINE_STRUCT,
    rules: INLINE_RULES,
  }),
});

export function defineMinimalComponents(
  authoring?: (name: string) => LocalComponentAuthoring | undefined,
): readonly LocalComponentDefinition[] {
  return Object.freeze(Object.values(MINIMAL_COMPONENT_INPUTS).map((input) => {
    const metadata = authoring?.(input.name);
    return defineLocalComponent(metadata ? { ...input, authoring: metadata } : input);
  }));
}
