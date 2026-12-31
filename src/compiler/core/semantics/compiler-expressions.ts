import type { CompileState } from './compiler-services';
import { semanticTask } from './compiler-services';
import {
  expressionEnv,
  fullInterpolation,
  scanInterpolations,
  singleFullInterpolation,
  suggestName,
  typeName,
} from './compiler-values';
import { compileExpression, expressionDependencyOffset, LocalExpressionError, type LocalExpression } from '../../../local/evaluation/expression/compile';
import { datasetName } from '../../../local/evaluation/expression/internal-names';
import type { LocalBinding, LocalDocument, LocalNode, LocalValue, LocalValueKind } from '../../../local/types';
import { decodedAttribute, readTagAt } from '../../../local/source/authoring-syntax';
import { walkLocalNodes } from '../../../local/source/source-context';
import { kernelRules, type KernelRule } from '../../../contracts/component-kernel';
import { isKernelAnchorId, kernelNavigationIssues, type KernelNavigationTarget } from '../../../local/configuration/kernel-value-rules';
import { createHeadingAnchors } from '../../../local/parsing/heading-anchors';
import type { AttrMap, AttrState } from './compiler-structure';
import { MAX_LOCAL_DATA_TABLE_ROWS } from '../../../contracts/limits';
import type { ReportForNode } from './compiler-embedding';

const PROP_EXPECTED: Partial<Record<string, 'number' | 'boolean' | 'string' | 'table'>> = {
  number: 'number',
  boolean: 'boolean',
  enum: 'string',
  table: 'table',
};

const isTransformError = (error: LocalExpressionError): boolean =>
  error.code.startsWith('local.transform.') || error.code === 'local.budget.transform';

function reportExpressionError(
  report: CompileState['report'],
  source: string,
  error: unknown,
  base: number,
  structured: boolean,
): void {
  if (error instanceof LocalExpressionError) {
    const offset = Number.isFinite(error.offset) ? error.offset : 0;
    const transform = isTransformError(error);
    const code = transform ? error.code : `local.expression.${error.code || 'invalid'}`;
    if (transform || structured) {
      report(code, `Expression error: ${error.message}`, base + offset, undefined, {
        key: 'local.expression.error',
        params: {
          detail: error.message,
          code: transform ? error.code : error.code || 'invalid',
          near: source.slice(Math.max(base, base + error.offset - 16), base + error.offset + 24),
        },
      });
    } else {
      report(code, `Expression error: ${error.message}`, base + offset);
    }
    return;
  }
  const detail = error instanceof Error ? error.message : String(error);
  if (structured) {
    report('local.expression.invalid', { key: 'local.expression.error', params: { detail, code: 'invalid' } }, base, undefined);
  } else {
    report('local.expression.invalid', `Expression error: ${detail}`, base);
  }
}

function checkExpression(
  state: CompileState,
  report: CompileState['report'],
  expression: string,
  base: number,
  env: Record<string, LocalValueKind>,
  infer: boolean,
  structured: boolean,
  attribute?: { node: LocalNode; name: string; segment?: number },
): { compiled: LocalExpression; kind: LocalValueKind | null } | null {
  if (!expression.trim()) {
    if (structured) report('local.expression.empty', { key: 'local.expression.empty' }, base, undefined);
    else report('local.expression.empty', 'Interpolation expression cannot be empty.', base);
    return null;
  }
  let compiled: LocalExpression;
  try {
    compiled = state.semantic?.expression(expression) ?? compileExpression(expression);
  } catch (error) {
    reportExpressionError(report, state.source, error, base, structured);
    return null;
  }
  let names: string[] | undefined;
  let missing = false;
  for (const dependency of compiled.dependencies) {
    if (Object.hasOwn(env, dependency)) continue;
    missing = true;
    const dataset = datasetName(dependency);
    if (dataset !== undefined) {
      const start = base + (expressionDependencyOffset(compiled, dependency) ?? 0);
      const range = attribute && authoredDatasetRange(state.source, attribute, compiled, dependency);
      report('local.dataset.unknown', { key: 'dataset.unknown', params: { name: dataset } }, range?.start ?? start, range?.end ?? start + dataset.length);
      continue;
    }
    const suggestion = suggestName(dependency, names ??= Object.keys(env));
    const at = base + Math.max(0, expression.indexOf(dependency));
    if (structured) {
      report('local.binding.unknown', suggestion
        ? { key: 'local.binding.unknown.suggestion', params: { name: dependency, suggestion } }
        : { key: 'local.binding.unknown', params: { name: dependency } }, at, undefined);
    } else {
      report('local.binding.unknown', `Reference to undeclared parameter ${dependency}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`, at);
    }
  }
  if (missing || !infer) return { compiled, kind: null };
  try {
    const kind = state.semantic ? state.semantic.infer(compiled, env) : compiled.inferType(env);
    return { compiled, kind };
  } catch (error) {
    reportExpressionError(report, state.source, error, base, structured);
    return null;
  }
}

