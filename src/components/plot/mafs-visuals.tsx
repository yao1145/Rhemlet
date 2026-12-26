import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Coordinates, Line, Mafs, MovablePoint, Point, Polyline, Text, useTransformContext, vec } from 'mafs';
import { clamp, formatAxisNumber } from '../shared/visual-helpers';
import { plotGridLayout } from './mafs-plot-grid';

export interface MafsRange {
  min: number;
  max: number;
}

export interface PlotSurfacePoint {
  x: number;
  y: number;
}

export interface PlotSurfaceSegment {
  curve: number;
  points: PlotSurfacePoint[];
}

const axisLabel = (value: number) => (Math.abs(value) < 1e-9 ? '' : formatAxisNumber(value));
const labelEvery = (pixelCell: number, minGap: number | undefined) =>
  !minGap || !(pixelCell > 0) || minGap <= pixelCell ? 1 : Math.ceil(minGap / pixelCell - 1e-9);

function onEveryGridLine(value: number, spacing: number, every: number): boolean {
  if (every <= 1 || !(spacing > 0)) return true;
  const pos = value / spacing;
  const rounded = Math.round(pos);
  return Math.abs(pos - rounded) < 1e-6 && ((rounded % every) + every) % every === 0;
}

function MafsAxes({
  xSpacing, ySpacing, subdivisions, width, height, xLabelMinGap, yLabelMinGap,
}: {
  xSpacing: number;
  ySpacing?: number;
  subdivisions?: number | false;
  width: number;
  height: number;
  xLabelMinGap?: number;
  yLabelMinGap?: number;
}) {
  const { viewTransform } = useTransformContext();
  const groupRef = useRef<SVGGElement>(null);
  const [origin, setOrigin] = useState<[number, number] | null>(null);
  useLayoutEffect(() => {
    const vb = groupRef.current?.ownerSVGElement?.getAttribute('viewBox')?.split(/\s+/).map(Number);
    if (!vb || vb.length < 2 || !Number.isFinite(vb[0]) || !Number.isFinite(vb[1])) return;
    setOrigin(c => (c && c[0] === vb[0] && c[1] === vb[1] ? c : [vb[0], vb[1]]));
  });
  const spacingY = ySpacing ?? xSpacing;
  const makeLabel = (axis: 0 | 1, spacing: number, every: number, size: number) => (value: number) => {
    if (!onEveryGridLine(value, spacing, every)) return '';
    if (!origin) return axisLabel(value);
    const coord = vec.transform(axis === 0 ? [value, 0] : [0, value], viewTransform)[axis] - origin[axis];
    return coord < 14 || coord > size - 14 ? '' : axisLabel(value);
  };
  return (
    <g ref={groupRef}>
      <Coordinates.Cartesian
        xAxis={{ lines: xSpacing, subdivisions, labels: makeLabel(0, xSpacing, labelEvery(Math.abs(viewTransform[0] * xSpacing), xLabelMinGap), width) }}
        yAxis={{ lines: spacingY, subdivisions, labels: makeLabel(1, spacingY, labelEvery(Math.abs(viewTransform[4] * spacingY), yLabelMinGap), height) }}
      />
    </g>
  );
}

function useElementWidth(ref: { current: HTMLElement | null }): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof ResizeObserver === 'undefined') {
      setWidth(element.getBoundingClientRect().width);
      return;
    }
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function gridSpacing(span: number, step: number): number {
  const size = step > 0 ? step : 1;
  const target = span / 8;
  return size * ([1, 2, 5, 10, 20, 50, 100].find(m => size * m >= target) ?? 100);
}

function sharedSpacing(spanX: number, spanY: number, spacingX: number, spacingY: number): number {
  let spacing = Math.min(spacingX || spacingY, spacingY || spacingX) || 1;
  const span = Math.max(spanX, spanY);
  for (let step = 0; step < 12 && span / spacing > 10; step += 1) {
    const value = spacing * 1.01;
    const exp = Math.floor(Math.log10(value));
    const base = value / 10 ** exp;
    spacing = (base < 1.5 ? 2 : base < 3.5 ? 5 : 10) * 10 ** exp;
  }
  return spacing;
}

function snap(value: number, range: MafsRange, step: number): number {
  const size = step > 0 ? step : 1;
  const maxSteps = Math.max(0, Math.floor((range.max - range.min) / size + 1e-9));
  return Number((range.min + clamp(Math.round((value - range.min) / size), 0, maxSteps) * size).toPrecision(15));
}

