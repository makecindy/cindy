import { REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractRemoteResourceCollectionMiss } from '@/utils/ipcError';

export const REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS = 5 * 60_000;
const REMOTE_RESOURCE_COLLECTION_COOLDOWN_MAX_ENTRIES = 256;
const MAX_TRACKED_PEERS = 256;

type PeerResetCause = 'link' | 'invalidate';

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
  onResponsivenessChanged?: (
    cb: (payload: { deviceId: string; unresponsive: boolean; recovered?: boolean }) => void,
  ) => () => void;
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
  const clearedDeviceSeq = new Map<string, number>();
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
      cleared.delete(oldest[0]);
    }
  };

  const trimClearedDevices = () => {
    while (clearedDeviceSeq.size > maxEntries) {
      const oldest = clearedDeviceSeq.keys().next().value;
      if (oldest === undefined) break;
      clearedDeviceSeq.delete(oldest);
    }
  };

  const remainingMs = (
    scope: RemoteResourceCollectionCooldownScope,
    now = Date.now(),
  ): number => {
    const key = keyOf(scope);
    const entry = entries.get(key);
    if (!entry) return 0;
    if (entry.epoch !== scope.epoch || now >= entry.until) {
      entries.delete(key);
      return 0;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.until - now;
  };

  return {
    remainingMs,
    active(scope: RemoteResourceCollectionCooldownScope, now = Date.now()): boolean {
      return remainingMs(scope, now) > 0;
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
      const clearedAt = Math.max(
        cleared.get(key) ?? clearedFloor,
        clearedDeviceSeq.get(scope.deviceId) ?? clearedFloor,
      );
      if (since !== undefined && clearedAt > since) return false;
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
      clearedDeviceSeq.delete(deviceId);
      clearedDeviceSeq.set(deviceId, ++clearSeq);
      trimClearedDevices();
    },
    rebindDeviceEpoch(deviceId: string, fromEpoch: number, toEpoch: number): void {
      for (const [key, entry] of entries) {
        if (entry.deviceId !== deviceId) continue;
        if (entry.epoch !== fromEpoch) {
          entries.delete(key);
        } else {
          entry.epoch = toEpoch;
        }
      }
    },
    rebindAllEpochs(expectedEpochOf: (deviceId: string) => number, toEpoch: number): void {
      for (const [key, entry] of entries) {
        if (entry.epoch !== expectedEpochOf(entry.deviceId)) {
          entries.delete(key);
        } else {
          entry.epoch = toEpoch;
        }
      }
    },
    clear(): void {
      entries.clear();
      cleared.clear();
      clearedDeviceSeq.clear();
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
const restoredListeners = new Set<(deviceId: string) => void>();
const responsivenessListeners = new Set<(deviceId: string, unresponsive: boolean, recovered: boolean) => void>();
const ownershipResumeListeners = new Set<() => void>();
let epochCounter = 0;
let resetEpochBase = 0;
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

function markPresenceOffline(deviceId: string): void {
  presenceOfflinePeers.delete(deviceId);
  presenceOfflinePeers.add(deviceId);
  while (presenceOfflinePeers.size > MAX_TRACKED_PEERS) {
    const oldest = presenceOfflinePeers.values().next().value;
    if (oldest === undefined) break;
    presenceOfflinePeers.delete(oldest);
  }
}

function bumpPeerEpoch(deviceId: string, cause: PeerResetCause = 'invalidate'): void {
  const normalized = deviceId.trim();
  if (!normalized) return;
  const prevEpoch = getRemoteResourcePeerEpoch(normalized);
  epochCounter += 1;
  peerEpochs.delete(normalized);
  peerEpochs.set(normalized, epochCounter);
  while (peerEpochs.size > MAX_TRACKED_PEERS) {
    const oldest = peerEpochs.keys().next().value;
    if (oldest === undefined) break;
    peerEpochs.delete(oldest);
  }
  if (cause === 'link') {
    remoteResourceCollectionCooldown.rebindDeviceEpoch(normalized, prevEpoch, epochCounter);
  } else {
    remoteResourceCollectionCooldown.clearDevice(normalized);
  }
}

function resetAllPeers(cause: PeerResetCause = 'invalidate'): void {
  const prevEpochs = cause === 'link' ? new Map(peerEpochs) : null;
  const prevResetEpochBase = resetEpochBase;
  epochCounter += 1;
  resetEpochBase = epochCounter;
  peerEpochs.clear();
  if (cause === 'link') {
    remoteResourceCollectionCooldown.rebindAllEpochs(
      (deviceId) => prevEpochs!.get(deviceId) ?? prevResetEpochBase,
      resetEpochBase,
    );
    return;
  }
  knownPeerVersions.clear();
  presenceOfflinePeers.clear();
  remoteResourceCollectionCooldown.clear();
}

function notifyReopen(deviceId: string, restored: boolean): void {
  for (const listener of [...(restored ? restoredListeners : reopenListeners)]) listener(deviceId);
}

function ensurePeerWatch(api: RemoteResourceDeviceLinkWatchApi): void {
  if (api !== observedApi) {
    detachWatch?.();
    detachWatch = null;
    observedApi = api;
    resetAllPeers('invalidate');
  }
  if (detachWatch) return;
  const offs = [
    api.onStatusChanged?.((payload) => {
      if (observedApi !== api) return;
      const changedKey = typeof payload?.dataPathChangedDeviceId === 'string'
        ? payload.dataPathChangedDeviceId.trim()
        : '';
      if (payload?.status !== 'online') {
        resetAllPeers('link');
      } else if (changedKey) {
        bumpPeerEpoch(changedKey, 'link');
      }
      for (const listener of [...statusListeners]) listener(payload);
    }),
    api.onPeerLinkReopened?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      const restored = presenceOfflinePeers.delete(id);
      bumpPeerEpoch(id, 'link');
      notifyReopen(id, restored);
    }),
    api.onPeerLinkReset?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      if (event?.offline) markPresenceOffline(id);
      bumpPeerEpoch(id, 'link');
      if (!event?.offline) notifyReopen(id, false);
    }),
    api.onAccessRevoked?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      presenceOfflinePeers.delete(id);
      bumpPeerEpoch(id, 'invalidate');
    }),
    api.onControlTargetChanged?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      bumpPeerEpoch(id, 'invalidate');
      if (event?.enabled === true) {
        presenceOfflinePeers.delete(id);
        notifyReopen(id, true);
      }
    }),
    api.onPresenceChanged?.((presence) => {
      if (observedApi !== api) return;
      const id = presence?.deviceId?.trim();
      if (!id) return;
      if (!presence.online) {
        markPresenceOffline(id);
        bumpPeerEpoch(id, 'link');
        return;
      }
      if (presence.remoteControlEnabled === false) {
        markPresenceOffline(id);
        bumpPeerEpoch(id, 'invalidate');
        return;
      }
      const recoveredFromBlink = presenceOfflinePeers.delete(id);
      const versionChanged = noteRemoteResourcePeerVersion(id, presence.appVersion);
      if (versionChanged || recoveredFromBlink) {
        notifyReopen(id, true);
      }
    }),
    api.onResponsivenessChanged?.((event) => {
      if (observedApi !== api) return;
      const id = event?.deviceId?.trim();
      if (!id) return;
      for (const listener of [...responsivenessListeners]) {
        listener(id, event.unresponsive, event.recovered !== false);
      }
    }),
    api.onOwnershipChanged?.((payload) => {
      if (observedApi !== api) return;
      resetAllPeers('invalidate');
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
    && responsivenessListeners.size === 0
    && ownershipResumeListeners.size === 0
  ) {
    detachWatch?.();
    detachWatch = null;
  }
}

