import { MAX_LOCAL_DIAGNOSTIC_LENGTH } from '../../contracts/limits';
import { localCodeUnitPrefix } from '../source/source-context';
import type { Diagnostic, LocalValidation, SourceRange } from '../types';

export const LOCAL_VALIDATION_FAILED_CODE = 'local.validation.failed';
export const LOCAL_VALIDATION_EXPRESSION_CODE = 'local.validation.expression';
export const LOCAL_VALIDATION_FALLBACK_MESSAGE = 'Validation failed.';

export const validationRangeKey = (range: SourceRange): string => `${range.start}:${range.end}`;

/** Null marks a range shared by several rules and unusable for legacy diagnostics. */
export function validationRuleIndicesByRange(rules: readonly LocalValidation[]): ReadonlyMap<string, number | null> {
  const indices = new Map<string, number | null>();
  for (const [index, rule] of rules.entries()) {
    const key = validationRangeKey(rule.range);
    indices.set(key, indices.has(key) ? null : index);
  }
  return indices;
}

export const validationDiagnosticNodeId = (diagnostic: Pick<Diagnostic, 'details'>): string | undefined =>
  typeof diagnostic.details?.validationNodeId === 'string' ? diagnostic.details.validationNodeId : undefined;

export const boundLocalDiagnosticMessage = (message: string): string =>
  message.length > MAX_LOCAL_DIAGNOSTIC_LENGTH
    ? `${localCodeUnitPrefix(message, MAX_LOCAL_DIAGNOSTIC_LENGTH - 1)}…`
    : message;

export const parseValidationFields = (raw: string): string[] => {
  const trimmed = raw.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
};

export function localLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

export function isLocalValidation(rule: unknown): rule is LocalValidation {
  const candidate = rule as Partial<LocalValidation> | null | undefined;
  const range = candidate?.range;
  return Boolean(
    candidate && typeof candidate === 'object'
    && typeof candidate.expression === 'string'
    && typeof candidate.message === 'string'
    && Array.isArray(candidate.fields)
    && range && Number.isFinite(range.start) && Number.isFinite(range.end),
  );
}

/** Build a runtime diagnostic with the authored location and compiled identity. */
export function validationDiagnostic(
  source: string,
  lineStarts: readonly number[],
  { range, nodeId }: Pick<LocalValidation, 'range' | 'nodeId'>,
  code: string,
  message: string,
): Diagnostic {
  const length = source.length;
  const start = Math.max(0, Math.min(length, Math.trunc(range.start)));
  const end = Math.max(start + 1, Math.min(length, Math.trunc(range.end)));
  let low = 0;
  let high = Math.max(0, lineStarts.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (lineStarts[mid] <= start) low = mid;
    else high = mid - 1;
  }
  return {
    code,
    message,
    severity: 'error',
    range: { start, end },
    line: low + 1,
    column: start - lineStarts[low] + 1,
    ...(typeof nodeId === 'string' ? { details: { validationNodeId: nodeId } } : {}),
  };
}
