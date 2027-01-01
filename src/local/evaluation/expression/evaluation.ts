import type { LocalField, LocalScalar, LocalValue, LocalValueKind } from '../../types';
import { MAX_LOCAL_VALUE_CHARACTERS } from '../../../contracts/limits';
import { countLocalCodePoints } from '../../source/source-context';
import { selectDataset } from '../dataset';
import {
  deriveColumn, derivePlan, isRecord, isTable, projectColumns, projectionPlan, records,
  rowKind, sameStructure, selectRows, snapshot, structuredKind, summarize, summaryPlan,
} from '../structured';
import {
  averageNumberArray, checkVarianceMode, maxNumberArray, medianNumberArray, minNumberArray,
  quantileNumberArray, rangeNumbers, stddevNumberArray, sumNumberArray, varianceNumberArray,
} from './collection-functions';
import {
  addDates, compareDates, diffDates, endsWithText, formatCalendarDate, joinValues,
  lowerText, parseNumberText, replaceLiteral, sliceCodePoints, splitText, startsWithText, trimText, upperText,
} from './data-functions';
import { formatCurrency, formatNumber, formatPercent, formatScientific, LocalFunctionError } from './formatting';
import { inferAst, literalKind } from './inference';
import { datasetName, isMacroArgument } from './internal-names';
import type { Ast } from './syntax';
import type { TransformStage } from './transform-budget';
import {
  arrayValueProblem, isDatasetFunction, LocalExpressionError, localValueBudgetError,
  MAX_EVAL_DEPTH, MAX_EVAL_STEPS, MAX_STRING_LENGTH,
  MAX_TRANSFORM_ITERATIONS, MAX_TRANSFORM_STAGE_WORK, MAX_TRANSFORM_WORK,
} from './values';

interface Budget {
  steps: number;
  transformWork: number;
  iterations: number;
  active: boolean;
  stage: TransformStage | null;
}

type TransformCall = Extract<Ast, { kind: 'call' }>;
type BuiltinHandler = (args: LocalValue[], call: TransformCall, budget: Budget) => LocalValue;

const ITERATION_NAMES = ['item', 'index'] as const;
const ARITH_OPS: Record<string, (a: number, b: number) => number> = {
  '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a % b,
};
const UNARY_MATH: Record<string, { fn: (x: number) => number; check?: (x: number) => string | undefined }> = {
  abs: { fn: Math.abs }, floor: { fn: Math.floor }, ceil: { fn: Math.ceil },
  sin: { fn: Math.sin }, cos: { fn: Math.cos }, tan: { fn: Math.tan },
  atan: { fn: Math.atan }, exp: { fn: Math.exp },
  sqrt: { fn: Math.sqrt, check: x => x < 0 ? 'sqrt requires a non-negative argument.' : undefined },
  log: { fn: Math.log, check: x => x <= 0 ? 'log requires a positive argument.' : undefined },
  asin: { fn: Math.asin, check: x => x < -1 || x > 1 ? 'asin requires an argument between -1 and 1.' : undefined },
  acos: { fn: Math.acos, check: x => x < -1 || x > 1 ? 'acos requires an argument between -1 and 1.' : undefined },
};
const NUMBER_ARRAY_OPS: Record<string, (values: readonly number[]) => number | null> = {
  sum: sumNumberArray, average: averageNumberArray, minOf: minNumberArray, maxOf: maxNumberArray,
};

function fail(message: string, offset: number, code = 'expression-eval'): never {
  throw new LocalExpressionError(code, message, offset);
}

function compareNumbers(left: number, right: number): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function chargeTransformWork(budget: Budget, units: number, offset: number): void {
  if (!budget.active || units <= 0) return;
  budget.transformWork += units;
  if (budget.transformWork > MAX_TRANSFORM_WORK) {
    fail('Array transform work exceeded the expression limit.', offset, 'local.budget.transform');
  }
  if (budget.stage && (budget.stage.work += units) > MAX_TRANSFORM_STAGE_WORK) {
    fail('Array transform work exceeded the stage limit.', offset, 'local.budget.transform');
  }
}

function chargeValueScan(budget: Budget, value: readonly LocalValue[], offset: number): void {
  let characters = 0;
  for (const item of value) if (typeof item === 'string') characters += item.length;
  chargeTransformWork(budget, value.length + characters, offset);
}

function checkEnv(env: Record<string, LocalValue>): void {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    fail('Expression environment must be an object.', 0, 'expression-value');
  }
}

function checkValue(value: unknown, name: string, offset: number): LocalValue {
  if (isTable(value) || isRecord(value)) return snapshot(value);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const budget = localValueBudgetError(value);
    if (budget) fail(`Variable "${name}": ${budget}`, offset, 'expression-budget');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`Variable "${name}" must be a finite number.`, offset, 'expression-value');
    return value;
  }
  if (Array.isArray(value)) {
    const problem = arrayValueProblem(value);
    if (problem) fail(`Variable "${name}": ${problem.message}`, offset, problem.code);
    return value as LocalValue;
  }
  fail(`Variable "${name}" has an invalid value type.`, offset, 'expression-value');
}

