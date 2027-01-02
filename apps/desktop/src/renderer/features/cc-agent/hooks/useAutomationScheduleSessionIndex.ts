import { unreadSnapshot } from '@/lib/unreadSnapshot';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { SchedulerEvent } from '@cindy/maker-scheduler';

import { useRemoteSessionScheduleInfo } from '@/features/device-link/remoteProjectsStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import {
  addSessionAttention,
  clearSessionAttention,
  getSessionAttentionKind,
  hasSessionAttention,
} from '@/lib/sessionAttentionStore';
import type { RunLivenessStatus } from '@/lib/silencedSessionDoneStore';
import {
  clearSchedulerOwnedRun,
  clearSilencedRun,
  getScheduleRunSessionAttentionBaseline,
  getSilencedRunSessionId,
  getSilencedRunSessionIdForAttentionFallback,
  markNextSessionTerminalNotificationOwnedByScheduler,
  markNextSessionDoneSilenced,
  hasAnyRunMarker,
  MARKER_TERMINAL_LINGER_MS,
  reconcileRunMarkers,
  rememberScheduleRunSessionAttentionBaseline,
  restoreInflightRunMarkers,
  restoreRecentlyReadSilentMarkers,
  scheduleClearSchedulerOwnedRun,
  scheduleClearSilencedRun,
} from '@/lib/silencedSessionDoneStore';
import type { FailedScheduleRunSnapshot } from '../../scheduler/lib/failedScheduleDismissal';
import type { AutomationScheduleSessionInfo } from '../lib/automationSidebarGrouping';
import { loadScheduleSidebarIndexSnapshot } from '../../scheduler/lib/scheduleSidebarIndexRuns';
import { subscribeScheduleRunReadSync } from '../../scheduler/lib/scheduleRunReadSync';
import { projectScheduleSidebarIndex } from '../../scheduler/lib/projectScheduleSidebarIndex';

const log = createLogger('AutomationScheduleSessionIndex');

type Primitive = string | number | boolean | symbol | bigint | null | undefined;

type FieldComparators<T extends object> = {
  readonly [K in keyof Required<T>]: (a: T[K], b: T[K]) => boolean;
};

