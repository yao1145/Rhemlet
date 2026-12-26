import { rowKind } from '../../../local/evaluation/structured';
import { semanticBodyKey, semanticTask, type CompileState, type LocalCompilerPlotMath } from '../semantics/compiler-services';
import type { ReportForNode } from '../semantics/compiler-embedding';
import type { AttrMap, Entry } from '../semantics/compiler-structure';
import { validateChartXY } from '../semantics/compiler-tables';
import { kernelRule, type KernelRule } from '../../../contracts/component-kernel';
import {
  expressionEnv,
  fullInterpolation,
  meaningful,
  numberValue,
  singleFullInterpolation,
  staticAttributeString,
  suggestName,
  typeName,
} from '../semantics/compiler-values';
import { dataTableMaxRows, fullExpressionAttribute, validateScopedExpression } from '../semantics/compiler-expressions';
import {
  MAX_LOCAL_DATA_DOCUMENT_CELLS,
  MAX_LOCAL_DATA_DOCUMENT_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_PLOT_CURVES,
  MAX_LOCAL_PLOT_POINTS,
  MAX_LOCAL_VALIDATIONS,
} from '../../../contracts/limits';
import type { LocalNode, LocalValidation, LocalValueKind } from '../../../local/types';
import { parseValidationFields } from '../../../local/evaluation/validation';
import { usesDynamicOptions, usesGeneratedChart } from '../../../local/evaluation/choice-values';

function attributeReports(state: CompileState, owner: LocalNode, reject?: (node: LocalNode) => void): CompileState {
  if (!reject) return state;
  return { ...state, report: (code, ...args) => {
    if (code.includes('budget')) state.report(code, ...args);
    else reject(owner);
  } };
}

type ExpressionEnvironment = ReturnType<typeof expressionEnv>;
type RowItemKind = Extract<LocalValueKind, 'string' | 'number'> | NonNullable<ReturnType<typeof rowKind>>;

function rowEnvironments(state: CompileState) {
  let globalEnv: ExpressionEnvironment | undefined;
  let numberRows: ExpressionEnvironment | undefined;
  let stringRows: ExpressionEnvironment | undefined;
  return {
    global: () => globalEnv ??= expressionEnv(state),
    row(kind: RowItemKind): ExpressionEnvironment {
      if (kind !== 'string' && kind !== 'number') return expressionEnv(state, { item: kind, index: 'number' });
      return kind === 'number'
        ? numberRows ??= expressionEnv(state, { item: kind, index: 'number' })
        : stringRows ??= expressionEnv(state, { item: kind, index: 'number' });
    },
  };
}

const childComponents = (entry: Entry, name: string): LocalNode[] =>
  meaningful(entry.node.children).filter((kid) => (kid.type === 'component' || kid.type === 'hostComponent') && kid.name === name);

function resolveRowsScope(
  task: CompileState,
  entry: Entry,
  attrs: AttrMap,
  rowsAttr: string,
  env: ReturnType<typeof rowEnvironments>,
): { rowEnv: ExpressionEnvironment; rowsInferred: boolean } {
  const rows = fullExpressionAttribute(attrs[rowsAttr], 'local.data-table.rows', entry.name, rowsAttr, task);
  let itemKind: RowItemKind = 'string';
  let rowsInferred = false;
  if (rows) {
    const result = validateScopedExpression(task, rows.expression, rows.base, env.global(), true, { node: entry.node, name: rowsAttr });
    const record = result?.kind && rowKind(result.kind);
    if (record) { itemKind = record; rowsInferred = true; }
    else if (result?.kind === 'array') { itemKind = 'string'; rowsInferred = true; }
    else if (result?.kind === 'number-array') { itemKind = 'number'; rowsInferred = true; }
    else if (result && result.kind !== null) {
      task.report('local.data-table.rows', `<${entry.name}> ${rowsAttr} must evaluate to an array, but the expression evaluates to ${typeName(result.kind)}.`, rows.base);
    }
  }
  return { rowEnv: env.row(itemKind), rowsInferred };
}

