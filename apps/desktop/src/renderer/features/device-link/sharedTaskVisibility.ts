import {
  isDeterministicRemoteRefusalError,
  isScopedPeer,
  isTransientPeerUnreachableError,
  REMOTE_DISABLED_COOLDOWN_MAX_PEERS,
  RemoteDisabledPeerCooldown,
  sharedTaskHostPeer,
  type PresenceSnapshot,
  type SharedTaskListItem,
  type SharedTaskOwnedItem,
} from '@cindy/device-link';
import { filterCindyMakeSharedTasks } from '@cindy/maker-shared/cindy-make-feature';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';
import { remoteProjectsStore } from './remoteProjectsStore';
import { revokedDevicesStore } from './revokedDevicesStore';

const log = createLogger('SharedTaskVisibility');

const MAX_CONFIRMED_SOURCE_ENTRIES = 512;
const MAX_CLOSED_OWNED_SHARES = 512;
const remoteDisabledCooldown = new RemoteDisabledPeerCooldown();
const unavailablePresenceHosts = new Set<string>();
interface HostPresenceBaseline {
  online: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  busy: boolean;
  deviceName: string;
  appVersion: string;
}
const lastHostPresenceByDevice = new Map<string, HostPresenceBaseline>();
const hostPresenceGuards = new Set<() => boolean>();
let unsubscribeHostPresence: (() => void) | null = null;
let subscribedHostPresenceApi: unknown = null;
const confirmedSessionSources = new Map<string, string | null>();
const closedOwnedShares = new Set<string>();
const closureListeners = new Set<() => void>();
const recoveryListeners = new Set<(hostDeviceId: string | null) => void>();
let cooldownOwnerScopeKey: string | null = null;

function ensureCooldownOwnerScope(): RemoteDisabledPeerCooldown {
  const owner = getDataOwnerGeneration();
  const key = `${owner.dataOwnerId ?? ''}\u0000${owner.generation}`;
  if (cooldownOwnerScopeKey !== key) {
    cooldownOwnerScopeKey = key;
    remoteDisabledCooldown.clear();
    unavailablePresenceHosts.clear();
    lastHostPresenceByDevice.clear();
    confirmedSessionSources.clear();
    closedOwnedShares.clear();
  }
  return remoteDisabledCooldown;
}

function ownedShareKey(item: SharedTaskOwnedItem): string {
  return [item.ownerAccountId, item.hostDeviceId, item.sessionId, item.sharedTaskId].join('\u0000');
}

export function excludeClosedOwnedShares(items: SharedTaskOwnedItem[]): SharedTaskOwnedItem[] {
  ensureCooldownOwnerScope();
  return items.filter(item => !closedOwnedShares.has(ownedShareKey(item)));
}

export function recordOwnedShareClosures(items: readonly SharedTaskOwnedItem[]): void {
  ensureCooldownOwnerScope();
  let changed = false;
  for (const item of items) {
    const key = ownedShareKey(item);
    if (closedOwnedShares.has(key)) continue;
    if (closedOwnedShares.size >= MAX_CLOSED_OWNED_SHARES) {
      const oldest = closedOwnedShares.values().next().value;
      if (oldest !== undefined) closedOwnedShares.delete(oldest);
    }
    closedOwnedShares.add(key);
    changed = true;
  }
  if (changed) for (const listener of closureListeners) listener();
}

export function subscribeOwnedShareClosure(listener: () => void): () => void {
  closureListeners.add(listener);
  return () => { closureListeners.delete(listener); };
}

function sourceCacheKey(peer: string, sessionId: string): string {
  return `${peer}\u0000${sessionId}`;
}

export function getCachedSharedTaskSessionSource(peer: string, sessionId: string): string | null | undefined {
  ensureCooldownOwnerScope();
  return confirmedSessionSources.get(sourceCacheKey(peer, sessionId));
}

export function rememberSharedTaskSessionSource(peer: string, sessionId: string, source: string | null): void {
  ensureCooldownOwnerScope();
  const key = sourceCacheKey(peer, sessionId);
  if (confirmedSessionSources.has(key)) {
    confirmedSessionSources.delete(key);
  } else if (confirmedSessionSources.size >= MAX_CONFIRMED_SOURCE_ENTRIES) {
    const oldest = confirmedSessionSources.keys().next().value;
    if (oldest !== undefined) confirmedSessionSources.delete(oldest);
  }
  confirmedSessionSources.set(key, source);
}

