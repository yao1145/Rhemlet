import {
  useContext,
  useId,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { MafsPlotSurface, type PlotSurfaceSegment } from '../plot/mafs-visuals';
import { useHydrated } from './use-hydrated';
import {
  AxisTitleLabel,
  Notes,
  SERIES_COLORS,
  VisualMessage,
  axisLeft,
  chartDomain,
  clamp,
  formatAxisNumber,
  niceTicks,
  seriesColor,
  visualFrame,
  type Localize,
} from './visual-helpers';
import { LocalRenderIssue, LocalRenderIssueScope } from '../../react/rendering/document/render-issue';
import {
  MAX_LOCAL_PLOT_CURVES,
  MAX_LOCAL_PLOT_POINTS,
  MAX_LOCAL_PLOT_STEPS,
  LatexError,
  DocumentMath,
  compileLatex,
  compilePlotFormula,
  implicitGridSize,
  plotFormulaKind,
  sampleImplicit,
  sampleParametric,
  samplePlot,
  samplePolar,
  formatNumber,
  numberAttr,
  textAttr,
  useComponentView,
  useResetToken,
  type LatexEvaluationBudget,
  type LocalValue,
  type PlotPoint,
} from '../../react/component-utils';
import type { LocalComponentContext } from '../../react/component-api';

const PLOT_WIDTH = 520;
const PLOT_HEIGHT = 320;
const PLOT_SAMPLE_CACHE_LIMIT = 64;

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

interface PlotMath {
  id: string;
  source: string;
  scope?: Readonly<Record<string, string>>;
  environment?: Record<string, LocalValue>;
  formula?: ReturnType<typeof compilePlotFormula>;
}

interface PlotCurve {
  source: string;
  kind: 'explicit' | 'parametric' | 'polar' | 'implicit';
  expression: ReturnType<typeof compileLatex> | null;
  yExpression: ReturnType<typeof compileLatex> | null;
  points: PlotPoint[];
  segments: { x: number; y: number }[][];
  endpoint: number | null;
  error: string | null;
}

type PlotSampleResult =
  | { ok: true; curves: PlotCurve[]; notes: string[] }
  | { ok: false; message: string };

interface PlotBudgetState {
  revision: number;
  requestedPoints: Map<string, number>;
  totalRequestedPoints: number;
  evaluation: LatexEvaluationBudget;
}

const documentPlotBudgets = new WeakMap<object, PlotBudgetState>();
const documentPlotSamples = new WeakMap<object, Map<string, PlotSampleResult>>();
const documentPlotFormulas = new WeakMap<object, Map<string, ReturnType<typeof compilePlotFormula>>>();

function getMap<V>(weak: WeakMap<object, Map<string, V>>, key: object): Map<string, V> {
  let map = weak.get(key);
  if (!map) weak.set(key, map = new Map());
  return map;
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): V {
  if (map.size >= PLOT_SAMPLE_CACHE_LIMIT) map.delete(map.keys().next().value!);
  map.set(key, value);
  return value;
}

function plotBudgetState(runtime: object, revision: number): PlotBudgetState {
  let budget = documentPlotBudgets.get(runtime);
  if (!budget || budget.revision !== revision) {
    budget = { revision, requestedPoints: new Map(), totalRequestedPoints: 0, evaluation: { steps: 0, limit: MAX_LOCAL_PLOT_STEPS } };
    documentPlotBudgets.set(runtime, budget);
  }
  return budget;
}

function plotEnvironmentKey(
  mathItems: readonly PlotMath[],
  environment: Record<string, LocalValue>,
  runtime: object,
  revision: number,
  read: (name: string) => LocalValue,
): string {
  const cache = getMap(documentPlotFormulas, runtime);
  return mathItems.map((child) => {
    try {
      const recipe = child.source.trim();
      const formula = cache.get(recipe) ?? setBounded(cache, recipe, compilePlotFormula(recipe));
      child.formula = formula;
      if (child.scope) {
        const scoped: Record<string, LocalValue> = {};
        for (const name of formula.dependencies) {
          if (!Object.hasOwn(child.scope, name)) continue;
          try { scoped[name] = read(child.scope[name]); } catch { /* Missing parameters stay unbound. */ }
        }
        child.environment = scoped;
      }
      return JSON.stringify(formula.dependencies.map(name => (child.environment ?? environment)[name] ?? null));
    } catch {
      return `\u0003${revision}`;
    }
  }).join('\u0001');
}

function sampleDocumentPlot(
  nodeId: string,
  cacheKey: string,
  mathItems: readonly PlotMath[],
  documentEnvironment: Record<string, LocalValue>,
  min: number,
  max: number,
  samples: number,
  runtimeKey: object,
  revision: number,
  t: Localize,
): PlotSampleResult {
  const sampleCache = getMap(documentPlotSamples, runtimeKey);
  const cached = sampleCache.get(cacheKey);
  if (cached) return cached;

  const budget = plotBudgetState(runtimeKey, revision);
  const fail = (message: string) => setBounded(sampleCache, cacheKey, { ok: false, message });

  if (mathItems.length > MAX_LOCAL_PLOT_CURVES) {
    return fail(t(
      `plot supports at most ${MAX_LOCAL_PLOT_CURVES} curves, but has ${mathItems.length}.`,
      `plot 最多支持 ${MAX_LOCAL_PLOT_CURVES} 条曲线，当前为 ${mathItems.length} 条。`,
    ));
  }

  const requested = mathItems.reduce((sum, item) =>
    sum + ((item.formula?.kind ?? plotFormulaKind(item.source) ?? 'explicit') === 'implicit'
      ? implicitGridSize(samples) ** 2 : samples), 0);
  budget.totalRequestedPoints += requested - (budget.requestedPoints.get(nodeId) ?? 0);
  budget.requestedPoints.set(nodeId, requested);
  if (budget.totalRequestedPoints > MAX_LOCAL_PLOT_POINTS) {
    const total = budget.totalRequestedPoints;
    return fail(t(
      `The document's plot sample count exceeds the limit: ${total} requested, at most ${MAX_LOCAL_PLOT_POINTS} allowed. Reduce curves or samples.`,
      `整篇文档的绘图采样点超过上限：已请求 ${total} 个，最多 ${MAX_LOCAL_PLOT_POINTS} 个。请减少曲线或采样数。`,
    ));
  }

  const notes: string[] = [];
  let budgetFailure: string | null = null;
  const curves: PlotCurve[] = mathItems.map((mathItem, index) => {
    const source = mathItem.source.trim();
    const environment = mathItem.environment ?? documentEnvironment;
    const base = { source, kind: 'explicit' as const, expression: null, yExpression: null, points: [], segments: [], endpoint: null };
    try {
      const formula = mathItem.formula ?? compilePlotFormula(source);
      if (formula.kind === 'polar') {
        const res = samplePolar(formula.expression, environment, min, max, samples, budget.evaluation);
        return { ...base, kind: 'polar', expression: formula.expression, points: res.points, endpoint: res.endpoint, error: null };
      }
      if (formula.kind === 'parametric') {
        if (!formula.yExpression) throw new LatexError('latex-syntax', 'Parametric formulas need both x(t) and y(t).', 0);
        const res = sampleParametric(formula.expression, formula.yExpression, environment, min, max, samples, budget.evaluation);
        return { ...base, kind: 'parametric', expression: formula.expression, yExpression: formula.yExpression, points: res.points, endpoint: res.endpoint, error: null };
      }
      if (formula.kind === 'implicit') {
        const segments = sampleImplicit(formula.expression, environment, min, max, min, max, implicitGridSize(samples), budget.evaluation);
        return { ...base, kind: 'implicit', expression: formula.expression, segments, error: null };
      }
      const res = samplePlot(formula.expression, environment, min, max, samples, budget.evaluation);
      return { ...base, expression: formula.expression, points: res.points, endpoint: res.endpoint, error: null };
    } catch (cause) {
      const message = errorMessage(cause);
      if (cause instanceof LatexError && cause.code === 'latex-budget') budgetFailure = message;
      else notes.push(t(`Curve ${index + 1}: cannot compute (${message}).`, `曲线 ${index + 1}：无法计算（${message}）。`));
      return { ...base, error: message };
    }
  });
  if (budgetFailure !== null) {
    return fail(t(
      `Plot computation exceeded the shared execution budget: ${budgetFailure}`,
      `绘图计算超过共享执行预算：${budgetFailure}`,
    ));
  }
  return setBounded(sampleCache, cacheKey, { ok: true, curves, notes });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function splitCurveSegments(
  points: PlotPoint[],
  shouldBreak: (prev: { x: number; y: number }, next: { x: number; y: number }) => boolean,
): { x: number; y: number }[][] {
  const segments: { x: number; y: number }[][] = [];
  let current: { x: number; y: number }[] = [];
  for (const point of points) {
    if (point.y === null || !Number.isFinite(point.x)) {
      if (current.length > 0) segments.push(current);
      current = [];
      continue;
    }
    const next = { x: point.x, y: point.y };
    const previous = current[current.length - 1];
    if (previous && shouldBreak(previous, next)) {
      segments.push(current);
      current = [];
    }
    current.push(next);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function parametricSegments(points: PlotPoint[], xDomain: { min: number; max: number }, yDomain: { min: number; max: number }) {
  const xSpan = xDomain.max - xDomain.min || 1;
  const ySpan = yDomain.max - yDomain.min || 1;
  const stepDist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot((b.x - a.x) / xSpan, (b.y - a.y) / ySpan);
  const distances: number[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (prev.y !== null && curr.y !== null && Number.isFinite(prev.x) && Number.isFinite(curr.x)) {
      distances.push(stepDist({ x: prev.x, y: prev.y }, { x: curr.x, y: curr.y }));
    }
  }
  const threshold = Math.max(median(distances) * 6, 0.35);
  return splitCurveSegments(points, (prev, next) => stepDist(prev, next) > threshold);
}

export function PlotView(context: LocalComponentContext) {
  const recoverRenderErrors = useContext(LocalRenderIssueScope) !== null;
  const { content, mode, locale, t } = useComponentView(context);
  const staticMode = mode === 'static';
  const useMafs = useHydrated() && !staticMode;
  const [activeX, setActiveX] = useState<number | null>(null);
  const [focusedCurve, setFocusedCurve] = useState<number | null>(null);
  useResetToken(context, () => { setActiveX(null); setFocusedCurve(null); });

  const readoutId = useId();
  const label = textAttr(context, 'label', '') || t('Function plot', '函数图');
  const xLabel = textAttr(context, 'x-label', 'x');
  const yLabel = textAttr(context, 'y-label', 'y');
  const min = context.content.attrs.min === undefined ? -10 : numberAttr(context, 'min', -10);
  const max = context.content.attrs.max === undefined ? 10 : numberAttr(context, 'max', 10);
  const samples = Math.min(2000, Math.max(2, Math.floor(numberAttr(context, 'points', numberAttr(context, 'samples', 200)))));
  const mathItems: PlotMath[] = context.children.math().map(item => ({ id: item.id, source: item.text, scope: item.macroMathScope }));

  let environment: Record<string, LocalValue> = {};
  let revision = 0;
  try {
    const snapshot = context.runtime.snapshot();
    environment = { ...snapshot.state } as Record<string, LocalValue>;
    revision = snapshot.revision;
  } catch {
    environment = {};
  }
  const mathKey = mathItems.map(child => `${child.id}\u0000${child.source}`).join('\u0001');
  const cacheKey = `${content.id}\u0000${min}\u0000${max}\u0000${samples}\u0000${locale}\u0000${mathKey}`;
  const runtimeKey = context.runtime.identity;
  const environmentKey = plotEnvironmentKey(mathItems, environment, runtimeKey, revision,
    name => context.runtime.evaluate(name) as LocalValue);
  const sampleKey = `${cacheKey}\u0002${environmentKey}`;

  const sampled = useMemo<PlotSampleResult>(() => {
    if (mathItems.length === 0 || min === null || max === null || !(max > min)) {
      return { ok: true, curves: [], notes: [] };
    }
    return sampleDocumentPlot(content.id, sampleKey, mathItems, environment, min, max, samples, runtimeKey, revision, t);
  }, [cacheKey, environmentKey, content.id, runtimeKey, t]);

  if (mathItems.length === 0) {
    return visualFrame(context, 'local-visual-plot', label,
      <VisualMessage message={t('plot body requires one or more $$ formula blocks.', 'plot 正文需要一个或多个 $$ 公式块。')} kind="alert" />);
  }
  if (min === null || max === null || !(max > min)) {
    return visualFrame(context, 'local-visual-plot', label,
      <VisualMessage message={t('plot min must be less than max.', 'plot 的 min 必须小于 max。')} kind="alert" />);
  }
  if (!sampled.ok) {
    return visualFrame(context, 'local-visual-plot', label, <VisualMessage message={sampled.message} kind="alert" />);
  }

  const { curves, notes } = sampled;
  const finitePoints = curves
    .flatMap(curve => [...curve.points, ...curve.segments.flat()])
    .filter((p): p is PlotPoint & { y: number } => p.y !== null && Number.isFinite(p.y) && Number.isFinite(p.x));
  if (recoverRenderErrors) {
    const failure = curves.find(curve => curve.error !== null)?.error;
    if (failure || finitePoints.length === 0) {
      return <LocalRenderIssue message={failure || t('No plottable values in the current range', '当前范围内没有可绘制的值')} />;
    }
  }

  const legend = (
    <div className="local-visual-plot-legend" role="list" aria-label={t('Curve legend', '曲线图例')}>
      {curves.map((curve, index) => {
        const formula = (
          <span className="local-visual-plot-legend-text">
            <span className="local-visual-plot-formula"><DocumentMath source={curve.source} /></span>
          </span>
        );
        return (
          <div key={`curve-legend-${index}`} className={`local-visual-plot-legend-item${focusedCurve === index ? ' is-focused' : ''}`} role="listitem">
            <span className="local-visual-swatch" style={{ backgroundColor: seriesColor(index) }} aria-hidden="true" />
            {useMafs ? (
              <button
                type="button"
                className="local-visual-plot-legend-button"
                aria-pressed={focusedCurve === index}
                title={t('Focus this curve', '聚焦这条曲线')}
                onClick={() => setFocusedCurve(current => (current === index ? null : index))}
              >
                {formula}
              </button>
            ) : formula}
          </div>
        );
      })}
    </div>
  );

  if (finitePoints.length === 0) {
    return visualFrame(context, 'local-visual-plot', label, <>
      <VisualMessage message={t('No plottable values in the current range', '当前范围内没有可绘制的值')} />
      <Notes notes={notes} />
      {legend}
    </>);
  }

  const hasFitted = curves.some(curve => curve.kind !== 'explicit');
  const hasExplicit = curves.some(curve => curve.kind === 'explicit');
  const xDomain = hasFitted
    ? chartDomain([...finitePoints.map(p => p.x), ...(hasExplicit ? [min, max] : [])], false)
    : { min, max };
  const yDomain = chartDomain(finitePoints.map(p => p.y), false);
  const yTicks = niceTicks(yDomain.min, yDomain.max, 5);
  const xTicks = niceTicks(xDomain.min, xDomain.max, 5);
  const plotLeft = axisLeft(yTicks, Boolean(yLabel));
  const plotRight = PLOT_WIDTH - 14;
  const plotTop = 16;
  const plotBottom = PLOT_HEIGHT - 46;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const xOf = (x: number) => plotLeft + ((x - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth;
  const yOf = (y: number) => plotTop + ((yDomain.max - y) / (yDomain.max - yDomain.min)) * plotHeight;

  const explicitPoints = curves.filter(c => c.kind === 'explicit').flatMap(c => c.points)
    .filter((p): p is PlotPoint & { y: number } => p.y !== null && Number.isFinite(p.y) && Number.isFinite(p.x));
  const medianAbs = median(explicitPoints.map(p => Math.abs(p.y)));
  const consecutiveDeltas: number[] = [];
  for (const curve of curves) {
    if (curve.kind !== 'explicit') continue;
    for (let i = 1; i < curve.points.length; i += 1) {
      const prev = curve.points[i - 1];
      const curr = curve.points[i];
      if (prev.y !== null && curr.y !== null) consecutiveDeltas.push(Math.abs(curr.y - prev.y));
    }
  }
  const medianDelta = median(consecutiveDeltas);
  const ySpan = yDomain.max - yDomain.min;
  const curveSegments = curves.map((curve) => {
    if (curve.kind === 'implicit') return curve.segments;
    if (curve.kind === 'parametric' || curve.kind === 'polar') return parametricSegments(curve.points, xDomain, yDomain);
    return splitCurveSegments(curve.points, (prev, next) => {
      const delta = Math.abs(next.y - prev.y);
      const asymptote = prev.y * next.y < 0 && Math.min(Math.abs(prev.y), Math.abs(next.y)) > Math.max(1, medianAbs * 8);
      return asymptote || (delta > ySpan * 0.8 && delta > Math.max(medianDelta, 1e-9) * 10);
    });
  });

  const readoutBudget: LatexEvaluationBudget = { steps: 0, limit: MAX_LOCAL_PLOT_STEPS };
  const curvePointAt = (curveIndex: number, x: number): { x: number; y: number } | null => {
    const curve = curves[curveIndex];
    if (!curve) return null;
    if (curve.expression && curve.kind === 'explicit') {
      try {
        const value = curve.expression.evaluate(x, mathItems[curveIndex]?.environment ?? environment, readoutBudget);
        if (typeof value === 'number' && Number.isFinite(value)) return { x, y: value };
      } catch { /* Fall back to nearest sampled point. */ }
    }
    let best: PlotPoint | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const consider = (point: PlotPoint) => {
      if (point.y === null || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
      const dist = Math.abs(point.x - x);
      if (dist < bestDistance) { bestDistance = dist; best = point; }
    };
    for (const point of curve.points) consider(point);
    for (const segment of curve.segments) for (const point of segment) consider(point);
    return best && (best as PlotPoint).y !== null ? { x: (best as PlotPoint).x, y: (best as PlotPoint).y as number } : null;
  };

  const clampX = (value: number) => clamp(value, xDomain.min, xDomain.max);
  const step = (xDomain.max - xDomain.min) / 100;
  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0) return;
    setActiveX(xDomain.min + clamp((event.clientX - rect.left) / rect.width, 0, 1) * (xDomain.max - xDomain.min));
  };
  const handleKeyDown = (event: ReactKeyboardEvent<Element>) => {
    const mid = (xDomain.min + xDomain.max) / 2;
    const delta = step * (event.shiftKey ? 10 : 1);
    const next = event.key === 'ArrowRight' ? (activeX ?? mid) + delta
      : event.key === 'ArrowLeft' ? (activeX ?? mid) - delta
        : event.key === 'Home' ? xDomain.min
          : event.key === 'End' ? xDomain.max
            : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    setActiveX(clampX(next));
  };

  const readX = staticMode || activeX === null ? null : clampX(activeX);
  const surfaceSegments: PlotSurfaceSegment[] = curveSegments.flatMap((segs, curve) =>
    segs.filter(points => points.length > 1).map(points => ({ curve, points })));
  const activeSamples = readX === null ? null : curves.map((_, index) => curvePointAt(index, readX));
  const plotLabel = t(
    `${label}, range ${formatNumber(min)} to ${formatNumber(max)}, ${samples} samples`,
    `${label}，区间 ${formatNumber(min)} 到 ${formatNumber(max)}，${samples} 个采样点`,
  );
  const readout = readX === null || !activeSamples
    ? t('Use the left and right arrows to read values.', '用左右方向键读取数值。')
    : `${t(`x = ${formatNumber(readX)}; `, `x = ${formatNumber(readX)}；`)}${curves.map((curve, index) => {
      const status = curve.error
        ? t('cannot compute', '无法计算')
        : activeSamples[index] === null
          ? t('undefined', '无定义')
          : formatNumber(activeSamples[index]!.y);
      return t(`Curve ${index + 1}: `, `曲线 ${index + 1}：`) + status;
    }).join(t('; ', '；'))}`;

  const resetFocus = () => setActiveX(current => current ?? (xDomain.min + xDomain.max) / 2);

  return visualFrame(context, 'local-visual-plot', label, <>
    {staticMode ? null : (
      <div className={useMafs || readX === null ? 'local-visual-sr-only' : 'local-visual-readout'} id={readoutId} aria-live="polite" data-rhm-part="readout">
        {readout}
      </div>
    )}
    <div className="local-visual-svg-wrap" data-rhm-part="plot">
      {useMafs ? (
        <MafsPlotSurface
          label={plotLabel} readoutId={readoutId} xDomain={xDomain} yDomain={yDomain}
          segments={surfaceSegments} colors={SERIES_COLORS} focused={focusedCurve}
          onFocusedChange={setFocusedCurve} onActiveXChange={setActiveX}
          curvePointAt={curvePointAt} onKeyDown={handleKeyDown}
          onFocus={resetFocus} onBlur={() => setActiveX(null)}
        />
      ) : (
        <svg
          className="local-visual-svg"
          viewBox={`0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`}
          role="group"
          aria-label={plotLabel}
          aria-describedby={staticMode ? undefined : readoutId}
          tabIndex={staticMode ? undefined : 0}
          onPointerMove={staticMode ? undefined : handlePointerMove}
          onPointerLeave={staticMode ? undefined : () => setActiveX(null)}
          onFocus={staticMode ? undefined : resetFocus}
          onBlur={staticMode ? undefined : () => setActiveX(null)}
          onKeyDown={staticMode ? undefined : handleKeyDown}
        >
          {yTicks.map(tick => (
            <g key={`y-${tick}`}>
              <line className="local-visual-grid-line" x1={plotLeft} x2={plotRight} y1={yOf(tick)} y2={yOf(tick)} />
              <text className="local-visual-axis-label" x={plotLeft - 6} y={yOf(tick)} textAnchor="end" dominantBaseline="central">{formatAxisNumber(tick)}</text>
            </g>
          ))}
          {yDomain.min < 0 && yDomain.max > 0 ? <line className="local-visual-zero-line" x1={plotLeft} x2={plotRight} y1={yOf(0)} y2={yOf(0)} /> : null}
          <line className="local-visual-axis-line" x1={plotLeft} x2={plotRight} y1={plotBottom} y2={plotBottom} />
          <line className="local-visual-axis-line" x1={plotLeft} x2={plotLeft} y1={plotTop} y2={plotBottom} />
          {xTicks.map(tick => (
            <g key={`x-${tick}`}>
              <line className="local-visual-tick" x1={xOf(tick)} x2={xOf(tick)} y1={plotBottom} y2={plotBottom + 5} />
              <text className="local-visual-axis-label" x={xOf(tick)} y={plotBottom + 19} textAnchor="middle">{formatAxisNumber(tick)}</text>
            </g>
          ))}
          {xLabel ? (
            <text className="local-visual-axis-title" x={(plotLeft + plotRight) / 2} y={PLOT_HEIGHT - 2} textAnchor="middle">
              <AxisTitleLabel text={xLabel} max={Math.max(8, Math.floor((plotRight - plotLeft) / 12))} />
            </text>
          ) : null}
          {yLabel ? (
            <text className="local-visual-axis-title" transform={`translate(12 ${(plotTop + plotBottom) / 2}) rotate(-90)`} textAnchor="middle">
              <AxisTitleLabel text={yLabel} max={Math.max(8, Math.floor(plotHeight / 12))} />
            </text>
          ) : null}
          {curveSegments.map((segments, curveIndex) => segments.map((segment, segmentIndex) => (
            segment.length < 2 ? null : (
              <path
                key={`curve-${curveIndex}-${segmentIndex}`}
                className="local-visual-plot-line"
                d={segment.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(p.x)} ${yOf(p.y)}`).join(' ')}
                fill="none" style={{ stroke: seriesColor(curveIndex) }} strokeWidth={2.4}
                strokeLinejoin="round" strokeLinecap="round"
              />
            )
          )))}
          {readX !== null ? <line className="local-visual-guide" x1={xOf(readX)} x2={xOf(readX)} y1={plotTop} y2={plotBottom} /> : null}
          {activeSamples?.map((sample, index) => sample && (
            <circle
              key={`active-${index}`} className="local-visual-active-point"
              cx={xOf(sample.x)} cy={yOf(sample.y)} r={4.5}
              style={{ fill: seriesColor(index), stroke: 'var(--rhm-chart-mark-stroke, var(--surface))' }}
              strokeWidth={1.5}
            />
          ))}
        </svg>
      )}
    </div>
    <Notes notes={notes} />
    {legend}
  </>, 'plot');
}