function hasBinding(env: Record<string, LocalValue>, name: string): boolean {
  let current: object | null = env;
  while (current !== null && current !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(current, name)) return true;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

// A lazy argument can first be read during a render or a transaction.
let macroArgumentStage: TransformStage | null = null;
export function currentMacroArgumentStage(): TransformStage | null {
  return macroArgumentStage;
}

function readMacroArgument(env: Record<string, LocalValue>, name: string, stage: TransformStage | null): LocalValue {
  const previous = macroArgumentStage;
  macroArgumentStage = stage;
  try { return env[name]; } finally { macroArgumentStage = previous; }
}

function readVariable(env: Record<string, LocalValue>, name: string, offset: number, budget: Budget): LocalValue {
  checkEnv(env);
  if (!hasBinding(env, name)) fail(`Variable "${name}" is not declared.`, offset, 'expression-unknown-name');
  const value = isMacroArgument(name) ? readMacroArgument(env, name, budget.stage) : env[name];
  if (typeof value === 'string') chargeTransformWork(budget, value.length, offset);
  else if (isTable(value)) chargeTransformWork(budget, value.rows.length * value.fields.length, offset);
  else if (Array.isArray(value)) chargeTransformWork(budget, value.length, offset);
  return checkValue(value, name, offset);
}

const requireNumber = (value: LocalValue, offset: number, message = 'Expected a number'): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fail(`${message}.`, offset, 'expression-type');
const requireBoolean = (value: LocalValue, offset: number, message = 'Expected a boolean'): boolean =>
  typeof value === 'boolean' ? value : fail(`${message}.`, offset, 'expression-type');
const requireString = (value: LocalValue, offset: number, message = 'Expected a string'): string =>
  typeof value === 'string' ? value : fail(`${message}.`, offset, 'expression-type');
const optNumber = (value: LocalValue | undefined, fallback: number, offset: number, message: string): number =>
  value === undefined ? fallback : requireNumber(value, offset, message);
const optString = (value: LocalValue | undefined, fallback: string, offset: number, message: string): string =>
  value === undefined ? fallback : requireString(value, offset, message);
const nullableNum = (value: LocalValue, name: string, offset: number): number | null =>
  value === null ? null : requireNumber(value, offset, `Function ${name} requires a number or null`);

function requireNumberArray(value: LocalValue, offset: number, message: string, budget: Budget): number[] {
  if (!Array.isArray(value)) fail(`${message}.`, offset, 'expression-type');
  chargeTransformWork(budget, value.length, offset);
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) fail(`${message}.`, offset, 'expression-type');
  }
  return value as number[];
}

function arrayLiteralValue(elements: LocalValue[], offset: number): LocalValue {
  const problem = arrayValueProblem(elements);
  if (problem) fail(problem.message, offset, problem.code);
  return elements as string[] | number[];
}

function runLocalFunction<T>(offset: number, run: () => T): T {
  try { return run(); } catch (error) {
    if (error instanceof LocalFunctionError) fail(error.message, offset, error.code);
    throw error;
  }
}

function finiteResult(value: number, offset: number): number {
  if (Number.isNaN(value)) fail('The result is undefined.', offset, 'expression-domain');
  if (!Number.isFinite(value)) fail('The result is not a finite number.', offset, 'expression-number');
  return value;
}

function roundToDigits(value: number, digits: number, offset: number): number {
  if (!Number.isInteger(digits) || digits < 0 || digits > 20) {
    fail('Function round digits must be an integer from 0 to 20.', offset, 'expression-domain');
  }
  const factor = 10 ** digits;
  if (Math.abs(value) >= Number.MAX_SAFE_INTEGER / factor) return value;
  const scaled = value * factor;
  return Number.isFinite(scaled) ? Math.round(scaled) / factor : value;
}

function compareStrings(left: string, right: string, budget: Budget, offset: number): number {
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftCode = left.codePointAt(leftIndex) as number;
    const rightCode = right.codePointAt(rightIndex) as number;
    const leftWidth = leftCode > 0xffff ? 2 : 1;
    const rightWidth = rightCode > 0xffff ? 2 : 1;
    chargeTransformWork(budget, leftWidth + rightWidth, offset);
    if (leftCode !== rightCode) return leftCode < rightCode ? -1 : 1;
    leftIndex += leftWidth;
    rightIndex += rightWidth;
  }
  return compareNumbers(left.length - leftIndex, right.length - rightIndex);
}

function deepEqual(left: LocalValue, right: LocalValue): boolean {
  if (left === right) return true;
  if (isTable(left) || isRecord(left)) return sameStructure(left, right);
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((item, i) => item === right[i]);
}

function transformSource(value: LocalValue, call: TransformCall, budget: Budget): string[] | number[] {
  const offset = call.args[0].start;
  if (!Array.isArray(value)) fail(`Function ${call.name} requires a string or numeric array.`, offset, 'local.transform.source');
  chargeValueScan(budget, value, offset);
  const problem = arrayValueProblem(value);
  if (problem) fail(problem.message, offset, problem.code === 'expression-budget' ? 'expression-budget' : 'local.transform.source');
  return value as string[] | number[];
}

function iterationScope(env: Record<string, LocalValue>): Record<string, LocalValue> {
  const scope = Object.create(env) as Record<string, LocalValue>;
  for (const name of ITERATION_NAMES) {
    Object.defineProperty(scope, name, { value: undefined, writable: true, enumerable: true, configurable: true });
  }
  return scope;
}

function countIteration(budget: Budget, offset: number): void {
  if ((budget.iterations += 1) > MAX_TRANSFORM_ITERATIONS) {
    fail('Array transforms exceeded the iteration limit.', offset, 'local.budget.transform');
  }
}

