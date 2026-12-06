/**
 * Shared minute clock for relative-time labels ("3 minutes ago").
 * ---------------------------------------------------------------------------
 * One clock per app, never one timer per row:
 *   - the timer runs only while someone subscribes and the app is in the foreground;
 *   - foreground ticks land on wall-clock minute boundaries (one self-rescheduling timeout);
 *   - when the app returns to the foreground it re-reads the wall clock and notifies at once,
 *     so labels catch up immediately after a lock screen or a long background stay instead of
 *     waiting for the next tick (background timers are frozen or throttled on both platforms);
 *   - the last unsubscribe clears the timer and detaches the platform listener.
 *
 * Platform glue (DOM `visibilitychange` / `pageshow` / `focus`, React Native `AppState`) lives in
 * each client and is passed in as `activity`. Subscribers should format against live wall time;
 * the snapshot exists so `useSyncExternalStore` re-renders exactly when the clock moves.
 */

export const MINUTE_CLOCK_TICK_MS = 60_000;

export interface MinuteClockActivity {
  /** Whether the app or page is in the foreground right now. */
  isActive(): boolean;
  /**
   * Start listening for foreground changes. Called when the first subscriber arrives; the
   * returned disposer runs when the last one leaves.
   */
  watch(onChange: () => void): () => void;
}

export interface MinuteClockOptions {
  now?: () => number;
  /** Omit when the host has no foreground signal; the clock then always counts as active. */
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
