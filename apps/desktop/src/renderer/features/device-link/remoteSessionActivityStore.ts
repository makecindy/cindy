import { useMemo, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { firstRunningActivityTimes } from '@/state/runningActivityTimes';
import {
  isSessionRightStatusWaitingOrError,
  reconcileLegacySessionErrorDeadline,
  resolveSessionRightStatus,
  resolveSessionErrorAttentionDeadline,
  type SessionErrorAttentionDeadline,
  type SessionInterruptionState,
} from '@cindy/maker-shared/session-activity';
import {
  createRemoteAttentionSuppression,
  isRemoteActivitySuppressed,
  type OptimisticRemoteAttentionSuppression,
  type RemoteAttentionReadIntent,
} from '@cindy/maker-shared/optimistic-read-state';

export type RemoteSessionActivityPhase = 'running' | 'needs-interaction' | 'completed' | 'error';

export interface RemoteSessionActivity {
  completionToken?: string;
  sessionId: string;
  phase: RemoteSessionActivityPhase;
  compactDetail: string;
  summaryFormat?: 'plain-text';
  workingPhase?: string;
  interactionKind?: string;
  attention: boolean;
  errorAttention?: SessionErrorAttentionDeadline;
  completionNotification?: 'pending' | 'teammate' | 'silent';
  turnInboxPolicy?: 'silent' | 'notify';
  recovered?: boolean;
  terminalTurnStartedAtMs?: number;
}

export function isRemoteSessionActivityActive(
  activity: RemoteSessionActivity | undefined,
): boolean {
  return activity?.phase === 'running' || activity?.phase === 'needs-interaction';
}

const listeners = new Set<(deviceId?: string, sessionId?: string) => void>();
const actionableListeners = new Set<() => void>();
const runningActivityListeners = new Set<() => void>();
const activityByDevice = new Map<string, Map<string, RemoteSessionActivity>>();
const liveGenerations = new Map<string, number>();
let liveGenerationSequence = 0;
const EMPTY_ACTIONABLE_REMOTE_ACTIVITIES: ReadonlyMap<string, RemoteSessionActivity> = new Map();
let actionableRemoteActivities: ReadonlyMap<string, RemoteSessionActivity> = EMPTY_ACTIONABLE_REMOTE_ACTIVITIES;
const EMPTY_REMOTE_RUNNING_ACTIVITY_AT: ReadonlyMap<string, number> = new Map();
const runningActivityByRow = new Map<string, number>();
let remoteRunningActivityAt: ReadonlyMap<string, number> = EMPTY_REMOTE_RUNNING_ACTIVITY_AT;
let remoteFirstRunningActivityAt = EMPTY_REMOTE_RUNNING_ACTIVITY_AT;
type StoredRemoteAttention = OptimisticRemoteAttentionSuppression & { confirmed: boolean };
const suppressedByDevice = new Map<string, Map<string, StoredRemoteAttention>>();
const activityPushSeqByDevice = new Map<string, Map<string, number>>();
let activityPushSeqCounter = 0;
const remoteErrorExpiresAt = new Map<string, { deviceId: string; sessionId: string; expiresAt: number }>();
const MAX_REMOTE_ERROR_TIMER_MS = 2_147_483_647;
let remoteErrorExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let revision = 0;
let phaseRevision = 0;

function clearRemoteErrorExpiryTimer(): void {
  if (remoteErrorExpiryTimer === null) return;
  clearTimeout(remoteErrorExpiryTimer);
  remoteErrorExpiryTimer = null;
}

function expireStaleRemoteErrors(now: number = Date.now()): void {
  clearRemoteErrorExpiryTimer();
  const expired: Array<{ deviceId: string; sessionId: string }> = [];
  for (const [key, entry] of remoteErrorExpiresAt) {
    if (entry.expiresAt <= now) {
      remoteErrorExpiresAt.delete(key);
      expired.push({ deviceId: entry.deviceId, sessionId: entry.sessionId });
    }
  }
  for (const { deviceId, sessionId } of expired) {
    const activity = activityByDevice.get(deviceId)?.get(sessionId);
    if (activity?.phase === 'error' && activity.attention) {
      emit(deviceId, sessionId);
    }
  }
  scheduleRemoteErrorExpiryTimer();
}

function scheduleRemoteErrorExpiryTimer(): void {
  clearRemoteErrorExpiryTimer();
  if (remoteErrorExpiresAt.size === 0) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of remoteErrorExpiresAt.values()) {
    if (entry.expiresAt < earliest) earliest = entry.expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.min(MAX_REMOTE_ERROR_TIMER_MS, Math.max(0, earliest - Date.now()));
  remoteErrorExpiryTimer = setTimeout(() => {
    remoteErrorExpiryTimer = null;
    expireStaleRemoteErrors();
  }, delay);
}

function syncRemoteErrorExpiry(deviceId: string, sessionId: string, activity: RemoteSessionActivity | undefined): void {
  const key = remoteActionableActivityKey(sessionId, deviceId);
  const expiresAt = activity?.errorAttention?.expiresAtMs;
  if (activity?.phase === 'error' && activity.attention && expiresAt !== undefined && expiresAt > Date.now()) {
    remoteErrorExpiresAt.set(key, {
      deviceId,
      sessionId,
      expiresAt,
    });
    scheduleRemoteErrorExpiryTimer();
    return;
  }
  if (remoteErrorExpiresAt.delete(key)) scheduleRemoteErrorExpiryTimer();
}

function dropRemoteErrorExpiriesForDevice(deviceId: string): void {
  let removed = false;
  for (const [key, entry] of remoteErrorExpiresAt) {
    if (entry.deviceId === deviceId) {
      remoteErrorExpiresAt.delete(key);
      removed = true;
    }
  }
  if (removed) scheduleRemoteErrorExpiryTimer();
}

export function remoteActionableActivityKey(sessionId: string, deviceId: string): string {
  return `${deviceId}\0${sessionId}`;
}

function syncActionableRemoteActivities(): boolean {
  const next = new Map<string, RemoteSessionActivity>();
  for (const [deviceId, entries] of activityByDevice) {
    for (const [sessionId] of entries) {
      const visible = getRemoteSessionActivity(sessionId, deviceId);
      if (!visible) continue;
      if (isSessionRightStatusWaitingOrError(resolveSessionRightStatus(visible))) {
        next.set(remoteActionableActivityKey(sessionId, deviceId), visible);
      }
    }
  }
  if (
    next.size === actionableRemoteActivities.size
    && [...next].every(([key, value]) => {
      const prev = actionableRemoteActivities.get(key);
      return prev !== undefined && prev.phase === value.phase && prev.attention === value.attention;
    })
  ) {
    return false;
  }
  actionableRemoteActivities = next.size === 0 ? EMPTY_ACTIONABLE_REMOTE_ACTIVITIES : next;
  return true;
}

function remoteRunningActivityRowKey(deviceId: string, sessionId: string): string {
  return `${deviceId}:${sessionId}`;
}

function syncRemoteRunningActivityAtSnapshot(): void {
  remoteRunningActivityAt = runningActivityByRow.size === 0
    ? EMPTY_REMOTE_RUNNING_ACTIVITY_AT
    : new Map(runningActivityByRow);
  remoteFirstRunningActivityAt = firstRunningActivityTimes(remoteFirstRunningActivityAt, remoteRunningActivityAt);
  for (const l of runningActivityListeners) l();
}

function recordRemoteRunningActivity(deviceId: string, sessionId: string, activityAtMs: number): void {
  if (!Number.isFinite(activityAtMs) || activityAtMs <= 0) return;
  const key = remoteRunningActivityRowKey(deviceId, sessionId);
  const prev = runningActivityByRow.get(key);
  const next = prev === undefined ? activityAtMs : Math.max(prev, activityAtMs);
  if (prev === next) return;
  runningActivityByRow.set(key, next);
  syncRemoteRunningActivityAtSnapshot();
}

function deleteRemoteRunningActivityForSession(deviceId: string, sessionId: string): void {
  if (runningActivityByRow.delete(remoteRunningActivityRowKey(deviceId, sessionId))) {
    syncRemoteRunningActivityAtSnapshot();
  }
}

function deleteRemoteRunningActivityForDevice(deviceId: string): void {
  const prefix = `${deviceId}:`;
  let removed = false;
  for (const key of runningActivityByRow.keys()) {
    if (key.startsWith(prefix)) {
      runningActivityByRow.delete(key);
      removed = true;
    }
  }
  if (removed) syncRemoteRunningActivityAtSnapshot();
}

function clearSuppressionEntry(deviceId: string, sessionId: string): void {
  const map = suppressedByDevice.get(deviceId);
  if (!map?.delete(sessionId)) return;
  if (map.size === 0) suppressedByDevice.delete(deviceId);
}

function confirmSuppressionEntry(deviceId: string, sessionId: string): void {
  const receipt = suppressedByDevice.get(deviceId)?.get(sessionId);
  if (receipt) receipt.confirmed = true;
}

function bumpActivityPushSeq(deviceId: string, sessionId: string): void {
  activityPushSeqCounter += 1;
  let seqs = activityPushSeqByDevice.get(deviceId);
  if (!seqs) {
    seqs = new Map();
    activityPushSeqByDevice.set(deviceId, seqs);
  }
  seqs.set(sessionId, activityPushSeqCounter);
}

export function snapshotRemoteSessionActivityPushSeqs(deviceId: string): ReadonlyMap<string, number> {
  const seqs = activityPushSeqByDevice.get(deviceId);
  return seqs ? new Map(seqs) : new Map();
}

function writeRemoteSessionActivityEntry(
  sessionId: string,
  deviceId: string,
  next: RemoteSessionActivity,
): void {
  let activityMap = activityByDevice.get(deviceId);
  if (!activityMap) {
    activityMap = new Map();
    activityByDevice.set(deviceId, activityMap);
  }
  const previous = activityMap.get(sessionId);
  activityMap.set(sessionId, next);
  syncRemoteErrorExpiry(deviceId, sessionId, next);
  emit(deviceId, sessionId, previous?.phase !== next.phase || !isRemoteSessionActivityActive(next));
}

function retainRemotePolicyTombstone(sessionId: string, deviceId: string, activity: RemoteSessionActivity): void {
  writeRemoteSessionActivityEntry(sessionId, deviceId, { ...activity, attention: false, recovered: false });
}

function emit(deviceId?: string, sessionId?: string, phaseChanged = true): void {
  revision++;
  if (phaseChanged) phaseRevision++;
  const actionableChanged = syncActionableRemoteActivities();
  for (const l of listeners) l(deviceId, sessionId);
  if (actionableChanged) {
    for (const l of actionableListeners) l();
  }
}

function isPhase(value: unknown): value is RemoteSessionActivityPhase {
  return (
    value === 'running' ||
    value === 'needs-interaction' ||
    value === 'completed' ||
    value === 'error'
  );
}

const KNOWN_HOST_PHASES = new Set(['idle', 'running', 'needs-interaction', 'completed', 'error']);

function sameActivity(a: RemoteSessionActivity, b: RemoteSessionActivity): boolean {
  return (
    a.errorAttention === b.errorAttention &&
    a.completionToken === b.completionToken &&
    a.turnInboxPolicy === b.turnInboxPolicy &&
    a.phase === b.phase &&
    a.compactDetail === b.compactDetail &&
    a.summaryFormat === b.summaryFormat &&
    a.workingPhase === b.workingPhase &&
    a.interactionKind === b.interactionKind &&
    a.completionNotification === b.completionNotification &&
    a.recovered === b.recovered &&
    a.attention === b.attention
  );
}

export function subscribeRemoteSessionActivity(
  listener: (deviceId?: string, sessionId?: string) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRemoteSessionActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): RemoteSessionActivity | undefined {
  const activity = deviceId ? activityByDevice.get(deviceId)?.get(sessionId) : undefined;
  if (!activity) return undefined;
  if ((activity.phase === 'completed' || activity.phase === 'error') && !activity.attention) {
    return undefined;
  }
  if (activity.errorAttention && activity.errorAttention.expiresAtMs <= Date.now()) return undefined;
  return activity;
}

export function getRemoteSessionLifecycle(
  sessionId: string,
  deviceId: string | null | undefined,
): RemoteSessionActivity | undefined {
  return deviceId ? activityByDevice.get(deviceId)?.get(sessionId) : undefined;
}

export function getRemoteLiveGeneration(deviceId: string | null | undefined): number {
  return deviceId ? liveGenerations.get(deviceId) ?? 0 : 0;
}

function registerRemoteLiveGeneration(deviceId: string): void {
  if (liveGenerations.has(deviceId)) return;
  liveGenerationSequence += 1;
  liveGenerations.set(deviceId, liveGenerationSequence);
}

export function getRemoteTurnInboxPolicy(sessionId: string, deviceId: string): RemoteSessionActivity['turnInboxPolicy'] {
  return activityByDevice.get(deviceId)?.get(sessionId)?.turnInboxPolicy;
}

export function acknowledgeRemoteSessionActivity(
  sessionId: string,
  deviceId: string,
  intent: RemoteAttentionReadIntent,
): ((accepted: boolean) => void) | undefined {
  if (!deviceId || !sessionId) return undefined;
  const current = getRemoteSessionActivity(sessionId, deviceId);
  const suppression = createRemoteAttentionSuppression(current, intent);
  let suppressedMap = suppressedByDevice.get(deviceId);
  let receipt = suppressedMap?.get(sessionId);
  if (suppression && current) {
    if (!suppressedMap) {
      suppressedMap = new Map();
      suppressedByDevice.set(deviceId, suppressedMap);
    }
    receipt = { ...suppression, confirmed: false };
    suppressedMap.set(sessionId, receipt);
    const hiddenEntry = { ...current, attention: false };
    activityByDevice.get(deviceId)!.set(sessionId, hiddenEntry);
    syncRemoteErrorExpiry(deviceId, sessionId, hiddenEntry);
    emit(deviceId, sessionId);
  }
  if (!receipt || receipt.confirmed || (receipt.phase === 'error' && intent === 'passive')) return undefined;
  const expected = receipt;
  return accepted => {
    if (suppressedByDevice.get(deviceId)?.get(sessionId) !== expected || expected.confirmed) return;
    if (accepted && expected.completionToken) expected.confirmed = true;
    else clearSuppressionEntry(deviceId, sessionId);
    if (accepted) {
      const confirmed = activityByDevice.get(deviceId)?.get(sessionId);
      if (confirmed?.recovered && !confirmed.attention) {
        if (confirmed.turnInboxPolicy) retainRemotePolicyTombstone(sessionId, deviceId, confirmed);
        else removeRemoteSessionActivityEntry(sessionId, deviceId);
      }
      return;
    }
    const activities = activityByDevice.get(deviceId);
    const hidden = activities?.get(sessionId);
    if (!hidden || hidden.attention) return;
    const restored = { ...hidden, attention: true };
    activities!.set(sessionId, restored);
    syncRemoteErrorExpiry(deviceId, sessionId, restored);
    emit(deviceId, sessionId);
  };
}

export function acknowledgeSharedTaskCompletion(sessionId: string, deviceId: string): void {
  if (!isSharedTaskPeer(deviceId)) return;
  acknowledgeRemoteSessionActivity(sessionId, deviceId, 'passive');
}

export function forgetLegacySharedTaskCompletions(deviceId: string): void {
  if (!isSharedTaskPeer(deviceId)) return;
  const activities = activityByDevice.get(deviceId);
  if (!activities) return;
  for (const [sessionId, activity] of activities) {
    if (activity.phase === 'completed' && !activity.attention && !activity.completionToken) {
      removeRemoteSessionActivityEntry(sessionId, deviceId);
    }
  }
}

export function useRemoteSessionActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): RemoteSessionActivity | undefined {
  return useSyncExternalStore(
    subscribeRemoteSessionActivity,
    () => getRemoteSessionActivity(sessionId, deviceId),
    () => getRemoteSessionActivity(sessionId, deviceId),
  );
}

