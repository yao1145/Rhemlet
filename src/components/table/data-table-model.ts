import { isRecord, isTable, records } from '../../local/evaluation/structured';
import type { LocalValue } from '../../contracts/runtime-types';
import {
  DEFAULT_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_VALUE_CHARACTERS,
} from '../../contracts/limits';
import {
  compileExpression,
  createTransformStage,
  type LocalExpression,
  type TransformStage,
} from '../../local/evaluation/expression/compile';
import { generatedRowKey } from '../../local/evaluation/choice-values';
import {
  formatCurrency,
  formatNumber,
  formatPercent,
  formatScientific,
} from '../../local/evaluation/expression/formatting';

type Localize = (english: string, chinese: string) => string;
type TableRuntime = { evaluate(expression: string): LocalValue };

/* --------------------------------------------------------------- failures */

export type DataTableFailure =
  | 'label'
  | 'columns'
  | 'max-rows'
  | 'rows'
  | 'rows-budget'
  | 'key'
  | 'text-budget';

export class DataTableFailureError extends Error {
  readonly failure: DataTableFailure;

  constructor(failure: DataTableFailure) {
    super(failure);
    this.name = 'DataTableFailureError';
    this.failure = failure;
  }
}

/* ------------------------------------------------------------------- types */

/** Display formats a generated column may declare. `plain` keeps source text. */
export const DATA_TABLE_COLUMN_FORMATS = ['plain', 'number', 'percent', 'scientific', 'currency'] as const;
export type DataTableColumnFormat = (typeof DATA_TABLE_COLUMN_FORMATS)[number];

/** Cell alignment for generated tables. `center` is the default. */
export const DATA_TABLE_ALIGNMENTS = ['left', 'center', 'right'] as const;
export type DataTableAlign = (typeof DATA_TABLE_ALIGNMENTS)[number];

/** A raw scalar kept alongside the display text for later chart consumption. */
export type DataTableCellValue = string | number | boolean | null;

export interface DataTableCell {
  /** False when evaluation or formatting failed; `text` stays empty. */
  ok: boolean;
  /** Display text: formatted for typed columns, plain otherwise. */
  text: string;
  /** Raw scalar value; never the formatted text. */
  value: DataTableCellValue;
  /** Finite numeric value when the raw value is a number, otherwise null. */
  numeric: number | null;
}

export interface DataTableRow {
  /** Internal encoded identity used as the React key and duplicate guard. */
  key: string;
  /** Scalar key exposed through the selection binding text. */
  keyValue: string | number;
  cells: DataTableCell[];
  /** Row-level alignment from the dynamic `row-align` expression, when valid. */
  align?: DataTableAlign | null;
}

export interface DataTableColumnSpec {
  label: string;
  value: string;
  summary?: 'sum' | 'average' | 'count';
  /** Static column alignment; overrides the row and table alignment. */
  align?: DataTableAlign;
  /** Defaults to `plain`. Unknown values fall back to plain text. */
  format?: DataTableColumnFormat;
  /** Fraction digit count, 0-20; each format applies its own default. */
  digits?: number;
  /** Three-letter uppercase currency code for `currency`; defaults to USD. */
  currency?: string;
  /** Supported `Intl` locale; defaults to en-US. */
  locale?: string;
}

export interface DataTableModel {
  columns: string[];
  rows: DataTableRow[];
  empty: boolean;
}

export type DataTableBuildResult =
  | { ok: true; model: DataTableModel }
  | { ok: false; failure: DataTableFailure };

export interface DataTableBuildOptions {
  readonly rows: readonly LocalValue[];
  readonly columns: readonly DataTableColumnSpec[];
  /** Required for selection tables; generated charts omit it and key by index. */
  readonly keyExpression?: string;
  /** Dynamic per-row alignment expression; evaluated with `item` and `index`. */
  readonly rowAlign?: string;
  /** Author text for the empty-state cell of a genuinely empty data source. */
  readonly emptyText?: string;
  readonly runtime: TableRuntime;
  readonly maxRows?: number;
  readonly budget?: number;
  /** Shared transform stage for every expression this build evaluates. */
  readonly stage?: TransformStage;
}

