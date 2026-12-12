import { useSyncExternalStore } from 'react';
import {
  getRemoteSessionActivity,
  getRemoteSessionActivityRevision,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { getStartingSessionIds } from '@/lib/sessionStartingStore';
import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getSessionAttentionKind, type AttentionKind } from '@/lib/sessionAttentionStore';

const TONE_RANK: Record<AttentionKind, number> = { error: 3, awaiting: 2, done: 1 };

let cachedWorkerRows: ReturnType<typeof remoteProjectsStore.getMergedRemoteSessions> | undefined;
let cachedWorkerActivityRevision = -1;
let runningRemoteLeads = new Set<string>();

function remoteLeadKey(id: string, deviceId: string): string {
  return JSON.stringify([deviceId, id]);
}

function remoteLeadHasRunningWorker(id: string, deviceId: string): boolean {
  const rows = remoteProjectsStore.getMergedRemoteSessions();
  const revision = getRemoteSessionActivityRevision();
  if (rows !== cachedWorkerRows || revision !== cachedWorkerActivityRevision) {
    cachedWorkerRows = rows;
    cachedWorkerActivityRevision = revision;
    runningRemoteLeads = new Set();
    for (const row of rows) {
      const owner = row.deviceLinkDeviceId;
      if (!row.orcaLeadSessionId || row.status !== 'active' || !owner
        || row.deviceLinkConnectionStatus === 'disconnected' || row.deviceLinkConnectionStatus === 'connecting') continue;
      if (getRemoteSessionActivity(row.id, owner)?.phase === 'running') {
        runningRemoteLeads.add(remoteLeadKey(row.orcaLeadSessionId, owner));
      }
    }
  }
  return runningRemoteLeads.has(remoteLeadKey(id, deviceId));
}

function subscribeRemoteLeadWorkerActivity(listener: () => void): () => void {
  const unsubscribeActivity = subscribeRemoteSessionActivity(listener);
  const unsubscribeRows = remoteProjectsStore.subscribe(listener);
  return () => { unsubscribeActivity(); unsubscribeRows(); };
}

const subscribeNoRemoteLead = () => () => {};

export function useRemoteLeadWorkerRunning(id: string, deviceId: string | null | undefined): boolean {
  const read = () => Boolean(deviceId && remoteLeadHasRunningWorker(id, deviceId));
  return useSyncExternalStore(deviceId ? subscribeRemoteLeadWorkerActivity : subscribeNoRemoteLead, read, read);
}

export function remoteLampOf(id: string, deviceId: string | null | undefined): { running: boolean; tone: AttentionKind | null } | null {
  const remote = getRemoteSessionActivity(id, deviceId);
  const workerRunning = Boolean(deviceId && remoteLeadHasRunningWorker(id, deviceId));
  if (!remote) {
    const manualTone = deviceId ? (getSessionAttentionKind(id, deviceId) ?? null) : null;
    return workerRunning || manualTone ? { running: workerRunning, tone: manualTone } : null;
  }
  if (remote.phase === 'running') return { running: true, tone: null };
  return {
    running: workerRunning,
    tone:
      remote.phase === 'error' ? 'error' : remote.phase === 'needs-interaction' ? 'awaiting' : 'done',
  };
}

export function dotToneOf(
  id: string,
  notifications: ReadonlySet<string>,
  attentionKinds: ReadonlyMap<string, AttentionKind>,
  urgentSessionIds: ReadonlySet<string>,
): AttentionKind | null {
  if (!notifications.has(id)) return null;
  const kind = attentionKinds.get(id);
  if (kind === 'error' || urgentSessionIds.has(id)) return 'error';
  if (kind === 'awaiting') return 'awaiting';
  return 'done';
}

export interface SessionLampContext {
  runningSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds: ReadonlySet<string>;
}

export interface SessionLampAggregate {
  running: boolean;
  dotTone: AttentionKind | null;
}

export function aggregateSessionLamps(
  rows: Iterable<{ id: string; deviceLinkDeviceId?: string | null }>,
  ctx: SessionLampContext,
): SessionLampAggregate {
  let running = false;
  let best: AttentionKind | null = null;
  const consider = (tone: AttentionKind | null) => {
    if (tone && (!best || TONE_RANK[tone] > TONE_RANK[best])) best = tone;
  };
  for (const { id, deviceLinkDeviceId } of rows) {
    if (!deviceLinkDeviceId && ctx.runningSessionIds.has(id)) running = true;
    if (deviceLinkDeviceId && getSessionDeviceId(id) === deviceLinkDeviceId &&
        getStartingSessionIds().has(id)) running = true;
    consider(dotToneOf(id, ctx.notifications, ctx.attentionKinds, ctx.urgentSessionIds));
    const remote = remoteLampOf(id, deviceLinkDeviceId);
    if (remote) {
      if (remote.running) running = true;
      consider(remote.tone);
    }
  }
  return { running, dotTone: best };
}
