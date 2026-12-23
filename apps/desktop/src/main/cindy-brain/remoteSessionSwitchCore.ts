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
  orcaLeadDeviceId?: string;
  agentKind?: string;
}

interface DeviceSwitchCandidate {
  row: RemoteSessionSwitchRow;
  activity: number;
  focusedAt: number;
}

function collectSessionListMatchesByDevice(
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
): Map<string, { row: RemoteSessionSwitchRow; activity: number }> {
  const byDevice = new Map<string, { row: RemoteSessionSwitchRow; activity: number }>();
  for (const device of devices) {
    if (typeof device.deviceId !== 'string' || !device.deviceId || isScopedPeer(device.deviceId)) continue;
    for (const session of device.sessions) {
      if (session.id !== sessionId) continue;
      const activity = sessionListActivityTime(session);
      const prev = byDevice.get(device.deviceId);
      if (prev && activity <= prev.activity) continue;
      const remoteLead = parseOrcaRemoteLead(session.orcaRemoteLead);
      const activeRemoteLead =
        remoteLead && remoteLead.releasedAt === undefined ? remoteLead : null;
      const rawOrcaRole = typeof session.orcaRole === 'string' ? session.orcaRole : null;
      const orcaRole = rawOrcaRole ?? (remoteLead ? 'worker' : null);
      const orcaLeadSessionId =
        typeof session.orcaLeadSessionId === 'string' && session.orcaLeadSessionId.length > 0
          ? session.orcaLeadSessionId
          : (activeRemoteLead?.leadSessionId ?? null);
      byDevice.set(device.deviceId, {
        row: {
          deviceId: device.deviceId,
          source: typeof session.source === 'string' ? session.source : null,
          orcaRole,
          orcaLeadSessionId,
          ...(activeRemoteLead && activeRemoteLead.leadSessionId === orcaLeadSessionId
            ? { orcaLeadDeviceId: activeRemoteLead.leadDeviceId }
            : {}),
          ...(typeof session.agentKind === 'string' && session.agentKind.length > 0
            ? { agentKind: session.agentKind }
            : {}),
        },
        activity,
      });
    }
  }
  return byDevice;
}

function normalizeRemoteSessionSwitchRow(row: RemoteSessionSwitchRow): RemoteSessionSwitchRow {
  if (row.orcaRole !== null || row.orcaLeadSessionId === null || !row.orcaLeadDeviceId) {
    return row;
  }
  return { ...row, orcaRole: 'worker' };
}

function collectSwitchIndexMatchesByDevice(
  devices: readonly CachedDeviceSwitchIndex[],
  sessionId: string,
): Map<string, DeviceSwitchCandidate> {
  const byDevice = new Map<string, DeviceSwitchCandidate>();
  for (const device of devices) {
    if (typeof device.deviceId !== 'string' || !device.deviceId || isScopedPeer(device.deviceId)) continue;
    for (const entry of device.entries) {
      if (entry.id !== sessionId) continue;
      const activity = typeof entry.activityAt === 'number' && Number.isFinite(entry.activityAt) ? entry.activityAt : 0;
      const focusedAt =
        typeof entry.focusedAt === 'number' && Number.isFinite(entry.focusedAt) && entry.focusedAt > 0
          ? entry.focusedAt
          : 0;
      const prev = byDevice.get(device.deviceId);
      if (prev && (focusedAt < prev.focusedAt || (focusedAt === prev.focusedAt && activity <= prev.activity))) {
        continue;
      }
      byDevice.set(device.deviceId, {
        row: normalizeRemoteSessionSwitchRow({
          deviceId: device.deviceId,
          source: entry.source,
          orcaRole: entry.orcaRole,
          orcaLeadSessionId: entry.orcaLeadSessionId,
          ...(entry.orcaLeadDeviceId ? { orcaLeadDeviceId: entry.orcaLeadDeviceId } : {}),
          ...(typeof entry.agentKind === 'string' && entry.agentKind.length > 0
            ? { agentKind: entry.agentKind }
            : {}),
        }),
        activity,
        focusedAt,
      });
    }
  }
  return byDevice;
}

