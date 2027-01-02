import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { subscribeRemoteBotChanges } from '@/device-link/DeviceLinkContext';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useStableCallback } from '@/hooks/useStableCallback';
import { remoteSessionStore, sessionMetaWriteGuard, sessionMetaWriteQueue } from './remoteSessionStore';
import { retryPatchWhileLatest } from './swipeRowRegistry';
import { showPendingTopicPin } from './topicPinState';
import type { RemoteSession } from './types';
import { applyCompanionTaskPatch, pushedTaskPatch, rereadCompanionTask } from './useRemoteCompanionQuery';

const FIELDS = ['pinnedAt'];

export async function setTopicPinned(
  invoke: DeviceLinkActionsValue['invoke'],
  deviceId: string,
  sessionId: string,
  pinned: boolean,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const pinnedAt = pinned ? new Date().toISOString() : null;
  const hidePending = showPendingTopicPin(deviceId, sessionId, pinnedAt);
  const write = sessionMetaWriteGuard.begin(sessionId, FIELDS);
  const isCurrent = () => write.isLatest() && isMobileAuthOwnerCurrent(owner);
  let pushed: string | null | undefined;
  const stopWatching = subscribeRemoteBotChanges((source, channel, payload) => {
    const change = source === deviceId ? pushedTaskPatch(channel, payload) : null;
    if (change?.taskId === sessionId && change.patch.pinnedAt !== undefined) pushed = change.patch.pinnedAt;
  });
  const reread = () => {
    void rereadCompanionTask(invoke, deviceId, sessionId).then((saved) => {
      if (saved !== undefined) remoteSessionStore.applySessionPatch(deviceId, sessionId, { pinnedAt: saved });
    }, () => undefined);
  };
  try {
    const updated = await sessionMetaWriteQueue.enqueue(sessionId, FIELDS, () => retryPatchWhileLatest(
      isCurrent,
      (preSend) => invoke<RemoteSession>(deviceId, 'local-db:sessions:patch-meta', [sessionId, { pinnedAt }], { preSend }),
    ));
    if (!isMobileAuthOwnerCurrent(owner)) return;
    if (!updated) {
      if (write.isLatest()) throw new Error('Topic was not updated');
      return;
    }
    const saved = updated.pinnedAt ?? null;
    if (pushed !== undefined && pushed !== saved) {
      reread();
      return;
    }
    applyCompanionTaskPatch(deviceId, sessionId, { pinnedAt: saved });
    remoteSessionStore.applySessionPatch(deviceId, sessionId, { pinnedAt: saved });
  } catch (error) {
    if (!isMobileAuthOwnerCurrent(owner)) return;
    reread();
    if (write.isLatest()) throw error;
  } finally {
    stopWatching();
    hidePending();
    write.markSettled();
  }
}

export function useTopicPinWriter(deviceId: string): (sessionId: string, pinned: boolean) => void {
  const { t } = useTranslation();
  const { invoke } = useDeviceLinkActions();
  return useStableCallback((sessionId: string, pinned: boolean) => {
    void setTopicPinned(invoke, deviceId, sessionId, pinned).catch((error: unknown) => {
      Alert.alert(t('devices.list.alert.actionFailed'), humanizeRemoteError(error));
    });
  });
}
