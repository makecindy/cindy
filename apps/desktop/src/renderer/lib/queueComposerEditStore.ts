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
  deviceId: string | null;
  releaseLock: () => void;
  saving: boolean;
}

interface OwnerEditBucket {
  owner: DataOwnerGeneration;
  edits: Map<string, QueueComposerEditRecord>;
  pendingReleases: Array<() => void>;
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

function matchesDeviceId(
  record: QueueComposerEditRecord,
  expectedDeviceId?: string | null,
): boolean {
  return expectedDeviceId === undefined || record.deviceId === expectedDeviceId;
}

function findRecordTarget(edit: QueueComposerEditState): {
  map: Map<string, QueueComposerEditRecord>;
  record: QueueComposerEditRecord;
  parked: boolean;
} | null {
  const active = editsBySession.get(edit.sessionId);
  if (active && sameQueueComposerEdit(active.edit, edit)) {
    return { map: editsBySession, record: active, parked: false };
  }
  if (activeOwner.dataOwnerId === null && parkedOwnerBucket) {
    const parked = parkedOwnerBucket.edits.get(edit.sessionId);
    if (parked && sameQueueComposerEdit(parked.edit, edit)) {
      return { map: parkedOwnerBucket.edits, record: parked, parked: true };
    }
  }
  return null;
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
        pendingReleases: [],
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
    const pendingReleases = parkedOwnerBucket.pendingReleases;
    parkedOwnerBucket = null;
    for (const [sessionId, record] of restored) {
      editsBySession.set(sessionId, record);
    }
    if (staleSignedOut.length > 0) discardRecordsWithoutUnlock(staleSignedOut);
    for (const release of pendingReleases) release();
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
  const records = [
    ...editsBySession.values(),
    ...(parkedOwnerBucket ? [...parkedOwnerBucket.edits.values()] : []),
  ];
  const pendingReleases = parkedOwnerBucket ? [...parkedOwnerBucket.pendingReleases] : [];
  editsBySession.clear();
  parkedOwnerBucket = null;
  for (const record of records) {
    if (record.saving) {
      clearComposerDraftAndNotify(record.edit.draftKey, { reason: 'sent' });
    } else {
      discardQueueComposerEditDraft(record.edit);
    }
    record.releaseLock();
    notifySession(record.edit.sessionId);
  }
  for (const release of pendingReleases) release();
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
  expectedDeviceId?: string | null,
): QueueComposerEditState | null {
  syncOwnerScope();
  if (!sessionId) return null;
  const record = editsBySession.get(sessionId);
  if (!record || !matchesDeviceId(record, expectedDeviceId)) return null;
  return record.edit;
}

export function getQueueComposerEditSaving(
  sessionId: string | undefined,
  expectedDeviceId?: string | null,
): boolean {
  syncOwnerScope();
  if (!sessionId) return false;
  const record = editsBySession.get(sessionId);
  return Boolean(record && matchesDeviceId(record, expectedDeviceId) && record.saving);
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
  deviceId: string | null = null,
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
    deviceId,
    releaseLock: releaseOnce,
    saving: false,
  });
  acquireLock();
  notifySession(edit.sessionId);
  return true;
}

export function isQueueComposerEditSaving(edit: QueueComposerEditState): boolean {
  syncOwnerScope();
  const target = findRecordTarget(edit);
  return Boolean(target?.record.saving);
}

export function setQueueComposerEditSaving(
  edit: QueueComposerEditState,
  saving: boolean,
): boolean {
  syncOwnerScope();
  const target = findRecordTarget(edit);
  if (!target) return false;
  if (saving && target.record.saving) return false;
  const changed = target.record.saving !== saving;
  target.record.saving = saving;
  if (changed && !target.parked) notifySession(edit.sessionId);
  return true;
}

export function completeQueueComposerEditSession(edit: QueueComposerEditState): void {
  syncOwnerScope();
  const target = findRecordTarget(edit);
  if (!target) return;
  target.map.delete(edit.sessionId);
  if (target.parked && parkedOwnerBucket) {
    parkedOwnerBucket.pendingReleases.push(target.record.releaseLock);
    return;
  }
  target.record.releaseLock();
  notifySession(edit.sessionId);
}

export function discardQueueComposerEditSession(
  sessionId: string,
  opts?: {
    expectedEdit?: QueueComposerEditState;
    expectedDeviceId?: string | null;
    extraFiles?: readonly AttachedFile[];
    releaseLock?: boolean;
    ignoreSaving?: boolean;
  },
): boolean {
  syncOwnerScope();
  const target = opts?.expectedEdit
    ? findRecordTarget(opts.expectedEdit)
    : (() => {
        const record = editsBySession.get(sessionId);
        return record ? { map: editsBySession, record, parked: false } : null;
      })();
  if (!target || target.record.edit.sessionId !== sessionId) return false;
  if (!matchesDeviceId(target.record, opts?.expectedDeviceId)) return false;
  if (!opts?.ignoreSaving && target.record.saving) return false;
  target.map.delete(sessionId);
  if (target.record.saving) {
    clearComposerDraftAndNotify(target.record.edit.draftKey, { reason: 'sent' });
  } else {
    discardQueueComposerEditDraft(target.record.edit, opts?.extraFiles);
  }
  if (target.parked && parkedOwnerBucket) {
    if (opts?.releaseLock !== false) {
      parkedOwnerBucket.pendingReleases.push(target.record.releaseLock);
    }
    return true;
  }
  if (opts?.releaseLock !== false) target.record.releaseLock();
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
