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
