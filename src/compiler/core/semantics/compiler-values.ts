import type { LocalNode, LocalValue, LocalValueKind } from '../../../local/types';
import type { AttrMap, Entry } from './compiler-structure';
import type { CompileState } from './compiler-services';
import {
  isKernelDate,
  kernelMaxItems,
  kernelNumericConstraints,
  kernelOnStep,
  kernelValueBinding,
  type KernelBindingSchema,
  type KernelNumericConstraints,
} from '../../../contracts/component-kernel';
import { kernelValueRules } from '../../../local/configuration/kernel-value-rules';
import { closestName } from '../../../contracts/schema-core';
import type { Group, GroupMember } from './compiler-bindings';
import { countLocalCodePoints } from '../../../local/source/source-context';
import { isLocalEmail, MAX_LOCAL_EMAIL_LENGTH } from '../../../contracts/limits';
import { localValueBudgetIssue } from '../../../local/evaluation/expression/compile';

export { plainText } from '../../../local/source/source-context';
export { parseNumberLiteral as parseNumberText } from '../../../contracts/number-literal';

export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_LOCAL_NAME_LENGTH = 128;

export function meaningful(nodes: LocalNode[] | undefined): LocalNode[] {
  return (nodes ?? []).filter((node) => !(
    node.type === 'comment'
    || (node.type === 'text' && !(node.value ?? '').trim())
    || (node.type === 'paragraph' && !node.children?.length && !(node.value ?? '').trim())
  ));
}

export const hasComponent = (node: LocalNode): boolean =>
  node.type === 'component' || (node.children ?? []).some(hasComponent);

export const hasInterpolation = (node: LocalNode): boolean =>
  node.type === 'interpolation' || (node.children ?? []).some(hasInterpolation);

function staticAttr<T extends 'number' | 'string'>(
  entry: Entry,
  attrs: AttrMap,
  name: string | undefined,
  kind: T,
): (T extends 'number' ? number : string) | undefined {
  if (name === undefined) return undefined;
  const info = attrs[name];
  const value = info ? (info.dynamic ? undefined : info.value) : entry.kernel.props[name]?.default;
  return typeof value === kind ? (value as T extends 'number' ? number : string) : undefined;
}

export const numberValue = (entry: Entry, attrs: AttrMap, name: string | undefined): number | undefined =>
  staticAttr(entry, attrs, name, 'number');

export const staticAttributeString = (entry: Entry, attrs: AttrMap, name: string | undefined): string | undefined =>
  staticAttr(entry, attrs, name, 'string');

export const typeName = (kind: LocalValueKind): string =>
  kind.startsWith('table:') ? 'table' : kind.startsWith('record:') ? 'record' : kind;

export function singleFullInterpolation(value: string): boolean {
  if (!fullInterpolation(value)) return false;
  const scanned = scanInterpolations(value);
  return scanned.segments.length === 1 && scanned.unterminated.length === 0;
}

interface ScanSegment {
  expression: string;
  start: number;
  end: number;
}

/** Locate `{{ ... }}` segments inside a decoded attribute value. */
export function scanInterpolations(value: string): { segments: ScanSegment[]; unterminated: number[] } {
  const segments: ScanSegment[] = [];
  const unterminated: number[] = [];
  const first = value.indexOf('{{');
  if (first === -1) return { segments, unterminated };
  for (let i = Math.max(0, first - 1); i < value.length; ) {
    if (value[i] === '\\' && value.startsWith('{{', i + 1)) {
      i += 3;
      continue;
    }
    if (!value.startsWith('{{', i)) {
      i++;
      continue;
    }
    let quote = '';
    let end = i + 2;
    for (; end < value.length - 1; end++) {
      const ch = value[end];
      if (quote) {
        if (ch === '\\') end++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '}' && value[end + 1] === '}') break;
    }
    if (end >= value.length - 1) {
      unterminated.push(i);
      break;
    }
    const raw = value.slice(i + 2, end);
    segments.push({ expression: raw.trim(), start: i + 2 + raw.length - raw.trimStart().length, end });
    i = end + 2;
  }
  return { segments, unterminated };
}

export function fullInterpolation(value: string): { expression: string; start: number } | null {
  const match = /^\s*\{\{([\s\S]*)\}\}\s*$/.exec(value);
  if (!match) return null;
  const raw = match[1];
  return { expression: raw.trim(), start: value.indexOf('{{') + 2 + raw.length - raw.trimStart().length };
}

export const suggestName = (name: string, candidates: string[]): string | undefined =>
  name.length > MAX_LOCAL_NAME_LENGTH ? undefined : closestName(name, candidates);

export function expressionEnv(
  state: CompileState,
  shadow?: Record<string, LocalValueKind>,
): Record<string, LocalValueKind> {
  const kinds = state.symbolKinds ?? { ...state.bindingKinds, ...state.externalKinds, ...state.computationKinds };
  return state.graph ? state.graph.watch('kind', kinds, shadow) : shadow ? { ...kinds, ...shadow } : kinds;
}

export const cloneValue = (value: LocalValue): LocalValue =>
  Array.isArray(value) ? value.slice() : value;

