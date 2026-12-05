import { useEffect, useRef } from 'react';
import { useIsFocused } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';
import {
  abandonIncomingShareBatch,
  consumeIncomingShareBatch,
  deleteIncomingSharedFiles,
  incomingShareText,
  selectIncomingShareUploadCandidates,
  useIncomingShareBatchForDestination,
  type IncomingShareBatch,
} from './incomingShare';
import type { useMobileLocalAttachments } from './useMobileLocalAttachments';
import type { NewSessionDeviceOption } from './newSession';
import { useTranslation } from 'react-i18next';

/** Shares enter the real composer: its existing upload, retry and send pipeline owns delivery. */
export function useIncomingShareComposer(options: {
  destination: string | readonly string[];
  ready: boolean;
  /** The stable resource destination being handed over to a replacement task. */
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
  const pendingBatch = useRef<IncomingShareBatch | null>(null);

  useEffect(() => {
    const previous = pendingBatch.current;
    const currentDestinations = typeof latest.current.destination === 'string'
      ? [latest.current.destination]
      : latest.current.destination;
    if (previous?.destination && !currentDestinations.includes(previous.destination)) {
      pendingBatch.current = null;
      abandonIncomingShareBatch(previous.id, previous.payloads);
    }
    // A background route can observe the same batch, but did not receive the handoff.
    if (focused) pendingBatch.current = batch;
  }, [batch, destinationKey, focused]);

  useEffect(() => () => {
    const abandoned = pendingBatch.current;
    pendingBatch.current = null;
    if (abandoned && abandoned.destination !== latest.current.canonicalRedirect?.current) {
      abandonIncomingShareBatch(abandoned.id, abandoned.payloads);
    }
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
      // Retain the complete batch until the user frees space. Never silently drop files.
      target.onError(translate('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      return;
    }
    let consumed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        consumed = consumeIncomingShareBatch(batch.id);
        break;
      } catch {
        if (attempt === 1) {
          // Keep the native snapshot recoverable. An asynchronous clear could
          // succeed after this editor stops accepting shares or is suspended.
          target.onError(translate('composer.upload.shareReceiveFailed'));
          return;
        }
      }
    }
    if (!consumed) return;
    if (pendingBatch.current === batch) pendingBatch.current = null;
    const text = incomingShareText(batch.payloads);
    if (text) target.appendText(text);
    if (selection.candidates.length) target.enqueueUploads(selection.candidates.map((candidate, index) => ({
      ...candidate, incomingShareOrder: { batchId: batch.id, index }, cleanupLocalUris: deleteIncomingSharedFiles,
    })), { token: auth.getAccessToken() });
    if (selection.rejectedUris.length) void deleteIncomingSharedFiles(selection.rejectedUris).catch(() => undefined);
    target.onError(selection.rejectedUris.length ? translate('composer.upload.noFileRead') : null);
  }, [auth, batch, destinationKey, focused, options.ready, options.attachmentsSupported, options.attachmentCount, pendingCount, selectedDeviceId, selectDevice]);
}
