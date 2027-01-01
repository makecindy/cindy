import { useCallback, useEffect, useRef, useState } from 'react';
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
import { jsonValuesEqual } from '@/device-link/jsonValuesEqual';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { CONNECT_READY_TIMEOUT_MS } from '@/device-link/networkWaitBudgets';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { composerDocumentProjectedText } from '@/session/composerDocument';
import {
  isComposerDraftResidentSync,
  readComposerDocumentDraftSync,
  readComposerDraftSync,
} from '@/session/composerDraftStore';
import {
  clearPendingRemoteDraftAttachmentRemoval,
  clearPendingRemoteDraftClear,
  forgetObservedSyncedComposerDraft,
  markSyncedComposerDraftObserved,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordPendingRemoteDraftAttachmentRemoval,
  recordPendingRemoteDraftClear,
  rekeyLocalComposerDraftAttachments,
  retainSyncedComposerDraftObserver,
  updateLocalComposerDraftAttachments,
  writeSyncedComposerDraft,
  type PendingRemoteDraftClear,
  type StagedComposerAttachment,
  type SyncedComposerDraftCacheEntry,
} from '@/session/syncedComposerDraftStore';
import type {
  RemoteAttachmentCategory,
  RemoteSerializedAttachment,
} from '@/session/types';

const TEXT_SYNC_DEBOUNCE_MS = 400;

const unsupportedDraftSyncDevices = createComposerDraftUnsupportedPeers();

type ComposerDraftApplyOp = 'hydrate' | 'setText' | 'addAttachment' | 'removeAttachment';
type DraftTextOrigin = Pick<ComposerDraftRecord, 'revision' | 'sourceDeviceId'>;
type EmptyTextSettlement = Pick<ComposerDraftMutateResult, 'clearedAt'>;

interface BufferedDraftRecord {
  record: ComposerDraftRecord;
  op: ComposerDraftApplyOp;
  textOrigin?: DraftTextOrigin | null;
  unattributedTextRevision?: number;
}

function getDraftTextOrigin(draft: BufferedDraftRecord): DraftTextOrigin | null {
  if (draft.textOrigin !== undefined) return draft.textOrigin;
  return draft.op === 'hydrate' || draft.op === 'setText' ? draft.record : null;
}

function getUnattributedTextRevision(draft: BufferedDraftRecord): number {
  return draft.unattributedTextRevision ?? (getDraftTextOrigin(draft) === null ? draft.record.revision : 0);
}

function mergeBufferedDraftRecord(
  prev: BufferedDraftRecord | undefined,
  incoming: BufferedDraftRecord,
): BufferedDraftRecord {
  if (!prev) return incoming;
  const previousOrigin = getDraftTextOrigin(prev);
  const incomingOrigin = getDraftTextOrigin(incoming);
  if (incoming.record.revision > prev.record.revision) {
    const sameText = incoming.op !== 'setText' && incoming.record.text === prev.record.text;
    const incomingFence = getUnattributedTextRevision(incoming);
    return {
      record: incoming.record,
      op: !incomingOrigin && (prev.op === 'hydrate' || prev.op === 'setText') ? 'hydrate' : incoming.op,
      textOrigin: sameText ? previousOrigin : incomingOrigin,
      unattributedTextRevision: sameText ? Math.max(getUnattributedTextRevision(prev), incomingFence) : incomingFence,
    };
  }
  if (incoming.record.revision === prev.record.revision && incoming.op === 'setText' && incomingOrigin && !previousOrigin) {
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
      initiator?: object;
    }
  | {
      type: 'clear-settled';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator?: object;
      settledRevision: number;
      localClearRevision: number;
      clearedAt?: number;
      replay?: BufferedDraftRecord;
    }
  | {
      type: 'local-clear-progress';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator?: object;
      revision?: number;
      clearedAt?: number;
    }
  | {
      type: 'text-write-finished';
      owner: ReturnType<typeof authOwnerGeneration.getMobileAuthOwner>;
      deviceId: string;
      sessionKey: string;
      initiator?: object;
      revision?: number;
      forceTextFlush?: boolean;
      replay?: BufferedDraftRecord;
      emptySettlement?: EmptyTextSettlement;
    };

const localComposerScopeListeners = new Set<(notice: LocalComposerScopeNotice) => void>();

interface PendingClearResult {
  ok: boolean;
  res?: ComposerDraftMutateResult;
}

interface PendingClearFlight {
  clear: PendingRemoteDraftClear;
  scope: LocalDraftScope;
  latestBuffered?: BufferedDraftRecord;
  latestClear?: { revision: number; clearedAt?: number };
  latestConfirmingClearRevision?: number;
  failedAttempt?: boolean;
  canConfirmByPush: boolean;
  request?: Promise<PendingClearResult>;
}

function bufferClear(pending: PendingClearFlight, revision: number, clearedAt?: number): void {
  if (revision > (pending.latestClear?.revision ?? 0) ||
    (revision === pending.latestClear?.revision && clearedAt !== undefined)) {
    pending.latestClear = { revision, clearedAt };
  }
}

interface PendingDraftText {
  text: string;
  updatedAt: number;
  observedRevision: number;
  resolvedRevision?: number;
}

interface LocalDraftScope {
  pending?: PendingClearFlight;
  textEdit?: PendingDraftText;
  handoffEdit?: PendingDraftText;
  submittedEdit?: PendingDraftText;
  failedEdit?: PendingDraftText;
  failedEditAttempts?: number;
  failedEditBaseRevision?: number;
  latestRemote?: BufferedDraftRecord;
  clearRevision?: number;
  outstanding: number;
  submittedText?: string;
}

const localDraftScopes = new Map<string, LocalDraftScope>();

function isLocalDraftEcho(localDeviceId: string | undefined, sourceDeviceId: string | undefined): boolean {
  return Boolean(localDeviceId && sourceDeviceId === localDeviceId);
}

function isDraftTextTombstone(receipt: ComposerDraftMutateResult, text: string): boolean {
  return !receipt.applied && receipt.draft === null && receipt.clearedAt !== undefined && text.trim().length > 0;
}

function isEmptyDraftTextSettlement(receipt: ComposerDraftMutateResult, text: string): boolean {
  return receipt.draft === null && text.trim().length === 0;
}

function isDraftTextReceiptBehindClear(receipt: ComposerDraftMutateResult, baseRevision: number, clearRevision: number): boolean {
  return clearRevision > baseRevision && (receipt.revision < clearRevision ||
    (!receipt.applied && receipt.draft === null && receipt.clearedAt !== undefined && receipt.revision === clearRevision));
}

function hasUnsettledLocalDraftClear(scope: LocalDraftScope): boolean {
  return Boolean(scope.pending || scope.outstanding);
}

function getPeerDraftTextRevision(remote: BufferedDraftRecord, localDeviceId?: string): number {
  const origin = getDraftTextOrigin(remote);
  return isLocalDraftEcho(localDeviceId, origin?.sourceDeviceId) ? 0 : origin?.revision ?? 0;
}

function getDraftTextBaseRevision(
  scope: LocalDraftScope,
  revision: number,
  pending?: PendingDraftText,
  localDeviceId?: string,
): number {
  const remote = scope.latestRemote;
  if (pending?.observedRevision && remote && remote.record.text !== pending.text) {
    const rewriteFence = Math.max(getPeerDraftTextRevision(remote, localDeviceId), getUnattributedTextRevision(remote));
    if (rewriteFence > pending.observedRevision) revision = Math.min(revision, pending.observedRevision);
  }
  return Math.max(revision, scope.clearRevision ?? 0);
}

function recordProvisionalDraftText(scope: LocalDraftScope, edit: PendingDraftText, receipt: ComposerDraftMutateResult): void {
  if (!receipt.applied && !receipt.draft) return;
  edit.resolvedRevision = receipt.revision;
  if (receipt.draft) {
    scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, { record: receipt.draft, op: receipt.applied ? 'setText' : 'hydrate' });
  }
}

function observeDraftTextWriteProgress(scope: LocalDraftScope, edit: PendingDraftText, receipt: ComposerDraftMutateResult): number | undefined {
  if (receipt.applied) {
    if (scope.textEdit && scope.textEdit !== edit) {
      scope.textEdit.observedRevision = Math.max(scope.textEdit.observedRevision, receipt.revision);
    }
    return receipt.revision;
  }
  if (!receipt.draft) return undefined;
  if (scope.textEdit && scope.textEdit !== edit) {
    scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, { record: receipt.draft, op: 'hydrate' });
    return undefined;
  }
  return receipt.revision;
}

function retireFailedDraftText(scope: LocalDraftScope, observed: BufferedDraftRecord, localDeviceId: string | undefined): boolean {
  const origin = getDraftTextOrigin(observed);
  const failed = scope.failedEdit;
  const baseRevision = scope.failedEditBaseRevision;
  if (!failed || failed !== scope.textEdit || !baseRevision || hasUnsettledLocalDraftClear(scope) ||
    !origin || isLocalDraftEcho(localDeviceId, origin.sourceDeviceId) || observed.record.text === failed.text ||
    origin.revision <= getDraftTextBaseRevision(scope, baseRevision)) return false;
  delete scope.textEdit;
  delete scope.handoffEdit;
  delete scope.failedEdit;
  delete scope.failedEditAttempts;
  delete scope.failedEditBaseRevision;
  return true;
}

function localDraftScopeKey(deviceId: string, sessionKey: string): string {
  return JSON.stringify([deviceId, sessionKey]);
}

function isCachedComposerDraftAligned(sessionKey: string, expectedText: string): boolean {
  const cachedText = readComposerDraftSync(sessionKey) ?? '';
  const cachedDoc = readComposerDocumentDraftSync(sessionKey);
  const cachedDocText = cachedDoc ? composerDocumentProjectedText(cachedDoc) : '';
  if (expectedText.trim().length === 0) {
    return cachedText.trim().length === 0 && cachedDocText.trim().length === 0;
  }
  if (!isComposerDraftResidentSync(sessionKey)) return false;
  return cachedText === expectedText && cachedDocText === expectedText;
}

function updateObservedComposerDraft(
  deviceId: string,
  sessionKey: string,
  revision: number,
  aligned: boolean,
  expectedText: string,
): void {
  if (aligned && isCachedComposerDraftAligned(sessionKey, expectedText)) {
    markSyncedComposerDraftObserved(deviceId, sessionKey, revision);
  } else {
    forgetObservedSyncedComposerDraft(deviceId, sessionKey);
  }
}

function recordSharedClear(scope: LocalDraftScope | undefined, revision: number): void {
  if (scope && revision > (scope.clearRevision ?? 0)) scope.clearRevision = revision;
}

function getOrCreateLocalDraftScope(key: string): LocalDraftScope {
  const current = localDraftScopes.get(key);
  if (current) return current;
  const scope: LocalDraftScope = { outstanding: 0 };
  localDraftScopes.set(key, scope);
  return scope;
}

