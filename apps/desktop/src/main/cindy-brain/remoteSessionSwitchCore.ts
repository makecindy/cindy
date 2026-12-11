import { isScopedPeer } from '@cindy/device-link';
import {
  getMirrorCache,
  type CachedDeviceSessions,
  type CachedDeviceSwitchIndex,
} from '../device-link/mirrorCacheStore.js';
import { sessionListActivityTime } from '../../shared/mirrorCacheSessionList.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { resolveGhostPrimarySessionId } from './subscriptionGateway.js';

export interface RemoteSessionSwitchRow {
  deviceId: string;
  source: string | null;
  orcaRole: string | null;
  orcaLeadSessionId: string | null;
  agentKind?: string;
}

function findSessionListSwitchMatch(
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
): { row: RemoteSessionSwitchRow; activity: number } | null {
  let best: RemoteSessionSwitchRow | null = null;
  let bestActivity = -1;
  for (const device of devices) {
    if (typeof device.deviceId !== 'string' || !device.deviceId || isScopedPeer(device.deviceId)) continue;
    for (const session of device.sessions) {
      if (session.id !== sessionId) continue;
      const activity = sessionListActivityTime(session);
      if (best && activity <= bestActivity) continue;
      const orcaLeadSessionId =
        typeof session.orcaLeadSessionId === 'string' && session.orcaLeadSessionId.length > 0
          ? session.orcaLeadSessionId
          : (parseOrcaRemoteLead(session.orcaRemoteLead)?.leadSessionId ?? null);
      best = {
        deviceId: device.deviceId,
        source: typeof session.source === 'string' ? session.source : null,
        orcaRole: typeof session.orcaRole === 'string' ? session.orcaRole : null,
        orcaLeadSessionId,
        ...(typeof session.agentKind === 'string' && session.agentKind.length > 0
          ? { agentKind: session.agentKind }
          : {}),
      };
      bestActivity = activity;
    }
  }
  return best ? { row: best, activity: bestActivity } : null;
}

function findSwitchIndexMatch(
  devices: readonly CachedDeviceSwitchIndex[],
  sessionId: string,
): { row: RemoteSessionSwitchRow; activity: number } | null {
  let best: RemoteSessionSwitchRow | null = null;
  let bestActivity = -1;
  for (const device of devices) {
    if (typeof device.deviceId !== 'string' || !device.deviceId || isScopedPeer(device.deviceId)) continue;
    for (const entry of device.entries) {
      if (entry.id !== sessionId) continue;
      const activity = typeof entry.activityAt === 'number' && Number.isFinite(entry.activityAt) ? entry.activityAt : 0;
      if (best && activity <= bestActivity) continue;
      best = {
        deviceId: device.deviceId,
        source: entry.source,
        orcaRole: entry.orcaRole,
        orcaLeadSessionId: entry.orcaLeadSessionId,
        ...(typeof entry.agentKind === 'string' && entry.agentKind.length > 0
          ? { agentKind: entry.agentKind }
          : {}),
      };
      bestActivity = activity;
    }
  }
  return best ? { row: best, activity: bestActivity } : null;
}

export function findRemoteSessionSwitchRow(
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
): RemoteSessionSwitchRow | null {
  return findSessionListSwitchMatch(devices, sessionId)?.row ?? null;
}

export function findBestRemoteSessionSwitchRow(
  switchIndex: readonly CachedDeviceSwitchIndex[],
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
): RemoteSessionSwitchRow | null {
  const fromSwitchIndex = findSwitchIndexMatch(switchIndex, sessionId);
  const fromSessionList = findSessionListSwitchMatch(devices, sessionId);
  if (!fromSwitchIndex) return fromSessionList?.row ?? null;
  if (!fromSessionList) return fromSwitchIndex.row;
  return fromSessionList.activity > fromSwitchIndex.activity
    ? fromSessionList.row
    : fromSwitchIndex.row;
}

export async function readRemoteSessionSwitchSnapshot(
  sessionId: string,
  readDevices?: () => Promise<readonly CachedDeviceSessions[]>,
  readSwitchIndex?: () => Promise<readonly CachedDeviceSwitchIndex[]>,
): Promise<RemoteSessionSwitchRow | null> {
  try {
    const useDefaultCache = !readDevices && !readSwitchIndex;
    const [switchIndex, devices] = await Promise.all([
      (readSwitchIndex ?? (useDefaultCache ? () => getMirrorCache().readRemoteSessionSwitchIndex() : async () => []))()
        .catch(() => [] as readonly CachedDeviceSwitchIndex[]),
      (readDevices ?? (useDefaultCache ? () => getMirrorCache().readSessionList() : async () => []))()
        .catch(() => [] as readonly CachedDeviceSessions[]),
    ]);
    return findBestRemoteSessionSwitchRow(switchIndex, devices, sessionId);
  } catch {
    return null;
  }
}

export async function resolveGhostFocusPrimarySessionId(
  sessionId: string,
  deps: {
    readLocalSession: (sessionId: string) => Promise<{ orcaRole?: string | null } | null>;
    resolveLocalWorkerLead: (workerSessionId: string) => Promise<string | null>;
    readRemoteSession: (sessionId: string) => Promise<RemoteSessionSwitchRow | null>;
  },
): Promise<string | null> {
  let remoteRow: RemoteSessionSwitchRow | null = null;
  let resolvedLocally = false;
  return resolveGhostPrimarySessionId(
    sessionId,
    async (id) => {
      const local = await deps.readLocalSession(id);
      if (local) {
        resolvedLocally = true;
        return local;
      }
      remoteRow = await deps.readRemoteSession(id);
      return remoteRow;
    },
    async (workerSessionId) => {
      if (resolvedLocally) return deps.resolveLocalWorkerLead(workerSessionId);
      return remoteRow?.orcaLeadSessionId ?? null;
    },
  );
}
