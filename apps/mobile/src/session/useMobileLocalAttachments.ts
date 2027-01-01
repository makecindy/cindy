import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { retainComposerAttachmentFile } from './durableOutboxFiles';
import { createSessionUploadDraftStore, isUploadScopeCurrent, watchCompletedUploadScopes, type SessionUploadScope } from './sessionUploadDraft';
import * as ImagePicker from 'expo-image-picker';
import { isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { i18n } from '@/i18n';
import { AttachmentCopyError, attachmentFailureDiagnostic, attachmentFailureMessage, attachmentUploadFailureKey } from '@/session/attachmentUploadFailure';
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
  getSentAttachmentThumbUri,
} from '@/session/sentAttachmentThumbStore';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { StagedComposerAttachment } from './syncedComposerDraftStore';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { recordMediaUploadFailureDiagnostic } from '@/debug/structuredDiagnosticEvents';

export interface UseMobileLocalAttachmentsOptions {
  upload?: MobileLocalAttachmentUploadDeps['upload'];
  attachmentScopeKey?: string;
  draftOwner?: SessionUploadScope['owner'];
  keepUploadsOnLeave?: () => boolean;
  deferCompletedUploads?: () => boolean;
  deviceId?: string;
  getAccessToken: () => Promise<string | null>;
  getAttachmentCount: () => number;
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

async function readPickedFileSize(uri: string, reported: number | null | undefined): Promise<number | null> {
  const fallback = typeof reported === 'number' && Number.isFinite(reported) && reported > 0 ? reported : 0;
  try {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists || info.isDirectory) return null;
    return typeof info.size === 'number' && Number.isFinite(info.size) && info.size > 0 ? info.size : fallback;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    mobileDebugLog('warn', 'files', 'picked file size unavailable', {
      stage: 'stat', code: typeof code === 'string' && /^ERR_[A-Z0-9_]{1,60}$/.test(code) ? code : 'UNKNOWN',
    });
    return fallback;
  }
}

export interface UseMobileLocalAttachmentsResult {
  canKeepUploadDraft: () => boolean;
  getUploadPreview: MobileLocalAttachmentUploadController['claimableTasks'];
  beginOutboxAttachmentHandoff: () => Promise<ReturnType<MobileLocalAttachmentUploadController['beginHandoff']>>;
  insertUploadedAttachment: (current: RemoteSerializedAttachment[], attachment: RemoteSerializedAttachment) => RemoteSerializedAttachment[];
  getUploadedSource: (id: string) => MobileLocalAttachmentUploadCandidate | undefined;
  getUploadedIncomingShareOrder: (id: string) => MobileLocalAttachmentUploadCandidate['incomingShareOrder'];
  takeUploadedSource: (id: string) => StagedComposerAttachment | undefined;
  deliverCompletedUploads: () => void;
  getUploadedAttachmentId: (localId: string) => string | undefined;
  releaseUploadedSources: (ids: readonly string[]) => void;
  pendingUploads: readonly PendingLocalAttachmentUpload[];
  pastePlaceholderCount: number;
  imageSelectionRevision: number;
  beginPastePlaceholders: (count: number) => void;
  failPastePlaceholders: () => void;
  addImages: (source: 'library' | 'camera') => Promise<void>;
  addDocument: () => Promise<void>;
  addPastedImages: (uris: string[]) => Promise<void>;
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
  watchForNewAttachments: (getAttachments: () => readonly Pick<RemoteSerializedAttachment, 'id'>[]) => () => boolean;
}

