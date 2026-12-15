import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  ComposerDraftAttachment,
  ComposerDraftClearReason,
  ComposerDraftMutateResult,
} from '@cindy/device-link';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { readCachedRewindAttachments } from '@/session/rewindAttachmentSource';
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
  return entry.text.trim().length > 0 || entry.attachments.length > 0 || !!entry.rewindAttachments?.length;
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
  return { ...entry, attachments: entry.attachments.filter(item => !skipped.includes(item.id)) };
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
  return memoryCache.get(makeCacheKey(accountKey, deviceId, sessionKey));
}

export async function readSyncedComposerDraft(
  deviceId: string,
  sessionKey: string,
): Promise<SyncedComposerDraftCacheEntry | undefined> {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return undefined;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  const cached = memoryCache.get(cKey);
  if (cached) return cached;
  const resetEpochAtRead = storeResetEpoch;
  const entryEpochAtRead = readEntryMutationEpoch(cKey);
  try {
    const raw = await AsyncStorage.getItem(makeStorageKey(accountKey, deviceId, sessionKey));
    if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
      return undefined;
    }
    const current = memoryCache.get(cKey);
    if (current || readEntryMutationEpoch(cKey) !== entryEpochAtRead) {
      return current;
    }
    const parsed = parseStoredEntry(raw);
    if (!parsed || parsed.deviceId !== deviceId || parsed.sessionKey !== sessionKey) return undefined;
    memoryCache.delete(cKey);
    memoryCache.set(cKey, parsed);
    trimMemoryCache(cKey);
    updatePresenceIndex(accountKey, deviceId, sessionKey, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export function writeSyncedComposerDraft(
  deviceId: string,
  sessionKey: string,
  entry: SyncedComposerDraftCacheEntry | null,
  options?: { immediate?: boolean },
): void {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return;
  if (entry) entry = visibleDraftEntry(entry);
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  entryMutationEpochs.delete(cKey);
  entryMutationEpochs.set(cKey, ++mutationCounter);
  trimMutationEpochs(cKey);
  const prevTimer = persistTimers.get(cKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    persistTimers.delete(cKey);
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
  if (options?.immediate) {
    flushEntryToStorage(accountKey, deviceId, sessionKey, entry);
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

export function clearPendingRemoteDraftClear(deviceId: string, sessionKey: string): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!prev?.pendingClear) return;
  const next: SyncedComposerDraftCacheEntry = {
    ...prev,
    pendingClear: undefined,
  };
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    hasRetainedEntryState(next) ? next : null,
    { immediate: true },
  );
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
  };
  if (prev.rewindAttachments?.length && receipt?.applied && !receipt.draft && receipt.revision >= prev.revision) {
    next.revision = receipt.revision;
    next.hostClearedAt = receipt.clearedAt;
  }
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
    return hasVisibleDraftContent(memoryCache.get(makeCacheKey(accountKey, deviceId, sessionKey)));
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
