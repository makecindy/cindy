import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import {
  remoteSessionStore,
  sessionMetaWriteGuard,
  sessionMetaWriteQueue,
  sessionPendingWrites,
} from './remoteSessionStore';
import { retryPatchWhileLatest } from './swipeRowRegistry';
import type { RemoteSession } from './types';
import { applyCompanionTaskPatch } from './useRemoteCompanionQuery';

const FIELDS = ['title'];
const confirmedTitles = new Map<string, { title: string; writes: number }>();

export async function renameTopic(
  invoke: DeviceLinkActionsValue['invoke'],
  deviceId: string,
  session: RemoteSession,
  title: string,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const key = JSON.stringify([owner.accountKey, owner.generation, deviceId, session.id]);
  const confirmed = confirmedTitles.get(key) ?? {
    title: remoteSessionStore.getDeviceSessions(deviceId).find((row) => row.id === session.id)?.title ?? session.title,
    writes: 0,
  };
  confirmed.writes += 1;
  confirmedTitles.set(key, confirmed);
  const write = sessionMetaWriteGuard.begin(session.id, FIELDS);
  const isCurrent = () => write.isLatest() && isMobileAuthOwnerCurrent(owner);
  const releasePending = sessionPendingWrites.track(session.id, FIELDS);
  remoteSessionStore.applySessionPatch(deviceId, session.id, { title });
  try {
    const updated = await sessionMetaWriteQueue.enqueue(session.id, FIELDS, () => retryPatchWhileLatest(
      isCurrent,
      (preSend) => invoke<RemoteSession>(deviceId, 'local-db:sessions:patch-meta', [session.id, { title }], { preSend }),
    ));
    if (!updated || !isMobileAuthOwnerCurrent(owner)) return;
    confirmed.title = updated.title || title;
    applyCompanionTaskPatch(deviceId, session.id, { title: confirmed.title });
    if (!write.isLatest()) return;
    remoteSessionStore.applySessionPatch(deviceId, session.id, { title: confirmed.title });
    if (sessionPendingWrites.consumeMaskedPush(session.id, FIELDS)) remoteSessionStore.requestReseed(deviceId);
  } catch (error) {
    if (!isCurrent()) return;
    remoteSessionStore.applySessionPatch(deviceId, session.id, { title: confirmed.title });
    remoteSessionStore.requestReseed(deviceId);
    throw error;
  } finally {
    releasePending();
    write.markSettled();
    confirmed.writes -= 1;
    if (confirmed.writes === 0) confirmedTitles.delete(key);
  }
}
