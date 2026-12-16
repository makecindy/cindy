import { useCallback, useEffect, useRef } from 'react';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MAX_ATTACHMENTS,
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
import { confirmsDraftUpload } from './rewindDraftUploads';
import { isRewindAttachmentId, rewindImageUrl } from '@/session/rewindAttachmentSource';
import {
  clearPendingRemoteDraftAttachmentRemoval,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordDraftClearProgress,
  recordPendingRemoteDraftAttachmentRemoval,
  recordPendingRemoteDraftClear,
  rewindClearReceipt,
  removeCachedRewindAttachments,
  hasStashedRewindAttachments,
  orderReplacementAttachments,
  retainDraftUploads,
  settleDraftUpload,
  localDraftAttachment,
  subscribeDraftUploads,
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

interface LocalDraftHydration {
  read: Promise<void>;
  leftAt?: number;
  receipts?: Promise<unknown>[];
  settled?: Promise<unknown>;
  ready?: Promise<unknown>;
  edit?: PendingDraftText;
  uploads?: Map<string, () => void>;
  selection?: readonly RemoteSerializedAttachment[];
  rewind?: RemoteSerializedAttachment[];
  clear?: () => void;
}

interface LocalDraftScope {
  pendingRead?: LocalDraftHydration;
  activeReads?: Set<LocalDraftHydration>;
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
  if (localDraftScopes.get(key) === scope && !scope.pendingRead && !scope.activeReads?.size && !scope.pending && !scope.textEdit && !scope.handoffEdit && !scope.submittedEdit && !scope.failedEdit && !scope.outstanding && scope.submittedText === undefined) {
    localDraftScopes.delete(key);
  }
}

function detachActiveHydration(scopeKey: string, hydration: LocalDraftHydration): void {
  const scope = localDraftScopes.get(scopeKey);
  scope?.activeReads?.delete(hydration);
  if (scope && !scope.activeReads?.size) {
    delete scope.activeReads;
    releaseIdleDraftScope(scopeKey, scope);
  }
}

function retireHydrationAttachments(hydration: LocalDraftHydration, ids: ReadonlySet<string>): void {
  if (!ids.size) return;
  for (const id of ids) hydration.uploads?.delete(id);
  if (hydration.selection) hydration.selection = hydration.selection.filter(file => !ids.has(file.id));
  if (hydration.rewind) hydration.rewind = hydration.rewind.filter(file => !ids.has(file.id));
}

export function retirePendingComposerDraft(
  deviceId: string,
  sessionKey: string,
  attachmentIds: readonly string[],
  clearSentText?: string,
): void {
  if (!deviceId || !sessionKey) return;
  const scope = localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey));
  if (!scope) return;
  const ids = new Set(attachmentIds);
  const pending = scope.pendingRead;
  if (pending) {
    retireHydrationAttachments(pending, ids);
    if (
      clearSentText !== undefined
      && pending.edit === scope.textEdit
      && (!pending.edit || pending.edit.text === clearSentText)
      && (pending.edit || pending.uploads || pending.rewind)
    ) {
      pending.clear ??= () => {};
      pending.edit = stageDraftText(scope, '', 0);
    }
  }
  if (scope.activeReads && ids.size) {
    for (const hydration of scope.activeReads) {
      retireHydrationAttachments(hydration, ids);
    }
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

async function readLocalDraft(deviceId: string, sessionKey: string, connected: boolean) {
  const reads = [readSyncedComposerDraft(deviceId, sessionKey)];
  if (connected) reads.push(readSyncedComposerDraft(deviceId, sessionKey));
  if (!await Promise.race(reads)) await Promise.all(reads);
}

function draftUploadInput(attachment: RemoteSerializedAttachment) {
  const { id, name, mimeType, size, ext, originalName } = attachment;
  const category = toDraftAttachmentCategory(attachment.category);
  const remoteRef = extractRemoteAttachmentRef(attachment);
  if (!remoteRef || !shouldPreuploadComposerDraftAttachment(category, size)) return;
  return { id, name, mimeType, size, ext, category, remoteRef, ...(originalName ? { originalName } : {}) };
}

function hasDraftText(entry?: SyncedComposerDraftCacheEntry) {
  return !!(entry?.text || entry?.dirtyText);
}

function inCurrentDraft(current: readonly RemoteSerializedAttachment[], removed: ReadonlySet<string>) {
  const ids = new Set(current.map(item => item.id));
  return (item: { id: string }) => ids.has(item.id) && !removed.has(item.id);
}

function excludedUploadIds(cached: SyncedComposerDraftCacheEntry, visible: (file: { id: string }) => boolean) {
  const ids = new Set(cached.skippedHostAttachmentIds);
  if (cached.rewindAttachments?.length || ids.size) {
    for (const file of [...cached.attachments, ...cached.localUploads ?? []]) {
      if (!visible(file)) ids.add(file.id);
    }
  }
  return ids;
}

function stageDraftText(scope: LocalDraftScope, text: string, revision: number) {
  const observedRevision = Math.max(revision, scope.latestRemote?.record.revision ?? 0, scope.submittedEdit?.observedRevision ?? 0);
  delete scope.failedEdit;
  scope.failedEditAttempts = 0;
  delete scope.handoffEdit;
  scope.textEdit = { text, updatedAt: Date.now(), observedRevision };
  return scope.textEdit;
}

function pendingTextFromCache(scope: LocalDraftScope, entry: SyncedComposerDraftCacheEntry) {
  if (entry.skippedHostAttachmentIds?.length && !entry.text && scope.textEdit?.text && scope.textEdit.updatedAt <= entry.updatedAt) {
    delete scope.textEdit;
  }
  return scope.textEdit ??= { text: entry.text, updatedAt: entry.updatedAt, observedRevision: entry.revision };
}

export function updateStashedRewindText(
  deviceId: string, sessionKey: string, stash: string, files: readonly RemoteSerializedAttachment[], text: string,
) {
  if (text === stash || !hasStashedRewindAttachments(deviceId, sessionKey, files)) return;
  const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!cached || cached.text !== stash) return;
  const local = [...cached.rewindAttachments ?? [], ...cached.localUploads ?? []];
  if (!local.length && !cached.attachments.length) return;
  const visible = inCurrentDraft(files, new Set(cached.pendingRemovedAttachmentIds));
  if (!local.every(visible) || !cached.attachments.every(visible)) return;
  const scope = localDraftScopes.get(localDraftScopeKey(deviceId, sessionKey));
  const updatedAt = scope?.textEdit ? stageDraftText(scope, text, cached.revision).updatedAt : Date.now();
  writeSyncedComposerDraft(deviceId, sessionKey, { ...cached, text, updatedAt, dirtyText: true }, { immediate: true });
}

