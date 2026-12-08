import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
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
  isPersistableComposerDraftSessionId,
  readPersistedComposerDrafts,
} from '@/lib/composerDraftPersistence';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import type { AttachedFile, FileCategory } from '@/lib/fileTypes';
import { createLogger } from '@/lib/logger';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

const log = createLogger('composerDraftSyncBridge');

export type DraftSyncTarget =
  | { kind: 'local'; sessionKey: string }
  | { kind: 'remote'; deviceId: string; sessionKey: string };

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
    info: { deviceId: string; mediaUrl?: string; stagedPath?: string },
  ) => void;
  resolveRemoteSessionDeviceId?: (sessionId: string) => string | null;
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
  return {
    id: att.id,
    name: att.name,
    path: att.stagedPath ?? att.mediaUrl ?? '',
    ext: att.ext,
    size: att.size,
    category,
    mimeType: att.mimeType,
    ...(att.mediaUrl ? { url: att.mediaUrl } : {}),
    ...(att.originalName ? { originalName: att.originalName } : {}),
    ...(remoteDeviceId
      ? {
          remoteTargetDeviceId: remoteDeviceId,
          ...(att.mediaUrl ? { remoteMediaUrl: att.mediaUrl } : {}),
          ...(att.stagedPath ? { remoteStagedPath: att.stagedPath } : {}),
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
    if (
      file.remoteTargetDeviceId === target.deviceId &&
      (file.remoteMediaUrl || file.remoteStagedPath)
    ) {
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
    message.includes('No handler registered') ||
    message.includes('UNSUPPORTED_CAPABILITY')
  );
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
  const syncedAttachmentIdsByKey = new Map<string, Map<string, string>>();
  const pendingRemoteClearsByKey = new Map<
    string,
    {
      deviceId: string;
      sessionKey: string;
      reason: ComposerDraftClearReason;
      baseRevision?: number;
      clearedAt: number;
    }
  >();
  const inFlightAttachmentIds = new Set<string>();
  const unsupportedRemoteDevices = new Set<string>();
  const hydratedOwners = new Set<string>();
  const remoteNewSessionClearedListeners = new Set<() => void>();
  let localPushUnsub: (() => void) | null = null;
  let remotePushUnsub: (() => void) | null = null;
  let imeComposing = false;
  let deferredIncomingEvents: Array<{
    event: ComposerDraftChangedEvent;
    remoteDeviceId?: string;
    ownerStamp?: DataOwnerPushStamp;
  }> = [];

  function attachmentSignature(file: { url?: string; path?: string; remoteMediaUrl?: string; remoteStagedPath?: string }): string {
    return `${file.url ?? ''}\u0000${file.path ?? ''}`;
  }

  function scopedKey(localKey: string): string {
    return `${adapter.getOwnerPrefix()}${localKey}`;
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
    const remoteDeviceId = adapter.resolveRemoteSessionDeviceId?.(localKey) ?? null;
    if (remoteDeviceId) {
      return { kind: 'remote', deviceId: remoteDeviceId, sessionKey: localKey };
    }
    if (!isValidComposerDraftSessionKey(localKey)) return null;
    return { kind: 'local', sessionKey: localKey };
  }

  function applyRecord(
    record: ComposerDraftRecord,
    op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment',
    remoteDeviceId?: string,
  ): void {
    const localKey = fromHostDraftSessionKey(record.sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const prevRev = lastRevisionByKey.get(key) ?? 0;
    if (op !== 'hydrate' && record.revision < prevRev) return;
    lastRevisionByKey.set(key, record.revision);

    if (op !== 'hydrate') adapter.flushEditor(localKey);
    const snapshot = adapter.getDraftSnapshot(localKey);
    const currentPlain = composerDocumentToPlainText(snapshot.text);
    const prevSyncedPlain = lastSyncedTextByKey.get(key) ?? '';
    const hasUnsyncedLocalText =
      snapshot.hasPendingLocalTextTimer && currentPlain !== prevSyncedPlain;

    const nextDoc = docFromDraftRecord(record);
    const nextPlain = record.text;
    const nextRichKey = JSON.stringify(nextDoc ?? null);
    const nextAttachments = record.attachments.map((att) => toAttachedFile(att, remoteDeviceId));
    const nextAttachmentMap = new Map<string, string>();
    for (const att of nextAttachments) {
      nextAttachmentMap.set(att.id, attachmentSignature(att));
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

    if (hasUnsyncedLocalText && currentPlain !== nextPlain) {
      adapter.applySyncedState(localKey, {
        op: 'addAttachment',
        attachments: nextAttachments,
        preserveLocalOnlyAttachments: true,
        targetDeviceId: remoteDeviceId,
      });
      return;
    }

    adapter.applySyncedState(localKey, {
      op,
      text: nextDoc,
      attachments: nextAttachments,
      preserveLocalOnlyAttachments: true,
      targetDeviceId: remoteDeviceId,
    });
  }

  function applyClearEvent(
    sessionKey: string,
    revision: number,
    remoteDeviceId?: string,
    sourceDeviceId?: string,
  ): void {
    const localKey = fromHostDraftSessionKey(sessionKey, remoteDeviceId);
    const key = scopedKey(localKey);
    const prevRev = lastRevisionByKey.get(key) ?? 0;
    if (revision < prevRev) return;
    lastRevisionByKey.set(key, revision);
    lastSyncedTextByKey.delete(key);
    lastSyncedRichByKey.delete(key);
    syncedAttachmentIdsByKey.delete(key);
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

  async function hydrateOwner(ownerId: string, prefix: string): Promise<void> {
    if (!isHostComposerDraftBridgeAvailable()) return;
    if (hydratedOwners.has(prefix)) return;
    hydratedOwners.add(prefix);
    ensureSubscriptions();

    const api = window.electronAPI!.composerDraft!;
    try {
      const legacy = readPersistedComposerDrafts(prefix);
      if (legacy.length > 0) {
        const entries = legacy.map((item) => ({
          sessionKey:
            item.sessionId === NEW_MAKER_DRAFT_KEY
              ? COMPOSER_DRAFT_NEW_SESSION_KEY
              : item.sessionId,
          text: composerDocumentToPlainText(item.text),
          richDoc: item.text as Record<string, unknown>,
          updatedAt: item.updatedAt,
        }));
        await api.mutate({ op: 'importLegacy', entries });
        if (adapter.getActiveOwnerId() === ownerId) {
          clearMigratedPersistedComposerDrafts(
            prefix,
            legacy.map((item) => item.sessionId),
          );
        }
      }
    } catch (err) {
      log.warn('legacy composer draft migration failed', err);
    }

    try {
      const listed = await api.list();
      if (adapter.getActiveOwnerId() !== ownerId) return;
      for (const draft of listed.drafts) {
        applyRecord(draft, 'hydrate');
      }
    } catch (err) {
      log.warn('composer draft host hydration failed', err);
    }
  }

  async function syncRemoteDraft(deviceId: string, sessionKey: string): Promise<void> {
    if (!deviceId || !adapter.getActiveOwnerId()) return;
    if (unsupportedRemoteDevices.has(deviceId)) return;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return;
    ensureSubscriptions();
    const ownerAtStart = adapter.getActiveOwnerId();
    try {
      const raw = await invoke(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      if (adapter.getActiveOwnerId() !== ownerAtStart) return;
      const parsed = parseComposerDraftGetResult(raw);
      if (!parsed) return;
      if (parsed.draft) {
        applyRecord(parsed.draft, 'hydrate', deviceId);
      } else {
        const localKey = fromHostDraftSessionKey(sessionKey, deviceId);
        const key = scopedKey(localKey);
        if (parsed.clearedAt !== undefined && lastRevisionByKey.has(key)) {
          applyClearEvent(sessionKey, parsed.revision, deviceId);
        } else {
          lastRevisionByKey.set(key, parsed.revision);
        }
      }
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        unsupportedRemoteDevices.add(deviceId);
        return;
      }
      log.debug('syncRemoteDraft failed', { deviceId, sessionKey, error: String(err) });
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
    if (unsupportedRemoteDevices.has(target.deviceId)) return null;
    const invoke = window.electronAPI?.deviceLink?.invoke;
    if (!invoke) return null;
    try {
      const raw = await invoke(target.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [mutation]);
      return parseComposerDraftMutateResult(raw);
    } catch (err) {
      if (isChannelNotAllowedError(err)) {
        unsupportedRemoteDevices.add(target.deviceId);
        return null;
      }
      throw err;
    }
  }

  async function pushText(
    localKey: string,
    textDoc: JSONContent | null,
  ): Promise<void> {
    const target = resolveTarget(localKey);
    if (!target) return;
    const key = scopedKey(localKey);
    pendingRemoteClearsByKey.delete(key);
    const plain = composerDocumentToPlainText(textDoc);
    const richKey = JSON.stringify(textDoc ?? null);
    if (lastSyncedTextByKey.get(key) === plain && lastSyncedRichByKey.get(key) === richKey) {
      return;
    }
    const baseRevision = lastRevisionByKey.get(key);
    try {
      const res = await invokeMutate(target, {
        op: 'setText',
        sessionKey: target.sessionKey,
        text: plain,
        richDoc: textDoc ? (textDoc as Record<string, unknown>) : null,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      });
      if (!res) return;
      lastRevisionByKey.set(key, res.revision);
      if (res.applied) {
        lastSyncedTextByKey.set(key, plain);
        lastSyncedRichByKey.set(key, richKey);
      } else if (res.draft) {
        applyRecord(
          res.draft,
          'setText',
          target.kind === 'remote' ? target.deviceId : undefined,
        );
      }
    } catch (err) {
      log.debug('pushText failed', { localKey, error: String(err) });
    }
  }

  async function syncAttachmentDiff(
    localKey: string,
    attachments: readonly AttachedFile[],
  ): Promise<void> {
    const target = resolveTarget(localKey);
    if (!target) return;
    const key = scopedKey(localKey);
    if (attachments.length > 0) pendingRemoteClearsByKey.delete(key);
    const prevMap = syncedAttachmentIdsByKey.get(key) ?? new Map<string, string>();
    const currentIds = new Set(attachments.map((file) => file.id));

    for (const prevId of [...prevMap.keys()]) {
      if (currentIds.has(prevId)) continue;
      prevMap.delete(prevId);
      const baseRevision = lastRevisionByKey.get(key);
      void invokeMutate(target, {
        op: 'removeAttachment',
        sessionKey: target.sessionKey,
        attachmentId: prevId,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (res) lastRevisionByKey.set(key, res.revision);
        })
        .catch(() => undefined);
    }

    for (const file of attachments) {
      const sig = attachmentSignature(file);
      if (prevMap.get(file.id) === sig) continue;
      const flightKey = `${key}\u0000${file.id}\u0000${sig}`;
      if (inFlightAttachmentIds.has(flightKey)) continue;
      const input = toHostAttachmentInput(file, target);
      if (!input) continue;
      inFlightAttachmentIds.add(flightKey);
      const baseRevision = lastRevisionByKey.get(key);
      void invokeMutate(target, {
        op: 'addAttachment',
        sessionKey: target.sessionKey,
        attachment: input,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (!res) return;
          lastRevisionByKey.set(key, res.revision);
          const map = syncedAttachmentIdsByKey.get(key) ?? new Map<string, string>();
          map.set(file.id, sig);
          syncedAttachmentIdsByKey.set(key, map);
          if (target.kind === 'remote' && res.attachment) {
            adapter.tagAttachmentMaterialized(localKey, file.id, {
              deviceId: target.deviceId,
              mediaUrl: res.attachment.mediaUrl,
              stagedPath: res.attachment.stagedPath,
            });
          }
        })
        .catch((err) => {
          log.debug('addAttachment sync failed', { localKey, id: file.id, error: String(err) });
        })
        .finally(() => {
          inFlightAttachmentIds.delete(flightKey);
        });
    }
  }

  async function pushClear(
    localKey: string,
    reason: ComposerDraftClearReason = 'manual',
  ): Promise<void> {
    const target = resolveTarget(localKey);
    if (!target) return;
    const key = scopedKey(localKey);
    const baseRevision = lastRevisionByKey.get(key);
    const clearedAt = Date.now();
    lastSyncedTextByKey.delete(key);
    lastSyncedRichByKey.delete(key);
    syncedAttachmentIdsByKey.delete(key);
    try {
      const res = await invokeMutate(target, {
        op: 'clear',
        sessionKey: target.sessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: clearedAt,
      });
      if (res) {
        lastRevisionByKey.set(key, res.revision);
        pendingRemoteClearsByKey.delete(key);
      }
    } catch (err) {
      if (target.kind === 'remote') {
        pendingRemoteClearsByKey.set(key, {
          deviceId: target.deviceId,
          sessionKey: target.sessionKey,
          reason,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
          clearedAt,
        });
      }
      log.debug('pushClear failed', { localKey, error: String(err) });
    }
  }

  function setImeComposing(active: boolean): void {
    imeComposing = active;
    if (!active && deferredIncomingEvents.length > 0) {
      const pending = deferredIncomingEvents;
      deferredIncomingEvents = [];
      for (const item of pending) {
        handleIncomingEvent(item.event, item.remoteDeviceId, item.ownerStamp);
      }
    }
  }

  function onRemoteNewSessionDraftCleared(listener: () => void): () => void {
    remoteNewSessionClearedListeners.add(listener);
    return () => {
      remoteNewSessionClearedListeners.delete(listener);
    };
  }

  function markRemoteDeviceReconnected(deviceId: string): void {
    unsupportedRemoteDevices.delete(deviceId);
    for (const [key, pending] of [...pendingRemoteClearsByKey.entries()]) {
      if (pending.deviceId !== deviceId) continue;
      void invokeMutate(
        { kind: 'remote', deviceId: pending.deviceId, sessionKey: pending.sessionKey },
        {
          op: 'clear',
          sessionKey: pending.sessionKey,
          reason: pending.reason,
          ...(pending.baseRevision !== undefined ? { baseRevision: pending.baseRevision } : {}),
          updatedAt: pending.clearedAt,
        },
      )
        .then((res) => {
          if (res) {
            lastRevisionByKey.set(key, res.revision);
            pendingRemoteClearsByKey.delete(key);
          }
        })
        .catch(() => undefined);
    }
  }

  function resetForTest(): void {
    lastRevisionByKey.clear();
    lastSyncedTextByKey.clear();
    lastSyncedRichByKey.clear();
    syncedAttachmentIdsByKey.clear();
    pendingRemoteClearsByKey.clear();
    inFlightAttachmentIds.clear();
    unsupportedRemoteDevices.clear();
    hydratedOwners.clear();
    remoteNewSessionClearedListeners.clear();
    deferredIncomingEvents = [];
    imeComposing = false;
    localPushUnsub?.();
    localPushUnsub = null;
    remotePushUnsub?.();
    remotePushUnsub = null;
  }

  return {
    hydrateOwner,
    syncRemoteDraft,
    pushText,
    syncAttachmentDiff,
    pushClear,
    handleIncomingEvent,
    setImeComposing,
    onRemoteNewSessionDraftCleared,
    markRemoteDeviceReconnected,
    resetForTest,
  };
}
