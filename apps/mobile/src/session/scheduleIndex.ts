import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { timedLocalStallWork } from '@/debug/stallWork';
import { isAutomationGeneratedSession } from '@cindy/maker-shared/session-list';
import type { RemoteSession } from '@/session/types';
import { isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { createMobileMakerTransport, type MobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { normalizeScheduleList, normalizeScheduleRuns } from '@/scheduler/scheduleModel';
import type { RemoteSchedule, RemoteScheduleRun } from '@/scheduler/types';
import { buildSessionScheduleIndex, type RemoteSessionScheduleInfo } from '@/session/sessionList';

const SCHEDULE_INDEX_RUN_LIMIT = 50;

type LoadSessionScheduleIndexOptions = {
  includeHistory?: boolean;
  throwOnTransientRunListError?: boolean;
  isDeviceUnresponsive?: () => boolean;
  definitionsDeviceId?: string;
};

export async function loadSessionScheduleIndex(
  maker: Pick<MobileMakerTransport, 'schedule'>,
  options: LoadSessionScheduleIndexOptions = {},
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const definitionsDeviceId = maker.schedule.listSidebarIndexRuns ? options.definitionsDeviceId : undefined;
  const known = definitionsDeviceId ? await loadKnownScheduleDefinitions(maker, definitionsDeviceId) : undefined;
  const schedules = known ?? await loadScheduleDefinitions(maker, definitionsDeviceId);
  if (maker.schedule.listSidebarIndexRuns) {
    try {
      const snapshot = await (options.includeHistory
        ? maker.schedule.listSidebarIndexRuns()
        : maker.schedule.listSidebarIndexRuns({ compact: true })) as LightweightScheduleSnapshot;
      return buildLightweightSessionScheduleIndex(
        snapshot,
        known ? overlayScheduleRowFacts(known, snapshot) : schedules,
      );
    } catch (error) {
      if (!hasRemoteErrorMarker(error, 'CHANNEL_NOT_ALLOWED')
        && !hasRemoteErrorMarker(error, 'UNSUPPORTED_CAPABILITY')
        && !isHistoryViewUnavailable(error)) throw error;
    }
  }
  const pairs: Array<readonly [string, RemoteScheduleRun[]]> = [];
  for (const schedule of schedules) {
    let runs: RemoteScheduleRun[] = [];
    try {
      runs = normalizeScheduleRuns(await maker.schedule.listRuns(schedule.id, SCHEDULE_INDEX_RUN_LIMIT));
    } catch (error) {
      if (options.throwOnTransientRunListError && isTransientRemoteError(error)) throw error;
      if (isDeviceUnresponsiveRemoteError(error) || options.isDeviceUnresponsive?.()) {
        throw error;
      }
      runs = [];
    }
    pairs.push([schedule.id, runs] as const);
  }
  return buildSessionScheduleIndex(schedules, new Map(pairs));
}

export const SCHEDULE_DEFINITIONS_MAX_AGE_MS = 5 * 60_000;
export const SCHEDULE_DEFINITIONS_MAX_REREADS = 8;

interface ScheduleDefinitions {
  loadedAt: number;
  schedules: RemoteSchedule[];
}

const scheduleDefinitionsByDevice = new Map<string, ScheduleDefinitions>();
const scheduleDefinitionVersions = new Map<string, number>();
const changedScheduleMarksByDevice = new Map<string, Map<string, symbol>>();

function reusableScheduleDefinitions(deviceId: string): RemoteSchedule[] | undefined {
  const known = scheduleDefinitionsByDevice.get(deviceId);
  if (!known) return undefined;
  const age = Date.now() - known.loadedAt;
  return age >= 0 && age < SCHEDULE_DEFINITIONS_MAX_AGE_MS ? known.schedules : undefined;
}

function pendingScheduleMarks(deviceId: string): Map<string, symbol> {
  const marks = changedScheduleMarksByDevice.get(deviceId) ?? new Map<string, symbol>();
  changedScheduleMarksByDevice.set(deviceId, marks);
  return marks;
}

function markScheduleDefinitionChanged(deviceId: string, scheduleId: string): void {
  pendingScheduleMarks(deviceId).set(scheduleId, Symbol(scheduleId));
}

function settleScheduleMark(deviceId: string, scheduleId: string, mark: symbol): boolean {
  const marks = changedScheduleMarksByDevice.get(deviceId);
  return marks?.get(scheduleId) === mark && marks.delete(scheduleId);
}

function captureScheduleDefinitionsVersion(deviceId: string): () => boolean {
  const generation = scheduleIndexCacheGeneration;
  const version = scheduleDefinitionVersions.get(deviceId) ?? 0;
  return () => generation === scheduleIndexCacheGeneration
    && version === (scheduleDefinitionVersions.get(deviceId) ?? 0);
}

async function loadScheduleDefinitions(
  maker: Pick<MobileMakerTransport, 'schedule'>,
  deviceId: string | undefined,
): Promise<RemoteSchedule[]> {
  const isCurrent = deviceId ? captureScheduleDefinitionsVersion(deviceId) : undefined;
  const coveredMarks = deviceId ? [...pendingScheduleMarks(deviceId)] : [];
  const schedules = normalizeScheduleList(await maker.schedule.list(undefined, { summaryOnly: true }));
  if (deviceId && isCurrent?.() && !reusableScheduleDefinitions(deviceId)) {
    scheduleDefinitionsByDevice.set(deviceId, { loadedAt: Date.now(), schedules });
    for (const [scheduleId, mark] of coveredMarks) settleScheduleMark(deviceId, scheduleId, mark);
  }
  return schedules;
}

async function loadKnownScheduleDefinitions(
  maker: Pick<MobileMakerTransport, 'schedule'>,
  deviceId: string,
): Promise<RemoteSchedule[] | undefined> {
  const known = reusableScheduleDefinitions(deviceId);
  if (!known) return undefined;
  const marks = [...pendingScheduleMarks(deviceId)];
  if (marks.length === 0) return known;
  if (marks.length > SCHEDULE_DEFINITIONS_MAX_REREADS) {
    forgetScheduleDefinitions(deviceId);
    return undefined;
  }
  const isCurrent = captureScheduleDefinitionsVersion(deviceId);
  for (const [scheduleId, mark] of marks) {
    let schedule: RemoteSchedule | null;
    try {
      schedule = await readScheduleSummary(maker, scheduleId);
    } catch (error) {
      if (isCurrent()) forgetScheduleDefinitions(deviceId);
      if (isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)) throw error;
      return undefined;
    }
    if (!isCurrent()) return undefined;
    if (settleScheduleMark(deviceId, scheduleId, mark)) replaceScheduleDefinition(deviceId, scheduleId, schedule);
  }
  return scheduleDefinitionsByDevice.get(deviceId)?.schedules;
}

const SCHEDULE_SUMMARY_FIELDS = [
  'id', 'name', 'status', 'executionMode', 'source', 'projectConfigId', 'kind', 'cronExpr', 'timezone',
  'recurring', 'manual', 'intervalMs', 'agentKind', 'workspaceKind', 'workingDir', 'targetSessionId',
  'persistentSession', 'silentWhenIdle', 'createdAt', 'updatedAt', 'lastFiredAt', 'lastFinishedAt',
  'nextFireAt', 'expireAt',
] as const satisfies readonly (keyof RemoteSchedule)[];

async function readScheduleSummary(
  maker: Pick<MobileMakerTransport, 'schedule'>,
  scheduleId: string,
): Promise<RemoteSchedule | null> {
  const raw = await maker.schedule.get(scheduleId, { background: true });
  if (raw === null) return null;
  const schedule = normalizeScheduleList([raw])[0];
  if (schedule?.id !== scheduleId) throw new Error('Invalid schedule');
  return {
    ...Object.fromEntries(SCHEDULE_SUMMARY_FIELDS
      .filter(field => schedule[field] !== undefined && schedule[field] !== null)
      .map(field => [field, schedule[field]])),
    summaryOnly: true,
  } as RemoteSchedule;
}

function replaceScheduleDefinition(deviceId: string, scheduleId: string, schedule: RemoteSchedule | null): void {
  const known = scheduleDefinitionsByDevice.get(deviceId);
  if (!known) return;
  const exists = known.schedules.some(item => item.id === scheduleId);
  const schedules = exists
    ? known.schedules.flatMap(item => item.id !== scheduleId ? [item] : schedule ? [schedule] : [])
    : schedule ? [...known.schedules, schedule] : known.schedules;
  scheduleDefinitionsByDevice.set(deviceId, { ...known, schedules });
}

function forgetScheduleDefinitions(deviceId: string): void {
  scheduleDefinitionsByDevice.delete(deviceId);
  changedScheduleMarksByDevice.delete(deviceId);
  scheduleDefinitionVersions.set(deviceId, (scheduleDefinitionVersions.get(deviceId) ?? 0) + 1);
}

function patchScheduleDefinitionTiming(deviceId: string, timing: { scheduleId: string; nextFireAt?: number }): void {
  const { scheduleId, nextFireAt } = timing;
  const known = scheduleDefinitionsByDevice.get(deviceId);
  if (!known || !reusableScheduleDefinitions(deviceId) || pendingScheduleMarks(deviceId).has(scheduleId)) {
    markScheduleDefinitionChanged(deviceId, scheduleId);
    return;
  }
  scheduleDefinitionsByDevice.set(deviceId, {
    ...known,
    schedules: known.schedules.map(schedule => schedule.id === scheduleId ? { ...schedule, nextFireAt } : schedule),
  });
}

function overlayScheduleRowFacts(
  schedules: RemoteSchedule[],
  snapshot: LightweightScheduleSnapshot,
): RemoteSchedule[] {
  const facts = new Map<string, Partial<Pick<RemoteSchedule, 'name' | 'status' | 'nextFireAt'>>>();
  for (const value of Array.isArray(snapshot?.runs) ? snapshot.runs : []) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Record<string, unknown>;
    if (typeof row.scheduleId !== 'string') continue;
    const schedule = normalizeScheduleList([{
      id: row.scheduleId, name: row.scheduleName, status: row.scheduleStatus, nextFireAt: row.nextFireAt,
    }])[0];
    if (!schedule) continue;
    const fact = facts.get(row.scheduleId) ?? { name: schedule.name, status: schedule.status };
    if (row.nextFireAt != null) fact.nextFireAt = schedule.nextFireAt;
    facts.set(row.scheduleId, fact);
  }
  return schedules.map(schedule => {
    const fact = facts.get(schedule.id);
    if (!fact) return schedule;
    return {
      ...schedule,
      ...fact,
      ...(fact.nextFireAt === undefined && fact.status !== 'active' ? { nextFireAt: undefined } : {}),
    };
  });
}

