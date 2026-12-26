import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { DefaultChartProps, DefaultChartRow } from './default-chart-types';
import { ChartMotionArc, ChartMotionCircle, ChartMotionPath, ChartMotionRect } from './chart-motion';
import { formatDataTableNumber, type DataTableColumnSpec } from '../table/data-table-model';
import {
  activationKey,
  axisLeft,
  categoryTickIndexes,
  chartDomain,
  clamp,
  computeBarRect,
  focusNeighbor,
  formatAxisNumber,
  niceTicks,
  seriesColor,
  sliceAngles,
  splitSeriesSegments,
  toggleSetIndex,
} from '../shared/visual-helpers';

const DIM_OPACITY = 'var(--rmd-chart-dim-opacity)';
const FALLBACK_WIDTH = 640;
const LINE_WIDTH = 'var(--rmd-chart-line-width)';
const HIGHLIGHT_LINE_WIDTH = 'max(var(--rmd-chart-line-width), var(--rmd-chart-line-highlight-width))';
const POINT_STROKE_WIDTH = 'var(--rmd-chart-point-stroke-width)';
const AREA_OPACITY = 'var(--rmd-chart-area-opacity)';
const SURFACE_STROKE = 'var(--rmd-chart-mark-stroke, var(--surface))';
const AXIS_FILL = 'var(--rmd-chart-axis, var(--chart-axis))';
const GRID_STROKE = 'var(--rmd-chart-grid, var(--chart-grid))';
const AXIS_TITLE_FILL = 'var(--rmd-chart-axis-title, var(--ink-soft))';
const GUIDE_STROKE = 'var(--rmd-chart-guide, var(--line-strong))';

type ActiveSource = 'keyboard' | 'pointer';
type ActiveState =
  | { mode: 'column'; rowId: string; anchorY: number; source: ActiveSource }
  | { mode: 'bar' | 'point'; rowId: string; series: number; source: ActiveSource }
  | { mode: 'slice'; rowId: string; source: ActiveSource };

interface TooltipLine {
  key: string;
  color: string;
  label: string;
  value: string;
}

const KIND_LABELS: Record<DefaultChartProps['kind'], [string, string]> = {
  bar: ['bar chart', '柱状图'],
  line: ['line chart', '折线图'],
  area: ['area chart', '面积图'],
  scatter: ['scatter chart', '散点图'],
  donut: ['donut chart', '环形图'],
  pie: ['pie chart', '饼图'],
};

const rowIdentity = (row: DefaultChartRow) => (row.keyValue ? `k:${row.keyValue}` : `i:${row.index}`);
const formatShare = (value: number, total: number) =>
  total > 0 ? `${Number(((value / total) * 100).toFixed(1))}%` : '0%';
