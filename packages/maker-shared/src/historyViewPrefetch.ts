import {
  historyDetailRevision,
  historyViewLimit,
  historyWorkSummaries,
  isHistoryViewUnavailable,
  retainHistoryViewPrefix,
  stitchHistoryWindows,
  HISTORY_EARLIER_WINDOW_LIMIT,
  type HistoryMessageSource,
  type HistoryViewLimit,
  type HistoryViewPage,
} from './historyView.js';
import { historyLoadedItems, historyViewErrorCode, type HistoryViewSnapshot, type HistoryWorkDetailState } from './historyViewController.js';
import { historyViewEndMs } from './historyViewHandoff.js';

export const HISTORY_PREFETCH_SESSION_LIMIT = 5;
export const HISTORY_PREFETCH_SESSION_COOLDOWN_MS = 5 * 60_000;
export const HISTORY_PREFETCH_DEVICE_COOLDOWN_MS = 5 * 60_000;
const HISTORY_PREFETCH_NEGATIVE_CACHE_MAX_ENTRIES = 128;

const PREFETCH_DEVICE_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'UNSUPPORTED_CAPABILITY',
  'ACCESS_REVOKED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'REMOTE_DISABLED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'DEVICE_LINK_CONTROL_DISABLED',
  'VERSION_MISMATCH',
  'DEVICE_LINK_VERSION_MISMATCH',
  'METHOD_NOT_FOUND',
]);

const PREFETCH_SESSION_TERMINAL_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'AUTHORIZATION_REQUIRED',
  'INVALID_PARAMS',
  'INVALID_ARGUMENT',
]);

function readRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (
    error
    && typeof error === 'object'
    && 'message' in error
    && typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }
  return String(error ?? '');
}

export function extractRemoteHistoryError(error: unknown): { code: string; message: string } {
  const rawMessage = readRawErrorMessage(error);
  const directCode = historyViewErrorCode(error);
  if (directCode !== 'IPC_ERROR' && directCode !== 'UNKNOWN') {
    return { code: directCode, message: rawMessage };
  }
  const stripped = rawMessage
    .replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '')
    .trimStart();
  const unwrapped = stripped.startsWith('[IPC_ERROR]')
    ? stripped.slice('[IPC_ERROR]'.length).trimStart()
    : stripped;
  const innerCode = historyViewErrorCode(unwrapped);
  if (innerCode !== 'UNKNOWN' && innerCode !== 'IPC_ERROR') {
    return { code: innerCode, message: unwrapped };
  }
  return { code: directCode, message: rawMessage };
}

export type HistoryPrefetchFailureKind =
  | 'session-limit'
  | 'session-terminal'
  | 'device-unsupported'
  | 'session-transient'
  | 'transient';

export interface HistoryPrefetchFailure {
  kind: HistoryPrefetchFailureKind;
  code: string;
  reason?: HistoryViewLimit;
}

export function classifyHistoryPrefetchError(error: unknown): HistoryPrefetchFailure {
  const { code, message } = extractRemoteHistoryError(error);
  const reason = historyViewLimit(error) ?? historyViewLimit(message);
  if (reason) {
    return { kind: 'session-limit', code, reason };
  }
  if (code === 'NOT_FOUND' && message.includes('History range changed')) {
    return { kind: 'session-transient', code };
  }
  if (
    PREFETCH_DEVICE_UNSUPPORTED_CODES.has(code)
    || isHistoryViewUnavailable(error)
    || (code === 'NOT_FOUND' && /no (?:local ipc )?handler|not registered/i.test(message))
  ) {
    return { kind: 'device-unsupported', code };
  }
  if (PREFETCH_SESSION_TERMINAL_CODES.has(code)) {
    return { kind: 'session-terminal', code };
  }
  return { kind: 'transient', code };
}

