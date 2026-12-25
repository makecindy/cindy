export interface QueueEditLockCallback {
  (clientId: string, locked: boolean): void | Promise<void>;
  onExitReleaseFailure?(clientId: string, error: unknown): void;
}

export interface QueueEditLockOwner {
  callback?: QueueEditLockCallback;
  clientId: string;
  ready: Promise<void>;
}

const releasePromises = new WeakMap<QueueEditLockOwner, Promise<void>>();

export function acquireQueueEditLock(
  owner: QueueEditLockOwner | null,
  clientId: string,
  callback?: QueueEditLockCallback,
): QueueEditLockOwner {
  if (owner?.clientId === clientId) return owner;
  const previousSettled = owner
    ? releaseQueueEditLockAfter(owner, null).catch(() => undefined)
    : Promise.resolve();
  const ready = previousSettled.then(async () => {
    await callback?.(clientId, true);
  });
  void ready.catch(() => undefined);
  return { callback, clientId, ready };
}

export function releaseQueueEditLock(owner: QueueEditLockOwner): Promise<void> {
  const current = releasePromises.get(owner);
  if (current) return current;
  const release = (async () => {
    try {
      await owner.ready;
    } catch {
    }
    await owner.callback?.(owner.clientId, false);
  })();
  releasePromises.set(owner, release);
  void release.catch(() => {
    if (releasePromises.get(owner) === release) releasePromises.delete(owner);
  });
  return release;
}

export async function releaseQueueEditLockAfter(
  owner: QueueEditLockOwner,
  pending: Promise<unknown> | null,
): Promise<void> {
  if (pending) {
    try {
      await pending;
    } catch {
    }
  }
  try {
    await releaseQueueEditLock(owner);
  } catch (error) {
    owner.callback?.onExitReleaseFailure?.(owner.clientId, error);
    throw error;
  }
}

export async function commitQueueEdit(
  owner: QueueEditLockOwner,
  update: () => boolean | Promise<boolean>,
): Promise<boolean> {
  await owner.ready;
  const updated = await update();
  if (!updated) return false;
  await releaseQueueEditLock(owner);
  return true;
}
