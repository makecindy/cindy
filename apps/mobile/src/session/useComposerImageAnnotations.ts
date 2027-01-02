import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { parseBase64DataUrl } from '@cindy/maker-shared';
import { summarizeAnnotationRegions } from '@cindy/maker-shared/image-annotation';
import { useAnnotationBurnIn } from '@/session/AnnotationBurnInWebView';
import {
  annotationBurnedFileName,
  imageMimeForUriFallback,
  isAnnotationBurnSourceResultUsable,
  isDirectSendableImageMime,
  planAnnotationBurnSource,
  sniffImageMimeFromBase64,
  type AnnotationBurnSourcePlan,
  type AnnotationStroke,
} from '@/session/imageAnnotationModel';
import { MOBILE_MAX_ATTACHMENTS } from '@/session/attachments';
import type { ImageLightboxAnnotationConfig } from '@/session/ImageLightbox';
import type {
  MobileLocalAttachmentUploadCandidate,
} from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';
import {
  discardComposerAnnotationSnapshot,
  type ComposerAnnotationAttachmentSnapshot,
  type ComposerAnnotationEditMeta,
} from '@/session/composerAnnotationSnapshot';

export { discardComposerAnnotationSnapshot, type ComposerAnnotationAttachmentSnapshot };

const ANNOTATION_SOURCE_MAX_BYTES = 30 * 1024 * 1024;

type AnnotationEditMeta = ComposerAnnotationEditMeta;

export interface UseComposerImageAnnotationsOptions {
  getAccessToken: () => Promise<string | null>;
  enqueueUploads: (
    candidates: readonly MobileLocalAttachmentUploadCandidate[],
    opts: { token: string | Promise<string | null> },
  ) => void;
  removeAttachment: (attachmentId: string) => void;
  getRemainingAttachmentSlots: () => number;
  getAttachment?: (attachmentId: string) => RemoteSerializedAttachment | undefined;
}

export interface AnnotationSourceSizeHint {
  naturalWidth?: number;
  naturalHeight?: number;
}

export interface UseComposerImageAnnotationsResult {
  host: ReturnType<typeof useAnnotationBurnIn>['host'];
  decorateUploadedAttachment: (
    attachment: RemoteSerializedAttachment,
    candidate: MobileLocalAttachmentUploadCandidate,
  ) => RemoteSerializedAttachment;
  chatAnnotation: ImageLightboxAnnotationConfig;
  trayAnnotation: ImageLightboxAnnotationConfig;
  trayImageSourceUri: (attachmentId: string, previewUri: string) => string;
  submitExternalAnnotation: (
    displayUri: string,
    strokes: AnnotationStroke[],
    mimeType?: string,
    sizeHint?: AnnotationSourceSizeHint,
  ) => Promise<void>;
  forgetAttachment: (attachmentId: string) => void;
  forgetAllAttachments: () => void;
  detachAttachments: (attachmentIds: ReadonlySet<string>) => ComposerAnnotationAttachmentSnapshot;
  restoreAttachments: (snapshot: ComposerAnnotationAttachmentSnapshot | undefined) => void;
}

const ANNOTATION_SRC_DIR = 'annotation-src';
const ANNOTATION_BURNED_DIR = 'annotation-burned';

interface PendingUploadRegistration {
  files: string[];
  replacesAttachmentId?: string;
}

async function runAnnotationBurnSourcePlan(
  uri: string,
  plan: AnnotationBurnSourcePlan,
): Promise<{ uri: string; width: number; height: number }> {
  const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
  const context = ImageManipulator.manipulate(uri);
  try {
    if (plan.resize) context.resize(plan.resize);
    const rendered = await context.renderAsync();
    try {
      const saved = await rendered.saveAsync({
        compress: plan.compress,
        format: plan.format === 'jpeg' ? SaveFormat.JPEG : SaveFormat.PNG,
      });
      return { uri: saved.uri, width: saved.width, height: saved.height };
    } finally {
      rendered.release();
    }
  } finally {
    context.release();
  }
}

function positiveHintDimension(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

export function annotationRegionsForUpload(
  annotation: { strokes: readonly AnnotationStroke[]; baseAnnotated?: boolean } | undefined,
): Pick<RemoteSerializedAttachment, 'annotationRegions'> {
  if (!annotation || annotation.baseAnnotated) return {};
  const regions = summarizeAnnotationRegions(annotation.strokes);
  return regions.length > 0 ? { annotationRegions: regions } : {};
}

function extForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === 'image/png') return 'png';
  if (lower === 'image/gif') return 'gif';
  if (lower === 'image/webp') return 'webp';
  return 'jpg';
}


