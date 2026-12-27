import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

export const DEFAULT_LAG_SAMPLE_INTERVAL_MS = 500;
export const DEFAULT_LAG_WARN_THRESHOLD_MS = 500;
export const DEFAULT_LAG_SEVERE_THRESHOLD_MS = 2_000;
export const DEFAULT_LAG_REPORT_COOLDOWN_MS = 30_000;
const HISTOGRAM_RESOLUTION_MS = 20;
const RECENT_TAG_LIMIT = 8;
const MAX_TAG_LENGTH = 48;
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

function readMainThreadCpuUs(platform: NodeJS.Platform): number | undefined {
  if (platform !== 'linux' || typeof process.threadCpuUsage !== 'function') return;
  try {
    const { user, system } = process.threadCpuUsage();
    return user + system;
  } catch {
    // A missing sample must not turn into a zero-CPU interval or stop the monitor.
    return undefined;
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
  let peak: {
    lagMs: number;
    driftMs: number;
    histogramMaxMs: number;
    p99Ms: number;
    recentTags: string[];
    sampleEndAtMs: number;
    sampleElapsedMs: number;
    mainThreadCpuMs: number | undefined;
  } | null = null;
  let suppressedEvents = 0;
  let totalLagEvents = 0;
  let severeLagEvents = 0;
  let maxObservedLagMs = 0;
  let lastLagMs = 0;
  let lastLagAt: number | null = null;

  const flushReport = (nowMs: number) => {
    if (!peak) return;
    const { lagMs, driftMs, histogramMaxMs, p99Ms, recentTags } = peak;
    const severe = lagMs >= severeThresholdMs;
    const mem = memoryFn();
    options.logger.warn('main process event loop lag detected', {
      severity: severe ? 'severe' : 'warn',
      lagMs: Math.round(lagMs),
      driftMs: Math.round(driftMs),
      sampleEndAtMs: peak.sampleEndAtMs,
      sampleElapsedMs: peak.sampleElapsedMs,
      ...(peak.mainThreadCpuMs !== undefined ? { mainThreadCpuMs: peak.mainThreadCpuMs } : {}),
      histogramMaxMs: Math.round(histogramMaxMs),
      p99Ms: Math.round(p99Ms),
      lagEventsInWindow: windowLagEvents,
      suppressedEvents,
      maxLagInWindowMs: Math.round(lagMs),
      windowMs: Math.max(0, Math.round(nowMs - windowStartAt)),
      platform,
      rssMb: toMb(mem.rss),
      heapUsedMb: toMb(mem.heapUsed),
      ...(recentTags.length > 0 ? { recentTags } : {}),
    });
    lastReportAt = nowMs;
    windowStartAt = nowMs;
    windowLagEvents = 0;
    peak = null;
    suppressedEvents = 0;
  };

  const tick = () => {
    if (!running) return;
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
        // Compare CPU to the same timer interval, even if the warning is emitted much later.
        const mainThreadCpuMs = lastCpuUs !== undefined && previousCpuUs !== undefined
          ? Math.round((lastCpuUs - previousCpuUs) / 1000) : undefined;
        peak = {
          lagMs, driftMs, histogramMaxMs, p99Ms, recentTags,
          sampleEndAtMs: nowMs, sampleElapsedMs: elapsedMs, mainThreadCpuMs,
        };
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