function createUploadBatch(upload: UseMobileLocalAttachmentsOptions['upload']) {
  let listener: {
    optionsRef: { current: UseMobileLocalAttachmentsOptions };
    setPendingUploads: (value: readonly PendingLocalAttachmentUpload[]) => void;
  } | undefined;
  let pending: readonly PendingLocalAttachmentUpload[] = [];
  let failure: { id: string; message: string } | undefined;
  let detachedTokenProvider: UseMobileLocalAttachmentsOptions['getAccessToken'] | undefined;
  let disposed = false;
  const waiting: Parameters<UseMobileLocalAttachmentsOptions['onUploaded']>[] = [];
  const attachmentScopeGenerationRef = { current: 0 };
  const getToken = () => listener?.optionsRef.current.getAccessToken() ?? detachedTokenProvider?.() ?? Promise.resolve(null);
  const pastedImageLocalUris = new Set<string>();
  const deferredCleanupEntries = new Map<string, {
    uris: readonly string[];
    cleanup: (uris: readonly string[]) => Promise<void>;
  }>();
  const cleanupPastedImageLocalUris = async (uris: readonly string[]): Promise<void> => {
    await deleteLocalUris(uris);
    for (const uri of uris) pastedImageLocalUris.delete(uri);
  };
  const uploadedSources = new Map<string, MobileLocalAttachmentUploadCandidate & { localId: string }>();
  const stagingUris = new Set<string>();
  const stagingOwner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const controller = createMobileLocalAttachmentUploadController({
    preprocess: preprocessMobileImageForUpload,
    statSize: statMobileAttachmentFileSize,
    assertSize: (size, candidate) => {
      if (candidate.kind === 'image') assertMobileImageSize(size);
      else assertMobileDocumentSize(size);
    },
    upload: upload ?? ((candidate, fileUri, opts) => uploadMobileAttachmentFromFile(candidate, fileUri, { ...opts, sharedTaskId: candidate.sharedTaskId, deviceId: candidate.deviceId })),
    discard: (attachment, token) => discardMobileUploadedAttachment(attachment, {
      getToken: () => token === undefined ? getToken() : Promise.resolve(token),
    }),
    onPendingChange: (next) => {
      pending = next;
      listener?.setPendingUploads(next);
      if (failure && !next.some(item => item.localId === failure?.id && item.failed)) failure = undefined;
    },
    onUploaded: async (attachment, candidate, uploadedUri, localId, localUris, isActive) => {
      const optionsRef = listener?.optionsRef;
      const candidateScopeKey = candidate.attachmentScopeKey;
      if (optionsRef && candidateScopeKey != null && (
        optionsRef.current.attachmentScopeKey !== candidateScopeKey
        || candidate.attachmentScopeGeneration !== attachmentScopeGenerationRef.current
      )) {
        if (!isActive()) return;
        discardMobileUploadedAttachment(attachment, { getToken });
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
      const stageUri = await retainComposerAttachmentFile(stagingOwner, attachment.id, uploadedUri, attachment.size)
        .catch((cause: unknown) => { throw new AttachmentCopyError(i18n.t('composer.upload.copyFailed'), { cause }); });
      stagingUris.add(stageUri);
      if (!isActive()) {
        await FileSystem.deleteAsync(stageUri, { idempotent: true });
        stagingUris.delete(stageUri);
        if (candidate.cleanupLocalUris) void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        return;
      }
      uploadedSources.set(attachment.id, {
        ...candidate, localId, uri: stageUri, name: attachment.name, mimeType: attachment.mimeType,
        size: attachment.size, resolve: undefined, skipPreprocess: true, cleanupLocalUris: undefined,
        onAbandoned: undefined, onConsumed: undefined,
      });
      if (listener && !listener.optionsRef.current.deferCompletedUploads?.()) {
        listener.optionsRef.current.onUploaded(attachment, deliveredCandidate, localId);
      } else {
        waiting.push([attachment, deliveredCandidate, localId]);
      }
      if (candidate.cleanupLocalUris) {
        if (candidate.kind === 'file' || deliveredCandidate.uri !== candidate.uri) {
          void candidate.cleanupLocalUris(localUris).catch(() => undefined);
        } else {
          deferredCleanupEntries.set(attachment.id, { uris: localUris, cleanup: candidate.cleanupLocalUris });
        }
      }
    },
    onFailed: (err, localId, candidate, at) => {
      const optionsRef = listener?.optionsRef;
      const candidateScopeKey = candidate.attachmentScopeKey;
      if (optionsRef && candidateScopeKey != null && (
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
          at,
        });
      }
      const message = attachmentUploadFailureKey(err) === 'composer.upload.interrupted'
        && (!optionsRef || (optionsRef.current.draftOwner && optionsRef.current.keepUploadsOnLeave?.()))
        ? i18n.t('composer.attachments.uploadFailed', { name: candidate.name })
        : attachmentFailureMessage(err, (key) => i18n.t(key));
      failure = { id: localId, message };
      optionsRef?.current.onError(message, { uploadLocalId: localId });
    },
    isRetryableError: isAutoRecoveringRemoteError,
  });

  function dispose(discardOrphans = false) {
    if (disposed) return;
    disposed = true;
    listener = undefined;
    for (const [attachment, candidate, localId] of waiting) {
      if (pending.some(upload => upload.localId === localId)) continue;
      try { candidate.onAbandoned?.(); } catch { }
      if (discardOrphans && detachedTokenProvider) {
        discardMobileUploadedAttachment(attachment, { getToken: detachedTokenProvider });
      }
    }
    detachedTokenProvider = undefined;
    waiting.length = 0;
    controller.dispose();
    const deferredCleanups = [...deferredCleanupEntries.values()];
    deferredCleanupEntries.clear();
    for (const entry of deferredCleanups) {
      const releasable = entry.uris.filter((uri) => !controller.isRetainingUri(uri));
      if (releasable.length > 0) void entry.cleanup(releasable).catch(() => undefined);
    }
    const pastedUris = [...pastedImageLocalUris].filter((uri) => !controller.isRetainingUri(uri));
    void deleteLocalUris([...stagingUris]);
    stagingUris.clear();
    uploadedSources.clear();
    pastedImageLocalUris.clear();
    if (pastedUris.length > 0) void deleteLocalUris(pastedUris);
  }

  return {
    controller, uploadedSources, pastedImageLocalUris, stagingUris,
    deferredCleanupEntries, cleanupPastedImageLocalUris, attachmentScopeGenerationRef,
    dispose, waitForIdle: controller.waitForIdle,
    isDisposed: () => disposed,
    hasDraft: () => pending.some(item => !item.failed) || waiting.length > 0,
    attach(next: NonNullable<typeof listener>) {
      listener = next;
      detachedTokenProvider = undefined;
      if (pending.length) next.setPendingUploads(pending);
      if (failure) next.optionsRef.current.onError(failure.message, { uploadLocalId: failure.id });
    },
    detach() {
      detachedTokenProvider = listener?.optionsRef.current.getAccessToken;
      listener = undefined;
    },
    deliverCompleted() {
      if (!listener || !waiting.length || listener.optionsRef.current.deferCompletedUploads?.()) return;
      for (const args of waiting.splice(0)) listener.optionsRef.current.onUploaded(...args);
    },
  };
}

