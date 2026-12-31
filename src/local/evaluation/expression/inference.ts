import type { LocalValue, LocalValueKind } from '../../types';
import { derivePlan, fieldsOf, isRecord, isTable, projectionPlan, rowKind, structuredKind, summaryPlan } from '../structured';
import { datasetName } from './internal-names';
import type { Ast } from './syntax';
import { LocalExpressionError, VALID_KINDS } from './values';

type ArgSpec = readonly [kind: LocalValueKind | 'number|null', message: string, optional?: true];
type SimpleSig = readonly [args: readonly ArgSpec[], result: LocalValueKind];

const num = (msg: string, optional?: true): ArgSpec => ['number', msg, optional];
const str = (msg: string, optional?: true): ArgSpec => ['string', msg, optional];
const numOrNull = (msg: string): ArgSpec => ['number|null', msg];
const bool = (msg: string, optional?: true): ArgSpec => ['boolean', msg, optional];

const SIMPLE_SIGNATURES: Record<string, SimpleSig> = {
  round: [[num('Function round requires a number'), num('Function round requires numeric fraction digits', true)], 'number'],
  number: [[str('Function number requires a string')], 'number'],
  split: [[str('Function split requires a string'), str('Function split requires a string separator')], 'array'],
  sum: [[['number-array', 'Function sum requires a numeric array']], 'number'],
  average: [[['number-array', 'Function average requires a numeric array']], 'number'],
  minOf: [[['number-array', 'Function minOf requires a numeric array']], 'number'],
  maxOf: [[['number-array', 'Function maxOf requires a numeric array']], 'number'],
  variance: [[['number-array', 'Function variance requires a numeric array'], str('Function variance requires a string mode', true)], 'number'],
  stddev: [[['number-array', 'Function stddev requires a numeric array'], str('Function stddev requires a string mode', true)], 'number'],
  median: [[['number-array', 'Function median requires a numeric array']], 'number'],
  quantile: [[['number-array', 'Function quantile requires a numeric array'], num('Function quantile requires a numeric probability')], 'number'],
  formatNumber: [[
    numOrNull('Function formatNumber requires a number or null'),
    num('Function formatNumber requires numeric fraction digits', true),
    str('Function formatNumber requires a string locale', true),
    bool('Function formatNumber requires a boolean grouping flag', true),
  ], 'string'],
  formatPercent: [[
    numOrNull('Function formatPercent requires a number or null'),
    num('Function formatPercent requires numeric fraction digits', true),
    str('Function formatPercent requires a string locale', true),
  ], 'string'],
  formatScientific: [[
    numOrNull('Function formatScientific requires a number or null'),
    num('Function formatScientific requires numeric fraction digits', true),
    str('Function formatScientific requires a string locale', true),
  ], 'string'],
  formatCurrency: [[
    numOrNull('Function formatCurrency requires a number or null'),
    str('Function formatCurrency requires a string currency code', true),
    num('Function formatCurrency requires numeric fraction digits', true),
    str('Function formatCurrency requires a string locale', true),
  ], 'string'],
  trim: [[str('Function trim requires a string')], 'string'],
  lower: [[str('Function lower requires a string')], 'string'],
  upper: [[str('Function upper requires a string')], 'string'],
  startsWith: [[str('Function startsWith requires a string'), str('Function startsWith requires a string search value')], 'boolean'],
  endsWith: [[str('Function endsWith requires a string'), str('Function endsWith requires a string search value')], 'boolean'],
  replace: [[str('Function replace requires a string'), str('Function replace requires a string search value'), str('Function replace requires a string replacement')], 'string'],
  slice: [[str('Function slice requires a string'), num('Function slice requires a numeric start index'), num('Function slice requires a numeric end index', true)], 'string'],
  ifBlank: [[str('Function ifBlank requires a string'), str('Function ifBlank requires a string fallback')], 'string'],
  dateCompare: [[str('Function dateCompare requires a date string'), str('Function dateCompare requires a date string')], 'number'],
  dateDiff: [[str('Function dateDiff requires a date string'), str('Function dateDiff requires a date string'), str('Function dateDiff requires a string unit', true)], 'number'],
  dateAdd: [[str('Function dateAdd requires a date string'), num('Function dateAdd requires a numeric amount'), str('Function dateAdd requires a string unit', true)], 'string'],
  formatDate: [[str('Function formatDate requires a date string'), str('Function formatDate requires a string locale', true)], 'string'],
};

