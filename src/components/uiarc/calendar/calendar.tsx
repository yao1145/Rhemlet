"use client";

import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { animate, AnimatePresence, motion, useMotionValue, useMotionValueEvent, useReducedMotion, useTransform, type AnimationPlaybackControls, type MotionValue, type Variants } from "motion/react";
import { cx, motionTokens, useStepDirection } from "../lib/motion-tokens";
import { dateKey, useToday } from "../lib/use-today";
import styles from "./calendar.module.css";

export type CalendarDateMatcher = (date: Date) => boolean;
export { useToday } from "../lib/use-today";

export interface CalendarProps {
  value?: Date; onChange?: (date: Date) => void;
  month?: Date; onMonthChange?: (month: Date) => void;
  minDate?: Date; maxDate?: Date; disabledDates?: CalendarDateMatcher;
  locale?: string; className?: string; showToday?: boolean;
  todayLabel?: string; previousMonthLabel?: string; nextMonthLabel?: string;
}

const dateAt = (year: number, month: number, day: number) => {
  const d = new Date(0);
  d.setFullYear(year, month, day);
  d.setHours(0, 0, 0, 0);
  return d;
};
const startOfDay = (d: Date) => dateAt(d.getFullYear(), d.getMonth(), d.getDate());
const monthStart = (d: Date) => dateAt(d.getFullYear(), d.getMonth(), 1);
const dayTime = (d: Date) => startOfDay(d).getTime();
const sameMonth = (a?: Date, b?: Date) => Boolean(a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth());
const sameDay = (a?: Date, b?: Date) => Boolean(sameMonth(a, b) && a!.getDate() === b!.getDate());
const addDays = (d: Date, n: number) => dateAt(d.getFullYear(), d.getMonth(), d.getDate() + n);
const addMonths = (d: Date, n: number) => dateAt(d.getFullYear(), d.getMonth() + n, 1);
const shiftMonths = (d: Date, n: number) =>
  dateAt(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), dateAt(d.getFullYear(), d.getMonth() + n + 1, 0).getDate()));
const isBefore = (a: Date, b?: Date) => Boolean(b && dayTime(a) < dayTime(b));
const isAfter = (a: Date, b?: Date) => Boolean(b && dayTime(a) > dayTime(b));
const makeWeeks = (month: Date) => {
  const start = addDays(month, -month.getDay());
  return Array.from({ length: 6 }, (_, w) => Array.from({ length: 7 }, (_, d) => addDays(start, w * 7 + d)));
};

const noopSubscribe = () => () => {};
const alwaysTrue = () => true, alwaysFalse = () => false;
const { spring, duration, ease } = motionTokens;
const stripSpring = { type: "spring", visualDuration: 0.36, bounce: 0, restDelta: 0.002 } as const;
const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth();
const fromIndex = (i: number) => dateAt(Math.floor(i / 12), ((i % 12) + 12) % 12, 1);

const titleSlide: Variants = {
  enter: (d: number) => ({ opacity: 0, x: d * 12 }),
  center: { opacity: 1, x: 0, transition: { duration: duration.standard, ease: ease.enter } },
  exit: (d: number) => ({ opacity: 0, x: d * -12, transition: { duration: 0.14, ease: ease.standard } }),
};
const titleFade: Variants = { enter: { opacity: 1, x: 0 }, center: { opacity: 1, x: 0, transition: { duration: 0 } }, exit: { opacity: 0, transition: { duration: 0 } } };