export const SCHEDULE_INDEX_THROTTLE_TTL_MS = 30_000;
export const SCHEDULE_INDEX_FAILURE_TTL_MS = 30_000;

interface ScheduleIndexThrottleEntry {
  at: number;
  promise: Promise<Map<string, RemoteSessionScheduleInfo>>;
  acceptedIndex?: Map<string, RemoteSessionScheduleInfo>;
  pending: boolean;
  invalidated: boolean;
  failedAt: number | null;
  failedUnresponsive: boolean;
  failedTransient: boolean;
  failedOffline: boolean;
}

type ScheduleIndexLoad = () => Promise<Map<string, RemoteSessionScheduleInfo>>;
type ScheduleIndexTaskRunner = <T>(task: () => Promise<T>) => Promise<T>;
type ScheduleIndexThrottleOptions = {
  force?: boolean; ttlMs?: number; failureTtlMs?: number; now?: () => number;
  includeHistory?: boolean; reloadInvalidated?: ScheduleIndexLoad; run?: ScheduleIndexTaskRunner;
  deferStart?: () => ReturnType<ScheduleIndexLoad> | undefined;
};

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
const scheduleBoundSessionsByDevice = new Map<
  string,
  {
    sessionIds: ReadonlySet<string>;
    failedScheduleIds: ReadonlySet<string>;
    invalidationVersion: number;
  }
