import {
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import type { ComposerDocument } from './composerDocument';
import { queueEditMessageFileIds, type QueueEditTextState } from './inputProjection';
import type { MobilePendingSendItem } from './pendingSendItems';
import { releaseQueueEditLockAfter, type QueueEditLockOwner } from './queueEditLifecycle';
import { remoteSessionStore } from './remoteSessionStore';
import type { InputProjection, QueuedRemoteMessage, RemoteSerializedAttachment } from './types';
import {
  discardComposerAnnotationSnapshot,
  type ComposerAnnotationAttachmentSnapshot,
} from './composerAnnotationSnapshot';

export interface QueueEditTransientDiscardTarget {
  clientId: string;
  messageFileIds: ReadonlySet<string>;
  stashedAttachments: readonly RemoteSerializedAttachment[];
  stopTrackingMessageFiles: () => void;
}

export interface QueueEditSuspendInput {
  deviceId?: string;
  document: ComposerDocument;
  attachments: readonly RemoteSerializedAttachment[];
  attachmentPreviews?: Readonly<Record<string, string>>;
  mediaAssetAttachments?: Readonly<Record<string, string>>;
  annotations?: ComposerAnnotationAttachmentSnapshot;
  messageFileIds: ReadonlySet<string>;
  removedMessageFiles: readonly RemoteSerializedAttachment[];
  textState: QueueEditTextState;
  lockOwner: QueueEditLockOwner | null;
  voiceDictation?: boolean;
  projection?: Pick<InputProjection, 'pendingQueue'> & { sessionId?: string };
  discardTransientAttachments?: (
    editing: QueueEditTransientDiscardTarget,
    attachmentsAtExit: readonly RemoteSerializedAttachment[],
  ) => void;
}

export interface ResumedQueueEdit {
  item: QueuedRemoteMessage;
  document: ComposerDocument;
  attachments: RemoteSerializedAttachment[];
  attachmentPreviews: Record<string, string>;
  mediaAssetAttachments: Record<string, string>;
  annotations?: ComposerAnnotationAttachmentSnapshot;
  messageFileIds: Set<string>;
  removedMessageFiles: RemoteSerializedAttachment[];
  textState: QueueEditTextState;
  lockOwner: QueueEditLockOwner | null;
  voiceDictation: boolean;
}

export interface QueueEditDraftTarget {
  matches(item: QueuedRemoteMessage | undefined): boolean;
  suspend(input: QueueEditSuspendInput): boolean;
}

interface SuspendedQueueEditEntry {
  owner: MobileAuthOwnerGeneration;
  deviceId: string;
  sessionId: string;
  clientId: string;
  baseText: string;
  basePersistedContent: string;
  baseFileIds: string[];
  document: ComposerDocument;
  attachments: RemoteSerializedAttachment[];
  attachmentPreviews: Record<string, string>;
  mediaAssetAttachments: Record<string, string>;
  annotations?: ComposerAnnotationAttachmentSnapshot;
  messageFileIds: Set<string>;
  removedMessageFiles: RemoteSerializedAttachment[];
  textState: QueueEditTextState;
  lockOwner: QueueEditLockOwner | null;
  voiceDictation: boolean;
  discardTransientAttachments?: QueueEditSuspendInput['discardTransientAttachments'];
  stopWatchingProjection: () => void;
}

const owners = new Map<MobileAuthOwnerGeneration, Map<string, SuspendedQueueEditEntry>>();
const maxDraftsPerOwner = 20;
const noop = () => undefined;
let listenersBound = false;

function fileIdsOf(files: readonly { id: string }[] | undefined): string[] {
  return Array.isArray(files) ? files.map((file) => file.id) : [];
}

function sameFileIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

function matchesBase(
  base: {
    clientId: string;
    baseText: string;
    basePersistedContent: string;
    baseFileIds: readonly string[];
  },
  item: QueuedRemoteMessage | undefined,
): boolean {
  return item?.clientId === base.clientId
    && item.text === base.baseText
    && item.persistedContent === base.basePersistedContent
    && sameFileIds(base.baseFileIds, fileIdsOf(item.files));
}

function sameDevice(left: string, right: string, allowEmptyWildcard = false): boolean {
  if (!right) return allowEmptyWildcard;
  if (left === right) return true;
  const resolve = remoteSessionStore.resolveCanonicalDeviceId;
  if (!resolve) return false;
  const resolvedLeft = resolve(left);
  const resolvedRight = resolve(right);
  return Boolean(resolvedLeft && resolvedRight && resolvedLeft === resolvedRight);
}

function findEntryRecord(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  sessionId: string,
): { key: string; entry: SuspendedQueueEditEntry } | undefined {
  const entries = owners.get(owner);
  if (!entries) return undefined;
  const exactKey = JSON.stringify([deviceId, sessionId]);
  const exact = entries.get(exactKey);
  if (exact) return { key: exactKey, entry: exact };
  for (const [key, entry] of entries) {
    if (entry.sessionId === sessionId && sameDevice(entry.deviceId, deviceId)) {
      return { key, entry };
    }
  }
  return undefined;
}

function removeEntry(
  owner: MobileAuthOwnerGeneration,
  key: string,
  expected?: SuspendedQueueEditEntry,
): SuspendedQueueEditEntry | undefined {
  const entries = owners.get(owner);
  if (!entries) return undefined;
  const current = entries.get(key);
  if (!current || (expected && current !== expected)) return undefined;
  entries.delete(key);
  if (entries.size === 0) owners.delete(owner);
  return current;
}

function removeScopeEntry(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  sessionId: string,
): SuspendedQueueEditEntry | undefined {
  const found = findEntryRecord(owner, deviceId, sessionId);
  if (!found) return undefined;
  return removeEntry(owner, found.key, found.entry);
}

function discardEntry(
  entry: SuspendedQueueEditEntry,
  options: { releaseLock: boolean; discardAttachments: boolean },
): void {
  entry.stopWatchingProjection();
  discardComposerAnnotationSnapshot(entry.annotations);
  if (options.discardAttachments) {
    entry.discardTransientAttachments?.(
      {
        clientId: entry.clientId,
        messageFileIds: entry.messageFileIds,
        stashedAttachments: [],
        stopTrackingMessageFiles: noop,
      },
      entry.attachments,
    );
  }
  if (options.releaseLock && entry.lockOwner) {
    void releaseQueueEditLockAfter(entry.lockOwner, null).catch(() => undefined);
  }
}

function discardMatching(
  predicate: (entry: SuspendedQueueEditEntry) => boolean,
  options: { releaseLock: boolean; discardAttachments: boolean },
): void {
  for (const [owner, entries] of [...owners.entries()]) {
    for (const [key, entry] of [...entries.entries()]) {
      if (!predicate(entry)) continue;
      removeEntry(owner, key, entry);
      discardEntry(entry, options);
    }
  }
}

function sessionInvalidatedByCatalog(
  entry: Pick<SuspendedQueueEditEntry, 'deviceId' | 'sessionId'>,
): boolean {
  const sessions = remoteSessionStore.getSessions?.();
  if (!sessions) return false;
  const match = sessions.find((row) => (
    row.id === entry.sessionId
    && sameDevice(entry.deviceId, row.canonicalDeviceId ?? row.deviceLinkDeviceId ?? '', true)
  ));
  if (match) {
    if (match.cacheSeeded === true) return false;
    return match.status === 'archived' || match.status === 'deleted';
  }
  const canonicalDeviceId = remoteSessionStore.resolveCanonicalDeviceId?.(entry.deviceId) ?? entry.deviceId;
  if (!remoteSessionStore.hasLoadedDeviceSessions?.(canonicalDeviceId)) return false;
  const pages = remoteSessionStore.getDeviceTaskPages?.(canonicalDeviceId)
    ?? remoteSessionStore.getDeviceTaskPages?.(entry.deviceId);
  if (!pages) return false;
  if (pages.filter === 'archived') return false;
  if (pages.legacy) return false;
  if (pages.cursors.some((cursor) => cursor.status !== 'archived')) return false;
  return true;
}

function ensureStoreListeners(): void {
  if (listenersBound) return;
  listenersBound = true;
  subscribeMobileAuthOwner(() => {
    for (const [owner, entries] of [...owners.entries()]) {
      if (isMobileAuthOwnerCurrent(owner)) continue;
      owners.delete(owner);
      for (const entry of entries.values()) {
        discardEntry(entry, { releaseLock: false, discardAttachments: false });
      }
    }
  });
  remoteSessionStore.onSessionRemoved?.((removedDeviceId, removedSessionId) => {
    discardMatching(
      (entry) => entry.sessionId === removedSessionId && sameDevice(entry.deviceId, removedDeviceId, true),
      { releaseLock: true, discardAttachments: true },
    );
  });
  remoteSessionStore.onDeviceRemoved?.((removedDeviceId) => {
    discardMatching(
      (entry) => sameDevice(entry.deviceId, removedDeviceId),
      { releaseLock: true, discardAttachments: true },
    );
  });
  remoteSessionStore.subscribe?.(() => {
    if (owners.size === 0) return;
    discardMatching(
      (entry) => sessionInvalidatedByCatalog(entry),
      { releaseLock: true, discardAttachments: true },
    );
  });
}

export function createQueueEditDraftScope(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  sessionId: string,
) {
  return {
    begin(item: QueuedRemoteMessage): QueueEditDraftTarget {
      const previous = removeScopeEntry(owner, deviceId, sessionId);
      if (previous) discardEntry(previous, { releaseLock: true, discardAttachments: true });
      const base = {
        clientId: item.clientId,
        baseText: item.text,
        basePersistedContent: item.persistedContent,
        baseFileIds: fileIdsOf(item.files),
      };
      return {
        matches: (current: QueuedRemoteMessage | undefined) => matchesBase(base, current),
        suspend(input: QueueEditSuspendInput): boolean {
          const activeDeviceId = input.deviceId || deviceId;
          if (activeDeviceId && revokedDevicesStore.has(activeDeviceId)) return false;
          if (sessionInvalidatedByCatalog({ deviceId: activeDeviceId, sessionId })) return false;
          if (input.projection) {
            if (input.projection.sessionId !== undefined && input.projection.sessionId !== sessionId) return false;
            const current = input.projection.pendingQueue.find((row) => row.clientId === base.clientId);
            if (!matchesBase(base, current)) return false;
          }
          ensureStoreListeners();
          const key = JSON.stringify([activeDeviceId, sessionId]);
          const displaced = removeScopeEntry(owner, activeDeviceId, sessionId);
          if (displaced) discardEntry(displaced, { releaseLock: true, discardAttachments: true });
          const attachments = [...input.attachments];
          const attachmentIds = new Set(attachments.map((file) => file.id));
          const attachmentPreviews = Object.fromEntries(
            Object.entries(input.attachmentPreviews ?? {}).filter(([id]) => attachmentIds.has(id)),
          );
          const mediaAssetAttachments = Object.fromEntries(
            Object.entries(input.mediaAssetAttachments ?? {}).filter(([, id]) => attachmentIds.has(id)),
          );
          const annotations = input.annotations
            ? {
                meta: Object.fromEntries(
                  Object.entries(input.annotations.meta).filter(([id]) => attachmentIds.has(id)),
                ),
                generatedFiles: Object.fromEntries(
                  Object.entries(input.annotations.generatedFiles)
                    .filter(([id]) => attachmentIds.has(id))
                    .map(([id, files]) => [id, [...files]]),
                ),
              }
            : undefined;
          const entry: SuspendedQueueEditEntry = {
            owner,
            deviceId: activeDeviceId,
            sessionId,
            ...base,
            document: input.document,
            attachments,
            attachmentPreviews,
            mediaAssetAttachments,
            ...(annotations ? { annotations } : {}),
            messageFileIds: new Set(input.messageFileIds),
            removedMessageFiles: [...input.removedMessageFiles],
            textState: input.textState,
            lockOwner: input.lockOwner,
            voiceDictation: input.voiceDictation === true,
            discardTransientAttachments: input.discardTransientAttachments,
            stopWatchingProjection: noop,
          };
          entry.stopWatchingProjection = remoteSessionStore.subscribeInputProjection?.(
            sessionId,
            (nextProjection) => {
              if (nextProjection.sessionId !== sessionId) return;
              const current = nextProjection.pendingQueue.find((row) => row.clientId === entry.clientId);
              if (!matchesBase(entry, current)) {
                if (removeEntry(owner, key, entry)) {
                  discardEntry(entry, {
                    releaseLock: true,
                    discardAttachments: true,
                  });
                }
                return;
              }
              entry.messageFileIds = queueEditMessageFileIds(entry, nextProjection);
            },
          ) ?? noop;
          const entries = owners.get(owner) ?? new Map<string, SuspendedQueueEditEntry>();
          entries.set(key, entry);
          owners.set(owner, entries);
          if (entries.size > maxDraftsPerOwner) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey !== undefined) {
              const evicted = removeEntry(owner, oldestKey);
              if (evicted) discardEntry(evicted, { releaseLock: true, discardAttachments: true });
            }
          }
          return true;
        },
      };
    },
    discard(): void {
      const saved = removeScopeEntry(owner, deviceId, sessionId);
      if (saved) discardEntry(saved, { releaseLock: true, discardAttachments: true });
    },
    take(projection: InputProjection, rows: readonly MobilePendingSendItem[]): ResumedQueueEdit | undefined {
      const found = findEntryRecord(owner, deviceId, sessionId);
      if (!found || projection.sessionId !== sessionId) return undefined;
      const { key, entry: saved } = found;
      if (sessionInvalidatedByCatalog(saved)) {
        if (removeEntry(owner, key, saved)) {
          discardEntry(saved, { releaseLock: true, discardAttachments: true });
        }
        return undefined;
      }
      const item = projection.pendingQueue.find((entry) => entry.clientId === saved.clientId);
      if (!item || !matchesBase(saved, item)) {
        if (removeEntry(owner, key, saved)) {
          discardEntry(saved, {
            releaseLock: true,
            discardAttachments: true,
          });
        }
        return undefined;
      }
      const lockedOnHost = projection.queueEditLocks.includes(item.clientId);
      if (lockedOnHost && !saved.lockOwner) return undefined;
      const row = rows.find((entry) => entry.clientId === item.clientId);
      const editDisabledForOtherReason = Boolean(
        row?.actions?.edit.disabled && !(lockedOnHost && saved.lockOwner),
      );
      if (
        projection.steeringQueueClientIds.includes(item.clientId)
        || row?.phase !== 'queued'
        || !row.actions
        || editDisabledForOtherReason
      ) {
        if (removeEntry(owner, key, saved)) {
          discardEntry(saved, { releaseLock: true, discardAttachments: true });
        }
        return undefined;
      }
      removeEntry(owner, key, saved);
      saved.stopWatchingProjection();
      let lockOwner = saved.lockOwner;
      if (lockOwner && !lockedOnHost) {
        void releaseQueueEditLockAfter(lockOwner, null).catch(() => undefined);
        lockOwner = null;
      }
      return {
        item,
        document: saved.document,
        attachments: [...saved.attachments],
        attachmentPreviews: { ...saved.attachmentPreviews },
        mediaAssetAttachments: { ...saved.mediaAssetAttachments },
        ...(saved.annotations ? { annotations: saved.annotations } : {}),
        messageFileIds: queueEditMessageFileIds(saved, projection),
        removedMessageFiles: [...saved.removedMessageFiles],
        textState: saved.textState,
        lockOwner,
        voiceDictation: saved.voiceDictation,
      };
    },
  };
}