function SelectionDisc({ cell, reduced }: { cell: number; reduced: boolean }) {
  const visible = cell >= 0;
  const col = useMotionValue(visible ? cell % 7 : 0), row = useMotionValue(visible ? Math.floor(cell / 7) : 0);
  const opacity = useMotionValue(visible ? 1 : 0), scale = useMotionValue(visible ? 1 : 0.6);
  const transform = useTransform(() =>
    `translate(calc(${col.get()} * (100% + var(--rmd-calendar-gap))), calc(${row.get()} * (100% + var(--rmd-calendar-gap)))) scale(${scale.get()})`);
  const hidden = useRef(!visible);
  useLayoutEffect(() => {
    const controls: AnimationPlaybackControls[] = [];
    if (!visible) {
      hidden.current = true;
      const fade = reduced ? { duration: 0 } : { duration: 0.14, ease: ease.standard };
      controls.push(animate(opacity, 0, fade), animate(scale, 0.6, fade));
    } else {
      const nextCol = cell % 7, nextRow = Math.floor(cell / 7);
      if (hidden.current || reduced) { col.jump(nextCol); row.jump(nextRow); }
      else controls.push(animate(col, nextCol, spring.morph), animate(row, nextRow, spring.morph));
      hidden.current = false;
      controls.push(
        animate(opacity, 1, reduced ? { duration: 0 } : { duration: duration.fast, ease: ease.enter }),
        animate(scale, 1, reduced ? { duration: 0 } : spring.snappy),
      );
    }
    return () => controls.forEach((c) => c.stop());
  }, [cell, visible, reduced, col, row, opacity, scale]);
  return <motion.span className={styles.highlight} data-rmd-part="selection" style={{ transform, opacity }} aria-hidden="true"><span className={styles.highlightFill} /></motion.span>;
}

function MonthPane({ index, position, present, children }: { index: number; position: MotionValue<number>; present: boolean; children: ReactNode }) {
  const x = useTransform(position, (v) => `calc(${(index - v) * 100}% + ${(index - v) * 16}px)`);
  const opacity = useTransform(position, (v) => 1 - Math.min(1, Math.abs(index - v)) * 0.6);
  return <motion.div className={styles.monthBody} style={{ x, opacity }} data-present={present || undefined} aria-hidden={present ? undefined : true} inert={!present}>{children}</motion.div>;
}

