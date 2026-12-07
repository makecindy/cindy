import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { createMobileMakerTransport, type MobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { normalizeScheduleList, normalizeScheduleRuns } from '@/scheduler/scheduleModel';
import type { RemoteScheduleRun } from '@/scheduler/types';
import { buildSessionScheduleIndex, type RemoteSessionScheduleInfo } from '@/session/sessionList';

const SCHEDULE_INDEX_RUN_LIMIT = 50;

type LoadSessionScheduleIndexOptions = {
  includeHistory?: boolean;
  throwOnTransientRunListError?: boolean;
  /**
   * 该目标设备当前是否熔断 open(实时查询)。最后一项 listRuns 的超时恰好把
   * 熔断打开时,catch 到的还是原始 INVOKE_TIMEOUT 而非快速失败码——只按错误码
   * 判断会把残缺索引当成功提交进 30s 正缓存(review P1)。
   */
  isDeviceUnresponsive?: () => boolean;
};

export async function loadSessionScheduleIndex(
  maker: Pick<MobileMakerTransport, 'schedule'>,
  options: LoadSessionScheduleIndexOptions = {},
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  // The sidebar index only needs schedule metadata/timing/targetSessionId;
  // omit multi-KB prompts/scripts on hosts that support summaryOnly (older hosts ignore it).
  const schedules = normalizeScheduleList(await maker.schedule.list(undefined, { summaryOnly: true }));
  if (maker.schedule.listSidebarIndexRuns) {
    try {
      // Request the opt-in compact projection (active sessions + bounded recent archived,
      // trimmed fields/errorMsg); older Desktop/Host ignores the extra arg and returns full rows.
      return buildLightweightSessionScheduleIndex(
        await (options.includeHistory
          ? maker.schedule.listSidebarIndexRuns()
          : maker.schedule.listSidebarIndexRuns({ compact: true })),
        schedules,
      );
    } catch (error) {
      if (!hasRemoteErrorMarker(error, 'CHANNEL_NOT_ALLOWED')
        && !hasRemoteErrorMarker(error, 'UNSUPPORTED_CAPABILITY')
        && !isHistoryViewUnavailable(error)) throw error;
    }
  }
  // listRuns 逐个串行而非 Promise.all 全并发:device-link 是无优先级的单 WS 管道,
  // N 个背景 listRuns 一齐压上去会把会话打开的关键读(messages / getSession / projection)
  // 挤到队尾(2026-07 实测:并发轮次叠加时 list-runs 均值 8.8s、messages:list 被拖到 6s+)。
  // schedule-index 本就是"晚半拍"的次要数据(见 scheduleIndexDefer 头注释),串行慢一点
  // 无感,但任何时刻最多只占用管道一个槽位,关键读随到随插队。治本(协议级请求优先级)
  // 见 issue #324。
  const pairs: Array<readonly [string, RemoteScheduleRun[]]> = [];
  for (const schedule of schedules) {
    let runs: RemoteScheduleRun[] = [];
    try {
      runs = normalizeScheduleRuns(await maker.schedule.listRuns(schedule.id, SCHEDULE_INDEX_RUN_LIMIT));
    } catch (error) {
      if (options.throwOnTransientRunListError && isTransientRemoteError(error)) throw error;
      // 目标设备熔断 open(DEVICE_UNRESPONSIVE 快速失败):剩余 N-1 个 listRuns 会
      // 同样逐个失败,立即止损。**上抛而不是截断成功**(review P1):把部分索引当
      // 成功返回会被调用方提交并进入 30s 正缓存——首页/详情页拿着不完整徽标还
      // 以为是新鲜数据;上抛让节流层走失败负缓存,熔断恢复后重拉全量。
      // isDeviceUnresponsive 兜住末项竞态(review P1):最后一项的超时恰好凑满
      // 阈值开熔断时,抛的是 INVOKE_TIMEOUT,只看错误码会漏判。
      if (isDeviceUnresponsiveRemoteError(error) || options.isDeviceUnresponsive?.()) {
        throw error;
      }
      runs = [];
    }
    pairs.push([schedule.id, runs] as const);
  }
  return buildSessionScheduleIndex(schedules, new Map(pairs));
}

/**
 * schedule-index 加载的按 key 单飞 + TTL 节流。
 * 触发源(首页 focus、设备 hydrate、schedule 事件推送)高频且互相独立,不节流时每次都
 * 全量重放 1 + N×listRuns(2026-07 实测一晚 360 次 list-runs 拥塞管道)。语义:
 *  - 同 key 在途请求直接复用(单飞);
 *  - 完成后 TTL 内的触发复用上次结果(index 只喂次要徽标,短暂陈旧无感);
 *  - `force`(用户显式操作,如标记已读后的重建)绕过 TTL 立即重拉;
 *  - 失败负缓存:reject 后失败 TTL 内复用同一个 rejected promise,不重放 1+N 批次
 *    (参照 remoteMediaResolveQueue)。旧的「失败即清坑」+ 多触发源交叠,是 2026-07
 *    被控端无响应事故里首页反复全量重放、堆积请求风暴的放大器之一;`force` 照常穿透。
 */
export const SCHEDULE_INDEX_THROTTLE_TTL_MS = 30_000;
/** 失败负缓存时长:窗口内的被动触发直接吃上次失败,不再压请求上管道。 */
export const SCHEDULE_INDEX_FAILURE_TTL_MS = 30_000;

interface ScheduleIndexThrottleEntry {
  at: number;
  promise: Promise<Map<string, RemoteSessionScheduleInfo>>;
  acceptedIndex?: Map<string, RemoteSessionScheduleInfo>;
  pending: boolean;
  invalidated: boolean;
  /** 该轮加载失败的时刻;非 null 表示条目处于负缓存态。 */
  failedAt: number | null;
  /** 失败原因是 DEVICE_UNRESPONSIVE(熔断快速失败);恢复旁路判定用。 */
  failedUnresponsive: boolean;
  /** 失败原因是本机链路问题(NOT_CONNECTED / LINK_NOT_OPEN / BACKPRESSURE);重连全局失效。 */
  failedTransient: boolean;
  /** 失败原因是目标设备离线(DEVICE_OFFLINE);仅该设备 presence 恢复时失效。 */
  failedOffline: boolean;
}

type ScheduleIndexLoad = () => Promise<Map<string, RemoteSessionScheduleInfo>>;

function createScheduleIndexCache() {
  return {
    entries: new Map<string, ScheduleIndexThrottleEntry>(),
    versions: new Map<string, number>(),
    lastRecoveryAt: new Map<string, number>(),
    eventInvalidated: new Set<string>(),
    lastLoadAt: new Map<string, number>(),
    coalesced: new Map<string, {
      promise: ReturnType<ScheduleIndexLoad>;
      start: ScheduleIndexLoad;
      flush: () => void;
      cancel: () => void;
    }>(),
  };
}

const compactScheduleIndexCache = createScheduleIndexCache();
const historyScheduleIndexCache = createScheduleIndexCache();
const scheduleIndexCaches = [compactScheduleIndexCache, historyScheduleIndexCache];
type ScheduleIndexCache = ReturnType<typeof createScheduleIndexCache>;

function scheduleIndexCache(includeHistory = false): ScheduleIndexCache {
  return includeHistory ? historyScheduleIndexCache : compactScheduleIndexCache;
}
/**
 * Sessions the last successful index of each device bound to an automation (target sessions and
 * sessions with runs), with the invalidation version it was loaded under. Lets a task page skip
 * the index scan for an ordinary task. Schedule events keep it current (see
 * noteScheduleEventInIndexCache); any other invalidation (link recovery, offline) makes it unknown.
 */
const scheduleBoundSessionsByDevice = new Map<
  string,
  {
    sessionIds: ReadonlySet<string>;
    failedScheduleIds: ReadonlySet<string>;
    invalidationVersion: number;
  }
>();
// Bumped on every clear (account switch). Invalidation versions restart at 0 after a clear and
// device ids are machine-level, so a scan started before the clear must not record bindings.
let scheduleIndexCacheGeneration = 0;

/**
 * 错误标记匹配:优先结构化 code,兜底 message 文本(review:mobile 各处的
 * 远端错误存在 message-only 形态,如 devices 页按 '[DEVICE_OFFLINE]' 文本
 * 回落判定;只认 code 会让这类失败漏掉分类)。
 */
function hasRemoteErrorMarker(error: unknown, marker: string): boolean {
  if ((error as { code?: unknown } | null | undefined)?.code === marker) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes(marker);
}

/**
 * 本机链路未通(NOT_CONNECTED / LINK_NOT_OPEN / BACKPRESSURE):重连即恢复,重连钩子全局失效。
 * 不含 INVOKE_TIMEOUT——「设备不回包」不是断线,不能被重连钩子清掉;也不含
 * DEVICE_OFFLINE——那是逐设备状态,归 isDeviceOfflineError(review:全局失效
 * 会让 B 设备的任何 rehydrate 反复清掉仍离线的 A 设备的负缓存,止损失效)。
 */
function isLocalLinkDownError(error: unknown): boolean {
  return (
    hasRemoteErrorMarker(error, 'NOT_CONNECTED')
    || hasRemoteErrorMarker(error, 'LINK_NOT_OPEN')
    || hasRemoteErrorMarker(error, 'BACKPRESSURE')
  );
}

/**
 * 目标设备离线(DEVICE_OFFLINE):负缓存只在**该设备**presence 可用时失效
 * (invalidateOfflineScheduleIndexFailureFor,key 即 deviceId)。不认它的话,
 * presence 恢复落在 30s 负缓存窗内,reseed 会吃旧 rejected promise,详情页被
 * 换成空索引且无人补拉(review P1)。
 */
function isDeviceOfflineError(error: unknown): boolean {
  return hasRemoteErrorMarker(error, 'DEVICE_OFFLINE');
}

export function loadSessionScheduleIndexThrottled(
  key: string,
  load: () => Promise<Map<string, RemoteSessionScheduleInfo>>,
  options: { force?: boolean; ttlMs?: number; failureTtlMs?: number; now?: () => number; includeHistory?: boolean; reloadInvalidated?: ScheduleIndexLoad } = {},
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SCHEDULE_INDEX_THROTTLE_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? SCHEDULE_INDEX_FAILURE_TTL_MS;
  const { entries } = scheduleIndexCache(options.includeHistory);
  const existing = entries.get(key);
  if (existing?.pending) {
    if (options.force) existing.invalidated = true;
    // Invalidation can happen after this caller joined (including a blurred
    // initiator cancelling its retry). Recheck on settle so visible waiters
    // re-enter the existing cache with their own load/canStart, still single-flight.
    const reload = options.reloadInvalidated ?? (() => loadSessionScheduleIndexThrottled(key, load, { ...options, force: false }));
    return existing.promise.then(
      (value) => existing.invalidated ? reload() : value,
      (error) => { if (existing.invalidated) return reload(); throw error; },
    );
  }
  if (!options.force && existing) {
    // 熔断恢复旁路(review P1):DEVICE_UNRESPONSIVE 负缓存的存在意义是「open
    // 期间别再压请求」,设备一旦恢复(移出 unresponsive 集合)就立刻失效——
    // 否则熔断关闭触发的 reseed/重载会在失败 TTL 内吃到同一个 rejected
    // promise,把索引替换成空集,且无任何定时器在 TTL 过期后补拉,徽标要等
    // 无关触发源才回来。key 即 deviceId(两处调用方约定,见 devices 页注释)。
    const failedUnresponsiveButRecovered =
      existing.failedAt !== null
      && existing.failedUnresponsive
      && !unresponsiveDevicesStore.has(key);
    const withinTtl = existing.failedAt !== null
      ? now() - existing.failedAt < failureTtlMs
      : now() - existing.at < ttlMs;
    if (withinTtl && !failedUnresponsiveButRecovered) return existing.promise;
  }
  const promise = load();
  const entry: ScheduleIndexThrottleEntry = {
    at: now(),
    promise,
    pending: true,
    invalidated: false,
    failedAt: null,
    failedUnresponsive: false,
    failedTransient: false,
    failedOffline: false,
  };
  entries.set(key, entry);
  promise.then(
    (index) => {
      entry.pending = false;
      if (entry.invalidated) {
        if (entries.get(key) === entry) entries.delete(key);
        return;
      }
      // TTL 语义是「完成后 TTL 内复用」:一轮 load 本身耗时较长(1+N 串行)时,
      // 若从启动时刻起算,可复用窗口会被吃掉大半甚至直接过期(review 反馈)。
      // 成功落定时把基准挪到 resolve 时刻;在途期间的复用由单飞(同一 promise)保证。
      if (entries.get(key) === entry) {
        entry.at = now();
        entry.acceptedIndex = index;
      }
    },
    (error) => {
      entry.pending = false;
      if (entry.invalidated) {
        if (entries.get(key) === entry) entries.delete(key);
        return;
      }
      if (entries.get(key) === entry) {
        entry.failedAt = now();
        // 末项竞态下抛出的是原始 INVOKE_TIMEOUT(见 loadSessionScheduleIndex
        // 注释),此时熔断已 open——补查 store(key 即 deviceId),保证这类失败
        // 同样享受「恢复即旁路」而不是干等 30s TTL。
        entry.failedUnresponsive =
          isDeviceUnresponsiveRemoteError(error) || unresponsiveDevicesStore.has(key);
        // 收窄为真正的本机链路失败(review):isTransientRemoteError 把
        // INVOKE_TIMEOUT(目标不回包)也算 transient,若沿用,重连失效钩子会把
        // 「设备不回包」的负缓存也当断线恢复清掉,削弱止损效果。
        entry.failedTransient = !entry.failedUnresponsive && isLocalLinkDownError(error);
        entry.failedOffline = !entry.failedUnresponsive && isDeviceOfflineError(error);
      }
    },
  );
  return promise;
}

/**
 * 连续链路恢复的冷却窗口:弱网下频繁的 transport-timeout / peer-recovery 重试会在短时间内
 * 多次进入恢复路径。首次恢复(或超过冷却窗的真实重连)照常失效成功缓存以补齐断档推送;
 * 窗口内的重复恢复跳过对成功/在途缓存的反复作废(瞬时断线负缓存仍始终立即清除)。
 */
export const SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS = 15_000;

/**
 * Relay 重连或回前台可能漏过 completed/read 推送,成功缓存也必须重新对账。
 * 由共享恢复入口统一失效,在途扫描仍先结束再合并重拉。普通本机断线负缓存
 * 同时清除;设备离线、熔断和请求超时的负缓存继续走各自的恢复旁路。
 */
export function invalidateScheduleIndexesAfterLinkRecovery(
  deviceId?: string,
  now: () => number = Date.now,
): void {
  const currentTime = now();
  for (const cache of scheduleIndexCaches) {
    const keys = deviceId === undefined
      ? new Set([...cache.entries.keys(), ...cache.eventInvalidated, ...cache.coalesced.keys()])
      : [deviceId];
    for (const key of keys) {
      const entry = cache.entries.get(key);
      if (!entry && !cache.eventInvalidated.has(key) && !cache.coalesced.has(key)) continue;
      if (!entry?.failedTransient) {
        if (entry && entry.failedAt !== null) continue;
        const lastRecoveryAt = cache.lastRecoveryAt.get(key);
        if (lastRecoveryAt !== undefined && currentTime >= lastRecoveryAt
          && currentTime - lastRecoveryAt < SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS) continue;
        cache.lastRecoveryAt.set(key, currentTime);
      }
      invalidateScheduleIndexEntry(cache, key, false);
      cache.coalesced.get(key)?.flush();
    }
  }
}

/**
 * 逐设备失效钩子(review P1):DEVICE_OFFLINE 的负缓存只在该设备 presence
 * 恢复时清除(DeviceLinkContext 的 presence.recovered 分支调用,key 即
 * deviceId)——若挂在全局重连钩子上,别的设备的任何 rehydrate 都会反复清掉
 * 仍离线设备的 30s 负缓存,请求风暴止损失效。
 */
export function invalidateOfflineScheduleIndexFailureFor(deviceId: string): void {
  for (const { entries } of scheduleIndexCaches) {
    const entry = entries.get(deviceId);
    if (entry?.failedOffline) entries.delete(deviceId);
  }
}

export const SCHEDULE_INDEX_EVENT_COALESCE_MS = 15_000;

/**
 * Apply one authoritative schedule event to the shared cache. A run event names the task it binds
 * to, so the binding record stays usable and just learns that task; a schedule definition change
 * (create / edit / rebind / unknown event) or a record that was already stale makes it unknown.
 */
export function noteScheduleEventInIndexCache(
  deviceId: string,
  change: { invalidate: boolean; sessionId: string | null; scheduleListChanged: boolean },
): void {
  if (!deviceId) return;
  const known = scheduleBoundSessionsByDevice.get(deviceId);
  const wasCurrent = known !== undefined
    && known.invalidationVersion === getScheduleIndexInvalidationVersion(deviceId);
  if (change.invalidate) {
    for (const cache of scheduleIndexCaches) invalidateScheduleIndexEntry(cache, deviceId, true);
  }
  if (!known || !wasCurrent || change.scheduleListChanged) return;
  scheduleBoundSessionsByDevice.set(deviceId, {
    sessionIds: change.sessionId && !known.sessionIds.has(change.sessionId)
      ? new Set([...known.sessionIds, change.sessionId])
      : known.sessionIds,
    failedScheduleIds: known.failedScheduleIds,
    invalidationVersion: getScheduleIndexInvalidationVersion(deviceId),
  });
}

export function hasCurrentScheduleIndexRecord(deviceId: string): boolean {
  if (!deviceId) return false;
  const known = scheduleBoundSessionsByDevice.get(deviceId);
  return known !== undefined && known.invalidationVersion === getScheduleIndexInvalidationVersion(deviceId);
}

export function deviceHasFailedScheduleInIndexCache(deviceId: string, scheduleId: string): boolean {
  if (!deviceId || !scheduleId) return false;
  const known = scheduleBoundSessionsByDevice.get(deviceId);
  if (!known || known.invalidationVersion !== getScheduleIndexInvalidationVersion(deviceId)) return true;
  return known.failedScheduleIds.has(scheduleId);
}

export function invalidateScheduleIndexForDevice(deviceId: string): void {
  if (!deviceId) return;
  for (const cache of scheduleIndexCaches) invalidateScheduleIndexEntry(cache, deviceId, false);
}

function invalidateScheduleIndexEntry(cache: ScheduleIndexCache, deviceId: string, byEvent: boolean): void {
  if (byEvent) cache.eventInvalidated.add(deviceId);
  else cache.eventInvalidated.delete(deviceId);
  const entry = cache.entries.get(deviceId);
  if (entry?.pending) entry.invalidated = true;
  else cache.entries.delete(deviceId);
  cache.versions.set(deviceId, (cache.versions.get(deviceId) ?? 0) + 1);
}

/**
 * Offline invalidation generation for consumers that need to reject a stale
 * completion from a request which was already in flight when the device went
 * offline. The generation is monotonic per device and intentionally separate
 * from the TTL cache entry.
 */
export function getScheduleIndexInvalidationVersion(deviceId: string, includeHistory = false): number {
  return scheduleIndexCache(includeHistory).versions.get(deviceId) ?? 0;
}

export function isCurrentSessionScheduleIndex(
  deviceId: string,
  index: Map<string, RemoteSessionScheduleInfo>,
  includeHistory = false,
): boolean {
  return scheduleIndexCache(includeHistory).entries.get(deviceId)?.acceptedIndex === index;
}

/** Clear cache, invalidation generations and binding knowledge (account switch, tests). */
export function clearSessionScheduleIndexCache(): void {
  scheduleIndexCacheGeneration += 1;
  for (const cache of scheduleIndexCaches) {
    cache.entries.clear();
    cache.versions.clear();
    cache.lastRecoveryAt.clear();
    cache.eventInvalidated.clear();
    cache.lastLoadAt.clear();
    for (const pending of cache.coalesced.values()) pending.cancel();
    cache.coalesced.clear();
  }
  scheduleBoundSessionsByDevice.clear();
}

/**
 * Whether opening this task needs the device's schedule index (to mark its runs read and show
 * its failure notice). Only an ordinary task on a device whose current index is known and has
 * no binding for it can skip the scan; automation-created tasks, tasks bound to an automation
 * (including ones a later run event named) and devices without a current record still load it.
 */
export function sessionMayHaveScheduleRuns(
  deviceId: string,
  sessionId: string,
  source?: string | null,
  archived = false,
): boolean {
  if (archived || source === 'scheduler') return true;
  const known = scheduleBoundSessionsByDevice.get(deviceId);
  if (!known || known.invalidationVersion !== getScheduleIndexInvalidationVersion(deviceId)) return true;
  return known.sessionIds.has(sessionId);
}

/** Last confirmed binding for display. An invalidated record still needs a fresh scan. */
export function isSessionBoundToScheduleInIndexCache(
  deviceId: string,
  sessionId: string,
): boolean {
  return scheduleBoundSessionsByDevice.get(deviceId)?.sessionIds.has(sessionId) === true;
}

export function loadDeviceSessionScheduleIndex(
  deviceId: string,
  invoke: RemoteInvoke,
  canStart?: () => boolean,
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  return loadSharedSessionScheduleIndex(deviceId, createMobileMakerTransport({ deviceId, invoke }), canStart, { coalesceEvents: true });
}

export async function loadSharedSessionScheduleIndex(
  deviceId: string,
  maker: Pick<MobileMakerTransport, 'schedule'>,
  canStart: () => boolean = () => true,
  { includeHistory = false, coalesceEvents = includeHistory }: { includeHistory?: boolean; coalesceEvents?: boolean } = {},
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const cache = scheduleIndexCache(includeHistory);
  const cacheGeneration = scheduleIndexCacheGeneration;
  const start = () => loadSessionScheduleIndexThrottled(deviceId, () => {
    if (!canStart()) throw new Error('Schedule index consumer inactive');
    cache.eventInvalidated.delete(deviceId);
    cache.lastLoadAt.set(deviceId, Date.now());
    const invalidationVersion = getScheduleIndexInvalidationVersion(deviceId, includeHistory);
    return withTransientRemoteRetry(() => {
      if (!canStart()) {
        if (cacheGeneration === scheduleIndexCacheGeneration) {
          const entry = cache.entries.get(deviceId);
          if (entry?.pending) entry.invalidated = true;
        }
        throw new Error('Schedule index consumer inactive');
      }
      return loadSessionScheduleIndex(maker, {
        includeHistory,
        throwOnTransientRunListError: true,
        isDeviceUnresponsive: () => unresponsiveDevicesStore.has(deviceId),
      });
    }).then((index) => {
      if (!includeHistory && cacheGeneration === scheduleIndexCacheGeneration
        && invalidationVersion === getScheduleIndexInvalidationVersion(deviceId)) {
        const failedScheduleIds = new Set<string>();
        for (const info of index.values()) {
          if (info.latestFailedRun || info.hasUnreadFailedRun) failedScheduleIds.add(info.scheduleId);
        }
        scheduleBoundSessionsByDevice.set(deviceId, {
          sessionIds: new Set(index.keys()),
          failedScheduleIds,
          invalidationVersion,
        });
      }
      return index;
    });
  }, {
    includeHistory,
    reloadInvalidated: async () => {
      if (cacheGeneration !== scheduleIndexCacheGeneration) throw new Error('Schedule index cache cleared');
      return loadSharedSessionScheduleIndex(deviceId, maker, canStart, { includeHistory, coalesceEvents });
    },
  });

  if (!coalesceEvents) return start();
  const pending = cache.coalesced.get(deviceId);
  if (pending) {
    if (canStart()) pending.start = start;
    return pending.promise;
  }
  const lastLoadAt = cache.lastLoadAt.get(deviceId);
  const elapsed = lastLoadAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - lastLoadAt;
  if (!cache.eventInvalidated.has(deviceId) || elapsed < 0 || elapsed >= SCHEDULE_INDEX_EVENT_COALESCE_MS) {
    return start();
  }

  const entry = { start, flush: () => {}, cancel: () => {} };
  const promise = new Promise<Map<string, RemoteSessionScheduleInfo>>((resolve, reject) => {
    entry.flush = () => {
      clearTimeout(timer);
      const pending = cache.coalesced.get(deviceId);
      cache.coalesced.delete(deviceId);
      void Promise.resolve().then(() => {
        if (cacheGeneration !== scheduleIndexCacheGeneration) throw new Error('Schedule index cache cleared');
        return (pending?.start ?? entry.start)();
      }).then(resolve, reject);
    };
    const timer = setTimeout(entry.flush, SCHEDULE_INDEX_EVENT_COALESCE_MS - elapsed);
    entry.cancel = () => {
      clearTimeout(timer);
      reject(new Error('Schedule index cache cleared'));
    };
  });
  cache.coalesced.set(deviceId, { ...entry, promise });
  return promise;
}

export function invalidateRunningSessionScheduleEntries(
  current: Map<string, RemoteSessionScheduleInfo>,
  sessionIds: Iterable<string>,
): Map<string, RemoteSessionScheduleInfo> {
  let next: Map<string, RemoteSessionScheduleInfo> | null = null;
  for (const sessionId of sessionIds) {
    const info = current.get(sessionId);
    if (!info?.running) continue;
    next ??= new Map(current);
    next.set(sessionId, { ...info, running: false });
  }
  return next ?? current;
}

export function scheduleIndexSessionIdsForDevice(
  sessions: readonly { id: string; deviceLinkDeviceId?: string | null }[],
  deviceId: string,
): string[] {
  return sessions.filter(session => session.deviceLinkDeviceId === deviceId).map(session => session.id);
}

export function replaceSessionScheduleIndexEntries(
  current: Map<string, RemoteSessionScheduleInfo>,
  sessionIds: Iterable<string>,
  next: Map<string, RemoteSessionScheduleInfo>,
): Map<string, RemoteSessionScheduleInfo> {
  const ids = new Set(sessionIds);
  const merged = new Map(current);
  for (const sessionId of ids) merged.delete(sessionId);
  for (const [sessionId, info] of next) {
    if (ids.has(sessionId)) merged.set(sessionId, info);
  }
  return scheduleInfoMapsEqual(current, merged) ? current : merged;
}

export function clearConfirmedScheduleRunReads(
  current: Map<string, RemoteSessionScheduleInfo>,
  sessionId: string,
  markedRunIds: readonly string[],
): Map<string, RemoteSessionScheduleInfo> {
  const info = current.get(sessionId);
  if (!info?.unreadRunIds.length || !markedRunIds.length) return current;
  const marked = new Set(markedRunIds);
  const unreadRunIds = info.unreadRunIds.filter((runId) => !marked.has(runId));
  if (unreadRunIds.length === info.unreadRunIds.length) return current;
  const unreadFailedRunIds = info.unreadFailedRunIds?.filter((runId) => !marked.has(runId));
  const next = new Map(current);
  next.set(sessionId, {
    ...info,
    unreadRunIds,
    unreadFailedRunIds,
    unreadCount: unreadRunIds.length,
    hasUnreadFailedRun: unreadFailedRunIds
      ? unreadFailedRunIds.length > 0
      : unreadRunIds.length > 0 && info.hasUnreadFailedRun,
  });
  return next;
}

function scheduleInfoMapsEqual(
  a: ReadonlyMap<string, RemoteSessionScheduleInfo>,
  b: ReadonlyMap<string, RemoteSessionScheduleInfo>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [sessionId, info] of a) {
    const next = b.get(sessionId);
    if (!next || !scheduleInfoEqual(info, next)) return false;
  }
  return true;
}

