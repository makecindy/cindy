import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  cleanupRemovedCachedImage,
  type AttachmentRejection,
} from '@/hooks/useAttachments';
import {
  SUPPORTED_IMAGE_EXTS,
  extractExt,
  getMimeType,
  type AttachedFile,
} from '@/lib/fileTypes';
import {
  PEEK_BYTES,
  base64ToUint8Array,
  inferFileType,
} from '@/lib/fileTypeInference';
import { createLogger } from '@/lib/logger';
import { resolveClipboardImageBytes } from '@/lib/clipboardImage';
import { toast } from '@/lib/toast';

const log = createLogger('QuestionImageAttachments');

export const MAX_QUESTION_IMAGE_ATTACHMENTS = 20;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.readAsDataURL(blob);
  });
}

function resolveFilePath(file: File): string {
  try {
    const resolved = window.electronAPI?.getFilePath?.(file);
    if (resolved) return resolved;
  } catch {
  }
  return (file as File & { path?: string }).path ?? '';
}

export function extractClipboardImageSources(dataTransfer: DataTransfer | null): {
  filesWithPath: File[];
  blobs: Blob[];
  hasDirectory: boolean;
} {
  const filesWithPath: File[] = [];
  const blobs: Blob[] = [];
  let hasDirectory = false;
  const items = dataTransfer?.items;
  if (!items || items.length === 0) return { filesWithPath, blobs, hasDirectory };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      hasDirectory = true;
      continue;
    }
    const file = item.getAsFile();
    const realPath = file ? resolveFilePath(file) : '';
    if (file && realPath) {
      filesWithPath.push(file);
    } else if (item.type.startsWith('image/') || file?.type.startsWith('image/')) {
      blobs.push(file ?? new Blob([], { type: item.type }));
    }
  }
  return { filesWithPath, blobs, hasDirectory };
}

export interface UseQuestionImageAttachmentsOptions {
  sessionId?: string;
  enabled: boolean;
  initialAttachments?: AttachedFile[];
  onAttachmentsAdded?: (added: readonly AttachedFile[]) => void;
}

