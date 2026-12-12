import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';

export type RemoteClaudeSessionRoute = 'gateway' | 'subscription';

const ROUTE_GET_CHANNEL = 'maker:claude-session-route:get';
const ROUTE_CHANGED_CHANNEL = 'maker:claude-session-route-changed';
const UNSUPPORTED_RETRY_AFTER_MS = 15 * 60_000;

const routeByKey = new Map<string, RemoteClaudeSessionRoute | null>();
const revisionByKey = new Map<string, number>();
const unsupportedUntilByDevice = new Map<string, number>();
const listenersByKey = new Map<string, Set<(r: RemoteClaudeSessionRoute | null) => void>>();
let cacheOwner = getDataOwnerGeneration();

function cacheKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\u0000${sessionId}`;
}

function isRoute(v: unknown): v is RemoteClaudeSessionRoute {
  return v === 'gateway' || v === 'subscription';
}

function ensureCacheOwnerCurrent(): void {
  if (isDataOwnerGenerationCurrent(cacheOwner)) return;
  cacheOwner = getDataOwnerGeneration();
  routeByKey.clear();
  revisionByKey.clear();
  unsupportedUntilByDevice.clear();
}

function applyRoute(key: string, next: RemoteClaudeSessionRoute | null): void {
  revisionByKey.set(key, (revisionByKey.get(key) ?? 0) + 1);
  routeByKey.set(key, next);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const notify of listeners) notify(next);
}

export function resetRemoteClaudeSessionRouteCacheForTest(): void {
  routeByKey.clear();
  revisionByKey.clear();
  unsupportedUntilByDevice.clear();
  listenersByKey.clear();
  cacheOwner = getDataOwnerGeneration();
}

function fetchRoute(deviceId: string, sessionId: string): void {
  ensureCacheOwnerCurrent();
  const until = unsupportedUntilByDevice.get(deviceId);
  if (until !== undefined && Date.now() < until) return;
  const requestOwner = getDataOwnerGeneration();
  const key = cacheKey(deviceId, sessionId);
  const requestRevision = revisionByKey.get(key) ?? 0;
  void window.electronAPI.deviceLink
    .invoke(deviceId, ROUTE_GET_CHANNEL, [sessionId])
    .then((persisted) => {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      ensureCacheOwnerCurrent();
      if ((revisionByKey.get(key) ?? 0) !== requestRevision) return;
      applyRoute(key, isRoute(persisted) ? persisted : null);
    })
    .catch((err: unknown) => {
      if (!isDataOwnerGenerationCurrent(requestOwner)) return;
      const unsupported =
        extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
        || (err instanceof Error && /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]/.test(err.message));
      if (unsupported) {
        ensureCacheOwnerCurrent();
        unsupportedUntilByDevice.set(deviceId, Date.now() + UNSUPPORTED_RETRY_AFTER_MS);
      }
    });
}

export function useRemoteClaudeSessionRoute(
  deviceId: string | null,
  sessionId: string | undefined,
): RemoteClaudeSessionRoute | null {
  const key = deviceId && sessionId ? cacheKey(deviceId, sessionId) : null;
  const [route, setRoute] = useState<RemoteClaudeSessionRoute | null>(() => {
    if (!key) return null;
    ensureCacheOwnerCurrent();
    return routeByKey.get(key) ?? null;
  });

  useEffect(() => {
    if (!key || !deviceId || !sessionId) {
      setRoute(null);
      return;
    }
    ensureCacheOwnerCurrent();
    setRoute(routeByKey.get(key) ?? null);
    let listeners = listenersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      listenersByKey.set(key, listeners);
    }
    listeners.add(setRoute);
    fetchRoute(deviceId, sessionId);
    return () => {
      listeners.delete(setRoute);
      if (listeners.size === 0) listenersByKey.delete(key);
    };
  }, [key, deviceId, sessionId]);

  useEffect(() => {
    if (!key || !deviceId || !sessionId) return;
    const off = window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (push.channel !== ROUTE_CHANGED_CHANNEL) return;
      if (push.deviceId !== deviceId) return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const payload = push.payload as { sessionId?: unknown; route?: unknown } | null;
      if (!payload || payload.sessionId !== sessionId) return;
      ensureCacheOwnerCurrent();
      unsupportedUntilByDevice.delete(deviceId);
      applyRoute(key, isRoute(payload.route) ? payload.route : null);
    });
    return off;
  }, [key, deviceId, sessionId]);

  return route;
}
