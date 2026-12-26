import { useState, type ReactNode } from 'react';
import { DefaultChart } from '../chart/default-chart';
import { generatedRowKey } from '../../local/evaluation/choice-values';
import { localCodeUnitPrefix } from '../../local/source/source-context';
import {
  createTransformStage,
  currentTransformStage,
  withTransformStage,
} from '../../local/evaluation/expression/transform-budget';
import {
  AxisTitleLabel,
  Notes,
  VisualMessage,
  axisLeft,
  categoryTickIndexes,
  cellText,
  chartDomain,
  clamp,
  columnIsNumeric,
  computeBarRect,
  formatAxisNumber,
  niceTicks,
  readRuntimeSelection,
  rowSelectionKey,
  selectionKeyIndex,
  seriesColor,
  sliceAngles,
  splitSeriesSegments,
  visualFrame,
  type Localize,
} from './visual-helpers';
import {
  readComponentExpressionDependency,
  type LocalComponentContext,
  type LocalComponentContent,
  type LocalComponentTableCell,
  type LocalComponentTableProjection,
} from '../../react/component-api';
import {
  DEFAULT_LOCAL_DATA_TABLE_ROWS,
  MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS,
  formatNumber,
  rawAttr,
  textAttr,
  useComponentView,
  useResetToken,
  useWriter,
  type LocalRenderMode,
  type LocalValue,
} from '../../react/component-utils';
import {
  DataTableFailureError,
  buildDataTableModel,
  dataTableFailureMessage,
  evaluateDataTableRows,
  formatDataTableNumber,
  isDataTableColumnFormat,
  type DataTableCell,
  type DataTableColumnSpec,
  type DataTableFailure,
  type DataTableModel,
} from '../table/data-table-model';

const CHART_WIDTH = 520;
const CHART_HEIGHT = 320;
const CHART_FULL_EXPRESSION = /^\s*\{\{([\s\S]*)\}\}\s*$/;
const CHART_MAX_COLUMN_DIGITS = 20;
const CHART_NUMBER_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const CANNOT_COMPUTE = 'Cannot compute';
const MARK_STROKE = 'var(--rhm-chart-mark-stroke, var(--surface))';

const truncate = (text: string, max: number) =>
  text.length > max ? `${localCodeUnitPrefix(text, Math.max(1, max - 1))}…` : text;

interface LegendItem {
  name: string;
  color: string;
  detail?: string;
  disabled?: boolean;
}

function ChartLegend({
  items, hidden, onToggle, label, mode, t,
}: {
  items: LegendItem[];
  hidden: Set<number>;
  onToggle: (index: number) => void;
  label: string;
  mode: LocalRenderMode;
  t: Localize;
}) {
  const interactive = mode !== 'static';
  return (
    <div
      className={`local-visual-legend${interactive ? '' : ' local-static-legend'}`}
      role="group"
      aria-label={interactive ? label : t('Legend', '图例')}
      data-rhm-part="legend"
    >
      {items.map((item, index) => {
        const inner = (
          <>
            <span className="local-visual-swatch" style={{ backgroundColor: item.color }} aria-hidden="true" />
            <span className="local-visual-legend-text">
              {item.name}
              {item.detail ? t(` (${item.detail})`, `（${item.detail}）`) : ''}
            </span>
          </>
        );
        if (!interactive) {
          return <span key={`${item.name}-${index}`} className="local-visual-legend-item local-static-legend-item">{inner}</span>;
        }
        const off = hidden.has(index);
        return (
          <button
            key={`${item.name}-${index}`}
            type="button"
            className={`local-visual-legend-item${off ? ' is-off' : ''}`}
            data-rhm-appearance="custom"
            aria-pressed={!off}
            disabled={item.disabled}
            onClick={() => onToggle(index)}
            title={off ? t(`Show ${item.name}`, `显示 ${item.name}`) : t(`Hide ${item.name}`, `隐藏 ${item.name}`)}
          >
            {inner}
          </button>
        );
      })}
    </div>
  );
}

