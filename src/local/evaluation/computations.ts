import { MAX_LOCAL_DIAGNOSTICS } from '../../contracts/limits';
import type { SemanticGraphPort } from '../../contracts/semantic-graph';
import type { LocalDiagnosticDetails } from '../configuration/diagnostics';
import type { LocalComputation, LocalDocument, LocalTable, LocalValue, LocalValueKind, SourceRange } from '../types';
import {
  compileExpression, createTransformStage, expressionDependencyOffset,
  localValueBudgetError, LocalExpressionError, MAX_TRANSFORM_STAGE_WORK, type LocalExpression,
} from './expression/compile';
import { currentMacroArgumentStage, declareEnvironmentKinds } from './expression/evaluation';
import { datasetName, isMacroArgument } from './expression/internal-names';
import type { TransformStage } from './expression/transform-budget';
import { structuredKind } from './structured';

export interface ComputationInput {
  name: string;
  kind: 'computed' | 'const';
  source: string;
  expressionOffset: number;
  authoredRange?: (offset: number) => SourceRange;
  documentCall?: {
    key: string;
    infer(env: Record<string, LocalValueKind>): LocalValueKind;
    report(error: unknown): void;
  };
  nodeId: string;
  range: { start: number; end: number };
  datasetRange?: (expression: LocalExpression, dependency: string) => SourceRange | undefined;
  value?: string[] | LocalTable;
}

export type ComputationReport = (
  code: string,
  message: string | LocalDiagnosticDetails,
  start: number,
  end?: number,
  details?: LocalDiagnosticDetails,
) => void;

export interface ResolvedComputations {
  computations: Record<string, LocalComputation>;
  kinds: Record<string, LocalValueKind>;
  order: string[];
  expressions: Map<string, LocalExpression>;
  constValues: Record<string, LocalValue>;
}

export interface ComputationEvaluation {
  values: Record<string, LocalValue>;
  environment: Record<string, LocalValue>;
}

function dependencyRange(input: ComputationInput, compiled: LocalExpression | undefined, dependency: string) {
  const at = (compiled ? expressionDependencyOffset(compiled, dependency) : undefined) ?? Math.max(0, input.source.indexOf(dependency));
  return input.authoredRange?.(at) ?? { start: input.expressionOffset + at, end: undefined };
}

function expressionError(report: ComputationReport, error: unknown, input: ComputationInput, code = 'local.expression'): void {
  const base = input.expressionOffset;
  if (error instanceof LocalExpressionError) {
    const at = Number.isFinite(error.offset) ? error.offset : 0;
    const range = input.authoredRange?.(at);
    const offset = range?.start ?? base + at;
    if (error.code.startsWith('local.transform.') || error.code === 'local.budget.transform') {
      report(error.code, `Expression error: ${error.message}`, offset, undefined, {
        key: 'local.expression.error', params: { detail: error.message, code: error.code },
      });
    } else {
      report(`${code}.${error.code || 'invalid'}`, `Expression error: ${error.message}`, offset, range?.end);
    }
    return;
  }
  report(`${code}.invalid`, `Expression error: ${error instanceof Error ? error.message : String(error)}`, base);
}

const normalizeError = (error: unknown): LocalExpressionError =>
  error instanceof LocalExpressionError
    ? error
    : new LocalExpressionError('expression-eval', error instanceof Error ? error.message : String(error), 0);

function graphOrder(names: string[], depsOf: (name: string) => string[]): { order: string[]; cyclic: string[] } {
  const present = new Set(names);
  const indegree = new Map(names.map(name => [name, 0]));
  const dependents = new Map<string, string[]>();
  for (const name of names) {
    for (const dep of depsOf(name)) {
      if (!present.has(dep)) continue;
      indegree.set(name, (indegree.get(name) ?? 0) + 1);
      const list = dependents.get(dep);
      if (list) list.push(name);
      else dependents.set(dep, [name]);
    }
  }
  const queue = names.filter(name => (indegree.get(name) ?? 0) === 0);
  const order: string[] = [];
  for (let head = 0; head < queue.length; head += 1) {
    const name = queue[head];
    order.push(name);
    for (const dependent of dependents.get(name) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) queue.push(dependent);
    }
  }
  const emitted = new Set(order);
  return { order, cyclic: names.filter(name => !emitted.has(name)) };
}

