import { DeviceLinkError } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import { localNetworkStore } from './localNetworkStatus';
import { CONNECT_READY_TIMEOUT_MS, DISCONNECTED_NETWORK_GRACE_MS } from './networkWaitBudgets';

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
  const connection = deviceId ? client.connectionFor(deviceId) : client;
  const directPathReady = () => deviceId !== undefined && connection.hasOfflineDirectPath(deviceId);
  if (connection.getStatus() === 'online' || directPathReady()) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(requestCancelledBeforeWrite());
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let disconnectedTimer: ReturnType<typeof setTimeout> | undefined;
    const detachers: Array<() => void> = [];
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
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
    detachers.push(localNetworkStore.subscribe(watchLocalNetwork));
    if (deviceId !== undefined) {
      detachers.push(connection.onPeerPathChanged((change) => {
        if (change.deviceId === deviceId && directPathReady()) finish(resolve);
      }));
    }
    if (signal) {
      const onAbort = () => finish(() => reject(requestCancelledBeforeWrite()));
      signal.addEventListener('abort', onAbort, { once: true });
      detachers.push(() => signal.removeEventListener('abort', onAbort));
    }
    watchLocalNetwork();
    connection.waitUntilOnline(connectReadyTimeoutMs(options?.requestTimeoutMs)).then(
      () => finish(resolve),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
