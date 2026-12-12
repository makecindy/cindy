import { createContext, use, useContext, useRef, useSyncExternalStore } from 'react';
import type { DeviceLinkStatus } from '@cindy/device-link';
import * as DeviceLinkModule from './DeviceLinkContext';
import type {
  DeviceLinkConnectionState,
  DeviceLinkContextValue,
} from './DeviceLinkContext';

export interface DeviceLinkStateSnapshot {
  status: DeviceLinkStatus;
  connectionEpoch: number;
  getConnectionState: (deviceId: string) => DeviceLinkConnectionState;
  getPresenceAvailability: (deviceId: string) => boolean | null;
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

function stabilizePeerConnection(
  cacheRef: { current: DeviceLinkPeerConnection | null },
  next: DeviceLinkPeerConnection,
): DeviceLinkPeerConnection {
  const prev = cacheRef.current;
  if (
    prev
    && prev.status === next.status
    && prev.connectionEpoch === next.connectionEpoch
    && prev.online === next.online
  ) {
    return prev;
  }
  cacheRef.current = next;
  return next;
}

export function useDeviceLinkStatus(deviceId?: string): DeviceLinkStatus {
  const store = useContext(DeviceLinkStateStoreContext);
  const storeStatus = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? readStatus(store.getSnapshot(), deviceId) : null),
  );
  if (storeStatus !== null) return storeStatus;
  return readFallbackLink(deviceId).status;
}

export function useDeviceLinkOnline(deviceId: string | undefined): boolean {
  const store = useContext(DeviceLinkStateStoreContext);
  const storeOnline = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? readOnline(store.getSnapshot(), deviceId) : null),
  );
  if (storeOnline !== null) return storeOnline;
  const link = readFallbackLink(deviceId);
  return !!deviceId
    && link.status === 'online'
    && link.getPresenceAvailability?.(deviceId) !== false;
}

export function useDeviceLinkPeerConnection(deviceId?: string): DeviceLinkPeerConnection {
  const store = useContext(DeviceLinkStateStoreContext);
  const cacheRef = useRef<DeviceLinkPeerConnection | null>(null);
  const storePeer = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? stabilizePeerConnection(cacheRef, readPeerConnection(store.getSnapshot(), deviceId)) : null),
  );
  if (storePeer !== null) return storePeer;
  const link = readFallbackLink(deviceId);
  return stabilizePeerConnection(cacheRef, {
    status: link.status,
    connectionEpoch: link.connectionEpoch,
    online: !!deviceId
      && link.status === 'online'
      && link.getPresenceAvailability?.(deviceId) !== false,
  });
}
