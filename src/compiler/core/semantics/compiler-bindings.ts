import { projectionMap, validateChecklist, type AttrMap, type Entry } from './compiler-structure';
import {
  isKernelDate,
  kernelDefaultInitial,
  kernelDescribeConstraints,
  kernelMaxItems,
  kernelProjectionForFamily,
  kernelRule,
  kernelRules,
  kernelSameNumericBound,
  kernelValueBinding,
  type KernelBindingSchema,
  type NormalizedComponent,
} from '../../../contracts/component-kernel';
import { kernelValueRules } from '../../../local/configuration/kernel-value-rules';
import { lineIndexAt, type CompileState } from './compiler-services';
import type { LocalBinding, LocalValue, LocalValueKind } from '../../../local/types';
import {
  cloneValue,
  IDENTIFIER,
  MAX_LOCAL_NAME_LENGTH,
  numericConstraints,
  scanInterpolations,
  typeName,
  validateInitialValue,
  validateStaticInitial,
  type NumericConstraints,
} from './compiler-values';
import { RESERVED_NAMES } from '../../../local/evaluation/expression/compile';
import { usesDynamicOptions, usesGeneratedSelection } from '../../../local/evaluation/choice-values';
import { MAX_LOCAL_DIAGNOSTICS } from '../../../contracts/limits';
import type { LocalBindingFamily } from '../../../contracts/schema-core';
import { isMacroSymbol, MACRO_NODE_PREFIX } from '../../../local/evaluation/expression/internal-names';
import type { LocalDiagnosticDetails } from '../../../local/configuration/diagnostics';

const MAX_INITIAL_CONFLICT_DIAGNOSTICS = 4;
const MAX_CONFLICT_PEERS = 3;

/** Bind names that cannot be used because they are literals or plot variables. */
export const EXTRA_RESERVED = new Set(['x', 'y', 'true', 'false', 'null', 'pi', 'e']);

export interface GroupMember {
  entry: Entry;
  attrs: AttrMap;
}

export interface Group {
  key: string;
  binding: KernelBindingSchema;
  members: GroupMember[];
}

export function requireBindingAttribute(entry: Entry, binding: KernelBindingSchema, attrs: AttrMap, state: CompileState): void {
  if (!binding.required || Object.hasOwn(attrs, binding.bind)) return;
  state.report('local.attribute.required', { key: 'local.attribute.required', params: { component: entry.name, name: binding.bind } }, entry.node.range.start, entry.node.range.end);
}

/** Validate a public binding identifier; returns `raw` when valid. */
export function validateBindingKey(
  raw: string,
  nodeId: string,
  offset: number,
  state: CompileState,
): string | undefined {
  if (nodeId.startsWith(MACRO_NODE_PREFIX) && isMacroSymbol(raw)) return raw;
  if (raw.length > MAX_LOCAL_NAME_LENGTH) {
    state.report('local.budget.identifier', { key: 'local.budget.identifier', params: { limit: MAX_LOCAL_NAME_LENGTH } }, offset, undefined);
  } else if (!IDENTIFIER.test(raw)) {
    state.report('local.binding.name', { key: 'local.binding.name', params: { name: raw } }, offset, undefined);
  } else if (RESERVED_NAMES.has(raw) || EXTRA_RESERVED.has(raw)) {
    state.report('local.binding.reserved', { key: 'local.binding.reserved', params: { name: raw } }, offset, undefined);
  } else {
    return raw;
  }
  return undefined;
}

export function resolveBindings(state: CompileState): Record<string, LocalBinding> {
  const groups = new Map<string, Group>();
  for (const entry of state.entries) {
    const binding = kernelValueBinding(entry.kernel);
    if (!binding) continue;
    const attrs = state.attrs.get(entry.node.id) ?? {};
    if (binding.requiresAttributes?.some((attribute) => !Object.hasOwn(attrs, attribute))) continue;
    requireBindingAttribute(entry, binding, attrs, state);
    const rawBind = typeof attrs[binding.bind]?.value === 'string' ? String(attrs[binding.bind].value) : '';
    let key = rawBind || `@${entry.node.id}`;
    if (Object.hasOwn(attrs, binding.bind)) {
      key = validateBindingKey(rawBind, entry.node.id, attrs[binding.bind].offset ?? entry.node.range.start, state) ?? `@${entry.node.id}`;
    }
    const existing = groups.get(key);
    if (existing) existing.members.push({ entry, attrs });
    else groups.set(key, { key, binding, members: [{ entry, attrs }] });
  }

  const bindings: Record<string, LocalBinding> = {};
  for (const group of groups.values()) {
    const { family } = group.binding;
    const cacheKey = (state.semantic || state.graph) && family !== 'checklist'
      ? JSON.stringify([group.key, group.members.map(({ entry }) => [
          entry.name, entry.node.id, entry.node.attrs, bindingOptions(entry, state, entry.kernel, family),
        ])])
      : undefined;
    if (cacheKey && state.graph) {
      const binding = state.graph.run('binding:' + group.key, [cacheKey], state.report,
        report => resolveGroup(group, { ...state, report }));
      if (binding) bindings[group.key] = copyResolvedBinding(binding);
      continue;
    }
    const cached = cacheKey ? state.semantic?.binding<LocalBinding>(cacheKey) : undefined;
    const count = state.diagnostics.length;
    const binding = cached ? copyResolvedBinding(cached) : resolveGroup(group, state);
    if (!cached && binding && cacheKey && count < MAX_LOCAL_DIAGNOSTICS && state.diagnostics.length === count) {
      state.semantic!.rememberBinding(cacheKey, copyResolvedBinding(binding));
    }
    if (binding) bindings[group.key] = binding;
  }
  return bindings;
}

