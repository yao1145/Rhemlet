import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ChangeEvent, type KeyboardEvent } from 'react';
import { animate, motion, useMotionValue, useReducedMotion, type MotionStyle } from 'motion/react';
import type { LocalComponentContext, LocalComponentContent } from '../../react/component-api';
import { rmdMotion } from '../uiarc/rmd-motion';
import { StaticCheckboxMark, disabledError, missingOptionsView, useOptionControl } from './options';
import {
  FieldError,
  LocalError,
  PrintValue,
  accentStyle,
  currentValue,
  formatLocalDiagnostic,
  formatSeconds,
  inlinePlainText,
  localColor,
  numberAttr,
  optionLabel,
  rawAttr,
  staticText,
  textAttr,
  useAuthorComponentRoot,
  useComponentView,
  useDisabled,
  useResetToken,
  useValidationField,
  useWriter,
} from '../../react/component-utils';

/** Re-exported for compatibility; the pure validation lives in the React layer. */
export { textProblem } from '../../react/field-validation';
export { InputView, TextareaView } from './text-fields';
export { NumberView } from './number';
export { ToggleView, CheckboxView } from './boolean-views';
/** ISO date strings stay keyed to the reader's local calendar, never UTC. */
export { DateView } from './date';
export { SelectView } from './select';
// Keep the bundled CSS Modules in calendar, date-picker, select, slider order.
export { SliderView, RangeSliderView } from './numeric-sliders';

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const remainingFrom = (deadline: number): number =>
  Math.max(0, Math.ceil((deadline - performance.now()) / 1000));

function readChecklistItems(content: LocalComponentContent) {
  const list = content.children.find((child) => child.kind === 'list');
  return (list?.children ?? [])
    .filter((child) => child.kind === 'listItem')
    .map((child, index) => ({ id: `item-${index + 1}`, content: child }));
}

/* --------------------------------------------------------------- choices */

