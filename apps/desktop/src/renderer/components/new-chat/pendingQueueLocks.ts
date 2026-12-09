export type QueueInteractionLockCallback = (lockId: string, locked: boolean) => void;
export type QueueEditLockCallback = (clientId: string, locked: boolean) => void;

export interface QueueInteractionLockOwner {
  lockId: string;
  callback?: QueueInteractionLockCallback;
}

export interface QueueEditLockOwner {
  clientId: string;
  callback?: QueueEditLockCallback;
}

export function acquireQueueInteractionLock(
  lockId: string,
  callback: QueueInteractionLockCallback | undefined,
): QueueInteractionLockOwner {
  callback?.(lockId, true);
  return { lockId, callback };
}

export function releaseQueueInteractionLock(owner: QueueInteractionLockOwner | null): null {
  owner?.callback?.(owner.lockId, false);
  return null;
}

export function acquireQueueEditLock(
  owner: QueueEditLockOwner | null,
  clientId: string,
  callback: QueueEditLockCallback | undefined,
): QueueEditLockOwner {
  if (owner?.clientId === clientId) return owner;
  owner?.callback?.(owner.clientId, false);
  callback?.(clientId, true);
  return { clientId, callback };
}

export function releaseQueueEditLock(
  owner: QueueEditLockOwner | null,
  clientId?: string | null,
): QueueEditLockOwner | null {
  const targetClientId = clientId ?? owner?.clientId ?? null;
  if (!owner || !targetClientId || owner.clientId !== targetClientId) return owner;
  owner.callback?.(targetClientId, false);
  return null;
}