const copyResolvedBinding = (binding: LocalBinding): LocalBinding => ({
  ...binding,
  nodeIds: binding.nodeIds.slice(),
  initial: cloneValue(binding.initial),
  ...(binding.options ? { options: binding.options.slice() } : {}),
});

export function bindingKinds(bindings: Record<string, LocalBinding>): Record<string, LocalValueKind> {
  const kinds: Record<string, LocalValueKind> = {};
  for (const [key, binding] of Object.entries(bindings)) {
    if (!key.startsWith('@') || isMacroSymbol(key)) kinds[key] = binding.type;
  }
  return kinds;
}

function comparedAttribute(member: GroupMember, name: string): string | undefined {
  const info = member.attrs[name];
  if (!info) return undefined;
  return info.dynamic ? `{{ ${(info.expression ?? '').trim()} }}` : String(info.value ?? '');
}

function resolveGroup(group: Group, state: CompileState): LocalBinding | null {
  const first = group.members[0];
  const rest = group.members.slice(1);
  const { binding: schema, key } = group;
  const { family } = schema;
  const report = (member: GroupMember, code: string, details: LocalDiagnosticDetails) => {
    const { node } = member.entry;
    state.report(code, details, node.range.start, node.range.end, undefined, undefined, node.id);
  };

  for (const member of rest) {
    const memberBinding = kernelValueBinding(member.entry.kernel);
    if (!memberBinding || memberBinding.family !== family || memberBinding.kind !== schema.kind) {
      report(member, 'local.binding.type', { key: 'local.binding.type', params: { key, kind: typeName(schema.kind), first: first.entry.name, second: member.entry.name } });
    }
  }

  const exclusiveOwner = rest.length
    ? group.members.find((m) => kernelValueBinding(m.entry.kernel)?.exclusive === true)
    : undefined;
  if (exclusiveOwner) {
    for (const member of group.members) {
      if (member !== exclusiveOwner) {
        report(member, 'local.binding.exclusive', { key: 'local.binding.exclusive', params: { key, first: exclusiveOwner.entry.name, second: member.entry.name } });
      }
    }
  }

  const options = bindingOptions(first.entry, state, first.entry.kernel, family);
  const dynamicOptions = group.members.some((m) => usesDynamicOptions(m.entry.definition) && m.attrs.options !== undefined);
  const generatedSelection = family === 'selection' && group.members.some((m) => usesGeneratedSelection(m.entry.definition, m.attrs.rows));
  let constraints: NumericConstraints | undefined;
  if (schema.kind === 'number') {
    constraints = numericConstraints(first.entry, first.attrs);
    for (const member of rest) {
      const other = numericConstraints(member.entry, member.attrs);
      if (!kernelSameNumericBound(other, constraints, 'min') || !kernelSameNumericBound(other, constraints, 'max') || other.step !== constraints.step) {
        report(member, 'local.binding.constraint', {
          key: 'local.binding.constraint',
          params: { key, first: first.entry.name, second: member.entry.name, firstConstraints: kernelDescribeConstraints(constraints), secondConstraints: kernelDescribeConstraints(other) },
        });
      }
    }
  }

  if (rest.length && (family === 'choice' || (family === 'selection' && !generatedSelection))) {
    const optionsSource = (m: GroupMember): string | undefined => {
      if (!usesDynamicOptions(m.entry.definition)) return undefined;
      const raw = m.attrs.options?.raw;
      if (raw === undefined) return undefined;
      return (/^\s*\{\{([\s\S]*)\}\}\s*$/.exec(raw)?.[1] ?? raw).trim();
    };
    const expected = dynamicOptions ? optionsSource(first) : options.join('\u0000');
    for (const member of rest) {
      const actual = dynamicOptions ? optionsSource(member) : bindingOptions(member.entry, state, member.entry.kernel, family).join('\u0000');
      if (actual !== expected) report(member, 'local.binding.option', { key: 'local.binding.option', params: { key } });
    }
  }

  if (rest.length) {
    const compare = new Set(schema.compare);
    for (const rule of kernelRules(first.entry.kernel)) {
      if (rule.kind !== 'date-bounds') continue;
      if (rule.min) compare.add(rule.min);
      if (rule.max) compare.add(rule.max);
    }
    for (const name of compare) {
      const expected = comparedAttribute(first, name);
      for (const member of rest) {
        if (comparedAttribute(member, name) !== expected) {
          report(member, 'local.binding.constraint', { key: 'local.binding.constraint', params: { key, first: first.entry.name, second: member.entry.name, firstConstraints: `${name} bounds`, secondConstraints: `${name} bounds` } });
        }
      }
    }
  }

  const maxItems = schema.maxItems ? kernelMaxItems(first.entry.kernel, schema, first.attrs) : undefined;
  const explicit = group.members.filter((m) => Object.hasOwn(m.attrs, schema.initial));
  if (explicit.length > 1) {
    const lines = explicit.map((m) => lineAt(state, m.attrs[schema.initial].offset));
    for (let i = 0; i < Math.min(explicit.length, MAX_INITIAL_CONFLICT_DIAGNOSTICS); i += 1) {
      const peers: number[] = [];
      for (let step = 1; step < lines.length && peers.length < MAX_CONFLICT_PEERS; step += 1) {
        peers.push(lines[(i + step) % lines.length]);
      }
      const detail: LocalDiagnosticDetails = peers.length
        ? { key: 'local.initial.duplicate-peers', params: { key, count: explicit.length, lines: peers.join(', ') } }
        : { key: 'local.initial.duplicate', params: { key, count: explicit.length } };
      state.report('local.initial.duplicate', detail, explicit[i].attrs[schema.initial].offset, undefined, undefined, undefined, explicit[i].entry.node.id);
    }
  }

  let initial: LocalValue;
  if (family === 'multi-select') {
    initial = explicit.length ? multiSelectInitial(explicit[0], options, maxItems, state, schema, !dynamicOptions) : [];
  } else if (family === 'collection') {
    initial = explicit.length ? collectionInitial(explicit[0], state, schema) : [];
  } else if (explicit.length > 0) {
    initial = memberInitial(explicit[0], state, schema, generatedSelection ? [] : options);
  } else {
    initial = defaultInitial(first, state, schema, options, constraints);
  }
  if (family === 'checklist' && !Array.isArray(initial)) initial = [];
  validateInitialValue(group, first, initial, schema, generatedSelection ? [] : options, constraints, state);
  validateStaticInitial(group, initial, state);

  const binding: LocalBinding = {
    family: family as LocalBindingFamily,
    name: key,
    nodeIds: group.members.map((m) => m.entry.node.id),
    type: schema.kind,
    initial: cloneValue(initial),
    owner: first.entry.node.id,
  };
  if (constraints) {
    if (constraints.min !== undefined) binding.min = constraints.min;
    if (constraints.max !== undefined) binding.max = constraints.max;
    binding.step = constraints.step;
  }
  if (options.length && !generatedSelection) binding.options = [...options];
  if (family === 'multi-select' ? (maxItems !== undefined || !dynamicOptions) : maxItems !== undefined) {
    binding.maxItems = maxItems ?? options.length;
  }
  return binding;
}