/* -------------------------------------------------------------- formatting */

const DEFAULT_FORMAT_DIGITS: Record<Exclude<DataTableColumnFormat, 'plain'>, number> = {
  number: 2,
  percent: 0,
  scientific: 2,
  currency: 2,
};

const FORMATTERS: Record<
  Exclude<DataTableColumnFormat, 'plain'>,
  (value: number, digits: number, locale: string, spec: DataTableColumnSpec) => string
> = {
  number: (value, digits, locale) => formatNumber(value, digits, locale),
  percent: (value, digits, locale) => formatPercent(value, digits, locale),
  scientific: (value, digits, locale) => formatScientific(value, digits, locale),
  currency: (value, digits, locale, spec) => formatCurrency(value, spec.currency ?? 'USD', digits, locale),
};

export function isDataTableColumnFormat(value: unknown): value is DataTableColumnFormat {
  return typeof value === 'string' && (DATA_TABLE_COLUMN_FORMATS as readonly string[]).includes(value);
}

const formatNumericCell = (format: Exclude<DataTableColumnFormat, 'plain'>, value: number, spec: DataTableColumnSpec) =>
  FORMATTERS[format](value, spec.digits ?? DEFAULT_FORMAT_DIGITS[format], spec.locale ?? 'en-US', spec);

