import {
  isDeterministicRemoteRefusalError,
  isScopedPeer,
  isTransientPeerUnreachableError,
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
} from '@cindy/device-link';
import {
  parsePrRefsChangedPayload,
  parsePushedPrStatusResult,
  remotePrStatuses,
  prStatusQuery,
  redactSensitiveText,
  type PrIdentity,
} from '@cindy/maker-shared';
import {
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import {
  areAllTaskPrsMerged,
  CHAT_LINK_HOVER_SESSION_BUCKET,
  prStatusKey,
  MAX_STATUS_BATCH,
  MAX_STATUS_QUERIES,
  MAX_TASK_STATUS_QUERIES,
  PR_STATUS_REFRESH_INTERVAL_MS,
} from '@/lib/prStatus';
import { useAuth } from '@/contexts/AuthContext';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { isRemoteDeviceMarkedDisconnected } from '@/features/device-link/remoteProjectsStore';
import { createDeviceLanes } from '@/lib/deviceLane';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { getNativeWindowHidden, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { createLogger } from '@/lib/logger';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import { extractRemoteOptionalReadMiss } from '@/utils/ipcError';

const log = createLogger('PrRefsContext');
const REMOTE_PR_REFS_CHANNEL = 'git-context:pr-refs:list';
const MAX_LOCAL_REF_READS = 8;
const LOCAL_LIST_ALL_RETRY_BASE_MS = 2_000;
const LOCAL_LIST_ALL_RETRY_MAX_MS = 60_000;
const LOCAL_OVERLOAD_BACKOFF_BASE_MS = 2_000;
const LOCAL_OVERLOAD_BACKOFF_MAX_MS = 60_000;
const PR_REMOTE_FAILURE_BACKOFF_MAX_MS = 15 * 60_000;
const MAX_REMOTE_BACKOFF_ENTRIES = 256;
type RemotePeriodicOp = 'refs' | 'statuses';
const REMOTE_PERIODIC_OPS: readonly RemotePeriodicOp[] = ['refs', 'statuses'];

function isDbWorkerQueueOverloadedError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  return (
    text.includes('db worker rpc queue overloaded') ||
    text.includes('db_transport_not_sent') ||
    text.includes('rpc queue overloaded') ||
    text.includes('queue overloaded')
  );
}

function remoteBackoffKey(scopeId: string, op: RemotePeriodicOp): string {
  return `${scopeId}\0${op}`;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_REMOTE_BACKOFF_ENTRIES): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function isDeviceLevelRemoteFailure(error: unknown): boolean {
  if (
    isTransientRemoteError(error) ||
    isDeviceUnresponsiveRemoteError(error) ||
    isDeterministicRemoteRefusalError(error) ||
    isTransientPeerUnreachableError(error)
  ) {
    return true;
  }
  const text = error instanceof Error ? error.message : String(error ?? '');
  return text.includes('PEER_RESET') || text.includes('RATE_LIMITED');
}

function logRemoteReadFailure(message: string, error: unknown, channel: string): void {
  if (extractRemoteOptionalReadMiss(error, channel, { allowMissingHandler: false })) {
    log.debug(message, 'channel unsupported by peer', channel);
    return;
  }
  log.warn(message, redactSensitiveText(String(error)));
}

const EMPTY_REFS: SessionPrRef[] = [];
const EMPTY_STATUSES: ReadonlyMap<string, PrStatusResult> = new Map();

function sameRefList(
  a: SessionPrRef[] | undefined,
  b: readonly SessionPrRef[],
): a is SessionPrRef[] {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].lastSeenAt !== b[i].lastSeenAt ||
      a[i].pinned !== b[i].pinned ||
      a[i].priority !== b[i].priority
    )
      return false;
  }
  return true;
}

function sameStatus(a: PrStatusResult | undefined, b: PrStatusResult): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

interface PrCacheStore {
  subscribe: (listener: () => void) => () => void;
  getRefs: (sessionId: string) => SessionPrRef[];
  getStatus: (sessionId: string, key: string) => PrStatusResult | undefined;
  getStatusesForSession: (sessionId: string) => ReadonlyMap<string, PrStatusResult>;
  getSuccessfulStatusesForSession: (sessionId: string) => ReadonlyMap<string, PrStatusResult>;
  getLocalAuthAlertSummary: (localSessionIds: ReadonlySet<string>) => {
    github?: { reason: 'gh-missing' | 'gh-not-logged-in'; affectedPrCount: number };
    gitlab?: {
      reason: 'glab-not-logged-in';
      affectedPrCount: number;
      host?: string;
      hosts?: string[];
    };
  };
  mergeLocalRefs: (
    grouped: Map<string, SessionPrRef[]>,
    keep: (sessionId: string) => boolean,
  ) => void;
  setSessionRefs: (sessionId: string, refs: readonly SessionPrRef[]) => void;
  applyStatuses: (
    sessionId: string,
    results: readonly PrStatusResult[],
    asOfPushSeq?: number | readonly number[],
  ) => void;
  getPushSeq: () => number;
  applyPushedStatus: (
    result: PrStatusResult,
    matchesSession: (sessionId: string) => boolean,
    includeHover?: boolean,
  ) => void;
  hasRefreshError: (sessionId: string, channel?: 'refs' | 'statuses') => boolean;
  setRefreshError: (sessionId: string, channel: 'refs' | 'statuses', failed: boolean) => void;
  clearAll: () => void;
}

