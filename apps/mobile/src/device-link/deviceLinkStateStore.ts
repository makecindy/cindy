import { createContext, use, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type {
  DeviceLinkConnectionIssue,
  DeviceLinkStatus,
  PresenceSnapshot,
  Topic,
} from '@cindy/device-link';
import * as DeviceLinkModule from './DeviceLinkContext';
import type {
  DeviceLinkConnectionState,
  DeviceLinkContextValue,
} from './DeviceLinkContext';
import { presenceSnapshotMateriallyEqual } from './presenceDevices';

export interface DeviceLinkStateSnapshot {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  connectionIssue?: DeviceLinkConnectionIssue | null;
  sharedTaskAvailable?: boolean;
  sharedTaskConnection?: DeviceLinkConnectionState;
  availabilityVersion?: number;
  presenceVersion?: number;
  rosterVersion?: number;
  subscriptionVersion?: number;
  recoveringDeviceIds?: ReadonlySet<string>;
  providerShareCatalogVersions?: Readonly<Record<string, number>>;
  lastPresenceSnapshot?: PresenceSnapshot | null;
  lastPresenceBatch?: readonly PresenceSnapshot[] | null;
  getConnectionState: (deviceId: string) => DeviceLinkConnectionState;
  getPresenceAvailability: (deviceId: string) => boolean | null;
  isRemoteControlDisabled?: (deviceId: string) => boolean;
  getPresenceSnapshots?: () => readonly PresenceSnapshot[];
  getDevicePresenceEpoch?: (deviceId: string) => number;
  getConnectionEpoch?: (deviceId: string) => number;
  getSubscriptionIdentity?: (deviceId: string, topics: readonly Topic[]) => number | null;
}

export interface DeviceLinkStateStore {
  getSnapshot: () => DeviceLinkStateSnapshot;
  subscribe: (listener: () => void) => () => void;
  publish: (snapshot: DeviceLinkStateSnapshot) => void;
}

export interface DeviceLinkPeerConnection {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  online: boolean;
}

export interface DeviceLinkPeerDetail {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  connectionIssue: DeviceLinkConnectionIssue | null;
  presenceAvailable: boolean | null;
  devicePresenceEpoch: number;
  peerSnapshot: PresenceSnapshot | null;
}

export interface DeviceLinkPeerRecoveryState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  recovering: boolean;
}

export interface DeviceLinkSharedTaskState {
  status: DeviceLinkStatus;
  sharedTaskAvailable: boolean;
  sharedTaskConnection: DeviceLinkConnectionState | undefined;
}

export interface DeviceLinkAvailabilityState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  availabilityVersion: number;
}

export interface DeviceLinkTargetsAvailabilityState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  availabilityKey: string;
}

export interface DeviceLinkAgentCatalogState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  availabilityVersion: number;
  rosterVersion: number;
  shareCatalogVersion: number;
}

export interface DeviceLinkNewSessionState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  deviceConnectionEpoch: number;
  deviceAvailable: boolean | null;
  deviceControlDisabled: boolean;
  devicePresenceEpoch: number;
  rosterVersion: number;
  presenceSnapshots: readonly PresenceSnapshot[];
}

export interface DeviceLinkHomeState {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  connectionIssue: DeviceLinkConnectionIssue | null;
  availabilityVersion: number;
  rosterVersion: number;
  recoveringDeviceIds: ReadonlySet<string>;
}

const EMPTY_RECOVERING_SET: ReadonlySet<string> = new Set();
const EMPTY_PRESENCE_SNAPSHOTS: readonly PresenceSnapshot[] = [];

