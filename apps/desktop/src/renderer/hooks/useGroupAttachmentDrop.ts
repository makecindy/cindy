import { useCallback, useEffect, useRef, useState, type DragEvent, type DragEventHandler } from 'react';
import { useTranslation } from 'react-i18next';

import {
  attachGhostMediaToSession,
  getGhostMediaHandoverFromDataTransfer,
  getGhostMediaUriFromDataTransfer,
} from '@/cindy-brain/ghostMediaHandover';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { AttachmentRejection } from '@/hooks/useAttachments';
import { isComposerAttachmentDrag } from '@/lib/composerDrop';
import {
  classifyUnclassifiedDroppedItems,
  getDroppedFileItems,
  type DroppedFileItems,
} from '@/lib/fileDrop';
import { isGlobalDropIntercepted } from '@/lib/globalDropIntercept';
import { toast } from '@/lib/toast';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat';
import { GHOST_MEDIA_HANDOVER_MIME } from '../../shared/ghost';

export const BOT_GROUP_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;

export function isGroupAttachmentDrag(
  dataTransfer: Pick<DataTransfer, 'types' | 'getData'> | null | undefined,
): boolean {
  if (!dataTransfer) return false;
  if (isComposerAttachmentDrag(dataTransfer)) return false;
  const types = Array.from(dataTransfer.types ?? []);
  if (types.includes('Files') || types.includes(GHOST_MEDIA_HANDOVER_MIME)) return true;
  return getGhostMediaUriFromDataTransfer(dataTransfer as DataTransfer) !== null;
}

export interface GroupAttachmentDropHandlers {
  onDragEnter: DragEventHandler<HTMLElement>;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
}

export interface UseGroupAttachmentDropOptions {
  scopeKey: string;
  enabled: boolean;
  attachmentsCount: number;
  addFiles: (files: readonly File[]) => Promise<number | void> | number | void;
  onBeforeAttach?: () => void;
}

export interface UseGroupAttachmentDropReturn {
  dragOver: boolean;
  dropHandlers: GroupAttachmentDropHandlers;
  dropRejections: AttachmentRejection[];
  dismissDropRejection: (id: string) => void;
}

