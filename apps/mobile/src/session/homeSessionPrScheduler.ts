export interface HomeSessionPrScheduleListener {
  onPeriodic: () => void;
  onForeground: () => void;
}

export function createHomeSessionPrScheduler(deps: {
  addAppStateListener: (listener: (state: string) => void) => { remove(): void };
  startInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  stopInterval: (timer: ReturnType<typeof setInterval>) => void;
  intervalMs: number;
}) {
  const listeners = new Set<HomeSessionPrScheduleListener>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let appStateSub: { remove(): void } | undefined;
  return (listener: HomeSessionPrScheduleListener): (() => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      timer = deps.startInterval(() => {
        for (const current of [...listeners]) current.onPeriodic();
      }, deps.intervalMs);
      appStateSub = deps.addAppStateListener((state) => {
        if (state !== 'active') return;
        for (const current of [...listeners]) current.onForeground();
      });
    }
    return () => {
      if (!listeners.delete(listener)) return;
      if (listeners.size === 0) {
        if (timer !== undefined) {
          deps.stopInterval(timer);
          timer = undefined;
        }
        appStateSub?.remove();
        appStateSub = undefined;
      }
    };
  };
}
