"use client";

import { forwardRef, useEffect, useId, useRef, useState, type ComponentPropsWithoutRef } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { cx, makeValueRoll, motionTokens, useStepDirection, valueFade } from "../lib/motion-tokens";
import styles from "./select.module.css";

export interface SelectProps extends Omit<ComponentPropsWithoutRef<typeof SelectPrimitive.Root>, "children"> {
  label: string; description?: string; placeholder?: string; id?: string; className?: string;
  options: { value: string; label: string; disabled?: boolean }[];
  invalid?: boolean; describedBy?: string; portalContainer?: HTMLElement | null; deferMenu?: boolean;
}

const valueRoll = makeValueRoll(motionTokens.duration.fast);

export const Select = forwardRef<HTMLButtonElement, SelectProps>(function Select(
  {
    label, description, placeholder = "Select an option", options, id, className, disabled, invalid,
    describedBy, portalContainer, deferMenu, onValueChange, open: controlledOpen, defaultOpen, onOpenChange, ...rootProps
  },
  ref,
) {
  const generatedId = useId(), controlId = id ?? generatedId;
  const hintId = description ? `${controlId}-description` : undefined;
  const described = cx(hintId, describedBy) || undefined;
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const [initialField, setInitialField] = useState<HTMLDivElement | null>(null);
  const reduceMotion = useReducedMotion();
  const [uncontrolledValue, setUncontrolledValue] = useState(rootProps.defaultValue ?? "");
  const currentValue = rootProps.value ?? uncontrolledValue;
  const [open, setOpen] = useState(defaultOpen ?? false);
  const isOpen = !disabled && (controlledOpen ?? open);
  const [prepareMenu, setPrepareMenu] = useState(false);
  const mountMenu = !deferMenu || prepareMenu || isOpen;
  const field = deferMenu ? fieldRef.current : initialField;
  const container = portalContainer ?? field?.closest<HTMLElement>(".local-select") ?? field?.closest<HTMLElement>("[data-rmd-theme]") ?? undefined;
  const changeOpen = (next: boolean) => { if (next && deferMenu) setPrepareMenu(true); setOpen(next); onOpenChange?.(next); };
  const previousValue = useRef(currentValue);
  useEffect(() => {
    if (disabled || previousValue.current !== currentValue) setOpen(false);
    previousValue.current = currentValue;
  }, [currentValue, disabled]);
  const index = options.findIndex((o) => o.value === currentValue);
  const shown = currentValue ? options[index]?.label ?? "" : placeholder;
  const direction = useStepDirection(index, (prev, next) => (next > prev ? 1 : -1));

  return (
    <div className={styles.field} ref={deferMenu ? fieldRef : setInitialField} data-rmd-component="select" data-rmd-part="field">
      <label htmlFor={controlId} data-rmd-part="label">{label}</label>
      <SelectPrimitive.Root {...rootProps} disabled={disabled} open={isOpen} onOpenChange={changeOpen} onValueChange={(next) => { setUncontrolledValue(next); onValueChange?.(next); }}>
        <SelectPrimitive.Trigger
          ref={ref} id={controlId} onFocus={deferMenu && !prepareMenu ? () => setPrepareMenu(true) : undefined}
          aria-describedby={described} aria-invalid={invalid || undefined}
          data-rmd-part="trigger" className={cx(styles.trigger, className)}
        >
          <span className={styles.srOnly}><SelectPrimitive.Value placeholder={placeholder}>{currentValue ? shown : undefined}</SelectPrimitive.Value></span>
          <span className={styles.valueText} data-rmd-part="value" aria-hidden="true">
            <AnimatePresence initial={false} custom={direction}>
              <motion.span key={currentValue ? `value-${currentValue}` : "placeholder"} data-placeholder={currentValue ? undefined : ""} custom={direction} variants={reduceMotion ? valueFade : valueRoll} initial="enter" animate="center" exit="exit">{shown}</motion.span>
            </AnimatePresence>
          </span>
          <SelectPrimitive.Icon className={styles.chevron} data-rmd-part="chevron"><ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" /></SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        {mountMenu ? (
          <SelectPrimitive.Portal container={container}>
            <SelectPrimitive.Content className={styles.content} data-rmd-part="menu" position="popper" sideOffset={4} collisionPadding={12}>
              <SelectPrimitive.ScrollUpButton className={styles.scrollButton} data-rmd-part="scroll-up"><ChevronUp size={16} strokeWidth={1.75} aria-hidden="true" /></SelectPrimitive.ScrollUpButton>
              <SelectPrimitive.Viewport className={styles.viewport} data-rmd-part="viewport">
                {options.map((option) => (
                  <SelectPrimitive.Item key={option.value} value={option.value} disabled={option.disabled} className={styles.item} data-rmd-part="item">
                    <SelectPrimitive.ItemText><span className={styles.itemLabel}>{option.label}</span></SelectPrimitive.ItemText>
                    <SelectPrimitive.ItemIndicator className={styles.indicator} data-rmd-part="indicator"><Check size={16} strokeWidth={1.75} aria-hidden="true" /></SelectPrimitive.ItemIndicator>
                  </SelectPrimitive.Item>
                ))}
              </SelectPrimitive.Viewport>
              <SelectPrimitive.ScrollDownButton className={styles.scrollButton} data-rmd-part="scroll-down"><ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" /></SelectPrimitive.ScrollDownButton>
            </SelectPrimitive.Content>
          </SelectPrimitive.Portal>
        ) : null}
      </SelectPrimitive.Root>
      {description && <span id={hintId} className={styles.hint} data-rmd-part="hint">{description}</span>}
    </div>
  );
});
