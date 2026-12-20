import { LOCAL_TEXT_FONT_CHOICES } from '../contracts/font-aliases';
import { defineLocalComponent } from '../sdk/manifest';
import type { LocalComponentAuthoring, LocalComponentDefinition } from '../sdk/types';
import {
  binding,
  color,
  definition,
  disabled,
  label,
  numericConstraints,
  optionsComponent,
  optionalTitle,
  props,
  rules,
  structure,
} from './definition-helpers';

const inputDef = definition('input', 'leaf', {
  props: {
    label: label(),
    type: props.choice(['text', 'email'], { static: true, default: 'text' }),
    placeholder: props.text(),
    required: props.boolean({ dynamic: true, default: false }),
    'min-length': props.number({ integer: true, min: 0, default: 0 }),
    'max-length': props.number({ integer: true, min: 0 }),
    disabled: disabled(),
  },
  bindings: { value: binding('string', 'text', 'empty') },
  structure: structure({ rule: 'none', label: 'required' }),
  rules: rules(
    { kind: 'text-length', min: 'min-length', max: 'max-length' },
    { kind: 'dynamic-constraints', attributes: ['required'] },
    { kind: 'value-length', min: 'min-length', max: 'max-length', email: 'type', emailType: 'email' },
    { kind: 'value-required', required: 'required' },
  ),
});

const textareaDef = definition('textarea', 'leaf', {
  props: {
    label: label(),
    placeholder: props.text(),
    rows: props.number({ integer: true, positive: true, default: 4 }),
    required: props.boolean({ dynamic: true, default: false }),
    'min-length': props.number({ integer: true, min: 0, default: 0 }),
    'max-length': props.number({ integer: true, min: 0 }),
    disabled: disabled(),
  },
  bindings: { value: binding('string', 'text', 'empty') },
  structure: structure({ rule: 'none', label: 'required' }),
  rules: rules(
    { kind: 'text-length', min: 'min-length', max: 'max-length' },
    { kind: 'dynamic-constraints', attributes: ['required'] },
    { kind: 'value-length', min: 'min-length', max: 'max-length' },
    { kind: 'value-required', required: 'required' },
  ),
});

const numberDef = definition('number', 'leaf', {
  props: {
    label: label(),
    min: props.number({ dynamic: true }),
    max: props.number({ dynamic: true }),
    step: props.number({ positive: true, default: 1 }),
    disabled: disabled(),
  },
  bindings: { value: binding('number', 'number', 'nearest-zero', { constraints: numericConstraints('min', 'max') }) },
  structure: structure({ rule: 'none', label: 'required' }),
  rules: rules(
    { kind: 'numeric-range', min: 'min', max: 'max', step: 'step' },
    { kind: 'dynamic-constraints', attributes: ['min', 'max'] },
  ),
});

const sliderDef = definition('slider', 'leaf', {
  props: {
    label: label(),
    min: props.number({ dynamic: true, default: 0 }),
    max: props.number({ dynamic: true, default: 100 }),
    step: props.number({ positive: true, default: 1 }),
    disabled: disabled(),
    color: color(),
  },
  bindings: { value: binding('number', 'number', 'min', { constraints: numericConstraints('min', 'max') }) },
  structure: structure({ rule: 'none', label: 'required' }),
  rules: rules(
    { kind: 'numeric-range', min: 'min', max: 'max', step: 'step' },
    { kind: 'dynamic-constraints', attributes: ['min', 'max'] },
  ),
});

const toggleDef = definition('toggle', 'leaf', {
  props: { label: label(), disabled: disabled(), color: color() },
  bindings: { value: binding('boolean', 'boolean', 'false') },
  structure: structure({ rule: 'none', label: 'required' }),
});

const dateDef = definition('date', 'leaf', {
  props: {
    label: label(),
    min: props.dynamicText(),
    max: props.dynamicText(),
    required: props.boolean({ dynamic: true, default: false }),
    disabled: disabled(),
  },
  bindings: { value: binding('string', 'date', 'empty') },
  structure: structure({ rule: 'none', label: 'required' }),
  rules: rules(
    { kind: 'date-bounds', min: 'min', max: 'max' },
    { kind: 'dynamic-constraints', attributes: ['min', 'max', 'required'] },
    { kind: 'value-date', min: 'min', max: 'max', required: 'required' },
  ),
});

const selectDef = optionsComponent('select');

const optionDef = definition('option', 'container', {
  props: { value: props.staticText({ required: true }) },
  structure: structure({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true }),
  rules: rules({ kind: 'inline-body', strict: true }, { kind: 'no-components' }),
});

