import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  ComposerDraftAttachment,
  ComposerDraftClearReason,
} from '@cindy/device-link';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';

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
const activeObserverCounts = new Map<string, number>();
const observedRevisions = new Map<string, number>();
const evictedKeys = new Set<string>();
const pendingEvictedTextEdits = new Map<string, { text: string; updatedAt: number; observedRevision: number }>();
const pendingDiskMerges = new Map<string, Promise<void>>();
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
    if (observedRevisions.has(key)) evictedKeys.add(key);
  }
}

function trimMutationEpochs(protectedKey?: string): void {
  if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) return;
  for (const key of [...entryMutationEpochs.keys()]) {
    if (entryMutationEpochs.size <= MAX_MUTATION_EPOCH_ENTRIES) break;
    if (key === protectedKey || persistTimers.has(key) || memoryCache.has(key) || pendingDiskMerges.has(key)) continue;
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
  return entry.text.trim().length > 0 || entry.attachments.length > 0;
}

function hasRetainedEntryState(entry: SyncedComposerDraftCacheEntry | undefined): boolean {
  if (!entry) return false;
  return (
    hasVisibleDraftContent(entry) ||
    Boolean(entry.pendingClear) ||
    entry.dirtyText === true ||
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
    const pendingRemovedAttachmentIds = Array.isArray(parsed.pendingRemovedAttachmentIds)
      ? [
          ...new Set(
            parsed.pendingRemovedAttachmentIds.filter(
              (item): item is string => typeof item === 'string' && item.length > 0,
            ),
          ),
        ]
      : undefined;
    return {
      deviceId: parsed.deviceId,
      sessionKey: parsed.sessionKey,
      text: parsed.text,
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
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
    };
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
  activeObserverCounts.clear();
  observedRevisions.clear();
  evictedKeys.clear();
  pendingEvictedTextEdits.clear();
  pendingDiskMerges.clear();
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
  const resetEpochAtStart = storeResetEpoch;
  const pendingMerge = pendingDiskMerges.get(cKey);
  if (pendingMerge) {
    await pendingMerge;
    if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtStart) {
      return undefined;
    }
  }
  const cached = memoryCache.get(cKey);
  if (cached) return cached;
  const resetEpochAtRead = storeResetEpoch;
  const entryEpochAtRead = readEntryMutationEpoch(cKey);
  try {
    const raw = await AsyncStorage.getItem(makeStorageKey(accountKey, deviceId, sessionKey));
    if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
      return undefined;
    }
    const latePendingMerge = pendingDiskMerges.get(cKey);
    if (latePendingMerge) {
      await latePendingMerge;
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return undefined;
      }
    }
    const current = memoryCache.get(cKey);
    if (current || readEntryMutationEpoch(cKey) !== entryEpochAtRead) {
      return current;
    }
    const parsed = parseStoredEntry(raw);
    if (!parsed) return undefined;
    evictedKeys.delete(cKey);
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
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  evictedKeys.delete(cKey);
  pendingEvictedTextEdits.delete(cKey);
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