export function ChoicesView(context: LocalComponentContext) {
  const { authorRoot, view, domId, write, error, label, disabled, disabledInvalid, validation, options, stored } =
    useOptionControl(context, 'Options', '选项');
  const { content, mode, visible, t } = view;
  const current = typeof stored === 'string' ? stored : '';
  const selectedIndex = options.findIndex((option) => option.value === current);
  const activeIndex = Math.max(0, selectedIndex);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const selectedLabel = selectedOption ? optionLabel(context, selectedOption) : '';
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const reduceMotion = useReducedMotion() ?? false;
  // Two to four choices share one sliding highlight; wider lists stay buttons.
  const segmented = options.length >= 2 && options.length <= 4;
  const choiceIndex = useMotionValue(activeIndex);

  useEffect(() => {
    if (!segmented || reduceMotion) { choiceIndex.jump(activeIndex); return; }
    const controls = animate(choiceIndex, activeIndex, rmdMotion.base);
    return () => controls.stop();
  }, [choiceIndex, reduceMotion, segmented, activeIndex]);

  if (options.length === 0) {
    return missingOptionsView(context, authorRoot(), 'local-choices', 'choices', label, t);
  }

  const rootProps = { ...authorRoot(accentStyle(localColor(content))), 'data-rmd-component': 'choices' };
  const listAttrs = { 'data-rmd-part': 'list', 'data-rmd-segments': segmented ? '' : undefined };

  if (mode === 'static') {
    return (
      <div className="md-control local-choices local-static-control" {...rootProps} data-disabled={disabled || undefined}>
        <span className="md-label">{label}</span>
        <div
          className="local-choice-list"
          {...listAttrs}
          data-unselected={selectedIndex < 0 ? '' : undefined}
          aria-disabled={disabled || undefined}
          style={segmented ? ({ '--pu-choice-index': activeIndex } as CSSProperties) : undefined}
        >
          {options.map((option) => {
            const selected = option.value === current;
            return (
              <span
                key={option.content.id}
                className={`local-choice${selected ? ' is-selected' : ''}`}
                data-rmd-appearance="custom"
                data-rmd-part="segment"
                data-local-static-value={selected ? '' : undefined}
              >
                <span className="local-choice-text">{view.renderInline(option.content.children, visible)}</span>
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = options.length;
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index + 1) % count
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index - 1 + count) % count
      : event.key === 'Home' ? 0
      : event.key === 'End' ? count - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    write(options[next]!.value);
    refs.current[next]?.focus();
  };
  const labelId = `${domId}-choices-label`;

  return (
    <div className="md-control local-choices" {...rootProps}>
      <span className="md-label" id={labelId}>{label}</span>
      <motion.div
        className="local-choice-list"
        role="radiogroup"
        aria-labelledby={labelId}
        aria-disabled={disabled || undefined}
        aria-invalid={validation.invalid || undefined}
        aria-describedby={validation.describedBy}
        data-rmd-choices={segmented ? 'uiarc' : undefined}
        {...listAttrs}
        style={segmented ? ({ '--pu-choice-index': choiceIndex } as MotionStyle) : undefined}
      >
        {options.map((option, index) => {
          const selected = option.value === current;
          return (
            <button
              key={option.content.id}
              ref={(element) => { refs.current[index] = element; }}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={index === activeIndex ? 0 : -1}
              disabled={disabled}
              className={`local-choice${selected ? ' is-selected' : ''}`}
              data-rmd-appearance="custom"
              data-rmd-part="segment"
              onClick={() => write(option.value)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {view.renderInline(option.content.children, visible)}
            </button>
          );
        })}
      </motion.div>
      <PrintValue value={staticText(selectedLabel)} />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </div>
  );
}

export function RadioGroupView(context: LocalComponentContext) {
  const { authorRoot, view, domId, write, error, label, disabled, disabledInvalid, validation, options, stored } =
    useOptionControl(context, 'Options', '选项');
  const { content, mode, visible, t } = view;
  const current = typeof stored === 'string' ? stored : '';
  const selectedOption = options.find((option) => option.value === current);
  const selectedLabel = selectedOption ? optionLabel(context, selectedOption) : '';

  if (options.length === 0) {
    return missingOptionsView(context, authorRoot(), 'local-radio-group', 'radio-group', label, t);
  }

  const rootProps = { ...authorRoot(accentStyle(localColor(content))), 'data-rmd-component': 'radio-group' };
  if (mode === 'static') {
    return (
      <div className="md-control local-radio-group local-static-control" {...rootProps} data-disabled={disabled || undefined} role="group" aria-label={label}>
        <span className="md-label local-static-group-label">{label}</span>
        {options.map((option) => {
          const checked = current === option.value;
          return (
            <div className={`local-radio-option${checked ? ' is-selected' : ''}`} key={option.content.id}>
              <span className="local-static-radio" data-checked={checked ? '' : undefined} aria-hidden="true">
                {checked ? <span className="local-static-radio-dot" /> : null}
              </span>
              <span data-local-static-value={checked ? '' : undefined}>{view.renderInline(option.content.children, visible)}</span>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <fieldset className="md-control local-radio-group" {...rootProps} disabled={disabled} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      <legend className="md-label">{label}</legend>
      {options.map((option) => (
        <label className="local-radio-option" key={option.content.id}>
          <input type="radio" name={domId} value={option.value} checked={current === option.value} onChange={() => write(option.value)} />
          <span>{view.renderInline(option.content.children, visible)}</span>
        </label>
      ))}
      <PrintValue value={staticText(selectedLabel)} />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </fieldset>
  );
}

/* -------------------------------------------------------------- checklist */

export function ChecklistView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { content, mode, visible, t } = view;
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Checklist', '清单'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const items = readChecklistItems(content);
  const selected = stringList(currentValue(context));

  if (items.length === 0) {
    return <LocalError message={t('Checklist requires a task list', '清单需要任务列表')} />;
  }

  const stateFor = (checked: boolean) => (checked ? t('Checked', '已勾选') : t('Unchecked', '未勾选'));
  const rootProps = { ...authorRoot(accentStyle(localColor(content))), 'data-rmd-component': 'checklist' };

  if (mode === 'static') {
    return (
      <div className="local-checklist local-static-checklist local-static-control" {...rootProps} data-disabled={disabled || undefined} role="group" aria-label={label}>
        <span className="md-label local-static-group-label">{label}</span>
        {items.map((item) => {
          const checked = selected.includes(item.id);
          return (
            <div className={`local-checklist-item${checked ? ' is-checked' : ''}`} key={item.id}>
              <StaticCheckboxMark checked={checked} />
              <span className="local-static-sr">{stateFor(checked)}</span>
              <span className={`local-checklist-text${checked ? ' is-checked' : ''}`}>{view.renderInline(item.content.children, visible)}</span>
            </div>
          );
        })}
      </div>
    );
  }

  const toggle = (id: string, checked: boolean) => {
    const chosen = new Set(selected);
    if (checked) chosen.add(id); else chosen.delete(id);
    write(items.filter((item) => chosen.has(item.id)).map((item) => item.id));
  };

  return (
    <fieldset className="local-checklist" {...rootProps} disabled={disabled} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      <legend className="md-label">{label}</legend>
      {items.map((item) => {
        const checked = selected.includes(item.id);
        const itemId = `${domId}-${item.id}`;
        return (
          <div className="local-checklist-item" key={item.id}>
            <input id={itemId} type="checkbox" checked={checked} onChange={(event) => toggle(item.id, event.target.checked)} />
            <label className={`local-checklist-text${checked ? ' is-checked' : ''}`} htmlFor={itemId}>
              {view.renderInline(item.content.children, visible)}
            </label>
          </div>
        );
      })}
      <PrintValue
        block
        value={
          <ul className="local-static-list">
            {items.map((item) => {
              const checked = selected.includes(item.id);
              return (
                <li key={item.id} className="local-static-list-item">
                  <span className="local-static-state">{stateFor(checked)}</span>
                  <span className={`local-static-item${checked ? ' is-checked' : ''}`}>{inlinePlainText(context, item.content.children)}</span>
                </li>
              );
            })}
          </ul>
        }
      />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </fieldset>
  );
}

/* ------------------------------------------------------- counter & timer */

export function CounterView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, runtime, mode, t } = useComponentView(context);
  const { write, error } = useWriter(context);
  const label = textAttr(context, 'label', t('Counter', '计数'));
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const validation = useValidationField(context);
  const min = numberAttr(context, 'min', 0);
  const max = rawAttr(content, 'max') !== undefined ? numberAttr(context, 'max', 0) : undefined;
  const step = numberAttr(context, 'step', 1);
  const stored = currentValue(context);
  const value = typeof stored === 'number' && Number.isFinite(stored) ? stored : min;
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const tolerance = 1e-9 * Math.max(1, Math.abs(value));
  const canDecrease = value - safeStep >= min - tolerance;
  const canIncrease = max === undefined || value + safeStep <= max + tolerance;
  const rootProps = {
    ...authorRoot(),
    className: mode === 'static' ? 'local-counter local-static-control' : 'local-counter',
    role: 'group', 'aria-label': label, 'data-rmd-component': 'counter',
  };

  if (mode === 'static') {
    const stepBadge = (symbol: string, enabled: boolean) => (
      <span className="md-button md-button-secondary local-counter-button local-static-counter-btn" data-disabled={disabled || !enabled ? '' : undefined} aria-hidden="true">
        {symbol}
      </span>
    );
    return (
      <div {...rootProps} data-disabled={disabled || undefined}>
        <span className="md-label">{label}</span>
        <div className="local-counter-row">
          {stepBadge('−', canDecrease)}
          <span className="local-counter-value" data-local-static-value="">{value}</span>
          {stepBadge('+', canIncrease)}
        </div>
      </div>
    );
  }

  const change = (direction: 1 | -1) => {
    if (!context.dispatchAuthorAction?.(direction === 1 ? 'increment' : 'decrement')) {
      write(Number((value + direction * safeStep).toFixed(12)));
    }
  };
  const reset = () => {
    if (!context.dispatchAuthorAction?.('reset')) runtime.reset(content);
  };

  return (
    <div {...rootProps} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      <span className="md-label">{label}</span>
      <div className="local-counter-row">
        <button type="button" className="md-button md-button-secondary local-counter-button" aria-label={`${label} ${t('decrease', '减少')}`} disabled={disabled || !canDecrease} onClick={() => change(-1)}>−</button>
        <span className="local-counter-value" aria-live="polite"><span key={value} className="local-counter-value-pop">{value}</span></span>
        <button type="button" className="md-button md-button-secondary local-counter-button" aria-label={`${label} ${t('increase', '增加')}`} disabled={disabled || !canIncrease} onClick={() => change(1)}>+</button>
        <button type="button" className="md-button md-button-quiet local-counter-reset" disabled={disabled} onClick={reset}>{t('Reset', '恢复初值')}</button>
      </div>
      <PrintValue value={String(value)} />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </div>
  );
}

export function TimerView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, runtime, mode, visible, locale, t } = useComponentView(context);
  const label = textAttr(context, 'label', t('Timer', '计时器'));
  const validation = useValidationField(context);
  const durationRaw = numberAttr(context, 'duration', 60);
  const duration = Math.floor(durationRaw);
  const stored = currentValue(context);
  const remaining = typeof stored === 'number' && Number.isFinite(stored) ? Math.max(0, Math.ceil(stored)) : duration;

  const [running, setRunning] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deadline = useRef(0);
  const valueRef = useRef(remaining);
  valueRef.current = remaining;

  const commit = useCallback((seconds: number) => {
    const diagnostics = runtime.set(content, seconds);
    if (diagnostics.length) setError(diagnostics.map((item) => formatLocalDiagnostic(item, locale)).join('; '));
  }, [content, locale, runtime]);

  const stopAtDeadline = useCallback(() => {
    const next = remainingFrom(deadline.current);
    valueRef.current = next;
    commit(next);
    setRunning(false);
  }, [commit]);

  const clearFlags = () => {
    setRunning(false);
    setCompleted(false);
    setError(null);
  };

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      const next = remainingFrom(deadline.current);
      if (next !== valueRef.current) { valueRef.current = next; commit(next); }
      if (next <= 0) { setRunning(false); setCompleted(true); }
    }, 200);
    return () => window.clearInterval(id);
  }, [running, commit]);

  useEffect(() => {
    if (!visible && running) stopAtDeadline();
  }, [visible, running, stopAtDeadline]);

  useResetToken(context, clearFlags);

  if (!Number.isFinite(durationRaw) || duration <= 0) {
    return <LocalError message={t('Timer duration must be a positive number of seconds', '计时时长必须是大于 0 的秒数')} />;
  }

  const formatted = formatSeconds(remaining, t);
  const rootProps = {
    ...authorRoot(),
    className: mode === 'static' ? 'local-timer local-static-control' : 'local-timer',
    role: 'group', 'aria-label': label, 'data-rmd-component': 'timer',
  };

  if (mode === 'static') {
    return (
      <div {...rootProps}>
        <div className="local-timer-head">
          <span className="md-label">{label}</span>
          <span className="local-timer-value" data-local-static-value="">{formatted}</span>
        </div>
      </div>
    );
  }

  const start = () => {
    if (running) return;
    const base = remaining > 0 ? remaining : duration;
    if (remaining <= 0) { valueRef.current = duration; commit(duration); }
    deadline.current = performance.now() + base * 1000;
    setCompleted(false);
    setError(null);
    setRunning(true);
  };

  return (
    <div {...rootProps} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      <div className="local-timer-head">
        <span className="md-label">{label}</span>
        <span className="local-timer-value" role="timer" aria-label={t(`${remaining} seconds remaining`, `剩余 ${remaining} 秒`)}>{formatted}</span>
      </div>
      <div className="local-timer-controls">
        <button type="button" className="md-button md-button-primary" onClick={start} disabled={running}>{t('Start', '开始')}</button>
        <button type="button" className="md-button md-button-secondary" onClick={() => running && stopAtDeadline()} disabled={!running}>{t('Pause', '暂停')}</button>
        <button type="button" className="md-button md-button-quiet" onClick={() => { clearFlags(); valueRef.current = duration; runtime.reset(content); }}>{t('Reset', '重置')}</button>
      </div>
      <span className="local-timer-status" role="status" aria-live="polite">
        {completed ? t('Completed', '计时完成') : running ? t('Running', '计时中') : t('Paused', '已暂停')}
      </span>
      <PrintValue value={formatted} />
      <FieldError message={error} />
    </div>
  );
}

