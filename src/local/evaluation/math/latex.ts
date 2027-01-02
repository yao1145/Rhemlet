import type { LocalValue, SourceRange } from '../../types';
import { evaluateAst, type Evaluation } from './evaluation';
import { LatexError, LatexParser, lex, MAX_EVAL_STEPS, MAX_SOURCE } from './syntax';

export interface LatexExpression {
  readonly source: string;
  dependencies: string[];
  evaluate(x: number, env: Record<string, LocalValue>, budget?: LatexEvaluationBudget): number;
}

export interface LatexEvaluationBudget { steps: number; limit: number }
export interface PlotPoint { x: number; y: number | null; t?: number; theta?: number }
export interface PlotSample { points: PlotPoint[]; endpoint: number | null }
export interface PlotSegmentPoint { x: number; y: number }
export type PlotFormulaKind = 'explicit' | 'parametric' | 'polar' | 'implicit';

export interface CompiledPlotFormula {
  kind: PlotFormulaKind;
  source: string;
  expression: LatexExpression;
  yExpression: LatexExpression | null;
  dependencies: string[];
}

export type Relation = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';
export type CallName = 'sin' | 'cos' | 'tan' | 'arcsin' | 'arccos' | 'arctan' | 'exp' | 'ln' | 'log' | 'min' | 'max' | 'sqrt';
export interface When { op: Relation; left: Ast; right: Ast }
export interface CaseBranch { value: Ast; when: When | null }

export type Ast =
  | { kind: 'number'; value: number; offset: number }
  | { kind: 'constant'; value: 'pi' | 'e'; offset: number }
  | { kind: 'variable'; name: string; offset: number }
  | { kind: 'unary'; op: '-' | '+'; operand: Ast; offset: number }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '^'; left: Ast; right: Ast; offset: number }
  | { kind: 'abs'; value: Ast; offset: number }
  | { kind: 'call'; name: CallName; args: Ast[]; base: Ast | null; power: Ast | null; offset: number }
  | { kind: 'cases'; branches: CaseBranch[]; offset: number };

export const MAX_IMPLICIT_GRID = 100;
export const MIN_IMPLICIT_GRID = 32;
export const implicitGridSize = (samples: number): number =>
  Math.max(MIN_IMPLICIT_GRID, Math.min(MAX_IMPLICIT_GRID, Math.floor(samples)));

function visitVariables(node: Ast, onVar: (node: Extract<Ast, { kind: 'variable' }>) => void): void {
  switch (node.kind) {
    case 'variable': onVar(node); return;
    case 'unary': visitVariables(node.operand, onVar); return;
    case 'binary': visitVariables(node.left, onVar); visitVariables(node.right, onVar); return;
    case 'abs': visitVariables(node.value, onVar); return;
    case 'call':
      if (node.base) visitVariables(node.base, onVar);
      if (node.power) visitVariables(node.power, onVar);
      for (const arg of node.args) visitVariables(arg, onVar);
      return;
    case 'cases':
      for (const branch of node.branches) {
        visitVariables(branch.value, onVar);
        if (branch.when) {
          visitVariables(branch.when.left, onVar);
          visitVariables(branch.when.right, onVar);
        }
      }
      return;
  }
}

function collectDependencies(node: Ast, exclude: readonly string[] = ['x']): string[] {
  const skip = new Set(exclude);
  const out = new Set<string>();
  visitVariables(node, v => { if (!skip.has(v.name)) out.add(v.name); });
  return [...out];
}

function astContainsVariable(node: Ast, name: string): boolean {
  let found = false;
  visitVariables(node, v => { if (v.name === name) found = true; });
  return found;
}

function collectAstReferences(source: string, ast: Ast, baseOffset: number, skip: ReadonlySet<string>) {
  const references: { name: string; range: SourceRange }[] = [];
  visitVariables(ast, node => {
    if (skip.has(node.name)) return;
    const start = baseOffset + node.offset;
    const end = source.startsWith('\\mathrm', node.offset)
      ? baseOffset + source.indexOf('}', node.offset) + 1
      : source[node.offset] === '\\' ? start + 1 + node.name.length : start + 1;
    references.push({ name: node.name, range: { start, end } });
  });
  return references;
}

