import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { Alert } from 'react-native';
import type { useRouter } from 'expo-router';
import type { TFunction } from 'i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { getCurrentMobileOutboxRecords, mobileDurableOutbox } from './mobileDurableOutbox';
import { endOutboxBackgroundSend } from './outboxBackgroundSend';
import { canDiscardUncreatedSession, hasUncreatedHostSession, isDurableOutboxUnsent } from './durableOutbox';
import { remoteSessionStore } from './remoteSessionStore';
import type { PendingSendBubbleActions } from './PendingSendBubble';
import type { QueuedRemoteMessage } from './types';

/** Keep outbox callbacks stable without capturing records from an earlier task. */
export function usePendingOutboxActions({
  deviceId, deviceName: _deviceName, sessionId, router: _router, outboxSessionAliveRef,
  setError, setQueueSelectedClientId, t, onDeletedUncreatedSession,
}: {
  deviceId: string;
  deviceName: string;
  sessionId: string;
  router: Pick<ReturnType<typeof useRouter>, 'push'>;
  outboxSessionAliveRef: RefObject<string | null>;
  setError(error: string): void;
  setQueueSelectedClientId(clientId: string | null): void;
  t: TFunction;
  onDeletedUncreatedSession?(): void;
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
      setQueueSelectedClientId(null);
      void mobileDurableOutbox.update(record, {
        state: 'queued',
        suspended: false,
        error: undefined,
        creation: {
          ...record.creation!,
          needsHostCreation: true,
          failureKind: undefined,
          editReady: undefined,
        },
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
  }, [findDurableOutboxRecord, setError, setQueueSelectedClientId]);
  const removeOutboxItem = useCallback((clientId: string) => {
    const record = findDurableOutboxRecord(clientId);
    if (!record || record.historyConfirmation === 'requested') return;
    const unconfirmed = record.historyConfirmation === 'unconfirmed';
    const uncreatedSession = hasUncreatedHostSession(record);
    const canDiscardLocally = uncreatedSession && canDiscardUncreatedSession(record);
    // In-flight creation cannot be cancelled mid-RPC; failed creations whose host
    // or worktree creation may have started are reconciled remotely by the runner.
    if (uncreatedSession && !canDiscardLocally && record.state !== 'failed') return;
    const owner = getMobileAuthOwner();
    // 删除发送失败的消息不可撤销:先确认(破坏性按钮),确认后才真正移除。
    const confirmRemove = () => {
      if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId
          || findDurableOutboxRecord(clientId) !== record) return;
      setQueueSelectedClientId(null);
      const remove = async () => {
        if (uncreatedSession) {
          const sameSessionRecords = getCurrentMobileOutboxRecords().filter(
            (entry) => entry.deviceId === deviceId && entry.item.sessionId === sessionId && !entry.cleanupOutcome,
          );
          if (canDiscardLocally) {
            for (const entry of [record, ...sameSessionRecords.filter((entry) => entry !== record)]) {
              endOutboxBackgroundSend(entry);
              await mobileDurableOutbox.update(entry, {
                state: 'host-owned',
                suspended: true,
                cleanupOutcome: 'cancelled',
                cancelRequested: true,
                error: undefined,
                ...(entry.creation
                  ? { creation: { ...entry.creation, needsHostCreation: undefined, cancelled: true } }
                  : {}),
              });
            }
          } else {
            endOutboxBackgroundSend(record);
            // Update the creation record first to fence off host creation before
            // cancelling follow-ups; keep creation.cancelled unset so canRun()
            // reconciles any created host session or precreated worktree.
            await mobileDurableOutbox.update(record, {
              state: 'confirming',
              suspended: false,
              cancelRequested: true,
              error: undefined,
              creation: {
                ...record.creation!,
                needsHostCreation: undefined,
                failureKind: undefined,
                editReady: undefined,
              },
            });
            for (const entry of sameSessionRecords.filter((entry) => entry !== record)) {
              endOutboxBackgroundSend(entry);
              await mobileDurableOutbox.update(entry, {
                state: 'host-owned',
                suspended: true,
                cleanupOutcome: 'cancelled',
                cancelRequested: true,
                error: undefined,
              });
            }
          }
          remoteSessionStore.applySessionPatch(deviceId, sessionId, { status: 'deleted' });
          remoteSessionStore.setInputProjectionOptimistically(sessionId, null);
          remoteSessionStore.clearPendingTitlePreview(sessionId);
          onDeletedUncreatedSession?.();
        } else if (unconfirmed) {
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
      t(uncreatedSession ? 'session.menu.deleteConfirmTitle' : 'session.outbox.deleteConfirmTitle'),
      t(
        uncreatedSession
          ? 'session.menu.deleteConfirmBody'
          : unconfirmed
            ? 'session.outbox.deleteUnconfirmedBody'
            : 'session.outbox.deleteConfirmBody',
      ),
      [
        { text: t('session.common.cancel'), style: 'cancel' },
        { text: t('session.common.delete'), style: 'destructive', onPress: confirmRemove },
      ],
    );
  }, [deviceId, findDurableOutboxRecord, onDeletedUncreatedSession, outboxSessionAliveRef, sessionId, setError, setQueueSelectedClientId, t]);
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
