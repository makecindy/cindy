import { REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractRemoteResourceCollectionMiss } from '@/utils/ipcError';

export const REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS = 5 * 60_000;
const REMOTE_RESOURCE_COLLECTION_COOLDOWN_MAX_ENTRIES = 256;
const MAX_TRACKED_PEERS = 256;

export interface RemoteResourceCollectionCooldownScope {
  ownerScope: string;
  deviceId: string;
  collectionId: string;
  epoch: number;
}

export interface RemoteResourceDeviceLinkStatus {
  status: 'stopped' | 'connecting' | 'online';
  directDataDeviceIds?: string[];
  dataPathChangedDeviceId?: string;
}

export interface RemoteResourceDeviceLinkWatchApi {
  onStatusChanged?: (cb: (payload: RemoteResourceDeviceLinkStatus) => void) => () => void;
  onPeerLinkReopened?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onPeerLinkReset?: (cb: (payload: { deviceId: string; offline?: boolean }) => void) => () => void;
  onAccessRevoked?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onControlTargetChanged?: (
    cb: (payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds?: string[] }) => void,
  ) => () => void;
  onPresenceChanged?: (
    cb: (payload: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string | null }) => void,
  ) => () => void;
  onOwnershipChanged?: (cb: (payload: { standby: boolean }) => void) => () => void;
}

export function normalizeRemotePeerAppVersion(value: string | null | undefined): string {
  return (value ?? '').trim();
}

export function createRemoteResourceCollectionCooldown(
  channel = REMOTE_RESOURCE_LIST_CHANNEL,
  options?: { ttlMs?: number; maxEntries?: number },
) {
  const ttlMs = options?.ttlMs ?? REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS;
  const maxEntries = Math.max(1, options?.maxEntries ?? REMOTE_RESOURCE_COLLECTION_COOLDOWN_MAX_ENTRIES);
  const entries = new Map<string, { deviceId: string; epoch: number; until: number }>();
  const cleared = new Map<string, number>();
  let clearSeq = 0;
  let clearedFloor = 0;

  const keyOf = (
    scope: Pick<RemoteResourceCollectionCooldownScope, 'ownerScope' | 'deviceId' | 'collectionId'>,
  ) => JSON.stringify([scope.ownerScope, scope.deviceId, scope.collectionId]);

  const trimEntries = () => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  const trimCleared = () => {
    while (cleared.size > maxEntries) {
      const oldest = cleared.entries().next().value;
      if (!oldest) break;
      clearedFloor = Math.max(clearedFloor, oldest[1]);
      cleared.delete(oldest[0]);
    }
  };

  return {
    active(scope: RemoteResourceCollectionCooldownScope, now = Date.now()): boolean {
      const key = keyOf(scope);
      const entry = entries.get(key);
      if (!entry) return false;
      if (entry.epoch !== scope.epoch || now >= entry.until) {
        entries.delete(key);
        return false;
      }
      entries.delete(key);
      entries.set(key, entry);
      return true;
    },
    begin(): number {
      return clearSeq;
    },
    recordMiss(
      scope: RemoteResourceCollectionCooldownScope,
      error: unknown,
      now = Date.now(),
      since?: number,
    ): boolean {
      if (!extractRemoteResourceCollectionMiss(error, channel, scope.collectionId)) return false;
      const key = keyOf(scope);
      if (since !== undefined && (cleared.get(key) ?? clearedFloor) > since) return false;
      entries.delete(key);
      entries.set(key, {
        deviceId: scope.deviceId,
        epoch: scope.epoch,
        until: now + ttlMs,
      });
      trimEntries();
      return true;
    },
    clearScope(
      scope: Pick<RemoteResourceCollectionCooldownScope, 'ownerScope' | 'deviceId' | 'collectionId'>,
    ): void {
      const key = keyOf(scope);
      entries.delete(key);
      cleared.delete(key);
      cleared.set(key, ++clearSeq);
      trimCleared();
    },
    clearDevice(deviceId: string): void {
      for (const [key, entry] of entries) {
        if (entry.deviceId === deviceId) entries.delete(key);
      }
    },
    clear(): void {
      entries.clear();
      cleared.clear();
      clearedFloor = ++clearSeq;
    },
  };
}