function releaseIdleDraftScope(key: string, scope: LocalDraftScope): void {
  if (localDraftScopes.get(key) === scope && !scope.pending && !scope.textEdit && !scope.handoffEdit && !scope.submittedEdit && !scope.failedEdit && !scope.outstanding && scope.submittedText === undefined) {
    localDraftScopes.delete(key);
  }
}

function forgetLocalDraftTextEdit(deviceId: string, sessionKey: string): void {
  const key = localDraftScopeKey(deviceId, sessionKey);
  const scope = localDraftScopes.get(key);
  if (!scope) return;
  delete scope.textEdit;
  releaseIdleDraftScope(key, scope);
}

function resetLocalDraftTextFailure(deviceId: string, sessionKey: string): void {
  const scope = localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey));
  if (!scope) return;
  delete scope.failedEdit;
  scope.failedEditAttempts = 0;
  delete scope.failedEditBaseRevision;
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
  localDraftScopes.clear();
});

export function clearUnsupportedDraftSyncDevice(deviceId: string): void {
  unsupportedDraftSyncDevices.delete(deviceId);
}

export function resetUseSyncedComposerDraftForTest(): void {
  unsupportedDraftSyncDevices.clear();
  localComposerScopeListeners.clear();
  localDraftScopes.clear();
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
  connecting?: boolean;
  paused?: boolean;
  preserveLocalDraftOnRebind?: boolean;
  getCurrentText: () => string;
  getCurrentAttachments: () => readonly RemoteSerializedAttachment[];
  onApplyRemoteText: (text: string) => void;
  onApplyRemoteAttachments: (attachments: RemoteSerializedAttachment[]) => void;
  onRemoteCleared: (source: 'cached' | 'live') => void;
  onAttachmentMaterialized?: (
    attachmentId: string,
    materialized: RemoteSerializedAttachment,
  ) => void;
}

export interface UseSyncedComposerDraftResult {
  localHydrated: boolean;
  hydrated: boolean;
  syncText: (text: string, syncOptions?: { immediate?: boolean }) => void;
  syncUploadedAttachment: (attachment: RemoteSerializedAttachment, takeSource?: () => StagedComposerAttachment | undefined) => void;
  syncRemovedAttachment: (attachmentId: string) => void;
  clearSyncedDraft: (reason?: ComposerDraftClearReason) => void;
  flushPendingText: () => void;
}

