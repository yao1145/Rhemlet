import type {
  KernelBindingSchema,
  KernelChildRule,
  KernelComponentSchema,
  KernelInitialRule,
  KernelLegacySlot,
  KernelPropSchema,
} from './component-kernel';

/** Theme-free component schema vocabulary owned by the language kernel. */
export type LocalComponentForm = 'leaf' | 'inline' | 'container';
export type LocalChildRule = KernelChildRule;
export type LocalPropKind = 'string' | 'number' | 'boolean' | 'enum' | 'table';
export type LocalPropSchema = KernelPropSchema;
export type LocalBindingFamily =
  | 'text' | 'number' | 'boolean' | 'choice' | 'date' | 'timer' | 'checklist'
  | 'tabs' | 'diagram' | 'multi-select' | 'selection' | 'steps' | 'collection';
export type LocalBindingSchema = KernelBindingSchema;
export type LocalBindingSlotSchema = KernelLegacySlot;
export type LocalInitialRule = KernelInitialRule;
export type LocalComponentSchema = KernelComponentSchema;

const exprDecl = (name: string): LocalComponentSchema => Object.freeze({
  name,
  form: 'leaf' as const,
  childRule: 'none',
  label: 'none' as const,
  props: {
    name: { kind: 'string' as const, static: true, required: true },
    value: { kind: 'string' as const, required: true },
  },
  structure: { rule: 'none' as const, label: 'none' as const },
  rules: [{ kind: 'require-full-interpolation' as const, attributes: ['value'] }],
});

export const LOCAL_KERNEL_DECLARATIONS: readonly LocalComponentSchema[] = Object.freeze([
  exprDecl('computed'),
  exprDecl('const'),
  Object.freeze({
    name: 'external',
    form: 'leaf' as const,
    childRule: 'none',
    label: 'none' as const,
    props: {
      name: { kind: 'string' as const, static: true, required: true },
      type: { kind: 'enum' as const, static: true, required: true, values: ['string', 'number', 'boolean', 'string-array', 'number-array'] },
    },
    structure: { rule: 'none' as const, label: 'none' as const },
  }),
  {
    name: 'dataset',
    form: 'container',
    childRule: 'table',
    label: 'none',
    props: {
      name: { kind: 'string', static: true, required: true },
      key: { kind: 'string', static: true, required: true },
      types: { kind: 'string', static: true },
    },
    structure: { rule: 'table', label: 'none' },
    rules: [{ kind: 'single-table' }],
  } satisfies LocalComponentSchema,
]);

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = saved;
    }
  }
  return prev[b.length];
}

/** Closest candidate within an edit distance of two, or `undefined`. */
export function closestName(name: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  return bestDistance <= 2 ? best : undefined;
}
