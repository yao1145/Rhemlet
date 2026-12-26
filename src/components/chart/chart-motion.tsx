import { useCallback, useEffect, useRef } from 'react';
import type * as React from 'react';
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';

/* Short geometry transitions only. Opacity and selection styling stay with the
   view so that a data update never replays an entrance. */
const GEOMETRY_TRANSITION = { duration: 0.2, ease: 'easeOut' } as const;
const TAU = Math.PI * 2;
const FULL_CIRCLE_EPSILON = 1e-4;
const EMPTY_SECTOR_EPSILON = 1e-7;
const PATH_TOKEN = /[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g;
const PATH_COMMAND = /^[a-zA-Z]$/;

function useAnimatedNumber(target: number | null, reduced: boolean | null) {
  const value = useMotionValue(target ?? 0);
  useEffect(() => {
    if (target === null) return;
    if (reduced || value.get() === target) {
      value.set(target);
      return;
    }
    const controls = animate(value, target, GEOMETRY_TRANSITION);
    return () => controls.stop();
  }, [target, reduced, value]);
  return value;
}

function useAnimatedProp<T extends string | number | undefined>(prop: T, reduced: boolean | null) {
  const animated = useAnimatedNumber(typeof prop === 'number' ? prop : null, reduced);
  return typeof prop === 'number' ? animated : prop;
}

function useMotionElement<E extends Element>(
  external: React.Ref<E> | undefined,
  handler: React.AnimationEventHandler<E> | undefined,
) {
  const local = useRef<E | null>(null);
  const setRef = useCallback(
    (node: E | null) => {
      local.current = node;
      if (typeof external === 'function') return external(node);
      if (external) external.current = node;
    },
    [external],
  );
  // Motion reserves onAnimationStart; attach the DOM event directly.
  useEffect(() => {
    const node = local.current;
    if (!node || !handler) return;
    const listener = (event: Event) => handler(event as unknown as React.AnimationEvent<E>);
    node.addEventListener('animationstart', listener);
    return () => node.removeEventListener('animationstart', listener);
  }, [handler]);
  return setRef;
}

/* Signature changes when commands or coordinate counts change, forcing a snap
   instead of interpolating across a gap. */
function pathTopology(d: string): string {
  let topology = '';
  let count = -1;
  for (const token of d.match(PATH_TOKEN) ?? []) {
    if (PATH_COMMAND.test(token)) {
      topology += `${count >= 0 ? `:${count}` : ''}|${token}`;
      count = 0;
    } else if (count >= 0) {
      count += 1;
    }
  }
  return count >= 0 ? `${topology}:${count}` : topology;
}

const round = (value: number) => Math.round(value * 1000) / 1000;

function arcPath(
  cx: number,
  cy: number,
  outerRadius: number,
  innerRadius: number,
  startAngle: number,
  endAngle: number,
): string {
  const outer = Math.max(0, outerRadius);
  const sweep = endAngle - startAngle;
  if (!(outer > 0) || !Number.isFinite(sweep) || sweep <= EMPTY_SECTOR_EPSILON) return '';
  const inner = Math.min(Math.max(0, innerRadius), outer);
  const delta = Math.min(sweep, TAU);
  const large = delta > Math.PI ? 1 : 0;
  const pt = (r: number, a: number) => `${round(cx + r * Math.cos(a))} ${round(cy + r * Math.sin(a))}`;
  const o = round(outer);
  const i = round(inner);
  const oStart = pt(outer, startAngle);
  if (delta >= TAU - FULL_CIRCLE_EPSILON) {
    const mid = startAngle + Math.PI;
    const ring = `M ${oStart} A ${o} ${o} 0 0 1 ${pt(outer, mid)} A ${o} ${o} 0 0 1 ${oStart}`;
    if (inner <= 0) return `${ring} Z`;
    const iStart = pt(inner, startAngle);
    return `${ring} L ${iStart} A ${i} ${i} 0 0 0 ${pt(inner, mid)} A ${i} ${i} 0 0 0 ${iStart} Z`;
  }
  const oEnd = pt(outer, startAngle + delta);
  if (inner <= 0) return `M ${round(cx)} ${round(cy)} L ${oStart} A ${o} ${o} 0 ${large} 1 ${oEnd} Z`;
  return `M ${oStart} A ${o} ${o} 0 ${large} 1 ${oEnd} L ${pt(inner, startAngle + delta)} A ${i} ${i} 0 ${large} 0 ${pt(inner, startAngle)} Z`;
}

export function ChartMotionPath(props: React.SVGProps<SVGPathElement>) {
  const { d, ref, onAnimationStart, ...rest } = props;
  const reduced = useReducedMotion();
  const value = useMotionValue(d ?? '');
  const topology = useRef(d ? pathTopology(d) : '');
  const setRef = useMotionElement(ref, onAnimationStart);

  useEffect(() => {
    if (d === undefined) return;
    if (!d) {
      topology.current = '';
      value.set('');
      return;
    }
    const next = pathTopology(d);
    const snap = next !== topology.current;
    topology.current = next;
    if (snap || reduced) {
      value.set(d);
      return;
    }
    if (value.get() === d) return;
    const controls = animate(value, d, GEOMETRY_TRANSITION);
    return () => controls.stop();
  }, [d, reduced, value]);

  return <motion.path {...(rest as unknown as React.ComponentProps<typeof motion.path>)} ref={setRef} d={value} initial={false} />;
}

export function ChartMotionRect(props: React.SVGProps<SVGRectElement>) {
  const { x, y, width, height, ref, onAnimationStart, ...rest } = props;
  const reduced = useReducedMotion();
  const setRef = useMotionElement(ref, onAnimationStart);
  return (
    <motion.rect
      {...(rest as unknown as React.ComponentProps<typeof motion.rect>)}
      ref={setRef}
      x={useAnimatedProp(x, reduced)}
      y={useAnimatedProp(y, reduced)}
      width={useAnimatedProp(width, reduced)}
      height={useAnimatedProp(height, reduced)}
      initial={false}
    />
  );
}

export function ChartMotionCircle(props: React.SVGProps<SVGCircleElement>) {
  const { cx, cy, r, ref, onAnimationStart, ...rest } = props;
  const reduced = useReducedMotion();
  const setRef = useMotionElement(ref, onAnimationStart);
  return (
    <motion.circle
      {...(rest as unknown as React.ComponentProps<typeof motion.circle>)}
      ref={setRef}
      cx={useAnimatedProp(cx, reduced)}
      cy={useAnimatedProp(cy, reduced)}
      r={useAnimatedProp(r, reduced)}
      initial={false}
    />
  );
}

export function ChartMotionArc(
  props: React.SVGProps<SVGPathElement> & {
    cx: number;
    cy: number;
    outerRadius: number;
    innerRadius: number;
    startAngle: number;
    endAngle: number;
  },
) {
  const { cx, cy, outerRadius, innerRadius, startAngle, endAngle, ref, onAnimationStart, ...rest } = props;
  const reduced = useReducedMotion();
  const cxValue = useAnimatedNumber(cx, reduced);
  const cyValue = useAnimatedNumber(cy, reduced);
  const outerValue = useAnimatedNumber(outerRadius, reduced);
  const innerValue = useAnimatedNumber(innerRadius, reduced);
  const startValue = useAnimatedNumber(startAngle, reduced);
  const endValue = useAnimatedNumber(endAngle, reduced);
  const d = useTransform(
    [cxValue, cyValue, outerValue, innerValue, startValue, endValue],
    (vals: number[]) => arcPath(vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]),
  );
  const setRef = useMotionElement(ref, onAnimationStart);
  return <motion.path {...(rest as unknown as React.ComponentProps<typeof motion.path>)} ref={setRef} d={d} initial={false} />;
}
