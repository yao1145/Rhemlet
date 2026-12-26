import {
  DEFAULT_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_ARRAY_LENGTH,
  MAX_LOCAL_DATA_DOCUMENT_CELLS,
  MAX_LOCAL_DATA_DOCUMENT_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_PLOT_CURVES,
  MAX_LOCAL_PLOT_POINTS,
  MAX_LOCAL_VALIDATIONS,
} from '../contracts/limits';
import { defineLocalComponent } from '../sdk/manifest';
import type { LocalComponentAuthoring, LocalComponentDefinition, LocalComponentRule } from '../sdk/types';
import {
  ANY_NONE, INLINE_RULES, INLINE_STRUCT, LEAF_LABEL, LEAF_NONE, REQ_INTERP, SCOPED, SELECTION_BINDING,
  binding, color, definition, disabled, label, numericConstraints, optionsComponent, optionalLabel,
  optionalTitle, props, rules, sequenceComponent, slot, stepChildComponent, structure,
} from './definition-helpers';
import { MINIMAL_COMPONENT_INPUTS } from './minimal-semantics';

const M = MINIMAL_COMPONENT_INPUTS;
const ALIGN = ['left', 'center', 'right'] as const;
const FORMAT_LOCALES = ['en-US', 'zh-CN', 'de-DE', 'fr-FR', 'ja-JP'] as const;
const maxRowsProp = () => props.number({ integer: true, positive: true, max: MAX_LOCAL_DATA_TABLE_ROWS, default: DEFAULT_LOCAL_DATA_TABLE_ROWS });

const rangeSliderDef = definition('range-slider', 'leaf', {
  props: { label: label(), min: props.number({ default: 0 }), max: props.number({ default: 100 }), step: props.number({ positive: true, default: 1 }), disabled: disabled(), color: color() },
  bindings: {
    start: slot('start', 'min', { constraints: numericConstraints('min', 'max') }),
    end: slot('end', 'max-step', { constraints: numericConstraints('min', 'max') }),
  },
  slotRelations: [{ lower: 'start', upper: 'end' }],
  structure: LEAF_LABEL,
  rules: rules({ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }),
});

const coordinateDef = definition('coordinate', 'leaf', {
  props: {
    label: label(),
    'x-min': props.number({ default: -5 }), 'x-max': props.number({ default: 5 }),
    'y-min': props.number({ default: -5 }), 'y-max': props.number({ default: 5 }),
    step: props.number({ positive: true, default: 1 }), disabled: disabled(), color: color(),
  },
  bindings: {
    x: slot('x', 'nearest-zero', { constraints: numericConstraints('x-min', 'x-max') }),
    y: slot('y', 'nearest-zero', { constraints: numericConstraints('y-min', 'y-max') }),
  },
  structure: LEAF_LABEL,
  rules: rules({ kind: 'numeric-range', min: 'x-min', max: 'x-max', step: 'step' }, { kind: 'numeric-range', min: 'y-min', max: 'y-max' }),
});

const checkboxDef = definition('checkbox', 'leaf', {
  props: { label: label(), disabled: disabled(), color: color() },
  bindings: { value: binding('boolean', 'boolean', 'false') },
  structure: LEAF_LABEL,
});

const multiSelectDef = definition('multi-select', 'container', {
  props: { label: label(), options: props.expressionText(), 'max-selected': props.number({ integer: true, min: 0 }), disabled: disabled(), color: color() },
  bindings: { value: binding('array', 'multi-select', 'empty-array', { exclusive: true, maxItems: { prop: 'max-selected' } }) },
  structure: structure({ rule: 'options', label: 'required', child: 'option', children: ['option'], min: 1, max: MAX_LOCAL_ARRAY_LENGTH, valueAttribute: 'value', forbidSeparator: ',' }),
  rules: rules(
    { kind: 'options-body', child: 'option', valueAttribute: 'value', unique: true, max: MAX_LOCAL_ARRAY_LENGTH, forbidSeparator: ',' },
    { kind: 'option-count', max: 'max-selected' },
    REQ_INTERP(['options']),
    SCOPED(['options'], 'row'),
  ),
});