function mergeDeviceCandidate(
  fromSwitchIndex: DeviceSwitchCandidate | undefined,
  fromSessionList: { row: RemoteSessionSwitchRow; activity: number } | undefined,
): DeviceSwitchCandidate | null {
  if (!fromSwitchIndex && !fromSessionList) return null;
  if (!fromSwitchIndex) {
    return {
      row: fromSessionList!.row,
      activity: fromSessionList!.activity,
      focusedAt: 0,
    };
  }
  if (!fromSessionList) return fromSwitchIndex;
  const preferList = fromSessionList.activity > fromSwitchIndex.activity;
  const primary = preferList ? fromSessionList.row : fromSwitchIndex.row;
  const secondary = preferList ? fromSwitchIndex.row : fromSessionList.row;
  const orcaLeadSessionId =
    primary.orcaRole === 'worker' &&
    primary.orcaLeadSessionId === null &&
    secondary.orcaRole === 'worker' &&
    secondary.orcaLeadSessionId !== null &&
    secondary.orcaLeadDeviceId === undefined
      ? secondary.orcaLeadSessionId
      : primary.orcaLeadSessionId;
  const orcaLeadDeviceId = primary.orcaLeadDeviceId ??
    (secondary.orcaLeadSessionId === orcaLeadSessionId ? secondary.orcaLeadDeviceId : undefined);
  return {
    row: { ...primary, orcaLeadSessionId, ...(orcaLeadDeviceId ? { orcaLeadDeviceId } : {}) },
    activity: Math.max(fromSwitchIndex.activity, fromSessionList.activity),
    focusedAt: fromSwitchIndex.focusedAt,
  };
}

export function findRemoteSessionSwitchRow(
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
): RemoteSessionSwitchRow | null {
  return findBestRemoteSessionSwitchRow([], devices, sessionId);
}

export function findBestRemoteSessionSwitchRow(
  switchIndex: readonly CachedDeviceSwitchIndex[],
  devices: readonly CachedDeviceSessions[],
  sessionId: string,
  targetDeviceId?: string,
): RemoteSessionSwitchRow | null {
  const switchByDevice = collectSwitchIndexMatchesByDevice(switchIndex, sessionId);
  const listByDevice = collectSessionListMatchesByDevice(devices, sessionId);
  if (targetDeviceId !== undefined) {
    return mergeDeviceCandidate(switchByDevice.get(targetDeviceId), listByDevice.get(targetDeviceId))?.row ?? null;
  }
  const allDevices = new Set([...switchByDevice.keys(), ...listByDevice.keys()]);
  if (allDevices.size === 0) return null;
  const candidates: DeviceSwitchCandidate[] = [];
  for (const deviceId of allDevices) {
    const merged = mergeDeviceCandidate(switchByDevice.get(deviceId), listByDevice.get(deviceId));
    if (merged) candidates.push(merged);
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].row;
  let bestFocused: DeviceSwitchCandidate | null = null;
  for (const candidate of candidates) {
    if (candidate.focusedAt <= 0) continue;
    if (
      !bestFocused ||
      candidate.focusedAt > bestFocused.focusedAt ||
      (candidate.focusedAt === bestFocused.focusedAt && candidate.activity > bestFocused.activity)
    ) {
      bestFocused = candidate;
    }
  }
  return bestFocused ? bestFocused.row : null;
}

export async function readRemoteSessionSwitchSnapshot(
  sessionId: string,
  targetDeviceId?: string,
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
    return findBestRemoteSessionSwitchRow(switchIndex, devices, sessionId, targetDeviceId);
  } catch {
    return null;
  }
}

