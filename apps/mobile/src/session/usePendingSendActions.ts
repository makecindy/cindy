import { useCallback, useMemo, type RefObject } from 'react';
import { Alert } from 'react-native';
import type { useRouter } from 'expo-router';
import type { TFunction } from 'i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { getCurrentMobileOutboxRecords, mobileDurableOutbox } from './mobileDurableOutbox';
import { endOutboxBackgroundSend } from './outboxBackgroundSend';
import { hasUncreatedHostSession, isDurableOutboxUnsent } from './durableOutbox';
import { remoteSessionStore } from './remoteSessionStore';
import type { PendingSendBubbleActions } from './PendingSendBubble';
import type { QueuedRemoteMessage } from './types';

/** Keep outbox callbacks stable without capturing records from an earlier task. */
export function usePendingOutboxActions({
  deviceId, deviceName, sessionId, router, outboxSessionAliveRef,
  setError, setQueueSelectedClientId, t,
}: {
  deviceId: string;
  deviceName: string;
  sessionId: string;
  router: Pick<ReturnType<typeof useRouter>, 'push'>;
  outboxSessionAliveRef: RefObject<string | null>;
  setError(error: string): void;
  setQueueSelectedClientId(clientId: string | null): void;
  t: TFunction;
}) {
  const findDurableOutboxRecord = useCallback((clientId: string) => getCurrentMobileOutboxRecords().find((r) =>
    r.deviceId === deviceId && r.item.sessionId === sessionId && r.item.clientId === clientId), [deviceId, sessionId]);
  const retryOutboxItem = useCallback((clientId: string) => {
    const record = findDurableOutboxRecord(clientId);
    if (!record || record.historyConfirmation === 'requested') return;
    if (record.historyConfirmation === 'unconfirmed') {
      void mobileDurableOutbox.update(record, { historyConfirmation: 'requested' }).catch((err) => {
        if (findDurableOutboxRecord(clientId) === record) setError(formatRemoteError(err));
      });
      return;
    }
    if (record.state !== 'failed') return;
    if (hasUncreatedHostSession(record)) {
      const owner = getMobileAuthOwner();
      void mobileDurableOutbox.update(record, { suspended: true }).then(() => {
        if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) {
          router.push({ pathname: '/sessions/new', params: { recoverySessionId: sessionId, deviceId, deviceName } });
        }
      }).catch((err) => setError(formatRemoteError(err)));
      return;
    }
    setQueueSelectedClientId(null);
    void mobileDurableOutbox.update(record, {
      state: 'queued',
      error: undefined,
      // A stored failure can predate the exact history check. The runner must
      // prove absence on the original task before retrying the original ID.
      ...(isDurableOutboxUnsent(record) ? {} : { retryAfterConfirmedMiss: true }),
    }).catch((err) => setError(formatRemoteError(err)));
  }, [deviceId, deviceName, findDurableOutboxRecord, outboxSessionAliveRef, router, sessionId, setError, setQueueSelectedClientId]);
  const removeOutboxItem = useCallback((clientId: string) => {
    const record = findDurableOutboxRecord(clientId);
    if (!record || record.historyConfirmation === 'requested') return;
    const unconfirmed = record.historyConfirmation === 'unconfirmed';
    const owner = getMobileAuthOwner();
    // Until creation succeeds, this row also owns the recovery form for every later message.
    if (hasUncreatedHostSession(record)) {
      setError(t('session.outbox.creationRecoveryRequired'));
      return;
    }
    // 删除发送失败的消息不可撤销:先确认(破坏性按钮),确认后才真正移除。
    const confirmRemove = () => {
      if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId
          || findDurableOutboxRecord(clientId) !== record) return;
      setQueueSelectedClientId(null);
      const remove = async () => {
        if (unconfirmed) {
          await mobileDurableOutbox.discardUnconfirmed(record);
          endOutboxBackgroundSend(record);
        } else if (isDurableOutboxUnsent(record)) {
          endOutboxBackgroundSend(record);
          await mobileDurableOutbox.update(record, { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined });
        } else {
          endOutboxBackgroundSend(record);
          await mobileDurableOutbox.update(record, { cancelRequested: true, state: 'confirming' });
        }
      };
      void remove().catch((err) => {
        if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) setError(formatRemoteError(err));
      });
    };
    Alert.alert(
      t('session.outbox.deleteConfirmTitle'),
      t(unconfirmed ? 'session.outbox.deleteUnconfirmedBody' : 'session.outbox.deleteConfirmBody'),
      [
        { text: t('session.common.cancel'), style: 'cancel' },
        { text: t('session.common.delete'), style: 'destructive', onPress: confirmRemove },
      ],
    );
  }, [findDurableOutboxRecord, outboxSessionAliveRef, sessionId, setError, setQueueSelectedClientId, t]);
  return { findDurableOutboxRecord, retryOutboxItem, removeOutboxItem };
}

/** Shared action object for message rows; look up queue entries when clicked. */
export function usePendingSendActions({
  waitingComputerName, reconnectComputer,
  beginQueueEdit, moveQueueItem, queueBusy, queueSelectedClientId,
  removeQueueItem, removeOutboxItem, retryOutboxItem, mutateUnsent, sessionId,
  setQueueSelectedClientId, steerQueueItem,
}: {
  waitingComputerName?: string;
  reconnectComputer?: () => void;
  beginQueueEdit(item: QueuedRemoteMessage): void;
  moveQueueItem: PendingSendBubbleActions['onMove'];
  queueBusy: boolean;
  queueSelectedClientId: string | null;
  removeQueueItem: PendingSendBubbleActions['onRemove'];
  removeOutboxItem: PendingSendBubbleActions['onRemoveOutbox'];
  retryOutboxItem: PendingSendBubbleActions['onRetryOutbox'];
  mutateUnsent?: PendingSendBubbleActions['onMutateUnsent'];
  sessionId: string;
  setQueueSelectedClientId: PendingSendBubbleActions['onSelect'];
  steerQueueItem(item: QueuedRemoteMessage): void;
}) {
  return useMemo<PendingSendBubbleActions>(
    () => ({
      waitingComputerName, onReconnectComputer: reconnectComputer,
      busy: queueBusy,
      selectedClientId: queueSelectedClientId,
      onSelect: setQueueSelectedClientId,
      onRemove: (clientId: string) => {
        setQueueSelectedClientId(null);
        removeQueueItem(clientId);
      },
      onBeginEdit: (clientId: string) => {
        const target = remoteSessionStore.getInputProjection(sessionId).pendingQueue
          .find((entry) => entry.clientId === clientId);
        if (target) beginQueueEdit(target);
      },
      onSteer: (clientId: string) => {
        const target = remoteSessionStore.getInputProjection(sessionId).pendingQueue
          .find((entry) => entry.clientId === clientId);
        if (!target) return;
        setQueueSelectedClientId(null);
        steerQueueItem(target);
      },
      onMove: moveQueueItem,
      onRetryOutbox: retryOutboxItem,
      onRemoveOutbox: removeOutboxItem,
      onMutateUnsent: mutateUnsent,
    }),
    [waitingComputerName, reconnectComputer, beginQueueEdit, setQueueSelectedClientId, moveQueueItem, queueBusy, queueSelectedClientId, removeQueueItem, removeOutboxItem, retryOutboxItem, mutateUnsent, sessionId, steerQueueItem],
  );
}
