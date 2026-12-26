"use client";

import { useEffect, useId, useMemo, useRef, useState, type ButtonHTMLAttributes, type FocusEvent, type KeyboardEvent } from "react";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "motion/react";
import { CalendarDays, ChevronDown } from "lucide-react";
import { addMonths, Calendar, type CalendarDateMatcher } from "../calendar/calendar";
import { cx, makeValueRoll, motionTokens, useStepDirection, valueFade } from "../lib/motion-tokens";
import styles from "./date-picker.module.css";

export interface DatePickerProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "onChange"> {
  label: string; value?: Date; onChange?: (date: Date | undefined) => void;
  description?: string; placeholder?: string; minDate?: Date; maxDate?: Date;
  disabledDates?: CalendarDateMatcher; locale?: string; format?: Intl.DateTimeFormatOptions;
  showToday?: boolean; invalid?: boolean; describedBy?: string;
  todayLabel?: string; previousMonthLabel?: string; nextMonthLabel?: string;
  clearLabel?: string; calendarLabel?: string; statusLabel?: (formatted: string | null) => string;
}

const defaultFormat: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
const { spring, duration, ease, blur } = motionTokens;
const instant = { duration: duration.instant };
const valueRoll = makeValueRoll(0.14);
const statusRise: Variants = {
  enter: { opacity: 0, y: "0.3em", filter: `blur(${blur.soft}px)` },
  center: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: duration.standard, ease: ease.enter } },
  exit: { opacity: 0, y: "-0.3em", filter: `blur(${blur.subtle}px)`, transition: { duration: 0.14, ease: ease.standard } },
};

export function DatePicker({
  label, value, onChange, description, placeholder = "Select a date", minDate, maxDate, disabledDates,
  locale = "en-US", format = defaultFormat, showToday, invalid, describedBy, todayLabel,
  previousMonthLabel, nextMonthLabel, clearLabel = "Clear", calendarLabel, statusLabel, id, className, disabled, ...buttonProps
}: DatePickerProps) {
  const controlId = id ?? useId();
  const hintId = description ? `${controlId}-description` : undefined;
  const described = cx(hintId, describedBy) || undefined;
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => addMonths(value ?? new Date(), 0));
  const rootRef = useRef<HTMLDivElement>(null), triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null), closeTimer = useRef<number | undefined>(undefined);
  const reduce = useReducedMotion() ?? false;
  const time = value?.getTime() ?? null;
  const direction = useStepDirection(time, (prev, next) => (next === null || prev === null || next >= prev ? 1 : -1));
  const formatted = useMemo(() => (time === null ? null : new Intl.DateTimeFormat(locale, format).format(time)), [time, locale, format]);
  const shown = formatted ?? placeholder;

  const clearTimer = () => window.clearTimeout(closeTimer.current);
  const dismiss = (refocus = false) => {
    clearTimer();
    if (refocus && popoverRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(false);
  };
  const show = () => { clearTimer(); setMonth(addMonths(value ?? new Date(), 0)); setOpen(true); };
  const selectDate = (date: Date | undefined) => {
    onChange?.(date);
    clearTimer();
    if (reduce || !date) dismiss(true);
    else closeTimer.current = window.setTimeout(() => dismiss(true), 300);
  };

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) dismiss(); };
    document.addEventListener("pointerdown", onPointerDown);
    return () => { document.removeEventListener("pointerdown", onPointerDown); clearTimer(); };
  }, [open]);
  useEffect(() => {
    if (open) popoverRef.current?.querySelector<HTMLButtonElement>('[data-present] [data-date][tabindex="0"]')?.focus({ preventScroll: true });
  }, [open]);

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") && !open) { e.preventDefault(); show(); }
    if (e.key === "Escape") dismiss(true);
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (open && next && !rootRef.current?.contains(next)) dismiss();
  };

  return (
    <div className={cx(styles.field, className)} ref={rootRef} onBlur={onBlur} data-rhm-component="date-picker" data-rhm-part="field">
      <label className={styles.label} htmlFor={controlId} data-rhm-part="label">{label}</label>
      <div className={styles.anchor} data-rhm-part="anchor">
        <button {...buttonProps} ref={triggerRef} id={controlId} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-describedby={described} aria-invalid={invalid || undefined} data-rhm-part="trigger" className={styles.trigger} onClick={() => (open ? dismiss(true) : show())} onKeyDown={onTriggerKeyDown}>
          <CalendarDays size={16} strokeWidth={1.75} aria-hidden="true" />
          <span className={styles.srOnly}>{shown}</span>
          <span className={styles.valueText} data-rhm-part="value" aria-hidden="true">
            <AnimatePresence mode="popLayout" initial={false} custom={1}>
              <motion.span key={value ? time : "placeholder"} className={value ? styles.value : styles.placeholder} custom={value ? direction : -1} variants={reduce ? valueFade : valueRoll} initial="enter" animate="center" exit="exit">{shown}</motion.span>
            </AnimatePresence>
          </span>
          <ChevronDown className={styles.chevron} data-rhm-part="chevron" size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <AnimatePresence>
          {open && (
            <motion.div
              ref={popoverRef} className={styles.popover} data-rhm-part="popover" role="dialog" data-rhm-date-popover=""
              aria-label={calendarLabel ?? `${label} calendar`}
              onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); dismiss(true); } }}
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1, transition: reduce ? instant : { ...spring.snappy, opacity: { duration: duration.fast, ease: ease.enter } } }}
              exit={{ opacity: 0, ...(reduce ? {} : { y: -6, scale: 0.97 }), transition: { duration: 0.14, ease: ease.standard } }}
            >
              <Calendar value={value} onChange={selectDate} month={month} onMonthChange={setMonth} minDate={minDate} maxDate={maxDate} disabledDates={disabledDates} locale={locale} showToday={showToday} todayLabel={todayLabel} previousMonthLabel={previousMonthLabel} nextMonthLabel={nextMonthLabel} />
              <div className={styles.footer} data-rhm-part="footer">
                <button type="button" data-rhm-part="clear" onClick={() => selectDate(undefined)} disabled={!value}>{clearLabel}</button>
                <span className={styles.status} data-rhm-part="status">
                  <AnimatePresence initial={false}>
                    <motion.span key={time ?? "none"} variants={reduce ? valueFade : statusRise} initial="enter" animate="center" exit="exit">
                      {statusLabel ? statusLabel(formatted) : (formatted ? `Selected ${formatted}` : "Choose a day")}
                    </motion.span>
                  </AnimatePresence>
                </span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      {description && <span id={hintId} className={styles.description} data-rhm-part="description">{description}</span>}
    </div>
  );
}