export interface HistoryPrefetchNegativeCacheOptions {
  sessionTtlMs?: number;
  deviceTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface HistoryPrefetchNegativeRecordOptions {
  ttlMs?: number;
  isValid?: () => boolean;
  now?: number;
}

export interface HistoryPrefetchNegativeCache {
  begin(): number;
  isDeviceActive(deviceId: string, currentNow?: number): boolean;
  isSessionActive(deviceId: string, sessionId: string, currentNow?: number): boolean;
  recordDevice(deviceId: string, since: number, options?: HistoryPrefetchNegativeRecordOptions): boolean;
  recordSession(
    deviceId: string,
    sessionId: string,
    since: number,
    options?: HistoryPrefetchNegativeRecordOptions,
  ): boolean;
  noteTransientFailure(deviceId: string, code: string, since?: number): boolean;
  clearSession(deviceId: string, sessionId: string): void;
  clearDeviceCapability(deviceId: string): void;
  clearDevice(deviceId: string): void;
  clear(): void;
}

export function createHistoryPrefetchNegativeCache(
  options?: HistoryPrefetchNegativeCacheOptions,
): HistoryPrefetchNegativeCache {
  const defaultSessionTtlMs = options?.sessionTtlMs ?? HISTORY_PREFETCH_SESSION_COOLDOWN_MS;
  const defaultDeviceTtlMs = options?.deviceTtlMs ?? HISTORY_PREFETCH_DEVICE_COOLDOWN_MS;
  const maxEntries = Math.max(1, options?.maxEntries ?? HISTORY_PREFETCH_NEGATIVE_CACHE_MAX_ENTRIES);
  const now = options?.now ?? Date.now;

  const deviceEntries = new Map<string, { until: number; isValid?: () => boolean }>();
  const sessionEntries = new Map<string, { deviceId: string; until: number; isValid?: () => boolean }>();
  const transientFailureCode = new Map<string, string>();
  const deviceAllFence = new Map<string, number>();
  const deviceCapabilityFence = new Map<string, number>();
  const sessionFence = new Map<string, number>();
  let globalFence = 0;
  let seq = 0;

  const sessionKey = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);

