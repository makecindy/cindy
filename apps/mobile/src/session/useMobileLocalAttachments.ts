import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { retainComposerAttachmentFile } from './durableOutboxFiles';
import * as ImagePicker from 'expo-image-picker';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { i18n } from '@/i18n';
import { attachmentFailureDiagnostic, attachmentUploadFailureKey } from '@/session/attachmentUploadFailure';
import { pickDeferredLibraryPhotos } from '@/session/deferredPhotoLibrary';
import {
  MOBILE_MAX_ATTACHMENTS,
  assertMobileDocumentSize,
} from '@/session/attachments';
import { assertMobileImageSize, buildMobileImageAttachmentCandidate } from '@/session/mobileImageAttachment';
import { preprocessMobileImageForUpload } from '@/session/mobileImagePreprocess';
import {
  createMobileLocalAttachmentUploadController,
  isCameraUnavailableOnSimulator,
  type MobileLocalAttachmentUploadCandidate,
  type MobileLocalAttachmentUploadController,
  type MobileLocalAttachmentUploadDeps,
  type PendingLocalAttachmentUpload,
} from '@/session/mobileLocalAttachmentUpload';
import {
  discardMobileUploadedAttachment,
  statMobileAttachmentFileSize,
  uploadMobileAttachmentFromFile,
} from '@/session/mobileAttachmentUpload';
import {
  buildPastedImageFileName,
  classifyPastedImageUri,
  isComposerPastedImageUri,
  mimeTypeForPastedImageExt,
  resolvePastedImageAsset,
} from '@/session/pastedImageAttachment';
import {
  buildDroppedImageUploadCandidate,
  isComposerDroppedImageUri,
  planDroppedImageBatch,
  type DroppedImageBatchEvent,
} from '@/session/droppedImageAttachment';
import {
  getSentAttachmentThumbUri,
} from '@/session/sentAttachmentThumbStore';
import type { RemoteSerializedAttachment } from '@/session/types';
import { recordMediaUploadFailureDiagnostic } from '@/debug/structuredDiagnosticEvents';

export interface UseMobileLocalAttachmentsOptions {
  upload?: MobileLocalAttachmentUploadDeps['upload'];
  attachmentScopeKey?: string;
  deviceId?: string;
  getAccessToken: () => Promise<string | null>;
  getAttachmentCount: () => number;
  getExistingAttachmentSha256s?: () => readonly string[];
  onUploaded: (
    attachment: RemoteSerializedAttachment,
    candidate: MobileLocalAttachmentUploadCandidate,
    localId: string,
  ) => void;
  onError: (message: string | null, context?: { uploadLocalId?: string }) => void;
  onPicked?: () => void;
  onPickerSettled?: () => void;
}

const PASTE_PLACEHOLDER_TIMEOUT_MS = 60_000;

async function deleteLocalUris(uris: readonly string[]): Promise<void> {
  await Promise.all(uris.map((uri) => (
    FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
  )));
}