export function validateExpressions(
  state: CompileState, rejectAttribute?: (node: LocalNode) => void, reportForNode?: ReportForNode,
  interpolations?: readonly LocalNode[],
): void {
  let env: ReturnType<typeof expressionEnv> | undefined;
  let attributeOwner: LocalNode | undefined;
  let reportInterpolation: CompileState['report'] | undefined;
  let reportTask = state.report;
  const report: CompileState['report'] = (code, ...args) => {
    if (reportInterpolation) reportInterpolation(code, ...args);
    else if (attributeOwner && rejectAttribute && !code.includes('budget')) rejectAttribute(attributeOwner);
    else reportTask(code, ...args);
  };

  const validate = (
    expression: string,
    base: number,
    expected: 'text' | 'number' | 'boolean' | 'string' | 'table',
    attribute?: { node: LocalNode; name: string; segment?: number },
  ): LocalValueKind | null => {
    const checked = checkExpression(state, report, expression, base, env ??= expressionEnv(state), true, true, attribute);
    const kind = checked?.kind ?? null;
    if (kind === null) return null;
    if (expected === 'text') {
      if (kind === 'array' || kind === 'number-array' || kind.startsWith('table:') || kind.startsWith('record:')) {
        report('local.type', { key: 'local.type.array' }, base, undefined);
      }
    } else if (expected === 'table') {
      if (!kind.startsWith('table:')) {
        report('local.type', { key: 'local.type.table', params: { kind: typeName(kind) } }, base, undefined);
      }
    } else if (kind !== expected) {
      report('local.type', { key: `local.type.${expected}`, params: { kind: typeName(kind) } }, base, undefined);
    }
    return kind;
  };

  for (const node of interpolations ?? walkLocalNodes(state.nodes)) {
    if (node.type !== 'interpolation') continue;
    const kind = semanticTask(state, 'interpolation', node, taskReport => {
      reportTask = taskReport;
      const raw = state.source.slice(node.range.start + 2, Math.max(node.range.start + 2, node.range.end - 2));
      const value = node.value ?? '';
      reportInterpolation = reportForNode?.(node);
      return validate(value, node.range.start + 2 + Math.max(0, raw.indexOf(value)), 'text');
    }, [node.value]);
    state.expressionKinds.set(node.id, kind);
  }

  reportInterpolation = undefined;
  for (const entry of state.entries) {
    if (entry.name === 'computed' || entry.name === 'const') continue;
    if (!Object.values(entry.node.attrs ?? {}).some(value => value.includes('{{'))
      && !kernelRules(entry.kernel).some(rule => rule.kind === 'require-full-interpolation')) continue;
    semanticTask(state, 'attribute-expressions', entry.node, taskReport => {
      reportTask = taskReport;
      attributeOwner = entry.node;
      const attrs = state.attrs.get(entry.node.id) ?? {};
      const scoped = new Set<string>();
      const fullRequired = new Set<string>();
      for (const rule of kernelRules(entry.kernel)) {
        if (rule.kind === 'scoped-expressions') for (const name of rule.attributes) scoped.add(name);
        else if (rule.kind === 'row-values') { scoped.add(rule.rows); scoped.add(rule.key); }
        else if (rule.kind === 'validation-rule') scoped.add(rule.when);
        else if (rule.kind === 'require-full-interpolation') for (const name of rule.attributes) fullRequired.add(name);
      }
      for (const [name, info] of Object.entries(attrs)) {
        const prop = entry.kernel.props[name];
        if (!prop || prop.static || scoped.has(name)) continue;
        const attribute = { node: entry.node, name };
        if (prop.kind === 'string') {
          if (entry.node.literalAttributes || entry.node.macroLiteralAttrs?.includes(name)) continue;
          if (prop.dynamic) {
            if (info.dynamic) validate(info.expression ?? '', info.expressionOffset ?? info.offset, 'string', attribute);
            continue;
          }
          if (!info.raw.includes('{{')) continue;
          const scanned = scanInterpolations(info.raw);
          for (const offset of scanned.unterminated) report('local.interpolation', { key: 'local.interpolation.unclosed' }, info.offset + offset, undefined);
          for (const [index, segment] of scanned.segments.entries()) {
            validate(segment.expression, info.offset + segment.start, 'text', { ...attribute, segment: index });
          }
          continue;
        }
        const expected = PROP_EXPECTED[prop.kind];
        if (info.dynamic && expected) validate(info.expression ?? '', info.expressionOffset ?? info.offset, expected, attribute);
      }
      for (const name of fullRequired) {
        const info = attrs[name];
        if (entry.node.literalAttributes && (entry.definition?.id === 'rhemlet/if' || entry.definition?.id === 'rhemlet/else')
          && name === 'when' && typeof info?.value === 'boolean') continue;
        if (info && !singleFullInterpolation(info.raw)) {
          report('local.attribute.interpolation', { key: 'local.attribute.interpolation', params: { name, component: entry.name } }, info.offset, undefined);
        }
      }
    }, [entry.name]);
  }
}