const drafts = createSessionUploadDraftStore<ReturnType<typeof createUploadBatch>>();

export function useMobileLocalAttachments(
  options: UseMobileLocalAttachmentsOptions,
): UseMobileLocalAttachmentsResult {
  const { t } = useTranslation();
  const [pendingUploads, setPendingUploads] = useState<readonly PendingLocalAttachmentUpload[]>([]);
  const pickerBusyRef = useRef(false);
  const disposedRef = useRef(false);
  const [pastePlaceholderCount, setPastePlaceholderCount] = useState(0);
  const [imageSelectionRevision, setImageSelectionRevision] = useState(0);
  const pastePlaceholderBatchesRef = useRef<number[]>([]);
  const pastePlaceholdersBegunRef = useRef(0);
  const pastePlaceholderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pastePlaceholderWaitersRef = useRef<(() => void)[]>([]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [batch, setBatch] = useState(() => createUploadBatch(options.upload));
  const batchRef = useRef(batch);
  const { controller, uploadedSources, pastedImageLocalUris, stagingUris,
    deferredCleanupEntries, cleanupPastedImageLocalUris, attachmentScopeGenerationRef } = batch;
  const [scope] = useState(() => options.draftOwner && options.deviceId && options.attachmentScopeKey
    ? { owner: options.draftOwner, deviceId: options.deviceId, sessionId: options.attachmentScopeKey }
    : undefined);
  const canKeepUploadDraft = useCallback(() => {
    const latest = optionsRef.current;
    return !!scope && isUploadScopeCurrent(scope) && latest.draftOwner === scope.owner
      && latest.attachmentScopeKey === scope.sessionId && latest.deviceId === scope.deviceId
      && !!latest.keepUploadsOnLeave?.() && batchRef.current.hasDraft();
  }, [scope]);
  useLayoutEffect(() => {
    const active = (scope && drafts.take(scope)) ?? (batchRef.current.isDisposed()
      ? createUploadBatch(optionsRef.current.upload) : batchRef.current);
    if (active !== batchRef.current) {
      batchRef.current.dispose();
      batchRef.current = active;
      setBatch(active);
    }
    disposedRef.current = false;
    active.attach({ optionsRef, setPendingUploads });
    return () => {
      disposedRef.current = true;
      if (scope && canKeepUploadDraft()) {
        active.detach();
        if (drafts.keep(scope, active)) return;
      }
      active.dispose();
    };
  }, [scope, canKeepUploadDraft]);
  useLayoutEffect(() => { batch.deliverCompleted(); }, [batch]);

  const attachmentScopeKey = options.attachmentScopeKey;
  const attachmentScopeGeneration = attachmentScopeGenerationRef.current;
  const isAttachmentScopeActive = () => !disposedRef.current && (attachmentScopeKey == null || (
    optionsRef.current.attachmentScopeKey === attachmentScopeKey
    && attachmentScopeGenerationRef.current === attachmentScopeGeneration
  ));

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
    pastePlaceholdersBegunRef.current += count;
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

  const discardAllPendingUploads = useCallback(() => {
    controller.removeAll();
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
  }, [attachmentScopeGeneration, attachmentScopeGenerationRef, attachmentScopeKey, discardAllPendingUploads]);

  const enqueueUploads = (
    candidates: readonly MobileLocalAttachmentUploadCandidate[],
    opts: Parameters<MobileLocalAttachmentUploadController['enqueue']>[1],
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
    if (pastePlaceholderTimerRef.current) {
      clearTimeout(pastePlaceholderTimerRef.current);
      pastePlaceholderTimerRef.current = null;
    }
    flushPastePlaceholderWaiters();
  }, []);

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
        .map((asset, index): MobileLocalAttachmentUploadCandidate => {
          if (asset.type !== 'video') return { kind: 'image', ...buildMobileImageAttachmentCandidate(asset, index) };
          const uri = asset.uri.trim();
          if (!uri) throw new Error(t('composer.upload.noFileRead'));
          return { kind: 'file', uri,
            name: asset.fileName?.trim() || uri.split('/').pop()?.split(/[?#]/)[0] || `video-${index + 1}`,
            size: asset.fileSize ?? 0, mimeType: asset.mimeType || undefined };
        })
        .map((candidate) => candidate.resolve ? candidate : {
          ...candidate,
          resolve: async () => ({ size: await readPickedFileSize(candidate.uri, candidate.size) ?? candidate.size }),
        });
      if (candidates.length === 0 || !isAttachmentScopeActive()) return;
      enqueueUploads(candidates, { token: optionsRef.current.getAccessToken() });
      unclaimedPickerUris = unclaimedPickerUris.slice(limit);
      optionsRef.current.onPicked?.();
    } catch (error) {
      if (!isAttachmentScopeActive()) return;
      const diagnostic = attachmentFailureDiagnostic(error, key => i18n.t(key));
      const alreadyLocalized = error instanceof Error && (
        ['composer.upload.noFileRead', 'composer.upload.noImageRead'] as const
      ).some(key => error.message === i18n.t(key) || error.message === t(key));
      if (diagnostic.report && !alreadyLocalized) {
        recordMediaUploadFailureDiagnostic({ error: diagnostic.error, uploadKind: 'image', stage: 'composer', at: { phase: 'source' } });
      }
      optionsRef.current.onError(attachmentFailureMessage(
        error,
        key => t(key),
        diagnostic.report && !alreadyLocalized ? 'composer.upload.noFileRead' : undefined,
      ));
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
      const pickerStarted = performance.now();
      const picked = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: false,
      });
      const pickedAt = performance.now();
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
      const size = await readPickedFileSize(uri, asset.size);
      if (size === null) {
        optionsRef.current.onError(t('composer.upload.noFileRead'));
        return;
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
      }], { token: optionsRef.current.getAccessToken(), picker: { pickedAt, ms: Math.round(pickedAt - pickerStarted) } });
      unclaimedPickerUris = unclaimedPickerUris.slice(1);
      optionsRef.current.onPicked?.();
    } catch (error) {
      if (!isAttachmentScopeActive()) return;
      const diagnostic = attachmentFailureDiagnostic(error, key => i18n.t(key));
      if (diagnostic.report) {
        recordMediaUploadFailureDiagnostic({ error: diagnostic.error, uploadKind: 'file', stage: 'composer', at: { phase: 'source' } });
      }
      optionsRef.current.onError(attachmentFailureMessage(error, key => t(key), 'composer.upload.noFileRead'));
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
    for (const uri of ownedUris) pastedImageLocalUris.add(uri);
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
      if (isAttachmentScopeActive()) optionsRef.current.onError(attachmentFailureMessage(err, (key) => t(key)));
    }
  };

  return {
    canKeepUploadDraft,
    getUploadPreview: controller.claimableTasks,
    beginOutboxAttachmentHandoff: async () => {
      for (;;) {
        await controller.waitForDelivering();
        if (disposedRef.current) throw new Error(i18n.t('composer.upload.cancelled'));
        try { return controller.beginHandoff(); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'ATTACHMENT_DELIVERING') throw error;
        }
      }
    },
    insertUploadedAttachment: (current, attachment) => {
      const order = uploadedSources.get(attachment.id)?.incomingShareOrder;
      if (!order) return [...current, attachment];
      let position = current.length;
      for (let i = 0; i < current.length; i++) {
        const other = uploadedSources.get(current[i].id)?.incomingShareOrder;
        if (other?.batchId !== order.batchId) continue;
        position = i + 1;
        if (other.index > order.index) { position = i; break; }
      }
      return [...current.slice(0, position), attachment, ...current.slice(position)];
    },
    getUploadedSource: (id) => {
      const source = uploadedSources.get(id);
      return source && stagingUris.has(source.uri) ? source : undefined;
    },
    getUploadedIncomingShareOrder: (id) => uploadedSources.get(id)?.incomingShareOrder,
    takeUploadedSource: (id) => {
      watchCompletedUploadScopes();
      const candidate = uploadedSources.get(id);
      if (!candidate || !stagingUris.delete(candidate.uri)) return undefined;
      let references = 1;
      const release = () => {
        references -= 1;
        if (references === 0) void deleteLocalUris([candidate.uri]);
      };
      return {
        candidate,
        retain: () => { references += 1; return release; },
        release,
      };
    },
    deliverCompletedUploads: batch.deliverCompleted,
    getUploadedAttachmentId: (localId) => [...uploadedSources].find(([, source]) => source.localId === localId)?.[0],
    releaseUploadedSources: (ids) => {
      for (const id of ids) {
        const deferred = deferredCleanupEntries.get(id);
        if (deferred) {
          deferredCleanupEntries.delete(id);
          const releasable = deferred.uris.filter((uri) => !controller.isRetainingUri(uri));
          if (releasable.length > 0) void deferred.cleanup(releasable).catch(() => undefined);
        }
        const source = uploadedSources.get(id);
        if (!source) continue;
        uploadedSources.delete(id);
        if (stagingUris.delete(source.uri)) void deleteLocalUris([source.uri]);
      }
    },
    pendingUploads,
    pastePlaceholderCount,
    imageSelectionRevision,
    beginPastePlaceholders,
    failPastePlaceholders,
    addImages,
    addDocument,
    addPastedImages,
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
    watchForNewAttachments: (getAttachments) => {
      const currentKeys = () => new Set([
        ...getAttachments().map(({ id }) => uploadedSources.get(id)?.localId ?? id),
        ...controller.claimableTasks().map(({ localId }) => localId),
      ]);
      const initialKeys = currentKeys();
      const initialBegun = pastePlaceholdersBegunRef.current;
      return () => (
        [...currentKeys()].some((key) => !initialKeys.has(key))
        || pastePlaceholdersBegunRef.current > initialBegun
      );
    },
  };
}