export function useRemoteSessionsPhaseMap(
  sessions: readonly { id: string; deviceLinkDeviceId?: string | null }[],
): ReadonlyMap<string, RemoteSessionActivityPhase> {
  const getSnapshot = (): string => {
    let key = '';
    for (const { id, deviceLinkDeviceId } of sessions) {
      const phase = getRemoteSessionActivity(id, deviceLinkDeviceId)?.phase;
      if (phase) key += `${id}:${phase}|`;
    }
    return key;
  };
  const key = useSyncExternalStore(subscribeRemoteSessionActivity, getSnapshot, getSnapshot);
  return useMemo(() => {
    const map = new Map<string, RemoteSessionActivityPhase>();
    for (const pair of key.split('|')) {
      if (!pair) continue;
      const sep = pair.lastIndexOf(':');
      map.set(pair.slice(0, sep), pair.slice(sep + 1) as RemoteSessionActivityPhase);
    }
    return map;
  }, [key]);
}

export function getRemoteSessionActivityRevision(): number {
  return revision;
}

export function getRemoteSessionPhaseRevision(): number {
  return phaseRevision;
}

const subscribeNever = () => () => {};

function subscribeActionableRemoteActivities(listener: () => void): () => void {
  actionableListeners.add(listener);
  return () => {
    actionableListeners.delete(listener);
  };
}