const UNARY_MATH_NAMES = new Set(['abs', 'sqrt', 'floor', 'ceil', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'exp', 'log']);
const VARIADIC_NUMBER_NAMES = new Set(['min', 'max', 'pow', 'clamp']);

function kindName(kind: LocalValueKind): string {
  if (kind === 'number-array') return 'number array';
  if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'null' || kind === 'array') return kind;
  return kind.startsWith('table:') ? 'table' : 'record';
}

export function literalKind(value: LocalValue): LocalValueKind {
  if (isTable(value) || isRecord(value)) return structuredKind(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string';
}

function typeError(message: string, offset: number): never {
  throw new LocalExpressionError('expression-type', message, offset);
}

function requireKind(actual: LocalValueKind, expected: LocalValueKind, offset: number, message: string): void {
  if (actual !== expected) typeError(`${message}, got ${kindName(actual)}.`, offset);
}

function unifyKinds(left: LocalValueKind, right: LocalValueKind): LocalValueKind | null {
  return left === right ? left : left === 'null' ? right : right === 'null' ? left : null;
}

function isEmptyArrayAdoption(left: LocalValueKind, leftAst: Ast, right: LocalValueKind, rightAst: Ast): boolean {
  return (left === 'array' && rightAst.kind === 'array' && rightAst.elements.length === 0)
    || (right === 'array' && leftAst.kind === 'array' && leftAst.elements.length === 0);
}

function inferTransform(ast: Extract<Ast, { kind: 'call' }>, env: Record<string, LocalValueKind>): LocalValueKind {
  const source = inferAst(ast.args[0], env);
  const record = rowKind(source);
  if (!record && source !== 'array' && source !== 'number-array') {
    throw new LocalExpressionError('local.transform.source', `Function ${ast.name} requires a string or numeric array, got ${kindName(source)}.`, ast.args[0].start);
  }
  const callback = inferAst(ast.args[1], { ...env, item: record ?? (source === 'array' ? 'string' : 'number'), index: 'number' });
  if (ast.name === 'filter') {
    if (callback !== 'boolean') {
      throw new LocalExpressionError('local.transform.predicate', `Function filter requires a boolean condition, got ${kindName(callback)}.`, ast.args[1].start);
    }
    return source;
  }
  const isMap = ast.name === 'map';
  if (callback !== 'string' && callback !== 'number') {
    throw new LocalExpressionError(
      isMap ? 'local.transform.projection' : 'local.transform.key',
      `Function ${ast.name} requires a string or number ${isMap ? 'projection' : 'key'}, got ${kindName(callback)}.`,
      ast.args[1].start,
    );
  }
  return isMap ? (callback === 'string' ? 'array' : 'number-array') : source;
}

export function inferAst(ast: Ast, env: Record<string, LocalValueKind>): LocalValueKind {
  switch (ast.kind) {
    case 'literal':
      return literalKind(ast.value);
    case 'reference': {
      if (env === null || typeof env !== 'object' || !Object.prototype.hasOwnProperty.call(env, ast.name)) {
        const dataset = datasetName(ast.name);
        throw new LocalExpressionError(
          'expression-unknown-name',
          dataset === undefined ? `Variable "${ast.name}" is not declared.` : `Dataset "${dataset}" is not declared.`,
          ast.start,
        );
      }
      const kind = env[ast.name];
      if (typeof kind !== 'string' || (!VALID_KINDS.has(kind) && !fieldsOf(kind))) {
        throw new LocalExpressionError('expression-value', `Variable "${ast.name}" has an invalid type.`, ast.start);
      }
      return kind;
    }
    case 'unary': {
      const operand = inferAst(ast.operand, env);
      if (ast.operator === '!') {
        requireKind(operand, 'boolean', ast.start, 'Logical not requires a boolean');
        return 'boolean';
      }
      requireKind(operand, 'number', ast.start, `Unary ${ast.operator} requires a number`);
      return 'number';
    }
    case 'binary': {
      const left = inferAst(ast.left, env);
      const right = inferAst(ast.right, env);
      const op = ast.operator;
      if (op === '+') {
        if (left === 'number' && right === 'number') return 'number';
        if (left === 'string' && right === 'string') return 'string';
        typeError(`Operator "+" requires two numbers or two strings, got ${kindName(left)} and ${kindName(right)}.`, ast.start);
      }
      if (op === '-' || op === '*' || op === '/' || op === '%') {
        requireKind(left, 'number', ast.start, `Operator "${op}" requires a number`);
        requireKind(right, 'number', ast.start, `Operator "${op}" requires a number`);
        return 'number';
      }
      if (op === '<' || op === '<=' || op === '>' || op === '>=') {
        if (!((left === 'number' && right === 'number') || (left === 'string' && right === 'string'))) {
          typeError(`Comparison operator "${op}" requires two numbers or two strings, got ${kindName(left)} and ${kindName(right)}.`, ast.start);
        }
        return 'boolean';
      }
      if (op === '==' || op === '!=') {
        if (left !== right && left !== 'null' && right !== 'null') {
          typeError(`Equality comparison requires matching types, got ${kindName(left)} and ${kindName(right)}.`, ast.start);
        }
        return 'boolean';
      }
      if (op === '&&' || op === '||') {
        requireKind(left, 'boolean', ast.start, 'Logical operators require booleans');
        requireKind(right, 'boolean', ast.start, 'Logical operators require booleans');
        return 'boolean';
      }
      if (isEmptyArrayAdoption(left, ast.left, right, ast.right)) return 'array';
      const unified = unifyKinds(left, right);
      if (unified === null) typeError(`Operator "??" requires matching types or one null, got ${kindName(left)} and ${kindName(right)}.`, ast.start);
      return unified;
    }
    case 'array': {
      if (ast.elements.length === 0) return 'number-array';
      let elementKind: LocalValueKind | null = null;
      for (const element of ast.elements) {
        const kind = inferAst(element, env);
        if (kind !== 'string' && kind !== 'number') typeError(`Array literals require string or number elements, got ${kindName(kind)}.`, element.start);
        if (elementKind === null) elementKind = kind;
        else if (elementKind !== kind) typeError(`Array literals require elements of one type, got ${kindName(elementKind)} and ${kindName(kind)}.`, element.start);
      }
      return elementKind === 'string' ? 'array' : 'number-array';
    }
    case 'index': {
      const target = inferAst(ast.target, env);
      if (target.startsWith('record:')) {
        const key = ast.index;
        if (key.kind !== 'literal' || typeof key.value !== 'string') typeError('Use a literal column name.', key.start);
        const field = fieldsOf(target)?.find(f => f.name === key.value);
        if (!field) typeError(`Unknown column "${key.value}".`, key.start);
        return field.type;
      }
      requireKind(inferAst(ast.index, env), 'number', ast.start, 'Array index must be a number');
      const record = rowKind(target);
      if (record) return record;
      if (target === 'array') return 'string';
      if (target === 'number-array') return 'number';
      typeError(`Index access requires an array, got ${kindName(target)}.`, ast.start);
    }
    case 'conditional': {
      requireKind(inferAst(ast.test, env), 'boolean', ast.start, 'Conditional test must be a boolean');
      const consequent = inferAst(ast.consequent, env);
      const alternate = inferAst(ast.alternate, env);
      if (isEmptyArrayAdoption(consequent, ast.consequent, alternate, ast.alternate)) return 'array';
      const unified = unifyKinds(consequent, alternate);
      if (unified === null) typeError(`Conditional branches must have matching types or one null, got ${kindName(consequent)} and ${kindName(alternate)}.`, ast.start);
      return unified;
    }
    case 'extension': {
      const { parameters, dependencies, result, name } = ast.fn.signature;
      for (const [i, arg] of ast.args.entries()) {
        requireKind(inferAst(arg, env), parameters[i], arg.start, `Function ${name} argument ${i + 1} requires ${parameters[i]}`);
      }
      for (const dep of dependencies) {
        const actual = inferAst({ kind: 'reference', name: dep.name, start: ast.start }, env);
        requireKind(actual, dep.kind, ast.start, `Function ${name} dependency ${dep.name} requires ${dep.kind}`);
      }
      return result;
    }
    case 'call': {
      if (ast.name === 'filter' || ast.name === 'map' || ast.name === 'sortBy') return inferTransform(ast, env);
      if (ast.name === 'derive') {
        const source = inferAst(ast.args[0], env);
        const fields = fieldsOf(source);
        const record = rowKind(source);
        if (!fields || !record) typeError('Expected a table.', ast.args[0].start);
        const nameArg = ast.args[1];
        const columnName = derivePlan(fields, nameArg.kind === 'literal' ? nameArg.value : undefined, nameArg.kind === 'literal', nameArg.start);
        const valueKind = inferAst(ast.args[2], { ...env, item: record, index: 'number' });
        if (valueKind !== 'number' && valueKind !== 'string' && valueKind !== 'boolean') {
          typeError(
            valueKind === 'null'
              ? 'Function derive requires a column expression with a number, string or boolean type (not pure null).'
              : `Function derive requires a number, string or boolean column value, got ${kindName(valueKind)}.`,
            ast.args[2].start,
          );
        }
        return structuredKind({ kind: 'table', fields: [...fields, { name: columnName, type: valueKind }], rows: [] });
      }
      const args = ast.args.map(arg => inferAst(arg, env));
      if (Object.hasOwn(SIMPLE_SIGNATURES, ast.name)) {
        const [specs, result] = SIMPLE_SIGNATURES[ast.name];
        for (let i = 0; i < specs.length; i += 1) {
          const [expected, message, optional] = specs[i];
          const actual = args[i];
          if (optional && actual === undefined) continue;
          if (expected === 'number|null') {
            if (actual !== 'number' && actual !== 'null') typeError(`${message}, got ${kindName(actual)}.`, ast.start);
          } else {
            requireKind(actual, expected, ast.start, message);
          }
        }
        if ((ast.name === 'variance' || ast.name === 'stddev') && ast.args[1]?.kind === 'literal' && typeof ast.args[1].value === 'string') {
          const mode = ast.args[1].value;
          if (mode !== 'sample' && mode !== 'population') {
            throw new LocalExpressionError('expression-domain', `Invalid ${ast.name} mode "${mode}"; expected "sample" or "population".`, ast.args[1].start);
          }
        }
        return result;
      }
      if (UNARY_MATH_NAMES.has(ast.name)) {
        requireKind(args[0], 'number', ast.start, `Function ${ast.name} requires a number`);
        return 'number';
      }
      if (VARIADIC_NUMBER_NAMES.has(ast.name)) {
        for (const arg of args) requireKind(arg, 'number', ast.start, `Function ${ast.name} requires a number`);
        return 'number';
      }
      switch (ast.name) {
        case 'select': {
          const fields = fieldsOf(args[0]);
          if (!fields || !rowKind(args[0])) typeError('Expected a table.', ast.args[0].start);
          const plan = projectionPlan(fields, ast.args.slice(1).map(arg => ({
            value: arg.kind === 'literal' ? arg.value : undefined,
            isLiteral: arg.kind === 'literal',
            offset: arg.start,
          })));
          return structuredKind({ kind: 'table', fields: plan.output, rows: [] });
        }
        case 'summarize': {
          const fields = fieldsOf(args[0]);
          if (!fields || !rowKind(args[0])) typeError('Expected a table.', ast.args[0].start);
          const [, key, measure] = ast.args;
          const plan = summaryPlan(fields, key.kind === 'literal' && key.value, measure.kind === 'literal' && measure.value, key.start, measure.start);
          return structuredKind({ kind: 'table', fields: plan.output, rows: [] });
        }
        case 'lookup': case 'row': case 'column':
          requireKind(args[0], 'array', ast.args[0].start, `Function ${ast.name} requires a dataset`);
          if (args[1] !== 'string' && args[1] !== 'number') typeError(`Function ${ast.name} requires a numeric or string selector.`, ast.args[1].start);
          return args.length === 3 ? 'string' : 'array';
        case 'len':
          if (args[0] !== 'string' && args[0] !== 'array' && args[0] !== 'number-array' && !rowKind(args[0])) {
            typeError(`Function len requires a string or array, got ${kindName(args[0])}.`, ast.start);
          }
          return 'number';
        case 'contains':
          if (args[0] === 'number-array') { requireKind(args[1], 'number', ast.start, 'Function contains requires a numeric member'); return 'boolean'; }
          if (args[0] === 'string' || args[0] === 'array') { requireKind(args[1], 'string', ast.start, 'Function contains requires a string member'); return 'boolean'; }
          typeError(`Function contains requires a string or array, got ${kindName(args[0])}.`, ast.start);
          break;
        case 'string':
          if (args[0] !== 'string' && args[0] !== 'number' && args[0] !== 'boolean' && args[0] !== 'null') {
            typeError(`Function string requires a string, number, boolean or null, got ${kindName(args[0])}.`, ast.start);
          }
          return 'string';
        case 'join':
          if (args[0] !== 'array' && args[0] !== 'number-array') typeError(`Function join requires a string or numeric array, got ${kindName(args[0])}.`, ast.start);
          if (args[1] !== undefined) requireKind(args[1], 'string', ast.start, 'Function join requires a string separator');
          return 'string';
        case 'range':
          for (const arg of args) requireKind(arg, 'number', ast.start, 'Function range requires numbers');
          return 'number-array';
      }
    }
  }
  typeError('Unsupported expression.', 0);
}