const counterDef = definition('counter', 'leaf', {
  props: { label: label(), min: props.number({ default: 0 }), max: props.number(), step: props.number({ positive: true, default: 1 }), disabled: disabled() },
  bindings: { value: binding('number', 'number', 'nearest-zero', { constraints: numericConstraints('min', 'max') }) },
  structure: LEAF_LABEL,
  rules: rules({ kind: 'numeric-range', min: 'min', max: 'max', step: 'step' }),
});

const timerDef = definition('timer', 'leaf', {
  props: { label: label(), duration: props.number({ integer: true, positive: true, default: 60 }) },
  bindings: { value: binding('number', 'timer', 'duration', { exclusive: true, constraints: { min: { literal: 0 }, max: { prop: 'duration' }, step: { literal: 1 } }, retain: false }) },
  structure: LEAF_LABEL,
  rules: rules({ kind: 'timer-duration', attribute: 'duration', default: 60 }, { kind: 'retain', value: false }),
});

const checklistDef = definition('checklist', 'container', {
  props: { label: label(), disabled: disabled(), color: color() },
  bindings: { value: binding('array', 'checklist', 'checked', { exclusive: true, retain: false }) },
  structure: structure({ rule: 'content', label: 'required', noComponents: true }),
  rules: rules({ kind: 'checklist-body', itemLimit: MAX_LOCAL_ARRAY_LENGTH }, { kind: 'retain', value: false }),
});

const progressDef = definition('progress', 'leaf', {
  props: { label: label(), value: props.number({ dynamic: true, required: true }), max: props.number({ positive: true, default: 100 }), color: color() },
  structure: LEAF_LABEL,
  rules: rules({ kind: 'progress-bounds', value: 'value', max: 'max', defaultMax: 100 }),
});

const quizDef = definition('quiz', 'container', {
  props: {
    type: props.choice(['choice', 'number'], { static: true, default: 'choice' }),
    label: label(), answer: props.staticText({ required: true }), explanation: props.text(),
    tolerance: props.number({ min: 0, default: 0 }), disabled: disabled(),
  },
  structure: structure({ rule: 'quiz', label: 'required', child: 'option', children: ['option'], max: MAX_LOCAL_ARRAY_LENGTH, valueAttribute: 'value' }),
  rules: rules(
    { kind: 'quiz-body', type: 'type', answer: 'answer', tolerance: 'tolerance', child: 'option', valueAttribute: 'value', max: MAX_LOCAL_ARRAY_LENGTH },
    { kind: 'nonempty', attribute: 'answer' },
  ),
});

const galleryDef = definition('gallery', 'container', {
  props: { label: label({ required: true }), 'item-width': props.number({ dynamic: true, integer: true, default: 280, min: 180, max: 480 }) },
  structure: structure({ rule: 'components', label: 'required', child: 'gallery-item', children: ['gallery-item'], min: 1 }),
  rules: rules({ kind: 'only-children', children: ['gallery-item'], min: 1 }),
});

const galleryItemDef = definition('gallery-item', 'container', { props: { label: optionalLabel() }, structure: ANY_NONE });
const accordionDef = definition('accordion', 'container', {
  props: { label: optionalLabel() },
  structure: structure({ rule: 'components', label: 'optional', child: 'disclosure', children: ['disclosure'], min: 1 }),
  rules: rules({ kind: 'only-children', children: ['disclosure'], min: 1 }),
});
const disclosureDef = definition('disclosure', 'container', {
  props: { label: label(), open: props.boolean({ default: false }) },
  structure: structure({ rule: 'any', label: 'required', parents: ['accordion'] }),
});
const tooltipDef = definition('tooltip', 'inline', { props: { text: props.text({ required: true }) }, structure: INLINE_STRUCT, rules: INLINE_RULES });

const validationDef = definition('validation', 'leaf', {
  props: { when: props.boolean({ dynamic: true, required: true }), message: props.text({ required: true }), fields: props.staticText({ required: true }) },
  structure: LEAF_NONE,
  rules: rules(
    { kind: 'validation-rule', when: 'when', fields: 'fields', message: 'message', placement: 'prose', max: MAX_LOCAL_VALIDATIONS },
    SCOPED(['fields'], 'validation'),
  ),
});

