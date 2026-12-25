import { useMemo, useSyncExternalStore } from 'react';
import type { ProjectKeyComparisonScope } from '../../../shared/projectKeys';
import {
  createProjectAliasMirror,
  type CachedProjectAliases,
  PROJECT_ALIASES_GET_CHANNEL,
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { parseSyncedProjectOrderOwnerStamp, type SyncedProjectOrderOwnerStamp } from '@cindy/maker-shared/project-order-sync';

const mirror = createProjectAliasMirror();
const EMPTY: ProjectAliasesByDevice = new Map();
let owner: DataOwnerGeneration | null = null;
const ownerStamps = new Map<string, SyncedProjectOrderOwnerStamp>();

function selectOwner(requestOwner: DataOwnerGeneration): void {
  if (owner && isDataOwnerIdCurrent(owner)) return;
  ownerStamps.clear();
  mirror.clear();
  owner = requestOwner;
}

function acceptOwnerStamp(deviceId: string, raw: unknown): boolean {
  const stamp = parseSyncedProjectOrderOwnerStamp(raw);
  if (!stamp || stamp.dataOwnerId !== owner?.dataOwnerId) return false;
  const previous = ownerStamps.get(deviceId);
  if (previous && stamp.ownerGeneration < previous.ownerGeneration) return false;
  ownerStamps.set(deviceId, stamp);
  return true;
}

export const remoteProjectAliases = {
  subscribe: mirror.subscribe,
  hydrate(deviceId: string, cached: CachedProjectAliases): void {
    const current = getDataOwnerGeneration();
    if (!current.dataOwnerId) return;
    selectOwner(current);
    mirror.hydrate(deviceId, cached);
  },
  getSnapshot: (): ProjectAliasesByDevice =>
    owner && isDataOwnerIdCurrent(owner) ? mirror.getSnapshot() : EMPTY,
  clear(): void {
    owner = null;
    ownerStamps.clear();
    mirror.clear();
  },
  remove(deviceId: string): void {
    ownerStamps.delete(deviceId);
    mirror.remove(deviceId);
  },
  suspend(deviceId: string): void {
    ownerStamps.delete(deviceId);
    mirror.suspend(deviceId);
  },
  acceptChanged(deviceId: string, ownerStamp: unknown, localOwnerStamp: unknown, isEligible: () => boolean): boolean {
    const requestOwner = getDataOwnerGeneration();
    if (!requestOwner.dataOwnerId || !isEligible() || !isDataOwnerPushCurrent(localOwnerStamp)) return false;
    selectOwner(requestOwner);
    return acceptOwnerStamp(deviceId, ownerStamp);
  },
  refresh(deviceId: string, isEligible: () => boolean, invalidate = false): Promise<void> {
    const requestOwner = getDataOwnerGeneration();
    if (!requestOwner.dataOwnerId || !isEligible()) return Promise.resolve();
    selectOwner(requestOwner);
    return mirror[invalidate ? 'invalidate' : 'refresh'](
      deviceId,
      () => window.electronAPI.deviceLink.invoke(deviceId, PROJECT_ALIASES_GET_CHANNEL, []),
      (snapshot) => isEligible()
        && isDataOwnerGenerationCurrent(requestOwner)
        && (snapshot === undefined || acceptOwnerStamp(deviceId, snapshot.ownerStamp)),
    );
  },
};

export function useRemoteProjectKeyScope(localPlatform: string): ProjectKeyComparisonScope {
  const remotePlatforms = useSyncExternalStore(remoteProjectAliases.subscribe, remoteProjectAliases.getSnapshot);
  return useMemo(() => ({ localPlatform, remotePlatforms }), [localPlatform, remotePlatforms]);
}
