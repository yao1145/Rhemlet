import type { LocalValue } from '../../types';
import { LatexError, MAX_IMPLICIT_GRID } from './latex';
import type { LatexEvaluationBudget, LatexExpression, PlotPoint, PlotSample, PlotSegmentPoint } from './latex';

const MAX_SAMPLES = 2_000;
const MAX_REFINE_DEPTH = 5;
const MIN_PLOT_STEPS = 1_000_000;

const MARCHING_EDGES: readonly (readonly (readonly [number, number])[])[] = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[3, 2]],
  [[2, 3]], [[0, 2]], [[0, 1], [2, 3]], [[1, 2]], [[3, 1]], [[0, 1]], [[3, 0]], [],
];

function safeValue(
  expression: LatexExpression,
  x: number,
  env: Record<string, LocalValue>,
  budget?: LatexEvaluationBudget,
): number | null {
  try { return expression.evaluate(x, env, budget); } catch (error) {
    if (error instanceof LatexError && error.code !== 'latex-budget') return null;
    throw error;
  }
}

function medianOf(values: number[]): number {
  if (!values.length) return 0;
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function validatePlotShape(min: number, max: number, samples: number, maximumSamples: number): void {
  if (!Number.isFinite(min) || !Number.isFinite(max)) throw new LatexError('latex-plot-range', 'Plot min/max must be finite numbers.', 0);
  if (!(min < max)) throw new LatexError('latex-plot-range', 'Plot min must be less than max.', 0);
  if (!Number.isInteger(samples) || samples < 2 || samples > maximumSamples) {
    throw new LatexError('latex-plot-samples', `Sample count must be an integer between 2 and ${maximumSamples}.`, 0);
  }
}

function createBudgetedEval(limit: number, shared?: LatexEvaluationBudget) {
  const local: LatexEvaluationBudget = { steps: 0, limit };
  return (expression: LatexExpression, x: number, env: Record<string, LocalValue>): number | null => {
    const sharedRemaining = shared
      ? Number.isFinite(shared.limit) && Number.isFinite(shared.steps) ? shared.limit - shared.steps : 0
      : Number.POSITIVE_INFINITY;
    const evaluation: LatexEvaluationBudget = { steps: 0, limit: Math.max(0, Math.min(local.limit - local.steps, sharedRemaining)) };
    try {
      return safeValue(expression, x, env, evaluation);
    } finally {
      local.steps += evaluation.steps;
      if (shared) shared.steps = Number.isFinite(shared.steps) ? shared.steps + evaluation.steps : evaluation.steps;
    }
  };
}

function refinementDetectsBreak(
  x0: number, y0: number, x1: number, y1: number, globalSlope: number, valueAt: (x: number) => number | null,
): boolean {
  const width = x1 - x0;
  if (!(width > 0)) return false;
  let levelTwoSlope = 0, finalSlope = 0;
  for (let depth = 1; depth <= MAX_REFINE_DEPTH; depth += 1) {
    const count = 1 << depth, dx = width / count;
    let previousY = y0, maxSlope = 0;
    for (let k = 1; k <= count; k += 1) {
      const y = k === count ? y1 : valueAt(x0 + k * dx);
      if (y === null) return true;
      const slope = Math.abs(y - previousY) / dx;
      if (slope > maxSlope) maxSlope = slope;
      previousY = y;
    }
    if (depth === 2) levelTwoSlope = maxSlope;
    finalSlope = maxSlope;
  }
  return finalSlope > Math.max(levelTwoSlope * 6, globalSlope * 12, 1e-9);
}

/** Samples y(x) across [min, max]; breaks become null so asymptotes never join. */
export function samplePlot(
  expression: LatexExpression, env: Record<string, LocalValue>,
  min: number, max: number, samples = 200, sharedBudget?: LatexEvaluationBudget,
): PlotSample {
  validatePlotShape(min, max, samples, MAX_SAMPLES);
  const evalAt = createBudgetedEval(Math.max(MIN_PLOT_STEPS, samples * 1024), sharedBudget);
  const sampleValue = (x: number) => evalAt(expression, x, env);
  const step = (max - min) / (samples - 1);
  const raw: PlotPoint[] = Array.from({ length: samples }, (_, i) => {
    const x = i === samples - 1 ? max : min + i * step;
    return { x, y: sampleValue(x) };
  });

  const spikeLimit = Math.max(1e-9, medianOf(raw.flatMap(p => p.y === null ? [] : [Math.abs(p.y)])) * 8);
  for (let i = 1; i < raw.length - 1; i += 1) {
    const prev = raw[i - 1].y, curr = raw[i].y, next = raw[i + 1].y;
    if (prev !== null && curr !== null && next !== null
      && Math.abs(curr) > Math.max(1, Math.abs(prev), Math.abs(next)) * 100
      && Math.abs(curr) > spikeLimit) {
      raw[i] = { x: raw[i].x, y: null };
    }
  }
  const lastIndex = raw.length - 1;
  let endpoint = raw[lastIndex].y;
  const beforeEnd = lastIndex > 0 ? raw[lastIndex - 1].y : null;
  if (endpoint !== null && beforeEnd !== null
    && Math.abs(endpoint) > Math.max(1, Math.abs(beforeEnd)) * 100
    && Math.abs(endpoint) > spikeLimit) {
    endpoint = null;
    raw[lastIndex] = { x: raw[lastIndex].x, y: null };
  }

  const deltas: number[] = [], slopes: number[] = [];
  for (let i = 0; i < raw.length - 1; i += 1) {
    const left = raw[i], right = raw[i + 1];
    if (left.y === null || right.y === null) continue;
    const delta = Math.abs(right.y - left.y), dx = right.x - left.x;
    deltas.push(delta);
    if (dx > 0) slopes.push(delta / dx);
  }
  const globalDelta = medianOf(deltas), globalSlope = medianOf(slopes);

  for (let i = 0; i < raw.length - 1; i += 1) {
    const point = raw[i], next = raw[i + 1];
    if (point.y === null || next.y === null) continue;
    const midY = sampleValue(point.x + (next.x - point.x) / 2);
    const gap = Math.abs(next.y - point.y);
    const interesting = midY !== null && (
      Math.abs(midY - (point.y + next.y) / 2) > Math.max(gap * 0.25, globalDelta * 0.4, 1e-9)
      || gap > Math.max(globalDelta * 16, 1e-9)
    );
    if (midY === null || (interesting && refinementDetectsBreak(point.x, point.y, next.x, next.y, globalSlope, sampleValue))) {
      raw[i + 1] = { x: next.x, y: null };
    }
  }
  return { points: raw, endpoint };
}

/** Samples a parametric curve `(x(t), y(t))` over [min, max]. */
export function sampleParametric(
  xExpression: LatexExpression, yExpression: LatexExpression, env: Record<string, LocalValue>,
  min: number, max: number, samples = 200, sharedBudget?: LatexEvaluationBudget,
): PlotSample {
  validatePlotShape(min, max, samples, MAX_SAMPLES);
  const evalAt = createBudgetedEval(Math.max(MIN_PLOT_STEPS, samples * 2048), sharedBudget);
  const step = (max - min) / (samples - 1);
  const points: PlotPoint[] = Array.from({ length: samples }, (_, i) => {
    const t = i === samples - 1 ? max : min + i * step;
    const pointEnv = { ...env, t };
    const x = evalAt(xExpression, t, pointEnv);
    const y = x === null ? null : evalAt(yExpression, t, pointEnv);
    return { x: x === null || !Number.isFinite(x) ? Number.NaN : x, y: x === null || y === null || !Number.isFinite(y) ? null : y, t };
  });
  return { points, endpoint: points.at(-1)?.y ?? null };
}

/** Samples r(theta) in radians and projects each finite radius to x/y. */
export function samplePolar(
  expression: LatexExpression, env: Record<string, LocalValue>,
  min: number, max: number, samples = 200, sharedBudget?: LatexEvaluationBudget,
): PlotSample {
  validatePlotShape(min, max, samples, MAX_SAMPLES);
  const evalAt = createBudgetedEval(Math.max(MIN_PLOT_STEPS, samples * 1024), sharedBudget);
  const step = (max - min) / (samples - 1);
  const points: PlotPoint[] = Array.from({ length: samples }, (_, i) => {
    const theta = i === samples - 1 ? max : min + i * step;
    const r = evalAt(expression, theta, { ...env, theta });
    return r === null || !Number.isFinite(r) || !Number.isFinite(theta)
      ? { x: Number.NaN, y: null, theta }
      : { x: r * Math.cos(theta), y: r * Math.sin(theta), theta };
  });
  return { points, endpoint: points.at(-1)?.y ?? null };
}

interface ImplicitSegment { a: PlotSegmentPoint; b: PlotSegmentPoint }

function crossingPoint(ax: number, ay: number, av: number, bx: number, by: number, bv: number): PlotSegmentPoint {
  const denominator = av - bv;
  const ratio = denominator === 0 ? 0.5 : Math.max(0, Math.min(1, av / denominator));
  return { x: ax + (bx - ax) * ratio, y: ay + (by - ay) * ratio };
}

function stitchImplicitSegments(segments: ImplicitSegment[], xMin: number, xMax: number, yMin: number, yMax: number): PlotSegmentPoint[][] {
  if (!segments.length) return [];
  const spanX = xMax - xMin || 1, spanY = yMax - yMin || 1;
  const keyOf = (p: PlotSegmentPoint) => `${Math.round(((p.x - xMin) / spanX) * 1e7)},${Math.round(((p.y - yMin) / spanY) * 1e7)}`;
  const buckets = new Map<string, number[]>();
  segments.forEach((seg, index) => {
    for (const key of [keyOf(seg.a), keyOf(seg.b)]) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(index);
      else buckets.set(key, [index]);
    }
  });
  const used = new Uint8Array(segments.length);
  const lines: PlotSegmentPoint[][] = [];
  const extend = (line: PlotSegmentPoint[]): boolean => {
    const endKey = keyOf(line[line.length - 1]);
    for (const index of buckets.get(endKey) ?? []) {
      if (used[index]) continue;
      used[index] = 1;
      const seg = segments[index];
      const other = keyOf(seg.a) === endKey ? seg.b : seg.a;
      if (keyOf(other) === endKey) continue;
      line.push(other);
      return true;
    }
    return false;
  };
  for (let i = 0; i < segments.length; i += 1) {
    if (used[i]) continue;
    used[i] = 1;
    const seg = segments[i];
    if (keyOf(seg.a) === keyOf(seg.b)) continue;
    const line: PlotSegmentPoint[] = [seg.a, seg.b];
    for (let pass = 0; pass < 2; pass += 1) {
      for (let g = 0; g < segments.length && extend(line); g += 1) { /* extend */ }
      line.reverse();
    }
    lines.push(line);
  }
  return lines;
}