function createPrCacheStore(): PrCacheStore {
  const refsBySession = new Map<string, SessionPrRef[]>();
  const statusesBySession = new Map<string, Map<string, PrStatusResult>>();
  const statusSnapshots = new Map<string, ReadonlyMap<string, PrStatusResult>>();
  const successfulStatusSnapshots = new Map<string, ReadonlyMap<string, PrStatusResult>>();
  const refreshErrors = new Map<string, Set<'refs' | 'statuses'>>();
  const lastPushSeq = new Map<string, number>();
  const lastPushObservedAt = new Map<string, number>();
  let pushSeq = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const applyToSession = (
    sessionId: string,
    results: readonly PrStatusResult[],
    opts?: { fromPush?: boolean; asOfPushSeq?: number | readonly number[] },
  ): boolean => {
    let map = statusesBySession.get(sessionId);
    if (!map) {
      map = new Map();
      statusesBySession.set(sessionId, map);
    }
    let changed = false;
    const applied: PrStatusResult[] = [];
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      const key = prStatusKey(result);
      const seqKey = `${sessionId}\0${key}`;
      const prev = map.get(key);
      if (opts?.fromPush) {
        const prevPushObservedAt = lastPushObservedAt.get(seqKey);
        if (
          result.ok &&
          typeof result.observedAt === 'number' &&
          prevPushObservedAt !== undefined &&
          result.observedAt < prevPushObservedAt
        ) {
          continue;
        }
        pushSeq += 1;
        lastPushSeq.set(seqKey, pushSeq);
        if (result.ok && typeof result.observedAt === 'number') {
          lastPushObservedAt.set(seqKey, result.observedAt);
        }
      } else {
        const readSeq =
          typeof opts?.asOfPushSeq === 'number'
            ? opts.asOfPushSeq
            : opts?.asOfPushSeq?.[i];
        if (readSeq !== undefined && (lastPushSeq.get(seqKey) ?? 0) > readSeq) continue;
        if (
          prev?.ok &&
          result.ok &&
          typeof prev.observedAt === 'number' &&
          typeof result.observedAt === 'number' &&
          result.observedAt < prev.observedAt
        ) {
          continue;
        }
      }
      if (sameStatus(prev, result)) continue;
      map.set(key, result);
      applied.push(result);
      changed = true;
    }
    if (!changed) return false;
    const snapshot = new Map(map);
    for (const [key, value] of map) {
      if (key.startsWith('github:github.com/'))
        snapshot.set(key.slice('github:github.com/'.length), value);
    }
    statusSnapshots.set(sessionId, snapshot);
    const successful = new Map(successfulStatusSnapshots.get(sessionId));
    for (const result of applied) {
      if (result.ok) successful.set(prStatusKey(result), result);
      else if (result.reason === 'not-found') successful.delete(prStatusKey(result));
    }
    successfulStatusSnapshots.set(sessionId, successful);
    return true;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getRefs(sessionId) {
      return refsBySession.get(sessionId) ?? EMPTY_REFS;
    },
    getStatus(sessionId, key) {
      return statusesBySession
        .get(sessionId)
        ?.get(key.includes(':') ? key : `github:github.com/${key}`);
    },
    getStatusesForSession(sessionId) {
      return statusSnapshots.get(sessionId) ?? EMPTY_STATUSES;
    },
    getSuccessfulStatusesForSession(sessionId) {
      return successfulStatusSnapshots.get(sessionId) ?? EMPTY_STATUSES;
    },
    getLocalAuthAlertSummary(localSessionIds) {
      const githubKeys = new Set<string>();
      let githubReason: 'gh-missing' | 'gh-not-logged-in' | undefined;
      const gitlabKeys = new Set<string>();
      const gitlabHosts = new Set<string>();
      for (const [sessionId, map] of statusesBySession) {
        if (sessionId === CHAT_LINK_HOVER_SESSION_BUCKET) continue;
        if (!localSessionIds.has(sessionId)) continue;
        for (const [key, result] of map) {
          if (result.ok) continue;
          if (result.reason === 'gh-missing' || result.reason === 'gh-not-logged-in') {
            githubKeys.add(key);
            if (!githubReason || result.reason === 'gh-missing') githubReason = result.reason;
          } else if (result.provider === 'gitlab' && result.authExpired === true) {
            gitlabKeys.add(key);
            const host = result.host?.trim().toLowerCase();
            if (host) gitlabHosts.add(host);
          }
        }
      }
      const sortedGitlabHosts = [...gitlabHosts].sort();
      return {
        ...(githubReason && githubKeys.size > 0
          ? { github: { reason: githubReason, affectedPrCount: githubKeys.size } }
          : {}),
        ...(gitlabKeys.size > 0
          ? {
              gitlab: {
                reason: 'glab-not-logged-in' as const,
                affectedPrCount: gitlabKeys.size,
                ...(sortedGitlabHosts.length > 0
                  ? { host: sortedGitlabHosts[0], hosts: sortedGitlabHosts }
                  : {}),
              },
            }
          : {}),
      };
    },
    mergeLocalRefs(grouped, keep) {
      let changed = false;
      for (const [sessionId, refs] of grouped) {
        const prev = refsBySession.get(sessionId);
        if (sameRefList(prev, refs)) continue;
        refsBySession.set(sessionId, refs);
        changed = true;
      }
      for (const sessionId of [...refsBySession.keys()]) {
        if (grouped.has(sessionId) || keep(sessionId)) continue;
        refsBySession.delete(sessionId);
        changed = true;
      }
      if (changed) notify();
    },
    setSessionRefs(sessionId, refs) {
      if (refs.length === 0) {
        if (!refsBySession.delete(sessionId)) return;
        notify();
        return;
      }
      const prev = refsBySession.get(sessionId);
      if (sameRefList(prev, refs)) return;
      refsBySession.set(sessionId, [...refs]);
      notify();
    },
    applyStatuses(sessionId, results, asOfPushSeq) {
      if (applyToSession(sessionId, results, { asOfPushSeq })) notify();
    },
    getPushSeq() {
      return pushSeq;
    },
    applyPushedStatus(result, matchesSession, includeHover = true) {
      const key = prStatusKey(result);
      let anyChanged = false;
      for (const [sessionId, refs] of refsBySession) {
        if (!matchesSession(sessionId)) continue;
        if (!refs.some((ref) => prStatusKey(ref) === key)) continue;
        if (applyToSession(sessionId, [result], { fromPush: true })) anyChanged = true;
      }
      if (
        includeHover &&
        statusesBySession.get(CHAT_LINK_HOVER_SESSION_BUCKET)?.has(key) &&
        applyToSession(CHAT_LINK_HOVER_SESSION_BUCKET, [result], { fromPush: true })
      ) {
        anyChanged = true;
      }
      if (anyChanged) notify();
    },
    hasRefreshError(sessionId, channel) {
      const errors = refreshErrors.get(sessionId);
      return channel ? errors?.has(channel) === true : (errors?.size ?? 0) > 0;
    },
    setRefreshError(sessionId, channel, failed) {
      const errors = refreshErrors.get(sessionId) ?? new Set<'refs' | 'statuses'>();
      if (errors.has(channel) === failed) return;
      if (failed) errors.add(channel);
      else errors.delete(channel);
      if (errors.size) refreshErrors.set(sessionId, errors);
      else refreshErrors.delete(sessionId);
      notify();
    },
    clearAll() {
      if (
        refsBySession.size === 0 &&
        statusesBySession.size === 0 &&
        refreshErrors.size === 0 &&
        lastPushSeq.size === 0 &&
        lastPushObservedAt.size === 0
      )
        return;
      refreshErrors.clear();
      lastPushSeq.clear();
      lastPushObservedAt.clear();
      refsBySession.clear();
      statusesBySession.clear();
      statusSnapshots.clear();
      successfulStatusSnapshots.clear();
      notify();
    },
  };
}

const INERT_STORE = createPrCacheStore();
const PrStoreContext = createContext<PrCacheStore>(INERT_STORE);

interface PrActionsContextValue {
  registerPrConsumer: (sessionId: string, deviceId?: string) => () => void;
  fetchStatusesForSession: (sessionId: string) => void;
  ensurePrStatus: (sessionId: string, ref: PrIdentity, deviceId?: string) => () => void;
  invalidateRemotePrRefs: (sessionId: string) => void;
}

const PrActionsContext = createContext<PrActionsContextValue>({
  registerPrConsumer: () => () => undefined,
  fetchStatusesForSession: () => undefined,
  ensurePrStatus: () => () => undefined,
  invalidateRemotePrRefs: () => undefined,
});

const HOVER_STATUS_TTL_MS = 60_000;
const MAX_REMOTE_DEVICE_STATUS_CACHE = 500;

function groupBySession(rows: SessionPrRef[]): Map<string, SessionPrRef[]> {
  const map = new Map<string, SessionPrRef[]>();
  for (const row of rows) {
    const list = map.get(row.sessionId);
    if (list) list.push(row);
    else map.set(row.sessionId, [row]);
  }
  return map;
}

