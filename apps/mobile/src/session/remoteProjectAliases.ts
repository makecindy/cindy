import { useSyncExternalStore } from 'react';
import {
  createProjectAliasMirror,
  parseHostProjectAliasesSnapshot,
  type CachedProjectAliases,
  type HostProjectAliasesSnapshot,
  type ProjectAliasesByDevice,
  type ProjectAliasRefreshOptions,
} from '@cindy/maker-shared/project-alias-sync';
import {
  parseSyncedProjectOrderOwnerStamp,
  type SyncedProjectOrderOwnerStamp,
} from '@cindy/maker-shared/project-order-sync';
import { evictMobileProjectIconDiskCacheForDevice } from './projectIconDiskCacheExpo';

const mirror = createProjectAliasMirror();
let account: { ownerId: string | null; generation: number } = { ownerId: null, generation: -1 };
const ownerStamps = new Map<string, SyncedProjectOrderOwnerStamp>();
const removedDevices = new Set<string>();
const knownDevices = new Set<string>();
const deviceGenerations = new Map<string, number>();
const appliedWriteSequences = new Map<string, number>();
let writeSequence = 0;

export type ApplyRemoteProjectAliasesResult = 'applied' | 'refresh' | 'ignored';

export function nextRemoteProjectAliasesWriteSequence(): number {
  writeSequence += 1;
  return writeSequence;
}

export function setRemoteProjectAliasesAccount(ownerId: string | null, generation: number): void {
  if (account.ownerId === ownerId && account.generation === generation) return;
  account = { ownerId, generation };
  ownerStamps.clear();
  removedDevices.clear();
  knownDevices.clear();
  deviceGenerations.clear();
  appliedWriteSequences.clear();
  mirror.clear();
}

export function useRemoteProjectAliases(): ProjectAliasesByDevice {
  return useSyncExternalStore(mirror.subscribe, mirror.getSnapshot, mirror.getSnapshot);
}

export function useRemoteDeviceProjectAliasSnapshot(
  deviceId: string | null | undefined,
): ReturnType<ProjectAliasesByDevice['get']> {
  return useSyncExternalStore(
    mirror.subscribe,
    () => (deviceId ? mirror.getSnapshot().get(deviceId) : undefined),
    () => (deviceId ? mirror.getSnapshot().get(deviceId) : undefined),
  );
}

export const REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS = 30_000;

export function applyRemoteProjectAliases(
  deviceId: string,
  raw: unknown,
  isCurrent: () => boolean = () => true,
  sequence?: number,
): ApplyRemoteProjectAliasesResult {
  const scope = account;
  if (scope.ownerId === null || !isCurrent()) return 'ignored';
  const snapshot = parseHostProjectAliasesSnapshot(raw);
  const stamp = snapshot?.ownerStamp;
  if (!snapshot || !stamp) return 'refresh';
  if (stamp.dataOwnerId !== scope.ownerId) return 'ignored';
  const previous = ownerStamps.get(deviceId);
  if (previous && stamp.ownerGeneration < previous.ownerGeneration) return 'refresh';
  if (sequence !== undefined && sequence <= (appliedWriteSequences.get(deviceId) ?? 0)) return 'refresh';
  knownDevices.add(deviceId);
  ownerStamps.set(deviceId, stamp);
  if (sequence !== undefined) appliedWriteSequences.set(deviceId, sequence);
  deviceGenerations.set(deviceId, (deviceGenerations.get(deviceId) ?? 0) + 1);
  mirror.remove(deviceId);
  mirror.hydrate(deviceId, snapshot);
  return 'applied';
}

export function refreshRemoteProjectAliases(
  deviceId: string,
  read: () => Promise<unknown>,
  isCurrent: () => boolean = () => true,
  invalidated = false,
  options?: ProjectAliasRefreshOptions,
): Promise<void> {
  const scope = account;
  if (scope.ownerId === null || !isCurrent()) return Promise.resolve();
  knownDevices.add(deviceId);
  const deviceGeneration = deviceGenerations.get(deviceId) ?? 0;
  const current = (snapshot?: HostProjectAliasesSnapshot): boolean => {
    if (account !== scope || (deviceGenerations.get(deviceId) ?? 0) !== deviceGeneration || !isCurrent()) return false;
    const stamp = snapshot?.ownerStamp;
    const previous = ownerStamps.get(deviceId);
    if (snapshot && !stamp) return false;
    if (stamp && (stamp.dataOwnerId !== scope.ownerId
      || (previous && stamp.ownerGeneration < previous.ownerGeneration))) return false;
    if (stamp) ownerStamps.set(deviceId, stamp);
    return true;
  };
  const guardedRead = async () => {
    if (!current()) throw new Error('Project alias read superseded');
    return read();
  };
  return (invalidated
    ? mirror.invalidate(deviceId, guardedRead, current)
    : mirror.refresh(deviceId, guardedRead, current, options))
    .catch(() => undefined);
}

export function acceptRemoteProjectAliasesChanged(
  deviceId: string,
  ownerStamp: unknown,
  isCurrent: () => boolean = () => true,
): boolean {
  if (!isCurrent()) return false;
  const incoming = parseSyncedProjectOrderOwnerStamp(ownerStamp);
  if (!incoming || account.ownerId === null || incoming.dataOwnerId !== account.ownerId) return false;
  const previous = ownerStamps.get(deviceId);
  if (previous && incoming.ownerGeneration < previous.ownerGeneration) return false;
  ownerStamps.set(deviceId, incoming);
  return true;
}

export function suspendRemoteProjectAliases(deviceId?: string): void {
  if (deviceId) {
    ownerStamps.delete(deviceId);
    deviceGenerations.set(deviceId, (deviceGenerations.get(deviceId) ?? 0) + 1);
    mirror.suspend(deviceId);
  } else {
    ownerStamps.clear();
    for (const id of knownDevices) {
      deviceGenerations.set(id, (deviceGenerations.get(id) ?? 0) + 1);
      mirror.suspend(id);
    }
  }
}

export function suspendRemoteProjectAliasesForReleasedTopics(deviceId: string, topics: readonly string[]): void {
  if (topics.includes('sessions')) suspendRemoteProjectAliases(deviceId);
}

export function removeRemoteProjectAliases(deviceId: string): void {
  ownerStamps.delete(deviceId);
  removedDevices.add(deviceId);
  knownDevices.delete(deviceId);
  appliedWriteSequences.set(deviceId, writeSequence);
  deviceGenerations.set(deviceId, (deviceGenerations.get(deviceId) ?? 0) + 1);
  mirror.remove(deviceId);
  void evictMobileProjectIconDiskCacheForDevice(deviceId);
}

export function hydrateRemoteProjectAliases(ownerId: string, deviceId: string, cached: CachedProjectAliases): void {
  if (account.ownerId === ownerId && !removedDevices.has(deviceId)) mirror.hydrate(deviceId, cached);
}

export function projectAliasesForCache(ownerId: string, deviceId: string) {
  return account.ownerId === ownerId ? mirror.getSnapshot().get(deviceId) : undefined;
}

export const remoteProjectAliasesSnapshot = mirror.getSnapshot;