>();
let scheduleIndexCacheGeneration = 0;

function hasRemoteErrorMarker(error: unknown, marker: string): boolean {
  if ((error as { code?: unknown } | null | undefined)?.code === marker) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes(marker);
}

function isLocalLinkDownError(error: unknown): boolean {
  return (
    hasRemoteErrorMarker(error, 'NOT_CONNECTED')
    || hasRemoteErrorMarker(error, 'LINK_NOT_OPEN')
    || hasRemoteErrorMarker(error, 'BACKPRESSURE')
  );
}

function isDeviceOfflineError(error: unknown): boolean {
  return hasRemoteErrorMarker(error, 'DEVICE_OFFLINE');
}

export function loadSessionScheduleIndexThrottled(
  key: string,
  load: ScheduleIndexLoad,
  options: ScheduleIndexThrottleOptions = {},
): ReturnType<ScheduleIndexLoad> {
  const reuse = () => reuseScheduleIndexThrottleEntry(key, load, options);
  const start = () => startScheduleIndexThrottleEntry(key, load, options);
  return reuse() ?? (options.run
    ? options.run(async () => ({ index: reuse() ?? options.deferStart?.() ?? await start() })).then(({ index }) => index)
    : start());
}

function reuseScheduleIndexThrottleEntry(
  key: string,
  load: ScheduleIndexLoad,
  options: ScheduleIndexThrottleOptions,
): ReturnType<ScheduleIndexLoad> | undefined {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SCHEDULE_INDEX_THROTTLE_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? SCHEDULE_INDEX_FAILURE_TTL_MS;
  const { entries } = scheduleIndexCache(options.includeHistory);
  const existing = entries.get(key);
  if (existing?.pending) {
    if (options.force) existing.invalidated = true;
    const reload = options.reloadInvalidated ?? (() => loadSessionScheduleIndexThrottled(key, load, { ...options, force: false }));
    return existing.promise.then(
      (value) => existing.invalidated ? reload() : value,
      (error) => { if (existing.invalidated) return reload(); throw error; },
    );
  }
  if (!options.force && existing) {
    const failedUnresponsiveButRecovered =
      existing.failedAt !== null
      && existing.failedUnresponsive
      && !unresponsiveDevicesStore.has(key);
    const withinTtl = existing.failedAt !== null
      ? now() - existing.failedAt < failureTtlMs
      : now() - existing.at < ttlMs;
    if (withinTtl && !failedUnresponsiveButRecovered) return existing.promise;
  }
  return undefined;
}

