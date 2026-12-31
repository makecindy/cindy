import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { localDeviceControl, useLocalControlEpoch } from '@/features/device-link/localDeviceControl';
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
const activeSeqByKey = new Map<string, number>();
const inFlightByKey = new Map<string, Promise<void>>();
const unsupportedUntilByDevice = new Map<string, number>();
const listenersByKey = new Map<string, Set<(r: RemoteClaudeSessionRoute | null) => void>>();
const activeTargetByKey = new Map<string, ActiveRouteTarget>();
const linkListeners = new WeakMap<object, { refs: number; detach: () => void }>();
let cacheOwner = getDataOwnerGeneration();
let seqCounter = 0;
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
  activeSeqByKey.clear();
  inFlightByKey.clear();
  unsupportedUntilByDevice.clear();
  disconnectEpoch = 0;
}

function writeRoute(key: string, next: RemoteClaudeSessionRoute | null, stale: boolean): void {
  routeByKey.set(key, next);
  if (stale) staleKeys.add(key);
  else staleKeys.delete(key);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const notify of listeners) notify(next);
}

function applyLiveRoute(key: string, next: RemoteClaudeSessionRoute | null): void {
  activeSeqByKey.delete(key);
  inFlightByKey.delete(key);
  writeRoute(key, next, false);
}

function invalidateDeviceRoutes(deviceId: string | null): void {
  ensureCacheOwnerCurrent();
  if (deviceId === null) {
    routeByKey.clear();
    staleKeys.clear();
    activeSeqByKey.clear();
    inFlightByKey.clear();
    unsupportedUntilByDevice.clear();
    return;
  }
  unsupportedUntilByDevice.delete(deviceId);
  const prefix = keyPrefixForDevice(cacheOwner, deviceId);
  for (const key of new Set([...routeByKey.keys(), ...inFlightByKey.keys(), ...activeSeqByKey.keys()])) {
    if (key.startsWith(prefix)) {
      activeSeqByKey.delete(key);
      routeByKey.delete(key);
      staleKeys.delete(key);
      inFlightByKey.delete(key);
    }
  }
}

export function resetRemoteClaudeSessionRouteCacheForTest(): void {
  routeByKey.clear();
  staleKeys.clear();
  activeSeqByKey.clear();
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
  const control = localDeviceControl();
  const epoch = control.epoch(deviceId);
  if (epoch === null) return;
  const until = unsupportedUntilByDevice.get(deviceId);
  if (until !== undefined && Date.now() < until) return;
  const key = cacheKey(owner, deviceId, sessionId);
  if ((routeByKey.has(key) && !staleKeys.has(key)) || inFlightByKey.has(key)) return;
  const reqSeq = ++seqCounter;
  const requestDisconnectEpoch = disconnectEpoch;
  activeSeqByKey.set(key, reqSeq);
  const promise = window.electronAPI.deviceLink
    .invoke(deviceId, ROUTE_GET_CHANNEL, [sessionId])
    .then((persisted) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      ensureCacheOwnerCurrent();
      if (activeSeqByKey.get(key) !== reqSeq) return;
      if (control.epoch(deviceId) !== epoch) return;
      const disconnected = disconnectEpoch !== requestDisconnectEpoch;
      const hasListeners = (listenersByKey.get(key)?.size ?? 0) > 0;
      if (disconnected && !hasListeners) return;
      writeRoute(key, isRoute(persisted) ? persisted : null, disconnected || !hasListeners);
    })
    .catch((err: unknown) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      ensureCacheOwnerCurrent();
      if (activeSeqByKey.get(key) !== reqSeq) return;
      if (disconnectEpoch !== requestDisconnectEpoch) return;
      if (control.denied(deviceId, epoch, err)) return;
      const unsupported =
        extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
        || (err instanceof Error && /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]/.test(err.message));
      if (unsupported) {
        unsupportedUntilByDevice.set(deviceId, Date.now() + UNSUPPORTED_RETRY_AFTER_MS);
      }
    })
    .finally(() => {
      if (activeSeqByKey.get(key) === reqSeq) activeSeqByKey.delete(key);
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
      if (push.channel !== ROUTE_CHANGED_CHANNEL || localDeviceControl().epoch(push.deviceId) === null) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const payload = push.payload as { sessionId?: unknown; route?: unknown } | null;
      if (!payload || typeof payload.sessionId !== 'string') return;
      ensureCacheOwnerCurrent();
      unsupportedUntilByDevice.delete(push.deviceId);
      const targetKey = cacheKey(cacheOwner, push.deviceId, payload.sessionId);
      if (routeByKey.has(targetKey) || listenersByKey.has(targetKey) || activeSeqByKey.has(targetKey)) {
        applyLiveRoute(targetKey, isRoute(payload.route) ? payload.route : null);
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
        inFlightByKey.clear();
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
      inFlightByKey.clear();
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
  const controlEpoch = useLocalControlEpoch(deviceId);
  const key = controlEpoch !== null && deviceId && sessionId ? cacheKey(effectiveOwner, deviceId, sessionId) : null;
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
        inFlightByKey.delete(key);
        if (routeByKey.has(key)) staleKeys.add(key);
      }
      releaseLink();
    };
  }, [key, deviceId, sessionId, effectiveOwner, controlEpoch]);

  if (!key) return null;
  ensureCacheOwnerCurrent();
  if (state.key === key) return state.route;
  return routeByKey.get(key) ?? null;
}