export interface MafsCoordinatePlaneProps {
  x: number;
  y: number;
  xRange: MafsRange;
  yRange: MafsRange;
  step: number;
  disabled: boolean;
  accent: string;
  onMove: (x: number, y: number) => void;
}

export function MafsCoordinatePlane({ x, y, xRange, yRange, step, disabled, accent, onMove }: MafsCoordinatePlaneProps) {
  const spanX = Math.max(1e-9, xRange.max - xRange.min);
  const spanY = Math.max(1e-9, yRange.max - yRange.min);
  const spacing = sharedSpacing(spanX, spanY, gridSpacing(spanX, step), gridSpacing(spanY, step));
  const subCount = Math.round(spacing / (step > 0 ? step : 1)) - 1;
  const axisX = clamp(0, xRange.min, xRange.max);
  const axisY = clamp(0, yRange.min, yRange.max);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(wrapperRef);

  return (
    <div ref={wrapperRef} data-rhm-part="plane">
      <Mafs
        height={420}
        width="auto"
        pan={false}
        zoom={false}
        preserveAspectRatio="contain"
        viewBox={{ x: [xRange.min, xRange.max], y: [yRange.min, yRange.max], padding: Math.max(spanX, spanY) * 0.09 }}
      >
        <MafsAxes xSpacing={spacing} subdivisions={subCount > 0 ? subCount : false} width={width} height={420} />
        <Line.Segment point1={[x, axisY]} point2={[x, y]} color={accent} opacity={0.5} style="dashed" weight={1.5} />
        <Line.Segment point1={[axisX, y]} point2={[x, y]} color={accent} opacity={0.5} style="dashed" weight={1.5} />
        <MovablePoint
          point={[x, y]}
          onMove={([nx, ny]) => onMove(nx, ny)}
          constrain={([nx, ny]) => (disabled ? [x, y] : [snap(nx, xRange, step), snap(ny, yRange, step)])}
          color={accent}
        />
        <Text x={x} y={y} attach="s" attachDistance={24} color={accent} size={17} svgTextProps={{ textAnchor: 'middle' }}>
          ({formatAxisNumber(x)}, {formatAxisNumber(y)})
        </Text>
      </Mafs>
    </div>
  );
}

export interface MafsPlotSurfaceProps {
  label: string;
  readoutId?: string;
  xDomain: MafsRange;
  yDomain: MafsRange;
  segments: PlotSurfaceSegment[];
  colors: readonly string[];
  focused: number | null;
  onFocusedChange: (curve: number | null) => void;
  onActiveXChange: (x: number | null) => void;
  curvePointAt: (curve: number, x: number) => PlotSurfacePoint | null;
  onKeyDown?: (event: ReactKeyboardEvent<Element>) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

const PLOT_SURFACE_HEIGHT = 360;
const PLOT_SURFACE_FALLBACK_WIDTH = 560;

function ViewSync({ viewRef }: { viewRef: { current: vec.Matrix | null } }) {
  viewRef.current = useTransformContext().viewTransform;
  return null;
}

export function MafsPlotSurface({
  label, readoutId, xDomain, yDomain, segments, colors, focused,
  onFocusedChange, onActiveXChange, curvePointAt, onKeyDown, onFocus, onBlur,
}: MafsPlotSurfaceProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<vec.Matrix | null>(null);
  const [tracker, setTracker] = useState<{ curve: number; x: number; y: number } | null>(null);
  const width = useElementWidth(surfaceRef);

  useEffect(() => {
    surfaceRef.current?.querySelector<HTMLElement>('.MafsView')?.setAttribute('tabindex', '-1');
  }, []);

  const effectiveWidth = width > 0 ? width : PLOT_SURFACE_FALLBACK_WIDTH;
  const grid = plotGridLayout({ xDomain, yDomain, width: effectiveWidth, height: PLOT_SURFACE_HEIGHT });
  const xLabelMinGap = 16 + Math.max(axisLabel(xDomain.min).length, axisLabel(xDomain.max).length, 1) * 8;

  const pointerToMath = (event: ReactPointerEvent<HTMLElement>): [number, number] | null => {
    const matrix = viewRef.current;
    const svg = surfaceRef.current?.querySelector<SVGSVGElement>('.MafsView svg');
    if (!matrix || !svg) return null;
    const rect = svg.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      return null;
    }
    const screenMatrix = svg.getScreenCTM();
    const inverse = vec.matrixInvert(matrix);
    if (!screenMatrix || !inverse) return null;
    const user = new DOMPoint(event.clientX, event.clientY).matrixTransform(screenMatrix.inverse());
    return vec.transform([user.x, user.y], inverse);
  };

