import type { LocalDocument, LocalNode, LocalValueKind } from '../../../local/types';
import { kernelRule, type KernelRule } from '../../../contracts/component-kernel';
import { usesGeneratedChart } from '../../../local/evaluation/choice-values';
import type { AttrMap, Entry, ReportDiagnostic } from './compiler-structure';
import { meaningful, parseNumberText, plainText, hasInterpolation, typeName } from './compiler-values';
import type { ReportForNode } from './compiler-embedding';
import { semanticBodyKey, semanticTask } from './compiler-services';
import type { SemanticGraph } from './semantic-graph';

type TableProjection = NonNullable<LocalDocument['tableShapes']>[string];

interface TableCompileState {
  readonly graph?: SemanticGraph;
  readonly macroExpansion?: boolean;
  readonly source: string;
  readonly entries: Entry[];
  readonly attrs: Map<string, AttrMap>;
  readonly tables: Map<string, LocalNode>;
  readonly tableShapes: Map<string, TableShape | null>;
  readonly selections: Map<string, string[]>;
  readonly expressionKinds: Map<string, LocalValueKind | null>;
  readonly report: ReportDiagnostic;
}

export interface TableShape {
  header: string[];
  rows: LocalNode[][];
}

function tableShape(table: LocalNode, state: Pick<TableCompileState, 'report'>, component: Entry): TableShape | null {
  const rows = (table.children ?? []).filter((node) => node.type === 'tableRow');
  if (!rows.length) {
    state.report('local.table.header', { key: 'local.table.header.missing', params: { name: component.name } }, table.range.start, table.range.end);
    return null;
  }
  const names: string[] = [];
  for (const cell of rows[0].children ?? []) {
    if (hasInterpolation(cell)) {
      state.report('local.table.header', { key: 'local.table.header.interpolation' }, cell.range.start, cell.range.end);
      return null;
    }
    const text = plainText(cell).trim();
    if (!text) {
      state.report('local.table.header', { key: 'local.table.header.empty' }, cell.range.start, cell.range.end);
      return null;
    }
    if (names.includes(text)) {
      state.report('local.table.header', { key: 'local.table.header.duplicate', params: { name: text } }, cell.range.start, cell.range.end);
      return null;
    }
    names.push(text);
  }
  if (!names.length) {
    state.report('local.table.header', { key: 'local.table.header.empty' }, table.range.start, table.range.end);
    return null;
  }
  const dataRows: LocalNode[][] = [];
  for (const row of rows.slice(1)) {
    const cells = row.children ?? [];
    if (cells.length !== names.length) {
      state.report('local.table.row', { key: 'local.table.row.mismatch', params: { header: names.length, row: cells.length } }, row.range.start, row.range.end);
      continue;
    }
    dataRows.push(cells);
  }
  return { header: names, rows: dataRows };
}

export const readDatasetTable = (table: LocalNode, entry: Entry, report: ReportDiagnostic): TableShape | null =>
  tableShape(table, { report }, entry);

function singleInterpolationKind(cell: LocalNode, state: TableCompileState): LocalValueKind | null | undefined {
  const kids = meaningful(cell.children);
  if (kids.length !== 1 || kids[0].type !== 'interpolation') return undefined;
  state.graph?.read('interpolation', kids[0].id);
  return state.expressionKinds.has(kids[0].id) ? state.expressionKinds.get(kids[0].id) : undefined;
}

function requireNumericColumn(shape: TableShape, column: number, state: TableCompileState, component: Entry): void {
  const name = shape.header[column];
  const timeline = kernelRule(component.kernel, 'timeline-table') !== undefined;
  shape.rows.forEach((row, rowIndex) => {
    const cell = row[column];
    if (!cell) return;
    const kids = meaningful(cell.children);
    if (kids.length === 1 && kids[0].type === 'interpolation') {
      const kind = singleInterpolationKind(cell, state);
      if (kind !== undefined && kind !== null && kind !== 'number') {
        state.report('local.chart.numeric', {
          key: timeline ? 'local.timeline.numeric.expression' : 'local.chart.numeric.expression',
          params: { name, row: rowIndex + 1, kind: typeName(kind) },
        }, cell.range.start, cell.range.end);
      }
      return;
    }
    const text = plainText(cell).trim();
    if (!text || parseNumberText(text) === null) {
      state.report('local.chart.numeric', {
        key: timeline ? 'local.timeline.numeric.plain' : 'local.chart.numeric.plain',
        params: { name, row: rowIndex + 1, value: text || 'empty' },
      }, cell.range.start, cell.range.end);
    }
  });
}

function checkNonNegativeColumns(
  shape: TableShape,
  columns: readonly number[],
  onNegative: (rowIndex: number, column: number, cell: LocalNode, value: number) => void,
): void {
  for (const column of columns) {
    if (column < 0) continue;
    shape.rows.forEach((row, rowIndex) => {
      const cell = row[column];
      if (!cell || meaningful(cell.children).length) return;
      const value = parseNumberText(plainText(cell).trim());
      if (value !== null && value < 0) onNegative(rowIndex, column, cell, value);
    });
  }
}