export interface UseSyncedComposerDraftOptions {
  deviceId: string | undefined;
  localDeviceId?: string;
  sessionKey: string | undefined;
  invoke: RemoteInvoke;
  connected: boolean;
  paused?: boolean;
  preserveLocalDraftOnRebind?: boolean;
  getCurrentText: () => string;
  getCurrentAttachments: () => readonly RemoteSerializedAttachment[];
  hasPendingAttachmentInput?: () => boolean;
  takeStagedUpload?: (id: string, claim: (uri: string) => boolean) => void;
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
  cacheRewindAttachments: (attachments: RemoteSerializedAttachment[]) => void;
  syncUploadedAttachment: (attachment: RemoteSerializedAttachment) => { read: Promise<void>; settled: Promise<unknown> } | void;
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
  const hydrationRef = useRef<LocalDraftHydration | undefined>(undefined);
  const skippedRewindRef = useRef<{
    revision?: number; preserveInput?: boolean; hostIds: Set<string>; lastHostIds?: string[];
  }>({ hostIds: new Set() });
  const lastAppliedClearRevisionRef = useRef(0);
  const lastClearedAtRef = useRef<number | null>(null);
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

  const observeHostUploads = useCallback(({ draft, revision }: Pick<ComposerDraftMutateResult, 'draft' | 'revision'>) => {
    const skipped = skippedRewindRef.current;
    if (!skipped.hostIds.size || revision < revisionRef.current || (draft && draft.sessionKey !== optionsRef.current.sessionKey)) return;
    skipped.lastHostIds = draft?.attachments.map(file => file.id) ?? [];
  }, []);

  const visibleHostAttachments = useCallback((incoming: readonly ComposerDraftAttachment[]) => {
    const { deviceId, sessionKey } = optionsRef.current;
    const uploads = deviceId && sessionKey ? readSyncedComposerDraftSync(deviceId, sessionKey)?.localUploads : undefined;
    return incoming.filter(item => !pendingRemovedIdsRef.current.has(item.id) && !skippedRewindRef.current.hostIds.has(item.id)
      && !uploads?.some(upload => upload.id === item.id && !confirmsDraftUpload(upload, item)));
  }, []);

  const cacheAndMergeAttachments = useCallback(
    (incoming: readonly ComposerDraftAttachment[], restored?: readonly RemoteSerializedAttachment[]) => {
      const pendingRemoved = pendingRemovedIdsRef.current;
      const visibleIncoming = visibleHostAttachments(incoming);
      const { deviceId, sessionKey } = optionsRef.current;
      const cached = deviceId && sessionKey ? readSyncedComposerDraftSync(deviceId, sessionKey) : undefined;
      const local = cached?.localUploads ?? [];
      const merged = visibleIncoming.map(composerDraftAttachmentToMobile);
      const hostIds = new Set([...cachedHostAttachmentsRef.current, ...visibleIncoming].map((item) => item.id));
      cachedHostAttachmentsRef.current = visibleIncoming.map((item) => ({ ...item }));
      const current = restored?.length ? restored : optionsRef.current.getCurrentAttachments();
      const rewound: RemoteSerializedAttachment[] = [];
      for (const item of current) {
        if (hostIds.has(item.id) || pendingRemoved.has(item.id) || skippedRewindRef.current.hostIds.has(item.id)
          || local.some(upload => upload.id === item.id)) continue;
        if (isRewindAttachmentId(item.id)) rewound.push(item);
        else merged.push(item);
      }
      if (local.length && deviceId && sessionKey) {
        for (const upload of local) {
          if (hostIds.has(upload.id) || pendingRemoved.has(upload.id) || skippedRewindRef.current.hostIds.has(upload.id)) continue;
          const attachment = localDraftAttachment(deviceId, sessionKey, upload.id);
          if (attachment) merged.push(attachment);
        }
      }
      const ordered = orderReplacementAttachments(cached, merged, current);
      return rewound.length ? [...rewound, ...ordered] : ordered;
    },
    [visibleHostAttachments],
  );