function samePrimitive<T extends Primitive>(a: T, b: T): boolean {
  return a === b;
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function createObjectComparator<T extends object>(
  comparators: FieldComparators<T>,
): (a: T | undefined, b: T | undefined) => boolean {
  const entries = Object.entries(comparators) as Array<[keyof T, (a: unknown, b: unknown) => boolean]>;
  return (a, b) => {
    if (a === b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < entries.length; i += 1) {
      const [key, equal] = entries[i];
      if (!equal(a[key], b[key])) return false;
    }
    return true;
  };
}

const samePrecheckContext = createObjectComparator<NonNullable<FailedScheduleRunSnapshot['precheckContext']>>({
  script: samePrimitive,
  failures: samePrimitive,
  code: samePrimitive,
});

const sameMissingPlugin = createObjectComparator<NonNullable<FailedScheduleRunSnapshot['missingPlugin']>>({
  ghostId: samePrimitive,
  namespace: samePrimitive,
  pluginId: samePrimitive,
  name: samePrimitive,
  installed: samePrimitive,
});

const samePrCheckDiagnosis = createObjectComparator<NonNullable<FailedScheduleRunSnapshot['prCheckDiagnosis']>>({
  kind: samePrimitive,
  host: samePrimitive,
  device: samePrimitive,
  failures: samePrimitive,
  retryAt: samePrimitive,
});

const sameFailedScheduleRunSnapshot = createObjectComparator<FailedScheduleRunSnapshot>({
  runId: samePrimitive,
  firedAt: samePrimitive,
  finishedAt: samePrimitive,
  nextFireAt: samePrimitive,
  scheduleId: samePrimitive,
  scheduleStatus: samePrimitive,
  failureKind: samePrimitive,
  preRunBlocked: samePrimitive,
  scheduleName: samePrimitive,
  precheckContext: samePrecheckContext,
  errorMsg: samePrimitive,
  missingPlugin: sameMissingPlugin,
  prCheckDiagnosis: samePrCheckDiagnosis,
});

const sameAutomationScheduleSessionInfo = createObjectComparator<AutomationScheduleSessionInfo>({
  scheduleId: samePrimitive,
  scheduleName: samePrimitive,
  scheduleStatus: samePrimitive,
  scheduleSource: samePrimitive,
  nextFireAt: samePrimitive,
  workingDir: samePrimitive,
  projectConfigId: samePrimitive,
  unreadRunIds: sameStringArray,
  hasUnreadRun: samePrimitive,
  canSwitchPluginEngine: samePrimitive,
  unreadFailedRunIds: sameStringArray,
  failedScheduleIds: sameStringArray,
  hasFailedRun: samePrimitive,
  latestFailedRun: sameFailedScheduleRunSnapshot,
  latestUnreadFailedRunId: samePrimitive,
  hasUnreadFailedRun: samePrimitive,
});

export function reconcileAutomationScheduleSessionIndex(
  prev: ReadonlyMap<string, AutomationScheduleSessionInfo>,
  next: Map<string, AutomationScheduleSessionInfo>,
): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  let changed = prev.size !== next.size;
  const prevEntries = prev.entries();
  for (const [sessionId, info] of next) {
    const prevOrderEntry = prevEntries.next();
    if (!changed && (prevOrderEntry.done || prevOrderEntry.value[0] !== sessionId)) {
      changed = true;
    }
    const prevInfo = prev.get(sessionId);
    if (prevInfo && sameAutomationScheduleSessionInfo(prevInfo, info)) {
      next.set(sessionId, prevInfo);
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

let publishedIndex: ReadonlyMap<string, AutomationScheduleSessionInfo> = new Map();
const publishedIndexListeners = new Set<() => void>();
const EMPTY_FAILED_SCHEDULE_IDS: ReadonlySet<string> = new Set();
let failedScheduleSessionIds: ReadonlySet<string> = EMPTY_FAILED_SCHEDULE_IDS;
const failedScheduleListeners = new Set<() => void>();
const subscribeNever = () => () => {};

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function syncFailedScheduleSessionIds(nextIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>): void {
  const next = new Set<string>();
  for (const [sessionId, info] of nextIndex) {
    if (info.hasUnreadFailedRun) next.add(sessionId);
  }
  if (sameIdSet(next, failedScheduleSessionIds)) return;
  failedScheduleSessionIds = next.size === 0 ? EMPTY_FAILED_SCHEDULE_IDS : next;
  for (const listener of failedScheduleListeners) listener();
}

type OptimisticUnreadKind = 'success' | 'failed';
interface OptimisticUnread {
  sessionId: string;
  runId: string;
  kind: OptimisticUnreadKind;
}

const optimisticUnreads = new Map<string, OptimisticUnread>();

export function resetAutomationScheduleOptimisticUnreadForTests(): void {
  optimisticUnreads.clear();
}

export function resetAutomationSchedulePublishedIndexForTests(): void {
  publishedIndex = new Map();
  syncFailedScheduleSessionIds(publishedIndex);
  for (const listener of publishedIndexListeners) listener();
}

function rememberOptimisticUnread(
  sessionId: string,
  runId: string,
  kind: OptimisticUnreadKind,
): void {
  if (!sessionId || !runId) return;
  optimisticUnreads.set(runId, { sessionId, runId, kind });
}

function forgetStaleOptimisticUnreads(
  presentRunIds: Iterable<string>,
  inflightRunIds: ReadonlySet<string>,
): void {
  const present = presentRunIds instanceof Set ? presentRunIds : new Set(presentRunIds);
  for (const runId of [...optimisticUnreads.keys()]) {
    if (present.has(runId)) {
      optimisticUnreads.delete(runId);
      continue;
    }
    if (inflightRunIds.has(runId)) continue;
    optimisticUnreads.delete(runId);
  }
}

function applyOptimisticUnreads(next: Map<string, AutomationScheduleSessionInfo>): void {
  for (const overlay of optimisticUnreads.values()) {
    const existing = next.get(overlay.sessionId);
    if (!existing) continue;
    if (!existing.unreadRunIds.includes(overlay.runId)) {
      existing.unreadRunIds.push(overlay.runId);
    }
    if (overlay.kind === 'failed' && !existing.unreadFailedRunIds.includes(overlay.runId)) {
      existing.hasFailedRun = true;
      existing.unreadFailedRunIds.push(overlay.runId);
      existing.latestUnreadFailedRunId = overlay.runId;
    }
    existing.hasUnreadRun = existing.unreadRunIds.length > 0;
    existing.hasUnreadFailedRun = existing.unreadFailedRunIds.length > 0;
  }
}

function publishIndex(next: ReadonlyMap<string, AutomationScheduleSessionInfo>): void {
  if (next === publishedIndex) return;
  publishedIndex = next;
  syncFailedScheduleSessionIds(next);
  for (const listener of publishedIndexListeners) listener();
}

function subscribeFailedScheduleSessionIds(listener: () => void): () => void {
  failedScheduleListeners.add(listener);
  return () => {
    failedScheduleListeners.delete(listener);
  };
}

function getFailedScheduleSessionIds(): ReadonlySet<string> {
  return failedScheduleSessionIds;
}

function getEmptyFailedScheduleSessionIds(): ReadonlySet<string> {
  return EMPTY_FAILED_SCHEDULE_IDS;
}

export function useLocalFailedScheduleSessionIds(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(
    enabled ? subscribeFailedScheduleSessionIds : subscribeNever,
    enabled ? getFailedScheduleSessionIds : getEmptyFailedScheduleSessionIds,
    enabled ? getFailedScheduleSessionIds : getEmptyFailedScheduleSessionIds,
  );
}

function subscribePublishedIndex(listener: () => void): () => void {
  publishedIndexListeners.add(listener);
  return () => {
    publishedIndexListeners.delete(listener);
  };
}

export function getPublishedAutomationScheduleSessionIndex(): ReadonlyMap<
  string,
  AutomationScheduleSessionInfo
> {
  return publishedIndex;
}

export function usePublishedAutomationScheduleSessionIndex(): ReadonlyMap<
  string,
  AutomationScheduleSessionInfo
> {
  return useSyncExternalStore(
    subscribePublishedIndex,
    getPublishedAutomationScheduleSessionIndex,
    getPublishedAutomationScheduleSessionIndex,
  );
}

export function useAutomationScheduleSessionInfo(
  sessionId: string | undefined,
): AutomationScheduleSessionInfo | undefined {
  const remoteInfo = useRemoteSessionScheduleInfo(sessionId ?? '');
  const localInfo = useSyncExternalStore(
    subscribePublishedIndex,
    () => (sessionId ? publishedIndex.get(sessionId) : undefined),
    () => (sessionId ? publishedIndex.get(sessionId) : undefined),
  );
  return remoteInfo ?? localInfo;
}

const REFRESH_RETRY_DELAYS_MS = [2_000, 8_000, 30_000] as const;

const RECONCILE_RECHECK_DELAY_MS = 1_500;

export function useAutomationScheduleSessionIndex(
  activeSessionId?: string,
): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  const [index, setIndex] = useState<ReadonlyMap<string, AutomationScheduleSessionInfo>>(
    () => new Map(),
  );
  const indexRef = useRef(index);
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const refreshSeqRef = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => undefined);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const recheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelledRef = useRef(false);

  const refresh = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    try {
      const { runs, inflightRunIds, inflightPolicies } = await loadScheduleSidebarIndexSnapshot();
      if (!isDataOwnerGenerationCurrent(owner) || refreshSeqRef.current !== seq || cancelledRef.current) return;

      const inflightSet = new Set(inflightRunIds);
      forgetStaleOptimisticUnreads(
        runs.map((run) => run.runId),
        inflightSet,
      );
      restoreInflightRunMarkers(inflightPolicies, hasSessionAttention);
      restoreRecentlyReadSilentMarkers(runs, Date.now(), hasSessionAttention, inflightSet);

      const dbRunStatus = new Map<string, RunLivenessStatus>();
      for (const run of runs) {
        dbRunStatus.set(run.runId, run.status === 'running' ? 'running' : 'terminal');
      }
      const { needsRecheck } = reconcileRunMarkers(dbRunStatus, inflightSet);
      if (needsRecheck && recheckTimerRef.current === null) {
        recheckTimerRef.current = setTimeout(() => {
          recheckTimerRef.current = null;
          void refreshRef.current();
        }, RECONCILE_RECHECK_DELAY_MS);
      }

      const built = projectScheduleSidebarIndex(runs);
      applyOptimisticUnreads(built);
      const snapshot = unreadSnapshot(built, owner);
      const next = unreadSnapshot(publishedIndex).owner === snapshot.owner
        ? reconcileAutomationScheduleSessionIndex(publishedIndex, built)
        : built;
      const current = indexRef.current;
      if (current !== next && !(current.size === 0 && next.size === 0)) {
        indexRef.current = next;
        setIndex(next);
      }
      publishIndex(next);
      retryAttemptRef.current = 0;
    } catch (error) {
      if (refreshSeqRef.current !== seq || cancelledRef.current) return;
      log.warn('failed to build automation schedule session index', {
        error: error instanceof Error ? error.message : String(error),
      });
      const attempt = retryAttemptRef.current;
      const delayMs =
        REFRESH_RETRY_DELAYS_MS[attempt] ??
        (hasAnyRunMarker()
          ? REFRESH_RETRY_DELAYS_MS[REFRESH_RETRY_DELAYS_MS.length - 1]
          : undefined);
      if (delayMs === undefined) return;

      retryAttemptRef.current = attempt + 1;
      if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        void refreshRef.current();
      }, delayMs);
    }
  }, []);

  refreshRef.current = refresh;

  useEffect(() => {
    cancelledRef.current = false;
    void refresh();
    const off = window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const event = raw as SchedulerEvent;
      if (event.type === 'session-bound') {
        markNextSessionTerminalNotificationOwnedByScheduler(event.runId, event.sessionId);
        rememberScheduleRunSessionAttentionBaseline(
          event.runId,
          event.sessionId,
          hasSessionAttention(event.sessionId),
        );
      }
      if (event.type === 'silenced') {
        const baseline = getScheduleRunSessionAttentionBaseline(event.runId);
        markNextSessionDoneSilenced(
          event.runId,
          event.sessionId,
          baseline?.sessionId === event.sessionId
            ? baseline.hadSessionAttention
            : hasSessionAttention(event.sessionId),
        );
        return;
      }
      if (event.type === 'notified') {
        clearSilencedRun(event.runId);
        return;
      }
      if (event.type === 'completed' && event.silenced) {
        let sessionId = getSilencedRunSessionIdForAttentionFallback(event.runId);
        if (!getSilencedRunSessionId(event.runId) && event.sessionId) {
          const baseline = getScheduleRunSessionAttentionBaseline(event.runId);
          markNextSessionDoneSilenced(
            event.runId,
            event.sessionId,
            baseline?.sessionId === event.sessionId
              ? baseline.hadSessionAttention
              : hasSessionAttention(event.sessionId),
          );
          sessionId = getSilencedRunSessionIdForAttentionFallback(event.runId);
        }
        if (sessionId) clearSessionAttention(sessionId);
        scheduleClearSilencedRun(event.runId, MARKER_TERMINAL_LINGER_MS);
      } else if (event.type === 'completed') {
        clearSilencedRun(event.runId);
        if (event.sessionId) {
          rememberOptimisticUnread(event.sessionId, event.runId, 'success');
          const kind = getSessionAttentionKind(event.sessionId);
          if (
            !kind &&
            event.sessionId !== activeSessionIdRef.current
          ) {
            addSessionAttention(event.sessionId, 'done', undefined, { eventId: 'run:' + event.runId });
          }
        }
      } else if (event.type === 'failed' || event.type === 'deferred') {
        clearSilencedRun(event.runId);
        if (event.type === 'failed' && event.sessionId && event.error !== 'aborted' && !event.silenced) {
          rememberOptimisticUnread(event.sessionId, event.runId, 'failed');
        }
      }
      if (event.type === 'completed' || event.type === 'failed') {
        scheduleClearSchedulerOwnedRun(event.runId, MARKER_TERMINAL_LINGER_MS);
      } else if (event.type === 'deferred' || event.type === 'skipped') {
        clearSchedulerOwnedRun(event.runId);
      }
      if (
        event.type === 'changed' ||
        event.type === 'completed' ||
        event.type === 'failed' ||
        event.type === 'session-bound' ||
        event.type === 'read' ||
        event.type === 'all-read' ||
        event.type === 'skipped'
      ) {
        void refresh();
      }
    });
    const offOwner = subscribeDataOwnerGeneration(() => {
      optimisticUnreads.clear();
      const empty = new Map<string, AutomationScheduleSessionInfo>();
      indexRef.current = empty;
      setIndex(empty);
      publishIndex(empty);
      void refresh();
    });
    const offReadSync = subscribeScheduleRunReadSync(() => void refresh());
    return () => {
      cancelledRef.current = true;
      off();
      offOwner();
      offReadSync();
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (recheckTimerRef.current !== null) {
        clearTimeout(recheckTimerRef.current);
        recheckTimerRef.current = null;
      }
    };
  }, [refresh]);

  return index;
}
