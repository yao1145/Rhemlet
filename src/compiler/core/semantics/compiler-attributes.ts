import type { CompileState } from './compiler-services';
import type { AttrMap, AttrState, Entry } from './compiler-structure';
import { MAX_LOCAL_DIAGNOSTICS, MAX_LOCAL_STRING_LENGTH } from '../../../contracts/limits';
import { closestName } from '../../../contracts/schema-core';
import {
  cloneValue,
  fullInterpolation,
  MAX_LOCAL_NAME_LENGTH,
  parseNumberText,
  scanInterpolations,
  singleFullInterpolation,
} from './compiler-values';
import { isLocalColor } from '../../../contracts/color-values';
import { parsePositiveNumberLiteral } from '../../../contracts/number-literal';
import { LOCAL_TEXT_COMPONENT_ID } from '../../../contracts/font-aliases';
import {
  kernelAttributeIssues,
  kernelSlotBindings,
  kernelStructure,
  kernelValueBinding,
  type KernelPropSchema,
} from '../../../contracts/component-kernel';
import { MACRO_NODE_PREFIX } from '../../../local/evaluation/expression/internal-names';

/** Slice only the opening tag so attribute lookup never rescans component content. */
export function openingTag(source: string, start: number, end: number): string {
  let quote = '';
  let index = start;
  for (; index < end; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') {
      index += 1;
      break;
    }
  }
  return source.slice(start, index);
}

const requiredProperties = new WeakMap<Entry['kernel']['props'], readonly string[]>();
const bindingProperties = new WeakMap<Entry['kernel'], { bind: Set<string>; initial: Set<string> } | undefined>();
const whitespace = /\s/;
const isSpace = (ch: string | undefined) => ch !== undefined && whitespace.test(ch);
const propValues = (prop: KernelPropSchema): readonly string[] => prop.values ?? prop.enum ?? [];

function attributeOffset(start: number, text: string, name: string): number {
  if (!name.length || name.length > MAX_LOCAL_NAME_LENGTH) return start;
  for (let offset = text.indexOf(name); offset !== -1; offset = text.indexOf(name, offset + 1)) {
    const before = text[offset - 1];
    const after = text[offset + name.length];
    if ((offset === 0 || before === '"' || before === "'" || before === '/' || isSpace(before))
      && (after === '=' || after === '/' || after === '>' || isSpace(after))) return start + offset;
  }
  return start;
}

export function validateAttributes(entry: Entry, state: CompileState): AttrMap {
  const { start, end } = entry.node.range;
  if (!state.semantic && (!entry.node.attrs || !Object.keys(entry.node.attrs).length)) {
    return validateAttributesUncached(entry, state, '');
  }
  const tag = openingTag(state.source, start, end);
  if (!state.semantic || entry.node.id.startsWith(MACRO_NODE_PREFIX)) return validateAttributesUncached(entry, state, tag);
  const fonts = entry.definition?.id === LOCAL_TEXT_COMPONENT_ID ? entry.kernel.props.font?.values?.join(',') ?? '' : '';
  const key = `${entry.name}\0${fonts}\0${tag}`;
  const cached = state.semantic.attributes<AttrMap>(key);
  if (cached) {
    const delta = start - cached.origin;
    if (delta === 0) return cached.value;
    return Object.fromEntries(Object.entries(cached.value).map(([name, info]) => [name, {
      ...info,
      offset: info.offset + delta,
      ...(info.expressionOffset === undefined ? {} : { expressionOffset: info.expressionOffset + delta }),
      ...(Array.isArray(info.value) ? { value: cloneValue(info.value) } : {}),
    }]));
  }
  const count = state.diagnostics.length;
  const value = validateAttributesUncached(entry, state, tag);
  if (count < MAX_LOCAL_DIAGNOSTICS && state.diagnostics.length === count) {
    state.semantic.rememberAttributes(key, start, value);
  }
  return value;
}