export function createDeviceLinkStateStore(
  initial: DeviceLinkStateSnapshot,
): DeviceLinkStateStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (next) => {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

export const DeviceLinkStateStoreContext = createContext<DeviceLinkStateStore | null>(null);

const NOOP_SUBSCRIBE = () => () => {};

function readFallbackLink(deviceId?: string): DeviceLinkContextValue {
  if (Object.prototype.hasOwnProperty.call(DeviceLinkModule, 'DeviceLinkContext')) {
    const context = DeviceLinkModule.DeviceLinkContext;
    if (context) {
      const ctx = use(context);
      if (!ctx) throw new Error('useDeviceLink must be used inside DeviceLinkProvider');
      return deviceId && ctx.getConnectionState
        ? { ...ctx, ...ctx.getConnectionState(deviceId) }
        : ctx;
    }
  }
  return DeviceLinkModule.useDeviceLink(deviceId);
}

function stabilizeValue<T>(
  cacheRef: { current: T | null },
  next: T,
  isEqual: (a: T, b: T) => boolean,
): T {
  const prev = cacheRef.current;
  if (prev !== null && isEqual(prev, next)) return prev;
  cacheRef.current = next;
  return next;
}

function presenceSnapshotsEqual(
  a: readonly PresenceSnapshot[],
  b: readonly PresenceSnapshot[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!presenceSnapshotMateriallyEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

function nullablePresenceEqual(
  a: PresenceSnapshot | null,
  b: PresenceSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return presenceSnapshotMateriallyEqual(a, b);
}

function connectionIssueEqual(
  a: DeviceLinkConnectionIssue | null,
  b: DeviceLinkConnectionIssue | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.closeCode === b.closeCode && a.detail === b.detail && a.at === b.at;
}

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function topicsEqual(a: readonly Topic[], b: readonly Topic[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function readStatus(
  snapshot: DeviceLinkStateSnapshot,
  deviceId?: string,
): DeviceLinkStatus {
  return deviceId ? snapshot.getConnectionState(deviceId).status : snapshot.status;
}

function readOnline(
  snapshot: DeviceLinkStateSnapshot,
  deviceId: string | undefined,
): boolean {
  return !!deviceId
    && readStatus(snapshot, deviceId) === 'online'
    && snapshot.getPresenceAvailability(deviceId) !== false;
}

function readPeerConnection(
  snapshot: DeviceLinkStateSnapshot,
  deviceId?: string,
): DeviceLinkPeerConnection {
  if (deviceId) {
    const conn = snapshot.getConnectionState(deviceId);
    return {
      status: conn.status,
      connectionEpoch: conn.connectionEpoch,
      online: conn.status === 'online' && snapshot.getPresenceAvailability(deviceId) !== false,
    };
  }
  return {
    status: snapshot.status,
    connectionEpoch: snapshot.connectionEpoch,
    online: false,
  };
}

function peerConnectionEqual(a: DeviceLinkPeerConnection, b: DeviceLinkPeerConnection): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.online === b.online;
}

function peerDetailEqual(a: DeviceLinkPeerDetail, b: DeviceLinkPeerDetail): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && connectionIssueEqual(a.connectionIssue, b.connectionIssue)
    && a.presenceAvailable === b.presenceAvailable
    && a.devicePresenceEpoch === b.devicePresenceEpoch
    && nullablePresenceEqual(a.peerSnapshot, b.peerSnapshot);
}

function peerRecoveryEqual(a: DeviceLinkPeerRecoveryState, b: DeviceLinkPeerRecoveryState): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.recovering === b.recovering;
}

function sharedTaskStateEqual(a: DeviceLinkSharedTaskState, b: DeviceLinkSharedTaskState): boolean {
  return a.status === b.status
    && a.sharedTaskAvailable === b.sharedTaskAvailable
    && a.sharedTaskConnection?.status === b.sharedTaskConnection?.status
    && a.sharedTaskConnection?.connectionEpoch === b.sharedTaskConnection?.connectionEpoch
    && connectionIssueEqual(
      a.sharedTaskConnection?.connectionIssue ?? null,
      b.sharedTaskConnection?.connectionIssue ?? null,
    );
}

function availabilityStateEqual(a: DeviceLinkAvailabilityState, b: DeviceLinkAvailabilityState): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.availabilityVersion === b.availabilityVersion;
}

function targetsAvailabilityEqual(
  a: DeviceLinkTargetsAvailabilityState,
  b: DeviceLinkTargetsAvailabilityState,
): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.availabilityKey === b.availabilityKey;
}

function agentCatalogStateEqual(a: DeviceLinkAgentCatalogState, b: DeviceLinkAgentCatalogState): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.availabilityVersion === b.availabilityVersion
    && a.rosterVersion === b.rosterVersion
    && a.shareCatalogVersion === b.shareCatalogVersion;
}

