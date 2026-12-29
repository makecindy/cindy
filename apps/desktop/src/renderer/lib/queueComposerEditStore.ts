import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import {
  clearDraftAndNotify as clearComposerDraftAndNotify,
  discardDraft as discardComposerDraft,
  getDraft as getComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
import type { QueueComposerEditState } from '@/lib/queueComposerEdit';

const log = createLogger('QueueComposerEditStore');

interface QueueComposerEditRecord {
  edit: QueueComposerEditState;
  releaseLock: () => void;
  saving: boolean;
}

interface OwnerEditBucket {
  owner: DataOwnerGeneration;
  edits: Map<string, QueueComposerEditRecord>;
}

const editsBySession = new Map<string, QueueComposerEditRecord>();
const listenersBySession = new Map<string, Set<() => void>>();
let activeOwner: DataOwnerGeneration = getDataOwnerGeneration();
let parkedOwnerBucket: OwnerEditBucket | null = null;
let pageHideBound = false;

function sameDataOwner(left: DataOwnerGeneration, right: DataOwnerGeneration): boolean {
  return left.dataOwnerId === right.dataOwnerId && left.generation === right.generation;
}

function sameQueueComposerEdit(
  left: QueueComposerEditState,
  right: QueueComposerEditState,
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.clientId === right.clientId &&
    left.draftKey === right.draftKey
  );
}

function cleanupAddedCachedImages(files: readonly AttachedFile[]): void {
  const urls = [
    ...new Set(
      files
        .filter((file) => file.cacheUrlShared !== true)
        .map((file) => file.url)
        .filter((url): url is string => typeof url === 'string' && url.startsWith('xdt-image://')),
    ),
  ];
  if (urls.length === 0) return;
  try {
    void window.electronAPI.cleanupCachedImages(urls).catch((error: unknown) => {
      log.warn('cleanup queue edit cached images failed:', error);
    });
  } catch (error) {
    log.warn('cleanup queue edit cached images failed:', error);
  }
}

function discardQueueComposerEditDraft(
  edit: QueueComposerEditState,
  extraFiles: readonly AttachedFile[] = [],
): void {
  const originalIds = new Set(edit.originalAttachmentIds);
  const filesById = new Map<string, AttachedFile>();
  for (const file of extraFiles) filesById.set(file.id, file);
  for (const file of getComposerDraft(edit.draftKey)?.attachments ?? []) {
    filesById.set(file.id, file);
  }
  const addedFiles = [...filesById.values()].filter((file) => !originalIds.has(file.id));
  if (addedFiles.length > 0) {
    cleanupAddedCachedImages(addedFiles);
    cleanupStagedChatAttachmentFiles(addedFiles);
  }
  discardComposerDraft(edit.draftKey);
}

function notifySession(sessionId: string): void {
  const listeners = listenersBySession.get(sessionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      log.warn('queue edit listener failed:', error);
    }
  }
}

function discardRecordsWithoutUnlock(records: readonly QueueComposerEditRecord[]): void {
  for (const record of records) {
    if (record.saving) {
      clearComposerDraftAndNotify(record.edit.draftKey, { reason: 'sent' });
    } else {
      discardQueueComposerEditDraft(record.edit);
    }
    notifySession(record.edit.sessionId);
  }
}

function syncOwnerScope(): void {
  const currentOwner = getDataOwnerGeneration();
  if (sameDataOwner(currentOwner, activeOwner)) return;
  const previousOwner = activeOwner;
  activeOwner = currentOwner;

  if (currentOwner.dataOwnerId === null) {
    if (previousOwner.dataOwnerId !== null && editsBySession.size > 0) {
      const displaced = parkedOwnerBucket ? [...parkedOwnerBucket.edits.values()] : [];
      parkedOwnerBucket = {
        owner: previousOwner,
        edits: new Map(editsBySession),
      };
      const hiddenIds = [...editsBySession.keys()];
      editsBySession.clear();
      if (displaced.length > 0) discardRecordsWithoutUnlock(displaced);
      for (const sessionId of hiddenIds) notifySession(sessionId);
    } else if (editsBySession.size > 0) {
      const staleRecords = [...editsBySession.values()];
      editsBySession.clear();
      discardRecordsWithoutUnlock(staleRecords);
    }
    return;
  }

  if (
    previousOwner.dataOwnerId === null &&
    parkedOwnerBucket &&
    sameDataOwner(currentOwner, parkedOwnerBucket.owner)
  ) {
    const staleSignedOut = [...editsBySession.values()];
    editsBySession.clear();
    const restored = parkedOwnerBucket.edits;
    parkedOwnerBucket = null;
    for (const [sessionId, record] of restored) {
      editsBySession.set(sessionId, record);
    }
    if (staleSignedOut.length > 0) discardRecordsWithoutUnlock(staleSignedOut);
    for (const sessionId of restored.keys()) notifySession(sessionId);
    return;
  }

  const staleRecords = [
    ...editsBySession.values(),
    ...(parkedOwnerBucket ? [...parkedOwnerBucket.edits.values()] : []),
  ];
  editsBySession.clear();
  parkedOwnerBucket = null;
  if (staleRecords.length > 0) discardRecordsWithoutUnlock(staleRecords);
}

