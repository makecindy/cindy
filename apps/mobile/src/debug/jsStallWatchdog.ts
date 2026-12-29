import { createLongTaskReader } from './longTaskTime';
import { startStallWork, type StallWork } from './stallWork';
import type { AppStateStatus } from 'react-native';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';

export const JS_STALL_TICK_MS = 1_000;

function monotonicNow(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

export const JS_STALL_REPORT_THRESHOLD_MS = 2_000;

export const JS_STALL_SUSPEND_SUSPECT_MS = 45_000;

export const JS_STALL_CLOCK_SKEW_SUSPECT_MS = 2_000;

export function evaluateJsStallTick(prevTickAt: number, now: number): number | null {
  const stalledMs = now - prevTickAt - JS_STALL_TICK_MS;
  return stalledMs >= JS_STALL_REPORT_THRESHOLD_MS ? stalledMs : null;
}

export function classifyJsStallGap(
  stalledMs: number,
  clockSkewMs = 0,
): 'stall' | 'suspend-suspect' {
  if (stalledMs >= JS_STALL_SUSPEND_SUSPECT_MS) return 'suspend-suspect';
  if (clockSkewMs >= JS_STALL_CLOCK_SKEW_SUSPECT_MS) return 'suspend-suspect';
  return 'stall';
}

export interface JsStallLifecycleDeps {
  now(): number;
  wallNow?(): number;
  getAppState(): AppStateStatus;
  subscribeAppState(listener: (state: AppStateStatus) => void): { remove(): void };
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultLifecycleDeps: JsStallLifecycleDeps = {
  now: monotonicNow,
  wallNow: () => Date.now(),
  getAppState: getEffectiveAppState,
  subscribeAppState: subscribeAppForegroundState,
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function tickWhileForeground(
  deps: JsStallLifecycleDeps,
  monitor: { resetBaseline(): void; pause?(): void; tick(): void },
): () => void {
  let timer: unknown = null;
  const pause = () => {
    if (timer === null) return;
    monitor.pause?.();
    deps.clearInterval(timer);
    timer = null;
  };
  const sync = (state: AppStateStatus) => {
    if (state !== 'active') {
      pause();
      return;
    }
    if (timer !== null) return;
    monitor.resetBaseline();
    timer = deps.setInterval(monitor.tick, JS_STALL_TICK_MS);
  };
  const sub = deps.subscribeAppState(sync);
  sync(deps.getAppState());
  return () => {
    sub.remove();
    pause();
  };
}

export function startJsStallWatchdog(
  report: (message: string) => void = (message) => console.warn(message),
  deps: JsStallLifecycleDeps = defaultLifecycleDeps,
): () => void {
  if (!__DEV__) return () => {};
  const wallNow = deps.wallNow ?? deps.now;
  let prevTickAt = deps.now();
  let prevWallAt = wallNow();
  return tickWhileForeground(deps, {
    resetBaseline() {
      prevTickAt = deps.now();
      prevWallAt = wallNow();
    },
    tick() {
      const now = deps.now();
      const wall = wallNow();
      const stalledMs = deps.getAppState() === 'active'
        ? evaluateJsStallTick(prevTickAt, now)
        : null;
      const clockSkewMs = (wall - prevWallAt) - (now - prevTickAt);
      prevTickAt = now;
      prevWallAt = wall;
      if (stalledMs === null) return;
      const seconds = (stalledMs / 1000).toFixed(1);
      report(classifyJsStallGap(stalledMs, clockSkewMs) === 'suspend-suspect'
        ? `[js-stall] suspicious ~${seconds}s gap (likely system/process suspend, not a JS stall)`
        : `[js-stall] JS thread stalled ~${seconds}s (event-loop tick gap)`);
    },
  });
}

export const SEVERE_JS_STALL_THRESHOLD_MS = 5_000;

export const SEVERE_JS_STALL_COOLDOWN_MS = 60_000;

export type StallTiming = StallWork & { longTaskMs?: number };
export type RuntimeHealthSignal = { code: 'JS_STALL_BURST'; durationMs: number; stallCount: number; foregroundElapsedMs: number } & Partial<StallTiming>;

const readLongTaskMs = createLongTaskReader();

export function createSevereJsStallMonitor(deps: {
  takeWork?(): StallWork | undefined;
  readLongTaskMs?(from: number, to: number): number | undefined;
  reportHealth?(signal: RuntimeHealthSignal): void;
  now(): number;
  wallNow?(): number;
  isActive(): boolean;
  report(stalledMs: number, timing?: StallTiming): void;
  thresholdMs?: number;
  cooldownMs?: number;
}) {
  const threshold = deps.thresholdMs ?? SEVERE_JS_STALL_THRESHOLD_MS;
  const cooldown = deps.cooldownMs ?? SEVERE_JS_STALL_COOLDOWN_MS;
  const wallNow = deps.wallNow ?? deps.now;
  let prevTickAt = deps.now();
  let prevWallAt = wallNow();
  let lastReportAt = -Infinity;
  let lastBurstAt = -Infinity;
  let foregroundAt = prevTickAt;
  const stalls: { at: number; ms: number; work: StallWork | undefined; longTaskMs: number | undefined }[] = [];
  function resetWindow(now: number) {
    foregroundAt = now;
    stalls.length = 0;
  }
  function sampleHealth(now: number, stalledMs: number, work: StallWork | undefined) {
    if (!deps.reportHealth) return;
    const foregroundElapsedMs = now - foregroundAt;
    if (stalledMs < 1_000 || stalledMs >= threshold || now - lastBurstAt < 120_000) return;
    while (stalls.length && now - stalls[0]!.at > 60_000) stalls.shift();
    stalls.push({ at: now, ms: stalledMs, work, longTaskMs: deps.readLongTaskMs?.(now - stalledMs, now) });
    if (stalls.length < 3) return;
    lastBurstAt = now;
    const peak = stalls.reduce((a, b) => b.ms > a.ms ? b : a);
    deps.reportHealth({ code: 'JS_STALL_BURST', durationMs: peak.ms, longTaskMs: peak.longTaskMs, ...peak.work,
      stallCount: stalls.length, foregroundElapsedMs });
    stalls.length = 0;
  }
  return {
    resetBaseline(): void {
      prevTickAt = deps.now();
      prevWallAt = wallNow();
      resetWindow(prevTickAt);
    },
    tick(): void {
      const now = deps.now();
      const wall = wallNow();
      const stalledMs = now - prevTickAt - JS_STALL_TICK_MS;
      const clockSkewMs = (wall - prevWallAt) - (now - prevTickAt);
      prevTickAt = now;
      prevWallAt = wall;
      const work = deps.takeWork?.();
      if (!deps.isActive() || classifyJsStallGap(stalledMs, clockSkewMs) === 'suspend-suspect') {
        resetWindow(now);
        return;
      }
      sampleHealth(now, stalledMs, work);
      if (stalledMs < threshold || stalledMs < JS_STALL_REPORT_THRESHOLD_MS) return;
      if (now - lastReportAt < cooldown) return;
      lastReportAt = now;
      if (work) deps.report(stalledMs, { ...work, longTaskMs: deps.readLongTaskMs?.(now - stalledMs, now) });
      else deps.report(stalledMs);
    },
  };
}

export function startSevereJsStallMonitor(
  report: (stalledMs: number, timing?: StallTiming) => void,
  deps: JsStallLifecycleDeps = defaultLifecycleDeps,
  health?: { reportHealth(signal: RuntimeHealthSignal): void },
): () => void {
  let work: ReturnType<typeof startStallWork> | undefined;
  const monitor = createSevereJsStallMonitor({
    takeWork: () => work?.take(),
    readLongTaskMs,
    ...health,
    now: deps.now,
    wallNow: deps.wallNow,
    isActive: () => deps.getAppState() === 'active',
    report,
  });
  return tickWhileForeground(deps, {
    tick: monitor.tick,
    resetBaseline() {
      monitor.resetBaseline();
      if (health) work = startStallWork(deps.now);
    },
    pause() {
      work?.stop();
      work = undefined;
    },
  });
}