function getActionableRemoteActivities(): ReadonlyMap<string, RemoteSessionActivity> {
  return actionableRemoteActivities;
}

function getEmptyActionableRemoteActivities(): ReadonlyMap<string, RemoteSessionActivity> {
  return EMPTY_ACTIONABLE_REMOTE_ACTIVITIES;
}

export function useActionableRemoteSessionActivities(
  enabled = true,
): ReadonlyMap<string, RemoteSessionActivity> {
  return useSyncExternalStore(
    enabled ? subscribeActionableRemoteActivities : subscribeNever,
    enabled ? getActionableRemoteActivities : getEmptyActionableRemoteActivities,
    enabled ? getActionableRemoteActivities : getEmptyActionableRemoteActivities,
  );
}

function subscribeRemoteRunningActivityAt(listener: () => void): () => void {
  runningActivityListeners.add(listener);
  return () => {
    runningActivityListeners.delete(listener);
  };
}

function getEmptyRemoteRunningActivityAt(): ReadonlyMap<string, number> {
  return EMPTY_REMOTE_RUNNING_ACTIVITY_AT;
}

export function getRemoteRunningActivityAtByRow(): ReadonlyMap<string, number> {
  return remoteRunningActivityAt;
}

function getRemoteFirstRunningActivityAt(): ReadonlyMap<string, number> {
  return remoteFirstRunningActivityAt;
}

