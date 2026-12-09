import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  createComposerDraftUnsupportedPeers,
  isValidComposerDraftBlobUrl,
  isValidComposerDraftSessionKey,
  parseComposerDraftChangedEvent,
  parseComposerDraftGetResult,
  parseComposerDraftMutateResult,
  shouldPreuploadComposerDraftAttachment,
  type ComposerDraftAttachment,
  type ComposerDraftAttachmentCategory,
  type ComposerDraftAttachmentInput,
  type ComposerDraftChangedEvent,
  type ComposerDraftClearReason,
  type ComposerDraftListResult,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import {
  NEW_MAKER_DRAFT_KEY,
  parseRemoteNewMakerDraftKey,
  remoteNewMakerDraftKey,
} from '@/features/cc-agent/newMakerDraftKeys';
import {
  clearMigratedPersistedComposerDrafts,
  COMPOSER_DRAFT_MAX_ENTRIES,
  COMPOSER_DRAFT_TTL_MS,
  isPersistableComposerDraftSessionId,
  readPersistedComposerDrafts,
  readPersistedLocalComposerDraftReplay,
  readPersistedRemoteComposerDrafts,
  removePersistedLocalComposerDraftReplay,
  removePersistedRemoteComposerDraft,
  writePersistedLocalComposerDraftReplay,
  writePersistedRemoteComposerDraft,
  type PersistedLocalComposerDraftReplay,
} from '@/lib/composerDraftPersistence';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
import { isRemoteMaterializationValid } from '@/lib/messageAttachmentPayload';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { rewriteToRemoteMedia } from '../../shared/remoteMediaUrl';

const log = createLogger('composerDraftSyncBridge');

export const IME_COMMIT_SETTLE_MS = 50;

export type DraftSyncTarget =
  | { kind: 'local'; sessionKey: string }
  | { kind: 'remote'; deviceId: string; sessionKey: string };

type TextRoute = { target: DraftSyncTarget; peerEpoch?: number };

export interface DraftSyncAdapter {
  getActiveOwnerId: () => string | null;
  getOwnerPrefix: () => string;
  getDraftSnapshot: (localKey: string) => {
    text: JSONContent | null;
    attachments: AttachedFile[];
    hasPendingLocalTextTimer: boolean;
  };
  flushEditor: (localKey: string) => void;
  applySyncedState: (
    localKey: string,
    update: {
      op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment' | 'clear';
      text?: JSONContent | null;
      attachments?: AttachedFile[];
      preserveLocalOnlyAttachments?: boolean;
      targetDeviceId?: string;
    },
  ) => void;
  tagAttachmentMaterialized: (
    localKey: string,
    attachmentId: string,
    info: {
      deviceId: string;
      mediaUrl?: string;
      stagedPath?: string;
      sourceUrl?: string;
      sourcePath?: string;
    },
  ) => void;
  resolveRemoteSessionDeviceId?: (sessionId: string) => string | null;
}

interface PendingRemoteClearEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  reason: ComposerDraftClearReason;
  baseRevision?: number;
  clearedAt: number;
  latestRecord?: ComposerDraftRecord;
  request?: Promise<boolean>;
}

interface DirtyRemoteTextEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  textDoc: JSONContent | null;
  plain: string;
  richKey: string;
  updatedAt: number;
}

export interface RemoteDraftDevicePresence {
  deviceId: string;
  online: boolean;
  appVersion?: string | null;
}

interface RemoteDraftPeerState {
  online?: boolean;
  appVersion?: string;
  epoch: number;
  routineRetryAt?: number;
}

const REMOTE_DRAFT_ROUTINE_RETRY_MS = 30_000;
const REMOTE_DRAFT_MAX_TRACKED_PEERS = 256;

interface RemoteDraftDeviceFlush {
  rerun: boolean;
  done: Promise<void>;
}

interface PendingLocalTextReplay {
  sessionKey: string;
  snapshot: PersistedLocalComposerDraftReplay;
  reconcileAfterWrite: boolean;
  blockedByLiveRecord?: boolean;
  explicitEdit?: { route: TextRoute; revision: number };
  lastAttempt?: { plain: string; richKey: string; baseRevision: number };
  observedRemoteRoute?: boolean;
}

interface PendingRemoteRemovedAttachmentsEntry {
  ownerId: string;
  localKey: string;
  deviceId: string;
  sessionKey: string;
  ids: Set<string>;
}

const VALID_ATTACHMENT_CATEGORIES = new Set<ComposerDraftAttachmentCategory>([
  'image',
  'pdf',
  'audio',
  'video',
  'text',
  'file',
]);

function toDraftAttachmentCategory(category: FileCategory): ComposerDraftAttachmentCategory {
  if (VALID_ATTACHMENT_CATEGORIES.has(category as ComposerDraftAttachmentCategory)) {
    return category as ComposerDraftAttachmentCategory;
  }
  return 'file';
}

function toAttachedFile(
  att: ComposerDraftAttachment,
  remoteDeviceId?: string,
): AttachedFile {
  const category: FileCategory =
    att.category === 'image' ||
    att.category === 'pdf' ||
    att.category === 'text'
      ? att.category
      : 'file';
  const displayUrl =
    remoteDeviceId && att.mediaUrl
      ? rewriteToRemoteMedia(att.mediaUrl, remoteDeviceId)
      : att.mediaUrl;
  const displayPath = att.stagedPath ?? att.mediaUrl ?? '';
  return {
    id: att.id,
    name: att.name,
    path: displayPath,
    ext: att.ext,
    size: att.size,
    category,
    mimeType: att.mimeType,
    ...(displayUrl ? { url: displayUrl } : {}),
    ...(att.originalName ? { originalName: att.originalName } : {}),
    ...(remoteDeviceId
      ? {
          remoteTargetDeviceId: remoteDeviceId,
          ...(att.mediaUrl
            ? {
                remoteMediaUrl: att.mediaUrl,
                ...(displayUrl ? { remoteMaterializedSourceUrl: displayUrl } : {}),
              }
            : {}),
          ...(att.stagedPath
            ? {
                remoteStagedPath: att.stagedPath,
                remoteMaterializedSourcePath: displayPath,
              }
            : {}),
        }
      : {}),
  };
}

function toHostAttachmentInput(
  file: AttachedFile,
  target: DraftSyncTarget,
): ComposerDraftAttachmentInput | null {
  const category = toDraftAttachmentCategory(file.category);
  if (target.kind === 'remote') {
    if (!shouldPreuploadComposerDraftAttachment(category, file.size)) return null;
    if (isRemoteMaterializationValid(file, target.deviceId)) {
      return null;
    }
    const localUrl = file.url && isValidComposerDraftBlobUrl(file.url) ? file.url : undefined;
    const localPath = file.path && !file.path.startsWith('clipboard://') ? file.path : undefined;
    if (!localUrl && !localPath) return null;
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      ext: file.ext,
      category,
      ...(localUrl ? { mediaUrl: localUrl } : {}),
      ...(localPath ? { stagedPath: localPath } : {}),
      ...(file.originalName ? { originalName: file.originalName } : {}),
    };
  }
  const mediaUrl = file.url && isValidComposerDraftBlobUrl(file.url) ? file.url : undefined;
  const stagedPath =
    file.path && !file.path.startsWith('clipboard://') && !file.path.startsWith('cindy-media://')
      ? file.path
      : undefined;
  if (!mediaUrl && !stagedPath) return null;
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    ext: file.ext,
    category,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(stagedPath ? { stagedPath } : {}),
    ...(file.originalName ? { originalName: file.originalName } : {}),
  };
}

function isChannelNotAllowedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('CHANNEL_NOT_ALLOWED') ||
    message.includes('No handler registered')
  );
}

function normalizePeerAppVersion(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

function docFromDraftRecord(record: ComposerDraftRecord): JSONContent | null {
  if (record.richDoc && record.richDocText === record.text) {
    return record.richDoc as JSONContent;
  }
  if (record.text.trim().length === 0) return null;
  return plainTextToComposerDocument(record.text);
}

export function fromHostDraftSessionKey(sessionKey: string, remoteDeviceId?: string): string {
  if (sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY) {
    return remoteDeviceId ? remoteNewMakerDraftKey(remoteDeviceId) : NEW_MAKER_DRAFT_KEY;
  }
  return sessionKey;
}

export function isHostComposerDraftBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI?.composerDraft);
}