function scheduleInfoEqual(a: RemoteSessionScheduleInfo, b: RemoteSessionScheduleInfo): boolean {
  return a.scheduleId === b.scheduleId
    && a.scheduleName === b.scheduleName
    && a.unreadCount === b.unreadCount
    && !!a.hasUnreadFailedRun === !!b.hasUnreadFailedRun
    && stringListsEqual(a.unreadFailedRunIds ?? [], b.unreadFailedRunIds ?? [])
    && a.latestFailedRun?.runId === b.latestFailedRun?.runId
    && a.latestFailedRun?.firedAt === b.latestFailedRun?.firedAt
    && a.latestFailedRun?.finishedAt === b.latestFailedRun?.finishedAt
    && a.latestFailedRun?.scheduleId === b.latestFailedRun?.scheduleId
    && a.latestFailedRun?.scheduleStatus === b.latestFailedRun?.scheduleStatus
    && a.latestFailedRun?.failureKind === b.latestFailedRun?.failureKind
    && a.latestFailedRun?.nextFireAt === b.latestFailedRun?.nextFireAt
    && a.latestFailedRun?.errorMsg === b.latestFailedRun?.errorMsg
    && a.running === b.running
    && a.latestRunAt === b.latestRunAt
    && a.scheduleStatus === b.scheduleStatus
    && a.nextFireAt === b.nextFireAt
    && a.allSchedulesStopped === b.allSchedulesStopped
    && !!a.hasActiveFollowUp === !!b.hasActiveFollowUp
    && stringListsEqual(a.unreadRunIds, b.unreadRunIds);
}

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

