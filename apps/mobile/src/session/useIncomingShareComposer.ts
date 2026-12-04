import { useEffect, useRef } from 'react';
import { useIsFocused } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';
import {
  consumeIncomingShareBatch,
  consumeIncomingShareBatchAsync,
  deleteIncomingSharedFiles,
  discardIncomingShareBatch,
  incomingShareText,
  selectIncomingShareUploadCandidates,
  useIncomingShareBatchForDestination,
  type IncomingShareBatch,
} from './incomingShare';
import type { useMobileLocalAttachments } from './useMobileLocalAttachments';
import { useTranslation } from 'react-i18next';

/** Shares enter the real composer: its existing upload, retry and send pipeline owns delivery. */
export function useIncomingShareComposer(options: {
  destination: string | readonly string[];
  ready: boolean;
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
  const authRef = useRef(auth); authRef.current = auth;
  const pendingCount = options.getPendingUploadCount();
  const pendingBatchIdRef = useRef<string | null>(null);
  const asyncConsumingIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  pendingBatchIdRef.current = batch?.id ?? null;

  // Leaving/unmounting the destination screen without consuming the assigned batch
  // discards it durably so an unready/offline target never replays on every launch.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const abandonedId = pendingBatchIdRef.current;
      if (abandonedId && asyncConsumingIdRef.current !== abandonedId) {
        discardIncomingShareBatch(abandonedId);
      }
    };
  }, []);

  useEffect(() => {
    const target = latest.current;
    const translate = translateRef.current;
    const targetDestinations = typeof target.destination === 'string' ? [target.destination] : target.destination;
    if (!focused || !target.ready || !batch || !batch.destination || !targetDestinations.includes(batch.destination)
      || !auth.isAuthenticated || getMobileAuthOwner().accountId !== auth.user?.id) return;
    if (asyncConsumingIdRef.current === batch.id) return;
    const selection = selectIncomingShareUploadCandidates(batch.payloads);
    if (selection.candidates.length + target.attachmentCount + target.getPendingUploadCount() > MOBILE_MAX_ATTACHMENTS) {
      // Retain the complete batch until the user frees space. Never silently drop files.
      target.onError(translate('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      return;
    }

    const deliver = (deliveredBatch: IncomingShareBatch) => {
      const currentTarget = latest.current;
      const currentTranslate = translateRef.current;
      const text = incomingShareText(deliveredBatch.payloads);
      if (text) currentTarget.appendText(text);
      if (selection.candidates.length) currentTarget.enqueueUploads(selection.candidates.map((candidate, index) => ({
        ...candidate, incomingShareOrder: { batchId: deliveredBatch.id, index }, cleanupLocalUris: deleteIncomingSharedFiles,
      })), { token: authRef.current.getAccessToken() });
      if (selection.rejectedUris.length) void deleteIncomingSharedFiles(selection.rejectedUris).catch(() => undefined);
      currentTarget.onError(selection.rejectedUris.length ? currentTranslate('composer.upload.noFileRead') : null);
    };

    try {
      if (!consumeIncomingShareBatch(batch.id)) return;
      deliver(batch);
      return;
    } catch {
      if (!batch.acknowledgeAsync) {
        target.onError(translate('composer.upload.shareReceiveFailed'));
        return;
      }
    }

    // Retry lock-contended native clear off the JS thread before surfacing an error.
    // Track mount lifetime (not effect cleanup), because consuming removes `batch` and re-runs this effect.
    asyncConsumingIdRef.current = batch.id;
    void consumeIncomingShareBatchAsync(batch.id)
      .then((consumed) => {
        if (asyncConsumingIdRef.current === batch.id) asyncConsumingIdRef.current = null;
        if (!consumed) return;
        if (!mountedRef.current) {
          // Screen unmounted while waiting on the lock: clean up files so nothing leaks.
          void deleteIncomingSharedFiles(
            selection.candidates.map((candidate) => candidate.uri).concat(selection.rejectedUris),
          ).catch(() => undefined);
          return;
        }
        deliver(batch);
      })
      .catch(() => {
        if (asyncConsumingIdRef.current === batch.id) asyncConsumingIdRef.current = null;
        if (mountedRef.current) latest.current.onError(translateRef.current('composer.upload.shareReceiveFailed'));
      });
  }, [auth, batch, destinationKey, focused, options.ready, options.attachmentCount, pendingCount]);
}