function navigationHeadingSlugs(
  state: CompileState,
  bindings: Record<string, LocalBinding>,
  initialState: Record<string, LocalValue>,
): ReadonlySet<string> {
  const document: LocalDocument = {
    syntax: 'local', source: state.source, nodes: state.nodes, initialState, bindings,
    ...(Object.keys(state.computations).length ? { computations: state.computations } : {}),
  };
  const namespace = '__local_core_check__';
  const slugs = new Set<string>();
  for (const id of createHeadingAnchors(document, namespace, false).ids.values()) slugs.add(id.slice(namespace.length + 1));
  return slugs;
}

/** Validate static navigation targets and explicit anchor uniqueness. */
export function validateNavigation(
  state: CompileState,
  bindings: Record<string, LocalBinding>,
  initialState: Record<string, LocalValue>,
  reportForNode?: ReportForNode,
): void {
  let headingSlugs: ReadonlySet<string> | undefined;
  let explicit: Set<string> | undefined;
  let targets: KernelNavigationTarget[] | undefined;
  let targetOwners: Map<number, LocalNode> | undefined;
  for (const entry of state.entries) {
    let anchorAttribute: string | undefined;
    let targetAttribute: string | undefined;
    for (const rule of kernelRules(entry.kernel)) {
      if (rule.kind === 'anchor') anchorAttribute ??= rule.id;
      else if (rule.kind === 'navigation') targetAttribute ??= rule.target;
      if (anchorAttribute !== undefined && targetAttribute !== undefined) break;
    }
    if (anchorAttribute === undefined && targetAttribute === undefined) continue;
    const attrs = state.attrs.get(entry.node.id);
    if (!attrs) continue;
    const anchor = anchorAttribute === undefined ? undefined : attrs[anchorAttribute];
    if (anchor) {
      const report = reportForNode?.(entry.node) ?? state.report;
      const id = typeof anchor.value === 'string' ? anchor.value : '';
      if (!id || !isKernelAnchorId(id)) {
        report('local.anchor.id', { key: 'local.anchor.id', params: { id } }, anchor.offset, undefined);
      } else {
        explicit ??= new Set();
        if (explicit.has(id)) report('local.anchor.duplicate', { key: 'local.anchor.duplicate', params: { id } }, anchor.offset, undefined);
        else explicit.add(id);
        headingSlugs ??= navigationHeadingSlugs(state, bindings, initialState);
        if (headingSlugs.has(id)) report('local.anchor.duplicate', { key: 'local.anchor.heading-collision', params: { id } }, anchor.offset, undefined);
      }
    }
    const target = targetAttribute === undefined ? undefined : attrs[targetAttribute];
    if (target) {
      if (reportForNode) (targetOwners ??= new Map()).set(target.offset, entry.node);
      (targets ??= []).push({ name: entry.name, target: typeof target.value === 'string' ? target.value : '', offset: target.offset });
    }
  }
  if (!targets) return;
  headingSlugs ??= navigationHeadingSlugs(state, bindings, initialState);
  for (const issue of kernelNavigationIssues(targets, explicit ?? new Set(), headingSlugs)) {
    const owner = targetOwners?.get(issue.start);
    const report = owner && reportForNode ? reportForNode(owner) : state.report;
    report(issue.code, issue.message, issue.start, issue.end, { key: issue.key, ...(issue.params ? { params: issue.params } : {}) });
  }
}