function notifyRecovery(hostDeviceId: string | null): void {
  for (const listener of recoveryListeners) {
    try {
      listener(hostDeviceId);
    } catch {
    }
  }
}

export function subscribeSharedTaskPeerRecovery(listener: (hostDeviceId: string | null) => void): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

export function isSharedTaskPeerRemoteDisabledCoolingDown(peer: string): boolean {
  return ensureCooldownOwnerScope().shouldSkip(peer);
}

export function recordSharedTaskPeerRemoteDisabled(peer: string): void {
  ensureCooldownOwnerScope().recordDisabled(peer);
}

export function recordSharedTaskPeerUnreachable(peer: string): void {
  ensureCooldownOwnerScope().recordUnreachable(peer);
}

export function clearSharedTaskPeerRemoteDisabled(peer: string): boolean {
  return ensureCooldownOwnerScope().recordReachable(peer);
}

export function clearSharedTaskHostRemoteDisabled(hostDeviceId: string): boolean {
  const cleared = ensureCooldownOwnerScope().clearHostDevice(hostDeviceId);
  if (cleared) notifyRecovery(hostDeviceId);
  return cleared;
}

export function handleSharedTaskHostPresence(
  snap: Pick<PresenceSnapshot, 'deviceId' | 'online' | 'remoteControlEnabled'> &
    Partial<Pick<PresenceSnapshot, 'remoteDesktopEnabled' | 'busy' | 'deviceName' | 'appVersion'>>,
): void {
  const { deviceId, online, remoteControlEnabled } = snap;
  if (isScopedPeer(deviceId)) return;
  const gate = ensureCooldownOwnerScope();
  const prev = lastHostPresenceByDevice.get(deviceId);
  const next: HostPresenceBaseline = {
    online: online === true,
    remoteControlEnabled: remoteControlEnabled !== false,
    remoteDesktopEnabled: snap.remoteDesktopEnabled === true,
    busy: snap.busy === true,
    deviceName: snap.deviceName ?? '',
    appVersion: snap.appVersion ?? '',
  };
  if (lastHostPresenceByDevice.has(deviceId)) {
    lastHostPresenceByDevice.delete(deviceId);
  } else if (lastHostPresenceByDevice.size >= REMOTE_DISABLED_COOLDOWN_MAX_PEERS) {
    const oldest = lastHostPresenceByDevice.keys().next().value;
    if (oldest !== undefined) lastHostPresenceByDevice.delete(oldest);
  }
  lastHostPresenceByDevice.set(deviceId, next);
  if (online !== true || remoteControlEnabled === false) {
    if (!unavailablePresenceHosts.has(deviceId)) {
      if (unavailablePresenceHosts.size >= REMOTE_DISABLED_COOLDOWN_MAX_PEERS) {
        const oldest = unavailablePresenceHosts.values().next().value;
        if (oldest !== undefined) unavailablePresenceHosts.delete(oldest);
      }
      unavailablePresenceHosts.add(deviceId);
    }
    if (online === true) gate.notePresenceDisabled(deviceId);
    return;
  }
  const recovered = unavailablePresenceHosts.delete(deviceId);
  if (
    !recovered &&
    prev &&
    prev.online &&
    prev.remoteControlEnabled &&
    (prev.busy !== next.busy ||
      prev.remoteDesktopEnabled !== next.remoteDesktopEnabled ||
      prev.deviceName !== next.deviceName ||
      prev.appVersion !== next.appVersion)
  ) {
    return;
  }
  if (gate.clearHostDevice(deviceId, { includeUnreachable: recovered })) notifyRecovery(deviceId);
}

export function subscribeSharedTaskHostPresence(isCurrent: () => boolean): () => void {
  const api = window.electronAPI?.deviceLink?.onPresenceChanged;
  if (typeof api !== 'function') return () => undefined;
  if (subscribedHostPresenceApi !== api) {
    unsubscribeHostPresence?.();
    unsubscribeHostPresence = null;
    subscribedHostPresenceApi = api;
  }
  hostPresenceGuards.add(isCurrent);
  if (!unsubscribeHostPresence) {
    unsubscribeHostPresence = api((snap) => {
      for (const guard of hostPresenceGuards) {
        if (guard()) {
          handleSharedTaskHostPresence(snap);
          return;
        }
      }
    });
  }
  return () => {
    hostPresenceGuards.delete(isCurrent);
    if (hostPresenceGuards.size === 0) {
      unsubscribeHostPresence?.();
      unsubscribeHostPresence = null;
      subscribedHostPresenceApi = null;
    }
  };
}