const jumpDef = definition('jump', 'inline', {
  props: {
    to: props.staticText({ required: true }),
    appearance: props.choice(['link', 'button'], { static: true, default: 'link' }),
    color: color(),
  },
  structure: structure({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true }),
  rules: rules({ kind: 'inline-body', strict: true }, { kind: 'no-components' }, { kind: 'navigation', target: 'to' }),
});

const anchorDef = definition('anchor', 'leaf', {
  props: { id: props.staticText({ required: true }) },
  structure: structure({ rule: 'none', label: 'none' }),
  rules: rules({ kind: 'anchor', id: 'id' }),
});

const textDef = definition('text', 'inline', {
  props: {
    color: color(),
    size: props.choice(['sm', 'md', 'lg', 'xl'], {
      static: true,
      allowPositiveNumber: true,
      description: {
        en: 'A theme size or a positive number in pixels, such as 20.',
        zh: '主题字号或以像素为单位的正数，例如 20。',
      },
    }),
    font: props.choice(LOCAL_TEXT_FONT_CHOICES, { static: true }),
  },
  structure: structure({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true }),
  rules: rules(
    { kind: 'required-one-of', attributes: ['color', 'size', 'font'] },
    { kind: 'inline-body', strict: true },
    { kind: 'no-components' },
  ),
});

const sectionDef = definition('section', 'container', {
  props: { color: props.staticText({ required: true, color: true }) },
  structure: structure({ rule: 'any', label: 'none' }),
});

const panelDef = definition('panel', 'container', {
  props: { title: optionalTitle(), reset: props.boolean({ default: true }) },
  structure: structure({ rule: 'any', label: 'none' }),
  rules: rules({ kind: 'self-binding-read', mode: 'always' }),
});

const cardDef = definition('card', 'container', {
  props: { title: optionalTitle() },
  structure: structure({ rule: 'any', label: 'none' }),
});

const gridDef = definition('grid', 'container', {
  props: { columns: props.number({ integer: true, min: 1, max: 4, default: 2 }) },
  structure: structure({ rule: 'components', label: 'none', child: 'card', children: ['card'], min: 1 }),
  rules: rules({ kind: 'only-children', children: ['card'], min: 1 }),
});

const ifDef = definition('if', 'container', {
  props: { when: props.boolean({ dynamic: true, required: true }) },
  structure: structure({ rule: 'any', label: 'none' }),
  rules: rules({ kind: 'require-full-interpolation', attributes: ['when'] }),
});

const elseDef = definition('else', 'container', {
  props: { when: props.boolean({ dynamic: true }) },
  structure: structure({ rule: 'any', label: 'none' }),
  rules: rules({ kind: 'require-full-interpolation', attributes: ['when'] }),
});

const alertDef = definition('alert', 'container', {
  props: {
    title: optionalTitle(),
    tone: props.choice(['info', 'success', 'warning', 'error'], { dynamic: true, default: 'info' }),
  },
  structure: structure({ rule: 'any', label: 'none' }),
});

const badgeDef = definition('badge', 'inline', {
  props: {
    tone: props.choice(['neutral', 'success', 'warning'], { dynamic: true, default: 'neutral' }),
    color: color(),
  },
  structure: structure({ rule: 'inline', label: 'none', inlineOnly: true, noComponents: true }),
  rules: rules({ kind: 'inline-body', strict: true }, { kind: 'no-components' }),
});

/** Raw semantic inputs for the 19 minimal components, shared with the default preset. */
export const MINIMAL_COMPONENT_INPUTS = Object.freeze({
  input: inputDef,
  textarea: textareaDef,
  number: numberDef,
  slider: sliderDef,
  toggle: toggleDef,
  date: dateDef,
  select: selectDef,
  option: optionDef,
  jump: jumpDef,
  anchor: anchorDef,
  text: textDef,
  section: sectionDef,
  panel: panelDef,
  card: cardDef,
  grid: gridDef,
  if: ifDef,
  else: elseDef,
  alert: alertDef,
  badge: badgeDef,
});

const minimalInputs: readonly LocalComponentDefinition[] = Object.freeze([
  inputDef,
  textareaDef,
  numberDef,
  sliderDef,
  toggleDef,
  dateDef,
  selectDef,
  optionDef,
  jumpDef,
  anchorDef,
  textDef,
  sectionDef,
  panelDef,
  cardDef,
  gridDef,
  ifDef,
  elseDef,
  alertDef,
  badgeDef,
]);

export function defineMinimalComponents(
  authoring?: (name: string) => LocalComponentAuthoring | undefined,
): readonly LocalComponentDefinition[] {
  return Object.freeze(minimalInputs.map((input) => {
    const metadata = authoring?.(input.name);
    return defineLocalComponent(metadata ? { ...input, authoring: metadata } : input);
  }));
}