function newSessionStateEqual(a: DeviceLinkNewSessionState, b: DeviceLinkNewSessionState): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && a.deviceConnectionEpoch === b.deviceConnectionEpoch
    && a.deviceAvailable === b.deviceAvailable
    && a.deviceControlDisabled === b.deviceControlDisabled
    && a.devicePresenceEpoch === b.devicePresenceEpoch
    && a.rosterVersion === b.rosterVersion
    && presenceSnapshotsEqual(a.presenceSnapshots, b.presenceSnapshots);
}

function homeStateEqual(a: DeviceLinkHomeState, b: DeviceLinkHomeState): boolean {
  return a.status === b.status
    && a.connectionEpoch === b.connectionEpoch
    && connectionIssueEqual(a.connectionIssue, b.connectionIssue)
    && a.availabilityVersion === b.availabilityVersion
    && a.rosterVersion === b.rosterVersion
    && stringSetsEqual(a.recoveringDeviceIds, b.recoveringDeviceIds);
}

function readPeerDetailFromSnapshot(
  snapshot: DeviceLinkStateSnapshot,
  deviceId?: string,
): DeviceLinkPeerDetail {
  const conn = deviceId ? snapshot.getConnectionState(deviceId) : null;
  const snapshots = snapshot.getPresenceSnapshots?.() ?? EMPTY_PRESENCE_SNAPSHOTS;
  const peerSnapshot = deviceId
    ? (snapshots.find((item) => item.deviceId === deviceId) ?? null)
    : null;
  return {
    status: conn ? conn.status : snapshot.status,
    connectionEpoch: conn ? conn.connectionEpoch : snapshot.connectionEpoch,
    connectionIssue: conn ? conn.connectionIssue : (snapshot.connectionIssue ?? null),
    presenceAvailable: deviceId ? snapshot.getPresenceAvailability(deviceId) : null,
    devicePresenceEpoch: deviceId ? (snapshot.getDevicePresenceEpoch?.(deviceId) ?? 0) : 0,
    peerSnapshot,
  };
}

function computeTargetsAvailabilityKey(
  deviceIds: readonly string[],
  getPresenceAvailability: (deviceId: string) => boolean | null,
  recoveringDeviceIds: ReadonlySet<string> | undefined,
  includeRecovering: boolean,
): string {
  if (deviceIds.length === 0) return '';
  let out = '';
  for (let i = 0; i < deviceIds.length; i += 1) {
    const id = deviceIds[i]!;
    if (i > 0) out += '|';
    out += `${id}:${String(getPresenceAvailability(id))}`;
    if (includeRecovering) out += `:${recoveringDeviceIds?.has(id) ? '1' : '0'}`;
  }
  return out;
}

export function useDeviceLinkStatus(deviceId?: string): DeviceLinkStatus {
  const store = useContext(DeviceLinkStateStoreContext);
  const read = () => (store ? readStatus(store.getSnapshot(), deviceId) : null);
  const storeStatus = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeStatus !== null) return storeStatus;
  return readFallbackLink(deviceId).status;
}

export function useDeviceLinkOnline(deviceId: string | undefined): boolean {
  const store = useContext(DeviceLinkStateStoreContext);
  const read = () => (store ? readOnline(store.getSnapshot(), deviceId) : null);
  const storeOnline = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeOnline !== null) return storeOnline;
  const link = readFallbackLink(deviceId);
  return !!deviceId
    && link.status === 'online'
    && link.getPresenceAvailability?.(deviceId) !== false;
}

export function useDeviceLinkConnectionIssue(deviceId?: string): DeviceLinkConnectionIssue | null {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkConnectionIssue | null>(null);
  const hasStore = store !== null;
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    const next = deviceId
      ? snap.getConnectionState(deviceId).connectionIssue
      : (snap.connectionIssue ?? null);
    if (connectionIssueEqual(cacheRef.current, next)) return cacheRef.current;
    cacheRef.current = next;
    return next;
  };
  const storeIssue = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (hasStore) return storeIssue;
  return readFallbackLink(deviceId).connectionIssue;
}