export function ProgressView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const { content, t } = useComponentView(context);
  const label = textAttr(context, 'label', t('Progress', '进度'));
  const max = numberAttr(context, 'max', 100);
  const raw = context.props.value;

  if (!Number.isFinite(max) || max <= 0) {
    return <LocalError message={t('Progress maximum must be positive', '进度上限必须是正数')} />;
  }
  const numeric = typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(numeric)) return <LocalError message={t('Cannot compute', '无法计算')} />;
  if (numeric < 0 || numeric > max) {
    return <LocalError message={t(`Progress value must be between 0 and ${max}`, `进度值需要在 0 到 ${max} 之间`)} />;
  }
  const percent = (numeric / max) * 100;
  const color = localColor(content);

  return (
    <div className="local-progress" data-rmd-component="progress" {...authorRoot(color ? ({ '--local-progress-color': color } as CSSProperties) : undefined)}>
      <div className="local-progress-head">
        <span className="md-label">{label}</span>
        <span className="local-progress-value">{Math.round(percent)}%</span>
      </div>
      <div className="local-progress-track" role="progressbar" aria-label={label || t('Progress', '进度')} aria-valuemin={0} aria-valuemax={max} aria-valuenow={numeric}>
        <div className="local-progress-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- controls */

export function MultiSelectView(context: LocalComponentContext) {
  const { authorRoot, view, domId, write, error, setError, label, disabled, disabledInvalid, validation, options, stored } =
    useOptionControl(context, 'Multi select', '多选');
  const { content, mode, visible, t } = view;
  const selected = stringList(stored);
  const chosen = new Set(selected);
  const selectedLabels = options
    .filter((option) => chosen.has(option.value))
    .map((option) => optionLabel(context, option) || option.value);
  const maxRaw = numberAttr(context, 'max-selected', options.length);
  const max = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : options.length;
  const [query, setQuery] = useState('');
  useResetToken(context, () => { setQuery(''); setError(null); });

  if (options.length === 0) {
    return missingOptionsView(context, authorRoot(), 'local-multi-select', 'multi-select', label, t);
  }

  const rootProps = authorRoot(accentStyle(localColor(content)));
  const countText = t(`${selected.length} of ${max} selected`, `已选 ${selected.length}/${max}`);
  const summaryText = staticText(selectedLabels.join(', '));

  if (mode === 'static') {
    return (
      <div className="local-multi-select local-static-control" {...rootProps} role="group" aria-label={label} data-rmd-component="multi-select" data-disabled={disabled || undefined}>
        <span className="md-label local-static-group-label">{label}</span>
        <div className="local-multi-list" role="group" aria-label={label}>
          {options.map((option) => {
            const checked = chosen.has(option.value);
            return (
              <div key={option.content.id} className={`local-multi-option${checked ? ' is-selected' : ''}`}>
                <StaticCheckboxMark checked={checked} />
                <span>{view.renderInline(option.content.children, visible)}</span>
              </div>
            );
          })}
        </div>
        <span className="local-multi-count">{countText}</span>
        <span className="local-static-sr" data-local-static-value="">{summaryText}</span>
      </div>
    );
  }

  const atMax = selected.length >= max;
  const needle = query.trim().toLocaleLowerCase();
  const matches = needle
    ? options.filter((option) => `${inlinePlainText(context, option.content.children)} ${option.value}`.toLocaleLowerCase().includes(needle))
    : options;

  const toggle = (value: string, checked: boolean) => {
    const next = new Set(chosen);
    if (checked) {
      if (!next.has(value) && next.size >= max) return;
      next.add(value);
    } else next.delete(value);
    write(options.filter((option) => next.has(option.value)).map((option) => option.value));
  };

  return (
    <fieldset className="local-multi-select" {...rootProps} data-rmd-component="multi-select" disabled={disabled} aria-invalid={validation.invalid || undefined} aria-describedby={validation.describedBy}>
      <legend className="md-label">{label}</legend>
      <div className="local-multi-toolbar">
        <input
          id={`${domId}-multi-search`}
          type="search"
          className="md-text-input local-multi-search"
          value={query}
          placeholder={t('Search options', '搜索选项')}
          aria-label={t(`Search ${label}`, `搜索${label}`)}
          onChange={(event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value)}
        />
        <button type="button" className="md-button md-button-quiet local-multi-clear" onClick={() => { setQuery(''); if (selected.length > 0) write([]); }}>
          {t('Clear', '清除')}
        </button>
      </div>
      <div className="local-multi-list" role="group" aria-label={label}>
        {matches.length === 0 ? (
          <span className="local-multi-empty">{t('No matching options', '没有匹配选项')}</span>
        ) : matches.map((option) => {
          const checked = chosen.has(option.value);
          return (
            <label key={option.content.id} className={`local-multi-option${checked ? ' is-selected' : ''}`}>
              <input type="checkbox" checked={checked} disabled={!checked && atMax} onChange={(event) => toggle(option.value, event.target.checked)} />
              <span>{view.renderInline(option.content.children, visible)}</span>
            </label>
          );
        })}
      </div>
      <span className="local-multi-count" role="status" aria-live="polite">{countText}</span>
      <PrintValue value={summaryText} />
      <FieldError message={disabledError(t, disabledInvalid, error)} />
    </fieldset>
  );
}

/* ------------------------------------------------------------------- quiz */

type QuizResult = 'correct' | 'incorrect' | 'incomplete';

export function QuizView(context: LocalComponentContext) {
  const authorRoot = useAuthorComponentRoot(context);
  const view = useComponentView(context);
  const domId = useId();
  const { content, mode, visible, t } = view;
  const label = textAttr(context, 'label', t('Quiz', '测验'));
  const type = rawAttr(content, 'type') === 'number' ? 'number' : 'choice';
  const answer = (rawAttr(content, 'answer') ?? '').trim();
  const toleranceRaw = numberAttr(context, 'tolerance', 0);
  const tolerance = Number.isFinite(toleranceRaw) && toleranceRaw >= 0 ? toleranceRaw : 0;
  const { disabled, invalid: disabledInvalid } = useDisabled(context);
  const options = context.children.options();
  const explanation = textAttr(context, 'explanation', '');
  const [draft, setDraft] = useState('');
  const [result, setResult] = useState<QuizResult | null>(null);
  const reset = () => { setDraft(''); setResult(null); };
  useResetToken(context, reset);

  const numericAnswer = type === 'number' ? Number(answer) : Number.NaN;
  if (type === 'number' && !Number.isFinite(numericAnswer)) {
    return <LocalError message={t('Quiz answer must be a number', '测验答案必须是数字')} />;
  }
  if (type === 'choice' && options.length === 0) {
    return <LocalError message={t('Missing options', '缺少选项')} />;
  }

  const rootProps = {
    ...authorRoot(),
    className: mode === 'static' ? 'local-quiz local-static-quiz local-static-control' : 'local-quiz',
    role: 'group', 'aria-label': label, 'data-rmd-component': 'quiz',
  };
  if (mode === 'static') {
    return (
      <div {...rootProps} data-disabled={disabled || undefined}>
        <span className="md-label local-static-group-label">{label}</span>
        {type === 'choice' ? (
          <div className="local-quiz-options">
            {options.map((option) => (
              <div key={option.content.id} className="local-radio-option">
                <span className="local-static-radio" aria-hidden="true" />
                <span>{view.renderInline(option.content.children, visible)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="local-quiz-number">
            <div className="md-text-input local-quiz-input local-static-input" data-empty="">{t('Numeric answer', '数字作答')}</div>
          </div>
        )}
      </div>
    );
  }

  const check = () => {
    if (type === 'choice') {
      setResult(draft === '' ? 'incomplete' : draft === answer ? 'correct' : 'incorrect');
      return;
    }
    const trimmed = draft.trim();
    const entered = trimmed === '' ? Number.NaN : Number(trimmed);
    setResult(!Number.isFinite(entered) ? 'incomplete' : Math.abs(entered - numericAnswer) <= tolerance ? 'correct' : 'incorrect');
  };

  const feedback = result === null ? null
    : result === 'correct' ? t('Correct', '回答正确')
    : result === 'incorrect' ? t('Not quite', '回答不正确')
    : type === 'number' ? t('Enter a number first', '请先输入数字') : t('Choose an answer first', '请先选择答案');
  const feedbackPrefix = result === 'correct' ? '✓ ' : result === 'incorrect' ? '✗ ' : '';
  const feedbackClass = result === 'correct' ? ' is-correct' : result === 'incorrect' ? ' is-incorrect' : '';
  const quizId = `${domId}-quiz`;
  const updateDraft = (value: string) => { setDraft(value); setResult(null); };

  return (
    <div {...rootProps}>
      {type === 'choice' ? (
        <fieldset className="local-quiz-options" disabled={disabled}>
          <legend className="md-label">{label}</legend>
          {options.map((option) => (
            <label className="local-radio-option" key={option.content.id}>
              <input type="radio" name={quizId} value={option.value} checked={draft === option.value} onChange={() => updateDraft(option.value)} />
              <span>{view.renderInline(option.content.children, visible)}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <div className="local-quiz-number">
          <label className="md-label" htmlFor={quizId}>{label}</label>
          <input id={quizId} className="md-text-input local-quiz-input" type="text" inputMode="decimal" value={draft} disabled={disabled} aria-label={label} onChange={(event: ChangeEvent<HTMLInputElement>) => updateDraft(event.target.value)} />
        </div>
      )}
      <div className="local-quiz-actions">
        <button type="button" className="md-button md-button-primary local-quiz-check" disabled={disabled} onClick={check}>{t('Check answer', '检查答案')}</button>
        <button type="button" className="md-button md-button-secondary local-quiz-again" disabled={disabled} onClick={reset}>{t('Try again', '再试一次')}</button>
      </div>
      <span className={`local-quiz-feedback${feedbackClass}`} role="status" aria-live="polite">
        {feedback ? `${feedbackPrefix}${feedback}` : ''}
      </span>
      {result !== null && explanation ? <div className="local-quiz-explanation">{explanation}</div> : null}
      <PrintValue
        block
        value={type === 'choice'
          ? `${feedback ? `${feedback} · ` : ''}${options.map((option) => option.label || option.value).join(' · ')}`
          : feedback || t('No answer yet', '尚未作答')}
      />
      <FieldError message={disabledError(t, disabledInvalid, null)} />
    </div>
  );
}