export function useQuestionImageAttachments({
  sessionId,
  enabled,
  initialAttachments,
  onAttachmentsAdded,
}: UseQuestionImageAttachmentsOptions) {
  const { t } = useTranslation();
  const [attachments, setAttachments] = useState<AttachedFile[]>(() =>
    initialAttachments?.filter((file) => file.category === 'image') ?? [],
  );
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [rejections, setRejections] = useState<AttachmentRejection[]>([]);
  const mountedRef = useRef(true);
  const onAttachmentsAddedRef = useRef(onAttachmentsAdded);
  onAttachmentsAddedRef.current = onAttachmentsAdded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pushRejections = useCallback((messages: string[]) => {
    if (!mountedRef.current || messages.length === 0) return;
    setRejections((prev) => [
      ...prev,
      ...messages.map((message) => ({ id: crypto.randomUUID(), message })),
    ]);
  }, []);

  const dismissRejection = useCallback((id: string) => {
    setRejections((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearRejections = useCallback(() => {
    setRejections([]);
  }, []);

  const appendAttachments = useCallback((items: AttachedFile[]): AttachedFile[] => {
    if (!mountedRef.current || items.length === 0) return [];
    const current = attachmentsRef.current;
    const knownIds = new Set(current.map((file) => file.id));
    const fresh = items.filter((file) => !knownIds.has(file.id));
    if (fresh.length === 0) return [];
    const remaining = Math.max(0, MAX_QUESTION_IMAGE_ATTACHMENTS - current.length);
    const accepted = fresh.slice(0, remaining);
    const overflow = fresh.slice(remaining);
    if (overflow.length > 0) {
      for (const dropped of overflow) {
        if (!dropped.cacheUrlShared) cleanupRemovedCachedImage(dropped);
      }
      pushRejections([
        t('chat.askUserQuestion.tooManyImages', { max: MAX_QUESTION_IMAGE_ATTACHMENTS }),
      ]);
    }
    if (accepted.length === 0) return [];
    const next = [...current, ...accepted];
    attachmentsRef.current = next;
    setAttachments(next);
    onAttachmentsAddedRef.current?.(accepted);
    return accepted;
  }, [pushRejections, t]);

  const addClipboardImage = useCallback(
    async (
      blob: Blob,
      suggestedName?: string,
      options?: { silentIfEmpty?: boolean },
    ): Promise<boolean> => {
      if (!enabled) return false;
      const silentIfEmpty = options?.silentIfEmpty === true;
      const dataOwner = getDataOwnerGeneration();
      if (!silentIfEmpty) setRejections([]);

      if (attachmentsRef.current.length >= MAX_QUESTION_IMAGE_ATTACHMENTS) {
        if (!silentIfEmpty) {
          pushRejections([
            t('chat.askUserQuestion.tooManyImages', { max: MAX_QUESTION_IMAGE_ATTACHMENTS }),
          ]);
        }
        return false;
      }

      const rawMime = blob.type.toLowerCase();
      if (rawMime && !rawMime.startsWith('image/')) {
        if (!silentIfEmpty) pushRejections([t('chat.askUserQuestion.imageOnlyRejection')]);
        return false;
      }

      const fallbackExt = MIME_TO_EXT[rawMime || 'image/png'] ?? '.png';
      try {
        const resolved = await resolveClipboardImageBytes(blob);
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) return false;
        if (!resolved) {
          if (!silentIfEmpty) {
            pushRejections([
              t('logic.toasts.attachmentReadError', {
                name: suggestedName ?? `image${fallbackExt}`,
                reason: t('logic.fileTypes.fileEmpty'),
              }),
            ]);
          }
          return false;
        }
        if (silentIfEmpty) setRejections([]);

        const mimeType = resolved.mimeType || 'image/png';
        const ext = MIME_TO_EXT[mimeType.toLowerCase()];
        if (!ext) {
          pushRejections([t('chat.askUserQuestion.imageOnlyRejection')]);
          return false;
        }

        const timestamp = Date.now();
        const name = suggestedName || `clipboard-${timestamp}${ext}`;
        const buffer = resolved.buffer;
        const size = buffer.byteLength;

        let cached: { url: string } | null = null;
        const canCacheBuffer = typeof window.electronAPI?.cacheImageFromBuffer === 'function';
        if (sessionId && canCacheBuffer) {
          try {
            cached = await window.electronAPI.cacheImageFromBuffer({
              sessionId,
              buffer,
              mimeType,
              suggestedName: name,
            });
          } catch (err) {
            log.warn('cacheImageFromBuffer failed:', err);
            cached = null;
          }
        }
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) return false;

        if (cached?.url) {
          return appendAttachments([{
            id: crypto.randomUUID(),
            name,
            path: `clipboard://paste-${timestamp}`,
            ext,
            size,
            category: 'image',
            mimeType,
            url: cached.url,
            originalName: name,
          }]).length > 0;
        }

        const base64 = await blobToBase64(resolved.blob);
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) return false;
        if (!base64) {
          pushRejections([
            t('logic.toasts.attachmentReadError', {
              name,
              reason: t('logic.fileTypes.fileEmpty'),
            }),
          ]);
          return false;
        }
        if (sessionId && canCacheBuffer) {
          toast.warning(t('logic.toasts.attachmentLocalCacheFailed'));
        }
        return appendAttachments([{
          id: crypto.randomUUID(),
          name,
          path: `clipboard://paste-${timestamp}`,
          ext,
          size,
          category: 'image',
          mimeType,
          base64,
          originalName: name,
        }]).length > 0;
      } catch (err) {
        if (silentIfEmpty) {
          log.warn('addClipboardImage native fallback probe failed:', err);
          return false;
        }
        pushRejections([
          t('logic.toasts.attachmentPasteFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
        ]);
        return false;
      }
    },
    [appendAttachments, enabled, pushRejections, sessionId, t],
  );

  const addImageFiles = useCallback(
    async (fileList: FileList | readonly File[]): Promise<boolean> => {
      if (!enabled) return false;
      const dataOwner = getDataOwnerGeneration();
      setRejections([]);
      const files = Array.from(fileList);
      if (files.length === 0) return false;

      const added: AttachedFile[] = [];
      const errors: string[] = [];
      let hitLimit = false;

      for (const file of files) {
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;
        if (attachmentsRef.current.length + added.length >= MAX_QUESTION_IMAGE_ATTACHMENTS) {
          hitLimit = true;
          break;
        }
        if (file.size === 0) {
          errors.push(
            t('logic.toasts.attachmentReadError', {
              name: file.name,
              reason: t('logic.fileTypes.fileEmpty'),
            }),
          );
          continue;
        }

        const filePath = resolveFilePath(file);
        if (!filePath) {
          const extFromMime = MIME_TO_EXT[file.type.toLowerCase()];
          const extFromName = extractExt(file.name);
          const ext = extFromMime ?? (SUPPORTED_IMAGE_EXTS.has(extFromName) ? extFromName : '');
          if (!ext) {
            errors.push(t('chat.askUserQuestion.imageOnlyRejection'));
            continue;
          }
          const mimeType = file.type || getMimeType(ext, 'image');
          try {
            const buffer = new Uint8Array(await file.arrayBuffer());
            if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;
            let cached: { url: string } | null = null;
            if (sessionId && window.electronAPI?.cacheImageFromBuffer) {
              try {
                cached = await window.electronAPI.cacheImageFromBuffer({
                  sessionId,
                  buffer,
                  mimeType,
                  suggestedName: file.name,
                });
              } catch (err) {
                log.warn('cacheImageFromBuffer failed for file without path:', err);
                cached = null;
              }
            }
            if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;
            if (cached?.url) {
              added.push({
                id: crypto.randomUUID(),
                name: file.name,
                path: `clipboard://file-${Date.now()}`,
                ext,
                size: file.size,
                category: 'image',
                mimeType,
                url: cached.url,
                originalName: file.name,
              });
            } else {
              const base64 = await blobToBase64(file);
              if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;
              added.push({
                id: crypto.randomUUID(),
                name: file.name,
                path: `clipboard://file-${Date.now()}`,
                ext,
                size: file.size,
                category: 'image',
                mimeType,
                base64,
                originalName: file.name,
              });
            }
          } catch (err) {
            errors.push(
              t('logic.toasts.attachmentReadFailed', {
                name: file.name,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
          continue;
        }

        let ext = extractExt(file.name);
        if (!SUPPORTED_IMAGE_EXTS.has(ext)) {
          let inferredExt = '';
          if (!ext && typeof window.electronAPI?.peekFileHeader === 'function') {
            try {
              const peek = await window.electronAPI.peekFileHeader({
                filePath,
                bytes: PEEK_BYTES,
              });
              if (peek.success && peek.data) {
                const inferred = inferFileType(base64ToUint8Array(peek.data));
                if (inferred && SUPPORTED_IMAGE_EXTS.has(inferred.ext)) {
                  inferredExt = inferred.ext;
                }
              }
            } catch {
            }
          }
          if (!inferredExt && MIME_TO_EXT[file.type.toLowerCase()]) {
            inferredExt = MIME_TO_EXT[file.type.toLowerCase()]!;
          }
          if (!inferredExt) {
            errors.push(t('chat.askUserQuestion.imageOnlyRejection'));
            continue;
          }
          ext = inferredExt;
        }

        const mimeType = getMimeType(ext, 'image');
        try {
          let cached: { url: string } | null = null;
          const canCachePath = typeof window.electronAPI?.cacheImageFromPath === 'function';
          if (sessionId && canCachePath) {
            try {
              cached = await window.electronAPI.cacheImageFromPath({
                sessionId,
                sourcePath: filePath,
                originalName: file.name,
              });
            } catch (err) {
              log.warn('cacheImageFromPath failed:', err);
              cached = null;
            }
          }
          if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;

          if (cached?.url) {
            added.push({
              id: crypto.randomUUID(),
              name: file.name,
              path: filePath,
              ext,
              size: file.size,
              category: 'image',
              mimeType,
              url: cached.url,
              originalName: file.name,
            });
          } else {
            let base64 = '';
            if (typeof window.electronAPI?.readFileForAttachment === 'function') {
              const result = await window.electronAPI.readFileForAttachment({
                filePath,
                encoding: 'base64',
              });
              if (!result.success || !result.data) {
                errors.push(
                  t('logic.toasts.attachmentReadFailed', {
                    name: file.name,
                    error: result.error ?? 'read failed',
                  }),
                );
                continue;
              }
              base64 = result.data;
            } else {
              base64 = await blobToBase64(file);
            }
            if (!mountedRef.current || !isDataOwnerGenerationCurrent(dataOwner)) break;
            if (sessionId && canCachePath) {
              toast.warning(t('logic.toasts.attachmentLocalCacheFailed'));
            }
            added.push({
              id: crypto.randomUUID(),
              name: file.name,
              path: filePath,
              ext,
              size: file.size,
              category: 'image',
              mimeType,
              base64,
              originalName: file.name,
            });
          }
        } catch (err) {
          errors.push(
            t('logic.toasts.attachmentReadFailed', {
              name: file.name,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }

      if (hitLimit) {
        errors.push(
          t('chat.askUserQuestion.tooManyImages', { max: MAX_QUESTION_IMAGE_ATTACHMENTS }),
        );
      }
      if (errors.length > 0) pushRejections([...new Set(errors)]);
      if (added.length > 0) {
        return appendAttachments(added).length > 0;
      }
      return false;
    },
    [appendAttachments, enabled, pushRejections, sessionId, t],
  );

  const removeAttachment = useCallback((id: string) => {
    const removed = attachmentsRef.current.find((file) => file.id === id);
    if (removed && !removed.cacheUrlShared) {
      cleanupRemovedCachedImage(removed);
    }
    setAttachments((prev) => {
      const next = prev.filter((file) => file.id !== id);
      attachmentsRef.current = next;
      return next;
    });
  }, []);

  const updateAttachment = useCallback((id: string, patch: Partial<AttachedFile>) => {
    setAttachments((prev) => {
      const next = prev.map((file) => (file.id === id ? { ...file, ...patch } : file));
      attachmentsRef.current = next;
      return next;
    });
  }, []);

  const discardAttachments = useCallback(() => {
    for (const file of attachmentsRef.current) {
      if (!file.cacheUrlShared) cleanupRemovedCachedImage(file);
    }
    attachmentsRef.current = [];
    setAttachments([]);
    setRejections([]);
  }, []);

  return {
    attachments,
    attachmentsRef,
    rejections,
    dismissRejection,
    clearRejections,
    addImageFiles,
    addClipboardImage,
    removeAttachment,
    updateAttachment,
    discardAttachments,
  };
}
