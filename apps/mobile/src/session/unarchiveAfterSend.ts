import { isSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { isExplicitRemoteNotFoundError } from './newSessionWorktree';
import { isHostManagedSession } from './hostManagedSession';
import { cacheConfirmedHomeSessionStatus } from './mobileHomeListCache';
import {
  remoteSessionStore,
  resolveSessionWriteDevices,
  sessionMetaWriteGuard,
  sessionMetaWriteQueue,
  sessionPendingWrites,
} from './remoteSessionStore';
import { pickWriteFields, retryPatchWhileLatest } from './swipeRowRegistry';
import type { RemoteSession } from './types';

export type SessionPatchInvoke = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  options?: { preSend?: () => void },
) => Promise<T>;

const ACTIVE_PATCH = { status: 'active' } as const;

export function unarchiveSessionAfterSend(
  sessionId: string,
  deviceId: string,
  invoke: SessionPatchInvoke,
  readSession?: () => Promise<Pick<RemoteSession, 'status' | 'orcaRole' | 'source'> | null>,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const run = (inFlightByTask.get(sessionId) ?? Promise.resolve())
    .then(() => unarchiveOnce(sessionId, deviceId, invoke, owner, readSession));
  inFlightByTask.set(sessionId, run);
  void run.finally(() => {
    if (inFlightByTask.get(sessionId) === run) inFlightByTask.delete(sessionId);
  });
  return run;
}

const inFlightByTask = new Map<string, Promise<void>>();

async function unarchiveOnce(
  sessionId: string,
  deviceId: string,
  invoke: SessionPatchInvoke,
  owner: ReturnType<typeof getMobileAuthOwner>,
  readSession?: () => Promise<Pick<RemoteSession, 'status' | 'orcaRole' | 'source'> | null>,
): Promise<void> {
  if (!isMobileAuthOwnerCurrent(owner)) return;
  const cached = remoteSessionStore.getSessions().find((item) => item.id === sessionId);
  let known: Pick<RemoteSession, 'status' | 'orcaRole' | 'source'> | null | undefined = cached;
  if (!known) {
    try { known = await readSession?.(); } catch { return; }
  }
  if (!isMobileAuthOwnerCurrent(owner) || known?.status !== 'archived' || known.orcaRole === 'worker') return;
  if (isHostManagedSession(known) || isSharedTaskPeer(deviceId)) return;
  const row = remoteSessionStore.getSessions().find((item) => item.id === sessionId);
  const { rpcDeviceId, shardId } = resolveSessionWriteDevices(sessionId, row, deviceId)
    ?? { rpcDeviceId: deviceId, shardId: deviceId };
  const fields = Object.keys(ACTIVE_PATCH);
  const write = sessionMetaWriteGuard.begin(sessionId, fields);
  const releasePending = sessionPendingWrites.track(sessionId, fields);
  if (row) remoteSessionStore.applySessionPatch(shardId, sessionId, ACTIVE_PATCH);
  try {
    const updated = await sessionMetaWriteQueue.enqueue(sessionId, fields, () => retryPatchWhileLatest(
      write.isLatest,
      (assertStillLatest) => invoke<RemoteSession>(
        rpcDeviceId,
        'local-db:sessions:patch-meta',
        [sessionId, ACTIVE_PATCH],
        { preSend: assertStillLatest },
      ),
    ).then(confirmed => {
      if (confirmed?.status === 'active') {
        void cacheConfirmedHomeSessionStatus(owner.accountId, shardId, sessionId, confirmed,
          () => isMobileAuthOwnerCurrent(owner));
      }
      return confirmed;
    }));
    if (updated && write.isLatest()) {
      const currentUpdatedAt = remoteSessionStore.getSessions()
        .find((item) => item.id === sessionId)?.updatedAt ?? null;
      const settled = pickWriteFields(updated, fields, currentUpdatedAt);
      remoteSessionStore.applySessionPatch(shardId, sessionId, settled);
      if (!row || sessionPendingWrites.consumeMaskedPush(sessionId, fields)) {
        remoteSessionStore.requestReseed(shardId);
      }
    }
  } catch (err) {
    if (row && write.isLatest() && isExplicitRemoteNotFoundError(err)) {
      remoteSessionStore.applySessionPatch(shardId, sessionId, { status: 'deleted' });
    } else if (row && write.isLatest()) {
      releasePending();
      const shardName = remoteSessionStore.getSessions()
        .find((item) => item.deviceLinkDeviceId === shardId)?.deviceLinkDeviceName
        ?? row.deviceLinkDeviceName
        ?? shardId;
      remoteSessionStore.upsertDeviceSession(shardId, shardName, row);
    }
    remoteSessionStore.requestReseed(shardId);
  } finally {
    releasePending();
  }
}