export async function resolveGhostFocusPrimaryTarget(
  sessionId: string,
  deps: {
    readLocalSession: (sessionId: string) => Promise<{ orcaRole?: string | null; orcaRemoteLead?: unknown } | null>;
    resolveLocalWorkerLead: (workerSessionId: string) => Promise<string | null>;
    localDeviceId?: () => string | null;
    readRemoteSession: (sessionId: string, targetDeviceId?: string) => Promise<RemoteSessionSwitchRow | null>;
  },
): Promise<{ sessionId: string; deviceId?: string } | null> {
  const state: {
    remoteRow: RemoteSessionSwitchRow | null;
    localRemoteLead: ReturnType<typeof parseOrcaRemoteLead>;
    resolvedLocally: boolean;
    normalizedWorker: boolean;
  } = {
    remoteRow: null,
    localRemoteLead: null,
    resolvedLocally: false,
    normalizedWorker: false,
  };
  const primarySessionId = await resolveGhostPrimarySessionId(
    sessionId,
    async (id) => {
      const local = await deps.readLocalSession(id);
      if (local) {
        state.resolvedLocally = true;
        state.localRemoteLead = parseOrcaRemoteLead(local.orcaRemoteLead);
        const orcaRole = local.orcaRole ?? (state.localRemoteLead ? 'worker' : null);
        state.normalizedWorker = orcaRole === 'worker';
        return { orcaRole };
      }
      const remote = await deps.readRemoteSession(id);
      state.remoteRow = remote ? normalizeRemoteSessionSwitchRow(remote) : null;
      state.normalizedWorker = state.remoteRow?.orcaRole === 'worker';
      return state.remoteRow;
    },
    async (workerSessionId) => {
      if (state.resolvedLocally) {
        if (state.localRemoteLead) {
          return state.localRemoteLead.releasedAt === undefined
            ? state.localRemoteLead.leadSessionId
            : null;
        }
        return deps.resolveLocalWorkerLead(workerSessionId);
      }
      return state.remoteRow?.orcaLeadSessionId ?? null;
    },
  );
  if (primarySessionId === null) return null;
  if (!state.normalizedWorker) {
    return state.resolvedLocally
      ? { sessionId: primarySessionId }
      : {
          sessionId: primarySessionId,
          ...(state.remoteRow?.deviceId ? { deviceId: state.remoteRow.deviceId } : {}),
        };
  }
  if (state.localRemoteLead) {
    const deviceId = state.localRemoteLead.leadDeviceId;
    if (isScopedPeer(deviceId)) return null;
    if (deviceId === deps.localDeviceId?.()) {
      return await deps.readLocalSession(primarySessionId) ? { sessionId: primarySessionId } : null;
    }
    const lead = await deps.readRemoteSession(primarySessionId, deviceId);
    return lead?.deviceId === deviceId ? { sessionId: primarySessionId, deviceId } : null;
  }
  if (state.remoteRow) {
    const deviceId = state.remoteRow.orcaLeadDeviceId ?? state.remoteRow.deviceId;
    if (!state.remoteRow.orcaLeadDeviceId && primarySessionId === sessionId) return null;
    if (isScopedPeer(deviceId)) return null;
    if (state.remoteRow.orcaLeadDeviceId && deviceId === deps.localDeviceId?.()) {
      return await deps.readLocalSession(primarySessionId) ? { sessionId: primarySessionId } : null;
    }
    const lead = await deps.readRemoteSession(primarySessionId, deviceId);
    return lead?.deviceId === deviceId ? { sessionId: primarySessionId, deviceId } : null;
  }
  if (primarySessionId === sessionId) return null;
  const localLead = await deps.readLocalSession(primarySessionId);
  if (localLead) return { sessionId: primarySessionId };
  const remoteLead = await deps.readRemoteSession(primarySessionId);
  if (!remoteLead) return null;
  return { sessionId: primarySessionId, deviceId: remoteLead.deviceId };
}

export async function resolveGhostFocusPrimarySessionId(
  sessionId: string,
  deps: {
    readLocalSession: (sessionId: string) => Promise<{ orcaRole?: string | null; orcaRemoteLead?: unknown } | null>;
    resolveLocalWorkerLead: (workerSessionId: string) => Promise<string | null>;
    readRemoteSession: (sessionId: string) => Promise<RemoteSessionSwitchRow | null>;
  },
): Promise<string | null> {
  let remoteRow: RemoteSessionSwitchRow | null = null;
  let localRemoteLead: ReturnType<typeof parseOrcaRemoteLead> = null;
  let resolvedLocally = false;
  return resolveGhostPrimarySessionId(
    sessionId,
    async (id) => {
      const local = await deps.readLocalSession(id);
      if (local) {
        resolvedLocally = true;
        localRemoteLead = parseOrcaRemoteLead(local.orcaRemoteLead);
        return { orcaRole: local.orcaRole ?? (localRemoteLead ? 'worker' : null) };
      }
      const remote = await deps.readRemoteSession(id);
      remoteRow = remote ? normalizeRemoteSessionSwitchRow(remote) : null;
      return remoteRow;
    },
    async (workerSessionId) => {
      if (resolvedLocally) {
        if (localRemoteLead) {
          return localRemoteLead.releasedAt === undefined ? localRemoteLead.leadSessionId : null;
        }
        return deps.resolveLocalWorkerLead(workerSessionId);
      }
      return remoteRow?.orcaLeadSessionId ?? null;
    },
  );
}