const dataTableDef = definition('data-table', 'container', {
  props: {
    label: props.staticText(), empty: props.staticText(),
    rows: props.expressionText({ required: true }), key: props.expressionText({ required: true }),
    searchable: props.boolean({ default: false }), sortable: props.boolean({ default: false }),
    'page-size': props.number({ integer: true, positive: true }), 'max-rows': maxRowsProp(),
    align: props.choice(ALIGN, { static: true, default: 'center' }), 'row-align': props.choice(ALIGN, { dynamic: true }),
  },
  bindings: SELECTION_BINDING,
  structure: structure({ rule: 'components', label: 'required', child: 'column', children: ['column'], min: 1, max: MAX_LOCAL_DATA_TABLE_COLUMNS }),
  rules: rules(
    {
      kind: 'data-table', rows: 'rows', key: 'key', child: 'column', childValue: 'value', label: 'label', maxRows: 'max-rows',
      defaultMaxRows: DEFAULT_LOCAL_DATA_TABLE_ROWS, documentRows: MAX_LOCAL_DATA_DOCUMENT_ROWS,
      documentCells: MAX_LOCAL_DATA_DOCUMENT_CELLS, maxColumns: MAX_LOCAL_DATA_TABLE_COLUMNS,
    },
    REQ_INTERP(['rows', 'key', 'row-align']),
    SCOPED(['key', 'row-align'], 'row'),
    { kind: 'row-values', rows: 'rows', key: 'key', child: 'column', childValue: 'value' },
    { kind: 'self-binding-read', mode: 'always' },
  ),
});

const columnDef = definition('column', 'leaf', {
  props: {
    label: props.staticText({ required: true }), value: props.expressionText({ required: true }),
    format: props.choice(['plain', 'number', 'percent', 'scientific', 'currency'], { static: true, default: 'plain' }),
    summary: props.choice(['sum', 'average', 'count'], { static: true }),
    align: props.choice(ALIGN, { static: true }),
    digits: props.number({ integer: true, min: 0, max: 20 }),
    currency: props.staticText({ default: 'USD', pattern: '^[A-Z]{3}$' }),
    locale: props.choice(FORMAT_LOCALES, { static: true, default: 'en-US' }),
  },
  structure: structure({ rule: 'none', label: 'none', parents: ['data-table', 'chart'] }),
  rules: rules(REQ_INTERP(['value']), SCOPED(['value'], 'row')),
});

const tableDef = definition('table', 'container', {
  props: {
    label: optionalLabel(), searchable: props.boolean({ default: true }), sortable: props.boolean({ default: true }),
    'page-size': props.number({ integer: true, positive: true, default: 10 }), key: props.staticText(),
  },
  bindings: SELECTION_BINDING,
  structure: structure({ rule: 'table', label: 'optional' }),
  rules: rules(
    { kind: 'single-table' },
    { kind: 'selection-requires', key: 'key', attributes: ['bind', 'initial'] },
    { kind: 'table-selection', key: 'key', bindings: ['bind'] },
    { kind: 'self-binding-read', mode: 'attribute', attribute: 'key' },
  ),
});

const chartDef = definition('chart', 'container', {
  props: {
    kind: props.choice(['bar', 'line', 'area', 'scatter', 'donut', 'pie'], { static: true, default: 'bar' }),
    title: optionalTitle(), rows: props.expressionText(), x: props.staticText(), y: props.staticText(),
    'x-label': props.text(), 'y-label': props.text(), key: props.staticText(), 'max-rows': maxRowsProp(),
  },
  bindings: SELECTION_BINDING,
  structure: structure({ rule: 'table', label: 'none' }),
  rules: rules(
    { kind: 'single-table' },
    { kind: 'chart-table', chartKind: 'kind', x: 'x', y: 'y' } as unknown as LocalComponentRule,
    SCOPED(['rows'], 'row'),
    { kind: 'table-selection', key: 'key', bindings: ['bind'] },
    { kind: 'selection-requires', key: 'key', attributes: ['bind', 'initial'] },
    { kind: 'self-binding-read', mode: 'attribute', attribute: 'key' },
  ),
});

