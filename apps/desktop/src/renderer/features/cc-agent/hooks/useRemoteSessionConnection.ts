import { useMemo, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

type LinkStatus = 'stopped' | 'connecting' | 'online';

export type RemoteConnectionStatus =
  | 'local'
  | 'connected'
  | 'reconnecting'
  | 'host-offline'
  | 'degraded'
  | 'identity-untrusted';

export function deriveRemoteConnectionStatus(
  linkStatus: LinkStatus,
  hostOnline: boolean,
  hostUnresponsive = false,
  hostIdentityUntrusted = false,
): Exclude<RemoteConnectionStatus, 'local'> {
  if (linkStatus !== 'online') return 'reconnecting';
  if (hostIdentityUntrusted) return 'identity-untrusted';
  if (!hostOnline) return 'host-offline';
  if (hostUnresponsive) return 'degraded';
  return 'connected';
}

interface DeviceLinkConnectionSnapshot {
  linkStatus: LinkStatus;
  directDataDeviceIds: ReadonlySet<string>;
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
}

interface DeviceLinkConnectionApi {
  getState?: () => Promise<{
    linkStatus: LinkStatus;
    directDataDeviceIds?: readonly string[];
    connectionIssue: DeviceLinkConnectionIssuePayload | null;
  }>;
  onStatusChanged?: (
    cb: (payload: { status: LinkStatus; directDataDeviceIds?: readonly string[] }) => void,
  ) => () => void;
  onConnectionIssue?: (
    cb: (payload: { issue: DeviceLinkConnectionIssuePayload | null }) => void,
  ) => () => void;
}

const EMPTY_DIRECT_DEVICES: ReadonlySet<string> = new Set();
const INITIAL_SNAPSHOT: DeviceLinkConnectionSnapshot = Object.freeze({
  linkStatus: 'online',
  directDataDeviceIds: EMPTY_DIRECT_DEVICES,
  connectionIssue: null,
});

function sameStringSet(a: ReadonlySet<string>, b: readonly string[] | undefined): boolean {
  const size = b?.length ?? 0;
  if (a.size !== size) return false;
  if (!b) return true;
  for (const id of b) {
    if (!a.has(id)) return false;
  }
  return true;
}

function sameConnectionIssue(
  a: DeviceLinkConnectionIssuePayload | null,
  b: DeviceLinkConnectionIssuePayload | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

interface DeviceLinkConnectionStore {
  subscribe(listener: () => void): () => void;
  retain(options?: { hydrate?: boolean }): () => void;
  applyStateSnapshot(state: {
    linkStatus: LinkStatus;
    directDataDeviceIds?: readonly string[];
    connectionIssue: DeviceLinkConnectionIssuePayload | null;
  }): void;
  getSnapshot(): DeviceLinkConnectionSnapshot;
}

const storesByOwner = new WeakMap<
  DataOwnerGeneration,
  WeakMap<object, DeviceLinkConnectionStore>
>();

function createConnectionStore(
  owner: DataOwnerGeneration,
  api: DeviceLinkConnectionApi,
): DeviceLinkConnectionStore {
  let snapshot: DeviceLinkConnectionSnapshot = INITIAL_SNAPSHOT;
  let attached = false;
  let hydrated = false;
  let hydrationInFlight = false;
  let hydrationSeq = 0;
  let statusPushSeen = false;
  let issuePushSeen = false;
  let retainers = 0;
  let offStatus: (() => void) | undefined;
  let offIssue: (() => void) | undefined;
  const subscribers = new Set<() => void>();

  const notify = (): void => {
    for (const listener of subscribers) listener();
  };

  const updateStatus = (
    linkStatus: LinkStatus,
    directDataDeviceIds: readonly string[] | undefined,
  ): void => {
    if (
      snapshot.linkStatus === linkStatus &&
      sameStringSet(snapshot.directDataDeviceIds, directDataDeviceIds)
    ) {
      return;
    }
    snapshot = {
      ...snapshot,
      linkStatus,
      directDataDeviceIds:
        directDataDeviceIds && directDataDeviceIds.length > 0
          ? new Set(directDataDeviceIds)
          : EMPTY_DIRECT_DEVICES,
    };
    notify();
  };

  const updateIssue = (connectionIssue: DeviceLinkConnectionIssuePayload | null): void => {
    if (sameConnectionIssue(snapshot.connectionIssue, connectionIssue)) return;
    snapshot = { ...snapshot, connectionIssue };
    notify();
  };

  const applyStateSnapshot = (state: {
    linkStatus: LinkStatus;
    directDataDeviceIds?: readonly string[];
    connectionIssue: DeviceLinkConnectionIssuePayload | null;
  }): void => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    hydrated = true;
    const nextStatus = statusPushSeen ? snapshot.linkStatus : state.linkStatus;
    const nextDirectChanged =
      !statusPushSeen && !sameStringSet(snapshot.directDataDeviceIds, state.directDataDeviceIds);
    const nextStatusChanged = nextStatus !== snapshot.linkStatus;
    const nextIssue = issuePushSeen ? snapshot.connectionIssue : state.connectionIssue;
    const nextIssueChanged = !sameConnectionIssue(snapshot.connectionIssue, nextIssue);
    if (!nextStatusChanged && !nextDirectChanged && !nextIssueChanged) return;
    snapshot = {
      linkStatus: nextStatus,
      directDataDeviceIds: statusPushSeen
        ? snapshot.directDataDeviceIds
        : state.directDataDeviceIds && state.directDataDeviceIds.length > 0
          ? new Set(state.directDataDeviceIds)
          : EMPTY_DIRECT_DEVICES,
      connectionIssue: nextIssue,
    };
    notify();
  };

  const ensureAttached = (hydrate: boolean): void => {
    if (!attached) {
      attached = true;
      offStatus = api.onStatusChanged?.((payload) => {
        if (!attached || !isDataOwnerGenerationCurrent(owner)) return;
        statusPushSeen = true;
        updateStatus(payload.status, payload.directDataDeviceIds);
      });
      offIssue = api.onConnectionIssue?.((payload) => {
        if (!attached || !isDataOwnerGenerationCurrent(owner)) return;
        issuePushSeen = true;
        updateIssue(payload.issue);
      });
    }
    if (hydrate && !hydrated && !hydrationInFlight && api.getState) {
      hydrationInFlight = true;
      const seq = ++hydrationSeq;
      void api
        .getState()
        .then((state) => {
          if (!attached || seq !== hydrationSeq || !isDataOwnerGenerationCurrent(owner)) return;
          hydrationInFlight = false;
          applyStateSnapshot(state);
        })
        .catch(() => {
          if (seq === hydrationSeq) hydrationInFlight = false;
        });
    }
  };

  const detachIfIdle = (): void => {
    if (subscribers.size > 0 || retainers > 0 || !attached) return;
    attached = false;
    hydrationSeq += 1;
    hydrationInFlight = false;
    hydrated = false;
    statusPushSeen = false;
    issuePushSeen = false;
    offStatus?.();
    offIssue?.();
    offStatus = undefined;
    offIssue = undefined;
    snapshot = INITIAL_SNAPSHOT;
  };

  return {
    subscribe(listener) {
      subscribers.add(listener);
      ensureAttached(true);
      return () => {
        subscribers.delete(listener);
        detachIfIdle();
      };
    },
    retain(options) {
      retainers += 1;
      ensureAttached(options?.hydrate !== false);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        retainers = Math.max(0, retainers - 1);
        detachIfIdle();
      };
    },
    applyStateSnapshot,
    getSnapshot() {
      if (!isDataOwnerGenerationCurrent(owner)) return INITIAL_SNAPSHOT;
      return snapshot;
    },
  };
}