type ChartKind = 'bar' | 'line' | 'area' | 'scatter' | 'donut' | 'pie';
const CHART_KINDS: ChartKind[] = ['bar', 'line', 'area', 'scatter', 'donut', 'pie'];

interface ChartRow {
  index: number;
  label: string;
  xValue: number | null;
  values: (number | null)[];
  cells: readonly LocalComponentTableCell[];
  keyValue: string;
}

const EMPTY_HIDDEN = new Set<number>();
const noopToggle = () => {};

function donutPath(cx: number, cy: number, outer: number, inner: number, start: number, end: number): string {
  const pt = (r: number, a: number): [number, number] => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  const [x0, y0] = pt(outer, start);
  const [x1, y1] = pt(outer, end);
  const large = end - start > Math.PI ? 1 : 0;
  if (inner === 0) return `M ${cx} ${cy} L ${x0} ${y0} A ${outer} ${outer} 0 ${large} 1 ${x1} ${y1} Z`;
  const [x2, y2] = pt(inner, end);
  const [x3, y3] = pt(inner, start);
  return `M ${x0} ${y0} A ${outer} ${outer} 0 ${large} 1 ${x1} ${y1} L ${x2} ${y2} A ${inner} ${inner} 0 ${large} 0 ${x3} ${y3} Z`;
}

function fullExpression(raw: string | undefined): string | null {
  const source = raw === undefined ? '' : (CHART_FULL_EXPRESSION.exec(raw)?.[1].trim() ?? '');
  return source || null;
}

const ignorableChild = (node: LocalComponentContent) =>
  node.kind === 'comment'
  || (node.kind === 'text' && node.text.trim() === '')
  || (node.kind === 'paragraph' && node.children.length === 0 && node.text.trim() === '');

const columnProp = (child: LocalComponentContent, name: string) =>
  child.props[name] !== undefined && child.props[name] !== null ? child.props[name] : (child.attrs[name] ?? null);

function columnFormatMetadata(child: LocalComponentContent): Pick<DataTableColumnSpec, 'format' | 'digits' | 'currency' | 'locale'> {
  const metadata: Pick<DataTableColumnSpec, 'format' | 'digits' | 'currency' | 'locale'> = {};
  const format = columnProp(child, 'format');
  if (isDataTableColumnFormat(format) && format !== 'plain') metadata.format = format;
  const rawDigits = columnProp(child, 'digits');
  const digits = typeof rawDigits === 'string' && rawDigits.trim() !== '' ? Number(rawDigits) : rawDigits;
  if (typeof digits === 'number' && Number.isInteger(digits) && digits >= 0 && digits <= CHART_MAX_COLUMN_DIGITS) {
    metadata.digits = digits;
  }
  const currency = columnProp(child, 'currency');
  if (typeof currency === 'string' && currency.trim() && currency.trim() !== 'USD') metadata.currency = currency.trim();
  const locale = columnProp(child, 'locale');
  if (typeof locale === 'string' && locale.trim() && locale.trim() !== 'en-US') metadata.locale = locale.trim();
  return metadata;
}

function chartColumnSpecs(content: LocalComponentContent): { ok: true; specs: DataTableColumnSpec[] } | { ok: false; failure: DataTableFailure } {
  const specs: DataTableColumnSpec[] = [];
  for (const child of content.children.filter(c => !ignorableChild(c))) {
    if (child.kind !== 'component' || child.name !== 'column' || child.children.some(item => !ignorableChild(item))) {
      return { ok: false, failure: 'columns' };
    }
    const rawLabel = columnProp(child, 'label');
    const rawValue = columnProp(child, 'value');
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    const value = typeof rawValue === 'string' ? fullExpression(rawValue) : null;
    if (!label || !value) return { ok: false, failure: 'columns' };
    specs.push({ label, value, ...columnFormatMetadata(child) });
  }
  return specs.length >= 1 && specs.length <= MAX_LOCAL_DATA_TABLE_COLUMNS ? { ok: true, specs } : { ok: false, failure: 'columns' };
}