  const trimMap = <K, V>(map: Map<K, V>) => {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const setFence = (map: Map<string, number>, key: string, value: number) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.entries().next().value;
      if (!oldest) break;
      map.delete(oldest[0]);
      if (oldest[1] > globalFence) globalFence = oldest[1];
    }
  };

  const effectiveDeviceFence = (deviceId: string): number => Math.max(
    globalFence,
    deviceAllFence.get(deviceId) ?? 0,
    deviceCapabilityFence.get(deviceId) ?? 0,
  );

  const effectiveSessionFence = (deviceId: string, sessionId: string): number => Math.max(
    globalFence,
    deviceAllFence.get(deviceId) ?? 0,
    sessionFence.get(sessionKey(deviceId, sessionId)) ?? 0,
  );

  const isDeviceActive = (deviceId: string, currentNow = now()): boolean => {
    const entry = deviceEntries.get(deviceId);
    if (!entry) return false;
    if (currentNow >= entry.until || (entry.isValid && !entry.isValid())) {
      deviceEntries.delete(deviceId);
      return false;
    }
    deviceEntries.delete(deviceId);
    deviceEntries.set(deviceId, entry);
    return true;
  };

  const isSessionActive = (deviceId: string, sessionId: string, currentNow = now()): boolean => {
    const key = sessionKey(deviceId, sessionId);
    const entry = sessionEntries.get(key);
    if (!entry) return false;
    if (currentNow >= entry.until || (entry.isValid && !entry.isValid())) {
      sessionEntries.delete(key);
      return false;
    }
    sessionEntries.delete(key);
    sessionEntries.set(key, entry);
    return true;
  };

  return {
    begin(): number {
      return seq;
    },
    isDeviceActive,
    isSessionActive,
    recordDevice(deviceId, since, recordOptions): boolean {
      if (since < effectiveDeviceFence(deviceId)) return false;
      if (recordOptions?.isValid && !recordOptions.isValid()) return false;
      const currentNow = recordOptions?.now ?? now();
      const wasActive = isDeviceActive(deviceId, currentNow);
      deviceEntries.delete(deviceId);
      deviceEntries.set(deviceId, {
        until: currentNow + (recordOptions?.ttlMs ?? defaultDeviceTtlMs),
        isValid: recordOptions?.isValid,
      });
      trimMap(deviceEntries);
      return !wasActive;
    },
    recordSession(deviceId, sessionId, since, recordOptions): boolean {
      if (since < effectiveSessionFence(deviceId, sessionId)) return false;
      if (recordOptions?.isValid && !recordOptions.isValid()) return false;
      const currentNow = recordOptions?.now ?? now();
      const wasActive = isSessionActive(deviceId, sessionId, currentNow);
      const key = sessionKey(deviceId, sessionId);
      sessionEntries.delete(key);
      sessionEntries.set(key, {
        deviceId,
        until: currentNow + (recordOptions?.ttlMs ?? defaultSessionTtlMs),
        isValid: recordOptions?.isValid,
      });
      trimMap(sessionEntries);
      return !wasActive;
    },
    noteTransientFailure(deviceId, code, since): boolean {
      if (since !== undefined && since < effectiveDeviceFence(deviceId)) return false;
      if (transientFailureCode.get(deviceId) === code) return false;
      transientFailureCode.delete(deviceId);
      transientFailureCode.set(deviceId, code);
      trimMap(transientFailureCode);
      return true;
    },
    clearSession(deviceId, sessionId): void {
      const key = sessionKey(deviceId, sessionId);
      sessionEntries.delete(key);
      setFence(sessionFence, key, ++seq);
    },
    clearDeviceCapability(deviceId): void {
      deviceEntries.delete(deviceId);
      transientFailureCode.delete(deviceId);
      setFence(deviceCapabilityFence, deviceId, ++seq);
    },
    clearDevice(deviceId): void {
      deviceEntries.delete(deviceId);
      transientFailureCode.delete(deviceId);
      for (const [key, entry] of sessionEntries) {
        if (entry.deviceId === deviceId) sessionEntries.delete(key);
      }
      setFence(deviceAllFence, deviceId, ++seq);
    },
    clear(): void {
      deviceEntries.clear();
      sessionEntries.clear();
      transientFailureCode.clear();
      deviceAllFence.clear();
      deviceCapabilityFence.clear();
      sessionFence.clear();
      globalFence = ++seq;
    },
  };
}

export interface HistoryPrefetchRequest { recent: boolean; targets: Set<string> }

export function mergeHistoryPrefetchRequest(
  previous: HistoryPrefetchRequest | undefined, targets?: ReadonlySet<string>, recent = targets === undefined,
): HistoryPrefetchRequest {
  return { recent: recent || previous?.recent === true, targets: new Set([...previous?.targets ?? [], ...targets ?? []]) };
}

export interface HistoryPrefetchSession {
  id: string;
  updatedAt: string;
  activeTurnStartedAt?: number | null;
  lastTurnEndedAt?: number | null;
}

export function historyTurnEnded(previous: { lastTurnEndedAt?: number | null }, patch: { lastTurnEndedAt?: unknown }): boolean {
  return typeof patch.lastTurnEndedAt === 'number' && Number.isFinite(patch.lastTurnEndedAt)
    && patch.lastTurnEndedAt > (previous.lastTurnEndedAt ?? 0);
}

function isTurnRunning(session: HistoryPrefetchSession): boolean {
  return typeof session.activeTurnStartedAt === 'number'
    && session.activeTurnStartedAt > (session.lastTurnEndedAt ?? 0);
}

function activityMs(session: HistoryPrefetchSession): number {
  return Math.max(Date.parse(session.updatedAt) || 0, session.lastTurnEndedAt ?? 0, session.activeTurnStartedAt ?? 0);
}