function releaseAllQueueComposerEditsOnUnload(): void {
  const activeRecords = [...editsBySession.values()];
  const parkedRecords = parkedOwnerBucket ? [...parkedOwnerBucket.edits.values()] : [];
  editsBySession.clear();
  parkedOwnerBucket = null;
  for (const record of activeRecords) {
    if (record.saving) {
      clearComposerDraftAndNotify(record.edit.draftKey, { reason: 'sent' });
    } else {
      discardQueueComposerEditDraft(record.edit);
    }
    record.releaseLock();
    notifySession(record.edit.sessionId);
  }
  if (parkedRecords.length > 0) discardRecordsWithoutUnlock(parkedRecords);
}

function ensurePageHideBound(): void {
  if (pageHideBound) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  pageHideBound = true;
  window.addEventListener('pagehide', releaseAllQueueComposerEditsOnUnload);
}

subscribeDataOwnerGeneration(() => {
  syncOwnerScope();
});

export function getQueueComposerEdit(
  sessionId: string | undefined,
): QueueComposerEditState | null {
  syncOwnerScope();
  if (!sessionId) return null;
  return editsBySession.get(sessionId)?.edit ?? null;
}

export function subscribeQueueComposerEdit(
  sessionId: string | undefined,
  listener: () => void,
): () => void {
  if (!sessionId) return () => {};
  let set = listenersBySession.get(sessionId);
  if (!set) {
    set = new Set();
    listenersBySession.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersBySession.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersBySession.delete(sessionId);
  };
}

export function beginQueueComposerEditSession(
  edit: QueueComposerEditState,
  acquireLock: () => void,
  releaseLock: () => void,
): boolean {
  syncOwnerScope();
  ensurePageHideBound();
  if (editsBySession.has(edit.sessionId)) return false;
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    try {
      releaseLock();
    } catch (error) {
      log.warn('release queue edit lock failed:', error);
    }
  };
  editsBySession.set(edit.sessionId, {
    edit,
    releaseLock: releaseOnce,
    saving: false,
  });
  acquireLock();
  notifySession(edit.sessionId);
  return true;
}

export function isQueueComposerEditSaving(edit: QueueComposerEditState): boolean {
  syncOwnerScope();
  const record = editsBySession.get(edit.sessionId);
  return Boolean(record && sameQueueComposerEdit(record.edit, edit) && record.saving);
}

export function setQueueComposerEditSaving(
  edit: QueueComposerEditState,
  saving: boolean,
): boolean {
  syncOwnerScope();
  const record = editsBySession.get(edit.sessionId);
  if (!record || !sameQueueComposerEdit(record.edit, edit)) return false;
  if (saving && record.saving) return false;
  record.saving = saving;
  return true;
}

export function completeQueueComposerEditSession(edit: QueueComposerEditState): void {
  syncOwnerScope();
  const record = editsBySession.get(edit.sessionId);
  if (!record || !sameQueueComposerEdit(record.edit, edit)) return;
  editsBySession.delete(edit.sessionId);
  record.releaseLock();
  notifySession(edit.sessionId);
}

export function discardQueueComposerEditSession(
  sessionId: string,
  opts?: {
    expectedEdit?: QueueComposerEditState;
    extraFiles?: readonly AttachedFile[];
    releaseLock?: boolean;
    ignoreSaving?: boolean;
  },
): boolean {
  syncOwnerScope();
  const record = editsBySession.get(sessionId);
  if (!record) return false;
  if (opts?.expectedEdit && !sameQueueComposerEdit(record.edit, opts.expectedEdit)) return false;
  if (!opts?.ignoreSaving && record.saving) return false;
  editsBySession.delete(sessionId);
  discardQueueComposerEditDraft(record.edit, opts?.extraFiles);
  if (opts?.releaseLock !== false) record.releaseLock();
  notifySession(sessionId);
  return true;
}

export function reconcileQueueComposerEditWithProjection(
  sessionId: string,
  pendingQueue: readonly { clientId: string }[],
  queueEditLocks: readonly string[],
): void {
  syncOwnerScope();
  const record = editsBySession.get(sessionId);
  if (!record || record.saving) return;
  if (pendingQueue.some((entry) => entry.clientId === record.edit.clientId)) return;
  discardQueueComposerEditSession(sessionId, {
    expectedEdit: record.edit,
    releaseLock: queueEditLocks.includes(record.edit.clientId),
  });
}