export function createComposerDraftSyncBridge(adapter: DraftSyncAdapter) {
  const lastRevisionByKey = new Map<string, number>();
  const lastSyncedTextByKey = new Map<string, string>();
  const lastSyncedRichByKey = new Map<string, string>();
  const confirmedLocalDrafts = new Set<string>();
  const localTextEditedAt = new Map<string, number>();
  const textRoutes = new Map<string, TextRoute>();
  const editRoutes = new Map<string, TextRoute>();
  const pendingLocalTextReplayByKey = new Map<string, PendingLocalTextReplay>();
  const pendingLocalTextReceipts = new Map<string, symbol>();
  const inFlightLocalAttachmentRemovals = new Map<string, Set<string>>();
  let unsubscribeRecovery: (() => void) | undefined;
  let listTicket = 0;
  const syncedAttachmentIdsByKey = new Map<string, Map<string, string>>();
  const pendingRemoteClearsByKey = new Map<string, PendingRemoteClearEntry>();
  const dirtyRemoteTextByKey = new Map<string, DirtyRemoteTextEntry>();
  const pendingRemoteRemovedByKey = new Map<string, PendingRemoteRemovedAttachmentsEntry>();
  const knownRemoteDeviceByKey = new Map<string, string>();
  const clearEpochByKey = new Map<string, number>();
  const inFlightLocalClearsByKey = new Map<string, number>();
  const localClearRevisionByKey = new Map<string, number>();
  const inFlightTextByKey = new Set<string>();
  const remoteTextInFlight = new Set<string>();
  const queuedLocalTextByKey = new Map<string, { text: JSONContent | null; route: TextRoute }>();
  const inFlightAddIdsByKey = new Map<string, Set<string>>();
  const cancelledAddIdsByKey = new Map<string, Set<string>>();
  const inFlightAttachmentIds = new Set<string>();
  const unsupportedRemoteDevices = createComposerDraftUnsupportedPeers();
  const remotePeers = new Map<string, RemoteDraftPeerState>();
  const remoteDeviceFlushes = new Map<string, RemoteDraftDeviceFlush>();
  let initializedOwner: string | undefined;
  let listStatus: 'initializing' | 'pending' | 'ready' | 'retryable' = 'initializing';
  const remoteNewSessionClearedListeners = new Set<() => void>();
  let ownerGeneration = 0;
  let nextRemotePeerEpoch = 0;
  let localPushUnsub: (() => void) | null = null;
  let remotePushUnsub: (() => void) | null = null;
  let imeComposing = false;
  const imeDeferredTextKeys = new Map<string, string>();
  const imeCommittedTextByKey = new Map<string, JSONContent | null>();
  let imeSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let imePreexistingEdit: string | undefined;
  let reconcileLocalAfterIme: ((keys: ReadonlyMap<string, string>, preserve?: string) => void) | undefined;
  let deferredIncomingEvents: Array<{
    event: ComposerDraftChangedEvent;
    remoteDeviceId?: string;
    ownerStamp?: DataOwnerPushStamp;
  }> = [];

  function isOwnerGenerationCurrent(ownerId: string | null, generation: number): boolean {
    return Boolean(ownerId) && generation === ownerGeneration && adapter.getActiveOwnerId() === ownerId;
  }

  function attachmentSignature(file: {
    url?: string;
    path?: string;
    annotated?: boolean;
    annotationStrokes?: readonly unknown[];
  }): string {
    const strokeCount = file.annotationStrokes?.length ?? 0;
    return `${file.url ?? ''}\u0000${file.path ?? ''}\u0000${file.annotated ? '1' : '0'}\u0000${strokeCount}`;
  }

  function localAttachmentsMatch(key: string, attachments: readonly AttachedFile[]): boolean {
    const synced = syncedAttachmentIdsByKey.get(key);
    return !inFlightAddIdsByKey.get(key)?.size && !inFlightLocalAttachmentRemovals.get(key)?.size &&
      attachments.length === (synced?.size ?? 0) &&
      attachments.every(file => synced?.get(file.id) === attachmentSignature(file));
  }

  function rememberRemotePeer(deviceId: string, peer: RemoteDraftPeerState): void {
    remotePeers.delete(deviceId);
    if (remotePeers.size >= REMOTE_DRAFT_MAX_TRACKED_PEERS) {
      const oldest = remotePeers.keys().next().value;
      if (oldest !== undefined) {
        remotePeers.delete(oldest);
        unsupportedRemoteDevices.delete(oldest);
      }
    }
    remotePeers.set(deviceId, peer);
  }

  function remotePeerEpochAtRequest(deviceId: string): number {
    const peer = remotePeers.get(deviceId) ?? { epoch: ++nextRemotePeerEpoch };
    rememberRemotePeer(deviceId, peer);
    return peer.epoch;
  }

  function isRemoteDeviceUnsupported(deviceId: string): boolean {
    const peer = remotePeers.get(deviceId);
    return peer !== undefined && unsupportedRemoteDevices.has(deviceId, peer.epoch);
  }

  function recordRemoteDeviceUnsupported(deviceId: string, epochAtRequest: number): void {
    if (remotePeers.get(deviceId)?.epoch !== epochAtRequest) return;
    unsupportedRemoteDevices.add(deviceId, epochAtRequest);
  }

  function scopedKey(localKey: string): string {
    return `${adapter.getOwnerPrefix()}${localKey}`;
  }

  function hostRevisionKey(key: string, remoteDeviceId?: string): string {
    return remoteDeviceId ? `${key}\u0000remote:${remoteDeviceId}` : `${key}\u0000local`;
  }

  function targetRemoteDeviceId(target: DraftSyncTarget): string | undefined {
    return target.kind === 'remote' ? target.deviceId : undefined;
  }

  function bumpClearEpoch(key: string): number {
    const next = (clearEpochByKey.get(key) ?? 0) + 1;
    clearEpochByKey.set(key, next);
    return next;
  }

  function isClearEpochCurrent(key: string, expectedEpoch: number): boolean {
    return (clearEpochByKey.get(key) ?? 0) === expectedEpoch;
  }

  function persistRemoteSnapshot(
    key: string,
    localKey: string,
    deviceId: string,
    sessionKey: string,
    overrideText?: JSONContent | null,
    overrideUpdatedAt?: number,
  ): void {
    const dirty = dirtyRemoteTextByKey.get(key);
    const pendingClear = pendingRemoteClearsByKey.get(key);
    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    const textDoc =
      overrideText !== undefined
        ? overrideText
        : dirty
          ? dirty.textDoc
          : adapter.getDraftSnapshot(localKey).text;
    const plain = composerDocumentToPlainText(textDoc);
    const hasText = plain.trim().length > 0;
    const removedIds = pendingRemoved ? [...pendingRemoved.ids] : [];
    if (!hasText && !dirty && !pendingClear && removedIds.length === 0) {
      removePersistedRemoteComposerDraft(key);
      return;
    }
    writePersistedRemoteComposerDraft(key, {
      v: 1,
      deviceId,
      sessionKey,
      text: hasText ? textDoc : null,
      updatedAt: overrideUpdatedAt ?? dirty?.updatedAt ?? pendingClear?.clearedAt ?? Date.now(),
      revision: lastRevisionByKey.get(hostRevisionKey(key, deviceId)) ?? 0,
      ...(dirty ? { dirtyText: true } : {}),
      ...(pendingClear
        ? {
            pendingClear: {
              reason: pendingClear.reason,
              ...(pendingClear.baseRevision !== undefined
                ? { baseRevision: pendingClear.baseRevision }
                : {}),
              clearedAt: pendingClear.clearedAt,
            },
          }
        : {}),
      ...(removedIds.length > 0 ? { pendingRemovedAttachmentIds: removedIds } : {}),
    });
  }

  function resolveTarget(localKey: string): DraftSyncTarget | null {
    if (!adapter.getActiveOwnerId()) return null;
    if (localKey === NEW_MAKER_DRAFT_KEY) {
      return { kind: 'local', sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY };
    }
    const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
    if (remoteNewDevice) {
      return {
        kind: 'remote',
        deviceId: remoteNewDevice,
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      };
    }
    if (!isPersistableComposerDraftSessionId(localKey)) return null;
    const key = scopedKey(localKey);
    const remoteDeviceId =
      adapter.resolveRemoteSessionDeviceId?.(localKey) ?? knownRemoteDeviceByKey.get(key) ?? null;
    if (remoteDeviceId) {
      knownRemoteDeviceByKey.set(key, remoteDeviceId);
      return { kind: 'remote', deviceId: remoteDeviceId, sessionKey: localKey };
    }
    if (!isValidComposerDraftSessionKey(localKey)) return null;
    return { kind: 'local', sessionKey: localKey };
  }

  function textRoute(localKey: string): TextRoute | undefined {
    const target = resolveTarget(localKey);
    if (!target) return;
    const key = scopedKey(localKey);
    const peer = targetRemoteDeviceId(target);
    const peerEpoch = peer ? remotePeerEpochAtRequest(peer) : undefined;
    const previous = textRoutes.get(key);
    if (previous && previous.target.kind === target.kind && previous.target.sessionKey === target.sessionKey &&
        targetRemoteDeviceId(previous.target) === peer && previous.peerEpoch === peerEpoch) return previous;
    const route = { target, peerEpoch };
    textRoutes.set(key, route);
    return route;
  }

  function applyRecord(
    record: ComposerDraftRecord,
    op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment',
    remoteDeviceId?: string,
    localReplayText?: JSONContent,
  ): void {
    const localKey = fromHostDraftSessionKey(record.sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, remoteDeviceId);
    const prevRev = lastRevisionByKey.get(revKey) ?? 0;
    if (record.revision < prevRev) return;
    const pending = pendingRemoteClearsByKey.get(key);
    if (pending && pending.deviceId === remoteDeviceId) {
      if (!pending.latestRecord || record.revision > pending.latestRecord.revision) {
        pending.latestRecord = record;
      }
      return;
    }
    lastRevisionByKey.set(revKey, record.revision);

    if (op !== 'hydrate') adapter.flushEditor(localKey);
    const snapshot = adapter.getDraftSnapshot(localKey);
    const currentPlain = composerDocumentToPlainText(snapshot.text);
    const currentRichKey = JSON.stringify(snapshot.text ?? null);
    const prevSyncedPlain = lastSyncedTextByKey.get(key) ?? '';
    const prevSyncedRichKey = lastSyncedRichByKey.get(key) ?? 'null';
    const hasUnsyncedLocalText =
      dirtyRemoteTextByKey.has(key) ||
      queuedLocalTextByKey.has(key) ||
      (!remoteDeviceId && pendingLocalTextReplayByKey.has(key)) ||
      imeDeferredTextKeys.has(key) ||
      (snapshot.hasPendingLocalTextTimer &&
        (currentPlain !== prevSyncedPlain ||
          currentRichKey !== prevSyncedRichKey ||
          inFlightTextByKey.has(key)));

    const pendingRemovedIds = remoteDeviceId
      ? pendingRemoteRemovedByKey.get(key)?.ids
      : inFlightLocalAttachmentRemovals.get(key);
    const cancelledAddIds = cancelledAddIdsByKey.get(key);
    const filteredAttachments =
      pendingRemovedIds?.size || cancelledAddIds?.size
        ? record.attachments.filter(
            (att) => !pendingRemovedIds?.has(att.id) && !cancelledAddIds?.has(att.id),
          )
        : record.attachments;

    const nextDoc = docFromDraftRecord(record);
    const nextPlain = record.text;
    const nextRichKey = JSON.stringify(nextDoc ?? null);
    let nextAttachments = filteredAttachments.map((att) => toAttachedFile(att, remoteDeviceId));
    const nextAttachmentMap = new Map<string, string>();
    for (const att of nextAttachments) {
      nextAttachmentMap.set(att.id, attachmentSignature(att));
    }

    const pendingLocalAdds = !remoteDeviceId && op === 'hydrate' ? inFlightAddIdsByKey.get(key) : undefined;
    if (pendingLocalAdds?.size) {
      const pendingFiles = snapshot.attachments.filter(file => pendingLocalAdds.has(file.id));
      const pendingIds = new Set(pendingFiles.map(file => file.id));
      for (const id of pendingIds) nextAttachmentMap.delete(id);
      nextAttachments = [...nextAttachments.filter(file => !pendingIds.has(file.id)), ...pendingFiles];
    }

    syncedAttachmentIdsByKey.set(key, nextAttachmentMap);

    if (op === 'addAttachment' || op === 'removeAttachment') {
      adapter.applySyncedState(localKey, {
        op,
        attachments: nextAttachments,
        preserveLocalOnlyAttachments: true,
        targetDeviceId: remoteDeviceId,
      });
      return;
    }

    lastSyncedTextByKey.set(key, nextPlain);
    lastSyncedRichByKey.set(key, nextRichKey);

    if (!localReplayText && hasUnsyncedLocalText && (currentPlain !== nextPlain || currentRichKey !== nextRichKey)) {
      adapter.applySyncedState(localKey, {
        op: 'addAttachment',
        attachments: nextAttachments,
        preserveLocalOnlyAttachments: true,
        targetDeviceId: remoteDeviceId,
      });
      return;
    }

    if (!remoteDeviceId && !localReplayText && !hasUnsyncedLocalText && !snapshot.hasPendingLocalTextTimer) {
      confirmedLocalDrafts.add(key);
    }
    adapter.applySyncedState(localKey, {
      op,
      text: localReplayText ?? nextDoc,
      attachments: nextAttachments,
      preserveLocalOnlyAttachments: true,
      targetDeviceId: remoteDeviceId,
    });
    if (remoteDeviceId && !dirtyRemoteTextByKey.has(key)) {
      persistRemoteSnapshot(key, localKey, remoteDeviceId, record.sessionKey, nextDoc, record.updatedAt);
    }
  }

  function settleRemoteClear(
    key: string,
    pending: PendingRemoteClearEntry,
    revision: number,
    currentDraft?: ComposerDraftRecord | null,
  ): void {
    if (pendingRemoteClearsByKey.get(key) !== pending) return;
    pendingRemoteClearsByKey.delete(key);
    const record = pending.latestRecord && pending.latestRecord.revision > revision
      ? pending.latestRecord
      : currentDraft;
    if (record) {
      adapter.flushEditor(pending.localKey);
      applyRecord(record, 'hydrate', pending.deviceId);
    }
    persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
  }

  function applyClearEvent(
    sessionKey: string,
    revision: number,
    remoteDeviceId?: string,
    sourceDeviceId?: string,
  ): void {
    const localKey = fromHostDraftSessionKey(sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, remoteDeviceId);
    const prevRev = lastRevisionByKey.get(revKey) ?? 0;
    if (revision < prevRev) return;
    const inFlightLocal = inFlightLocalClearsByKey.get(revKey) ?? 0;
    const localClearedRev = localClearRevisionByKey.get(revKey) ?? 0;
    const pending = pendingRemoteClearsByKey.get(key);
    if (pending && pending.deviceId === remoteDeviceId &&
        revision > Math.max(pending.baseRevision ?? 0, localClearedRev)) {
      lastRevisionByKey.set(revKey, revision);
      localClearRevisionByKey.set(revKey, revision);
      settleRemoteClear(key, pending, revision);
      return;
    }
    if (inFlightLocal > 0 || revision <= localClearedRev) {
      lastRevisionByKey.set(revKey, Math.max(prevRev, revision));
      localClearRevisionByKey.set(revKey, Math.max(localClearedRev, revision));
      return;
    }
    lastRevisionByKey.set(revKey, revision);
    confirmedLocalDrafts.delete(key);
    if (!remoteDeviceId) {
      localTextEditedAt.delete(key);
      discardLocalTextReplay(key);
      pendingLocalTextReceipts.delete(key);
      queuedLocalTextByKey.delete(key);
    }
    bumpClearEpoch(key);
    lastSyncedTextByKey.delete(key);
    lastSyncedRichByKey.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    dirtyRemoteTextByKey.delete(key);
    imeDeferredTextKeys.delete(key);
    imeCommittedTextByKey.delete(key);
    pendingRemoteClearsByKey.delete(key);
    pendingRemoteRemovedByKey.delete(key);
    inFlightAddIdsByKey.delete(key);
    cancelledAddIdsByKey.delete(key);
    if (remoteDeviceId) removePersistedRemoteComposerDraft(key);
    adapter.flushEditor(localKey);
    adapter.applySyncedState(localKey, {
      op: 'clear',
      text: null,
      attachments: [],
      targetDeviceId: remoteDeviceId,
    });
    if (!remoteDeviceId && sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY && sourceDeviceId) {
      for (const listener of [...remoteNewSessionClearedListeners]) {
        try {
          listener();
        } catch {
        }
      }
    }
  }

  function handleIncomingEvent(
    rawEvent: unknown,
    remoteDeviceId?: string,
    ownerStamp?: DataOwnerPushStamp,
  ): void {
    const activeOwner = adapter.getActiveOwnerId();
    if (!activeOwner) return;
    if (ownerStamp && ownerStamp.dataOwnerId && ownerStamp.dataOwnerId !== activeOwner) {
      return;
    }
    const event = parseComposerDraftChangedEvent(rawEvent);
    if (!event) return;
    if (imeComposing) {
      deferredIncomingEvents.push({ event, remoteDeviceId, ownerStamp });
      return;
    }
    const localKey = fromHostDraftSessionKey(event.sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const pendingReplay = remoteDeviceId ? undefined : pendingLocalTextReplayByKey.get(key);
    if (pendingReplay && event.revision <= pendingReplay.snapshot.revision) return;
    const previous = lastRevisionByKey.get(hostRevisionKey(key, remoteDeviceId));
    if (previous !== undefined && event.revision <= previous) return;
    if (event.op !== 'clear' && !event.draft) {
      applyRecord(
        {
          sessionKey: event.sessionKey,
          text: '',
          attachments: [],
          revision: event.revision,
          updatedAt: event.updatedAt,
        },
        event.op,
        remoteDeviceId,
      );
      return;
    }
    if (event.op === 'clear' || !event.draft) {
      applyClearEvent(event.sessionKey, event.revision, remoteDeviceId, event.sourceDeviceId);
      return;
    }
    applyRecord(event.draft, event.op, remoteDeviceId);
  }

  function ensureSubscriptions(): void {
    if (!localPushUnsub && window.electronAPI?.composerDraft?.onChanged) {
      localPushUnsub = window.electronAPI.composerDraft.onChanged((event, ownerStamp) => {
        handleIncomingEvent(event, undefined, ownerStamp);
      });
    }
    if (!remotePushUnsub && window.electronAPI?.deviceLink?.onRemotePush) {
      remotePushUnsub = window.electronAPI.deviceLink.onRemotePush((push) => {
        if (push.channel !== 'maker:composer-draft:changed') return;
        handleIncomingEvent(push.payload, push.deviceId);
      });
    }
  }

  async function invokeMutate(
    target: DraftSyncTarget,
    mutation: ComposerDraftMutation,
  ) {
    if (target.kind === 'local') {
      const api = window.electronAPI?.composerDraft;
      if (!api) return null;
      return api.mutate(mutation);
    }
    if (isRemoteDeviceUnsupported(target.deviceId)) return null;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return null;
    const epochAtRequest = remotePeerEpochAtRequest(target.deviceId);
    try {
      const raw = await invoke(target.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [mutation]);
      return parseComposerDraftMutateResult(raw);
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        recordRemoteDeviceUnsupported(target.deviceId, epochAtRequest);
        return null;
      }
      throw err;
    }
  }

  async function flushPendingClearForKey(
    key: string,
    ownerId: string,
    generation: number,
  ): Promise<boolean> {
    const pending = pendingRemoteClearsByKey.get(key);
    if (!pending) return true;
    if (pending.ownerId !== ownerId || !isOwnerGenerationCurrent(ownerId, generation)) {
      return false;
    }
    pending.request ??= sendPendingRemoteClear(key, pending, ownerId, generation).finally(() => {
      pending.request = undefined;
    });
    return pending.request;
  }

  async function sendPendingRemoteClear(
    key: string,
    pending: PendingRemoteClearEntry,
    ownerId: string,
    generation: number,
  ): Promise<boolean> {
    if (isRemoteDeviceUnsupported(pending.deviceId)) {
      pendingRemoteClearsByKey.delete(key);
      persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
      return true;
    }
    const revKey = hostRevisionKey(key, pending.deviceId);
    inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
    try {
      const res = await invokeMutate(
        { kind: 'remote', deviceId: pending.deviceId, sessionKey: pending.sessionKey },
        {
          op: 'clear',
          sessionKey: pending.sessionKey,
          reason: pending.reason,
          ...(pending.baseRevision !== undefined ? { baseRevision: pending.baseRevision } : {}),
          updatedAt: pending.clearedAt,
        },
      );
      if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
      if (!res) {
        if (pendingRemoteClearsByKey.get(key) !== pending) return true;
        if (isRemoteDeviceUnsupported(pending.deviceId)) {
          pendingRemoteClearsByKey.delete(key);
          persistRemoteSnapshot(key, pending.localKey, pending.deviceId, pending.sessionKey);
        }
        return false;
      }
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
      if (res.applied) {
        localClearRevisionByKey.set(
          revKey,
          Math.max(localClearRevisionByKey.get(revKey) ?? 0, res.revision),
        );
      }
      settleRemoteClear(key, pending, res.revision, res.applied ? null : res.draft);
      return true;
    } catch {
      return isOwnerGenerationCurrent(ownerId, generation) && !pendingRemoteClearsByKey.has(key);
    } finally {
      if (isOwnerGenerationCurrent(ownerId, generation)) {
        const nextCount = (inFlightLocalClearsByKey.get(revKey) ?? 0) - 1;
        if (nextCount > 0) inFlightLocalClearsByKey.set(revKey, nextCount);
        else inFlightLocalClearsByKey.delete(revKey);
      }
    }
  }

  async function flushRemotePendingForKey(
    key: string,
    localKey: string,
    deviceId: string,
    sessionKey: string,
    ownerId: string,
    generation: number,
  ): Promise<boolean> {
    if (!isOwnerGenerationCurrent(ownerId, generation)) return false;
    const revKey = hostRevisionKey(key, deviceId);
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    if (pendingRemoteClearsByKey.has(key)) {
      const cleared = await flushPendingClearForKey(key, ownerId, generation);
      if (
        !cleared ||
        !isOwnerGenerationCurrent(ownerId, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return false;
      }
    }

    const pendingRemoved = pendingRemoteRemovedByKey.get(key);
    if (pendingRemoved && pendingRemoved.ownerId === ownerId && pendingRemoved.deviceId === deviceId) {
      for (const attachmentId of [...pendingRemoved.ids]) {
        if (
          !isOwnerGenerationCurrent(ownerId, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart)
        ) {
          return false;
        }
        try {
          const baseRevision = lastRevisionByKey.get(revKey);
          const res = await invokeMutate(
            { kind: 'remote', deviceId, sessionKey },
            {
              op: 'removeAttachment',
              sessionKey,
              attachmentId,
              ...(baseRevision !== undefined ? { baseRevision } : {}),
              updatedAt: Date.now(),
            },
          );
          if (
            !isOwnerGenerationCurrent(ownerId, generation) ||
            !isClearEpochCurrent(key, clearEpochAtStart)
          ) {
            return false;
          }
          if (!res) break;
          lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
          pendingRemoved.ids.delete(attachmentId);
          if (pendingRemoved.ids.size === 0) {
            pendingRemoteRemovedByKey.delete(key);
          }
          persistRemoteSnapshot(key, localKey, deviceId, sessionKey);
        } catch {
          break;
        }
      }
    }

    const dirty = dirtyRemoteTextByKey.get(key);
    if (dirty && dirty.ownerId === ownerId && dirty.deviceId === deviceId) {
      if (
        !isOwnerGenerationCurrent(ownerId, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return false;
      }
      try {
        const baseRevision = lastRevisionByKey.get(revKey);
        const res = await invokeMutate(
          { kind: 'remote', deviceId, sessionKey },
          {
            op: 'setText',
            sessionKey,
            text: dirty.plain,
            richDoc: dirty.textDoc ? (dirty.textDoc as Record<string, unknown>) : null,
            ...(baseRevision !== undefined ? { baseRevision } : {}),
            updatedAt: dirty.updatedAt,
          },
        );
        if (
          !isOwnerGenerationCurrent(ownerId, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart)
        ) {
          return false;
        }
        if (res) {
          lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
          if (res.applied) {
            lastSyncedTextByKey.set(key, dirty.plain);
            lastSyncedRichByKey.set(key, dirty.richKey);
            const latest = dirtyRemoteTextByKey.get(key);
            if (latest && latest.plain === dirty.plain && latest.richKey === dirty.richKey) {
              dirtyRemoteTextByKey.delete(key);
            }
            const remaining = dirtyRemoteTextByKey.get(key);
            persistRemoteSnapshot(
              key,
              localKey,
              deviceId,
              sessionKey,
              remaining ? remaining.textDoc : dirty.textDoc,
              remaining ? remaining.updatedAt : dirty.updatedAt,
            );
          } else if (res.draft) {
            const latest = dirtyRemoteTextByKey.get(key);
            if (latest && latest.plain === dirty.plain && latest.richKey === dirty.richKey) {
              dirtyRemoteTextByKey.delete(key);
            }
            applyRecord(res.draft, 'setText', deviceId);
          }
        }
      } catch {
        return true;
      }
    }
    return true;
  }

  async function hydrateOwner(ownerId: string, prefix: string): Promise<void> {
    if (!isHostComposerDraftBridgeAvailable()) return;
    if (initializedOwner === prefix) {
      if (listStatus === 'retryable') await reconcileLocalList(ownerId, prefix, ownerGeneration, true);
      return;
    }
    initializedOwner = prefix;
    ensureSubscriptions();
    const generation = ownerGeneration;

    const remoteSnapshots = readPersistedRemoteComposerDrafts(prefix);
    for (const { localKey, snapshot } of remoteSnapshots) {
      const key = `${prefix}${localKey}`;
      const revKey = hostRevisionKey(key, snapshot.deviceId);
      knownRemoteDeviceByKey.set(key, snapshot.deviceId);
      if (snapshot.revision > 0) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, snapshot.revision));
      }
      if (snapshot.pendingClear) {
        pendingRemoteClearsByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          reason: snapshot.pendingClear.reason,
          ...(snapshot.pendingClear.baseRevision !== undefined
            ? { baseRevision: snapshot.pendingClear.baseRevision }
            : {}),
          clearedAt: snapshot.pendingClear.clearedAt,
        });
      }
      if (snapshot.pendingRemovedAttachmentIds?.length) {
        pendingRemoteRemovedByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          ids: new Set(snapshot.pendingRemovedAttachmentIds),
        });
      }
      if (snapshot.dirtyText) {
        const plain = composerDocumentToPlainText(snapshot.text);
        dirtyRemoteTextByKey.set(key, {
          ownerId,
          localKey,
          deviceId: snapshot.deviceId,
          sessionKey: snapshot.sessionKey,
          textDoc: snapshot.text,
          plain,
          richKey: JSON.stringify(snapshot.text ?? null),
          updatedAt: snapshot.updatedAt,
        });
      }
      if (snapshot.text && (!snapshot.pendingClear || snapshot.dirtyText)) {
        const existing = adapter.getDraftSnapshot(localKey);
        if (!existing.text) {
          adapter.applySyncedState(localKey, {
            op: 'hydrate',
            text: snapshot.text,
            targetDeviceId: snapshot.deviceId,
          });
        }
      }
    }

    const api = window.electronAPI!.composerDraft!;
    try {
      const legacy = readPersistedComposerDrafts(prefix);
      if (legacy.length > 0) {
        const localLegacy: typeof legacy = [];
        const migratedRemoteIds: string[] = [];
        for (const item of legacy) {
          const localKey = item.sessionId;
          const key = `${prefix}${localKey}`;
          const remoteNewDevice = parseRemoteNewMakerDraftKey(localKey);
          const remoteDeviceId =
            remoteNewDevice ??
            (localKey === NEW_MAKER_DRAFT_KEY
              ? null
              : (adapter.resolveRemoteSessionDeviceId?.(localKey) ??
                knownRemoteDeviceByKey.get(key) ??
                null));
          if (remoteDeviceId) {
            const remoteSessionKey = remoteNewDevice ? COMPOSER_DRAFT_NEW_SESSION_KEY : localKey;
            knownRemoteDeviceByKey.set(key, remoteDeviceId);
            if (!dirtyRemoteTextByKey.has(key) && !pendingRemoteClearsByKey.has(key)) {
              const plain = composerDocumentToPlainText(item.text);
              dirtyRemoteTextByKey.set(key, {
                ownerId,
                localKey,
                deviceId: remoteDeviceId,
                sessionKey: remoteSessionKey,
                textDoc: item.text,
                plain,
                richKey: JSON.stringify(item.text ?? null),
                updatedAt: item.updatedAt,
              });
              persistRemoteSnapshot(
                key,
                localKey,
                remoteDeviceId,
                remoteSessionKey,
                item.text,
                item.updatedAt,
              );
              const existing = adapter.getDraftSnapshot(localKey);
              if (!existing.text) {
                adapter.applySyncedState(localKey, {
                  op: 'hydrate',
                  text: item.text,
                  targetDeviceId: remoteDeviceId,
                });
              }
            }
            migratedRemoteIds.push(localKey);
          } else {
            localLegacy.push(item);
          }
        }
        if (migratedRemoteIds.length > 0 && isOwnerGenerationCurrent(ownerId, generation)) {
          clearMigratedPersistedComposerDrafts(prefix, migratedRemoteIds);
        }
        if (localLegacy.length > 0) {
          const entries = localLegacy.map((item) => ({
            sessionKey:
              item.sessionId === NEW_MAKER_DRAFT_KEY
                ? COMPOSER_DRAFT_NEW_SESSION_KEY
                : item.sessionId,
            text: composerDocumentToPlainText(item.text),
            richDoc: item.text as Record<string, unknown>,
            updatedAt: item.updatedAt,
          }));
          await api.mutate({ op: 'importLegacy', entries });
          if (isOwnerGenerationCurrent(ownerId, generation)) {
            clearMigratedPersistedComposerDrafts(
              prefix,
              localLegacy.map((item) => item.sessionId),
            );
          }
        }
      }
    } catch (err) {
      log.warn('legacy composer draft migration failed', err);
    }

    if (!isOwnerGenerationCurrent(ownerId, generation)) return;
    observeReconnect(ownerId, prefix, generation);
    await reconcileLocalList(ownerId, prefix, generation, false);
  }

  function localListTarget(localKey: string, verifiedLocalReplay: boolean): boolean {
    if (localKey === NEW_MAKER_DRAFT_KEY) return true;
    if (adapter.resolveRemoteSessionDeviceId?.(localKey)) return false;
    const key = scopedKey(localKey);
    if (verifiedLocalReplay && !hasRemoteTextWork(key, localKey)) knownRemoteDeviceByKey.delete(key);
    return !knownRemoteDeviceByKey.has(key);
  }

  function hasRemoteTextWork(key: string, localKey: string): boolean {
    return remoteTextInFlight.has(key) || (editRoutes.get(key)?.target.kind === 'remote' && adapter.getDraftSnapshot(localKey).hasPendingLocalTextTimer);
  }

  function recheckLocalReplayRoutes(): void {
    const ownerId = adapter.getActiveOwnerId();
    const prefix = adapter.getOwnerPrefix();
    if (!ownerId || initializedOwner !== prefix) return;
    let returnedToLocal = false;
    for (const [key, replay] of pendingLocalTextReplayByKey) {
      const localKey = key.slice(prefix.length);
      const remote = localKey !== NEW_MAKER_DRAFT_KEY && Boolean(adapter.resolveRemoteSessionDeviceId?.(localKey));
      if (!remote && hasRemoteTextWork(key, localKey)) continue;
      returnedToLocal ||= replay.observedRemoteRoute === true && !remote;
      replay.observedRemoteRoute = remote;
    }
    for (const key of textRoutes.keys()) textRoute(key.slice(prefix.length));
    if (returnedToLocal) void reconcileLocalList(ownerId, prefix, ownerGeneration, true);
  }

  function pruneLocalTextReplays(): void {
    const oldest = Date.now() - COMPOSER_DRAFT_TTL_MS;
    for (const [key, replay] of pendingLocalTextReplayByKey) {
      if (replay.snapshot.updatedAt < oldest) pendingLocalTextReplayByKey.delete(key);
    }
    if (pendingLocalTextReplayByKey.size <= COMPOSER_DRAFT_MAX_ENTRIES) return;
    const entries = [...pendingLocalTextReplayByKey].sort((left, right) => right[1].snapshot.updatedAt - left[1].snapshot.updatedAt);
    for (const [key] of entries.slice(COMPOSER_DRAFT_MAX_ENTRIES)) pendingLocalTextReplayByKey.delete(key);
  }

  async function reconcileLocalList(ownerId: string, prefix: string, generation: number, recovering: boolean,
    resumed?: { listed: ComposerDraftListResult; imeKeys: ReadonlyMap<string, string>; preserve?: string },
  ): Promise<void> {
    if (!isOwnerGenerationCurrent(ownerId, generation)) return;
    const ticket = ++listTicket;
    listStatus = 'pending';
    const documentAtRequest = window.document;
    try {
      const listed = resumed?.listed ?? await window.electronAPI!.composerDraft!.list();
      if (ticket !== listTicket || window.document !== documentAtRequest || !isOwnerGenerationCurrent(ownerId, generation)) return;
      if (imeComposing || imeSettleTimer !== null) {
        reconcileLocalAfterIme = (imeKeys, preserve) => {
          if (ticket === listTicket && window.document === documentAtRequest) {
            void reconcileLocalList(ownerId, prefix, generation, recovering, { listed, imeKeys, preserve });
          }
        };
        return;
      }
      pruneLocalTextReplays();
      const live = new Set(listed.drafts.map(draft => draft.sessionKey));
      for (const draft of listed.drafts) {
        const localKey = fromHostDraftSessionKey(draft.sessionKey);
        const key = prefix + localKey;
        if (key === resumed?.preserve) continue;
        const replay = pendingLocalTextReplayByKey.get(key);
        const replaySnapshot = replay?.snapshot ?? readPersistedLocalComposerDraftReplay(key);
        const revKey = hostRevisionKey(key);
        const replayMatchesScope = replaySnapshot && draft.revision > replaySnapshot.revision &&
          draft.revision >= (lastRevisionByKey.get(revKey) ?? 0);
        if (!localListTarget(localKey, Boolean(replayMatchesScope))) continue;
        if (replayMatchesScope && replaySnapshot && !imeComposing && !inFlightLocalClearsByKey.get(revKey)) {
          if (replay?.explicitEdit) {
            applyRecord(draft, 'hydrate');
            continue;
          }
          adapter.flushEditor(localKey);
          const editor = adapter.getDraftSnapshot(localKey);
          const mayProjectReplay = resumed?.imeKeys.has(key) || editRoutes.get(key)?.target.kind === 'remote' ||
            (!editor.text && !localTextEditedAt.has(key)) ||
            JSON.stringify(editor.text) === JSON.stringify(replaySnapshot.text);
          const attempt = replay?.lastAttempt, richKey = JSON.stringify(docFromDraftRecord(draft));
          const acknowledged = attempt && draft.revision === attempt.baseRevision + 1 && draft.text === attempt.plain && richKey === attempt.richKey;
          if (acknowledged && richKey === JSON.stringify(replaySnapshot.text)) {
            removePersistedLocalComposerDraftReplay(key, replaySnapshot);
            pendingLocalTextReplayByKey.delete(key);
            if (mayProjectReplay) {
              confirmLocalText(key);
              applyRecord(draft, 'hydrate');
              continue;
            }
          } else if (mayProjectReplay) {
            const pending = replay ?? { sessionKey: draft.sessionKey, snapshot: replaySnapshot, reconcileAfterWrite: false };
            if (acknowledged) {
              pending.lastAttempt = undefined;
              pending.snapshot = { ...replaySnapshot, confirmedRevision: draft.revision };
              retainLocalTextReplay(key, pending, replaySnapshot.text, replaySnapshot.updatedAt);
            }
            pending.blockedByLiveRecord = pending.snapshot.confirmedRevision !== draft.revision;
            pendingLocalTextReplayByKey.set(key, pending);
            pruneLocalTextReplays();
            confirmedLocalDrafts.delete(key);
            localTextEditedAt.set(key, replaySnapshot.updatedAt);
            applyRecord(draft, 'hydrate', undefined, replaySnapshot.text);
            if (!pending.blockedByLiveRecord && !inFlightTextByKey.has(key)) {
              void pushLocalReplay(localKey, pending);
            }
            continue;
          } else if (replay && replaySnapshot.confirmedRevision !== draft.revision) {
            replay.blockedByLiveRecord = true;
            lastRevisionByKey.set(revKey, draft.revision);
          }
        }
        if (recovering) {
          adapter.flushEditor(localKey);
          const editor = adapter.getDraftSnapshot(localKey);
          if (localTextEditedAt.has(key) ||
              (confirmedLocalDrafts.has(key) && !localAttachmentsMatch(key, editor.attachments)) ||
              (!confirmedLocalDrafts.has(key) && (editor.text || editor.attachments.length ||
                editor.hasPendingLocalTextTimer || inFlightTextByKey.has(key) ||
                inFlightLocalClearsByKey.get(hostRevisionKey(key))))) continue;
        }
        applyRecord(draft, 'hydrate');
      }
      for (const [sessionKey, clearedAt] of Object.entries(listed.clearedBySessionKey ?? {})) {
        const localKey = fromHostDraftSessionKey(sessionKey);
        const key = prefix + localKey;
        if (key === resumed?.preserve) continue;
        const replay = pendingLocalTextReplayByKey.get(key)?.snapshot ?? readPersistedLocalComposerDraftReplay(key);
        if (!live.has(sessionKey) && localListTarget(localKey, replay?.clearedAt === clearedAt && listed.revision >= replay.revision)) {
          reconcileTombstone(localKey, listed.revision, clearedAt, recovering);
        }
      }
      listStatus = 'ready';
    } catch (err) {
      if (ticket !== listTicket || !isOwnerGenerationCurrent(ownerId, generation)) return;
      listStatus = 'retryable';
      log.warn('composer draft host hydration failed', err);
    }
  }

  function reconcileTombstone(localKey: string, snapshotRevision: number, clearedAt: number, recovering: boolean): void {
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key);
    const target = resolveTarget(localKey);
    if (target?.kind !== 'local' || imeComposing || inFlightLocalClearsByKey.get(revKey) ||
        (lastRevisionByKey.get(revKey) ?? 0) >= snapshotRevision) return;
    const saved = !pendingLocalTextReplayByKey.has(key) && !localTextEditedAt.has(key)
      ? readPersistedLocalComposerDraftReplay(key)
      : null;
    if (saved && saved.clearedAt === clearedAt && snapshotRevision >= saved.revision &&
        !adapter.getDraftSnapshot(localKey).text) {
      localTextEditedAt.set(key, saved.updatedAt);
      pendingLocalTextReplayByKey.set(key, { sessionKey: target.sessionKey, snapshot: saved, reconcileAfterWrite: false });
      adapter.applySyncedState(localKey, { op: 'hydrate', text: saved.text });
      recovering = true;
    }
    if (!confirmedLocalDrafts.has(key) && !localTextEditedAt.has(key)) return;
    const pendingReplay = pendingLocalTextReplayByKey.get(key);
    if (pendingReplay && (pendingReplay.sessionKey !== target.sessionKey ||
        snapshotRevision < pendingReplay.snapshot.revision)) return;
    adapter.flushEditor(localKey);
    const editor = adapter.getDraftSnapshot(localKey);
    const syncedAttachments = syncedAttachmentIdsByKey.get(key);
    const isSyncedAttachment = (file: AttachedFile) => syncedAttachments?.get(file.id) === attachmentSignature(file);
    const editRoute = editRoutes.get(key);
    const editedAt = pendingReplay?.snapshot.updatedAt ??
      (editRoute === textRoute(localKey) ? localTextEditedAt.get(key) : undefined);
    const candidate = pendingReplay?.snapshot.text ?? editor.text;
    const replayText = recovering && editedAt !== undefined && editedAt >= clearedAt &&
      Date.now() - editedAt <= COMPOSER_DRAFT_TTL_MS && candidate &&
      composerDocumentToPlainText(candidate).trim() ? candidate : null;
    if (imeComposing) return;
    if (!replayText && (editedAt !== undefined || !confirmedLocalDrafts.has(key) || editor.hasPendingLocalTextTimer ||
        inFlightTextByKey.has(key) || queuedLocalTextByKey.has(key) ||
        JSON.stringify(editor.text) !== lastSyncedRichByKey.get(key) ||
        !localAttachmentsMatch(key, editor.attachments))) return;
    if (pendingReplay?.snapshot.clearedAt !== clearedAt) {
      bumpClearEpoch(key);
      confirmedLocalDrafts.delete(key);
      syncedAttachmentIdsByKey.delete(key);
      lastSyncedRichByKey.delete(key);
      lastSyncedTextByKey.delete(key);
    }
    if (replayText && editedAt !== undefined) {
      const replay = pendingReplay?.snapshot.clearedAt === clearedAt
        ? pendingReplay
        : {
            sessionKey: target.sessionKey,
            snapshot: { v: 1 as const, text: replayText, updatedAt: editedAt, clearedAt, revision: snapshotRevision },
            reconcileAfterWrite: false,
          };
      pendingLocalTextReplayByKey.set(key, replay);
      replay.blockedByLiveRecord = false;
      retainLocalTextReplay(key, replay, replayText, editedAt);
      const attachments = editor.attachments.filter(file => !isSyncedAttachment(file));
      if (pendingReplay && editRoute && editRoute !== textRoute(localKey)) {
        adapter.applySyncedState(localKey, { op: 'hydrate', text: replayText, attachments });
      } else if (attachments.length !== editor.attachments.length) {
        adapter.applySyncedState(localKey, { op: 'removeAttachment', attachments });
      }
      if (inFlightTextByKey.has(key)) replay.reconcileAfterWrite = true;
      else void pushLocalReplay(localKey, replay);
      return;
    }
    lastRevisionByKey.set(revKey, snapshotRevision);
    localTextEditedAt.delete(key);
    adapter.applySyncedState(localKey, { op: 'clear', text: null, attachments: [] });
  }

  function observeReconnect(ownerId: string, prefix: string, generation: number): void {
    const api = window.electronAPI;
    if (unsubscribeRecovery || !api?.hostClientMode || !api.hostConnection) return;
    let connected: { connection: number; recovery: number } | undefined;
    let interrupted = false;
    unsubscribeRecovery = api.hostConnection.onStateChanged(state => {
      if (!isOwnerGenerationCurrent(ownerId, generation)) return;
      if (state.status !== 'connected') {
        interrupted = true;
        listStatus = 'retryable';
        ++listTicket;
        return;
      }
      const changed = interrupted || (connected &&
        (connected.connection !== state.connection || connected.recovery !== state.recovery));
      connected = state;
      interrupted = false;
      if (changed) void reconcileLocalList(ownerId, prefix, generation, true);
    });
  }

  function markLocalTextEdit(localKey: string): void {
    const route = textRoute(localKey);
    if (!route) return;
    const key = scopedKey(localKey);
    editRoutes.set(key, route);
    if (route.target.kind !== 'local' || (imeDeferredTextKeys.has(key) &&
        (reconcileLocalAfterIme || (listStatus === 'pending' && (imeComposing || imeSettleTimer !== null))))) return;
    confirmedLocalDrafts.delete(key);
    localTextEditedAt.set(key, Date.now());
    pendingLocalTextReceipts.delete(key);
    const replay = pendingLocalTextReplayByKey.get(key);
    const revision = lastRevisionByKey.get(hostRevisionKey(key));
    if (replay?.blockedByLiveRecord && revision !== undefined) replay.explicitEdit = { route, revision };
  }

  function confirmLocalText(key: string): void {
    localTextEditedAt.delete(key);
    discardLocalTextReplay(key);
    confirmedLocalDrafts.add(key);
  }

  function retainLocalTextReplay(key: string, replay: PendingLocalTextReplay, text: JSONContent, updatedAt: number): void {
    replay.snapshot = { ...replay.snapshot, text, updatedAt };
    pruneLocalTextReplays();
    if (!writePersistedLocalComposerDraftReplay(adapter.getOwnerPrefix(), key, replay.snapshot)) {
      log.warn('could not retain local draft replay for reopen');
    }
  }

  function discardLocalTextReplay(key: string, includePersisted = false): void {
    const replay = pendingLocalTextReplayByKey.get(key)?.snapshot ??
      (includePersisted ? readPersistedLocalComposerDraftReplay(key) : null);
    if (replay) removePersistedLocalComposerDraftReplay(key, replay);
    pendingLocalTextReplayByKey.delete(key);
  }

  async function syncRemoteDraft(deviceId: string, sessionKey: string): Promise<void> {
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!deviceId || !ownerAtStart) return;
    if (isRemoteDeviceUnsupported(deviceId)) return;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    ensureSubscriptions();
    const generation = ownerGeneration;
    const localKey = fromHostDraftSessionKey(sessionKey, deviceId);
    const key = scopedKey(localKey);

    if (
      pendingRemoteClearsByKey.has(key) ||
      pendingRemoteRemovedByKey.has(key) ||
      dirtyRemoteTextByKey.has(key)
    ) {
      const flushed = await flushRemotePendingForKey(
        key,
        localKey,
        deviceId,
        sessionKey,
        ownerAtStart,
        generation,
      );
      if (!flushed || !isOwnerGenerationCurrent(ownerAtStart, generation)) return;
    }

    if (isRemoteDeviceUnsupported(deviceId)) return;
    const clearEpochAtGet = clearEpochByKey.get(key) ?? 0;
    const peerEpochAtGet = remotePeerEpochAtRequest(deviceId);
    try {
      const raw = await invoke(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      if (
        !isOwnerGenerationCurrent(ownerAtStart, generation) ||
        !isClearEpochCurrent(key, clearEpochAtGet)
      ) {
        return;
      }
      const parsed = parseComposerDraftGetResult(raw);
      if (!parsed) return;
      if (parsed.draft) {
        applyRecord(parsed.draft, 'hydrate', deviceId);
      } else {
        const revKey = hostRevisionKey(key, deviceId);
        const prevRev = lastRevisionByKey.get(revKey) ?? 0;
        if (parsed.revision < prevRev) return;
        if (
          parsed.clearedAt !== undefined &&
          lastRevisionByKey.has(revKey) &&
          !dirtyRemoteTextByKey.has(key) &&
          !imeDeferredTextKeys.has(key)
        ) {
          applyClearEvent(sessionKey, parsed.revision, deviceId);
        } else {
          lastRevisionByKey.set(revKey, Math.max(prevRev, parsed.revision));
        }
      }
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        recordRemoteDeviceUnsupported(deviceId, peerEpochAtGet);
        return;
      }
      log.debug('syncRemoteDraft failed', { deviceId, sessionKey, error: String(err) });
    }
  }

  function pushLocalReplay(localKey: string, replay: PendingLocalTextReplay): Promise<void> | undefined {
    const route = textRoute(localKey);
    if (route?.target.kind === 'local' && route.target.sessionKey === replay.sessionKey) {
      return pushText(localKey, replay.snapshot.text, { route, replay });
    }
  }

  async function pushText(
    localKey: string,
    latestTextDoc: JSONContent | null,
    { allowDuringIme = false, route, replay }: { allowDuringIme?: boolean; route?: TextRoute; replay?: PendingLocalTextReplay } = {},
  ): Promise<void> {
    pruneLocalTextReplays();
    const key = scopedKey(localKey);
    const currentRoute = textRoute(localKey);
    route ??= editRoutes.get(key) ?? currentRoute;
    const ownerAtStart = adapter.getActiveOwnerId();
    if (route?.target.kind === 'remote' && currentRoute?.target.kind === 'remote') route = currentRoute;
    if (!route || route !== currentRoute || !ownerAtStart) return;
    const { target } = route;
    const generation = ownerGeneration;
    const pendingReplay = target.kind === 'local' ? pendingLocalTextReplayByKey.get(key) : undefined;
    if (replay && pendingReplay !== replay) return;
    const inFlight = target.kind === 'local' ? inFlightTextByKey : remoteTextInFlight;
    let textDoc = latestTextDoc;
    if (!allowDuringIme && (imeComposing || imeSettleTimer !== null)) {
      imeDeferredTextKeys.set(key, localKey);
      if ((target.kind === 'local' && (reconcileLocalAfterIme || pendingReplay)) || !imeCommittedTextByKey.has(key)) return;
      textDoc = imeCommittedTextByKey.get(key) ?? null;
      if (isTextSynced(key, textDoc)) return;
    } else {
      imeDeferredTextKeys.delete(key);
    }
    const plain = composerDocumentToPlainText(textDoc);
    const richKey = JSON.stringify(textDoc ?? null);
    const updatedAt = target.kind === 'local' ? replay?.snapshot.updatedAt ?? localTextEditedAt.get(key) ?? Date.now() : Date.now();

    if (target.kind === 'remote') {
      dirtyRemoteTextByKey.set(key, {
        ownerId: ownerAtStart,
        localKey,
        deviceId: target.deviceId,
        sessionKey: target.sessionKey,
        textDoc,
        plain,
        richKey,
        updatedAt,
      });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, textDoc, updatedAt);
      if (isRemoteDeviceUnsupported(target.deviceId)) {
        recheckLocalReplayRoutes();
        return;
      }
      if (inFlight.has(key)) return;
    } else {
      if (pendingReplay && !replay && editRoutes.get(key) === route && localTextEditedAt.has(key)) {
        if (textDoc && plain.trim()) retainLocalTextReplay(key, pendingReplay, textDoc, updatedAt);
        else discardLocalTextReplay(key);
      } else if (pendingReplay && !replay) {
        return;
      }
      if (pendingReplay?.blockedByLiveRecord && (replay || pendingReplay.explicitEdit?.route !== route ||
          pendingReplay.explicitEdit.revision !== lastRevisionByKey.get(hostRevisionKey(key)))) return;
      if (inFlightTextByKey.has(key)) {
        queuedLocalTextByKey.set(key, { text: textDoc, route });
        return;
      }
      if (
        !replay && lastSyncedTextByKey.get(key) === plain &&
        lastSyncedRichByKey.get(key) === richKey
      ) {
        return;
      }
    }

    inFlight.add(key);
    const receipt = target.kind === 'local' ? Symbol() : undefined;
    if (receipt) pendingLocalTextReceipts.set(key, receipt);
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    try {
      if (target.kind === 'remote' && pendingRemoteClearsByKey.has(key)) {
        const cleared = await flushPendingClearForKey(key, ownerAtStart, generation);
        if (
          !cleared ||
          !isOwnerGenerationCurrent(ownerAtStart, generation) ||
          !isClearEpochCurrent(key, clearEpochAtStart)
        ) {
          return;
        }
      }
      if (target.kind === 'local' && route !== textRoute(localKey)) return;
      const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
      const lastRevision = lastRevisionByKey.get(revKey);
      const baseRevision = pendingReplay ? Math.max(lastRevision ?? 0, pendingReplay.snapshot.revision) : lastRevision;
      if (pendingReplay && baseRevision !== undefined) pendingReplay.lastAttempt = { plain, richKey, baseRevision };
      const res = await invokeMutate(target, {
        op: 'setText',
        sessionKey: target.sessionKey,
        text: plain,
        richDoc: textDoc ? (textDoc as Record<string, unknown>) : null,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt,
      });
      if (!isOwnerGenerationCurrent(ownerAtStart, generation)) return;
      if (!isClearEpochCurrent(key, clearEpochAtStart)) return;
      if (!res) return;
      if (pendingReplay) pendingReplay.lastAttempt = undefined;
      if (target.kind === 'local' && !res.applied && !res.draft && res.clearedAt !== undefined) return;
      lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
      if (res.applied) {
        if (receipt && pendingLocalTextReceipts.get(key) === receipt) {
          confirmLocalText(key);
        } else if (pendingReplay && pendingLocalTextReplayByKey.get(key) === pendingReplay &&
            res.revision > pendingReplay.snapshot.revision) {
          pendingReplay.snapshot = { ...pendingReplay.snapshot, confirmedRevision: res.revision };
          pendingReplay.blockedByLiveRecord = (lastRevisionByKey.get(revKey) ?? 0) > res.revision;
          retainLocalTextReplay(key, pendingReplay, pendingReplay.snapshot.text, pendingReplay.snapshot.updatedAt);
        }
        if (target.kind === 'remote' || route === textRoute(localKey)) {
          lastSyncedTextByKey.set(key, plain);
          lastSyncedRichByKey.set(key, richKey);
        }
        if (target.kind === 'remote') {
          const latest = dirtyRemoteTextByKey.get(key);
          if (latest && latest.plain === plain && latest.richKey === richKey) {
            dirtyRemoteTextByKey.delete(key);
          }
          const remaining = dirtyRemoteTextByKey.get(key);
          persistRemoteSnapshot(
            key,
            localKey,
            target.deviceId,
            target.sessionKey,
            remaining ? remaining.textDoc : textDoc,
            remaining ? remaining.updatedAt : updatedAt,
          );
        }
      } else if (res.draft && (target.kind === 'remote' || route === textRoute(localKey))) {
        if (target.kind === 'remote') {
          const latest = dirtyRemoteTextByKey.get(key);
          if (latest && latest.plain === plain && latest.richKey === richKey) {
            dirtyRemoteTextByKey.delete(key);
          }
        }
        applyRecord(
          res.draft,
          'setText',
          target.kind === 'remote' ? target.deviceId : undefined,
        );
      }
    } catch (err) {
      log.debug('pushText failed', { localKey, error: String(err) });
    } finally {
      if (receipt && pendingLocalTextReceipts.get(key) === receipt) pendingLocalTextReceipts.delete(key);
      if (isOwnerGenerationCurrent(ownerAtStart, generation)) {
        inFlight.delete(key);
        if (target.kind === 'remote') {
          const nextDirty = dirtyRemoteTextByKey.get(key);
          if (
            nextDirty &&
            (nextDirty.plain !== plain || nextDirty.richKey !== richKey) &&
            !isRemoteDeviceUnsupported(target.deviceId)
          ) {
            void pushText(localKey, nextDirty.textDoc, { route });
          }
          recheckLocalReplayRoutes();
        } else if (pendingLocalTextReplayByKey.get(key)?.reconcileAfterWrite) {
          pendingLocalTextReplayByKey.get(key)!.reconcileAfterWrite = false;
          queuedLocalTextByKey.delete(key);
          const currentTarget = resolveTarget(localKey);
          if (currentTarget?.kind === 'local' && currentTarget.sessionKey === target.sessionKey) {
            void reconcileLocalList(ownerAtStart, adapter.getOwnerPrefix(), generation, true);
          }
        } else if (queuedLocalTextByKey.has(key)) {
          const queued = queuedLocalTextByKey.get(key)!;
          queuedLocalTextByKey.delete(key);
          const nextLocal = queued.text;
          const nextPlain = composerDocumentToPlainText(nextLocal);
          const nextRichKey = JSON.stringify(nextLocal ?? null);
          if (nextPlain !== plain || nextRichKey !== richKey || !isClearEpochCurrent(key, clearEpochAtStart)) {
            void pushText(localKey, nextLocal, { route: queued.route });
          }
        }
      }
    }
  }

  async function syncAttachmentDiff(
    localKey: string,
    attachments: readonly AttachedFile[],
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || !ownerAtStart) return;
    const generation = ownerGeneration;
    const key = scopedKey(localKey);
    const prevMap = syncedAttachmentIdsByKey.get(key) ?? new Map<string, string>();
    const currentIds = new Set(attachments.map((file) => file.id));

    const recordPendingRemoteRemoval = (attachmentId: string) => {
      if (target.kind !== 'remote') return;
      let entry = pendingRemoteRemovedByKey.get(key);
      if (!entry) {
        entry = {
          ownerId: ownerAtStart,
          localKey,
          deviceId: target.deviceId,
          sessionKey: target.sessionKey,
          ids: new Set(),
        };
        pendingRemoteRemovedByKey.set(key, entry);
      }
      entry.ids.add(attachmentId);
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey);
    };

    const clearCancelledAndPendingRemoval = (attachmentId: string) => {
      const cancelledSet = cancelledAddIdsByKey.get(key);
      if (cancelledSet) {
        cancelledSet.delete(attachmentId);
        if (cancelledSet.size === 0) cancelledAddIdsByKey.delete(key);
      }
      if (target.kind === 'remote') {
        const entry = pendingRemoteRemovedByKey.get(key);
        if (entry) {
          entry.ids.delete(attachmentId);
          if (entry.ids.size === 0) pendingRemoteRemovedByKey.delete(key);
          persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey);
        }
      }
    };

    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const clearEpochAtStart = clearEpochByKey.get(key) ?? 0;
    const sendRemoveAttachment = (attachmentId: string, baseRevisionOverride?: number) => {
      const localRemovals = target.kind === 'local' ? inFlightLocalAttachmentRemovals.get(key) ?? new Set<string>() : undefined;
      if (localRemovals?.has(attachmentId)) return;
      if (localRemovals) {
        localRemovals.add(attachmentId);
        inFlightLocalAttachmentRemovals.set(key, localRemovals);
      }
      const baseRevision = baseRevisionOverride ?? lastRevisionByKey.get(revKey);
      void invokeMutate(target, {
        op: 'removeAttachment',
        sessionKey: target.sessionKey,
        attachmentId,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (!isOwnerGenerationCurrent(ownerAtStart, generation)) return;
          if (!res) return;
          if (localRemovals) {
            if (!isClearEpochCurrent(key, clearEpochAtStart) || (!res.applied && !res.draft)) return;
            if (res.applied && res.revision >= (lastRevisionByKey.get(revKey) ?? 0)) {
              syncedAttachmentIdsByKey.get(key)?.delete(attachmentId);
            }
          }
          lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
          clearCancelledAndPendingRemoval(attachmentId);
        })
        .catch((err) => {
          log.debug('removeAttachment sync failed', {
            localKey,
            id: attachmentId,
            error: String(err),
          });
        })
        .finally(() => {
          if (localRemovals && isOwnerGenerationCurrent(ownerAtStart, generation)) {
            localRemovals.delete(attachmentId);
            if (localRemovals.size === 0) inFlightLocalAttachmentRemovals.delete(key);
          }
        });
    };

    for (const prevId of [...prevMap.keys()]) {
      if (currentIds.has(prevId)) continue;
      if (target.kind === 'remote') prevMap.delete(prevId);
      recordPendingRemoteRemoval(prevId);
      sendRemoveAttachment(prevId);
    }

    const inFlightForKey = inFlightAddIdsByKey.get(key);
    if (inFlightForKey) {
      for (const pendingId of [...inFlightForKey]) {
        if (currentIds.has(pendingId)) continue;
        let cancelled = cancelledAddIdsByKey.get(key);
        if (!cancelled) {
          cancelled = new Set();
          cancelledAddIdsByKey.set(key, cancelled);
        }
        cancelled.add(pendingId);
        recordPendingRemoteRemoval(pendingId);
      }
    }

    if (target.kind === 'remote' && attachments.length > 0 && pendingRemoteClearsByKey.has(key)) {
      const cleared = await flushPendingClearForKey(key, ownerAtStart, generation);
      if (
        !cleared ||
        !isOwnerGenerationCurrent(ownerAtStart, generation) ||
        !isClearEpochCurrent(key, clearEpochAtStart)
      ) {
        return;
      }
    }

    for (const file of attachments) {
      const sig = attachmentSignature(file);
      if (prevMap.get(file.id) === sig &&
          !inFlightLocalAttachmentRemovals.get(key)?.has(file.id)) continue;
      const input = toHostAttachmentInput(file, target);
      if (!input) continue;
      const flightKey = `${key}\u0000${file.id}\u0000${sig}`;
      if (inFlightAttachmentIds.has(flightKey)) continue;
      inFlightAttachmentIds.add(flightKey);
      let activeIds = inFlightAddIdsByKey.get(key);
      if (!activeIds) {
        activeIds = new Set();
        inFlightAddIdsByKey.set(key, activeIds);
      }
      activeIds.add(file.id);
      const cancelledOnStart = cancelledAddIdsByKey.get(key);
      if (cancelledOnStart) {
        cancelledOnStart.delete(file.id);
        if (cancelledOnStart.size === 0) cancelledAddIdsByKey.delete(key);
      }
      const baseRevision = lastRevisionByKey.get(revKey);
      void invokeMutate(target, {
        op: 'addAttachment',
        sessionKey: target.sessionKey,
        attachment: input,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (!isOwnerGenerationCurrent(ownerAtStart, generation)) return;
          if (!isClearEpochCurrent(key, clearEpochAtStart)) return;
          if (target.kind === 'local' && res && !res.applied && !res.draft && res.clearedAt !== undefined) return;
          const wasCancelled =
            Boolean(cancelledAddIdsByKey.get(key)?.has(file.id)) ||
            Boolean(pendingRemoteRemovedByKey.get(key)?.ids.has(file.id));
          if (wasCancelled) {
            if (res) {
              lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
            }
            if (res?.applied) {
              sendRemoveAttachment(file.id, res.revision);
            } else {
              clearCancelledAndPendingRemoval(file.id);
            }
            return;
          }
          if (!res) return;
          lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
          if (!res.applied) return;
          const map = syncedAttachmentIdsByKey.get(key) ?? new Map<string, string>();
          map.set(file.id, sig);
          syncedAttachmentIdsByKey.set(key, map);
          if (target.kind === 'remote' && res.attachment) {
            adapter.tagAttachmentMaterialized(localKey, file.id, {
              deviceId: target.deviceId,
              mediaUrl: res.attachment.mediaUrl,
              stagedPath: res.attachment.stagedPath,
              sourceUrl: file.url,
              sourcePath: file.path,
            });
          }
        })
        .catch((err) => {
          if (target.kind === 'local' && cancelledAddIdsByKey.get(key)?.has(file.id)) {
            clearCancelledAndPendingRemoval(file.id);
          }
          log.debug('addAttachment sync failed', { localKey, id: file.id, error: String(err) });
        })
        .finally(() => {
          inFlightAttachmentIds.delete(flightKey);
          const idPrefix = `${key}\u0000${file.id}\u0000`;
          let stillActive = false;
          for (const activeFlight of inFlightAttachmentIds) {
            if (activeFlight.startsWith(idPrefix)) {
              stillActive = true;
              break;
            }
          }
          if (!stillActive) {
            const set = inFlightAddIdsByKey.get(key);
            if (set) {
              set.delete(file.id);
              if (set.size === 0) inFlightAddIdsByKey.delete(key);
            }
          }
        });
    }
  }

  async function pushClear(
    localKey: string,
    reason: ComposerDraftClearReason = 'manual',
  ): Promise<void> {
    const target = resolveTarget(localKey);
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!target || !ownerAtStart) return;
    const generation = ownerGeneration;
    const key = scopedKey(localKey);
    const revKey = hostRevisionKey(key, targetRemoteDeviceId(target));
    const baseRevision = lastRevisionByKey.get(revKey);
    const clearedAt = Date.now();
    bumpClearEpoch(key);
    confirmedLocalDrafts.delete(key);
    localTextEditedAt.delete(key);
    if (target.kind === 'local') discardLocalTextReplay(key, true);
    pendingLocalTextReceipts.delete(key);
    lastSyncedTextByKey.delete(key);
    lastSyncedRichByKey.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    dirtyRemoteTextByKey.delete(key);
    queuedLocalTextByKey.delete(key);
    imeDeferredTextKeys.delete(key);
    imeCommittedTextByKey.delete(key);
    pendingRemoteRemovedByKey.delete(key);
    inFlightAddIdsByKey.delete(key);
    cancelledAddIdsByKey.delete(key);

    if (target.kind === 'remote') {
      if (isRemoteDeviceUnsupported(target.deviceId)) {
        pendingRemoteClearsByKey.delete(key);
        removePersistedRemoteComposerDraft(key);
        return;
      }
      pendingRemoteClearsByKey.set(key, {
        ownerId: ownerAtStart,
        localKey,
        deviceId: target.deviceId,
        sessionKey: target.sessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        clearedAt,
      });
      persistRemoteSnapshot(key, localKey, target.deviceId, target.sessionKey, null, clearedAt);
      await flushPendingClearForKey(key, ownerAtStart, generation);
      return;
    }

    inFlightLocalClearsByKey.set(revKey, (inFlightLocalClearsByKey.get(revKey) ?? 0) + 1);
    try {
      const res = await invokeMutate(target, {
        op: 'clear',
        sessionKey: target.sessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: clearedAt,
      });
      if (!isOwnerGenerationCurrent(ownerAtStart, generation)) return;
      if (res) {
        lastRevisionByKey.set(revKey, Math.max(lastRevisionByKey.get(revKey) ?? 0, res.revision));
        if (res.applied) {
          localClearRevisionByKey.set(
            revKey,
            Math.max(localClearRevisionByKey.get(revKey) ?? 0, res.revision),
          );
        }
      }
    } catch (err) {
      log.debug('pushClear failed', { localKey, error: String(err) });
    } finally {
      if (isOwnerGenerationCurrent(ownerAtStart, generation)) {
        const nextCount = (inFlightLocalClearsByKey.get(revKey) ?? 0) - 1;
        if (nextCount > 0) inFlightLocalClearsByKey.set(revKey, nextCount);
        else inFlightLocalClearsByKey.delete(revKey);
      }
    }
  }

  function setImeComposing(active: boolean, localKey?: string | null): void {
    if (active) {
      if (imeSettleTimer !== null) releaseImeHold({ leaveToPendingTimer: true });
      imeComposing = true;
      if (localKey && adapter.getActiveOwnerId()) {
        const key = scopedKey(localKey);
        adapter.flushEditor(localKey);
        const { text, hasPendingLocalTextTimer } = adapter.getDraftSnapshot(localKey);
        imeCommittedTextByKey.set(key, text);
        imePreexistingEdit = hasPendingLocalTextTimer && localTextEditedAt.has(key) ? key : undefined;
        imeDeferredTextKeys.set(key, localKey);
      }
      return;
    }
    if (!imeComposing) return;
    imeComposing = false;
    if (deferredIncomingEvents.length > 0) {
      const pending = deferredIncomingEvents;
      deferredIncomingEvents = [];
      for (const item of pending) {
        handleIncomingEvent(item.event, item.remoteDeviceId, item.ownerStamp);
      }
    }
    startImeSettle();
  }

  function isTextSynced(key: string, textDoc: JSONContent | null): boolean {
    return (
      !inFlightTextByKey.has(key) &&
      !queuedLocalTextByKey.has(key) &&
      !dirtyRemoteTextByKey.has(key) &&
      (lastSyncedTextByKey.get(key) ?? '') === composerDocumentToPlainText(textDoc) &&
      (lastSyncedRichByKey.get(key) ?? 'null') === JSON.stringify(textDoc ?? null)
    );
  }

  function cancelImeSettle(): void {
    if (imeSettleTimer === null) return;
    clearTimeout(imeSettleTimer);
    imeSettleTimer = null;
  }

  function startImeSettle(): void {
    cancelImeSettle();
    const generation = ownerGeneration;
    imeSettleTimer = setTimeout(() => {
      imeSettleTimer = null;
      if (generation === ownerGeneration) releaseImeHold({ leaveToPendingTimer: true });
    }, IME_COMMIT_SETTLE_MS);
  }

  function flushImeDeferredText(): void {
    releaseImeHold({ leaveToPendingTimer: false });
  }

  function releaseImeHold({ leaveToPendingTimer }: { leaveToPendingTimer: boolean }): void {
    cancelImeSettle();
    const preserve = imePreexistingEdit;
    imePreexistingEdit = undefined;
    if (reconcileLocalAfterIme && !imeComposing) {
      const pending = new Map(imeDeferredTextKeys);
      const edited = [...pending].flatMap(([key, localKey]) => {
        adapter.flushEditor(localKey);
        const { text } = adapter.getDraftSnapshot(localKey);
        const before = imeCommittedTextByKey.get(key) ?? null;
        return key !== preserve && (JSON.stringify(text) === JSON.stringify(before) ||
          (!composerDocumentToPlainText(text) && !composerDocumentToPlainText(before)))
          ? [] : [{ localKey, text, route: editRoutes.get(key) ?? textRoute(localKey) }];
      });
      imeDeferredTextKeys.clear();
      imeCommittedTextByKey.clear();
      const reconcile = reconcileLocalAfterIme;
      reconcileLocalAfterIme = undefined;
      reconcile(pending, preserve);
      for (const { localKey, text, route } of edited) {
        if (!route || route !== textRoute(localKey)) continue;
        markLocalTextEdit(localKey);
        adapter.applySyncedState(localKey, { op: 'setText', text, targetDeviceId: targetRemoteDeviceId(route.target) });
        void pushText(localKey, text, { route });
      }
      return;
    }
    imeCommittedTextByKey.clear();
    const pending = [...imeDeferredTextKeys.entries()];
    imeDeferredTextKeys.clear();
    for (const [key, localKey] of pending) {
      adapter.flushEditor(localKey);
      const snapshot = adapter.getDraftSnapshot(localKey);
      if (leaveToPendingTimer && snapshot.hasPendingLocalTextTimer) continue;
      if (isTextSynced(key, snapshot.text)) continue;
      void pushText(localKey, snapshot.text, { allowDuringIme: true });
    }
  }

  function onRemoteNewSessionDraftCleared(listener: () => void): () => void {
    remoteNewSessionClearedListeners.add(listener);
    return () => {
      remoteNewSessionClearedListeners.delete(listener);
    };
  }

  function collectRemoteDeviceTargets(
    deviceId: string,
    ownerId: string,
  ): Map<string, { localKey: string; sessionKey: string }> {
    const targets = new Map<string, { localKey: string; sessionKey: string }>();
    for (const [key, entry] of pendingRemoteClearsByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    for (const [key, entry] of pendingRemoteRemovedByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    for (const [key, entry] of dirtyRemoteTextByKey.entries()) {
      if (entry.ownerId === ownerId && entry.deviceId === deviceId) {
        targets.set(key, { localKey: entry.localKey, sessionKey: entry.sessionKey });
      }
    }
    return targets;
  }

  async function flushRemoteDeviceTargets(
    deviceId: string,
    ownerId: string,
    generation: number,
  ): Promise<void> {
    for (const [key, info] of collectRemoteDeviceTargets(deviceId, ownerId)) {
      if (!isOwnerGenerationCurrent(ownerId, generation) || isRemoteDeviceUnsupported(deviceId)) {
        return;
      }
      const flushed = await flushRemotePendingForKey(
        key,
        info.localKey,
        deviceId,
        info.sessionKey,
        ownerId,
        generation,
      );
      if (!flushed || !isOwnerGenerationCurrent(ownerId, generation)) continue;
      await syncRemoteDraft(deviceId, info.sessionKey);
    }
  }

  function flushRemoteDevicePending(deviceId: string): Promise<void> {
    const active = remoteDeviceFlushes.get(deviceId);
    if (active) {
      active.rerun = true;
      return active.done;
    }
    const ownerAtStart = adapter.getActiveOwnerId();
    if (!ownerAtStart) return Promise.resolve();
    const generation = ownerGeneration;
    const flight: RemoteDraftDeviceFlush = { rerun: false, done: Promise.resolve() };
    remoteDeviceFlushes.set(deviceId, flight);
    flight.done = (async () => {
      try {
        do {
          flight.rerun = false;
          await flushRemoteDeviceTargets(deviceId, ownerAtStart, generation);
        } while (flight.rerun && isOwnerGenerationCurrent(ownerAtStart, generation));
      } catch (err) {
        log.debug('remote draft reconnect flush failed', { deviceId, error: String(err) });
      } finally {
        if (remoteDeviceFlushes.get(deviceId) === flight) remoteDeviceFlushes.delete(deviceId);
      }
    })();
    return flight.done;
  }

  function shouldRetryRemoteDevicePendingOnRoutinePresence(
    deviceId: string,
    ownerId: string,
    peer: RemoteDraftPeerState,
    now: number,
  ): boolean {
    const wait = (peer.routineRetryAt ?? 0) - now;
    if (wait > 0 && wait <= REMOTE_DRAFT_ROUTINE_RETRY_MS) return false;
    if (isRemoteDeviceUnsupported(deviceId)) return false;
    return collectRemoteDeviceTargets(deviceId, ownerId).size > 0;
  }

  function observeRemoteDevicePresence(presence: RemoteDraftDevicePresence): void {
    const { deviceId } = presence;
    const ownerId = adapter.getActiveOwnerId();
    if (!deviceId || !ownerId) return;
    const previous = remotePeers.get(deviceId);
    const observedVersion = normalizePeerAppVersion(presence.appVersion);
    const versionChanged = Boolean(
      observedVersion && previous?.appVersion && observedVersion !== previous.appVersion,
    );
    const wentOffline = !presence.online && previous?.online === true;
    const cameOnline = presence.online && previous?.online !== true;
    const peer: RemoteDraftPeerState = {
      ...previous,
      online: presence.online,
      appVersion: observedVersion ?? previous?.appVersion,
      epoch: !previous || versionChanged || wentOffline ? ++nextRemotePeerEpoch : previous.epoch,
    };
    rememberRemotePeer(deviceId, peer);
    if (!presence.online) return;
    if (cameOnline || versionChanged) {
      void flushRemoteDevicePending(deviceId);
      return;
    }
    const now = Date.now();
    if (!shouldRetryRemoteDevicePendingOnRoutinePresence(deviceId, ownerId, peer, now)) return;
    peer.routineRetryAt = now + REMOTE_DRAFT_ROUTINE_RETRY_MS;
    void flushRemoteDevicePending(deviceId);
  }

  function forgetRemoteDevicePresence(): void {
    for (const peer of remotePeers.values()) peer.online = undefined;
  }

  function markRemoteDeviceReconnected(deviceId: string): Promise<void> {
    if (!deviceId || !adapter.getActiveOwnerId()) return Promise.resolve();
    const previous = remotePeers.get(deviceId);
    rememberRemotePeer(deviceId, { ...previous, epoch: ++nextRemotePeerEpoch });
    return flushRemoteDevicePending(deviceId);
  }

  function resetOwnerState(): void {
    ownerGeneration += 1;
    unsubscribeRecovery?.();
    unsubscribeRecovery = undefined;
    confirmedLocalDrafts.clear();
    localTextEditedAt.clear();
    textRoutes.clear();
    editRoutes.clear();
    pendingLocalTextReplayByKey.clear();
    pendingLocalTextReceipts.clear();
    inFlightLocalAttachmentRemovals.clear();
    lastRevisionByKey.clear();
    lastSyncedTextByKey.clear();
    lastSyncedRichByKey.clear();
    syncedAttachmentIdsByKey.clear();
    pendingRemoteClearsByKey.clear();
    dirtyRemoteTextByKey.clear();
    pendingRemoteRemovedByKey.clear();
    knownRemoteDeviceByKey.clear();
    clearEpochByKey.clear();
    inFlightLocalClearsByKey.clear();
    localClearRevisionByKey.clear();
    inFlightTextByKey.clear();
    remoteTextInFlight.clear();
    queuedLocalTextByKey.clear();
    inFlightAddIdsByKey.clear();
    cancelledAddIdsByKey.clear();
    inFlightAttachmentIds.clear();
    unsupportedRemoteDevices.clear();
    remotePeers.clear();
    remoteDeviceFlushes.clear();
    initializedOwner = undefined;
    listStatus = 'initializing';
    deferredIncomingEvents = [];
    reconcileLocalAfterIme = undefined;
    imePreexistingEdit = undefined;
    imeComposing = false;
    imeDeferredTextKeys.clear();
    imeCommittedTextByKey.clear();
    cancelImeSettle();
  }

  function resetForTest(): void {
    resetOwnerState();
    remoteNewSessionClearedListeners.clear();
    localPushUnsub?.();
    localPushUnsub = null;
    remotePushUnsub?.();
    remotePushUnsub = null;
  }

  return {
    hydrateOwner,
    markLocalTextEdit,
    syncRemoteDraft,
    pushText,
    syncAttachmentDiff,
    pushClear,
    handleIncomingEvent,
    setImeComposing,
    flushImeDeferredText,
    onRemoteNewSessionDraftCleared,
    observeRemoteDevicePresence,
    recheckLocalReplayRoutes,
    forgetRemoteDevicePresence,
    markRemoteDeviceReconnected,
    resetOwnerState,
    resetForTest,
  };
}