export function PrRefsProvider({ children }: { children: ReactNode }) {
  const { dataOwnerId } = useAuth();
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const storeRef = useRef<PrCacheStore | null>(null);
  if (storeRef.current === null) storeRef.current = createPrCacheStore();
  const store = storeRef.current;
  const ownerGenRef = useRef(0);
  const unverifiedMerges = useRef(new WeakSet<PrStatusResult>());
  const inFlightSessions = useRef(new Map<string, number>());
  const remoteRefsInFlight = useRef(new Map<string, number>());
  const remoteRefsFetchedAt = useRef(new Map<string, number>());
  const remoteRefsInvalidated = useRef(new Set<string>());
  const remoteDevicePeriodicBackoff = useRef(
    new Map<string, { failures: number; retryAt: number }>(),
  );
  const remoteSessionPeriodicBackoff = useRef(
    new Map<string, { failures: number; retryAt: number }>(),
  );
  const remotePeriodicProbeCursor = useRef(
    new Map<string, { offset: number; lastTick: number }>(),
  );
  const periodicTickRef = useRef(0);
  const isProviderMountedRef = useRef(true);
  const waitingForAssignmentRef = useRef(waitingForAssignment);
  waitingForAssignmentRef.current = waitingForAssignment;
  const nativeWindowHiddenRef = useRef<boolean | undefined>(getNativeWindowHidden());
  const localRefsInFlight = useRef(new Set<string>());
  const pendingLocalRefs = useRef(new Map<string, boolean>());
  const localRefsFetchedAt = useRef(new Map<string, number>());
  const localOverloadBackoff = useRef<{ failures: number; retryAt: number; epoch: number }>({
    failures: 0,
    retryAt: 0,
    epoch: 0,
  });
  const localOverloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localSessionPeriodicBackoff = useRef(
    new Map<string, { failures: number; retryAt: number }>(),
  );
  const hoverStatusInFlight = useRef(new Map<string, number>());
  const hoverStatusFetchedAt = useRef(new Map<string, number>());
  const hoverWatchers = useRef(new Map<string, number>());
  const remoteStatusesFetched = useRef(
    new Map<string, { gen: number; deviceId: string; startedAt: number; keys: ReadonlySet<string> }>(),
  );
  const remotePushSeqRef = useRef(0);
  const remotePushSeqByKeyRef = useRef(new Map<string, number>());
  const remotePushObservedAtByKeyRef = useRef(new Map<string, number>());
  const remoteDeviceStatusCache = useRef(
    new Map<
      string,
      Map<
        string,
        {
          gen: number;
          startedAt: number;
          pushSeq: number;
          storePushSeq: number;
          sourceSessionId: string;
          result: PrStatusResult;
        }
      >
    >(),
  );
  const remoteDeviceBySession = useRef(new Map<string, string>());
  const [remoteLanes] = useState(createDeviceLanes);
  const prConsumers = useRef(new Map<string, { deviceId?: string; count: number }>());

  const clearLocalOverloadTimer = useRef(() => {
    if (localOverloadTimerRef.current !== null) {
      clearTimeout(localOverloadTimerRef.current);
      localOverloadTimerRef.current = null;
    }
  }).current;

  const resetLocalOverloadBackoff = useRef(() => {
    localOverloadBackoff.current = {
      failures: 0,
      retryAt: 0,
      epoch: localOverloadBackoff.current.epoch + 1,
    };
    clearLocalOverloadTimer();
  }).current;

  const recordLocalOverloadFailure = useRef(() => {
    const now = Date.now();
    const current = localOverloadBackoff.current;
    if (now < current.retryAt) return;
    const failures = current.failures + 1;
    const delayMs = Math.min(
      LOCAL_OVERLOAD_BACKOFF_MAX_MS,
      LOCAL_OVERLOAD_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 5),
    );
    localOverloadBackoff.current = {
      failures,
      retryAt: now + delayMs,
      epoch: current.epoch + 1,
    };
  }).current;

  useEffect(() => {
    isProviderMountedRef.current = true;
    return () => {
      isProviderMountedRef.current = false;
      pendingLocalRefs.current.clear();
      clearLocalOverloadTimer();
    };
  }, [clearLocalOverloadTimer]);

  const isWindowCurrentlyHidden = useRef(() => {
    if (
      typeof document !== 'undefined' &&
      (document.hidden || document.visibilityState === 'hidden')
    ) {
      return true;
    }
    return Boolean(nativeWindowHiddenRef.current ?? isWindowHidden());
  }).current;

  const canRunRemoteRead = useRef((periodic: boolean) => {
    if (!isProviderMountedRef.current || waitingForAssignmentRef.current) return false;
    if (isWindowCurrentlyHidden()) return false;
    if (periodic && typeof document !== 'undefined' && !document.hasFocus()) return false;
    return true;
  }).current;

  const isRemotePeriodicBackedOff = useRef(
    (deviceId: string, sessionId: string, op: RemotePeriodicOp) => {
      const now = Date.now();
      const deviceEntry = remoteDevicePeriodicBackoff.current.get(remoteBackoffKey(deviceId, op));
      if (deviceEntry !== undefined && now < deviceEntry.retryAt) return true;
      const sessionEntry = remoteSessionPeriodicBackoff.current.get(
        remoteBackoffKey(sessionId, op),
      );
      return sessionEntry !== undefined && now < sessionEntry.retryAt;
    },
  ).current;

  const clearRemotePeriodicBackoffForOp = useRef(
    (deviceId: string, sessionId: string, op: RemotePeriodicOp) => {
      remoteDevicePeriodicBackoff.current.delete(remoteBackoffKey(deviceId, op));
      remoteSessionPeriodicBackoff.current.delete(remoteBackoffKey(sessionId, op));
    },
  ).current;

  const clearRemotePeriodicBackoffForDevice = useRef((deviceId: string) => {
    let cleared = false;
    for (const op of REMOTE_PERIODIC_OPS) {
      if (remoteDevicePeriodicBackoff.current.delete(remoteBackoffKey(deviceId, op))) {
        cleared = true;
      }
    }
    return cleared;
  }).current;

  const clearRemotePeriodicBackoffForSession = useRef((sessionId: string) => {
    let cleared = false;
    for (const op of REMOTE_PERIODIC_OPS) {
      if (remoteSessionPeriodicBackoff.current.delete(remoteBackoffKey(sessionId, op))) {
        cleared = true;
      }
    }
    return cleared;
  }).current;

  const recordRemotePeriodicFailure = useRef(
    (deviceId: string, sessionId: string, op: RemotePeriodicOp, error: unknown) => {
      const isDeviceFailure = isDeviceLevelRemoteFailure(error);
      const targetMap = isDeviceFailure
        ? remoteDevicePeriodicBackoff.current
        : remoteSessionPeriodicBackoff.current;
      const targetKey = remoteBackoffKey(isDeviceFailure ? deviceId : sessionId, op);
      const prev = targetMap.get(targetKey);
      const failures = (prev?.failures ?? 0) + 1;
      const delayMs = Math.min(
        PR_REMOTE_FAILURE_BACKOFF_MAX_MS,
        PR_STATUS_REFRESH_INTERVAL_MS * 2 ** Math.min(failures, 4),
      );
      setBoundedMapEntry(targetMap, targetKey, {
        failures,
        retryAt: Date.now() + delayMs,
      });
      if (isDeviceFailure) {
        const tick = periodicTickRef.current;
        const currentCursor = remotePeriodicProbeCursor.current.get(deviceId);
        if (!currentCursor || currentCursor.lastTick !== tick) {
          setBoundedMapEntry(remotePeriodicProbeCursor.current, deviceId, {
            offset: (currentCursor?.offset ?? 0) + 1,
            lastTick: tick,
          });
        }
      }
    },
  ).current;

  const prevOwnerRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const prevOwner = prevOwnerRef.current;
    prevOwnerRef.current = dataOwnerId;
    if (prevOwner !== undefined && prevOwner !== dataOwnerId) {
      ownerGenRef.current += 1;
      store.clearAll();
      remoteRefsFetchedAt.current.clear();
      remoteRefsInvalidated.current.clear();
      remoteDevicePeriodicBackoff.current.clear();
      remoteSessionPeriodicBackoff.current.clear();
      remotePeriodicProbeCursor.current.clear();
      pendingLocalRefs.current.clear();
      localRefsFetchedAt.current.clear();
      localSessionPeriodicBackoff.current.clear();
      resetLocalOverloadBackoff();
      hoverStatusFetchedAt.current.clear();
      remoteStatusesFetched.current.clear();
      remoteDeviceStatusCache.current.clear();
      remotePushSeqByKeyRef.current.clear();
      remotePushObservedAtByKeyRef.current.clear();
      remoteDeviceBySession.current.clear();
    }
    if (dataOwnerId === null || waitingForAssignment) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let loadFailures = 0;
    const scheduleRetry = () => {
      if (cancelled) return;
      loadFailures += 1;
      const delayMs = Math.min(
        LOCAL_LIST_ALL_RETRY_MAX_MS,
        LOCAL_LIST_ALL_RETRY_BASE_MS * 2 ** Math.min(loadFailures - 1, 5),
      );
      retryTimer = setTimeout(() => void load(), delayMs);
    };
    const load = async () => {
      try {
        const rows = await window.electronAPI.gitContext.listAllPrRefs();
        if (cancelled) return;
        if (rows === null) {
          scheduleRetry();
          return;
        }
        if (loadFailures > 0) {
          loadFailures = 0;
          resetLocalOverloadBackoff();
        }
        const grouped = groupBySession(rows);
        store.mergeLocalRefs(
          grouped,
          (sid) =>
            remoteDeviceBySession.current.has(sid) ||
            (prConsumers.current.has(sid) && !grouped.has(sid)),
        );
        for (const sid of grouped.keys()) {
          pendingLocalRefs.current.delete(sid);
        }
        for (const [sid, entry] of prConsumers.current) {
          const refs = grouped.get(sid);
          if (refs) {
            fetchStatusesForRefs(sid, refs);
            continue;
          }
          if (!entry.deviceId) fetchRefsForLocalSession(sid);
        }
        drainPendingLocalRefs();
      } catch (err) {
        if (isDbWorkerQueueOverloadedError(err)) {
          recordLocalOverloadFailure();
        }
        log.warn('pr refs load failed, will retry', String(err));
        scheduleRetry();
      }
    };
    void load();

    const unsubscribe = window.electronAPI.gitContext.onPrRefsChanged((data) => {
      void (async () => {
        try {
          const refs = await window.electronAPI.gitContext.listPrRefs(data.sessionId);
          if (cancelled) return;
          localRefsFetchedAt.current.set(data.sessionId, Date.now());
          localSessionPeriodicBackoff.current.delete(data.sessionId);
          store.setSessionRefs(data.sessionId, refs);
          store.setRefreshError(data.sessionId, 'refs', false);
          if (refs.length > 0 && prConsumers.current.has(data.sessionId)) {
            fetchStatusesForRefs(data.sessionId, refs);
          }
        } catch (err) {
          if (!cancelled) {
            store.setRefreshError(data.sessionId, 'refs', true);
            if (isDbWorkerQueueOverloadedError(err)) {
              recordLocalOverloadFailure();
              const consumer = prConsumers.current.get(data.sessionId);
              if (consumer && !consumer.deviceId) {
                pendingLocalRefs.current.set(data.sessionId, false);
                drainPendingLocalRefs();
              }
            }
          }
          log.warn('pr refs refresh failed', String(err));
        }
      })();
    });

    const unsubscribeStatus = window.electronAPI.gitContext.onPrStatusChanged?.(
      (status, ownerStamp) => {
        if (cancelled || !isDataOwnerPushCurrent(ownerStamp)) return;
        store.applyPushedStatus(
          status,
          (sessionId) =>
            !remoteDeviceBySession.current.has(sessionId) &&
            !prConsumers.current.get(sessionId)?.deviceId,
        );
      },
    );

    const unsubscribeRemotePush = window.electronAPI.deviceLink?.onRemotePush?.(
      (push, localOwnerStamp) => {
        if (cancelled || isScopedPeer(push.deviceId) || !isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) {
          return;
        }
        if (push.channel === PR_STATUS_CHANGED_CHANNEL) {
          const status = parsePushedPrStatusResult(push.payload);
          if (!status) return;
          const key = prStatusKey(status);
          const remotePushKey = `${push.deviceId}\0${key}`;
          const prevPushObservedAt = remotePushObservedAtByKeyRef.current.get(remotePushKey);
          if (
            status.ok &&
            typeof status.observedAt === 'number' &&
            prevPushObservedAt !== undefined &&
            status.observedAt < prevPushObservedAt
          ) {
            return;
          }
          const now = Date.now();
          let bucket = remoteDeviceStatusCache.current.get(push.deviceId);
          if (!bucket) {
            bucket = new Map();
            remoteDeviceStatusCache.current.set(push.deviceId, bucket);
          }
          remotePushSeqRef.current += 1;
          const nextRemotePushSeq = remotePushSeqRef.current;
          remotePushSeqByKeyRef.current.delete(remotePushKey);
          remotePushSeqByKeyRef.current.set(remotePushKey, nextRemotePushSeq);
          while (remotePushSeqByKeyRef.current.size > MAX_REMOTE_DEVICE_STATUS_CACHE * 4) {
            const oldest = remotePushSeqByKeyRef.current.keys().next().value;
            if (oldest === undefined) break;
            remotePushSeqByKeyRef.current.delete(oldest);
          }
          if (status.ok && typeof status.observedAt === 'number') {
            remotePushObservedAtByKeyRef.current.delete(remotePushKey);
            remotePushObservedAtByKeyRef.current.set(remotePushKey, status.observedAt);
            while (remotePushObservedAtByKeyRef.current.size > MAX_REMOTE_DEVICE_STATUS_CACHE * 4) {
              const oldest = remotePushObservedAtByKeyRef.current.keys().next().value;
              if (oldest === undefined) break;
              remotePushObservedAtByKeyRef.current.delete(oldest);
            }
          }
          store.applyPushedStatus(
            status,
            (sessionId) =>
              (remoteDeviceBySession.current.get(sessionId) ?? prConsumers.current.get(sessionId)?.deviceId) === push.deviceId,
            false,
          );
          bucket.delete(key);
          bucket.set(key, {
            gen: ownerGenRef.current,
            startedAt: now,
            pushSeq: nextRemotePushSeq,
            storePushSeq: store.getPushSeq(),
            sourceSessionId: '',
            result: status,
          });
          while (bucket.size > MAX_REMOTE_DEVICE_STATUS_CACHE) {
            const oldest = bucket.keys().next().value;
            if (oldest === undefined) break;
            bucket.delete(oldest);
          }
          return;
        }
        if (push.channel === PR_REFS_CHANGED_CHANNEL) {
          const parsed = parsePrRefsChangedPayload(push.payload);
          if (!parsed) return;
          const targetDeviceId =
            remoteDeviceBySession.current.get(parsed.sessionId) ??
            prConsumers.current.get(parsed.sessionId)?.deviceId;
          if (targetDeviceId === push.deviceId) {
            invalidateRemotePrRefs(parsed.sessionId);
          }
        }
      },
    );

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe();
      unsubscribeStatus?.();
      unsubscribeRemotePush?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- store / fetchStatusesForRefs 均为稳定引用
  }, [dataOwnerId, waitingForAssignment]);

  const fetchStatusesForRefs = useRef((sessionId: string, refsInput: readonly SessionPrRef[], periodic = false) => {
    const snapshot = refsInput.slice(0, MAX_TASK_STATUS_QUERIES);
    const refs = periodic
      ? snapshot.filter(ref => {
          const result = store.getStatus(sessionId, prStatusKey(ref));
          return !(result?.ok && result.status === 'merged' && !unverifiedMerges.current.has(result));
        })
      : snapshot;
    if (refs.length === 0) return;
    const gen = ownerGenRef.current;
    if (inFlightSessions.current.get(sessionId) === gen) return;
    const deviceId =
      remoteDeviceBySession.current.get(sessionId) ??
      prConsumers.current.get(sessionId)?.deviceId;
    const requestedKeys = new Set(refs.map(prStatusKey));
    const snapshotKeys = refs === snapshot ? requestedKeys : new Set(snapshot.map(prStatusKey));
    const startedAt = Date.now();
    const recordDeviceStatus = (
      targetDeviceId: string,
      result: PrStatusResult,
      observedAt: number,
      readPushSeq: number,
      readStorePushSeq: number,
    ) => {
      if (!result.ok && result.reason !== 'not-found') return;
      const key = prStatusKey(result);
      const lastKeyPushSeq = remotePushSeqByKeyRef.current.get(`${targetDeviceId}\0${key}`) ?? 0;
      if (lastKeyPushSeq > readPushSeq) return;
      let bucket = remoteDeviceStatusCache.current.get(targetDeviceId);
      if (!bucket) {
        bucket = new Map();
        remoteDeviceStatusCache.current.set(targetDeviceId, bucket);
      }
      const existing = bucket.get(key);
      if (
        existing &&
        existing.gen === gen &&
        ((existing.result.ok &&
          result.ok &&
          typeof existing.result.observedAt === 'number' &&
          typeof result.observedAt === 'number' &&
          result.observedAt < existing.result.observedAt) ||
          (existing.sourceSessionId === '' && existing.pushSeq > readPushSeq))
      ) {
        return;
      }
      bucket.delete(key);
      bucket.set(key, {
        gen,
        startedAt: observedAt,
        pushSeq: readPushSeq,
        storePushSeq: readStorePushSeq,
        sourceSessionId: sessionId,
        result,
      });
      while (bucket.size > MAX_REMOTE_DEVICE_STATUS_CACHE) {
        const oldest = bucket.keys().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
    };
    const cachedRemoteResults: PrStatusResult[] = [];
    const cachedRemoteStorePushSeqs: number[] = [];
    const cachedRemotePushSeqs: number[] = [];
    const cachedRemoteKeys = new Set<string>();
    let oldestCachedAt = startedAt;
    let refsToFetch = refs;
    if (deviceId) {
      const last = remoteStatusesFetched.current.get(sessionId);
      if (
        last?.gen === gen &&
        last.deviceId === deviceId &&
        startedAt - last.startedAt < PR_STATUS_REFRESH_INTERVAL_MS &&
        [...requestedKeys].every((key) => last.keys.has(key))
      ) {
        return;
      }
      const deviceBucket = remoteDeviceStatusCache.current.get(deviceId);
      if (deviceBucket && deviceBucket.size > 0) {
        const remaining: SessionPrRef[] = [];
        for (const ref of refs) {
          const key = prStatusKey(ref);
          const hit = deviceBucket.get(key);
          if (
            hit &&
            hit.gen === gen &&
            hit.sourceSessionId !== sessionId &&
            startedAt - hit.startedAt < PR_STATUS_REFRESH_INTERVAL_MS
          ) {
            cachedRemoteResults.push(hit.result);
            cachedRemoteStorePushSeqs.push(hit.storePushSeq);
            cachedRemotePushSeqs.push(hit.pushSeq);
            cachedRemoteKeys.add(key);
            if (hit.startedAt < oldestCachedAt) oldestCachedAt = hit.startedAt;
          } else {
            remaining.push(ref);
          }
        }
        refsToFetch = remaining;
      }
    }
    if (deviceId && refsToFetch.length === 0 && cachedRemoteResults.length > 0) {
      store.applyStatuses(sessionId, cachedRemoteResults, cachedRemoteStorePushSeqs);
      for (const result of cachedRemoteResults) {
        if (result.ok && result.status === 'merged') {
          const current = store.getStatus(sessionId, prStatusKey(result));
          if (current) unverifiedMerges.current.delete(current);
        }
      }
      store.setRefreshError(sessionId, 'statuses', false);
      clearRemotePeriodicBackoffForOp(deviceId, sessionId, 'statuses');
      remoteStatusesFetched.current.set(sessionId, {
        gen,
        deviceId,
        startedAt: oldestCachedAt,
        keys: cachedRemoteKeys,
      });
      return;
    }
    inFlightSessions.current.set(sessionId, gen);
    void (async () => {
      try {
        const queries = refsToFetch.map(prStatusQuery);
        if (deviceId && !canRunRemoteRead(periodic)) return;
        if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return;
        if (deviceId && unresponsiveDevicesStore.has(deviceId)) return;
        if (deviceId && periodic && isRemotePeriodicBackedOff(deviceId, sessionId, 'statuses')) return;
        if (deviceId) remoteStatusesFetched.current.delete(sessionId);
        for (const key of requestedKeys) {
          const previous = store.getStatus(sessionId, key);
          if (previous?.ok && previous.status === 'merged') unverifiedMerges.current.add(previous);
        }
        const results: PrStatusResult[] = [...cachedRemoteResults];
        const resultReadSeqs: number[] = [...cachedRemoteStorePushSeqs];
        const resultRemotePushSeqs: number[] = [...cachedRemotePushSeqs];
        let batchMrStatusFailure: unknown = null;
        for (let i = 0; i < queries.length; i += MAX_STATUS_BATCH) {
          const batch = queries.slice(i, i + MAX_STATUS_BATCH);
          const batchStartSeq = store.getPushSeq();
          const batchRemotePushSeq = remotePushSeqRef.current;
          const part = deviceId
            ? await remoteLanes.run(deviceId, async () => {
                if (
                  gen !== ownerGenRef.current ||
                  !prConsumers.current.has(sessionId) ||
                  !canRunRemoteRead(periodic) ||
                  isRemoteDeviceMarkedDisconnected(deviceId) ||
                  unresponsiveDevicesStore.has(deviceId) ||
                  (periodic && isRemotePeriodicBackedOff(deviceId, sessionId, 'statuses'))
                ) {
                  return;
                }
                const laneNow = Date.now();
                const laneBucket = remoteDeviceStatusCache.current.get(deviceId);
                const laneHits: Array<{ result: PrStatusResult; storePushSeq: number; remotePushSeq: number }> = [];
                const laneMisses: typeof batch = [];
                for (const query of batch) {
                  const key = prStatusKey(query);
                  const hit = laneBucket?.get(key);
                  if (
                    hit &&
                    hit.gen === gen &&
                    hit.sourceSessionId !== sessionId &&
                    laneNow - hit.startedAt < PR_STATUS_REFRESH_INTERVAL_MS
                  ) {
                    laneHits.push({ result: hit.result, storePushSeq: hit.storePushSeq, remotePushSeq: hit.pushSeq });
                    cachedRemoteKeys.add(key);
                    if (hit.startedAt < oldestCachedAt) oldestCachedAt = hit.startedAt;
                  } else {
                    laneMisses.push(query);
                  }
                }
                if (laneMisses.length === 0) return laneHits;
                let laneAborted = false;
                let mrStatusFailure: unknown = null;
                const fetched = await remotePrStatuses(
                  laneMisses,
                  sessionId,
                  (channel, args) => {
                    if (
                      gen !== ownerGenRef.current ||
                      !prConsumers.current.has(sessionId) ||
                      !canRunRemoteRead(periodic) ||
                      isRemoteDeviceMarkedDisconnected(deviceId) ||
                      unresponsiveDevicesStore.has(deviceId)
                    ) {
                      laneAborted = true;
                      return Promise.resolve([]);
                    }
                    return window.electronAPI.deviceLink.invoke(deviceId, channel, args);
                  },
                  (error) => {
                    if (
                      !extractRemoteOptionalReadMiss(error, 'git-context:mr-status', {
                        allowMissingHandler: false,
                      })
                    ) {
                      mrStatusFailure = error;
                    }
                    logRemoteReadFailure('remote MR statuses fetch failed', error, 'git-context:mr-status');
                  },
                );
                if (laneAborted) return undefined;
                if (mrStatusFailure !== null) batchMrStatusFailure = mrStatusFailure;
                if (gen === ownerGenRef.current && Array.isArray(fetched)) {
                  for (const item of fetched) {
                    recordDeviceStatus(deviceId, item, laneNow, batchRemotePushSeq, batchStartSeq);
                  }
                }
                return [
                  ...laneHits,
                  ...(Array.isArray(fetched)
                    ? fetched.map((result) => ({
                        result,
                        storePushSeq: batchStartSeq,
                        remotePushSeq: batchRemotePushSeq,
                      }))
                    : []),
                ];
              })
            : (await window.electronAPI.gitContext.getPrStatuses(batch))?.map((result) => ({
                result,
                storePushSeq: batchStartSeq,
                remotePushSeq: batchRemotePushSeq,
              }));
          if (!Array.isArray(part)) return;
          for (const item of part) {
            results.push(item.result);
            resultReadSeqs.push(item.storePushSeq);
            resultRemotePushSeqs.push(item.remotePushSeq);
          }
        }
        if (gen !== ownerGenRef.current) return;
        store.applyStatuses(sessionId, results, resultReadSeqs);
        for (const result of results) {
          if (result.ok && result.status === 'merged') {
            const current = store.getStatus(sessionId, prStatusKey(result));
            if (current) unverifiedMerges.current.delete(current);
          }
        }
        store.setRefreshError(sessionId, 'statuses', false);
        if (deviceId) {
          if (batchMrStatusFailure !== null) {
            recordRemotePeriodicFailure(deviceId, sessionId, 'statuses', batchMrStatusFailure);
          } else {
            clearRemotePeriodicBackoffForOp(deviceId, sessionId, 'statuses');
          }
          for (let i = 0; i < results.length; i += 1) {
            const result = results[i];
            if (!cachedRemoteKeys.has(prStatusKey(result))) {
              recordDeviceStatus(
                deviceId,
                result,
                startedAt,
                resultRemotePushSeqs[i] ?? remotePushSeqRef.current,
                resultReadSeqs[i] ?? store.getPushSeq(),
              );
            }
          }
          const settled = new Set(
            results
              .filter((result) => result.ok || result.reason === 'not-found')
              .map((result) => prStatusKey(result)),
          );
          if (settled.size > 0) {
            remoteStatusesFetched.current.set(sessionId, {
              gen,
              deviceId,
              startedAt: cachedRemoteKeys.size > 0 ? oldestCachedAt : startedAt,
              keys: settled,
            });
          }
        }
      } catch (err) {
        if (gen === ownerGenRef.current) {
          store.setRefreshError(sessionId, 'statuses', true);
          if (
            deviceId &&
            !extractRemoteOptionalReadMiss(err, 'git-context:pr-status', {
              allowMissingHandler: false,
            })
          ) {
            recordRemotePeriodicFailure(deviceId, sessionId, 'statuses', err);
          }
        }
        logRemoteReadFailure('pr statuses fetch failed', err, 'git-context:pr-status');
      } finally {
        if (inFlightSessions.current.get(sessionId) === gen) {
          inFlightSessions.current.delete(sessionId);
          if (gen === ownerGenRef.current && prConsumers.current.has(sessionId)) {
            const latest = store.getRefs(sessionId).slice(0, MAX_TASK_STATUS_QUERIES);
            if (latest.some(ref => !snapshotKeys.has(prStatusKey(ref)))) {
              fetchStatusesForRefs(sessionId, latest);
            }
          }
        }
      }
    })();
  }).current;

  const fetchStatusesForSession = useRef((sessionId: string) => {
    fetchStatusesForRefs(sessionId, store.getRefs(sessionId));
  }).current;

  const fetchRefsForRemoteSession = useRef((sessionId: string, deviceId: string, periodic = false) => {
    remoteDeviceBySession.current.set(sessionId, deviceId);
    if (!canRunRemoteRead(periodic)) return;
    if (isRemoteDeviceMarkedDisconnected(deviceId)) return;
    if (unresponsiveDevicesStore.has(deviceId)) return;
    if (periodic && isRemotePeriodicBackedOff(deviceId, sessionId, 'refs')) return;
    const gen = ownerGenRef.current;
    if (remoteRefsInFlight.current.get(sessionId) === gen) return;
    const fetchedAt = remoteRefsFetchedAt.current.get(sessionId);
    if (fetchedAt !== undefined && Date.now() - fetchedAt < PR_STATUS_REFRESH_INTERVAL_MS - 5_000)
      return;
    remoteRefsInvalidated.current.delete(sessionId);
    remoteRefsInFlight.current.set(sessionId, gen);
    void (async () => {
      try {
        const refs = (await remoteLanes.run(deviceId, async () => {
          if (
            gen !== ownerGenRef.current ||
            !prConsumers.current.has(sessionId) ||
            !canRunRemoteRead(periodic) ||
            isRemoteDeviceMarkedDisconnected(deviceId) ||
            unresponsiveDevicesStore.has(deviceId) ||
            (periodic && isRemotePeriodicBackedOff(deviceId, sessionId, 'refs'))
          ) {
            return;
          }
          return window.electronAPI.deviceLink.invoke(deviceId, REMOTE_PR_REFS_CHANNEL, [
            sessionId,
          ]);
        })) as SessionPrRef[] | undefined;
        if (!refs) return;
        if (gen !== ownerGenRef.current) return;
        if (remoteRefsInvalidated.current.has(sessionId)) return;
        clearRemotePeriodicBackoffForOp(deviceId, sessionId, 'refs');
        remoteRefsFetchedAt.current.set(sessionId, Date.now());
        store.setRefreshError(sessionId, 'refs', false);
        log.debug('remote pr refs fetched', { sessionId, count: refs.length });
        const previousRefs = store.getRefs(sessionId);
        const knownKeys = new Set(previousRefs.slice(0, MAX_TASK_STATUS_QUERIES).map(prStatusKey));
        const hasNewRef = refs.slice(0, MAX_TASK_STATUS_QUERIES).some(ref => !knownKeys.has(prStatusKey(ref)));
        store.setSessionRefs(sessionId, refs);
        if (refs.length > 0 && prConsumers.current.has(sessionId)) {
          fetchStatusesForRefs(sessionId, refs, periodic && !hasNewRef);
        }
      } catch (err) {
        if (gen === ownerGenRef.current && !remoteRefsInvalidated.current.has(sessionId)) {
          store.setRefreshError(sessionId, 'refs', true);
          if (
            !extractRemoteOptionalReadMiss(err, REMOTE_PR_REFS_CHANNEL, {
              allowMissingHandler: false,
            })
          ) {
            recordRemotePeriodicFailure(deviceId, sessionId, 'refs', err);
          }
        }
        logRemoteReadFailure('remote pr refs fetch failed', err, REMOTE_PR_REFS_CHANNEL);
      } finally {
        if (remoteRefsInFlight.current.get(sessionId) === gen) {
          remoteRefsInFlight.current.delete(sessionId);
          if (gen === ownerGenRef.current && remoteRefsInvalidated.current.delete(sessionId)) {
            const consumer = prConsumers.current.get(sessionId);
            if (consumer?.deviceId) fetchRefsForRemoteSession(sessionId, consumer.deviceId);
          }
        }
      }
    })();
  }).current;

  const invalidateRemotePrRefs = useRef((sessionId: string) => {
    remoteRefsFetchedAt.current.delete(sessionId);
    remoteSessionPeriodicBackoff.current.delete(remoteBackoffKey(sessionId, 'refs'));
    const deviceId = prConsumers.current.get(sessionId)?.deviceId;
    if (!deviceId) {
      if (remoteRefsInFlight.current.get(sessionId) === ownerGenRef.current) {
        remoteRefsInvalidated.current.add(sessionId);
      }
      return;
    }
    remoteDevicePeriodicBackoff.current.delete(remoteBackoffKey(deviceId, 'refs'));
    remoteRefsInvalidated.current.add(sessionId);
    fetchRefsForRemoteSession(sessionId, deviceId);
  }).current;

  const scheduleLocalOverloadDrain = useRef((delayMs: number) => {
    if (
      !isProviderMountedRef.current ||
      waitingForAssignmentRef.current ||
      isWindowCurrentlyHidden()
    ) {
      clearLocalOverloadTimer();
      return;
    }
    if (localOverloadTimerRef.current !== null) return;
    localOverloadTimerRef.current = setTimeout(() => {
      localOverloadTimerRef.current = null;
      drainPendingLocalRefs();
    }, Math.max(1, delayMs));
  }).current;

  const drainPendingLocalRefs = useRef(() => {
    const pending = pendingLocalRefs.current;
    if (!isProviderMountedRef.current || waitingForAssignmentRef.current) {
      pending.clear();
      clearLocalOverloadTimer();
      return;
    }
    if (isWindowCurrentlyHidden()) {
      clearLocalOverloadTimer();
      return;
    }
    const active = localRefsInFlight.current;
    for (const [nextId, nextPeriodic] of [...pending.entries()]) {
      const consumer = prConsumers.current.get(nextId);
      if (!consumer || consumer.deviceId) {
        pending.delete(nextId);
        continue;
      }
      if (nextPeriodic && typeof document !== 'undefined' && !document.hasFocus()) {
        continue;
      }
      const now = Date.now();
      const backoff = localOverloadBackoff.current;
      if (backoff.retryAt > now) {
        scheduleLocalOverloadDrain(backoff.retryAt - now);
        return;
      }
      const maxConcurrency = backoff.failures > 0 ? 1 : MAX_LOCAL_REF_READS;
      if (active.size >= maxConcurrency) {
        return;
      }
      pending.delete(nextId);
      fetchRefsForLocalSession(nextId, nextPeriodic);
    }
    if (pending.size === 0) {
      clearLocalOverloadTimer();
    }
  }).current;

  const fetchRefsForLocalSession = useRef(function fetchLocalRefs(sessionId: string, periodic = false) {
    if (!isProviderMountedRef.current || waitingForAssignmentRef.current) return;
    const refsFailed = store.hasRefreshError(sessionId, 'refs');
    if (store.getRefs(sessionId).length > 0 && !refsFailed) return;
    const gen = ownerGenRef.current;
    const key = `${gen}\0${sessionId}`;
    const active = localRefsInFlight.current;
    if (active.has(key)) return;
    if (!refsFailed && localRefsFetchedAt.current.has(sessionId)) {
      return;
    }
    const now = Date.now();
    if (periodic && refsFailed) {
      const sessionBackoff = localSessionPeriodicBackoff.current.get(sessionId);
      if (sessionBackoff !== undefined && now < sessionBackoff.retryAt) return;
    }
    const pending = pendingLocalRefs.current;
    if (isWindowCurrentlyHidden()) {
      pending.set(sessionId, periodic && pending.get(sessionId) !== false);
      clearLocalOverloadTimer();
      return;
    }
    if (periodic && typeof document !== 'undefined' && !document.hasFocus()) {
      return;
    }
    const backoff = localOverloadBackoff.current;
    if (backoff.retryAt > now) {
      pending.set(sessionId, periodic && pending.get(sessionId) !== false);
      scheduleLocalOverloadDrain(backoff.retryAt - now);
      return;
    }
    const isOverloadProbe = backoff.failures > 0;
    const dispatchedOverloadEpoch = backoff.epoch;
    const maxConcurrency = isOverloadProbe ? 1 : MAX_LOCAL_REF_READS;
    if (active.size >= maxConcurrency) {
      pending.set(sessionId, periodic && pending.get(sessionId) !== false);
      return;
    }
    pending.delete(sessionId);
    active.add(key);
    void (async () => {
      try {
        const refs = await window.electronAPI.gitContext.listPrRefs(sessionId);
        if (gen !== ownerGenRef.current || !isProviderMountedRef.current) return;
        if (isOverloadProbe && localOverloadBackoff.current.epoch === dispatchedOverloadEpoch) {
          resetLocalOverloadBackoff();
        }
        localSessionPeriodicBackoff.current.delete(sessionId);
        localRefsFetchedAt.current.set(sessionId, Date.now());
        store.setRefreshError(sessionId, 'refs', false);
        store.setSessionRefs(sessionId, refs);
        if (refs.length > 0 && prConsumers.current.has(sessionId)) {
          fetchStatusesForRefs(sessionId, refs, periodic);
        }
      } catch (err) {
        if (gen === ownerGenRef.current && isProviderMountedRef.current) {
          store.setRefreshError(sessionId, 'refs', true);
          if (isDbWorkerQueueOverloadedError(err)) {
            recordLocalOverloadFailure();
            const consumer = prConsumers.current.get(sessionId);
            if (consumer && !consumer.deviceId && !pending.has(sessionId)) {
              pending.set(sessionId, periodic);
            }
          } else {
            const prev = localSessionPeriodicBackoff.current.get(sessionId);
            const failures = (prev?.failures ?? 0) + 1;
            const delayMs = Math.min(
              PR_REMOTE_FAILURE_BACKOFF_MAX_MS,
              PR_STATUS_REFRESH_INTERVAL_MS * 2 ** Math.min(failures, 4),
            );
            setBoundedMapEntry(localSessionPeriodicBackoff.current, sessionId, {
              failures,
              retryAt: Date.now() + delayMs,
            });
          }
        }
        log.warn('local pr refs fetch failed', String(err));
      }
    })().finally(() => {
      active.delete(key);
      drainPendingLocalRefs();
    });
  }).current;

  const refreshConsumer = useRef((sessionId: string, deviceId?: string, periodic = false) => {
    if (deviceId) fetchRefsForRemoteSession(sessionId, deviceId, periodic);
    else fetchRefsForLocalSession(sessionId, periodic);
    fetchStatusesForRefs(sessionId, store.getRefs(sessionId), periodic);
  }).current;

  const ensurePrStatus = useRef((sessionId: string, ref: PrIdentity, deviceId?: string) => {
    const key = prStatusKey(ref);
    const cacheKey = `${sessionId}\0${key}`;
    const watchers = hoverWatchers.current;
    watchers.set(cacheKey, (watchers.get(cacheKey) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const count = watchers.get(cacheKey) ?? 0;
      if (count <= 1) watchers.delete(cacheKey);
      else watchers.set(cacheKey, count - 1);
    };

    const existing = store.getStatus(sessionId, key);
    const existingSettled =
      existing !== undefined && (existing.ok || existing.reason === 'not-found');
    if (
      existingSettled &&
      prConsumers.current.has(sessionId) &&
      store
        .getRefs(sessionId)
        .slice(0, MAX_TASK_STATUS_QUERIES)
        .some((item) => prStatusKey(item) === key)
    ) {
      return release;
    }
    const fetchedAt = hoverStatusFetchedAt.current.get(cacheKey);
    if (existingSettled && fetchedAt !== undefined && Date.now() - fetchedAt < HOVER_STATUS_TTL_MS) {
      return release;
    }
    const gen = ownerGenRef.current;
    if (hoverStatusInFlight.current.get(cacheKey) === gen) return release;
    const targetDeviceId =
      deviceId ??
      remoteDeviceBySession.current.get(sessionId) ??
      prConsumers.current.get(sessionId)?.deviceId;
    if (targetDeviceId) {
      if (sessionId === CHAT_LINK_HOVER_SESSION_BUCKET) return release;
      if (!canRunRemoteRead(false)) return release;
      if (isRemoteDeviceMarkedDisconnected(targetDeviceId)) return release;
      if (unresponsiveDevicesStore.has(targetDeviceId)) return release;
      const sessionOwnsRef = store.getRefs(sessionId).some((item) => prStatusKey(item) === key);
      const cached = sessionOwnsRef
        ? remoteDeviceStatusCache.current.get(targetDeviceId)?.get(key)
        : undefined;
      if (cached && cached.gen === gen && Date.now() - cached.startedAt < HOVER_STATUS_TTL_MS) {
        hoverStatusFetchedAt.current.set(cacheKey, cached.startedAt);
        store.applyStatuses(sessionId, [cached.result], cached.storePushSeq);
        return release;
      }
    }
    hoverStatusInFlight.current.set(cacheKey, gen);
    void (async () => {
      try {
        const query = prStatusQuery(ref);
        const startSeq = store.getPushSeq();
        const results = targetDeviceId
          ? await remoteLanes.run(targetDeviceId, async () => {
              if (
                gen !== ownerGenRef.current ||
                !watchers.has(cacheKey) ||
                !canRunRemoteRead(false) ||
                isRemoteDeviceMarkedDisconnected(targetDeviceId) ||
                unresponsiveDevicesStore.has(targetDeviceId)
              ) {
                return undefined;
              }
              let laneAborted = false;
              const fetched = await remotePrStatuses(
                [query],
                sessionId,
                (channel, args) => {
                  if (
                    gen !== ownerGenRef.current ||
                    !watchers.has(cacheKey) ||
                    !canRunRemoteRead(false) ||
                    isRemoteDeviceMarkedDisconnected(targetDeviceId) ||
                    unresponsiveDevicesStore.has(targetDeviceId)
                  ) {
                    laneAborted = true;
                    return Promise.resolve([]);
                  }
                  return window.electronAPI.deviceLink.invoke(targetDeviceId, channel, args);
                },
                (error) =>
                  logRemoteReadFailure('remote hover MR status fetch failed', error, 'git-context:mr-status'),
              );
              return laneAborted ? undefined : fetched;
            })
          : await window.electronAPI.gitContext.getPrStatuses([query]);
        if (gen !== ownerGenRef.current || !Array.isArray(results)) return;
        if (results.some((result) => result.ok || result.reason === 'not-found')) {
          hoverStatusFetchedAt.current.set(cacheKey, Date.now());
        } else {
          hoverStatusFetchedAt.current.delete(cacheKey);
        }
        if (results.length > 0) store.applyStatuses(sessionId, results, startSeq);
      } catch (err) {
        logRemoteReadFailure('hover pr status fetch failed', err, 'git-context:pr-status');
      } finally {
        if (hoverStatusInFlight.current.get(cacheKey) === gen) {
          hoverStatusInFlight.current.delete(cacheKey);
        }
      }
    })();
    return release;
  }).current;

  const registerPrConsumer = useRef((sessionId: string, deviceId?: string) => {
    const map = prConsumers.current;
    const entry = map.get(sessionId);
    if (entry) {
      entry.count += 1;
      if (deviceId) entry.deviceId = deviceId;
    } else {
      map.set(sessionId, { deviceId, count: 1 });
    }
    refreshConsumer(sessionId, deviceId);
    return () => {
      const cur = map.get(sessionId);
      if (!cur) return;
      if (cur.count <= 1) {
        const releasedDeviceId = cur.deviceId;
        map.delete(sessionId);
        pendingLocalRefs.current.delete(sessionId);
        localSessionPeriodicBackoff.current.delete(sessionId);
        if (pendingLocalRefs.current.size === 0) {
          clearLocalOverloadTimer();
        }
        clearRemotePeriodicBackoffForSession(sessionId);
        if (releasedDeviceId) {
          let deviceStillUsed = false;
          for (const remaining of map.values()) {
            if (remaining.deviceId === releasedDeviceId) {
              deviceStillUsed = true;
              break;
            }
          }
          if (!deviceStillUsed) {
            clearRemotePeriodicBackoffForDevice(releasedDeviceId);
            remotePeriodicProbeCursor.current.delete(releasedDeviceId);
          }
        }
      } else {
        cur.count -= 1;
      }
    };
  }).current;

  useEffect(() => {
    if (waitingForAssignment) return;
    nativeWindowHiddenRef.current = getNativeWindowHidden();
    let lastRelayStatus: 'stopped' | 'connecting' | 'online' | null = null;
    const presenceOnlineByDevice = new Map<string, boolean>();
    const unresponsiveByDevice = new Set<string>();
    const isForegroundVisible = () =>
      !(typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) &&
      !(nativeWindowHiddenRef.current ?? isWindowHidden());
    const unsubscribe = window.electronAPI.gitContext.onGithubConnected?.(() => {
      ownerGenRef.current += 1;
      pendingLocalRefs.current.clear();
      localSessionPeriodicBackoff.current.clear();
      resetLocalOverloadBackoff();
      hoverStatusFetchedAt.current.clear();
      remoteStatusesFetched.current.clear();
      remoteDeviceStatusCache.current.clear();
      remotePushSeqByKeyRef.current.clear();
      remotePushObservedAtByKeyRef.current.clear();
      remoteDevicePeriodicBackoff.current.clear();
      remoteSessionPeriodicBackoff.current.clear();
      remotePeriodicProbeCursor.current.clear();
      for (const [sessionId, entry] of prConsumers.current) {
        refreshConsumer(sessionId, entry.deviceId);
      }
    });
    const refreshAll = (periodic = false) => {
      if (typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) return;
      if (nativeWindowHiddenRef.current ?? isWindowHidden()) return;
      if (periodic) {
        periodicTickRef.current += 1;
        remoteStatusesFetched.current.clear();
        remoteDeviceStatusCache.current.clear();
        const remoteByDevice = new Map<string, string[]>();
        for (const [sessionId, entry] of prConsumers.current) {
          if (entry.deviceId) {
            const list = remoteByDevice.get(entry.deviceId);
            if (list) list.push(sessionId);
            else remoteByDevice.set(entry.deviceId, [sessionId]);
          } else {
            refreshConsumer(sessionId, undefined, true);
          }
        }
        for (const [deviceId, sessions] of remoteByDevice) {
          const offset = (remotePeriodicProbeCursor.current.get(deviceId)?.offset ?? 0) % sessions.length;
          for (let i = 0; i < sessions.length; i += 1) {
            refreshConsumer(sessions[(offset + i) % sessions.length], deviceId, true);
          }
        }
        return;
      }
      for (const [sessionId, entry] of prConsumers.current) {
        refreshConsumer(sessionId, entry.deviceId, false);
      }
    };
    const recoverDevice = (deviceId?: string) => {
      if (deviceId) {
        const hadDeviceBackoff = clearRemotePeriodicBackoffForDevice(deviceId);
        let hadSessionBackoff = false;
        for (const [sessionId, entry] of prConsumers.current) {
          if (entry.deviceId === deviceId && clearRemotePeriodicBackoffForSession(sessionId)) {
            hadSessionBackoff = true;
          }
        }
        if (!hadDeviceBackoff && !hadSessionBackoff) return;
        if (!isForegroundVisible()) return;
        for (const [sessionId, entry] of prConsumers.current) {
          if (entry.deviceId === deviceId) refreshConsumer(sessionId, entry.deviceId);
        }
        return;
      }
      if (
        remoteDevicePeriodicBackoff.current.size === 0 &&
        remoteSessionPeriodicBackoff.current.size === 0
      ) {
        return;
      }
      remoteDevicePeriodicBackoff.current.clear();
      remoteSessionPeriodicBackoff.current.clear();
      if (!isForegroundVisible()) return;
      for (const [sessionId, entry] of prConsumers.current) {
        if (entry.deviceId) refreshConsumer(sessionId, entry.deviceId);
      }
    };
    const onFocus = () => {
      refreshAll();
      drainPendingLocalRefs();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        clearLocalOverloadTimer();
        return;
      }
      if (typeof document !== 'undefined' && !document.hidden) {
        refreshAll();
        drainPendingLocalRefs();
      }
    };
    const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      nativeWindowHiddenRef.current = hidden;
      if (hidden) {
        clearLocalOverloadTimer();
        return;
      }
      refreshAll();
      drainPendingLocalRefs();
    });
    const link = window.electronAPI?.deviceLink;
    const offPresence = link?.onPresenceChanged?.((snapshot) => {
      const online = snapshot.online && snapshot.remoteControlEnabled !== false;
      const wasOnline = presenceOnlineByDevice.get(snapshot.deviceId);
      setBoundedMapEntry(presenceOnlineByDevice, snapshot.deviceId, online);
      if (online && wasOnline === false) {
        recoverDevice(snapshot.deviceId);
      }
    });
    const offStatus = link?.onStatusChanged?.((payload) => {
      const previousStatus = lastRelayStatus;
      lastRelayStatus = payload.status;
      if (payload.dataPathChangedDeviceId) {
        recoverDevice(payload.dataPathChangedDeviceId);
      } else if (payload.status === 'online' && previousStatus !== null && previousStatus !== 'online') {
        recoverDevice();
      }
    });
    const offReopened = link?.onPeerLinkReopened?.((event) => {
      recoverDevice(event.deviceId);
    });
    const offReset = link?.onPeerLinkReset?.((event) => {
      if (event.offline !== true) {
        recoverDevice(event.deviceId);
      }
    });
    const offResponsiveness = link?.onResponsivenessChanged?.((event) => {
      if (event.unresponsive) {
        unresponsiveByDevice.add(event.deviceId);
        return;
      }
      const wasUnresponsive = unresponsiveByDevice.delete(event.deviceId);
      if (event.recovered === true || (wasUnresponsive && event.recovered !== false)) {
        recoverDevice(event.deviceId);
      }
    });
    const interval = setInterval(() => {
      refreshAll(true);
    }, PR_STATUS_REFRESH_INTERVAL_MS);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      unsubscribe?.();
      offHidden?.();
      offPresence?.();
      offStatus?.();
      offReopened?.();
      offReset?.();
      offResponsiveness?.();
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [clearLocalOverloadTimer, drainPendingLocalRefs, refreshConsumer, resetLocalOverloadBackoff, waitingForAssignment]);

  const actionsValue = useMemo(
    () => ({ registerPrConsumer, fetchStatusesForSession, ensurePrStatus, invalidateRemotePrRefs }),
    [registerPrConsumer, fetchStatusesForSession, ensurePrStatus, invalidateRemotePrRefs],
  );

  return (
    <PrStoreContext.Provider value={store}>
      <PrActionsContext.Provider value={actionsValue}>{children}</PrActionsContext.Provider>
    </PrStoreContext.Provider>
  );
}