export function useGroupAttachmentDrop({
  scopeKey,
  enabled,
  attachmentsCount,
  addFiles,
  onBeforeAttach,
}: UseGroupAttachmentDropOptions): UseGroupAttachmentDropReturn {
  const { t } = useTranslation();
  const [dragOver, setDragOver] = useState(false);
  const [dropRejections, setDropRejections] = useState<AttachmentRejection[]>([]);
  const dragCounterRef = useRef(0);
  const pendingCountRef = useRef(0);
  const awaitingCommitCountRef = useRef(0);
  const lastAttachmentsCountRef = useRef(attachmentsCount);
  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const generationRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);
  const enabledRef = useRef(enabled);
  const attachmentsCountRef = useRef(attachmentsCount);
  const addFilesRef = useRef(addFiles);
  const onBeforeAttachRef = useRef(onBeforeAttach);

  if (scopeKeyRef.current !== scopeKey) {
    scopeKeyRef.current = scopeKey;
    pendingCountRef.current = 0;
    awaitingCommitCountRef.current = 0;
    lastAttachmentsCountRef.current = attachmentsCount;
    scopeEpochRef.current += 1;
    generationRef.current += 1;
  } else if (attachmentsCount !== lastAttachmentsCountRef.current) {
    const delta = attachmentsCount - lastAttachmentsCountRef.current;
    lastAttachmentsCountRef.current = attachmentsCount;
    if (delta > 0 && awaitingCommitCountRef.current > 0) {
      awaitingCommitCountRef.current = Math.max(0, awaitingCommitCountRef.current - delta);
    }
  }
  if (enabledRef.current !== enabled) {
    enabledRef.current = enabled;
    if (!enabled) generationRef.current += 1;
  }
  attachmentsCountRef.current = attachmentsCount;
  addFilesRef.current = addFiles;
  onBeforeAttachRef.current = onBeforeAttach;

  const resetDrag = useCallback(() => {
    dragCounterRef.current = 0;
    setDragOver(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingCountRef.current = 0;
      awaitingCommitCountRef.current = 0;
      scopeEpochRef.current += 1;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    resetDrag();
    setDropRejections([]);
  }, [scopeKey, resetDrag]);

  useEffect(() => {
    if (!enabled) resetDrag();
  }, [enabled, resetDrag]);

  useEffect(() => {
    if (!dragOver) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') resetDrag();
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('drop', resetDrag, true);
    window.addEventListener('blur', resetDrag);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('drop', resetDrag, true);
      window.removeEventListener('blur', resetDrag);
    };
  }, [dragOver, resetDrag]);

  const dismissDropRejection = useCallback((id: string) => {
    setDropRejections((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const onDragEnter: DragEventHandler<HTMLElement> = useCallback((event) => {
    if (!isGroupAttachmentDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!enabledRef.current) return;
    dragCounterRef.current += 1;
    if (dragCounterRef.current === 1) setDragOver(true);
  }, []);

  const onDragOver: DragEventHandler<HTMLElement> = useCallback((event) => {
    if (!isGroupAttachmentDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = enabledRef.current ? 'copy' : 'none';
  }, []);

  const onDragLeave: DragEventHandler<HTMLElement> = useCallback((event) => {
    if (!isGroupAttachmentDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!enabledRef.current) return;
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setDragOver(false);
  }, []);

  const onDrop: DragEventHandler<HTMLElement> = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isGroupAttachmentDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    resetDrag();
    if (!enabledRef.current) return;
    if (isGlobalDropIntercepted(event.nativeEvent)) return;

    const dropScopeEpoch = scopeEpochRef.current;
    const dropGeneration = generationRef.current;
    const attachmentScope = scopeKeyRef.current;
    const dropOwner = getDataOwnerGeneration();
    const isCurrent = () =>
      mountedRef.current
      && enabledRef.current
      && scopeKeyRef.current === attachmentScope
      && generationRef.current === dropGeneration
      && isDataOwnerGenerationCurrent(dropOwner);

    const ghostMediaUri = getGhostMediaHandoverFromDataTransfer(event.dataTransfer);
    if (ghostMediaUri) {
      onBeforeAttachRef.current?.();
      void attachGhostMediaToSession(ghostMediaUri, attachmentScope, t, { isCurrent });
      return;
    }

    setDropRejections([]);
    const attach = (items: Pick<DroppedFileItems, 'files' | 'directories'>) => {
      if (!isCurrent()) return;
      if (items.directories.length > 0) {
        toast.warning(t('bots.groupChat.composer.folderNotSupported'));
      }
      if (items.files.length === 0) return;

      const nextRejections: string[] = [];
      const withinSize: File[] = [];
      const tooLargeMessage = t('bots.groupChat.errors.attachmentTooLarge');
      for (const file of items.files) {
        if (file.size > BOT_GROUP_ATTACHMENT_MAX_BYTES) {
          if (!nextRejections.includes(tooLargeMessage)) nextRejections.push(tooLargeMessage);
          continue;
        }
        withinSize.push(file);
      }

      const occupied = attachmentsCountRef.current + pendingCountRef.current + awaitingCommitCountRef.current;
      const remainingSlots = Math.max(0, BOT_GROUP_ATTACHMENTS_MAX - occupied);
      const accepted = withinSize.slice(0, remainingSlots);
      if (withinSize.length > remainingSlots) {
        nextRejections.push(
          t('bots.groupChat.composer.tooManyAttachments', { max: BOT_GROUP_ATTACHMENTS_MAX }),
        );
      }

      if (nextRejections.length > 0) {
        setDropRejections((prev) => [
          ...prev,
          ...nextRejections.map((message) => ({ id: crypto.randomUUID(), message })),
        ]);
      }

      if (accepted.length > 0) {
        const reserved = accepted.length;
        pendingCountRef.current += reserved;
        const reserveScope = attachmentScope;
        const reserveScopeEpoch = dropScopeEpoch;
        let released = false;
        const releaseReserved = (committedCount: number | undefined) => {
          if (released) return;
          released = true;
          if (scopeKeyRef.current === reserveScope && scopeEpochRef.current === reserveScopeEpoch) {
            pendingCountRef.current = Math.max(0, pendingCountRef.current - reserved);
            const awaiting = committedCount === undefined
              ? reserved
              : Math.min(reserved, Math.max(0, committedCount));
            awaitingCommitCountRef.current += awaiting;
          }
        };
        let pending: Promise<number | void> | number | void;
        try {
          pending = addFilesRef.current(accepted);
        } catch (error) {
          releaseReserved(0);
          throw error;
        }
        if (typeof pending === 'object' && pending !== null && typeof pending.then === 'function') {
          void pending.then(
            (addedCount) => releaseReserved(typeof addedCount === 'number' ? addedCount : undefined),
            () => releaseReserved(0),
          );
        } else {
          releaseReserved(typeof pending === 'number' ? pending : undefined);
        }
      }
    };

    const dropped = getDroppedFileItems(event.dataTransfer);
    if (dropped.files.length > 0 || dropped.unclassified.length > 0) {
      onBeforeAttachRef.current?.();
    }
    attach(dropped);
    if (dropped.unclassified.length > 0) {
      const classifyPath = window.electronAPI?.localDb?.sessionShare?.classifyPath;
      if (typeof classifyPath === 'function') {
        void classifyUnclassifiedDroppedItems(dropped.unclassified, {
          getFilePath: (file) => window.electronAPI.getFilePath(file),
          classifyPath: (path) => classifyPath({ path }),
        }).then(attach);
      } else {
        attach({ files: dropped.unclassified, directories: [] });
      }
    }
  }, [resetDrag, t]);

  return {
    dragOver,
    dropHandlers: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
    dropRejections,
    dismissDropRejection,
  };
}
