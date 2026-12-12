import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';

export type RemoteClaudeSessionRoute = 'gateway' | 'subscription';

const ROUTE_GET_CHANNEL = 'maker:claude-session-route:get';
const ROUTE_CHANGED_CHANNEL = 'maker:claude-session-route-changed';
const UNSUPPORTED_RETRY_AFTER_MS = 15 * 60_000;

type DeviceLinkApi = NonNullable<Window['electronAPI']>['deviceLink'];

interface ActiveRouteTarget {
  deviceId: string;
  sessionId: string;
  owner: DataOwnerGeneration;
}

const routeByKey = new Map<string, RemoteClaudeSessionRoute | null>();
const staleKeys = new Set<string>();
const revisionByKey = new Map<string, number>();
const deviceResetEpoch = new Map<string, number>();
const inFlightByKey = new Map<string, Promise<void>>();
const unsupportedUntilByDevice = new Map<string, number>();
const listenersByKey = new Map<string, Set<(r: RemoteClaudeSessionRoute | null) => void>>();
const activeTargetByKey = new Map<string, ActiveRouteTarget>();
const linkListeners = new WeakMap<object, { refs: number; detach: () => void }>();
let cacheOwner = getDataOwnerGeneration();
let disconnectEpoch = 0;

function cacheKey(owner: DataOwnerGeneration, deviceId: string, sessionId: string): string {
  return `${owner.dataOwnerId ?? ''}\u0000${owner.generation}\u0000${deviceId}\u0000${sessionId}`;
}

function keyPrefixForDevice(owner: DataOwnerGeneration, deviceId: string): string {
  return `${owner.dataOwnerId ?? ''}\u0000${owner.generation}\u0000${deviceId}\u0000`;
}

function isRoute(v: unknown): v is RemoteClaudeSessionRoute {
  return v === 'gateway' || v === 'subscription';
}

function ensureCacheOwnerCurrent(): void {
  if (isDataOwnerGenerationCurrent(cacheOwner)) return;
  cacheOwner = getDataOwnerGeneration();
  routeByKey.clear();
  staleKeys.clear();
  revisionByKey.clear();
  deviceResetEpoch.clear();
  inFlightByKey.clear();
  unsupportedUntilByDevice.clear();
  disconnectEpoch = 0;
}

function applyRoute(key: string, next: RemoteClaudeSessionRoute | null): void {
  revisionByKey.set(key, (revisionByKey.get(key) ?? 0) + 1);
  routeByKey.set(key, next);
  staleKeys.delete(key);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const notify of listeners) notify(next);
}

function invalidateDeviceRoutes(deviceId: string | null): void {
  ensureCacheOwnerCurrent();
  if (deviceId === null) {
    for (const key of new Set([...routeByKey.keys(), ...inFlightByKey.keys(), ...activeTargetByKey.keys()])) {
      revisionByKey.set(key, (revisionByKey.get(key) ?? 0) + 1);
    }
    for (const target of activeTargetByKey.values()) {
      deviceResetEpoch.set(target.deviceId, (deviceResetEpoch.get(target.deviceId) ?? 0) + 1);
    }
    routeByKey.clear();
    staleKeys.clear();
    inFlightByKey.clear();
    unsupportedUntilByDevice.clear();
    return;
  }
  deviceResetEpoch.set(deviceId, (deviceResetEpoch.get(deviceId) ?? 0) + 1);
  unsupportedUntilByDevice.delete(deviceId);
  const prefix = keyPrefixForDevice(cacheOwner, deviceId);
  for (const key of new Set([...routeByKey.keys(), ...inFlightByKey.keys(), ...activeTargetByKey.keys()])) {
    if (key.startsWith(prefix)) {
      revisionByKey.set(key, (revisionByKey.get(key) ?? 0) + 1);
      routeByKey.delete(key);
      staleKeys.delete(key);
      inFlightByKey.delete(key);
    }
  }
}

export function resetRemoteClaudeSessionRouteCacheForTest(): void {
  routeByKey.clear();
  staleKeys.clear();
  revisionByKey.clear();
  deviceResetEpoch.clear();
  inFlightByKey.clear();
  unsupportedUntilByDevice.clear();
  listenersByKey.clear();
  activeTargetByKey.clear();
  cacheOwner = getDataOwnerGeneration();
  disconnectEpoch = 0;
}

function fetchRoute(deviceId: string, sessionId: string, owner: DataOwnerGeneration): void {
  ensureCacheOwnerCurrent();
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const until = unsupportedUntilByDevice.get(deviceId);
  if (until !== undefined && Date.now() < until) return;
  const key = cacheKey(owner, deviceId, sessionId);
  if ((routeByKey.has(key) && !staleKeys.has(key)) || inFlightByKey.has(key)) return;
  const requestRevision = revisionByKey.get(key) ?? 0;
  const requestDeviceEpoch = deviceResetEpoch.get(deviceId) ?? 0;
  const requestDisconnectEpoch = disconnectEpoch;
  const promise = window.electronAPI.deviceLink
    .invoke(deviceId, ROUTE_GET_CHANNEL, [sessionId])
    .then((persisted) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      ensureCacheOwnerCurrent();
      if ((deviceResetEpoch.get(deviceId) ?? 0) !== requestDeviceEpoch) return;
      if ((revisionByKey.get(key) ?? 0) !== requestRevision) return;
      const disconnected = disconnectEpoch !== requestDisconnectEpoch;
      const hasListeners = (listenersByKey.get(key)?.size ?? 0) > 0;
      if (disconnected && !hasListeners) return;
      applyRoute(key, isRoute(persisted) ? persisted : null);
      if (disconnected || !hasListeners) staleKeys.add(key);
    })
    .catch((err: unknown) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      ensureCacheOwnerCurrent();
      if ((deviceResetEpoch.get(deviceId) ?? 0) !== requestDeviceEpoch) return;
      if ((revisionByKey.get(key) ?? 0) !== requestRevision) return;
      if (disconnectEpoch !== requestDisconnectEpoch) return;
      const unsupported =
        extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
        || (err instanceof Error && /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]/.test(err.message));
      if (unsupported) {
        unsupportedUntilByDevice.set(deviceId, Date.now() + UNSUPPORTED_RETRY_AFTER_MS);
      }
    })
    .finally(() => {
      if (inFlightByKey.get(key) === promise) inFlightByKey.delete(key);
    });
  inFlightByKey.set(key, promise);
}

