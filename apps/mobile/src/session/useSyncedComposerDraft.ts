import { useCallback, useEffect, useRef } from 'react';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  createComposerDraftUnsupportedPeers,
  isValidComposerDraftRemoteRef,
  parseComposerDraftGetResult,
  parseComposerDraftMutateResult,
  shouldPreuploadComposerDraftAttachment,
  type ComposerDraftAttachment,
  type ComposerDraftAttachmentCategory,
  type ComposerDraftChangedEvent,
  type ComposerDraftClearReason,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { subscribeRemoteComposerDraftChanged } from '@/device-link/DeviceLinkContext';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  clearPendingRemoteDraftAttachmentRemoval,
  clearPendingRemoteDraftClear,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordPendingRemoteDraftAttachmentRemoval,
  recordPendingRemoteDraftClear,
  writeSyncedComposerDraft,
  type PendingRemoteDraftClear,
  type SyncedComposerDraftCacheEntry,
} from '@/session/syncedComposerDraftStore';
import type {
  RemoteAttachmentCategory,
  RemoteSerializedAttachment,
} from '@/session/types';

const TEXT_SYNC_DEBOUNCE_MS = 400;

const unsupportedDraftSyncDevices = createComposerDraftUnsupportedPeers();

function subscribeMobileAuthOwnerSafe(listener: () => void): () => void {
  try {
    const subscribe = authOwnerGeneration.subscribeMobileAuthOwner;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
}

subscribeMobileAuthOwnerSafe(() => {
  unsupportedDraftSyncDevices.clear();
});

export function clearUnsupportedDraftSyncDevice(deviceId: string): void {
  unsupportedDraftSyncDevices.delete(deviceId);
}

export function resetUseSyncedComposerDraftForTest(): void {
  unsupportedDraftSyncDevices.clear();
}

function isUnsupportedDraftChannelError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    message.includes('CHANNEL_NOT_ALLOWED') ||
    message.includes('No handler registered')
  );
}

function toDraftAttachmentCategory(
  category: RemoteAttachmentCategory,
): ComposerDraftAttachmentCategory {
  if (category === 'image' || category === 'pdf' || category === 'text') return category;
  return 'file';
}

export function composerDraftAttachmentToMobile(
  att: ComposerDraftAttachment,
): RemoteSerializedAttachment {
  const category: RemoteAttachmentCategory =
    att.category === 'image' || att.category === 'pdf' || att.category === 'text'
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
    originalName: att.originalName ?? att.name,
  };
}

function extractRemoteAttachmentRef(att: RemoteSerializedAttachment): string | null {
  if (att.url && isValidComposerDraftRemoteRef(att.url)) return att.url;
  if (att.path && isValidComposerDraftRemoteRef(att.path)) return att.path;
  return null;
}

export interface UseSyncedComposerDraftOptions {
  deviceId: string | undefined;
  sessionKey: string | undefined;
  invoke: RemoteInvoke;
  connected: boolean;
  paused?: boolean;
  getCurrentText: () => string;
  getCurrentAttachments: () => readonly RemoteSerializedAttachment[];
  onApplyRemoteText: (text: string) => void;
  onApplyRemoteAttachments: (attachments: RemoteSerializedAttachment[]) => void;
  onRemoteCleared: () => void;
  onAttachmentMaterialized?: (
    attachmentId: string,
    materialized: RemoteSerializedAttachment,
  ) => void;
}

export interface UseSyncedComposerDraftResult {
  syncText: (text: string) => void;
  syncUploadedAttachment: (attachment: RemoteSerializedAttachment) => void;
  syncRemovedAttachment: (attachmentId: string) => void;
  clearSyncedDraft: (reason?: ComposerDraftClearReason) => void;
  flushPendingText: () => void;
}

