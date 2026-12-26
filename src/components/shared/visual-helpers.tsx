import {
  Children,
  cloneElement,
  isValidElement,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { VisualFrame } from './visual-frame';
import type { LocalComponentContext, LocalComponentTableCell, LocalComponentTableProjection } from '../../react/component-api';
import { textAttr, useAuthorComponentRoot, useComponentView, useValidationField } from '../../react/component-utils';
import { LocalRenderIssue } from '../../react/rendering/document/render-issue';

export const SERIES_COLORS = [
  'var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)',
  'var(--chart-5)', 'var(--chart-6)', 'var(--chart-7)', 'var(--chart-8)',
];

export type Localize = (en: string, zh: string) => string;

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function seriesColor(position: number): string {
  return SERIES_COLORS[position % SERIES_COLORS.length];
}

export function toggleSetIndex(current: Set<number>, index: number): Set<number> {
  const next = new Set(current);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  return next;
}

export function activationKey(event: ReactKeyboardEvent<SVGElement>): boolean {
  return event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar';
}

export function focusNeighbor(
  event: ReactKeyboardEvent<SVGElement>,
  direction: number,
  selector = '[data-chart-mark]',
): void {
  const current = event.currentTarget;
  const svg = current.ownerSVGElement ?? current.closest('svg');
  if (!svg) return;
  const items = Array.from(svg.querySelectorAll<SVGElement>(selector));
  const index = items.indexOf(current);
  if (index < 0 || items.length === 0) return;
  event.preventDefault();
  items[(index + direction + items.length) % items.length]?.focus();
}

export function AxisTitleLabel({ text, max }: { text: string; max: number }) {
  const characters = Array.from(text);
  const shown = characters.length > max
    ? `${characters.slice(0, Math.max(1, max - 1)).join('')}…` : text;
  return <tspan aria-label={text} data-rmd-overflow-text={shown !== text ? text : undefined}>{shown}</tspan>;
}

export function chartDomain(values: number[], includeZero: boolean): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 };
  if (includeZero) {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }
  if (min === max) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.15 : 1;
    return { min: min - pad, max: max + pad };
  }
  const pad = (max - min) * 0.06;
  min -= pad;
  max += pad;
  return includeZero ? { min: Math.min(min, 0), max: Math.max(max, 0) } : { min, max };
}

export function axisLeft(ticks: number[], hasTitle: boolean, min = 46): number {
  return Math.max(min, ...ticks.map((tick) => formatAxisNumber(tick).length * 6 + (hasTitle ? 24 : 10)));
}

export function formatAxisNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e6 || (magnitude > 0 && magnitude < 0.001)) return value.toExponential(2);
  return String(Number(value.toFixed(4)));
}

export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [min];
  const rough = (max - min) / Math.max(1, count - 1);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const normalized = rough / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  const ticks: number[] = [];
  for (let value = Math.ceil(min / step) * step; value <= max + step * 1e-9 && ticks.length < 40; value += step) {
    ticks.push(Number(value.toFixed(10)));
  }
  return ticks;
}

export function categoryTickIndexes(length: number, maxTicks: number): number[] {
  const step = Math.max(1, Math.ceil(length / maxTicks));
  const indexes: number[] = [];
  for (let index = 0; index < length; index += step) indexes.push(index);
  const last = length - 1;
  if (last >= 0 && indexes[indexes.length - 1] !== last) {
    if (indexes.length > 1 && last - indexes[indexes.length - 1] < step * 0.6) indexes[indexes.length - 1] = last;
    else indexes.push(last);
  }
  return indexes;
}

export function computeBarRect(
  plotLeft: number,
  bandWidth: number,
  rowIndex: number,
  visibleIndex: number,
  visibleCount: number,
  value: number,
  y: number,
  zeroY: number,
) {
  const groupWidth = bandWidth * 0.76;
  const barWidth = Math.max(1, groupWidth / Math.max(1, visibleCount));
  const x = plotLeft + bandWidth * rowIndex + (bandWidth - groupWidth) / 2 + visibleIndex * barWidth;
  const height = Math.max(1, Math.abs(y - zeroY));
  return {
    x,
    y: value >= 0 ? zeroY - height : zeroY,
    width: Math.max(1.5, barWidth - 1),
    height,
    centerX: x + barWidth / 2,
  };
}