function isEmptyOptionExpression(expression: string, document: CompileState): boolean {
  let current = expression.trim();
  const seen = new Set<string>();
  for (let depth = 0; depth < 16; depth += 1) {
    if (/^\[\s*\]$/.test(current)) return true;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(current) || seen.has(current)) return false;
    seen.add(current);
    document.graph?.read('option-alias', current);
    const computation = document.computations?.[current];
    if (!computation) return false;
    if (Array.isArray(computation.value) && computation.value.length === 0) return true;
    current = computation.source.trim();
  }
  return false;
}

/** Validate the dynamic `options` expression on choice controls. */
export function validateDynamicOptions(document: CompileState, reject?: (node: LocalNode) => void): void {
  let env: ExpressionEnvironment | undefined;
  for (const entry of document.entries) {
    if (!usesDynamicOptions(entry.definition)) continue;
    const attrs = document.attrs.get(entry.node.id) ?? {};
    if (attrs.options === undefined || !singleFullInterpolation(attrs.options.raw)) continue;
    semanticTask(attributeReports(document, entry.node, reject), 'dynamic-options', entry.node, report => {
      const state = { ...document, report };
      const options = fullExpressionAttribute(attrs.options, 'local.dynamic-options', entry.name, 'options', state);
      if (!options) return;
      const result = validateScopedExpression(state, options.expression, options.base, env ??= expressionEnv(document), true, { node: entry.node, name: 'options' });
      if (result && result.kind !== 'array' && !(result.kind === 'number-array' && isEmptyOptionExpression(options.expression, document))) {
        state.report('local.dynamic-options', { key: 'local.dynamic-options.type', params: { name: entry.name } }, options.base);
      }
    });
  }
}

/** Validate generated charts using `rows` + `<column>` children. */
export function validateGeneratedCharts(document: CompileState, reject?: (node: LocalNode) => void): void {
  const env = rowEnvironments(document);
  for (const entry of document.entries) {
    const attrs = document.attrs.get(entry.node.id) ?? {};
    if (!usesGeneratedChart(entry.definition, attrs.rows)) continue;
    semanticTask(attributeReports(document, entry.node, reject), 'generated-chart', entry.node, report => {
      const state = { ...document, report };
      const { start, end } = entry.node.range;
      const kids = meaningful(entry.node.children);
      const columns = childComponents(entry, 'column');
      if (columns.length < 1 || columns.length > MAX_LOCAL_DATA_TABLE_COLUMNS || columns.length !== kids.length) {
        state.report('local.structure.children', { key: 'local.structure.children.only', params: { name: 'chart', children: '<column>' } }, start, end);
      }
      const { rowEnv, rowsInferred } = resolveRowsScope(state, entry, attrs, 'rows', env);
      const labels: string[] = [];
      const stringColumns = new Map<string, LocalNode['range']>();
      for (const column of columns) {
        const columnAttrs = document.attrs.get(column.id) ?? {};
        if (columnAttrs.summary) state.report('local.data-table.column', 'Column summaries apply to generated tables.', columnAttrs.summary.offset);
        const label = columnAttrs.label;
        const labelText = String(label?.value ?? '').trim();
        if (label && !labelText) state.report('local.data-table.column', `<column> label cannot be empty.`, label.offset);
        if (labelText) {
          const at = label?.offset ?? column.range.start;
          if (labelText.includes(',')) state.report('local.chart.column', { key: 'local.chart.column.comma', params: { name: labelText } }, at, undefined);
          if (labels.includes(labelText)) state.report('local.table.header.duplicate', `Duplicate chart column label "${labelText}".`, at);
          else labels.push(labelText);
        }
        const value = fullExpressionAttribute(columnAttrs.value, 'local.data-table.value', 'column', 'value', state);
        if (!value) continue;
        const result = validateScopedExpression(state, value.expression, value.base, rowEnv, rowsInferred, { node: column, name: 'value' });
        if (result?.kind === 'string') stringColumns.set(labelText, column.range);
        else if (result && result.kind !== null && result.kind !== 'number' && result.kind !== 'null') {
          state.report('local.data-table.value', `<column> value must evaluate to a string, number or null, but it evaluates to ${typeName(result.kind)}.`, value.base);
        }
      }

      const keyName = staticAttributeString(entry, attrs, 'key')?.trim() ?? '';
      if (attrs.key && !keyName) state.report('local.selection.key', { key: 'local.selection.key.empty', params: { component: entry.name } }, attrs.key.offset);
      else if (keyName && !labels.includes(keyName)) state.report('local.selection.key', { key: 'local.selection.key.missing-column', params: { component: entry.name, name: keyName } }, attrs.key?.offset ?? start, undefined);
      const xName = staticAttributeString(entry, attrs, 'x')?.trim() ?? '';
      const yOffset = attrs.y?.offset ?? start;
      const yNames = validateChartXY(labels, xName, staticAttributeString(entry, attrs, 'y')?.trim() ?? '', attrs.x?.offset ?? start, yOffset, state.report);
      const kind = staticAttributeString(entry, attrs, 'kind') ?? 'bar';
      const sliceChart = kind === 'donut' || kind === 'pie';
      if (sliceChart) {
        if (labels.length < 2) state.report('local.chart.column', { key: 'local.chart.column.donut-columns' }, start, end);
        else if (yNames.length > 1) state.report('local.chart.column', { key: 'local.chart.column.donut-y' }, yOffset, undefined);
        else if (!yNames.length && labels.length > 2) state.report('local.chart.column', { key: 'local.chart.column.donut-need-y' }, start, end);
      } else if (!yNames.length && labels.length < 2) {
        state.report('local.chart.column', { key: 'local.chart.column.needs-numeric' }, start, end);
      }

      const xColumn = labels.includes(xName) ? xName : labels[0];
      const numericColumns = new Set(yNames.length ? yNames : sliceChart ? labels.slice(1, 2) : labels.filter(label => label !== xColumn));
      if (kind === 'scatter' && xColumn !== undefined) numericColumns.add(xColumn);
      for (const name of numericColumns) {
        const range = stringColumns.get(name);
        if (range) state.report('local.chart.numeric', { key: 'chart.generatedNumericExpression', params: { name } }, range.start, range.end);
      }
    }, document.graph ? [semanticBodyKey(document, entry.node)] : []);
  }
}

