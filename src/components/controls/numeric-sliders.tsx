import { useId, type CSSProperties } from 'react';
import type { LocalComponentContext } from '../../react/component-api';
import {
  FieldError,
  PrintValue,
  accentStyle,
  clamp,
  currentValue,
  localColor,
  numberAttr,
  numberConstraint,
  numericRange,
  slotNumber,
  snapToStep,
  textAttr,
  useAuthorComponentRoot,
  useDisabled,
  useResetToken,
  useSourceAttributes,
  useValidationField,
  useWriter,
} from '../../react/component-utils';
import { Slider } from '../uiarc/slider/slider';
import sliderStyles from '../uiarc/slider/slider.module.css';
import { disabledError } from './options';

/** Plain numeric text: no digit wheels, and no binary noise from repeated steps. */
const sliderNumber = (value: number): string => String(Number(value.toFixed(12)));

function StaticSlider({
  label,
  readout,
  from,
  to,
  positions,
  disabled,
  invalid,
}: {
  label: string;
  readout: string;
  from: number;
  to: number;
  positions: readonly number[];
  disabled: boolean;
  invalid: boolean;
}) {
  return (
    <div
      className={[sliderStyles.root, 'local-slider-arc'].join(' ')}
      data-rmd-component="slider"
      data-rmd-part="root"
      data-rmd-slider="arc"
      data-disabled={disabled || undefined}
      data-invalid={invalid || undefined}
    >
      <div className={sliderStyles.header} data-rmd-part="header">
        <span className={sliderStyles.label} data-rmd-part="label">{label}</span>
        <span className={sliderStyles.readout} data-rmd-part="readout">
          <span className="md-slider-value" data-local-static-value={positions.length === 1 ? '' : undefined}>{readout}</span>
        </span>
      </div>
      <div className={sliderStyles.body}>
        <div className={sliderStyles.control} data-rmd-part="control">
          <div className={sliderStyles.track} data-rmd-part="track">
            <div className={sliderStyles.fill} data-rmd-part="fill" style={{ '--from': from, '--to': to } as CSSProperties} />
          </div>
          <div className={sliderStyles.thumbs} data-rmd-part="thumbs">
            {positions.map((at, index) => (
              <div key={index} className={sliderStyles.thumbLayer} data-rmd-part="thumb-layer" style={{ '--at': at } as CSSProperties}>
                <div className={sliderStyles.thumb} data-rmd-part="thumb" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function NativeRangeProxy(props: {
  id?: string;
  className?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled: boolean;
  ariaLabel?: string;
}) {
  return (
    <input
      id={props.id}
      type="range"
      className={props.className}
      min={props.min}
      max={props.max}
      step={props.step}
      value={props.value}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      tabIndex={-1}
      aria-hidden="true"
      data-rmd-native-proxy=""
      style={{ display: 'none' }}
      onChange={() => {}}
    />
  );
}

export function SliderView(context: LocalComponentContext) {
  const domId = useId();
  const sourceAttrs = useSourceAttributes(context);
  const { content, mode, resetToken, locale: { t } } = context;
  const authorRoot = useAuthorComponentRoot(context);
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Slider', '滑块'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const minRead = numberConstraint(context, 'min');
  const maxRead = numberConstraint(context, 'max');
  const min = minRead.present && !minRead.error ? minRead.value : 0;
  const max = maxRead.present && !maxRead.error ? maxRead.value : 100;
  const constraintError = minRead.error || maxRead.error;
  const step = numberAttr(context, 'step', 1);
  const stored = currentValue(context);
  const rawValue = typeof stored === 'number' && Number.isFinite(stored) ? stored : min;
  const readout = String(rawValue);
  const value = Math.min(max, Math.max(min, rawValue));
  const storedProblem = typeof stored === 'number' && Number.isFinite(stored)
    ? stored < min ? t(`Must be at least ${min}`, `不能小于 ${min}`)
      : stored > max ? t(`Must be at most ${max}`, `不能大于 ${max}`) : null
    : null;
  const invalid = Boolean(validation.invalid || storedProblem || constraintError);
  const rootProps = { ...authorRoot(accentStyle(localColor(content))), 'data-rmd-stock-slider': '', 'data-rmd-part': 'control' };

  if (mode === 'static') {
    const percent = max > min ? clamp(((value - min) / (max - min)) * 100, 0, 100) : 0;
    return (
      <div className="md-control md-slider local-slider local-static-control" {...rootProps} data-disabled={disabled || undefined}>
        <StaticSlider label={label} readout={readout} from={0} to={percent} positions={[percent]} disabled={disabled} invalid={invalid} />
      </div>
    );
  }

  return (
    <div
      className="md-control md-slider local-slider"
      {...rootProps}
      {...sourceAttrs}
      aria-invalid={invalid || undefined}
      aria-describedby={validation.describedBy}
    >
      <Slider
        label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        className="local-slider-arc"
        readout={<span className="md-slider-value" aria-hidden="true">{readout}</span>}
        format={sliderNumber}
        invalid={invalid}
        describedBy={validation.describedBy}
        resetSignal={resetToken}
        onValueChange={write}
      />
      <NativeRangeProxy id={`${domId}-slider`} min={min} max={max} step={step} value={value} disabled={disabled} />
      <PrintValue value={readout} />
      <FieldError message={disabledError(t, disabledInvalid || constraintError, error ?? storedProblem)} />
    </div>
  );
}

export function RangeSliderView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, mode, resetToken, locale: { t } } = context;
  const { writeMany, error, setError } = useWriter(context);
  const label = textAttr(context, 'label', t('Range', '范围'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const { min, max, step } = numericRange(context, 'min', 'max', 0, 100, 1);
  const steps = Math.floor((max - min) / step + 1e-9);
  const defaultEnd = clamp(min + Math.max(0, steps) * step, min, max);
  let start = snapToStep(slotNumber(context, 'start', min), min, max, step);
  const end = snapToStep(slotNumber(context, 'end', defaultEnd), min, max, step);
  if (start > end) start = end;
  useResetToken(context, () => setError(null));

  const startName = t('Start', '起点');
  const endName = t('End', '终点');
  const rangeSummary = `${startName}: ${start} · ${endName}: ${end}`;
  const rangeSpan = max - min;
  const startPercent = rangeSpan > 0 ? ((start - min) / rangeSpan) * 100 : 0;
  const endPercent = rangeSpan > 0 ? ((end - min) / rangeSpan) * 100 : 100;
  const rootProps = {
    ...authorRoot({
      ...(accentStyle(localColor(content)) ?? {}),
      '--local-range-start': startPercent,
      '--local-range-end': endPercent,
    } as CSSProperties),
    'data-rmd-part': 'control',
  };

  if (mode === 'static') {
    return (
      <div className="md-control local-range-slider local-static-control" {...rootProps} data-disabled={disabled || undefined}>
        <StaticSlider
          label={label}
          readout={`${start} – ${end}`}
          from={startPercent}
          to={endPercent}
          positions={[startPercent, endPercent]}
          disabled={disabled}
          invalid={Boolean(validation.invalid)}
        />
        <span className="local-static-sr" data-local-static-value="">{rangeSummary}</span>
      </div>
    );
  }

  return (
    <div
      className="md-control local-range-slider"
      {...rootProps}
      role="group"
      aria-label={label}
      aria-invalid={validation.invalid || undefined}
      aria-describedby={validation.describedBy}
    >
      <Slider
        label={label}
        value={[start, end] as [number, number]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        className="local-slider-arc"
        thumbLabels={[`${label} ${startName}`, `${label} ${endName}`]}
        readout={<span className="md-slider-value" aria-hidden="true">{`${start} – ${end}`}</span>}
        format={sliderNumber}
        invalid={validation.invalid}
        describedBy={validation.describedBy}
        resetSignal={resetToken}
        onValueChange={([nextStart, nextEnd]) => {
          if (nextStart !== start || nextEnd !== end) writeMany({ start: nextStart, end: nextEnd });
        }}
      />
      <NativeRangeProxy className="local-range-input local-range-input-start" min={min} max={max} step={step} value={start} disabled={disabled} ariaLabel={`${label} ${startName}`} />
      <NativeRangeProxy className="local-range-input local-range-input-end" min={min} max={max} step={step} value={end} disabled={disabled} ariaLabel={`${label} ${endName}`} />
      <PrintValue value={rangeSummary} />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </div>
  );
}
