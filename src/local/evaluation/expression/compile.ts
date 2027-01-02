import { MAX_LOCAL_STRING_LENGTH } from '../../../contracts/limits';
import type { LocalValue, LocalValueKind } from '../../types';
import { evalAst } from './evaluation';
import type { InstalledExpressionFunction } from './extensions';
import { inferAst } from './inference';
import { Parser } from './syntax';
import type { TransformStage } from './transform-budget';
import { LocalExpressionError, MAX_EXPRESSION_LENGTH, MAX_STRING_LENGTH } from './values';

export interface LocalExpression {
  readonly source: string;
  readonly dependencies: string[];
  evaluate(env: Record<string, LocalValue>, stage?: TransformStage): LocalValue;
  inferType(env: Record<string, LocalValueKind>): LocalValueKind;
}

const MAX_TEMPLATE_LENGTH = MAX_LOCAL_STRING_LENGTH;
const CACHE_LIMIT = 500;
const compilationCache = new Map<string, LocalExpression>();
const dependencyOffsetTable = new WeakMap<LocalExpression, ReadonlyMap<string, number>>();

export function expressionDependencyOffset(expression: LocalExpression, name: string): number | undefined {
  return dependencyOffsetTable.get(expression)?.get(name);
}

export function compileExpression(source: string): LocalExpression {
  return compileWithFunctions(source);
}

/** An opt-in host never reads or populates the built-in source-only cache. */
export function compileWithFunctions(
  source: string,
  functions?: ReadonlyMap<string, InstalledExpressionFunction>,
): LocalExpression {
  if (typeof source !== 'string') {
    throw new LocalExpressionError('expression-syntax', 'Expression must be a string.', 0);
  }
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new LocalExpressionError('expression-budget', `Expression exceeds the ${MAX_EXPRESSION_LENGTH}-character limit.`, 0);
  }
  const cached = functions ? undefined : compilationCache.get(source);
  if (cached) {
    compilationCache.delete(source);
    compilationCache.set(source, cached);
    return cached;
  }

  const parser = new Parser(source, undefined, functions);
  const ast = parser.parse();
  const dependencies = [...parser.dependencies];
  Object.freeze(dependencies);
  const expression: LocalExpression = Object.freeze({
    source,
    dependencies,
    evaluate: (env: Record<string, LocalValue>, stage?: TransformStage) => evalAst(ast, env, stage),
    inferType: (env: Record<string, LocalValueKind>) => inferAst(ast, env),
  });

  dependencyOffsetTable.set(expression, parser.dependencyOffsets);
  if (functions) return expression;
  if (compilationCache.size >= CACHE_LIMIT) {
    const oldest = compilationCache.keys().next().value;
    if (oldest !== undefined) compilationCache.delete(oldest);
  }
  compilationCache.set(source, expression);
  return expression;
}

type TemplatePart =
  | { kind: 'text'; value: string }
  | { kind: 'expression'; source: string; start: number };

function checkTemplate(template: string): void {
  if (typeof template !== 'string') {
    throw new LocalExpressionError('expression-interpolation', 'Interpolation template must be a string.', 0);
  }
  if (template.length > MAX_TEMPLATE_LENGTH) {
    throw new LocalExpressionError('expression-budget', `Interpolation template exceeds the ${MAX_TEMPLATE_LENGTH}-character limit.`, 0);
  }
}

function splitTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let cursor = 0;
  for (;;) {
    const open = template.indexOf('{{', cursor);
    if (open < 0) {
      if (cursor < template.length) parts.push({ kind: 'text', value: template.slice(cursor) });
      break;
    }
    if (open > cursor) parts.push({ kind: 'text', value: template.slice(cursor, open) });
    let i = open + 2;
    let quote = '';
    let closed = false;
    while (i < template.length) {
      const char = template[i];
      if (quote) {
        if (char === '\\') { i += 2; continue; }
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '{' && template[i + 1] === '{') {
        throw new LocalExpressionError('expression-interpolation', 'Interpolations cannot be nested.', i);
      } else if (char === '}' && template[i + 1] === '}') {
        closed = true;
        break;
      }
      i += 1;
    }
    if (!closed) throw new LocalExpressionError('expression-interpolation', 'Interpolation is missing }}.', open);
    const source = template.slice(open + 2, i);
    if (!source.trim()) throw new LocalExpressionError('expression-empty', 'Interpolation expression is empty.', open + 2);
    parts.push({ kind: 'expression', source, start: open + 2 });
    cursor = i + 2;
  }
  return parts;
}

