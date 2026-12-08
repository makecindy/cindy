import { useCallback, useEffect, useRef } from 'react';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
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
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { subscribeRemoteComposerDraftChanged } from '@/device-link/DeviceLinkContext';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  clearPendingRemoteDraftClear,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordPendingRemoteDraftClear,
  writeSyncedComposerDraft,
  type SyncedComposerDraftCacheEntry,
} from '@/session/syncedComposerDraftStore';
import type {
  RemoteAttachmentCategory,
  RemoteSerializedAttachment,
} from '@/session/types';

const TEXT_SYNC_DEBOUNCE_MS = 400;

const unsupportedDraftSyncDevices = new Set<string>();

subscribeMobileAuthOwner(() => {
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
    message.includes('No handler registered') ||
    message.includes('UNSUPPORTED_CAPABILITY')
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
  const lastSyncedTextRef = useRef<string | null>(null);
  const syncedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const cachedHostAttachmentsRef = useRef<ComposerDraftAttachment[]>([]);
  const textTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTextRef = useRef<{ text: string; updatedAt: number } | null>(null);
  const applyingRemoteRef = useRef(false);
  const scopeEpochRef = useRef(0);

  const mergeAttachmentsWithLocal = useCallback(
    (incoming: readonly ComposerDraftAttachment[]): RemoteSerializedAttachment[] => {
      const incomingMobile = incoming.map(composerDraftAttachmentToMobile);
      const incomingIds = new Set(incomingMobile.map((item) => item.id));
      const knownSyncedIds = syncedAttachmentIdsRef.current;
      const current = optionsRef.current.getCurrentAttachments();
      const localOnly = current.filter((item) => {
        if (incomingIds.has(item.id)) return false;
        if (knownSyncedIds.has(item.id)) return false;
        return true;
      });
      syncedAttachmentIdsRef.current = incomingIds;
      cachedHostAttachmentsRef.current = incoming.map((item) => ({ ...item }));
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
      extra?: { dirtyText?: boolean },
      immediate = false,
    ) => {
      const entry: SyncedComposerDraftCacheEntry = {
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        text,
        attachments,
        revision,
        updatedAt,
        ...(extra?.dirtyText ? { dirtyText: true } : {}),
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
      if (op !== 'hydrate' && record.revision < revisionRef.current) return;
      revisionRef.current = Math.max(revisionRef.current, record.revision);

      const currentText = optionsRef.current.getCurrentText();
      const hasUnsyncedLocalText =
        pendingTextRef.current !== null &&
        currentText !== (lastSyncedTextRef.current ?? '');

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

        if (!hasUnsyncedLocalText || currentText === record.text) {
          optionsRef.current.onApplyRemoteText(record.text);
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            record.text,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            record.updatedAt,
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
    (targetDeviceId: string, targetSessionKey: string, revision: number) => {
      if (revision < revisionRef.current) return;
      revisionRef.current = revision;
      lastSyncedTextRef.current = '';
      pendingTextRef.current = null;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
      applyingRemoteRef.current = true;
      try {
        optionsRef.current.onRemoteCleared();
      } finally {
        applyingRemoteRef.current = false;
      }
    },
    [],
  );

  const flushTextNow = useCallback(
    async (
      targetDeviceId: string,
      targetSessionKey: string,
      text: string,
      updatedAt: number,
      epoch: number,
    ) => {
      if (lastSyncedTextRef.current === text) return;
      const owner = getMobileAuthOwner();
      try {
        const res = await invokeMutate(targetDeviceId, {
          op: 'setText',
          sessionKey: targetSessionKey,
          text,
          baseRevision: revisionRef.current || undefined,
          updatedAt,
        });
        if (!res || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
        revisionRef.current = Math.max(revisionRef.current, res.revision);
        if (res.applied) {
          lastSyncedTextRef.current = text;
          if (pendingTextRef.current?.text === text) {
            pendingTextRef.current = null;
          }
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            text,
            res.draft?.attachments ?? cachedHostAttachmentsRef.current,
            revisionRef.current,
            res.draft?.updatedAt ?? updatedAt,
          );
        } else if (res.draft) {
          pendingTextRef.current = null;
          applyRecord(targetDeviceId, targetSessionKey, res.draft, 'setText');
        }
      } catch {
      }
    },
    [applyRecord, invokeMutate, persistLocalSnapshot],
  );

  useEffect(() => {
    scopeEpochRef.current += 1;
    const epoch = scopeEpochRef.current;
    revisionRef.current = 0;
    lastSyncedTextRef.current = null;
    syncedAttachmentIdsRef.current = new Set();
    cachedHostAttachmentsRef.current = [];
    pendingTextRef.current = null;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }

    if (!deviceId || !sessionKey || paused) return undefined;
    const owner = getMobileAuthOwner();
    let cancelled = false;

    const hydrateLocal = async () => {
      const cached =
        readSyncedComposerDraftSync(deviceId, sessionKey) ??
        (await readSyncedComposerDraft(deviceId, sessionKey));
      if (cancelled || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
      if (!cached) return;
      revisionRef.current = Math.max(revisionRef.current, cached.revision);
      if (cached.pendingClear) return;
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
    const owner = getMobileAuthOwner();
    let cancelled = false;

    const syncWithHost = async () => {
      const cached =
        readSyncedComposerDraftSync(deviceId, sessionKey) ??
        (await readSyncedComposerDraft(deviceId, sessionKey));
      if (cancelled || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;

      if (cached?.pendingClear) {
        try {
          const res = await invokeMutate(deviceId, {
            op: 'clear',
            sessionKey,
            reason: cached.pendingClear.reason,
            ...(cached.pendingClear.baseRevision !== undefined
              ? { baseRevision: cached.pendingClear.baseRevision }
              : {}),
            updatedAt: cached.pendingClear.clearedAt,
          });
          if (cancelled || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
          if (res) {
            revisionRef.current = Math.max(revisionRef.current, res.revision);
            clearPendingRemoteDraftClear(deviceId, sessionKey);
            if (!res.applied && res.draft) {
              applyRecord(deviceId, sessionKey, res.draft, 'hydrate');
              return;
            }
          }
        } catch {
          return;
        }
      }

      if (cached?.dirtyText && !cached.pendingClear) {
        await flushTextNow(deviceId, sessionKey, cached.text, cached.updatedAt, epoch);
        if (cancelled || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
      }

      if (unsupportedDraftSyncDevices.has(deviceId)) return;
      try {
        const raw = await optionsRef.current.invoke(
          deviceId,
          COMPOSER_DRAFT_GET_CHANNEL,
          [sessionKey],
        );
        if (cancelled || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
        const parsed = parseComposerDraftGetResult(raw);
        if (!parsed) return;
        if (parsed.draft) {
          applyRecord(deviceId, sessionKey, parsed.draft, 'hydrate');
        } else {
          if (
            parsed.clearedAt !== undefined &&
            revisionRef.current > 0 &&
            pendingTextRef.current === null
          ) {
            applyCleared(deviceId, sessionKey, parsed.revision);
          } else {
            revisionRef.current = Math.max(revisionRef.current, parsed.revision);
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
          !isMobileAuthOwnerCurrent(owner)
        ) {
          return;
        }
        if (event.op === 'clear' || !event.draft) {
          applyCleared(deviceId, sessionKey, event.revision);
          return;
        }
        applyRecord(deviceId, sessionKey, event.draft, event.op);
      },
    );

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [deviceId, sessionKey, paused, connected, invokeMutate, flushTextNow, applyRecord, applyCleared]);

  const syncText = useCallback(
    (text: string) => {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;

      const updatedAt = Date.now();
      pendingTextRef.current = { text, updatedAt };
      clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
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
        if (!optionsRef.current.connected) return;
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
      const owner = getMobileAuthOwner();
      const updatedAt = Date.now();
      clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
      void invokeMutate(targetDeviceId, {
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
      })
        .then((res) => {
          if (!res || !isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return;
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          if (res.draft) {
            cachedHostAttachmentsRef.current = res.draft.attachments.map((item) => ({ ...item }));
            syncedAttachmentIdsRef.current = new Set(res.draft.attachments.map((item) => item.id));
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
        })
        .catch(() => undefined);
    },
    [invokeMutate, persistLocalSnapshot],
  );

  const syncRemovedAttachment = useCallback(
    (attachmentId: string) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      const wasSynced = syncedAttachmentIdsRef.current.delete(attachmentId);
      cachedHostAttachmentsRef.current = cachedHostAttachmentsRef.current.filter(
        (item) => item.id !== attachmentId,
      );
      persistLocalSnapshot(
        targetDeviceId,
        targetSessionKey,
        optionsRef.current.getCurrentText(),
        cachedHostAttachmentsRef.current,
        revisionRef.current,
        Date.now(),
      );
      if (!wasSynced || !optionsRef.current.connected) return;
      void invokeMutate(targetDeviceId, {
        op: 'removeAttachment',
        sessionKey: targetSessionKey,
        attachmentId,
        ...(revisionRef.current ? { baseRevision: revisionRef.current } : {}),
        updatedAt: Date.now(),
      })
        .then((res) => {
          if (res) revisionRef.current = Math.max(revisionRef.current, res.revision);
        })
        .catch(() => undefined);
    },
    [invokeMutate, persistLocalSnapshot],
  );

  const clearSyncedDraft = useCallback(
    (reason: ComposerDraftClearReason = 'manual') => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey) return;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
      const baseRevision = revisionRef.current || undefined;
      const clearedAt = Date.now();
      pendingTextRef.current = null;
      lastSyncedTextRef.current = '';
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];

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

      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
      void invokeMutate(targetDeviceId, {
        op: 'clear',
        sessionKey: targetSessionKey,
        reason,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        updatedAt: clearedAt,
      })
        .then((res) => {
          if (res) {
            revisionRef.current = Math.max(revisionRef.current, res.revision);
            clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
          }
        })
        .catch(() => {
          recordPendingRemoteDraftClear(targetDeviceId, targetSessionKey, {
            ...(baseRevision !== undefined ? { baseRevision } : {}),
            clearedAt,
            reason,
          });
        });
    },
    [invokeMutate],
  );

  return {
    syncText,
    syncUploadedAttachment,
    syncRemovedAttachment,
    clearSyncedDraft,
    flushPendingText,
  };
}
