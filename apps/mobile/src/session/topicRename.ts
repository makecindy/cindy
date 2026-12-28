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
import { applyCompanionTaskTitle } from './useRemoteCompanionQuery';

const FIELDS = ['title'];

export async function renameTopic(
  invoke: DeviceLinkActionsValue['invoke'],
  deviceId: string,
  session: RemoteSession,
  title: string,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const previous = remoteSessionStore.getSessions().find((row) => row.id === session.id)?.title ?? session.title;
  const write = sessionMetaWriteGuard.begin(session.id, FIELDS);
  const isCurrent = () => write.isLatest() && isMobileAuthOwnerCurrent(owner);
  const releasePending = sessionPendingWrites.track(session.id, FIELDS);
  remoteSessionStore.applySessionPatch(deviceId, session.id, { title });
  try {
    const updated = await sessionMetaWriteQueue.enqueue(session.id, FIELDS, () => retryPatchWhileLatest(
      isCurrent,
      (preSend) => invoke<RemoteSession>(deviceId, 'local-db:sessions:patch-meta', [session.id, { title }], { preSend }),
    ));
    if (!updated || !isCurrent()) return;
    const settled = updated.title || title;
    remoteSessionStore.applySessionPatch(deviceId, session.id, { title: settled });
    applyCompanionTaskTitle(deviceId, session.id, settled);
    if (sessionPendingWrites.consumeMaskedPush(session.id, FIELDS)) remoteSessionStore.requestReseed(deviceId);
  } catch (error) {
    if (!isCurrent()) return;
    remoteSessionStore.applySessionPatch(deviceId, session.id, { title: previous });
    remoteSessionStore.requestReseed(deviceId);
    throw error;
  } finally {
    releasePending();
  }
}
