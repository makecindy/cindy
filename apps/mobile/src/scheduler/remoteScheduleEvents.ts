import { useSyncExternalStore } from 'react';
import {
  isPatchableSkippedScheduleEvent,
  isScheduleTimingOlderThanRun,
  projectScheduleEvent,
  type ScheduleEventProjection,
} from '@cindy/maker-shared/schedule-events';
import { applyAutoRunTimings, type RemoteScheduleAutoRun } from '@cindy/maker-shared/session-list';
import {
  deviceHasFailedScheduleInIndexCache,
  hasCurrentScheduleIndexRecord,
  noteScheduleEventInIndexCache,
} from '@/session/scheduleIndex';

export interface RemoteScheduleTimingPatch {
  scheduleId: string;
  lastFiredAt?: number;
  lastFinishedAt?: number;
  nextFireAt?: number;
}

export interface RemoteScheduleEventSnapshot {
  lastProjection: ScheduleEventProjection | null;
  runsVersion: number;
  scheduleListVersion: number;
  scheduleTimings: ReadonlyMap<string, RemoteScheduleTimingPatch>;
  sessionIndexVersion: number;
  sessionListVersion: number;
  unreadClearVersion: number;
  unreadVersion: number;
  version: number;
}

const emptyTimings: ReadonlyMap<string, RemoteScheduleTimingPatch> = new Map();

const emptySnapshot: RemoteScheduleEventSnapshot = Object.freeze({
  lastProjection: null,
  runsVersion: 0,
  scheduleListVersion: 0,
  scheduleTimings: emptyTimings,
  sessionIndexVersion: 0,
  sessionListVersion: 0,
  unreadClearVersion: 0,
  unreadVersion: 0,
  version: 0,
});

const snapshots = new Map<string, RemoteScheduleEventSnapshot>();
const patchedSkippedRunIds = new Map<string, Map<string, string>>();
const receivedSkippedRunIds = new Map<string, Map<string, string>>();
const mirrorInvalidationVersions = new Map<string, number>();
let nextMirrorInvalidationGeneration = 0;
let mirrorInvalidationSnapshot: ReadonlyMap<string, number> = new Map();
const subs = new Set<() => void>();

function emit(): void {
  for (const sub of subs) sub();
}