export function historyPrefetchVersion(session: HistoryPrefetchSession): string | undefined {
  return isTurnRunning(session) ? undefined : String(activityMs(session));
}

export function selectHistoryPrefetchSessions<S extends HistoryPrefetchSession>(
  sessions: readonly S[],
  options: { eligible(session: S): boolean; prefetchedAt(sessionId: string): string | undefined; limit?: number; targets?: ReadonlySet<string> },
): S[] {
  const rank = (session: S) => isTurnRunning(session) ? Number.POSITIVE_INFINITY : activityMs(session);
  return sessions
    .filter((session) => activityMs(session) > 0 && options.eligible(session))
    .sort((a, b) => rank(b) - rank(a) || activityMs(b) - activityMs(a))
    .filter((session, index) => index < (options.limit ?? HISTORY_PREFETCH_SESSION_LIMIT)
      || (options.targets?.has(session.id) && !isTurnRunning(session)))
    .filter((session) => {
      const version = historyPrefetchVersion(session);
      return version === undefined || options.prefetchedAt(session.id) !== version;
    });
}

export function historySnapshotCovers<T extends HistoryMessageSource>(
  snapshot: Pick<HistoryViewSnapshot<T>, 'items'> | null | undefined,
  session: HistoryPrefetchSession,
): boolean {
  return !!snapshot && !isTurnRunning(session) && historyViewEndMs(snapshot) >= activityMs(session);
}

export function historySnapshotFromPage<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>,
  previous: HistoryViewSnapshot<T> | null | undefined,
  options?: { keepEarlier?: boolean },
): HistoryViewSnapshot<T> {
  const { page: retained, windows } = previous && options?.keepEarlier
    ? stitchHistoryWindows(page, [...(previous.earlier?.windows ?? []),
      { items: previous.items, hasMore: previous.hasMore, nextCursor: previous.nextCursor }])
    : { page: retainHistoryViewPrefix(page, previous), windows: [] };
  const earlier = windows.length
    ? { windows: windows.slice(-HISTORY_EARLIER_WINDOW_LIMIT), loading: false } : undefined;
  const details = new Map<string, HistoryWorkDetailState<T>>();
  const expanded = new Set<string>();
  for (const summary of historyWorkSummaries(historyLoadedItems({ items: retained.items, earlier }))) {
    const detail = previous?.details.get(summary.key);
    if (!detail?.complete || detail.loading || detail.error
      || detail.revision !== historyDetailRevision(summary)) continue;
    details.set(summary.key, detail);
    if (previous?.expanded.has(summary.key)) expanded.add(summary.key);
  }
  return {
    items: retained.items, details, expanded, nextCursor: retained.nextCursor, hasMore: retained.hasMore,
    loading: false, ready: true, error: null,
    ...(earlier ? { earlier } : {}),
  };
}

export function historySnapshotForCache<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>,
  previous: HistoryViewSnapshot<T> | null | undefined,
  fits: (snapshot: HistoryViewSnapshot<T>) => boolean,
  latestPage: HistoryViewPage<T> = page,
): HistoryViewSnapshot<T> | null {
  const merged = historySnapshotFromPage(page, previous);
  if (fits(merged)) return merged;
  const withoutCollapsed = (snapshot: HistoryViewSnapshot<T>): HistoryViewSnapshot<T> => ({
    ...snapshot, details: new Map([...snapshot.details].filter(([key]) => snapshot.expanded.has(key))),
  });
  const expandedOnly = withoutCollapsed(merged);
  if (fits(expandedOnly)) return expandedOnly;
  const latest = withoutCollapsed(historySnapshotFromPage(latestPage, previous ? { ...previous, items: [] } : null));
  if (fits(latest)) return latest;
  const folded = { ...latest, details: new Map<string, HistoryWorkDetailState<T>>(), expanded: new Set<string>() };
  return fits(folded) ? folded : null;
}
