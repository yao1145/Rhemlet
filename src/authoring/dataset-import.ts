import { MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_DATA_TABLE_COLUMNS, MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_DOCUMENT_LENGTH, MAX_LOCAL_STRING_LENGTH, MAX_LOCAL_VALUE_CHARACTERS } from '../contracts/limits';
import { parseNumberLiteral } from '../contracts/number-literal';
import { RESERVED_NAMES } from '../contracts/expression-vocabulary';
import type { LocalField, LocalScalar } from '../contracts/runtime-types';
import { parseCell } from '../local/evaluation/structured';

export interface DatasetImportOptions {
  format: 'csv' | 'json';
  name?: string;
  key?: string;
  types?: readonly LocalField['type'][];
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  while (cell.lastIndex < text.length) {
    const row: string[] = [];
    for (;;) {
      const match = cell.exec(text);
      if (!match) throw new Error('Malformed CSV at row ' + (rows.length + 1) + ', column ' + (row.length + 1));
      row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
      if (row.length > MAX_LOCAL_DATA_TABLE_COLUMNS) throw new Error('Too many columns.');
      if (match[3] !== ',') break;
    }
    rows.push(row);
    if (rows.length > MAX_LOCAL_DATA_TABLE_ROWS + 1) throw new Error('Too many rows.');
  }
  return rows;
}

function jsonRows(text: string): LocalScalar[][] {
  const input = JSON.parse(text);
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_LOCAL_DATA_TABLE_ROWS) {
    throw new Error('Expected a nonempty array of up to 1,000 records.');
  }
  const names = Object.keys(input[0] ?? {});
  if (!names.length || names.length > MAX_LOCAL_DATA_TABLE_COLUMNS) throw new Error('Expected 1–20 columns.');
  return [names, ...input.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== names.length
      || !names.every(name => Object.hasOwn(row, name))) throw new Error('Inconsistent fields in record ' + (index + 1));
    return names.map(name => {
      const value = row[name];
      if (value !== null && !['string', 'boolean', 'number'].includes(typeof value)) {
        throw new Error('Expected a scalar in record ' + (index + 1) + ', column ' + name);
      }
      return value;
    });
  })];
}

// Encode markup delimiters before the document scanner or GFM can see them.
function markdownText(value: string): string {
  return value.replace(/[^\p{L}\p{N} .-]/gu, char => '&#' + char.codePointAt(0) + ';');
}

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('{', '&#123;').replaceAll('}', '&#125;');
}

/** Convert a bounded UTF-8 file to editable source. No external file reference survives. */
export function importLocalDataset(input: string | Uint8Array, options: DatasetImportOptions): string {
  if (input.length > MAX_LOCAL_DOCUMENT_LENGTH * 4) throw new Error('File exceeds the import limit.');
  const text = (typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true }).decode(input)).replace(/^\uFEFF/, '');
  if (text.length > MAX_LOCAL_DOCUMENT_LENGTH) throw new Error('File exceeds the document limit.');
  const name = options.name ?? 'samples';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || RESERVED_NAMES.has(name) || ['x', 'y'].includes(name)) throw new Error('Invalid table name.');
  const csv = options.format === 'csv';
  const [header, ...raw] = csv ? csvRows(text) : jsonRows(text);
  const names = header?.map(value => String(value).trim());
  if (!names?.length || names.some(value => !value || /[\r\n\0]|\{\{/.test(value) || value.length > 128)
    || new Set(names).size !== names.length) throw new Error('Expected unique, nonempty column names.');
  const rows = raw.map((row, i) => {
    if (row.length !== names.length) throw new Error('Wrong column count in row ' + (i + 1));
    return row.map((value, j) => {
      const text = value === null ? '' : String(value).trim();
      if (text.length > MAX_LOCAL_STRING_LENGTH || /[\0\r\n]/.test(text) || typeof value === 'number' && !Number.isFinite(value)) {
        throw new Error('Invalid value in row ' + (i + 1) + ', column ' + names[j]);
      }
      return text;
    });
  });
  if (options.types && options.types.length !== names.length) throw new Error('Expected one type per column.');
  const types = names.map((column, j) => {
    const values = rows.map(row => row[j]).filter(Boolean);
    let type = options.types?.[j];
    if (!type && !csv) {
      const kinds = new Set(raw.map(row => row[j]).filter(value => value !== null).map(value => typeof value));
      if (kinds.size > 1) throw new Error('Mixed types in column ' + column);
      type = kinds.has('number') ? 'number' : kinds.has('boolean') ? 'boolean' : 'string';
    }
    if (!type && values.length && values.every(v => parseNumberLiteral(v) !== null && !/^[-+]?0\d/.test(v))) type = 'number';
    if (!type && values.length && values.every(v => v === 'true' || v === 'false')) type = 'boolean';
    type ??= 'string';
    if (!['number', 'boolean', 'string'].includes(type)) throw new Error('Invalid type for ' + column);
    for (const [i, row] of rows.entries()) {
      if (parseCell(row[j], type) === undefined) throw new Error('Expected ' + type + ' in row ' + (i + 1) + ', column ' + column);
    }
    return type;
  });
  const unique = (j: number) => rows.every(row => row[j])
    && new Set(rows.map(row => parseCell(row[j], types[j]))).size === rows.length;
  let key = options.key ?? names.find((_, j) => unique(j));
  if (key === undefined) {
    key = 'rowId';
    while (names.includes(key)) key += '_';
    names.unshift(key);
    types.unshift('number');
    rows.forEach((row, i) => row.unshift(String(i + 1)));
  }
  if (!names.includes(key) || !unique(names.indexOf(key))) throw new Error('Expected a unique, nonempty key column.');
  if (names.length > MAX_LOCAL_DATA_TABLE_COLUMNS || names.length * (rows.length + 1) + 3 > MAX_LOCAL_ARRAY_LENGTH
    || [names, ...rows].reduce((sum, row) => sum + row.join('').length, 32) > MAX_LOCAL_VALUE_CHARACTERS) {
    throw new Error('Table exceeds the dataset budget.');
  }
  const line = (row: string[]) => '| ' + row.map(markdownText).join(' | ') + ' |';
  const read = (column: string) => "item['" + attribute(column.replaceAll('\\', '\\\\').replaceAll("'", "\\'")) + "']";
  const source = [
    '<dataset name="' + name + '" key="' + attribute(key) + '" types="' + types.join(',') + '">',
    '', line(names), line(names.map(() => '---')), ...rows.map(line), '', '</dataset>', '',
    '<data-table label="' + name + '" rows="{{ ' + name + ' }}" key="{{ string(' + read(key)
      + ') }}" max-rows="' + Math.max(1, rows.length) + '">',
    ...names.map(column => '<column label="' + attribute(column) + '" value="{{ ' + read(column) + ' }}">'),
    '</data-table>',
  ].join('\n');
  if (source.length > MAX_LOCAL_DOCUMENT_LENGTH) throw new Error('Generated document exceeds the source limit.');
  return source;
}