const truncate = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : text;
};
const valueOf = (row: DefaultChartRow, position: number): number | null => {
  const value = row.values[position];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

/**
 * Readout text for one chart value. An authored generated-column format wins
 * when it produces text; plain or failed formats keep the compact chart text.
 * Axis ticks never use this helper.
 */
export function formatChartValue(value: number, spec?: DataTableColumnSpec): string {
  if (!Number.isFinite(value)) return '—';
  if (spec !== undefined) {
    const formatted = formatDataTableNumber(value, spec);
    if (formatted !== null) return formatted;
  }
  return formatAxisNumber(value);
}

function selectActive(current: ActiveState | null, next: ActiveState): ActiveState {
  if (!current || current.mode !== next.mode || current.rowId !== next.rowId || current.source !== next.source) {
    return next;
  }
  if (current.mode === 'bar' || current.mode === 'point') {
    return current.series === (next as { series: number }).series ? current : next;
  }
  return current;
}

export function DefaultChart(props: DefaultChartProps) {
  const {
    kind, title, xLabel, yLabel, rows, seriesNames, numericX, valueFormats,
    selectionEnabled, selectedRowKey, onSelect, resetToken, t,
  } = props;

  const valueText = (position: number, value: number) => formatChartValue(value, valueFormats?.[position]);
  const isSliceKind = kind === 'donut' || kind === 'pie';
  const [hiddenSeries, setHiddenSeries] = useState<Set<number>>(() => new Set());
  const [hiddenSlices, setHiddenSlices] = useState<Set<number>>(() => new Set());
  const [highlight, setHighlight] = useState<number | null>(null);
  const [active, setActive] = useState<ActiveState | null>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const [tipSize, setTipSize] = useState({ width: 230, height: 140 });
  const rootRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const readoutId = useId();
  const height = width < 520 ? 292 : 330;
  const rowSignature = rows.map(rowIdentity).join('\u0001');
  const seriesSignature = seriesNames.join('\u0001');

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const update = (next: number) => {
      if (Number.isFinite(next) && next > 0) setWidth(Math.round(next));
    };
    if (typeof ResizeObserver === 'undefined') {
      update(element.getBoundingClientRect().width);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      if (entries[0]) update(entries[0].contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setHiddenSeries(current => current.size ? new Set() : current);
    setHiddenSlices(current => current.size ? new Set() : current);
  }, [resetToken, rowSignature, seriesSignature]);

  useEffect(() => {
    setHighlight(null);
    setActive(null);
  }, [resetToken, kind, rowSignature, seriesSignature]);

  useEffect(() => {
    if (!active) return;
    const element = tooltipRef.current;
    if (!element) return;
    const update = () => {
      const next = { width: element.offsetWidth, height: element.offsetHeight };
      setTipSize(current => (current.width === next.width && current.height === next.height ? current : next));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [active, width, height, rows]);

  const hasReadout = active !== null;
  useEffect(() => {
    if (!hasReadout) return;
    const dismiss = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setActive(null); };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [hasReadout]);

  const hiddenSet = isSliceKind ? hiddenSlices : hiddenSeries;
  const visibleShareTotal = isSliceKind
    ? rows.reduce((sum, row, index) => (hiddenSlices.has(index) ? sum : sum + Math.max(0, valueOf(row, 0) ?? 0)), 0)
    : 0;
  const legendItems = isSliceKind
    ? rows.map((row, index) => ({
      index,
      label: row.label,
      color: seriesColor(index),
      disabled: (valueOf(row, 0) ?? 0) <= 0,
    }))
    : seriesNames.map((name, index) => ({ index, label: name, color: seriesColor(index), disabled: false }));
  const activeSeries = active?.mode === 'slice'
    ? rows.findIndex(row => rowIdentity(row) === active.rowId)
    : active?.mode === 'bar' || active?.mode === 'point' ? active.series : null;
  const emphasis = highlight ?? activeSeries;
  const focused = emphasis !== null
    && emphasis >= 0
    && emphasis < legendItems.length
    && !hiddenSet.has(emphasis)
    && (!isSliceKind || (valueOf(rows[emphasis], 0) ?? 0) > 0)
    ? emphasis
    : null;
  const dimmed = (index: number) => (focused === null || focused === index ? 1 : DIM_OPACITY);
  const rowSelected = (row: DefaultChartRow) => selectionEnabled && row.keyValue !== '' && row.keyValue === selectedRowKey;
  const activateState = (next: ActiveState) => setActive(current => selectActive(current, next));
  const toggleLegendItem = (index: number) => {
    setActive(null);
    setHighlight(null);
    (isSliceKind ? setHiddenSlices : setHiddenSeries)(current => toggleSetIndex(current, index));
  };

  const markProps = (row: DefaultChartRow, ariaLabel: string, onFocus: () => void) => {
    const selectable = selectionEnabled && row.keyValue !== '';
    return {
      'data-chart-mark': '',
      'data-chart-selectable': selectable ? '' : undefined,
      tabIndex: 0,
      role: selectable ? ('button' as const) : ('img' as const),
      'aria-pressed': selectable ? row.keyValue === selectedRowKey : undefined,
      'aria-label': ariaLabel,
      onFocus,
      onBlur: () => setActive(null),
      onClick: selectable ? () => onSelect(row.keyValue) : undefined,
      onKeyDown: (event: ReactKeyboardEvent<SVGElement>) => {
        if (activationKey(event)) {
          if (selectable) { event.preventDefault(); onSelect(row.keyValue); }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          setActive(null);
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          focusNeighbor(event, 1);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          focusNeighbor(event, -1);
        }
      },
    };
  };

  const renderLegend = (label: string) => (
    <div
      className="rmd-chart-legend"
      role="group"
      aria-label={label}
      data-rmd-part="legend"
      style={{ display: 'flex', flexWrap: 'wrap', minWidth: 0 }}
    >
      {legendItems.map((item) => {
        const off = hiddenSet.has(item.index);
        const share = isSliceKind
          ? off ? '—' : formatShare(Math.max(0, valueOf(rows[item.index], 0) ?? 0), visibleShareTotal)
          : null;
        const enter = () => { if (!off) setHighlight(item.index); };
        const leave = () => setHighlight(current => (current === item.index ? null : current));
        return (
          <button
            key={`legend-${item.index}-${item.label}`}
            type="button"
            className={`rmd-chart-legend-item${off ? ' is-off' : ''}${focused === item.index ? ' is-highlighted' : ''}`}
            data-rmd-appearance="custom"
            data-series={item.index}
            aria-pressed={!off}
            aria-label={share === null ? undefined : `${item.label} ${share}`}
            disabled={item.disabled}
            title={item.label}
            style={{ minWidth: 0, maxWidth: '100%', opacity: item.disabled ? 0.42 : undefined }}
            onClick={() => toggleLegendItem(item.index)}
            onPointerEnter={enter}
            onPointerLeave={leave}
            onFocus={enter}
            onBlur={leave}
          >
            <span className="rmd-chart-swatch" style={{ backgroundColor: item.color }} aria-hidden="true" />
            <span
              className="rmd-chart-legend-label"
              style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {item.label}
            </span>
            {share !== null ? <span className="rmd-chart-legend-share">{share}</span> : null}
          </button>
        );
      })}
    </div>
  );

  const renderShell = (stage: ReactNode, emptyMessage: string | null, readoutText?: string) => (
    <div
      ref={rootRef}
      className={`rmd-chart rmd-chart-${kind}`}
      data-rmd-chart-kind={kind}
      data-rmd-component="chart"
      style={{ minWidth: 0, maxWidth: '100%' }}
    >
      {renderLegend(isSliceKind
        ? t('Legend, toggle items', '图例，可开关项')
        : t('Legend, toggle series', '图例，可开关系列'))}
      {emptyMessage ? (
        <p className="rmd-chart-empty" role="status">{emptyMessage}</p>
      ) : (
        <div
          className="rmd-chart-stage"
          data-rmd-part="plot"
          style={{
            position: 'relative',
            width: '100%',
            minWidth: 0,
            '--rmd-chart-stage-aspect': `${width} / ${height}`,
          } as CSSProperties}
        >
          {stage}
        </div>
      )}
      <div
        id={readoutId}
        className={readoutText ? 'rmd-chart-readout' : 'local-visual-sr-only'}
        aria-live={active?.source === 'keyboard' ? 'polite' : 'off'}
        aria-atomic="true"
        data-rmd-part="readout"
      >
        {readoutText || (emptyMessage ? null : t('Use the arrow keys to move between data points.', '用方向键切换数据点。'))}
      </div>
    </div>
  );

  const renderTooltip = (titleText: string, lines: TooltipLine[], foot: ReactNode, anchorX: number, anchorY: number) => {
    const offset = 14;
    const preferredLeft = anchorX + offset + tipSize.width <= width - 8
      ? anchorX + offset
      : anchorX - tipSize.width - offset;
    const left = clamp(preferredLeft, 8, Math.max(8, width - tipSize.width - 8));
    const top = clamp(anchorY - tipSize.height / 2, 8, Math.max(8, height - tipSize.height - 8));
    return (
      <div
        ref={tooltipRef}
        className="rmd-chart-tooltip"
        role="tooltip"
        style={{ left, top, position: 'absolute', maxWidth: 'calc(100% - 16px)', pointerEvents: 'none' }}
      >
        <div className="rmd-chart-tooltip-title" style={{ overflowWrap: 'anywhere' }}>{titleText}</div>
        {lines.map((line) => (
          <div className="rmd-chart-tooltip-row" key={line.key}>
            <span className="rmd-chart-tooltip-label" style={{ overflowWrap: 'anywhere' }}>
              <span className="rmd-chart-tooltip-dot" style={{ backgroundColor: line.color }} aria-hidden="true" />
              {line.label}
            </span>
            <span className="rmd-chart-tooltip-value">{line.value}</span>
          </div>
        ))}
        {foot ? <div className="rmd-chart-tooltip-foot" style={{ overflowWrap: 'anywhere' }}>{foot}</div> : null}
      </div>
    );
  };

  /* ---------------------------------------------------------------- Donut / pie */
  if (isSliceKind) {
    const sliceValues = rows.map(row => {
      const value = valueOf(row, 0);
      return value !== null && value >= 0 ? value : null;
    });
    const positiveCount = sliceValues.filter((value): value is number => value !== null && value > 0).length;
    const emptyMessage = rows.length === 0
      ? t('No data rows to plot', '没有可绘制的数据行')
      : positiveCount === 0
        ? t('No share to display', '暂无占比')
        : visibleShareTotal <= 0
          ? t('All items are hidden. Use the legend to show them again.', '所有项已隐藏，可在图例中重新显示。')
          : null;
    if (emptyMessage) return renderShell(null, emptyMessage);

    const visibleSliceIndexes = rows.map((_, i) => i).filter(i => !hiddenSlices.has(i) && (sliceValues[i] ?? 0) > 0);
    const slices = sliceAngles(visibleSliceIndexes, i => sliceValues[i] as number, visibleShareTotal);
    const outer = Math.max(22, Math.min(132, Math.min(width, height) / 2 - 22));
    const inner = kind === 'donut' ? Math.max(0, outer * 0.66) : 0;
    const cx = width / 2;
    const cy = height / 2;

    const activeIndex = active?.mode === 'slice' ? rows.findIndex(row => rowIdentity(row) === active.rowId) : -1;
    const activeSlice = activeIndex >= 0 ? slices.find(s => s.index === activeIndex) : undefined;
    let tooltip: ReactNode = null;
    let activeReadout = '';
    let guide: ReactNode = null;

    if (activeSlice) {
      const row = rows[activeSlice.index];
      const share = formatShare(activeSlice.value, visibleShareTotal);
      const mid = (activeSlice.start + activeSlice.end) / 2;
      const radius = (outer + inner) / 2;
      const anchorX = cx + Math.cos(mid) * radius;
      const anchorY = cy + Math.sin(mid) * radius;
      const formatted = valueText(0, activeSlice.value);
      tooltip = renderTooltip(
        row.label,
        [{ key: `slice-${activeSlice.index}`, color: seriesColor(activeSlice.index), label: seriesNames[0] || t('Value', '数值'), value: formatted }],
        <>{share} {t('of visible total', '占可见合计')} {valueText(0, visibleShareTotal)}</>,
        anchorX,
        anchorY,
      );
      activeReadout = `${row.label}: ${formatted}, ${share}`;
      guide = <circle cx={anchorX} cy={anchorY} r={4} fill={seriesColor(activeSlice.index)} stroke={SURFACE_STROKE} strokeWidth={2} pointerEvents="none" />;
    }

    const stage = (
      <>
        <svg
          className="rmd-chart-svg"
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="group"
          aria-label={t(`${title}, ${KIND_LABELS[kind][0]}, ${rows.length} items`, `${title}，${KIND_LABELS[kind][1]}，共 ${rows.length} 项`)}
          aria-describedby={readoutId}
          style={{ display: 'block', width: '100%', touchAction: 'pan-y' }}
        >
          {kind === 'donut' ? (
            <g aria-hidden="true">
              <text x={cx} y={cy - 2} textAnchor="middle" fill="var(--ink)" style={{ fontSize: 18, fontWeight: 650, fontVariantNumeric: 'tabular-nums' }}>
                {valueText(0, visibleShareTotal)}
              </text>
              <text x={cx} y={cy + 17} textAnchor="middle" fill="var(--ink-muted)" style={{ fontSize: 11 }}>
                {truncate(seriesNames[0] ?? '', 16)}
              </text>
            </g>
          ) : null}
          {slices.map((slice) => {
            const row = rows[slice.index];
            const id = rowIdentity(row);
            const share = formatShare(slice.value, visibleShareTotal);
            const formatted = valueText(0, slice.value);
            const activate = () => activateState({ mode: 'slice', rowId: id, source: 'pointer' });
            return (
              <ChartMotionArc
                key={`slice-${slice.index}`}
                cx={cx}
                cy={cy}
                outerRadius={outer}
                innerRadius={inner}
                startAngle={slice.start}
                endAngle={slice.end}
                fill={seriesColor(slice.index)}
                stroke={SURFACE_STROKE}
                strokeWidth={POINT_STROKE_WIDTH}
                className={`local-visual-donut-slice${rowSelected(row) ? ' is-selected' : ''}`}
                data-rmd-part="slice"
                data-series={slice.index}
                style={{
                  opacity: dimmed(slice.index),
                  transform: focused === slice.index ? 'scale(1.035)' : 'scale(1)',
                  transformOrigin: `${cx}px ${cy}px`,
                  transformBox: 'view-box',
                }}
                {...markProps(
                  row,
                  t(`${row.label}: ${formatted}, ${share}`, `${row.label}：${formatted}，${share}`),
                  () => activateState({ mode: 'slice', rowId: id, source: 'keyboard' }),
                )}
                onPointerEnter={activate}
                onPointerMove={activate}
                onPointerLeave={() => setActive(c => (c?.mode === 'slice' && c.rowId === id && c.source === 'pointer' ? null : c))}
              />
            );
          })}
          {guide}
        </svg>
        {tooltip}
      </>
    );
    return renderShell(stage, null, activeReadout);
  }

  /* ---------------------------------------------------------------- Cartesian */
  const visibleSeries = seriesNames.map((_, i) => i).filter(i => !hiddenSeries.has(i));
  if (visibleSeries.length === 0) {
    return renderShell(null, seriesNames.length === 0
      ? t('No values to read', '没有可读取的数值')
      : t('All series are hidden. Use the legend to show them again.', '所有系列已隐藏，可在图例中重新显示。'));
  }
  if (rows.length === 0) return renderShell(null, t('No data rows to plot', '没有可绘制的数据行'));

  const useNumericX = kind === 'scatter' || (kind !== 'bar' && numericX);
  const plotRows = useNumericX ? rows.filter(row => row.xValue !== null && Number.isFinite(row.xValue)) : rows;
  if (plotRows.length === 0) return renderShell(null, t('No data rows to plot', '没有可绘制的数据行'));

  const rowPositions = new Map(rows.map((row, index) => [row, index]));
  const allValues = plotRows.flatMap(row =>
    visibleSeries.flatMap(pos => { const v = valueOf(row, pos); return v === null ? [] : [v]; }));
  if (allValues.length === 0) return renderShell(null, t('No values to read', '没有可读取的数值'));

  const narrow = width < 520;
  const yDomain = chartDomain(allValues, kind === 'bar' || kind === 'area');
  const yTicks = niceTicks(yDomain.min, yDomain.max, narrow ? 4 : 5);
  const plotLeft = Math.min(Math.max(32, axisLeft(yTicks, Boolean(yLabel), 42)), Math.max(30, width * 0.42));
  const plotRight = Math.max(plotLeft + 8, width - 12);
  const plotTop = 16;
  const plotBottom = height - (xLabel ? 48 : 34);
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const yOf = (value: number) => plotTop + ((yDomain.max - value) / (yDomain.max - yDomain.min)) * plotHeight;
  const zeroY = yOf(clamp(0, yDomain.min, yDomain.max));

  const xValues = plotRows.map(row => row.xValue).filter((v): v is number => v !== null);
  const xDomain = useNumericX && xValues.length > 0 ? chartDomain(xValues, false) : null;
  const bandWidth = plotWidth / Math.max(1, rows.length);
  const categoryX = (row: DefaultChartRow) => plotLeft + bandWidth * ((rowPositions.get(row) ?? 0) + 0.5);
  const xOfRow = (row: DefaultChartRow): number | null => xDomain
    ? (row.xValue === null ? null : plotLeft + ((row.xValue - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth)
    : categoryX(row);

  const xTicks = xDomain
    ? niceTicks(xDomain.min, xDomain.max, narrow ? 4 : 5).map(tick => ({
      key: `x-${tick}`,
      x: plotLeft + ((tick - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth,
      label: formatAxisNumber(tick),
      full: formatAxisNumber(tick),
    }))
    : categoryTickIndexes(rows.length, narrow ? 4 : 6).map(index => ({
      key: `x-${index}`,
      x: categoryX(rows[index]),
      label: truncate(rows[index].label, narrow ? 4 : 8),
      full: rows[index].label,
    }));

  const barRect = (row: DefaultChartRow, position: number, visibleIndex: number) =>
    computeBarRect(plotLeft, bandWidth, rowPositions.get(row) ?? 0, visibleIndex, visibleSeries.length, valueOf(row, position) as number, yOf(valueOf(row, position) as number), zeroY);

  const activeRow = active ? rows.find(row => rowIdentity(row) === active.rowId) : undefined;
  let activeInfo: {
    title: string; lines: TooltipLine[]; foot: ReactNode;
    anchorX: number; anchorY: number; guideX: number; guideY: number | null; readout: string;
  } | null = null;

  if (active && activeRow) {
    const x = xOfRow(activeRow);
    if (x !== null) {
      if (kind === 'bar' && active.mode === 'bar' && visibleSeries.includes(active.series)) {
        const value = valueOf(activeRow, active.series);
        if (value !== null) {
          const bar = barRect(activeRow, active.series, visibleSeries.indexOf(active.series));
          const text = valueText(active.series, value);
          activeInfo = {
            title: activeRow.label,
            lines: [{ key: `bar-${active.series}`, color: seriesColor(active.series), label: seriesNames[active.series], value: text }],
            foot: null,
            anchorX: bar.centerX,
            anchorY: bar.y + bar.height / 2,
            guideX: bar.centerX,
            guideY: null,
            readout: `${seriesNames[active.series]}, ${activeRow.label}: ${text}`,
          };
        }
      } else if ((kind === 'line' || kind === 'area') && active.mode === 'column') {
        const lines = visibleSeries.flatMap(pos => {
          const value = valueOf(activeRow, pos);
          return value === null ? [] : [{ key: `series-${pos}`, color: seriesColor(pos), label: seriesNames[pos], value: valueText(pos, value) }];
        });
        if (lines.length > 0) {
          activeInfo = {
            title: activeRow.label,
            lines,
            foot: null,
            anchorX: x,
            anchorY: clamp(active.anchorY, plotTop, plotBottom),
            guideX: x,
            guideY: null,
            readout: `${activeRow.label}: ${lines.map(l => `${l.label} ${l.value}`).join(t('; ', '；'))}`,
          };
        }
      } else if (kind === 'scatter' && active.mode === 'point' && visibleSeries.includes(active.series)) {
        const value = valueOf(activeRow, active.series);
        if (value !== null) {
          const xName = xLabel || t('x', 'x');
          const yName = yLabel || t('y', 'y');
          const xText = formatAxisNumber(activeRow.xValue as number);
          const yText = valueText(active.series, value);
          const y = yOf(value);
          activeInfo = {
            title: activeRow.label,
            lines: [{ key: `point-${active.series}`, color: seriesColor(active.series), label: seriesNames[active.series], value: yText }],
            foot: <>{xName}: {xText}{' · '}{yName}: {yText}</>,
            anchorX: x,
            anchorY: y,
            guideX: x,
            guideY: y,
            readout: `${seriesNames[active.series]}, ${activeRow.label}: ${xName} ${xText}, ${yName} ${yText}`,
          };
        }
      }
    }
  }

  const clearPointerActive = () => setActive(current => (current?.source === 'pointer' ? null : current));
  const stagePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = (event.clientX - rect.left) * width / rect.width;
    const py = (event.clientY - rect.top) * height / rect.height;
    if (px < plotLeft || px > plotRight || py < plotTop || py > plotBottom) return clearPointerActive();
    if (kind === 'scatter') {
      let best: { row: DefaultChartRow; series: number; distance: number } | null = null;
      for (const row of plotRows) {
        const x = xOfRow(row);
        if (x === null) continue;
        for (const pos of visibleSeries) {
          const value = valueOf(row, pos);
          if (value === null) continue;
          const distance = Math.hypot(x - px, yOf(value) - py);
          if (!best || distance < best.distance) best = { row, series: pos, distance };
        }
      }
      return best ? activateState({ mode: 'point', rowId: rowIdentity(best.row), series: best.series, source: 'pointer' }) : clearPointerActive();
    }
    let nearest: DefaultChartRow | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const row of plotRows) {
      const x = xOfRow(row);
      if (x === null) continue;
      const dist = Math.abs(x - px);
      if (dist < bestDist) { bestDist = dist; nearest = row; }
    }
    return nearest ? activateState({ mode: 'column', rowId: rowIdentity(nearest), anchorY: clamp(py, plotTop, plotBottom), source: 'pointer' }) : clearPointerActive();
  };

  const renderPoint = (
    key: string,
    cx: number,
    cy: number,
    hitR: number,
    dotR: number,
    pos: number,
    row: DefaultChartRow,
    ariaLabel: string,
    onFocus: () => void,
  ) => {
    const cls = rowSelected(row) ? ' is-selected' : '';
    return (
      <g key={key}>
        <circle className={`local-visual-hit${cls}`} data-rmd-part="hit" cx={cx} cy={cy} r={hitR} fill="transparent" data-series={pos} {...markProps(row, ariaLabel, onFocus)} />
        <ChartMotionCircle
          className={`local-visual-point${cls}`}
          data-rmd-part="point"
          cx={cx}
          cy={cy}
          r={dotR}
          data-series={pos}
          style={{ fill: seriesColor(pos), stroke: SURFACE_STROKE, strokeWidth: POINT_STROKE_WIDTH, opacity: dimmed(pos) }}
          pointerEvents="none"
        />
      </g>
    );
  };

  const areaMarks: ReactNode[] = [];
  const lineMarks: ReactNode[] = [];
  const pointMarks: ReactNode[] = [];
  const barMarks: ReactNode[] = [];

  if (kind === 'bar') {
    rows.forEach((row) => {
      const id = rowIdentity(row);
      visibleSeries.forEach((pos, visibleIndex) => {
        const value = valueOf(row, pos);
        if (value === null) return;
        const bar = barRect(row, pos, visibleIndex);
        const text = valueText(pos, value);
        const activate = () => activateState({ mode: 'bar', rowId: id, series: pos, source: 'pointer' });
        barMarks.push(
          <ChartMotionRect
            key={`bar-${pos}-${row.index}`}
            className={`local-visual-bar${rowSelected(row) ? ' is-selected' : ''}`}
            data-rmd-part="bar"
            x={bar.x}
            y={bar.y}
            width={bar.width}
            height={bar.height}
            rx={Math.min(4, bar.width / 2, bar.height / 2)}
            data-series={pos}
            style={{ fill: seriesColor(pos), opacity: dimmed(pos), rx: `min(var(--rmd-chart-bar-radius), ${Math.min(bar.width, bar.height) / 2}px)` }}
            {...markProps(row, t(`${seriesNames[pos]}, ${row.label}: ${text}`, `${seriesNames[pos]}，${row.label}：${text}`), () => activateState({ mode: 'bar', rowId: id, series: pos, source: 'keyboard' }))}
            onPointerEnter={activate}
            onPointerMove={activate}
            onPointerLeave={() => setActive(c => (c?.mode === 'bar' && c.rowId === id && c.series === pos && c.source === 'pointer' ? null : c))}
          />,
        );
      });
    });
  } else if (kind === 'line' || kind === 'area') {
    for (const pos of visibleSeries) {
      const segments = splitSeriesSegments(plotRows, (row) => {
        const value = valueOf(row, pos);
        const x = xOfRow(row);
        return value === null || x === null ? null : { row, value, x, y: yOf(value) };
      });
      for (const segment of segments) {
        if (segment.length >= 2) {
          const d = segment.map((e, i) => `${i === 0 ? 'M' : 'L'} ${e.x} ${e.y}`).join(' ');
          lineMarks.push(
            <ChartMotionPath
              key={`line-${pos}-${segment[0].row.index}`}
              className="local-visual-line"
              data-rmd-part="line"
              d={d}
              fill="none"
              data-series={pos}
              style={{ stroke: seriesColor(pos), opacity: dimmed(pos) }}
              strokeWidth={focused === pos ? HIGHLIGHT_LINE_WIDTH : LINE_WIDTH}
              strokeLinejoin="round"
              strokeLinecap="round"
            />,
          );
          if (kind === 'area') {
            const first = segment[0];
            const last = segment[segment.length - 1];
            areaMarks.push(
              <ChartMotionPath
                key={`area-${pos}-${first.row.index}`}
                className="local-visual-area"
                data-rmd-part="area"
                d={`M ${first.x} ${zeroY} ${segment.map(e => `L ${e.x} ${e.y}`).join(' ')} L ${last.x} ${zeroY} Z`}
                data-series={pos}
                style={{ fill: seriesColor(pos), fillOpacity: AREA_OPACITY, opacity: dimmed(pos) }}
              />,
            );
          }
        }
        for (const e of segment) {
          const text = valueText(pos, e.value);
          pointMarks.push(renderPoint(
            `point-${pos}-${e.row.index}`, e.x, e.y, 12, 3.4, pos, e.row,
            t(`${seriesNames[pos]}, ${e.row.label}: ${text}`, `${seriesNames[pos]}，${e.row.label}：${text}`),
            () => activateState({ mode: 'column', rowId: rowIdentity(e.row), anchorY: e.y, source: 'keyboard' }),
          ));
        }
      }
    }
  } else if (kind === 'scatter') {
    const xName = xLabel || t('x', 'x');
    for (const row of plotRows) {
      const x = xOfRow(row);
      if (x === null) continue;
      const xText = row.xValue === null ? row.label : formatAxisNumber(row.xValue);
      const keyPart = row.keyValue !== '' && row.keyValue !== row.label && row.keyValue !== xText ? `, ${row.keyValue}` : '';
      const id = rowIdentity(row);
      for (const pos of visibleSeries) {
        const value = valueOf(row, pos);
        if (value === null) continue;
        const text = valueText(pos, value);
        const dotR = activeInfo && active?.mode === 'point' && active.rowId === id && active.series === pos ? 7 : 5.5;
        pointMarks.push(renderPoint(
          `scatter-${pos}-${row.index}`, x, yOf(value), 15, dotR, pos, row,
          t(`${seriesNames[pos]}, ${row.label}${keyPart} (${xName} ${xText}): ${text}`, `${seriesNames[pos]}，${row.label}${keyPart}（${xName} ${xText}）：${text}`),
          () => activateState({ mode: 'point', rowId: id, series: pos, source: 'keyboard' }),
        ));
      }
    }
  }

  const pointerActive = kind === 'line' || kind === 'area' || kind === 'scatter';
  const stage = (
    <>
      <svg
        className="rmd-chart-svg"
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={t(`${title}, ${KIND_LABELS[kind][0]}, ${rows.length} items, ${visibleSeries.length} series`, `${title}，${KIND_LABELS[kind][1]}，共 ${rows.length} 项，${visibleSeries.length} 个系列`)}
        aria-describedby={readoutId}
        style={{ display: 'block', width: '100%', touchAction: 'pan-y' }}
        onPointerMove={pointerActive ? stagePointerMove : undefined}
        onPointerLeave={pointerActive ? clearPointerActive : undefined}
      >
        <g aria-hidden="true">
          {yTicks.map((tick) => (
            <g key={`y-${tick}`}>
              <line className="rmd-chart-grid" x1={plotLeft} x2={plotRight} y1={yOf(tick)} y2={yOf(tick)} style={{ stroke: GRID_STROKE, strokeWidth: 1 }} />
              <text className="rmd-chart-axis-label" x={plotLeft - 7} y={yOf(tick)} textAnchor="end" dominantBaseline="central" style={{ fill: AXIS_FILL }}>
                {formatAxisNumber(tick)}
              </text>
            </g>
          ))}
          {yDomain.min < 0 && yDomain.max > 0 ? (
            <line className="rmd-chart-grid" x1={plotLeft} x2={plotRight} y1={zeroY} y2={zeroY} style={{ stroke: GUIDE_STROKE, strokeWidth: 1 }} />
          ) : null}
          <line x1={plotLeft} x2={plotRight} y1={plotBottom} y2={plotBottom} style={{ stroke: GUIDE_STROKE, strokeWidth: 1 }} />
          {xTicks.map((tick) => (
            <g key={tick.key}>
              <line x1={tick.x} x2={tick.x} y1={plotBottom} y2={plotBottom + 5} style={{ stroke: GUIDE_STROKE, strokeWidth: 1 }} />
              <text className="rmd-chart-axis-label" x={tick.x} y={plotBottom + 19} textAnchor="middle" style={{ fill: AXIS_FILL }}>
                {tick.label}
                {tick.full !== tick.label ? <title>{tick.full}</title> : null}
              </text>
            </g>
          ))}
          {xLabel ? (
            <text className="rmd-chart-axis-title" x={(plotLeft + plotRight) / 2} y={height - 3} textAnchor="middle" style={{ fill: AXIS_TITLE_FILL }}>
              {truncate(xLabel, Math.max(8, Math.floor((plotRight - plotLeft) / 12)))}
              <title>{xLabel}</title>
            </text>
          ) : null}
          {yLabel ? (
            <text className="rmd-chart-axis-title" transform={`translate(12 ${(plotTop + plotBottom) / 2}) rotate(-90)`} textAnchor="middle" style={{ fill: AXIS_TITLE_FILL }}>
              {truncate(yLabel, Math.max(8, Math.floor(plotHeight / 12)))}
              <title>{yLabel}</title>
            </text>
          ) : null}
        </g>
        {areaMarks}
        {lineMarks}
        {activeInfo ? (
          <g aria-hidden="true" pointerEvents="none">
            <line className="rmd-chart-guide local-visual-guide" x1={activeInfo.guideX} x2={activeInfo.guideX} y1={plotTop} y2={plotBottom} />
            {activeInfo.guideY !== null ? (
              <line className="rmd-chart-guide local-visual-guide" x1={plotLeft} x2={plotRight} y1={activeInfo.guideY} y2={activeInfo.guideY} />
            ) : null}
            {(kind === 'line' || kind === 'area') && active?.mode === 'column' && activeRow
              ? visibleSeries.map(pos => {
                const value = valueOf(activeRow, pos);
                const x = xOfRow(activeRow);
                return value === null || x === null ? null : (
                  <circle key={`guide-${pos}`} cx={x} cy={yOf(value)} r={4.5} fill={seriesColor(pos)} stroke={SURFACE_STROKE} strokeWidth={2} />
                );
              })
              : null}
          </g>
        ) : null}
        {barMarks}
        {pointMarks}
      </svg>
      {activeInfo ? renderTooltip(activeInfo.title, activeInfo.lines, activeInfo.foot, activeInfo.anchorX, activeInfo.anchorY) : null}
    </>
  );

  return renderShell(stage, null, activeInfo?.readout);
}