export function validateDataTables(document: CompileState, reject?: (node: LocalNode) => void): void {
  const dataTables: [Entry, Extract<KernelRule, { kind: 'data-table' }>][] = [];
  const generatedCharts: [Entry, number, number][] = [];
  for (const entry of document.entries) {
    const rule = kernelRule(entry.kernel, 'data-table');
    if (rule) { dataTables.push([entry, rule]); continue; }
    const attrs = document.attrs.get(entry.node.id) ?? {};
    if (!usesGeneratedChart(entry.definition, attrs.rows)) continue;
    const rawMaxRows = numberValue(entry, attrs, 'max-rows');
    const maxRows = rawMaxRows !== undefined && Number.isSafeInteger(rawMaxRows) && rawMaxRows > 0 && rawMaxRows <= MAX_LOCAL_DATA_TABLE_ROWS
      ? rawMaxRows : 100;
    generatedCharts.push([entry, maxRows, childComponents(entry, 'column').length]);
  }
  if (!dataTables.length && !generatedCharts.length) return;
  const env = rowEnvironments(document);
  let totalRows = 0;
  let totalCells = 0;
  let rowsBudgetReported = false;
  let cellsBudgetReported = false;
  const checkBudget = (state: CompileState, entry: Entry, rowBudget: number, cellBudget: number, rowMsg: string, cellMsg: string) => {
    if (!rowsBudgetReported && totalRows > rowBudget) {
      rowsBudgetReported = true;
      state.report('local.budget.data-table.rows', rowMsg, entry.node.range.start, entry.node.range.end);
    }
    if (!cellsBudgetReported && totalCells > cellBudget) {
      cellsBudgetReported = true;
      state.report('local.budget.data-table.cells', cellMsg, entry.node.range.start, entry.node.range.end);
    }
  };

  for (const [entry, rule] of dataTables) {
    const state = attributeReports(document, entry.node, reject);
    const attrs = state.attrs.get(entry.node.id) ?? {};
    const columns = childComponents(entry, rule.child);
    const maxRows = dataTableMaxRows(attrs, rule);
    const rowBudget = Math.min(rule.documentRows, MAX_LOCAL_DATA_DOCUMENT_ROWS);
    const cellBudget = Math.min(rule.documentCells, MAX_LOCAL_DATA_DOCUMENT_CELLS);
    totalRows += maxRows;
    totalCells += maxRows * Math.min(columns.length, Math.min(rule.maxColumns, MAX_LOCAL_DATA_TABLE_COLUMNS));
    checkBudget(
      state, entry, rowBudget, cellBudget,
      `The document's generated row budget exceeds ${rowBudget}; ${rule.maxRows} summed over every <${entry.name}> must stay within it.`,
      `The document's generated cell budget exceeds ${cellBudget}; ${rule.maxRows} multiplied by columns, summed over every <${entry.name}>, must stay within it.`,
    );

    semanticTask(state, 'generated-table', entry.node, report => {
      const task = { ...state, report };
      const { rowEnv, rowsInferred } = resolveRowsScope(task, entry, attrs, rule.rows, env);
      const rowAlign = fullExpressionAttribute(attrs['row-align'], 'local.data-table.row-align', entry.name, 'row-align', task);
      if (rowAlign) {
        const result = validateScopedExpression(task, rowAlign.expression, rowAlign.base, rowEnv, rowsInferred, { node: entry.node, name: 'row-align' });
        if (result && result.kind !== null && result.kind !== 'string') {
          task.report('local.data-table.row-align', `<${entry.name}> row-align must evaluate to a string, got ${typeName(result.kind)}.`, rowAlign.base);
        }
      }
      const key = fullExpressionAttribute(attrs[rule.key], 'local.data-table.key', entry.name, rule.key, task);
      if (key) {
        const result = validateScopedExpression(task, key.expression, key.base, rowEnv, rowsInferred, { node: entry.node, name: rule.key });
        if (result) {
          const deps = result.compiled.dependencies;
          if (!deps.includes('item')) task.report('local.data-table.key', `<${entry.name}> key must depend on item.`, key.base);
          for (const dep of deps) {
            if (dep === 'item') continue;
            if (dep === 'index') task.report('local.data-table.key', `<${entry.name}> key cannot depend on index; use a stable item identifier.`, key.base);
            else if (Object.hasOwn(env.global(), dep)) {
              task.report('local.data-table.key', `<${entry.name}> key cannot depend on global parameter "${dep}"; it must be derived from item only.`, key.base);
            }
          }
          if (result.kind !== null && result.kind !== 'string' && result.kind !== 'number') {
            task.report('local.data-table.key', `<${entry.name}> key must evaluate to a string or number, got ${typeName(result.kind)}.`, key.base);
          }
        }
      }
      for (const column of columns) {
        const columnAttrs = state.attrs.get(column.id) ?? {};
        const label = columnAttrs[rule.label];
        if (label && !String(label.value ?? '').trim()) task.report('local.data-table.column', `<${rule.child}> ${rule.label} cannot be empty.`, label.offset);
        const value = fullExpressionAttribute(columnAttrs[rule.childValue], 'local.data-table.value', rule.child, rule.childValue, task);
        if (!value) continue;
        const result = validateScopedExpression(task, value.expression, value.base, rowEnv, rowsInferred, { node: column, name: rule.childValue });
        if (entry.definition?.id === 'reactive-md/data-table' && entry.definition.replaces === undefined
          && (columnAttrs.summary?.value === 'sum' || columnAttrs.summary?.value === 'average') && result?.kind
          && result.kind !== 'number' && result.kind !== 'null') {
          task.report('local.data-table.value', 'A sum or average summary requires a numeric column.', columnAttrs.summary.offset);
        }
        if (result && (result.kind === 'array' || result.kind === 'number-array' || result.kind?.startsWith('table:') || result.kind?.startsWith('record:'))) {
          task.report('local.data-table.value', `<${rule.child}> ${rule.childValue} must be a scalar string, number, boolean or null, got ${typeName(result.kind)}.`, value.base);
        }
      }
    }, state.graph ? [semanticBodyKey(state, entry.node)] : []);
  }

  for (const [entry, maxRows, columnCount] of generatedCharts) {
    totalRows += maxRows;
    totalCells += maxRows * columnCount;
    checkBudget(
      attributeReports(document, entry.node, reject), entry, MAX_LOCAL_DATA_DOCUMENT_ROWS, MAX_LOCAL_DATA_DOCUMENT_CELLS,
      `The document's generated row budget exceeds ${MAX_LOCAL_DATA_DOCUMENT_ROWS}; generated charts and tables share it.`,
      `The document's generated cell budget exceeds ${MAX_LOCAL_DATA_DOCUMENT_CELLS}; generated charts and tables share it.`,
    );
  }
}