async function deletePickerCacheCopies(uris: readonly string[], directory: 'DocumentPicker' | 'ImagePicker'): Promise<void> {
  if (!FileSystem.cacheDirectory) return;
  const prefix = `${FileSystem.cacheDirectory}${directory}/`;
  await deleteLocalUris(uris.filter((uri) => {
    if (!uri.startsWith(prefix)) return false;
    const file = uri.slice(prefix.length);
    return file !== '.' && file !== '..' && /^[^/\\%?#]+$/.test(file);
  }));
}

export interface UseMobileLocalAttachmentsResult {
  getUploadPreview: MobileLocalAttachmentUploadController['claimableTasks'];
  beginOutboxAttachmentHandoff: () => Promise<ReturnType<MobileLocalAttachmentUploadController['beginHandoff']>>;
  insertUploadedAttachment: (current: RemoteSerializedAttachment[], attachment: RemoteSerializedAttachment) => RemoteSerializedAttachment[];
  getUploadedSource: (id: string) => MobileLocalAttachmentUploadCandidate | undefined;
  getUploadedAttachmentId: (localId: string) => string | undefined;
  releaseUploadedSources: (ids: readonly string[]) => void;
  pendingUploads: readonly PendingLocalAttachmentUpload[];
  pastePlaceholderCount: number;
  imageSelectionRevision: number;
  beginPastePlaceholders: (count: number) => void;
  failPastePlaceholders: () => void;
  beginDropPlaceholders: (count: number) => void;
  cancelDropPlaceholders: () => void;
  addImages: (source: 'library' | 'camera') => Promise<void>;
  addDocument: () => Promise<void>;
  addPastedImages: (uris: string[]) => Promise<void>;
  addDroppedImages: (batch: DroppedImageBatchEvent) => Promise<void>;
  enqueueUploads: (
    candidates: readonly MobileLocalAttachmentUploadCandidate[],
    opts: { token: string | Promise<string | null> },
  ) => void;
  removePendingUpload: (localId: string) => void;
  retryPendingUpload: (localId: string) => void;
  discardAllPendingUploads: () => void;
  discardAllPendingUploadsForScopeChange: () => void;
  waitForPendingUploads: () => Promise<{ failedCount: number; abandoned: boolean }>;
  claimActiveUploads: () => ReturnType<MobileLocalAttachmentUploadController['claimableTasks']>;
  releaseClaimedUploads: (localIds: readonly string[]) => void;
  waitForPastePlaceholdersSettled: () => Promise<void>;
  hasPastePlaceholders: () => boolean;
  getPendingUploadCount: () => number;
  hasAttachmentInput: () => boolean;
}

export function useMobileLocalAttachments(
  options: UseMobileLocalAttachmentsOptions,
): UseMobileLocalAttachmentsResult {
  const { t } = useTranslation();
  const [pendingUploads, setPendingUploads] = useState<readonly PendingLocalAttachmentUpload[]>([]);
  const pickerBusyRef = useRef(false);
  const disposedRef = useRef(false);
  const pastedImageLocalUrisRef = useRef(new Set<string>());
  const droppedImageLocalUrisRef = useRef(new Set<string>());
  const activeDroppedSha256sRef = useRef(new Map<string, string>());
  const dropPlaceholderPendingCountRef = useRef(0);
  const deferredCleanupEntriesRef = useRef(new Map<string, {
    uris: readonly string[];
    cleanup: (uris: readonly string[]) => Promise<void>;
  }>());
  const cleanupPastedImageLocalUris = async (uris: readonly string[]): Promise<void> => {
    await deleteLocalUris(uris);
    for (const uri of uris) pastedImageLocalUrisRef.current.delete(uri);
  };
  const cleanupDroppedImageLocalUris = async (uris: readonly string[]): Promise<void> => {
    await deleteLocalUris(uris);
    for (const uri of uris) {
      droppedImageLocalUrisRef.current.delete(uri);
      activeDroppedSha256sRef.current.delete(uri);
    }
  };
  const [pastePlaceholderCount, setPastePlaceholderCount] = useState(0);
  const [imageSelectionRevision, setImageSelectionRevision] = useState(0);
  const pastePlaceholderBatchesRef = useRef<number[]>([]);
  const pastePlaceholderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pastePlaceholderWaitersRef = useRef<(() => void)[]>([]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const attachmentScopeGenerationRef = useRef(0);
  const attachmentScopeKey = options.attachmentScopeKey;
  const attachmentScopeGeneration = attachmentScopeGenerationRef.current;
  const isAttachmentScopeActive = () => attachmentScopeKey == null || (
    optionsRef.current.attachmentScopeKey === attachmentScopeKey
    && attachmentScopeGenerationRef.current === attachmentScopeGeneration
  );

  const getPastePlaceholderTotal = () =>
    pastePlaceholderBatchesRef.current.reduce((sum, n) => sum + n, 0);

  const flushPastePlaceholderWaiters = () => {
    const waiters = pastePlaceholderWaitersRef.current;
    pastePlaceholderWaitersRef.current = [];
    for (const resolve of waiters) resolve();
  };

  const syncPastePlaceholders = () => {
    const total = getPastePlaceholderTotal();
    setPastePlaceholderCount(total);
    if (pastePlaceholderTimerRef.current) {
      clearTimeout(pastePlaceholderTimerRef.current);
      pastePlaceholderTimerRef.current = null;
    }
    if (total > 0) {
      pastePlaceholderTimerRef.current = setTimeout(() => {
        pastePlaceholderTimerRef.current = null;
        pastePlaceholderBatchesRef.current = [];
        setPastePlaceholderCount(0);
        flushPastePlaceholderWaiters();
        optionsRef.current.onError(t('composer.upload.pasteTimeout'));
      }, PASTE_PLACEHOLDER_TIMEOUT_MS);
    } else {
      flushPastePlaceholderWaiters();
    }
  };

  const waitForPastePlaceholders = (): Promise<void> => {
    if (getPastePlaceholderTotal() === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      pastePlaceholderWaitersRef.current.push(resolve);
    });
  };

  const beginPastePlaceholders = (count: number) => {
    if (count <= 0 || !isAttachmentScopeActive()) return;
    pastePlaceholderBatchesRef.current.push(count);
    setImageSelectionRevision((revision) => revision + 1);
    syncPastePlaceholders();
  };

  const shiftPastePlaceholderBatch = () => {
    if (pastePlaceholderBatchesRef.current.length === 0) return;
    pastePlaceholderBatchesRef.current.shift();
    syncPastePlaceholders();
  };

  const failPastePlaceholders = () => {
    if (!isAttachmentScopeActive()) return;
    if (pastePlaceholderBatchesRef.current.length === 0) return;
    shiftPastePlaceholderBatch();
    optionsRef.current.onError(t('composer.upload.clipboardReadFailed'));
  };

  const beginDropPlaceholders = (count: number) => {
    if (count <= 0 || !isAttachmentScopeActive()) return;
    dropPlaceholderPendingCountRef.current += 1;
    beginPastePlaceholders(count);
  };

  const cancelDropPlaceholders = () => {
    if (!isAttachmentScopeActive()) return;
    if (dropPlaceholderPendingCountRef.current <= 0) return;
    dropPlaceholderPendingCountRef.current -= 1;
    shiftPastePlaceholderBatch();
  };

  const uploadedSourcesRef = useRef(new Map<string, MobileLocalAttachmentUploadCandidate & { localId: string }>());
  const stagingUrisRef = useRef(new Set<string>());
  const stagingOwnerRef = useRef(`${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const controller = useMemo(() => createMobileLocalAttachmentUploadController({
    preprocess: preprocessMobileImageForUpload,
    statSize: statMobileAttachmentFileSize,
    assertSize: (size, candidate) => {
      if (candidate.kind === 'image') assertMobileImageSize(size);
      else assertMobileDocumentSize(size);
    },
    upload: options.upload ?? ((candidate, fileUri, opts) => uploadMobileAttachmentFromFile(candidate, fileUri, { ...opts, sharedTaskId: candidate.sharedTaskId, deviceId: candidate.deviceId })),
    discard: (attachment, token) => discardMobileUploadedAttachment(attachment, {
      getToken: () => token === undefined ? optionsRef.current.getAccessToken() : Promise.resolve(token),
    }),
    onPendingChange: setPendingUploads,
    onUploaded: async (attachment, candidate, uploadedUri, localId, localUris, isActive) => {
      const candidateScopeKey = candidate.attachmentScopeKey;
      if (candidateScopeKey != null && (
        optionsRef.current.attachmentScopeKey !== candidateScopeKey
        || candidate.attachmentScopeGeneration !== attachmentScopeGenerationRef.current
      )) {
        if (!isActive()) return;
        discardMobileUploadedAttachment(attachment, {
          getToken: () => optionsRef.current.getAccessToken(),
        });
        if (candidate.cleanupLocalUris) void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        try { candidate.onAbandoned?.(); } catch { }
        return;
      }
      let deliveredCandidate = candidate;
      if (candidate.kind === 'image' && candidate.cleanupLocalUris) {
        const ossRef = attachment.url ?? attachment.path;
        const durablePreviewUri = ossRef ? getSentAttachmentThumbUri(ossRef) : null;
        if (durablePreviewUri) deliveredCandidate = { ...candidate, uri: durablePreviewUri };
      }
      if (!isActive()) {
        if (candidate.cleanupLocalUris) void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        return;
      }
      const stageUri = await retainComposerAttachmentFile(stagingOwnerRef.current, attachment.id, uploadedUri, attachment.size);
      stagingUrisRef.current.add(stageUri);
      if (!isActive()) {
        await FileSystem.deleteAsync(stageUri, { idempotent: true });
        stagingUrisRef.current.delete(stageUri);
        if (candidate.cleanupLocalUris) void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        return;
      }
      uploadedSourcesRef.current.set(attachment.id, {
        ...candidate, localId, uri: stageUri, name: attachment.name, mimeType: attachment.mimeType,
        size: attachment.size, resolve: undefined, skipPreprocess: true, cleanupLocalUris: undefined,
        onAbandoned: undefined, onConsumed: undefined,
      });
      optionsRef.current.onUploaded(attachment, deliveredCandidate, localId);
      if (candidate.cleanupLocalUris) {
        if (candidate.kind === 'file' || deliveredCandidate.uri !== candidate.uri) {
          void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        } else {
          deferredCleanupEntriesRef.current.set(attachment.id, { uris: localUris, cleanup: candidate.cleanupLocalUris });
        }
      }
    },
    onFailed: (err, localId, candidate) => {
      const candidateScopeKey = candidate.attachmentScopeKey;
      if (candidateScopeKey != null && (
        optionsRef.current.attachmentScopeKey !== candidateScopeKey
        || candidate.attachmentScopeGeneration !== attachmentScopeGenerationRef.current
      )) return;
      const diagnostic = attachmentFailureDiagnostic(err, (key) => i18n.t(key));
      if (diagnostic.report) {
        recordMediaUploadFailureDiagnostic({
          error: diagnostic.error,
          uploadKind: candidate.kind,
          mimeType: candidate.mimeType,
          sizeBytes: candidate.size,
          stage: 'composer',
        });
      }
      const failureKey = attachmentUploadFailureKey(err);
      optionsRef.current.onError(
        failureKey ? i18n.t(failureKey) : formatRemoteError(err),
        { uploadLocalId: localId },
      );
    },
    isRetryableError: isAutoRecoveringRemoteError,
  }), []);

  const discardAllPendingUploads = useCallback(() => {
    controller.removeAll();
    activeDroppedSha256sRef.current.clear();
    dropPlaceholderPendingCountRef.current = 0;
    pastePlaceholderBatchesRef.current = [];
    setPastePlaceholderCount(0);
    if (pastePlaceholderTimerRef.current) {
      clearTimeout(pastePlaceholderTimerRef.current);
      pastePlaceholderTimerRef.current = null;
    }
    const waiters = pastePlaceholderWaitersRef.current;
    pastePlaceholderWaitersRef.current = [];
    for (const resolve of waiters) resolve();
  }, [controller]);

  const discardAllPendingUploadsForScopeChange = useCallback(() => {
    if (
      attachmentScopeKey != null
      && attachmentScopeGenerationRef.current === attachmentScopeGeneration
    ) attachmentScopeGenerationRef.current += 1;
    discardAllPendingUploads();
  }, [attachmentScopeGeneration, attachmentScopeKey, discardAllPendingUploads]);

  const enqueueUploads = (
    candidates: readonly MobileLocalAttachmentUploadCandidate[],
    opts: { token: string | Promise<string | null> },
    replacesPastePlaceholder = false,
  ) => {
    if (!isAttachmentScopeActive()) {
      for (const candidate of candidates) {
        try { candidate.onAbandoned?.(); } catch { }
      }
      return;
    }
    controller.enqueue(
      candidates.map((candidate) => ({
            ...candidate,
            ...(attachmentScopeKey == null ? {} : { attachmentScopeGeneration, attachmentScopeKey }),
            sharedTaskId: parseSharedTaskPeer(optionsRef.current.deviceId ?? '')?.sharedTaskId,
            deviceId: optionsRef.current.deviceId,
          })),
      opts,
    );
    if (!replacesPastePlaceholder && candidates.some((candidate) => candidate.kind === 'image')) {
      setImageSelectionRevision((revision) => revision + 1);
    }
  };

  useEffect(() => () => {
    disposedRef.current = true;
    controller.dispose();
    const deferredCleanups = [...deferredCleanupEntriesRef.current.values()];
    deferredCleanupEntriesRef.current.clear();
    for (const entry of deferredCleanups) {
      const releasable = entry.uris.filter((uri) => !controller.isRetainingUri(uri));
      if (releasable.length > 0) void entry.cleanup(releasable).catch(() => undefined);
    }
    const pastedUris = [...pastedImageLocalUrisRef.current].filter((uri) => !controller.isRetainingUri(uri));
    const droppedUris = [...droppedImageLocalUrisRef.current].filter((uri) => !controller.isRetainingUri(uri));
    void deleteLocalUris([...stagingUrisRef.current]);
    stagingUrisRef.current.clear();
    uploadedSourcesRef.current.clear();
    pastedImageLocalUrisRef.current.clear();
    droppedImageLocalUrisRef.current.clear();
    activeDroppedSha256sRef.current.clear();
    dropPlaceholderPendingCountRef.current = 0;
    if (pastedUris.length > 0) void deleteLocalUris(pastedUris);
    if (droppedUris.length > 0) void deleteLocalUris(droppedUris);
    if (pastePlaceholderTimerRef.current) {
      clearTimeout(pastePlaceholderTimerRef.current);
      pastePlaceholderTimerRef.current = null;
    }
    flushPastePlaceholderWaiters();
  }, [controller]);

  const waitForPendingUploadsInScope = async (): Promise<{ failedCount: number }> => {
    if (!isAttachmentScopeActive()) return { failedCount: 0 };
    await waitForPastePlaceholders();
    if (!isAttachmentScopeActive()) return { failedCount: 0 };
    const result = await controller.waitForIdle();
    return isAttachmentScopeActive() ? result : { failedCount: 0 };
  };

  const getPendingSlotCount = () => controller.pendingCount() + getPastePlaceholderTotal();

  const getRemainingSlots = () => (
    MOBILE_MAX_ATTACHMENTS
    - optionsRef.current.getAttachmentCount()
    - getPendingSlotCount()
  );

  const claimAttachmentSlots = (): { remainingSlots: number } | null => {
    if (!isAttachmentScopeActive()) return null;
    const remainingSlots = getRemainingSlots();
    if (remainingSlots <= 0) {
      optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      return null;
    }
    optionsRef.current.onError(null);
    return { remainingSlots };
  };

  const beginPick = (): { remainingSlots: number } | null => {
    if (pickerBusyRef.current) return null;
    const claimed = claimAttachmentSlots();
    if (!claimed) return null;
    pickerBusyRef.current = true;
    return claimed;
  };

  const endPick = () => {
    pickerBusyRef.current = false;
    if (!disposedRef.current && isAttachmentScopeActive()) optionsRef.current.onPickerSettled?.();
  };

  const addImages = async (source: 'library' | 'camera'): Promise<void> => {
    const begun = beginPick();
    if (!begun) return;
    let unclaimedPickerUris: string[] = [];
    try {
      if (source === 'camera'
        && isCameraUnavailableOnSimulator(Platform.OS, FileSystem.documentDirectory)) {
        optionsRef.current.onError(t('composer.upload.simulatorNoCamera'));
        return;
      }
      if (source === 'camera') {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!isAttachmentScopeActive()) return;
        if (!permission.granted) {
          optionsRef.current.onError(t('composer.upload.cameraPermission'));
          return;
        }
      }

      if (source === 'library' && Platform.OS === 'ios') {
        const candidates = await pickDeferredLibraryPhotos(begun.remainingSlots);
        if (candidates !== null) {
          if (!isAttachmentScopeActive()) {
            for (const candidate of candidates) candidate.onAbandoned?.();
            return;
          }
          const limit = Math.max(0, Math.min(begun.remainingSlots, getRemainingSlots()));
          for (const candidate of candidates.slice(limit)) candidate.onAbandoned?.();
          const accepted = candidates.slice(0, limit);
          if (candidates.length > limit) {
            optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
          }
          if (accepted.length === 0) return;
          enqueueUploads(accepted, { token: optionsRef.current.getAccessToken() });
          optionsRef.current.onPicked?.();
          return;
        }
      }

      const picked = source === 'camera'
        ? await ImagePicker.launchCameraAsync({
          mediaTypes: ['images'],
          quality: 1,
        })
        : await ImagePicker.launchImageLibraryAsync({
          allowsMultipleSelection: true,
          mediaTypes: ['images', 'videos'],
          videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
          preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
          orderedSelection: true,
          quality: 1,
          selectionLimit: begun.remainingSlots,
        });
      if (picked.canceled) return;
      unclaimedPickerUris = picked.assets.map((asset) => asset.uri.trim());
      if (!isAttachmentScopeActive()) return;

      const limit = Math.max(0, Math.min(begun.remainingSlots, getRemainingSlots()));
      if (picked.assets.length > limit) {
        optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      }
      if (limit <= 0) return;
      const candidates: MobileLocalAttachmentUploadCandidate[] = picked.assets
        .slice(0, limit)
        .map((asset, index) => {
          if (asset.type !== 'video') return { kind: 'image', ...buildMobileImageAttachmentCandidate(asset, index) };
          const uri = asset.uri.trim();
          if (!uri) throw new Error(t('composer.upload.noFileRead'));
          return { kind: 'file', uri,
            name: asset.fileName?.trim() || uri.split('/').pop()?.split(/[?#]/)[0] || `video-${index + 1}`,
            size: asset.fileSize ?? 0, mimeType: asset.mimeType || undefined };
        });
      if (candidates.length === 0 || !isAttachmentScopeActive()) return;
      enqueueUploads(candidates, { token: optionsRef.current.getAccessToken() });
      unclaimedPickerUris = unclaimedPickerUris.slice(limit);
      optionsRef.current.onPicked?.();
    } catch (err) {
      if (isAttachmentScopeActive()) optionsRef.current.onError(formatRemoteError(err));
    } finally {
      void deletePickerCacheCopies(unclaimedPickerUris, 'ImagePicker');
      endPick();
    }
  };

  const addDocument = async (): Promise<void> => {
    const begun = beginPick();
    if (!begun) return;
    let unclaimedPickerUris: string[] = [];
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (picked.canceled) return;
      unclaimedPickerUris = picked.assets.map((asset) => asset.uri.trim());
      if (!isAttachmentScopeActive()) return;

      const asset = picked.assets?.[0];
      const uri = asset?.uri?.trim();
      const name = asset?.name?.trim();
      if (!asset || !uri || !name) {
        optionsRef.current.onError(t('composer.upload.noFileRead'));
        return;
      }
      let size = typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size > 0
        ? asset.size
        : 0;
      try {
        const FileSystem = await import('expo-file-system/legacy');
        const info = await FileSystem.getInfoAsync(uri);
        if (!info.exists || info.isDirectory) {
          optionsRef.current.onError(t('composer.upload.noFileRead'));
          return;
        }
        if (typeof info.size === 'number' && Number.isFinite(info.size) && info.size > 0) {
          size = info.size;
        }
      } catch {
      }
      if (!isAttachmentScopeActive()) return;
      if (getRemainingSlots() <= 0) {
        optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
        return;
      }
      enqueueUploads([{
        kind: 'file',
        uri,
        name,
        size,
        mimeType: asset.mimeType || undefined,
      }], { token: optionsRef.current.getAccessToken() });
      unclaimedPickerUris = unclaimedPickerUris.slice(1);
      optionsRef.current.onPicked?.();
    } catch (err) {
      if (isAttachmentScopeActive()) optionsRef.current.onError(formatRemoteError(err));
    } finally {
      void deletePickerCacheCopies(unclaimedPickerUris, 'DocumentPicker');
      endPick();
    }
  };

  const addPastedImages = async (uris: string[]): Promise<void> => {
    if (uris.length === 0) return;
    const ownedUris = uris.filter(isComposerPastedImageUri);
    if (!isAttachmentScopeActive()) {
      if (ownedUris.length > 0) void deleteLocalUris(ownedUris);
      return;
    }
    for (const uri of ownedUris) pastedImageLocalUrisRef.current.add(uri);
    const replacesPastePlaceholder = getPastePlaceholderTotal() > 0;
    shiftPastePlaceholderBatch();
    const claimed = claimAttachmentSlots();
    if (!claimed) {
      void cleanupPastedImageLocalUris(ownedUris);
      return;
    }
    try {
      const acceptedUris = uris.slice(0, claimed.remainingSlots);
      const rejectedUris = uris.slice(claimed.remainingSlots).filter(isComposerPastedImageUri);
      if (rejectedUris.length > 0) void cleanupPastedImageLocalUris(rejectedUris);
      if (uris.length > claimed.remainingSlots) {
        optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      }
      enqueueUploads(acceptedUris.map((uri, index) => {
        const classified = classifyPastedImageUri(uri);
        const ownsLocalFile = isComposerPastedImageUri(uri);
        return {
          kind: 'image' as const,
          uri,
          name: buildPastedImageFileName(index, classified.ext),
          size: 0,
          mimeType: mimeTypeForPastedImageExt(classified.ext),
          resolve: async (signal) => {
            const resolved = await resolvePastedImageAsset(uri, index, { signal });
            return { uri: resolved.uri, name: resolved.fileName, mimeType: resolved.mimeType };
          },
          cleanupLocalUris: ownsLocalFile ? cleanupPastedImageLocalUris : undefined,
        };
      }), { token: optionsRef.current.getAccessToken() }, replacesPastePlaceholder);
    } catch (err) {
      if (isAttachmentScopeActive()) optionsRef.current.onError(formatRemoteError(err));
    }
  };

  const addDroppedImages = async (batch: DroppedImageBatchEvent): Promise<void> => {
    const ownedUris = batch.items
      .map((item) => item.uri?.trim() ?? '')
      .filter((uri) => uri.length > 0 && isComposerDroppedImageUri(uri));
    if (!isAttachmentScopeActive()) {
      if (ownedUris.length > 0) void deleteLocalUris(ownedUris);
      return;
    }
    for (const uri of ownedUris) droppedImageLocalUrisRef.current.add(uri);
    let replacesPlaceholder = false;
    if (dropPlaceholderPendingCountRef.current > 0) {
      dropPlaceholderPendingCountRef.current -= 1;
      replacesPlaceholder = getPastePlaceholderTotal() > 0;
      shiftPastePlaceholderBatch();
    }
    const existingSha256s = new Set<string>();
    for (const digest of optionsRef.current.getExistingAttachmentSha256s?.() ?? []) {
      const normalized = digest.trim().toLowerCase();
      if (normalized) existingSha256s.add(normalized);
    }
    for (const digest of activeDroppedSha256sRef.current.values()) {
      existingSha256s.add(digest);
    }
    const plan = planDroppedImageBatch(batch, {
      remainingSlots: getRemainingSlots(),
      existingSha256s,
    });
    if (plan.cleanupUris.length > 0) {
      void cleanupDroppedImageLocalUris(plan.cleanupUris);
    }
    try {
      if (plan.accepted.length > 0) {
        const candidates = plan.accepted.map((item, index) => {
          if (item.sha256) activeDroppedSha256sRef.current.set(item.uri, item.sha256);
          return buildDroppedImageUploadCandidate(item, index, {
            cleanupLocalUris: cleanupDroppedImageLocalUris,
            onSettled: () => {
              activeDroppedSha256sRef.current.delete(item.uri);
            },
          });
        });
        enqueueUploads(candidates, { token: optionsRef.current.getAccessToken() }, replacesPlaceholder);
      }
      if (plan.limitExceeded) {
        optionsRef.current.onError(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      } else if (plan.failedCount > 0) {
        optionsRef.current.onError(t('composer.upload.noImageRead'));
      } else if (plan.accepted.length > 0) {
        optionsRef.current.onError(null);
      }
    } catch (err) {
      if (isAttachmentScopeActive()) optionsRef.current.onError(formatRemoteError(err));
    }
  };

  return {
    getUploadPreview: controller.claimableTasks,
    beginOutboxAttachmentHandoff: async () => {
      for (;;) {
        await controller.waitForDelivering();
        try { return controller.beginHandoff(); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'ATTACHMENT_DELIVERING') throw error;
        }
      }
    },
    insertUploadedAttachment: (current, attachment) => {
      const order = uploadedSourcesRef.current.get(attachment.id)?.incomingShareOrder;
      if (!order) return [...current, attachment];
      let position = current.length;
      for (let i = 0; i < current.length; i++) {
        const other = uploadedSourcesRef.current.get(current[i].id)?.incomingShareOrder;
        if (other?.batchId !== order.batchId) continue;
        position = i + 1;
        if (other.index > order.index) { position = i; break; }
      }
      return [...current.slice(0, position), attachment, ...current.slice(position)];
    },
    getUploadedSource: (id) => uploadedSourcesRef.current.get(id),
    getUploadedAttachmentId: (localId) => [...uploadedSourcesRef.current].find(([, source]) => source.localId === localId)?.[0],
    releaseUploadedSources: (ids) => {
      for (const id of ids) {
        const deferred = deferredCleanupEntriesRef.current.get(id);
        if (deferred) {
          deferredCleanupEntriesRef.current.delete(id);
          const releasable = deferred.uris.filter((uri) => !controller.isRetainingUri(uri));
          if (releasable.length > 0) void deferred.cleanup(releasable).catch(() => undefined);
        }
        const source = uploadedSourcesRef.current.get(id);
        if (!source) continue;
        uploadedSourcesRef.current.delete(id);
        stagingUrisRef.current.delete(source.uri);
        void deleteLocalUris([source.uri]);
      }
    },
    pendingUploads,
    pastePlaceholderCount,
    imageSelectionRevision,
    beginPastePlaceholders,
    failPastePlaceholders,
    beginDropPlaceholders,
    cancelDropPlaceholders,
    addImages,
    addDocument,
    addPastedImages,
    addDroppedImages,
    enqueueUploads,
    removePendingUpload: controller.remove,
    retryPendingUpload: (localId) => {
      if (!isAttachmentScopeActive()) return;
      optionsRef.current.onError(null);
      controller.retry(localId, { token: optionsRef.current.getAccessToken() });
    },
    discardAllPendingUploads,
    discardAllPendingUploadsForScopeChange,
    waitForPendingUploads: async () => ({
      ...await waitForPendingUploadsInScope(),
      abandoned: disposedRef.current,
    }),
    claimActiveUploads: () => {
      if (!isAttachmentScopeActive()) return [];
      const snapshot = controller.claimableTasks();
      controller.claim(snapshot.map((task) => task.localId));
      return snapshot;
    },
    releaseClaimedUploads: controller.unclaim,
    waitForPastePlaceholdersSettled: () => (
      isAttachmentScopeActive() ? waitForPastePlaceholders() : Promise.resolve()
    ),
    hasPastePlaceholders: () => isAttachmentScopeActive() && getPastePlaceholderTotal() > 0,
    getPendingUploadCount: () => (isAttachmentScopeActive() ? getPendingSlotCount() : 0),
    hasAttachmentInput: () => isAttachmentScopeActive() && (pickerBusyRef.current || getPendingSlotCount() > 0),
  };
}