export const lineAt = (state: CompileState, offset: number): number =>
  lineIndexAt(state.lineStarts, offset, state.source.length) + 1;

function bindingOptions(entry: Entry, state: CompileState, kernel: NormalizedComponent, family: string): string[] {
  const kind = kernelProjectionForFamily(family);
  if (!kind) return [];
  if (kind === 'checklist') return validateChecklist(entry, state, kernelRule(kernel, 'checklist-body')?.itemLimit).ids;
  if (kind === 'selection') return state.selections.get(entry.node.id) ?? [''];
  return projectionMap(state, kind).get(entry.node.id) ?? [...(kernelValueBinding(kernel)?.options ?? [])];
}

function collectionInitial(member: GroupMember, state: CompileState, binding: KernelBindingSchema): LocalValue {
  const info = member.attrs[binding.initial];
  if (!info) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(info.value ?? ''));
  } catch {
    state.report('local.initial.type', { key: 'local.initial.type.collection', params: { key: member.entry.node.id } }, info.offset, undefined);
    return [];
  }
  if (!Array.isArray(parsed)) {
    state.report('local.initial.type', { key: 'local.initial.type.collection', params: { key: member.entry.node.id } }, info.offset, undefined);
    return [];
  }
  const numeric = binding.kind === 'number-array';
  const valid = numeric
    ? parsed.every((v) => typeof v === 'number' && Number.isFinite(v))
    : parsed.every((v) => typeof v === 'string');
  if (!valid) {
    state.report('local.initial.type', { key: numeric ? 'local.initial.type.number-array' : 'local.initial.type.array', params: { key: member.entry.node.id } }, info.offset, undefined);
    return [];
  }
  return parsed as number[] | string[];
}