/** Validate `<validation>` rules and build their source-ordered metadata. */
export function validateValidations(document: CompileState, reject?: (node: LocalNode) => void): LocalValidation[] {
  const validations: LocalValidation[] = [];
  let declarations = 0;
  let budgetReported = false;
  let writable: string[] | undefined;
  let env: ExpressionEnvironment | undefined;

  for (const entry of document.entries) {
    const rule = kernelRule(entry.kernel, 'validation-rule');
    if (!rule) continue;
    const { node } = entry;
    const maxRules = Math.min(rule.max, MAX_LOCAL_VALIDATIONS);
    if (++declarations > maxRules) {
      if (!budgetReported) {
        budgetReported = true;
        document.report('local.validation.budget', `The document declares more than ${maxRules} validation rules; rules in hidden regions count too.`, node.range.start, node.range.end);
      }
      continue;
    }
    if (entry.parent && (entry.parent.kernel.form !== 'container' || kernelRule(entry.parent.kernel, 'data-table') !== undefined)) {
      document.report('local.validation.placement', `<${entry.name}> can appear in normal prose or a container, but not inside inline content or a data table.`, node.range.start, node.range.end);
    }

    const validation = semanticTask(attributeReports(document, node, reject), 'validation', node, report => {
      const state = { ...document, report };
      const attrs = state.attrs.get(node.id) ?? {};
      let expression = '';
      let dependencies: string[] = [];
      const when = attrs[rule.when];
      if (when) {
        const full = fullInterpolation(when.raw);
        if (!full) {
          state.report('local.validation.when', `<${entry.name}> ${rule.when} must be exactly one {{ boolean }} interpolation.`, when.offset, when.offset + when.raw.length);
        } else if (full.expression) {
          expression = full.expression;
          const result = validateScopedExpression(state, expression, when.offset + full.start, env ??= expressionEnv(document), true, { node, name: rule.when });
          if (result) {
            dependencies = [...result.compiled.dependencies];
            if (result.kind !== null && result.kind !== 'boolean') {
              state.report('local.type', `Expected a boolean here, but the expression evaluates to ${typeName(result.kind)}.`, when.offset + full.start);
            }
          }
        }
      }

      const fieldsInfo = attrs[rule.fields];
      const fields = fieldsInfo ? parseValidationFields(fieldsInfo.raw) : [];
      if (fieldsInfo && !fields.length) {
        state.report('local.validation.fields', `<${entry.name}> requires at least one field name.`, fieldsInfo.offset, fieldsInfo.offset + fieldsInfo.raw.length);
      }
      const seen = new Set<string>();
      for (const field of fields) {
        const at = fieldsInfo?.offset ?? node.range.start;
        if (seen.has(field)) {
          state.report('local.validation.fields', `Duplicate field "${field}" in <${entry.name}> fields.`, at);
          continue;
        }
        seen.add(field);
        if (!Object.hasOwn(state.bindingKinds, field)) {
          const suggestion = suggestName(field, writable ??= Object.keys(document.bindingKinds));
          state.report('local.validation.fields', `Field "${field}" is not a public writable parameter.${suggestion ? ` Did you mean ${suggestion}?` : ''}`, at);
        }
      }
      if (!expression) return;
      return {
        expression,
        dependencies,
        message: typeof attrs[rule.message]?.value === 'string' ? String(attrs[rule.message].value) : '',
        fields: [...seen],
      };
    });
    if (validation) validations.push({ nodeId: node.id, ...validation, range: { ...node.range } });
  }
  return validations;
}

