import { AppState } from 'react-native';

export const JS_STALL_TICK_MS = 1_000;

function monotonicNow(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

export const JS_STALL_REPORT_THRESHOLD_MS = 2_000;

export const JS_STALL_SUSPEND_SUSPECT_MS = 120_000;

export function evaluateJsStallTick(prevTickAt: number, now: number): number | null {
  const stalledMs = now - prevTickAt - JS_STALL_TICK_MS;
  return stalledMs >= JS_STALL_REPORT_THRESHOLD_MS ? stalledMs : null;
}

export function classifyJsStallGap(stalledMs: number): 'stall' | 'suspend-suspect' {
  return stalledMs >= JS_STALL_SUSPEND_SUSPECT_MS ? 'suspend-suspect' : 'stall';
}

export function startJsStallWatchdog(
  report: (message: string) => void = (message) => console.warn(message),
): () => void {
  if (!__DEV__) return () => {};
  let prevTickAt = monotonicNow();
  const sub = AppState.addEventListener('change', (next) => {
    if (next === 'active') prevTickAt = monotonicNow();
  });
  const timer = setInterval(() => {
    const now = monotonicNow();
    const stalledMs = AppState.currentState === 'active'
      ? evaluateJsStallTick(prevTickAt, now)
      : null;
    prevTickAt = now;
    if (stalledMs !== null) {
      const seconds = (stalledMs / 1000).toFixed(1);
      report(classifyJsStallGap(stalledMs) === 'suspend-suspect'
        ? `[js-stall] suspicious ~${seconds}s gap (likely system/process suspend, not a JS stall)`
        : `[js-stall] JS thread stalled ~${seconds}s (event-loop tick gap)`);
    }
  }, JS_STALL_TICK_MS);
  return () => {
    sub.remove();
    clearInterval(timer);
  };
}