export function authoredDatasetRange(
  source: string,
  attribute: { node: LocalNode; name: string; segment?: number },
  expression: LocalExpression,
  dependency: string,
): { start: number; end: number } | undefined {
  const name = datasetName(dependency);
  if (name === undefined) return undefined;
  const tag = readTagAt(source, attribute.node.range.start);
  const range = tag?.attrs.find(item => item.name === attribute.name)?.valueRange;
  if (!range) return undefined;
  const decoded = decodedAttribute(source, range);
  const authored = attribute.segment === undefined
    ? fullInterpolation(decoded.text)
    : scanInterpolations(decoded.text).segments[attribute.segment];
  if (!authored) return undefined;
  try {
    const original = authored.expression === expression.source ? expression : compileExpression(authored.expression);
    const offset = expressionDependencyOffset(original, dependency);
    if (offset === undefined) return undefined;
    return { start: decoded.offsets[authored.start + offset], end: decoded.offsets[authored.start + offset + name.length] };
  } catch {
    return undefined;
  }
}

/** Compile one expression against a caller-provided type environment. */
export function validateScopedExpression(
  state: CompileState,
  expression: string,
  base: number,
  env: Record<string, LocalValueKind>,
  infer: boolean,
  attribute: { node: LocalNode; name: string },
): { compiled: LocalExpression; kind: LocalValueKind | null } | null {
  return checkExpression(state, state.report, expression, base, env, infer, false, attribute);
}

/** Require a whole-value `{{ expression }}` attribute; returns its expression. */
export function fullExpressionAttribute(
  info: AttrState | undefined,
  code: string,
  component: string,
  attribute: string,
  state: CompileState,
): { expression: string; base: number } | null {
  if (!info) return null;
  const full = fullInterpolation(info.raw);
  if (!full) {
    state.report(code, `<${component}> ${attribute} must be exactly one {{ expression }} interpolation.`, info.offset, info.offset + info.raw.length);
    return null;
  }
  if (!full.expression) {
    state.report('local.expression.empty', 'Interpolation expression cannot be empty.', info.offset + full.start);
    return null;
  }
  return { expression: full.expression, base: info.offset + full.start };
}

export function dataTableMaxRows(attrs: AttrMap, rule: Extract<KernelRule, { kind: 'data-table' }>): number {
  const info = attrs[rule.maxRows];
  const fallback = Math.min(rule.defaultMaxRows, MAX_LOCAL_DATA_TABLE_ROWS);
  return info && !info.dynamic && typeof info.value === 'number' && Number.isInteger(info.value) && info.value > 0 && info.value <= MAX_LOCAL_DATA_TABLE_ROWS
    ? info.value
    : fallback;
}