export const remoteResourceCollectionCooldown = createRemoteResourceCollectionCooldown(
  REMOTE_RESOURCE_LIST_CHANNEL,
);

const peerEpochs = new Map<string, number>();
const knownPeerVersions = new Map<string, string>();
const presenceOfflinePeers = new Set<string>();
const statusListeners = new Set<(payload: RemoteResourceDeviceLinkStatus) => void>();
const reopenListeners = new Set<(deviceId: string) => void>();
const ownershipResumeListeners = new Set<() => void>();
let epochCounter = 0;
let evictedEpochFloor = 0;
let observedApi: RemoteResourceDeviceLinkWatchApi | undefined;
let detachWatch: (() => void) | null = null;

function rememberPeerVersion(deviceId: string, version: string): string | undefined {
  const prev = knownPeerVersions.get(deviceId);
  knownPeerVersions.delete(deviceId);
  knownPeerVersions.set(deviceId, version);
  while (knownPeerVersions.size > MAX_TRACKED_PEERS) {
    const oldest = knownPeerVersions.keys().next().value;
    if (oldest === undefined) break;
    knownPeerVersions.delete(oldest);
  }
  return prev;
}

function bumpPeerEpoch(deviceId: string): void {
  const normalized = deviceId.trim();
  if (!normalized) return;
  epochCounter += 1;
  peerEpochs.delete(normalized);
  peerEpochs.set(normalized, epochCounter);
  while (peerEpochs.size > MAX_TRACKED_PEERS) {
    const oldest = peerEpochs.entries().next().value;
    if (!oldest) break;
    evictedEpochFloor = Math.max(evictedEpochFloor, oldest[1]);
    peerEpochs.delete(oldest[0]);
  }
  remoteResourceCollectionCooldown.clearDevice(normalized);
}

function resetAllPeers(): void {
  epochCounter += 1;
  evictedEpochFloor = epochCounter;
  peerEpochs.clear();
  knownPeerVersions.clear();
  presenceOfflinePeers.clear();
  remoteResourceCollectionCooldown.clear();
}

function notifyReopen(deviceId: string): void {
  for (const listener of [...reopenListeners]) listener(deviceId);
}