export function usePrRefsForSession(sessionId: string): SessionPrRef[] {
  const store = useContext(PrStoreContext);
  return useSyncExternalStore(
    store.subscribe,
    () => store.getRefs(sessionId),
    () => store.getRefs(sessionId),
  );
}

export function usePrRefsForSessions(sessionIds: readonly string[]): SessionPrRef[] {
  const store = useContext(PrStoreContext);
  const previous = useRef<SessionPrRef[]>([]);
  const read = () => {
    const next = sessionIds.flatMap(id => store.getRefs(id).slice(0, MAX_STATUS_QUERIES));
    if (next.length !== previous.current.length || next.some((ref, i) => ref !== previous.current[i])) previous.current = next;
    return previous.current;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

export function usePrStatus(sessionId: string, key: string): PrStatusResult | undefined {
  const store = useContext(PrStoreContext);
  return useSyncExternalStore(
    store.subscribe,
    () => store.getStatus(sessionId, key),
    () => store.getStatus(sessionId, key),
  );
}

interface PrStatusesContextValue {
  refreshError: boolean;
  statuses: ReadonlyMap<string, PrStatusResult>;
  successfulStatuses: ReadonlyMap<string, PrStatusResult>;
  fetchStatusesForSession: (sessionId: string) => void;
}

export function usePrStatuses(sessionId: string): PrStatusesContextValue {
  const store = useContext(PrStoreContext);
  const { fetchStatusesForSession } = useContext(PrActionsContext);
  const statuses = useSyncExternalStore(
    store.subscribe,
    () => store.getStatusesForSession(sessionId),
    () => store.getStatusesForSession(sessionId),
  );
  const successfulStatuses = useSyncExternalStore(
    store.subscribe,
    () => store.getSuccessfulStatusesForSession(sessionId),
    () => store.getSuccessfulStatusesForSession(sessionId),
  );
  const refreshError = useSyncExternalStore(
    store.subscribe,
    () => store.hasRefreshError(sessionId),
    () => store.hasRefreshError(sessionId),
  );
  return useMemo(
    () => ({ statuses, successfulStatuses, refreshError, fetchStatusesForSession }),
    [statuses, successfulStatuses, refreshError, fetchStatusesForSession],
  );
}

export function usePrActions(): PrActionsContextValue {
  return useContext(PrActionsContext);
}

export function useTaskPrArchiveEligibility(sessionId: string): { eligible: boolean; checkEligibility: () => boolean } {
  const store = useContext(PrStoreContext);
  const checkEligibility = useCallback(() => areAllTaskPrsMerged(
    store.getRefs(sessionId), store.getStatusesForSession(sessionId), store.hasRefreshError(sessionId),
  ), [store, sessionId]);
  const eligible = useSyncExternalStore(store.subscribe, checkEligibility, checkEligibility);
  return { eligible, checkEligibility };
}

export interface LocalPrAuthAlertSummary {
  github?: { reason: 'gh-missing' | 'gh-not-logged-in'; affectedPrCount: number };
  gitlab?: {
    reason: 'glab-not-logged-in';
    affectedPrCount: number;
    host?: string;
    hosts?: string[];
  };
}

export function useLocalPrAuthAlerts(
  localSessionIds: ReadonlySet<string>,
): LocalPrAuthAlertSummary {
  const store = useContext(PrStoreContext);
  const previous = useRef<{ key: string; value: LocalPrAuthAlertSummary }>({
    key: '{}',
    value: {},
  });
  const read = () => {
    const next = store.getLocalAuthAlertSummary(localSessionIds);
    const nextKey = JSON.stringify(next);
    if (nextKey !== previous.current.key) {
      previous.current = { key: nextKey, value: next };
    }
    return previous.current.value;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}
