import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { Alert } from 'react-native';
import type { useRouter } from 'expo-router';
import type { TFunction } from 'i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { stripChatQuoteMarkerLines } from '@cindy/maker-shared/chat-quotes';
import { confirmCancelUpload } from './confirmCancelUpload';
import { editedMaintenanceDraft } from './maintenanceOutboxDraft';
import { formatRemoteError, humanizeRemoteError } from '@/device-link/remoteStatus';
import { getCurrentMobileOutboxRecords, holdDurableOutboxCreation, isDurableOutboxCreationHeld, mobileDurableOutbox } from './mobileDurableOutbox';
import { endOutboxBackgroundSend } from './outboxBackgroundSend';
import { retryCreationPatch } from './cancelledCreationDraft';
import { type DurableOutboxRecord, canDiscardUncreatedSession, hasUncreatedHostSession, isDurableCreationDraft, isDurableOutboxUnsent, isReturningOutboxCreationToEdit } from './durableOutbox';
import { remoteSessionStore } from './remoteSessionStore';
import type { PendingSendBubbleActions } from './PendingSendBubble';
import type { QueuedRemoteMessage } from './types';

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
  const activeDevice = useRef(deviceId);
  activeDevice.current = deviceId;
  const findDurableOutboxRecord = useCallback((clientId: string) => getCurrentMobileOutboxRecords().find((r) =>
    r.deviceId === deviceId && r.item.sessionId === sessionId && r.item.clientId === clientId), [deviceId, sessionId]);
  const retryOutboxItem = useCallback((clientId: string) => {
    const record = findDurableOutboxRecord(clientId);
    if (!record || record.historyConfirmation === 'requested' || (record.creation && isDurableOutboxCreationHeld(sessionId))) return;
    if (record.historyConfirmation === 'unconfirmed') {
      void mobileDurableOutbox.update(record, { historyConfirmation: 'requested' }).catch((err) => {
        if (findDurableOutboxRecord(clientId) === record) setError(formatRemoteError(err));
      });
      return;
    }
    if (record.state !== 'failed') return;
    if (isReturningOutboxCreationToEdit(record)) return;
    if (hasUncreatedHostSession(record)) {
      setQueueSelectedClientId(null);
      if (record.cancelRequested) {
        void mobileDurableOutbox.update(record, { state: 'confirming', error: undefined })
          .catch((err) => setError(formatRemoteError(err)));
        return;
      }
      const patch = retryCreationPatch(record);
      if (patch) void mobileDurableOutbox.update(record, patch).catch((err) => setError(formatRemoteError(err)));
      return;
    }
    setQueueSelectedClientId(null);
    void mobileDurableOutbox.update(record, {
      state: 'queued',
      error: undefined,
      ...(isDurableOutboxUnsent(record) ? {} : { retryAfterConfirmedMiss: true }),
    }).catch((err) => setError(formatRemoteError(err)));
  }, [findDurableOutboxRecord, sessionId, setError, setQueueSelectedClientId]);
  const removeOutboxItem = useCallback((clientId: string, confirmation?: 'confirmed-session') => {
    const record = findDurableOutboxRecord(clientId);
    if (!record || record.historyConfirmation === 'requested' || isDurableCreationDraft(record)) return;
    const owner = getMobileAuthOwner();
    const isCurrentScreen = () => isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId
      && activeDevice.current === deviceId;
    const showConfirm = (candidate: typeof record) => {
      const unconfirmed = candidate.historyConfirmation === 'unconfirmed';
      const uncreatedSession = hasUncreatedHostSession(candidate);
      if (confirmation && !uncreatedSession) return;
      if (uncreatedSession && !canDiscardUncreatedSession(candidate) && candidate.state !== 'failed') return;
      const confirmRemove = () => {
        if (!isCurrentScreen()) return;
        const latest = findDurableOutboxRecord(clientId);
        if (!latest || latest.localSeq !== candidate.localSeq || latest.createdAt !== candidate.createdAt
          || latest.historyConfirmation === 'requested' || isDurableCreationDraft(latest)) return;
        const latestUncreated = hasUncreatedHostSession(latest);
        const latestUnconfirmed = latest.historyConfirmation === 'unconfirmed';
        if (latestUncreated !== uncreatedSession || latestUnconfirmed !== unconfirmed) {
          if (!confirmation) showConfirm(latest);
          return;
        }
        const canDiscardLocally = latestUncreated && canDiscardUncreatedSession(latest);
        if (latestUncreated && (isDurableOutboxCreationHeld(sessionId) || (!canDiscardLocally && latest.state !== 'failed'))) return;
        setQueueSelectedClientId(null);
        const readAfterConflict = (error: unknown, previous: DurableOutboxRecord) => {
          if (!(error instanceof Error) || error.message !== 'OUTBOX_STALE_WRITE' || !isCurrentScreen()) throw error;
          const current = findDurableOutboxRecord(previous.item.clientId);
          if (!current || current.historyConfirmed || current.cancelRequested) return;
          if (current === previous || current.accountId !== previous.accountId
            || current.localSeq !== previous.localSeq || current.createdAt !== previous.createdAt
            || hasUncreatedHostSession(current) !== hasUncreatedHostSession(previous)
            || isDurableCreationDraft(current)) throw error;
          return current;
        };
        const cancelCreationRecord = async (entry: DurableOutboxRecord, write: (current: DurableOutboxRecord) => Promise<unknown>) => {
          let current = entry;
          for (;;) {
            try {
              await write(current);
              return true;
            } catch (error) {
              const next = readAfterConflict(error, current);
              if (!next) return false;
              if (next.historyConfirmation !== entry.historyConfirmation) throw error;
              if (entry === latest) {
                if (canDiscardUncreatedSession(next) !== canDiscardLocally) throw error;
                if (!canDiscardLocally && (next.state !== 'failed' || isDurableOutboxCreationHeld(sessionId))) throw error;
              } else if (!isDurableOutboxUnsent(next)) throw error;
              current = next;
            }
          }
        };
        const remove = async () => {
          if (latestUncreated) {
            if (!canDiscardLocally) {
              endOutboxBackgroundSend(latest);
              await cancelCreationRecord(latest, current => mobileDurableOutbox.update(current, {
                state: 'confirming',
                suspended: false,
                cancelRequested: true,
                error: undefined,
                creation: {
                  ...current.creation!,
                  needsHostCreation: undefined,
                  failureKind: undefined,
                  editReady: undefined,
                },
              }));
              return;
            }
            const followUps = getCurrentMobileOutboxRecords().filter(
              (entry) => entry !== latest && entry.deviceId === deviceId && entry.item.sessionId === sessionId && !entry.cleanupOutcome,
            );
            for (const entry of [latest, ...followUps]) {
              endOutboxBackgroundSend(entry);
              const cancelled = await cancelCreationRecord(entry, current => mobileDurableOutbox.update(current, {
                state: 'host-owned',
                suspended: true,
                cleanupOutcome: 'cancelled',
                cancelRequested: true,
                error: undefined,
                ...(current.creation
                  ? { creation: { ...current.creation, needsHostCreation: undefined, cancelled: true } }
                  : {}),
              }));
              if (!cancelled && entry === latest) return;
            }
            if (!isMobileAuthOwnerCurrent(owner)) return;
            remoteSessionStore.applySessionPatch(deviceId, sessionId, { status: 'deleted' });
            remoteSessionStore.setInputProjectionOptimistically(sessionId, null);
            remoteSessionStore.clearPendingTitlePreview(sessionId);
            if (isCurrentScreen()) onDeletedUncreatedSession?.();
          } else if (unconfirmed) {
            await mobileDurableOutbox.discardUnconfirmed(latest);
            endOutboxBackgroundSend(latest);
          } else {
            endOutboxBackgroundSend(latest);
            const localCancellation = { state: 'host-owned', cleanupOutcome: 'cancelled', cancelRequested: true, error: undefined } as const;
            const cancellation = { cancelRequested: true, state: 'confirming', suspended: false, error: undefined } as const;
            try {
              if (isDurableOutboxUnsent(latest)) await mobileDurableOutbox.update(latest, localCancellation);
              else await mobileDurableOutbox.update(latest, cancellation);
            } catch (initialError) {
              let error = initialError;
              let previous = latest;
              for (;;) {
                const current = readAfterConflict(error, previous);
                if (!current) return;
                if (current.historyConfirmation) {
                  if (current.historyConfirmation === 'unconfirmed') showConfirm(current);
                  return;
                }
                try {
                  if (isDurableOutboxUnsent(current)) await mobileDurableOutbox.update(current, localCancellation);
                  else await mobileDurableOutbox.update(current, cancellation);
                  return;
                } catch (retryError) {
                  previous = current;
                  error = retryError;
                }
              }
            }
          }
        };
        const releaseCreation = canDiscardLocally ? holdDurableOutboxCreation(sessionId) : undefined;
        void remove().finally(releaseCreation).catch((err) => {
          if (isCurrentScreen()) setError(formatRemoteError(err));
        });
      };
      if (confirmation) {
        confirmRemove();
        return;
      }
      if (!uncreatedSession && !unconfirmed && isDurableOutboxUnsent(candidate) && candidate.item.attachmentSlots.length) {
        const caption = candidate.item.quotesEncoded ? stripChatQuoteMarkerLines(candidate.item.text) : candidate.item.text;
        if (caption.trim()) {
          confirmCancelUpload(t, caption, isCurrentScreen, confirmRemove);
          return;
        }
      }
      Alert.alert(
        t(uncreatedSession ? 'session.menu.deleteConfirmTitle' : 'session.outbox.deleteConfirmTitle'),
        t(uncreatedSession ? 'session.menu.deleteConfirmBody'
          : unconfirmed ? 'session.outbox.deleteUnconfirmedBody' : 'session.outbox.deleteConfirmBody'),
        [
          { text: t('session.common.cancel'), style: 'cancel' },
          { text: t('session.common.delete'), style: 'destructive', onPress: confirmRemove },
        ],
      );
    };
    showConfirm(record);
  }, [deviceId, findDurableOutboxRecord, onDeletedUncreatedSession, outboxSessionAliveRef, sessionId, setError, setQueueSelectedClientId, t]);
  const deleteConfirmedSession = (creationClientId: string | undefined, deleteOrdinarySession: () => void) => {
    const creation = creationClientId ?? getCurrentMobileOutboxRecords().find((r) => r.deviceId === deviceId
      && r.item.sessionId === sessionId && hasUncreatedHostSession(r) && !isDurableCreationDraft(r)
      && (r.state === 'failed' || r.cancelRequested))?.item.clientId;
    if (creation !== undefined) removeOutboxItem(creation, 'confirmed-session');
    else deleteOrdinarySession();
  };
  return { findDurableOutboxRecord, retryOutboxItem, removeOutboxItem, deleteConfirmedSession };
}

