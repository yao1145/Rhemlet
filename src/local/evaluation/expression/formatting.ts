import { MAX_LOCAL_STRING_LENGTH } from '../../../contracts/limits';

/** Deterministic Intl.NumberFormat helpers (explicit locales, halfExpand rounding). */
export class LocalFunctionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LocalFunctionError';
    this.code = code;
  }
}

export const SUPPORTED_LOCALES: readonly string[] = ['en-US', 'zh-CN', 'de-DE', 'fr-FR', 'ja-JP'];
const SUPPORTED_LOCALE_SET: ReadonlySet<string> = new Set(SUPPORTED_LOCALES);
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_FRACTION_DIGITS = 20;
const MAX_CACHED_FORMATTERS = 128;
const formatters = new Map<string, Intl.NumberFormat>();

type FormatOptions = Intl.NumberFormatOptions & { roundingMode: 'halfExpand' };
const NEGATIVE_SIGN_ONLY = { signDisplay: 'negative' } as unknown as Intl.NumberFormatOptions;

function domain(message: string): never {
  throw new LocalFunctionError('expression-domain', message);
}

/** Enforce the shared string budget for a formatting or data result. */
export function ensureStringBudget(value: string, label: string): string {
  if (value.length > MAX_LOCAL_STRING_LENGTH) {
    throw new LocalFunctionError('expression-budget', `${label} exceeds the ${MAX_LOCAL_STRING_LENGTH}-character limit.`);
  }
  return value;
}

/** Restrict locales to the explicitly supported set; no host fallback. */
export function requireLocale(locale: string): string {
  if (!SUPPORTED_LOCALE_SET.has(locale)) {
    domain(`Unsupported locale "${locale}"; expected one of ${SUPPORTED_LOCALES.join(', ')}.`);
  }
  return locale;
}

function requireDigits(digits: number, label: string): number {
  if (!Number.isInteger(digits) || digits < 0 || digits > MAX_FRACTION_DIGITS) {
    domain(`${label} digits must be an integer from 0 to ${MAX_FRACTION_DIGITS}.`);
  }
  return digits;
}

function formatWith(
  locale: string,
  options: Omit<FormatOptions, 'roundingMode' | 'minimumFractionDigits' | 'maximumFractionDigits'>,
  digits: number,
  value: number,
  label: string,
  failureMessage: string,
): string {
  if (!Number.isFinite(value)) throw new LocalFunctionError('expression-number', 'Value must be a finite number.');
  const full: FormatOptions = {
    ...options,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    roundingMode: 'halfExpand',
  };
  const key = JSON.stringify([locale, full]);
  let formatter = formatters.get(key);
  if (!formatter) {
    try { formatter = new Intl.NumberFormat(locale, { ...full, ...NEGATIVE_SIGN_ONLY }); }
    catch { domain(failureMessage); }
    if (formatters.size >= MAX_CACHED_FORMATTERS) {
      const oldest = formatters.keys().next().value;
      if (oldest !== undefined) formatters.delete(oldest);
    }
    formatters.set(key, formatter);
  }
  return ensureStringBudget(formatter.format(value), label);
}

/** Fixed-point decimal text with optional digit grouping. */
export function formatNumber(value: number | null, digits = 2, locale = 'en-US', grouping = true): string {
  const validLocale = requireLocale(locale);
  const validDigits = requireDigits(digits, 'formatNumber');
  if (typeof grouping !== 'boolean') domain('formatNumber grouping must be a boolean.');
  if (value === null) return '';
  return formatWith(validLocale, { useGrouping: grouping }, validDigits, value, 'Formatted number', `Cannot format a number for locale "${validLocale}".`);
}

/** Percent text for a ratio: `0.125` with zero digits renders `13%`. */
export function formatPercent(value: number | null, digits = 0, locale = 'en-US'): string {
  const validLocale = requireLocale(locale);
  const validDigits = requireDigits(digits, 'formatPercent');
  if (value === null) return '';
  return formatWith(validLocale, { style: 'percent' }, validDigits, value, 'Formatted percentage', `Cannot format a percentage for locale "${validLocale}".`);
}

/** Scientific-notation text with a fixed number of fraction digits. */
export function formatScientific(value: number | null, digits = 2, locale = 'en-US'): string {
  const validLocale = requireLocale(locale);
  const validDigits = requireDigits(digits, 'formatScientific');
  if (value === null) return '';
  return formatWith(validLocale, { notation: 'scientific' }, validDigits, value, 'Formatted number', `Cannot format a number for locale "${validLocale}".`);
}

/** Currency text with an uppercase three-letter ISO code. */
export function formatCurrency(value: number | null, currency = 'USD', digits = 2, locale = 'en-US'): string {
  const validLocale = requireLocale(locale);
  if (!CURRENCY_PATTERN.test(currency)) {
    domain(`Currency "${currency}" must be a three-letter uppercase code such as "USD".`);
  }
  const validDigits = requireDigits(digits, 'formatCurrency');
  if (value === null) return '';
  return formatWith(validLocale, { style: 'currency', currency }, validDigits, value, 'Formatted currency', `Currency code "${currency}" is not accepted by Intl.`);
}
