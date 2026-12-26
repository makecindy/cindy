import os from 'node:os';

import { isCacheableSendToSessionCreateResult } from './sendToSessionCreateIdempotency.js';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

export type SendToSessionCreateBreakerReason =
  | 'delegation_depth_limit'
  | 'concurrency_limit'
  | 'caller_burst_limit'
  | 'host_burst_limit'
  | 'caller_hourly_limit'
  | 'host_hourly_limit'
  | 'caller_daily_limit'
  | 'host_daily_limit';

export interface SendToSessionCreateBreakerRejection {
  readonly reason: SendToSessionCreateBreakerReason;
  readonly current: number;
  readonly limit: number;
  readonly retryAfterSeconds?: number;
  readonly message: string;
}

export interface SendToSessionCreateBreakerTrippedEvent {
  readonly scopeKey: string;
  readonly callerKey: string;
  readonly reason: SendToSessionCreateBreakerReason;
  readonly current: number;
  readonly limit: number;
  readonly retryAfterSeconds?: number;
  readonly isLocalTarget: boolean;
}

export interface DynamicConcurrencyEstimateInput {
  totalMemBytes?: number;
  freeMemBytes?: number;
  cpuCount?: number;
  platform?: NodeJS.Platform;
  envOverride?: string;
}

export function computeSendToSessionMaxConcurrentRunning(
  input?: DynamicConcurrencyEstimateInput,
): number {
  const overrideRaw = input?.envOverride ?? process.env.CINDY_SEND_TO_SESSION_MAX_CONCURRENT;
  if (overrideRaw !== undefined && overrideRaw.trim() !== '') {
    const parsed = Number(overrideRaw.trim());
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(64, parsed);
    }
  }
  const totalMem = input?.totalMemBytes ?? os.totalmem();
  const freeMem = input?.freeMemBytes ?? os.freemem();
  const cpuCount = input?.cpuCount ?? Math.max(1, os.cpus().length);
  const platform = input?.platform ?? process.platform;
  const totalGb = totalMem / GIB;
  const memCap = totalGb >= 64 ? 24 : totalGb >= 32 ? 16 : totalGb >= 24 ? 12 : 10;
  const cpuCap = Math.max(10, Math.min(28, cpuCount * 2));
  let limit = Math.max(10, Math.min(24, memCap, cpuCap));
  const severeLowMem = totalMem > 0 && freeMem < 256 * MIB && freeMem / totalMem < 0.01;
  const softLowMem = platform !== 'darwin' && totalMem > 0 && freeMem < GIB && freeMem / totalMem < 0.05;
  if (severeLowMem || softLowMem) {
    limit = Math.max(4, Math.floor(limit / 2));
  }
  return limit;
}

export interface SendToSessionCreateBreakerLimits {
  maxConcurrentRunning?: number | (() => number);
  callerBurstWindowMs?: number;
  callerBurstLimit?: number;
  hostBurstWindowMs?: number;
  hostBurstLimit?: number;
  callerHourlyWindowMs?: number;
  callerHourlyLimit?: number;
  hostHourlyWindowMs?: number;
  hostHourlyLimit?: number;
  callerDailyWindowMs?: number;
  callerDailyLimit?: number;
  hostDailyWindowMs?: number;
  hostDailyLimit?: number;
  maxDelegationDepth?: number;
  maxTrackedCallers?: number;
  logThrottleMs?: number;
}

export interface SendToSessionCreateBreakerOptions {
  getHostDailyLimit?: () => number;
  getLocalSessionDailyLimit?: () => number | null;
  getScopeKey?: () => string | null | undefined;
  listActiveSessionIds?: () => Iterable<string>;
  readDelegationDepth?: (sessionId: string, maxHops: number) => Promise<number>;
  now?: () => number;
  limits?: SendToSessionCreateBreakerLimits;
  onTripped?: (event: SendToSessionCreateBreakerTrippedEvent) => void;
  onCheckDegraded?: (event: {
    stage: 'delegation_depth' | 'active_session_count';
    errorCode: string;
  }) => void;
}

