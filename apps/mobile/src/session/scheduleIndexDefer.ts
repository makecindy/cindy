export const SCHEDULE_INDEX_HYDRATION_DEFER_MS = 800;

export function deferScheduleIndexHydration(
  run: () => void,
  delayMs: number = SCHEDULE_INDEX_HYDRATION_DEFER_MS,
): () => void {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
}

export interface ScheduleIndexDeferRegistry {
  schedule: (key: string, run: () => void, delayMs?: number) => void;
  cancelAll: () => void;
}

export function createScheduleIndexDeferRegistry(
  defer: (run: () => void, delayMs?: number) => () => void = deferScheduleIndexHydration,
): ScheduleIndexDeferRegistry {
  const cancels = new Map<string, () => void>();
  return {
    schedule(key, run, delayMs) {
      cancels.get(key)?.();
      const cancel = defer(() => {
        if (cancels.get(key) === cancel) cancels.delete(key);
        run();
      }, delayMs);
      cancels.set(key, cancel);
    },
    cancelAll() {
      for (const cancel of cancels.values()) cancel();
      cancels.clear();
    },
  };
}