export type NumericConstraints = KernelNumericConstraints;

export function numericConstraints(entry: Entry, attrs: AttrMap): NumericConstraints {
  const binding = kernelValueBinding(entry.kernel);
  return binding ? kernelNumericConstraints(entry.kernel, binding, attrs) : { step: 1 };
}

/** Validate string value rules for a shared binding's static initial value. */
export function validateStaticInitial(group: Group, initial: LocalValue, state: CompileState, initialOffset?: number): void {
  if (typeof initial !== 'string' || initial === '') return;
  const first = group.members[0];
  const offset = initialOffset ?? first.attrs[kernelValueBinding(first.entry.kernel)?.initial ?? 'initial']?.offset ?? first.entry.node.range.start;
  const length = countLocalCodePoints(initial);
  const report = (code: string, key: string, params: Record<string, string | number>) =>
    state.report(code, { key, params }, offset, undefined);
  for (const { entry, attrs } of group.members) {
    for (const rule of kernelValueRules(entry.kernel)) {
      if (rule.kind === 'length') {
        const min = numberValue(entry, attrs, rule.min) ?? 0;
        const max = numberValue(entry, attrs, rule.max);
        if (min > 0 && length < min) report('local.initial.length', 'local.initial.length.min', { key: group.key, length, min, name: entry.name });
        if (max !== undefined && length > max) report('local.initial.length', 'local.initial.length.max', { key: group.key, length, max, name: entry.name });
      } else if (rule.kind === 'email') {
        if ((staticAttributeString(entry, attrs, rule.type) ?? 'text') === rule.value && (initial.length > MAX_LOCAL_EMAIL_LENGTH || !isLocalEmail(initial))) {
          report('local.initial.email', 'local.initial.email', { key: group.key });
        }
      } else if (rule.kind === 'date' && isKernelDate(initial)) {
        const min = staticAttributeString(entry, attrs, rule.min);
        const max = staticAttributeString(entry, attrs, rule.max);
        if (min && isKernelDate(min) && initial < min) report('local.initial.range', 'local.initial.date.min', { key: group.key, value: initial, min });
        if (max && isKernelDate(max) && initial > max) report('local.initial.range', 'local.initial.date.max', { key: group.key, value: initial, max });
      }
    }
  }
}

const SELECTION_FAMILIES = new Set(['choice', 'tabs', 'steps', 'diagram', 'selection']);

export function validateInitialValue(
  group: Group,
  first: GroupMember,
  value: LocalValue,
  binding: KernelBindingSchema,
  options: string[],
  constraints: NumericConstraints | undefined,
  state: CompileState,
): void {
  const key = group.key;
  const offset = first.attrs[binding.initial]?.offset ?? first.entry.node.range.start;
  const report = (code: string, msgKey: string, params: Record<string, string | number>, at = offset) =>
    state.report(code, { key: msgKey, params }, at, undefined);
  if (binding.kind === 'array' || binding.kind === 'number-array') {
    if (!Array.isArray(value)) return report('local.initial.type', 'local.initial.type.array', { key });
    const budget = localValueBudgetIssue(value);
    if (budget) return report('local.budget.array', budget.key, { ...budget.params, key });
    if (binding.kind === 'number-array') {
      if (!value.every((v) => typeof v === 'number' && Number.isFinite(v))) return report('local.initial.type', 'local.initial.type.number-array', { key });
    } else {
      if (!value.every((v) => typeof v === 'string')) return report('local.initial.type', 'local.initial.type.array', { key });
      if (options.length) {
        const optionList = options.join(', ');
        for (const item of value as string[]) {
          if (!options.includes(item)) report('local.initial.option', 'local.initial.value.option', { value: item, options: optionList });
        }
      }
    }
    const maxItems = kernelMaxItems(first.entry.kernel, binding, first.attrs);
    if (maxItems !== undefined && value.length > maxItems) report('local.initial.range', 'local.initial.value.max-items', { key, max: maxItems });
    return;
  }
  if (binding.kind === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return report('local.initial.type', 'local.initial.type.number', { key }, first.entry.node.range.start);
    const local = constraints ?? numericConstraints(first.entry, first.attrs);
    if (local.min !== undefined && value < local.min) report('local.initial.range', 'local.initial.range.min', { value, key, min: local.min });
    if (local.max !== undefined && value > local.max) report('local.initial.range', 'local.initial.range.max', { value, key, max: local.max });
    const base = local.min ?? 0;
    if (local.dynamicMin === undefined && value >= (local.min ?? -Infinity) && value <= (local.max ?? Infinity) && !kernelOnStep(value, base, local.step)) {
      report('local.initial.step', 'local.initial.range.step', { value, key, step: local.step, base });
    }
    return;
  }
  if (binding.kind === 'boolean' && typeof value !== 'boolean') {
    report('local.initial.type', 'local.initial.type.boolean', { key }, first.entry.node.range.start);
  }
  if (SELECTION_FAMILIES.has(binding.family) && options.length && !options.includes(String(value))) {
    report('local.initial.option', 'local.initial.value.options', { value: String(value), key, options: options.join(', ') });
  }
}
