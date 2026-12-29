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

const FIELDS = ['title', 'titleSource'];
const confirmedTitles = new Map<string, {
  title: string;
  titleSource: RemoteSession['titleSource'];
  writes: number;
}>();

export async function renameTopic(
  invoke: DeviceLinkActionsValue['invoke'],
  deviceId: string,
  session: RemoteSession,
  title: string,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const key = JSON.stringify([owner.accountKey, owner.generation, deviceId, session.id]);
  const current = remoteSessionStore.getDeviceSessions(deviceId).find((row) => row.id === session.id);
  const confirmed = confirmedTitles.get(key) ?? {
    title: current?.title ?? session.title,
    titleSource: current ? current.titleSource : session.titleSource,
    writes: 0,
  };
  confirmed.writes += 1;
  confirmedTitles.set(key, confirmed);
  const write = sessionMetaWriteGuard.begin(session.id, FIELDS);
  const isCurrent = () => write.isLatest() && isMobileAuthOwnerCurrent(owner);
  const releasePending = sessionPendingWrites.track(session.id, FIELDS);
  remoteSessionStore.applySessionPatch(deviceId, session.id, { title, titleSource: 'user' });
  try {
    const updated = await sessionMetaWriteQueue.enqueue(session.id, FIELDS, () => retryPatchWhileLatest(
      isCurrent,
      (preSend) => invoke<RemoteSession>(deviceId, 'local-db:sessions:patch-meta', [session.id, { title }], { preSend }),
    ));
    if (!updated || !isMobileAuthOwnerCurrent(owner)) return;
    confirmed.title = updated.title || title;
    confirmed.titleSource = updated.titleSource ?? 'user';
    applyCompanionTaskTitle(deviceId, session.id, confirmed.title);
    if (!write.isLatest()) return;
    remoteSessionStore.applySessionPatch(deviceId, session.id, {
      title: confirmed.title,
      titleSource: confirmed.titleSource,
    });
    if (sessionPendingWrites.consumeMaskedPush(session.id, FIELDS)) remoteSessionStore.requestReseed(deviceId);
  } catch (error) {
    if (!isCurrent()) return;
    remoteSessionStore.applySessionPatch(deviceId, session.id, {
      title: confirmed.title,
      titleSource: confirmed.titleSource,
    });
    remoteSessionStore.requestReseed(deviceId);
    throw error;
  } finally {
    releasePending();
    write.markSettled();
    confirmed.writes -= 1;
    if (confirmed.writes === 0) confirmedTitles.delete(key);
  }
}
