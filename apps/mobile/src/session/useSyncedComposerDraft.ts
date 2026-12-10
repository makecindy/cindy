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
  type ComposerDraftMutateResult,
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

type ComposerDraftApplyOp = 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment';

interface BufferedDraftRecord {
  record: ComposerDraftRecord;
  op: ComposerDraftApplyOp;
}

function mergeBufferedDraftRecord(
  prev: BufferedDraftRecord | undefined,
  incoming: BufferedDraftRecord,
): BufferedDraftRecord {
  if (!prev) return incoming;
  const prevIsTextOp = prev.op === 'hydrate' || prev.op === 'setText';
  const incomingIsTextOp = incoming.op === 'hydrate' || incoming.op === 'setText';
  if (incoming.record.revision > prev.record.revision) {
    return {
      record: incoming.record,
      op: !incomingIsTextOp && prevIsTextOp ? 'hydrate' : incoming.op,
    };
  }
  if (incoming.record.revision === prev.record.revision && incomingIsTextOp && !prevIsTextOp) {
    return incoming;
  }
  return prev;
}

type LocalComposerScopeNotice =
  | {
      type: 'clear-started';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator: object;
    }
  | {
      type: 'clear-settled';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator: object;
      clear: PendingRemoteDraftClear;
      clearBarrierRevision: number;
      settledRevision: number;
      localClearRevision: number;
      latestClearRevision?: number;
      replay?: BufferedDraftRecord;
      settlerHasUnsyncedText: boolean;
    }
  | {
      type: 'local-clear-observed';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator: object;
      revision: number;
    };

const localComposerScopeListeners = new Set<(notice: LocalComposerScopeNotice) => void>();

interface PendingClearResult {
  ok: boolean;
  res?: ComposerDraftMutateResult;
}