export function useRemoteRunningActivityAtByRow(enabled = true, basis: 'latest' | 'first' = 'latest'): ReadonlyMap<string, number> {
  const snapshot = basis === 'first' ? getRemoteFirstRunningActivityAt : getRemoteRunningActivityAtByRow;
  return useSyncExternalStore(
    enabled ? subscribeRemoteRunningActivityAt : subscribeNever,
    enabled ? snapshot : getEmptyRemoteRunningActivityAt,
    enabled ? snapshot : getEmptyRemoteRunningActivityAt,
  );
}

export function useRemoteSessionActivityRevision(scope: 'all' | 'phase' = 'all'): number {
  const snapshot = scope === 'phase' ? getRemoteSessionPhaseRevision : getRemoteSessionActivityRevision;
  return useSyncExternalStore(subscribeRemoteSessionActivity, snapshot, snapshot);
}

export function applyRemoteSessionActivity(deviceId: string, payload: unknown, turnStartedAtMs?: number | null): void {
  if (typeof payload !== 'object' || payload === null) return;
  const p = payload as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
  if (!deviceId || !sessionId) return;
  bumpActivityPushSeq(deviceId, sessionId);
  if (!isPhase(p.phase)) return;
  const attention = p.attention === true;
  const current = activityByDevice.get(deviceId)?.get(sessionId);
  const errorAttention = p.phase === 'error' && attention
    ? resolveSessionErrorAttentionDeadline({ occurredAtMs: p.lastActivityAtMs, turnStartedAtMs }, current?.errorAttention)
    : undefined;
  const turnInboxPolicy = p.phase === 'completed' && (p.turnInboxPolicy === 'silent' || p.turnInboxPolicy === 'notify')
    ? p.turnInboxPolicy : undefined;
  const keep = p.phase === 'running' || p.phase === 'needs-interaction' || attention || turnInboxPolicy !== undefined;
  if (!keep) {
    removeRemoteSessionActivityEntry(sessionId, deviceId);
    return;
  }
  const next: RemoteSessionActivity = {
    ...(typeof p.completionToken === 'string' && p.completionToken.length > 0 && p.completionToken.length <= 128
      ? { completionToken: p.completionToken } : {}),
    sessionId,
    phase: p.phase,
    compactDetail: typeof p.compactDetail === 'string' ? p.compactDetail : '',
    ...(p.summaryFormat === 'plain-text' ? { summaryFormat: 'plain-text' as const } : {}),
    workingPhase: typeof p.workingPhase === 'string' ? p.workingPhase : undefined,
    interactionKind: typeof p.interactionKind === 'string' ? p.interactionKind : undefined,
    attention,
    ...(errorAttention ? { errorAttention } : {}),
    turnInboxPolicy,
    completionNotification: p.completionNotification === 'pending' || p.completionNotification === 'teammate' || p.completionNotification === 'silent' ? p.completionNotification : undefined,
  };
  let activityMap = activityByDevice.get(deviceId);
  if (!activityMap) {
    activityMap = new Map();
    activityByDevice.set(deviceId, activityMap);
  }
  registerRemoteLiveGeneration(deviceId);
  const suppression = suppressedByDevice.get(deviceId)?.get(sessionId);
  const newerPushedError = next.phase === 'error' && current?.recovered === true
    && isNewerRemoteErrorTurn({
      lastActivityAtMs: typeof p.lastActivityAtMs === 'number' ? p.lastActivityAtMs : undefined,
      startedAtMs: typeof turnStartedAtMs === 'number' ? turnStartedAtMs : undefined,
    }, current.errorAttention);
  const newerPushedCompletion = next.phase === 'completed' && current?.recovered === true
    && isNewerRemoteTurn({
      startedAtMs: typeof p.turnStartedAtMs === 'number' ? p.turnStartedAtMs : undefined,
    }, current.terminalTurnStartedAtMs);
  if (next.phase === 'running' || next.phase === 'needs-interaction' || !next.attention) {
    clearSuppressionEntry(deviceId, sessionId);
  } else if (suppression) {
    if (isRemoteActivitySuppressed(next, suppression)) {
      next.attention = false;
    } else if (current?.recovered && !suppression.confirmed && suppression.phase === next.phase
      && !newerPushedError && !newerPushedCompletion) {
      suppression.completionToken = next.completionToken;
      suppression.compactDetail = next.compactDetail;
      next.attention = false;
      next.recovered = true;
      next.terminalTurnStartedAtMs = current.terminalTurnStartedAtMs;
    } else {
      clearSuppressionEntry(deviceId, sessionId);
    }
  } else if (isSharedTaskPeer(deviceId) && current?.phase === 'completed' && !current.attention &&
      next.phase === 'completed' && (current.completionToken
        ? current.completionToken === next.completionToken
        : sameActivity(current, { ...next, attention: false, completionNotification: current.completionNotification }))) {
    next.attention = false;
  }
  const runningActivityAtMs =
    next.phase === 'running' &&
    typeof p.lastActivityAtMs === 'number' &&
    Number.isFinite(p.lastActivityAtMs) &&
    p.lastActivityAtMs > 0
      ? p.lastActivityAtMs
      : undefined;
  if (current && sameActivity(current, next)) {
    if (next.phase === 'running') {
      if (runningActivityAtMs !== undefined) {
        recordRemoteRunningActivity(deviceId, sessionId, runningActivityAtMs);
      } else {
        deleteRemoteRunningActivityForSession(deviceId, sessionId);
      }
    }
    return;
  }
  activityMap.set(sessionId, next);
  syncRemoteErrorExpiry(deviceId, sessionId, next);
  if (next.phase === 'running' && runningActivityAtMs !== undefined) {
    recordRemoteRunningActivity(deviceId, sessionId, runningActivityAtMs);
  } else {
    deleteRemoteRunningActivityForSession(deviceId, sessionId);
  }
  emit(deviceId, sessionId, current?.phase !== next.phase || !isRemoteSessionActivityActive(next));

}

