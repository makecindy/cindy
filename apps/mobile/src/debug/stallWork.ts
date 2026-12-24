export type StallWork = { storeNotifyMs: number; storeRebuildMs: number; homeBuildMs: number };

function emptyWork(): StallWork {
  return { storeNotifyMs: 0, storeRebuildMs: 0, homeBuildMs: 0 };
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

export function timedStallWork<T, A = void>(key: keyof StallWork, work: (arg: A) => T) {
  return (arg: A): T => {
    const window = active;
    if (!window) return work(arg);
    const { parent, totals, now } = window;
    const started = now();
    window.parent = key;
    try {
      return work(arg);
    } finally {
      const elapsed = now() - started;
      window.parent = parent;
      totals[key] += elapsed;
      if (parent) totals[parent] -= elapsed;
    }
  };
}
