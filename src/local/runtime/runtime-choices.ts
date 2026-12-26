import { isTable, records } from '../evaluation/structured';
import { generatedRowKey, generatedRowLocals, normalizeDynamicSelection, optionValues } from '../evaluation/choice-values';
import type { LocalBinding, LocalChoiceConstraint, LocalValue } from '../types';
import type { LocalExpression } from '../evaluation/expression/compile';
import type { TransformStage } from '../evaluation/expression/transform-budget';

const sameKeys = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  Boolean(a && a.length === b.length && a.every((key, i) => key === b[i]));

/** Null means the source is unavailable. An empty list is a resolved domain. */
export function readChoiceDomain(
  constraint: LocalChoiceConstraint,
  environment: Record<string, LocalValue>,
  compile: (source: string) => LocalExpression | null,
  stage?: TransformStage,
): string[] | null {
  try {
    if (constraint.kind === 'options') {
      const expr = compile(constraint.source);
      return expr ? optionValues(expr.evaluate(environment, stage)) : null;
    }
    let common: readonly string[] | undefined = constraint.staticKeys[0];
    let valid = constraint.staticKeys.every(keys => sameKeys(common, keys));
    for (const source of constraint.sources) {
      const raw = compile(source.rows)?.evaluate(environment, stage);
      const rows = isTable(raw) ? records(raw) : raw;
      const keyExpr = compile(source.key);
      if (!rows || !keyExpr) return null;
      if (!Array.isArray(rows) || rows.length > source.maxRows) return [];
      const keys = new Set<string>();
      for (const [index, item] of rows.entries()) {
        const key = generatedRowKey(keyExpr.evaluate(
          generatedRowLocals(item, index, keyExpr.dependencies, name => environment[name]), stage,
        ));
        if (key === null || keys.has(key)) return [];
        keys.add(key);
      }
      const ordered = [...keys];
      if (common && !sameKeys(common, ordered)) valid = false;
      common ??= ordered;
    }
    return valid ? [...(common ?? [])] : [];
  } catch { return null; }
}

export function reconcileChoice(
  binding: LocalBinding,
  constraint: LocalChoiceConstraint,
  value: LocalValue,
  domain: readonly string[] | null,
  explicit: boolean,
): { ok: true; value: LocalValue } | { ok: false } {
  if (domain === null) {
    return explicit && value !== '' && (!Array.isArray(value) || value.length !== 0) ? { ok: false } : { ok: true, value };
  }
  if (!explicit && constraint.kind === 'options') {
    return { ok: true, value: normalizeDynamicSelection(domain, value, binding.type === 'array', binding.maxItems) ?? value };
  }
  if (binding.type === 'array') {
    const chosen = new Set<LocalValue>(Array.isArray(value) ? value : []);
    const ordered = domain.filter(item => chosen.has(item));
    return explicit && ordered.length !== chosen.size
      ? { ok: false }
      : { ok: true, value: ordered.slice(0, binding.maxItems ?? ordered.length) };
  }
  const fallback = constraint.kind === 'rows' ? '' : domain[0] ?? '';
  if (typeof value === 'string' && (value === fallback || domain.includes(value))) return { ok: true, value };
  return explicit ? { ok: false } : { ok: true, value: fallback };
}