/** Topological order for already-validated computation metadata. */
export function orderComputations(computations: Readonly<Record<string, { dependencies: readonly string[] }>>) {
  const names = Object.keys(computations);
  const present = new Set(names);
  return graphOrder(names, name => computations[name]?.dependencies.filter(dep => present.has(dep)) ?? []);
}

export function resolveComputationGraph(
  inputs: ComputationInput[],
  controls: Record<string, LocalValueKind>,
  report: ComputationReport,
  externalNames: ReadonlySet<string> = new Set(),
  cache?: { expression(source: string): LocalExpression; infer(expression: LocalExpression, env: Record<string, LocalValueKind>): LocalValueKind },
  incremental?: SemanticGraphPort<ComputationReport>,
): ResolvedComputations {
  const expressions = new Map<string, LocalExpression>();
  const dependencies = new Map<string, string[]>();
  const byName = new Map<string, ComputationInput>();
  const names: string[] = [];
  const failed = new Set<string>();

  for (const input of inputs) {
    if (byName.has(input.name)) continue;
    byName.set(input.name, input);
    names.push(input.name);
  }
  const present = new Set(names);

  for (const name of names) {
    const input = byName.get(name)!;
    if (input.value !== undefined) { dependencies.set(name, []); continue; }
    try {
      const compiled = cache?.expression(input.source) ?? compileExpression(input.source);
      expressions.set(name, compiled);
      dependencies.set(name, [...compiled.dependencies]);
    } catch (error) {
      expressionError(report, error, input);
      failed.add(name);
    }
  }

  for (const name of names) {
    if (failed.has(name)) continue;
    for (const dep of dependencies.get(name) ?? []) {
      if (present.has(dep) || Object.hasOwn(controls, dep)) continue;
      const dataset = datasetName(dep);
      const input = byName.get(name)!;
      const compiled = expressions.get(name);
      const range = (dataset !== undefined && compiled ? input.datasetRange?.(compiled, dep) : undefined)
        ?? dependencyRange(input, compiled, dep);
      report(
        dataset === undefined ? 'local.computation.unknown' : 'local.dataset.unknown',
        dataset === undefined ? `Reference to undeclared parameter ${dep} in computation "${name}".` : { key: 'dataset.unknown', params: { name: dataset } },
        range.start,
        dataset === undefined ? range.end : range.end ?? range.start + dataset.length,
      );
      failed.add(name);
      break;
    }
  }

  const invalidConst = new Set<string>();
  for (const name of names) {
    const input = byName.get(name)!;
    if (failed.has(name) || input.kind !== 'const') continue;
    for (const dep of dependencies.get(name) ?? []) {
      const range = dependencyRange(input, expressions.get(name), dep);
      if (Object.hasOwn(controls, dep)) {
        report('local.computation.const', `Constant "${name}" cannot depend on ${externalNames.has(dep) ? 'external data' : 'control parameter'} "${dep}".`, range.start, range.end);
        invalidConst.add(name);
      } else if (present.has(dep) && byName.get(dep)!.kind === 'computed') {
        report('local.computation.const', `Constant "${name}" cannot depend on computed value "${dep}".`, range.start, range.end);
        invalidConst.add(name);
      }
    }
  }

  const { order, cyclic } = graphOrder(names, name => dependencies.get(name) ?? []);
  if (cyclic.length > 0) {
    const remaining = new Set(cyclic);
    const path: string[] = [];
    const seen = new Map<string, number>();
    let current = cyclic[0];
    while (!seen.has(current)) {
      seen.set(current, path.length);
      path.push(current);
      const next = (dependencies.get(current) ?? []).find(dep => remaining.has(dep));
      if (next === undefined) break;
      current = next;
    }
    const cycle = seen.has(current) ? path.slice(seen.get(current)!) : [cyclic[0]];
    const summary = cycle.slice(0, 12).join(' → ') + (cycle.length > 12 ? ' → …' : ` → ${cycle[0]}`);
    for (const name of cycle.slice(0, MAX_LOCAL_DIAGNOSTICS)) {
      const input = byName.get(name)!;
      report('local.computation.cycle', `Computation "${name}" is part of a dependency cycle: ${summary}.`, input.range.start, input.range.end);
    }
    for (const name of cyclic) failed.add(name);
  }

  for (const name of order) {
    const input = byName.get(name)!;
    if (failed.has(name) || input.kind !== 'const' || invalidConst.has(name)) continue;
    if ((dependencies.get(name) ?? []).some(dep => present.has(dep) && byName.get(dep)!.kind === 'const' && invalidConst.has(dep))) {
      report('local.computation.const', `Constant "${name}" indirectly depends on a value that is not a constant.`, input.expressionOffset);
      invalidConst.add(name);
    }
  }

  const kinds: Record<string, LocalValueKind> = {};
  const typeEnv: Record<string, LocalValueKind> = { ...controls };
  incremental?.sync('declared-input-kind', new Map(Object.entries(controls)));
  incremental?.removeOutputs('computed-kind', present);
  for (const name of order) {
    if (failed.has(name)) continue;
    if ((dependencies.get(name) ?? []).some(dep => failed.has(dep))) { failed.add(name); continue; }
    const input = byName.get(name)!;
    const compiled = expressions.get(name)!;
    try {
      const infer = () => input.documentCall ? input.documentCall.infer(typeEnv)
        : cache ? cache.infer(compiled, typeEnv) : compiled.inferType(typeEnv);
      const kind = input.value !== undefined
        ? (Array.isArray(input.value) ? 'array' : structuredKind(input.value))
        : incremental
          ? incremental.run(
              `computation-type:${name}`,
              [input.source, input.documentCall?.key, ...compiled.dependencies.map(dep => present.has(dep))],
              report,
              () => {
                for (const dep of compiled.dependencies) incremental.read(present.has(dep) ? 'computed-kind' : 'declared-input-kind', dep);
                return infer();
              },
            )
          : infer();
      kinds[name] = typeEnv[name] = kind;
      incremental?.write('computed-kind', name, kind);
    } catch (error) {
      if (input.documentCall) input.documentCall.report(error);
      else expressionError(report, error, input);
      failed.add(name);
    }
  }

  const constStage = createTransformStage();
  const constValues: Record<string, LocalValue> = {};
  const constEnv: Record<string, LocalValue> = {};
  declareEnvironmentKinds(constEnv, kinds);
  const failedConstRead = new Error('failed constant read');
  incremental?.removeOutputs('const-value', present);
  const markFailedConst = (name: string) => {
    failed.add(name);
    incremental?.write('const-value', name, failedConstRead);
    Object.defineProperty(constEnv, name, { enumerable: true, configurable: true, get() { throw failedConstRead; } });
  };
  for (const name of order) {
    const input = byName.get(name)!;
    if (failed.has(name) || input.kind !== 'const' || invalidConst.has(name)) continue;
    const compiled = expressions.get(name)!;
    try {
      let value: LocalValue;
      if (input.value !== undefined) value = input.value;
      else if (incremental) {
        const priorWork = constStage.work;
        const product = incremental.run(`constant:${name}`, [input.source], report, () => {
          for (const dep of compiled.dependencies) incremental.read('const-value', dep);
          const evaluated = compiled.evaluate(constEnv, constStage);
          return { value: evaluated, work: constStage.work - priorWork };
        }, cached => priorWork + cached.work <= MAX_TRANSFORM_STAGE_WORK);
        constStage.work = priorWork + product.work;
        value = product.value;
      } else value = compiled.evaluate(constEnv, constStage);
      const budget = localValueBudgetError(value);
      if (budget) {
        report('local.computation.budget', `Constant "${name}": ${budget}`, input.expressionOffset);
        markFailedConst(name);
        continue;
      }
      constValues[name] = constEnv[name] = Array.isArray(value) ? value.slice() : value;
      incremental?.write('const-value', name, value);
    } catch (error) {
      if (error === failedConstRead) { markFailedConst(name); continue; }
      const normalized = normalizeError(error);
      const offset = Number.isFinite(normalized.offset) ? normalized.offset : 0;
      const range = input.authoredRange?.(offset);
      report('local.computation.expression', `Constant "${name}" cannot be evaluated: ${normalized.message}`, range?.start ?? input.expressionOffset + offset, range?.end);
      markFailedConst(name);
    }
  }

  const computations: Record<string, LocalComputation> = {};
  for (const name of names) {
    const input = byName.get(name)!;
    if (failed.has(name) || kinds[name] === undefined) continue;
    computations[name] = {
      name, kind: input.kind, source: input.source, dependencies: [...(dependencies.get(name) ?? [])],
      type: kinds[name], nodeId: input.nodeId, range: { ...input.range },
      ...(input.kind === 'const' && Object.hasOwn(constValues, name) ? { value: constValues[name] } : {}),
    };
  }
  return { computations, kinds, order: order.filter(name => !failed.has(name)), expressions, constValues };
}

