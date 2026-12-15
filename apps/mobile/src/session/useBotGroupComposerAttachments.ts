import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as FileSystem from 'expo-file-system/legacy';
import { useAuth } from '@/auth/AuthContext';
import type { ResolveChatServerMedia } from '@/chat/chatServerClient';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';
import { contextSheetMediaUploadCandidates } from './contextSheetMediaUpload';
import {
  acquireRejectedDraftFile,
  isRejectedDraftFileUri,
  rejectedDraftFileUri,
  releaseRejectedDraftFile,
} from './durableOutboxFiles';
import type { MobileMessageGalleryImage } from './messageGallery';
import { buildMediaPayload } from './messagePayload';
import { discardMobileUploadedAttachment } from './mobileAttachmentUpload';
import { isComposerPastedImageUri } from './pastedImageAttachment';
import type { RemoteSerializedAttachment } from './types';
import { hasBotGroupRejectedDraft, type BotGroupRejectedPendingFile } from './botGroupRejectedDrafts';
import type { ContextSheetMediaAsset } from './useContextSheetMediaAssets';
import { useMobileLocalAttachments, type UseMobileLocalAttachmentsOptions } from './useMobileLocalAttachments';

export function useBotGroupComposerAttachments({ deviceId, upload, resolveServerMedia, onPicked, onPickerSettled }: {
  deviceId: string;
  upload?: UseMobileLocalAttachmentsOptions['upload'];
  resolveServerMedia?: ResolveChatServerMedia;
  onPicked(): void;
  onPickerSettled?(): void;
}) {
  const { t } = useTranslation();
  const auth = useAuth();
  const getAccessTokenRef = useRef(auth.getAccessToken);
  getAccessTokenRef.current = auth.getAccessToken;
  const onPickedRef = useRef(onPicked);
  onPickedRef.current = onPicked;
  const onPickerSettledRef = useRef(onPickerSettled);
  onPickerSettledRef.current = onPickerSettled;
  const resolveServerMediaRef = useRef(resolveServerMedia);
  resolveServerMediaRef.current = resolveServerMedia;
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [mediaAssetAttachments, setMediaAssetAttachments] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const mediaTapAcceptedRef = useRef(false);
  const sendingIdsRef = useRef(new Set<string>());
  const restoredPreviewFilesRef = useRef(new Map<string, string>());
  const restoredSlotOrderRef = useRef(new Map<string, { batchId: string; index: number }>());
  const restoredDraftAttachmentsRef = useRef(
    new Map<string, { accountId: string; roomId: string; threadRootId?: string; clientId: string }>(),
  );
  const previewAbortRef = useRef<AbortController | null>(null);

  const sortByRestoredSlotOrder = useCallback((items: RemoteSerializedAttachment[]): RemoteSerializedAttachment[] => {
    if (restoredSlotOrderRef.current.size === 0 || items.length <= 1) return items;
    const keyed = items.map((item, position) => ({
      item,
      position,
      order: restoredSlotOrderRef.current.get(item.id),
    }));
    const batches = new Map<string, Array<(typeof keyed)[number]>>();
    for (const entry of keyed) {
      if (!entry.order) continue;
      const group = batches.get(entry.order.batchId) ?? [];
      group.push(entry);
      batches.set(entry.order.batchId, group);
    }
    let changed = false;
    const result = [...items];
    for (const group of batches.values()) {
      if (group.length <= 1) continue;
      const positions = group.map((entry) => entry.position).sort((a, b) => a - b);
      const sorted = [...group].sort((a, b) => a.order!.index - b.order!.index);
      for (let i = 0; i < positions.length; i += 1) {
        if (result[positions[i]!] !== sorted[i]!.item) changed = true;
        result[positions[i]!] = sorted[i]!.item;
      }
    }
    return changed ? result : items;
  }, []);

  const local = useMobileLocalAttachments({
    deviceId,
    upload,
    getAccessToken: () => getAccessTokenRef.current(),
    getAttachmentCount: () => attachmentsRef.current.length,
    onUploaded: (attachment, candidate) => {
      if (candidate.incomingShareOrder) {
        restoredSlotOrderRef.current.set(attachment.id, candidate.incomingShareOrder);
      }
      attachmentsRef.current = sortByRestoredSlotOrder(local.insertUploadedAttachment(attachmentsRef.current, attachment));
      if (candidate.kind === 'image') setPreviews((current) => ({ ...current, [attachment.id]: candidate.uri }));
      const sourceId = candidate.sourceId;
      if (sourceId) setMediaAssetAttachments((current) => ({ ...current, [sourceId]: attachment.id }));
      setAttachments(attachmentsRef.current);
    },
    onError: (message) => setError(message),
    onPicked: () => onPickedRef.current(),
    onPickerSettled: () => onPickerSettledRef.current?.(),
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
    for (const id of ids) {
      restoredSlotOrderRef.current.delete(id);
      restoredDraftAttachmentsRef.current.delete(id);
      const retainedUri = restoredPreviewFilesRef.current.get(id);
      if (retainedUri) {
        restoredPreviewFilesRef.current.delete(id);
        releaseRejectedDraftFile(retainedUri);
      }
    }
    setMediaAssetAttachments((current) => {
      const entries = Object.entries(current).filter(([, attachmentId]) => !gone.has(attachmentId));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
    releaseUploadedSources(ids);
    setError(null);
  }, [releaseUploadedSources]);

  const removeAttachment = useCallback((id: string) => {
    const removed = attachmentsRef.current.find((item) => item.id === id);
    const restoredSource = restoredDraftAttachmentsRef.current.get(id);
    const stillPersistedInRejectedDraft = restoredSource
      ? hasBotGroupRejectedDraft(
          restoredSource.accountId,
          restoredSource.roomId,
          restoredSource.threadRootId,
          restoredSource.clientId,
        )
      : false;
    if (removed && !stillPersistedInRejectedDraft) {
      discardMobileUploadedAttachment(removed, { getToken: () => getAccessTokenRef.current() });
    }
    forget([id]);
  }, [forget]);

  const clearSent = useCallback((ids: readonly string[]) => forget(ids), [forget]);

  const holdForSend = useCallback((ids: readonly string[]) => {
    for (const id of ids) sendingIdsRef.current.add(id);
    return () => { for (const id of ids) sendingIdsRef.current.delete(id); };
  }, []);

  const restoreAttachments = useCallback((
    restored: readonly RemoteSerializedAttachment[],
    restoredPreviews?: Record<string, string>,
    pendingFiles?: readonly BotGroupRejectedPendingFile[],
    attachmentSlots?: Record<string, number>,
    draftIdentity?: { accountId: string; roomId: string; threadRootId?: string; clientId: string; previewFileKeys?: Record<string, string> },
  ) => {
    const hasSlotOrder = Boolean(attachmentSlots && Object.keys(attachmentSlots).length > 0)
      || Boolean(pendingFiles?.some((file) => typeof file.slot === 'number'));
    const batchId = hasSlotOrder ? `restored:${Date.now()}:${Math.random().toString(36).slice(2)}` : undefined;
    if (restored.length > 0) {
      const existingIds = new Set(attachmentsRef.current.map((item) => item.id));
      const additions = restored.filter((item) => !existingIds.has(item.id));
      if (draftIdentity) {
        for (const item of additions) {
          restoredDraftAttachmentsRef.current.set(item.id, {
            accountId: draftIdentity.accountId,
            roomId: draftIdentity.roomId,
            threadRootId: draftIdentity.threadRootId,
            clientId: draftIdentity.clientId,
          });
        }
      }
      if (batchId && attachmentSlots) {
        for (const item of additions) {
          const slot = attachmentSlots[item.id];
          if (typeof slot === 'number') restoredSlotOrderRef.current.set(item.id, { batchId, index: slot });
        }
      }
      if (additions.length > 0) {
        attachmentsRef.current = sortByRestoredSlotOrder([...attachmentsRef.current, ...additions]);
        setAttachments(attachmentsRef.current);
      }
      const imageItems = restored.filter((item) => item.category === 'image');
      if (imageItems.length > 0) {
        const controller = previewAbortRef.current ?? new AbortController();
        previewAbortRef.current = controller;
        const resolveFromServer = async (id: string) => {
          const resolver = resolveServerMediaRef.current;
          if (!resolver || controller.signal.aborted) return;
          try {
            const media = await resolver(id, controller.signal, { thumbnail: true });
            if (controller.signal.aborted || !media.url) return;
            if (!attachmentsRef.current.some((entry) => entry.id === id)) return;
            setPreviews((current) => (current[id] ? current : { ...current, [id]: media.url! }));
          } catch { }
        };
        const immediatePreviews: Record<string, string> = {};
        for (const item of imageItems) {
          let uri = restoredPreviews?.[item.id];
          const previewFileKey = draftIdentity?.previewFileKeys?.[item.id];
          if (!uri && previewFileKey && draftIdentity) {
            try {
              uri = rejectedDraftFileUri(draftIdentity.accountId, draftIdentity.clientId, previewFileKey);
            } catch {
              uri = undefined;
            }
          }
          if (uri) {
            if (isRejectedDraftFileUri(uri)) acquireRejectedDraftFile(uri);
            if (typeof FileSystem.getInfoAsync === 'function') {
              void FileSystem.getInfoAsync(uri).then((info) => {
                if (controller.signal.aborted || !attachmentsRef.current.some((entry) => entry.id === item.id)) {
                  if (isRejectedDraftFileUri(uri)) releaseRejectedDraftFile(uri);
                  return;
                }
                if (info.exists && !info.isDirectory) {
                  if (isRejectedDraftFileUri(uri)) restoredPreviewFilesRef.current.set(item.id, uri);
                  setPreviews((current) => ({ ...current, [item.id]: uri }));
                } else {
                  if (isRejectedDraftFileUri(uri)) releaseRejectedDraftFile(uri);
                  void resolveFromServer(item.id);
                }
              }, () => {
                if (isRejectedDraftFileUri(uri)) releaseRejectedDraftFile(uri);
                void resolveFromServer(item.id);
              });
            } else {
              if (isRejectedDraftFileUri(uri)) restoredPreviewFilesRef.current.set(item.id, uri);
              immediatePreviews[item.id] = uri;
            }
          } else {
            void resolveFromServer(item.id);
          }
        }
        if (Object.keys(immediatePreviews).length > 0) {
          setPreviews((current) => ({ ...current, ...immediatePreviews }));
        }
      }
    }
    if (pendingFiles && pendingFiles.length > 0) {
      const candidates = pendingFiles.flatMap((file) => {
        let uri = file.uri;
        if (file.fileKey && draftIdentity) {
          try {
            uri = rejectedDraftFileUri(draftIdentity.accountId, draftIdentity.clientId, file.fileKey);
          } catch {
            uri = file.uri;
          }
        }
        if (!uri) return [];
        if (isRejectedDraftFileUri(uri)) acquireRejectedDraftFile(uri);
        return [{
          kind: file.kind,
          uri,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
          skipPreprocess: true,
          ...(batchId && typeof file.slot === 'number'
            ? { incomingShareOrder: { batchId, index: file.slot } }
            : {}),
          ...(isRejectedDraftFileUri(uri)
            ? {
                cleanupLocalUris: async (uris: readonly string[]) => {
                  for (const entry of uris) {
                    if (isRejectedDraftFileUri(entry)) releaseRejectedDraftFile(entry);
                  }
                },
              }
            : {}),
        }];
      });
      if (candidates.length > 0) {
        enqueueUploads(candidates, { token: getAccessTokenRef.current() });
      }
    }
    setError(null);
  }, [enqueueUploads, sortByRestoredSlotOrder]);

  const getAttachmentOrder = useCallback(
    (id: string) => local.getUploadedSource(id)?.incomingShareOrder ?? restoredSlotOrderRef.current.get(id),
    [local],
  );

  useEffect(() => () => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    restoredSlotOrderRef.current.clear();
    for (const uri of restoredPreviewFilesRef.current.values()) {
      releaseRejectedDraftFile(uri);
    }
    restoredPreviewFilesRef.current.clear();
    for (const attachment of attachmentsRef.current) {
      if (sendingIdsRef.current.has(attachment.id)) continue;
      const restoredSource = restoredDraftAttachmentsRef.current.get(attachment.id);
      if (
        restoredSource
        && hasBotGroupRejectedDraft(
          restoredSource.accountId,
          restoredSource.roomId,
          restoredSource.threadRootId,
          restoredSource.clientId,
        )
      ) {
        continue;
      }
      discardMobileUploadedAttachment(attachment, { getToken: () => getAccessTokenRef.current() });
    }
    restoredDraftAttachmentsRef.current.clear();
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
    enqueueUploads,
    getPendingUploadCount,
    hasAttachmentInput: local.hasAttachmentInput,
    beginPastePlaceholders: local.beginPastePlaceholders,
    failPastePlaceholders: local.failPastePlaceholders,
    dropPastedImages,
    removeAttachment,
    removePendingUpload: local.removePendingUpload,
    retryPendingUpload: local.retryPendingUpload,
    waitForPendingUploads: local.waitForPendingUploads,
    beginOutboxAttachmentHandoff: local.beginOutboxAttachmentHandoff,
    getUploadedSource: local.getUploadedSource,
    getAttachmentOrder,
    getUploadedAttachmentId: local.getUploadedAttachmentId,
    clearSent,
    holdForSend,
    restoreAttachments,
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
