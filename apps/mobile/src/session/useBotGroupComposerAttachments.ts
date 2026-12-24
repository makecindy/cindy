import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as FileSystem from 'expo-file-system/legacy';
import { useAuth } from '@/auth/AuthContext';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';
import { contextSheetMediaUploadCandidates } from './contextSheetMediaUpload';
import type { MobileMessageGalleryImage } from './messageGallery';
import { buildMediaPayload } from './messagePayload';
import { discardMobileUploadedAttachment } from './mobileAttachmentUpload';
import { isComposerPastedImageUri } from './pastedImageAttachment';
import { isComposerDroppedImageUri, type DroppedImageBatchEvent } from './droppedImageAttachment';
import type { RemoteSerializedAttachment } from './types';
import type { ContextSheetMediaAsset } from './useContextSheetMediaAssets';
import { useMobileLocalAttachments, type UseMobileLocalAttachmentsOptions } from './useMobileLocalAttachments';

export function useBotGroupComposerAttachments({ deviceId, upload, onPicked }: {
  deviceId: string;
  upload?: UseMobileLocalAttachmentsOptions['upload'];
  onPicked(): void;
}) {
  const { t } = useTranslation();
  const auth = useAuth();
  const getAccessTokenRef = useRef(auth.getAccessToken);
  getAccessTokenRef.current = auth.getAccessToken;
  const onPickedRef = useRef(onPicked);
  onPickedRef.current = onPicked;
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [mediaAssetAttachments, setMediaAssetAttachments] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const mediaTapAcceptedRef = useRef(false);
  const sendingIdsRef = useRef(new Set<string>());

  const local = useMobileLocalAttachments({
    deviceId,
    upload,
    getAccessToken: () => getAccessTokenRef.current(),
    getAttachmentCount: () => attachmentsRef.current.length,
    getExistingAttachmentSha256s: () => attachmentsRef.current.flatMap((item) => (item.sha256 ? [item.sha256] : [])),
    onUploaded: (attachment, candidate) => {
      attachmentsRef.current = local.insertUploadedAttachment(attachmentsRef.current, attachment);
      if (candidate.kind === 'image') setPreviews((current) => ({ ...current, [attachment.id]: candidate.uri }));
      const sourceId = candidate.sourceId;
      if (sourceId) setMediaAssetAttachments((current) => ({ ...current, [sourceId]: attachment.id }));
      setAttachments(attachmentsRef.current);
    },
    onError: (message) => setError(message),
    onPicked: () => onPickedRef.current(),
  });
  const { releaseUploadedSources, enqueueUploads, getPendingUploadCount, pendingUploads } = local;

  const forget = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    attachmentsRef.current = attachmentsRef.current.filter((item) => !gone.has(item.id));
    setAttachments(attachmentsRef.current);
    setPreviews((current) => {
      if (!ids.some((id) => current[id])) return current;
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    });
    setMediaAssetAttachments((current) => {
      const entries = Object.entries(current).filter(([, attachmentId]) => !gone.has(attachmentId));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
    releaseUploadedSources(ids);
    setError(null);
  }, [releaseUploadedSources]);

  const removeAttachment = useCallback((id: string) => {
    const removed = attachmentsRef.current.find((item) => item.id === id);
    if (removed) discardMobileUploadedAttachment(removed, { getToken: () => getAccessTokenRef.current() });
    forget([id]);
  }, [forget]);

  const clearSent = useCallback((ids: readonly string[]) => forget(ids), [forget]);

  const holdForSend = useCallback((ids: readonly string[]) => {
    for (const id of ids) sendingIdsRef.current.add(id);
    return () => { for (const id of ids) sendingIdsRef.current.delete(id); };
  }, []);

  useEffect(() => () => {
    for (const attachment of attachmentsRef.current) {
      if (sendingIdsRef.current.has(attachment.id)) continue;
      discardMobileUploadedAttachment(attachment, { getToken: () => getAccessTokenRef.current() });
    }
  }, []);

  const armMediaTap = useCallback(() => { mediaTapAcceptedRef.current = false; }, []);

  const busyAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pending of pendingUploads) if (pending.sourceId) ids.add(pending.sourceId);
    return ids;
  }, [pendingUploads]);

  const selectedAssetIds = useMemo(() => {
    const attached = new Set(attachments.map((item) => item.id));
    return new Set(Object.entries(mediaAssetAttachments)
      .filter(([, attachmentId]) => attached.has(attachmentId))
      .map(([assetId]) => assetId));
  }, [attachments, mediaAssetAttachments]);

  const getRemainingSlots = useCallback(
    () => MOBILE_MAX_ATTACHMENTS - attachmentsRef.current.length - getPendingUploadCount(),
    [getPendingUploadCount],
  );
  const reportLimit = useCallback(
    () => setError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS })),
    [t],
  );

  const addMediaAssets = useCallback((assets: readonly ContextSheetMediaAsset[]) => {
    if (mediaTapAcceptedRef.current) return;
    const fresh = assets.filter((asset) => !mediaAssetAttachments[asset.id] && !busyAssetIds.has(asset.id));
    if (fresh.length === 0) return;
    if (fresh.length > getRemainingSlots()) {
      reportLimit();
      return;
    }
    mediaTapAcceptedRef.current = true;
    setError(null);
    enqueueUploads(contextSheetMediaUploadCandidates(fresh), { token: getAccessTokenRef.current() });
    onPickedRef.current();
  }, [busyAssetIds, enqueueUploads, getRemainingSlots, mediaAssetAttachments, reportLimit]);
  const toggleMediaAsset = useCallback((asset: ContextSheetMediaAsset) => addMediaAssets([asset]), [addMediaAssets]);

  const dropPastedImages = useCallback((uris: readonly string[]) => {
    for (const uri of uris) {
      if (isComposerPastedImageUri(uri)) void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
    }
  }, []);

  const dropDroppedImages = useCallback((batch: DroppedImageBatchEvent) => {
    for (const item of batch.items) {
      if (item.uri && isComposerDroppedImageUri(item.uri)) {
        void FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => undefined);
      }
    }
  }, []);

  const galleryImages = useMemo<MobileMessageGalleryImage[]>(() => attachments.flatMap((attachment) => {
    const uri = attachment.category === 'image' ? previews[attachment.id] : undefined;
    if (!uri) return [];
    const payload = buildMediaPayload({ kind: 'image', previewable: true, title: attachment.name, url: uri }, attachment.name);
    return payload.kind === 'media' ? [{ key: attachment.id, payload, title: attachment.name, url: uri }] : [];
  }), [attachments, previews]);

  const count = attachments.length + pendingUploads.length + local.pastePlaceholderCount;
  return {
    attachments,
    attachmentsRef,
    previews,
    pendingUploads,
    pastePlaceholderCount: local.pastePlaceholderCount,
    count,
    error,
    setError,
    addImages: local.addImages,
    addDocument: local.addDocument,
    addPastedImages: local.addPastedImages,
    addDroppedImages: local.addDroppedImages,
    enqueueUploads,
    getPendingUploadCount,
    beginPastePlaceholders: local.beginPastePlaceholders,
    failPastePlaceholders: local.failPastePlaceholders,
    beginDropPlaceholders: local.beginDropPlaceholders,
    cancelDropPlaceholders: local.cancelDropPlaceholders,
    dropPastedImages,
    dropDroppedImages,
    removeAttachment,
    removePendingUpload: local.removePendingUpload,
    retryPendingUpload: local.retryPendingUpload,
    waitForPendingUploads: local.waitForPendingUploads,
    beginOutboxAttachmentHandoff: local.beginOutboxAttachmentHandoff,
    getUploadedSource: local.getUploadedSource,
    getUploadedAttachmentId: local.getUploadedAttachmentId,
    clearSent,
    holdForSend,
    armMediaTap,
    toggleMediaAsset,
    addMediaAssets,
    getRemainingSlots,
    reportLimit,
    busyAssetIds,
    selectedAssetIds,
    galleryImages,
  };
}
