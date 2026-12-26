"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { AnimatePresence, animate, cancelFrame, frame, motion, motionValue, useReducedMotion, type MotionValue } from "motion/react";
import { cx, motionTokens } from "../lib/motion-tokens";
import styles from "./slider.module.css";

export type SliderValue = number | [number, number];
export interface SliderMark { value: number; label?: string; }

export interface SliderProps<T extends SliderValue = number> {
  label: string; value?: T; defaultValue?: T;
  onValueChange?: (value: T) => void; onValueCommit?: (value: T) => void;
  min?: number; max?: number; step?: number; largeStep?: number;
  marks?: (number | SliderMark)[]; minStepsBetweenThumbs?: number;
  format?: (value: number) => string; showValue?: boolean; thumbLabels?: [string, string];
  start?: ReactNode; end?: ReactNode; readout?: ReactNode;
  invalid?: boolean; describedBy?: string; resetSignal?: number;
  name?: string; disabled?: boolean; className?: string;
}

type Drag = { pointer: number; index: number | null; grab: number; x: number; raw: number; samples: { t: number; p: number }[] };
type ThumbMotion = { pos: MotionValue<number>; lag: MotionValue<number>; scale: MotionValue<number> };

const { spring, duration, blur } = motionTokens;
const enterEase = [...motionTokens.ease.enter] as [number, number, number, number];
const exitEase = [...motionTokens.ease.standard] as [number, number, number, number];
const physical = ({ visualDuration, bounce }: { visualDuration: number; bounce: number }) => {
  const root = (2 * Math.PI) / (visualDuration * 1.2);
  return { type: "spring" as const, stiffness: root * root, damping: 2 * (1 - bounce) * root, restDelta: 0.002, restSpeed: 0.02 };
};
const thumbSpring = physical(spring.snappy);
const kickSpring = physical(spring.morph);
const STRETCH = 9, BUMP_PX = 150, SNAP_PX = 12;
const rubber = (d: number, limit = STRETCH) => Math.sign(d) * (1 - 1 / ((Math.abs(d) * 0.55) / limit + 1)) * limit;
const decimalsOf = (v: number) => (String(v).split(".")[1] ?? "").length;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const bubbleIn = { opacity: 0, scale: 0.6, y: 6, filter: `blur(${blur.subtle}px)` };
const bubbleRest = { opacity: 1, scale: 1, y: 0, filter: "blur(0px)", transitionEnd: { filter: "none" } };
const bubbleOut = { opacity: 0, scale: 0.8, y: 4, filter: `blur(${blur.subtle}px)`, transition: { duration: duration.instant, ease: exitEase } };
const bubbleEnter = { ...spring.snappy, opacity: { duration: duration.fast, ease: enterEase }, filter: { duration: duration.fast, ease: enterEase } };
const noMarks: readonly SliderMark[] = [];

function Thumb(p: {
  quiet: boolean; index: number; initial: number; value: number; text: string; low: number; high: number;
  ariaLabel?: string; labelledBy?: string; describedBy?: string; invalid?: boolean;
  active: boolean; lifted: boolean; bubble: boolean; reduced: boolean | null; disabled?: boolean;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void; onFocus: (e: FocusEvent<HTMLDivElement>) => void; onBlur: () => void;
}) {
  const [hasShownBubble, setHasShownBubble] = useState(false);
  if (p.bubble && !hasShownBubble) setHasShownBubble(true);
  return (
    <div className={styles.thumbLayer} data-rhm-part="thumb-layer" style={{ zIndex: p.active ? 2 : 1, "--at": p.initial } as CSSProperties}>
      <div
        role="slider" data-rhm-part="thumb" data-thumb="" data-index={p.index} data-active={p.lifted || undefined} data-quiet={p.quiet || undefined}
        className={styles.thumb} tabIndex={p.disabled ? -1 : 0}
        aria-label={p.ariaLabel} aria-labelledby={p.ariaLabel ? undefined : p.labelledBy}
        aria-valuemin={p.low} aria-valuemax={p.high} aria-valuenow={p.value} aria-valuetext={p.text}
        aria-orientation="horizontal" aria-disabled={p.disabled || undefined} aria-describedby={p.describedBy} aria-invalid={p.invalid || undefined}
        onKeyDown={p.onKeyDown} onFocus={p.onFocus} onBlur={p.onBlur}
      />
      <span className={styles.bubbleAnchor} data-rhm-part="bubble-anchor">
        {hasShownBubble && (
          <AnimatePresence>
            {p.bubble && (
              <motion.span
                key="bubble" className={styles.bubble} data-rhm-part="bubble" aria-hidden="true"
                initial={p.reduced ? { opacity: 0 } : bubbleIn} animate={bubbleRest}
                exit={p.reduced ? { opacity: 0, transition: { duration: duration.instant } } : bubbleOut}
                transition={p.reduced ? { duration: duration.instant } : bubbleEnter}
              >
                <span className={styles.number}>{p.text}</span>
              </motion.span>
            )}
          </AnimatePresence>
        )}
      </span>
    </div>
  );
}