/** Display a numeric value with a generated column format; null for plain. */
export function formatDataTableNumber(value: number, spec: DataTableColumnSpec): string | null {
  if (!spec.format || spec.format === 'plain') return null;
  try {
    return formatNumericCell(spec.format, value, spec);
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- helpers */

export const isValidDataTableMaxRows = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= MAX_LOCAL_DATA_TABLE_ROWS;

function scalarText(value: LocalValue): string | null {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return typeof value === 'boolean' ? String(value) : null;
}

interface EncodedDataTableKey {
  key: string;
  keyValue: string | number;
}

function encodeKey(value: LocalValue): EncodedDataTableKey | null {
  if (typeof value === 'string') return value === '' ? null : { key: `s:${value}`, keyValue: value };
  if (typeof value === 'number' && Number.isFinite(value)) {
    const keyValue = value === 0 ? 0 : value;
    return { key: `n:${keyValue}`, keyValue };
  }
  return null;
}

export const encodeDataTableKey = (value: LocalValue): string | null => encodeKey(value)?.key ?? null;

/** Public selection text for one row: the scalar key as a string. */
export const dataTableSelectionText = (row: DataTableRow): string => generatedRowKey(row.keyValue) ?? '';

/** Write a row's scalar key through the selection binding. */
export function writeDataTableSelection(row: DataTableRow, write: (value: string) => void): string {
  const value = dataTableSelectionText(row);
  write(value);
  return value;
}

/** Resolve the stored selection text to one row; unknown text selects nothing. */
export const selectedDataTableRow = (model: DataTableModel, stored: string): DataTableRow | null =>
  stored === '' ? null : model.rows.find((row) => dataTableSelectionText(row) === stored) ?? null;

function tryCompile(expression: string): LocalExpression | null {
  try {
    return compileExpression(expression);
  } catch {
    return null;
  }
}

function scopedEnvironment(
  runtime: TableRuntime,
  dependencies: readonly string[],
  locals: Record<string, LocalValue>,
): Record<string, LocalValue> {
  const environment: Record<string, LocalValue> = { ...locals };
  for (const name of dependencies) {
    if (Object.hasOwn(locals, name)) continue;
    Object.defineProperty(environment, name, {
      enumerable: true,
      configurable: true,
      get: () => runtime.evaluate(name),
    });
  }
  return environment;
}

function rowArrayProblem(rows: readonly LocalValue[]): DataTableFailure | null {
  if (rows.length === 0) return null;
  if (isRecord(rows[0])) return rows.every(isRecord) ? null : 'rows';
  const first = typeof rows[0];
  if (first !== 'string' && first !== 'number') return 'rows';
  return rows.every((item) => typeof item === first && (typeof item !== 'number' || Number.isFinite(item))) ? null : 'rows';
}

export function evaluateDataTableRows(
  runtime: TableRuntime,
  expression: string,
  stage?: TransformStage,
): LocalValue[] {
  const compiled = tryCompile(expression);
  if (!compiled) throw new DataTableFailureError('rows');
  let value: LocalValue;
  try {
    value = compiled.evaluate(scopedEnvironment(runtime, compiled.dependencies, {}), stage ?? createTransformStage());
  } catch {
    throw new DataTableFailureError('rows');
  }
  if (isTable(value)) return records(value);
  if (!Array.isArray(value) || rowArrayProblem(value)) throw new DataTableFailureError('rows');
  return value;
}

/* ------------------------------------------------------------------ build */

export function buildDataTableModel(options: DataTableBuildOptions): DataTableBuildResult {
  const { rows, columns, keyExpression, runtime } = options;
  const maxRows = options.maxRows ?? DEFAULT_LOCAL_DATA_TABLE_ROWS;
  const budget = options.budget ?? MAX_LOCAL_VALUE_CHARACTERS;
  const stage = options.stage ?? createTransformStage();

  if (!isValidDataTableMaxRows(maxRows)) return { ok: false, failure: 'max-rows' };
  if (columns.length < 1 || columns.length > MAX_LOCAL_DATA_TABLE_COLUMNS) return { ok: false, failure: 'columns' };
  const rowsProblem = rowArrayProblem(rows);
  if (rowsProblem) return { ok: false, failure: rowsProblem };
  if (rows.length > maxRows) return { ok: false, failure: 'rows-budget' };

  let keyed: LocalExpression | null = null;
  if (keyExpression !== undefined) {
    keyed = tryCompile(keyExpression);
    if (!keyed || keyed.dependencies.length !== 1 || keyed.dependencies[0] !== 'item') {
      return { ok: false, failure: 'key' };
    }
  }

  const compiledColumns = columns.map((spec) => ({ spec, expression: tryCompile(spec.value) }));
  const rowAlignment = options.rowAlign === undefined ? null : tryCompile(options.rowAlign);

  const evalRowAlign = (locals: Record<string, LocalValue>): DataTableAlign | null => {
    if (!rowAlignment) return null;
    try {
      const value = rowAlignment.evaluate(scopedEnvironment(runtime, rowAlignment.dependencies, locals), stage);
      return typeof value === 'string' && (DATA_TABLE_ALIGNMENTS as readonly string[]).includes(value)
        ? value as DataTableAlign
        : null;
    } catch {
      return null;
    }
  };

  let textLength = columns.reduce((sum, column) => sum + column.label.length, 0);
  if (rows.length === 0) {
    textLength += options.emptyText ? options.emptyText.length : Math.max('No rows'.length, '没有数据'.length);
  }
  if (textLength > budget) return { ok: false, failure: 'text-budget' };

  const charge = (length: number): void => {
    textLength += length;
    if (textLength > budget) throw new DataTableFailureError('text-budget');
  };
  const errorTextLength = Math.max('Cannot compute'.length, '无法计算'.length);
  const failCell = (value: DataTableCellValue = null, numeric: number | null = null): DataTableCell => {
    charge(errorTextLength);
    return { ok: false, text: '', value, numeric };
  };

  const seen = new Set<string>();
  const modelRows: DataTableRow[] = [];

  try {
    for (let index = 0; index < rows.length; index += 1) {
      const locals: Record<string, LocalValue> = { item: rows[index], index };
      const encoded = keyed === null
        ? { key: `i:${index}`, keyValue: index }
        : (() => { try { return encodeKey(keyed.evaluate(locals, stage)); } catch { return null; } })();
      if (!encoded) return { ok: false, failure: 'key' };
      if (keyed !== null) {
        if (seen.has(encoded.key)) return { ok: false, failure: 'key' };
        charge(encoded.key.length);
        seen.add(encoded.key);
      }

      const cells = compiledColumns.map(({ spec, expression }): DataTableCell => {
        if (!expression) return failCell();
        let value: LocalValue;
        try {
          value = expression.evaluate(scopedEnvironment(runtime, expression.dependencies, locals), stage);
        } catch {
          return failCell();
        }
        const plain = scalarText(value);
        if (plain === null) return failCell();
        const raw = value as DataTableCellValue;
        const numeric = typeof value === 'number' && Number.isFinite(value) ? value : null;
        const format = isDataTableColumnFormat(spec.format) ? spec.format : 'plain';
        let text = plain;
        if (format !== 'plain') {
          if (value === null || value === '') return { ok: true, text: '', value: raw, numeric: null };
          if (numeric === null) return failCell(raw);
          try {
            text = formatNumericCell(format, numeric, spec);
          } catch {
            return failCell(raw, numeric);
          }
        }
        charge(text.length);
        return { ok: true, text, value: raw, numeric };
      });

      const align = evalRowAlign(locals);
      modelRows.push({ key: encoded.key, keyValue: encoded.keyValue, cells, ...(align ? { align } : {}) });
    }
  } catch (error) {
    return { ok: false, failure: error instanceof DataTableFailureError ? error.failure : 'rows' };
  }

  return { ok: true, model: { columns: columns.map((column) => column.label), rows: modelRows, empty: rows.length === 0 } };
}

/* ------------------------------------------------------------------- view */

export interface DataTableSortState {
  readonly column: number;
  readonly direction: 'asc' | 'desc';
}

export interface DataTablePageOptions {
  readonly search?: string;
  readonly sort?: DataTableSortState | null;
  readonly page?: number;
  readonly pageSize?: number | null;
}

export interface DataTablePage {
  readonly rows: DataTableRow[];
  readonly filteredRows: readonly DataTableRow[];
  readonly numericColumns: boolean[];
  readonly total: number;
  readonly page: number;
  readonly pageCount: number;
  readonly pageSize: number | null;
  readonly sort: DataTableSortState | null;
  readonly searching: boolean;
}

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i].codePointAt(0) ?? 0) - (b[i].codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

const cellText = (cell: DataTableCell | undefined) => (cell?.ok ? cell.text : '');
const cellNumber = (cell: DataTableCell | undefined) => (cell?.ok && cell.numeric !== null ? cell.numeric : Number.NEGATIVE_INFINITY);

export function dataTableNumericColumns(model: DataTableModel): boolean[] {
  return model.columns.map((_label, column) => {
    let seen = false;
    for (const row of model.rows) {
      const cell = row.cells[column];
      if (!cell?.ok || cell.text === '') continue;
      if (cell.numeric === null) return false;
      seen = true;
    }
    return seen;
  });
}

/** Cycle one header through ascending, descending and source order. */
export const cycleDataTableSort = (current: DataTableSortState | null, column: number): DataTableSortState | null =>
  !current || current.column !== column
    ? { column, direction: 'asc' }
    : current.direction === 'asc' ? { column, direction: 'desc' } : null;

export function buildDataTablePage(model: DataTableModel, options: DataTablePageOptions = {}): DataTablePage {
  const numericColumns = dataTableNumericColumns(model);
  const query = (options.search ?? '').trim().toLowerCase();
  const searching = query !== '';
  const filteredRows = searching
    ? model.rows.filter((row) => row.cells.some((cell) => cell.ok && cell.text.toLowerCase().includes(query)))
    : model.rows;

  const requested = options.sort;
  const sort = requested && Number.isInteger(requested.column) && requested.column >= 0 && requested.column < model.columns.length
    ? requested
    : null;
  let ordered = filteredRows;
  if (sort) {
    const { column } = sort;
    const numeric = numericColumns[column] === true;
    const direction = sort.direction === 'desc' ? -1 : 1;
    // Tie-break by source position so equal cells retain authored order in both directions.
    ordered = filteredRows
      .map((row, position) => ({ row, position }))
      .sort((left, right) => {
        let result: number;
        if (numeric) {
          const a = cellNumber(left.row.cells[column]);
          const b = cellNumber(right.row.cells[column]);
          result = a === b ? 0 : a < b ? -1 : 1;
        } else {
          result = compareCodePoints(cellText(left.row.cells[column]), cellText(right.row.cells[column]));
        }
        return result === 0 ? left.position - right.position : result * direction;
      })
      .map((entry) => entry.row);
  }

  const pageSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) && options.pageSize > 0
    ? options.pageSize
    : null;
  const total = ordered.length;
  const pageCount = pageSize === null ? 1 : Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = typeof options.page === 'number' && Number.isFinite(options.page) ? Math.floor(options.page) : 1;
  const page = Math.min(pageCount, Math.max(1, requestedPage));
  const rows = pageSize === null ? ordered : ordered.slice((page - 1) * pageSize, page * pageSize);

  return { rows, filteredRows, numericColumns, total, page, pageCount, pageSize, sort, searching };
}