/** Internal authoring support: only AST variable nodes represent plot reads. */
export function localLatexReferences(source: string): { name: string; range: SourceRange }[] {
  const trimmed = source.trim();
  const leading = source.length - source.trimStart().length;
  const sort = (refs: { name: string; range: SourceRange }[]) => refs.sort((a, b) => a.range.start - b.range.start);

  if (plotFormulaKind(trimmed) === 'polar') {
    compilePlotFormula(trimmed);
    const { right } = new LatexParser(trimmed, lex(trimmed), { allowY: true }).parseEquation();
    return sort(collectAstReferences(trimmed, right, leading, new Set(['theta'])));
  }

  const parametric = readParametricCases(trimmed);
  if (parametric) {
    const skip = new Set(['x', 'y', 't']);
    const refs = [
      { text: parametric.x, offset: parametric.xOffset },
      { text: parametric.y, offset: parametric.yOffset },
    ].flatMap(branch => {
      compileLatex(branch.text);
      return collectAstReferences(branch.text, new LatexParser(branch.text, lex(branch.text)).parseDocument(), leading + branch.offset, skip);
    });
    return sort(refs);
  }

  try {
    return sort(collectAstReferences(source, new LatexParser(source, lex(source)).parseDocument(), 0, new Set(['x', 'y'])));
  } catch (explicitError) {
    try {
      const equation = new LatexParser(source, lex(source), { allowY: true }).parseEquation();
      const skip = new Set(['x', 'y']);
      return sort([
        ...collectAstReferences(source, equation.left, 0, skip),
        ...collectAstReferences(source, equation.right, 0, skip),
      ]);
    } catch {
      throw explicitError;
    }
  }
}

const CACHE_LIMIT = 512;
const cache = new Map<string, LatexExpression>();

function buildExpression(source: string, ast: Ast, dependencies: string[]): LatexExpression {
  Object.freeze(dependencies);
  return Object.freeze({
    source,
    dependencies,
    evaluate(x: number, env: Record<string, LocalValue>, budget?: LatexEvaluationBudget): number {
      if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new LatexError('latex-variable', 'Plot input x must be a finite number.', 0);
      }
      const state: Evaluation = { x, env: env ?? {}, steps: budget?.steps ?? 0, limit: budget?.limit ?? MAX_EVAL_STEPS, depth: 0 };
      try { return evaluateAst(ast, state); } finally { if (budget) budget.steps = state.steps; }
    },
  });
}

function checkLatexSource(source: string): void {
  if (typeof source !== 'string') throw new LatexError('latex-syntax', 'Math source must be a string.', 0);
  if (source.length > MAX_SOURCE) throw new LatexError('latex-budget', 'Formula exceeds the length limit.', MAX_SOURCE);
}

export function compileLatex(source: string): LatexExpression {
  checkLatexSource(source);
  const cached = cache.get(source);
  if (cached) {
    cache.delete(source);
    cache.set(source, cached);
    return cached;
  }
  const ast = new LatexParser(source, lex(source)).parseDocument();
  const expression = buildExpression(source, ast, collectDependencies(ast, ['x']));
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(source, expression);
  return expression;
}

function topLevelEquals(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '=' && depth === 0) return i;
  }
  return -1;
}

function splitCasesRows(body: string, bodyOffset: number): { text: string; offset: number }[] {
  const rows: { text: string; offset: number }[] = [];
  let depth = 0, start = 0;
  const push = (end: number): void => {
    const raw = body.slice(start, end);
    const text = raw.trim();
    if (text) rows.push({ text, offset: bodyOffset + start + raw.length - raw.trimStart().length });
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '\\' && body[i + 1] === '\\' && depth === 0) { push(i); start = i + 2; i += 1; }
  }
  push(body.length);
  return rows;
}