export function useDeviceLinkPeerConnection(deviceId?: string): DeviceLinkPeerConnection {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkPeerConnection | null>(null);
  const read = () => (store ? stabilizeValue(cacheRef, readPeerConnection(store.getSnapshot(), deviceId), peerConnectionEqual) : null);
  const storePeer = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storePeer !== null) return storePeer;
  const link = readFallbackLink(deviceId);
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    online: !!deviceId
      && link.status === 'online'
      && link.getPresenceAvailability?.(deviceId) !== false,
  }, peerConnectionEqual);
}

export function useDeviceLinkPeerDetail(deviceId?: string): DeviceLinkPeerDetail {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkPeerDetail | null>(null);
  const read = () => (store ? stabilizeValue(cacheRef, readPeerDetailFromSnapshot(store.getSnapshot(), deviceId), peerDetailEqual) : null);
  const storeDetail = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeDetail !== null) return storeDetail;
  const link = readFallbackLink(deviceId);
  const peerSnapshot = deviceId
    ? (link.getPresenceSnapshots?.().find((item) => item.deviceId === deviceId) ?? null)
    : null;
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    connectionIssue: link.connectionIssue,
    presenceAvailable: deviceId ? (link.getPresenceAvailability?.(deviceId) ?? null) : null,
    devicePresenceEpoch: deviceId ? (link.getDevicePresenceEpoch?.(deviceId) ?? 0) : 0,
    peerSnapshot,
  }, peerDetailEqual);
}

export function useDeviceLinkSubscriptionIdentity(
  deviceId: string | undefined,
  topics: readonly Topic[],
): number | null {
  const store = useContext(DeviceLinkStateStoreContext);
  const topicsRef = useRef<readonly Topic[]>(topics.slice());
  if (!topicsEqual(topicsRef.current, topics)) {
    topicsRef.current = topics.slice();
  }
  const stableTopics = topicsRef.current;
  const read = useCallback((): number | null => {
    if (!store || !deviceId || stableTopics.length === 0) return null;
    return store.getSnapshot().getSubscriptionIdentity?.(deviceId, stableTopics) ?? null;
  }, [store, deviceId, stableTopics]);
  const storeIdentity = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (store !== null) return storeIdentity;
  const link = readFallbackLink();
  if (!deviceId || stableTopics.length === 0) return null;
  return link.getSubscriptionIdentity?.(deviceId, stableTopics) ?? null;
}

export function useDeviceLinkPeerRecovery(deviceId?: string): DeviceLinkPeerRecoveryState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkPeerRecoveryState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    const conn = deviceId ? snap.getConnectionState(deviceId) : null;
    return stabilizeValue(cacheRef, {
      status: conn ? conn.status : snap.status,
      connectionEpoch: conn ? conn.connectionEpoch : snap.connectionEpoch,
      recovering: Boolean(deviceId && snap.recoveringDeviceIds?.has(deviceId)),
    }, peerRecoveryEqual);
  };
  const storeRecovery = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeRecovery !== null) return storeRecovery;
  const link = readFallbackLink(deviceId);
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    recovering: Boolean(deviceId && link.recoveringDeviceIds?.has(deviceId)),
  }, peerRecoveryEqual);
}

export function useDeviceLinkSharedTaskState(deviceId?: string): DeviceLinkSharedTaskState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkSharedTaskState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    const conn = deviceId ? snap.getConnectionState(deviceId) : null;
    return stabilizeValue(cacheRef, {
      status: conn ? conn.status : snap.status,
      sharedTaskAvailable: snap.sharedTaskAvailable === true,
      sharedTaskConnection: snap.sharedTaskConnection,
    }, sharedTaskStateEqual);
  };
  const storeShared = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeShared !== null) return storeShared;
  const link = readFallbackLink(deviceId);
  return stabilizeValue(cacheRef, {
    status: link.status,
    sharedTaskAvailable: link.sharedTaskAvailable === true,
    sharedTaskConnection: link.sharedTaskConnection,
  }, sharedTaskStateEqual);
}