export function Calendar({
  value, onChange, month: controlledMonth, onMonthChange, minDate, maxDate, disabledDates,
  locale = "en-US", className, showToday = false, todayLabel = "Today",
  previousMonthLabel = "Previous month", nextMonthLabel = "Next month",
}: CalendarProps) {
  const titleId = useId(), today = useToday();
  const hydrated = useSyncExternalStore(noopSubscribe, alwaysTrue, alwaysFalse);
  const reducedMotion = (useReducedMotion() ?? false) && hydrated;
  const [internalMonth, setInternalMonth] = useState(() => (value ? monthStart(value) : undefined));
  const [focusedDate, setFocusedDate] = useState(value);
  const viewportRef = useRef<HTMLDivElement>(null), focusRequest = useRef<string | null>(null);
  const fallback = value ?? today;
  const month = controlledMonth ? monthStart(controlledMonth) : internalMonth ?? (fallback && monthStart(fallback));
  if (!controlledMonth && !internalMonth && month) setInternalMonth(month);
  const monthTime = month?.getTime(), monthKey = month ? dateKey(month) : "pending";
  const direction = useStepDirection(monthTime, (prev, next) => (prev === undefined || next === undefined ? 0 : next > prev ? 1 : -1), 0);
  const weeks = useMemo(() => (monthTime === undefined ? [] : makeWeeks(new Date(monthTime))), [monthTime]);

  const target = month ? monthIndex(month) : 0;
  const position = useMotionValue(target);
  const [span, setSpan] = useState<[number, number]>([target, target]);
  useMotionValueEvent(position, "change", (v) => {
    const next: [number, number] = [Math.floor(v + 1e-3), Math.ceil(v - 1e-3)];
    setSpan((cur) => (cur[0] === next[0] && cur[1] === next[1] ? cur : next));
  });
  const ready = month !== undefined, placed = useRef(ready);
  useLayoutEffect(() => {
    if (!ready) return;
    const from = position.get();
    if (from === target) return;
    if (!placed.current || reducedMotion) { placed.current = true; position.jump(target); return; }
    if (Math.abs(target - from) > 2) position.jump(target - Math.sign(target - from));
    const controls = animate(position, target, stripSpring);
    return () => controls.stop();
  }, [ready, target, reducedMotion, position]);

  const paneIndexes = Array.from(new Set([span[0], span[1], target])).sort((a, b) => a - b);
  const formatter = useMemo(() => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }), [locale]);
  const weekdayFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: "short" }), [locale]);
  const weekdays = useMemo(() => Array.from({ length: 7 }, (_, i) => weekdayFormatter.format(new Date(2024, 0, 7 + i))), [weekdayFormatter]);
  const monthLabel = month ? formatter.format(month) : "";

  const valueKey = value ? dateKey(value) : "";
  const [last, setLast] = useState({ key: valueKey, date: value });
  const [handoff, setHandoff] = useState({ from: "", to: "", distance: 0 });
  if (last.key !== valueKey) {
    const days = last.date && value ? Math.round((dayTime(value) - dayTime(last.date)) / 864e5) : 0;
    const columns = last.date && value ? value.getDay() - last.date.getDay() : 0;
    setLast({ key: valueKey, date: value });
    setHandoff({ from: last.key, to: valueKey, distance: Math.hypot(columns, (days - columns) / 7) });
  }
  const numberDelay = (key: string): CSSProperties | undefined => {
    if (!handoff.distance || reducedMotion || (key !== handoff.to && key !== handoff.from)) return undefined;
    const delay = key === handoff.to ? Math.min(260, 95 + 85 * Math.log(handoff.distance)) : Math.max(20, 130 / handoff.distance);
    return { "--number-delay": `${Math.round(delay)}ms` } as CSSProperties;
  };

  const isDisabled = (d: Date) => isBefore(d, minDate) || isAfter(d, maxDate) || Boolean(disabledDates?.(d));
  const previousMonth = month && addMonths(month, -1), nextMonth = month && addMonths(month, 1);
  const previousDisabled = Boolean(previousMonth && minDate && previousMonth.getTime() < monthStart(minDate).getTime());
  const nextDisabled = Boolean(nextMonth && maxDate && nextMonth.getTime() > monthStart(maxDate).getTime());
  const todaySelectable = Boolean(today && !isDisabled(today) && onChange);
  const todayIdle = Boolean(today && sameMonth(month, today) && (!todaySelectable || sameDay(value, today)));
  const openDay = (d?: Date) => (d && sameMonth(d, month) && !isDisabled(d) ? dateKey(d) : "");
  const tabbableKey = openDay(focusedDate) || openDay(value) || openDay(today)
    || dateKey(weeks.flat().find((d) => sameMonth(d, month) && !isDisabled(d)) ?? new Date(0));

  const changeMonth = (next: Date) => {
    const normalized = monthStart(next);
    if (!controlledMonth) setInternalMonth(normalized);
    onMonthChange?.(normalized);
  };

  useLayoutEffect(() => {
    const key = focusRequest.current;
    if (!key) return;
    const button = viewportRef.current?.querySelector<HTMLButtonElement>(`[data-present] [data-date="${key}"]`);
    if (button) { focusRequest.current = null; button.focus({ preventScroll: true }); }
  });

  const moveFocus = (from: Date, dest: Date, step: number) => {
    let next = isBefore(dest, minDate) && minDate ? startOfDay(minDate) : isAfter(dest, maxDate) && maxDate ? startOfDay(maxDate) : dest;
    for (let tries = 0; tries < 42 && isDisabled(next); tries += 1) next = addDays(next, step);
    if (isDisabled(next) || sameDay(next, from)) return;
    setFocusedDate(next);
    focusRequest.current = dateKey(next);
    if (!sameMonth(next, month)) changeMonth(next);
  };

  const onDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, date: Date) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!isDisabled(date)) onChange?.(date);
      return;
    }
    const moves: Record<string, [Date, number]> = {
      ArrowLeft: [addDays(date, -1), -1], ArrowRight: [addDays(date, 1), 1],
      ArrowUp: [addDays(date, -7), -1], ArrowDown: [addDays(date, 7), 1],
      Home: [addDays(date, -date.getDay()), 1], End: [addDays(date, 6 - date.getDay()), -1],
      PageUp: [shiftMonths(date, event.shiftKey ? -12 : -1), -1], PageDown: [shiftMonths(date, event.shiftKey ? 12 : 1), 1],
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    moveFocus(date, move[0], move[1]);
  };

  const goToToday = () => {
    if (!today || !month || todayIdle) return;
    setFocusedDate(today);
    if (!sameMonth(today, month)) changeMonth(today);
    if (todaySelectable && !sameDay(value, today)) onChange?.(today);
  };

  const cellOf = (paneMonth: Date) => {
    if (!value) return -1;
    const i = Math.round((dayTime(value) - addDays(paneMonth, -paneMonth.getDay()).getTime()) / 864e5);
    return i >= 0 && i < 42 ? i : -1;
  };

  const renderMonth = (paneMonth: Date, present: boolean) => (
    <>
      <SelectionDisc cell={cellOf(paneMonth)} reduced={reducedMotion} />
      <div className={styles.grid} role="grid" aria-label={formatter.format(paneMonth)} data-rmd-part="grid">
        {makeWeeks(paneMonth).map((week) => (
          <div key={dateKey(week[0]!)} className={styles.week} role="row" data-rmd-part="week">
            {week.map((date) => {
              const key = dateKey(date), selected = sameDay(date, value), isToday = sameDay(date, today);
              return (
                <button
                  key={key} type="button" role="gridcell" data-date={key} data-rmd-part="day"
                  aria-label={date.toLocaleDateString(locale, { dateStyle: "full" })}
                  aria-selected={selected} aria-current={isToday ? "date" : undefined}
                  tabIndex={present && key === tabbableKey ? 0 : -1} disabled={isDisabled(date)}
                  style={present ? numberDelay(key) : undefined}
                  className={cx(styles.day, !sameMonth(date, paneMonth) && styles.outside, selected && styles.selected, isToday && styles.today)}
                  onFocus={() => setFocusedDate(date)} onKeyDown={(e) => onDayKeyDown(e, date)} onClick={() => onChange?.(date)}
                >
                  <span className={styles.dayNumber} data-rmd-part="day-number">{date.getDate()}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );

  return (
    <section className={cx(styles.calendar, className)} aria-labelledby={titleId} data-rmd-component="calendar" data-rmd-part="root">
      <div className={styles.header} data-rmd-part="header">
        <h2 id={titleId} className={styles.heading} data-rmd-part="heading">
          <span className={styles.srOnly}>{monthLabel}</span>
          <span className={styles.title} aria-hidden="true">
            <AnimatePresence initial={false} custom={direction}>
              {month && <motion.span key={monthKey} className={styles.titleRow} custom={direction} variants={reducedMotion || !direction ? titleFade : titleSlide} initial="enter" animate="center" exit="exit">{monthLabel}</motion.span>}
            </AnimatePresence>
          </span>
        </h2>
        <span className={styles.srOnly} aria-live="polite">{direction ? monthLabel : ""}</span>
        <div className={styles.navigation} data-rmd-part="navigation">
          {showToday && <button type="button" className={styles.todayButton} data-rmd-part="today" aria-disabled={todayIdle || undefined} aria-label={today ? `${todayLabel}, ${today.toLocaleDateString(locale, { dateStyle: "full" })}` : todayLabel} onClick={goToToday}>{todayLabel}</button>}
          {([
            ["previous-month", previousMonthLabel, previousDisabled, previousMonth, ChevronLeft],
            ["next-month", nextMonthLabel, nextDisabled, nextMonth, ChevronRight],
          ] as const).map(([part, label, dis, dest, Icon]) => (
            <button key={part} type="button" className={styles.navButton} data-rmd-part={part} aria-label={label} aria-disabled={dis || undefined} onClick={() => { if (!dis && dest) changeMonth(dest); }}>
              <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <div className={styles.weekdays} data-rmd-part="weekdays" aria-hidden="true">{weekdays.map((day, i) => <span key={`${day}-${i}`}>{day.slice(0, 2)}</span>)}</div>
      <div className={styles.monthViewport} data-rmd-part="viewport" ref={viewportRef}>
        {month
          ? paneIndexes.map((index) => <MonthPane key={index} index={index} position={position} present={index === target}>{renderMonth(fromIndex(index), index === target)}</MonthPane>)
          : <div className={styles.monthBody} aria-hidden="true"><div className={styles.grid}>{Array.from({ length: 6 }, (_, w) => <div key={w} className={styles.week}>{Array.from({ length: 7 }, (_, d) => <span key={d} className={styles.placeholderDay} />)}</div>)}</div></div>}
      </div>
    </section>
  );
}

export { addDays, addMonths, sameDay, startOfDay };