/** Traces `expression(x, y) = 0` with marching squares. */
export function sampleImplicit(
  expression: LatexExpression, env: Record<string, LocalValue>,
  xMin: number, xMax: number, yMin: number, yMax: number, grid = 100, sharedBudget?: LatexEvaluationBudget,
): PlotSegmentPoint[][] {
  validatePlotShape(xMin, xMax, grid, MAX_IMPLICIT_GRID);
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || !(yMin < yMax)) {
    throw new LatexError('latex-plot-range', 'The vertical plot range must be finite and increasing.', 0);
  }
  const evalAt = createBudgetedEval(Math.max(MIN_PLOT_STEPS, grid * grid * 2048), sharedBudget);
  const columns = grid + 1;
  const values = new Array<number | null>(columns * columns).fill(null);
  const stepX = (xMax - xMin) / grid, stepY = (yMax - yMin) / grid;

  for (let row = 0; row <= grid; row += 1) {
    const rowEnv = { ...env, y: row === grid ? yMax : yMin + row * stepY };
    for (let col = 0; col <= grid; col += 1) {
      const value = evalAt(expression, col === grid ? xMax : xMin + col * stepX, rowEnv);
      values[row * columns + col] = value !== null && Number.isFinite(value) ? value : null;
    }
  }

  const segments: ImplicitSegment[] = [];
  const at = (col: number, row: number) => values[row * columns + col];
  for (let row = 0; row < grid; row += 1) {
    const lastRow = row + 1 === grid;
    const y0 = lastRow ? yMax - stepY : yMin + row * stepY, y1 = lastRow ? yMax : yMin + (row + 1) * stepY;
    for (let col = 0; col < grid; col += 1) {
      const lastCol = col + 1 === grid;
      const x0 = lastCol ? xMax - stepX : xMin + col * stepX, x1 = lastCol ? xMax : xMin + (col + 1) * stepX;
      const v0 = at(col, row), v1 = at(col + 1, row), v2 = at(col + 1, row + 1), v3 = at(col, row + 1);
      if (v0 === null || v1 === null || v2 === null || v3 === null) continue;
      const index = (v0 >= 0 ? 1 : 0) | (v1 >= 0 ? 2 : 0) | (v2 >= 0 ? 4 : 0) | (v3 >= 0 ? 8 : 0);
      if (index === 0 || index === 15) continue;
      const edges = [
        crossingPoint(x0, y0, v0, x1, y0, v1),
        crossingPoint(x1, y0, v1, x1, y1, v2),
        crossingPoint(x0, y1, v3, x1, y1, v2),
        crossingPoint(x0, y0, v0, x0, y1, v3),
      ];
      const flipSaddle = (index === 5 || index === 10) && (v0 + v1 + v2 + v3) / 4 >= 0;
      const pairs = flipSaddle ? MARCHING_EDGES[index === 5 ? 10 : 5] : MARCHING_EDGES[index];
      for (const [first, second] of pairs) segments.push({ a: edges[first], b: edges[second] });
    }
  }
  return stitchImplicitSegments(segments, xMin, xMax, yMin, yMax);
}
