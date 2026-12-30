import {
  listRetainedWorkerProjections,
  subscribeAllWorkerProjections,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  getRemoteSessionActivityRevision,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { getCurrentAuthDeviceId, subscribeCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { getSessionAttentionKinds } from '@/lib/sessionAttentionStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { isLocalSessionWaiting, subscribeLocalSessionWaits } from './localSessionWaits';

export interface AttentionWorker {
  leadSessionId: string;
  leadDeviceId: string | null;
  workerSessionId: string;
  contentSessionId: string;
  deviceId: string | null;
  deviceName: string | null;
  hostUncertain: boolean;
  failed: boolean;
}

export function subscribeAttentionWorkers(listener: () => void): () => void {
  const stops = [
    subscribeAllWorkerProjections(listener),
    subscribeRemoteSessionActivity(listener),
    subscribeLocalSessionWaits(listener),
    sessionsStore.subscribe(listener),
    remoteProjectsStore.subscribe(listener),
    subscribeCurrentAuthDeviceId(listener),
  ];
  return () => { for (const stop of stops) stop(); };
}

function isWaiting(sessionId: string, deviceId: string | null): boolean {
  return deviceId ? getRemoteSessionActivity(sessionId, deviceId)?.phase === 'needs-interaction' : isLocalSessionWaiting(sessionId);
}

function hasFailed(sessionId: string, deviceId: string | null): boolean {
  if (deviceId) return getRemoteSessionActivity(sessionId, deviceId)?.phase === 'error';
  return getSessionAttentionKinds().get(sessionId) === 'error'
    && !makerChatStore.getRunningSnapshot().get(sessionId)?.isRunning;
}

function localSessions(): readonly Session[] {
  return sessionsStore.getByFilter('active') ?? sessionsStore.getByFilter('all') ?? [];
}

function collectAttentionWorkers(): AttentionWorker[] {
  const result: AttentionWorker[] = [];
  const known = new Set<string>();
  const deviceNames = new Map(remoteProjectsStore.getDeviceList().map((device) => [device.deviceId, device.deviceName]));
  const listed = [
    ...localSessions(),
    ...remoteProjectsStore.getVisibleMergedRemoteSessions(),
  ];
  const listedByKey = new Map(listed.map((session) => [`${session.deviceLinkDeviceId ?? ''}:${session.id}`, session]));
  const findListed = (sessionId: string, deviceId: string | null) => listedByKey.get(`${deviceId ?? ''}:${sessionId}`);
  const currentDeviceId = getCurrentAuthDeviceId();
  for (const [leadSessionId, snapshot] of listRetainedWorkerProjections()) {
    const leadDeviceId = snapshot.leadDeviceId ?? null;
    for (const worker of snapshot.workers) {
      known.add(`${leadDeviceId ?? ''}:${worker.sessionId}`);
      const execution = worker.executionDevice;
      const contentSessionId = execution?.remoteSessionId ?? worker.sessionId;
      const executionDeviceId = execution?.deviceId ?? leadDeviceId;
      const deviceId = executionDeviceId === currentDeviceId ? null : executionDeviceId;
      const listedRows = [findListed(worker.sessionId, leadDeviceId), findListed(contentSessionId, deviceId)]
        .flatMap((session) => session ? [session] : []);
      const waiting = listedRows.some((session) => session.orcaHasPendingQuestion) || isWaiting(contentSessionId, deviceId);
      if (!waiting && !hasFailed(contentSessionId, deviceId)) continue;
      const hostRows = execution ? listedRows : [...listedRows, findListed(leadSessionId, leadDeviceId)]
        .flatMap((session) => session ? [session] : []);
      result.push({
        leadSessionId,
        leadDeviceId,
        workerSessionId: worker.sessionId,
        contentSessionId,
        deviceId,
        deviceName: deviceId ? execution?.deviceName ?? deviceNames.get(deviceId) ?? null : null,
        hostUncertain: worker.executionDeviceUnresolved === true || hostRows.length === 0
          || hostRows.some((session) => Boolean(session.remoteHostId)),
        failed: !waiting,
      });
    }
  }
  for (const session of listed) {
    if (session.orcaRole !== 'worker' || session.status !== 'active' || !session.orcaLeadSessionId) continue;
    const deviceId = session.deviceLinkDeviceId ?? null;
    if (known.has(`${deviceId ?? ''}:${session.id}`)) continue;
    const waiting = session.orcaHasPendingQuestion === true || isWaiting(session.id, deviceId);
    if (!waiting && !hasFailed(session.id, deviceId)) continue;
    result.push({
      leadSessionId: session.orcaLeadSessionId,
      leadDeviceId: deviceId,
      workerSessionId: session.id,
      contentSessionId: session.id,
      deviceId,
      deviceName: session.deviceLinkDeviceName ?? null,
      hostUncertain: Boolean(session.remoteHostId),
      failed: !waiting,
    });
  }
  return result;
}

function attentionInputs(): readonly unknown[] {
  const projections = listRetainedWorkerProjections();
  const workerIds = [
    ...projections.flatMap(([, { workers }]) => workers.map((worker) => worker.executionDevice?.remoteSessionId ?? worker.sessionId)),
    ...localSessions().filter((session) => session.orcaRole === 'worker').map((session) => session.id),
  ];
  return [
    sessionsStore.getByFilter('active') ?? sessionsStore.getByFilter('all'),
    remoteProjectsStore.getVisibleMergedRemoteSessions(),
    remoteProjectsStore.getDeviceList(),
    getCurrentAuthDeviceId(),
    getSessionAttentionKinds(),
    makerChatStore.getRunningSnapshot(),
    getRemoteSessionActivityRevision(),
    ...projections.flat(),
    ...workerIds.map(isLocalSessionWaiting),
  ];
}

let last: { inputs: readonly unknown[]; workers: readonly AttentionWorker[] } | null = null;

export function listAttentionWorkers(): readonly AttentionWorker[] {
  const inputs = attentionInputs();
  if (last?.inputs.length === inputs.length && inputs.every((input, index) => input === last?.inputs[index])) return last.workers;
  last = { inputs, workers: collectAttentionWorkers() };
  return last.workers;
}