export interface SendToSessionCreateBreakerRunInput<TResult extends { ok: boolean }> {
  callerKey: string;
  callerSessionId?: string;
  isLocalTarget: boolean;
  signal?: AbortSignal;
  execute: (signal?: AbortSignal, onLocalSessionAllocationChanged?: (sessionId: string | null) => void) => Promise<TResult>;
  cancelledResult: () => TResult;
  rejectedResult: (rejection: SendToSessionCreateBreakerRejection) => TResult;
}

export interface CreationWindow {
  windowMs: number;
  current: number;
  inFlight: number;
  limit: number | null;
  remaining: number | null;
  nextAt: number | null;
}

export interface SendToSessionCreateBreaker {
  snapshot(sessionId?: string): { caller: CreationWindow[] | null; host: CreationWindow[] };
  recentCallers(): string[];
  run<TResult extends { ok: boolean }>(
    input: SendToSessionCreateBreakerRunInput<TResult>,
  ): Promise<TResult>;
  clear(): void;
}

export const DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS = {
  callerBurstWindowMs: 10 * 60_000,
  callerBurstLimit: 12,
  hostBurstWindowMs: 10 * 60_000,
  hostBurstLimit: 24,
  callerHourlyWindowMs: 60 * 60_000,
  callerHourlyLimit: 30,
  hostHourlyWindowMs: 60 * 60_000,
  hostHourlyLimit: 60,
  callerDailyWindowMs: 24 * 60 * 60_000,
  callerDailyLimit: 80,
  hostDailyWindowMs: 24 * 60 * 60_000,
  hostDailyLimit: 160,
  maxDelegationDepth: 4,
  maxTrackedCallers: 512,
  logThrottleMs: 60_000,
} as const;

interface CallerBucket {
  timestamps: number[];
  inFlight: number;
  lastTouchedAt: number;
}

interface ScopeState {
  hostTimestamps: number[];
  inFlightAll: number;
  localReservations: Set<{ sessionId?: string | null }>;
  callers: Map<string, CallerBucket>;
  lastTouchedAt: number;
}

const MAX_TRACKED_SCOPES = 16;
const MAX_LOG_THROTTLE_ENTRIES = 512;
const IN_FLIGHT_RETRY_HINT_SECONDS = 5;

function checkErrorCode(error: unknown): string {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth += 1) {
    const code = (cause as NodeJS.ErrnoException).code;
    switch (code) {
      case 'SQLITE_BUSY':
      case 'SQLITE_BUSY_SNAPSHOT':
      case 'SQLITE_LOCKED':
      case 'SQLITE_IOERR':
      case 'SQLITE_CORRUPT':
      case 'SQLITE_ERROR':
        return code;
    }
  }
  return 'CHECK_FAILED';
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function clampNonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function pruneTimestamps(timestamps: number[], cutoff: number): void {
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop]! <= cutoff) {
    drop += 1;
  }
  if (drop > 0) {
    timestamps.splice(0, drop);
  }
}

function readWindow(
  timestamps: readonly number[], inFlight: number, windowMs: number, limit: number | null, now: number,
): CreationWindow {
  let first = 0;
  while (first < timestamps.length && timestamps[first]! <= now - windowMs) first++;
  const current = timestamps.length - first + inFlight;
  const remaining = limit === null ? null : Math.max(0, limit - current);
  const release = limit === null ? undefined : timestamps[first + Math.max(0, current - limit)];
  return { windowMs, current, inFlight, limit, remaining, nextAt: release === undefined ? null : release + windowMs };
}

function formatRetryHint(retryAfterSeconds: number | undefined): string {
  if (retryAfterSeconds === undefined || retryAfterSeconds <= 0) return '';
  if (retryAfterSeconds < 60) return `约 ${retryAfterSeconds} 秒后再新建任务`;
  const minutes = Math.ceil(retryAfterSeconds / 60);
  if (minutes < 60) return `约 ${minutes} 分钟后再新建任务`;
  const hours = Math.ceil(minutes / 60);
  return `约 ${hours} 小时后再新建任务`;
}