export function validateTables(document: TableCompileState, reportForNode?: ReportForNode): Map<string, TableProjection> {
  const projections = new Map<string, TableProjection>();
  for (const entry of document.entries) {
    if (entry.name === 'dataset' || !kernelRule(entry.kernel, 'single-table')) continue;
    if (usesGeneratedChart(entry.definition, document.attrs.get(entry.node.id)?.rows)) continue;
    const state = reportForNode ? { ...document, report: reportForNode(entry.node) } : document;
    const table = state.tables.get(entry.node.id);
    const projection = semanticTask(state, 'table', entry.node, report => {
      const task = { ...state, report };
      const shape = tableShapeFor(entry, task);
      if (!shape) return;
      const chart = kernelRule(entry.kernel, 'chart-table');
      const timeline = kernelRule(entry.kernel, 'timeline-table');
      if (chart) validateChart(entry, shape, task, chart);
      else if (timeline) validateTimeline(entry, shape, task, timeline);
      return Object.freeze({
        header: Object.freeze([...shape.header]),
        rowIds: Object.freeze(shape.rows.map((row) => Object.freeze(row.map((cell) => cell.id)))),
      });
    }, state.graph && table ? [table.id, semanticBodyKey(state, table)] : [], false);
    if (projection) projections.set(entry.node.id, projection);
  }
  return projections;
}

function tableShapeFor(entry: Entry, state: TableCompileState): TableShape | null {
  if (state.tableShapes.has(entry.node.id)) return state.tableShapes.get(entry.node.id) ?? null;
  const table = state.tables.get(entry.node.id);
  const shape = table ? tableShape(table, state, entry) : null;
  state.tableShapes.set(entry.node.id, shape);
  return shape;
}

export function attachTableShapes(document: LocalDocument, shapes: Map<string, TableProjection>): void {
  if (!shapes.size) return;
  const record: Record<string, TableProjection> = Object.create(null);
  for (const [id, shape] of shapes) record[id] = shape;
  document.tableShapes = Object.freeze(record);
}

/** Turn the `key` column of a table/chart into the stable selection options used by its optional `bind`. */
export function computeSelections(document: TableCompileState, reportForNode?: ReportForNode): void {
  for (const entry of document.entries) {
    const rule = kernelRule(entry.kernel, 'table-selection');
    if (!rule) continue;
    const state = reportForNode ? { ...document, report: reportForNode(entry.node) } : document;
    const attrs = state.attrs.get(entry.node.id) ?? {};
    const keyInfo = attrs[rule.key];
    if (!keyInfo || usesGeneratedChart(entry.definition, attrs.rows)) continue;
    const table = state.tables.get(entry.node.id);
    const selection = semanticTask(state, 'table-selection', entry.node, report => {
      const keyName = typeof keyInfo.value === 'string' ? keyInfo.value.trim() : '';
      if (!keyName) {
        report('local.selection.key', { key: 'local.selection.key.empty', params: { component: entry.name } }, keyInfo.offset, undefined);
        return [''];
      }
      const shape = tableShapeFor(entry, { ...state, report });
      if (!shape) return [''];
      const column = shape.header.indexOf(keyName);
      if (column < 0) {
        report('local.selection.key', { key: 'local.selection.key.missing-column', params: { component: entry.name, name: keyName } }, keyInfo.offset, undefined);
        return [''];
      }
      const values: string[] = [];
      const seen = new Set<string>();
      shape.rows.forEach((row, rowIndex) => {
        const cell = row[column];
        if (!cell) return;
        const params = { component: entry.name, name: keyName, row: rowIndex + 1 };
        if (hasInterpolation(cell)) {
          report('local.selection.key', { key: 'local.selection.key.interpolation', params }, cell.range.start, cell.range.end);
          return;
        }
        const text = plainText(cell).trim();
        if (!text) {
          report('local.selection.key', { key: 'local.selection.key.empty-cell', params }, cell.range.start, cell.range.end);
          return;
        }
        if (seen.has(text)) {
          report('local.selection.key', { key: 'local.selection.key.duplicate', params: { component: entry.name, name: keyName, value: text } }, cell.range.start, cell.range.end);
          return;
        }
        seen.add(text);
        values.push(text);
      });
      const initial = attrs.initial;
      if (initial && typeof initial.value === 'string' && initial.value !== '' && !values.includes(initial.value)) {
        report('local.initial.option', { key: 'local.selection.key.initial', params: { value: initial.value, component: entry.name, name: keyName } }, initial.offset, undefined);
      }
      return ['', ...values];
    }, state.graph && table ? [table.id, semanticBodyKey(state, table)] : []);
    state.selections.set(entry.node.id, selection);
  }
}

