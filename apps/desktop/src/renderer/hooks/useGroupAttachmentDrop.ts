import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type DragEventHandler } from 'react';
import { useTranslation } from 'react-i18next';

import {
  attachGhostMediaToSession,
  getGhostMediaHandoverFromDataTransfer,
  getGhostMediaUriFromDataTransfer,
} from '@/cindy-brain/ghostMediaHandover';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { AttachmentRejection } from '@/hooks/useAttachments';
import { isComposerAttachmentDrag } from '@/lib/composerDrop';
import {
  captureDraftDiscardToken,
  isDraftDiscardTokenCurrent,
} from '@/lib/composerDraftStore';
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
  getAttachmentsCount?: () => number;
  addFiles: (files: readonly File[], options?: { onBeforeCommit?: () => void }) => Promise<void> | void;
  clearRejections?: () => void;
}

export interface UseGroupAttachmentDropReturn {
  dragOver: boolean;
  dropHandlers: GroupAttachmentDropHandlers;
  dropRejections: AttachmentRejection[];
  dismissDropRejection: (id: string) => void;
  clearDropRejections: () => void;
}

const pendingDropSlotsByScope = new Map<string, number>();

function getPendingDropScopeKey(
  scopeKey: string,
  owner: DataOwnerGeneration,
  discardGeneration: number,
): string {
  const ownerToken = owner.dataOwnerId === null ? 'null' : `id:${owner.dataOwnerId}`;
  return `${ownerToken}\0${owner.generation}\0${discardGeneration}\0${scopeKey}`;
}

function getPendingDropSlots(key: string): number {
  return pendingDropSlotsByScope.get(key) ?? 0;
}

function addPendingDropSlots(key: string, delta: number): void {
  const next = getPendingDropSlots(key) + delta;
  if (next <= 0) {
    pendingDropSlotsByScope.delete(key);
    return;
  }
  pendingDropSlotsByScope.set(key, next);
}

function runWithReservedDropSlots(
  key: string,
  count: number,
  run: (onBeforeCommit: () => void) => Promise<void> | void,
): void {
  addPendingDropSlots(key, count);
  let released = false;
  const releaseReserved = () => {
    if (released) return;
    released = true;
    addPendingDropSlots(key, -count);
  };
  let pending: Promise<void> | void;
  try {
    pending = run(releaseReserved);
  } catch (error) {
    releaseReserved();
    throw error;
  }
  if (typeof pending === 'object' && pending !== null && typeof pending.then === 'function') {
    void pending.then(releaseReserved, releaseReserved);
  } else {
    releaseReserved();
  }
}

export function useGroupAttachmentDrop({
  scopeKey,
  enabled,
  attachmentsCount,
  getAttachmentsCount,
  addFiles,
  clearRejections,
}: UseGroupAttachmentDropOptions): UseGroupAttachmentDropReturn {
  const { t } = useTranslation();
  const [dragOver, setDragOver] = useState(false);
  const [dropRejections, setDropRejections] = useState<AttachmentRejection[]>([]);
  const dragCounterRef = useRef(0);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);
  const enabledRef = useRef(enabled);
  const attachmentsCountRef = useRef(attachmentsCount);
  const getAttachmentsCountRef = useRef(getAttachmentsCount);
  const addFilesRef = useRef(addFiles);
  const clearRejectionsRef = useRef(clearRejections);

  if (scopeKeyRef.current !== scopeKey) {
    scopeKeyRef.current = scopeKey;
    generationRef.current += 1;
  }
  if (enabledRef.current !== enabled) {
    enabledRef.current = enabled;
    if (!enabled) generationRef.current += 1;
  }
  attachmentsCountRef.current = attachmentsCount;
  getAttachmentsCountRef.current = getAttachmentsCount;
  addFilesRef.current = addFiles;
  clearRejectionsRef.current = clearRejections;

  const resetDrag = useCallback(() => {
    dragCounterRef.current = 0;
    setDragOver(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  const clearDropRejections = useCallback(() => {
    setDropRejections([]);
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

    const dropGeneration = generationRef.current;
    const attachmentScope = scopeKeyRef.current;
    const dropOwner = getDataOwnerGeneration();
    const dropDraftToken = captureDraftDiscardToken(attachmentScope);
    const pendingScopeKey = getPendingDropScopeKey(attachmentScope, dropOwner, dropDraftToken.generation);
    const isCurrent = () =>
      mountedRef.current
      && enabledRef.current
      && scopeKeyRef.current === attachmentScope
      && generationRef.current === dropGeneration
      && isDataOwnerGenerationCurrent(dropOwner)
      && isDraftDiscardTokenCurrent(dropDraftToken);

    clearRejectionsRef.current?.();
    const ghostMediaUri = getGhostMediaHandoverFromDataTransfer(event.dataTransfer);
    if (ghostMediaUri) {
      setDropRejections([]);
      const occupied = (getAttachmentsCountRef.current?.() ?? attachmentsCountRef.current) + getPendingDropSlots(pendingScopeKey);
      if (occupied >= BOT_GROUP_ATTACHMENTS_MAX) {
        setDropRejections([
          {
            id: crypto.randomUUID(),
            message: t('bots.groupChat.composer.tooManyAttachments', { max: BOT_GROUP_ATTACHMENTS_MAX }),
          },
        ]);
        return;
      }
      runWithReservedDropSlots(pendingScopeKey, 1, (onBeforeCommit) =>
        attachGhostMediaToSession(ghostMediaUri, attachmentScope, t, {
          isCurrent,
          onBeforeCommit,
        }),
      );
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
        if (file.size === 0) {
          nextRejections.push(
            t('logic.toasts.attachmentReadError', {
              name: file.name,
              reason: t('logic.fileTypes.fileEmpty'),
            }),
          );
          continue;
        }
        if (file.size > BOT_GROUP_ATTACHMENT_MAX_BYTES) {
          if (!nextRejections.includes(tooLargeMessage)) nextRejections.push(tooLargeMessage);
          continue;
        }
        withinSize.push(file);
      }

      const occupied = (getAttachmentsCountRef.current?.() ?? attachmentsCountRef.current) + getPendingDropSlots(pendingScopeKey);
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
        runWithReservedDropSlots(pendingScopeKey, accepted.length, (onBeforeCommit) =>
          addFilesRef.current(accepted, { onBeforeCommit }),
        );
      }
    };

    const dropped = getDroppedFileItems(event.dataTransfer);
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

  const dropHandlers = useMemo(() => ({
    onDragEnter, onDragOver, onDragLeave, onDrop,
  }), [onDragEnter, onDragOver, onDragLeave, onDrop]);

  return {
    dragOver,
    dropHandlers,
    dropRejections,
    dismissDropRejection,
    clearDropRejections,
  };
}
