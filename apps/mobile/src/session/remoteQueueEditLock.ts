import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import type { QueueEditLockCallback } from './queueEditLifecycle';
import { remoteSessionStore } from './remoteSessionStore';

interface RemoteEdit {
  owner: MobileAuthOwnerGeneration;
  deviceId: string;
  sessionId: string;
  input: Pick<MobileMakerTransport['input'], 'setEditLock'>;
  editLockId: string;
}

interface PendingUnlock extends RemoteEdit {
  clientId: string;
  inFlight?: boolean;
  retryRequested?: boolean;
  lastGeneration?: string;
}

const pending = new WeakMap<MobileAuthOwnerGeneration, Set<PendingUnlock>>();

async function send(edit: RemoteEdit, clientId: string, locked: boolean) {
  if (!isMobileAuthOwnerCurrent(edit.owner)) throw new Error('OWNER_CHANGED');
  const epoch = remoteSessionStore.captureInputProjectionAuthorityEpoch(edit.sessionId);
  const projection = await edit.input.setEditLock(edit.sessionId, clientId, locked, edit.editLockId);
  if (isMobileAuthOwnerCurrent(edit.owner) && projection?.sessionId === edit.sessionId) {
    remoteSessionStore.setInputProjectionIfCurrent(edit.sessionId, projection, epoch, { expectedDeviceId: edit.deviceId });
  }
  return projection?.sessionId === edit.sessionId && projection.editLockId === edit.editLockId;
}

async function retry(unlock: PendingUnlock, entries: Set<PendingUnlock>) {
  if (unlock.inFlight) {
    unlock.retryRequested = true;
    return;
  }
  unlock.inFlight = true;
  try {
    await send(unlock, unlock.clientId, false);
    entries.delete(unlock);
  } catch (error) {
    if (!isAutoRecoveringRemoteError(error)) entries.delete(unlock);
  } finally {
    unlock.inFlight = false;
    if (unlock.retryRequested && entries.has(unlock)) {
      unlock.retryRequested = false;
      void retry(unlock, entries);
    }
  }
}

export function recoverQueueEditUnlocks(readyGeneration: (deviceId: string) => string | undefined) {
  const entries = pending.get(getMobileAuthOwner());
  if (!entries) return;
  for (const unlock of entries) {
    const generation = readyGeneration(unlock.deviceId);
    if (generation === undefined) {
      unlock.lastGeneration = undefined;
      continue;
    }
    if (generation === unlock.lastGeneration) continue;
    unlock.lastGeneration = generation;
    void retry(unlock, entries);
  }
}

export function createRemoteQueueEditLock({
  onError, ...edit
}: RemoteEdit & { onError(clientId: string, error: unknown): void }): QueueEditLockCallback {
  let acknowledged = false;
  const callback: QueueEditLockCallback = async (clientId, locked) => {
    try {
      const matched = await send(edit, clientId, locked);
      if (locked) acknowledged = matched;
    } catch (error) {
      if (isMobileAuthOwnerCurrent(edit.owner)) onError(clientId, error);
      throw error;
    }
  };
  callback.onExitReleaseFailure = (clientId, error) => {
    if (!acknowledged || !isAutoRecoveringRemoteError(error) || !isMobileAuthOwnerCurrent(edit.owner)) return;
    acknowledged = false;
    const entries = pending.get(edit.owner) ?? new Set<PendingUnlock>();
    pending.set(edit.owner, entries);
    const unlock = { ...edit, clientId };
    entries.add(unlock);
    void retry(unlock, entries);
  };
  return callback;
}