export function useSyncedComposerDraft(
  options: UseSyncedComposerDraftOptions,
): UseSyncedComposerDraftResult {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const { deviceId, sessionKey, connected, paused = false } = options;

  const revisionRef = useRef(0);
  const lastClearedAtRef = useRef<number | null>(null);
  const lastSyncedTextRef = useRef<string | null>(null);
  const lastSyncedTextRevisionRef = useRef(0);
  const lastAppliedClearRevisionRef = useRef(0);
  const syncedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const cachedHostAttachmentsRef = useRef<ComposerDraftAttachment[]>([]);
  const pendingRemovedIdsRef = useRef<Set<string>>(new Set());
  const inFlightAddIdsRef = useRef<Set<string>>(new Set());
  const textTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTextRef = useRef<{ text: string; updatedAt: number } | null>(null);
  const textEditSeqRef = useRef(0);
  const applyingRemoteRef = useRef(false);
  const scopeEpochRef = useRef(0);
  const clearEpochRef = useRef(0);
  const inFlightLocalClearsRef = useRef(0);
  const localClearRevisionRef = useRef(0);
  const inFlightTextRef = useRef(false);

  const noteClearedAt = useCallback((clearedAt?: number) => {
    if (typeof clearedAt === 'number' && Number.isFinite(clearedAt)) {
      lastClearedAtRef.current = Math.max(lastClearedAtRef.current ?? 0, clearedAt);
    }
  }, []);

  const syncClearedStateAtRevision = useCallback(
    (revision: number, hasDraft: boolean, clearedAt?: number) => {
      const isCurrentOrNewer = revision >= revisionRef.current;
      revisionRef.current = Math.max(revisionRef.current, revision);
      if (!isCurrentOrNewer) return;
      if (hasDraft) {
        lastClearedAtRef.current = null;
      } else {
        noteClearedAt(clearedAt);
      }
    },
    [noteClearedAt],
  );

  const mergeAttachmentsWithLocal = useCallback(
    (incoming: readonly ComposerDraftAttachment[]): RemoteSerializedAttachment[] => {
      const pendingRemoved = pendingRemovedIdsRef.current;
      const visibleIncoming = pendingRemoved.size
        ? incoming.filter((item) => !pendingRemoved.has(item.id))
        : incoming;
      const incomingMobile = visibleIncoming.map(composerDraftAttachmentToMobile);
      const incomingIds = new Set(incomingMobile.map((item) => item.id));
      const knownSyncedIds = syncedAttachmentIdsRef.current;
      const current = optionsRef.current.getCurrentAttachments();
      const localOnly = current.filter((item) => {
        if (incomingIds.has(item.id)) return false;
        if (knownSyncedIds.has(item.id)) return false;
        if (pendingRemoved.has(item.id)) return false;
        return true;
      });
      syncedAttachmentIdsRef.current = incomingIds;
      cachedHostAttachmentsRef.current = visibleIncoming.map((item) => ({ ...item }));
      return [...incomingMobile, ...localOnly];
    },
    [],
  );

  const invokeMutate = useCallback(
    async (
      targetDeviceId: string,
      mutation: ComposerDraftMutation,
    ) => {
      if (unsupportedDraftSyncDevices.has(targetDeviceId)) return null;
      try {
        const raw = await optionsRef.current.invoke(
          targetDeviceId,
          COMPOSER_DRAFT_MUTATE_CHANNEL,
          [mutation],
        );
        return parseComposerDraftMutateResult(raw);
      } catch (err) {
        if (isUnsupportedDraftChannelError(err)) {
          unsupportedDraftSyncDevices.add(targetDeviceId);
          return null;
        }
        throw err;
      }
    },
    [],
  );

  const persistLocalSnapshot = useCallback(
    (
      targetDeviceId: string,
      targetSessionKey: string,
      text: string,
      attachments: ComposerDraftAttachment[],
      revision: number,
      updatedAt: number,
      extra?: {
        dirtyText?: boolean;
        pendingClear?: PendingRemoteDraftClear | null;
        pendingRemovedAttachmentIds?: string[] | null;
      },
      immediate = false,
    ) => {
      const existing = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      const dirtyText =
        extra?.dirtyText !== undefined ? extra.dirtyText : existing?.dirtyText === true;
      const pendingClear =
        extra?.pendingClear !== undefined
          ? (extra.pendingClear ?? undefined)
          : existing?.pendingClear;
      const pendingRemovedAttachmentIds =
        extra?.pendingRemovedAttachmentIds !== undefined
          ? (extra.pendingRemovedAttachmentIds ?? undefined)
          : pendingRemovedIdsRef.current.size > 0
            ? [...pendingRemovedIdsRef.current]
            : existing?.pendingRemovedAttachmentIds;
      const entry: SyncedComposerDraftCacheEntry = {
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        text,
        attachments,
        revision,
        updatedAt,
        ...(dirtyText ? { dirtyText: true } : {}),
        ...(pendingClear ? { pendingClear } : {}),
        ...(pendingRemovedAttachmentIds && pendingRemovedAttachmentIds.length > 0
          ? { pendingRemovedAttachmentIds }
          : {}),
      };
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, entry, { immediate });
    },
    [],
  );

  const applyRecord = useCallback(
    (
      targetDeviceId: string,
      targetSessionKey: string,
      record: ComposerDraftRecord,
      op: 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment',
    ) => {
      if (record.revision < revisionRef.current) return;
      revisionRef.current = Math.max(revisionRef.current, record.revision);
      if (record.text.trim().length > 0 || record.attachments.length > 0) {
        lastClearedAtRef.current = null;
      }

      const currentText = optionsRef.current.getCurrentText();
      const hasUnsyncedLocalText =
        pendingTextRef.current !== null &&
        (currentText !== (lastSyncedTextRef.current ?? '') || inFlightTextRef.current);

      applyingRemoteRef.current = true;
      try {
        if (op === 'addAttachment' || op === 'removeAttachment') {
          const merged = mergeAttachmentsWithLocal(record.attachments);
          optionsRef.current.onApplyRemoteAttachments(merged);
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            hasUnsyncedLocalText ? currentText : record.text,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            record.updatedAt,
            hasUnsyncedLocalText ? { dirtyText: true } : undefined,
          );
          return;
        }

        const merged = mergeAttachmentsWithLocal(record.attachments);
        optionsRef.current.onApplyRemoteAttachments(merged);
        lastSyncedTextRef.current = record.text;
        lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, record.revision);

        if (!hasUnsyncedLocalText || currentText === record.text) {
          if (currentText !== record.text && !(currentText.trim() === '' && record.text === '')) {
            optionsRef.current.onApplyRemoteText(record.text);
          }
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            record.text,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            record.updatedAt,
            { dirtyText: false },
          );
        } else {
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            currentText,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            Math.max(record.updatedAt, pendingTextRef.current?.updatedAt ?? 0),
            { dirtyText: true },
          );
        }
      } finally {
        applyingRemoteRef.current = false;
      }
    },
    [mergeAttachmentsWithLocal, persistLocalSnapshot],
  );

  const applyCleared = useCallback(
    (targetDeviceId: string, targetSessionKey: string, revision: number, clearedAt?: number) => {
      if (revision < revisionRef.current) return;
      noteClearedAt(clearedAt);
      if (revision <= lastAppliedClearRevisionRef.current) return;
      if (inFlightLocalClearsRef.current > 0 || revision <= localClearRevisionRef.current) {
        revisionRef.current = Math.max(revisionRef.current, revision);
        localClearRevisionRef.current = Math.max(localClearRevisionRef.current, revision);
        return;
      }
      revisionRef.current = revision;
      lastAppliedClearRevisionRef.current = revision;
      clearEpochRef.current += 1;
      lastSyncedTextRef.current = '';
      lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, revision);
      pendingTextRef.current = null;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];
      pendingRemovedIdsRef.current = new Set();
      inFlightAddIdsRef.current = new Set();
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
      applyingRemoteRef.current = true;
      try {
        optionsRef.current.onRemoteCleared();
      } finally {
        applyingRemoteRef.current = false;
      }
    },
    [noteClearedAt],
  );

  const flushPendingClearOnHost = useCallback(
    async (
      targetDeviceId: string,
      targetSessionKey: string,
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>,
      epoch: number,
    ): Promise<{ ok: boolean; res?: Awaited<ReturnType<typeof invokeMutate>> }> => {
      const cached = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      const pendingClear = cached?.pendingClear;
      if (!pendingClear) return { ok: true };
      if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
        clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
        return { ok: true };
      }
      inFlightLocalClearsRef.current += 1;
      try {
        const res = await invokeMutate(targetDeviceId, {
          op: 'clear',
          sessionKey: targetSessionKey,
          reason: pendingClear.reason,
          ...(pendingClear.baseRevision !== undefined
            ? { baseRevision: pendingClear.baseRevision }
            : {}),
          updatedAt: pendingClear.clearedAt,
        });
        if (
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch
        ) {
          return { ok: false };
        }
        if (!res) {
          if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
            clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
            return { ok: true };
          }
          return { ok: false };
        }
        syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
        if (res.applied) {
          localClearRevisionRef.current = Math.max(localClearRevisionRef.current, res.revision);
        }
        clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
        return { ok: true, res };
      } catch {
        return { ok: false };
      } finally {
        if (scopeEpochRef.current === epoch) {
          inFlightLocalClearsRef.current = Math.max(0, inFlightLocalClearsRef.current - 1);
        }
      }
    },
    [invokeMutate, syncClearedStateAtRevision],
  );

  const flushTextNow = useCallback(
    async (
      targetDeviceId: string,
      targetSessionKey: string,
      text: string,
      updatedAt: number,
      epoch: number,
    ) => {
      if (inFlightTextRef.current) return;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const clearEpochAtStart = clearEpochRef.current;
      const editSeqAtStart = textEditSeqRef.current;
      let retryNewerLocalEdit = false;
      inFlightTextRef.current = true;
      try {
        const pendingClearResult = await flushPendingClearOnHost(
          targetDeviceId,
          targetSessionKey,
          owner,
          epoch,
        );
        if (
          !pendingClearResult.ok ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtStart
        ) {
          return;
        }
        if (lastSyncedTextRef.current === text && pendingTextRef.current === null) return;
        const sentBaseRevision = revisionRef.current;
        const res = await invokeMutate(targetDeviceId, {
          op: 'setText',
          sessionKey: targetSessionKey,
          text,
          baseRevision: sentBaseRevision || undefined,
          updatedAt,
        });
        if (
          !res ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtStart
        ) {
          return;
        }
        const prevRevision = revisionRef.current;
        const hasNewerLocalEdit =
          pendingTextRef.current !== null &&
          (textEditSeqRef.current !== editSeqAtStart || pendingTextRef.current.text !== text);
        if (res.applied) {
          syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
          const syncedText = res.draft ? text : '';
          lastSyncedTextRef.current = syncedText;
          lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, res.revision);
          if (pendingTextRef.current?.text === text) {
            pendingTextRef.current = null;
          }
          const remainingPending = pendingTextRef.current;
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            remainingPending ? remainingPending.text : syncedText,
            res.draft?.attachments ?? cachedHostAttachmentsRef.current,
            revisionRef.current,
            remainingPending
              ? remainingPending.updatedAt
              : (res.draft?.updatedAt ?? res.clearedAt ?? updatedAt),
            { dirtyText: remainingPending !== null },
          );
        } else if (res.draft) {
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          if (!hasNewerLocalEdit) {
            pendingTextRef.current = null;
          }
          applyRecord(targetDeviceId, targetSessionKey, res.draft, 'setText');
          if (hasNewerLocalEdit && pendingTextRef.current !== null) {
            retryNewerLocalEdit = true;
          }
        } else if (text.trim().length === 0) {
          syncClearedStateAtRevision(res.revision, false, res.clearedAt);
          if (!hasNewerLocalEdit) {
            pendingTextRef.current = null;
            if (res.revision >= prevRevision) {
              lastSyncedTextRef.current = '';
              lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, res.revision);
              lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, res.revision);
              persistLocalSnapshot(
                targetDeviceId,
                targetSessionKey,
                '',
                cachedHostAttachmentsRef.current,
                revisionRef.current,
                res.clearedAt ?? updatedAt,
                { dirtyText: false },
              );
            } else {
              const syncedText =
                lastSyncedTextRevisionRef.current > res.revision
                  ? (lastSyncedTextRef.current ?? '')
                  : '';
              if (optionsRef.current.getCurrentText() !== syncedText) {
                applyingRemoteRef.current = true;
                try {
                  optionsRef.current.onApplyRemoteText(syncedText);
                } finally {
                  applyingRemoteRef.current = false;
                }
              }
              persistLocalSnapshot(
                targetDeviceId,
                targetSessionKey,
                syncedText,
                cachedHostAttachmentsRef.current,
                revisionRef.current,
                res.clearedAt ?? updatedAt,
                { dirtyText: false },
              );
            }
          } else if (pendingTextRef.current) {
            if (res.revision >= prevRevision) {
              lastSyncedTextRef.current = '';
              lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, res.revision);
              lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, res.revision);
            }
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              pendingTextRef.current.text,
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              pendingTextRef.current.updatedAt,
              { dirtyText: true },
            );
            retryNewerLocalEdit = true;
          }
        } else if (res.clearedAt !== undefined || res.revision > sentBaseRevision) {
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          if (!hasNewerLocalEdit) {
            if (res.revision >= prevRevision) {
              applyCleared(targetDeviceId, targetSessionKey, res.revision, res.clearedAt);
            } else {
              pendingTextRef.current = null;
              const syncedText =
                lastSyncedTextRevisionRef.current > res.revision
                  ? (lastSyncedTextRef.current ?? '')
                  : '';
              if (optionsRef.current.getCurrentText() !== syncedText) {
                applyingRemoteRef.current = true;
                try {
                  optionsRef.current.onApplyRemoteText(syncedText);
                } finally {
                  applyingRemoteRef.current = false;
                }
              }
              persistLocalSnapshot(
                targetDeviceId,
                targetSessionKey,
                syncedText,
                cachedHostAttachmentsRef.current,
                revisionRef.current,
                res.clearedAt ?? updatedAt,
                { dirtyText: false },
              );
            }
          } else if (pendingTextRef.current) {
            if (res.revision >= prevRevision) {
              lastSyncedTextRef.current = '';
              lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, res.revision);
            }
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              pendingTextRef.current.text,
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              pendingTextRef.current.updatedAt,
              { dirtyText: true },
            );
            retryNewerLocalEdit = true;
          }
        } else {
          revisionRef.current = Math.max(revisionRef.current, res.revision);
        }
      } catch {
      } finally {
        if (scopeEpochRef.current === epoch) {
          inFlightTextRef.current = false;
          const nextPending = pendingTextRef.current;
          if (
            nextPending &&
            (nextPending.text !== text || retryNewerLocalEdit) &&
            optionsRef.current.connected &&
            !optionsRef.current.paused &&
            optionsRef.current.deviceId === targetDeviceId &&
            optionsRef.current.sessionKey === targetSessionKey &&
            authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
          ) {
            if (textTimerRef.current) {
              clearTimeout(textTimerRef.current);
              textTimerRef.current = null;
            }
            void flushTextNow(
              targetDeviceId,
              targetSessionKey,
              nextPending.text,
              nextPending.updatedAt,
              epoch,
            );
          }
        }
      }
    },
    [
      applyCleared,
      applyRecord,
      flushPendingClearOnHost,
      invokeMutate,
      persistLocalSnapshot,
      syncClearedStateAtRevision,
    ],
  );

  useEffect(() => {
    scopeEpochRef.current += 1;
    clearEpochRef.current += 1;
    inFlightLocalClearsRef.current = 0;
    localClearRevisionRef.current = 0;
    inFlightTextRef.current = false;
    const epoch = scopeEpochRef.current;
    revisionRef.current = 0;
    lastClearedAtRef.current = null;
    lastSyncedTextRef.current = null;
    lastSyncedTextRevisionRef.current = 0;
    lastAppliedClearRevisionRef.current = 0;
    syncedAttachmentIdsRef.current = new Set();
    cachedHostAttachmentsRef.current = [];
    pendingRemovedIdsRef.current = new Set();
    inFlightAddIdsRef.current = new Set();
    pendingTextRef.current = null;
    textEditSeqRef.current = 0;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }

    if (!deviceId || !sessionKey || paused) return undefined;
    const owner = authOwnerGeneration.getMobileAuthOwner();
    let cancelled = false;

    const hydrateLocal = async () => {
      const cached =
        readSyncedComposerDraftSync(deviceId, sessionKey) ??
        (await readSyncedComposerDraft(deviceId, sessionKey));
      if (
        cancelled ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        scopeEpochRef.current !== epoch
      ) {
        return;
      }
      if (!cached) return;
      revisionRef.current = Math.max(revisionRef.current, cached.revision);
      pendingRemovedIdsRef.current = new Set(cached.pendingRemovedAttachmentIds ?? []);
      const hasNewDraftContent =
        Boolean(cached.dirtyText) ||
        cached.text.trim().length > 0 ||
        cached.attachments.length > 0;
      if (cached.pendingClear && !hasNewDraftContent) return;
      const currentText = optionsRef.current.getCurrentText();
      applyingRemoteRef.current = true;
      try {
        if (!currentText.trim() && cached.text.trim().length > 0) {
          optionsRef.current.onApplyRemoteText(cached.text);
        }
        if (cached.attachments.length > 0) {
          const merged = mergeAttachmentsWithLocal(cached.attachments);
          optionsRef.current.onApplyRemoteAttachments(merged);
        }
      } finally {
        applyingRemoteRef.current = false;
      }
      if (cached.dirtyText) {
        pendingTextRef.current = { text: cached.text, updatedAt: cached.updatedAt };
      } else {
        lastSyncedTextRef.current = cached.text;
        lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, cached.revision);
      }
    };

    void hydrateLocal();

    return () => {
      cancelled = true;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
    };
  }, [deviceId, sessionKey, paused, mergeAttachmentsWithLocal]);

  useEffect(() => {
    if (!deviceId || !sessionKey || paused || !connected) return undefined;
    const epoch = scopeEpochRef.current;
    const owner = authOwnerGeneration.getMobileAuthOwner();
    let cancelled = false;

    const syncWithHost = async () => {
      const cached =
        readSyncedComposerDraftSync(deviceId, sessionKey) ??
        (await readSyncedComposerDraft(deviceId, sessionKey));
      if (
        cancelled ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        scopeEpochRef.current !== epoch
      ) {
        return;
      }

      if (cached?.pendingRemovedAttachmentIds?.length) {
        for (const id of cached.pendingRemovedAttachmentIds) {
          pendingRemovedIdsRef.current.add(id);
        }
      }

      const clearEpochAtSync = clearEpochRef.current;
      if (cached?.pendingClear) {
        const clearOutcome = await flushPendingClearOnHost(deviceId, sessionKey, owner, epoch);
        if (
          cancelled ||
          !clearOutcome.ok ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtSync
        ) {
          return;
        }
        const res = clearOutcome.res;
        if (res && !res.applied && res.draft && !cached.dirtyText && !pendingTextRef.current) {
          applyRecord(deviceId, sessionKey, res.draft, 'hydrate');
          return;
        }
      }

      for (const attachmentId of [...pendingRemovedIdsRef.current]) {
        if (
          cancelled ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtSync
        ) {
          return;
        }
        try {
          const res = await invokeMutate(deviceId, {
            op: 'removeAttachment',
            sessionKey,
            attachmentId,
            ...(revisionRef.current ? { baseRevision: revisionRef.current } : {}),
            updatedAt: Date.now(),
          });
          if (
            cancelled ||
            !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
            scopeEpochRef.current !== epoch ||
            clearEpochRef.current !== clearEpochAtSync
          ) {
            return;
          }
          if (!res) break;
          const hasPendingTextToValidate =
            pendingTextRef.current !== null ||
            readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText === true;
          if (res.applied || res.draft || !hasPendingTextToValidate) {
            syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
          }
          pendingRemovedIdsRef.current.delete(attachmentId);
          clearPendingRemoteDraftAttachmentRemoval(deviceId, sessionKey, attachmentId);
        } catch {
          break;
        }
      }

      const freshCached = readSyncedComposerDraftSync(deviceId, sessionKey) ?? cached;
      if (freshCached?.dirtyText || pendingTextRef.current) {
        if (clearEpochRef.current !== clearEpochAtSync) return;
        const nextPending = pendingTextRef.current ?? {
          text: freshCached!.text,
          updatedAt: freshCached!.updatedAt,
        };
        await flushTextNow(deviceId, sessionKey, nextPending.text, nextPending.updatedAt, epoch);
        if (
          cancelled ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtSync
        ) {
          return;
        }
      }

      if (unsupportedDraftSyncDevices.has(deviceId)) return;
      const clearEpochAtGet = clearEpochRef.current;
      try {
        const raw = await optionsRef.current.invoke(
          deviceId,
          COMPOSER_DRAFT_GET_CHANNEL,
          [sessionKey],
        );
        if (
          cancelled ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtGet
        ) {
          return;
        }
        const parsed = parseComposerDraftGetResult(raw);
        if (!parsed) return;
        if (parsed.draft) {
          applyRecord(deviceId, sessionKey, parsed.draft, 'hydrate');
        } else {
          if (parsed.revision < revisionRef.current) return;
          const syncedEmpty =
            (lastSyncedTextRef.current ?? '').trim() === '' &&
            syncedAttachmentIdsRef.current.size === 0;
          const alreadyEmptyAtClear =
            syncedEmpty &&
            (parsed.revision === revisionRef.current ||
              (parsed.clearedAt !== undefined &&
                lastClearedAtRef.current !== null &&
                parsed.clearedAt <= lastClearedAtRef.current));
          if (
            parsed.clearedAt !== undefined &&
            revisionRef.current > 0 &&
            pendingTextRef.current === null &&
            !alreadyEmptyAtClear
          ) {
            applyCleared(deviceId, sessionKey, parsed.revision, parsed.clearedAt);
          } else {
            revisionRef.current = Math.max(revisionRef.current, parsed.revision);
            noteClearedAt(parsed.clearedAt);
          }
        }
      } catch (err) {
        if (isUnsupportedDraftChannelError(err)) {
          unsupportedDraftSyncDevices.add(deviceId);
        }
      }
    };

    void syncWithHost();

    const unsubscribe = subscribeRemoteComposerDraftChanged(
      (pushDeviceId: string, event: ComposerDraftChangedEvent) => {
        if (
          cancelled ||
          pushDeviceId !== deviceId ||
          event.sessionKey !== sessionKey ||
          scopeEpochRef.current !== epoch ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
        ) {
          return;
        }
        if (event.op !== 'clear' && !event.draft) {
          if (event.revision >= revisionRef.current) {
            noteClearedAt(event.clearedAt);
          }
          applyRecord(
            deviceId,
            sessionKey,
            {
              sessionKey: event.sessionKey,
              text: '',
              attachments: [],
              revision: event.revision,
              updatedAt: event.updatedAt,
            },
            event.op,
          );
          return;
        }
        if (event.op === 'clear' || !event.draft) {
          applyCleared(deviceId, sessionKey, event.revision, event.clearedAt);
          return;
        }
        applyRecord(deviceId, sessionKey, event.draft, event.op);
      },
    );

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [
    deviceId,
    sessionKey,
    paused,
    connected,
    invokeMutate,
    flushPendingClearOnHost,
    flushTextNow,
    applyRecord,
    applyCleared,
    noteClearedAt,
    syncClearedStateAtRevision,
  ]);

  const syncText = useCallback(
    (text: string) => {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;

      const updatedAt = Date.now();
      textEditSeqRef.current += 1;
      pendingTextRef.current = { text, updatedAt };
      persistLocalSnapshot(
        targetDeviceId,
        targetSessionKey,
        text,
        cachedHostAttachmentsRef.current,
        revisionRef.current,
        updatedAt,
        { dirtyText: true },
      );

      if (textTimerRef.current) clearTimeout(textTimerRef.current);
      const epoch = scopeEpochRef.current;
      textTimerRef.current = setTimeout(() => {
        textTimerRef.current = null;
        if (!optionsRef.current.connected || optionsRef.current.paused) return;
        const latest = pendingTextRef.current;
        if (!latest) return;
        void flushTextNow(targetDeviceId, targetSessionKey, latest.text, latest.updatedAt, epoch);
      }, TEXT_SYNC_DEBOUNCE_MS);
    },
    [flushTextNow, persistLocalSnapshot],
  );

  const flushPendingText = useCallback(() => {
    const targetDeviceId = optionsRef.current.deviceId;
    const targetSessionKey = optionsRef.current.sessionKey;
    if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
    const latest = pendingTextRef.current;
    if (!latest || !optionsRef.current.connected) return;
    void flushTextNow(
      targetDeviceId,
      targetSessionKey,
      latest.text,
      latest.updatedAt,
      scopeEpochRef.current,
    );
  }, [flushTextNow]);

  const syncUploadedAttachment = useCallback(
    (attachment: RemoteSerializedAttachment) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      const category = toDraftAttachmentCategory(attachment.category);
      if (!shouldPreuploadComposerDraftAttachment(category, attachment.size)) return;
      const remoteRef = extractRemoteAttachmentRef(attachment);
      if (!remoteRef) return;
      if (!optionsRef.current.connected || unsupportedDraftSyncDevices.has(targetDeviceId)) return;

      const epoch = scopeEpochRef.current;
      const clearEpoch = clearEpochRef.current;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const updatedAt = Date.now();
      pendingRemovedIdsRef.current.delete(attachment.id);
      inFlightAddIdsRef.current.add(attachment.id);
      void (async () => {
        try {
          const clearOutcome = await flushPendingClearOnHost(
            targetDeviceId,
            targetSessionKey,
            owner,
            epoch,
          );
          if (
            !clearOutcome.ok ||
            !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
            scopeEpochRef.current !== epoch ||
            clearEpochRef.current !== clearEpoch
          ) {
            return;
          }
          if (pendingRemovedIdsRef.current.has(attachment.id)) {
            pendingRemovedIdsRef.current.delete(attachment.id);
            clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachment.id);
            return;
          }
          const res = await invokeMutate(targetDeviceId, {
            op: 'addAttachment',
            sessionKey: targetSessionKey,
            attachment: {
              id: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              size: attachment.size,
              ext: attachment.ext,
              category,
              remoteRef,
              ...(attachment.originalName ? { originalName: attachment.originalName } : {}),
            },
            ...(revisionRef.current ? { baseRevision: revisionRef.current } : {}),
            updatedAt,
          });
          if (
            !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
            scopeEpochRef.current !== epoch ||
            clearEpochRef.current !== clearEpoch
          ) {
            return;
          }
          if (pendingRemovedIdsRef.current.has(attachment.id)) {
            if (res) {
              revisionRef.current = Math.max(revisionRef.current, res.revision);
            }
            if (res?.applied) {
              void invokeMutate(targetDeviceId, {
                op: 'removeAttachment',
                sessionKey: targetSessionKey,
                attachmentId: attachment.id,
                baseRevision: res.revision,
                updatedAt: Date.now(),
              })
                .then((remRes) => {
                  if (
                    !remRes ||
                    !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
                    scopeEpochRef.current !== epoch
                  ) {
                    return;
                  }
                  syncClearedStateAtRevision(remRes.revision, Boolean(remRes.draft), remRes.clearedAt);
                  pendingRemovedIdsRef.current.delete(attachment.id);
                  clearPendingRemoteDraftAttachmentRemoval(
                    targetDeviceId,
                    targetSessionKey,
                    attachment.id,
                  );
                })
                .catch(() => undefined);
            } else {
              pendingRemovedIdsRef.current.delete(attachment.id);
              clearPendingRemoteDraftAttachmentRemoval(
                targetDeviceId,
                targetSessionKey,
                attachment.id,
              );
            }
            return;
          }
          if (!res) return;
          syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
          if (!res.applied) return;
          if (res.draft) {
            const filtered = pendingRemovedIdsRef.current.size
              ? res.draft.attachments.filter((item) => !pendingRemovedIdsRef.current.has(item.id))
              : res.draft.attachments;
            cachedHostAttachmentsRef.current = filtered.map((item) => ({ ...item }));
            syncedAttachmentIdsRef.current = new Set(filtered.map((item) => item.id));
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              optionsRef.current.getCurrentText(),
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              res.draft.updatedAt,
            );
          }
          if (res.attachment) {
            optionsRef.current.onAttachmentMaterialized?.(
              attachment.id,
              composerDraftAttachmentToMobile(res.attachment),
            );
          }
        } finally {
          if (scopeEpochRef.current === epoch) {
            inFlightAddIdsRef.current.delete(attachment.id);
          }
        }
      })().catch(() => undefined);
    },
    [flushPendingClearOnHost, invokeMutate, persistLocalSnapshot, syncClearedStateAtRevision],
  );

  const syncRemovedAttachment = useCallback(
    (attachmentId: string) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      const wasSynced = syncedAttachmentIdsRef.current.delete(attachmentId);
      const wasInFlight = inFlightAddIdsRef.current.has(attachmentId);
      cachedHostAttachmentsRef.current = cachedHostAttachmentsRef.current.filter(
        (item) => item.id !== attachmentId,
      );
      if (wasSynced || wasInFlight) {
        pendingRemovedIdsRef.current.add(attachmentId);
        recordPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
      }
      persistLocalSnapshot(
        targetDeviceId,
        targetSessionKey,
        optionsRef.current.getCurrentText(),
        cachedHostAttachmentsRef.current,
        revisionRef.current,
        Date.now(),
        undefined,
        wasSynced || wasInFlight,
      );
      if (!wasSynced || !optionsRef.current.connected) return;
      const epoch = scopeEpochRef.current;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      void invokeMutate(targetDeviceId, {
        op: 'removeAttachment',
        sessionKey: targetSessionKey,
        attachmentId,
        ...(revisionRef.current ? { baseRevision: revisionRef.current } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (
            !res ||
            !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
            scopeEpochRef.current !== epoch
          ) {
            return;
          }
          const hasPendingTextToValidate =
            pendingTextRef.current !== null ||
            readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.dirtyText === true;
          if (res.applied || res.draft || !hasPendingTextToValidate) {
            syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
          }
          pendingRemovedIdsRef.current.delete(attachmentId);
          clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
        })
        .catch(() => undefined);
    },
    [invokeMutate, persistLocalSnapshot, syncClearedStateAtRevision],
  );

  const clearSyncedDraft = useCallback(
    (reason: ComposerDraftClearReason = 'manual') => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
      clearEpochRef.current += 1;
      const baseRevision = revisionRef.current || undefined;
      const clearedAt = Date.now();
      pendingTextRef.current = null;
      lastSyncedTextRef.current = '';
      lastSyncedTextRevisionRef.current = Math.max(lastSyncedTextRevisionRef.current, revisionRef.current);
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];
      pendingRemovedIdsRef.current = new Set();
      inFlightAddIdsRef.current = new Set();

      if (!optionsRef.current.connected || unsupportedDraftSyncDevices.has(targetDeviceId)) {
        if (!unsupportedDraftSyncDevices.has(targetDeviceId)) {
          recordPendingRemoteDraftClear(targetDeviceId, targetSessionKey, {
            ...(baseRevision !== undefined ? { baseRevision } : {}),
            clearedAt,
            reason,
          });
        } else {
          writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
        }
        return;
      }

      const epoch = scopeEpochRef.current;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      recordPendingRemoteDraftClear(targetDeviceId, targetSessionKey, {
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        clearedAt,
        reason,
      });
      inFlightLocalClearsRef.current += 1;
      void invokeMutate(targetDeviceId, {
        op: 'clear',
        sessionKey: targetSessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: clearedAt,
      })
        .then((res) => {
          if (
            !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
            scopeEpochRef.current !== epoch
          ) {
            return;
          }
          if (res) {
            syncClearedStateAtRevision(res.revision, Boolean(res.draft), res.clearedAt);
            if (res.applied) {
              localClearRevisionRef.current = Math.max(localClearRevisionRef.current, res.revision);
            }
            const current = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
            if (current?.pendingClear?.clearedAt === clearedAt) {
              clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
            }
          } else if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
            clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (scopeEpochRef.current === epoch) {
            inFlightLocalClearsRef.current = Math.max(0, inFlightLocalClearsRef.current - 1);
          }
        });
    },
    [invokeMutate, syncClearedStateAtRevision],
  );

  return {
    syncText,
    syncUploadedAttachment,
    syncRemovedAttachment,
    clearSyncedDraft,
    flushPendingText,
  };
}

