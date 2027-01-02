import { channel } from 'node:diagnostics_channel';
import {
  constants,
  monitorEventLoopDelay,
  PerformanceObserver,
  type IntervalHistogram,
  type PerformanceEntry,
} from 'node:perf_hooks';

export const DEFAULT_LAG_SAMPLE_INTERVAL_MS = 500;
export const DEFAULT_LAG_WARN_THRESHOLD_MS = 500;
export const DEFAULT_LAG_SEVERE_THRESHOLD_MS = 2_000;
export const DEFAULT_LAG_REPORT_COOLDOWN_MS = 30_000;
const HISTOGRAM_RESOLUTION_MS = 20;
const RECENT_TAG_LIMIT = 8;
const MAX_TAG_LENGTH = 48;
export const MAX_PENDING_GC_PAUSES = 50_000;
const SAFE_TAG_RE = /^[a-zA-Z0-9._:-]+$/;

export interface EventLoopLagLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface EventLoopLagSnapshot {
  running: boolean;
  totalLagEvents: number;
  severeLagEvents: number;
  maxObservedLagMs: number;
  lastLagMs: number;
  lastLagAt: number | null;
  recentTags: string[];
}

export interface EventLoopLagMonitor {
  stop(): void;
  snapshot(): EventLoopLagSnapshot;
}

export interface EventLoopLagMonitorOptions {
  logger: EventLoopLagLogger;
  sampleIntervalMs?: number;
  warnThresholdMs?: number;
  severeThresholdMs?: number;
  reportCooldownMs?: number;
  platform?: NodeJS.Platform;
  now?: () => number;
  memoryUsage?: () => { rss: number; heapUsed: number };
  createHistogram?: (resolutionMs: number) => Pick<IntervalHistogram, 'enable' | 'disable' | 'reset' | 'max' | 'percentile'>;
  getRecentTags?: () => string[];
  monotonicNow?: () => number;
  createGcSource?: () => GcSource;
}

export interface GcPause {
  startTime: number;
  duration: number;
  major: boolean;
}

export interface GcSource {
  drain(): GcPause[] | undefined;
  stop(): void;
}

interface GcTotals {
  gcMs: number;
  majorGcMs: number;
  maxGcMs: number;
}

interface LagSample {
  lagMs: number;
  driftMs: number;
  histogramMaxMs: number;
  p99Ms: number;
  recentTags: string[];
  sampleEndAtMs: number;
  sampleElapsedMs: number;
  mainThreadCpuMs: number | undefined;
  spawnMs: number | undefined;
  processQueryMs: number | undefined;
  gc: GcTotals | undefined;
  failedDiagnostics: LagDiagnostic[];
}

type LagDiagnostic = 'gc' | 'mainThreadCpu' | 'spawn' | 'processQuery' | 'memory';

interface MainLoopWait {
  ms: number;
  failures: number;
}

const processQueryWait: MainLoopWait = { ms: 0, failures: 0 };

function readClock(monotonicNow: () => number): number | undefined {
  try {
    return monotonicNow();
  } catch {
    return undefined;
  }
}

function addMainLoopWait(
  wait: MainLoopWait,
  startedAt: number | undefined,
  endedAt: number | undefined,
): void {
  if (startedAt === undefined || endedAt === undefined) {
    wait.failures += 1;
    return;
  }
  wait.ms += Math.max(0, endedAt - startedAt);
}

function waitMsBetween(previous: MainLoopWait, current: MainLoopWait): number | undefined {
  return current.failures === previous.failures ? Math.round(current.ms - previous.ms) : undefined;
}

export function measureProcessQuery<T>(
  query: () => T,
  monotonicNow: () => number = () => performance.now(),
): T {
  const startedAt = readClock(monotonicNow);
  try {
    return query();
  } finally {
    addMainLoopWait(processQueryWait, startedAt, readClock(monotonicNow));
  }
}

interface SpawnWatch {
  readonly failed: boolean;
  readonly observed: boolean;
  read(): MainLoopWait;
  stop(): void;
}

function watchSpawnWait(monotonicNow: () => number): SpawnWatch {
  const wait: MainLoopWait = { ms: 0, failures: 0 };
  let failed = false;
  let observed = false;
  let startedAt: number | undefined;
  const onStart = () => {
    startedAt = readClock(monotonicNow);
  };
  const onSettled = () => {
    observed = true;
    addMainLoopWait(wait, startedAt, readClock(monotonicNow));
    startedAt = undefined;
  };
  const subscriptions = [
    ['tracing:child_process.spawn:start', onStart],
    ['tracing:child_process.spawn:end', onSettled],
    ['tracing:child_process.spawn:error', onSettled],
  ] as const;
  const stop = () => {
    for (const [name, listener] of subscriptions) {
      try {
        channel(name).unsubscribe(listener);
      } catch {
      }
    }
  };
  try {
    for (const [name, listener] of subscriptions) channel(name).subscribe(listener);
  } catch {
    failed = true;
    stop();
  }
  return {
    failed,
    get observed() { return observed; },
    read: () => ({ ...wait }),
    stop,
  };
}