  const invokeMutate = useCallback(
    async (
      targetDeviceId: string,
      mutation: ComposerDraftMutation,
      invoke = optionsRef.current.invoke,
    ) => {
      if (unsupportedDraftSyncDevices.has(targetDeviceId)) return null;
      try {
        const raw = await invoke(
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

  const restorePendingText = useCallback((cached: SyncedComposerDraftCacheEntry) => {
    if (!cached.dirtyText || skippedRewindRef.current.preserveInput) return;
    const scope = getOrCreateLocalDraftScope(localDraftScopeKey(cached.deviceId, cached.sessionKey));
    pendingTextRef.current = pendingTextFromCache(scope, cached);
  }, []);

  const observeAttachmentReceipt = useCallback((
    targetDeviceId: string,
    targetSessionKey: string,
    op: 'addAttachment' | 'removeAttachment',
    receipt: ComposerDraftMutateResult,
  ) => {
    const scope = localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey));
    observeHostUploads(receipt);
    const record = receipt.draft ? {
      ...receipt.draft,
      attachments: visibleHostAttachments(receipt.draft.attachments),
    } : receipt.draft;
    if (scope && record) {
      scope.latestRemote = mergeBufferedDraftRecord(scope.latestRemote, { record, op });
    }
    const hasPendingText = Boolean(scope?.textEdit || readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.dirtyText);
    if (receipt.revision >= revisionRef.current && (receipt.applied || record || !hasPendingText)) {
      revisionRef.current = receipt.revision;
      if (receipt.draft || !hasPendingText) {
        noteDraftPresence(receipt.draft?.text ?? '', receipt.draft?.attachments ?? [], receipt.clearedAt);
      }
    }
    return record;
  }, [noteDraftPresence, observeHostUploads, visibleHostAttachments]);

  const flushAttachmentRemoval = useCallback(async (
    targetDeviceId: string,
    targetSessionKey: string,
    attachmentId: string,
  ) => {
    const owner = authOwnerGeneration.getMobileAuthOwner();
    const epoch = scopeEpochRef.current;
    if (skippedRewindRef.current.hostIds.has(attachmentId) && !pendingRemovedIdsRef.current.delete(attachmentId)) return false;
    const receipt = await invokeMutate(targetDeviceId, {
      op: 'removeAttachment',
      sessionKey: targetSessionKey,
      attachmentId,
      ...(revisionRef.current ? { baseRevision: revisionRef.current } : {}),
      updatedAt: Date.now(),
    }).catch(() => null);
    if (!receipt || (receipt.draft && receipt.draft.sessionKey !== targetSessionKey)
      || !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) || scopeEpochRef.current !== epoch) return false;
    observeAttachmentReceipt(targetDeviceId, targetSessionKey, 'removeAttachment', receipt);
    pendingRemovedIdsRef.current.delete(attachmentId);
    clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId, receipt);
    return true;
  }, [invokeMutate, observeAttachmentReceipt]);

