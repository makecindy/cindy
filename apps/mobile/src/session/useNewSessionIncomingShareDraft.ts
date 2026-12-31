import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import type { IncomingShareBatch } from './incomingShare';
import type { NewSessionDeviceOption, NewSessionDraft } from './newSession';
import {
  appendNewSessionSharedText,
  isNewSessionIncomingSharePending,
  isNewSessionIncomingShareReady,
  type NewSessionDraftEditTarget,
  type NewSessionSelection,
} from './newSessionForm';
import type { RemoteSerializedAttachment } from './types';
import { incomingShareSlotOrder } from './mobileLocalAttachmentUpload';
import { useIncomingShareComposer } from './useIncomingShareComposer';
import type { useMobileLocalAttachments } from './useMobileLocalAttachments';
import {
  useSyncedComposerDraft,
  type UseSyncedComposerDraftResult,
} from './useSyncedComposerDraft';

export interface UseNewSessionIncomingShareDraftOptions {
  localDeviceId?: string;
  selectedDeviceId: string;
  invoke: RemoteInvoke;
  connected: boolean;
  connecting?: boolean;
  paused: boolean;
  focused: boolean;
  preferencesLoaded: boolean;
  creating: boolean;
  creatingRef: RefObject<boolean>;
  incomingShareBatch: IncomingShareBatch | null;
  deviceSettled: boolean;
  selectDevice: (option: NewSessionDeviceOption) => void;
  firstMessageRef: RefObject<string>;
  firstMessageSelectionRef: RefObject<NewSessionSelection>;
  setFirstMessage: (text: string) => void;
  setFirstMessageAndSelection: (text: string, selection: NewSessionSelection) => void;
  attachmentsRef: RefObject<RemoteSerializedAttachment[]>;
  attachmentCount: number;
  setAttachments: Dispatch<SetStateAction<RemoteSerializedAttachment[]>>;
  setAttachmentPreviews: (previews: Record<string, string>) => void;
  setMediaAssetAttachments: (attachments: Record<string, string>) => void;
  editRecoveredDraft: NewSessionDraftEditTarget['editRecoveredDraft'];
  voiceDictionaryLearningTrackerRef: NewSessionDraftEditTarget['voiceDictionaryLearningTrackerRef'];
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
  enqueueUploads: ReturnType<typeof useMobileLocalAttachments>['enqueueUploads'];
  getUploadedSource?: ReturnType<typeof useMobileLocalAttachments>['getUploadedSource'];
  releaseUploadedSources?: ReturnType<typeof useMobileLocalAttachments>['releaseUploadedSources'];
  getPendingUploadCount: () => number;
  onAttachmentError: (message: string | null) => void;
}

export interface UseNewSessionIncomingShareDraftResult {
  syncedComposerDraft: UseSyncedComposerDraftResult;
  incomingSharePending: boolean;
}