export function createPerformanceGcSource(Observer: typeof PerformanceObserver = PerformanceObserver): GcSource {
  let pauses: GcPause[] | undefined = [];
  const collect = (readEntries: () => readonly PerformanceEntry[]) => {
    try {
      for (const entry of readEntries()) {
        if (!pauses) return;
        if (pauses.length >= MAX_PENDING_GC_PAUSES) {
          pauses = undefined;
          return;
        }
        const { detail } = entry as PerformanceEntry & { detail?: { kind?: number } };
        pauses.push({
          startTime: entry.startTime,
          duration: entry.duration,
          major: detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR,
        });
      }
    } catch {
      pauses = undefined;
    }
  };
  const observer = new Observer((list) => collect(() => list.getEntries()));
  observer.observe({ entryTypes: ['gc'] });
  return {
    drain() {
      collect(() => observer.takeRecords());
      const drained = pauses;
      pauses = [];
      return drained;
    },
    stop: () => observer.disconnect(),
  };
}

function totalGcWithin(batches: readonly (readonly GcPause[])[], startAt: number, endAt: number): GcTotals {
  let gcMs = 0;
  let majorGcMs = 0;
  let maxGcMs = 0;
  for (const pauses of batches) {
    for (const pause of pauses) {
      const overlapMs = Math.min(endAt, pause.startTime + pause.duration) - Math.max(startAt, pause.startTime);
      if (overlapMs <= 0) continue;
      gcMs += overlapMs;
      if (pause.major) majorGcMs += overlapMs;
      maxGcMs = Math.max(maxGcMs, overlapMs);
    }
  }
  return { gcMs: Math.round(gcMs), majorGcMs: Math.round(majorGcMs), maxGcMs: Math.round(maxGcMs) };
}

const globalRecentTags: Array<{ tag: string; at: number }> = [];

function sanitizeOperationTag(raw: string): string | null {
  const trimmed = raw.trim().slice(0, MAX_TAG_LENGTH);
  if (!trimmed || !SAFE_TAG_RE.test(trimmed)) return null;
  return trimmed;
}

export function markMainLoopOperation(tag: string, nowMs = Date.now()): void {
  const safe = sanitizeOperationTag(tag);
  if (!safe) return;
  const existing = globalRecentTags.findIndex((entry) => entry.tag === safe);
  if (existing >= 0) globalRecentTags.splice(existing, 1);
  globalRecentTags.push({ tag: safe, at: nowMs });
  if (globalRecentTags.length > RECENT_TAG_LIMIT) {
    globalRecentTags.splice(0, globalRecentTags.length - RECENT_TAG_LIMIT);
  }
}

export function readRecentMainLoopOperations(nowMs = Date.now(), maxAgeMs = 15_000): string[] {
  const cutoff = nowMs - maxAgeMs;
  const recent: string[] = [];
  for (let i = globalRecentTags.length - 1; i >= 0; i -= 1) {
    const entry = globalRecentTags[i]!;
    if (entry.at < cutoff) break;
    if (!recent.includes(entry.tag)) recent.push(entry.tag);
  }
  return recent;
}

export function resetMainLoopOperationsForTest(): void {
  globalRecentTags.length = 0;
}

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function readMainThreadCpuUs(platform: NodeJS.Platform): number | 'failed' | undefined {
  if ((platform !== 'linux' && platform !== 'darwin') || typeof process.threadCpuUsage !== 'function') return;
  try {
    const { user, system } = process.threadCpuUsage();
    return user + system;
  } catch {
    return 'failed';
  }
}