subscribeDataOwnerGeneration(() => {
  resetAllPeers('invalidate');
});

export function getRemoteResourcePeerEpoch(deviceId: string): number {
  return peerEpochs.get(deviceId.trim()) ?? resetEpochBase;
}

export function noteRemoteResourcePeerVersion(
  deviceId: string,
  rawVersion: string | null | undefined,
): boolean {
  const id = deviceId.trim();
  if (!id) return false;
  const nextVersion = normalizeRemotePeerAppVersion(rawVersion);
  if (!nextVersion) {
    if (!knownPeerVersions.has(id)) rememberPeerVersion(id, '');
    return false;
  }
  const prev = rememberPeerVersion(id, nextVersion);
  if (prev !== undefined && prev !== nextVersion) {
    bumpPeerEpoch(id, 'invalidate');
    return true;
  }
  return false;
}

export function invalidateRemoteResourcePeer(deviceId: string): void {
  const id = deviceId.trim();
  if (!id) return;
  presenceOfflinePeers.delete(id);
  bumpPeerEpoch(id, 'invalidate');
}

export function subscribeRemoteResourcePeerEvents(
  api: RemoteResourceDeviceLinkWatchApi,
  handlers: {
    onStatus: (payload: RemoteResourceDeviceLinkStatus) => void;
    onPeerReopen: (deviceId: string) => void;
    onPeerRestored?: (deviceId: string) => void;
    onResponsiveness?: (deviceId: string, unresponsive: boolean, recovered: boolean) => void;
    onOwnershipResume?: () => void;
  },
): () => void {
  const onPeerRestored = handlers.onPeerRestored ?? handlers.onPeerReopen;
  ensurePeerWatch(api);
  statusListeners.add(handlers.onStatus);
  reopenListeners.add(handlers.onPeerReopen);
  restoredListeners.add(onPeerRestored);
  if (handlers.onResponsiveness) responsivenessListeners.add(handlers.onResponsiveness);
  if (handlers.onOwnershipResume) ownershipResumeListeners.add(handlers.onOwnershipResume);
  return () => {
    statusListeners.delete(handlers.onStatus);
    reopenListeners.delete(handlers.onPeerReopen);
    restoredListeners.delete(onPeerRestored);
    if (handlers.onResponsiveness) responsivenessListeners.delete(handlers.onResponsiveness);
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
  restoredListeners.clear();
  responsivenessListeners.clear();
  ownershipResumeListeners.clear();
  peerEpochs.clear();
  knownPeerVersions.clear();
  presenceOfflinePeers.clear();
  epochCounter = 0;
  resetEpochBase = 0;
  remoteResourceCollectionCooldown.clear();
}