/** Compiled kinds of the controls and external values that computations read. */
export function documentInputKinds(document: Pick<LocalDocument, 'bindings' | 'externals'>): Record<string, LocalValueKind> {
  const kinds: Record<string, LocalValueKind> = {};
  for (const [name, { type }] of Object.entries(document.bindings)) kinds[name] = type;
  for (const [name, { type }] of Object.entries(document.externals ?? {})) kinds[name] = type;
  return kinds;
}

/** Evaluate `computed` declarations against a control snapshot. */
export function evaluateComputations(
  computations: Record<string, LocalComputation>,
  order: string[],
  expressions: Map<string, LocalExpression>,
  controls: Record<string, LocalValue>,
  constValues: Record<string, LocalValue>,
  unavailable: ReadonlyMap<string, LocalExpressionError> = new Map(),
  transactionStage?: TransformStage,
  inputKinds: Readonly<Record<string, LocalValueKind>> = {},
): ComputationEvaluation {
  const values: Record<string, LocalValue> = {};
  const stage = transactionStage ?? createTransformStage();
  const env: Record<string, LocalValue> = { ...controls };
  const kinds: Record<string, LocalValueKind> = { ...inputKinds };
  for (const [name, meta] of Object.entries(computations)) kinds[name] = meta.type;
  declareEnvironmentKinds(env, kinds);
  for (const [key, error] of unavailable) {
    Object.defineProperty(env, key, { enumerable: true, configurable: true, get() { throw error; } });
  }
  for (const [key, value] of Object.entries(constValues)) {
    if (datasetName(key) === undefined) values[key] = value;
    env[key] = value;
  }
  for (const name of order) {
    const meta = computations[name];
    const compiled = meta && meta.kind !== 'const' ? expressions.get(name) : undefined;
    if (!compiled) continue;
    const evaluate = (evaluationStage = stage) => {
      const value = compiled.evaluate(env, evaluationStage);
      const budget = localValueBudgetError(value);
      if (budget) throw new LocalExpressionError('expression-budget', budget, 0);
      return value;
    };
    if (isMacroArgument(name)) {
      let outcome: { value: LocalValue } | { error: LocalExpressionError } | undefined;
      Object.defineProperty(env, name, {
        get() {
          if (!outcome) {
            try { outcome = { value: evaluate(currentMacroArgumentStage() ?? stage) }; }
            catch (error) { outcome = { error: normalizeError(error) }; }
          }
          if ('error' in outcome) throw outcome.error;
          return outcome.value;
        },
      });
      continue;
    }
    try {
      values[name] = env[name] = evaluate();
    } catch (error) {
      const normalized = normalizeError(error);
      Object.defineProperty(env, name, { configurable: true, get() { throw normalized; } });
    }
  }
  return { values, environment: env };
}