function startScheduleIndexThrottleEntry(
  key: string,
  load: ScheduleIndexLoad,
  options: Pick<ScheduleIndexThrottleOptions, 'now' | 'includeHistory'>,
): ReturnType<ScheduleIndexLoad> {
  const now = options.now ?? Date.now;
  const { entries } = scheduleIndexCache(options.includeHistory);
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
        entry.failedUnresponsive =
          isDeviceUnresponsiveRemoteError(error) || unresponsiveDevicesStore.has(key);
        entry.failedTransient = !entry.failedUnresponsive && isLocalLinkDownError(error);
        entry.failedOffline = !entry.failedUnresponsive && isDeviceOfflineError(error);
      }
    },
  );
  return promise;
}

export const SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS = 15_000;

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
        if (entry && entry.failedAt !== null) {
          forgetScheduleDefinitions(key);
          continue;
        }
        const lastRecoveryAt = cache.lastRecoveryAt.get(key);
        if (lastRecoveryAt !== undefined && currentTime >= lastRecoveryAt
          && currentTime - lastRecoveryAt < SCHEDULE_INDEX_RECOVERY_COOLDOWN_MS) continue;
        cache.lastRecoveryAt.set(key, currentTime);
      }
      forgetScheduleDefinitions(key);
      invalidateScheduleIndexEntry(cache, key, false);
      cache.coalesced.get(key)?.flush();
    }
  }
}