export function dataTableSummaries(
  rows: readonly DataTableRow[],
  columns: readonly DataTableColumnSpec[],
): (string | null)[] {
  return columns.map((column, index) => {
    if (!column.summary) return null;
    let total = 0;
    let numericCells = 0;
    for (const row of rows) {
      const cell = row.cells[index];
      if (!cell?.ok || cell.text === '') continue;
      if (column.summary === 'count') total += 1;
      else if (cell.numeric !== null) { total += cell.numeric; numericCells += 1; }
    }
    if (column.summary === 'average' && numericCells === 0) return null;
    const result = column.summary === 'average' ? total / numericCells : total;
    if (!Number.isFinite(result)) return '';
    return column.summary === 'count' ? String(result) : formatDataTableNumber(result, column) ?? String(result);
  });
}

/* --------------------------------------------------------------- messages */

export const dataTableEmptyMessage = (
  model: Pick<DataTableModel, 'empty'>,
  emptyText: string | undefined,
  t: Localize,
): string => (!model.empty ? t('No matching results', '没有匹配结果') : emptyText || t('No rows', '没有数据'));

const FAILURE_MESSAGES: Record<DataTableFailure, [string, string]> = {
  label: ['Data table requires a label.', '数据表需要标签。'],
  columns: [
    `Data table requires between 1 and ${MAX_LOCAL_DATA_TABLE_COLUMNS} column definitions.`,
    `数据表需要 1 到 ${MAX_LOCAL_DATA_TABLE_COLUMNS} 个列定义。`,
  ],
  'max-rows': [
    `max-rows must be a positive integer no greater than ${MAX_LOCAL_DATA_TABLE_ROWS}.`,
    `max-rows 必须是 1 到 ${MAX_LOCAL_DATA_TABLE_ROWS} 之间的整数。`,
  ],
  rows: ['Rows must evaluate to a list.', '行数据必须计算为列表。'],
  'rows-budget': ['Too many rows for this table.', '此数据表的行数超过上限。'],
  key: ['Every row needs a unique, non-empty key.', '每一行都需要唯一且非空的键。'],
  'text-budget': ['The table content exceeds the text budget.', '数据表内容超过文本上限。'],
};

export const dataTableFailureMessage = (t: Localize, failure: DataTableFailure): string =>
  t(...FAILURE_MESSAGES[failure]);
