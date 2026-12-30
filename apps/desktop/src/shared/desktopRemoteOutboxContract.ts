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

export function isValidDesktopRemoteOutboxSessionId(value: unknown): value is string {
  return (
    normalizeDesktopRemoteOutboxId(value, DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH) !== null
  );
}

export function isValidDesktopRemoteOutboxClientId(value: unknown): value is string {
  return normalizeDesktopRemoteOutboxId(value, DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH) !== null;
}
