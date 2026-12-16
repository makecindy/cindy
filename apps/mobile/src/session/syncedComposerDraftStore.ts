import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  ComposerDraftAttachment,
  ComposerDraftClearReason,
  ComposerDraftMutateResult,
} from '@cindy/device-link';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { isRewindAttachmentId, readCachedRewindAttachments } from '@/session/rewindAttachmentSource';
import {
  claimDraftUpload, confirmsDraftUpload, draftUploadAttachment, onDraftUploadExpiry,
  prepareDraftUploads, releaseDraftUpload, type DraftUpload,
} from './rewindDraftUploads';
import type { RemoteSerializedAttachment } from '@/session/types';

export interface PendingRemoteDraftClear {
  baseRevision?: number;
  clearedAt: number;
  reason: ComposerDraftClearReason;
  requiresAck?: true;
}

export interface SyncedComposerDraftCacheEntry {
  deviceId: string;
  sessionKey: string;
  text: string;
  attachments: ComposerDraftAttachment[];
  rewindAttachments?: RemoteSerializedAttachment[];
  localUploads?: DraftUpload[];
  skippedHostAttachmentIds?: string[];
  hostClearedAt?: number;
  revision: number;
  updatedAt: number;
  dirtyText?: boolean;
  pendingClear?: PendingRemoteDraftClear;
  pendingRemovedAttachmentIds?: string[];
}

const STORAGE_PREFIX = '@cindy/synced-composer-drafts:v1:';
const STORAGE_INDEX_PREFIX = '@cindy/synced-composer-drafts-index:v1:';
const PERSIST_DEBOUNCE_MS = 250;
const MAX_MEMORY_ENTRIES = 128;
const MAX_MUTATION_EPOCH_ENTRIES = 256;

const memoryCache = new Map<string, SyncedComposerDraftCacheEntry>();
const presenceByOwnerSession = new Map<string, Set<string>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const entryMutationEpochs = new Map<string, number>();
let mutationCounter = 0;
let mutationEpochFloor = 0;
const ownerIndexEdits = new Map<string, Map<string, boolean>>();
let storeResetEpoch = 0;

function trimMemoryCache(protectedKey?: string): void {
  if (memoryCache.size <= MAX_MEMORY_ENTRIES) return;
  for (const [key, entry] of [...memoryCache]) {
    if (memoryCache.size <= MAX_MEMORY_ENTRIES) break;
    if (
      key === protectedKey ||
      persistTimers.has(key) ||
      entry.localUploads?.length ||
      entry.dirtyText === true ||
      Boolean(entry.pendingClear) ||
      (entry.pendingRemovedAttachmentIds?.length ?? 0) > 0
    ) {
      continue;
    }
    memoryCache.delete(key);
  }
}

function trimMutationEpochs(protectedKey?: string): void {
  if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) return;
  for (const key of [...entryMutationEpochs.keys()]) {
    if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) break;
    if (key === protectedKey || persistTimers.has(key) || memoryCache.has(key)) continue;
    entryMutationEpochs.delete(key);
    mutationEpochFloor = ++mutationCounter;
  }
}

function readEntryMutationEpoch(cKey: string): number {
  return entryMutationEpochs.get(cKey) ?? mutationEpochFloor;
}

function subscribeMobileAuthOwnerSafe(listener: () => void): () => void {
  try {
    const subscribe = authOwnerGeneration.subscribeMobileAuthOwner;
    return typeof subscribe === 'function' ? subscribe(listener) : () => {};
  } catch {
    return () => {};
  }
}

function currentAccountKey(): string {
  try {
    return authOwnerGeneration.getMobileAuthOwner().accountKey;
  } catch {
    return '';
  }
}

function makeCacheKey(accountKey: string, deviceId: string, sessionKey: string): string {
  return `${accountKey}\u0000${deviceId}\u0000${sessionKey}`;
}