function validateAttributesUncached(entry: Entry, state: CompileState, tag: string): AttrMap {
  const attrs: AttrMap = {};
  const rawAttrs = entry.node.attrs ?? {};
  const { props } = entry.kernel;
  const { legacy } = entry;
  let bindingAttrs = legacy ? bindingProperties.get(entry.kernel) : undefined;
  if (legacy && !bindingProperties.has(entry.kernel)) {
    bindingAttrs = legacyBindingAttributes(entry);
    bindingProperties.set(entry.kernel, bindingAttrs);
  }
  const isOwnedByBinding = (name: string) => bindingAttrs?.bind.has(name) || bindingAttrs?.initial.has(name);

  for (const name in rawAttrs) {
    if (!Object.hasOwn(rawAttrs, name)) continue;
    const raw = rawAttrs[name];
    const offset = attributeOffset(entry.node.range.start, tag, name);
    const end = offset + name.length;
    if (legacy && raw.length > MAX_LOCAL_STRING_LENGTH) {
      state.report('local.budget.attribute', { key: 'local.budget.attribute', params: { name, component: entry.name, limit: MAX_LOCAL_STRING_LENGTH } }, offset, end);
      continue;
    }
    if (isOwnedByBinding(name)) {
      attrs[name] = bindingAttributeInfo(entry, name, raw, offset);
      continue;
    }
    const prop = props[name];
    if (!prop) {
      const suggestion = legacy ? undefined : closestName(name, Object.keys(props));
      state.report(
        legacy ? 'local.host.attribute' : 'local.attribute.unknown',
        {
          key: legacy ? 'local.host.attribute.unknown' : suggestion ? 'local.attribute.unknown.suggestion' : 'local.attribute.unknown',
          params: suggestion ? { component: entry.name, name, suggestion } : { component: entry.name, name },
        },
        offset,
        end,
      );
      continue;
    }
    const info: AttrState = { raw, offset, dynamic: false };
    if (prop.kind === 'string' && raw.length > MAX_LOCAL_STRING_LENGTH) {
      state.report('local.budget.attribute', { key: 'local.budget.attribute', params: { name, component: entry.name, limit: MAX_LOCAL_STRING_LENGTH } }, offset, end);
      info.raw = raw.slice(0, MAX_LOCAL_STRING_LENGTH);
    }
    if (entry.node.macroLiteralAttrs?.includes(name)) {
      if (prop.pattern !== undefined) validateStringPattern(name, prop.pattern, info, state, legacy);
      if (prop.kind === 'enum' && !propValues(prop).includes(info.raw)) validatePropValue(name, prop, info, state, legacy);
      else info.value = info.raw;
    } else if (entry.node.literalAttributes && prop.kind === 'string' && raw.includes('{{')) {
      info.value = info.raw;
    } else {
      validatePropValue(name, prop, info, state, legacy);
    }
    if (prop.color) {
      const scanned = scanInterpolations(info.raw);
      if (!scanned.segments.length && !scanned.unterminated.length && !isLocalColor(info.raw)) {
        state.report('local.attribute.color', { key: 'local.attribute.color', params: { name, component: entry.name, value: info.raw } }, offset, end);
      }
    }
    attrs[name] = info;
  }

  let required = requiredProperties.get(props);
  if (!required) {
    required = Object.entries(props).filter(([, prop]) => prop.required && prop.default === undefined).map(([name]) => name);
    requiredProperties.set(props, required);
  }
  const { start, end } = entry.node.range;
  for (const name of required) {
    if (isOwnedByBinding(name) || Object.hasOwn(attrs, name)) continue;
    const key = legacy ? 'local.host.attribute.required' : 'local.attribute.required';
    state.report(legacy ? 'local.host.attribute' : key, { key, params: { component: entry.name, name } }, start, end);
  }
  if (kernelStructure(entry.kernel).label === 'required') {
    if (!Object.hasOwn(attrs, 'label')) {
      state.report('local.label.required', { key: 'local.label.required.missing', params: { name: entry.name } }, start, end);
    } else if (!String(attrs.label.raw).trim()) {
      state.report('local.label.required', { key: 'local.label.required.empty', params: { name: entry.name } }, attrs.label.offset, undefined);
    }
  }
  return attrs;
}

function legacyBindingAttributes(entry: Entry): { bind: Set<string>; initial: Set<string> } | undefined {
  const bind = new Set<string>();
  const initial = new Set<string>();
  const scalar = kernelValueBinding(entry.kernel);
  for (const item of [...(scalar ? [scalar] : []), ...kernelSlotBindings(entry.kernel)]) {
    bind.add(item.bind);
    initial.add(item.initial);
  }
  return bind.size || initial.size ? { bind, initial } : undefined;
}