export function retainSyncedComposerDraftObserver(
  deviceId: string,
  sessionKey: string,
): () => void {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return () => undefined;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  const resetEpochAtRetain = storeResetEpoch;
  activeObserverCounts.set(cKey, (activeObserverCounts.get(cKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (storeResetEpoch !== resetEpochAtRetain) return;
    const next = (activeObserverCounts.get(cKey) ?? 0) - 1;
    if (next > 0) {
      activeObserverCounts.set(cKey, next);
      return;
    }
    activeObserverCounts.delete(cKey);
    observedRevisions.delete(cKey);
    evictedKeys.delete(cKey);
    pendingEvictedTextEdits.delete(cKey);
  };
}

export function markSyncedComposerDraftObserved(
  deviceId: string,
  sessionKey: string,
  revision: number,
): void {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  if ((activeObserverCounts.get(cKey) ?? 0) <= 0) return;
  const nextRevision = Number.isFinite(revision) && revision >= 0 ? revision : 0;
  const prevRevision = observedRevisions.get(cKey) ?? 0;
  observedRevisions.delete(cKey);
  observedRevisions.set(cKey, Math.max(prevRevision, nextRevision));
  while (observedRevisions.size > MAX_MEMORY_ENTRIES) {
    const oldest = observedRevisions.keys().next().value;
    if (oldest === undefined) break;
    observedRevisions.delete(oldest);
    evictedKeys.delete(oldest);
  }
}

export function isSyncedComposerDraftObserved(
  deviceId: string,
  sessionKey: string,
): boolean {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return false;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  return (activeObserverCounts.get(cKey) ?? 0) > 0 && observedRevisions.has(cKey);
}

export function forgetObservedSyncedComposerDraft(
  deviceId: string,
  sessionKey: string,
): void {
  const accountKey = currentAccountKey();
  if (!accountKey || !deviceId || !sessionKey) return;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  observedRevisions.delete(cKey);
  evictedKeys.delete(cKey);
  pendingEvictedTextEdits.delete(cKey);
}

export function recordPendingLocalDraftText(
  deviceId: string,
  sessionKey: string,
  text: string,
): void {
  if (!deviceId || !sessionKey) return;
  const accountKey = currentAccountKey();
  if (!accountKey) return;
  const cKey = makeCacheKey(accountKey, deviceId, sessionKey);
  if ((activeObserverCounts.get(cKey) ?? 0) <= 0) return;
  const observedRevision = observedRevisions.get(cKey);
  if (observedRevision === undefined) return;
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!prev && evictedKeys.has(cKey)) {
    const previousPending = pendingEvictedTextEdits.get(cKey);
    pendingEvictedTextEdits.set(cKey, {
      text,
      updatedAt: Math.max(Date.now(), (previousPending?.updatedAt ?? 0) + 1),
      observedRevision: Math.max(observedRevision, previousPending?.observedRevision ?? 0),
    });
    if (pendingDiskMerges.has(cKey)) return;
    const resetEpochAtStart = storeResetEpoch;
    const entryEpochAtStart = readEntryMutationEpoch(cKey);
    const mergePromise = Promise.resolve().then(async () => {
      try {
        const raw = await AsyncStorage.getItem(makeStorageKey(accountKey, deviceId, sessionKey));
        if (
          currentAccountKey() !== accountKey ||
          storeResetEpoch !== resetEpochAtStart ||
          readEntryMutationEpoch(cKey) !== entryEpochAtStart
        ) {
          return;
        }
        const latest = pendingEvictedTextEdits.get(cKey);
        if (!latest) return;
        const stored = parseStoredEntry(raw);
        writeSyncedComposerDraft(
          deviceId,
          sessionKey,
          {
            deviceId,
            sessionKey,
            text: latest.text,
            attachments: stored?.attachments ?? [],
            revision: Math.max(stored?.revision ?? 0, latest.observedRevision),
            updatedAt: Math.max(latest.updatedAt, (stored?.updatedAt ?? 0) + 1),
            dirtyText: true,
            ...(stored?.pendingClear ? { pendingClear: stored.pendingClear } : {}),
            ...(stored?.pendingRemovedAttachmentIds?.length
              ? { pendingRemovedAttachmentIds: stored.pendingRemovedAttachmentIds }
              : {}),
          },
          { immediate: true },
        );
      } catch {
      } finally {
        if (pendingDiskMerges.get(cKey) === mergePromise) {
          pendingDiskMerges.delete(cKey);
        }
        pendingEvictedTextEdits.delete(cKey);
      }
    });
    pendingDiskMerges.set(cKey, mergePromise);
    return;
  }
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    {
      deviceId,
      sessionKey,
      text,
      attachments: prev?.attachments ?? [],
      revision: Math.max(prev?.revision ?? 0, observedRevision),
      updatedAt: Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1),
      dirtyText: true,
      ...(prev?.pendingClear ? { pendingClear: prev.pendingClear } : {}),
      ...(prev?.pendingRemovedAttachmentIds?.length
        ? { pendingRemovedAttachmentIds: prev.pendingRemovedAttachmentIds }
        : {}),
    },
    { immediate: true },
  );
}

export function preserveRecoveredLocalDraft(
  deviceId: string,
  sessionKey: string,
  text: string,
  recoveredSendAt: number | undefined,
  draftEditedAt?: number,
): void {
  if (recoveredSendAt === undefined && draftEditedAt === undefined) return;
  const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!cached || cached.attachments.length > 0) return;
  if (!cached.pendingClear && (!cached.dirtyText || draftEditedAt === undefined)) return;
  const updatedAt = Math.max(recoveredSendAt ?? 0, draftEditedAt ?? 0);
  if ((cached.pendingClear?.clearedAt ?? 0) >= updatedAt || cached.updatedAt >= updatedAt ||
    (draftEditedAt === undefined && (cached.dirtyText || cached.text.trim()))) return;
  writeSyncedComposerDraft(deviceId, sessionKey, {
    ...cached,
    text,
    dirtyText: true,
    updatedAt,
  }, { immediate: true });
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
      deviceId,
      sessionKey,
      text: prev?.text ?? '',
      attachments: (prev?.attachments ?? []).filter((item) => item.id !== attachmentId),
      revision: prev?.revision ?? 0,
      updatedAt: Date.now(),
      ...(prev?.dirtyText ? { dirtyText: true } : {}),
      ...(prev?.pendingClear ? { pendingClear: prev.pendingClear } : {}),
      pendingRemovedAttachmentIds: [...ids],
    },
    { immediate: true },
  );
}

export function clearPendingRemoteDraftAttachmentRemoval(
  deviceId: string,
  sessionKey: string,
  attachmentId: string,
): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!prev?.pendingRemovedAttachmentIds?.length) return;
  const remaining = prev.pendingRemovedAttachmentIds.filter((id) => id !== attachmentId);
  const next: SyncedComposerDraftCacheEntry = {
    ...prev,
    ...(remaining.length > 0
      ? { pendingRemovedAttachmentIds: remaining }
      : { pendingRemovedAttachmentIds: undefined }),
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
  activeObserverCounts.clear();
  observedRevisions.clear();
  evictedKeys.clear();
  pendingEvictedTextEdits.clear();
  pendingDiskMerges.clear();
  presenceByOwnerSession.clear();
  entryMutationEpochs.clear();
  storeResetEpoch += 1;
}