export function hasRemoteSessionActivityToReconcile(deviceId: string): boolean {
  const activities = activityByDevice.get(deviceId);
  if (!activities) return false;
  for (const activity of activities.values()) {
    if (activity.phase === 'running' || activity.phase === 'needs-interaction') return true;
    if (activity.recovered) return true;
  }
  return false;
}

export interface RemoteHostActivityPhase {
  phase: string;
  attention: boolean;
  lastActivityAtMs?: number;
  startedAtMs?: number;
}

function isNewerRemoteErrorTurn(
  host: Pick<RemoteHostActivityPhase, 'startedAtMs' | 'lastActivityAtMs'>,
  previous: SessionErrorAttentionDeadline | undefined,
): boolean {
  if (!previous) return false;
  if (host.startedAtMs !== undefined && previous.turnStartedAtMs !== undefined) {
    return host.startedAtMs > previous.turnStartedAtMs;
  }
  if (host.lastActivityAtMs !== undefined && previous.occurredAtMs !== undefined) {
    return host.lastActivityAtMs > previous.occurredAtMs;
  }
  return false;
}

function remoteTurnStartedAtMs(host: Pick<RemoteHostActivityPhase, 'startedAtMs' | 'lastActivityAtMs'>): number | undefined {
  return host.startedAtMs ?? host.lastActivityAtMs;
}

