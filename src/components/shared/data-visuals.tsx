import { useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { LocalComponentContext, LocalComponentTableCell } from '../../react/component-api';
import { LocalRenderIssue } from '../../react/rendering/document/render-issue';
import { formatNumber, numberAttr, rawAttr, textAttr, useComponentView, useResetToken, useWriter } from '../../react/component-utils';
import { TableSurface } from './table-surface';
import { VisualFrame } from './visual-frame';
import {
  Notes,
  VisualMessage,
  VisualShell,
  cellText,
  columnIsNumeric,
  formatAxisNumber,
  niceTicks,
  readRuntimeSelection,
  rowSelectionKey,
  selectionKeyIndex,
  seriesColor,
  visualFrame,
} from './visual-helpers';

function compareText(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index].codePointAt(0) ?? 0) - (b[index].codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

interface SortState {
  column: number;
  direction: 'asc' | 'desc';
}

export function TableView(context: LocalComponentContext) {
  const { content, mode, t } = useComponentView(context);
  const staticMode = mode === 'static';
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState | null>(null);
  const [page, setPage] = useState(1);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const { write, error } = useWriter(context);
  useResetToken(context, () => {
    setQuery('');
    setSort(null);
    setPage(1);
    setSelectionError(null);
  });

  const label = textAttr(context, 'label', t('Table', '表格'));
  const searchable = context.content.attrs.searchable === undefined ? true : context.props.searchable === true;
  const sortable = context.content.attrs.sortable === undefined ? true : context.props.sortable === true;
  const pageSize = Math.max(1, Math.floor(numberAttr(context, 'page-size', 10)));
  const table = useMemo(() => context.children.table(), [context]);
  const numericColumns = useMemo(
    () => table?.header.map((_cell, index) => columnIsNumeric(table, index)) ?? [],
    [table],
  );
  const ordered = useMemo(() => {
    if (!table) return [];
    const normalizedQuery = query.trim().toLowerCase();
    const filtered = normalizedQuery
      ? table.rows.filter(row => row.cells.some(cell => cellText(cell, t).toLowerCase().includes(normalizedQuery)))
      : table.rows;
    if (!sort) return filtered;
    const numeric = numericColumns[sort.column];
    return [...filtered].sort((left, right) => {
      const a = left.cells[sort.column];
      const b = right.cells[sort.column];
      const av = a?.numeric ?? Number.NEGATIVE_INFINITY;
      const bv = b?.numeric ?? Number.NEGATIVE_INFINITY;
      const result = numeric
        ? (av === bv ? 0 : av < bv ? -1 : 1)
        : compareText(cellText(a, t), cellText(b, t));
      if (result === 0) return left.index - right.index;
      return sort.direction === 'asc' ? result : -result;
    });
  }, [table, query, sort, numericColumns, t]);

  if (!table || table.header.length === 0) {
    return visualFrame(context, 'local-visual-table-block', label,
      <VisualMessage message={t('Table requires a non-empty Markdown table.', '表格需要一个非空的 Markdown 表格。')} kind="alert" />,
      'table');
  }

  const headerText = table.header.map(cell => cellText(cell, t).trim());
  const keyIndex = selectionKeyIndex(rawAttr(content, 'key'), headerText);
  const selectable = keyIndex >= 0;
  const selectedKey = readRuntimeSelection(context, selectable);
  const writeSelection = (value: string) => {
    setSelectionError(null);
    if (!write(value)) setSelectionError(error ?? t('Cannot write', '无法写入'));
  };

  const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const rowsToRender = staticMode ? table.rows : ordered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const cycleSort = (column: number) => {
    setPage(1);
    setSort(current => (!current || current.column !== column
      ? { column, direction: 'asc' }
      : current.direction === 'asc' ? { column, direction: 'desc' } : null));
  };

  const tableBody = (
    <TableSurface
      className={staticMode ? 'local-static-table' : undefined}
      scrollClassName={staticMode ? 'local-static-table-scroll' : undefined}
    >
      <caption className="local-visual-sr-only">{label}</caption>
      <thead>
        <tr>
          {!staticMode && selectable ? (
            <th scope="col" className="local-visual-select-column">
              <span className="local-visual-sr-only">{t('Select', '选择')}</span>
            </th>
          ) : null}
          {table.header.map((cell, index) => {
            const isSorted = sort?.column === index;
            const ariaSort = staticMode ? undefined : (isSorted ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none');
            return (
              <th key={`head-${index}`} scope="col" aria-sort={ariaSort} className={numericColumns[index] ? 'is-numeric' : undefined}>
                {!staticMode && sortable ? (
                  <button
                    type="button"
                    className={`local-visual-sort-button${isSorted ? ' is-sorted' : ''}`}
                    data-rmd-appearance="custom"
                    onClick={() => cycleSort(index)}
                    title={t('Click to cycle ascending, descending and original order', '点击切换升序、降序和原始顺序')}
                  >
                    {cellText(cell, t)}
                    {isSorted ? <span className="local-visual-sort-marker" aria-hidden="true">{sort.direction === 'asc' ? '▲' : '▼'}</span> : null}
                  </button>
                ) : cellText(cell, t)}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {rowsToRender.map((row) => {
          const rowKey = selectable ? rowSelectionKey(keyIndex, row, t) : '';
          const selected = selectable && rowKey !== '' && rowKey === selectedKey;
          return (
            <tr key={`row-${row.index}`} className={selected ? (staticMode ? 'is-selected local-static-selected' : 'is-selected') : undefined}>
              {!staticMode && selectable ? (
                <td className="local-visual-select-cell">
                  {rowKey ? (
                    <button
                      type="button"
                      className={`local-visual-select-button${selected ? ' is-selected' : ''}`}
                      data-rmd-appearance="custom"
                      aria-pressed={selected}
                      aria-label={t(`Select row ${rowKey}`, `选择行 ${rowKey}`)}
                      title={t(`Select row ${rowKey}`, `选择行 ${rowKey}`)}
                      onClick={() => writeSelection(rowKey)}
                    >
                      <span aria-hidden="true">{selected ? '●' : '○'}</span>
                    </button>
                  ) : null}
                </td>
              ) : null}
              {table.header.map((_cell, column) => {
                const cell = row.cells[column];
                return (
                  <td key={`cell-${row.index}-${column}`} className={numericColumns[column] ? 'is-numeric' : undefined}>
                    {staticMode && selected && column === 0 ? (
                      <span className="local-visual-sr-only">{t('Selected row', '已选择行')}</span>
                    ) : null}
                    {cell?.error ? (
                      <LocalRenderIssue message={cell.error}>
                        <span className="local-visual-cell-error" title={cell.error}>{t('Cannot compute', '无法计算')}</span>
                      </LocalRenderIssue>
                    ) : cell?.render()}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </TableSurface>
  );

  if (staticMode) {
    return visualFrame(context, 'local-visual-table-block local-static-table-block', label, <>
      {tableBody}
      {table.rows.length === 0 ? <VisualMessage message={t('No rows to display', '没有可显示的行')} /> : null}
    </>, 'table');
  }

  return (
    <VisualShell context={context}>
      <VisualFrame className="local-visual-table-block" label={label} component="table">
        {searchable ? (
          <label className="local-visual-search">
            <span>{t('Search', '搜索')}</span>
            <input
              type="search"
              value={query}
              placeholder={t('Search all columns', '搜索所有列')}
              aria-label={t(`Search ${label}`, `搜索${label}`)}
              onChange={(event) => { setQuery(event.target.value); setPage(1); }}
            />
          </label>
        ) : null}
        {tableBody}
        {selectionError ? <VisualMessage message={selectionError} kind="alert" /> : null}
        {ordered.length === 0 ? <VisualMessage message={t('No matching results', '没有匹配结果')} /> : null}
        {totalPages > 1 ? (
          <nav className="local-visual-pagination" aria-label={t('Table pagination', '表格分页')}>
            <button type="button" className="md-button md-button-secondary" disabled={currentPage <= 1} onClick={() => setPage(v => Math.max(1, v - 1))}>
              {t('Previous', '上一页')}
            </button>
            <span>{t(`Page ${currentPage} of ${totalPages} · ${ordered.length} rows`, `第 ${currentPage} / ${totalPages} 页 · 共 ${ordered.length} 行`)}</span>
            <button type="button" className="md-button md-button-secondary" disabled={currentPage >= totalPages} onClick={() => setPage(v => Math.min(totalPages, v + 1))}>
              {t('Next', '下一页')}
            </button>
          </nav>
        ) : null}
      </VisualFrame>
    </VisualShell>
  );
}

interface TimelineItem {
  key: string;
  title: string;
  start: number;
  duration: number;
  description: LocalComponentTableCell | null;
  sourceIndex: number;
}

const TIMELINE_HEADERS = [
  { title: 'Task', start: 'Start', duration: 'Duration', notes: 'Notes' },
  { title: '事项', start: '开始', duration: '时长', notes: '说明' },
];

export function TimelineView(context: LocalComponentContext) {
  const { mode, t } = useComponentView(context);
  const interactive = mode !== 'static';
  const [activeKey, setActiveKey] = useState<string | null>(null);
  useResetToken(context, () => setActiveKey(null));

  const title = textAttr(context, 'title', '') || t('Timeline', '时间轴');
  const unit = context.content.attrs.unit === undefined ? t('minutes', '分钟') : textAttr(context, 'unit', '');
  const table = context.children.table();

  if (!table) {
    return visualFrame(context, 'local-visual-timeline', title,
      <VisualMessage message={t('timeline body requires a Markdown table.', 'timeline 正文需要一个 Markdown 表格。')} kind="alert" />);
  }

  const header = table.headerText.map(text => text.trim());
  const headers = TIMELINE_HEADERS.find(set =>
    header.includes(set.title) && header.includes(set.start) && header.includes(set.duration));
  if (!headers) {
    return visualFrame(context, 'local-visual-timeline', title,
      <VisualMessage message={t('timeline table requires the "Task", "Start" and "Duration" columns.', 'timeline 表格需要“事项”“开始”“时长”三列，或“Task”“Start”“Duration”三列。')} kind="alert" />);
  }

  const titleColumn = header.indexOf(headers.title);
  const startColumn = header.indexOf(headers.start);
  const durationColumn = header.indexOf(headers.duration);
  const descriptionColumn = header.indexOf(headers.notes);

  const notes: string[] = [];
  const invalidRows: number[] = [];
  const items: TimelineItem[] = [];
  table.rows.forEach((row, rowIndex) => {
    const start = row.cells[startColumn]?.numeric ?? null;
    const duration = row.cells[durationColumn]?.numeric ?? null;
    if (start === null || duration === null || start < 0 || duration < 0) {
      invalidRows.push(rowIndex + 1);
      return;
    }
    items.push({
      key: `item-${row.index}`,
      title: cellText(row.cells[titleColumn], t) || t(`Task ${rowIndex + 1}`, `事项 ${rowIndex + 1}`),
      start,
      duration,
      description: descriptionColumn >= 0 ? row.cells[descriptionColumn] ?? null : null,
      sourceIndex: rowIndex,
    });
  });
  if (invalidRows.length > 0) {
    notes.push(t(
      `Rows ${invalidRows.join(', ')} have an invalid start or duration (must be non-negative numbers) and are hidden.`,
      `第 ${invalidRows.join('、')} 行的开始或时长不是非负数字，未显示。`,
    ));
  }
  if (items.length === 0) {
    return visualFrame(context, 'local-visual-timeline', title, <>
      <VisualMessage message={t('No valid timeline items.', '没有有效的时间轴事项。')} />
      <Notes notes={notes} />
    </>);
  }

  const ordered = [...items].sort((left, right) => left.start - right.start || left.sourceIndex - right.sourceIndex);
  const span = Math.max(1, ordered.reduce((max, item) => Math.max(max, item.start + item.duration), 0));
  const ticks = niceTicks(0, span, 5);
  if (ticks.length === 0 || ticks[0] !== 0) ticks.unshift(0);
  if (ticks[ticks.length - 1] < span) ticks.push(span);

  const suffix = unit ? ` ${unit}` : '';
  const timeText = (value: number) => `${formatNumber(value)}${suffix}`;
  const active = ordered.find(item => item.key === activeKey) ?? null;

  return visualFrame(context, `local-visual-timeline${interactive ? '' : ' local-static-timeline'}`, title, <>
    <div className="local-visual-timeline-axis" aria-hidden="true">
      {ticks.map((tick, index) => {
        const style = index === 0
          ? { left: '0%' }
          : { left: `${(tick / span) * 100}%`, transform: `translateX(${index === ticks.length - 1 ? '-100%' : '-50%'})` };
        return <span key={`tick-${tick}`} className="local-visual-timeline-tick" style={style}>{formatAxisNumber(tick)}</span>;
      })}
    </div>
    <ol className="local-visual-timeline-list">
      {ordered.map((item, index) => {
        const end = item.start + item.duration;
        const color = seriesColor(index);
        const enter = interactive ? () => setActiveKey(item.key) : undefined;
        const leave = interactive ? () => setActiveKey(c => (c === item.key ? null : c)) : undefined;
        return (
          <li
            key={item.key}
            className={`local-visual-timeline-item${interactive && activeKey === item.key ? ' is-active' : ''}${interactive ? '' : ' local-static-timeline-item'}`}
            tabIndex={interactive ? 0 : undefined}
            aria-label={interactive ? t(
              `${item.title}, started ${timeText(item.start)}, ended ${timeText(end)}, duration ${timeText(item.duration)}${item.description ? ', with notes' : ''}`,
              `${item.title}，开始 ${timeText(item.start)}，结束 ${timeText(end)}，时长 ${timeText(item.duration)}${item.description ? '，有说明' : ''}`,
            ) : undefined}
            onFocus={enter}
            onBlur={leave}
            onPointerEnter={enter}
            onPointerLeave={leave}
            onKeyDown={interactive ? (event: ReactKeyboardEvent<HTMLLIElement>) => {
              if (event.key === 'Escape') { event.preventDefault(); setActiveKey(null); }
            } : undefined}
          >
            <div className="local-visual-timeline-head">
              <span className="local-visual-timeline-title">
                <span className="local-visual-swatch" style={{ backgroundColor: color }} aria-hidden="true" />
                {item.title}
              </span>
              <span className="local-visual-timeline-times">
                {t('Started', '开始')} {timeText(item.start)} · {t('Ended', '结束')} {timeText(end)} · {t('Duration', '时长')} {timeText(item.duration)}
              </span>
            </div>
            <div className="local-visual-timeline-track" aria-hidden="true">
              <span
                className={`local-visual-timeline-bar${item.duration === 0 ? ' is-zero' : ''}`}
                style={{ left: `${(item.start / span) * 100}%`, width: `${(item.duration / span) * 100}%`, backgroundColor: color }}
              />
            </div>
            {!interactive && item.description ? (
              <div className="local-visual-timeline-detail local-static-timeline-detail">{item.description.render()}</div>
            ) : null}
          </li>
        );
      })}
    </ol>
    {interactive ? (
      <div className={active ? 'local-visual-timeline-detail' : 'local-visual-sr-only'} aria-live="polite">
        {active && <>
          <strong>{active.title}</strong>
          {active.description ? active.description.render() : <span>{t('No notes.', '没有说明。')}</span>}
        </>}
      </div>
    ) : null}
    <Notes notes={notes} />
  </>, 'timeline');
}
