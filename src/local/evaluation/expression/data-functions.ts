import { MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_STRING_LENGTH } from '../../../contracts/limits';
import { LocalFunctionError, ensureStringBudget, requireLocale } from './formatting';

const NUMERIC_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MILLISECONDS_PER_DAY = 86_400_000;
const DIFF_UNITS: ReadonlyMap<string, number> = new Map([
  ['days', MILLISECONDS_PER_DAY], ['hours', 3_600_000], ['minutes', 60_000], ['seconds', 1_000], ['milliseconds', 1],
]);
const DIFF_UNIT_NAMES = 'days, hours, minutes, seconds or milliseconds';

function domain(message: string): never { throw new LocalFunctionError('expression-domain', message); }
function budget(message: string): never { throw new LocalFunctionError('expression-budget', message); }

function countLiteral(text: string, needle: string): number {
  let count = 0;
  for (let scan = 0; ; count += 1) {
    const index = text.indexOf(needle, scan);
    if (index < 0) return count;
    scan = index + needle.length;
  }
}

export const trimText = (text: string): string => ensureStringBudget(text.trim(), 'trim result');
export const lowerText = (text: string): string => ensureStringBudget(text.toLowerCase(), 'lower result');
export const upperText = (text: string): string => ensureStringBudget(text.toUpperCase(), 'upper result');
export const startsWithText = (text: string, search: string): boolean => text.startsWith(search);
export const endsWithText = (text: string, search: string): boolean => text.endsWith(search);

/** Replace every non-overlapping literal occurrence with exact pre-check. */
export function replaceLiteral(text: string, search: string, replacement: string): string {
  if (!search.length) domain('replace search text must not be empty.');
  const growth = replacement.length - search.length;
  if (growth > 0 && text.length + countLiteral(text, search) * growth > MAX_LOCAL_STRING_LENGTH) {
    budget(`replace result would exceed the ${MAX_LOCAL_STRING_LENGTH}-character limit.`);
  }
  return ensureStringBudget(text.split(search).join(replacement), 'replace result');
}

const normalizeSliceIndex = (index: number, length: number): number =>
  index < 0 ? Math.max(length + index, 0) : Math.min(index, length);

/** Slice by Unicode code point, matching `len()`. */
export function sliceCodePoints(text: string, start: number, end: number | undefined): string {
  if (!Number.isInteger(start)) domain('slice start must be an integer.');
  if (end !== undefined && !Number.isInteger(end)) domain('slice end must be an integer.');
  const codePoints = Array.from(text);
  const from = normalizeSliceIndex(start, codePoints.length);
  const to = end === undefined ? codePoints.length : normalizeSliceIndex(end, codePoints.length);
  return to <= from ? '' : ensureStringBudget(codePoints.slice(from, to).join(''), 'slice result');
}

/** Strict base-10 conversion for `number(text)`. */
export function parseNumberText(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) domain('number requires a non-empty numeric string.');
  if (!NUMERIC_TEXT.test(trimmed)) domain(`number cannot parse "${text}" as a decimal number.`);
  const value = Number(trimmed);
  if (!Number.isFinite(value)) domain('number result must be a finite number.');
  return value;
}

/** Join one homogeneous string or numeric array with a literal separator. */
export function joinValues(values: readonly (string | number)[], separator: string): string {
  let numeric: boolean | null = null;
  let total = separator.length * Math.max(0, values.length - 1);
  const parts = values.map(value => {
    const isString = typeof value === 'string';
    if (!isString && !(typeof value === 'number' && Number.isFinite(value))) {
      throw new LocalFunctionError('expression-type', 'join requires a string or numeric array.');
    }
    if (numeric === null) numeric = !isString;
    else if (numeric !== !isString) throw new LocalFunctionError('expression-type', 'join requires an array with one member type.');
    const text = isString ? value : String(value);
    if ((total += text.length) > MAX_LOCAL_STRING_LENGTH) {
      budget(`join result would exceed the ${MAX_LOCAL_STRING_LENGTH}-character limit.`);
    }
    return text;
  });
  return ensureStringBudget(parts.join(separator), 'join result');
}

/** Split by a literal separator; empty separator splits into Unicode code points. */
export function splitText(text: string, separator: string): string[] {
  if (separator === '') {
    const codePoints = Array.from(text);
    if (codePoints.length > MAX_LOCAL_ARRAY_LENGTH) budget(`split result would exceed the ${MAX_LOCAL_ARRAY_LENGTH}-item limit.`);
    return codePoints;
  }
  if (countLiteral(text, separator) + 1 > MAX_LOCAL_ARRAY_LENGTH) {
    budget(`split result would exceed the ${MAX_LOCAL_ARRAY_LENGTH}-item limit.`);
  }
  return text.split(separator);
}

function localDateTimestamp(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [, y, m, d] = match;
  const year = Number(y), month = Number(m), day = Number(d);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() : null;
}

function parseUtcDate(text: string): number {
  const timestamp = localDateTimestamp(text);
  if (timestamp === null) domain(`Date "${text}" must be a valid YYYY-MM-DD calendar date in years 0001-9999.`);
  return timestamp;
}

function requireUnit(unit: string, fn: string): number {
  const divisor = DIFF_UNITS.get(unit);
  if (divisor === undefined) domain(`${fn} unit must be ${DIFF_UNIT_NAMES}.`);
  return divisor;
}

export function compareDates(left: string, right: string): number {
  const a = parseUtcDate(left), b = parseUtcDate(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

export function diffDates(left: string, right: string, unit = 'days'): number {
  const divisor = requireUnit(unit, 'dateDiff');
  return (parseUtcDate(left) - parseUtcDate(right)) / divisor;
}

export function addDates(date: string, amount: number, unit = 'days'): string {
  const divisor = requireUnit(unit, 'dateAdd');
  if (!Number.isFinite(amount)) domain('dateAdd amount must be a finite number.');
  const unitsPerDay = MILLISECONDS_PER_DAY / divisor;
  let days = Math.floor(amount / unitsPerDay);
  if (amount < days * unitsPerDay) days -= 1;
  const result = new Date(parseUtcDate(date) + days * MILLISECONDS_PER_DAY);
  let text = '';
  try {
    if (Number.isFinite(result.getTime())) text = result.toISOString().slice(0, 10);
  } catch { /* fall through to domain error */ }
  if (localDateTimestamp(text) === null) {
    domain(text ? 'dateAdd result must stay within years 0001-9999.' : 'dateAdd result must be a valid calendar date.');
  }
  return text;
}

export function formatCalendarDate(date: string, locale = 'en-US'): string {
  const validLocale = requireLocale(locale);
  const timestamp = parseUtcDate(date);
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(validLocale, { dateStyle: 'medium', timeZone: 'UTC', calendar: 'gregory' });
  } catch {
    domain(`Cannot format a date for locale "${validLocale}".`);
  }
  return ensureStringBudget(formatter.format(new Date(timestamp)), 'Formatted date');
}
