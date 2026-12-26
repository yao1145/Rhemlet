/**
 * Injected clock and scheduler. Browser globals are supplied only by the
 * default port adapter; page visibility pausing is handled here.
 */

export type LocalSchedulerBackground = 'pause' | 'wall-clock';

export interface LocalSchedulerPorts {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  requestAnimationFrame?(run: (time: number) => void): unknown;
  cancelAnimationFrame?(handle: unknown): void;
  isHidden?(): boolean;
  subscribeVisibility?(listener: (hidden: boolean) => void): () => void;
}

export interface LocalSchedulerOptions {
  readonly ports?: Partial<LocalSchedulerPorts>;
  /** Defaults to 64 subscriptions per runtime. */
  readonly maxSubscriptions?: number;
  /** Clamp `every` intervals to avoid hot loops. Defaults to 16 ms. */
  readonly minIntervalMs?: number;
  readonly onError?: (error: unknown) => void;
}

export interface LocalTickerOptions {
  readonly background?: LocalSchedulerBackground;
}

export interface LocalClock {
  now(): number;
  activeNow(): number;
  readonly suspended: boolean;
}

export interface LocalScheduler extends LocalClock {
  readonly size: number;
  every(intervalMs: number, run: () => void, options?: LocalTickerOptions): () => void;
  after(delayMs: number, run: () => void, options?: LocalTickerOptions): () => void;
  frame(run: (deltaMs: number) => void): () => void;
  suspend(): void;
  resume(): void;
  dispose(): void;
}

interface SchedulerJob {
  readonly id: number;
  readonly kind: 'every' | 'after' | 'frame';
  readonly interval: number;
  readonly background: LocalSchedulerBackground;
  readonly run: (() => void) | ((deltaMs: number) => void);
  timer: unknown;
  frame: unknown;
  deadline: number;
  remaining: number;
  lastFrameAt: number;
  removed: boolean;
}

const DEFAULT_MAX_SUBSCRIPTIONS = 64;
const DEFAULT_MIN_INTERVAL_MS = 16;

function resolvePorts(supplied: Partial<LocalSchedulerPorts> = {}): LocalSchedulerPorts {
  const documentRef = typeof document === 'undefined' ? undefined : document;
  const raf = supplied.requestAnimationFrame
    ?? (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : undefined);
  const caf = supplied.cancelAnimationFrame
    ?? (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : undefined);
  return {
    now: supplied.now ?? (() => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())),
    setTimeout: supplied.setTimeout ?? ((run, ms) => globalThis.setTimeout(run, ms)),
    clearTimeout: supplied.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)),
    ...(raf && { requestAnimationFrame: raf }),
    ...(caf && { cancelAnimationFrame: caf }),
    isHidden: supplied.isHidden ?? (() => documentRef !== undefined && documentRef.visibilityState === 'hidden'),
    subscribeVisibility: supplied.subscribeVisibility ?? ((listener) => {
      if (documentRef === undefined) return () => {};
      const onChange = (): void => listener(documentRef.visibilityState === 'hidden');
      documentRef.addEventListener('visibilitychange', onChange);
      return () => documentRef.removeEventListener('visibilitychange', onChange);
    }),
  };
}