function ensurePeerWatch(api: RemoteResourceDeviceLinkWatchApi): void {
  if (api !== observedApi) {
    detachWatch?.();
    detachWatch = null;
    observedApi = api;
    resetAllPeers();
  }
  if (detachWatch) return;
  const offs = [
    api.onStatusChanged?.((payload) => {
      if (observedApi !== api) return;
      const changedKey = typeof payload?.dataPathChangedDeviceId === 'string'
        ? payload.dataPathChangedDeviceId.trim()
        : '';
      if (changedKey) {
        bumpPeerEpoch(changedKey);
        if (payload?.status !== 'online') resetAllPeers();
      } else if (payload?.status !== 'online') {
        resetAllPeers();
      }
      for (const listener of [...statusListeners]) listener(payload);
    }),
    api.onPeerLinkReopened?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      presenceOfflinePeers.delete(id);
      bumpPeerEpoch(id);
      notifyReopen(id);
    }),
    api.onPeerLinkReset?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      knownPeerVersions.delete(id);
      if (event?.offline) presenceOfflinePeers.add(id);
      bumpPeerEpoch(id);
    }),
    api.onAccessRevoked?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      knownPeerVersions.delete(id);
      presenceOfflinePeers.delete(id);
      bumpPeerEpoch(id);
    }),
    api.onControlTargetChanged?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      knownPeerVersions.delete(id);
      bumpPeerEpoch(id);
      if (event?.enabled === true) {
        presenceOfflinePeers.delete(id);
        notifyReopen(id);
      }
    }),
    api.onPresenceChanged?.((presence) => {
      if (observedApi !== api) return;
      const id = presence?.deviceId?.trim();
      if (!id) return;
      if (!presence.online || presence.remoteControlEnabled === false) {
        knownPeerVersions.delete(id);
        presenceOfflinePeers.add(id);
        bumpPeerEpoch(id);
        return;
      }
      const recoveredFromBlink = presenceOfflinePeers.delete(id);
      const nextVersion = normalizeRemotePeerAppVersion(presence.appVersion);
      let versionChanged = false;
      if (nextVersion) {
        const prev = rememberPeerVersion(id, nextVersion);
        if (prev !== undefined && prev !== nextVersion) {
          bumpPeerEpoch(id);
          versionChanged = true;
        }
      }
      if (versionChanged || recoveredFromBlink) {
        notifyReopen(id);
      }
    }),
    api.onOwnershipChanged?.((payload) => {
      if (observedApi !== api) return;
      resetAllPeers();
      if (payload?.standby === false) {
        for (const listener of [...ownershipResumeListeners]) listener();
      }
    }),
  ];
  detachWatch = () => {
    for (const off of offs) off?.();
  };
}

function maybeDetachPeerWatch(): void {
  if (
    statusListeners.size === 0
    && reopenListeners.size === 0
    && ownershipResumeListeners.size === 0
  ) {
    detachWatch?.();
    detachWatch = null;
  }
}

subscribeDataOwnerGeneration(() => {
  resetAllPeers();
});

export function getRemoteResourcePeerEpoch(deviceId: string): number {
  return peerEpochs.get(deviceId.trim()) ?? evictedEpochFloor;
}

export function noteRemoteResourcePeerVersion(
  deviceId: string,
  rawVersion: string | null | undefined,
): boolean {
  const id = deviceId.trim();
  if (!id) return false;
  const nextVersion = normalizeRemotePeerAppVersion(rawVersion);
  const prev = rememberPeerVersion(id, nextVersion);
  if (prev !== undefined && prev !== nextVersion) {
    bumpPeerEpoch(id);
    return true;
  }
  return false;
}

export function invalidateRemoteResourcePeer(deviceId: string): void {
  const id = deviceId.trim();
  if (!id) return;
  knownPeerVersions.delete(id);
  presenceOfflinePeers.delete(id);
  bumpPeerEpoch(id);
}

export function subscribeRemoteResourcePeerEvents(
  api: RemoteResourceDeviceLinkWatchApi,
  handlers: {
    onStatus: (payload: RemoteResourceDeviceLinkStatus) => void;
    onPeerReopen: (deviceId: string) => void;
    onOwnershipResume?: () => void;
  },
): () => void {
  ensurePeerWatch(api);
  statusListeners.add(handlers.onStatus);
  reopenListeners.add(handlers.onPeerReopen);
  if (handlers.onOwnershipResume) ownershipResumeListeners.add(handlers.onOwnershipResume);
  return () => {
    statusListeners.delete(handlers.onStatus);
    reopenListeners.delete(handlers.onPeerReopen);
    if (handlers.onOwnershipResume) ownershipResumeListeners.delete(handlers.onOwnershipResume);
    maybeDetachPeerWatch();
  };
}

export function __resetRemoteResourceCollectionCooldownForTests(): void {
  detachWatch?.();
  detachWatch = null;
  observedApi = undefined;
  statusListeners.clear();
  reopenListeners.clear();
  ownershipResumeListeners.clear();
  peerEpochs.clear();
  knownPeerVersions.clear();
  presenceOfflinePeers.clear();
  epochCounter = 0;
  evictedEpochFloor = 0;
  remoteResourceCollectionCooldown.clear();
}
