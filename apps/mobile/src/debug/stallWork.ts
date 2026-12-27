export type StallWork = { frameHandleMs: number; messageBuildMs: number; cryptoMs: number };

function emptyWork(): StallWork {
  return { frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 };
}

let active: ReturnType<typeof createWindow> | undefined;

function createWindow(now: () => number) {
  return { now, totals: emptyWork(), parent: undefined as keyof StallWork | undefined };
}

export function startStallWork(now: () => number) {
  const window = createWindow(now);
  active = window;
  return {
    take() {
      const totals = window.totals;
      window.totals = emptyWork();
      return totals;
    },
    stop() {
      if (active === window) active = undefined;
    },
  };
}

export function timedStallWork<A extends unknown[], T>(key: keyof StallWork, work: (...args: A) => T) {
  return (...args: A): T => {
    const window = active;
    if (!window) return work(...args);
    const { parent, totals, now } = window;
    const started = now();
    window.parent = key;
    try {
      return work(...args);
    } finally {
      const elapsed = now() - started;
      window.parent = parent;
      totals[key] += elapsed;
      if (parent) totals[parent] -= elapsed;
    }
  };
}
