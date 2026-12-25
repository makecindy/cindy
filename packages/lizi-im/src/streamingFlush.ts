export interface SingleFlightFlusherOptions {
  throttleMs: number | (() => number);
  isHeld?: () => boolean;
  unrefTimer?: boolean;
  bind?: <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => R;
  isActive: () => boolean;
  hasChanges: () => boolean;
  run: () => Promise<void>;
}

export interface SingleFlightFlusher {
  markDirty(): void;
  flush(): Promise<void>;
  cancel(): void;
  drain(): Promise<void> | null;
}

export function createSingleFlightFlusher(
  options: SingleFlightFlusherOptions,
): SingleFlightFlusher {
  let pending: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let flushing = false;
  let dirty = false;
  let cancelled = false;

  const clearPending = (): void => {
    if (!pending) return;
    clearTimeout(pending);
    pending = null;
  };

  const canRun = (): boolean => !cancelled && options.isActive();

  const isHeld = (): boolean => options.isHeld?.() === true;

  const schedule = (): void => {
    if (cancelled || pending || flushing || inFlight) return;
    const delayMs =
      typeof options.throttleMs === 'function' ? options.throttleMs() : options.throttleMs;
    pending = setTimeout(() => {
      pending = null;
      void runOnce();
    }, delayMs);
    if (options.unrefTimer) {
      pending.unref?.();
    }
  };

  const rescheduleIfDirtyImpl = (): void => {
    if (!dirty || !canRun() || !options.hasChanges()) {
      dirty = false;
      return;
    }
    schedule();
  };

  const rescheduleIfDirty = options.bind
    ? options.bind(rescheduleIfDirtyImpl)
    : rescheduleIfDirtyImpl;

  const runOnceImpl = (): Promise<void> | null => {
    if (flushing || inFlight) return inFlight;
    dirty = false;
    if (!canRun() || !options.hasChanges()) return null;

    flushing = true;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        await options.run();
      } catch {
        return;
      } finally {
        flushing = false;
        if (task !== null && inFlight === task) {
          inFlight = null;
        }
        rescheduleIfDirty();
      }
    })();
    if (flushing) {
      inFlight = task;
    }
    return task;
  };

  const runOnce = options.bind ? options.bind(runOnceImpl) : runOnceImpl;

  const flushImpl = async (): Promise<void> => {
    if (!canRun()) return;
    if (!flushing && !inFlight && options.hasChanges()) {
      dirty = true;
    }
    while (canRun()) {
      if (inFlight) {
        await inFlight.catch(() => undefined);
        continue;
      }
      if (flushing) {
        await Promise.resolve();
        continue;
      }
      if (isHeld()) {
        rescheduleIfDirty();
        return;
      }
      clearPending();
      if (!dirty) return;
      const task = runOnce();
      if (task) {
        await task.catch(() => undefined);
      }
    }
  };

  const boundFlush = options.bind ? options.bind(flushImpl) : flushImpl;

  return {
    markDirty(): void {
      if (cancelled) return;
      dirty = true;
      schedule();
    },

    flush(): Promise<void> {
      return boundFlush();
    },

    cancel(): void {
      cancelled = true;
      dirty = false;
      clearPending();
    },

    drain(): Promise<void> | null {
      cancelled = true;
      dirty = false;
      clearPending();
      if (!inFlight) return null;
      return (async () => {
        while (inFlight) {
          await inFlight.catch(() => undefined);
        }
      })();
    },
  };
}