const plotDef = definition('plot', 'container', {
  props: {
    label: optionalLabel(), min: props.number({ dynamic: true, default: -10 }), max: props.number({ dynamic: true, default: 10 }),
    samples: props.number({ integer: true, min: 2, max: 2000, static: true, default: 200 }),
    points: props.number({ integer: true, min: 2, max: 2000, static: true }),
    'x-label': props.text({ default: 'x' }), 'y-label': props.text({ default: 'y' }),
  },
  structure: structure({ rule: 'plot', label: 'optional' }),
  rules: rules(
    { kind: 'math-body' },
    { kind: 'numeric-range', min: 'min', max: 'max', order: 'increasing' },
    { kind: 'plot-math', min: 'min', max: 'max', samples: 'samples', samplesAlias: 'points', curves: MAX_LOCAL_PLOT_CURVES, points: MAX_LOCAL_PLOT_POINTS },
    { kind: 'inline-math-reads' },
  ),
});

const timelineDef = definition('timeline', 'container', {
  props: { title: optionalTitle(), unit: props.text({ default: 'minutes' }) },
  structure: structure({ rule: 'table', label: 'none' }),
  rules: rules(
    { kind: 'single-table' },
    { kind: 'timeline-table', headerSets: [['Task', 'Start', 'Duration', 'Notes'], ['事项', '开始', '时长', '说明']] },
  ),
});

const diagramDef = definition('diagram', 'container', {
  props: { label: optionalLabel(), direction: props.choice(['right', 'down'], { static: true, default: 'right' }) },
  bindings: { value: binding('string', 'diagram', 'first-node', { exclusive: true }) },
  structure: structure({ rule: 'diagram', label: 'optional', child: 'node', children: ['node', 'edge'], min: 1 }),
  rules: rules(
    { kind: 'diagram-body', node: 'node', edge: 'edge', id: 'id', from: 'from', to: 'to', label: 'label' },
    { kind: 'self-binding-read', mode: 'always' },
  ),
});

const nodeDef = definition('node', 'container', {
  props: { id: props.staticText({ required: true }), label: label(), tone: props.choice(['neutral', 'success', 'warning'], { dynamic: true, default: 'neutral' }) },
  structure: structure({ rule: 'content', label: 'required', noComponents: true, parents: ['diagram'] }),
  rules: rules({ kind: 'no-components' }),
});

const edgeDef = definition('edge', 'leaf', {
  props: { from: props.staticText({ required: true }), to: props.staticText({ required: true }), label: optionalLabel() },
  structure: structure({ rule: 'none', label: 'none', parents: ['diagram'] }),
});

/** Rendered/structural components of the default preset, in declaration order. */
const inputs: readonly LocalComponentDefinition[] = Object.freeze([
  M.input, M.textarea, M.number, M.slider, rangeSliderDef, coordinateDef,
  M.toggle, checkboxDef, M.date, M.select, optionsComponent('choices'),
  optionsComponent('radio-group'), multiSelectDef, M.option, counterDef,
  timerDef, checklistDef, progressDef, M.jump, M.anchor, M.text, M.section,
  quizDef, M.panel, M.card, M.grid, galleryDef, galleryItemDef,
  sequenceComponent('tabs', 'tab', 'tabs'), stepChildComponent('tab', 'tabs'),
  sequenceComponent('steps', 'step', 'steps'), stepChildComponent('step', 'steps'),
  accordionDef, disclosureDef, M.if, M.else, M.alert, M.badge, tooltipDef,
  validationDef, dataTableDef, columnDef, tableDef, chartDef, plotDef,
  timelineDef, diagramDef, nodeDef, edgeDef,
]);

export function defineDefaultComponents(
  authoring?: (name: string) => LocalComponentAuthoring | undefined,
): readonly LocalComponentDefinition[] {
  return Object.freeze(inputs.map((input) => {
    const metadata = authoring?.(input.name);
    return defineLocalComponent(metadata ? { ...input, authoring: metadata } : input);
  }));
}

export const DEFAULT_SEMANTIC_COMPONENTS = /* @__PURE__ */ defineDefaultComponents();
export const DEFAULT_COMPONENT_NAMES: readonly string[] = Object.freeze(inputs.map((component) => component.name));
