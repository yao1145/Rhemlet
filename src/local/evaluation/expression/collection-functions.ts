import { MAX_LOCAL_ARRAY_LENGTH } from '../../../contracts/limits';
import { LocalFunctionError } from './formatting';

const nonFinite = (): never => { throw new LocalFunctionError('expression-number', 'The result is not a finite number.'); };
const requireFinite = (value: number): number => {
  if (!Number.isFinite(value)) throw new LocalFunctionError('expression-value', 'Numeric array members must be finite numbers.');
  return value;
};

export function sumNumberArray(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += requireFinite(value);
  return Number.isFinite(total) ? total : nonFinite();
}

export function averageNumberArray(values: readonly number[]): number | null {
  if (!values.length) return null;
  const average = sumNumberArray(values) / values.length;
  return Number.isFinite(average) ? average : nonFinite();
}

function extremum(values: readonly number[], pick: (best: number, value: number) => number): number | null {
  if (!values.length) return null;
  let result = requireFinite(values[0]);
  for (let i = 1; i < values.length; i += 1) result = pick(result, requireFinite(values[i]));
  return result;
}

export const minNumberArray = (values: readonly number[]): number | null => extremum(values, Math.min);
export const maxNumberArray = (values: readonly number[]): number | null => extremum(values, Math.max);

export type VarianceMode = 'sample' | 'population';

export function checkVarianceMode(mode: string | undefined, fnName = 'variance'): VarianceMode {
  if (mode === undefined || mode === 'sample') return 'sample';
  if (mode === 'population') return 'population';
  throw new LocalFunctionError('expression-domain', `Invalid ${fnName} mode "${mode}"; expected "sample" or "population".`);
}

const nonFiniteDomain = (): never => {
  throw new LocalFunctionError('expression-domain', 'The result is not finite.');
};

/** Numerically stable Welford variance; rejects non-finite intermediates with a domain error. */
export function varianceNumberArray(values: readonly number[], mode: VarianceMode = 'sample'): number | null {
  const n = values.length;
  for (let i = 0; i < n; i += 1) requireFinite(values[i]);
  if (mode === 'sample') {
    if (n < 2) return null;
  } else {
    if (n === 0) return null;
    if (n === 1) return 0;
  }
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = values[i];
    const delta = x - mean;
    if (!Number.isFinite(delta)) nonFiniteDomain();
    mean += delta / (i + 1);
    if (!Number.isFinite(mean)) nonFiniteDomain();
    const delta2 = x - mean;
    if (!Number.isFinite(delta2)) nonFiniteDomain();
    m2 += delta * delta2;
    if (!Number.isFinite(m2)) nonFiniteDomain();
  }
  const denominator = mode === 'sample' ? n - 1 : n;
  const result = m2 / denominator;
  if (!Number.isFinite(result)) nonFiniteDomain();
  return result === 0 ? 0 : result;
}

export function stddevNumberArray(values: readonly number[], mode: VarianceMode = 'sample'): number | null {
  const variance = varianceNumberArray(values, mode);
  if (variance === null) return null;
  const result = Math.sqrt(variance);
  if (!Number.isFinite(result)) nonFiniteDomain();
  return result === 0 ? 0 : result;
}

/** Linear-interpolated quantile at zero-based position `(n - 1) * p` on a sorted copy. */
export function quantileNumberArray(values: readonly number[], p: number): number | null {
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new LocalFunctionError('expression-domain', 'Quantile probability p must be a finite number between 0 and 1.');
  }
  for (let i = 0; i < values.length; i += 1) requireFinite(values[i]);
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower] === 0 ? 0 : sorted[lower];
  const fraction = position - lower;
  const span = sorted[upper] - sorted[lower];
  const value = Number.isFinite(span)
    ? sorted[lower] + span * fraction
    : sorted[lower] * (1 - fraction) + sorted[upper] * fraction;
  if (!Number.isFinite(value)) nonFiniteDomain();
  return value === 0 ? 0 : value;
}

export const medianNumberArray = (values: readonly number[]): number | null => quantileNumberArray(values, 0.5);

/** Start-inclusive, end-exclusive numeric range with ULP-safe progression checks. */
export function rangeNumbers(start: number, end: number, step: number): number[] {
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) {
    throw new LocalFunctionError('expression-value', 'range bounds and step must be finite numbers.');
  }
  if (step === 0) throw new LocalFunctionError('expression-domain', 'range step must not be zero.');
  const forward = step > 0;
  if (!((forward ? end - start : start - end) > 0)) return [];

  const values: number[] = [];
  for (let index = 0; ; index += 1) {
    const value = start + index * step;
    if (!Number.isFinite(value)) throw new LocalFunctionError('expression-number', 'The range value is not a finite number.');
    if (!((forward ? end - value : value - end) > 0)) break;
    if (values.length > 0 && !(forward ? value > values[values.length - 1] : value < values[values.length - 1])) {
      throw new LocalFunctionError('expression-domain', 'range step is too small to advance at this magnitude.');
    }
    if (values.length >= MAX_LOCAL_ARRAY_LENGTH) {
      throw new LocalFunctionError('expression-budget', `range result would exceed the ${MAX_LOCAL_ARRAY_LENGTH}-item limit.`);
    }
    values.push(value);
  }
  return values;
}