export function useDeviceLinkAvailabilityState(): DeviceLinkAvailabilityState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkAvailabilityState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    return stabilizeValue(cacheRef, {
      status: snap.status,
      connectionEpoch: snap.connectionEpoch,
      availabilityVersion: snap.availabilityVersion ?? snap.presenceVersion ?? 0,
    }, availabilityStateEqual);
  };
  const storeAvail = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeAvail !== null) return storeAvail;
  const link = readFallbackLink();
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    availabilityVersion: link.availabilityVersion ?? link.presenceVersion,
  }, availabilityStateEqual);
}

export function useDeviceLinkTargetsAvailability(
  deviceIds: readonly string[],
  options?: { includeRecovering?: boolean },
): DeviceLinkTargetsAvailabilityState {
  const includeRecovering = options?.includeRecovering === true;
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkTargetsAvailabilityState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    return stabilizeValue(cacheRef, {
      status: snap.status,
      connectionEpoch: snap.connectionEpoch,
      availabilityKey: computeTargetsAvailabilityKey(
        deviceIds,
        snap.getPresenceAvailability,
        snap.recoveringDeviceIds,
        includeRecovering,
      ),
    }, targetsAvailabilityEqual);
  };
  const storeState = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeState !== null) return storeState;
  const link = readFallbackLink();
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    availabilityKey: computeTargetsAvailabilityKey(
      deviceIds,
      (id) => link.getPresenceAvailability?.(id) ?? null,
      link.recoveringDeviceIds,
      includeRecovering,
    ),
  }, targetsAvailabilityEqual);
}

export function useDeviceLinkAgentCatalogState(
  controlledDeviceId: string,
): DeviceLinkAgentCatalogState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkAgentCatalogState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    const conn = controlledDeviceId ? snap.getConnectionState(controlledDeviceId) : null;
    return stabilizeValue(cacheRef, {
      status: conn ? conn.status : snap.status,
      connectionEpoch: conn ? conn.connectionEpoch : snap.connectionEpoch,
      availabilityVersion: snap.availabilityVersion ?? snap.presenceVersion ?? 0,
      rosterVersion: snap.rosterVersion ?? 0,
      shareCatalogVersion: snap.providerShareCatalogVersions?.[controlledDeviceId] ?? 0,
    }, agentCatalogStateEqual);
  };
  const storeState = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeState !== null) return storeState;
  const link = readFallbackLink(controlledDeviceId);
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    availabilityVersion: link.availabilityVersion ?? link.presenceVersion,
    rosterVersion: link.rosterVersion ?? 0,
    shareCatalogVersion: link.providerShareCatalogVersions?.[controlledDeviceId] ?? 0,
  }, agentCatalogStateEqual);
}

export function useDeviceLinkNewSessionState(
  selectedDeviceId: string,
): DeviceLinkNewSessionState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkNewSessionState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    return stabilizeValue(cacheRef, {
      status: snap.status,
      connectionEpoch: snap.connectionEpoch,
      deviceConnectionEpoch: selectedDeviceId
        ? (snap.getConnectionEpoch?.(selectedDeviceId) ?? snap.connectionEpoch)
        : snap.connectionEpoch,
      deviceAvailable: selectedDeviceId ? snap.getPresenceAvailability(selectedDeviceId) : null,
      deviceControlDisabled: !!selectedDeviceId && snap.isRemoteControlDisabled?.(selectedDeviceId) === true,
      devicePresenceEpoch: selectedDeviceId
        ? (snap.getDevicePresenceEpoch?.(selectedDeviceId) ?? 0)
        : (snap.availabilityVersion ?? snap.presenceVersion ?? 0),
      rosterVersion: snap.rosterVersion ?? 0,
      presenceSnapshots: snap.getPresenceSnapshots?.() ?? EMPTY_PRESENCE_SNAPSHOTS,
    }, newSessionStateEqual);
  };
  const storeState = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeState !== null) return storeState;
  const link = readFallbackLink();
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    deviceConnectionEpoch: selectedDeviceId
      ? (link.getConnectionEpoch?.(selectedDeviceId) ?? link.connectionEpoch)
      : link.connectionEpoch,
    deviceAvailable: selectedDeviceId ? (link.getPresenceAvailability?.(selectedDeviceId) ?? null) : null,
    deviceControlDisabled: false,
    devicePresenceEpoch: selectedDeviceId
      ? (link.getDevicePresenceEpoch?.(selectedDeviceId) ?? link.presenceVersion)
      : link.presenceVersion,
    rosterVersion: link.rosterVersion ?? 0,
    presenceSnapshots: link.getPresenceSnapshots?.() ?? EMPTY_PRESENCE_SNAPSHOTS,
  }, newSessionStateEqual);
}