export interface UseRemoteDraftImagePreviewsOptions {
  enabled: boolean;
  scopeKey: string;
  attachments: ReadonlyArray<{ id: string; category: string; url?: string }>;
  attachmentPreviews: Readonly<Record<string, string>>;
  setAttachmentPreviews: (
    updater: (current: Record<string, string>) => Record<string, string>,
  ) => void;
  resolvePreviewUrl: (url: string) => Promise<string | undefined | null>;
}

export function useRemoteDraftImagePreviews(options: UseRemoteDraftImagePreviewsOptions): void {
  const epochRef = useRef(0);
  const inFlightUrlsRef = useRef<Map<string, string>>(new Map());
  const attachmentsRef = useRef(options.attachments);
  const setAttachmentPreviewsRef = useRef(options.setAttachmentPreviews);
  const resolvePreviewUrlRef = useRef(options.resolvePreviewUrl);
  attachmentsRef.current = options.attachments;
  setAttachmentPreviewsRef.current = options.setAttachmentPreviews;
  resolvePreviewUrlRef.current = options.resolvePreviewUrl;

  useEffect(() => {
    epochRef.current += 1;
    inFlightUrlsRef.current.clear();
    return () => {
      epochRef.current += 1;
      inFlightUrlsRef.current.clear();
    };
  }, [options.scopeKey, options.enabled]);

  useEffect(() => {
    if (!options.enabled) return;
    const epoch = epochRef.current;
    for (const attachment of options.attachments) {
      if (attachment.category !== 'image') continue;
      if (options.attachmentPreviews[attachment.id]) continue;
      const url = attachment.url;
      if (!url || !url.startsWith('cindy-media://blobs/')) continue;
      if (inFlightUrlsRef.current.get(attachment.id) === url) continue;
      inFlightUrlsRef.current.set(attachment.id, url);
      void resolvePreviewUrlRef
        .current(url)
        .then((resolvedUrl) => {
          if (epochRef.current !== epoch || !resolvedUrl) return;
          const stillPresent = attachmentsRef.current.some(
            (item) => item.id === attachment.id && item.url === url,
          );
          if (!stillPresent) return;
          setAttachmentPreviewsRef.current((current) =>
            current[attachment.id] ? current : { ...current, [attachment.id]: resolvedUrl },
          );
        })
        .catch(() => undefined)
        .finally(() => {
          if (
            epochRef.current === epoch &&
            inFlightUrlsRef.current.get(attachment.id) === url
          ) {
            inFlightUrlsRef.current.delete(attachment.id);
          }
        });
    }
  }, [options.attachments, options.attachmentPreviews, options.enabled, options.scopeKey]);
}