/** Validate chart `x` and `y` column references and return parsed y names. */
export function validateChartXY(
  header: readonly string[],
  xName: string,
  yRaw: string,
  xOffset: number,
  yOffset: number,
  report: ReportDiagnostic,
): string[] {
  if (xName && !header.includes(xName)) {
    report('local.chart.column', { key: 'local.chart.column.x-missing', params: { name: xName } }, xOffset, undefined);
  }
  const yNames = yRaw ? yRaw.split(',').map((name) => name.trim()).filter(Boolean) : [];
  if (yRaw && !yNames.length) report('local.chart.column', { key: 'local.chart.column.y-required' }, yOffset, undefined);
  for (const name of yNames) {
    if (!header.includes(name)) report('local.chart.column', { key: 'local.chart.column.y-missing', params: { name } }, yOffset, undefined);
  }
  return yNames;
}

function validateChart(
  entry: Entry,
  shape: TableShape,
  state: TableCompileState,
  rule: Extract<KernelRule, { kind: 'chart-table' }>,
): void {
  const attrs = state.attrs.get(entry.node.id) ?? {};
  const { start, end } = entry.node.range;
  const kind = typeof attrs[rule.chartKind]?.value === 'string' ? String(attrs[rule.chartKind].value) : 'bar';
  const header = shape.header;
  for (const name of header) {
    if (name.includes(',')) state.report('local.chart.column', { key: 'local.chart.column.comma', params: { name } }, start, end);
  }
  const xName = typeof attrs[rule.x]?.value === 'string' ? String(attrs[rule.x].value).trim() : '';
  const yRaw = typeof attrs[rule.y]?.value === 'string' ? String(attrs[rule.y].value).trim() : '';
  const yOffset = attrs[rule.y]?.offset ?? start;
  const yNames = validateChartXY(header, xName, yRaw, attrs[rule.x]?.offset ?? start, yOffset, state.report);

  let numeric: number[] = [];
  if (kind === 'donut' || kind === 'pie') {
    if (header.length < 2) {
      state.report('local.chart.column', { key: 'local.chart.column.donut-columns' }, start, end);
      return;
    }
    if (yNames.length === 1) {
      const index = header.indexOf(yNames[0]);
      if (index >= 0) numeric = [index];
    } else if (yNames.length > 1) {
      state.report('local.chart.column', { key: 'local.chart.column.donut-y' }, yOffset, undefined);
    } else if (header.length > 2) {
      state.report('local.chart.column', { key: 'local.chart.column.donut-need-y' }, start, end);
    } else {
      numeric = [1];
    }
  } else {
    const rawX = xName ? header.indexOf(xName) : 0;
    const xColumn = kind === 'scatter' ? rawX : Math.max(0, rawX);
    if (kind === 'scatter') {
      if (xColumn < 0) state.report('local.chart.column', { key: 'local.chart.column.scatter-x-missing', params: { name: xName } }, start, undefined);
      else requireNumericColumn(shape, xColumn, state, entry);
    }
    numeric = yNames.length
      ? yNames.map((name) => header.indexOf(name)).filter((index) => index >= 0)
      : header.map((_, index) => index).filter((index) => index !== xColumn);
    if (!numeric.length) {
      state.report('local.chart.column', { key: kind === 'scatter' ? 'local.chart.column.scatter-needs-numeric' : 'local.chart.column.needs-numeric' }, start, end);
    }
  }

  numeric = [...new Set(numeric)];
  for (const column of numeric) requireNumericColumn(shape, column, state, entry);
  if (kind === 'donut' || kind === 'pie') {
    checkNonNegativeColumns(shape, numeric, (rowIndex, _col, cell, value) => {
      state.report('local.chart.negative', { key: 'local.chart.negative', params: { row: rowIndex + 1, value } }, cell.range.start, cell.range.end);
    });
  }
}

function validateTimeline(
  entry: Entry,
  shape: TableShape,
  state: TableCompileState,
  rule: Extract<KernelRule, { kind: 'timeline-table' }>,
): void {
  const { start, end } = entry.node.range;
  const headers = rule.headerSets
    .map((set) => ({ title: set[0] ?? '', start: set[1] ?? '', duration: set[2] ?? '', notes: set[3] ?? '' }))
    .find((set) => shape.header.includes(set.title) && shape.header.includes(set.start) && shape.header.includes(set.duration));
  if (!headers) {
    state.report('local.timeline.header', { key: 'local.timeline.header.missing' }, start, end);
    return;
  }
  const allowed = new Set(Object.values(headers));
  for (const name of shape.header) {
    if (!allowed.has(name)) state.report('local.timeline.header', { key: 'local.timeline.header.column', params: { name } }, start, end);
  }
  const cols = [shape.header.indexOf(headers.start), shape.header.indexOf(headers.duration)];
  for (const column of cols) if (column >= 0) requireNumericColumn(shape, column, state, entry);
  checkNonNegativeColumns(shape, cols, (rowIndex, column, cell) => {
    state.report('local.timeline.value', { key: 'local.timeline.value.negative', params: { name: shape.header[column], row: rowIndex + 1 } }, cell.range.start, cell.range.end);
  });
}