function getConnectionStore(
  api: DeviceLinkConnectionApi | undefined,
): DeviceLinkConnectionStore | null {
  if (!api || typeof api !== 'object') return null;
  const owner = getDataOwnerGeneration();
  let byApi = storesByOwner.get(owner);
  if (!byApi) {
    byApi = new WeakMap();
    storesByOwner.set(owner, byApi);
  }
  let store = byApi.get(api);
  if (!store) {
    store = createConnectionStore(owner, api);
    byApi.set(api, store);
  }
  return store;
}

function getCurrentDeviceLinkApi(): DeviceLinkConnectionApi | undefined {
  return typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
}

function subscribeInert(): () => void {
  return () => {};
}

function getInertSnapshot(): DeviceLinkConnectionSnapshot {
  return INITIAL_SNAPSHOT;
}

export function retainDeviceLinkConnectionState(
  options?: { hydrate?: boolean },
): () => void {
  const store = getConnectionStore(getCurrentDeviceLinkApi());
  return store ? store.retain(options) : () => {};
}

export function applyDeviceLinkStateSnapshot(state: {
  linkStatus: LinkStatus;
  directDataDeviceIds?: readonly string[];
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
}): void {
  getConnectionStore(getCurrentDeviceLinkApi())?.applyStateSnapshot(state);
}

function useDeviceLinkConnectionSnapshot(enabled: boolean): DeviceLinkConnectionSnapshot {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const api = getCurrentDeviceLinkApi();
  const store = useMemo(
    () => (enabled ? getConnectionStore(api) : null),
    [enabled, owner, api],
  );
  return useSyncExternalStore(
    store?.subscribe ?? subscribeInert,
    store?.getSnapshot ?? getInertSnapshot,
    getInertSnapshot,
  );
}

export function useDeviceLinkConnectionIssue(
  enabled: boolean,
  deviceId?: string,
): DeviceLinkConnectionIssuePayload | null {
  const active = enabled && !(deviceId && isSharedTaskPeer(deviceId));
  const snapshot = useDeviceLinkConnectionSnapshot(active);
  return active ? snapshot.connectionIssue : null;
}

export function useRemoteSessionConnection(deviceId: string | undefined): RemoteConnectionStatus {
  const sharedPeer = !!deviceId && isSharedTaskPeer(deviceId);
  const snapshot = useDeviceLinkConnectionSnapshot(!!deviceId && !sharedPeer);

  const hostOnline = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (deviceId ? remoteProjectsStore.getDeviceIds().includes(deviceId) : false),
  );

  const hostUnresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    () => (deviceId ? unresponsiveDevicesStore.getSnapshot().has(deviceId) : false),
  );
  const hostIdentityUntrusted = useSyncExternalStore(
    untrustedTransportDevicesStore.subscribe,
    () => (deviceId ? untrustedTransportDevicesStore.getSnapshot().has(deviceId) : false),
  );

  if (!deviceId) return 'local';
  const directReady = !sharedPeer && snapshot.directDataDeviceIds.has(deviceId);
  return deriveRemoteConnectionStatus(
    sharedPeer || directReady ? 'online' : snapshot.linkStatus,
    hostOnline || directReady,
    hostUnresponsive,
    hostIdentityUntrusted,
  );
}
