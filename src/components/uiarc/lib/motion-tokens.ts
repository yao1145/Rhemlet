import { useState } from "react";
import type { Variants } from "motion/react";
import { motionTokens } from "../motion-tokens";

export { motionTokens };
export const cx = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(" ");

const { duration, ease, blur } = motionTokens;
const instant = { duration: duration.instant };

export const valueFade: Variants = {
  enter: { opacity: 0 },
  center: { opacity: 1, y: 0, filter: "blur(0px)", transition: instant },
  exit: { opacity: 0, transition: instant },
};

export const makeValueRoll = (exitDuration: number): Variants => ({
  enter: (d: number) => ({ opacity: 0, y: `${d * 0.35}em`, filter: `blur(${blur.soft}px)` }),
  center: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: duration.standard, ease: [...ease.enter] } },
  exit: (d: number) => ({ opacity: 0, y: `${d * -0.3}em`, filter: `blur(${blur.subtle}px)`, transition: { duration: exitDuration, ease: [...ease.standard] } }),
});

export function useStepDirection<T>(value: T, step: (prev: T, next: T) => number, initial = 1): number {
  const [state, setState] = useState<[T, number]>([value, initial]);
  if (state[0] !== value) {
    const dir = step(state[0], value);
    setState([value, dir]);
    return dir;
  }
  return state[1];
}