interface PendingClearFlight {
  clear: PendingRemoteDraftClear;
  latestBuffered?: BufferedDraftRecord;
  latestClearRevision?: number;
  latestConfirmingClearRevision?: number;
  failedAttempt?: boolean;
  canConfirmByPush: boolean;
  request?: Promise<PendingClearResult>;
}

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
  localComposerScopeListeners.clear();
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
  localDeviceId?: string;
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
  const syncedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const cachedHostAttachmentsRef = useRef<ComposerDraftAttachment[]>([]);
  const pendingRemovedIdsRef = useRef<Set<string>>(new Set());
  const inFlightAddIdsRef = useRef<Set<string>>(new Set());
  const textTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTextRef = useRef<{ text: string; updatedAt: number } | null>(null);
  const deferredRemoteTextRef = useRef<ComposerDraftRecord | null>(null);
  const applyingRemoteRef = useRef(false);
  const scopeEpochRef = useRef(0);
  const clearEpochRef = useRef(0);
  const pendingClearFlightRef = useRef<PendingClearFlight | null>(null);
  const localClearRevisionRef = useRef(0);
  const locallyClearedRef = useRef(false);
  const composerInstanceRef = useRef<object>({});
  const inFlightTextRef = useRef(false);
  const resumePendingTextRef = useRef<(targetDeviceId: string, targetSessionKey: string, epoch: number) => void>(() => {});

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

  const getPendingClearFlight = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    const pending = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear;
    if (!pending) return null;
    const current = pendingClearFlightRef.current;
    if (current?.clear === pending) return current;
    const next: PendingClearFlight = { clear: pending, canConfirmByPush: false };
    pendingClearFlightRef.current = next;
    return next;
  }, []);

  const notifyLocalComposerScope = useCallback((notice: LocalComposerScopeNotice) => {
    for (const listener of localComposerScopeListeners) listener(notice);
  }, []);

  const retireMatchingPendingText = useCallback((text: string) => {
    if (pendingTextRef.current?.text === text) pendingTextRef.current = null;
    return pendingTextRef.current;
  }, []);

  const applyRecord = useCallback(
    (
      targetDeviceId: string,
      targetSessionKey: string,
      record: ComposerDraftRecord,
      op: ComposerDraftApplyOp,
      applyOptions?: { persist?: boolean },
    ) => {
      const persist = applyOptions?.persist !== false;
      if (record.sessionKey !== targetSessionKey || record.revision < revisionRef.current
        || record.revision <= localClearRevisionRef.current) return;
      const pending = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (pending) {
        pending.latestBuffered = mergeBufferedDraftRecord(pending.latestBuffered, { record, op });
        return;
      }
      revisionRef.current = Math.max(revisionRef.current, record.revision);

      const currentText = optionsRef.current.getCurrentText();
      applyingRemoteRef.current = true;
      try {
        if (op === 'addAttachment' || op === 'removeAttachment') {
          const hasUnsyncedLocalText = pendingTextRef.current !== null;
          const merged = mergeAttachmentsWithLocal(record.attachments);
          optionsRef.current.onApplyRemoteAttachments(merged);
          if (persist) {
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              hasUnsyncedLocalText ? currentText : record.text,
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              record.updatedAt,
              hasUnsyncedLocalText ? { dirtyText: true } : undefined,
            );
          }
          return;
        }

        const remainingPending = retireMatchingPendingText(record.text);
        deferredRemoteTextRef.current = remainingPending ? record : null;
        const merged = mergeAttachmentsWithLocal(record.attachments);
        optionsRef.current.onApplyRemoteAttachments(merged);

        if (!remainingPending && currentText !== record.text) {
          optionsRef.current.onApplyRemoteText(record.text);
        }
        if (persist) {
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            remainingPending?.text ?? record.text,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            Math.max(record.updatedAt, remainingPending?.updatedAt ?? 0),
            { dirtyText: remainingPending !== null },
          );
        }
      } finally {
        applyingRemoteRef.current = false;
      }
    },
    [getPendingClearFlight, mergeAttachmentsWithLocal, persistLocalSnapshot, retireMatchingPendingText],
  );

  const observeLocalClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    revision: number,
    epoch: number,
    broadcast = true,
  ) => {
    if (revision <= localClearRevisionRef.current) return;
    const advancesRevision = revision >= revisionRef.current;
    revisionRef.current = Math.max(revisionRef.current, revision);
    localClearRevisionRef.current = revision;
    if (broadcast) {
      notifyLocalComposerScope({
        type: 'local-clear-observed',
        owner: authOwnerGeneration.getMobileAuthOwner(),
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        initiator: composerInstanceRef.current,
        revision,
      });
    }
    if (advancesRevision) resumePendingTextRef.current(targetDeviceId, targetSessionKey, epoch);
  }, [notifyLocalComposerScope]);

  const settlePendingClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    pending: PendingClearFlight,
    revision: number,
    currentDraft?: ComposerDraftRecord | null,
  ) => {
    if (readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear !== pending.clear) return;
    locallyClearedRef.current = true;
    clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey);
    if (pendingClearFlightRef.current === pending) pendingClearFlightRef.current = null;
    const effectiveClearRevision = Math.max(revision, pending.latestClearRevision ?? 0);
    if (pending.latestClearRevision !== undefined && pending.latestClearRevision > revision) {
      revisionRef.current = Math.max(revisionRef.current, pending.latestClearRevision);
      localClearRevisionRef.current = Math.max(localClearRevisionRef.current, pending.latestClearRevision);
    }
    let replay: BufferedDraftRecord | undefined;
    if (pending.latestBuffered && pending.latestBuffered.record.revision > effectiveClearRevision) {
      replay = pending.latestBuffered;
    } else if (currentDraft && currentDraft.revision >= effectiveClearRevision) {
      replay = { record: currentDraft, op: 'hydrate' };
    }
    if (replay) applyRecord(targetDeviceId, targetSessionKey, replay.record, replay.op);
    notifyLocalComposerScope({
      type: 'clear-settled',
      owner: authOwnerGeneration.getMobileAuthOwner(),
      deviceId: targetDeviceId,
      sessionKey: targetSessionKey,
      initiator: composerInstanceRef.current,
      clear: pending.clear,
      clearBarrierRevision: revision,
      settledRevision: revisionRef.current,
      localClearRevision: localClearRevisionRef.current,
      ...(pending.latestClearRevision !== undefined
        ? { latestClearRevision: pending.latestClearRevision }
        : {}),
      ...(replay ? { replay } : {}),
      settlerHasUnsyncedText: pendingTextRef.current !== null,
    });
  }, [applyRecord, notifyLocalComposerScope]);

  const settleObservedClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    pending: PendingClearFlight,
  ) => {
    const revision = pending.latestConfirmingClearRevision;
    if (
      !pending.canConfirmByPush ||
      pending.clear.requiresAck ||
      revision === undefined ||
      revision <= Math.max(pending.clear.baseRevision ?? 0, localClearRevisionRef.current) ||
      readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear !== pending.clear
    ) {
      return false;
    }
    revisionRef.current = Math.max(revisionRef.current, revision);
    localClearRevisionRef.current = revision;
    settlePendingClear(targetDeviceId, targetSessionKey, pending, revision);
    return true;
  }, [settlePendingClear]);

  const flushPendingClearOnHost = useCallback(
    (
      targetDeviceId: string,
      targetSessionKey: string,
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>,
      epoch: number,
    ): Promise<PendingClearResult> => {
      const scopeCurrent = () =>
        authOwnerGeneration.isMobileAuthOwnerCurrent(owner) && scopeEpochRef.current === epoch
        && optionsRef.current.deviceId === targetDeviceId
        && optionsRef.current.sessionKey === targetSessionKey && !optionsRef.current.paused;
      if (!scopeCurrent()) return Promise.resolve({ ok: false });
      const pending = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (!pending) return Promise.resolve({ ok: true });
      locallyClearedRef.current = true;
      if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
        settlePendingClear(targetDeviceId, targetSessionKey, pending, Number.MAX_SAFE_INTEGER);
        return Promise.resolve({ ok: true });
      }
      const { clear } = pending;
      if (!pending.request && pending.failedAttempt) pending.canConfirmByPush = false;
      pending.request ??= (async (): Promise<PendingClearResult> => {
        try {
          const res = await invokeMutate(targetDeviceId, {
            op: 'clear',
            sessionKey: targetSessionKey,
            reason: clear.reason,
            ...(clear.baseRevision !== undefined ? { baseRevision: clear.baseRevision } : {}),
            updatedAt: clear.clearedAt,
          });
          if (!scopeCurrent()) return { ok: false };
          const currentPending = getPendingClearFlight(targetDeviceId, targetSessionKey);
          if (currentPending !== pending) {
            if (res && (res.applied || (res.draft === null && res.clearedAt !== undefined))) {
              if (currentPending) {
                currentPending.latestClearRevision = Math.max(currentPending.latestClearRevision ?? 0, res.revision);
              } else {
                observeLocalClear(targetDeviceId, targetSessionKey, res.revision, epoch);
              }
            }
            return { ok: currentPending === null };
          }
          if (!res) {
            if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
              settlePendingClear(targetDeviceId, targetSessionKey, pending, Number.MAX_SAFE_INTEGER);
            } else {
              pending.failedAttempt = true;
              settleObservedClear(targetDeviceId, targetSessionKey, pending);
            }
            return { ok: !readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear };
          }
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          if (res.applied || (res.draft === null && res.clearedAt !== undefined)) {
            localClearRevisionRef.current = Math.max(localClearRevisionRef.current, res.revision);
          }
          settlePendingClear(targetDeviceId, targetSessionKey, pending, res.revision, res.applied ? null : res.draft);
          return { ok: true, res };
        } catch {
          if (scopeCurrent() && getPendingClearFlight(targetDeviceId, targetSessionKey) === pending) {
            pending.failedAttempt = true;
            settleObservedClear(targetDeviceId, targetSessionKey, pending);
          }
          return {
            ok: scopeCurrent() && !readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear,
          };
        } finally {
          pending.request = undefined;
        }
      })();
      return pending.request;
    },
    [getPendingClearFlight, invokeMutate, observeLocalClear, settleObservedClear, settlePendingClear],
  );

  const flushTextNow = useCallback(
    async (targetDeviceId: string, targetSessionKey: string, epoch: number) => {
      if (inFlightTextRef.current || !pendingTextRef.current) return;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const clearEpochAtStart = clearEpochRef.current;
      let submittedPending: typeof pendingTextRef.current | null = null;
      let retryAfterLocalClear = false;
      inFlightTextRef.current = true;
      try {
        const pendingClearResult = await flushPendingClearOnHost(
          targetDeviceId,
          targetSessionKey,
          owner,
          epoch,
        );
        if (
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          optionsRef.current.deviceId !== targetDeviceId ||
          optionsRef.current.sessionKey !== targetSessionKey ||
          !optionsRef.current.connected ||
          optionsRef.current.paused ||
          clearEpochRef.current !== clearEpochAtStart ||
          (!pendingClearResult.ok && getPendingClearFlight(targetDeviceId, targetSessionKey) !== null)
        ) {
          return;
        }
        submittedPending = pendingTextRef.current;
        if (!submittedPending) return;
        const { text, updatedAt } = submittedPending;
        const baseRevision = revisionRef.current;
        const res = await invokeMutate(targetDeviceId, {
          op: 'setText',
          sessionKey: targetSessionKey,
          text,
          baseRevision: baseRevision || undefined,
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
        if (
          localClearRevisionRef.current > baseRevision &&
          (res.revision < localClearRevisionRef.current ||
            (!res.applied && res.draft === null && res.clearedAt !== undefined && res.revision === localClearRevisionRef.current))
        ) {
          retryAfterLocalClear = true;
          return;
        }
        if (res.revision < revisionRef.current && pendingTextRef.current !== submittedPending) return;
        revisionRef.current = Math.max(revisionRef.current, res.revision);
        const confirmed = res.applied || (!res.draft && text.trim().length === 0);
        if ((confirmed || res.draft) && pendingTextRef.current === submittedPending) {
          pendingTextRef.current = null;
        }
        const deferred = deferredRemoteTextRef.current;
        if (!pendingTextRef.current && deferred && deferred.revision > res.revision) {
          applyRecord(targetDeviceId, targetSessionKey, {
            ...deferred,
            revision: revisionRef.current,
            attachments: cachedHostAttachmentsRef.current,
          }, 'setText');
          return;
        }
        if (confirmed) {
          deferredRemoteTextRef.current = null;
          const remainingPending = pendingTextRef.current;
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            remainingPending ? remainingPending.text : text,
            res.draft?.attachments ?? cachedHostAttachmentsRef.current,
            revisionRef.current,
            remainingPending ? remainingPending.updatedAt : (res.draft?.updatedAt ?? updatedAt),
            { dirtyText: remainingPending !== null },
          );
        } else if (res.draft) {
          applyRecord(targetDeviceId, targetSessionKey, res.draft, 'setText');
        }
      } catch {
      } finally {
        if (scopeEpochRef.current === epoch) {
          inFlightTextRef.current = false;
          const nextPending = pendingTextRef.current;
          if (
            nextPending &&
            (retryAfterLocalClear || clearEpochRef.current !== clearEpochAtStart ||
              (submittedPending !== null && nextPending !== submittedPending)) &&
            optionsRef.current.connected &&
            !optionsRef.current.paused &&
            optionsRef.current.deviceId === targetDeviceId &&
            optionsRef.current.sessionKey === targetSessionKey &&
            authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
          ) {
            void flushTextNow(targetDeviceId, targetSessionKey, epoch);
          }
        }
      }
    },
    [applyRecord, flushPendingClearOnHost, getPendingClearFlight, invokeMutate, persistLocalSnapshot],
  );

  resumePendingTextRef.current = (targetDeviceId, targetSessionKey, epoch) => {
    const nextPending = pendingTextRef.current;
    if (
      nextPending && !textTimerRef.current && optionsRef.current.connected &&
      !optionsRef.current.paused && scopeEpochRef.current === epoch &&
      optionsRef.current.deviceId === targetDeviceId && optionsRef.current.sessionKey === targetSessionKey
    ) {
      void flushTextNow(targetDeviceId, targetSessionKey, epoch);
    }
  };

  const clearPresentation = useCallback(() => {
    clearEpochRef.current += 1;
    pendingTextRef.current = null;
    deferredRemoteTextRef.current = null;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
    syncedAttachmentIdsRef.current = new Set();
    cachedHostAttachmentsRef.current = [];
    pendingRemovedIdsRef.current = new Set();
    inFlightAddIdsRef.current = new Set();
    applyingRemoteRef.current = true;
    try {
      optionsRef.current.onRemoteCleared();
    } finally {
      applyingRemoteRef.current = false;
    }
  }, []);

  const notifyLocalComposerClear = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    locallyClearedRef.current = true;
    notifyLocalComposerScope({
      type: 'clear-started',
      owner: authOwnerGeneration.getMobileAuthOwner(),
      deviceId: targetDeviceId,
      sessionKey: targetSessionKey,
      initiator: composerInstanceRef.current,
    });
  }, [notifyLocalComposerScope]);

  const applyCleared = useCallback(
    (targetDeviceId: string, targetSessionKey: string, revision: number, sourceDeviceId?: string) => {
      if (revision < revisionRef.current) return;
      const localDeviceId = optionsRef.current.localDeviceId;
      const isLocalEcho = Boolean(localDeviceId && sourceDeviceId === localDeviceId);
      const pending = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (pending) {
        locallyClearedRef.current = true;
        pending.latestClearRevision = Math.max(pending.latestClearRevision ?? 0, revision);
        if (isLocalEcho) {
          pending.latestConfirmingClearRevision = Math.max(pending.latestConfirmingClearRevision ?? 0, revision);
        }
        if (!pending.request && pending.failedAttempt && settleObservedClear(targetDeviceId, targetSessionKey, pending)) {
          resumePendingTextRef.current(targetDeviceId, targetSessionKey, scopeEpochRef.current);
        }
        return;
      }
      if (isLocalEcho) {
        if (!locallyClearedRef.current) {
          if (revision <= localClearRevisionRef.current) return;
          if (pendingTextRef.current !== null && revision <= revisionRef.current) {
            locallyClearedRef.current = true;
            observeLocalClear(targetDeviceId, targetSessionKey, revision, scopeEpochRef.current);
            return;
          }
          revisionRef.current = revision;
          localClearRevisionRef.current = revision;
          locallyClearedRef.current = true;
          clearPresentation();
          return;
        }
        observeLocalClear(targetDeviceId, targetSessionKey, revision, scopeEpochRef.current);
        return;
      }
      if (revision <= localClearRevisionRef.current) return;
      revisionRef.current = revision;
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
      clearPresentation();
    },
    [clearPresentation, getPendingClearFlight, observeLocalClear, settleObservedClear],
  );

  useEffect(() => {
    scopeEpochRef.current += 1;
    clearEpochRef.current += 1;
    pendingClearFlightRef.current = null;
    localClearRevisionRef.current = 0;
    locallyClearedRef.current = false;
    inFlightTextRef.current = false;
    const epoch = scopeEpochRef.current;
    revisionRef.current = 0;
    syncedAttachmentIdsRef.current = new Set();
    cachedHostAttachmentsRef.current = [];
    pendingRemovedIdsRef.current = new Set();
    inFlightAddIdsRef.current = new Set();
    pendingTextRef.current = null;
    deferredRemoteTextRef.current = null;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }

    if (!deviceId || !sessionKey || paused) return undefined;
    const owner = authOwnerGeneration.getMobileAuthOwner();
    let cancelled = false;
    const onLocalComposerScopeNotice = (notice: LocalComposerScopeNotice) => {
      if (
        cancelled || notice.initiator === composerInstanceRef.current ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        notice.owner.accountKey !== owner.accountKey || notice.owner.generation !== owner.generation ||
        notice.deviceId !== deviceId || notice.sessionKey !== sessionKey ||
        scopeEpochRef.current !== epoch || optionsRef.current.deviceId !== deviceId ||
        optionsRef.current.sessionKey !== sessionKey || optionsRef.current.paused
      ) return;
      if (notice.type === 'clear-started') {
        locallyClearedRef.current = true;
        pendingClearFlightRef.current = null;
        clearPresentation();
        return;
      }
      if (notice.type === 'local-clear-observed') {
        if (locallyClearedRef.current) {
          observeLocalClear(deviceId, sessionKey, notice.revision, epoch, false);
        }
        return;
      }
      locallyClearedRef.current = true;
      const ownFlight = pendingClearFlightRef.current?.clear === notice.clear
        ? pendingClearFlightRef.current
        : null;
      if (ownFlight) {
        pendingClearFlightRef.current = null;
      }
      const effectiveClearRevision = Math.max(
        notice.clearBarrierRevision,
        notice.latestClearRevision ?? 0,
        ownFlight?.latestClearRevision ?? 0,
      );
      revisionRef.current = Math.max(
        revisionRef.current,
        notice.settledRevision,
        ownFlight?.latestClearRevision ?? 0,
      );
      localClearRevisionRef.current = Math.max(
        localClearRevisionRef.current,
        notice.localClearRevision,
        ownFlight?.latestClearRevision !== undefined && ownFlight.latestClearRevision > notice.clearBarrierRevision
          ? ownFlight.latestClearRevision
          : 0,
      );
      let chosen = notice.replay;
      if (ownFlight?.latestBuffered && ownFlight.latestBuffered.record.revision > effectiveClearRevision) {
        chosen = mergeBufferedDraftRecord(chosen, ownFlight.latestBuffered);
      }
      if (chosen) {
        const shouldPersist =
          pendingTextRef.current !== null ||
          (!notice.settlerHasUnsyncedText &&
            (!notice.replay || chosen.record.revision > notice.replay.record.revision));
        applyRecord(deviceId, sessionKey, chosen.record, chosen.op, { persist: shouldPersist });
      }
      resumePendingTextRef.current(deviceId, sessionKey, epoch);
    };
    localComposerScopeListeners.add(onLocalComposerScopeNotice);

    const hydrateLocal = async () => {
      if (!readSyncedComposerDraftSync(deviceId, sessionKey)) {
        await readSyncedComposerDraft(deviceId, sessionKey);
      }
      if (
        cancelled ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        scopeEpochRef.current !== epoch
      ) {
        return;
      }
      const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
      if (!cached) return;
      revisionRef.current = Math.max(revisionRef.current, cached.revision);
      pendingRemovedIdsRef.current = new Set(cached.pendingRemovedAttachmentIds ?? []);
      const hasNewDraftContent =
        Boolean(cached.dirtyText) ||
        cached.text.trim().length > 0 ||
        cached.attachments.length > 0;
      if (cached.pendingClear) {
        locallyClearedRef.current = true;
      }
      if (cached.pendingClear && !hasNewDraftContent) {
        if (optionsRef.current.getCurrentText() || optionsRef.current.getCurrentAttachments().length) {
          clearPresentation();
        }
        return;
      }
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
        pendingTextRef.current ??= { text: cached.text, updatedAt: cached.updatedAt };
      }
    };

    void hydrateLocal();

    return () => {
      cancelled = true;
      localComposerScopeListeners.delete(onLocalComposerScopeNotice);
      scopeEpochRef.current += 1;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
    };
  }, [deviceId, sessionKey, paused, applyRecord, clearPresentation, mergeAttachmentsWithLocal, observeLocalClear]);

  useEffect(() => {
    if (!deviceId || !sessionKey || paused || !connected) return undefined;
    const epoch = scopeEpochRef.current;
    const owner = authOwnerGeneration.getMobileAuthOwner();
    let cancelled = false;

    const syncWithHost = async () => {
      if (!readSyncedComposerDraftSync(deviceId, sessionKey)) {
        await readSyncedComposerDraft(deviceId, sessionKey);
      }
      if (
        cancelled ||
        !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
        scopeEpochRef.current !== epoch
      ) {
        return;
      }

      const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
      if (cached?.pendingRemovedAttachmentIds?.length) {
        for (const id of cached.pendingRemovedAttachmentIds) {
          pendingRemovedIdsRef.current.add(id);
        }
      }
      if (cached?.dirtyText) {
        revisionRef.current = Math.max(revisionRef.current, cached.revision);
        pendingTextRef.current ??= { text: cached.text, updatedAt: cached.updatedAt };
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
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          pendingRemovedIdsRef.current.delete(attachmentId);
          clearPendingRemoteDraftAttachmentRemoval(deviceId, sessionKey, attachmentId);
        } catch {
          break;
        }
      }

      if (pendingTextRef.current) {
        if (clearEpochRef.current !== clearEpochAtSync) return;
        await flushTextNow(deviceId, sessionKey, epoch);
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
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
        ) {
          return;
        }
        if (event.op !== 'clear' && !event.draft) {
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
          applyCleared(deviceId, sessionKey, event.revision, event.sourceDeviceId);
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
  ]);

  const syncText = useCallback(
    (text: string) => {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;

      const updatedAt = Date.now();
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
        void flushTextNow(targetDeviceId, targetSessionKey, epoch);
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
    if (!optionsRef.current.connected) return;
    void flushTextNow(targetDeviceId, targetSessionKey, scopeEpochRef.current);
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
                  revisionRef.current = Math.max(revisionRef.current, remRes.revision);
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
          revisionRef.current = Math.max(revisionRef.current, res.revision);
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
    [flushPendingClearOnHost, invokeMutate, persistLocalSnapshot],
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
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          pendingRemovedIdsRef.current.delete(attachmentId);
          clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
        })
        .catch(() => undefined);
    },
    [invokeMutate, persistLocalSnapshot],
  );

  const clearSyncedDraft = useCallback(
    (reason: ComposerDraftClearReason = 'manual') => {
      if (applyingRemoteRef.current) return;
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
      const supersedesPendingClear = Boolean(getPendingClearFlight(targetDeviceId, targetSessionKey));
      pendingTextRef.current = null;
      deferredRemoteTextRef.current = null;
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];
      pendingRemovedIdsRef.current = new Set();
      inFlightAddIdsRef.current = new Set();

      if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
        writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
        notifyLocalComposerClear(targetDeviceId, targetSessionKey);
        return;
      }
      const clear: PendingRemoteDraftClear = {
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        clearedAt,
        reason,
        ...(supersedesPendingClear ? { requiresAck: true as const } : {}),
      };
      recordPendingRemoteDraftClear(targetDeviceId, targetSessionKey, clear);
      pendingClearFlightRef.current = { clear, canConfirmByPush: !supersedesPendingClear };
      notifyLocalComposerClear(targetDeviceId, targetSessionKey);
      if (optionsRef.current.connected) {
        void flushPendingClearOnHost(
          targetDeviceId,
          targetSessionKey,
          authOwnerGeneration.getMobileAuthOwner(),
          scopeEpochRef.current,
        );
      }
    },
    [flushPendingClearOnHost, getPendingClearFlight, notifyLocalComposerClear],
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
