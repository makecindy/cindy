import { isSharedTaskPeer } from '@cindy/device-link';
import { isExplicitRemoteNotFoundError } from './newSessionWorktree';
import { isHostManagedSession } from './hostManagedSession';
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
  const run = (inFlightByTask.get(sessionId) ?? Promise.resolve())
    .then(() => unarchiveOnce(sessionId, deviceId, invoke, readSession));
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
  readSession?: () => Promise<Pick<RemoteSession, 'status' | 'orcaRole' | 'source'> | null>,
): Promise<void> {
  const cached = remoteSessionStore.getSessions().find((item) => item.id === sessionId);
  let known: Pick<RemoteSession, 'status' | 'orcaRole' | 'source'> | null | undefined = cached;
  if (!known) {
    try { known = await readSession?.(); } catch { return; }
  }
  if (known?.status !== 'archived' || known.orcaRole === 'worker') return;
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
    ));
    if (updated && write.isLatest()) {
      const currentUpdatedAt = remoteSessionStore.getSessions()
        .find((item) => item.id === sessionId)?.updatedAt ?? null;
      remoteSessionStore.applySessionPatch(shardId, sessionId, pickWriteFields(updated, fields, currentUpdatedAt));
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