function isNewerRemoteTurn(
  host: Pick<RemoteHostActivityPhase, 'startedAtMs' | 'lastActivityAtMs'>,
  previousTurnStartedAtMs: number | undefined,
): boolean {
  if (previousTurnStartedAtMs === undefined) return false;
  const current = remoteTurnStartedAtMs(host);
  if (current === undefined) return false;
  return current > previousTurnStartedAtMs;
}

export function reconcileRemoteSessionActivityWithHostPhase(
  deviceId: string,
  hostActivityBySessionId: ReadonlyMap<string, RemoteHostActivityPhase | undefined>,
  pushSeqsAtRequest?: ReadonlyMap<string, number>,
  absentMeansInactive = false,
  coveredSessionIds?: ReadonlySet<string>,
): void {
  const activities = activityByDevice.get(deviceId);
  if (!activities) return;
  const currentSeqs = activityPushSeqByDevice.get(deviceId);
  for (const [sessionId, activity] of [...activities]) {
    const host = hostActivityBySessionId.get(sessionId);
    if (host === undefined && !hostActivityBySessionId.has(sessionId)) {
      if (!absentMeansInactive) continue;
      if (coveredSessionIds && !coveredSessionIds.has(sessionId)) continue;
      if (pushSeqsAtRequest && pushSeqsAtRequest.get(sessionId) !== currentSeqs?.get(sessionId)) continue;
      if (activity.phase === 'running') {
        removeRemoteSessionActivityEntry(sessionId, deviceId);
      }
      continue;
    }
    if (!host) continue;
    if (!KNOWN_HOST_PHASES.has(host.phase)) continue;
    if (pushSeqsAtRequest && pushSeqsAtRequest.get(sessionId) !== currentSeqs?.get(sessionId)) continue;
    const hostActive = host.phase === 'running' || host.phase === 'needs-interaction';
    if (hostActive) {
      if (!activity.recovered) continue;
      clearSuppressionEntry(deviceId, sessionId);
      writeRemoteSessionActivityEntry(sessionId, deviceId, {
        sessionId,
        phase: host.phase === 'needs-interaction' ? 'needs-interaction' : 'running',
        compactDetail: '',
        attention: host.attention,
      });
      continue;
    }
    const mirrorActive = activity.phase === 'running' || activity.phase === 'needs-interaction';
    const hostTerminal = host.phase === 'completed' || host.phase === 'error';
    if (!mirrorActive && !activity.recovered) {
      if (!host.attention && activity.attention) {
        confirmSuppressionEntry(deviceId, sessionId);
        if (activity.turnInboxPolicy) {
          writeRemoteSessionActivityEntry(sessionId, deviceId, { ...activity, attention: false });
        } else {
          removeRemoteSessionActivityEntry(sessionId, deviceId);
        }
      }
      continue;
    }
    if (!host.attention || !hostTerminal) {
      confirmSuppressionEntry(deviceId, sessionId);
      if (!mirrorActive && activity.turnInboxPolicy) {
        retainRemotePolicyTombstone(sessionId, deviceId, activity);
      } else {
        removeRemoteSessionActivityEntry(sessionId, deviceId);
      }
      continue;
    }
    const { errorAttention: previousErrorAttention, ...rest } = activity;
    const errorAttention = host.phase === 'error'
      ? resolveSessionErrorAttentionDeadline(
        { occurredAtMs: host.lastActivityAtMs, turnStartedAtMs: host.startedAtMs },
        previousErrorAttention,
      )
      : undefined;
    if (activity.phase === host.phase) {
      const newerTurn = host.attention && (
        (host.phase === 'error' && isNewerRemoteErrorTurn(host, previousErrorAttention))
        || (host.phase === 'completed' && isNewerRemoteTurn(host, activity.terminalTurnStartedAtMs))
      );
      if (newerTurn) clearSuppressionEntry(deviceId, sessionId);
      const attention = newerTurn ? true : activity.attention;
      if (attention !== activity.attention || errorAttention !== previousErrorAttention || newerTurn) {
        writeRemoteSessionActivityEntry(sessionId, deviceId, {
          ...rest,
          attention,
          ...(newerTurn ? {
            terminalTurnStartedAtMs: remoteTurnStartedAtMs(host),
            completionToken: undefined,
            completionNotification: undefined,
            turnInboxPolicy: undefined,
            compactDetail: '',
          } : {}),
          ...(errorAttention ? { errorAttention } : {}),
        });
      }
      continue;
    }
    const newerHostTurn = isNewerRemoteTurn(host, activity.terminalTurnStartedAtMs);
    writeRemoteSessionActivityEntry(sessionId, deviceId, {
      ...rest,
      phase: host.phase === 'error' ? 'error' : 'completed',
      attention: true,
      recovered: true,
      compactDetail: '',
      workingPhase: undefined,
      interactionKind: undefined,
      completionToken: undefined,
      ...(newerHostTurn ? { completionNotification: undefined, turnInboxPolicy: undefined } : {}),
      terminalTurnStartedAtMs: remoteTurnStartedAtMs(host),
      ...(errorAttention ? { errorAttention } : {}),
    });
  }
}

