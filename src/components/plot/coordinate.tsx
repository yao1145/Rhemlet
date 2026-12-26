import { useEffect, useId, useRef, useState, type ChangeEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  useAuthorComponentRoot,
  PrintValue,
  FieldError,
  accentStyle,
  clamp,
  localColor,
  numericRange,
  slotNumber,
  snapToStep,
  textAttr,
  useComponentView,
  useDisabled,
  useResetToken,
  useValidationField,
  useWriter,
} from '../../react/component-utils';
import { MafsCoordinatePlane } from './mafs-visuals';
import { useHydrated } from '../shared/use-hydrated';

interface AxisRange {
  min: number;
  max: number;
  step: number;
}

const snapAxis = (value: number, r: AxisRange) => snapToStep(value, r.min, r.max, r.step);

function NumberDraftField({
  id, label, value, range, disabled, onCommit, reset,
}: {
  id: string;
  label: string;
  value: number;
  range: AxisRange;
  disabled: boolean;
  onCommit: (value: number) => void;
  reset: number;
}) {
  const [draft, setDraft] = useState(() => String(value));
  const [focused, setFocused] = useState(false);
  const last = useRef(value);
  useEffect(() => { setDraft(String(value)); setFocused(false); }, [reset]);
  useEffect(() => {
    if (last.current !== value) {
      last.current = value;
      if (!focused) setDraft(String(value));
    }
  }, [value, focused]);

  const parse = (text: string): number | null => {
    const trimmed = text.trim();
    if (!trimmed || trimmed === '-' || trimmed === '.' || trimmed === '-.') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? snapAxis(clamp(parsed, range.min, range.max), range) : null;
  };

  return (
    <div className="local-number-field">
      <label className="md-label" htmlFor={id}>{label}</label>
      <input
        id={id}
        className="md-text-input"
        type="text"
        inputMode="decimal"
        value={draft}
        disabled={disabled}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); setDraft(String(parse(draft) ?? value)); }}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          setDraft(event.target.value);
          const parsed = parse(event.target.value);
          if (parsed !== null) onCommit(parsed);
        }}
      />
    </div>
  );
}