export const remoteScheduleEventStore = {
  apply(deviceId: string, payload?: unknown): void {
    if (!deviceId) return;
    let projection = projectScheduleEvent(payload);
    if (
      projection.event.type === 'changed'
      && projection.event.skippedRunId
      && hasCurrentScheduleIndexRecord(deviceId)
      && patchedSkippedRunIds.get(deviceId)?.get(projection.event.scheduleId) === projection.event.skippedRunId
    ) {
      return;
    }
    if (isPatchableSkippedScheduleEvent(projection.event)) {
      const indexReady = hasCurrentScheduleIndexRecord(deviceId);
      const needsFailureRecovery =
        projection.event.preRunCheckSucceeded === true
        && deviceHasFailedScheduleInIndexCache(deviceId, projection.event.scheduleId);
      if (!indexReady || needsFailureRecovery) {
        projection = {
          ...projection,
          refresh: {
            ...projection.refresh,
            sessionIndex: true,
            unreadSummary: needsFailureRecovery,
          },
        };
      }
    }
    const clearsUnread = projection.unreadImpact === 'may-clear-schedule'
      || projection.unreadImpact === 'clear-all';
    if (
      projection.refresh.runRefresh.mode === 'none'
      && !projection.refresh.scheduleList
      && !projection.refresh.sessionIndex
      && !projection.refresh.unreadSummary
      && projection.unreadImpact === 'none'
      && projection.runPatch.status === 'unknown'
    ) return;
    const prev = snapshots.get(deviceId) ?? emptySnapshot;
    let scheduleTimings = prev.scheduleTimings;
    if (projection.event.type === 'ready' || projection.event.type === 'unknown') {
      if (scheduleTimings.size > 0) scheduleTimings = emptyTimings;
      patchedSkippedRunIds.delete(deviceId);
      receivedSkippedRunIds.delete(deviceId);
    } else if (
      projection.event.type === 'changed'
      || projection.event.type === 'fired'
      || projection.event.type === 'completed'
      || projection.event.type === 'failed'
      || projection.event.type === 'deferred'
    ) {
      patchedSkippedRunIds.get(deviceId)?.delete(projection.event.scheduleId);
      if (scheduleTimings.has(projection.event.scheduleId)) {
        const nextTimings = new Map(scheduleTimings);
        nextTimings.delete(projection.event.scheduleId);
        scheduleTimings = nextTimings;
      }
    } else if (
      projection.event.type === 'skipped'
      && (projection.event.lastFiredAt !== undefined
        || projection.event.lastFinishedAt !== undefined
        || projection.event.nextFireAt !== undefined)
    ) {
      const nextTimings = new Map(scheduleTimings);
      nextTimings.set(projection.event.scheduleId, {
        scheduleId: projection.event.scheduleId,
        ...(projection.event.lastFiredAt !== undefined ? { lastFiredAt: projection.event.lastFiredAt } : {}),
        ...(projection.event.lastFinishedAt !== undefined ? { lastFinishedAt: projection.event.lastFinishedAt } : {}),
        ...(projection.event.nextFireAt !== undefined ? { nextFireAt: projection.event.nextFireAt } : {}),
      });
      scheduleTimings = nextTimings;
      if (!projection.refresh.sessionIndex && hasCurrentScheduleIndexRecord(deviceId)) {
        let perSchedule = patchedSkippedRunIds.get(deviceId);
        if (!perSchedule) {
          perSchedule = new Map();
          patchedSkippedRunIds.set(deviceId, perSchedule);
        }
        perSchedule.set(projection.event.scheduleId, projection.event.runId);
      } else {
        patchedSkippedRunIds.get(deviceId)?.delete(projection.event.scheduleId);
      }
    }
    if (projection.event.type === 'skipped' && projection.event.nextFireAt !== undefined) {
      const received = receivedSkippedRunIds.get(deviceId) ?? new Map<string, string>();
      received.set(projection.event.scheduleId, projection.event.runId);
      receivedSkippedRunIds.set(deviceId, received);
    }
    const touchesSessionList =
      projection.event.type === 'ready'
      || projection.event.type === 'unknown'
      || projection.runPatch.sessionId !== null;
    const runningStateChanged =
      projection.event.type !== 'read'
      && projection.event.type !== 'all-read'
      && projection.event.type !== 'fired'
      && (projection.refresh.sessionIndex || projection.refresh.scheduleList);
    noteScheduleEventInIndexCache(deviceId, {
      invalidate: projection.refresh.sessionIndex || projection.refresh.scheduleList || clearsUnread,
      sessionId: projection.runPatch.sessionId,
      scheduleListChanged: projection.refresh.scheduleList,
      runningStateChanged,
      definitionsUnchanged: projection.event.type === 'changed'
        && projection.event.skippedRunId !== undefined
        && receivedSkippedRunIds.get(deviceId)?.get(projection.event.scheduleId) === projection.event.skippedRunId,
      ...(projection.event.type === 'changed' ? { changedScheduleId: projection.event.scheduleId } : {}),
      ...(projection.event.type === 'skipped' && projection.event.nextFireAt !== undefined
        ? { timing: { scheduleId: projection.event.scheduleId, nextFireAt: projection.event.nextFireAt } }
        : {}),
    });
    snapshots.set(deviceId, {
      lastProjection: projection,
      runsVersion: prev.runsVersion + (projection.refresh.runRefresh.mode === 'none' ? 0 : 1),
      scheduleListVersion: prev.scheduleListVersion + (projection.refresh.scheduleList ? 1 : 0),
      scheduleTimings,
      sessionIndexVersion: prev.sessionIndexVersion + (projection.refresh.sessionIndex ? 1 : 0),
      sessionListVersion: prev.sessionListVersion + (touchesSessionList ? 1 : 0),
      unreadClearVersion: prev.unreadClearVersion + (clearsUnread ? 1 : 0),
      unreadVersion: prev.unreadVersion + (projection.refresh.unreadSummary ? 1 : 0),
      version: prev.version + 1,
    });
    emit();
  },

  clearDevice(deviceId: string): void {
    patchedSkippedRunIds.delete(deviceId);
    receivedSkippedRunIds.delete(deviceId);
    if (!snapshots.delete(deviceId)) return;
    emit();
  },

  invalidateDeviceMirror(deviceId: string): void {
    remoteScheduleEventStore.invalidateDeviceMirrors([deviceId]);
  },

  invalidateDeviceMirrors(deviceIds: readonly string[]): void {
    let changed = false;
    for (const deviceId of new Set(deviceIds)) {
      if (!deviceId) continue;
      if (mirrorInvalidationVersions.has(deviceId) && !snapshots.has(deviceId)) continue;
      snapshots.delete(deviceId);
      patchedSkippedRunIds.delete(deviceId);
      receivedSkippedRunIds.delete(deviceId);
      mirrorInvalidationVersions.set(
        deviceId,
        ++nextMirrorInvalidationGeneration,
      );
      changed = true;
    }
    if (!changed) return;
    mirrorInvalidationSnapshot = new Map(mirrorInvalidationVersions);
    emit();
  },

  clearDeviceMirrorInvalidation(deviceId: string): void {
    if (!mirrorInvalidationVersions.delete(deviceId)) return;
    mirrorInvalidationSnapshot = new Map(mirrorInvalidationVersions);
    emit();
  },

  clearAll(): void {
    patchedSkippedRunIds.clear();
    receivedSkippedRunIds.clear();
    if (snapshots.size === 0 && mirrorInvalidationVersions.size === 0) return;
    snapshots.clear();
    mirrorInvalidationVersions.clear();
    mirrorInvalidationSnapshot = new Map();
    emit();
  },

  getSnapshot(deviceId: string): RemoteScheduleEventSnapshot {
    return snapshots.get(deviceId) ?? emptySnapshot;
  },

  getVersion(deviceId: string): number {
    return this.getSnapshot(deviceId).version;
  },

  getMirrorInvalidationSnapshot(): ReadonlyMap<string, number> {
    return mirrorInvalidationSnapshot;
  },

  subscribe(cb: () => void): () => void {
    subs.add(cb);
    return () => subs.delete(cb);
  },
};