function multiSelectInitial(
  member: GroupMember,
  options: string[],
  maxSelected: number | undefined,
  state: CompileState,
  binding: KernelBindingSchema,
  knownOptions = true,
): string[] {
  const info = member.attrs[binding.initial];
  if (!info) return [];
  const chosen: string[] = [];
  for (const part of String(info.value ?? '').split(',').map((v) => v.trim()).filter(Boolean)) {
    if (knownOptions && !options.includes(part)) {
      state.report('local.initial.option', { key: 'local.initial.option.multi-select', params: { key: member.entry.node.id, value: part } }, info.offset, undefined);
      continue;
    }
    if (!chosen.includes(part)) chosen.push(part);
  }
  if (maxSelected !== undefined && chosen.length > maxSelected) {
    state.report('local.initial.range', { key: 'local.initial.multi-select', params: { max: maxSelected } }, info.offset, undefined);
  }
  return knownOptions ? options.filter((value) => chosen.includes(value)) : chosen;
}

function memberInitial(member: GroupMember, state: CompileState, binding: KernelBindingSchema, options: string[]): LocalValue {
  const info = member.attrs[binding.initial];
  const { entry } = member;
  const constraints = numericConstraints(entry, member.attrs);
  if (!info) return defaultInitial(member, state, binding, options, undefined);
  if (binding.kind === 'null') {
    if (info.raw.trim() !== 'null') state.report('local.initial.type', { key: 'local.initial.type', params: { name: entry.node.id } }, info.offset, undefined);
    return null;
  }
  if (entry.legacy) {
    const scanned = scanInterpolations(info.raw);
    if (scanned.segments.length || scanned.unterminated.length) {
      state.report('local.host.attribute', { key: 'local.host.attribute.static', params: { name: binding.initial } }, info.offset, info.offset + info.raw.length);
      const derived = kernelDefaultInitial(binding.initialRule, constraints, options);
      return 'value' in derived && derived.value !== undefined ? derived.value : '';
    }
  }
  if (binding.kind === 'number' || binding.kind === 'boolean') {
    if (info.value !== undefined && typeof info.value === binding.kind) return info.value;
    state.report('local.initial.type', { key: 'local.initial.type', params: { name: entry.node.id } }, info.offset, undefined);
    return binding.kind === 'number' ? 0 : false;
  }
  const value = String(info.value ?? '');
  if (kernelValueRules(entry.kernel).some((rule) => rule.kind === 'date') && !isKernelDate(value)) {
    state.report('local.initial.date', { key: 'local.initial.date', params: { value } }, info.offset, undefined);
  }
  if (options.length && !options.includes(value) && binding.family !== 'text' && binding.family !== 'date') {
    state.report('local.initial.option', { key: 'local.initial.value.option', params: { value, options: options.join(', ') } }, info.offset, undefined);
  }
  return value;
}

function defaultInitial(
  member: GroupMember,
  state: CompileState,
  binding: KernelBindingSchema,
  options: string[],
  constraints: NumericConstraints | undefined,
): LocalValue {
  const { entry } = member;
  if (binding.kind === 'null') return null;
  if (binding.family === 'checklist') {
    return [...validateChecklist(entry, state, kernelRule(entry.kernel, 'checklist-body')?.itemLimit).checked];
  }
  const local = constraints ?? numericConstraints(entry, member.attrs);
  const derived = kernelDefaultInitial(binding.initialRule, local, options);
  if ('value' in derived && derived.value !== undefined) return derived.value;
  if ('error' in derived && derived.error === 'no-step') {
    state.report('local.initial.range', { key: 'local.initial.no-step', params: { key: entry.node.id, min: local.min ?? '-∞', max: local.max ?? '∞' } }, entry.node.range.start, entry.node.range.end);
    return 0;
  }
  state.report('local.initial', { key: 'local.initial.cannot-derive', params: { name: entry.name, key: entry.node.id } }, entry.node.range.start, entry.node.range.end);
  return '';
}