function plotSamples(entry: Entry, attrs: AttrMap, rule: Extract<KernelRule, { kind: 'plot-math' }>): number {
  const fallback = entry.kernel.props[rule.samples]?.default;
  return numberValue(entry, attrs, rule.samplesAlias) ?? numberValue(entry, attrs, rule.samples) ?? (typeof fallback === 'number' ? fallback : 200);
}

export function validatePlots(state: CompileState, reportForNode?: ReportForNode): void {
  let environment: ExpressionEnvironment | undefined;
  let compiledFormulas: Map<string, ReturnType<LocalCompilerPlotMath['compile']>> | undefined;
  let formulaKinds: Map<string, ReturnType<LocalCompilerPlotMath['kind']>> | undefined;
  let totalPoints = 0;
  let pointsBudgetExceeded = false;
  for (const entry of state.entries) {
    const rule = kernelRule(entry.kernel, 'plot-math');
    if (!rule) continue;
    const report = reportForNode?.(entry.node) ?? state.report;
    const { plotMath } = state;
    const { start, end } = entry.node.range;
    if (!plotMath) {
      report('local.capability.plot', { key: 'local.capability.plot' }, start, end);
      continue;
    }
    const attrs = state.attrs.get(entry.node.id) ?? {};
    const mathNodes = meaningful(entry.node.children).filter((node) => node.type === 'math');
    const samples = plotSamples(entry, attrs, rule);
    const curveLimit = Math.min(rule.curves, MAX_LOCAL_PLOT_CURVES);
    const pointLimit = Math.min(rule.points, MAX_LOCAL_PLOT_POINTS);
    if (mathNodes.length > curveLimit) {
      state.report('local.budget.plot.curves', { key: 'local.budget.plot.curves', params: { limit: curveLimit, count: mathNodes.length } }, start, end);
    }
    const recipes = mathNodes.map(node => (node.value ?? '').trim());
    const kindCache = formulaKinds ??= new Map();
    const kinds = recipes.map(recipe => {
      if (kindCache.has(recipe)) return kindCache.get(recipe)!;
      const kind = plotMath.kind(recipe);
      kindCache.set(recipe, kind);
      return kind;
    });
    const nextTotal = totalPoints + kinds.reduce((sum, kind) => sum + (kind === 'implicit' ? plotMath.gridSize(samples) ** 2 : samples), 0);
    if (!pointsBudgetExceeded && nextTotal > pointLimit) {
      state.report('local.budget.plot.points', { key: 'local.budget.plot.points', params: { limit: pointLimit } }, start, end);
      pointsBudgetExceeded = true;
    }
    totalPoints = Math.min(pointLimit + 1, nextTotal);
    if (mathNodes.length > curveLimit || pointsBudgetExceeded) continue;
    const formulaCache = compiledFormulas ??= new Map();
    for (let index = 0; index < mathNodes.length; index += 1) {
      const node = mathNodes[index];
      const recipe = recipes[index];
      if (kinds[index] === null) {
        report('local.math.formula', { key: 'local.math.formula.shape' }, node.range.start, node.range.end);
        continue;
      }
      semanticTask({ ...state, report }, 'plot-formula', node, report => {
        let compiled = formulaCache.get(recipe);
        try {
          if (compiled === undefined) {
            compiled = plotMath.compile(recipe);
            formulaCache.set(recipe, compiled);
          }
        } catch (error) {
          report('local.math', {
            key: 'local.math.compute',
            params: {
              detail: error instanceof Error ? error.message : String(error),
              code: error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'latex-syntax',
              near: recipe.slice(0, 120),
            },
          }, node.range.start, node.range.end);
        }
        if (!compiled) return;
        for (const dependency of compiled.dependencies) {
          if (dependency === 'x' || dependency === 'y' || (dependency === 't' && compiled.kind !== 'polar')) continue;
          const key = node.macroMathScope
            ? (Object.hasOwn(node.macroMathScope, dependency) ? node.macroMathScope[dependency] : undefined)
            : dependency;
          const env = environment ??= expressionEnv(state);
          if (key === undefined || !Object.hasOwn(env, key)) {
            report(node.macroMathScope ? 'local.macro.scope' : 'local.math.binding', { key: 'local.math.binding.unknown', params: { name: dependency } }, node.range.start, node.range.end);
          } else if (env[key] !== 'number') {
            report('local.math.binding', { key: 'local.math.binding.type', params: { name: dependency, kind: typeName(env[key]) } }, node.range.start, node.range.end);
          }
        }
      }, [recipe]);
    }
  }
}