  const reconcileHostUploads = useCallback((receipt: Pick<ComposerDraftMutateResult, 'draft' | 'revision'>) => {
    observeHostUploads(receipt);
    const { deviceId, sessionKey } = optionsRef.current;
    if (!deviceId || !sessionKey || receipt.draft?.sessionKey !== sessionKey || receipt.revision < revisionRef.current) return;
    for (const { id } of receipt.draft.attachments) {
      if (skippedRewindRef.current.hostIds.has(id) && pendingRemovedIdsRef.current.has(id)) {
        void flushAttachmentRemoval(deviceId, sessionKey, id);
      }
    }
  }, [flushAttachmentRemoval, observeHostUploads]);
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
        rewindAttachments?: RemoteSerializedAttachment[];
      },
      immediate = false,
    ) => {
      const existing = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      const rewindAttachments = extra?.rewindAttachments ?? existing?.rewindAttachments?.filter(
        inCurrentDraft(optionsRef.current.getCurrentAttachments(), pendingRemovedIdsRef.current),
      );
      const skipped = skippedRewindRef.current;
      const dirtyText = extra?.dirtyText ?? (existing?.dirtyText && !skipped.preserveInput);
      skipped.preserveInput = false;
      const textEdit = dirtyText ? localDraftScopes.get(localDraftScopeKey(targetDeviceId, targetSessionKey))?.textEdit : undefined;
      const entry: SyncedComposerDraftCacheEntry = {
        deviceId: targetDeviceId,
        sessionKey: targetSessionKey,
        text: textEdit?.text ?? text,
        attachments,
        ...(existing?.localUploads?.length ? { localUploads: existing.localUploads.filter(file => !skipped.hostIds.has(file.id)) } : {}),
        ...(skipped.hostIds.size ? { skippedHostAttachmentIds: [...skipped.hostIds] } : {}),
        ...(rewindAttachments?.length ? { rewindAttachments, hostClearedAt: lastClearedAtRef.current ?? undefined } : {}),
        revision,
        updatedAt,
        ...(dirtyText ? { dirtyText: true } : {}),
        pendingClear: existing?.pendingClear,
        pendingRemovedAttachmentIds: existing?.pendingRemovedAttachmentIds,
      };
      writeSyncedComposerDraft(targetDeviceId, targetSessionKey, entry, {
        immediate: immediate || (skipped.hostIds.size > 0 && existing?.dirtyText === true && !dirtyText),
        selection: skipped.hostIds.size ? optionsRef.current.getCurrentAttachments() : undefined,
      });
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
      ...(settledEmpty && rewindClearReceipt(current, revision, settledEmpty.clearedAt)),
      updatedAt: Math.max(current?.updatedAt ?? 0, record.updatedAt), dirtyText: undefined,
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
    if (current?.dirtyText && scope.textEdit === submitted) pendingTextFromCache(scope, current);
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
      const skipped = skippedRewindRef.current;
      if (record.sessionKey !== targetSessionKey || record.revision < revisionRef.current
        || record.revision === skipped.revision
        || record.revision < localClearRevisionRef.current
        || (record.revision === localClearRevisionRef.current && !applyOptions?.emptySettlement)) return;
      if (skipped.preserveInput && (applyOptions?.persist === false
        || isLocalDraftEcho(optionsRef.current.localDeviceId, record.sourceDeviceId)
        || (op !== 'setText' && !record.sourceDeviceId))) return;
      const sharedEntry = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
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
      const persist = applyOptions?.persist !== false && (retiredFailedEdit || !sharedEntry?.dirtyText || localPending !== null ||
        (sharedEdit !== undefined && sharedEdit === applyOptions?.acknowledgedEdit));
      noteDraftPresence(record.text, record.attachments, applyOptions?.emptySettlement?.clearedAt);

      const currentText = optionsRef.current.getCurrentText();
      applyingRemoteRef.current = true;
      try {
        const merged = cacheAndMergeAttachments(record.attachments);
        if (op === 'addAttachment' || op === 'removeAttachment') {
          const hasUnsyncedLocalText = localPending !== null;
          if (hasUnsyncedLocalText) deferredRemoteTextRef.current = record;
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

        if (localPending?.text === record.text && canConfirmDraftText(targetDeviceId, targetSessionKey, record.text, record.revision)) {
          pendingTextRef.current = null;
        }
        const remainingPending = getPendingText(targetDeviceId, targetSessionKey);
        deferredRemoteTextRef.current = remainingPending ? record : null;
        optionsRef.current.onApplyRemoteAttachments(merged);

        if (!remainingPending && currentText !== record.text &&
          !(currentText.trim() === '' && record.text === '')) {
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
    [cacheAndMergeAttachments, canConfirmDraftText, getPendingClearFlight, getPendingText, noteDraftPresence, persistLocalSnapshot],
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
    const currentClear = confirmedClearRevision > 0 && !replay && (!presentHere || confirmedClearRevision >= revisionRef.current);
    const clearedAt = currentClear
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
    const record = replay?.record;
    writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
      ...cached,
      pendingClear: undefined,
      ...(currentClear && rewindClearReceipt(cached, confirmedClearRevision, clearedAt)),
      ...(!presentHere || supersededHandoff ? {
        dirtyText: supersededHandoff ? undefined : cached.dirtyText,
        text: cached.dirtyText && !supersededHandoff ? cached.text : (record?.text ?? cached.text),
        attachments: record?.attachments ?? cached.attachments,
        revision: Math.max(cached.revision, settledBarrier, record?.revision ?? 0),
        updatedAt: Math.max(cached.updatedAt, record?.updatedAt ?? 0),
      } : {}),
    }, { immediate: true });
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
          const presentHere = scopeCurrent();
          const currentClearedAt = revision === scope.clearRevision && (replay?.record.revision ?? 0) <= (revision ?? 0)
            ? clearedAt : undefined;
          if (revision !== undefined) recordDraftClearProgress(cached, revision, currentClearedAt);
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
    if (skippedRewindRef.current.preserveInput) return false;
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
        observeHostUploads(res);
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
        revisionRef.current = Math.max(revisionRef.current, res.revision);
        const confirmed = res.applied || (!res.draft && text.trim().length === 0);
        const canSettle = canConfirmDraftText(targetDeviceId, targetSessionKey, text);
        const sharedEntry = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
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
          }
        }
      }
    },
    [adoptSharedText, applyRecord, canConfirmDraftText, flushPendingClearOnHost, getPendingClearFlight, getPendingText, invokeMutate, noteClearedAt, noteDraftPresence, notifyLocalComposerScope, observeHostUploads, persistLocalSnapshot, settleSharedTextReceipt, settleUncertainDraftText],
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
        return;
      }
      if (forceFlush) deferredRemoteTextRef.current = null;
      void flushTextNow(targetDeviceId, targetSessionKey, epoch);
    }
  };

  const clearPresentation = useCallback(() => {
    clearEpochRef.current += 1;
    if (textFlushRef.current === 'waiting-for-writer') textFlushRef.current = 'idle';
    pendingTextRef.current = null;
    deferredRemoteTextRef.current = null;
    if (textTimerRef.current) {
      clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
    cachedHostAttachmentsRef.current = [];
    skippedRewindRef.current = { hostIds: new Set() };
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
      const cached = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
      if (cached?.rewindAttachments?.length) {
        const sameRevision = revision === cached.revision;
        if (sameRevision || (isLocalEcho && locallyClearedRef.current)) recordDraftClearProgress(cached, revision, clearedAt);
        if (sameRevision) {
          noteClearedAt(clearedAt);
          return;
        }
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
          if (cached?.localUploads?.length) {
            writeSyncedComposerDraft(targetDeviceId, targetSessionKey, null, { immediate: true });
          }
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
    },
    [clearPresentation, getPendingClearFlight, getPendingText, noteClearedAt, observeLocalClear, settleObservedClear],
  );

  const syncText = useCallback(
    (text: string) => {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
      if (hydrationRef.current) {
        hydrationRef.current.edit = stageDraftText(scope, text, revisionRef.current);
        return;
      }
      if (pendingTextRef.current?.text === text && scope.textEdit?.text === text && textTimerRef.current !== null) {
        return;
      }
      pendingTextRef.current = stageDraftText(scope, text, revisionRef.current);
      persistLocalSnapshot(
        targetDeviceId,
        targetSessionKey,
        text,
        cachedHostAttachmentsRef.current,
        revisionRef.current,
        pendingTextRef.current.updatedAt,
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

  const addDraftUpload = useCallback((
    deviceId: string, sessionKey: string, file: RemoteSerializedAttachment,
    baseRevision: number, updatedAt: number, invoke?: RemoteInvoke,
  ) => {
    const attachment = draftUploadInput(file);
    if (!attachment) return Promise.resolve(null);
    return invokeMutate(deviceId, {
      op: 'addAttachment', sessionKey, attachment, ...(baseRevision ? { baseRevision } : {}), updatedAt,
    }, invoke);
  }, [invokeMutate]);

  useEffect(() => {
    scopeEpochRef.current += 1;
    clearEpochRef.current += 1;
    localClearRevisionRef.current = 0;
    locallyClearedRef.current = false;
    textFlushRef.current = 'idle';
    const epoch = scopeEpochRef.current;
    revisionRef.current = 0;
    skippedRewindRef.current = { hostIds: new Set() };
    lastAppliedClearRevisionRef.current = 0;
    lastClearedAtRef.current = null;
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
            return;
          }
          const settled = readSyncedComposerDraftSync(deviceId, sessionKey);
          if (settled && !settled.dirtyText && !settled.pendingClear &&
            (settled.revision > previousRevision || deferredRemoteTextRef.current)) {
            applyRecord(deviceId, sessionKey, settled, 'setText', { persist: false, textOrigin: null });
          }
          return;
        }
        if ((waitingForWriter || notice.forceTextFlush || scope?.handoffEdit) && textFlushRef.current !== 'running') {
          resumePendingTextRef.current(deviceId, sessionKey, epoch, notice.forceTextFlush === true);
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

    const unsubscribeUploads = subscribeDraftUploads((device, session, changes) => {
      if (device !== deviceId || session !== sessionKey || !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
        || scopeEpochRef.current !== epoch || optionsRef.current.deviceId !== device
        || optionsRef.current.sessionKey !== session || optionsRef.current.paused) return;
      const current = optionsRef.current.getCurrentAttachments();
      const cached = readSyncedComposerDraftSync(device, session);
      if (cached) {
        cachedHostAttachmentsRef.current = cached.attachments;
        revisionRef.current = Math.max(revisionRef.current, cached.revision);
        for (const id of cached.skippedHostAttachmentIds ?? []) skippedRewindRef.current.hostIds.add(id);
      }
      if (!current.some(file => changes.has(file.id))) return;
      optionsRef.current.onApplyRemoteAttachments(current.flatMap(file => {
        if (!changes.has(file.id)) return [file];
        const accepted = changes.get(file.id);
        return accepted ? [composerDraftAttachmentToMobile(accepted)] : [];
      }));
    });
    const preserveDraft = optionsRef.current.preserveLocalDraftOnRebind;
    const restoreLocal = (cached: SyncedComposerDraftCacheEntry, edited: boolean) => {
      revisionRef.current = Math.max(revisionRef.current, cached.revision);
      skippedRewindRef.current = { hostIds: new Set(cached.skippedHostAttachmentIds) };
      const restored = cached.rewindAttachments;
      const isRewindDraft = !!restored?.length || !!cached.skippedHostAttachmentIds?.length;
      if (preserveDraft && !edited) {
        skippedRewindRef.current.preserveInput = isRewindDraft;
        return;
      }
      pendingRemovedIdsRef.current = new Set(cached.pendingRemovedAttachmentIds ?? []);
      const hasNewDraftContent =
        Boolean(cached.dirtyText) ||
        cached.text.trim().length > 0 ||
        cached.attachments.length > 0 ||
        !!cached.rewindAttachments?.length || !!cached.localUploads?.length;
      if (cached.pendingClear) {
        locallyClearedRef.current = true;
      }
      if (cached.pendingClear && !hasNewDraftContent && !edited) {
        if (optionsRef.current.getCurrentText() || optionsRef.current.getCurrentAttachments().length) {
          clearPresentation();
        }
        return;
      }
      const currentText = optionsRef.current.getCurrentText();
      if (isRewindDraft) {
        noteClearedAt(cached.hostClearedAt);
        const current = optionsRef.current.getCurrentAttachments();
        if (edited || current.length || optionsRef.current.hasPendingAttachmentInput?.() || (currentText && currentText !== cached.text)) {
          const visible = inCurrentDraft(current, pendingRemovedIdsRef.current);
          cachedHostAttachmentsRef.current = cached.attachments.filter(visible);
          skippedRewindRef.current.hostIds = excludedUploadIds(cached, visible);
          if (cached.skippedHostAttachmentIds?.length && current.length) {
            const resumed = current.filter(file => !skippedRewindRef.current.hostIds.has(file.id)).map(file => {
              const receipt = cachedHostAttachmentsRef.current.find(item => item.id === file.id);
              return receipt && (file.path.startsWith('file:') || isValidComposerDraftRemoteRef(file.path))
                ? composerDraftAttachmentToMobile(receipt) : file;
            });
            if (resumed.length !== current.length || resumed.some((file, index) => file !== current[index])) {
              optionsRef.current.onApplyRemoteAttachments(resumed);
            }
          }
          if (!restored?.some(visible) && !cached.localUploads?.some(visible) && !cachedHostAttachmentsRef.current.length) {
            skippedRewindRef.current.revision = cached.revision;
            skippedRewindRef.current.preserveInput = true;
          } else if (!edited && currentText !== cached.text) syncText(currentText);
          return;
        }
      }
      if (edited) return;
      applyingRemoteRef.current = true;
      try {
        if (!currentText.trim() && cached.text.trim().length > 0) {
          optionsRef.current.onApplyRemoteText(cached.text);
        }
        if (cached.attachments.length || restored?.length || cached.localUploads?.length) {
          optionsRef.current.onApplyRemoteAttachments(cacheAndMergeAttachments(cached.attachments, restored));
        }
      } finally {
        applyingRemoteRef.current = false;
      }
      restorePendingText(cached);
    };

    const { invoke, takeStagedUpload } = optionsRef.current;
    const scopeKey = localDraftScopeKey(deviceId, sessionKey);
    const hydrateLocal = (hydration: LocalDraftHydration) => {
      if (!authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return;
      const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
      const { edit, clear, uploads, rewind, selection } = hydration;
      if (cancelled) {
        const scope = localDraftScopes.get(scopeKey);
        if (scope?.pendingRead !== hydration || scope.textEdit !== edit) return;
        const queued = selection?.filter(file => uploads?.has(file.id)) ?? [];
        const skipped = cached && excludedUploadIds(cached, () => false);
        const dirtyText = !!edit && (!clear || !!edit.text || !!skipped?.size && hasDraftText(cached));
        if (edit && !dirtyText) forgetLocalDraftTextEdit(deviceId, sessionKey);
        const revision = cached?.revision ?? 0;
        const updatedAt = edit?.updatedAt ?? Date.now();
        if (edit || rewind || skipped?.size || cached?.rewindAttachments?.length) {
          writeSyncedComposerDraft(deviceId, sessionKey, {
            ...cached, deviceId, sessionKey, text: edit?.text ?? '', revision, updatedAt,
            dirtyText, attachments: [], rewindAttachments: rewind?.length ? rewind : undefined, localUploads: undefined,
            skippedHostAttachmentIds: skipped?.size ? [...skipped] : undefined,
          }, { immediate: true });
        }
        if (cached?.pendingClear) return;
        const active = queued.filter(file => !skipped?.has(file.id) && !cached?.pendingRemovedAttachmentIds?.includes(file.id));
        const retain = takeStagedUpload && skipped?.size && skipped.size + active.length > COMPOSER_DRAFT_MAX_ATTACHMENTS;
        if (retain) {
          retainDraftUploads(deviceId, sessionKey, active, takeStagedUpload, new Set(active.map(file => file.id)), hydration.leftAt);
        }
        hydration.receipts = active.map(async file => {
          const res = await addDraftUpload(deviceId, sessionKey, file, revision, updatedAt, invoke);
          if (!res?.applied || !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return;
          if (!hydration.uploads?.has(file.id)) {
            if (!readSyncedComposerDraftSync(deviceId, sessionKey)?.skippedHostAttachmentIds?.length) {
              recordPendingRemoteDraftAttachmentRemoval(deviceId, sessionKey, file.id);
            }
            return;
          }
          settleDraftUpload(deviceId, sessionKey, file, res, active.filter(item => hydration.uploads?.has(item.id)));
        });
        if (!retain) hydration.ready = hydration.settled;
        return;
      }
      detachActiveHydration(scopeKey, hydration);
      if (hydrationRef.current !== hydration || scopeEpochRef.current !== epoch) return;
      hydrationRef.current = undefined;
      if (cached) restoreLocal(cached, !!(edit || clear || uploads || rewind));
      clear?.();
      if (edit && (!clear || edit.text)) syncText(edit.text);
      if (rewind || (uploads && !uploads.size && !edit && skippedRewindRef.current.revision !== undefined)) {
        persistLocalSnapshot(deviceId, sessionKey, optionsRef.current.getCurrentText(), cachedHostAttachmentsRef.current,
          revisionRef.current, Date.now(), { rewindAttachments: rewind }, true);
      }
      if (uploads) {
        for (const file of optionsRef.current.getCurrentAttachments()) uploads.get(file.id)?.();
      }
    };
    const prior = localDraftScopes.get(scopeKey)?.pendingRead;
    const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
    if (cached && !prior) restoreLocal(cached, false);
    else {
      const scope = getOrCreateLocalDraftScope(scopeKey);
      const read = prior ? prior.read.then(() => prior.ready) : readLocalDraft(deviceId, sessionKey, optionsRef.current.connected);
      const hydration: LocalDraftHydration = { read: read.then(() => hydrateLocal(hydration)) };
      (scope.activeReads ??= new Set()).add(hydration);
      hydrationRef.current = hydration;
    }

    return () => {
      cancelled = true;
      const hydration = hydrationRef.current;
      if (hydration) {
        const scope = localDraftScopes.get(scopeKey);
        scope?.activeReads?.delete(hydration);
        if (scope && !scope.activeReads?.size) delete scope.activeReads;
        if (authOwnerGeneration.isMobileAuthOwnerCurrent(owner) && (hydration.edit || hydration.uploads || hydration.rewind)) {
          const targetScope = scope ?? getOrCreateLocalDraftScope(scopeKey);
          hydration.leftAt = Date.now();
          targetScope.pendingRead = hydration;
          void hydration.read.then(() => hydration.ready).finally(() => {
            if (targetScope.pendingRead === hydration) delete targetScope.pendingRead;
            releaseIdleDraftScope(scopeKey, targetScope);
          });
        } else if (scope) {
          releaseIdleDraftScope(scopeKey, scope);
        }
      }
      hydrationRef.current = undefined;
      unsubscribeUploads();
      localComposerScopeListeners.delete(onLocalComposerScopeNotice);
      scopeEpochRef.current += 1;
      if (textTimerRef.current) {
        clearTimeout(textTimerRef.current);
        textTimerRef.current = null;
      }
    };
  }, [deviceId, sessionKey, paused, applyRecord, cacheAndMergeAttachments, clearPresentation, getPendingText, noteClearedAt, observeLocalClear, persistLocalSnapshot, restorePendingText, syncText, addDraftUpload]);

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

    const preserveDraft = optionsRef.current.preserveLocalDraftOnRebind;
    const hydration = hydrationRef.current;
    const localRead = hydration?.read ?? (readSyncedComposerDraftSync(deviceId, sessionKey)
      ? undefined : readSyncedComposerDraft(deviceId, sessionKey));
    const syncWithHost = async () => {
      if (localRead) await localRead;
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
          return;
        }
      }

      for (const attachmentId of [...pendingRemovedIdsRef.current]) {
        if (inFlightAddIdsRef.current.has(attachmentId) || skippedRewindRef.current.hostIds.has(attachmentId)) continue;
        if (
          cancelled ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner) ||
          scopeEpochRef.current !== epoch ||
          clearEpochRef.current !== clearEpochAtSync
        ) {
          return;
        }
        const removed = await flushAttachmentRemoval(deviceId, sessionKey, attachmentId);
        if (cancelled || scopeEpochRef.current !== epoch || clearEpochRef.current !== clearEpochAtSync
          || !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return;
        if (!removed) break;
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
        if (!parsed || parsed.sessionKey !== sessionKey) return;
        reconcileHostUploads(parsed);
        const scope = localDraftScopes.get(scopeKey);
        if (preserveDraft && !scope?.textEdit) {
          revisionRef.current = Math.max(revisionRef.current, parsed.revision);
          return;
        }
        if (parsed.draft) {
          const edit = scope?.textEdit;
          const unconfirmedSource = (edit && (edit !== editAtGet || (scope.submittedEdit && edit !== scope.submittedEdit))) ||
            isLocalDraftEcho(optionsRef.current.localDeviceId, parsed.draft.sourceDeviceId);
          applyRecord(deviceId, sessionKey, parsed.draft, 'hydrate', unconfirmedSource ? { textOrigin: null } : undefined);
        } else {
          if (parsed.revision < revisionRef.current || scope?.textEdit) return;
          if (
            parsed.clearedAt !== undefined &&
            revisionRef.current > 0 &&
            parsed.clearedAt !== lastClearedAtRef.current
          ) {
            applyCleared(deviceId, sessionKey, parsed.revision, undefined, parsed.clearedAt);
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
      function receive(pushDeviceId: string, event: ComposerDraftChangedEvent) {
        if (
          cancelled ||
          pushDeviceId !== deviceId ||
          event.sessionKey !== sessionKey ||
          scopeEpochRef.current !== epoch ||
          !authOwnerGeneration.isMobileAuthOwnerCurrent(owner)
        ) {
          return;
        }
        if (hydration && hydrationRef.current === hydration && localRead) {
          void localRead.then(() => receive(pushDeviceId, event));
          return;
        }
        reconcileHostUploads(event);
        if (event.op !== 'clear' && !event.draft) {
          if (event.revision >= revisionRef.current && event.revision > localClearRevisionRef.current) {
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
    flushPendingClearOnHost,
    flushTextNow,
    applyRecord,
    applyCleared,
    getPendingText,
    noteClearedAt,
    reconcileHostUploads,
    restorePendingText,
    flushAttachmentRemoval,
  ]);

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

  const cacheRewindAttachments = useCallback((files: RemoteSerializedAttachment[]) => {
    const { deviceId, sessionKey, paused, getCurrentText } = optionsRef.current;
    if (!deviceId || !sessionKey || paused || !files.length) return;
    if (hydrationRef.current) {
      hydrationRef.current.rewind = [...files];
      return;
    }
    persistLocalSnapshot(deviceId, sessionKey, getCurrentText(), cachedHostAttachmentsRef.current,
      revisionRef.current, Date.now(), { rewindAttachments: [...files] }, true);
  }, [persistLocalSnapshot]);

  const syncUploadedAttachment = useCallback(
    function submit(attachment: RemoteSerializedAttachment, queued?: LocalDraftHydration) {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      if (!draftUploadInput(attachment)) return;
      if (!optionsRef.current.connected || unsupportedDraftSyncDevices.has(targetDeviceId)) return;
      const hydration = hydrationRef.current;
      if (hydration) {
        (hydration.uploads ??= new Map()).set(attachment.id, () => submit(attachment, hydration));
        hydration.selection = [...optionsRef.current.getCurrentAttachments()];
        hydration.settled ??= hydration.read.then(() => Promise.allSettled(hydration.receipts ?? []));
        return { read: hydration.read, settled: hydration.settled };
      }

      const epoch = scopeEpochRef.current;
      const clearEpoch = clearEpochRef.current;
      const owner = authOwnerGeneration.getMobileAuthOwner();
      const updatedAt = Date.now();
      if (skippedRewindRef.current.hostIds.has(attachment.id)) return;
      pendingRemovedIdsRef.current.delete(attachment.id);
      if (skippedRewindRef.current.revision !== undefined) {
        persistLocalSnapshot(targetDeviceId, targetSessionKey, optionsRef.current.getCurrentText(),
          cachedHostAttachmentsRef.current, revisionRef.current, updatedAt, undefined, true);
      }
      inFlightAddIdsRef.current.add(attachment.id);
      const { takeStagedUpload, getCurrentAttachments } = optionsRef.current;
      const skipped = skippedRewindRef.current;
      const pending = inFlightAddIdsRef.current;
      const occupied = skipped.lastHostIds?.filter(id => skipped.hostIds.has(id)).length ?? skipped.hostIds.size;
      if (takeStagedUpload && occupied && occupied + new Set([
        ...cachedHostAttachmentsRef.current.map(file => file.id), ...pending,
      ]).size > COMPOSER_DRAFT_MAX_ATTACHMENTS) {
        retainDraftUploads(targetDeviceId, targetSessionKey, getCurrentAttachments(), takeStagedUpload, pending);
      }
      const receipt = (async () => {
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
          if (skipped.hostIds.has(attachment.id)) return;
          const res = await addDraftUpload(targetDeviceId, targetSessionKey, attachment, revisionRef.current, updatedAt);
          if (!authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) return;
          if (scopeEpochRef.current !== epoch || clearEpochRef.current !== clearEpoch) {
            if (res?.applied && occupied) {
              await readSyncedComposerDraft(targetDeviceId, targetSessionKey);
              if (authOwnerGeneration.isMobileAuthOwnerCurrent(owner)) settleDraftUpload(targetDeviceId, targetSessionKey, attachment, res);
            }
            return;
          }
          if (occupied && res?.draft && res.draft.sessionKey !== targetSessionKey) return;
          const stale = occupied && res && res.revision < revisionRef.current;
          const record = !stale && res && observeAttachmentReceipt(targetDeviceId, targetSessionKey, 'addAttachment', res);
          if (pendingRemovedIdsRef.current.has(attachment.id)) {
            if (res?.applied || skipped.lastHostIds?.includes(attachment.id)) {
              await flushAttachmentRemoval(targetDeviceId, targetSessionKey, attachment.id);
            } else if (res) {
              pendingRemovedIdsRef.current.delete(attachment.id);
              clearPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachment.id);
            }
            return;
          }
          if (stale || !res?.applied || skipped.hostIds.has(attachment.id)) return;
          if (record) {
            cachedHostAttachmentsRef.current = record.attachments.map((item) => ({ ...item }));
            persistLocalSnapshot(
              targetDeviceId,
              targetSessionKey,
              optionsRef.current.getCurrentText(),
              cachedHostAttachmentsRef.current,
              revisionRef.current,
              record.updatedAt,
            );
          }
          if (res.attachment && res.attachment.id === attachment.id && !skipped.hostIds.has(attachment.id)
            && !readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.localUploads?.some(u => u.id === attachment.id)) {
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
      if (queued) (queued.receipts ??= []).push(receipt);
    },
    [flushAttachmentRemoval, flushPendingClearOnHost, addDraftUpload, observeAttachmentReceipt, persistLocalSnapshot],
  );

  const syncRemovedAttachment = useCallback(
    (attachmentId: string) => {
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      if (hydrationRef.current) {
        retireHydrationAttachments(hydrationRef.current, new Set([attachmentId]));
        return;
      }
      if (removeCachedRewindAttachments(targetDeviceId, targetSessionKey, [attachmentId])) return;
      if (skippedRewindRef.current.hostIds.has(attachmentId)) return;
      const previous = cachedHostAttachmentsRef.current;
      const wasInFlight = inFlightAddIdsRef.current.has(attachmentId);
      const retained = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey)?.localUploads?.some(u => u.id === attachmentId);
      cachedHostAttachmentsRef.current = previous.filter((item) => item.id !== attachmentId);
      const wasSynced = cachedHostAttachmentsRef.current.length !== previous.length;
      if (wasSynced || wasInFlight || retained) {
        pendingRemovedIdsRef.current.add(attachmentId);
        recordPendingRemoteDraftAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
      }
      if (retained) return;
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
      if (wasSynced && !wasInFlight && optionsRef.current.connected) {
        void flushAttachmentRemoval(targetDeviceId, targetSessionKey, attachmentId);
      }
    },
    [flushAttachmentRemoval, persistLocalSnapshot],
  );

  const clearSyncedDraft = useCallback(
    function clearDraft(reason: ComposerDraftClearReason = 'manual') {
      if (applyingRemoteRef.current) return;
      const targetDeviceId = optionsRef.current.deviceId;
      const targetSessionKey = optionsRef.current.sessionKey;
      if (!targetDeviceId || !targetSessionKey || optionsRef.current.paused) return;
      const hydration = hydrationRef.current;
      if (hydration?.edit || hydration?.uploads || hydration?.rewind) {
        hydration.clear = () => clearDraft(reason);
        const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
        hydration.edit = stageDraftText(scope, '', revisionRef.current);
        hydration.uploads = undefined;
        hydration.rewind = undefined;
        return;
      }
      if (hydration) {
        detachActiveHydration(localDraftScopeKey(targetDeviceId, targetSessionKey), hydration);
      }
      hydrationRef.current = undefined;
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
      const skipped = skippedRewindRef.current;
      if (skipped.hostIds.size) {
        const entry = readSyncedComposerDraftSync(targetDeviceId, targetSessionKey);
        for (const id of inFlightAddIdsRef.current) skipped.hostIds.add(id);
        for (const file of entry?.attachments ?? []) skipped.hostIds.add(file.id);
        for (const file of entry?.localUploads ?? []) skipped.hostIds.add(file.id);
        for (const id of entry?.skippedHostAttachmentIds ?? []) skipped.hostIds.add(id);
        skipped.revision = revisionRef.current;
        skipped.preserveInput = false;
        cachedHostAttachmentsRef.current = [];
        inFlightAddIdsRef.current.clear();
        if (hasDraftText(entry)) {
          const scope = getOrCreateLocalDraftScope(localDraftScopeKey(targetDeviceId, targetSessionKey));
          pendingTextRef.current = stageDraftText(scope, '', revisionRef.current);
        }
        writeSyncedComposerDraft(targetDeviceId, targetSessionKey, {
          deviceId: targetDeviceId, sessionKey: targetSessionKey, text: '', attachments: [],
          revision: revisionRef.current, updatedAt: clearedAt, skippedHostAttachmentIds: [...skipped.hostIds],
          pendingRemovedAttachmentIds: entry?.pendingRemovedAttachmentIds,
          dirtyText: pendingTextRef.current ? true : undefined,
        }, { immediate: true });
        if (pendingTextRef.current) flushPendingText();
        return;
      }
      cachedHostAttachmentsRef.current = [];
      skippedRewindRef.current = { hostIds: new Set() };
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
      const flight = getPendingClearFlight(targetDeviceId, targetSessionKey);
      if (flight) flight.canConfirmByPush = !supersedesPendingClear;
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
    [flushPendingClearOnHost, flushPendingText, getPendingClearFlight, notifyLocalComposerClear],
  );

  return {
    syncText,
    cacheRewindAttachments,
    syncUploadedAttachment,
    syncRemovedAttachment,
    clearSyncedDraft,
    flushPendingText,
  };
}

type DraftPreviewAttachment = { id: string; category: string; path?: string; url?: string };

function draftImagePreviewUrl(attachment: DraftPreviewAttachment, rewindSessionId?: string) {
  if (isRewindAttachmentId(attachment.id)) return rewindImageUrl(attachment, rewindSessionId);
  return attachment.category === 'image' && attachment.url?.startsWith('cindy-media://blobs/')
    ? attachment.url : undefined;
}

export interface UseRemoteDraftImagePreviewsOptions {
  enabled: boolean;
  scopeKey: string;
  rewindSessionId?: string;
  attachments: readonly DraftPreviewAttachment[];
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
  }, [options.scopeKey, options.enabled, options.rewindSessionId]);

  useEffect(() => {
    if (!options.enabled) return;
    const epoch = epochRef.current;
    for (const attachment of options.attachments) {
      if (options.attachmentPreviews[attachment.id]) continue;
      const url = draftImagePreviewUrl(attachment, options.rewindSessionId);
      if (!url) continue;
      if (inFlightUrlsRef.current.get(attachment.id) === url) continue;
      inFlightUrlsRef.current.set(attachment.id, url);
      void resolvePreviewUrlRef
        .current(url)
        .then((resolvedUrl) => {
          if (epochRef.current !== epoch || !resolvedUrl) return;
          const stillPresent = attachmentsRef.current.some(
            (item) => item.id === attachment.id && draftImagePreviewUrl(item, options.rewindSessionId) === url,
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
  }, [options.attachments, options.attachmentPreviews, options.enabled, options.scopeKey, options.rewindSessionId]);
}