function bindingAttributeInfo(entry: Entry, name: string, raw: string, offset: number): AttrState {
  const scalar = kernelValueBinding(entry.kernel);
  const binding = (scalar?.bind === name ? scalar : undefined)
    ?? kernelSlotBindings(entry.kernel).find((slot) => slot.bind === name || slot.initial === name)
    ?? (scalar?.initial === name ? scalar : undefined);
  const info: AttrState = { raw, offset, dynamic: false };
  if (!binding || binding.bind === name) info.value = raw;
  else if (binding.kind === 'number') {
    const value = parseNumberText(raw);
    if (value !== null) info.value = value;
  } else if (binding.kind === 'boolean') {
    if (raw === 'true' || raw === 'false') info.value = raw === 'true';
  } else info.value = raw;
  return info;
}

function validateStringPattern(name: string, pattern: string, info: AttrState, state: CompileState, legacy: boolean): void {
  let accepted = true;
  try {
    accepted = new RegExp(pattern).test(info.raw);
  } catch {
    // Invalid patterns are rejected during options validation.
  }
  if (accepted) return;
  state.report(
    legacy ? 'local.host.attribute' : 'local.attribute.type',
    { key: legacy ? 'local.host.attribute.pattern' : 'local.attribute.type.pattern', params: { name, pattern } },
    info.offset,
    info.offset + info.raw.length,
  );
}

function tryDynamic(name: string, info: AttrState, state: CompileState): boolean {
  const full = info.raw.includes('{{') ? fullInterpolation(info.raw) : null;
  if (!full) return false;
  info.dynamic = true;
  info.expression = full.expression;
  info.expressionOffset = info.offset + full.start;
  if (!full.expression) {
    state.report('local.expression.empty', { key: 'local.expression.empty.attribute', params: { name } }, info.expressionOffset, undefined);
  }
  return true;
}