export function createEventLoopLagMonitor(options: EventLoopLagMonitorOptions): EventLoopLagMonitor {
  const sampleIntervalMs = Math.max(50, options.sampleIntervalMs ?? DEFAULT_LAG_SAMPLE_INTERVAL_MS);
  const warnThresholdMs = Math.max(50, options.warnThresholdMs ?? DEFAULT_LAG_WARN_THRESHOLD_MS);
  const severeThresholdMs = Math.max(warnThresholdMs, options.severeThresholdMs ?? DEFAULT_LAG_SEVERE_THRESHOLD_MS);
  const reportCooldownMs = Math.max(sampleIntervalMs, options.reportCooldownMs ?? DEFAULT_LAG_REPORT_COOLDOWN_MS);
  const platform = options.platform ?? process.platform;
  const nowFn = options.now ?? Date.now;
  const memoryFn = options.memoryUsage ?? (() => process.memoryUsage());
  const readTags = (maxAgeMs?: number): string[] => (
    options.getRecentTags ? options.getRecentTags() : readRecentMainLoopOperations(nowFn(), maxAgeMs)
  );

  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  let gcSource: GcSource | null = null;
  try {
    gcSource = (options.createGcSource ?? createPerformanceGcSource)();
  } catch {
    gcSource = null;
  }
  const spawnWatch = watchSpawnWait(monotonicNow);

  let histogram: Pick<IntervalHistogram, 'enable' | 'disable' | 'reset' | 'max' | 'percentile'> | null = null;
  try {
    histogram = (options.createHistogram ?? ((resolution) => monitorEventLoopDelay({ resolution })))(HISTOGRAM_RESOLUTION_MS);
    histogram.enable();
  } catch {
    histogram = null;
  }

  let running = true;
  let lastTickAt = nowFn();
  let lastCpuUs = readMainThreadCpuUs(platform);
  let lastReportAt = Number.NEGATIVE_INFINITY;
  let windowStartAt = lastTickAt;
  let windowLagEvents = 0;
  let lastMonotonicAt = readClock(monotonicNow);
  let lastSpawnWait = spawnWatch.read();
  let lastProcessQueryWait = { ...processQueryWait };
  let carriedGc: GcPause[] | undefined = [];
  let peak: LagSample | null = null;
  let awaitingGc: { sample: LagSample; startAt: number; endAt: number; logged: boolean } | null = null;
  let suppressedEvents = 0;
  let totalLagEvents = 0;
  let severeLagEvents = 0;
  let maxObservedLagMs = 0;
  let lastLagMs = 0;
  let lastLagAt: number | null = null;

  const readMemory = (): { rssMb: number; heapUsedMb: number } | undefined => {
    try {
      const { rss, heapUsed } = memoryFn();
      return { rssMb: toMb(rss), heapUsedMb: toMb(heapUsed) };
    } catch {
      return undefined;
    }
  };

  const flushReport = (nowMs: number) => {
    if (!peak) return;
    const { lagMs, driftMs, histogramMaxMs, p99Ms, recentTags } = peak;
    const severe = lagMs >= severeThresholdMs;
    const memory = readMemory();
    if (!memory) peak.failedDiagnostics.push('memory');
    try {
      options.logger.warn('main process event loop lag detected', {
        severity: severe ? 'severe' : 'warn',
        lagMs: Math.round(lagMs),
        driftMs: Math.round(driftMs),
        sampleEndAtMs: peak.sampleEndAtMs,
        sampleElapsedMs: peak.sampleElapsedMs,
        ...(peak.mainThreadCpuMs !== undefined ? { mainThreadCpuMs: peak.mainThreadCpuMs } : {}),
        ...(peak.spawnMs !== undefined ? { spawnMs: peak.spawnMs } : {}),
        ...(peak.processQueryMs !== undefined ? { processQueryMs: peak.processQueryMs } : {}),
        ...peak.gc,
        histogramMaxMs: Math.round(histogramMaxMs),
        p99Ms: Math.round(p99Ms),
        lagEventsInWindow: windowLagEvents,
        suppressedEvents,
        maxLagInWindowMs: Math.round(lagMs),
        windowMs: Math.max(0, Math.round(nowMs - windowStartAt)),
        platform,
        ...memory,
        ...(recentTags.length > 0 ? { recentTags } : {}),
        ...(peak.failedDiagnostics.length > 0 ? { failedDiagnostics: [...peak.failedDiagnostics] } : {}),
      });
      if (awaitingGc?.sample === peak) awaitingGc.logged = true;
    } catch {
    }
    lastReportAt = nowMs;
    windowStartAt = nowMs;
    windowLagEvents = 0;
    peak = null;
    suppressedEvents = 0;
  };

  const drainGc = (): GcPause[] | undefined => {
    try {
      return gcSource?.drain();
    } catch {
      return undefined;
    }
  };

  const settleGc = (pauses: GcPause[] | undefined) => {
    const pending = awaitingGc;
    awaitingGc = null;
    if (!pending) return;
    const { sample } = pending;
    if (pauses && carriedGc) {
      sample.gc = totalGcWithin([carriedGc, pauses], pending.startAt, pending.endAt);
    } else {
      sample.failedDiagnostics.push('gc');
    }
    if (!pending.logged) return;
    try {
      options.logger.info('main process event loop lag gc detail', {
        sampleEndAtMs: sample.sampleEndAtMs,
        lagMs: Math.round(sample.lagMs),
        ...(sample.gc ?? { failedDiagnostics: ['gc'] }),
      });
    } catch {
    }
  };

  const tick = () => {
    if (!running) return;
    const drainedGc = drainGc();
    settleGc(drainedGc);
    carriedGc = drainedGc;
    const previousMonotonicAt = lastMonotonicAt;
    const monotonicAt = readClock(monotonicNow);
    lastMonotonicAt = monotonicAt;
    const previousSpawnWait = lastSpawnWait;
    lastSpawnWait = spawnWatch.read();
    const previousProcessQueryWait = lastProcessQueryWait;
    lastProcessQueryWait = { ...processQueryWait };
    const nowMs = nowFn();
    const elapsedMs = Math.max(0, nowMs - lastTickAt);
    lastTickAt = nowMs;
    const previousCpuUs = lastCpuUs;
    lastCpuUs = readMainThreadCpuUs(platform);
    const driftMs = Math.max(0, elapsedMs - sampleIntervalMs);
    const histogramMaxMs = histogram ? Math.max(0, histogram.max / 1e6 - HISTOGRAM_RESOLUTION_MS) : 0;
    const p99Ms = histogram ? Math.max(0, histogram.percentile(99) / 1e6 - HISTOGRAM_RESOLUTION_MS) : 0;
    histogram?.reset();

    const lagMs = Math.max(driftMs, histogramMaxMs);
    if (lagMs >= warnThresholdMs) {
      totalLagEvents += 1;
      windowLagEvents += 1;
      if (lagMs >= severeThresholdMs) severeLagEvents += 1;
      if (lagMs > maxObservedLagMs) maxObservedLagMs = lagMs;
      if (!peak || lagMs > peak.lagMs) {
        const recentTags = readTags(Math.max(15_000, lagMs + sampleIntervalMs));
        const mainThreadCpuMs = typeof lastCpuUs === 'number' && typeof previousCpuUs === 'number'
          ? Math.round((lastCpuUs - previousCpuUs) / 1000) : undefined;
        const spawnMs = waitMsBetween(previousSpawnWait, lastSpawnWait);
        const processQueryMs = platform === 'darwin'
          ? waitMsBetween(previousProcessQueryWait, lastProcessQueryWait) : undefined;
        const failedDiagnostics: LagDiagnostic[] = [];
        if (lastCpuUs === 'failed' || previousCpuUs === 'failed') failedDiagnostics.push('mainThreadCpu');
        if (spawnWatch.failed || spawnMs === undefined) failedDiagnostics.push('spawn');
        if (platform === 'darwin' && processQueryMs === undefined) failedDiagnostics.push('processQuery');
        peak = {
          lagMs, driftMs, histogramMaxMs, p99Ms, recentTags,
          sampleEndAtMs: nowMs, sampleElapsedMs: elapsedMs, mainThreadCpuMs,
          spawnMs: spawnWatch.observed && !spawnWatch.failed ? spawnMs : undefined,
          processQueryMs,
          gc: undefined,
          failedDiagnostics,
        };
        if (previousMonotonicAt !== undefined && monotonicAt !== undefined) {
          awaitingGc = { sample: peak, startAt: previousMonotonicAt, endAt: monotonicAt, logged: false };
        } else {
          awaitingGc = null;
          failedDiagnostics.push('gc');
        }
      }
      lastLagMs = lagMs;
      lastLagAt = nowMs;

      if (nowMs - lastReportAt >= reportCooldownMs) {
        flushReport(nowMs);
      } else {
        suppressedEvents += 1;
      }
    } else if (suppressedEvents > 0 && nowMs - lastReportAt >= reportCooldownMs) {
      flushReport(nowMs);
    }
  };

  const timer = setInterval(tick, sampleIntervalMs);
  timer.unref?.();

  return {
    stop() {
      if (!running) return;
      running = false;
      clearInterval(timer);
      try {
        histogram?.disable();
      } catch {
      }
      try {
        gcSource?.stop();
      } catch {
      }
      spawnWatch.stop();
    },
    snapshot(): EventLoopLagSnapshot {
      return {
        running,
        totalLagEvents,
        severeLagEvents,
        maxObservedLagMs: Math.round(maxObservedLagMs),
        lastLagMs: Math.round(lastLagMs),
        lastLagAt,
        recentTags: readTags(),
      };
    },
  };
}
