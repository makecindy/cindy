import { DeviceLinkError, isScopedPeer } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { subscribeMobileAgentNetDirectory } from './agentNetRuntime';
import { localNetworkStore } from './localNetworkStatus';
import { CONNECT_READY_TIMEOUT_MS, DISCONNECTED_NETWORK_GRACE_MS } from './networkWaitBudgets';
import { revokedDevicesStore } from './revokedDevicesStore';

export interface ConnectReadyOptions {
  cancelBeforeWrite?: AbortSignal;
  requestTimeoutMs?: number;
}

function requestCancelledBeforeWrite(): Error {
  return Object.assign(new Error('The request was cancelled before its first write.'), { name: 'AbortError' });
}

function localNetworkDisconnected(): boolean {
  const snapshot = localNetworkStore.getSnapshot();
  return snapshot.status === 'unavailable' && snapshot.connectedType === undefined;
}

export function connectReadyTimeoutMs(requestTimeoutMs?: number): number {
  return requestTimeoutMs !== undefined && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    ? Math.min(CONNECT_READY_TIMEOUT_MS, requestTimeoutMs)
    : CONNECT_READY_TIMEOUT_MS;
}

export function ensureOnlineForRequest(client: PeerLinks, deviceId?: string, options?: ConnectReadyOptions): Promise<void> {
  const signal = options?.cancelBeforeWrite;
  if (signal?.aborted) return Promise.reject(requestCancelledBeforeWrite());
  const initial = deviceId ? client.connectionFor(deviceId) : client;
  const ready = (connection: PeerLinks) => connection.getStatus() === 'online'
    || (deviceId !== undefined && connection.hasOfflineDirectPath(deviceId));
  if (ready(initial)) return Promise.resolve();
  const followDirectory = !!deviceId && !isScopedPeer(deviceId);
  const selected = () => followDirectory ? client.connectionFor(deviceId) : initial;
  const owner = getMobileAuthOwner();
  const revocation = deviceId && revokedDevicesStore.getRevocationToken(deviceId);
  const timeout = connectReadyTimeoutMs(options?.requestTimeoutMs);
  const deadline = performance.now() + timeout;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let watched: PeerLinks | undefined;
    let stopWatching: (() => void) | undefined;
    let disconnectedTimer: ReturnType<typeof setTimeout> | undefined;
    const detachers: Array<() => void> = [];
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      stopWatching?.();
      clearTimeout(disconnectedTimer);
      for (const detach of detachers) detach();
      settle();
    };
    const watchLocalNetwork = () => {
      if (!localNetworkDisconnected()) {
        clearTimeout(disconnectedTimer);
        disconnectedTimer = undefined;
        return;
      }
      disconnectedTimer ??= setTimeout(() => finish(() => reject(
        new DeviceLinkError('NOT_CONNECTED', 'local network disconnected'),
      )), DISCONNECTED_NETWORK_GRACE_MS);
    };
    const check = () => {
      if (settled) return;
      if (!isMobileAuthOwnerCurrent(owner) || (deviceId && revokedDevicesStore.getRevocationToken(deviceId) !== revocation)) {
        return finish(() => reject(new DeviceLinkError('NOT_CONNECTED', 'device access changed while connecting')));
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) return finish(() => reject(
        new DeviceLinkError('NOT_CONNECTED', `not online within ${timeout}ms`),
      ));
      const connection = selected();
      if (ready(connection)) return finish(resolve);
      if (watched === connection) return;
      stopWatching?.();
      watched = connection;
      const controller = new AbortController();
      const offPath = deviceId === undefined ? undefined : connection.onPeerPathChanged(change => {
        if (change.deviceId === deviceId) check();
      });
      stopWatching = () => { offPath?.(); controller.abort(); };
      connection.waitUntilOnline(remaining, controller.signal).then(
        () => {
          if (controller.signal.aborted) return;
          watched = undefined;
          check();
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (selected() !== connection) return check();
          finish(() => reject(error));
        },
      );
    };
    detachers.push(localNetworkStore.subscribe(watchLocalNetwork));
    if (followDirectory) detachers.push(subscribeMobileAgentNetDirectory(check));
    if (signal) {
      const onAbort = () => finish(() => reject(requestCancelledBeforeWrite()));
      signal.addEventListener('abort', onAbort, { once: true });
      detachers.push(() => signal.removeEventListener('abort', onAbort));
    }
    watchLocalNetwork();
    check();
  });
}