function chartMaxRows(attrs: Readonly<Record<string, string>>): number | null {
  const raw = attrs['max-rows'];
  if (raw === undefined) return DEFAULT_LOCAL_DATA_TABLE_ROWS;
  if (!CHART_NUMBER_LITERAL.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_LOCAL_DATA_TABLE_ROWS ? value : null;
}

function chartDataCell(cell: DataTableCell): LocalComponentTableCell {
  if (!cell.ok) {
    return { text: '', value: cell.value as LocalValue, kind: 'error', numeric: cell.numeric, error: CANNOT_COMPUTE, render: () => CANNOT_COMPUTE };
  }
  const v = cell.value;
  const kind = typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : v === null ? 'null' : 'string';
  return { text: cell.text, value: v as LocalValue | undefined, kind, numeric: cell.numeric, error: null, render: () => cell.text };
}

function chartTableProjection(model: DataTableModel): LocalComponentTableProjection {
  return {
    header: model.columns.map(label => ({ text: label, value: label, kind: 'string', numeric: null, error: null, render: () => label })),
    headerText: model.columns.slice(),
    rows: model.rows.map((row, index) => ({ index, cells: row.cells.map(chartDataCell) })),
  };
}

type GeneratedChartSource =
  | { ok: true; table: LocalComponentTableProjection; specs: DataTableColumnSpec[]; rowKeys: string[] }
  | { ok: false; failure: DataTableFailure };

function buildGeneratedChartSource(context: LocalComponentContext): GeneratedChartSource {
  const rowsExpression = fullExpression(context.content.attrs.rows);
  if (!rowsExpression) return { ok: false, failure: 'rows' };
  const maxRows = chartMaxRows(context.content.attrs);
  if (maxRows === null) return { ok: false, failure: 'max-rows' };
  const columns = chartColumnSpecs(context.content);
  if (!columns.ok) return columns;
  const runtime = { evaluate: (name: string) => readComponentExpressionDependency(context.runtime, name) };
  const stage = currentTransformStage() ?? createTransformStage();
  return withTransformStage(stage, () => {
    let rows: LocalValue[];
    try {
      rows = evaluateDataTableRows(runtime, rowsExpression, stage);
    } catch (cause) {
      return { ok: false, failure: cause instanceof DataTableFailureError ? cause.failure : 'rows' };
    }
    const built = buildDataTableModel({ rows, columns: columns.specs, maxRows, runtime, stage });
    if (!built.ok) return built;
    return { ok: true, table: chartTableProjection(built.model), specs: columns.specs, rowKeys: built.model.rows.map(r => r.key) };
  });
}

function rawKeyText(cell: LocalComponentTableCell | undefined): string {
  const v = cell?.value;
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'boolean' ? (v ? 'true' : 'false') : '';
}

export function ChartView(context: LocalComponentContext) {
  const { content, mode, t } = useComponentView(context);
  const staticMode = mode === 'static';
  const [chartResetToken, setChartResetToken] = useState(0);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const { write, error } = useWriter(context);
  useResetToken(context, () => {
    setChartResetToken(token => token + 1);
    setSelectionError(null);
  });

  const title = textAttr(context, 'title', '') || textAttr(context, 'label', '') || t('Chart', '图表');
  const kindRaw = String(context.props.kind ?? 'bar').trim().toLowerCase();
  const kind = (CHART_KINDS as string[]).includes(kindRaw) ? (kindRaw as ChartKind) : null;
  const xLabel = textAttr(context, 'x-label', '');
  const yLabel = textAttr(context, 'y-label', '');

  let table: LocalComponentTableProjection | null = null;
  let columnSpecs: readonly DataTableColumnSpec[] | null = null;
  let generatedRowKeys: readonly string[] | null = null;
  const generated = rawAttr(content, 'rows') !== undefined;
  if (generated) {
    const source = buildGeneratedChartSource(context);
    if (!source.ok) {
      return visualFrame(context, 'local-visual-chart', title,
        <VisualMessage message={dataTableFailureMessage(t, source.failure)} kind="alert" />);
    }
    table = source.table;
    columnSpecs = source.specs;
    generatedRowKeys = source.rowKeys;
  } else {
    table = context.children.table();
  }

  if (!table || table.header.length === 0) {
    return visualFrame(context, 'local-visual-chart', title,
      <VisualMessage message={t('chart body requires a non-empty Markdown table.', 'chart 正文需要一个非空的 Markdown 表格。')} kind="alert" />);
  }
  if (!kind) {
    return visualFrame(context, 'local-visual-chart', title,
      <VisualMessage message={t(`Unknown chart type "${kindRaw}".`, `未知图表类型“${kindRaw}”。`)} kind="alert" />);
  }

  const header = table.headerText.map(text => text.trim());
  const keyIndex = selectionKeyIndex(rawAttr(content, 'key'), header);
  const generatedKeyValues = generated && keyIndex >= 0
    ? table.rows.map(row => generatedRowKey(row.cells[keyIndex]?.value) ?? '')
    : null;
  const generatedKeyProblem: 'empty' | 'duplicate' | null = generatedKeyValues === null
    ? null
    : generatedKeyValues.some(v => v === '') ? 'empty'
      : new Set(generatedKeyValues).size !== generatedKeyValues.length ? 'duplicate' : null;
  const selectionEnabled = keyIndex >= 0 && generatedKeyProblem === null;
  const selectedRowKey = readRuntimeSelection(context, selectionEnabled);
  const writeSelection = (value: string) => {
    setSelectionError(null);
    if (!write(value)) setSelectionError(error ?? t('Cannot write', '无法写入'));
  };

  const notes: string[] = [];
  if (generatedKeyProblem !== null) {
    notes.push(t('Generated chart key values must be non-empty and unique; row selection is disabled.', '生成图表的 key 值必须非空且唯一；行选择已停用。'));
  }
  const errors: string[] = [];
  const xName = (rawAttr(content, 'x') ?? '').trim();
  const xIndex = xName ? header.indexOf(xName) : 0;
  if (xIndex < 0 || xIndex >= header.length) {
    errors.push(t(`x column "${xName}" does not exist.`, `x 列“${xName}”不存在。`));
  }
  const yNames = (rawAttr(content, 'y') ?? '').split(',').map(n => n.trim()).filter(Boolean);
  const isSliceKind = kind === 'donut' || kind === 'pie';
  let yIndexes: number[] = [];

  if (isSliceKind) {
    if (yNames.length > 1) {
      errors.push(t('donut can only use one numeric column; specify a single column in y.', 'donut 只能使用一个数值列，请在 y 中指定唯一列。'));
    } else if (yNames.length === 1) {
      const index = header.indexOf(yNames[0]);
      if (index < 0) errors.push(t(`y column "${yNames[0]}" does not exist.`, `y 列“${yNames[0]}”不存在。`));
      else yIndexes = [index];
    } else if (header.length === 2) {
      yIndexes = [1];
    } else {
      errors.push(t('A donut chart with more than two columns must use y to specify the single numeric column.', 'donut 多于两列时必须用 y 指定唯一数值列。'));
    }
  } else if (yNames.length > 0) {
    for (const name of yNames) {
      const index = header.indexOf(name);
      if (index < 0) errors.push(t(`y column "${name}" does not exist.`, `y 列“${name}”不存在。`));
      else if (!yIndexes.includes(index)) yIndexes.push(index);
    }
  } else {
    yIndexes = header.map((_, index) => index).filter(index => index !== xIndex);
  }
  if (errors.length === 0 && yIndexes.length === 0) {
    errors.push(t('Chart requires at least one numeric series.', '图表至少需要一个数值系列。'));
  }
  if (errors.length > 0) {
    return visualFrame(context, `local-visual-chart local-visual-chart-${kind}`, title,
      errors.map((message, index) => <VisualMessage key={`${message}-${index}`} message={message} kind="alert" />));
  }

  const seriesNames = yIndexes.map(index => header[index] || t(`Series ${index + 1}`, `系列 ${index + 1}`));
  const valueFormats = columnSpecs === null ? undefined : yIndexes.map(index => columnSpecs[index]);
  const staticValueText = (position: number, value: number) => {
    const spec = valueFormats?.[position];
    return (spec === undefined ? null : formatDataTableNumber(value, spec)) ?? formatNumber(value);
  };
  let invalidValues = 0;
  let negativeValues = 0;
  const rows: ChartRow[] = table.rows.map((row, position) => {
    const xCell = row.cells[xIndex];
    const label = (generated ? rawKeyText(xCell) : cellText(xCell, t)) || t(`Item ${row.index + 1}`, `第 ${row.index + 1} 项`);
    const values = yIndexes.map((column) => {
      const cell = row.cells[column];
      if (!cell || cell.kind === 'empty' || cell.numeric === null) {
        invalidValues += 1;
        return null;
      }
      if (isSliceKind && cell.numeric < 0) negativeValues += 1;
      return cell.numeric;
    });
    const keyValue = selectionEnabled
      ? (generatedKeyValues ? generatedKeyValues[position] : rowSelectionKey(keyIndex, row, t))
      : generatedRowKeys?.[position] ?? '';
    return { index: row.index, label, xValue: xCell?.numeric ?? null, values, cells: row.cells, keyValue };
  });

  if (invalidValues > 0) {
    notes.push(t(`${invalidValues} values are empty or cannot be computed; gaps are kept in the chart.`, `${invalidValues} 个数值为空或无法计算，图表中保留空缺。`));
  }
  for (const column of yIndexes) {
    if (!columnIsNumeric(table, column)) {
      notes.push(t(`Column "${header[column]}" is not purely numeric; non-numeric values are treated as gaps.`, `列“${header[column]}”不是纯数值列，非数值按空缺处理。`));
    }
  }
  if (isSliceKind && negativeValues > 0) {
    notes.push(t(`Donut values must be non-negative; ignored ${negativeValues} negative values.`, `环形图数值必须非负，已忽略 ${negativeValues} 个负值。`));
  }
  if (kind === 'scatter' && !columnIsNumeric(table, xIndex)) {
    notes.push(t(`scatter horizontal axis column "${header[xIndex]}" requires numeric values.`, `scatter 的横轴列“${header[xIndex]}”需要数值。`));
  }

  const numericColumnX = columnIsNumeric(table, xIndex);
  if (!staticMode) {
    const numericX = kind === 'scatter' || ((kind === 'line' || kind === 'area') && numericColumnX);
    if (numericX) {
      const skipped = rows.filter(row => row.xValue === null).length;
      if (skipped > 0) {
        notes.push(t(`${skipped} rows have an empty or non-numeric horizontal axis and are not plotted.`, `${skipped} 行横轴为空或不是数值，未参与绘制。`));
      }
    }
    return visualFrame(context, `local-visual-chart local-visual-chart-${kind}`, title, <>
      <DefaultChart
        kind={kind} title={title} xLabel={xLabel} yLabel={yLabel} rows={rows}
        seriesNames={seriesNames} numericX={numericX} valueFormats={valueFormats}
        selectionEnabled={selectionEnabled} selectedRowKey={selectedRowKey}
        onSelect={writeSelection} resetToken={chartResetToken} t={t}
      />
      {selectionError ? <VisualMessage message={selectionError} kind="alert" /> : null}
      <Notes notes={notes} />
    </>);
  }

  const staticClass = `local-visual-chart local-visual-chart-${kind}`;
  const renderLegend = (items: LegendItem[]) => (
    <ChartLegend items={items} hidden={EMPTY_HIDDEN} onToggle={noopToggle} label={t('Legend', '图例')} mode={mode} t={t} />
  );

  if (isSliceKind) {
    const values = rows.map(row => row.values[0]);
    const positive = values.map(v => (v !== null && v >= 0 ? v : 0));
    const total = positive.reduce((sum, v) => sum + v, 0);
    const sliceLegend: LegendItem[] = rows.map((row, i) => ({
      name: row.label,
      color: seriesColor(i),
      detail: values[i] === null ? '—' : staticValueText(0, values[i] as number),
      disabled: positive[i] <= 0,
    }));
    if (total <= 0) {
      return visualFrame(context, staticClass, title, <>
        <VisualMessage message={t('No share to display', '暂无占比')} />
        <Notes notes={notes} />
        {renderLegend(sliceLegend)}
      </>, 'chart');
    }

    const cx = 170;
    const cy = 120;
    const outer = 92;
    const inner = kind === 'pie' ? 0 : 62;
    const slices = sliceAngles(rows.map((_, i) => i).filter(i => positive[i] > 0), i => positive[i], total);
    return visualFrame(context, `${staticClass} local-static-chart`, title, <>
      <div className="local-visual-svg-wrap" data-rhm-part="plot">
        <svg className="local-visual-svg" viewBox="0 0 340 240" role="group"
          aria-label={t(`${title}, ${kind} chart, ${rows.length} items`, `${title}，${kind === 'pie' ? '饼图' : '环形图'}，共 ${rows.length} 项`)}>
          {kind === 'donut' ? (
            <g className="local-visual-donut-center" aria-hidden="true">
              <text x={cx} y={cy - 2} textAnchor="middle" className="local-visual-donut-total">{formatNumber(total)}</text>
              <text x={cx} y={cy + 18} textAnchor="middle" className="local-visual-donut-caption">{truncate(seriesNames[0], 14)}</text>
            </g>
          ) : null}
          {slices.map((slice) => {
            const label = rows[slice.index].label;
            const color = seriesColor(slice.index);
            const titleNode = <title>{t(`${label}: ${staticValueText(0, slice.value)}`, `${label}：${staticValueText(0, slice.value)}`)}</title>;
            return slice.end - slice.start >= Math.PI * 2 - 1e-6 ? (
              <circle key={`donut:${slice.index}`} className="local-visual-donut-slice" cx={cx} cy={cy}
                r={kind === 'pie' ? outer : (outer + inner) / 2}
                style={{ stroke: color, fill: kind === 'pie' ? color : 'none' }}
                strokeWidth={kind === 'pie' ? 0 : outer - inner}>{titleNode}</circle>
            ) : (
              <path key={`donut:${slice.index}`} className="local-visual-donut-slice"
                d={donutPath(cx, cy, outer, inner, slice.start, slice.end)} style={{ fill: color }}>{titleNode}</path>
            );
          })}
        </svg>
      </div>
      {renderLegend(sliceLegend)}
      <Notes notes={notes} />
    </>, 'chart');
  }

  const legendItems: LegendItem[] = seriesNames.map((name, i) => ({ name, color: seriesColor(i) }));
  const visiblePositions = seriesNames.map((_, i) => i);
  const useNumericX = kind === 'scatter' || ((kind === 'line' || kind === 'area') && numericColumnX);
  const plottableRows = useNumericX ? rows.filter(row => row.xValue !== null) : rows;
  if (useNumericX && plottableRows.length < rows.length) {
    notes.push(t(`${rows.length - plottableRows.length} rows have an empty or non-numeric horizontal axis and are not plotted.`, `${rows.length - plottableRows.length} 行横轴为空或不是数值，未参与绘制。`));
  }
  const allValues = plottableRows.flatMap(row =>
    visiblePositions.flatMap(pos => (row.values[pos] === null ? [] : [row.values[pos] as number])));

  if (plottableRows.length === 0 || allValues.length === 0) {
    const message = plottableRows.length === 0
      ? t('No data rows to plot', '没有可绘制的数据行')
      : t('No values to read', '没有可读取的数值');
    return visualFrame(context, staticClass, title, <>
      <VisualMessage message={message} />
      <Notes notes={notes} />
      {renderLegend(legendItems)}
    </>, 'chart');
  }

  const yDomain = chartDomain(allValues, kind === 'bar' || kind === 'area');
  const yTicks = niceTicks(yDomain.min, yDomain.max, 5);
  const plotLeft = axisLeft(yTicks, Boolean(yLabel));
  const plotRight = CHART_WIDTH - 14;
  const plotTop = 16;
  const plotBottom = CHART_HEIGHT - 46;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;
  const yOf = (value: number) => plotTop + ((yDomain.max - value) / (yDomain.max - yDomain.min)) * plotHeight;
  const zeroY = yOf(clamp(0, yDomain.min, yDomain.max));
  const xDomain = useNumericX && plottableRows.length > 0
    ? chartDomain(plottableRows.map(row => row.xValue).filter((v): v is number => v !== null), false)
    : null;
  const bandWidth = plotWidth / Math.max(1, rows.length);
  const categoryX = (index: number) => plotLeft + bandWidth * (index + 0.5);
  const xOfRow = (row: ChartRow, rowIndex: number): number | null => xDomain
    ? (row.xValue === null ? null : plotLeft + ((row.xValue - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth)
    : categoryX(rowIndex);
  const xTicks = xDomain ? niceTicks(xDomain.min, xDomain.max, 5) : categoryTickIndexes(rows.length, 6);
  const selectedRow = (row: ChartRow) => selectionEnabled && row.keyValue !== '' && row.keyValue === selectedRowKey;

  const renderStaticPoint = (key: string, cx: number, cy: number, hitR: number, dotR: number, pos: number, row: ChartRow, value: number) => (
    <g key={key} className="local-visual-point-group">
      <circle className="local-visual-hit" cx={cx} cy={cy} r={hitR} fill="transparent">
        <title>{t(`${seriesNames[pos]}, ${row.label}: ${staticValueText(pos, value)}`, `${seriesNames[pos]}，${row.label}：${staticValueText(pos, value)}`)}</title>
      </circle>
      <circle
        className={`local-visual-point${selectedRow(row) ? ' is-selected' : ''}`}
        cx={cx} cy={cy} r={dotR} data-rhm-part="mark"
        style={{ fill: seriesColor(pos), stroke: MARK_STROKE }}
        strokeWidth={1.5} pointerEvents="none"
      />
    </g>
  );

  const barMarks: ReactNode[] = [];
  const lineMarks: ReactNode[] = [];
  const areaMarks: ReactNode[] = [];
  const pointMarks: ReactNode[] = [];

  if (kind === 'bar') {
    rows.forEach((row, rowIndex) => visiblePositions.forEach((pos, visibleIndex) => {
      const value = row.values[pos];
      if (value === null) return;
      const bar = computeBarRect(plotLeft, bandWidth, rowIndex, visibleIndex, visiblePositions.length, value, yOf(value), zeroY);
      barMarks.push(
        <rect
          key={`bar-${pos}-${row.index}`}
          className={`local-visual-bar${selectedRow(row) ? ' is-selected' : ''}`}
          x={bar.x} y={bar.y} width={bar.width} height={bar.height}
          rx={Math.min(4, bar.width / 2, bar.height / 2)} data-rhm-part="mark"
          style={{ fill: seriesColor(pos), rx: `min(var(--rhm-chart-bar-radius), ${Math.min(bar.width, bar.height) / 2}px)` }}
        >
          <title>{t(`${seriesNames[pos]}, ${row.label}: ${staticValueText(pos, value)}`, `${seriesNames[pos]}，${row.label}：${staticValueText(pos, value)}`)}</title>
        </rect>,
      );
    }));
  } else if (kind === 'line' || kind === 'area') {
    for (const pos of visiblePositions) {
      const segments = splitSeriesSegments(rows, (row, rowIndex) => {
        const value = row.values[pos];
        const x = xOfRow(row, rowIndex);
        return value === null || x === null ? null : { row, value, x, y: yOf(value) };
      });
      for (const segment of segments) {
        if (segment.length >= 2) {
          lineMarks.push(
            <path key={`line-${pos}-${segment[0].row.index}`} className="local-visual-line"
              d={segment.map((e, i) => `${i === 0 ? 'M' : 'L'} ${e.x} ${e.y}`).join(' ')}
              fill="none" style={{ stroke: seriesColor(pos) }} strokeWidth={2.4} strokeLinejoin="round" strokeLinecap="round" />,
          );
          if (kind === 'area') {
            const first = segment[0];
            const last = segment[segment.length - 1];
            areaMarks.push(
              <path key={`area-${pos}-${first.row.index}`} className="local-visual-area"
                d={`M ${first.x} ${zeroY} ${segment.map(e => `L ${e.x} ${e.y}`).join(' ')} L ${last.x} ${zeroY} Z`}
                style={{ fill: seriesColor(pos) }} />,
            );
          }
        }
        for (const e of segment) {
          pointMarks.push(renderStaticPoint(`point-${pos}-${e.row.index}`, e.x, e.y, 12, 4.5, pos, e.row, e.value));
        }
      }
    }
  } else {
    rows.forEach((row, rowIndex) => {
      const x = xOfRow(row, rowIndex);
      if (x === null) return;
      visiblePositions.forEach((pos) => {
        const value = row.values[pos];
        if (value !== null) pointMarks.push(renderStaticPoint(`scatter-${pos}-${row.index}`, x, yOf(value), 15, 6, pos, row, value));
      });
    });
  }

  return visualFrame(context, `${staticClass} local-static-chart`, title, <>
    <div className="local-visual-svg-wrap" data-rhm-part="plot">
      <svg className="local-visual-svg" viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} role="group"
        aria-label={t(`${title}, ${kind} chart, ${rows.length} items, ${visiblePositions.length} series`, `${title}，${kind} 图，共 ${rows.length} 项，${visiblePositions.length} 个系列`)}>
        {yTicks.map(tick => (
          <g key={`y-${tick}`}>
            <line className="local-visual-grid-line" x1={plotLeft} x2={plotRight} y1={yOf(tick)} y2={yOf(tick)} />
            <text className="local-visual-axis-label" x={plotLeft - 6} y={yOf(tick)} textAnchor="end" dominantBaseline="central">{formatAxisNumber(tick)}</text>
          </g>
        ))}
        {yDomain.min < 0 && yDomain.max > 0 ? <line className="local-visual-zero-line" x1={plotLeft} x2={plotRight} y1={zeroY} y2={zeroY} /> : null}
        <line className="local-visual-axis-line" x1={plotLeft} x2={plotRight} y1={plotBottom} y2={plotBottom} />
        {xTicks.map((tick) => {
          const x = xDomain ? plotLeft + ((tick - xDomain.min) / (xDomain.max - xDomain.min)) * plotWidth : categoryX(tick);
          return (
            <g key={`x-${tick}`}>
              <line className="local-visual-tick" x1={x} x2={x} y1={plotBottom} y2={plotBottom + 5} />
              <text className="local-visual-axis-label" x={x} y={plotBottom + 19} textAnchor="middle">
                {xDomain ? formatAxisNumber(tick) : truncate(rows[tick]?.label ?? '', 8)}
                {!xDomain && rows[tick] ? <title>{rows[tick].label}</title> : null}
              </text>
            </g>
          );
        })}
        {xLabel ? (
          <text className="local-visual-axis-title" x={(plotLeft + plotRight) / 2} y={CHART_HEIGHT - 2} textAnchor="middle">
            <AxisTitleLabel text={xLabel} max={Math.max(8, Math.floor((plotRight - plotLeft) / 12))} />
          </text>
        ) : null}
        {yLabel ? (
          <text className="local-visual-axis-title" transform={`translate(12 ${(plotTop + plotBottom) / 2}) rotate(-90)`} textAnchor="middle">
            <AxisTitleLabel text={yLabel} max={Math.max(8, Math.floor(plotHeight / 12))} />
          </text>
        ) : null}
        {areaMarks}
        {lineMarks}
        {barMarks}
        {pointMarks}
      </svg>
    </div>
    {renderLegend(legendItems)}
    <Notes notes={notes} />
  </>, 'chart');
}
