import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';
import { composerDocumentHasContent } from './composerDocument';
import type { ComposerDraftSource } from './composerDraftSource';
import {
  abandonIncomingShareBatch,
  consumeIncomingShareBatch,
  deleteIncomingSharedFiles,
  incomingShareText,
  selectIncomingShareUploadCandidates,
  useIncomingShareBatchForDestination,
  type IncomingShareBatch,
  type useIncomingShareRouteHandoff,
} from './incomingShare';
import { incomingShareFailureMessageKey } from './incomingShareFailure';
import type { useMobileLocalAttachments } from './useMobileLocalAttachments';
import type { NewSessionDeviceOption } from './newSession';
import { useTranslation } from 'react-i18next';

interface PendingShare {
  batch: IncomingShareBatch;
  handoff?: ReturnType<typeof useIncomingShareRouteHandoff>;
}

function releasePendingShare({ batch, handoff }: PendingShare) {
  if (handoff?.mounted) handoff.retain(batch);
  else abandonIncomingShareBatch(batch.id, batch.payloads, batch.destination);
}

export function useIncomingShareComposer(options: {
  destination: string | readonly string[];
  ready: boolean;
  shareRouteHandoff?: ReturnType<typeof useIncomingShareRouteHandoff>;
  sessionTarget?: {
    deviceId: string;
    sessionId: string;
    draftSource: ComposerDraftSource;
    hasAttachmentInput(): boolean;
    hasPendingAction(): boolean;
    resumeHomeMove?: () => void;
  };
  canonicalRedirect?: Readonly<{ current: string | null }>;
  deviceSelection?: { selectedId: string; select(option: NewSessionDeviceOption): void };
  attachmentsSupported?: boolean;
  appendText(text: string): void;
  attachmentCount: number;
  enqueueUploads: ReturnType<typeof useMobileLocalAttachments>['enqueueUploads'];
  getPendingUploadCount(): number;
  onError(message: string | null): void;
}) {
  const destinations = typeof options.destination === 'string' ? [options.destination] : options.destination;
  const destinationKey = JSON.stringify(destinations);
  const batch = useIncomingShareBatchForDestination(options.destination);
  const focused = useIsFocused();
  const auth = useAuth();
  const { t } = useTranslation();
  const translateRef = useRef(t); translateRef.current = t;
  const latest = useRef(options); latest.current = options;
  const pendingCount = options.getPendingUploadCount();
  const selectedDeviceId = options.deviceSelection?.selectedId;
  const selectDevice = options.deviceSelection?.select;
  const pendingBatch = useRef<PendingShare | null>(null);
  const batchRef = useRef(batch); batchRef.current = batch;
  const handoff = options.shareRouteHandoff;

  const targetDeviceId = options.sessionTarget?.deviceId;
  const targetSessionId = options.sessionTarget?.sessionId;
  const hasUnsentWork = useCallback(() => {
    const target = latest.current.sessionTarget;
    return !!target && (target.hasAttachmentInput()
      || target.hasPendingAction()
      || composerDocumentHasContent(target.draftSource.getSnapshot().document));
  }, []);
  const canMoveTextDraft = useCallback(() => {
    const target = latest.current.sessionTarget;
    return !!target && !batchRef.current && !pendingBatch.current && !target.hasAttachmentInput() && !target.hasPendingAction()
      && target.draftSource.getSnapshot().document.nodes.every(node => node.type === 'text' && !node.slashCommand);
  }, []);
  useLayoutEffect(() => {
    if (!handoff || !targetDeviceId || !targetSessionId) return;
    handoff.composer = { deviceId: targetDeviceId, sessionId: targetSessionId, hasUnsentWork, canMoveTextDraft };
    return () => { handoff.composer = null; };
  }, [handoff, targetDeviceId, targetSessionId, hasUnsentWork, canMoveTextDraft]);
  const resumeHomeMove = options.sessionTarget?.resumeHomeMove;
  const draftSource = options.sessionTarget?.draftSource;
  const resumeHomeMoveIfIdle = useCallback(() => {
    const { sessionTarget, shareRouteHandoff } = latest.current;
    if (sessionTarget?.resumeHomeMove && shareRouteHandoff?.composer?.hasUnsentWork === hasUnsentWork
      && !hasUnsentWork()) sessionTarget.resumeHomeMove();
  }, [hasUnsentWork]);
  const busy = !!resumeHomeMove && hasUnsentWork();
  useLayoutEffect(() => {
    if (!resumeHomeMove) return;
    if (!busy) return resumeHomeMoveIfIdle();
    return draftSource?.subscribe(resumeHomeMoveIfIdle);
  }, [busy, draftSource, resumeHomeMoveIfIdle, resumeHomeMove]);

  useEffect(() => {
    const previous = pendingBatch.current;
    const current = latest.current.destination;
    if (previous?.batch.destination && !(typeof current === 'string' ? [current] : current).includes(previous.batch.destination)) {
      pendingBatch.current = null;
      releasePendingShare(previous);
    }
    if (!focused) return;
    pendingBatch.current = batch ? { batch, handoff } : null;
    if (batch) handoff?.claim(batch);
  }, [batch, destinationKey, focused, handoff]);

  useEffect(() => () => {
    const previous = pendingBatch.current;
    pendingBatch.current = null;
    if (previous && previous.batch.destination !== latest.current.canonicalRedirect?.current) releasePendingShare(previous);
  }, []);

  useEffect(() => {
    const target = latest.current;
    const translate = translateRef.current;
    const targetDestinations = typeof target.destination === 'string' ? [target.destination] : target.destination;
    if (!focused || !target.ready || !batch || !batch.destination || !targetDestinations.includes(batch.destination)
      || !auth.isAuthenticated || getMobileAuthOwner().accountId !== auth.user?.id) return;
    if (batch.newSessionDevice && selectedDeviceId !== batch.newSessionDevice.deviceId) {
      selectDevice?.(batch.newSessionDevice);
      return;
    }
    const selection = selectIncomingShareUploadCandidates(batch.payloads);
    if (target.attachmentsSupported === false && selection.candidates.length > 0) {
      target.onError(translate('composer.upload.noFileRead'));
      return;
    }
    if (selection.candidates.length + target.attachmentCount + target.getPendingUploadCount() > MOBILE_MAX_ATTACHMENTS) {
      target.onError(translate('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      return;
    }
    let consumed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        consumed = consumeIncomingShareBatch(batch.id);
        break;
      } catch (error) {
        if (attempt === 1) {
          const message = translate(incomingShareFailureMessageKey(error));
          target.onError(message);
          Alert.alert(message, undefined, [
            { text: translate('session.common.cancel'), style: 'cancel' },
            {
              text: translate('session.leaveWhileUploading.discard'),
              style: 'destructive',
              onPress: () => {
                if (abandonIncomingShareBatch(batch.id, batch.payloads, batch.destination)) target.onError(null);
              },
            },
          ]);
          return;
        }
      }
    }
    if (!consumed) return;
    if (pendingBatch.current?.batch === batch) pendingBatch.current = null;
    const text = incomingShareText(batch.payloads);
    if (text) target.appendText(text);
    if (selection.candidates.length) target.enqueueUploads(selection.candidates.map((candidate, index) => ({
      ...candidate, incomingShareOrder: { batchId: batch.id, index }, cleanupLocalUris: deleteIncomingSharedFiles,
    })), { token: auth.getAccessToken() });
    if (selection.rejectedUris.length) void deleteIncomingSharedFiles(selection.rejectedUris).catch(() => undefined);
    target.onError(selection.rejectedUris.length ? translate('composer.upload.noFileRead') : null);
  }, [auth, batch, destinationKey, focused, options.ready, options.attachmentsSupported, options.attachmentCount, pendingCount, selectedDeviceId, selectDevice]);

  return resumeHomeMoveIfIdle;
}