export function useNewSessionIncomingShareDraft(
  options: UseNewSessionIncomingShareDraftOptions,
): UseNewSessionIncomingShareDraftResult {
  const {
    localDeviceId,
    selectedDeviceId,
    invoke,
    connected,
    connecting,
    paused,
    focused,
    preferencesLoaded,
    creating,
    creatingRef,
    incomingShareBatch,
    deviceSettled,
    selectDevice,
    firstMessageRef,
    firstMessageSelectionRef,
    setFirstMessage,
    setFirstMessageAndSelection,
    attachmentsRef,
    attachmentCount,
    setAttachments,
    setAttachmentPreviews,
    setMediaAssetAttachments,
    editRecoveredDraft,
    voiceDictionaryLearningTrackerRef,
    setDraft,
    enqueueUploads,
    getUploadedSource,
    releaseUploadedSources,
    getPendingUploadCount,
    onAttachmentError,
  } = options;

  const clearCallbacksRef = useRef({
    setFirstMessageAndSelection,
    setAttachments,
    setAttachmentPreviews,
    setMediaAssetAttachments,
  });
  clearCallbacksRef.current = {
    setFirstMessageAndSelection,
    setAttachments,
    setAttachmentPreviews,
    setMediaAssetAttachments,
  };

  const prevSyncedDeviceIdRef = useRef<string>('');
  useEffect(() => {
    const prev = prevSyncedDeviceIdRef.current;
    prevSyncedDeviceIdRef.current = selectedDeviceId;
    if (!prev || !selectedDeviceId || prev === selectedDeviceId || paused) {
      return;
    }
    firstMessageRef.current = '';
    firstMessageSelectionRef.current = { start: 0, end: 0 };
    clearCallbacksRef.current.setFirstMessageAndSelection('', { start: 0, end: 0 });
    attachmentsRef.current = [];
    clearCallbacksRef.current.setAttachments([]);
    clearCallbacksRef.current.setAttachmentPreviews({});
    clearCallbacksRef.current.setMediaAssetAttachments({});
  }, [attachmentsRef, firstMessageRef, firstMessageSelectionRef, selectedDeviceId, paused]);

  const syncedComposerDraft = useSyncedComposerDraft({
    localDeviceId,
    deviceId: selectedDeviceId || undefined,
    sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
    invoke,
    connected,
    connecting,
    paused,
    getCurrentText: () => firstMessageRef.current,
    getCurrentAttachments: () => attachmentsRef.current,
    onApplyRemoteText: (text) => {
      firstMessageRef.current = text;
      setFirstMessage(text);
    },
    onApplyRemoteAttachments: (nextAttachments) => {
      const ordered = getUploadedSource ? incomingShareSlotOrder(nextAttachments.map((item) => getUploadedSource(item.id)?.incomingShareOrder)).map((index) => nextAttachments[index]!) : nextAttachments;
      attachmentsRef.current = ordered;
      setAttachments(ordered);
    },
    onRemoteCleared: () => {
      releaseUploadedSources?.(attachmentsRef.current.map((item) => item.id));
      firstMessageRef.current = '';
      firstMessageSelectionRef.current = { start: 0, end: 0 };
      setFirstMessageAndSelection('', { start: 0, end: 0 });
      attachmentsRef.current = [];
      setAttachments([]);
      setAttachmentPreviews({});
      setMediaAssetAttachments({});
    },
    onAttachmentMaterialized: (attachmentId, materialized) => {
      attachmentsRef.current = attachmentsRef.current.map((item) =>
        item.id === attachmentId
          ? { ...item, path: materialized.path, ...(materialized.url ? { url: materialized.url } : {}) }
          : item,
      );
      setAttachments((current) =>
        current.map((item) =>
          item.id === attachmentId
            ? { ...item, path: materialized.path, ...(materialized.url ? { url: materialized.url } : {}) }
            : item,
        ),
      );
    },
  });
  const syncedComposerDraftRef = useRef<UseSyncedComposerDraftResult>(syncedComposerDraft);
  syncedComposerDraftRef.current = syncedComposerDraft;

  const [rejectedIncomingShareBatch, setRejectedIncomingShareBatch] =
    useState<IncomingShareBatch | null>(null);
  const incomingShareBatchRef = useRef<IncomingShareBatch | null>(incomingShareBatch);
  incomingShareBatchRef.current = incomingShareBatch;

  useEffect(() => {
    if (rejectedIncomingShareBatch !== null && incomingShareBatch !== rejectedIncomingShareBatch) {
      setRejectedIncomingShareBatch(null);
    }
  }, [incomingShareBatch, rejectedIncomingShareBatch]);

  const incomingSharePending = isNewSessionIncomingSharePending({
    batch: incomingShareBatch,
    rejectedBatch: rejectedIncomingShareBatch,
  });

  useIncomingShareComposer({
    destination: 'new',
    ready: isNewSessionIncomingShareReady({
      focused,
      preferencesLoaded,
      creating,
      selectedDeviceId,
      targetDeviceId: incomingShareBatch?.newSessionDevice?.deviceId,
      deviceSettled,
      draftSyncPaused: paused,
      draftHydrated: syncedComposerDraft.hydrated,
    }),
    deviceSelection: { selectedId: selectedDeviceId, select: selectDevice },
    appendText: (text) =>
      appendNewSessionSharedText(
        {
          firstMessageRef,
          creatingRef,
          editRecoveredDraft,
          voiceDictionaryLearningTrackerRef,
          setFirstMessage,
          syncFirstMessage: (value) =>
            syncedComposerDraftRef.current.syncText(value, { immediate: true }),
          setDraft,
        },
        text,
      ),
    attachmentCount,
    enqueueUploads,
    getPendingUploadCount,
    onError: (message) => {
      onAttachmentError(message);
      setRejectedIncomingShareBatch(message ? incomingShareBatchRef.current : null);
    },
  });

  return {
    syncedComposerDraft,
    incomingSharePending,
  };
}
