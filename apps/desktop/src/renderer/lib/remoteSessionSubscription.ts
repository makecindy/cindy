import { isScopedPeer } from '@cindy/device-link';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { extractIpcError } from '@/utils/ipcError';
import type { IpcErrorCode } from '../../shared/ipc-errors';

function isOrdinaryPeerRevoked(deviceId: string): boolean {
  return !isScopedPeer(deviceId) && revokedDevicesStore.has(deviceId);
}

interface Subscription {
  owners: Set<symbol>;
  pending: number;
  ack?: Promise<void>;
  offStatus?: () => void;
}
const subscriptions = new Map<string, Subscription>();
const pendingUnsubscribeRetries = new Map<string, ReturnType<typeof setTimeout>>();
const UNSUBSCRIBE_RETRY_DELAYS_MS = [1500, 4000] as const;

const TRANSIENT_UNSUBSCRIBE_ERROR_CODES: ReadonlySet<IpcErrorCode> = new Set([
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_BUSY',
]);

function isTransientUnsubscribeError(err: unknown): boolean {
  const code = extractIpcError(err)?.code;
  return code !== undefined && TRANSIENT_UNSUBSCRIBE_ERROR_CODES.has(code);
}

function cancelPendingUnsubscribeRetry(key: string): void {
  const timer = pendingUnsubscribeRetries.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingUnsubscribeRetries.delete(key);
  }
}

function dispatchUnsubscribeWithRetry(
  key: string,
  deviceId: string,
  topics: string[],
  attempt = 0,
): void {
  cancelPendingUnsubscribeRetry(key);
  void window.electronAPI.deviceLink.unsubscribe(deviceId, topics).catch((err) => {
    if (subscriptions.has(key)) return;
    const delayMs = UNSUBSCRIBE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined || !isTransientUnsubscribeError(err)) return;
    const timer = setTimeout(() => {
      pendingUnsubscribeRetries.delete(key);
      if (subscriptions.has(key)) return;
      dispatchUnsubscribeWithRetry(key, deviceId, topics, attempt + 1);
    }, delayMs);
    pendingUnsubscribeRetries.set(key, timer);
  });
}

export async function hasAcknowledgedRemoteSessionSubscription(deviceId: string, sessionId: string): Promise<boolean> {
  const key = JSON.stringify([deviceId, sessionId]);
  const entry = subscriptions.get(key);
  const ack = entry?.ack;
  if (!entry || !ack || !entry.owners.size) return false;
  try {
    await ack;
    return subscriptions.get(key) === entry && entry.ack === ack && entry.owners.size > 0;
  } catch {
    return false;
  }
}

export async function ensureActiveRemoteSessionSubscription(
  deviceId: string,
  sessionId: string,
): Promise<boolean> {
  const key = JSON.stringify([deviceId, sessionId]);
  const entry = subscriptions.get(key);
  if (!entry || entry.owners.size === 0) return false;
  if (entry.ack && (await hasAcknowledgedRemoteSessionSubscription(deviceId, sessionId))) return true;
  if (subscriptions.get(key) !== entry || entry.owners.size === 0) return false;
  const lease = createRemoteSessionSubscription(deviceId, sessionId);
  try {
    await lease.subscribe({ reuse: true });
    return true;
  } finally {
    lease.release();
  }
}

export function createRemoteSessionSubscription(deviceId: string, sessionId: string) {
  const key = JSON.stringify([deviceId, sessionId]);
  const topics = [`session:${sessionId}`];
  const token = Symbol();
  let released = false;
  const releaseIfUnused = (entry: Subscription) => {
    if (subscriptions.get(key) !== entry || entry.owners.size || entry.pending) return;
    subscriptions.delete(key);
    entry.offStatus?.();
    dispatchUnsubscribeWithRetry(key, deviceId, topics);
  };
  return {
    subscribe({ reuse = false }: { reuse?: boolean } = {}) {
      if (released) return Promise.resolve();
      if (isOrdinaryPeerRevoked(deviceId)) {
        const existing = subscriptions.get(key);
        if (existing) existing.ack = undefined;
        return Promise.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked by target device'));
      }
      cancelPendingUnsubscribeRetry(key);
      const entry: Subscription = subscriptions.get(key) ?? { owners: new Set<symbol>(), pending: 0 };
      if (!subscriptions.has(key)) {
        const offStatus = window.electronAPI.deviceLink.onStatusChanged?.(({ status }) => {
          if (status === 'stopped') entry.ack = undefined;
        });
        const offControl = window.electronAPI.deviceLink.onControlTargetChanged?.((payload) => {
          if (payload.deviceId === deviceId && !payload.enabled) entry.ack = undefined;
        });
        const offRevokedPush = window.electronAPI.deviceLink.onAccessRevoked?.((payload) => {
          if (!isScopedPeer(deviceId) && payload.deviceId === deviceId) entry.ack = undefined;
        });
        const offRevokedStore = revokedDevicesStore.subscribe(() => {
          if (isOrdinaryPeerRevoked(deviceId)) entry.ack = undefined;
        });
        entry.offStatus = () => {
          offStatus?.();
          offControl?.();
          offRevokedPush?.();
          offRevokedStore();
        };
      }
      subscriptions.set(key, entry);
      const recovering = !reuse && entry.owners.has(token);
      entry.owners.add(token);
      if (!recovering && entry.ack) return entry.ack;
      entry.pending++;
      const ack: Promise<void> = window.electronAPI.deviceLink.subscribe(deviceId, topics)
        .then(() => undefined)
        .catch((error) => {
          if (entry.ack === ack) entry.ack = undefined;
          throw error;
        })
        .finally(() => {
          entry.pending--;
          releaseIfUnused(entry);
        });
      entry.ack = ack;
      return ack;
    },
    release() {
      if (released) return;
      released = true;
      const entry = subscriptions.get(key);
      if (!entry?.owners.delete(token)) return;
      releaseIfUnused(entry);
    },
  };
}