export function createLocalScheduler(options?: LocalSchedulerOptions): LocalScheduler {
  const ports = resolvePorts(options?.ports);
  const maxSubscriptions = options?.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS;
  const minIntervalMs = options?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const onError = options?.onError ?? (() => {});
  const jobs = new Map<number, SchedulerJob>();
  let nextId = 1;
  let disposed = false;
  let suspended = false;
  let suspendedAt = 0;
  let suspendedElapsed = 0;
  let lastNow = 0;
  let unsubscribeVisibility: (() => void) | null = null;

  const now = (): number => (lastNow = Math.max(lastNow, ports.now()));
  const activeNow = (): number => {
    const value = now();
    return value - suspendedElapsed - (suspended ? value - suspendedAt : 0);
  };
  const clearJobTimer = (job: SchedulerJob): void => {
    if (job.timer !== null) {
      ports.clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.frame !== null && ports.cancelAnimationFrame) {
      ports.cancelAnimationFrame(job.frame);
      job.frame = null;
    }
  };
  const remove = (job: SchedulerJob): void => {
    job.removed = true;
    clearJobTimer(job);
    jobs.delete(job.id);
  };
  const runSafely = (job: SchedulerJob, delta?: number): void => {
    try {
      if (job.kind === 'frame') (job.run as (deltaMs: number) => void)(delta ?? 0);
      else (job.run as () => void)();
    } catch (error) {
      try { onError(error); } catch { /* An error reporter must not break other jobs. */ }
    }
  };
  const fireJob = (job: SchedulerJob): void => {
    runSafely(job);
    if (job.kind !== 'every') return remove(job);
    job.deadline = now() + job.interval;
    arm(job, job.interval);
  };
  const arm = (job: SchedulerJob, delayMs: number): void => {
    if (disposed || suspended || job.removed) return;
    const delay = Math.max(0, delayMs);
    job.deadline = now() + delay;
    job.timer = ports.setTimeout(() => {
      job.timer = null;
      if (!disposed && !suspended && !job.removed) fireJob(job);
    }, delay);
  };
  const startFrame = (job: SchedulerJob): void => {
    if (disposed || suspended || job.removed) return;
    const step = (time: number): void => {
      job.frame = null;
      if (disposed || suspended || job.removed) return;
      const previous = job.lastFrameAt;
      job.lastFrameAt = time;
      runSafely(job, Math.max(0, time - previous));
      startFrame(job);
    };
    if (ports.requestAnimationFrame && ports.cancelAnimationFrame) {
      job.frame = ports.requestAnimationFrame(step);
    } else {
      job.timer = ports.setTimeout(() => {
        job.timer = null;
        step(now());
      }, minIntervalMs);
    }
  };
  const register = (
    kind: SchedulerJob['kind'],
    interval: number,
    background: LocalSchedulerBackground,
    run: SchedulerJob['run'],
  ): (() => void) => {
    if (disposed) throw new Error('The local scheduler has been disposed.');
    if (jobs.size >= maxSubscriptions) {
      throw new RangeError(`Local scheduler subscriptions exceed the limit of ${maxSubscriptions}.`);
    }
    const current = now();
    const job: SchedulerJob = {
      id: nextId++, kind, interval, background, run,
      timer: null, frame: null, deadline: current + interval, remaining: interval, lastFrameAt: current, removed: false,
    };
    jobs.set(job.id, job);
    if (kind === 'frame') startFrame(job);
    else if (!suspended) arm(job, interval);
    return () => remove(job);
  };
  const suspend = (): void => {
    if (disposed || suspended) return;
    suspended = true;
    suspendedAt = now();
    for (const job of jobs.values()) {
      clearJobTimer(job);
      if (job.kind !== 'frame' && job.background === 'pause') {
        job.remaining = Math.max(0, job.deadline - now());
      }
    }
  };
  const resume = (): void => {
    if (disposed || !suspended) return;
    suspended = false;
    suspendedElapsed += Math.max(0, now() - suspendedAt);
    for (const job of [...jobs.values()]) {
      if (job.removed) continue;
      if (job.kind === 'frame') {
        job.lastFrameAt = now();
        startFrame(job);
      } else if (job.background === 'pause') {
        arm(job, job.remaining);
      } else if (now() >= job.deadline) {
        fireJob(job);
      } else {
        arm(job, job.deadline - now());
      }
    }
  };

  if (ports.subscribeVisibility) {
    unsubscribeVisibility = ports.subscribeVisibility((hidden) => (hidden ? suspend() : resume()));
  }
  if (ports.isHidden?.() === true) suspend();

  return Object.freeze<LocalScheduler>({
    now,
    activeNow,
    get suspended(): boolean { return suspended; },
    get size(): number { return jobs.size; },
    every: (intervalMs, run, tickerOptions) =>
      register('every', Number.isFinite(intervalMs) ? Math.max(minIntervalMs, intervalMs) : minIntervalMs, tickerOptions?.background ?? 'pause', run),
    after: (delayMs, run, tickerOptions) =>
      register('after', Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0, tickerOptions?.background ?? 'wall-clock', run),
    frame: (run) => register('frame', minIntervalMs, 'pause', run),
    suspend,
    resume,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const job of jobs.values()) clearJobTimer(job);
      jobs.clear();
      unsubscribeVisibility?.();
      unsubscribeVisibility = null;
    },
  });
}
