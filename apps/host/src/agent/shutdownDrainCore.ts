export interface ShutdownDrainRegistry {
  readonly closing: boolean;
  readonly signal: AbortSignal;
  track<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined>;
  register(drain: () => Promise<void> | void): () => void;
  beginDrain(): void;
  drain(): Promise<void>;
  reset(): void;
}

export function createShutdownDrainRegistry(): ShutdownDrainRegistry {
  let closing = false;
  let controller = new AbortController();
  const activeControllers = new Set<AbortController>();
  const inFlight = new Set<Promise<unknown>>();
  const drainers = new Set<() => Promise<void> | void>();

  const beginDrain = (): void => {
    closing = true;
    if (!controller.signal.aborted) controller.abort();
    for (const active of activeControllers) {
      if (!active.signal.aborted) active.abort();
    }
  };

  return {
    get closing() {
      return closing;
    },
    get signal() {
      return controller.signal;
    },
    track<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
      if (closing) return Promise.resolve(undefined);
      const taskController = controller;
      let task: Promise<T>;
      try {
        task = Promise.resolve(fn(taskController.signal));
      } catch (error) {
        return Promise.reject(error);
      }
      activeControllers.add(taskController);
      const tracked = task.finally(() => {
        inFlight.delete(tracked);
        if (inFlight.size === 0) activeControllers.clear();
      });
      inFlight.add(tracked);
      return tracked;
    },
    register(drain: () => Promise<void> | void): () => void {
      drainers.add(drain);
      return () => {
        drainers.delete(drain);
      };
    },
    beginDrain,
    async drain(): Promise<void> {
      beginDrain();
      const snapshot = [...drainers];
      await Promise.allSettled(snapshot.map((fn) => Promise.resolve().then(fn)));
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      await Promise.allSettled([...drainers].map((fn) => Promise.resolve().then(fn)));
    },
    reset(): void {
      closing = false;
      controller = new AbortController();
    },
  };
}
