import { useEffect, useRef } from 'react';
import type { LocalComponentContext } from '../component-api';
import type { LocalScheduler, LocalSchedulerBackground } from '../../runtime-services/scheduler';

export interface UseTickerOptions {
  /** `pause` stops while hidden; `wall-clock` settles on resume. */
  readonly background?: LocalSchedulerBackground;
  readonly enabled?: boolean;
  readonly restartOnReset?: boolean;
}

function reportSchedulerError(context: LocalComponentContext, error: unknown): void {
  try {
    context.report([{
      code: 'local.runtime.scheduler',
      message: error instanceof Error ? error.message : String(error),
      severity: 'error',
      range: { ...context.content.range },
      line: 1, column: 1,
    }]);
  } catch { /* Error reporting must not break other document content. */ }
}

function useScheduled<T extends (...args: never[]) => void>(
  context: LocalComponentContext,
  run: T,
  subscribe: (scheduler: LocalScheduler, invoke: T) => () => void,
  options: Pick<UseTickerOptions, 'enabled' | 'restartOnReset'> | undefined,
  extraDeps: readonly unknown[],
): void {
  const runRef = useRef(run);
  runRef.current = run;
  const contextRef = useRef(context);
  contextRef.current = context;
  const scheduler = context.services.scheduler;
  const enabled = context.mode !== 'static' && context.visible && !context.disabled && (options?.enabled ?? true);
  const resetToken = options?.restartOnReset === true ? context.resetToken : 0;

  useEffect(() => {
    if (!enabled) return;
    let cancel: (() => void) | undefined;
    try {
      const invoke = ((...args: Parameters<T>) => {
        try { runRef.current(...args); } catch (error) { reportSchedulerError(contextRef.current, error); }
      }) as T;
      cancel = subscribe(scheduler, invoke);
    } catch (error) {
      reportSchedulerError(contextRef.current, error);
    }
    return () => { cancel?.(); };
  }, [scheduler, enabled, resetToken, ...extraDeps]);
}

/** Run a callback on a managed interval, pausing in static mode, when hidden, or when disabled. */
export function useTicker(
  context: LocalComponentContext, intervalMs: number, run: () => void, options?: UseTickerOptions,
): void {
  const background = options?.background ?? 'pause';
  useScheduled(
    context, run,
    (scheduler, invoke) => scheduler.every(intervalMs, invoke, { background }),
    options, [intervalMs, background],
  );
}

/** Run a callback on every animation frame with a measured delta. */
export function useFrame(
  context: LocalComponentContext, run: (deltaMs: number) => void,
  options?: Pick<UseTickerOptions, 'enabled' | 'restartOnReset'>,
): void {
  useScheduled(context, run, (scheduler, invoke) => scheduler.frame(invoke), options, []);
}