export function useSyncedComposerDraft(
  options: UseSyncedComposerDraftOptions,
): UseSyncedComposerDraftResult {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const { deviceId, sessionKey, connected, connecting = false, paused = false } = options;
  const activeScopeKey = deviceId && sessionKey && !paused ? localDraftScopeKey(deviceId, sessionKey) : null;
  const scopeTokenRef = useRef<{ key: string | null; token: number }>({ key: null, token: 0 });
  if (scopeTokenRef.current.key !== activeScopeKey) {
    scopeTokenRef.current = { key: activeScopeKey, token: scopeTokenRef.current.token + 1 };
  }
  const currentScopeToken = scopeTokenRef.current.token;
  const remoteSyncTokenRef = useRef<{
    key: string | null;
    connected: boolean;
    connecting: boolean;
    token: number;
    hydratedToken: number;
  }>({
    key: null,
    connected: false,
    connecting: false,
    token: 0,
    hydratedToken: 0,
  });
  if (
    remoteSyncTokenRef.current.key !== activeScopeKey
    || (connected && !remoteSyncTokenRef.current.connected)
    || (!connected && connecting && !remoteSyncTokenRef.current.connecting)
  ) {
    remoteSyncTokenRef.current = {
      key: activeScopeKey,
      connected,
      connecting,
      token: remoteSyncTokenRef.current.token + 1,
      hydratedToken: remoteSyncTokenRef.current.hydratedToken,
    };
  } else if (
    remoteSyncTokenRef.current.connected !== connected
    || remoteSyncTokenRef.current.connecting !== connecting
  ) {
    remoteSyncTokenRef.current = {
      key: activeScopeKey,
      connected,
      connecting,
      token: remoteSyncTokenRef.current.token,
      hydratedToken: remoteSyncTokenRef.current.hydratedToken,
    };
  }
  const currentRemoteSyncToken = remoteSyncTokenRef.current.token;
  const prevScopeRef = useRef<{ deviceId: string | null | undefined; sessionKey: string | null | undefined }>({ deviceId, sessionKey });
  if (prevScopeRef.current.deviceId !== deviceId || prevScopeRef.current.sessionKey !== sessionKey) {
    const previousDeviceId = prevScopeRef.current.deviceId;
    const previousSessionKey = prevScopeRef.current.sessionKey;
    prevScopeRef.current = { deviceId, sessionKey };
    if (
      options.preserveLocalDraftOnRebind &&
      previousDeviceId &&
      deviceId &&
      previousDeviceId !== deviceId &&
      previousSessionKey === sessionKey &&
      sessionKey
    ) {
      rekeyLocalComposerDraftAttachments(previousDeviceId, deviceId, sessionKey);
    }
  }
  const attachmentReplayTokenRef = useRef(0);
  const isAwaitingReconnectGet = useCallback(
    () => (optionsRef.current.connected || optionsRef.current.connecting)
      && remoteSyncTokenRef.current.hydratedToken !== remoteSyncTokenRef.current.token,
    [],
  );
  const [localHydratedToken, setLocalHydratedToken] = useState(0);
  const [remoteHydratedToken, setRemoteHydratedToken] = useState(0);
  const [connectWaitTimedOutToken, setConnectWaitTimedOutToken] = useState(0);
  const [attachmentReplayTick, setAttachmentReplayTick] = useState(0);

  const revisionRef = useRef(0);
  const lastAppliedClearRevisionRef = useRef(0);
  const lastClearedAtRef = useRef<number | null>(null);
  const syncedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const cachedHostAttachmentsRef = useRef<ComposerDraftAttachment[]>([]);
  const pendingRemovedIdsRef = useRef<Set<string>>(new Set());
  const inFlightAddIdsRef = useRef<Set<string>>(new Set());
  const textTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTextRef = useRef<PendingDraftText | null>(null);
  const deferredRemoteTextRef = useRef<ComposerDraftRecord | null>(null);
  const applyingRemoteRef = useRef(false);
  const scopeEpochRef = useRef(0);
  const clearEpochRef = useRef(0);
  const localClearRevisionRef = useRef(0);
  const locallyClearedRef = useRef(false);
  const composerInstanceRef = useRef<object>({});
  const textFlushRef = useRef<'idle' | 'running' | 'waiting-for-writer'>('idle');
  const resumePendingTextRef = useRef<(targetDeviceId: string, targetSessionKey: string, epoch: number, forceFlush?: boolean) => void>(() => {});

  const noteClearedAt = useCallback((clearedAt?: number) => {
    if (typeof clearedAt === 'number' && Number.isFinite(clearedAt)) {
      lastClearedAtRef.current = clearedAt;
    }
  }, []);

  const noteDraftPresence = useCallback((text: string, attachments: readonly ComposerDraftAttachment[], clearedAt?: number) => {
    if (text.trim() || attachments.length > 0) lastClearedAtRef.current = null;
    else noteClearedAt(clearedAt);
  }, [noteClearedAt]);

  const rememberEmptyHostState = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    revision: number,
    clearedAt?: number,
  ) => {
    if (!readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.localAttachments?.length) return;
    updateLocalComposerDraftAttachments(targetDeviceId, targetSessionKey, current => current, {
      revision,
      clearedAt,
    });
  }, []);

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

  const applyRemoteAttachments = useCallback((incoming: readonly ComposerDraftAttachment[]) => {
    const merged = mergeAttachmentsWithLocal(incoming);
    if (jsonValuesEqual(merged, optionsRef.current.getCurrentAttachments())) return;
    optionsRef.current.onApplyRemoteAttachments(merged);
  }, [mergeAttachmentsWithLocal]);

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

  const getPendingText = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    const current = pendingTextRef.current;
    const latest = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey))?.textEdit;
    return current === latest ? current : null;
  }, []);

  const hasPendingTextWrite = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    const scope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
    const pending = getPendingText(targetDeviceId, targetSessionKey) ?? scope?.textEdit;
    return Boolean(pending && scope?.failedEdit !== pending);
  }, [getPendingText]);

  const scheduleAttachmentReplay = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    if (
      !hasPendingTextWrite(targetDeviceId, targetSessionKey) &&
      readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.localAttachments?.some(item => !item.syncRejected)
    ) {
      setAttachmentReplayTick(tick => tick + 1);
    }
  }, [hasPendingTextWrite]);

  const restorePendingText = useCallback((cached: SyncedComposerDraftCacheEntry) => {
    const scope = getOrCreateLocalDraftScope(localDraftScopeKey(cached.deviceId, cached.sessionKey));
    if (!scope.textEdit || (cached.text !== scope.textEdit.text && cached.updatedAt > scope.textEdit.updatedAt)) {
      scope.textEdit = { text: cached.text, updatedAt: cached.updatedAt, observedRevision: cached.revision };
    }
    pendingTextRef.current = scope.textEdit;
  }, []);

  const observeAttachmentReceipt = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    op: 'addAttachment' | 'removeAttachment',
    receipt: ComposerDraftMutateResult,
  ) => {
    const scope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
    const record = receipt.draft && pendingRemovedIdsRef.current.size ? {
      ...receipt.draft,
      attachments: receipt.draft.attachments.filter((item) => !pendingRemovedIdsRef.current.has(item.id)),
    } : receipt.draft;
    if (scope && record) {
      scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, { record, op });
    }
    const hasPendingText = Boolean(scope?.textEdit || readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.dirtyText);
    if (receipt.revision >= revisionRef.current && (receipt.applied || record || !hasPendingText)) {
      revisionRef.current = receipt.revision;
      if (receipt.draft || !hasPendingText) {
        noteDraftPresence(receipt.draft?.text ?? '', receipt.draft?.attachments ?? [], receipt.clearedAt);
        if (!receipt.draft && receipt.clearedAt !== undefined) {
          rememberEmptyHostState(targetDeviceId, targetSessionKey, receipt.revision, receipt.clearedAt);
        }
      }
    }
    return record;
  }, [noteDraftPresence, rememberEmptyHostState]);

  const settleAttachmentRemoval = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    attachmentId: string,
    receipt: ComposerDraftMutateResult,
  ) => {
    observeAttachmentReceipt(targetDeviceId, targetSessionKey, 'removeAttachment', receipt);
    pendingRemovedIdsRef.current.delete(attachmentId);
    clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
  }, [observeAttachmentReceipt]);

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
      const textEdit = dirtyText ? localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey))?.textEdit : undefined;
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
        text: textEdit?.text ?? text,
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
      if (!dirtyText) forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
    },
    [],
  );

  const getPendingClearFlight = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    const key = localDraftScopeKey(targetDeviceId, targetSessionKey);
    const pending = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear;
    const current = localDraftScopes.get(key);
    if (!pending) {
      if (current) {
        current.pending = undefined;
        releaseIdleDraftScope(key, current);
      }
      return null;
    }
    if (current?.pending?.clear === pending) return current.pending;
    const scope = current ?? getOrCreateLocalDraftScope(key);
    const next: PendingClearFlight = { clear: pending, scope, canConfirmByPush: false };
    scope.pending = next;
    return next;
  }, []);

  const notifyLocalComposerScope = useCallback((notice: LocalComposerScopeNotice) => {
    for (const listener of localComposerScopeListeners) listener(notice);
  }, []);

  const publishTextSettlement = useCallback((
    deviceId: string,
    sessionKey: string,
    scope: LocalDraftScope,
    current: SyncedComposerDraftCacheEntry | undefined,
    record: ComposerDraftRecord,
    textOrigin: DraftTextOrigin | null,
    emptySettlement?: EmptyTextSettlement,
  ) => {
    delete scope.textEdit;
    delete scope.handoffEdit;
    delete scope.latestRemote;
    const revision = Math.max(current?.revision ?? 0, record.revision);
    const settledEmpty = record.revision === revision ? emptySettlement : undefined;
    writeSyncedComposerDraft(deviceId, sessionKey, {
      ...current, deviceId, sessionKey, text: record.text, attachments: record.attachments, revision,
      updatedAt: Math.max(current?.updatedAt ?? 0, record.updatedAt), dirtyText: undefined,
      ...(settledEmpty?.clearedAt !== undefined && current?.localAttachments?.length
        ? { localAttachmentHostState: { revision, clearedAt: settledEmpty.clearedAt } }
        : {}),
    }, { immediate: true });
    releaseIdleDraftScope(localDraftScopeKey(deviceId, sessionKey), scope);
    notifyLocalComposerScope({
      type: 'text-write-finished', owner: authOwnerGeneration.getMobileAuthOwner(), deviceId, sessionKey, revision,
      replay: { record: { ...record, revision }, op: 'setText', textOrigin },
      emptySettlement: settledEmpty,
    });
  }, [notifyLocalComposerScope]);

  const settleUncertainDraftText = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    scope: LocalDraftScope,
    submitted: PendingDraftText,
    baseRevision: number,
  ) => {
    if (scope.textEdit !== submitted) return { forceTextFlush: (scope.failedEditAttempts ?? 0) < 2 };
    scope.failedEdit = submitted;
    scope.failedEditAttempts = Math.min((scope.failedEditAttempts ?? 0) + 1, 2);
    scope.failedEditBaseRevision = baseRevision;
    const observed = scope.latestRemote;
    const current = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
    if (observed && observed.record.revision >= (current?.revision ?? 0) &&
      retireFailedDraftText(scope, observed, optionsRef.current.localDeviceId)) {
      const { record } = observed;
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
        ...current, deviceId: targetDeviceId, sessionKey: targetSessionKey,
        text: record.text, attachments: record.attachments,
        revision: record.revision, updatedAt: record.updatedAt, dirtyText: undefined,
      }, { immediate: true });
      return { revision: record.revision, replay: observed };
    }
    const forceTextFlush = scope.failedEditAttempts < 2;
    if (forceTextFlush) scope.handoffEdit = submitted;
    return { forceTextFlush };
  }, []);

  const settleSharedTextReceipt = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    submitted: PendingDraftText,
    res: ComposerDraftMutateResult | null,
    baseRevision: number,
  ) => {
    const key = localDraftScopeKey(targetDeviceId, targetSessionKey);
    const scope = localDraftScopes.get(key);
    if (!scope || scope.submittedEdit !== submitted) return false;
    delete scope.submittedEdit;
    const current = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
    const latestRemote = scope.latestRemote;
    const observed = latestRemote?.record;
    const clearRevision = scope.clearRevision ?? 0;
    const unsettledClear = hasUnsettledLocalDraftClear(scope);
    const emptyNoop = res && !res.applied && isEmptyDraftTextSettlement(res, submitted.text);
    if (res && scope.textEdit === submitted && ((unsettledClear && !emptyNoop) ||
      isDraftTextReceiptBehindClear(res, baseRevision, clearRevision))) {
      recordProvisionalDraftText(scope, submitted, res);
      scope.handoffEdit = submitted;
      if (!unsettledClear) {
        notifyLocalComposerScope({
          type: 'text-write-finished', owner: authOwnerGeneration.getMobileAuthOwner(),
          deviceId: targetDeviceId, sessionKey: targetSessionKey, revision: Math.max(clearRevision, current?.revision ?? 0),
          forceTextFlush: true,
        });
      }
      return true;
    }
    if (res && scope.handoffEdit === submitted) delete scope.handoffEdit;
    const tombstone = res && isDraftTextTombstone(res, submitted.text);
    if (scope.textEdit !== submitted || !res || tombstone) {
      if (tombstone && res) recordSharedClear(scope, res.revision);
      const supersededClear = tombstone && res && scope.textEdit && scope.textEdit !== submitted
        ? scope.clearRevision : undefined;
      const completedRevision = supersededClear ?? (res ? observeDraftTextWriteProgress(scope, submitted, res) : undefined);
      if (supersededClear !== undefined && current?.dirtyText && current.revision < supersededClear) {
        writeSyncedComposerDraft(targetDeviceId, targetSessionKey, { ...current, revision: supersededClear }, { immediate: true });
      }
      if (tombstone && res && scope.textEdit === submitted) {
        const newerRemote = observed && observed.revision > res.revision
          ? observed
          : current && !current.dirtyText && current.revision > res.revision && current.text.trim().length > 0
            ? {
                sessionKey: targetSessionKey,
                text: current.text,
                attachments: current.attachments,
                revision: current.revision,
                updatedAt: current.updatedAt,
              }
            : undefined;
        delete scope.latestRemote;
        forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
        if (optionsRef.current.deviceId === targetDeviceId && optionsRef.current.sessionKey === targetSessionKey) {
          if (pendingTextRef.current === submitted) pendingTextRef.current = null;
          lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, res.revision);
          if (!newerRemote && res.revision >= revisionRef.current) noteClearedAt(res.clearedAt);
        }
        const settledRevision = Math.max(res.revision, newerRemote?.revision ?? 0);
        if (newerRemote) {
          writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
            ...(current ?? {
              deviceId: targetDeviceId,
              sessionKey: targetSessionKey,
              attachments: [],
              updatedAt: submitted.updatedAt,
            }),
            text: newerRemote.text,
            attachments: newerRemote.attachments,
            revision: settledRevision,
            updatedAt: Math.max(current?.updatedAt ?? 0, newerRemote.updatedAt),
            dirtyText: undefined,
          }, { immediate: true });
        } else {
          writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
          notifyLocalComposerScope({
            type: 'clear-started',
            owner: authOwnerGeneration.getMobileAuthOwner(),
            deviceId: targetDeviceId,
            sessionKey: targetSessionKey,
          });
        }
        notifyLocalComposerScope({
          type: 'clear-settled',
          owner: authOwnerGeneration.getMobileAuthOwner(),
          deviceId: targetDeviceId,
          sessionKey: targetSessionKey,
          settledRevision,
          localClearRevision: res.revision,
          clearedAt: newerRemote ? undefined : res.clearedAt,
          ...(newerRemote ? { replay: {
            record: newerRemote,
            op: 'setText' as const,
            textOrigin: latestRemote?.record === newerRemote ? getDraftTextOrigin(latestRemote) : null,
          } } : {}),
        });
      }
      const wake = !res ? settleUncertainDraftText(targetDeviceId, targetSessionKey, scope, submitted, baseRevision) : undefined;
      releaseIdleDraftScope(key, scope);
      notifyLocalComposerScope({
        type: 'text-write-finished',
        owner: authOwnerGeneration.getMobileAuthOwner(),
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        ...(completedRevision !== undefined ? { revision: completedRevision } : {}),
        ...(wake ?? (tombstone ? {} : { forceTextFlush: true })),
      });
      return true;
    }
    const newerRemote = observed && observed.revision > res.revision
      ? observed
      : undefined;
    const emptySettlement = !newerRemote && isEmptyDraftTextSettlement(res, submitted.text) ? { clearedAt: res.clearedAt } : undefined;
    const settled = newerRemote ?? res.draft ?? {
      sessionKey: targetSessionKey,
      text: emptySettlement ? '' : res.applied ? submitted.text : current?.text ?? submitted.text,
      attachments: emptySettlement ? [] : current?.attachments ?? [], revision: res.revision, updatedAt: submitted.updatedAt,
    };
    publishTextSettlement(targetDeviceId, targetSessionKey, scope, current, settled,
      newerRemote && latestRemote ? getDraftTextOrigin(latestRemote) : null,
      emptySettlement);
    return true;
  }, [noteClearedAt, notifyLocalComposerScope, publishTextSettlement, settleUncertainDraftText]);

  const submitSharedTextOnUnmount = useCallback((targetDeviceId: string, targetSessionKey: string) => {
    const scopeKey = localDraftScopeKey(targetDeviceId, targetSessionKey);
    const scope = localDraftScopes.get(scopeKey);
    const pending = getPendingText(targetDeviceId, targetSessionKey);
    if (!scope || !pending) return;
    if (hasUnsettledLocalDraftClear(scope)) {
      scope.handoffEdit = pending;
      return;
    }
    if (!optionsRef.current.connected || optionsRef.current.paused) return;
    if (scope.submittedEdit || scope.submittedText !== undefined) {
      scope.handoffEdit = pending;
      return;
    }
    scope.submittedEdit = pending;
    scope.submittedText = pending.text;
    const baseRevision = getDraftTextBaseRevision(scope, revisionRef.current, pending, optionsRef.current.localDeviceId);
    void invokeMutate(targetDeviceId, {
      op: 'setText',
      sessionKey: targetSessionKey,
      text: pending.text,
      baseRevision: baseRevision || undefined,
      updatedAt: pending.updatedAt,
    }).then((res) => {
      if (scope.submittedText === pending.text) delete scope.submittedText;
      settleSharedTextReceipt(targetDeviceId, targetSessionKey, pending, res, baseRevision);
    }).catch(() => {
      if (scope.submittedText === pending.text) delete scope.submittedText;
      settleSharedTextReceipt(targetDeviceId, targetSessionKey, pending, null, baseRevision);
    });
  }, [getPendingText, invokeMutate, settleSharedTextReceipt]);


  const canConfirmDraftText = useCallback((targetDeviceId: string, targetSessionKey: string, text: string, revision = Infinity) => {
    const scope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
    return !scope || (!scope.outstanding && revision >= (scope.latestRemote?.record.revision ?? 0) &&
      (scope.submittedText === undefined || scope.submittedText === text));
  }, []);

  const applyRecord = useCallback(
    (
      targetDeviceId: string,
      targetSessionKey: string,
      record: ComposerDraftRecord,
      op: ComposerDraftApplyOp,
      applyOptions?: Pick<BufferedDraftRecord, 'textOrigin' | 'unattributedTextRevision'> & {
        persist?: boolean; acknowledgedEdit?: PendingDraftText; emptySettlement?: EmptyTextSettlement;
      },
    ) => {
      const sharedEntry = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
      if (record.sessionKey !== targetSessionKey || record.revision < revisionRef.current
        || record.revision < localClearRevisionRef.current
        || (record.revision === localClearRevisionRef.current && !applyOptions?.emptySettlement)) return;
      const incoming = { record, op, textOrigin: applyOptions?.textOrigin, unattributedTextRevision: applyOptions?.unattributedTextRevision };
      scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, incoming);
      const pending = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (pending) {
        pending.latestBuffered = mergeBufferedDraftRecord(pending.latestBuffered, incoming);
        return;
      }
      revisionRef.current = Math.max(revisionRef.current, record.revision);
      const failedEdit = scope.failedEdit;
      const retiredFailedEdit = scope.latestRemote.record.revision === record.revision &&
        retireFailedDraftText(scope, scope.latestRemote, optionsRef.current.localDeviceId);
      if (retiredFailedEdit && pendingTextRef.current === failedEdit) pendingTextRef.current = null;
      const localPending = getPendingText(targetDeviceId, targetSessionKey);
      const sharedEdit = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey))?.textEdit;
      const acknowledgedSharedEdit = sharedEdit !== undefined && sharedEdit === applyOptions?.acknowledgedEdit;
      const persist = applyOptions?.persist !== false && (retiredFailedEdit || !sharedEntry?.dirtyText || localPending !== null ||
        acknowledgedSharedEdit);
      noteDraftPresence(record.text, record.attachments, applyOptions?.emptySettlement?.clearedAt);

      const currentText = optionsRef.current.getCurrentText();
      applyingRemoteRef.current = true;
      try {
        if (op === 'addAttachment' || op === 'removeAttachment') {
          const hasUnsyncedLocalText = localPending !== null;
          const externalPendingText = !hasUnsyncedLocalText && !retiredFailedEdit && !acknowledgedSharedEdit
            ? (sharedEdit?.text ?? (sharedEntry?.dirtyText ? sharedEntry.text : undefined))
            : undefined;
          const effectivePendingText = localPending?.text ?? externalPendingText;
          if (hasUnsyncedLocalText) deferredRemoteTextRef.current = record;
          applyRemoteAttachments(record.attachments);
          const expectedText = effectivePendingText ?? record.text;
          const composerAligned = effectivePendingText !== undefined
            ? currentText === effectivePendingText
            : (!expectedText.trim() || currentText === expectedText);
          if (isAwaitingReconnectGet()) {
            forgetObservedSyncedComposerDraft(targetDeviceId, targetSessionKey);
          } else {
            updateObservedComposerDraft(
              targetDeviceId,
              targetSessionKey,
              revisionRef.current,
              composerAligned,
              expectedText,
            );
          }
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

        if (localPending?.text === record.text && canConfirmDraftText(targetDeviceId, targetSessionKey, record.text, record.revision)) {
          pendingTextRef.current = null;
        }
        const remainingPending = getPendingText(targetDeviceId, targetSessionKey);
        const confirmedLocalPending = localPending !== null && remainingPending === null;
        const externalPendingText = remainingPending === null && !confirmedLocalPending && !retiredFailedEdit && !acknowledgedSharedEdit
          ? (sharedEdit?.text ?? (sharedEntry?.dirtyText ? sharedEntry.text : undefined))
          : undefined;
        const effectivePendingText = remainingPending?.text ?? externalPendingText;
        deferredRemoteTextRef.current = remainingPending ? record : null;
        applyRemoteAttachments(record.attachments);

        const shouldApplyRemoteText = !remainingPending && currentText !== record.text &&
          !(currentText.trim() === '' && record.text === '');
        if (shouldApplyRemoteText) {
          optionsRef.current.onApplyRemoteText(record.text);
        }
        const composerTextAfterApply = shouldApplyRemoteText ? record.text : currentText;
        const composerAligned = effectivePendingText === undefined || composerTextAfterApply === effectivePendingText;
        if (isAwaitingReconnectGet()) {
          forgetObservedSyncedComposerDraft(targetDeviceId, targetSessionKey);
        } else {
          updateObservedComposerDraft(
            targetDeviceId,
            targetSessionKey,
            revisionRef.current,
            composerAligned,
            effectivePendingText ?? record.text,
          );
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
        if (confirmedLocalPending) {
          scheduleAttachmentReplay(targetDeviceId, targetSessionKey);
        }
      } finally {
        applyingRemoteRef.current = false;
      }
    },
    [canConfirmDraftText, getPendingClearFlight, getPendingText, applyRemoteAttachments, isAwaitingReconnectGet, noteDraftPresence, persistLocalSnapshot, scheduleAttachmentReplay],
  );

  const observeLocalClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    revision: number,
    epoch: number,
    broadcast = true,
    clearedAt?: number,
  ) => {
    recordSharedClear(localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey)), revision);
    if (revision >= revisionRef.current && revision >= localClearRevisionRef.current) noteClearedAt(clearedAt);
    if (revision <= localClearRevisionRef.current) return;
    const advancesRevision = revision >= revisionRef.current;
    revisionRef.current = Math.max(revisionRef.current, revision);
    localClearRevisionRef.current = revision;
    if (broadcast) {
      notifyLocalComposerScope({
        type: 'local-clear-progress',
        owner: authOwnerGeneration.getMobileAuthOwner(),
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        initiator: composerInstanceRef.current,
        revision,
        clearedAt,
      });
    }
    if (advancesRevision) resumePendingTextRef.current(targetDeviceId, targetSessionKey, epoch);
  }, [noteClearedAt, notifyLocalComposerScope]);

  const settlePendingClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    pending: PendingClearFlight,
    outcome: {
      revision: number;
      confirmed?: boolean;
      clearedAt?: number;
      currentDraft?: ComposerDraftRecord | null;
      presentHere: boolean;
    },
  ) => {
    const cached = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
    if (cached?.pendingClear !== pending.clear) return;
    const { revision, confirmed, currentDraft, presentHere } = outcome;
    const effectiveClearRevision = Math.max(revision, pending.latestClear?.revision ?? 0);
    const settledBarrier = revision === Number.MAX_SAFE_INTEGER ? 0 : effectiveClearRevision;
    const confirmedClearRevision = confirmed || effectiveClearRevision > revision ? effectiveClearRevision : 0;
    let replay: BufferedDraftRecord | undefined;
    if (pending.latestBuffered && pending.latestBuffered.record.revision > effectiveClearRevision) {
      replay = pending.latestBuffered;
    } else if (currentDraft && currentDraft.revision >= effectiveClearRevision) {
      replay = { record: currentDraft, op: 'hydrate' };
    }
    const bufferedClearedAt = pending.latestClear?.revision === confirmedClearRevision ? pending.latestClear.clearedAt : undefined;
    const clearedAt = confirmedClearRevision && !replay && (!presentHere || confirmedClearRevision >= revisionRef.current)
      ? (revision === confirmedClearRevision && confirmed ? outcome.clearedAt : undefined) ?? bufferedClearedAt : undefined;
    const { scope } = pending;
    recordSharedClear(scope, confirmedClearRevision);
    const handoff = scope.handoffEdit;
    const supersededHandoff = Boolean(handoff && scope.textEdit === handoff && replay &&
      getPeerDraftTextRevision(replay, optionsRef.current.localDeviceId) > Math.max(confirmedClearRevision, handoff.observedRevision));
    if (supersededHandoff) {
      delete scope.handoffEdit;
      forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
    } else if (replay && scope.textEdit &&
      getUnattributedTextRevision(replay) <= Math.max(confirmedClearRevision, scope.textEdit.observedRevision)) {
      scope.textEdit.observedRevision = Math.max(scope.textEdit.observedRevision, replay.record.revision);
    }
    if (presentHere && !supersededHandoff) {
      clearPendingRemoteDraftClear(targetDeviceId, targetSessionKey, confirmedClearRevision, clearedAt);
    } else {
      const record = replay?.record;
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
        ...cached,
        pendingClear: undefined,
        localAttachmentHostState: confirmedClearRevision && !replay
          ? { revision: confirmedClearRevision, clearedAt } : undefined,
        dirtyText: supersededHandoff ? undefined : cached.dirtyText,
        text: cached.dirtyText && !supersededHandoff ? cached.text : (record?.text ?? cached.text),
        attachments: record?.attachments ?? cached.attachments,
        revision: Math.max(cached.revision, settledBarrier, record?.revision ?? 0),
        updatedAt: Math.max(cached.updatedAt, record?.updatedAt ?? 0),
      }, { immediate: true });
    }
    getPendingClearFlight(targetDeviceId, targetSessionKey);
    if (presentHere) {
      locallyClearedRef.current = true;
      revisionRef.current = Math.max(revisionRef.current, settledBarrier);
      localClearRevisionRef.current = Math.max(localClearRevisionRef.current, confirmedClearRevision);
      noteClearedAt(clearedAt);
      if (replay) applyRecord(targetDeviceId, targetSessionKey, replay.record, replay.op, { ...replay, persist: !supersededHandoff });
    }
    notifyLocalComposerScope({
      type: 'clear-settled',
      owner: authOwnerGeneration.getMobileAuthOwner(),
      deviceId: targetDeviceId,
      sessionKey: targetSessionKey,
      ...(presentHere ? { initiator: composerInstanceRef.current } : {}),
      settledRevision: presentHere ? revisionRef.current : Math.max(settledBarrier, replay?.record.revision ?? 0),
      localClearRevision: presentHere ? localClearRevisionRef.current : confirmedClearRevision,
      clearedAt,
      ...(replay ? { replay } : {}),
    });
    if (presentHere && scope.handoffEdit) {
      resumePendingTextRef.current(targetDeviceId, targetSessionKey, scopeEpochRef.current);
    }
  }, [applyRecord, getPendingClearFlight, noteClearedAt, notifyLocalComposerScope]);

  const settleObservedClear = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    pending: PendingClearFlight,
    presentHere: boolean,
  ) => {
    const revision = pending.latestConfirmingClearRevision;
    if (
      !pending.canConfirmByPush ||
      pending.clear.requiresAck ||
      revision === undefined ||
      revision <= Math.max(pending.clear.baseRevision ?? 0, presentHere ? localClearRevisionRef.current : 0) ||
      readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear !== pending.clear
    ) {
      return false;
    }
    settlePendingClear(targetDeviceId, targetSessionKey, pending, { revision, confirmed: true, presentHere });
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
        settlePendingClear(targetDeviceId, targetSessionKey, pending, { revision: Number.MAX_SAFE_INTEGER, presentHere: true });
        return Promise.resolve({ ok: true });
      }
      const { clear, scope } = pending;
      const finishSuperseded = (current: PendingClearFlight | null, revision?: number, conflict?: ComposerDraftRecord, clearedAt?: number) => {
        if (revision !== undefined) recordSharedClear(scope, revision);
        if (conflict) scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, { record: conflict, op: 'hydrate' });
        const replay = scope.latestRemote;
        if (current) {
          if (revision !== undefined) bufferClear(current, revision, clearedAt);
          if (replay) current.latestBuffered = mergeBufferedDraftRecord(current.latestBuffered, replay);
        } else if (revision !== undefined || !scope.outstanding) {
          const cached = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
          const resolvedRevision = scope.textEdit?.resolvedRevision;
          if (replay && !scope.outstanding && cached?.dirtyText && resolvedRevision !== undefined &&
            resolvedRevision > (scope.clearRevision ?? 0) &&
            (revision !== undefined || conflict || replay.record.revision > resolvedRevision) &&
            replay.record.revision >= Math.max(cached.revision, resolvedRevision)) {
            publishTextSettlement(targetDeviceId, targetSessionKey, scope, cached, replay.record, getDraftTextOrigin(replay));
            return { ok: true };
          }
          if (revision !== undefined) {
            if (cached?.dirtyText && cached.revision < revision) {
              writeSyncedComposerDraft(targetDeviceId, targetSessionKey, { ...cached, revision }, { immediate: true });
            }
          }
          const presentHere = scopeCurrent();
          const currentClearedAt = revision === scope.clearRevision && (replay?.record.revision ?? 0) <= (revision ?? 0)
            ? clearedAt : undefined;
          if (presentHere && revision !== undefined) {
            observeLocalClear(targetDeviceId, targetSessionKey, revision, epoch, false, currentClearedAt);
          }
          if (presentHere && !scope.outstanding) resumePendingTextRef.current(targetDeviceId, targetSessionKey, epoch);
          notifyLocalComposerScope({
            type: 'local-clear-progress', owner, deviceId: targetDeviceId, sessionKey: targetSessionKey,
            ...(presentHere ? { initiator: composerInstanceRef.current } : {}),
            ...(revision !== undefined ? { revision } : {}),
            clearedAt: currentClearedAt,
          });
        }
        return { ok: current === null };
      };
      if (!pending.request && pending.failedAttempt) pending.canConfirmByPush = false;
      pending.request ??= (async (): Promise<PendingClearResult> => {
        scope.outstanding += 1;
        try {
          let res: ComposerDraftMutateResult | null;
          try {
            res = await invokeMutate(targetDeviceId, {
              op: 'clear',
              sessionKey: targetSessionKey,
              reason: clear.reason,
              ...(clear.baseRevision !== undefined ? { baseRevision: clear.baseRevision } : {}),
              updatedAt: clear.clearedAt,
            });
          } finally {
            scope.outstanding -= 1;
          }
          if (!authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return { ok: false };
          const presentHere = scopeCurrent();
          const currentPending = getPendingClearFlight(targetDeviceId, targetSessionKey);
          const confirmed = Boolean(res && (res.applied || (res.draft === null && res.clearedAt !== undefined)));
          if (currentPending !== pending) {
            return finishSuperseded(currentPending, confirmed ? res?.revision : undefined,
              !confirmed ? res?.draft ?? undefined : undefined, res?.clearedAt);
          }
          if (!res) {
            if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
              settlePendingClear(targetDeviceId, targetSessionKey, pending, { revision: Number.MAX_SAFE_INTEGER, presentHere });
            } else {
              pending.failedAttempt = true;
              settleObservedClear(targetDeviceId, targetSessionKey, pending, presentHere);
            }
            return { ok: !readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear };
          }
          settlePendingClear(targetDeviceId, targetSessionKey, pending, {
            revision: res.revision, confirmed, clearedAt: res.clearedAt, currentDraft: res.applied ? null : res.draft, presentHere,
          });
          return { ok: true, res };
        } catch {
          if (!authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return { ok: false };
          const currentPending = getPendingClearFlight(targetDeviceId, targetSessionKey);
          if (currentPending !== pending) return finishSuperseded(currentPending);
          pending.failedAttempt = true;
          settleObservedClear(targetDeviceId, targetSessionKey, pending, scopeCurrent());
          return { ok: !readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.pendingClear };
        } finally {
          pending.request = undefined;
        }
      })();
      return pending.request;
    },
    [getPendingClearFlight, invokeMutate, notifyLocalComposerScope, observeLocalClear, publishTextSettlement, settleObservedClear, settlePendingClear],
  );

  const adoptSharedText = useCallback((scope: LocalDraftScope | undefined): boolean => {
    const edit = scope?.handoffEdit;
    if (!scope || !edit || scope.textEdit !== edit) return true;
    if (scope.submittedEdit || hasUnsettledLocalDraftClear(scope)) return false;
    pendingTextRef.current = edit;
    delete scope.handoffEdit;
    if (optionsRef.current.getCurrentText() !== edit.text) {
      applyingRemoteRef.current = true;
      try {
        optionsRef.current.onApplyRemoteText(edit.text);
      } finally {
        applyingRemoteRef.current = false;
      }
    }
    return true;
  }, []);

  const flushTextNow = useCallback(
    async (targetDeviceId: string, targetSessionKey: string, epoch: number) => {
      const scopeKey = localDraftScopeKey(targetDeviceId, targetSessionKey);
      if (textFlushRef.current === 'running' || !adoptSharedText(localDraftScopes.get(scopeKey)) ||
        !getPendingText(targetDeviceId, targetSessionKey)) return;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const clearEpochAtStart = clearEpochRef.current;
      let writeScope: LocalDraftScope | undefined;
      let completedRevision: number | undefined;
      let submittedPending: typeof pendingTextRef.current | null = null;
      let baseRevision = 0;
      let retryAfterLocalClear = false;
      let writeOutcomeUncertain = false;
      textFlushRef.current = 'running';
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
        const pending = getPendingText(targetDeviceId, targetSessionKey);
        if (!pending) return;
        const currentScope = localDraftScopes.get(scopeKey);
        if (currentScope?.failedEdit === pending && (currentScope.failedEditAttempts ?? 0) >= 2) return;
        if (localDraftScopes.get(scopeKey)?.submittedText !== undefined) {
          textFlushRef.current = 'waiting-for-writer';
          return;
        }
        submittedPending = pending;
        const { text, updatedAt } = submittedPending;
        writeScope = getOrCreateLocalDraftScope(scopeKey);
        writeScope.submittedText = text;
        writeScope.submittedEdit = submittedPending;
        baseRevision = getDraftTextBaseRevision(writeScope, revisionRef.current, pending, optionsRef.current.localDeviceId);
        const remoteSyncTokenAtStart = remoteSyncTokenRef.current.token;
        const res = await invokeMutate(targetDeviceId, {
          op: 'setText',
          sessionKey: targetSessionKey,
          text,
          baseRevision: baseRevision || undefined,
          updatedAt,
        });
        delete writeScope.submittedText;
        if (res && writeScope.textEdit === submittedPending) {
          delete writeScope.failedEdit;
          writeScope.failedEditAttempts = 0;
          delete writeScope.handoffEdit;
        }
        if (!res) writeOutcomeUncertain = !unsupportedDraftSyncDevices.has(targetDeviceId);
        const supersededTombstone = res && writeScope.textEdit !== submittedPending && isDraftTextTombstone(res, text);
        if (res && authOwnerGeneration.isMobileAuthOwnerCurrent(owner) && (scopeEpochRef.current !== epoch || supersededTombstone)
          && settleSharedTextReceipt(targetDeviceId, targetSessionKey, submittedPending, res, baseRevision)) {
          writeScope = undefined;
          return;
        }
        if (res && authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) {
          completedRevision = observeDraftTextWriteProgress(writeScope, submittedPending, res);
        }
        if (
          !res ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtStart
        ) {
          return;
        }
        if (isDraftTextReceiptBehindClear(res, baseRevision, getDraftTextBaseRevision(writeScope, localClearRevisionRef.current))) {
          retryAfterLocalClear = true;
          return;
        }
        if (res.draft && completedRevision === undefined) return;
        const localPending = getPendingText(targetDeviceId, targetSessionKey);
        if (res.revision < revisionRef.current && localPending !== submittedPending) return;
        if (localPending === submittedPending && isEmptyDraftTextSettlement(res, text)) {
          lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, res.revision);
          if (settleSharedTextReceipt(targetDeviceId, targetSessionKey, submittedPending, res, baseRevision)) {
            writeScope = undefined;
            return;
          }
        }
        const rejected = !res.applied && res.draft === null;
        if (rejected && localPending === submittedPending) {
          const pendingClear = getPendingClearFlight(targetDeviceId, targetSessionKey);
          const outstandingLocalClear = (localDraftScopes.get(scopeKey)?.outstanding ?? 0) > 0;
          if (pendingClear || outstandingLocalClear ||
            res.revision <= Math.max(baseRevision, localClearRevisionRef.current)) {
            return;
          }
          if (isDraftTextTombstone(res, text) &&
            settleSharedTextReceipt(targetDeviceId, targetSessionKey, submittedPending, res, baseRevision)) {
            writeScope = undefined;
            return;
          }
          pendingTextRef.current = null;
          forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
          revisionRef.current = Math.max(revisionRef.current, res.revision);
          const cachedBeforeReplay = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
          if (cachedBeforeReplay?.dirtyText) {
            writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
              ...cachedBeforeReplay,
              dirtyText: undefined,
            }, { immediate: true });
          }
          const deferredRecord = deferredRemoteTextRef.current;
          if (deferredRecord && deferredRecord.revision > res.revision) {
            applyRecord(targetDeviceId, targetSessionKey, deferredRecord, 'setText', {
              persist: true,
              acknowledgedEdit: submittedPending,
            });
            return;
          }
          if (res.clearedAt !== undefined || res.revision > baseRevision) {
            lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, res.revision);
            noteClearedAt(res.clearedAt);
            writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
            clearPresentation();
          }
          return;
        }
        const staleRemoteSync = remoteSyncTokenRef.current.token !== remoteSyncTokenAtStart;
        revisionRef.current = Math.max(revisionRef.current, res.revision);
        const currentPending = getPendingText(targetDeviceId, targetSessionKey);
        const sharedEntry = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
        const acknowledgedSubmitted = writeScope.textEdit === submittedPending;
        const externalPendingText = currentPending === null && !acknowledgedSubmitted
          ? (writeScope.textEdit?.text ?? (sharedEntry?.dirtyText ? sharedEntry.text : undefined))
          : undefined;
        const expectedSettledText = currentPending?.text ?? externalPendingText ?? (res.draft?.text ?? text);
        if (staleRemoteSync) {
          if (isAwaitingReconnectGet()) {
            forgetObservedSyncedComposerDraft(targetDeviceId, targetSessionKey);
          }
        } else {
          updateObservedComposerDraft(
            targetDeviceId,
            targetSessionKey,
            revisionRef.current,
            optionsRef.current.getCurrentText() === expectedSettledText,
            expectedSettledText,
          );
        }
        const confirmed = res.applied || (!res.draft && text.trim().length === 0);
        const canSettle = canConfirmDraftText(targetDeviceId, targetSessionKey, text);
        const persist = !sharedEntry?.dirtyText || localPending !== null;
        if ((confirmed || res.draft) && localPending === submittedPending) {
          if (canSettle) pendingTextRef.current = null;
          else recordProvisionalDraftText(writeScope, submittedPending, res);
        }
        const deferred = deferredRemoteTextRef.current;
        if (!getPendingText(targetDeviceId, targetSessionKey) && deferred && deferred.revision > res.revision) {
          applyRecord(targetDeviceId, targetSessionKey, {
            ...deferred,
            revision: revisionRef.current,
            attachments: cachedHostAttachmentsRef.current,
          }, 'setText', { persist, acknowledgedEdit: submittedPending });
          return;
        }
        if (confirmed) {
          const remainingPending = getPendingText(targetDeviceId, targetSessionKey);
          const attachments = res.draft?.attachments ?? cachedHostAttachmentsRef.current;
          if (res.revision === revisionRef.current) {
            noteDraftPresence(res.draft?.text ?? text, res.draft?.attachments ?? [], res.clearedAt);
          }
          const confirmedAt = res.draft?.updatedAt ?? updatedAt;
          if (remainingPending?.text === text && !canSettle) {
            if (!deferred || deferred.revision <= res.revision) {
              deferredRemoteTextRef.current = { sessionKey: targetSessionKey, revision: res.revision, updatedAt: confirmedAt, text, attachments };
            }
          } else {
            deferredRemoteTextRef.current = null;
          }
          if (persist) persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            remainingPending ? remainingPending.text : text,
            attachments,
            revisionRef.current,
            remainingPending ? remainingPending.updatedAt : confirmedAt,
            { dirtyText: remainingPending !== null },
          );
          if (!remainingPending && !res.draft && !text.trim() && attachments.length === 0 &&
            res.revision === revisionRef.current && res.clearedAt !== undefined) {
            rememberEmptyHostState(targetDeviceId, targetSessionKey, res.revision, res.clearedAt);
          }
        } else if (res.draft) {
          applyRecord(targetDeviceId, targetSessionKey, res.draft, 'setText', { persist, acknowledgedEdit: submittedPending });
        }
      } catch {
        writeOutcomeUncertain = !unsupportedDraftSyncDevices.has(targetDeviceId);
      } finally {
        if (writeScope) {
          if (writeScope.submittedEdit === submittedPending) delete writeScope.submittedEdit;
          delete writeScope.submittedText;
          const ownerCurrent = authOwnerGeneration.isMobileAuthOwnerCurrent(owner);
          const wake = ownerCurrent && writeOutcomeUncertain && submittedPending
            ? settleUncertainDraftText(targetDeviceId, targetSessionKey, writeScope, submittedPending, baseRevision)
            : undefined;
          releaseIdleDraftScope(scopeKey, writeScope);
          if (ownerCurrent) {
            notifyLocalComposerScope({
              type: 'text-write-finished', owner, deviceId: targetDeviceId, sessionKey: targetSessionKey,
              ...(scopeEpochRef.current === epoch && !wake?.replay ? { initiator: composerInstanceRef.current } : {}),
              ...(completedRevision !== undefined ? { revision: completedRevision } : {}),
              ...wake,
            });
          }
        }
        if (scopeEpochRef.current === epoch) {
          if (textFlushRef.current === 'running') textFlushRef.current = 'idle';
          const nextPending = getPendingText(targetDeviceId, targetSessionKey) ??
            localDraftScopes.get(scopeKey)?.textEdit ?? null;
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
          } else {
            scheduleAttachmentReplay(targetDeviceId, targetSessionKey);
          }
        }
      }
    },
    [adoptSharedText, applyRecord, canConfirmDraftText, flushPendingClearOnHost, getPendingClearFlight, getPendingText, invokeMutate, isAwaitingReconnectGet, noteClearedAt, noteDraftPresence, notifyLocalComposerScope, persistLocalSnapshot, rememberEmptyHostState, scheduleAttachmentReplay, settleSharedTextReceipt, settleUncertainDraftText],
  );

  resumePendingTextRef.current = (targetDeviceId, targetSessionKey, epoch, forceFlush = false) => {
    const scope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
    if (!optionsRef.current.connected || optionsRef.current.paused || scopeEpochRef.current !== epoch ||
      optionsRef.current.deviceId !== targetDeviceId || optionsRef.current.sessionKey !== targetSessionKey) return;
    if (!adoptSharedText(scope)) return;
    const nextPending = getPendingText(targetDeviceId, targetSessionKey);
    if (nextPending && !textTimerRef.current) {
      const observed = deferredRemoteTextRef.current;
      if (!forceFlush && observed?.text === nextPending.text && observed.revision >= revisionRef.current &&
        observed.revision > localClearRevisionRef.current &&
        canConfirmDraftText(targetDeviceId, targetSessionKey, observed.text, observed.revision)) {
        applyRecord(targetDeviceId, targetSessionKey, observed, 'setText');
        scheduleAttachmentReplay(targetDeviceId, targetSessionKey);
        return;
      }
      if (forceFlush) deferredRemoteTextRef.current = null;
      void flushTextNow(targetDeviceId, targetSessionKey, epoch);
    }
  };

  const clearPresentation = useCallback((source: 'cached' | 'live' = 'live') => {
    clearEpochRef.current += 1;
    if (textFlushRef.current === 'waiting-for-writer') textFlushRef.current = 'idle';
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
      optionsRef.current.onRemoteCleared(source);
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
    (targetDeviceId: string, targetSessionKey: string, revision: number, sourceDeviceId?: string, clearedAt?: number) => {
      if (revision < revisionRef.current || revision <= lastAppliedClearRevisionRef.current) return;
      const isLocalEcho = isLocalDraftEcho(optionsRef.current.localDeviceId, sourceDeviceId);
      const pending = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (pending) {
        locallyClearedRef.current = true;
        bufferClear(pending, revision, clearedAt);
        if (isLocalEcho) {
          pending.latestConfirmingClearRevision = Math.max(pending.latestConfirmingClearRevision ?? 0, revision);
        }
        if (!pending.request && pending.failedAttempt && settleObservedClear(targetDeviceId, targetSessionKey, pending, true)) {
          resumePendingTextRef.current(targetDeviceId, targetSessionKey, scopeEpochRef.current);
        }
        return;
      }
      if (isLocalEcho) {
        recordSharedClear(localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey)), revision);
        if (!locallyClearedRef.current) {
          if (revision <= localClearRevisionRef.current) return;
          if (getPendingText(targetDeviceId, targetSessionKey) !== null && revision <= revisionRef.current) {
            locallyClearedRef.current = true;
            observeLocalClear(targetDeviceId, targetSessionKey, revision, scopeEpochRef.current, true, clearedAt);
            return;
          }
          revisionRef.current = revision;
          localClearRevisionRef.current = revision;
          lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, revision);
          locallyClearedRef.current = true;
          noteClearedAt(clearedAt);
          clearPresentation();
          return;
        }
        observeLocalClear(targetDeviceId, targetSessionKey, revision, scopeEpochRef.current, true, clearedAt);
        return;
      }
      if (revision <= localClearRevisionRef.current) return;
      revisionRef.current = revision;
      lastAppliedClearRevisionRef.current = Math.max(lastAppliedClearRevisionRef.current, revision);
      noteClearedAt(clearedAt);
      forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
      clearPresentation();
      if (isAwaitingReconnectGet()) {
        forgetObservedSyncedComposerDraft(targetDeviceId, targetSessionKey);
      } else {
        updateObservedComposerDraft(targetDeviceId, targetSessionKey, revision, true, '');
      }
    },
    [clearPresentation, getPendingClearFlight, getPendingText, isAwaitingReconnectGet, noteClearedAt, observeLocalClear, settleObservedClear],
  );

  useEffect(() => {
    scopeEpochRef.current += 1;
    clearEpochRef.current += 1;
    localClearRevisionRef.current = 0;
    locallyClearedRef.current = false;
    textFlushRef.current = 'idle';
    const epoch = scopeEpochRef.current;
    revisionRef.current = 0;
    lastAppliedClearRevisionRef.current = 0;
    lastClearedAtRef.current = null;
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
    const releaseObserver = retainSyncedComposerDraftObserver(deviceId, sessionKey);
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
        clearPresentation();
        return;
      }
      if (notice.type === 'local-clear-progress') {
        if (locallyClearedRef.current && notice.revision !== undefined) {
          observeLocalClear(deviceId, sessionKey, notice.revision, epoch, false, notice.clearedAt);
        }
        if (!localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey))?.outstanding) {
          resumePendingTextRef.current(deviceId, sessionKey, epoch);
        }
        return;
      }
      if (notice.type === 'text-write-finished') {
        const scope = localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey));
        const previousRevision = revisionRef.current;
        if (notice.revision !== undefined) {
          localClearRevisionRef.current = Math.max(localClearRevisionRef.current, scope?.clearRevision ?? 0);
          revisionRef.current = Math.max(revisionRef.current, notice.revision, localClearRevisionRef.current);
        }
        const waitingForWriter = textFlushRef.current === 'waiting-for-writer';
        if (waitingForWriter) textFlushRef.current = 'idle';
        if (!scope?.textEdit && notice.revision !== undefined && !notice.forceTextFlush) {
          if (notice.replay) {
            applyRecord(deviceId, sessionKey, notice.replay.record, notice.replay.op, {
              persist: false, textOrigin: notice.replay.textOrigin, emptySettlement: notice.emptySettlement,
            });
            scheduleAttachmentReplay(deviceId, sessionKey);
            return;
          }
          const settled = readSyncedComposerDraftSync(deviceId, sessionKey);
          if (settled && !settled.dirtyText && !settled.pendingClear &&
            (settled.revision > previousRevision || deferredRemoteTextRef.current)) {
            applyRecord(deviceId, sessionKey, settled, 'setText', { persist: false, textOrigin: null });
          }
          scheduleAttachmentReplay(deviceId, sessionKey);
          return;
        }
        if ((waitingForWriter || notice.forceTextFlush || scope?.handoffEdit) && textFlushRef.current !== 'running') {
          resumePendingTextRef.current(deviceId, sessionKey, epoch, notice.forceTextFlush === true);
        } else {
          scheduleAttachmentReplay(deviceId, sessionKey);
        }
        return;
      }
      locallyClearedRef.current = true;
      if (notice.settledRevision >= revisionRef.current) noteClearedAt(notice.clearedAt);
      revisionRef.current = Math.max(revisionRef.current, notice.settledRevision);
      localClearRevisionRef.current = Math.max(localClearRevisionRef.current, notice.localClearRevision);
      if (notice.replay) {
        applyRecord(deviceId, sessionKey, notice.replay.record, notice.replay.op, {
          ...notice.replay, persist: getPendingText(deviceId, sessionKey) !== null,
        });
      }
      resumePendingTextRef.current(deviceId, sessionKey, epoch);
    };
    localComposerScopeListeners.add(onLocalComposerScopeNotice);

    const preserveDraft = optionsRef.current.preserveLocalDraftOnRebind;
    const hydrateLocal = async () => {
      try {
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
        if (preserveDraft) return;
        if (cached.localAttachmentHostState) {
          lastAppliedClearRevisionRef.current = Math.max(
            lastAppliedClearRevisionRef.current, cached.localAttachmentHostState.revision,
          );
          noteClearedAt(cached.localAttachmentHostState.clearedAt);
        }
        pendingRemovedIdsRef.current = new Set(cached.pendingRemovedAttachmentIds ?? []);
        const hasNewDraftContent =
          Boolean(cached.dirtyText) ||
          cached.text.trim().length > 0 ||
          cached.attachments.length > 0;
        if (cached.pendingClear) {
          locallyClearedRef.current = true;
        }
        if (cached.pendingClear && !hasNewDraftContent &&
          (optionsRef.current.getCurrentText() || optionsRef.current.getCurrentAttachments().length)) {
          clearPresentation('cached');
        }
        const currentText = optionsRef.current.getCurrentText();
        const pendingScopeEdit = localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey))?.textEdit;
        let cachedTextRestored = (!cached.text.trim() || currentText === cached.text)
          && (!pendingScopeEdit || currentText === pendingScopeEdit.text);
        applyingRemoteRef.current = true;
        try {
          if (!currentText.trim() && cached.text.trim().length > 0) {
            optionsRef.current.onApplyRemoteText(cached.text);
            cachedTextRestored = !pendingScopeEdit || cached.text === pendingScopeEdit.text;
          }
          if (cached.attachments.length > 0) {
            applyRemoteAttachments(cached.attachments);
          }
          if (cached.localAttachments?.length) {
            const current = optionsRef.current.getCurrentAttachments();
            const currentIds = new Set(current.map(attachment => attachment.id));
            const restored = cached.localAttachments.map(item => item.attachment).filter(attachment => !currentIds.has(attachment.id));
            if (restored.length) optionsRef.current.onApplyRemoteAttachments([...current, ...restored]);
          }
        } finally {
          applyingRemoteRef.current = false;
        }
        const awaitingRemoteHydration = Boolean(
          (optionsRef.current.connected || optionsRef.current.connecting)
          && !cached.dirtyText
          && !cached.pendingClear,
        );
        if (awaitingRemoteHydration) {
          forgetObservedSyncedComposerDraft(deviceId, sessionKey);
        } else {
          updateObservedComposerDraft(
            deviceId,
            sessionKey,
            revisionRef.current,
            cachedTextRestored,
            pendingScopeEdit?.text ?? cached.text,
          );
        }
        if (cached.dirtyText) {
          restorePendingText(cached);
        }
      } finally {
        if (
          !cancelled &&
          authOwnerGeneration.isMobileAuthOwnerCurrent(owner) &&
          scopeEpochRef.current === epoch
        ) {
          setLocalHydratedToken(currentScopeToken);
        }
      }
    };

    void hydrateLocal();

    return () => {
      cancelled = true;
      releaseObserver();
      localComposerScopeListeners.delete(onLocalComposerScopeNotice);
      scopeEpochRef.current += 1;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
    };
  }, [deviceId, sessionKey, paused, currentScopeToken, applyRecord, applyRemoteAttachments, clearPresentation, getPendingText, noteClearedAt, observeLocalClear, restorePendingText, scheduleAttachmentReplay]);

  useEffect(() => () => {
    const targetDeviceId = optionsRef.current.deviceId;
    const targetSessionKey = optionsRef.current.sessionKey;
    if (targetDeviceId && targetSessionKey) submitSharedTextOnUnmount(targetDeviceId, targetSessionKey);
  }, [submitSharedTextOnUnmount]);

  useEffect(() => {
    if (!deviceId || !sessionKey || paused || !connected) return undefined;
    const epoch = scopeEpochRef.current;
    const owner = authOwnerGeneration.getMobileAuthOwner();
    let cancelled = false;
    const cachedAtReconnect = readSyncedComposerDraftSync(deviceId, sessionKey);
    const hasLocalPendingAtReconnect = Boolean(
      getPendingText(deviceId, sessionKey)
      || localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey))?.textEdit
      || cachedAtReconnect?.dirtyText
      || cachedAtReconnect?.pendingClear,
    );
    if (!hasLocalPendingAtReconnect) {
      forgetObservedSyncedComposerDraft(deviceId, sessionKey);
    }

    const preserveDraft = optionsRef.current.preserveLocalDraftOnRebind;
    const syncWithHost = async () => {
      try {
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
          restorePendingText(cached);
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
          if (res && !res.applied && res.draft && !cached.dirtyText && !getPendingText(deviceId, sessionKey)) {
            remoteSyncTokenRef.current.hydratedToken = currentRemoteSyncToken;
            attachmentReplayTokenRef.current = currentRemoteSyncToken;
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
            settleAttachmentRemoval(deviceId, sessionKey, attachmentId, res);
          } catch {
            break;
          }
        }

        if (getPendingText(deviceId, sessionKey)) {
          if (clearEpochRef.current !== clearEpochAtSync) return;
          resetLocalDraftTextFailure(deviceId, sessionKey);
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
        const scopeKey = localDraftScopeKey(deviceId, sessionKey);
        const editAtGet = localDraftScopes.get(scopeKey)?.textEdit;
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
          remoteSyncTokenRef.current.hydratedToken = currentRemoteSyncToken;
          const scope = localDraftScopes.get(scopeKey);
          if (preserveDraft && !scope?.textEdit) {
            revisionRef.current = Math.max(revisionRef.current, parsed.revision);
            if (parsed.draft) {
              const visibleHostAttachments = parsed.draft.attachments.filter(
                (item) => !pendingRemovedIdsRef.current.has(item.id),
              );
              const hostById = new Map(
                visibleHostAttachments.map((item) => [item.id, composerDraftAttachmentToMobile(item)] as const),
              );
              const hostIds = new Set(hostById.keys());
              syncedAttachmentIdsRef.current = hostIds;
              cachedHostAttachmentsRef.current = visibleHostAttachments.map((item) => ({ ...item }));
              noteDraftPresence(parsed.draft.text, visibleHostAttachments);
              if (hostIds.size > 0) {
                const currentAttachments = optionsRef.current.getCurrentAttachments();
                const currentIds = new Set(currentAttachments.map((item) => item.id));
                const materializedIds = new Set<string>();
                if (optionsRef.current.onAttachmentMaterialized) {
                  for (const [id, hostItem] of hostById) {
                    if (!hostItem.path) continue;
                    materializedIds.add(id);
                    if (currentIds.has(id)) {
                      optionsRef.current.onAttachmentMaterialized(id, hostItem);
                    }
                  }
                } else {
                  let updated = false;
                  const materialized = currentAttachments.map((item) => {
                    const hostItem = hostById.get(item.id);
                    if (!hostItem?.path) return item;
                    const nextItem: RemoteSerializedAttachment = {
                      ...item,
                      path: hostItem.path,
                      ...(hostItem.url ? { url: hostItem.url } : {}),
                    };
                    if (jsonValuesEqual(item, nextItem)) return item;
                    updated = true;
                    return nextItem;
                  });
                  for (const [id, hostItem] of hostById) {
                    if (hostItem.path) materializedIds.add(id);
                  }
                  if (updated) {
                    applyingRemoteRef.current = true;
                    try {
                      optionsRef.current.onApplyRemoteAttachments(materialized);
                    } finally {
                      applyingRemoteRef.current = false;
                    }
                  }
                }
                if (materializedIds.size > 0) {
                  updateLocalComposerDraftAttachments(deviceId, sessionKey, (current) =>
                    current.filter((item) => !materializedIds.has(item.attachment.id)),
                  );
                }
              }
            } else {
              noteClearedAt(parsed.clearedAt);
              rememberEmptyHostState(deviceId, sessionKey, parsed.revision, parsed.clearedAt);
            }
            attachmentReplayTokenRef.current = currentRemoteSyncToken;
            return;
          }
          if (parsed.draft) {
            const edit = scope?.textEdit;
            const unconfirmedSource = (edit && (edit !== editAtGet || (scope.submittedEdit && edit !== scope.submittedEdit))) ||
              isLocalDraftEcho(optionsRef.current.localDeviceId, parsed.draft.sourceDeviceId);
            applyRecord(deviceId, sessionKey, parsed.draft, 'hydrate', unconfirmedSource ? { textOrigin: null } : undefined);
          } else {
            const sharedEntry = readSyncedComposerDraftSync(deviceId, sessionKey);
            const pendingEdit = scope?.textEdit;
            const pendingText = pendingEdit?.text ?? (sharedEntry?.dirtyText ? sharedEntry.text : undefined);
            if (parsed.revision < revisionRef.current || pendingText !== undefined) {
              const expectedText = pendingText ?? sharedEntry?.text ?? optionsRef.current.getCurrentText();
              updateObservedComposerDraft(
                deviceId,
                sessionKey,
                Math.max(revisionRef.current, parsed.revision),
                optionsRef.current.getCurrentText() === expectedText,
                expectedText,
              );
            } else if (
              parsed.clearedAt !== undefined &&
              (revisionRef.current > 0 || sharedEntry?.localAttachmentHostState) &&
              parsed.clearedAt !== lastClearedAtRef.current
            ) {
              applyCleared(deviceId, sessionKey, parsed.revision, undefined, parsed.clearedAt);
            } else {
              revisionRef.current = Math.max(revisionRef.current, parsed.revision);
              noteClearedAt(parsed.clearedAt);
              if (sharedEntry?.localAttachments?.length) {
                updateLocalComposerDraftAttachments(deviceId, sessionKey, current => current, {
                  revision: parsed.revision,
                  clearedAt: parsed.clearedAt,
                });
              }
              updateObservedComposerDraft(deviceId, sessionKey, revisionRef.current, true, '');
            }
          }
          attachmentReplayTokenRef.current = currentRemoteSyncToken;
        } catch (err) {
          if (isUnsupportedDraftChannelError(err)) {
            unsupportedDraftSyncDevices.add(deviceId);
          }
        }
      } finally {
        if (
          !cancelled &&
          authOwnerGeneration.isMobileAuthOwnerCurrent(owner) &&
          scopeEpochRef.current === epoch
        ) {
          setRemoteHydratedToken(currentRemoteSyncToken);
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
          const observedEmptyHost = event.revision >= revisionRef.current && event.revision > localClearRevisionRef.current;
          if (observedEmptyHost) {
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
              sourceDeviceId: event.sourceDeviceId,
            },
            event.op,
          );
          if (observedEmptyHost && event.clearedAt !== undefined) {
            rememberEmptyHostState(deviceId, sessionKey, event.revision, event.clearedAt);
          }
          return;
        }
        if (event.op === 'clear' || !event.draft) {
          applyCleared(deviceId, sessionKey, event.revision, event.sourceDeviceId, event.clearedAt);
          return;
        }
        const record = !event.draft.sourceDeviceId && event.sourceDeviceId
          ? { ...event.draft, sourceDeviceId: event.sourceDeviceId }
          : event.draft;
        applyRecord(deviceId, sessionKey, record, event.op);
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
    currentRemoteSyncToken,
    invokeMutate,
    flushPendingClearOnHost,
    flushTextNow,
    applyRecord,
    applyCleared,
    getPendingText,
    noteClearedAt,
    noteDraftPresence,
    rememberEmptyHostState,
    restorePendingText,
    settleAttachmentRemoval,
  ]);

  useEffect(() => {
    if (
      activeScopeKey === null ||
      connected ||
      !connecting ||
      remoteHydratedToken === currentRemoteSyncToken ||
      connectWaitTimedOutToken === currentRemoteSyncToken
    ) {
      return undefined;
    }
    if (deviceId && sessionKey && !paused) {
      const cachedAtConnecting = readSyncedComposerDraftSync(deviceId, sessionKey);
      const hasLocalPendingAtConnecting = Boolean(
        getPendingText(deviceId, sessionKey)
        || localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey))?.textEdit
        || cachedAtConnecting?.dirtyText
        || cachedAtConnecting?.pendingClear,
      );
      if (!hasLocalPendingAtConnecting) {
        forgetObservedSyncedComposerDraft(deviceId, sessionKey);
      }
    }
    const timer = setTimeout(() => {
      setConnectWaitTimedOutToken(currentRemoteSyncToken);
    }, CONNECT_READY_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [
    activeScopeKey,
    connected,
    connecting,
    currentRemoteSyncToken,
    deviceId,
    getPendingText,
    paused,
    remoteHydratedToken,
    connectWaitTimedOutToken,
    sessionKey,
  ]);

  const syncText = useCallback(
    (text: string, syncOptions?: { immediate?: boolean }) => {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;

      const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
      const currentPending = pendingTextRef.current;
      if (currentPending?.text === text && scope.textEdit?.text === text && textTimerRef.current !== null) {
        if (syncOptions?.immediate) {
          persistLocalSnapshot(
            targetDeviceId,
            targetSessionKey,
            text,
            cachedHostAttachmentsRef.current,
            revisionRef.current,
            currentPending.updatedAt,
            { dirtyText: true },
            true,
          );
        }
        return;
      }
      const updatedAt = Date.now();
      const observedRevision = Math.max(revisionRef.current, scope.latestRemote?.record.revision ?? 0, scope.submittedEdit?.observedRevision ?? 0);
      updateObservedComposerDraft(targetDeviceId, targetSessionKey, observedRevision, true, text);
      pendingTextRef.current = scope.textEdit = { text, updatedAt, observedRevision };
      delete scope.failedEdit;
      scope.failedEditAttempts = 0;
      delete scope.handoffEdit;
      persistLocalSnapshot(
        targetDeviceId,
        targetSessionKey,
        text,
        cachedHostAttachmentsRef.current,
        revisionRef.current,
        updatedAt,
        { dirtyText: true },
        syncOptions?.immediate === true,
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
    resetLocalDraftTextFailure(targetDeviceId, targetSessionKey);
    void flushTextNow(targetDeviceId, targetSessionKey, scopeEpochRef.current);
  }, [flushTextNow]);

  const syncUploadedAttachment = useCallback(
    (attachment: RemoteSerializedAttachment, takeSource?: () => StagedComposerAttachment | undefined) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused || revokedDevicesStore.has(targetDeviceId)) return;
      const category = toDraftAttachmentCategory(attachment.category);
      const remoteRef = extractRemoteAttachmentRef(attachment);
      if (!remoteRef) return;
      if (syncedAttachmentIdsRef.current.has(attachment.id) || inFlightAddIdsRef.current.has(attachment.id)) return;
      const hostState = remoteSyncTokenRef.current.hydratedToken === remoteSyncTokenRef.current.token
        ? { revision: revisionRef.current, clearedAt: lastClearedAtRef.current ?? undefined }
        : undefined;
      updateLocalComposerDraftAttachments(
        targetDeviceId, targetSessionKey,
        current => current.some(item => item.attachment.id === attachment.id)
          ? current : [...current, { attachment, source: takeSource?.() }],
        hostState,
      );
      if (!shouldPreuploadComposerDraftAttachment(category, attachment.size)) return;
      if (!optionsRef.current.connected || unsupportedDraftSyncDevices.has(targetDeviceId)) return;

      const epoch = scopeEpochRef.current;
      const clearEpoch = clearEpochRef.current;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const canStillAccessDevice = revokedDevicesStore.captureRevocationCheck();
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
            !canStillAccessDevice(targetDeviceId) ||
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
            !canStillAccessDevice(targetDeviceId) ||
            scopeEpochRef.current !== epoch ||
            clearEpochRef.current !== clearEpoch
          ) {
            return;
          }
          const isStaleReceipt = res && res.revision < revisionRef.current;
          const record = res && !isStaleReceipt && observeAttachmentReceipt(targetDeviceId, targetSessionKey, 'addAttachment', res);
          if (res && !res.applied) {
            updateLocalComposerDraftAttachments(targetDeviceId, targetSessionKey, (current) =>
              current.map(item => item.attachment.id === attachment.id ? { ...item, syncRejected: true } : item),
            );
          }
          if (pendingRemovedIdsRef.current.has(attachment.id)) {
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
                  settleAttachmentRemoval(targetDeviceId, targetSessionKey, attachment.id, remRes);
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
          if (!res?.applied || isStaleReceipt) return;
          if (record) {
            cachedHostAttachmentsRef.current = record.attachments.map((item) => ({ ...item }));
            syncedAttachmentIdsRef.current = new Set(record.attachments.map((item) => item.id));
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              optionsRef.current.getCurrentText(),
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              record.updatedAt,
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
    [flushPendingClearOnHost, invokeMutate, observeAttachmentReceipt, persistLocalSnapshot, settleAttachmentRemoval],
  );

  const syncRemovedAttachment = useCallback(
    (attachmentId: string) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      updateLocalComposerDraftAttachments(targetDeviceId, targetSessionKey, (current) =>
        current.filter(item => item.attachment.id !== attachmentId),
      );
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
          settleAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId, res);
        })
        .catch(() => undefined);
    },
    [invokeMutate, persistLocalSnapshot, settleAttachmentRemoval],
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
      const supersedesPendingClear = Boolean(getPendingClearFlight(targetDeviceId, targetSessionKey))
        || (localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey))?.outstanding ?? 0) > 0;
      forgetLocalDraftTextEdit(targetDeviceId, targetSessionKey);
      pendingTextRef.current = null;
      const clearScope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
      if (clearScope) delete clearScope.handoffEdit;
      deferredRemoteTextRef.current = null;
      syncedAttachmentIdsRef.current = new Set();
      cachedHostAttachmentsRef.current = [];
      pendingRemovedIdsRef.current = new Set();
      inFlightAddIdsRef.current = new Set();

      const retainLocalAttachmentIds = reason === 'sent'
        ? new Set(optionsRef.current.getCurrentAttachments().map((attachment) => attachment.id))
        : undefined;

      if (unsupportedDraftSyncDevices.has(targetDeviceId)) {
        const prev = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
        const retainedLocal = retainLocalAttachmentIds?.size
          ? (prev?.localAttachments ?? []).filter(item => retainLocalAttachmentIds.has(item.attachment.id))
          : [];
        writeSyncedComposerDraft(
          targetDeviceId,
          targetSessionKey,
          retainedLocal.length
            ? {
                deviceId: targetDeviceId,
                sessionKey: targetSessionKey,
                text: '',
                attachments: [],
                localAttachments: retainedLocal,
                revision: prev?.revision ?? 0,
                updatedAt: clearedAt,
              }
            : null,
          { immediate: true },
        );
        notifyLocalComposerClear(targetDeviceId, targetSessionKey);
        return;
      }
      const clear: PendingRemoteDraftClear = {
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        clearedAt,
        reason,
        ...(supersedesPendingClear ? { requiresAck: true as const } : {}),
      };
      updateObservedComposerDraft(targetDeviceId, targetSessionKey, revisionRef.current, true, '');
      recordPendingRemoteDraftClear(targetDeviceId, targetSessionKey, clear, retainLocalAttachmentIds);
      const flight = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (flight) flight.canConfirmByPush = !supersedesPendingClear;
      notifyLocalComposerClear(targetDeviceId, targetSessionKey);
      if (optionsRef.current.connected) {
        const epochAtClear = scopeEpochRef.current;
        void flushPendingClearOnHost(
          targetDeviceId,
          targetSessionKey,
          authOwnerGeneration.getMobileAuthOwner(),
          epochAtClear,
        ).then((outcome) => {
          if (outcome.ok && scopeEpochRef.current === epochAtClear) {
            scheduleAttachmentReplay(targetDeviceId, targetSessionKey);
          }
        });
      }
    },
    [flushPendingClearOnHost, getPendingClearFlight, notifyLocalComposerClear, scheduleAttachmentReplay],
  );

  const waitingForRemoteHydration =
    connected || (connecting && connectWaitTimedOutToken !== currentRemoteSyncToken);
  const localHydrated = activeScopeKey !== null && localHydratedToken === currentScopeToken;
  const hydrated = localHydrated && (!waitingForRemoteHydration || remoteHydratedToken === currentRemoteSyncToken);
  useEffect(() => {
    if (!deviceId || !sessionKey || !connected || !hydrated || paused ||
      attachmentReplayTokenRef.current !== currentRemoteSyncToken ||
      hasPendingTextWrite(deviceId, sessionKey)) return;
    const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
    for (const item of cached?.localAttachments ?? []) {
      if (!item.syncRejected) syncUploadedAttachment(item.attachment);
    }
  }, [deviceId, sessionKey, connected, hydrated, paused, currentRemoteSyncToken, attachmentReplayTick, hasPendingTextWrite, syncUploadedAttachment]);

  return {
    localHydrated,
    hydrated,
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