export function reconcileRemoteLegacyErrorTurn(
  deviceId: string,
  session: SessionInterruptionState & { id: string },
): void {
  const activities = activityByDevice.get(deviceId);
  const current = activities?.get(session.id);
  if (!activities || current?.phase !== 'error' || !current.attention) return;
  const errorAttention = reconcileLegacySessionErrorDeadline(current.errorAttention, session);
  if (errorAttention === current.errorAttention) return;
  const next = { ...current, errorAttention };
  activities.set(session.id, next);
  syncRemoteErrorExpiry(deviceId, session.id, next);
  emit(deviceId, session.id);
}

export function dropStaleRemoteTerminalActivity(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  const activity = deviceId ? activityByDevice.get(deviceId)?.get(sessionId) : undefined;
  if (!activity) return;
  if (activity.phase !== 'completed' && activity.phase !== 'error') return;
  removeRemoteSessionActivityEntry(sessionId, deviceId);
}

export function clearRemoteSessionActivitySuppression(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  if (!deviceId || !sessionId) return;
  clearSuppressionEntry(deviceId, sessionId);
}

export function rollbackOptimisticRemoteSessionActivity(
  sessionId: string,
  deviceId: string | null | undefined,
  expectedCompletionToken: string,
): boolean {
  if (!deviceId || !sessionId || !expectedCompletionToken) return false;
  const activityMap = activityByDevice.get(deviceId);
  const current = activityMap?.get(sessionId);
  if (!current || current.completionToken !== expectedCompletionToken) return false;
  removeRemoteSessionActivityEntry(sessionId, deviceId);
  return true;
}

