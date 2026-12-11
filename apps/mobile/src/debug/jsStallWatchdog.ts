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

export const SEVERE_JS_STALL_THRESHOLD_MS = 5_000;

export const SEVERE_JS_STALL_COOLDOWN_MS = 60_000;

export function createSevereJsStallMonitor(deps: {
  now(): number;
  isActive(): boolean;
  report(stalledMs: number): void;
  thresholdMs?: number;
  cooldownMs?: number;
}) {
  const threshold = deps.thresholdMs ?? SEVERE_JS_STALL_THRESHOLD_MS;
  const cooldown = deps.cooldownMs ?? SEVERE_JS_STALL_COOLDOWN_MS;
  let prevTickAt = deps.now();
  let lastReportAt = -Infinity;
  return {
    resetBaseline(): void {
      prevTickAt = deps.now();
    },
    tick(): void {
      const now = deps.now();
      const stalledMs = deps.isActive() ? evaluateJsStallTick(prevTickAt, now) : null;
      prevTickAt = now;
      if (stalledMs === null || stalledMs < threshold) return;
      if (classifyJsStallGap(stalledMs) === 'suspend-suspect') return;
      if (now - lastReportAt < cooldown) return;
      lastReportAt = now;
      deps.report(stalledMs);
    },
  };
}

export function startSevereJsStallMonitor(report: (stalledMs: number) => void): () => void {
  const monitor = createSevereJsStallMonitor({
    now: monotonicNow,
    isActive: () => AppState.currentState === 'active',
    report,
  });
  const sub = AppState.addEventListener('change', (next) => {
    if (next === 'active') monitor.resetBaseline();
  });
  const timer = setInterval(monitor.tick, JS_STALL_TICK_MS);
  return () => {
    sub.remove();
    clearInterval(timer);
  };
}