export function formatSendToSessionCreateBreakerMessage(input: {
  reason: SendToSessionCreateBreakerReason;
  current: number;
  limit: number;
  retryAfterSeconds?: number;
}): string {
  const { reason, current, limit, retryAfterSeconds } = input;
  const retryText = formatRetryHint(retryAfterSeconds);
  const guidance =
    '未创建新任务。请勿循环重试；可以继续给已有任务发消息（传 target_session_id 不受新建熔断限制）、用 list_dispatched_tasks / get_task_digest 跟进现有任务，或向用户汇报当前进度。';
  switch (reason) {
    case 'delegation_depth_limit':
      return `已触发任务派单深度熔断：当前任务的嵌套派单深度已达 ${current} 层（上限 ${limit} 层），不允许继续向下派生新任务。派生任务沿来源链累计深度；如需重新开始，请让用户在界面手动新建独立任务，新任务从 0 层重新计算。请在当前任务或已有子任务内直接完成工作，或回传上游处理。${guidance}`;
    case 'concurrency_limit':
      return `已触发本机任务并发熔断：当前本机已有 ${current} 个正在运行或创建中的任务（当前内存档位上限 ${limit} 个）。请等待现有任务完成后再新建，或改派到其他在线电脑。${guidance}`;
    case 'caller_burst_limit':
      return `已触发单会话短时建任务熔断：本会话近 10 分钟内新建及在途任务数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
    case 'host_burst_limit':
      return `已触发本机短时建任务熔断：本机近 10 分钟内新建及在途任务总数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
    case 'caller_hourly_limit':
      return `已触发单会话小时建任务熔断：本会话近 1 小时内新建及在途任务数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
    case 'host_hourly_limit':
      return `已触发本机小时建任务熔断：本机近 1 小时内新建及在途任务总数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
    case 'caller_daily_limit':
      return `已触发单会话单日建任务熔断：本会话近 24 小时内新建及在途任务数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
    case 'host_daily_limit':
      return `已触发本机单日建任务熔断：本机近 24 小时内新建及在途任务总数已达 ${current} 个（上限 ${limit} 个）${retryText ? `，可${retryText}` : ''}。${guidance}`;
  }
}

export function createSendToSessionCreateBreaker(
  options: SendToSessionCreateBreakerOptions = {},
): SendToSessionCreateBreaker {
  const now = options.now ?? Date.now;
  const limits = options.limits ?? {};
  const callerBurstWindowMs = clampPositiveInt(
    limits.callerBurstWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerBurstWindowMs,
  );
  const callerBurstLimit = clampPositiveInt(
    limits.callerBurstLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerBurstLimit,
  );
  const hostBurstWindowMs = clampPositiveInt(
    limits.hostBurstWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostBurstWindowMs,
  );
  const hostBurstLimit = clampPositiveInt(
    limits.hostBurstLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostBurstLimit,
  );
  const callerHourlyWindowMs = clampPositiveInt(
    limits.callerHourlyWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerHourlyWindowMs,
  );
  const callerHourlyLimit = clampPositiveInt(
    limits.callerHourlyLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerHourlyLimit,
  );
  const hostHourlyWindowMs = clampPositiveInt(
    limits.hostHourlyWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostHourlyWindowMs,
  );
  const hostHourlyLimit = clampPositiveInt(
    limits.hostHourlyLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostHourlyLimit,
  );
  const callerDailyWindowMs = clampPositiveInt(
    limits.callerDailyWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerDailyWindowMs,
  );
  const callerDailyLimit = clampPositiveInt(
    limits.callerDailyLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.callerDailyLimit,
  );
  const hostDailyWindowMs = clampPositiveInt(
    limits.hostDailyWindowMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostDailyWindowMs,
  );
  const hostDailyLimit = clampPositiveInt(
    limits.hostDailyLimit,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.hostDailyLimit,
  );
  const maxDelegationDepth = clampNonNegativeInt(
    limits.maxDelegationDepth,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.maxDelegationDepth,
  );
  const maxTrackedCallers = clampPositiveInt(
    limits.maxTrackedCallers,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.maxTrackedCallers,
  );
  const logThrottleMs = clampNonNegativeInt(
    limits.logThrottleMs,
    DEFAULT_SEND_TO_SESSION_CREATE_BREAKER_LIMITS.logThrottleMs,
  );
  const maxCallerWindowMs = Math.max(callerBurstWindowMs, callerHourlyWindowMs, callerDailyWindowMs);
  const maxHostWindowMs = Math.max(hostBurstWindowMs, hostHourlyWindowMs, hostDailyWindowMs);

  const resolveMaxConcurrentRunning = (): number => {
    const configured = limits.maxConcurrentRunning;
    if (typeof configured === 'function') {
      return clampPositiveInt(configured(), computeSendToSessionMaxConcurrentRunning());
    }
    if (typeof configured === 'number') {
      return clampPositiveInt(configured, computeSendToSessionMaxConcurrentRunning());
    }
    return computeSendToSessionMaxConcurrentRunning();
  };

  const scopes = new Map<string, ScopeState>();
  const lastLoggedAt = new Map<string, number>();
  let generation = 0;

  const pruneScopes = (activeScopeKey: string, currentTime: number): void => {
    for (const [key, state] of scopes) {
      if (key === activeScopeKey) continue;
      pruneTimestamps(state.hostTimestamps, currentTime - maxHostWindowMs);
      for (const [callerKey, bucket] of state.callers) {
        pruneTimestamps(bucket.timestamps, currentTime - maxCallerWindowMs);
        if (bucket.timestamps.length === 0 && bucket.inFlight === 0) {
          state.callers.delete(callerKey);
        }
      }
      if (state.hostTimestamps.length === 0 && state.inFlightAll === 0 && state.callers.size === 0) {
        scopes.delete(key);
      }
    }
    while (scopes.size > MAX_TRACKED_SCOPES) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [key, state] of scopes) {
        if (key === activeScopeKey || state.inFlightAll > 0) continue;
        if (state.lastTouchedAt < oldestTime) {
          oldestTime = state.lastTouchedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      scopes.delete(oldestKey);
    }
  };

  const getOrCreateScope = (scopeKey: string, currentTime: number): ScopeState => {
    let state = scopes.get(scopeKey);
    if (!state) {
      state = {
        hostTimestamps: [],
        inFlightAll: 0,
        localReservations: new Set(),
        callers: new Map(),
        lastTouchedAt: currentTime,
      };
      scopes.set(scopeKey, state);
      pruneScopes(scopeKey, currentTime);
    } else {
      state.lastTouchedAt = currentTime;
    }
    return state;
  };

  const getOrCreateCaller = (
    scope: ScopeState,
    callerKey: string,
    currentTime: number,
  ): CallerBucket => {
    let bucket = scope.callers.get(callerKey);
    if (!bucket) {
      bucket = { timestamps: [], inFlight: 0, lastTouchedAt: currentTime };
      scope.callers.set(callerKey, bucket);
      if (scope.callers.size > maxTrackedCallers) {
        for (const [key, entry] of scope.callers) {
          if (key === callerKey) continue;
          pruneTimestamps(entry.timestamps, currentTime - maxCallerWindowMs);
          if (entry.timestamps.length === 0 && entry.inFlight === 0) {
            scope.callers.delete(key);
          }
        }
        while (scope.callers.size > maxTrackedCallers) {
          let oldestKey: string | undefined;
          let oldestTime = Infinity;
          for (const [key, entry] of scope.callers) {
            if (key === callerKey || entry.inFlight > 0) continue;
            if (entry.lastTouchedAt < oldestTime) {
              oldestTime = entry.lastTouchedAt;
              oldestKey = key;
            }
          }
          if (oldestKey === undefined) break;
          scope.callers.delete(oldestKey);
        }
      }
    } else {
      bucket.lastTouchedAt = currentTime;
    }
    return bucket;
  };

  const shouldLog = (throttleKey: string, currentTime: number): boolean => {
    const prev = lastLoggedAt.get(throttleKey);
    if (prev !== undefined && currentTime - prev < logThrottleMs) {
      return false;
    }
    lastLoggedAt.delete(throttleKey);
    lastLoggedAt.set(throttleKey, currentTime);
    while (lastLoggedAt.size > MAX_LOG_THROTTLE_ENTRIES) {
      const oldest = lastLoggedAt.keys().next().value;
      if (oldest === undefined) break;
      lastLoggedAt.delete(oldest);
    }
    return true;
  };

  const emitCheckDegraded = (
    stage: 'delegation_depth' | 'active_session_count',
    error: unknown,
  ): void => {
    if (options.onCheckDegraded && shouldLog(`degraded\0${stage}`, now())) {
      options.onCheckDegraded({ stage, errorCode: checkErrorCode(error) });
    }
  };

  const buildRejection = (
    scopeKey: string,
    callerKey: string,
    isLocalTarget: boolean,
    reason: SendToSessionCreateBreakerReason,
    current: number,
    limit: number,
    currentTime: number,
    retryAfterSeconds?: number,
  ): SendToSessionCreateBreakerRejection => {
    if (options.onTripped && shouldLog(`${scopeKey}\0${callerKey}\0${reason}`, currentTime)) {
      options.onTripped({ scopeKey, callerKey, reason, current, limit, retryAfterSeconds, isLocalTarget });
    }
    return {
      reason,
      current,
      limit,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      message: formatSendToSessionCreateBreakerMessage({
        reason,
        current,
        limit,
        retryAfterSeconds,
      }),
    };
  };

  const localDaily = () => options.getLocalSessionDailyLimit ? options.getLocalSessionDailyLimit() : callerDailyLimit;
  const windows = (scope: ScopeState | undefined, caller: CallerBucket | undefined, daily: number | null, time: number) => {
    const session = (duration: number, limit: number | null) =>
      readWindow(caller?.timestamps ?? [], caller?.inFlight ?? 0, duration, limit, time);
    const host = (duration: number, limit: number) =>
      readWindow(scope?.hostTimestamps ?? [], scope?.inFlightAll ?? 0, duration, limit, time);
    return {
      caller_burst_limit: session(callerBurstWindowMs, callerBurstLimit),
      host_burst_limit: host(hostBurstWindowMs, hostBurstLimit),
      caller_hourly_limit: session(callerHourlyWindowMs, callerHourlyLimit),
      host_hourly_limit: host(hostHourlyWindowMs, hostHourlyLimit),
      caller_daily_limit: session(callerDailyWindowMs, daily),
      host_daily_limit: host(hostDailyWindowMs, options.getHostDailyLimit?.() ?? hostDailyLimit),
    };
  };

  return {
    recentCallers() {
      const scope = scopes.get(options.getScopeKey?.() ?? '');
      const start = now() - maxCallerWindowMs;
      return Array.from(scope?.callers ?? []).flatMap(([key, bucket]) =>
        key.startsWith('session:') && (bucket.inFlight || bucket.timestamps.some(t => t > start)) ? [key.slice(8)] : []);
    },
    snapshot(sessionId) {
      const scope = scopes.get(options.getScopeKey?.() ?? '');
      const w = windows(scope, scope?.callers.get(`session:${sessionId}`), localDaily(), now());
      return {
        caller: sessionId ? [w.caller_burst_limit, w.caller_hourly_limit, w.caller_daily_limit] : null,
        host: [w.host_burst_limit, w.host_hourly_limit, w.host_daily_limit],
      };
    },
    async run<TResult extends { ok: boolean }>(
      input: SendToSessionCreateBreakerRunInput<TResult>,
    ): Promise<TResult> {
      if (input.signal?.aborted) {
        return input.cancelledResult();
      }
      if (input.callerSessionId && options.readDelegationDepth && maxDelegationDepth > 0) {
        let depth = 0;
        try {
          depth = await options.readDelegationDepth(input.callerSessionId, maxDelegationDepth);
        } catch (error) {
          if (!input.signal?.aborted) emitCheckDegraded('delegation_depth', error);
        }
        if (input.signal?.aborted) {
          return input.cancelledResult();
        }
        if (Number.isFinite(depth) && depth >= maxDelegationDepth) {
          const scopeKey = options.getScopeKey?.() ?? '';
          return input.rejectedResult(
            buildRejection(
              scopeKey,
              input.callerKey,
              input.isLocalTarget,
              'delegation_depth_limit',
              Math.floor(depth),
              maxDelegationDepth,
              now(),
            ),
          );
        }
      }

      const currentTime = now();
      const scopeKey = options.getScopeKey?.() ?? '';
      const scope = getOrCreateScope(scopeKey, currentTime);
      const caller = getOrCreateCaller(scope, input.callerKey, currentTime);
      pruneTimestamps(scope.hostTimestamps, currentTime - maxHostWindowMs);
      pruneTimestamps(caller.timestamps, currentTime - maxCallerWindowMs);

      if (input.isLocalTarget && options.listActiveSessionIds) {
        let activeSessions = new Set<string>();
        try {
          activeSessions = new Set(options.listActiveSessionIds());
        } catch (error) {
          if (!input.signal?.aborted) emitCheckDegraded('active_session_count', error);
        }
        if (input.signal?.aborted) return input.cancelledResult();
        const maxConcurrent = resolveMaxConcurrentRunning();
        let activeCount = activeSessions.size;
        for (const reservation of scope.localReservations) {
          if (!reservation.sessionId || !activeSessions.has(reservation.sessionId)) {
            activeCount += 1;
          }
        }
        if (activeCount >= maxConcurrent) {
          return input.rejectedResult(
            buildRejection(
              scopeKey,
              input.callerKey,
              input.isLocalTarget,
              'concurrency_limit',
              activeCount,
              maxConcurrent,
              currentTime,
            ),
          );
        }
      }

      const checks = windows(scope, caller, input.isLocalTarget && input.callerSessionId ? localDaily() : callerDailyLimit, currentTime);
      for (const reason of Object.keys(checks) as Array<keyof typeof checks>) {
        const hit = checks[reason];
        if (hit.limit === null || hit.remaining !== 0) continue;
        const retry = hit.current - hit.inFlight < hit.limit || hit.nextAt === null
          ? IN_FLIGHT_RETRY_HINT_SECONDS : Math.ceil((hit.nextAt - currentTime) / 1000);
        const rejection = buildRejection(scopeKey, input.callerKey, input.isLocalTarget, reason,
          hit.current, hit.limit, currentTime, retry);
        const estimate = hit.inFlight || hit.nextAt === null
          ? '有在途请求，恢复时间为估计值，请在请求结束后查看余量。'
          : '该窗口预计于 ' + new Date(hit.nextAt).toISOString() + ' 恢复名额。';
        return input.rejectedResult({ ...rejection, message: rejection.message + estimate });
      }

      const reservedGeneration = generation;
      caller.inFlight += 1;
      scope.inFlightAll += 1;
      const reservation: { sessionId?: string | null } | undefined = input.isLocalTarget ? {} : undefined;
      if (reservation) scope.localReservations.add(reservation);
      let countsTowardQuota = false;

      try {
        const result = await input.execute(input.signal, reservation ? (sessionId) => { reservation.sessionId = sessionId; } : undefined);
        countsTowardQuota = isCacheableSendToSessionCreateResult(result);
        return result;
      } finally {
        if (reservedGeneration === generation) {
          if (reservation?.sessionId !== null && (countsTowardQuota || reservation?.sessionId !== undefined)) {
            const recordedAt = now();
            caller.timestamps.push(recordedAt);
            caller.lastTouchedAt = recordedAt;
            scope.hostTimestamps.push(recordedAt);
            scope.lastTouchedAt = recordedAt;
          }
          caller.inFlight = Math.max(0, caller.inFlight - 1);
          scope.inFlightAll = Math.max(0, scope.inFlightAll - 1);
          if (reservation) scope.localReservations.delete(reservation);
        }
      }
    },

    clear(): void {
      generation += 1;
      scopes.clear();
      lastLoggedAt.clear();
    },
  };
}