export function usePendingSendActions(options: {
  deviceId?: string;
  waitingComputerName?: string;
  reconnectComputer?: () => void;
  beginQueueEdit(item: QueuedRemoteMessage): void;
  moveQueueItem: PendingSendBubbleActions['onMove'];
  setQueueHold?: PendingSendBubbleActions['onSetHold'];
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
  const canSetHold = !!options.setQueueHold;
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
      onSetHold: canSetHold ? (clientId, held) => {
        latest.current.setQueueSelectedClientId(null);
        latest.current.setQueueHold?.(clientId, held);
      } : undefined,
      async onSaveMaintenanceDraft(record, text) {
        if (record.deviceId !== latest.current.deviceId || record.item.sessionId !== latest.current.sessionId
          || !getCurrentMobileOutboxRecords().includes(record)) return false;
        try {
          await mobileDurableOutbox.update(record, editedMaintenanceDraft(record, text, remoteSessionStore.getSessionDeviceId));
          return true;
        } catch (error) {
          if (getCurrentMobileOutboxRecords().includes(record)) Alert.alert(humanizeRemoteError(error));
          return false;
        }
      },
      onRetryOutbox: (clientId) => latest.current.retryOutboxItem(clientId),
      onRemoveOutbox: (clientId) => latest.current.removeOutboxItem(clientId),
      onMutateUnsent: canMutateUnsent ? (mutation) => latest.current.mutateUnsent?.(mutation) : undefined,
    };
  }, [waitingComputerName, canReconnect, queueBusy, queueSelectedClientId, canMutateUnsent, canSetHold]);
}
