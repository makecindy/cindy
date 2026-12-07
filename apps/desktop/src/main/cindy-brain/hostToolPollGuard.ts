import { createHash } from 'node:crypto';

/**
 * PluginHostToolPollGuard — 宿主侧对外部插件空载高频轮询 `cindy_helper` 历史工具的防护与观测。
 *
 * 仅在以下条件同时满足时触发温和节流（绝不返回错误引发插件死循环重试）：
 *  1. 目标是 `cindy_helper` 的只读历史查询工具；
 *  2. 插件当前没有活跃用户手势且没有在途 Agent `ghost_call`；
 *  3. 同一插件在滑动窗口内以**完全相同参数**连续调用达到阈值（分页拉取每次 cursor 不同，
 *     不受影响）。
 *
 * 触发后：
 *  - 将后续同参空载轮询平滑节流到最小间隔（默认 2.5s），把 ~0.55s 轮询压低 ≥4 倍；
 *  - 每 60s 最多输出一条结构化 WARN 诊断（只含 pluginId / server / tool / 频率，不含参数正文）；
 *  - 抑制重复的逐次 INFO 返回日志，避免主日志被空载轮询刷屏。
 */
export const READONLY_HISTORY_HELPER_TOOLS: ReadonlySet<string> = new Set([
  'list_sessions',
  'get_chat_history',
  'list_workdirs',
  'search_chat_history',
  'get_task_digest',
  'list_history_devices',
  'list_teammates',
]);

export const DEFAULT_POLL_WINDOW_MS = 10_000;
export const DEFAULT_POLL_THRESHOLD = 6;
export const DEFAULT_POLL_MIN_INTERVAL_MS = 2_500;
export const DEFAULT_POLL_WARN_INTERVAL_MS = 60_000;
export const DEFAULT_POLL_MAX_DELAY_MS = 30_000;
const MAX_TRACKED_KEYS = 256;

export interface PluginHostToolPollGuardOptions {
  /** True when the plugin currently has a foreground user gesture or in-flight agent tool call. */
  isForegroundActive?: (pluginId: string) => boolean;
  windowMs?: number;
  threshold?: number;
  minIntervalMs?: number;
  maxDelayMs?: number;
  warnIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, current: () => boolean) => Promise<void>;
  warn?: (message: string, meta: Record<string, unknown>) => void;
}

interface PollBucket {
  timestamps: number[];
  /** Sticky latch: stays true while identical idle polls continue without a full quiet window. */
  pollingActive: boolean;
  /** Earliest timestamp the next execution is allowed (re-checked on wake even under backlog cap). */
  nextExecAt: number;
  /** Staggered wake hint for concurrent arrivals, bounded by maxDelayMs. */
  nextWakeAt: number;
  lastTouchedAt: number;
}

function defaultCancellableSleep(ms: number, current: () => boolean): Promise<void> {
  if (ms <= 0 || !current()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stepMs = Math.min(ms, 250);
    let remaining = ms;
    let timer: NodeJS.Timeout | null = null;
    const tick = () => {
      if (!current() || remaining <= 0) {
        if (timer) clearTimeout(timer);
        resolve();
        return;
      }
      const next = Math.min(remaining, stepMs);
      remaining -= next;
      timer = setTimeout(tick, next);
      timer.unref?.();
    };
    tick();
  });
}

function hashArgs(argsJson: string): string {
  return createHash('sha256').update(argsJson).digest('hex').slice(0, 16);
}