function readParametricCases(source: string) {
  const match = /^\\begin\{cases\}([\s\S]*)\\end\{cases\}$/u.exec(source);
  if (!match) return null;
  const rows = splitCasesRows(match[1], match.index + '\\begin{cases}'.length);
  if (rows.length !== 2) return null;
  let x: { text: string; offset: number } | null = null;
  let y: { text: string; offset: number } | null = null;
  for (const row of rows) {
    const eq = topLevelEquals(row.text);
    if (eq < 0) return null;
    const left = row.text.slice(0, eq).trim();
    const rightRaw = row.text.slice(eq + 1);
    const right = rightRaw.trim();
    if (!right) return null;
    const entry = { text: right, offset: row.offset + eq + 1 + rightRaw.length - rightRaw.trimStart().length };
    if (left === 'x' && !x) x = entry;
    else if (left === 'y' && !y) y = entry;
    else return null;
  }
  return x && y ? { x: x.text, y: y.text, xOffset: x.offset, yOffset: y.offset } : null;
}

/** Cheap classification used before compiling and sampling a plot block. */
export function plotFormulaKind(source: string): PlotFormulaKind | null {
  const text = source.trim();
  if (!text) return null;
  if (/^\\begin\{cases\}/u.test(text)) return 'parametric';
  const eq = topLevelEquals(text);
  if (eq < 0) return null;
  const lhs = text.slice(0, eq).trim();
  if (lhs === 'r') return 'polar';
  if (lhs !== 'y') return 'implicit';
  try {
    return astContainsVariable(new LatexParser(text, lex(text), { allowY: true }).parseEquation().right, 'y') ? 'implicit' : 'explicit';
  } catch {
    return 'explicit';
  }
}

/** Classifies and compiles one explicit, parametric, polar, or implicit plot formula. */
export function compilePlotFormula(source: string): CompiledPlotFormula {
  checkLatexSource(source);
  const text = source.trim();
  if (!text) throw new LatexError('latex-empty', 'Formula is empty.', 0);

  const parametric = readParametricCases(text);
  if (parametric) {
    const usesX = (branch: string) => lex(branch).some(token => token.kind === 'letter' && token.value === 'x');
    if (usesX(parametric.x) || usesX(parametric.y)) {
      throw new LatexError('latex-variable', 'Parametric formulas use t and cannot read x.', 0);
    }
    const xExpression = compileLatex(parametric.x);
    const yExpression = compileLatex(parametric.y);
    const dependencies = [...new Set([...xExpression.dependencies, ...yExpression.dependencies].filter(n => n !== 't' && n !== 'x' && n !== 'y'))];
    return { kind: 'parametric', source: text, expression: xExpression, yExpression, dependencies };
  }

  const { left, right } = new LatexParser(text, lex(text), { allowY: true }).parseEquation();
  if (left.kind === 'variable' && left.name === 'r' && plotFormulaKind(text) === 'polar') {
    for (const name of ['x', 'y', 'r']) {
      if (astContainsVariable(right, name)) {
        throw new LatexError('latex-variable', `Polar formulas use theta and cannot read ${name}.`, right.offset);
      }
    }
    const dependencies = collectDependencies(right, ['x', 'theta']);
    return { kind: 'polar', source: text, expression: buildExpression(text, right, dependencies), yExpression: null, dependencies };
  }
  if (left.kind === 'variable' && left.name === 'y' && !astContainsVariable(right, 'y')) {
    const expression = compileLatex(text);
    return { kind: 'explicit', source: text, expression, yExpression: null, dependencies: expression.dependencies };
  }

  const ast: Ast = { kind: 'binary', op: '-', left, right, offset: left.offset };
  const dependencies = collectDependencies(ast, ['x', 'y']);
  return { kind: 'implicit', source: text, expression: buildExpression(text, ast, dependencies), yExpression: null, dependencies };
}

export { LatexError } from './syntax';
