import { useMemo, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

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
  completionNotification?: 'pending' | 'teammate' | 'silent';
  turnInboxPolicy?: 'silent' | 'notify';
}

export function isRemoteSessionActivityActive(
  activity: RemoteSessionActivity | undefined,
): boolean {
  return activity?.phase === 'running' || activity?.phase === 'needs-interaction';
}

const listeners = new Set<(deviceId?: string, sessionId?: string) => void>();
const activityByDevice = new Map<string, Map<string, RemoteSessionActivity>>();
let revision = 0;

function emit(deviceId?: string, sessionId?: string): void {
  revision++;
  for (const l of listeners) l(deviceId, sessionId);
}

function isPhase(value: unknown): value is RemoteSessionActivityPhase {
  return (
    value === 'running' ||
    value === 'needs-interaction' ||
    value === 'completed' ||
    value === 'error'
  );
}

function sameActivity(a: RemoteSessionActivity, b: RemoteSessionActivity): boolean {
  return (
    a.completionToken === b.completionToken &&
    a.turnInboxPolicy === b.turnInboxPolicy &&
    a.phase === b.phase &&
    a.compactDetail === b.compactDetail &&
    a.summaryFormat === b.summaryFormat &&
    a.workingPhase === b.workingPhase &&
    a.interactionKind === b.interactionKind &&
    a.completionNotification === b.completionNotification &&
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
  return activity?.phase === 'completed' && !activity.attention ? undefined : activity;
}

export function getRemoteTurnInboxPolicy(sessionId: string, deviceId: string): RemoteSessionActivity['turnInboxPolicy'] {
  return activityByDevice.get(deviceId)?.get(sessionId)?.turnInboxPolicy;
}

export function acknowledgeSharedTaskCompletion(sessionId: string, deviceId: string): void {
  if (!isSharedTaskPeer(deviceId)) return;
  const current = getRemoteSessionActivity(sessionId, deviceId);
  if (current?.phase !== 'completed' || !current.attention) return;
  activityByDevice.get(deviceId)!.set(sessionId, { ...current, attention: false });
  emit(deviceId, sessionId);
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

export function useRemoteSessionActivityRevision(): number {
  return useSyncExternalStore(subscribeRemoteSessionActivity, getRemoteSessionActivityRevision, getRemoteSessionActivityRevision);
}

export function applyRemoteSessionActivity(deviceId: string, payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const p = payload as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
  if (!deviceId || !sessionId || !isPhase(p.phase)) return;
  const attention = p.attention === true;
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
    turnInboxPolicy,
    completionNotification: p.completionNotification === 'pending' || p.completionNotification === 'teammate' || p.completionNotification === 'silent' ? p.completionNotification : undefined,
  };
  let activityMap = activityByDevice.get(deviceId);
  if (!activityMap) {
    activityMap = new Map();
    activityByDevice.set(deviceId, activityMap);
  }
  const current = activityMap.get(sessionId);
  if (isSharedTaskPeer(deviceId) && current?.phase === 'completed' && !current.attention &&
      next.phase === 'completed' && (current.completionToken
        ? current.completionToken === next.completionToken
        : sameActivity(current, { ...next, attention: false, completionNotification: current.completionNotification }))) {
    next.attention = false;
  }
  if (current && sameActivity(current, next)) return;
  activityMap.set(sessionId, next);
  emit(deviceId, sessionId);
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

export function removeRemoteSessionActivityEntry(
  sessionId: string,
  deviceId: string | null | undefined,
): void {
  if (!deviceId) return;
  const activityMap = activityByDevice.get(deviceId);
  if (!activityMap?.delete(sessionId)) return;
  if (activityMap.size === 0) activityByDevice.delete(deviceId);
  emit(deviceId, sessionId);
}

export function removeRemoteSessionActivityForDevice(deviceId: string): void {
  if (activityByDevice.delete(deviceId)) emit(deviceId);
}

export function clearRemoteSessionActivity(matchesDevice?: (deviceId: string) => boolean): void {
  if (activityByDevice.size === 0) return;
  if (matchesDevice) {
    for (const deviceId of activityByDevice.keys()) {
      if (matchesDevice(deviceId)) removeRemoteSessionActivityForDevice(deviceId);
    }
    return;
  }
  activityByDevice.clear();
  emit();
}
