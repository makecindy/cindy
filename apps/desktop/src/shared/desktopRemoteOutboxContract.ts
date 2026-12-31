export const DESKTOP_REMOTE_OUTBOX_MAX_DEVICE_ID_LENGTH = 160;
export const DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH = 160;
export const DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH = 128;

export function normalizeDesktopRemoteOutboxId(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

interface StoppableOutboxMessage {
  deliveryMode: 'queue' | 'steer';
  state: 'queued' | 'sending' | 'confirming' | 'failed';
  needsDeliveryProof?: boolean;
}

export function stopDesktopRemoteOutboxMessage<T extends StoppableOutboxMessage>(
  message: T,
  saved: StoppableOutboxMessage = message,
): T {
  const maybeDelivered = saved.state !== 'failed'
    && (saved.deliveryMode === 'steer' || saved.state !== 'queued' || saved.needsDeliveryProof === true);
  return {
    ...message,
    deliveryMode: 'queue',
    state: maybeDelivered ? 'confirming' : 'failed',
    needsDeliveryProof: true,
  };
}

export function mergeDesktopRemoteOutboxMessage<
  T extends StoppableOutboxMessage & { updatedAt: number; queued: unknown },
>(saved: T, incoming: T): T {
  if (incoming.state !== 'failed') {
    const outdated = incoming.updatedAt < saved.updatedAt
      && (saved.state === 'failed' || (saved.state === 'confirming' && incoming.state === 'queued'));
    return outdated ? saved : incoming;
  }
  const withdrawsOwnClaim = !incoming.needsDeliveryProof && incoming.updatedAt === saved.updatedAt;
  return stopDesktopRemoteOutboxMessage(
    incoming.updatedAt < saved.updatedAt ? { ...incoming, queued: saved.queued } : incoming,
    withdrawsOwnClaim ? { deliveryMode: 'queue', state: 'queued' } : saved,
  );
}

export function isValidDesktopRemoteOutboxSessionId(value: unknown): value is string {
  return (
    normalizeDesktopRemoteOutboxId(value, DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH) !== null
  );
}

export function isValidDesktopRemoteOutboxClientId(value: unknown): value is string {
  return normalizeDesktopRemoteOutboxId(value, DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH) !== null;
}
