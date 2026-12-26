import { MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_STRING_LENGTH, MAX_LOCAL_VALUE_CHARACTERS } from '../../../contracts/limits';
import { diagnosticEnglish, localDiagnosticDetails, type LocalDiagnosticDetails } from '../../configuration/diagnostics';
import type { LocalValue } from '../../types';

export class LocalExpressionError extends Error {
  readonly offset: number;
  readonly code: string;
  constructor(code: string, message: string, offset = 0) {
    super(message);
    this.name = 'LocalExpressionError';
    this.code = code;
    this.offset = offset;
  }
}

export {
  BUILTIN_SET, CONSTANTS, FORBIDDEN_NAMES, RESERVED_NAMES, VALID_KINDS, isDatasetFunction,
  type BuiltinName, type DatasetFunctionName,
} from '../../../contracts/expression-vocabulary';

export const MAX_EXPRESSION_LENGTH = 4000;
export const MAX_AST_NODES = 2000;
export const MAX_PARSE_DEPTH = 100;
export const MAX_AST_DEPTH = 200;
export const MAX_EVAL_STEPS = 10000;
export const MAX_EVAL_DEPTH = 250;
export const MAX_TRANSFORM_DEPTH = 3;
export const MAX_TRANSFORM_ITERATIONS = 50_000;
export const MAX_TRANSFORM_WORK = 1_000_000;
export const MAX_TRANSFORM_STAGE_WORK = 5_000_000;
export const MAX_STRING_LENGTH = MAX_LOCAL_STRING_LENGTH;

interface ArrayValueProblem extends LocalDiagnosticDetails {
  code: 'expression-budget' | 'expression-value';
  message: string;
}

const budgetProblem = (key: string, limit: number, message: string): ArrayValueProblem => ({
  code: 'expression-budget',
  ...localDiagnosticDetails(key, { limit }),
  message,
});

/** Validate the shared homogeneous array shape and budgets. */
export function arrayValueProblem(value: readonly unknown[]): ArrayValueProblem | null {
  if (value.length > MAX_LOCAL_ARRAY_LENGTH) {
    return budgetProblem('local.budget.value.array', MAX_LOCAL_ARRAY_LENGTH, `Array exceeds the ${MAX_LOCAL_ARRAY_LENGTH}-item limit.`);
  }
  let kind: 'string' | 'number' | null = null;
  let characters = 0;
  for (const item of value) {
    const itemKind = typeof item === 'string' ? 'string' : typeof item === 'number' ? 'number' : null;
    if (!itemKind) {
      return { code: 'expression-value', key: 'error.array.members', message: 'Array members must be strings or finite numbers.' };
    }
    if (kind !== null && kind !== itemKind) {
      return { code: 'expression-value', key: 'error.array.homogeneous', message: 'Array elements must all be strings or all be numbers.' };
    }
    kind = itemKind;
    if (itemKind === 'string') {
      const length = (item as string).length;
      if (length > MAX_LOCAL_STRING_LENGTH) {
        return budgetProblem('local.budget.value.array-member', MAX_LOCAL_STRING_LENGTH, `Array member exceeds the ${MAX_LOCAL_STRING_LENGTH}-character limit.`);
      }
      if ((characters += length) > MAX_LOCAL_VALUE_CHARACTERS) {
        return budgetProblem('local.budget.value.array-contents', MAX_LOCAL_VALUE_CHARACTERS, `Array contents exceed the ${MAX_LOCAL_VALUE_CHARACTERS}-character limit.`);
      }
    } else if (!Number.isFinite(item)) {
      return { code: 'expression-value', key: 'error.array.finite', message: 'Array members must be finite numbers.' };
    }
  }
  return null;
}

/** Allocation-free budget check for a value stored in the runtime or read from an expression env. */
export function localValueBudgetIssue(value: LocalValue): LocalDiagnosticDetails | null {
  if (typeof value === 'string') {
    return value.length > MAX_LOCAL_STRING_LENGTH
      ? localDiagnosticDetails('local.budget.value.string', { limit: MAX_LOCAL_STRING_LENGTH })
      : null;
  }
  if (Array.isArray(value)) {
    const problem = arrayValueProblem(value);
    return problem ? localDiagnosticDetails(problem.key, problem.params) : null;
  }
  return null;
}

export function localValueBudgetError(value: LocalValue): string | null {
  const issue = localValueBudgetIssue(value);
  return issue ? diagnosticEnglish(issue) : null;
}
