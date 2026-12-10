export const MINUTE_CLOCK_TICK_MS = 60_000;

export interface MinuteClockActivity {
  isActive(): boolean;
  watch(onChange: () => void): () => void;
}

export interface MinuteClockOptions {
  now?: () => number;
  activity?: MinuteClockActivity;
}

export interface MinuteClock {
  subscribe(listener: () => void): () => void;
  getSnapshot(): number;
}

export function createMinuteClock(options: MinuteClockOptions = {}): MinuteClock {
  const now = options.now ?? (() => Date.now());
  const activity = options.activity;
  const listeners = new Set<() => void>();
  let nowMs = now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unwatch: (() => void) | null = null;

  const isActive = () => !activity || activity.isActive();

  const refresh = () => {
    const next = now();
    if (next === nowMs) return;
    nowMs = next;
    for (const listener of Array.from(listeners)) listener();
  };

  const stopTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const scheduleTick = () => {
    stopTimer();
    if (listeners.size === 0 || !isActive()) return;
    const delay = MINUTE_CLOCK_TICK_MS - (now() % MINUTE_CLOCK_TICK_MS);
    timer = setTimeout(() => {
      timer = null;
      refresh();
      scheduleTick();
    }, delay);
  };

  const onActivityChange = () => {
    if (!isActive()) {
      stopTimer();
      return;
    }
    refresh();
    scheduleTick();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      unwatch = activity?.watch(onActivityChange) ?? null;
      refresh();
      scheduleTick();
    }
    return () => {
      if (!listeners.delete(listener) || listeners.size > 0) return;
      stopTimer();
      unwatch?.();
      unwatch = null;
    };
  };

  return { subscribe, getSnapshot: () => nowMs };
}