  const nearestCurve = (x: number, y: number, thresholdPx: number): number | null => {
    const matrix = viewRef.current;
    if (!matrix) return null;
    const scaleX = Math.abs(matrix[0]) || 1;
    const scaleY = Math.abs(matrix[4]) || 1;
    let best: { curve: number; distance: number } | null = null;
    for (let curve = 0; curve < colors.length; curve += 1) {
      const pt = curvePointAt(curve, x);
      if (!pt || !Number.isFinite(pt.y)) continue;
      const distance = Math.hypot((pt.x - x) * scaleX, (pt.y - y) * scaleY);
      if (distance <= thresholdPx && (!best || distance < best.distance)) best = { curve, distance };
    }
    return best?.curve ?? null;
  };

  const updateTracker = (curve: number | null, x: number) => {
    if (curve === null) { setTracker(null); return; }
    const at = curvePointAt(curve, x);
    setTracker(at && Math.abs(at.x - x) < 1e-6 && Number.isFinite(at.y) ? { curve, x: at.x, y: at.y } : null);
  };

  const clearTracker = () => { setTracker(null); onActiveXChange(null); };
  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const point = pointerToMath(event);
    if (!point || point[0] < xDomain.min || point[0] > xDomain.max) return clearTracker();
    onActiveXChange(point[0]);
    updateTracker(focused ?? nearestCurve(point[0], point[1], 44), point[0]);
  };
  const handleClick = ([x, y]: [number, number]) => {
    const curve = nearestCurve(x, y, 28);
    onFocusedChange(curve);
    onActiveXChange(x);
    updateTracker(curve, x);
  };

  const trackerColor = tracker ? colors[tracker.curve] ?? colors[0] : colors[0];
  const labelBelow = tracker ? tracker.y > yDomain.max - (yDomain.max - yDomain.min) * 0.08 : false;

  return (
    <div
      ref={surfaceRef}
      className="local-mafs-plot"
      role="group"
      aria-label={label}
      aria-describedby={readoutId}
      tabIndex={0}
      data-rhm-part="plane"
      onPointerDown={() => surfaceRef.current?.focus({ preventScroll: true })}
      onPointerMove={handlePointerMove}
      onPointerLeave={clearTracker}
      onKeyDownCapture={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <Mafs
        height={PLOT_SURFACE_HEIGHT}
        width="auto"
        pan
        zoom={{ min: 0.4, max: 4 }}
        preserveAspectRatio={false}
        viewBox={{ x: [grid.xRange.min, grid.xRange.max], y: [grid.yRange.min, grid.yRange.max], padding: 0 }}
        onClick={handleClick}
      >
        <ViewSync viewRef={viewRef} />
        <MafsAxes
          xSpacing={grid.xLines}
          ySpacing={grid.yLines}
          width={effectiveWidth}
          height={PLOT_SURFACE_HEIGHT}
          xLabelMinGap={xLabelMinGap}
          yLabelMinGap={24}
        />
        {segments.map((segment, index) => segment.points.length > 1 ? (
          <Polyline
            key={`segment-${segment.curve}-${index}`}
            points={segment.points.map(pt => [pt.x, pt.y] as [number, number])}
            color={colors[segment.curve % colors.length]}
            weight={focused === segment.curve ? 3 : 2.4}
            strokeOpacity={focused !== null && focused !== segment.curve ? 0.25 : 1}
          />
        ) : null)}
        {tracker ? (
          <>
            <Line.Segment point1={[tracker.x, clamp(0, yDomain.min, yDomain.max)]} point2={[tracker.x, tracker.y]} color={trackerColor} opacity={0.35} style="dashed" weight={1.2} />
            <Point x={tracker.x} y={tracker.y} color={trackerColor} opacity={0.18} svgCircleProps={{ r: 9 }} />
            <Point x={tracker.x} y={tracker.y} color={trackerColor} svgCircleProps={{ r: 4 }} />
            <Text x={tracker.x} y={tracker.y} attach={labelBelow ? 'n' : 's'} attachDistance={labelBelow ? 12 : 20} color={trackerColor} size={14} svgTextProps={{ textAnchor: 'middle' }}>
              ({formatAxisNumber(tracker.x)}, {formatAxisNumber(tracker.y)})
            </Text>
          </>
        ) : null}
      </Mafs>
    </div>
  );
}
