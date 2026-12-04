import { extractIpcError } from '@/utils/ipcError';
import type { IpcErrorCode } from '../../shared/ipc-errors';

/** Window-local owners share the host's window-scoped session topic. */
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

/** Use the visible task's ACK only while it is still held on the same link. */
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

/**
 * Ensure an actively viewed remote session has a settled subscription ACK before
 * enqueueing its first message. When no mounted view owns this session (for
 * example the user already navigated away), returns `false` without creating an
 * orphaned `session:<id>` subscription on the host.
 */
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
    // New owners share the current ACK, including after it settles. Repeating
    // subscribe on an existing owner normally needs a fresh remote ACK. History
    // can reuse a held ACK while reacquiring one cleared by an earlier failure.
    subscribe({ reuse = false }: { reuse?: boolean } = {}) {
      if (released) return Promise.resolve();
      cancelPendingUnsubscribeRetry(key);
      const entry: Subscription = subscriptions.get(key) ?? { owners: new Set<symbol>(), pending: 0 };
      if (!subscriptions.has(key)) {
        // Main clears window topic references when the active link is torn down.
        // Keep the owners, but never reuse an ACK from that stopped link.
        const offStatus = window.electronAPI.deviceLink.onStatusChanged?.(({ status }) => {
          if (status === 'stopped') entry.ack = undefined;
        });
        const offControl = window.electronAPI.deviceLink.onControlTargetChanged?.((payload) => {
          if (payload.deviceId === deviceId && !payload.enabled) entry.ack = undefined;
        });
        entry.offStatus = () => { offStatus?.(); offControl?.(); };
      }
      subscriptions.set(key, entry);
      const recovering = !reuse && entry.owners.has(token);
      entry.owners.add(token);
      if (!recovering && entry.ack) return entry.ack;
      entry.pending++;
      const ack: Promise<void> = window.electronAPI.deviceLink.subscribe(deviceId, topics)
        .then(() => undefined)
        .catch((error) => {
          // A failed acquisition must not poison a later owner's retry. An
          // older failure must not discard a newer recovery's ACK either.
          if (entry.ack === ack) entry.ack = undefined;
          throw error;
        })
        .finally(() => {
          entry.pending--;
          // The last ACK can settle after its owner leaves or is replaced.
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
      // Preserve immediate local cleanup on offline unmount when ACKs have
      // already settled; only in-flight acquisitions require deferred cleanup.
      releaseIfUnused(entry);
    },
  };
}
