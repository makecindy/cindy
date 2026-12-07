import { useCallback, useMemo, useRef, type RefObject } from 'react';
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
    const owner = getMobileAuthOwner();
    // Until creation succeeds, this row also owns the recovery form for every later message.
    if (hasUncreatedHostSession(record)) {
      setError(t('session.outbox.creationRecoveryRequired'));
      return;
    }
    const showConfirm = (unconfirmed: boolean) => {
      const confirmRemove = () => {
        if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId) return;
        // Delivery replaces the record as it progresses, even while the alert is open.
        const latest = findDurableOutboxRecord(clientId);
        if (!latest || latest.historyConfirmation === 'requested') return;
        if (hasUncreatedHostSession(latest)) {
          setError(t('session.outbox.creationRecoveryRequired'));
          return;
        }
        // Local-only discard and cancellation have different consequences.
        const latestUnconfirmed = latest.historyConfirmation === 'unconfirmed';
        if (latestUnconfirmed !== unconfirmed) {
          showConfirm(latestUnconfirmed);
          return;
        }
        setQueueSelectedClientId(null);
        const remove = async () => {
          if (unconfirmed) {
            await mobileDurableOutbox.discardUnconfirmed(latest);
            endOutboxBackgroundSend(latest);
          } else if (isDurableOutboxUnsent(latest)) {
            endOutboxBackgroundSend(latest);
            await mobileDurableOutbox.update(latest, { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined });
          } else {
            endOutboxBackgroundSend(latest);
            await mobileDurableOutbox.update(latest, { cancelRequested: true, state: 'confirming' });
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
    };
    showConfirm(record.historyConfirmation === 'unconfirmed');
  }, [findDurableOutboxRecord, outboxSessionAliveRef, sessionId, setError, setQueueSelectedClientId, t]);
  return { findDurableOutboxRecord, retryOutboxItem, removeOutboxItem };
}

/**
 * Shared action object for message rows; look up queue entries when clicked.
 *
 * Every row receives this object, so its identity decides whether a visible row can skip
 * re-rendering. The page rebuilds the queue callbacks on most updates (a running turn changed
 * it about once a second), so the object only changes with what the bubbles display; calls
 * always reach the latest callbacks.
 */
export function usePendingSendActions(options: {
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
  const latest = useRef(options);
  latest.current = options;
  const { waitingComputerName, queueBusy, queueSelectedClientId } = options;
  const canReconnect = !!options.reconnectComputer;
  const canMutateUnsent = !!options.mutateUnsent;
  return useMemo<PendingSendBubbleActions>(() => {
    const queued = (clientId: string) => remoteSessionStore.getInputProjection(latest.current.sessionId).pendingQueue
      .find((entry) => entry.clientId === clientId);
    return {
      waitingComputerName,
      onReconnectComputer: canReconnect ? () => latest.current.reconnectComputer?.() : undefined,
      busy: queueBusy,
      selectedClientId: queueSelectedClientId,
      onSelect: (clientId) => latest.current.setQueueSelectedClientId(clientId),
      onRemove: (clientId: string) => {
        latest.current.setQueueSelectedClientId(null);
        latest.current.removeQueueItem(clientId);
      },
      onBeginEdit: (clientId: string) => {
        const target = queued(clientId);
        if (target) latest.current.beginQueueEdit(target);
      },
      onSteer: (clientId: string) => {
        const target = queued(clientId);
        if (!target) return;
        latest.current.setQueueSelectedClientId(null);
        latest.current.steerQueueItem(target);
      },
      onMove: (clientId, direction) => latest.current.moveQueueItem(clientId, direction),
      onRetryOutbox: (clientId) => latest.current.retryOutboxItem(clientId),
      onRemoveOutbox: (clientId) => latest.current.removeOutboxItem(clientId),
      onMutateUnsent: canMutateUnsent ? (mutation) => latest.current.mutateUnsent?.(mutation) : undefined,
    };
  }, [waitingComputerName, canReconnect, queueBusy, queueSelectedClientId, canMutateUnsent]);
}