function withOffset<T>(offset: number, run: () => T): T {
  try { return run(); } catch (error) {
    if (error instanceof LocalExpressionError) throw new LocalExpressionError(error.code, error.message, offset + error.offset);
    throw error;
  }
}

function renderScalar(value: LocalValue, offset: number): string {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new LocalExpressionError('expression-value', 'Cannot display a non-finite number.', offset);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  throw new LocalExpressionError(
    'expression-type',
    Array.isArray(value)
      ? 'Cannot insert an array as text; convert it with a function such as len first.'
      : 'Cannot display this value as text.',
    offset,
  );
}

function renderParts(parts: TemplatePart[], env: Record<string, LocalValue>, stage?: TransformStage): string {
  const chunks: string[] = [];
  let length = 0;
  for (const part of parts) {
    const chunk = part.kind === 'text'
      ? part.value
      : renderScalar(withOffset(part.start, () => compileExpression(part.source).evaluate(env, stage)), part.start);
    if ((length += chunk.length) > MAX_STRING_LENGTH) {
      throw new LocalExpressionError('expression-budget', 'Interpolation result exceeds the length limit.', 0);
    }
    chunks.push(chunk);
  }
  return chunks.join('');
}

/** Render a template to scalar text. Arrays are rejected rather than serialized. */
export function interpolate(template: string, env: Record<string, LocalValue>, stage?: TransformStage): string {
  checkTemplate(template);
  return template.includes('{{') ? renderParts(splitTemplate(template), env, stage) : template;
}

/** Evaluate a single-interpolation template preserving its type; mixed templates return text. */
export function expressionValue(template: string, env: Record<string, LocalValue>, stage?: TransformStage): LocalValue {
  checkTemplate(template);
  if (!template.includes('{{')) return template;
  const parts = splitTemplate(template);
  const expressions = parts.filter((part): part is Extract<TemplatePart, { kind: 'expression' }> => part.kind === 'expression');
  if (expressions.length === 0) return template;
  if (expressions.length === 1 && parts.every(part => part.kind === 'expression' || !part.value.trim())) {
    const part = expressions[0];
    return withOffset(part.start, () => compileExpression(part.source).evaluate(env, stage));
  }
  return renderParts(parts, env, stage);
}

/** Binding keys read by `{{ }}` expressions in first-occurrence order. */
export function templateDependencies(template: string, read: (source: string) => LocalExpression = compileExpression): string[] {
  checkTemplate(template);
  if (!template.includes('{{')) return [];
  const dependencies = new Set<string>();
  for (const part of splitTemplate(template)) {
    if (part.kind === 'expression') {
      for (const name of withOffset(part.start, () => read(part.source)).dependencies) dependencies.add(name);
    }
  }
  return [...dependencies];
}

export {
  LocalExpressionError, BUILTIN_SET, CONSTANTS, FORBIDDEN_NAMES, VALID_KINDS, RESERVED_NAMES,
  MAX_AST_NODES, MAX_PARSE_DEPTH, MAX_AST_DEPTH, MAX_EVAL_STEPS, MAX_EVAL_DEPTH, MAX_STRING_LENGTH,
  MAX_TRANSFORM_DEPTH, MAX_TRANSFORM_ITERATIONS, MAX_TRANSFORM_WORK, MAX_TRANSFORM_STAGE_WORK,
  arrayValueProblem, localValueBudgetIssue, localValueBudgetError,
} from './values';
export type { BuiltinName } from './values';
export { createTransformStage } from './transform-budget';
export type { TransformStage } from './transform-budget';