function evalCallback(callback: Ast, scope: Record<string, LocalValue>, budget: Budget, depth: number): LocalValue {
  const outerSteps = budget.steps;
  budget.steps = 0;
  try { return evalNode(callback, scope, budget, depth); } finally { budget.steps = outerSteps; }
}

function transformResult(values: (string | number)[], offset: number, budget: Budget): LocalValue {
  chargeValueScan(budget, values, offset);
  const problem = arrayValueProblem(values);
  if (problem) fail(problem.message, offset, problem.code);
  return Object.freeze(values) as unknown as LocalValue;
}

function checkHomogeneousScalar(
  value: LocalValue, kind: 'string' | 'number' | null, code: string, message: string, offset: number,
): 'string' | 'number' {
  const next = typeof value === 'string' ? 'string' : typeof value === 'number' && Number.isFinite(value) ? 'number' : null;
  if (!next || (kind !== null && kind !== next)) fail(message, offset, code);
  return next;
}

function collectAstReferences(ast: Ast, out: Set<string>): void {
  const stack: Ast[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind === 'reference') {
      if (node.name !== 'item' && node.name !== 'index') out.add(node.name);
    } else if (node.kind === 'unary') stack.push(node.operand);
    else if (node.kind === 'binary') stack.push(node.left, node.right);
    else if (node.kind === 'conditional') stack.push(node.test, node.consequent, node.alternate);
    else if (node.kind === 'index') stack.push(node.target, node.index);
    else if (node.kind === 'array') stack.push(...node.elements);
    else if (node.kind === 'extension' || node.kind === 'call') stack.push(...node.args);
  }
}

function runtimeKindOf(value: LocalValue): LocalValueKind {
  if (isTable(value) || isRecord(value)) return structuredKind(value);
  if (Array.isArray(value)) return value.length > 0 && typeof value[0] === 'string' ? 'array' : 'number-array';
  return literalKind(value);
}

const environmentKinds = new WeakMap<object, Readonly<Record<string, LocalValueKind>>>();

/**
 * Record the compiled kinds of an environment's variables. A value alone cannot
 * tell a missing number from a missing string, or an empty string array from an
 * empty number array.
 */
export function declareEnvironmentKinds(env: Record<string, LocalValue>, kinds: Readonly<Record<string, LocalValueKind>>): void {
  environmentKinds.set(env, kinds);
}

function declaredKinds(env: Record<string, LocalValue>): Readonly<Record<string, LocalValueKind>> | undefined {
  // Iteration scopes inherit from the environment they were created in.
  for (let scope: object | null = env; scope; scope = Object.getPrototypeOf(scope)) {
    const kinds = environmentKinds.get(scope);
    if (kinds) return kinds;
  }
}

function inferDeriveColumnType(
  expr: Ast,
  table: import('../../types').LocalTable,
  env: Record<string, LocalValue>,
  budget: Budget,
): LocalField['type'] {
  const kinds: Record<string, LocalValueKind> = {
    item: rowKind(structuredKind(table))!,
    index: 'number',
  };
  const references = new Set<string>();
  collectAstReferences(expr, references);
  const declared = declaredKinds(env);
  for (const name of references) {
    if (!hasBinding(env, name)) continue;
    const kind = declared && Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (kind !== undefined) {
      kinds[name] = kind;
      continue;
    }
    const value = isMacroArgument(name) ? readMacroArgument(env, name, budget.stage) : env[name];
    kinds[name] = runtimeKindOf(value);
  }
  const inferred = inferAst(expr, kinds);
  if (inferred !== 'number' && inferred !== 'string' && inferred !== 'boolean') {
    fail(
      inferred === 'null'
        ? 'Function derive requires a column expression with a number, string or boolean type (not pure null).'
        : `Function derive requires a number, string or boolean column value.`,
      expr.start,
      'expression-type',
    );
  }
  return inferred;
}

/** Bottom-up stable merge sort over source indexes; ties keep source order. */
function sortIndexes(
  count: number, keys: readonly (string | number)[], direction: 'asc' | 'desc', budget: Budget, offset: number,
): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  const buffer = new Array<number>(count);
  for (let width = 1; width < count; width *= 2) {
    for (let left = 0; left < count; left += width * 2) {
      const middle = Math.min(left + width, count);
      const right = Math.min(left + width * 2, count);
      if (middle >= right) continue;
      let l = left, r = middle, out = left;
      while (l < middle && r < right) {
        chargeTransformWork(budget, 1, offset);
        const lk = keys[order[l]], rk = keys[order[r]];
        const cmp = typeof lk === 'string'
          ? compareStrings(lk, rk as string, budget, offset)
          : compareNumbers(lk, rk as number);
        const ordered = direction === 'desc' && cmp !== 0 ? -cmp : cmp;
        buffer[out++] = ordered <= 0 ? order[l++] : order[r++];
      }
      while (l < middle) buffer[out++] = order[l++];
      while (r < right) buffer[out++] = order[r++];
      for (let i = left; i < right; i += 1) order[i] = buffer[i];
    }
  }
  return order;
}