export function useRemoteScheduleMirrorInvalidations(): ReadonlyMap<string, number> {
  return useSyncExternalStore(
    remoteScheduleEventStore.subscribe,
    remoteScheduleEventStore.getMirrorInvalidationSnapshot,
  );
}

export function useRemoteScheduleEventSnapshot(deviceId: string): RemoteScheduleEventSnapshot {
  return useSyncExternalStore(
    remoteScheduleEventStore.subscribe,
    () => remoteScheduleEventStore.getSnapshot(deviceId),
  );
}

export function applyRemoteScheduleTimingsToIndex<
  T extends {
    scheduleId: string;
    running: boolean;
    nextFireAt?: number;
    autoRuns?: readonly RemoteScheduleAutoRun[];
    latestRunAt?: number;
    scheduleStatus?: string;
    latestFailedRun?: { scheduleId?: string; scheduleStatus?: string; nextFireAt?: number; firedAt: number; finishedAt?: number };
  },
>(
  index: Map<string, T>,
  timings: ReadonlyMap<string, RemoteScheduleTimingPatch>,
  allowedSessionIds?: ReadonlySet<string>,
): Map<string, T> {
  if (index.size === 0 || timings.size === 0) return index;
  let next: Map<string, T> | null = null;
  for (const [sessionId, info] of index) {
    if (allowedSessionIds && !allowedSessionIds.has(sessionId)) continue;
    const patch = timings.get(info.scheduleId);
    const failedScheduleId = info.latestFailedRun?.scheduleId ?? info.scheduleId;
    const failedPatch = failedScheduleId === info.scheduleId ? patch : timings.get(failedScheduleId);
    const nextAutoRuns = applyAutoRunTimings(info.autoRuns, timings);
    if (!patch && !failedPatch && nextAutoRuns === info.autoRuns) continue;
    const failedRunAt = info.latestFailedRun?.finishedAt ?? info.latestFailedRun?.firedAt;
    const failedTimingIsCurrent = !!failedPatch && !isScheduleTimingOlderThanRun(failedPatch, failedRunAt);
    const applyPrimary = !!patch && !isScheduleTimingOlderThanRun(patch, info.latestRunAt)
      && (failedScheduleId !== info.scheduleId || failedTimingIsCurrent);
    const nextRunning = applyPrimary && patch.lastFinishedAt !== undefined ? false : info.running;
    const nextFireAt = applyPrimary && patch.nextFireAt !== undefined ? patch.nextFireAt : info.nextFireAt;
    const nextLatestRunAt = applyPrimary
      ? (Math.max(info.latestRunAt ?? 0, patch.lastFinishedAt ?? patch.lastFiredAt ?? 0) || info.latestRunAt)
      : info.latestRunAt;
    const failedScheduleStatus = info.latestFailedRun?.scheduleStatus ?? info.scheduleStatus;
    const applyFailed = failedTimingIsCurrent && (failedScheduleId !== info.scheduleId || applyPrimary);
    const nextFailedRun =
      info.latestFailedRun
      && applyFailed
      && failedScheduleStatus === 'active'
      && failedPatch.nextFireAt !== undefined
      && info.latestFailedRun.nextFireAt !== failedPatch.nextFireAt
        ? { ...info.latestFailedRun, nextFireAt: failedPatch.nextFireAt }
        : info.latestFailedRun;
    if (
      nextRunning === info.running
      && nextFireAt === info.nextFireAt
      && nextAutoRuns === info.autoRuns
      && nextLatestRunAt === info.latestRunAt
      && nextFailedRun === info.latestFailedRun
    ) {
      continue;
    }
    next ??= new Map(index);
    next.set(sessionId, {
      ...info,
      running: nextRunning,
      nextFireAt,
      ...(nextAutoRuns ? { autoRuns: nextAutoRuns } : {}),
      ...(nextLatestRunAt !== undefined ? { latestRunAt: nextLatestRunAt } : {}),
      ...(nextFailedRun !== info.latestFailedRun ? { latestFailedRun: nextFailedRun } : {}),
    });
  }
  return next ?? index;
}