export function clearAllSharedTaskRemoteDisabled(): void {
  const gate = ensureCooldownOwnerScope();
  const hadEntries = gate.size > 0;
  gate.clear();
  if (hadEntries) notifyRecovery(null);
}

export type SharedTaskControllabilityDevice = Pick<
  DeviceLinkDeviceView,
  'deviceId' | 'online' | 'remoteControlEnabled' | 'controlEnabled'
>;

export function isSameAccountHostUncontrollable(
  hostDeviceId: string,
  devices?: readonly SharedTaskControllabilityDevice[] | null,
): boolean {
  if (revokedDevicesStore.has(hostDeviceId)) return true;
  if (!devices) return false;
  const device = devices.find(item => item.deviceId === hostDeviceId);
  if (!device) return false;
  return !device.online || !device.remoteControlEnabled || !device.controlEnabled;
}

export async function leaveHiddenSharedTask(task: SharedTaskListItem, isCurrent: () => boolean) {
  if (!isCurrent()) return;
  await window.electronAPI.sharedTask.account({ action: 'leave', sharedTaskId: task.sharedTaskId });
  if (!isCurrent()) return;
  const peer = sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
  resetRemoteDataOwnerPushFence(peer);
  void window.electronAPI.deviceLink.closeLink(peer).catch(() => undefined);
  remoteProjectsStore.removeDevice(peer);
}

export function filterVisibleSharedTasks<Task extends SharedTaskListItem & { local?: boolean }>(
  tasks: readonly Task[],
  isCurrent: () => boolean,
  options?: {
    bypassRemoteDisabledCooldown?: boolean;
    devices?: readonly SharedTaskControllabilityDevice[] | null;
  },
) {
  const owner = getDataOwnerGeneration();
  const deviceId = (task: Task) => task.ownerAccountId === owner.dataOwnerId
    ? task.hostDeviceId : sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
  return filterCindyMakeSharedTasks(tasks, {
    isCurrent,
    onHiddenTask: task => task.ownerAccountId === owner.dataOwnerId
      ? Promise.resolve() : leaveHiddenSharedTask(task, isCurrent),
    onHiddenTaskError: () => log.warn('Hidden shared task membership cleanup failed; will retry on refresh'),
    knownSession: task => {
      if (task.local) return sessionsStore.findById(task.sessionId);
      const peer = deviceId(task);
      const mirrored = remoteProjectsStore.getDeviceSessions(peer).find(session => session.id === task.sessionId);
      if (mirrored) {
        if (mirrored.source !== undefined) rememberSharedTaskSessionSource(peer, task.sessionId, mirrored.source);
        return mirrored;
      }
      const cachedSource = getCachedSharedTaskSessionSource(peer, task.sessionId);
      if (cachedSource !== undefined) return { id: task.sessionId, source: cachedSource };
      return undefined;
    },
    readSession: async task => {
      if (task.local) return sessionService.get(task.sessionId);
      const peer = deviceId(task);
      const sameAccountOwner = task.ownerAccountId === owner.dataOwnerId;
      if (!options?.bypassRemoteDisabledCooldown) {
        if (sameAccountOwner && isSameAccountHostUncontrollable(peer, options?.devices)) {
          return null;
        }
        if (isSharedTaskPeerRemoteDisabledCoolingDown(peer)) {
          return null;
        }
      }
      try {
        if (!sameAccountOwner) {
          await window.electronAPI.deviceLink.openLink(peer);
          if (!isCurrent()) return null;
        }
        const session = await window.electronAPI.deviceLink.invoke(peer, 'local-db:sessions:get', [task.sessionId]) as Session;
        if (isCurrent()) {
          clearSharedTaskPeerRemoteDisabled(peer);
          if (session?.id === task.sessionId) {
            rememberSharedTaskSessionSource(peer, task.sessionId, session.source ?? null);
          }
        }
        return session;
      } catch (error) {
        if (isCurrent()) {
          if (isDeterministicRemoteRefusalError(error)) recordSharedTaskPeerRemoteDisabled(peer);
          else if (isTransientPeerUnreachableError(error)) recordSharedTaskPeerUnreachable(peer);
        }
        throw error;
      }
    },
  });
}
