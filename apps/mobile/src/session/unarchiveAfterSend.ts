import { isSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { isExplicitRemoteNotFoundError } from './newSessionWorktree';
import { isHostManagedSession } from './hostManagedSession';
import { cacheConfirmedHomeSessionStatus, getHomeDeviceDirectoryScopeKey } from './mobileHomeListCache';
import {
  remoteSessionStore,
  resolveSessionWriteDevices,
  sessionMetaWriteGuard,
  sessionPendingWrites,
} from './remoteSessionStore';
import type { RemoteSession } from './types';

export type SessionPatchInvoke = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  options?: { preSend?: () => void },
) => Promise<T>;

export async function unarchiveSessionAfterSend(
  sessionId: string,
  deviceId: string,
  invoke: SessionPatchInvoke,
  readSession?: () => Promise<Pick<RemoteSession, 'id' | 'status' | 'orcaRole' | 'source'> | null>,
): Promise<void> {
  if (isSharedTaskPeer(deviceId)) return;
  const owner = getMobileAuthOwner();
  const scopeKey = owner.accountKey ? getHomeDeviceDirectoryScopeKey(owner.accountKey) : owner.accountId;
  const ownerCurrent = () => isMobileAuthOwnerCurrent(owner);
  const row = remoteSessionStore.getSessions().find(item => item.id === sessionId);
  const snapshot = sessionMetaWriteGuard.captureSnapshot(sessionId, ['status']);
  const current = () => ownerCurrent() && snapshot.staleFields().length === 0
    && remoteSessionStore.getSessions().find(item => item.id === sessionId) === row
    && !sessionPendingWrites.pendingFields(sessionId).includes('status');
  if (!current()) return;
  if (!row) {
    if (!readSession) return;
    try {
      const fresh = await readSession();
      if (current() && fresh?.id === sessionId && fresh.status === 'active' && fresh.orcaRole !== 'worker' && !isHostManagedSession(fresh)) {
        void cacheConfirmedHomeSessionStatus(owner.accountId, deviceId, sessionId, fresh, ownerCurrent, scopeKey);
        remoteSessionStore.requestReseed(deviceId);
      }
    } catch {}
    return;
  }
  if (row.status !== 'archived' || row.orcaRole === 'worker' || isHostManagedSession(row)) return;
  if (row.deviceLinkDeviceId !== deviceId && row.canonicalDeviceId !== deviceId) return;
  const target = resolveSessionWriteDevices(sessionId, row, deviceId);
  if (!target || isSharedTaskPeer(target.rpcDeviceId)) return;
  const { shardId, rpcDeviceId } = target;
  try {
    const fresh = await invoke<RemoteSession | null>(rpcDeviceId, 'local-db:sessions:get', [sessionId]);
    if (!current()) return;
    if (!fresh || fresh.id !== sessionId || fresh.status !== 'active' || fresh.orcaRole === 'worker' || isHostManagedSession(fresh)) {
      remoteSessionStore.requestReseed(shardId);
      return;
    }
    void cacheConfirmedHomeSessionStatus(owner.accountId, shardId, sessionId, fresh, ownerCurrent, scopeKey);
    remoteSessionStore.applySessionPatch(shardId, sessionId, {
      status: fresh.status, archivedAt: fresh.archivedAt ?? null, updatedAt: fresh.updatedAt,
    });
  } catch (error) {
    if (!current()) return;
    if (isExplicitRemoteNotFoundError(error)) remoteSessionStore.applySessionPatch(shardId, sessionId, { status: 'deleted' });
    remoteSessionStore.requestReseed(shardId);
  }
}