function evalTransform(call: TransformCall, env: Record<string, LocalValue>, budget: Budget, depth: number): LocalValue {
  const previousActive = budget.active;
  budget.active = true;
  try {
    checkEnv(env);
    const value = evalNode(call.args[0], env, budget, depth + 1);
    const table = isTable(value) ? value : undefined;
    if (table) chargeTransformWork(budget, table.rows.length * table.fields.length, call.start);
    const array = table ? undefined : transformSource(value, call, budget);
    const source = array ?? records(table!);
    const selected = (indexes: number[]): LocalValue => array
      ? transformResult(indexes.map(i => array[i]), call.start, budget)
      : selectRows(table!, indexes);
    const scope = iterationScope(env);
    const callback = call.args[1];

    if (call.name === 'filter') {
      const kept: number[] = [];
      for (let i = 0; i < source.length; i += 1) {
        countIteration(budget, call.start);
        scope.item = source[i];
        scope.index = i;
        const keep = evalCallback(callback, scope, budget, depth + 1);
        if (typeof keep !== 'boolean') fail('Function filter requires a boolean condition.', callback.start, 'local.transform.predicate');
        if (keep) kept.push(i);
      }
      return selected(kept);
    }

    let direction: 'asc' | 'desc' = 'asc';
    const isSort = call.name === 'sortBy';
    if (isSort && call.args[2] !== undefined) {
      const orderAst = call.args[2];
      if (orderAst.kind !== 'literal' || (orderAst.value !== 'asc' && orderAst.value !== 'desc')) {
        fail("Function sortBy requires the literal order 'asc' or 'desc'.", orderAst.start, 'local.transform.order');
      }
      direction = orderAst.value;
    }

    let kind: 'string' | 'number' | null = null;
    let keyCharacters = 0;
    const values: (string | number)[] = [];
    const code = isSort ? 'local.transform.key' : 'local.transform.projection';
    const message = isSort
      ? 'Function sortBy requires string or finite number keys of one type.'
      : 'Function map requires string or finite number projections of one type.';
    for (let i = 0; i < source.length; i += 1) {
      countIteration(budget, call.start);
      scope.item = source[i];
      scope.index = i;
      const item = evalCallback(callback, scope, budget, depth + 1);
      kind = checkHomogeneousScalar(item, kind, code, message, callback.start);
      if (isSort && typeof item === 'string') {
        keyCharacters += item.length;
        if (keyCharacters > MAX_LOCAL_VALUE_CHARACTERS) {
          fail('Sort keys exceed the temporary key character limit.', call.start, 'local.budget.transform');
        }
        chargeTransformWork(budget, item.length, call.start);
      }
      values.push(item as string | number);
    }
    return isSort ? selected(sortIndexes(source.length, values, direction, budget, call.start)) : transformResult(values, call.start, budget);
  } finally {
    budget.active = previousActive;
  }
}

export function evalAst(ast: Ast, env: Record<string, LocalValue>, stage?: TransformStage): LocalValue {
  return evalNode(ast, env, { steps: 0, transformWork: 0, iterations: 0, active: false, stage: stage ?? null }, 1);
}

function functionValue(value: LocalValue, kind: LocalValueKind, name: string, offset: number): LocalValue {
  if (Array.isArray(value)) {
    if ((kind !== 'array' && kind !== 'number-array')
      || (value.length && typeof value[0] !== (kind === 'number-array' ? 'number' : 'string'))) {
      fail(`Function ${name} expected ${kind}.`, offset, 'expression-type');
    }
    return Object.freeze(value.slice()) as unknown as LocalValue;
  }
  if (literalKind(value) !== kind) fail(`Function ${name} expected ${kind}.`, offset, 'expression-type');
  return value;
}