function validatePropValue(name: string, prop: KernelPropSchema, info: AttrState, state: CompileState, legacy: boolean): void {
  const { offset, raw } = info;
  const end = offset + raw.length;
  const report = (code: string, key: string, params: Record<string, string | number>, rangeEnd?: number) =>
    state.report(legacy ? 'local.host.attribute' : code, { key, params }, offset, rangeEnd);

  if (prop.kind === 'string') {
    if (!raw.includes('{{')) {
      if (prop.pattern !== undefined) validateStringPattern(name, prop.pattern, info, state, legacy);
      info.value = raw;
      return;
    }
    if (prop.dynamic && tryDynamic(name, info, state)) return;
    const scanned = scanInterpolations(raw);
    const interpolated = scanned.segments.length > 0 || scanned.unterminated.length > 0;
    if (prop.static) {
      if (interpolated) {
        const key = legacy ? 'local.host.attribute.static' : 'local.attribute.static';
        state.report(legacy ? 'local.host.attribute' : key, `Attribute ${name} is static and cannot contain interpolations.`, offset, end, { key, params: { name } });
      } else if (prop.pattern !== undefined) {
        validateStringPattern(name, prop.pattern, info, state, legacy);
      }
    } else if (prop.dynamic === false && interpolated) {
      state.report(legacy ? 'local.host.attribute' : 'local.attribute.interpolation', `Attribute ${name} does not accept interpolations.`, offset, end, { key: 'local.attribute.interpolation.dynamic', params: { name } });
      return;
    } else if (prop.pattern !== undefined) {
      if (interpolated && !singleFullInterpolation(raw)) {
        state.report(
          legacy ? 'local.host.attribute' : 'local.attribute.interpolation',
          `Attribute ${name} must be a literal matching ${prop.pattern} or one full interpolation.`,
          offset, end,
          { key: legacy ? 'local.host.attribute.interpolation' : 'local.attribute.interpolation.pattern', params: { name, pattern: prop.pattern } },
        );
      } else if (!interpolated) {
        validateStringPattern(name, prop.pattern, info, state, legacy);
      }
    }
    info.value = raw;
    return;
  }

  if (prop.kind === 'table') {
    if (singleFullInterpolation(raw) && tryDynamic(name, info, state)) return;
    return report(
      'local.attribute.type',
      legacy ? 'local.host.attribute.type' : 'local.attribute.type.table',
      legacy ? { name, value: raw, kind: 'table' } : { name },
      end,
    );
  }

  const dynamicAllowed = prop.static !== true && prop.dynamic !== false && (prop.dynamic === true || legacy);
  if (dynamicAllowed && tryDynamic(name, info, state)) return;

  if (prop.kind === 'number') {
    const value = parseNumberText(raw);
    if (value === null) {
      return report(
        'local.attribute.type',
        legacy ? 'local.host.attribute.type' : prop.dynamic ? 'local.attribute.type.number-interpolation' : 'local.attribute.type.number',
        legacy ? { name, value: raw, kind: 'number' } : { name, value: raw },
        end,
      );
    }
    if (prop.integer && !Number.isInteger(value)) report('local.attribute.type', 'local.attribute.type.integer', { name }, legacy ? end : undefined);
    if (prop.positive && !(value > 0)) state.report('local.attribute.type', { key: 'local.attribute.type.positive', params: { name } }, offset, undefined);
    if (prop.min !== undefined && value < prop.min) report('local.attribute.range', 'local.attribute.range.min', { name, min: prop.min }, legacy ? end : undefined);
    if (prop.max !== undefined && value > prop.max) report('local.attribute.range', 'local.attribute.range.max', { name, max: prop.max }, legacy ? end : undefined);
    info.value = value;
    return;
  }

  if (prop.kind === 'boolean') {
    if (raw === 'true' || raw === 'false') {
      info.value = raw === 'true';
      return;
    }
    return report(
      'local.attribute.type',
      legacy ? 'local.host.attribute.type' : prop.dynamic ? 'local.attribute.type.boolean-interpolation' : 'local.attribute.type.boolean',
      legacy ? { name, value: raw, kind: 'boolean' } : { name },
      end,
    );
  }

  const values = propValues(prop);
  if (!values.includes(raw) && !(prop.allowPositiveNumber && parsePositiveNumberLiteral(raw) !== undefined)) {
    return report(
      'local.attribute.type',
      legacy ? 'local.host.attribute.enum' : prop.allowPositiveNumber ? 'attribute.enumOrPositiveNumber' : 'local.attribute.type.enum',
      { name, values: values.join(' / '), value: raw },
      end,
    );
  }
  info.value = raw;
}

/** A binding step referenced by a prop must be static and positive. */
export function validateBindingConstraintAttributes(entry: Entry, state: CompileState): void {
  if (!entry.legacy) return;
  const binding = kernelValueBinding(entry.kernel);
  const step = binding?.kind === 'number' ? binding.constraints?.step : undefined;
  if (!step || !('prop' in step)) return;
  const attrs = state.attrs.get(entry.node.id) ?? {};
  const propName = step.prop;
  const info = attrs[propName];
  const { start, end } = entry.node.range;
  const offset = info?.offset ?? attributeOffset(start, openingTag(state.source, start, end), propName);
  if (!info) {
    const fallback = entry.kernel.props[propName]?.default;
    if (typeof fallback !== 'number') {
      state.report('local.host.attribute', { key: 'local.host.attribute.type', params: { name: propName, value: 'missing', kind: 'number' } }, start, end);
    } else if (!(fallback > 0)) {
      state.report('local.host.attribute', { key: 'local.attribute.type.positive', params: { name: propName } }, start, end);
    }
    return;
  }
  if (info.dynamic) {
    state.report('local.host.attribute', { key: 'local.host.attribute.static', params: { name: propName } }, offset, offset + info.raw.length);
  } else if (typeof info.value === 'number' && !(info.value > 0)) {
    state.report('local.host.attribute', { key: 'local.attribute.type.positive', params: { name: propName } }, offset, offset + info.raw.length);
  }
}

export function validateAttributeRelations(entry: Entry, state: CompileState): void {
  const attrs = state.attrs.get(entry.node.id) ?? {};
  for (const issue of kernelAttributeIssues(entry.kernel, attrs, entry.node.range)) {
    state.report(
      issue.code,
      issue.message,
      issue.start,
      issue.end,
      { key: issue.key, ...(issue.params ? { params: issue.params } : {}) },
    );
  }
}