export function Slider<T extends SliderValue = number>({
  label, value, defaultValue, onValueChange, onValueCommit,
  min = 0, max = 100, step: stepProp = 1, largeStep, marks, minStepsBetweenThumbs = 0,
  format, showValue = true, thumbLabels, start, end, readout, invalid, describedBy,
  resetSignal, name, disabled, className,
}: SliderProps<T>) {
  const reduced = useReducedMotion(), labelId = useId();
  const step = stepProp > 0 ? stepProp : 1, span = max - min || 1;
  const isRange = Array.isArray(value ?? defaultValue);
  const toArray = (v: SliderValue | undefined) => v === undefined ? [min, max].slice(0, isRange ? 2 : 1) : Array.isArray(v) ? [v[0], v[1]] : [v];
  const [internal, setInternal] = useState(() => toArray(defaultValue));
  const values = value === undefined ? internal : toArray(value);
  const decimals = Math.max(decimalsOf(step), decimalsOf(min));
  const formatValue = format ?? ((v: number) => v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }));
  const gap = isRange ? minStepsBetweenThumbs * step : 0;
  const pct = (v: number) => ((v - min) / span) * 100;
  const valueAt = (percent: number) => min + (percent / 100) * span;
  const snap = (v: number) => Number((min + Math.round((v - min) / step) * step).toFixed(decimals));
  const lowOf = (i: number, cur: number[]) => (i === 1 ? cur[0]! + gap : min);
  const highOf = (i: number, cur: number[]) => (i === 0 && isRange ? cur[1]! - gap : max);
  const settle = (i: number, v: number, cur: number[]) => clamp(snap(clamp(v, min, max)), lowOf(i, cur), highOf(i, cur));

  const trackRef = useRef<HTMLDivElement>(null), fillRef = useRef<HTMLDivElement>(null), thumbsRef = useRef<HTMLDivElement>(null);
  const latest = useRef(values), initial = useRef([pct(values[0]!), pct(values[1] ?? values[0]!)]), goal = useRef(values.map(pct));
  const drag = useRef<Drag | null>(null), pointerFocus = useRef(false), lingerTimer = useRef<number | undefined>(undefined);
  const animated = useRef<(ThumbMotion | undefined)[]>([]), lifted = useRef<number | null>(null), paint = useRef<(() => void) | null>(null);
  const [dragging, setDragging] = useState<number | null>(null), [keyFocus, setKeyFocus] = useState<number | null>(null);
  const [linger, setLinger] = useState<number | null>(null), [quiet, setQuiet] = useState<number | null>(null);
  const [lastActive, setLastActive] = useState(isRange ? 1 : 0);

  function getThumb(index: number, fallback = initial.current[index]!) {
    const existing = animated.current[index];
    if (existing) return existing;
    const thumb = { pos: motionValue(goal.current[index] ?? fallback), lag: motionValue(0), scale: motionValue(1) };
    animated.current[index] = thumb;
    const render = paint.current ??= () => {
      const count = latest.current.length, layers = thumbsRef.current?.children, positions = initial.current.slice(0, count);
      for (let i = 0; i < count; i++) {
        const item = animated.current[i];
        if (!item) continue;
        positions[i] = item.pos.get() + item.lag.get();
        const layer = layers?.item(i) as HTMLDivElement | undefined, el = layer?.firstElementChild as HTMLDivElement | undefined;
        layer?.style.setProperty("--at", String(positions[i]));
        if (el) { const s = item.scale.get(); el.style.scale = s === 1 ? "" : String(s); }
      }
      fillRef.current?.style.setProperty("--from", String(count === 2 ? clamp(positions[0]!, 0, 100) : 0));
      fillRef.current?.style.setProperty("--to", String(clamp(positions[count - 1]!, 0, 100)));
    };
    const schedule = () => frame.render(render);
    thumb.pos.on("change", schedule);
    thumb.lag.on("change", schedule);
    thumb.scale.on("change", schedule);
    return thumb;
  }

  const moveVal = (mv: MotionValue<number>, to: number, transition: object) => (reduced ? mv.jump(to) : animate(mv, to, transition));
  const settleThumb = (thumb: ThumbMotion, target: number, transition: object = thumbSpring) => {
    const from = thumb.pos.get() + thumb.lag.get();
    thumb.lag.jump(0);
    thumb.pos.jump(from);
    moveVal(thumb.pos, target, transition);
  };
  const clearLinger = () => window.clearTimeout(lingerTimer.current);
  const emit = (next: number[]) => (isRange ? [next[0], next[1]] : next[0]) as T;
  const commit = (index: number, next: number) => {
    const cur = latest.current;
    if (cur[index] === next) return;
    const updated = cur.map((v, i) => (i === index ? next : v));
    latest.current = updated;
    if (value === undefined) setInternal(updated);
    onValueChange?.(emit(updated));
  };

  useLayoutEffect(() => {
    latest.current = values;
    values.forEach((v, i) => {
      const target = pct(v);
      if (drag.current?.index === i || goal.current[i] === target) return;
      goal.current[i] = target;
      settleThumb(getThumb(i, target), target);
    });
    if (dragging !== lifted.current) {
      for (const [idx, to] of [[lifted.current, 1], [dragging, 1.16]] as const) {
        if (idx !== null) moveVal(getThumb(idx).scale, to, spring.snappy);
      }
      lifted.current = dragging;
    }
    paint.current?.();
  });

  useEffect(() => () => {
    clearLinger();
    animated.current.forEach((t) => { t?.pos.stop(); t?.lag.stop(); t?.scale.stop(); });
    if (paint.current) cancelFrame(paint.current);
  }, []);

  const clearTransient = useCallback(() => {
    drag.current = null;
    setDragging(null); setLinger(null); setKeyFocus(null); setQuiet(null);
    window.clearTimeout(lingerTimer.current);
  }, []);
  useEffect(() => { if (disabled) clearTransient(); }, [disabled, clearTransient]);
  useEffect(clearTransient, [resetSignal, clearTransient]);

  const trackWidth = () => trackRef.current?.getBoundingClientRect().width || 1;
  const pointerAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    return rect ? { at: ((clientX - rect.left) / (rect.width || 1)) * 100, width: rect.width || 1 } : null;
  };
  const focusFromPointer = (index: number) => {
    const node = thumbsRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!node || document.activeElement === node) return;
    setQuiet(index);
    pointerFocus.current = true;
    node.focus({ preventScroll: true });
    pointerFocus.current = false;
  };
  const nearest = (at: number, cur: number[]) => {
    if (!isRange) return 0;
    const low = Math.abs(at - pct(cur[0]!)), high = Math.abs(at - pct(cur[1]!));
    return low === high ? (at < pct(cur[0]!) ? 0 : 1) : low < high ? 0 : 1;
  };

  function begin(state: Drag, index: number, at: number, press: boolean) {
    const thumb = getThumb(index), from = thumb.pos.get() + thumb.lag.get();
    state.index = index;
    state.grab = press ? 0 : at - from;
    state.raw = from;
    thumb.lag.jump(0);
    thumb.pos.jump(from);
    setDragging(index);
    setLastActive(index);
    clearLinger();
    setLinger(null);
    focusFromPointer(index);
    if (press) follow(state, at, 0, true);
  }

  function follow(state: Drag, at: number, time: number, press = false) {
    const { index } = state;
    if (index === null) return;
    const thumb = getThumb(index), cur = latest.current, width = trackWidth(), raw = at - state.grab;
    const edge = clamp(raw, pct(lowOf(index, cur)), pct(highOf(index, cur)));
    const placed = reduced ? edge : edge + (rubber(((raw - edge) / 100) * width) / width) * 100;
    if (press && !reduced) {
      const from = thumb.pos.get();
      thumb.pos.jump(placed);
      thumb.lag.jump(from - placed);
      animate(thumb.lag, 0, thumbSpring);
    } else thumb.pos.set(placed);
    state.raw = raw;
    state.samples.push({ t: time, p: placed });
    if (state.samples.length > 6) state.samples.shift();
    commit(index, settle(index, valueAt(raw), cur));
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0 || !event.isPrimary) return;
    const hit = pointerAt(event.clientX);
    if (!hit) return;
    const grabbed = (event.target as HTMLElement).closest<HTMLElement>("[data-thumb]"), cur = latest.current;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* unsupported */ }
    const state: Drag = { pointer: event.pointerId, index: null, grab: 0, x: event.clientX, raw: hit.at, samples: [] };
    drag.current = state;
    if (grabbed && isRange && cur[0] === cur[1]) return focusFromPointer(Number(grabbed.dataset.index));
    begin(state, grabbed ? Number(grabbed.dataset.index) : nearest(hit.at, cur), hit.at, !grabbed);
    state.samples = [{ t: event.timeStamp, p: getThumb(state.index ?? 0).pos.get() }];
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    if (disabled) { drag.current = null; return setDragging(null); }
    const hit = pointerAt(event.clientX);
    if (!hit) return;
    if (state.index === null) {
      const dx = event.clientX - state.x;
      if (Math.abs(dx) < 2) return;
      begin(state, dx < 0 ? 0 : 1, hit.at - (dx / hit.width) * 100, false);
    }
    follow(state, hit.at, event.timeStamp);
  }

  function onPointerEnd(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    drag.current = null;
    if (disabled) return setDragging(null);
    const { index, samples } = state;
    if (index === null) return;
    const thumb = getThumb(index), cur = latest.current, width = trackWidth();
    const first = samples[0], last = samples[samples.length - 1], elapsed = last && first ? (last.t - first.t) / 1000 : 0;
    const velocity = (last && first && elapsed > 0.008 && event.timeStamp - last.t < 60 ? (last.p - first.p) / elapsed : 0) + thumb.lag.getVelocity();
    const stepPct = (step / span) * 100;
    const carry = event.type === "pointerup" && (stepPct / 100) * width >= SNAP_PX ? clamp(velocity * 0.099, -stepPct, stepPct) : 0;
    const next = settle(index, valueAt(state.raw + carry), cur), target = pct(next);
    goal.current[index] = target;
    settleThumb(thumb, target, { ...thumbSpring, velocity });
    commit(index, next);
    setDragging(null);
    if (event.type === "pointerup") {
      clearLinger();
      setLinger(index);
      lingerTimer.current = window.setTimeout(() => setLinger(null), 700);
    }
    onValueCommit?.(emit(latest.current));
  }

  function onKeyDown(index: number, event: KeyboardEvent<HTMLDivElement>) {
    if (disabled) return;
    const cur = latest.current, nowVal = cur[index]!, large = largeStep ?? Math.max(step, snap(min + span / 10) - min);
    const moves: Record<string, number> = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step, PageUp: large, PageDown: -large };
    const wanted = event.key === "Home" ? lowOf(index, cur)
      : event.key === "End" ? highOf(index, cur)
      : event.key in moves ? nowVal + (event.shiftKey && event.key.startsWith("Arrow") ? Math.sign(moves[event.key]!) * large : moves[event.key]!)
      : null;
    if (wanted === null) return;
    event.preventDefault();
    setKeyFocus(index); setQuiet(null); setLastActive(index);
    const next = settle(index, wanted, cur);
    if (next === nowVal) {
      const toward = Math.sign(wanted - nowVal);
      if (toward && !reduced) animate(getThumb(index).pos, goal.current[index]!, { ...kickSpring, velocity: ((toward * BUMP_PX) / trackWidth()) * 100 });
      return;
    }
    commit(index, next);
    onValueCommit?.(emit(latest.current));
  }

  const jumpTo = (target: number) => {
    if (disabled) return;
    const cur = latest.current, index = nearest(pct(target), cur), next = settle(index, target, cur);
    setLastActive(index);
    focusFromPointer(index);
    if (next === cur[index]) return;
    commit(index, next);
    onValueCommit?.(emit(latest.current));
  };

  const markList = marks?.map((m) => (typeof m === "number" ? { value: m } : m)).filter((m) => m.value >= min && m.value <= max);
  const ticks = markList?.filter((m) => m.value > min && m.value < max) ?? noMarks;
  const labelled = markList?.filter((m) => m.label) ?? noMarks;
  const inRange = (m: number) => (isRange ? m >= values[0]! && m <= values[1]! : m <= values[0]!);
  const names = isRange ? (thumbLabels ?? [`${label}, minimum`, `${label}, maximum`]) : undefined;
  const tickNodes = ticks.map((m) => <span key={m.value} className={styles.tick} data-rhm-part="tick" style={{ left: `${pct(m.value)}%` }} />);

  return (
    <div className={cx(styles.root, className)} data-rhm-component="slider" data-rhm-part="root" data-rhm-slider="arc" data-disabled={disabled || undefined} data-dragging={dragging !== null || undefined} data-invalid={invalid || undefined} data-marks={labelled.length > 0 || undefined}>
      <div className={styles.header} data-rhm-part="header">
        <span id={labelId} className={styles.label} data-rhm-part="label">{label}</span>
        {(readout !== undefined || showValue) && (
          <span className={styles.readout} data-rhm-part="readout" aria-hidden="true">
            {readout ?? (<><span className={styles.number}>{formatValue(values[0]!)}</span>{isRange && <><span className={styles.dash}>–</span><span className={styles.number}>{formatValue(values[1]!)}</span></>}</>)}
          </span>
        )}
      </div>
      <div className={styles.body}>
        {start && <div className={styles.start} data-rhm-part="start">{start}</div>}
        <div className={styles.control} data-rhm-part="control" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onLostPointerCapture={onPointerEnd} onMouseDown={(e) => e.preventDefault()}>
          <div ref={trackRef} className={styles.track} data-rhm-part="track">
            {tickNodes}
            <div ref={fillRef} className={ticks.length ? styles.fillWithTicks : styles.fill} data-rhm-part="fill" style={{ "--from": isRange ? clamp(initial.current[0]!, 0, 100) : 0, "--to": clamp(initial.current[isRange ? 1 : 0]!, 0, 100) } as CSSProperties}>
              {tickNodes}
            </div>
          </div>
          <div ref={thumbsRef} className={styles.thumbs} data-rhm-part="thumbs">
            {values.map((item, i) => (
              <Thumb
                key={i} quiet={quiet === i} index={i} initial={initial.current[i]!} value={item} text={formatValue(item)}
                low={lowOf(i, values)} high={highOf(i, values)} ariaLabel={names?.[i]} labelledBy={labelId} describedBy={describedBy}
                invalid={invalid} active={lastActive === i} lifted={dragging === i} bubble={dragging === i || keyFocus === i || linger === i}
                reduced={reduced} disabled={disabled} onKeyDown={(e) => onKeyDown(i, e)}
                onFocus={(e) => { if (!pointerFocus.current && e.currentTarget.matches(":focus-visible")) setKeyFocus(i); }}
                onBlur={() => { setKeyFocus((c) => (c === i ? null : c)); setQuiet((c) => (c === i ? null : c)); }}
              />
            ))}
          </div>
        </div>
        {end && <div className={styles.end} data-rhm-part="end">{end}</div>}
        {labelled.length > 0 && (
          <div className={styles.marks} data-rhm-part="marks" aria-hidden="true">
            {labelled.map((m) => (
              <span key={m.value} className={styles.markLabel} data-rhm-part="mark" data-on={inRange(m.value) || undefined} data-edge={m.value === min ? "start" : m.value === max ? "end" : undefined} style={{ left: `${pct(m.value)}%` }} onClick={() => jumpTo(m.value)}>{m.label}</span>
            ))}
          </div>
        )}
      </div>
      {name && values.map((item, i) => <input key={i} type="hidden" name={name} value={item} disabled={disabled} />)}
    </div>
  );
}

export default Slider;