export function removeRemoteSessionActivityEntry(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  if (!deviceId) return;
  clearSuppressionEntry(deviceId, sessionId);
  syncRemoteErrorExpiry(deviceId, sessionId, undefined);
  deleteRemoteRunningActivityForSession(deviceId, sessionId);
  const activityMap = activityByDevice.get(deviceId);
  const hadEntry = activityMap?.delete(sessionId) === true;
  if (activityMap?.size === 0) activityByDevice.delete(deviceId);
  activityPushSeqByDevice.get(deviceId)?.delete(sessionId);
  if (!hadEntry) return;
  emit(deviceId, sessionId);
}

export function removeRemoteSessionActivityForDevice(deviceId: string): void {
  suppressedByDevice.delete(deviceId);
  activityPushSeqByDevice.delete(deviceId);
  liveGenerations.delete(deviceId);
  dropRemoteErrorExpiriesForDevice(deviceId);
  deleteRemoteRunningActivityForDevice(deviceId);
  if (activityByDevice.delete(deviceId)) emit(deviceId);
}

export function clearRemoteSessionActivity(matchesDevice?: (deviceId: string) => boolean): void {
  if (
    activityByDevice.size === 0 &&
    suppressedByDevice.size === 0 &&
    activityPushSeqByDevice.size === 0 &&
    liveGenerations.size === 0 &&
    remoteErrorExpiresAt.size === 0 &&
    runningActivityByRow.size === 0
  ) return;
  if (matchesDevice) {
    for (const deviceId of new Set([
      ...activityByDevice.keys(),
      ...suppressedByDevice.keys(),
      ...liveGenerations.keys(),
    ])) {
      if (matchesDevice(deviceId)) removeRemoteSessionActivityForDevice(deviceId);
    }
    for (const deviceId of activityPushSeqByDevice.keys()) {
      if (matchesDevice(deviceId)) activityPushSeqByDevice.delete(deviceId);
    }
    return;
  }
  suppressedByDevice.clear();
  liveGenerations.clear();
  remoteErrorExpiresAt.clear();
  clearRemoteErrorExpiryTimer();
  activityByDevice.clear();
  activityPushSeqByDevice.clear();
  if (runningActivityByRow.size > 0) {
    runningActivityByRow.clear();
    syncRemoteRunningActivityAtSnapshot();
  }
  emit();
}

export function remoteLiveGenerationStatsForTests(): { registered: number; sequence: number } {
  return { registered: liveGenerations.size, sequence: liveGenerationSequence };
}

const unsubscribeRemoteErrorExpiryWake = (() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const onWake = () => {
    if (document.visibilityState === 'hidden') return;
    if (remoteErrorExpiresAt.size > 0) expireStaleRemoteErrors();
  };
  window.addEventListener('focus', onWake);
  document.addEventListener('visibilitychange', onWake);
  return () => {
    window.removeEventListener('focus', onWake);
    document.removeEventListener('visibilitychange', onWake);
  };
})();

if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(() => {
    unsubscribeRemoteErrorExpiryWake?.();
    clearRemoteErrorExpiryTimer();
  });
}