const BUILTINS: Record<string, BuiltinHandler> = {
  round: (args, { start }) => {
    const value = requireNumber(args[0], start, 'Function round requires a number');
    return args[1] === undefined
      ? finiteResult(Math.round(value), start)
      : roundToDigits(value, requireNumber(args[1], start, 'Function round requires numeric fraction digits'), start);
  },
  min: (args, { start }) => finiteResult(args.reduce<number>(
    (acc, arg) => Math.min(acc, requireNumber(arg, start, 'Function min requires a number')),
    requireNumber(args[0], start, 'Function min requires a number'),
  ), start),
  max: (args, { start }) => finiteResult(args.reduce<number>(
    (acc, arg) => Math.max(acc, requireNumber(arg, start, 'Function max requires a number')),
    requireNumber(args[0], start, 'Function max requires a number'),
  ), start),
  pow: (args, { start }) => finiteResult(Math.pow(
    requireNumber(args[0], start, 'Function pow requires a number'),
    requireNumber(args[1], start, 'Function pow requires a number'),
  ), start),
  clamp: (args, { start }) => {
    const value = requireNumber(args[0], start, 'Function clamp requires a number');
    const lower = requireNumber(args[1], start, 'Function clamp requires a number');
    const upper = requireNumber(args[2], start, 'Function clamp requires a number');
    if (lower > upper) fail('clamp lower bound cannot exceed upper bound.', start, 'expression-domain');
    return finiteResult(Math.min(upper, Math.max(lower, value)), start);
  },
  len: ([value], { start }) => {
    if (typeof value === 'string') return countLocalCodePoints(value);
    if (isTable(value)) return value.rows.length;
    if (Array.isArray(value)) return value.length;
    fail('Function len requires a string or array.', start, 'expression-type');
  },
  contains: ([haystack, needle], { start }, budget) => {
    if (typeof haystack === 'string') {
      chargeTransformWork(budget, haystack.length, start);
      return haystack.includes(requireString(needle, start, 'Function contains requires a string member'));
    }
    if (!Array.isArray(haystack)) fail('Function contains requires a string or array.', start, 'expression-type');
    chargeTransformWork(budget, haystack.length, start);
    if (typeof needle === 'string') {
      if (haystack.some(item => typeof item !== 'string')) fail('Function contains requires a string member for a string array.', start, 'expression-type');
      return (haystack as string[]).includes(needle);
    }
    if (typeof needle === 'number' && Number.isFinite(needle)) {
      if (haystack.some(item => typeof item !== 'number')) fail('Function contains requires a numeric member for a numeric array.', start, 'expression-type');
      return (haystack as number[]).includes(needle);
    }
    fail('Function contains requires a string or numeric member.', start, 'expression-type');
  },
  number: ([value], { start }) => runLocalFunction(start, () =>
    parseNumberText(requireString(value, start, 'Function number requires a string'))),
  string: ([value], { start }) => {
    if (value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    fail('Function string requires a string, number, boolean or null.', start, 'expression-type');
  },
  join: (args, { start }, budget) => {
    const values = args[0];
    if (!Array.isArray(values)) fail('Function join requires a string or numeric array.', start, 'expression-type');
    const separator = optString(args[1], ',', start, 'Function join requires a string separator');
    let total = separator.length * Math.max(0, values.length - 1);
    for (const item of values) {
      if (typeof item === 'string') total += item.length;
      else if (typeof item === 'number' && Number.isFinite(item)) total += String(item).length;
    }
    chargeTransformWork(budget, total, start);
    return runLocalFunction(start, () => joinValues(values, separator));
  },
  split: (args, { start }, budget) => {
    const text = requireString(args[0], start, 'Function split requires a string');
    const separator = requireString(args[1], start, 'Function split requires a string separator');
    chargeTransformWork(budget, text.length, start);
    return arrayLiteralValue(runLocalFunction(start, () => splitText(text, separator)), start);
  },
  range: (args, { start }, budget) => {
    const startNum = requireNumber(args[0], start, 'Function range requires numbers');
    const end = requireNumber(args[1], start, 'Function range requires numbers');
    const step = optNumber(args[2], 1, start, 'Function range requires numbers');
    const values = runLocalFunction(start, () => rangeNumbers(startNum, end, step));
    chargeTransformWork(budget, values.length, start);
    return arrayLiteralValue(values, start);
  },
  formatNumber: (args, { start }) => {
    const value = nullableNum(args[0], 'formatNumber', start);
    const digits = optNumber(args[1], 2, start, 'Function formatNumber requires numeric fraction digits');
    const locale = optString(args[2], 'en-US', start, 'Function formatNumber requires a string locale');
    const grouping = args[3] === undefined ? true : requireBoolean(args[3], start, 'Function formatNumber requires a boolean grouping flag');
    return runLocalFunction(start, () => formatNumber(value, digits, locale, grouping));
  },
  formatPercent: (args, { start }) => {
    const value = nullableNum(args[0], 'formatPercent', start);
    const digits = optNumber(args[1], 0, start, 'Function formatPercent requires numeric fraction digits');
    const locale = optString(args[2], 'en-US', start, 'Function formatPercent requires a string locale');
    return runLocalFunction(start, () => formatPercent(value, digits, locale));
  },
  formatScientific: (args, { start }) => {
    const value = nullableNum(args[0], 'formatScientific', start);
    const digits = optNumber(args[1], 2, start, 'Function formatScientific requires numeric fraction digits');
    const locale = optString(args[2], 'en-US', start, 'Function formatScientific requires a string locale');
    return runLocalFunction(start, () => formatScientific(value, digits, locale));
  },
  formatCurrency: (args, { start }) => {
    const value = nullableNum(args[0], 'formatCurrency', start);
    const currency = optString(args[1], 'USD', start, 'Function formatCurrency requires a string currency code');
    const digits = optNumber(args[2], 2, start, 'Function formatCurrency requires numeric fraction digits');
    const locale = optString(args[3], 'en-US', start, 'Function formatCurrency requires a string locale');
    return runLocalFunction(start, () => formatCurrency(value, currency, digits, locale));
  },
  trim: ([value], { start }) => runLocalFunction(start, () => trimText(requireString(value, start, 'Function trim requires a string'))),
  lower: ([value], { start }) => runLocalFunction(start, () => lowerText(requireString(value, start, 'Function lower requires a string'))),
  upper: ([value], { start }) => runLocalFunction(start, () => upperText(requireString(value, start, 'Function upper requires a string'))),
  startsWith: (args, { start }) => runLocalFunction(start, () => startsWithText(
    requireString(args[0], start, 'Function startsWith requires a string'),
    requireString(args[1], start, 'Function startsWith requires a string search value'),
  )),
  endsWith: (args, { start }) => runLocalFunction(start, () => endsWithText(
    requireString(args[0], start, 'Function endsWith requires a string'),
    requireString(args[1], start, 'Function endsWith requires a string search value'),
  )),
  replace: (args, { start }) => {
    const text = requireString(args[0], start, 'Function replace requires a string');
    const search = requireString(args[1], start, 'Function replace requires a string search value');
    const replacement = requireString(args[2], start, 'Function replace requires a string replacement');
    return runLocalFunction(start, () => replaceLiteral(text, search, replacement));
  },
  slice: (args, { start }) => {
    const text = requireString(args[0], start, 'Function slice requires a string');
    const from = requireNumber(args[1], start, 'Function slice requires a numeric start index');
    const end = args[2] === undefined ? undefined : requireNumber(args[2], start, 'Function slice requires a numeric end index');
    return runLocalFunction(start, () => sliceCodePoints(text, from, end));
  },
  ifBlank: (args, { start }) => {
    const text = requireString(args[0], start, 'Function ifBlank requires a string');
    const fallback = requireString(args[1], start, 'Function ifBlank requires a string fallback');
    return runLocalFunction(start, () => trimText(text) || fallback);
  },
  dateCompare: (args, { start }) => {
    const left = requireString(args[0], start, 'Function dateCompare requires a date string');
    const right = requireString(args[1], start, 'Function dateCompare requires a date string');
    return runLocalFunction(start, () => compareDates(left, right));
  },
  dateDiff: (args, { start }) => {
    const left = requireString(args[0], start, 'Function dateDiff requires a date string');
    const right = requireString(args[1], start, 'Function dateDiff requires a date string');
    const unit = optString(args[2], 'days', start, 'Function dateDiff requires a string unit');
    return runLocalFunction(start, () => diffDates(left, right, unit));
  },
  dateAdd: (args, { start }) => {
    const date = requireString(args[0], start, 'Function dateAdd requires a date string');
    const amount = requireNumber(args[1], start, 'Function dateAdd requires a numeric amount');
    const unit = optString(args[2], 'days', start, 'Function dateAdd requires a string unit');
    return runLocalFunction(start, () => addDates(date, amount, unit));
  },
  formatDate: (args, { start }) => {
    const date = requireString(args[0], start, 'Function formatDate requires a date string');
    const locale = optString(args[1], 'en-US', start, 'Function formatDate requires a string locale');
    return runLocalFunction(start, () => formatCalendarDate(date, locale));
  },
};

function evalNode(ast: Ast, env: Record<string, LocalValue>, budget: Budget, depth: number): LocalValue {
  if ((budget.steps += 1) > MAX_EVAL_STEPS) fail('Expression evaluation exceeded the step limit.', ast.start, 'expression-budget');
  if (depth > MAX_EVAL_DEPTH) fail('Expression evaluation is nested too deeply.', ast.start, 'expression-budget');
  chargeTransformWork(budget, 1, ast.start);

  switch (ast.kind) {
    case 'literal':
      return ast.value;
    case 'reference':
      return readVariable(env, ast.name, ast.start, budget);
    case 'unary': {
      const value = evalNode(ast.operand, env, budget, depth + 1);
      if (ast.operator === '!') return !requireBoolean(value, ast.start, 'Logical not requires a boolean');
      const num = requireNumber(value, ast.start, `Unary ${ast.operator} requires a number`);
      return finiteResult(ast.operator === '-' ? -num : num, ast.start);
    }
    case 'binary': {
      if (ast.operator === '&&' || ast.operator === '||') {
        const left = requireBoolean(evalNode(ast.left, env, budget, depth + 1), ast.start, 'Logical operators require booleans');
        if (ast.operator === '&&' ? !left : left) return left;
        return requireBoolean(evalNode(ast.right, env, budget, depth + 1), ast.start, 'Logical operators require booleans');
      }
      if (ast.operator === '??') {
        const left = evalNode(ast.left, env, budget, depth + 1);
        return left !== null ? left : evalNode(ast.right, env, budget, depth + 1);
      }
      const left = evalNode(ast.left, env, budget, depth + 1);
      const right = evalNode(ast.right, env, budget, depth + 1);
      if (ast.operator === '+') {
        if (typeof left === 'number' && typeof right === 'number') return finiteResult(left + right, ast.start);
        if (typeof left === 'string' && typeof right === 'string') {
          const length = left.length + right.length;
          chargeTransformWork(budget, length, ast.start);
          if (length > MAX_STRING_LENGTH) fail('String result exceeds the length limit.', ast.start, 'expression-budget');
          return left + right;
        }
        fail('Operator "+" requires two numbers or two strings.', ast.start, 'expression-type');
      }
      if (ast.operator in ARITH_OPS) {
        const a = requireNumber(left, ast.start, `Operator "${ast.operator}" requires a number`);
        const b = requireNumber(right, ast.start, `Operator "${ast.operator}" requires a number`);
        if ((ast.operator === '/' || ast.operator === '%') && b === 0) fail('Division by zero.', ast.start, 'expression-divide-by-zero');
        return finiteResult(ARITH_OPS[ast.operator](a, b), ast.start);
      }
      if (ast.operator === '==' || ast.operator === '!=') {
        const lk = literalKind(left), rk = literalKind(right);
        if (lk !== rk && lk !== 'null' && rk !== 'null') fail('Equality comparison requires matching types.', ast.start, 'expression-type');
        const equal = deepEqual(left, right);
        return ast.operator === '==' ? equal : !equal;
      }
      const cmp = typeof left === 'number' && typeof right === 'number'
        ? compareNumbers(left, right)
        : typeof left === 'string' && typeof right === 'string'
          ? compareStrings(left, right, budget, ast.start)
          : fail(`Comparison operator "${ast.operator}" requires two numbers or two strings.`, ast.start, 'expression-type');
      return ast.operator === '<' ? cmp < 0 : ast.operator === '<=' ? cmp <= 0 : ast.operator === '>' ? cmp > 0 : cmp >= 0;
    }
    case 'conditional': {
      const test = requireBoolean(evalNode(ast.test, env, budget, depth + 1), ast.start, 'Conditional test must be a boolean');
      return evalNode(test ? ast.consequent : ast.alternate, env, budget, depth + 1);
    }
    case 'array':
      chargeTransformWork(budget, ast.elements.length, ast.start);
      return arrayLiteralValue(ast.elements.map(el => evalNode(el, env, budget, depth + 1)), ast.start);
    case 'index': {
      chargeTransformWork(budget, 1, ast.start);
      const target = evalNode(ast.target, env, budget, depth + 1);
      if (isRecord(target)) {
        const key = ast.index;
        if (key.kind !== 'literal' || typeof key.value !== 'string') fail('Use a literal column name.', key.start, 'expression-type');
        chargeTransformWork(budget, target.fields.length, key.start);
        const column = target.fields.findIndex(field => field.name === key.value);
        if (column < 0) fail(`Unknown column "${key.value}".`, key.start, 'expression-type');
        const value = target.values[column];
        if (typeof value === 'string') chargeTransformWork(budget, value.length, key.start);
        return value;
      }
      const index = requireNumber(evalNode(ast.index, env, budget, depth + 1), ast.start, 'Array index must be a number');
      if (!Number.isSafeInteger(index)) fail('Array index must be a finite integer.', ast.start, 'expression-index');
      if (isTable(target)) {
        return index < 0 || index >= target.rows.length
          ? null
          : snapshot({ kind: 'record', fields: target.fields, values: target.rows[index] });
      }
      if (!Array.isArray(target)) fail('Index access requires an array.', ast.start, 'expression-type');
      return index < 0 || index >= target.length ? null : target[index];
    }
    case 'extension': {
      const { signature: { name, parameters, dependencies, result }, handler } = ast.fn;
      if (!handler) fail(`Function ${name} has no host implementation.`, ast.start, 'expression-unavailable');
      const args = ast.args.map((arg, i) => functionValue(evalNode(arg, env, budget, depth + 1), parameters[i], name, arg.start));
      const declared: Record<string, LocalValue> = Object.create(null);
      for (const dep of dependencies) {
        if ((budget.steps += 1) > MAX_EVAL_STEPS) fail('Expression evaluation exceeded the step limit.', ast.start, 'expression-budget');
        declared[dep.name] = functionValue(readVariable(env, dep.name, ast.start, budget), dep.kind, name, ast.start);
      }
      let returned: unknown;
      try { returned = handler(Object.freeze(args), Object.freeze(declared)); }
      catch { fail(`Host function ${name} failed.`, ast.start, 'expression-function'); }
      const checked = checkValue(returned, name, ast.start);
      if (typeof checked === 'string') chargeTransformWork(budget, checked.length, ast.start);
      else if (Array.isArray(checked) && budget.active) chargeValueScan(budget, checked, ast.start);
      return functionValue(checked, result, name, ast.start);
    }
    case 'call': {
      if (isDatasetFunction(ast.name)) {
        const reference = ast.args[0];
        if (reference.kind !== 'reference' || !hasBinding(env, reference.name)) {
          const name = reference.kind === 'reference' ? datasetName(reference.name) : '';
          fail(`Dataset "${name ?? ''}" is not declared.`, reference.start, 'expression-unknown-name');
        }
        const values = env[reference.name];
        if (!Array.isArray(values)) fail(`Function ${ast.name} requires a dataset.`, reference.start, 'expression-type');
        const selector = evalNode(ast.args[1], env, budget, depth + 1);
        if (typeof selector !== 'string' && typeof selector !== 'number') {
          fail(`Function ${ast.name} requires a numeric or string selector.`, ast.args[1].start, 'expression-type');
        }
        const column = ast.args[2] ? evalNode(ast.args[2], env, budget, depth + 1) : undefined;
        if (column !== undefined && typeof column !== 'string' && typeof column !== 'number') {
          fail('Function lookup requires a numeric or string selector.', ast.args[2].start, 'expression-type');
        }
        const value = selectDataset(values, ast.name, selector, column, units => chargeTransformWork(budget, units, ast.start));
        if (Array.isArray(value) && budget.active) chargeValueScan(budget, value, ast.start);
        return checkValue(value, ast.name, ast.start);
      }
      if (ast.name === 'filter' || ast.name === 'map' || ast.name === 'sortBy') return evalTransform(ast, env, budget, depth);
      if (ast.name === 'select') {
        const active = budget.active;
        budget.active = true;
        try {
          const [source, ...columnArgs] = ast.args;
          const table = evalNode(source, env, budget, depth + 1);
          if (!isTable(table)) fail('Expected a table.', source.start, 'expression-type');
          const plan = projectionPlan(table.fields, columnArgs.map(arg => ({
            value: arg.kind === 'literal' ? arg.value : undefined,
            isLiteral: arg.kind === 'literal',
            offset: arg.start,
          })));
          chargeTransformWork(budget, table.rows.length * plan.output.length + plan.output.length, ast.start);
          return projectColumns(table, plan);
        } finally { budget.active = active; }
      }
      if (ast.name === 'derive') {
        const active = budget.active;
        budget.active = true;
        try {
          checkEnv(env);
          const [source, nameArg, expr] = ast.args;
          const table = evalNode(source, env, budget, depth + 1);
          if (!isTable(table)) fail('Expected a table.', source.start, 'expression-type');
          const columnName = derivePlan(table.fields, nameArg.kind === 'literal' ? nameArg.value : undefined, nameArg.kind === 'literal', nameArg.start);
          chargeTransformWork(budget, table.rows.length * table.fields.length, ast.start);
          const rowRecords = records(table);
          const scope = iterationScope(env);
          const values: LocalScalar[] = [];
          let columnType: LocalField['type'] | null = null;
          let characters = 0;
          for (let i = 0; i < rowRecords.length; i += 1) {
            countIteration(budget, ast.start);
            scope.item = rowRecords[i];
            scope.index = i;
            const cell = evalCallback(expr, scope, budget, depth + 1);
            if (cell === null) {
              values.push(null);
              continue;
            }
            const cellType = typeof cell === 'number' && Number.isFinite(cell) ? 'number'
              : typeof cell === 'string' ? 'string'
                : typeof cell === 'boolean' ? 'boolean'
                  : null;
            if (!cellType || (columnType !== null && columnType !== cellType)) {
              fail('Function derive requires matching number, string or boolean column values (or null).', expr.start, 'expression-type');
            }
            columnType = cellType;
            if (cellType === 'string') {
              const text = cell as string;
              if (text.length > MAX_STRING_LENGTH || (characters += text.length) > MAX_LOCAL_VALUE_CHARACTERS) {
                fail('Table text exceeds the character budget.', expr.start, 'expression-budget');
              }
              chargeTransformWork(budget, text.length, expr.start);
            }
            values.push(cell as LocalScalar);
          }
          const resolvedType = columnType ?? inferDeriveColumnType(expr, table, env, budget);
          return deriveColumn(table, columnName, resolvedType, values, ast.start);
        } finally { budget.active = active; }
      }
      if (ast.name === 'summarize') {
        const active = budget.active;
        budget.active = true;
        try {
          const [source, key, measure] = ast.args;
          const table = evalNode(source, env, budget, depth + 1);
          if (!isTable(table)) fail('Expected a table.', source.start, 'expression-type');
          const plan = summaryPlan(table.fields, key.kind === 'literal' && key.value, measure.kind === 'literal' && measure.value, key.start, measure.start);
          chargeTransformWork(budget, table.rows.length * 4, ast.start);
          return summarize(table, plan, ast.start);
        } finally { budget.active = active; }
      }
      if (ast.name === 'variance' || ast.name === 'stddev') {
        const active = budget.active;
        budget.active = true;
        try {
          const values = requireNumberArray(evalNode(ast.args[0], env, budget, depth + 1), ast.args[0].start, `Function ${ast.name} requires a numeric array`, budget);
          const modeRaw = ast.args[1] === undefined ? undefined : evalNode(ast.args[1], env, budget, depth + 1);
          const modeText = modeRaw === undefined ? undefined : requireString(modeRaw, ast.args[1].start, `Function ${ast.name} requires a string mode`);
          const mode = runLocalFunction(ast.args[1]?.start ?? ast.start, () => checkVarianceMode(modeText, ast.name));
          return runLocalFunction(ast.start, () => ast.name === 'variance' ? varianceNumberArray(values, mode) : stddevNumberArray(values, mode));
        } finally { budget.active = active; }
      }
      if (ast.name === 'median' || ast.name === 'quantile') {
        const active = budget.active;
        budget.active = true;
        try {
          const values = requireNumberArray(evalNode(ast.args[0], env, budget, depth + 1), ast.args[0].start, `Function ${ast.name} requires a numeric array`, budget);
          const sortWork = values.length * Math.ceil(Math.log2(values.length + 1));
          chargeTransformWork(budget, sortWork, ast.start);
          if (ast.name === 'median') {
            return runLocalFunction(ast.start, () => medianNumberArray(values));
          }
          const p = requireNumber(evalNode(ast.args[1], env, budget, depth + 1), ast.args[1].start, 'Function quantile requires a numeric probability');
          if (p < 0 || p > 1) fail('Quantile probability p must be a finite number between 0 and 1.', ast.args[1].start, 'expression-domain');
          return runLocalFunction(ast.start, () => quantileNumberArray(values, p));
        } finally { budget.active = active; }
      }
      const args = ast.args.map(arg => evalNode(arg, env, budget, depth + 1));
      const unaryMath = Object.hasOwn(UNARY_MATH, ast.name) ? UNARY_MATH[ast.name] : undefined;
      if (unaryMath) {
        const value = requireNumber(args[0], ast.start, `Function ${ast.name} requires a number`);
        const error = unaryMath.check?.(value);
        if (error) fail(error, ast.start, 'expression-domain');
        return finiteResult(unaryMath.fn(value), ast.start);
      }
      const arrayOp = Object.hasOwn(NUMBER_ARRAY_OPS, ast.name) ? NUMBER_ARRAY_OPS[ast.name] : undefined;
      if (arrayOp) {
        const values = requireNumberArray(args[0], ast.start, `Function ${ast.name} requires a numeric array`, budget);
        return runLocalFunction(ast.start, () => arrayOp(values));
      }
      const handler = Object.hasOwn(BUILTINS, ast.name) ? BUILTINS[ast.name] : undefined;
      if (handler) return handler(args, ast, budget);
    }
  }
  fail('Unsupported expression.', 0);
}