function makeStorageKey(accountKey: string, deviceId: string, sessionKey: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(accountKey)}:${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionKey)}`;
}

function makeIndexStorageKey(accountKey: string): string {
  return `${STORAGE_INDEX_PREFIX}${encodeURIComponent(accountKey)}`;
}

function makePresenceKey(accountKey: string, sessionKey: string): string {
  return `${accountKey}\u0000${sessionKey}`;
}

function hasVisibleDraftContent(entry: SyncedComposerDraftCacheEntry | undefined): boolean {
  if (!entry) return false;
  return entry.text.trim().length > 0 || entry.attachments.length > 0 || !!entry.rewindAttachments?.length || !!entry.localUploads?.length;
}

function hasRetainedEntryState(entry: SyncedComposerDraftCacheEntry | undefined): boolean {
  if (!entry) return false;
  return (
    hasVisibleDraftContent(entry) ||
    Boolean(entry.pendingClear) ||
    entry.dirtyText === true ||
    (entry.skippedHostAttachmentIds?.length ?? 0) > 0 ||
    (entry.pendingRemovedAttachmentIds?.length ?? 0) > 0
  );
}

function updatePresenceIndex(
  accountKey: string,
  deviceId: string,
  sessionKey: string,
  entry: SyncedComposerDraftCacheEntry | undefined,
): void {
  const pKey = makePresenceKey(accountKey, sessionKey);
  if (hasVisibleDraftContent(entry)) {
    let devices = presenceByOwnerSession.get(pKey);
    if (!devices) {
      devices = new Set();
      presenceByOwnerSession.set(pKey, devices);
    }
    devices.add(deviceId);
  } else {
    const devices = presenceByOwnerSession.get(pKey);
    devices?.delete(deviceId);
    if (devices && devices.size === 0) presenceByOwnerSession.delete(pKey);
  }
}

function readAttachmentIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function visibleDraftEntry(entry: SyncedComposerDraftCacheEntry) {
  const skipped = entry.skippedHostAttachmentIds;
  if (!skipped?.length) return entry;
  return { ...entry, attachments: entry.attachments.filter(item =>
    !skipped.includes(item.id) && !entry.pendingRemovedAttachmentIds?.includes(item.id)) };
}

function parseStoredEntry(raw: string | null): SyncedComposerDraftCacheEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncedComposerDraftCacheEntry>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.sessionKey !== 'string' ||
      typeof parsed.text !== 'string'
    ) {
      return null;
    }
    const pendingRemovedAttachmentIds = readAttachmentIds(parsed.pendingRemovedAttachmentIds);
    const skippedHostAttachmentIds = readAttachmentIds(parsed.skippedHostAttachmentIds);
    const rewindAttachments = readCachedRewindAttachments(parsed.rewindAttachments, parsed.sessionKey);
    return visibleDraftEntry({
      deviceId: parsed.deviceId,
      sessionKey: parsed.sessionKey,
      text: parsed.text,
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
      ...(skippedHostAttachmentIds?.length && Array.isArray(parsed.localUploads)
        ? { localUploads: parsed.localUploads.filter(item => item && typeof item.id === 'string') } : {}),
      ...(skippedHostAttachmentIds?.length ? { skippedHostAttachmentIds } : {}),
      ...(rewindAttachments.length ? { rewindAttachments } : {}),
      ...(rewindAttachments.length && Number.isFinite(parsed.hostClearedAt) ? { hostClearedAt: parsed.hostClearedAt } : {}),
      revision:
        typeof parsed.revision === 'number' && Number.isFinite(parsed.revision)
          ? parsed.revision
          : 0,
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
      ...(parsed.dirtyText === true ? { dirtyText: true } : {}),
      ...(parsed.pendingClear &&
      typeof parsed.pendingClear === 'object' &&
      typeof parsed.pendingClear.clearedAt === 'number'
        ? {
            pendingClear: {
              ...(typeof parsed.pendingClear.baseRevision === 'number'
                ? { baseRevision: parsed.pendingClear.baseRevision }
                : {}),
              clearedAt: parsed.pendingClear.clearedAt,
              reason: parsed.pendingClear.reason ?? 'manual',
              ...(parsed.pendingClear.requiresAck === true ? { requiresAck: true as const } : {}),
            },
          }
        : {}),
      ...(pendingRemovedAttachmentIds && pendingRemovedAttachmentIds.length > 0
        ? { pendingRemovedAttachmentIds }
        : {}),
    });
  } catch {
    return null;
  }
}

async function trackKeyInOwnerIndex(
  accountKey: string,
  deviceId: string,
  sessionKey: string,
  present: boolean,
): Promise<void> {
  const member = `${deviceId}\u0000${sessionKey}`;
  const pending = ownerIndexEdits.get(accountKey);
  if (pending) {
    pending.set(member, present);
    return;
  }
  const idxKey = makeIndexStorageKey(accountKey);
  const edits = new Map([[member, present]]);
  ownerIndexEdits.set(accountKey, edits);
  while (edits.size) {
    const batch = new Map(edits);
    edits.clear();
    try {
      const raw = await AsyncStorage.getItem(idxKey);
      const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
      const set = new Set(Array.isArray(list) ? list : []);
      let changed = false;
      for (const [key, keep] of batch) {
        if (set.has(key) === keep) continue;
        if (keep) set.add(key);
        else set.delete(key);
        changed = true;
      }
      if (changed) await AsyncStorage.setItem(idxKey, JSON.stringify([...set]));
    } catch {
    }
  }
  ownerIndexEdits.delete(accountKey);
}

function flushEntryToStorage(
  accountKey: string,
  deviceId: string,
  sessionKey: string,
  entry: SyncedComposerDraftCacheEntry | undefined,
): void {
  const sKey = makeStorageKey(accountKey, deviceId, sessionKey);
  if (!hasRetainedEntryState(entry)) {
    void AsyncStorage.removeItem(sKey).catch(() => undefined);
    void trackKeyInOwnerIndex(accountKey, deviceId, sessionKey, false);
    return;
  }
  void AsyncStorage.setItem(sKey, JSON.stringify(entry)).catch(() => undefined);
  void trackKeyInOwnerIndex(accountKey, deviceId, sessionKey, true);
}

subscribeMobileAuthOwnerSafe(() => {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  memoryCache.clear();
  presenceByOwnerSession.clear();
  entryMutationEpochs.clear();
  storeResetEpoch += 1;
});

export function readSyncedComposerDraftSync(
  deviceId: string,
  sessionKey: string,
): SyncedComposerDraftCacheEntry | undefined {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return undefined;
  const entry = memoryCache.get(makeCacheKey(accountKey, deviceId, sessionKey));
  if (entry?.localUploads?.some(upload => upload.expiresAt <= Date.now())) return pruneDraftUploads(entry);
  return entry;
}

export async function readSyncedComposerDraft(
  deviceId: string,
  sessionKey: string,
): Promise<SyncedComposerDraftCacheEntry | undefined> {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return undefined;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (cached) return cached;
  const resetEpochAtRead = storeResetEpoch;
  const entryEpochAtRead = readEntryMutationEpoch(cKey);
  try {
    const raw = await AsyncStorage.getItem(makeStorageKey(accountKey, deviceId, sessionKey));
    const parsed = parseStoredEntry(raw);
    if (parsed?.localUploads?.length) await prepareDraftUploads();
    if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
      return undefined;
    }
    const current = memoryCache.get(cKey);
    if (current || readEntryMutationEpoch(cKey) !== entryEpochAtRead) {
      return current;
    }
    if (!parsed || parsed.deviceId !== deviceId || parsed.sessionKey !== sessionKey) return undefined;
    memoryCache.delete(cKey);
    memoryCache.set(cKey, parsed);
    trimMemoryCache(cKey);
    updatePresenceIndex(accountKey, deviceId, sessionKey, parsed);
    return parsed.localUploads?.length ? pruneDraftUploads(parsed) : parsed;
  } catch {
    return undefined;
  }
}

type UploadChange = (device: string, session: string, changes: ReadonlyMap<string, ComposerDraftAttachment | undefined>) => void;
const uploadListeners = new Set<UploadChange>();

export function subscribeDraftUploads(listener: UploadChange) {
  uploadListeners.add(listener);
  return () => { uploadListeners.delete(listener); };
}

function pruneDraftUploads(entry: SyncedComposerDraftCacheEntry): SyncedComposerDraftCacheEntry | undefined {
  const { deviceId, sessionKey } = entry;
  const scope = makeCacheKey(currentAccountKey(), deviceId, sessionKey);
  const missing = entry.localUploads?.filter(upload => !draftUploadAttachment(scope, upload));
  if (missing?.length) {
    retireDraftUploads(deviceId, sessionKey, missing.map(upload => upload.id));
    return memoryCache.get(scope);
  }
  return entry;
}

onDraftUploadExpiry(() => {
  for (const entry of [...memoryCache.values()]) {
    if (entry.localUploads?.length) pruneDraftUploads(entry);
  }
});

export function hasStashedRewindAttachments(
  deviceId: string | null | undefined, sessionKey: string, files: readonly RemoteSerializedAttachment[],
) {
  if (files.some(file => isRewindAttachmentId(file.id))) return true;
  if (!deviceId || !files.length) return false;
  const cached = memoryCache.get(makeCacheKey(currentAccountKey(), deviceId, sessionKey));
  const skipped = cached?.skippedHostAttachmentIds;
  if (!cached || !skipped?.length) return false;
  return files.some(({ id }) => skipped.includes(id) || cached.localUploads?.some(file => file.id === id)
    || cached.attachments.some(file => file.id === id));
}

export function orderReplacementAttachments<T extends { id: string }>(
  previous: SyncedComposerDraftCacheEntry | undefined,
  files: T[],
  selection: readonly RemoteSerializedAttachment[] = [],
) {
  if (!previous?.skippedHostAttachmentIds?.length || files.length < 2) return files;
  const saved = previous.attachments.map(file => file.id);
  for (const file of previous.localUploads ?? []) saved.splice(file.position, 0, file.id);
  const order = new Set([...selection.map(file => file.id), ...saved]);
  const positions = new Map([...order].map((id, index) => [id, index]));
  return [...files].sort((a, b) => (positions.get(a.id) ?? order.size) - (positions.get(b.id) ?? order.size));
}

export function retainDraftUploads(
  deviceId: string, sessionKey: string, current: readonly RemoteSerializedAttachment[],
  take: (id: string, claim: (uri: string) => boolean) => void, pending: Set<string>, heldSince?: number,
) {
  const entry = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!entry?.skippedHostAttachmentIds?.length) return;
  const scope = makeCacheKey(currentAccountKey(), deviceId, sessionKey);
  const uploads = [...entry.localUploads ?? []];
  current.forEach((item, position) => {
    if (!pending.has(item.id) || uploads.some(u => u.id === item.id) || entry.attachments.some(a => a.id === item.id)) return;
    take(item.id, uri => {
      const upload = claimDraftUpload(scope, item, position, uri, heldSince);
      if (!upload) return false;
      uploads.push(upload);
      return true;
    });
  });
  if (uploads.length) {
    writeSyncedComposerDraft(deviceId, sessionKey, { ...entry, localUploads: uploads }, { immediate: true, selection: current });
  }
}

export function localDraftAttachment(deviceId: string, sessionKey: string, id: string) {
  const upload = readSyncedComposerDraftSync(deviceId, sessionKey)?.localUploads?.find(item => item.id === id);
  return upload && draftUploadAttachment(makeCacheKey(currentAccountKey(), deviceId, sessionKey), upload);
}

export function settleDraftUpload(
  deviceId: string, sessionKey: string, file: RemoteSerializedAttachment, result: ComposerDraftMutateResult,
  selection?: readonly RemoteSerializedAttachment[],
) {
  const entry = readSyncedComposerDraftSync(deviceId, sessionKey);
  const upload = entry?.localUploads?.find(item => item.id === file.id);
  const { draft } = result;
  if ((!upload && !selection) || (upload && upload.expiresAt <= Date.now()) || draft?.sessionKey !== sessionKey
    || entry?.pendingClear || entry?.pendingRemovedAttachmentIds?.includes(file.id) || entry?.skippedHostAttachmentIds?.includes(file.id)
    || draft.revision < (entry?.revision ?? 0) || !draft.attachments.some(item => confirmsDraftUpload(upload ?? file, item))) return;
  writeSyncedComposerDraft(deviceId, sessionKey, {
    deviceId, sessionKey, text: draft.text, ...entry, revision: draft.revision, attachments: draft.attachments,
    updatedAt: Math.max(entry?.updatedAt ?? 0, draft.updatedAt),
  }, { immediate: true, selection });
}

export function captureReplacementDraft(deviceId: string, sessionKey: string, files: readonly RemoteSerializedAttachment[]) {
  const draft = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!draft?.skippedHostAttachmentIds?.length) return;
  return { replacementIds: files.map(file => file.id), replacementTextAt: draft.text ? draft.updatedAt : undefined };
}

export function retireDraftUploads(
  deviceId: string, sessionKey: string, ids: readonly string[],
  sent?: { text: string; updatedAt: number; sentAt: number; maxUpdatedAt?: boolean },
) {
  const entry = memoryCache.get(makeCacheKey(currentAccountKey(), deviceId, sessionKey));
  if (!entry?.skippedHostAttachmentIds?.length) return;
  const clearText = sent && sent.text && entry.text === sent.text
    && (sent.maxUpdatedAt ? entry.updatedAt <= sent.updatedAt : entry.updatedAt === sent.updatedAt);
  if (!ids.length && !clearText) return;
  writeSyncedComposerDraft(deviceId, sessionKey, {
    ...entry, ...retiredUploadFields(entry, ids),
    ...(clearText ? { text: '', updatedAt: Math.max(entry.updatedAt, sent.sentAt), dirtyText: true } : {}),
  }, { immediate: true });
}

function retiredUploadFields(entry: SyncedComposerDraftCacheEntry, ids: readonly string[]) {
  return {
    localUploads: entry.localUploads?.filter(item => !ids.includes(item.id)),
    skippedHostAttachmentIds: [...new Set([...entry.skippedHostAttachmentIds ?? [], ...ids])],
  };
}

export function writeSyncedComposerDraft(
  deviceId: string,
  sessionKey: string,
  entry: SyncedComposerDraftCacheEntry | null,
  options?: { immediate?: boolean; selection?: readonly RemoteSerializedAttachment[] },
): void {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return;
  if (entry) entry = visibleDraftEntry(entry);
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  const prior = memoryCache.get(cKey);
  const previous = prior?.localUploads;
  if (entry?.skippedHostAttachmentIds?.length) {
    const updatedAt = prior?.skippedHostAttachmentIds?.length && prior.text === entry.text ? prior.updatedAt : entry.updatedAt;
    const { localUploads = [], attachments } = entry;
    const uploads = localUploads.filter(upload => !attachments.some(file => confirmsDraftUpload(upload, file)));
    const host = attachments.filter(file => !uploads.some(upload => upload.id === file.id));
    const ordered = orderReplacementAttachments(prior, [...host, ...uploads], options?.selection);
    const local: DraftUpload[] = [];
    const confirmed: ComposerDraftAttachment[] = [];
    ordered.forEach((file, position) => {
      if ('addedAt' in file) confirmed.push(file);
      else local.push({ ...file, position });
    });
    entry = { ...entry, updatedAt, localUploads: local.length ? local : undefined, attachments: confirmed };
  }
  const released = previous?.filter(upload => !entry?.localUploads?.some(
    kept => kept.id === upload.id && kept.expiresAt === upload.expiresAt,
  ));
  entryMutationEpochs.delete(cKey);
  entryMutationEpochs.set(cKey, ++mutationCounter);
  trimMutationEpochs(cKey);
  const prevTimer = persistTimers.get(cKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    persistTimers.delete(cKey);
  }
  if (released?.length) {
    for (const upload of released) releaseDraftUpload(cKey, upload);
  }
  if (!entry || !hasRetainedEntryState(entry)) {
    memoryCache.delete(cKey);
    updatePresenceIndex(accountKey, deviceId, sessionKey, undefined);
    flushEntryToStorage(accountKey, deviceId, sessionKey, undefined);
    return;
  }
  memoryCache.delete(cKey);
  memoryCache.set(cKey, entry);
  updatePresenceIndex(accountKey, deviceId, sessionKey, entry);
  if (options?.immediate || previous?.length || entry.localUploads?.length) {
    flushEntryToStorage(accountKey, deviceId, sessionKey, entry);
    const changes = new Map<string, ComposerDraftAttachment | undefined>();
    const skipped = new Set(prior?.skippedHostAttachmentIds);
    for (const id of entry.skippedHostAttachmentIds ?? []) {
      if (!skipped.has(id)) changes.set(id, undefined);
    }
    for (const upload of released ?? []) {
      changes.set(upload.id, entry.attachments.find(item => confirmsDraftUpload(upload, item)));
    }
    if (changes.size) for (const listener of uploadListeners) listener(deviceId, sessionKey, changes);
    trimMemoryCache(cKey);
    return;
  }
  const timer = setTimeout(() => {
    persistTimers.delete(cKey);
    const latest = memoryCache.get(cKey);
    flushEntryToStorage(accountKey, deviceId, sessionKey, latest);
  }, PERSIST_DEBOUNCE_MS);
  persistTimers.set(cKey, timer);
  trimMemoryCache(cKey);
}

export function removeCachedRewindAttachments(
  deviceId: string,
  sessionKey: string,
  ids: readonly string[],
): boolean {
  const current = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!current?.rewindAttachments?.length) return false;
  const remaining = current.rewindAttachments.filter(item => !ids.includes(item.id));
  if (remaining.length === current.rewindAttachments.length) return false;
  writeSyncedComposerDraft(deviceId, sessionKey, {
    ...current, rewindAttachments: remaining.length ? remaining : undefined,
  }, { immediate: true });
  return true;
}

export function recordPendingRemoteDraftClear(
  deviceId: string,
  sessionKey: string,
  info: PendingRemoteDraftClear,
): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    {
      deviceId,
      sessionKey,
      text: '',
      attachments: [],
      revision: prev?.revision ?? info.baseRevision ?? 0,
      updatedAt: info.clearedAt,
      pendingClear: info,
    },
    { immediate: true },
  );
}

export function rewindClearReceipt(
  entry: SyncedComposerDraftCacheEntry | undefined, revision: number, clearedAt?: number,
) {
  if (!entry?.rewindAttachments?.length || revision < entry.revision) return;
  if (revision === entry.revision && (clearedAt === undefined || clearedAt === entry.hostClearedAt)) return;
  return { revision, hostClearedAt: clearedAt };
}

export function recordDraftClearProgress(entry: SyncedComposerDraftCacheEntry | undefined, revision: number, clearedAt?: number) {
  if (!entry || entry.pendingClear) return;
  const receipt = rewindClearReceipt(entry, revision, clearedAt);
  if (!receipt && !(entry.dirtyText && revision > entry.revision)) return;
  writeSyncedComposerDraft(entry.deviceId, entry.sessionKey, { ...entry, revision, ...receipt }, { immediate: true });
}

export function recordPendingRemoteDraftAttachmentRemoval(
  deviceId: string,
  sessionKey: string,
  attachmentId: string,
): void {
  if (!attachmentId) return;
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  const ids = new Set(prev?.pendingRemovedAttachmentIds ?? []);
  ids.add(attachmentId);
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    {
      ...prev,
      deviceId,
      sessionKey,
      text: prev?.text ?? '',
      attachments: (prev?.attachments ?? []).filter((item) => item.id !== attachmentId),
      ...(prev?.localUploads?.some(file => file.id === attachmentId) ? retiredUploadFields(prev, [attachmentId]) : {}),
      revision: prev?.revision ?? 0,
      updatedAt: Date.now(),
      pendingRemovedAttachmentIds: [...ids],
    },
    { immediate: true },
  );
}

export function clearPendingRemoteDraftAttachmentRemoval(
  deviceId: string,
  sessionKey: string,
  attachmentId: string,
  receipt?: ComposerDraftMutateResult,
): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!prev?.pendingRemovedAttachmentIds?.includes(attachmentId)) return;
  const remaining = prev.pendingRemovedAttachmentIds.filter((id) => id !== attachmentId);
  const next: SyncedComposerDraftCacheEntry = {
    ...prev,
    pendingRemovedAttachmentIds: remaining.length ? remaining : undefined,
    ...(receipt?.applied && !receipt.draft ? rewindClearReceipt(prev, receipt.revision, receipt.clearedAt) : undefined),
  };
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    hasRetainedEntryState(next) ? next : null,
    { immediate: true },
  );
}

export function hasSyncedComposerDraftSync(sessionKey: string, deviceId?: string): boolean {
  const accountKey = currentAccountKey();
  if (!accountKey || !sessionKey) return false;
  if (deviceId) {
    return hasVisibleDraftContent(readSyncedComposerDraftSync(deviceId, sessionKey));
  }
  const devices = presenceByOwnerSession.get(makePresenceKey(accountKey, sessionKey));
  return Boolean(devices && devices.size > 0);
}

export async function hasSyncedComposerDraft(
  sessionKey: string,
  deviceId?: string,
): Promise<boolean> {
  if (hasSyncedComposerDraftSync(sessionKey, deviceId)) return true;
  const accountKey = currentAccountKey();
  if (!accountKey || !sessionKey) return false;
  if (deviceId) {
    const entry = await readSyncedComposerDraft(deviceId, sessionKey);
    return hasVisibleDraftContent(entry);
  }
  try {
    const raw = await AsyncStorage.getItem(makeIndexStorageKey(accountKey));
    if (!raw || currentAccountKey() !== accountKey) return false;
    const members = JSON.parse(raw) as unknown;
    if (!Array.isArray(members)) return false;
    for (const member of members) {
      if (typeof member !== 'string') continue;
      const sep = member.indexOf('\u0000');
      if (sep <= 0) continue;
      const memberDevice = member.slice(0, sep);
      const memberSession = member.slice(sep + 1);
      if (memberSession !== sessionKey) continue;
      const entry = await readSyncedComposerDraft(memberDevice, memberSession);
      if (hasVisibleDraftContent(entry)) return true;
    }
  } catch {
  }
  return false;
}

export function resetSyncedComposerDraftStoreForTest(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  memoryCache.clear();
  presenceByOwnerSession.clear();
  entryMutationEpochs.clear();
  storeResetEpoch += 1;
}