export function useDeviceLinkHomeState(): DeviceLinkHomeState {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkHomeState | null>(null);
  const read = () => {
    if (!store) return null;
    const snap = store.getSnapshot();
    return stabilizeValue(cacheRef, {
      status: snap.status,
      connectionEpoch: snap.connectionEpoch,
      connectionIssue: snap.connectionIssue ?? null,
      availabilityVersion: snap.availabilityVersion ?? snap.presenceVersion ?? 0,
      rosterVersion: snap.rosterVersion ?? 0,
      recoveringDeviceIds: snap.recoveringDeviceIds ?? EMPTY_RECOVERING_SET,
    }, homeStateEqual);
  };
  const storeState = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    read,
    read,
  );
  if (storeState !== null) return storeState;
  const link = readFallbackLink();
  return stabilizeValue(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    connectionIssue: link.connectionIssue,
    availabilityVersion: link.availabilityVersion ?? link.presenceVersion,
    rosterVersion: link.rosterVersion ?? 0,
    recoveringDeviceIds: link.recoveringDeviceIds ?? EMPTY_RECOVERING_SET,
  }, homeStateEqual);
}

export function useDeviceLinkConnectionReader(): (deviceId: string) => DeviceLinkConnectionState {
  const store = useContext(DeviceLinkStateStoreContext);
  const fallbackReaderRef = useRef<((deviceId: string) => DeviceLinkConnectionState) | null>(null);
  if (!store) {
    const link = readFallbackLink();
    fallbackReaderRef.current = (deviceId: string) => (
      link.getConnectionState
        ? link.getConnectionState(deviceId)
        : {
          status: link.status,
          connectionEpoch: link.connectionEpoch,
          connectionIssue: link.connectionIssue,
        }
    );
  }
  return useCallback((deviceId: string): DeviceLinkConnectionState => {
    if (store) return store.getSnapshot().getConnectionState(deviceId);
    return fallbackReaderRef.current!(deviceId);
  }, [store]);
}

export function useDeviceLinkPresenceBatchEffect(
  enabled: boolean,
  onPresence: (
    snapshot: PresenceSnapshot | null,
    batch: readonly PresenceSnapshot[] | null | undefined,
  ) => void,
): void {
  const store = useContext(DeviceLinkStateStoreContext);
  const onPresenceRef = useRef(onPresence);
  onPresenceRef.current = onPresence;
  const lastDeliveredRef = useRef<{
    snapshot: PresenceSnapshot | null;
    batch: readonly PresenceSnapshot[] | null | undefined;
  } | null>(null);

  const fallbackLink = store ? null : readFallbackLink();
  const fallbackSnapshot = fallbackLink?.lastPresenceSnapshot ?? null;
  const fallbackBatch = fallbackLink?.lastPresenceBatch;

  useEffect(() => {
    if (!enabled) return;
    if (!store) {
      if (!fallbackSnapshot) return;
      onPresenceRef.current(fallbackSnapshot, fallbackBatch);
      return;
    }
    const deliver = () => {
      const snap = store.getSnapshot();
      const nextSnapshot = snap.lastPresenceSnapshot ?? null;
      const nextBatch = snap.lastPresenceBatch;
      const prev = lastDeliveredRef.current;
      if (prev && prev.snapshot === nextSnapshot && prev.batch === nextBatch) return;
      lastDeliveredRef.current = { snapshot: nextSnapshot, batch: nextBatch };
      if (!nextSnapshot) return;
      onPresenceRef.current(nextSnapshot, nextBatch);
    };
    deliver();
    return store.subscribe(deliver);
  }, [enabled, store, fallbackSnapshot, fallbackBatch]);
}