export const resetScheduleIndexThrottleForTesting = clearSessionScheduleIndexCache;

/** Existing lightweight host query; never starts the schedule list + per-run scan. */
export async function loadLightweightSessionScheduleIndex(deviceId: string, invoke: RemoteInvoke): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const raw = await invoke<LightweightScheduleSnapshot>(deviceId, 'maker:schedule:list-sidebar-index-runs', [{ compact: true }]);
  return buildLightweightSessionScheduleIndex(raw);
}

type LightweightScheduleSnapshot = { runs?: unknown[]; inflightPolicies?: unknown[] };

function buildLightweightSessionScheduleIndex(raw: LightweightScheduleSnapshot, authoritativeSchedules?: ReturnType<typeof normalizeScheduleList>): Map<string, RemoteSessionScheduleInfo> {
  if (!raw || !Array.isArray(raw.runs)) throw new Error('Invalid schedule index');
  const inflightSessions = new Map<string, string>();
  for (const value of raw.inflightPolicies ?? []) {
    if (!value || typeof value !== 'object') continue;
    const policy = value as Record<string, unknown>;
    if (typeof policy.runId === 'string' && typeof policy.sessionId === 'string') {
      inflightSessions.set(policy.runId, policy.sessionId);
    }
  }
  const schedules = new Map<string, import('@/scheduler/types').RemoteSchedule>();
  const runs = new Map<string, RemoteScheduleRun[]>();
  for (const value of raw.runs) {
    if (!value || typeof value !== 'object') throw new Error('Invalid schedule index row');
    const row = value as Record<string, unknown>;
    if (typeof row.scheduleId !== 'string' || typeof row.runId !== 'string' || typeof row.scheduleName !== 'string') throw new Error('Invalid schedule index row');
    const schedule = normalizeScheduleList([{ id: row.scheduleId, name: row.scheduleName, status: row.scheduleStatus, nextFireAt: row.nextFireAt }])[0];
    // The host omits older running rows' binding to preserve latest ownership.
    // Restore only that missing input; the shared builder still owns binding and recency rules.
    const sessionId = row.sessionId || (row.status === 'running' ? inflightSessions.get(row.runId) : undefined);
    const run = normalizeScheduleRuns([{ ...row, id: row.runId, sessionId }])[0];
    if (!schedule || !run) throw new Error('Invalid schedule index row');
    schedules.set(schedule.id, schedule);
    runs.set(schedule.id, [...(runs.get(schedule.id) ?? []), run]);
  }
  return buildSessionScheduleIndex(authoritativeSchedules ?? [...schedules.values()], runs);
}