export function CoordinateView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, mode, resetToken, t } = useComponentView(context);
  const domId = useId();
  const { write, writeMany, error, setError } = useWriter(context);
  const label = textAttr(context, 'label', t('Coordinate', '坐标'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const xRange = numericRange(context, 'x-min', 'x-max', -5, 5, 1);
  const yRange = numericRange(context, 'y-min', 'y-max', -5, 5, 1);
  const x = snapAxis(slotNumber(context, 'x', snapAxis(0, xRange)), xRange);
  const y = snapAxis(slotNumber(context, 'y', snapAxis(0, yRange)), yRange);
  const padRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const useMafs = useHydrated();
  useResetToken(context, () => setError(null));

  const coordinateSummary = `X: ${x} · Y: ${y}`;
  const projectX = (v: number) => (xRange.max > xRange.min ? 40 + ((v - xRange.min) / (xRange.max - xRange.min)) * 320 : 200);
  const projectY = (v: number) => (yRange.max > yRange.min ? 360 - ((v - yRange.min) / (yRange.max - yRange.min)) * 320 : 200);
  const pointX = projectX(x);
  const pointY = projectY(y);
  const axisX = projectX(clamp(0, xRange.min, xRange.max));
  const axisY = projectY(clamp(0, yRange.min, yRange.max));
  const labelY = pointY <= axisY ? (pointY < 62 ? pointY + 28 : pointY - 18) : (pointY > 340 ? pointY - 18 : pointY + 28);
  const gridValues = (r: AxisRange) => {
    const stride = r.step * Math.max(1, Math.ceil((r.max - r.min) / (r.step * 10)));
    const count = Math.min(11, Math.floor((r.max - r.min) / stride) + 1);
    return Array.from({ length: count }, (_, i) => r.min + i * stride);
  };

  const svgPlane = (
    <svg className="local-coordinate-svg" viewBox="0 0 400 400" aria-hidden="true" focusable="false">
      <defs>
        <marker id={`${domId}-coordinate-arrow`} markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto" viewBox="0 0 8 8">
          <path className="local-coordinate-arrow" d="M1 1 L6 4 L1 7" />
        </marker>
      </defs>
      <g className="local-coordinate-grid">
        <rect x="40" y="40" width="320" height="320" />
        {gridValues(xRange).map((v, i) => <line key={`x-${i}`} x1={projectX(v)} y1="40" x2={projectX(v)} y2="360" />)}
        {gridValues(yRange).map((v, i) => <line key={`y-${i}`} x1="40" y1={projectY(v)} x2="360" y2={projectY(v)} />)}
      </g>
      <g className="local-coordinate-axes">
        <line className="local-coordinate-horizontal" x1="26" y1={axisY} x2="372" y2={axisY} markerEnd={`url(#${domId}-coordinate-arrow)`} />
        <line className="local-coordinate-vertical" x1={axisX} y1="374" x2={axisX} y2="24" markerEnd={`url(#${domId}-coordinate-arrow)`} />
      </g>
      <g className="local-coordinate-axis-label">
        <text x="358" y={axisY - 14}>x</text>
        <text x={axisX + 12} y="40">y</text>
      </g>
      <g className="local-coordinate-projection">
        <line x1={pointX} y1={pointY} x2={pointX} y2={axisY} />
        <line x1={pointX} y1={pointY} x2={axisX} y2={pointY} />
      </g>
      <circle className="local-coordinate-dot" cx={pointX} cy={pointY} r="10" />
      <text className="local-coordinate-value" x={pointX} y={labelY} textAnchor={pointX < 80 ? 'start' : pointX > 320 ? 'end' : 'middle'}>
        {`(${x}, ${y})`}
      </text>
    </svg>
  );

  if (mode === 'static') {
    return (
      <div
        className="local-coordinate local-static-control"
        {...authorRoot(accentStyle(localColor(content)))}
        role="group"
        aria-label={label}
        data-rmd-component="coordinate"
        data-disabled={disabled || undefined}
      >
        <span className="md-label">{label}</span>
        <div className="local-coordinate-surface">
          <div className="local-coordinate-pad local-static-coordinate-pad">{svgPlane}</div>
        </div>
        <div className="local-coordinate-fields">
          {([['X', x], ['Y', y]] as const).map(([axis, val]) => (
            <div key={axis} className="local-number-field">
              <span className="md-label">{axis}</span>
              <div className="md-text-input local-static-input local-static-number">{val}</div>
            </div>
          ))}
        </div>
        <span className="local-static-sr" data-local-static-value="">{coordinateSummary}</span>
      </div>
    );
  }

  const moveTo = (nextX: number, nextY: number) => {
    if (nextX !== x || nextY !== y) writeMany({ x: nextX, y: nextY });
  };

  const pointValue = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = padRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const rx = clamp(((event.clientX - rect.left) / rect.width - 0.1) / 0.8, 0, 1);
    const ry = clamp(((event.clientY - rect.top) / rect.height - 0.1) / 0.8, 0, 1);
    return {
      x: snapAxis(xRange.min + rx * (xRange.max - xRange.min), xRange),
      y: snapAxis(yRange.min + (1 - ry) * (yRange.max - yRange.min), yRange),
    };
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const target: Record<string, [number, number]> = {
      ArrowLeft: [snapAxis(x - xRange.step, xRange), y],
      ArrowRight: [snapAxis(x + xRange.step, xRange), y],
      ArrowDown: [x, snapAxis(y - yRange.step, yRange)],
      ArrowUp: [x, snapAxis(y + yRange.step, yRange)],
      Home: [xRange.min, yRange.min],
      End: [snapAxis(xRange.max, xRange), snapAxis(yRange.max, yRange)],
    };
    const next = target[event.key];
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    moveTo(next[0], next[1]);
  };

  const accent = 'var(--local-accent, var(--coordinate-point))';

  return (
    <div
      className="local-coordinate"
      {...authorRoot(accentStyle(localColor(content)))}
      role="group"
      aria-label={label}
      data-rmd-component="coordinate"
      aria-invalid={validation.invalid || undefined}
      aria-describedby={validation.describedBy}
    >
      <span className="md-label">{label}</span>
      <div className={`local-coordinate-surface${useMafs ? ' local-mafs-surface' : ''}`}>
        <div
          ref={padRef}
          className={`local-coordinate-pad${useMafs ? ' local-mafs-coordinate' : ''}`}
          role="group"
          aria-label={t(`${label} drag area`, `${label} 拖拽区`)}
          aria-description={t('Move with arrow keys. Home and End move to the limits.', '方向键调整坐标，Home 和 End 跳到边界。')}
          aria-disabled={disabled || undefined}
          tabIndex={disabled ? -1 : 0}
          onKeyDownCapture={onKeyDown}
          onPointerDown={useMafs ? undefined : (event: ReactPointerEvent<HTMLDivElement>) => {
            if (disabled) return;
            event.preventDefault();
            dragging.current = true;
            padRef.current?.focus({ preventScroll: true });
            try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Optional capture. */ }
            const pt = pointValue(event);
            if (pt) moveTo(pt.x, pt.y);
          }}
          onPointerMove={useMafs ? undefined : (event: ReactPointerEvent<HTMLDivElement>) => {
            if (!dragging.current || disabled) return;
            const pt = pointValue(event);
            if (pt) moveTo(pt.x, pt.y);
          }}
          onPointerUp={useMafs ? undefined : (event: ReactPointerEvent<HTMLDivElement>) => {
            dragging.current = false;
            try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
          }}
          onPointerCancel={useMafs ? undefined : () => { dragging.current = false; }}
        >
          {useMafs ? (
            <MafsCoordinatePlane x={x} y={y} xRange={xRange} yRange={yRange} step={xRange.step} disabled={disabled} accent={accent} onMove={moveTo} />
          ) : svgPlane}
        </div>
      </div>
      <div className="local-coordinate-fields">
        <NumberDraftField id={`${domId}-coordinate-x`} reset={resetToken} label={`${label} X`} value={x} range={xRange} disabled={disabled} onCommit={v => write(v, 'x')} />
        <NumberDraftField id={`${domId}-coordinate-y`} reset={resetToken} label={`${label} Y`} value={y} range={yRange} disabled={disabled} onCommit={v => write(v, 'y')} />
      </div>
      <PrintValue value={coordinateSummary} />
      <FieldError message={disabledInvalid ? t('Cannot compute', '无法计算') : error} />
    </div>
  );
}
