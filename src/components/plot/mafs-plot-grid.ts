/**
 * Pure layout math for the Mafs-backed function plot. Choosing nice per-axis
 * spacings (1, 2, 2.5, 4, 5 x 10^k) and expanding the larger axis yields
 * square on-screen grid cells regardless of axis magnitude.
 */

export interface MafsGridRange {
  min: number;
  max: number;
}

export interface PlotGridLayoutInput {
  xDomain: MafsGridRange;
  yDomain: MafsGridRange;
  width: number;
  height: number;
  padding?: number;
  targetCellPx?: number;
  minCellPx?: number;
  maxCellPx?: number;
}

export interface PlotGridLayout {
  xLines: number;
  yLines: number;
  xRange: MafsGridRange;
  yRange: MafsGridRange;
  cellPx: number;
}

const NICE_MULTIPLIERS = [1, 2, 2.5, 4, 5];

const positiveOr = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) && (value as number) > 0 ? (value as number) : fallback;

/** Return a finite, ordered range; degenerate inputs get a modest span. */
export function normalizeGridRange(range: MafsGridRange): MafsGridRange {
  if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max)) return { min: 0, max: 1 };
  const min = Math.min(range.min, range.max);
  const max = Math.max(range.min, range.max);
  if (max > min) return { min, max };
  const center = (min + max) / 2;
  const half = Math.max(Math.abs(center) * 0.15, 0.5);
  return { min: center - half, max: center + half };
}

function centeredRange(range: MafsGridRange, span: number): MafsGridRange {
  const width = Math.max(span, range.max - range.min);
  const center = (range.min + range.max) / 2;
  return { min: center - width / 2, max: center + width / 2 };
}

/** Largest "nice" number (1, 2, 2.5, 4 or 5 x 10^k) not above `value`. */
export function niceGridStep(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const scaled = value / 10 ** exponent;
  const multiplier = [...NICE_MULTIPLIERS].reverse().find(c => c <= scaled + 1e-9) ?? NICE_MULTIPLIERS[0];
  return multiplier * 10 ** exponent;
}

function axisCandidates(span: number, pixels: number, minCellPx: number, maxCellPx: number): number[] {
  const min = (span * minCellPx) / pixels;
  const max = (span * maxCellPx) / pixels;
  const steps: number[] = [];
  if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min) {
    for (let exp = Math.floor(Math.log10(min)) - 1; exp <= Math.ceil(Math.log10(max)) + 1; exp += 1) {
      for (const m of NICE_MULTIPLIERS) {
        const step = m * 10 ** exp;
        if (step >= min * (1 - 1e-9) && step <= max * (1 + 1e-9)) steps.push(step);
      }
    }
  }
  return steps.length > 0 ? steps : [niceGridStep(span / 8)];
}

/** Choose per-axis grid spacings and visible ranges with square screen cells. */
export function plotGridLayout(input: PlotGridLayoutInput): PlotGridLayout {
  const width = positiveOr(input.width, 560);
  const height = positiveOr(input.height, 360);
  const padding = input.padding === undefined ? 0.04 : Math.max(0, input.padding);
  const targetCellPx = positiveOr(input.targetCellPx, 58);
  const minCellPx = positiveOr(input.minCellPx, 30);
  const maxCellPx = positiveOr(input.maxCellPx, 110);

  const pad = (domain: MafsGridRange) => {
    const r = normalizeGridRange(domain);
    const p = (r.max - r.min) * padding;
    return { min: r.min - p, max: r.max + p };
  };
  const xBase = pad(input.xDomain);
  const yBase = pad(input.yDomain);
  const xSpan = xBase.max - xBase.min;
  const ySpan = yBase.max - yBase.min;

  let best: { xLines: number; yLines: number; cellPx: number; score: number } | null = null;
  for (const xLines of axisCandidates(xSpan, width, minCellPx, maxCellPx)) {
    for (const yLines of axisCandidates(ySpan, height, minCellPx, maxCellPx)) {
      const xCell = (xLines * width) / xSpan;
      const yCell = (yLines * height) / ySpan;
      const cellPx = Math.min(xCell, yCell);
      if (!(cellPx > 0)) continue;
      const score = (Math.max(xCell, yCell) / cellPx - 1) * 4 + Math.abs(Math.log(cellPx / targetCellPx));
      if (!best || score < best.score) best = { xLines, yLines, cellPx, score };
    }
  }

  if (!best) {
    const xLines = niceGridStep(xSpan / 8);
    const yLines = niceGridStep(ySpan / 6);
    return { xLines, yLines, xRange: xBase, yRange: yBase, cellPx: Math.min((xLines * width) / xSpan, (yLines * height) / ySpan) };
  }
  return {
    xLines: best.xLines,
    yLines: best.yLines,
    xRange: centeredRange(xBase, (best.xLines * width) / best.cellPx),
    yRange: centeredRange(yBase, (best.yLines * height) / best.cellPx),
    cellPx: best.cellPx,
  };
}