export function splitSeriesSegments<R>(
  rows: readonly R[],
  pointOf: (row: R, index: number) => { row: R; value: number; x: number; y: number } | null,
) {
  type Entry = { row: R; value: number; x: number; y: number };
  const segments: Entry[][] = [];
  let current: Entry[] = [];
  rows.forEach((row, index) => {
    const entry = pointOf(row, index);
    if (!entry) {
      if (current.length > 0) segments.push(current);
      current = [];
      return;
    }
    current.push(entry);
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

export function sliceAngles(indexes: readonly number[], valueOf: (index: number) => number, total: number) {
  let angle = -Math.PI / 2;
  return indexes.map((index) => {
    const value = valueOf(index);
    const start = angle;
    angle += (value / total) * Math.PI * 2;
    return { index, value, start, end: angle };
  });
}

export function cellText(cell: LocalComponentTableCell | undefined, t: Localize): string {
  if (!cell) return '';
  return cell.error ? t('Cannot compute', '无法计算') : cell.text;
}

export function columnIsNumeric(table: LocalComponentTableProjection, column: number): boolean {
  let seen = false;
  for (const row of table.rows) {
    const cell = row.cells[column];
    if (!cell || cell.kind === 'empty') continue;
    if (cell.numeric === null) return false;
    seen = true;
  }
  return seen;
}

export function selectionKeyIndex(key: string | undefined, header: string[]): number {
  const name = (key ?? '').trim();
  return name ? header.findIndex((entry) => entry.trim() === name) : -1;
}

export function rowSelectionKey(
  keyIndex: number,
  row: { cells: readonly LocalComponentTableCell[] },
  t: Localize,
): string {
  return keyIndex < 0 ? '' : cellText(row.cells[keyIndex], t).trim();
}

export function readRuntimeSelection(context: LocalComponentContext, enabled: boolean): string {
  if (!enabled) return '';
  try {
    const value = context.runtime.get(context.content);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export function VisualMessage({ message, kind = 'status' }: { message: string; kind?: 'status' | 'alert' }) {
  const content = <p className={`local-visual-message local-visual-${kind}`} role={kind}>{message}</p>;
  return kind === 'alert' ? <LocalRenderIssue message={message}>{content}</LocalRenderIssue> : content;
}

export function Notes({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null;
  return (
    <ul className="local-visual-notes" role="status">
      {notes.map((note, index) => <li key={`${note}-${index}`}>{note}</li>)}
    </ul>
  );
}

export function visualFrame(
  context: LocalComponentContext,
  className: string,
  label: string,
  children: ReactNode,
  component?: ComponentProps<typeof VisualFrame>['component'],
) {
  return (
    <VisualShell context={context}>
      <VisualFrame className={className} label={label} component={component}>
        {children}
      </VisualFrame>
    </VisualShell>
  );
}

/** Source-location and validation wrapper shared by visual components. */
export function VisualShell({
  context,
  children,
}: {
  context: LocalComponentContext;
  children: ReactNode;
}) {
  const view = useComponentView(context);
  const validation = useValidationField(context);
  const attrs = context.source.attributes();
  const authorRoot = useAuthorComponentRoot(context);
  const frames = context.authorStyle ? Children.map(children, child =>
    isValidElement<ComponentProps<typeof VisualFrame>>(child) && child.type === VisualFrame
      ? cloneElement(child, { authorRoot: authorRoot() })
      : child) : children;
  const content = validation.invalid ? (
    <div
      role="group"
      aria-label={textAttr(context, 'label', textAttr(context, 'title', view.t('Selection', '选择')))}
      aria-invalid={validation.invalid || undefined}
      aria-describedby={validation.describedBy}
    >
      {frames}
    </div>
  ) : frames;
  return Object.keys(attrs).length > 0 ? <div {...attrs}>{content}</div> : <>{content}</>;
}
