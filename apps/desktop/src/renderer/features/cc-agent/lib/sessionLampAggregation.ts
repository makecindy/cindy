import { useSyncExternalStore } from 'react';
import {
  getRemoteSessionActivity,
  getRemoteSessionPhaseRevision,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { getStartingSessionIds } from '@/lib/sessionStartingStore';
import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { type AttentionKind } from '@/lib/sessionAttentionStore';
import { isRestoredAwaitingQuestion } from '@/lib/restoredAwaitingQuestions';

const TONE_RANK: Record<AttentionKind, number> = { error: 3, awaiting: 2, done: 1 };

let cachedWorkerLinks: ReturnType<typeof remoteProjectsStore.getActiveWorkerLinks> | undefined;
let cachedWorkerActivityRevision = -1;
let runningRemoteLeads = new Set<string>();

function remoteLeadKey(id: string, deviceId: string): string {
  return JSON.stringify([deviceId, id]);
}

export function remoteLeadHasRunningWorker(id: string, deviceId: string): boolean {
  const workers = remoteProjectsStore.getActiveWorkerLinks();
  const revision = getRemoteSessionPhaseRevision();
  if (workers !== cachedWorkerLinks || revision !== cachedWorkerActivityRevision) {
    cachedWorkerLinks = workers;
    cachedWorkerActivityRevision = revision;
    runningRemoteLeads = new Set();
    for (const { workerId, deviceId: owner, leadId } of workers) {
      if (getRemoteSessionActivity(workerId, owner)?.phase === 'running') {
        runningRemoteLeads.add(remoteLeadKey(leadId, owner));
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
  const schedule = deviceId ? remoteProjectsStore.getSessionScheduleInfo(id, deviceId) : undefined;
  if (schedule?.hasUnreadFailedRun) return { running: workerRunning || remote?.phase === 'running', tone: 'error' };
  if (!remote && schedule?.hasUnreadRun) return { running: workerRunning, tone: 'done' };
  if (!remote) return workerRunning ? { running: true, tone: null } : null;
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
  const restored = isRestoredAwaitingQuestion(id);
  if (!notifications.has(id)) return restored ? 'awaiting' : null;
  const kind = attentionKinds.get(id);
  if (kind === 'error' || urgentSessionIds.has(id)) return 'error';
  if (kind === 'awaiting' || restored) return 'awaiting';
  return 'done';
}

export interface SessionLampContext {
  runningSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds: ReadonlySet<string>;
}

export interface SessionLampAggregate {
  readonly running: boolean;
  readonly dotTone: AttentionKind | null;
}

function lampStates(running: boolean) {
  return {
    none: Object.freeze({ running, dotTone: null }),
    done: Object.freeze({ running, dotTone: 'done' }),
    awaiting: Object.freeze({ running, dotTone: 'awaiting' }),
    error: Object.freeze({ running, dotTone: 'error' }),
  };
}

const runningLamps = lampStates(true);
const idleLamps = lampStates(false);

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
    if (!deviceLinkDeviceId) consider(dotToneOf(id, ctx.notifications, ctx.attentionKinds, ctx.urgentSessionIds));
    const remote = remoteLampOf(id, deviceLinkDeviceId);
    if (remote) {
      if (remote.running) running = true;
      consider(remote.tone);
    }
  }
  return (running ? runningLamps : idleLamps)[best ?? 'none'];
}
