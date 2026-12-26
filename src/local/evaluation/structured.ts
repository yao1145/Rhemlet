import type { LocalField, LocalRecord, LocalScalar, LocalTable, LocalValue, LocalValueKind } from '../types';
import {
  MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_DATA_TABLE_COLUMNS, MAX_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_STRING_LENGTH, MAX_LOCAL_VALUE_CHARACTERS,
} from '../../contracts/limits';
import { parseNumberLiteral } from '../../contracts/number-literal';
import { LocalExpressionError } from './expression/values';

export const MAX_FIELD_NAME = 128;

const isKind = (value: unknown, kind: 'table' | 'record'): boolean =>
  typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === kind;

export const isTable = (value: unknown): value is LocalTable => isKind(value, 'table');
export const isRecord = (value: unknown): value is LocalRecord => isKind(value, 'record');
export const structuredKind = (value: LocalTable | LocalRecord): LocalValueKind => `${value.kind}:${JSON.stringify(value.fields)}`;
export const rowKind = (kind: LocalValueKind): `record:${string}` | undefined =>
  kind.startsWith('table:') ? `record:${kind.slice(6)}` : undefined;

const validFields = (fields: readonly LocalField[]): boolean =>
  Array.isArray(fields) && fields.length > 0 && fields.length <= MAX_LOCAL_DATA_TABLE_COLUMNS
  && fields.every(f => f && typeof f.name === 'string' && f.name.length > 0 && f.name.length <= MAX_FIELD_NAME
    && (f.type === 'number' || f.type === 'string' || f.type === 'boolean'))
  && new Set(fields.map(f => f.name)).size === fields.length;

export function fieldsOf(kind: LocalValueKind): LocalField[] | undefined {
  if (!kind.startsWith('table:') && !kind.startsWith('record:')) return;
  try {
    const fields = JSON.parse(kind.slice(kind.indexOf(':') + 1));
    if (validFields(fields)) return fields;
  } catch { /* Invalid type descriptors are rejected by inference. */ }
}

export function parseCell(text: string, type: LocalField['type']): LocalScalar | undefined {
  if (!text) return null;
  if (type === 'string') return text;
  if (type === 'boolean') return text === 'true' ? true : text === 'false' ? false : undefined;
  return parseNumberLiteral(text) ?? undefined;
}

const snapshots = new WeakSet<LocalTable | LocalRecord>();
const frozen = <T extends LocalTable | LocalRecord>(value: T): T => (snapshots.add(value), Object.freeze(value));

/** Rebuild a bounded immutable snapshot after JSON or Worker transport. */
export function snapshot(value: LocalTable): LocalTable;
export function snapshot(value: LocalRecord): LocalRecord;
export function snapshot(value: LocalTable | LocalRecord): LocalTable | LocalRecord;
export function snapshot(value: LocalTable | LocalRecord): LocalTable | LocalRecord {
  if (snapshots.has(value)) return value;
  const rows = isTable(value) ? value.rows : [value.values];
  if (!validFields(value.fields) || !Array.isArray(rows) || rows.length > MAX_LOCAL_DATA_TABLE_ROWS
    || rows.length * value.fields.length > MAX_LOCAL_ARRAY_LENGTH) {
    throw new LocalExpressionError('expression-value', 'Invalid table schema or table dimensions.');
  }
  const fields = Object.freeze(value.fields.map(({ name, type }) => Object.freeze({ name, type })));
  let characters = fields.reduce((total, field) => total + field.name.length, 0);
  const data = rows.map(row => {
    if (!Array.isArray(row) || row.length !== fields.length) {
      throw new LocalExpressionError('expression-value', 'Invalid record width.');
    }
    return Object.freeze(row.map((cell, i) => {
      if (cell !== null && (typeof cell !== fields[i].type || (typeof cell === 'number' && !Number.isFinite(cell)))) {
        throw new LocalExpressionError('expression-value', `Invalid field ${fields[i].name}`);
      }
      if (typeof cell === 'string' && (cell.length > MAX_LOCAL_STRING_LENGTH || (characters += cell.length) > MAX_LOCAL_VALUE_CHARACTERS)) {
        throw new LocalExpressionError('expression-budget', 'Table text exceeds the character budget.');
      }
      return cell;
    }));
  });
  return isTable(value)
    ? frozen({ kind: 'table', fields, rows: Object.freeze(data) })
    : frozen({ kind: 'record', fields, values: data[0] });
}

export const records = (table: LocalTable): LocalRecord[] =>
  table.rows.map(values => frozen({ kind: 'record', fields: table.fields, values }));

export const selectRows = (table: LocalTable, indexes: readonly number[]): LocalTable =>
  frozen({ kind: 'table', fields: table.fields, rows: Object.freeze(indexes.map(i => table.rows[i])) });

/** Stable first-seen groups. Missing measures do not contribute to aggregates. */
export function summaryPlan(fields: readonly LocalField[], key: unknown, measure: unknown, keyOffset: number, measureOffset: number) {
  const group = fields.findIndex(field => field.name === key);
  const value = fields.findIndex(field => field.name === measure);
  if (group < 0) throw new LocalExpressionError('expression-type', 'Expected a group column name.', keyOffset);
  if (fields[value]?.type !== 'number') throw new LocalExpressionError('expression-type', 'Expected a numeric measure column.', measureOffset);
  const output: LocalField[] = [
    { name: 'group', type: fields[group].type },
    { name: 'count', type: 'number' },
    { name: 'sum', type: 'number' },
    { name: 'average', type: 'number' },
  ];
  return { group, value, output };
}

export function summarize(table: LocalTable, plan: ReturnType<typeof summaryPlan>, offset: number): LocalTable {
  const groups = new Map<LocalScalar, { count: number; sum: number }>();
  for (const row of table.rows) {
    const key = row[plan.group];
    let group = groups.get(key);
    if (!group) groups.set(key, group = { count: 0, sum: 0 });
    const value = row[plan.value];
    if (typeof value === 'number') {
      group.count++;
      group.sum += value;
      if (!Number.isFinite(group.sum)) throw new LocalExpressionError('expression-domain', 'Group sum is not finite.', offset);
    }
  }
  const rows = Array.from(groups, ([key, { count, sum }]) => [key, count, sum, count ? sum / count : null]);
  return snapshot({ kind: 'table', fields: plan.output, rows });
}

export function sameStructure(left: LocalTable | LocalRecord, right: LocalValue): boolean {
  if ((!isTable(right) && !isRecord(right)) || structuredKind(left) !== structuredKind(right)) return false;
  const a = isTable(left) ? left.rows : [left.values];
  const b = isTable(right) ? right.rows : [right.values];
  return a.length === b.length && a.every((row, i) => row.every((value, j) => value === b[i][j]));
}