export function invalidateOfflineScheduleIndexFailureFor(deviceId: string): void {
  for (const { entries } of scheduleIndexCaches) {
    const entry = entries.get(deviceId);
    if (!entry?.failedOffline) continue;
    entries.delete(deviceId);
    forgetScheduleDefinitions(deviceId);
  }
}

export const SCHEDULE_INDEX_EVENT_COALESCE_MS = 15_000;

export function noteScheduleEventInIndexCache(
  deviceId: string,
  change: {
    invalidate: boolean;
    sessionId: string | null;
    scheduleListChanged: boolean;
    definitionsUnchanged?: boolean;
    changedScheduleId?: string;
    timing?: { scheduleId: string; nextFireAt?: number };
  },
): void {
  if (!deviceId) return;
  if (change.scheduleListChanged && !change.definitionsUnchanged) {
    if (change.changedScheduleId) markScheduleDefinitionChanged(deviceId, change.changedScheduleId);
    else forgetScheduleDefinitions(deviceId);
  } else if (change.timing) patchScheduleDefinitionTiming(deviceId, change.timing);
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
  forgetScheduleDefinitions(deviceId);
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

export function clearSessionScheduleIndexCache(): void {
  scheduleIndexCacheGeneration += 1;
  scheduleDefinitionsByDevice.clear();
  scheduleDefinitionVersions.clear();
  changedScheduleMarksByDevice.clear();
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

export function isSessionBoundToScheduleInIndexCache(
  deviceId: string,
  sessionId: string,
): boolean {
  return scheduleBoundSessionsByDevice.get(deviceId)?.sessionIds.has(sessionId) === true;
}

export function archivedPageNeedsScheduleHistory(
  deviceId: string,
  sessionIds: readonly string[],
  sessions: readonly RemoteSession[],
): boolean {
  const page = new Set(sessionIds);
  return sessions.some(session => session.deviceLinkDeviceId === deviceId && page.has(session.id)
    && isAutomationGeneratedSession(session) && session.archivedSchedule === undefined);
}

type ScheduleIndexReadOptions = { includeHistory?: boolean; explicitRefresh?: boolean; run?: ScheduleIndexTaskRunner };

export function loadDeviceSessionScheduleIndex(
  deviceId: string,
  invoke: RemoteInvoke,
  canStart?: () => boolean,
  options?: ScheduleIndexReadOptions,
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  return loadSharedSessionScheduleIndex(
    deviceId,
    createMobileMakerTransport({ deviceId, invoke }),
    canStart,
    { ...options, coalesceEvents: true },
  );
}

export async function loadSharedSessionScheduleIndex(
  deviceId: string,
  maker: Pick<MobileMakerTransport, 'schedule'>,
  canStart: () => boolean = () => true,
  { includeHistory = false, coalesceEvents = includeHistory, explicitRefresh = false, run }: ScheduleIndexReadOptions & { coalesceEvents?: boolean } = {},
): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const cache = scheduleIndexCache(includeHistory);
  const cacheGeneration = scheduleIndexCacheGeneration;
  const assertCanStart = () => {
    if (cacheGeneration !== scheduleIndexCacheGeneration) throw new Error('Schedule index cache cleared');
    if (!canStart()) throw new Error('Schedule index consumer inactive');
  };
  const start = () => loadSessionScheduleIndexThrottled(deviceId, () => {
    assertCanStart();
    cache.eventInvalidated.delete(deviceId);
    cache.lastLoadAt.set(deviceId, Date.now());
    const invalidationVersion = getScheduleIndexInvalidationVersion(deviceId, includeHistory);
    return withTransientRemoteRetry(() => {
      if (cacheGeneration !== scheduleIndexCacheGeneration) throw new Error('Schedule index cache cleared');
      if (!canStart()) {
        const entry = cache.entries.get(deviceId);
        if (entry?.pending) entry.invalidated = true;
        throw new Error('Schedule index consumer inactive');
      }
      return loadSessionScheduleIndex(maker, {
        includeHistory,
        definitionsDeviceId: deviceId,
        throwOnTransientRunListError: true,
        isDeviceUnresponsive: () => unresponsiveDevicesStore.has(deviceId),
      });
    }).then((index) => {
      if (!includeHistory && cacheGeneration === scheduleIndexCacheGeneration
        && invalidationVersion === getScheduleIndexInvalidationVersion(deviceId)) {
        const failedScheduleIds = new Set<string>();
        for (const info of index.values()) {
          if (info.failedScheduleIds?.length) {
            for (const id of info.failedScheduleIds) failedScheduleIds.add(id);
          }
          if (info.latestFailedRun?.scheduleId) {
            failedScheduleIds.add(info.latestFailedRun.scheduleId);
          }
          if (info.hasUnreadFailedRun || (info.latestFailedRun && !info.latestFailedRun.scheduleId)) {
            failedScheduleIds.add(info.scheduleId);
          }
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
    run: run && ((task) => run(() => {
      assertCanStart();
      return task();
    })),
    deferStart: () => {
      if (explicitRefresh) {
        const pending = cache.coalesced.get(deviceId);
        if (pending) {
          pending.start = start;
          pending.flush();
        }
        return undefined;
      }
      return coalesce();
    },
    reloadInvalidated: async () => {
      if (cacheGeneration !== scheduleIndexCacheGeneration) throw new Error('Schedule index cache cleared');
      return read();
    },
  });

  function coalesce(): ReturnType<ScheduleIndexLoad> | undefined {
    if (!coalesceEvents && !explicitRefresh) return undefined;
    const pending = cache.coalesced.get(deviceId);
    if (pending) {
      if (canStart()) {
        pending.start = start;
        if (explicitRefresh) pending.flush();
      }
      return pending.promise;
    }
    const lastLoadAt = cache.lastLoadAt.get(deviceId);
    const elapsed = lastLoadAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - lastLoadAt;
    if (explicitRefresh || !cache.eventInvalidated.has(deviceId) || elapsed < 0 || elapsed >= SCHEDULE_INDEX_EVENT_COALESCE_MS) {
      return undefined;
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

  function read(): Promise<Map<string, RemoteSessionScheduleInfo>> {
    return coalesce() ?? start();
  }

  if (explicitRefresh) {
    if (!canStart()) throw new Error('Schedule index consumer inactive');
    invalidateScheduleIndexEntry(cache, deviceId, false);
  }
  return read();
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
    next.set(sessionId, { ...info, running: false, runningBeforeOffline: true });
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

export function restoreSessionScheduleIndexEntries(
  current: Map<string, RemoteSessionScheduleInfo>,
  restored: Readonly<Record<string, RemoteSessionScheduleInfo>> = {},
): Map<string, RemoteSessionScheduleInfo> {
  const missing = Object.entries(restored).filter(([sessionId]) => !current.has(sessionId));
  return missing.length > 0 ? new Map([...current, ...missing]) : current;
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
    && stringListsEqual(a.failedScheduleIds ?? [], b.failedScheduleIds ?? [])
    && a.latestFailedRun?.runId === b.latestFailedRun?.runId
    && a.latestFailedRun?.firedAt === b.latestFailedRun?.firedAt
    && a.latestFailedRun?.finishedAt === b.latestFailedRun?.finishedAt
    && a.latestFailedRun?.scheduleId === b.latestFailedRun?.scheduleId
    && a.latestFailedRun?.scheduleStatus === b.latestFailedRun?.scheduleStatus
    && a.latestFailedRun?.preRunBlocked === b.latestFailedRun?.preRunBlocked
    && a.latestFailedRun?.scheduleName === b.latestFailedRun?.scheduleName
    && a.latestFailedRun?.precheckContext?.code === b.latestFailedRun?.precheckContext?.code
    && a.latestFailedRun?.precheckContext?.script === b.latestFailedRun?.precheckContext?.script
    && a.latestFailedRun?.precheckContext?.failures === b.latestFailedRun?.precheckContext?.failures
    && a.latestFailedRun?.failureKind === b.latestFailedRun?.failureKind
    && a.latestFailedRun?.nextFireAt === b.latestFailedRun?.nextFireAt
    && a.latestFailedRun?.errorMsg === b.latestFailedRun?.errorMsg
    && a.running === b.running
    && !!a.runningBeforeOffline === !!b.runningBeforeOffline
    && a.latestRunAt === b.latestRunAt
    && a.scheduleStatus === b.scheduleStatus
    && a.nextFireAt === b.nextFireAt
    && a.allSchedulesStopped === b.allSchedulesStopped
    && !!a.hasActiveFollowUp === !!b.hasActiveFollowUp
    && autoRunsEqual(a.autoRuns ?? [], b.autoRuns ?? [])
    && stringListsEqual(a.unreadRunIds, b.unreadRunIds);
}

function autoRunsEqual(
  a: NonNullable<RemoteSessionScheduleInfo['autoRuns']>,
  b: NonNullable<RemoteSessionScheduleInfo['autoRuns']>,
): boolean {
  return a.length === b.length
    && a.every((run, index) => run.scheduleId === b[index].scheduleId && run.nextFireAt === b[index].nextFireAt);
}

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

export const resetScheduleIndexThrottleForTesting = clearSessionScheduleIndexCache;

export async function loadLightweightSessionScheduleIndex(deviceId: string, invoke: RemoteInvoke): Promise<Map<string, RemoteSessionScheduleInfo>> {
  const raw = await invoke<LightweightScheduleSnapshot>(deviceId, 'maker:schedule:list-sidebar-index-runs', [{ compact: true }]);
  return buildLightweightSessionScheduleIndex(raw);
}

type LightweightScheduleSnapshot = { runs?: unknown[]; inflightPolicies?: unknown[] };

const buildLightweightSessionScheduleIndex = timedLocalStallWork('schedule_index', function (
  raw: LightweightScheduleSnapshot,
  authoritativeSchedules?: ReturnType<typeof normalizeScheduleList>,
): Map<string, RemoteSessionScheduleInfo> {
  if (!raw || !Array.isArray(raw.runs)) throw new Error('Invalid schedule index');
  const inflightSessions = new Map<string, string>();
  for (const value of raw.inflightPolicies ?? []) {
    if (!value || typeof value !== 'object') continue;
    const policy = value as Record<string, unknown>;
    if (typeof policy.runId === 'string' && typeof policy.sessionId === 'string') {
      inflightSessions.set(policy.runId, policy.sessionId);
    }
  }
  const schedules = new Map<string, RemoteSchedule>();
  const runs = new Map<string, RemoteScheduleRun[]>();
  for (const value of raw.runs) {
    if (!value || typeof value !== 'object') throw new Error('Invalid schedule index row');
    const row = value as Record<string, unknown>;
    if (typeof row.scheduleId !== 'string' || typeof row.runId !== 'string' || typeof row.scheduleName !== 'string') throw new Error('Invalid schedule index row');
    const schedule = normalizeScheduleList([{ id: row.scheduleId, name: row.scheduleName, status: row.scheduleStatus, nextFireAt: row.nextFireAt }])[0];
    const sessionId = row.sessionId || (row.status === 'running' ? inflightSessions.get(row.runId) : undefined);
    const run = normalizeScheduleRuns([{ ...row, id: row.runId, sessionId }])[0];
    if (!schedule || !run) throw new Error('Invalid schedule index row');
    schedules.set(schedule.id, schedule);
    runs.set(schedule.id, [...(runs.get(schedule.id) ?? []), run]);
  }
  return buildSessionScheduleIndex(authoritativeSchedules ?? [...schedules.values()], runs);
});