async function ensureDir(dir: string): Promise<void> {
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
}

export function useComposerImageAnnotations(
  options: UseComposerImageAnnotationsOptions,
): UseComposerImageAnnotationsResult {
  const { t } = useTranslation();
  const { burnIn, acquireWarm, host } = useAnnotationBurnIn();
  const metaRef = useRef<Map<string, AnnotationEditMeta>>(new Map());
  const generatedFilesRef = useRef<Map<string, string[]>>(new Map());
  const detachedFilesRef = useRef<Set<string>>(new Set());
  const pendingUploadsRef = useRef<Map<string, PendingUploadRegistration>>(new Map());
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const srcDir = `${FileSystem.cacheDirectory}${ANNOTATION_SRC_DIR}/`;
  const burnedDir = `${FileSystem.cacheDirectory}${ANNOTATION_BURNED_DIR}/`;

  const fileSeqRef = useRef(0);
  const nextFileTag = useCallback(() => {
    fileSeqRef.current += 1;
    return Date.now() * 1000 + fileSeqRef.current;
  }, []);

  const isHookGeneratedFile = useCallback(
    (uri: string) => uri.startsWith(srcDir) || uri.startsWith(burnedDir),
    [srcDir, burnedDir],
  );

  const deleteUnreferencedFiles = useCallback((
    files: readonly string[],
    extraKeep: readonly string[] = [],
  ) => {
    for (const file of files) {
      let referenced = extraKeep.includes(file);
      if (!referenced) {
        for (const list of generatedFilesRef.current.values()) {
          if (list.includes(file)) {
            referenced = true;
            break;
          }
        }
      }
      if (!referenced) {
        for (const registration of pendingUploadsRef.current.values()) {
          if (registration.files.includes(file)) {
            referenced = true;
            break;
          }
        }
      }
      if (!referenced) void FileSystem.deleteAsync(file, { idempotent: true }).catch(() => undefined);
    }
  }, []);

  const hasPendingReplacement = useCallback((attachmentId: string) => {
    for (const registration of pendingUploadsRef.current.values()) {
      if (registration.replacesAttachmentId === attachmentId) return true;
    }
    return false;
  }, []);

  const prepareBurnSource = useCallback(async (
    source: { fileUri: string; mimeType: string },
    sizeHint: AnnotationSourceSizeHint | undefined,
  ): Promise<{
    fileUri: string;
    mimeType: string;
    strokeSpace?: { width: number; height: number };
    tempUri?: string;
  }> => {
    const original = { fileUri: source.fileUri, mimeType: source.mimeType };
    const hint = {
      width: positiveHintDimension(sizeHint?.naturalWidth),
      height: positiveHintDimension(sizeHint?.naturalHeight),
    };
    const plan = planAnnotationBurnSource({
      mimeType: source.mimeType,
      platformOS: Platform.OS,
      naturalWidth: hint.width,
      naturalHeight: hint.height,
    });
    if (!plan) return original;
    try {
      const result = await runAnnotationBurnSourcePlan(source.fileUri, plan);
      const info = await FileSystem.getInfoAsync(result.uri).catch(() => null);
      const resultSize = info?.exists && typeof info.size === 'number' && Number.isFinite(info.size)
        ? info.size
        : 0;
      if (
        !isAnnotationBurnSourceResultUsable(plan, result, hint)
        || !(resultSize > 0)
        || resultSize > ANNOTATION_SOURCE_MAX_BYTES
      ) {
        void FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
        return original;
      }
      return {
        fileUri: result.uri,
        mimeType: plan.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        ...(plan.strokeSpace ? { strokeSpace: plan.strokeSpace } : {}),
        tempUri: result.uri,
      };
    } catch {
      return original;
    }
  }, []);

  const finalizeSource = useCallback(async (
    fileUri: string,
    fallbackMime: string,
  ): Promise<{ fileUri: string; mimeType: string; size: number }> => {
    const info = await FileSystem.getInfoAsync(fileUri);
    const size = info.exists && typeof info.size === 'number' && Number.isFinite(info.size)
      ? info.size
      : 0;
    if (size > ANNOTATION_SOURCE_MAX_BYTES) {
      throw new Error(t('composer.upload.imageTooLargeSend', { size: Math.round(ANNOTATION_SOURCE_MAX_BYTES / 1024 / 1024) }));
    }
    const head = await FileSystem.readAsStringAsync(fileUri, {
      encoding: FileSystem.EncodingType.Base64,
      length: 16,
      position: 0,
    }).catch(() => '');
    return { fileUri, mimeType: sniffImageMimeFromBase64(head) ?? fallbackMime, size };
  }, [t]);

  const materializeSource = useCallback(async (
    displayUri: string,
    mimeTypeHint: string | undefined,
    unclaimedFiles: Set<string>,
  ): Promise<{ fileUri: string; mimeType: string; size: number }> => {
    const reserveCopy = (mimeType: string) => {
      const uri = `${srcDir}src-${nextFileTag()}.${extForMime(mimeType)}`;
      unclaimedFiles.add(uri);
      return uri;
    };
    const dataMatch = parseBase64DataUrl(displayUri, /^data:(image\/[a-z0-9+.-]+);base64$/i);
    if (dataMatch) {
      const mimeType = dataMatch.header[1].toLowerCase();
      await ensureDir(srcDir);
      const fileUri = reserveCopy(mimeType);
      await FileSystem.writeAsStringAsync(fileUri, dataMatch.payload, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return finalizeSource(fileUri, mimeType);
    }
    const mimeType = (mimeTypeHint?.toLowerCase().startsWith('image/') ? mimeTypeHint.toLowerCase() : null)
      ?? imageMimeForUriFallback(displayUri);
    if (displayUri.startsWith('file://')) {
      if (displayUri.startsWith(srcDir)) return finalizeSource(displayUri, mimeType);
      await ensureDir(srcDir);
      const fileUri = reserveCopy(mimeType);
      await FileSystem.copyAsync({ from: displayUri, to: fileUri });
      return finalizeSource(fileUri, mimeType);
    }
    if (/^https?:\/\//i.test(displayUri)) {
      await ensureDir(srcDir);
      const fileUri = reserveCopy(mimeType);
      const result = await FileSystem.downloadAsync(displayUri, fileUri);
      if (result.status < 200 || result.status >= 300) {
        throw new Error(t('composer.attachments.downloadOriginalFailed', { status: result.status }));
      }
      return finalizeSource(fileUri, mimeType);
    }
    throw new Error(t('composer.attachments.imageNotAnnotatable'));
  }, [srcDir, finalizeSource, nextFileTag, t]);

  const submitAnnotation = useCallback(async (
    displayUri: string,
    strokes: AnnotationStroke[],
    mimeTypeHint: string | undefined,
    replaceAttachmentId: string | null,
    sizeHint?: AnnotationSourceSizeHint,
  ): Promise<void> => {
    const opts = optionsRef.current;
    const unclaimedFiles = new Set<string>();
    try {
      let replaceId = replaceAttachmentId;
      if (replaceId && hasPendingReplacement(replaceId)) {
        throw new Error(t('composer.attachments.replacementPending'));
      }
      const replacedAttachment = replaceId && opts.getAttachment ? opts.getAttachment(replaceId) : undefined;
      if (replaceId && opts.getAttachment && !replacedAttachment) {
        replaceId = null;
      }
      if (!replaceId && opts.getRemainingAttachmentSlots() <= 0) {
        throw new Error(t('composer.upload.maxAttachments', { count: MOBILE_MAX_ATTACHMENTS }));
      }
      const replacedMeta = replaceId ? metaRef.current.get(replaceId) : undefined;
      const baseIsAnnotatedBurn = !!replaceId && (replacedMeta
        ? replacedMeta.baseAnnotated === true
        : replacedAttachment?.annotated === true);
      const sourceInputUri = replacedMeta?.sourceUri ?? displayUri;
      const source = await materializeSource(
        sourceInputUri,
        replacedMeta?.sourceMimeType ?? mimeTypeHint,
        unclaimedFiles,
      );
      const annotation = strokes.length > 0 || baseIsAnnotatedBurn
        ? {
          strokes: strokes.map((s) => ({ points: [...s.points] })),
          sourceUri: source.fileUri,
          sourceMimeType: source.mimeType,
          ...(baseIsAnnotatedBurn ? { baseAnnotated: true } : {}),
        }
        : undefined;
      let candidate: MobileLocalAttachmentUploadCandidate;
      const mustRasterize = !isDirectSendableImageMime(source.mimeType);
      if (strokes.length > 0 || mustRasterize) {
        const burnSource = await prepareBurnSource(source, sizeHint);
        let burned;
        try {
          const base64 = await FileSystem.readAsStringAsync(burnSource.fileUri, {
            encoding: FileSystem.EncodingType.Base64,
          });
          burned = await burnIn({
            base64,
            mimeType: burnSource.mimeType,
            strokes,
            ...(burnSource.strokeSpace ? { strokeSpace: burnSource.strokeSpace } : {}),
          });
        } finally {
          if (burnSource.tempUri) {
            void FileSystem.deleteAsync(burnSource.tempUri, { idempotent: true }).catch(() => undefined);
          }
        }
        await ensureDir(burnedDir);
        const name = strokes.length > 0
          ? annotationBurnedFileName(burned.mimeType, nextFileTag())
          : `image-${nextFileTag()}.${burned.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
        const burnedUri = `${burnedDir}${name}`;
        unclaimedFiles.add(burnedUri);
        await FileSystem.writeAsStringAsync(burnedUri, burned.base64, {
          encoding: FileSystem.EncodingType.Base64,
        });
        const burnedInfo = await FileSystem.getInfoAsync(burnedUri).catch(() => null);
        candidate = {
          kind: 'image',
          uri: burnedUri,
          name,
          size: burnedInfo?.exists && typeof burnedInfo.size === 'number' ? burnedInfo.size : 0,
          width: burned.width > 0 ? burned.width : undefined,
          height: burned.height > 0 ? burned.height : undefined,
          mimeType: burned.mimeType,
          ...(annotation ? { annotation } : {}),
        };
      } else {
        const ext = extForMime(source.mimeType);
        candidate = {
          kind: 'image',
          uri: source.fileUri,
          name: `image-${nextFileTag()}.${ext}`,
          size: source.size,
          mimeType: source.mimeType,
          ...(annotation ? { annotation } : {}),
        };
      }
      if (replaceId) candidate.replacesAttachmentId = replaceId;
      const ownedFiles = [...new Set([candidate.uri, candidate.annotation?.sourceUri]
        .filter((uri): uri is string => !!uri && isHookGeneratedFile(uri)))];
      const registration: PendingUploadRegistration = {
        files: ownedFiles,
        ...(replaceId ? { replacesAttachmentId: replaceId } : {}),
      };
      const registrationKey = candidate.uri;
      pendingUploadsRef.current.set(registrationKey, registration);
      candidate.onAbandoned = () => {
        if (pendingUploadsRef.current.get(registrationKey) !== registration) return;
        pendingUploadsRef.current.delete(registrationKey);
        deleteUnreferencedFiles(registration.files);
      };
      for (const file of ownedFiles) unclaimedFiles.delete(file);
      try {
        opts.enqueueUploads([candidate], { token: opts.getAccessToken() });
      } catch (error) {
        candidate.onAbandoned();
        throw error;
      }
    } catch (err) {
      Alert.alert(t('composer.attachments.annotationSaveFailed'), err instanceof Error && err.message ? err.message : t('composer.attachments.tryAgain'));
      throw err;
    } finally {
      if (unclaimedFiles.size > 0) deleteUnreferencedFiles([...unclaimedFiles]);
    }
  }, [
    materializeSource,
    prepareBurnSource,
    burnIn,
    burnedDir,
    nextFileTag,
    isHookGeneratedFile,
    deleteUnreferencedFiles,
    hasPendingReplacement,
    t,
  ]);

  const decorateUploadedAttachment = useCallback((
    attachment: RemoteSerializedAttachment,
    candidate: MobileLocalAttachmentUploadCandidate,
  ): RemoteSerializedAttachment => {
    const pending = pendingUploadsRef.current.get(candidate.uri);
    pendingUploadsRef.current.delete(candidate.uri);
    const ownedFiles = pending?.files ?? [candidate.uri, candidate.annotation?.sourceUri]
      .filter((uri): uri is string => !!uri && isHookGeneratedFile(uri));
    if (candidate.replacesAttachmentId) {
      const oldId = candidate.replacesAttachmentId;
      const oldFiles = generatedFilesRef.current.get(oldId) ?? [];
      generatedFilesRef.current.delete(oldId);
      metaRef.current.delete(oldId);
      optionsRef.current.removeAttachment(oldId);
      deleteUnreferencedFiles(oldFiles, ownedFiles);
    }
    if (ownedFiles.length > 0) generatedFilesRef.current.set(attachment.id, ownedFiles);
    if (!candidate.annotation) return attachment;
    metaRef.current.set(attachment.id, {
      strokes: candidate.annotation.strokes,
      sourceUri: candidate.annotation.sourceUri,
      sourceMimeType: candidate.annotation.sourceMimeType,
      ...(candidate.annotation.baseAnnotated ? { baseAnnotated: true } : {}),
    });
    return { ...attachment, annotated: true, ...annotationRegionsForUpload(candidate.annotation) };
  }, [isHookGeneratedFile, deleteUnreferencedFiles]);

  const chatAnnotation = useMemo<ImageLightboxAnnotationConfig>(() => ({
    submitLabel: t('composer.attachments.sendToChat'),
    allowDirectSubmit: true,
    prewarm: acquireWarm,
    onSubmit: (_image, displayUri, strokes, context) =>
      submitAnnotation(displayUri, strokes, context.mimeType, null, context),
  }), [submitAnnotation, acquireWarm, t]);

  const trayAnnotation = useMemo<ImageLightboxAnnotationConfig>(() => ({
    submitLabel: t('composer.attachments.save'),
    initialStrokesFor: (image) => metaRef.current.get(image.key)?.strokes,
    annotationBlockedReason: (image) => (
      hasPendingReplacement(image.key) ? t('composer.attachments.replacementPending') : undefined
    ),
    prewarm: acquireWarm,
    onSubmit: (image, displayUri, strokes, context) =>
      submitAnnotation(displayUri, strokes, context.mimeType, image.key, context),
  }), [submitAnnotation, hasPendingReplacement, acquireWarm, t]);

  const submitExternalAnnotation = useCallback(
    (displayUri: string, strokes: AnnotationStroke[], mimeType?: string, sizeHint?: AnnotationSourceSizeHint) =>
      submitAnnotation(displayUri, strokes, mimeType, null, sizeHint),
    [submitAnnotation],
  );

  const trayImageSourceUri = useCallback((attachmentId: string, previewUri: string): string => {
    return metaRef.current.get(attachmentId)?.sourceUri ?? previewUri;
  }, []);

  const forgetAttachment = useCallback((attachmentId: string) => {
    metaRef.current.delete(attachmentId);
    const files = generatedFilesRef.current.get(attachmentId);
    if (!files) return;
    generatedFilesRef.current.delete(attachmentId);
    deleteUnreferencedFiles(files);
  }, [deleteUnreferencedFiles]);

  const detachAttachments = useCallback((
    attachmentIds: ReadonlySet<string>,
  ): ComposerAnnotationAttachmentSnapshot => {
    const meta: Record<string, AnnotationEditMeta> = {};
    const generatedFiles: Record<string, string[]> = {};
    for (const id of attachmentIds) {
      const entryMeta = metaRef.current.get(id);
      if (entryMeta) {
        meta[id] = entryMeta;
        metaRef.current.delete(id);
      }
      const entryFiles = generatedFilesRef.current.get(id);
      if (entryFiles) {
        generatedFiles[id] = [...entryFiles];
        generatedFilesRef.current.delete(id);
        for (const file of entryFiles) detachedFilesRef.current.add(file);
      }
    }
    return { meta, generatedFiles };
  }, []);

  const restoreAttachments = useCallback((
    snapshot: ComposerAnnotationAttachmentSnapshot | undefined,
  ) => {
    if (!snapshot) return;
    for (const [id, entryMeta] of Object.entries(snapshot.meta)) {
      metaRef.current.set(id, entryMeta);
    }
    for (const [id, entryFiles] of Object.entries(snapshot.generatedFiles)) {
      generatedFilesRef.current.set(id, [...entryFiles]);
    }
  }, []);

  const forgetAllAttachments = useCallback(() => {
    const allFiles = [...generatedFilesRef.current.values()].flat();
    const keepFiles = [...detachedFilesRef.current];
    detachedFilesRef.current.clear();
    generatedFilesRef.current.clear();
    metaRef.current.clear();
    deleteUnreferencedFiles(allFiles, keepFiles);
  }, [deleteUnreferencedFiles]);

  return useMemo(() => ({
    host,
    decorateUploadedAttachment,
    chatAnnotation,
    trayAnnotation,
    trayImageSourceUri,
    submitExternalAnnotation,
    forgetAttachment,
    forgetAllAttachments,
    detachAttachments,
    restoreAttachments,
  }), [
    host,
    decorateUploadedAttachment,
    chatAnnotation,
    trayAnnotation,
    trayImageSourceUri,
    submitExternalAnnotation,
    forgetAttachment,
    forgetAllAttachments,
    detachAttachments,
    restoreAttachments,
  ]);
}
