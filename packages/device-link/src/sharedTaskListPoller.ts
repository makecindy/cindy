export const SHARED_TASK_LIST_ACTIVE_MS = 30_000;
export const SHARED_TASK_LIST_IDLE_MS = 60_000;
export const SHARED_TASK_LIST_RESUME_MIN_MS = 10_000;

export interface SharedTaskListPoller {
  refresh(): void;
  visibilityChanged(): void;
  dispose(): void;
}

export function startSharedTaskListPoller(options: {
  poll(read: { fresh: boolean }): Promise<number | null>;
  isVisible(): boolean;
}): SharedTaskListPoller {
  let disposed = false;
  let busy = false;
  let refreshPending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = SHARED_TASK_LIST_IDLE_MS;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  const cancel = () => { clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    cancel();
    if (disposed || busy || !options.isVisible()) return;
    timer = setTimeout(() => { void run(); }, delay);
  };
  const run = async () => {
    if (disposed || busy) return;
    cancel();
    busy = true;
    try {
      do {
        const fresh = refreshPending;
        refreshPending = false;
        lastReadAt = Date.now();
        const count = await options.poll({ fresh }).catch(() => null);
        if (count !== null) delay = count > 0 ? SHARED_TASK_LIST_ACTIVE_MS : SHARED_TASK_LIST_IDLE_MS;
      } while (refreshPending && !disposed && options.isVisible());
    } finally { busy = false; }
    schedule();
  };
  if (options.isVisible()) void run();
  return {
    refresh() {
      refreshPending = true;
      if (options.isVisible()) void run();
    },
    visibilityChanged() {
      if (!options.isVisible()) { cancel(); return; }
      const elapsed = Date.now() - lastReadAt;
      if (refreshPending || elapsed < 0 || elapsed >= SHARED_TASK_LIST_RESUME_MIN_MS) {
        if (busy) refreshPending = true;
        void run();
      } else schedule();
    },
    dispose() { disposed = true; cancel(); },
  };
}