function refetchActiveRoutesForDevice(deviceId: string | null): void {
  const currentOwner = getDataOwnerGeneration();
  for (const target of activeTargetByKey.values()) {
    if (!isDataOwnerGenerationCurrent(target.owner)) continue;
    if (deviceId === null || target.deviceId === deviceId) {
      fetchRoute(target.deviceId, target.sessionId, currentOwner);
    }
  }
}

function retainLinkListeners(api: DeviceLinkApi): () => void {
  let state = linkListeners.get(api);
  if (!state) {
    const offPush = api.onRemotePush((push, localOwnerStamp) => {
      if (push.channel !== ROUTE_CHANGED_CHANNEL) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const payload = push.payload as { sessionId?: unknown; route?: unknown } | null;
      if (!payload || typeof payload.sessionId !== 'string') return;
      ensureCacheOwnerCurrent();
      unsupportedUntilByDevice.delete(push.deviceId);
      const targetKey = cacheKey(cacheOwner, push.deviceId, payload.sessionId);
      if (routeByKey.has(targetKey) || listenersByKey.has(targetKey)) {
        applyRoute(targetKey, isRoute(payload.route) ? payload.route : null);
      }
    });
    const offReset = api.onPeerLinkReset?.((event) => {
      invalidateDeviceRoutes(event.deviceId);
      refetchActiveRoutesForDevice(event.deviceId);
    });
    const offReopened = api.onPeerLinkReopened?.((event) => {
      invalidateDeviceRoutes(event.deviceId);
      refetchActiveRoutesForDevice(event.deviceId);
    });
    const offStatus = api.onStatusChanged?.(({ status }) => {
      if (status === 'online') {
        invalidateDeviceRoutes(null);
        refetchActiveRoutesForDevice(null);
      } else {
        ensureCacheOwnerCurrent();
        disconnectEpoch += 1;
        for (const cachedKey of routeByKey.keys()) staleKeys.add(cachedKey);
      }
    });
    state = {
      refs: 0,
      detach: () => {
        offPush();
        offReset?.();
        offReopened?.();
        offStatus?.();
      },
    };
    linkListeners.set(api, state);
  }
  state.refs += 1;
  return () => {
    const current = linkListeners.get(api);
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      current.detach();
      linkListeners.delete(api);
      for (const cachedKey of routeByKey.keys()) staleKeys.add(cachedKey);
    }
  };
}

export function useRemoteClaudeSessionRoute(
  deviceId: string | null,
  sessionId: string | undefined,
): RemoteClaudeSessionRoute | null {
  const [owner, setOwner] = useState<DataOwnerGeneration>(() => getDataOwnerGeneration());
  useEffect(() => subscribeDataOwnerGeneration(() => {
    ensureCacheOwnerCurrent();
    setOwner(getDataOwnerGeneration());
  }), []);

  const currentOwner = getDataOwnerGeneration();
  const effectiveOwner = isDataOwnerGenerationCurrent(owner) ? owner : currentOwner;
  const key = deviceId && sessionId ? cacheKey(effectiveOwner, deviceId, sessionId) : null;
  const [state, setState] = useState<{ key: string | null; route: RemoteClaudeSessionRoute | null }>(() => {
    if (!key) return { key: null, route: null };
    ensureCacheOwnerCurrent();
    return { key, route: routeByKey.get(key) ?? null };
  });

  useEffect(() => {
    if (!key || !deviceId || !sessionId) {
      setState({ key: null, route: null });
      return;
    }
    ensureCacheOwnerCurrent();
    setState({ key, route: routeByKey.get(key) ?? null });
    const listener = (next: RemoteClaudeSessionRoute | null) => setState({ key, route: next });
    let listeners = listenersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      listenersByKey.set(key, listeners);
    }
    listeners.add(listener);
    activeTargetByKey.set(key, { deviceId, sessionId, owner: effectiveOwner });
    const releaseLink = retainLinkListeners(window.electronAPI.deviceLink);
    fetchRoute(deviceId, sessionId, effectiveOwner);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        listenersByKey.delete(key);
        activeTargetByKey.delete(key);
        if (routeByKey.has(key)) staleKeys.add(key);
      }
      releaseLink();
    };
  }, [key, deviceId, sessionId, effectiveOwner]);

  if (!key) return null;
  ensureCacheOwnerCurrent();
  if (state.key === key) return state.route;
  return routeByKey.get(key) ?? null;
}