export class PluginHostToolPollGuard {
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly minIntervalMs: number;
  private readonly maxDelayMs: number;
  private readonly warnIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, current: () => boolean) => Promise<void>;
  private readonly buckets = new Map<string, PollBucket>();
  private readonly lastWarnAt = new Map<string, number>();

  constructor(private readonly options: PluginHostToolPollGuardOptions = {}) {
    this.windowMs = Math.max(1_000, options.windowMs ?? DEFAULT_POLL_WINDOW_MS);
    this.threshold = Math.max(2, options.threshold ?? DEFAULT_POLL_THRESHOLD);
    this.minIntervalMs = Math.max(100, options.minIntervalMs ?? DEFAULT_POLL_MIN_INTERVAL_MS);
    this.maxDelayMs = Math.max(this.minIntervalMs, options.maxDelayMs ?? DEFAULT_POLL_MAX_DELAY_MS);
    this.warnIntervalMs = Math.max(1_000, options.warnIntervalMs ?? DEFAULT_POLL_WARN_INTERVAL_MS);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultCancellableSleep;
  }

  async pace(input: {
    pluginId: string;
    server: string;
    tool: string;
    argsJson: string;
    current: () => boolean;
  }): Promise<{ paced: boolean; delayMs: number; suppressInfoLog: boolean; isIdlePoll: boolean }> {
    if (input.server !== 'cindy_helper' || !READONLY_HISTORY_HELPER_TOOLS.has(input.tool)) {
      return { paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false };
    }
    if (this.options.isForegroundActive?.(input.pluginId)) {
      this.clearPollingLatch(input.pluginId);
      return { paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false };
    }

    const nowMs = this.now();
    const key = `${input.pluginId}\0${input.server}\0${input.tool}\0${hashArgs(input.argsJson)}`;
    const bucket = this.getOrCreateBucket(key, nowMs);
    // Only exit sticky idle-poll state after a full quiet window with zero arrivals.
    if (bucket.pollingActive && nowMs - bucket.lastTouchedAt >= this.windowMs) {
      bucket.pollingActive = false;
    }
    this.pruneTimestamps(bucket, nowMs);
    bucket.timestamps.push(nowMs);
    bucket.lastTouchedAt = nowMs;

    if (!bucket.pollingActive && bucket.timestamps.length < this.threshold) {
      bucket.nextExecAt = Math.max(bucket.nextExecAt, nowMs + this.minIntervalMs);
      bucket.nextWakeAt = Math.max(bucket.nextWakeAt, bucket.nextExecAt);
      return { paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false };
    }

    bucket.pollingActive = true;

    const warnKey = `${input.pluginId}\0${input.server}\0${input.tool}`;
    const prevWarn = this.lastWarnAt.get(warnKey);
    if (prevWarn === undefined || nowMs - prevWarn >= this.warnIntervalMs) {
      this.lastWarnAt.set(warnKey, nowMs);
      this.options.warn?.('plugin host tool high-frequency idle polling detected', {
        pluginId: input.pluginId,
        server: input.server,
        tool: input.tool,
        callsInWindow: bucket.timestamps.length,
        windowMs: this.windowMs,
        pacedIntervalMs: this.minIntervalMs,
      });
    }

    // Re-check and claim `nextExecAt` on wake so even when concurrent unawaited setInterval
    // polls saturate `maxDelayMs`, consecutive executions are strictly >= minIntervalMs apart.
    let totalDelayMs = 0;
    while (input.current()) {
      const curNow = this.now();
      if (curNow >= bucket.nextExecAt) {
        bucket.nextExecAt = curNow + this.minIntervalMs;
        bucket.nextWakeAt = Math.max(bucket.nextWakeAt, bucket.nextExecAt);
        bucket.lastTouchedAt = curNow;
        return {
          paced: totalDelayMs > 0,
          delayMs: totalDelayMs,
          suppressInfoLog: true,
          isIdlePoll: true,
        };
      }

      const maxScheduledAt = curNow + this.maxDelayMs;
      const scheduledWake = Math.min(Math.max(bucket.nextExecAt, bucket.nextWakeAt), maxScheduledAt);
      const waitMs = Math.max(1, scheduledWake - curNow);
      const reservedWake = Math.min(scheduledWake + this.minIntervalMs, maxScheduledAt);
      bucket.nextWakeAt = reservedWake;
      bucket.lastTouchedAt = Math.max(bucket.lastTouchedAt, curNow);

      await this.sleep(waitMs, input.current);
      totalDelayMs += waitMs;
      if (!input.current()) {
        if (bucket.nextWakeAt === reservedWake) {
          bucket.nextWakeAt = Math.min(bucket.nextWakeAt, this.now());
        }
        break;
      }
    }
    return {
      paced: totalDelayMs > 0,
      delayMs: totalDelayMs,
      suppressInfoLog: true,
      isIdlePoll: true,
    };
  }

  private clearPollingLatch(pluginId: string): void {
    const prefix = `${pluginId}\0`;
    for (const [key, bucket] of this.buckets) {
      if (key.startsWith(prefix)) bucket.pollingActive = false;
    }
  }

  clearPlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`;
    for (const key of [...this.buckets.keys()]) {
      if (key.startsWith(prefix)) this.buckets.delete(key);
    }
    for (const key of [...this.lastWarnAt.keys()]) {
      if (key.startsWith(prefix)) this.lastWarnAt.delete(key);
    }
  }

  clear(): void {
    this.buckets.clear();
    this.lastWarnAt.clear();
  }

  private getOrCreateBucket(key: string, nowMs: number): PollBucket {
    const existing = this.buckets.get(key);
    if (existing) return existing;
    if (this.buckets.size >= MAX_TRACKED_KEYS) {
      this.evictStaleOrOldest(nowMs);
    }
    const created: PollBucket = {
      timestamps: [],
      pollingActive: false,
      nextExecAt: 0,
      nextWakeAt: 0,
      lastTouchedAt: nowMs,
    };
    this.buckets.set(key, created);
    return created;
  }

  private pruneTimestamps(bucket: PollBucket, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! < cutoff) {
      bucket.timestamps.shift();
    }
  }

  private evictStaleOrOldest(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, bucket] of this.buckets) {
      if (bucket.lastTouchedAt < cutoff) this.buckets.delete(key);
    }
    if (this.buckets.size < MAX_TRACKED_KEYS) return;
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of this.buckets) {
      if (bucket.lastTouchedAt < oldestAt) {
        oldestAt = bucket.lastTouchedAt;
        oldestKey = key;
      }
    }
    if (oldestKey) this.buckets.delete(oldestKey);
  }
}
