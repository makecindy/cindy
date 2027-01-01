import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftAttachment,
  type ComposerDraftClearReason,
} from '@cindy/device-link';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import type { MobileLocalAttachmentUploadCandidate } from './mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from './types';

export interface StagedComposerAttachment {
  candidate: MobileLocalAttachmentUploadCandidate;
  retain: () => () => void;
  release: () => void;
}

interface LocalComposerDraftAttachment {
  attachment: RemoteSerializedAttachment;
  source?: StagedComposerAttachment;
  syncRejected?: true;
}

interface LocalAttachmentHostState {
  revision: number;
  clearedAt?: number;
}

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
  localAttachments?: LocalComposerDraftAttachment[];
  localAttachmentHostState?: LocalAttachmentHostState;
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

interface PendingPersist {
  timer: ReturnType<typeof setTimeout>;
  accountKey: string;
  deviceId: string;
  sessionKey: string;
  writeEpoch: number;
}

const memoryCache = new Map<string, SyncedComposerDraftCacheEntry>();
const activeObserverCounts = new Map<string, number>();
const observedRevisions = new Map<string, number>();
const evictedKeys = new Set<string>();
const pendingEvictedTextEdits = new Map<string, { text: string; updatedAt: number; observedRevision: number }>();
const pendingDiskMerges = new Map<string, Promise<void>>();
const presenceByOwnerSession = new Map<string, Set<string>>();
const persistTimers = new Map<string, PendingPersist>();
const entryMutationEpochs = new Map<string, number>();
let mutationCounter = 0;
let mutationEpochFloor = 0;
const ownerIndexEdits = new Map<string, { epoch: number; edits: Map<string, boolean> }>();
const pendingEntryWrites = new Map<string, Promise<void>>();
const pendingIndexFlushes = new Map<string, Promise<void>>();
let clearStorageEpoch = 0;
let activeClearPromise: Promise<void> | null = null;
let storeResetEpoch = 0;

function clearInMemoryState(): void {
  for (const pending of persistTimers.values()) clearTimeout(pending.timer);
  persistTimers.clear();
  for (const entry of memoryCache.values()) {
    for (const item of entry.localAttachments ?? []) item.source?.release();
  }
  memoryCache.clear();
  activeObserverCounts.clear();
  observedRevisions.clear();
  evictedKeys.clear();
  pendingEvictedTextEdits.clear();
  pendingDiskMerges.clear();
  presenceByOwnerSession.clear();
  entryMutationEpochs.clear();
  mutationEpochFloor = ++mutationCounter;
  storeResetEpoch += 1;
}

function trimMemoryCache(protectedKey?: string): void {
  if (memoryCache.size <= MAX_MEMORY_ENTRIES) return;
  for (const [key, entry] of [...memoryCache]) {
    if (memoryCache.size <= MAX_MEMORY_ENTRIES) break;
    if (
      key === protectedKey ||
      persistTimers.has(key) ||
      (!!entry.localAttachments?.length && activeObserverCounts.has(key)) ||
      entry.dirtyText === true ||
      Boolean(entry.pendingClear) ||
      (entry.pendingRemovedAttachmentIds?.length ?? 0) > 0
    ) {
      continue;
    }
    for (const item of entry.localAttachments ?? []) item.source?.release();
    memoryCache.delete(key);
    if (entry.localAttachments?.length && !entry.text.trim() && !entry.attachments.length) {
      updatePresenceIndex(currentAccountKey(), entry.deviceId, entry.sessionKey, undefined);
    }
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

function currentAuthOwner(): authOwnerGeneration.MobileAuthOwnerGeneration | null {
  try {
    return authOwnerGeneration.getMobileAuthOwner();
  } catch {
    return null;
  }
}

function currentAccountKey(): string {
  return currentAuthOwner()?.accountKey ?? '';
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
  return entry.text.trim().length > 0 || entry.attachments.length > 0 || !!entry.localAttachments?.length;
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

function enqueueEntryWrite(
  sKey: string,
  writeEpoch: number,
  task: () => Promise<void>,
): void {
  const prev = pendingEntryWrites.get(sKey);
  const barrier = activeClearPromise
    ? prev
      ? Promise.allSettled([activeClearPromise, prev]).then(() => undefined)
      : activeClearPromise
    : prev;
  const execute = async () => {
    if (clearStorageEpoch !== writeEpoch) return;
    await task();
  };
  let run!: Promise<void>;
  run = (barrier ? barrier.then(execute) : execute())
    .catch(() => undefined)
    .then(() => {
      if (pendingEntryWrites.get(sKey) === run) {
        pendingEntryWrites.delete(sKey);
      }
    });
  pendingEntryWrites.set(sKey, run);
}

function trackKeyInOwnerIndex(
  accountKey: string,
  deviceId: string,
  sessionKey: string,
  present: boolean,
  writeEpoch: number,
): void {
  const member = `${deviceId}\u0000${sessionKey}`;
  const existing = ownerIndexEdits.get(accountKey);
  if (existing && existing.epoch === writeEpoch) {
    existing.edits.set(member, present);
    return;
  }
  const idxKey = makeIndexStorageKey(accountKey);
  const state = { epoch: writeEpoch, edits: new Map([[member, present]]) };
  ownerIndexEdits.set(accountKey, state);
  const prev = pendingIndexFlushes.get(accountKey);
  const barrier = activeClearPromise
    ? prev
      ? Promise.allSettled([activeClearPromise, prev]).then(() => undefined)
      : activeClearPromise
    : prev;
  const execute = async () => {
    while (state.edits.size > 0 && clearStorageEpoch === writeEpoch) {
      const batch = new Map(state.edits);
      state.edits.clear();
      try {
        const raw = await AsyncStorage.getItem(idxKey);
        if (clearStorageEpoch !== writeEpoch) break;
        const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
        const set = new Set(Array.isArray(list) ? list : []);
        let changed = false;
        for (const [key, keep] of batch) {
          if (set.has(key) === keep) continue;
          if (keep) set.add(key);
          else set.delete(key);
          changed = true;
        }
        if (changed && clearStorageEpoch === writeEpoch) {
          await AsyncStorage.setItem(idxKey, JSON.stringify([...set]));
        }
      } catch {
      }
    }
    if (ownerIndexEdits.get(accountKey) === state) {
      ownerIndexEdits.delete(accountKey);
    }
  };
  let run!: Promise<void>;
  run = (barrier ? barrier.then(execute) : execute())
    .catch(() => undefined)
    .then(() => {
      if (pendingIndexFlushes.get(accountKey) === run) {
        pendingIndexFlushes.delete(accountKey);
      }
    });
  pendingIndexFlushes.set(accountKey, run);
}

function flushEntryToStorage(
  accountKey: string,
  deviceId: string,
  sessionKey: string,
  entry: SyncedComposerDraftCacheEntry | undefined,
  writeEpoch = clearStorageEpoch,
): void {
  if (clearStorageEpoch !== writeEpoch) return;
  const sKey = makeStorageKey(accountKey, deviceId, sessionKey);
  const persisted = entry && { ...entry, localAttachments: undefined, localAttachmentHostState: undefined };
  if (!hasRetainedEntryState(persisted)) {
    enqueueEntryWrite(sKey, writeEpoch, () => AsyncStorage.removeItem(sKey));
    trackKeyInOwnerIndex(accountKey, deviceId, sessionKey, false, writeEpoch);
    return;
  }
  const payload = JSON.stringify(persisted);
  enqueueEntryWrite(sKey, writeEpoch, () => AsyncStorage.setItem(sKey, payload));
  trackKeyInOwnerIndex(accountKey, deviceId, sessionKey, true, writeEpoch);
}

subscribeMobileAuthOwnerSafe(() => {
  const owner = currentAuthOwner();
  if (owner?.accountKey || owner?.switching) {
    for (const [cKey, pending] of persistTimers) {
      clearTimeout(pending.timer);
      const latest = memoryCache.get(cKey);
      if (latest) {
        flushEntryToStorage(
          pending.accountKey,
          pending.deviceId,
          pending.sessionKey,
          latest,
          pending.writeEpoch,
        );
      }
    }
  }
  clearInMemoryState();
});

export function discardLocalComposerDraftAttachments(matches: (deviceId: string, sessionKey: string) => boolean): void {
  const accountKey = currentAccountKey();
  if (!accountKey) return;
  for (const [key, entry] of memoryCache) {
    if (!entry.localAttachments?.length || !matches(entry.deviceId, entry.sessionKey)) continue;
    for (const item of entry.localAttachments) item.source?.release();
    const next = { ...entry, localAttachments: undefined, localAttachmentHostState: undefined };
    const retained = hasRetainedEntryState(next) ? next : undefined;
    if (retained) memoryCache.set(key, retained);
    else memoryCache.delete(key);
    updatePresenceIndex(accountKey, entry.deviceId, entry.sessionKey, retained);
  }
}

export function rekeyLocalComposerDraftAttachments(
  fromDeviceId: string,
  toDeviceId: string,
  sessionKey: string,
): void {
  const accountKey = currentAccountKey();
  if (!accountKey || !fromDeviceId || !toDeviceId || fromDeviceId === toDeviceId || !sessionKey ||
    sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY || revokedDevicesStore.has(toDeviceId)) return;
  const fromKey = makeCacheKey(accountKey, fromDeviceId, sessionKey);
  const fromEntry = memoryCache.get(fromKey);
  if (!fromEntry?.localAttachments?.length) return;
  const toEntry = readSyncedComposerDraftSync(toDeviceId, sessionKey);
  const existingIds = new Set([
    ...(toEntry?.attachments ?? []).map(attachment => attachment.id),
    ...(toEntry?.localAttachments ?? []).map(item => item.attachment.id),
  ]);
  const merged = [...(toEntry?.localAttachments ?? [])];
  for (const item of fromEntry.localAttachments) {
    if (existingIds.has(item.attachment.id)) item.source?.release();
    else merged.push(item);
  }
  const nextFrom = { ...fromEntry, localAttachments: undefined, localAttachmentHostState: undefined };
  const retainedFrom = hasRetainedEntryState(nextFrom) ? nextFrom : undefined;
  if (retainedFrom) memoryCache.set(fromKey, retainedFrom);
  else memoryCache.delete(fromKey);
  updatePresenceIndex(accountKey, fromDeviceId, sessionKey, retainedFrom);
  if (!merged.length) return;
  writeSyncedComposerDraft(toDeviceId, sessionKey, {
    deviceId: toDeviceId, sessionKey, text: '', attachments: [], revision: 0, updatedAt: 0,
    ...toEntry,
    localAttachments: merged,
    localAttachmentHostState: toEntry?.localAttachmentHostState ?? fromEntry.localAttachmentHostState,
  });
}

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
  const sKey = makeStorageKey(accountKey, deviceId, sessionKey);
  const resetEpochAtRead = storeResetEpoch;
  const entryEpochAtRead = readEntryMutationEpoch(cKey);
  try {
    let pending = activeClearPromise ?? pendingDiskMerges.get(cKey) ?? pendingEntryWrites.get(sKey);
    while (pending) {
      await pending;
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return undefined;
      }
      const postWait = memoryCache.get(cKey);
      if (postWait || readEntryMutationEpoch(cKey) !== entryEpochAtRead) {
        return postWait;
      }
      const nextPending = activeClearPromise ?? pendingDiskMerges.get(cKey) ?? pendingEntryWrites.get(sKey);
      if (nextPending === pending) break;
      pending = nextPending;
    }
    const raw = await AsyncStorage.getItem(sKey);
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
  const previous = memoryCache.get(cKey);
  const previousLocal = previous?.localAttachments;
  if (entry) {
    const localAttachments = entry.localAttachments ?? previousLocal;
    if (localAttachments?.length) {
      const syncedIds = new Set(entry.attachments.map(attachment => attachment.id));
      const retained = localAttachments.filter(item => !syncedIds.has(item.attachment.id));
      const hasHostDraft = entry.attachments.length > 0 || (!entry.dirtyText && entry.text.trim().length > 0);
      entry = {
        ...entry,
        localAttachments: retained,
        localAttachmentHostState: retained.length && !entry.pendingClear && !hasHostDraft
          ? entry.localAttachmentHostState ?? previous?.localAttachmentHostState
          : undefined,
      };
    }
  }
  for (const item of previousLocal ?? []) {
    if (item.source && !entry?.localAttachments?.some(next => next.source === item.source)) item.source.release();
  }
  evictedKeys.delete(cKey);
  pendingEvictedTextEdits.delete(cKey);
  entryMutationEpochs.delete(cKey);
  entryMutationEpochs.set(cKey, ++mutationCounter);
  trimMutationEpochs(cKey);
  const prevPending = persistTimers.get(cKey);
  if (prevPending) {
    clearTimeout(prevPending.timer);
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
  const scheduledWriteEpoch = clearStorageEpoch;
  const scheduledResetEpoch = storeResetEpoch;
  const timer = setTimeout(() => {
    if (persistTimers.get(cKey)?.timer !== timer) return;
    persistTimers.delete(cKey);
    if (clearStorageEpoch !== scheduledWriteEpoch || storeResetEpoch !== scheduledResetEpoch) {
      return;
    }
    const latest = memoryCache.get(cKey);
    flushEntryToStorage(accountKey, deviceId, sessionKey, latest, scheduledWriteEpoch);
  }, PERSIST_DEBOUNCE_MS);
  persistTimers.set(cKey, {
    timer,
    accountKey,
    deviceId,
    sessionKey,
    writeEpoch: scheduledWriteEpoch,
  });
  trimMemoryCache(cKey);
}

export function updateLocalComposerDraftAttachments(
  deviceId: string,
  sessionKey: string,
  update: (attachments: LocalComposerDraftAttachment[]) => LocalComposerDraftAttachment[],
  hostState?: LocalAttachmentHostState,
): void {
  if (!currentAccountKey() || !deviceId || !sessionKey ||
    sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY || revokedDevicesStore.has(deviceId)) return;
  const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
  const previous = cached?.localAttachments ?? [];
  const next = update(previous);
  const previousHostState = cached?.localAttachmentHostState;
  const hostStateChanged = hostState && (
    hostState.revision !== previousHostState?.revision || hostState.clearedAt !== previousHostState?.clearedAt
  );
  if ((!previous.length && !next.length) || (next === previous && !hostStateChanged)) return;
  writeSyncedComposerDraft(deviceId, sessionKey, {
    deviceId, sessionKey, text: '', attachments: [], revision: 0, updatedAt: 0,
    ...cached,
    localAttachments: next,
    localAttachmentHostState: hostState ?? previousHostState,
  });
}

export function recordPendingRemoteDraftClear(
  deviceId: string,
  sessionKey: string,
  info: PendingRemoteDraftClear,
  retainLocalAttachmentIds?: ReadonlySet<string>,
): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  const retainedLocal = retainLocalAttachmentIds?.size
    ? (prev?.localAttachments ?? []).filter(item => retainLocalAttachmentIds.has(item.attachment.id))
    : [];
  writeSyncedComposerDraft(
    deviceId,
    sessionKey,
    {
      deviceId,
      sessionKey,
      text: '',
      attachments: [],
      localAttachments: retainedLocal,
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
    const writeEpochAtStart = clearStorageEpoch;
    const entryEpochAtStart = readEntryMutationEpoch(cKey);
    const sKey = makeStorageKey(accountKey, deviceId, sessionKey);
    const mergePromise = Promise.resolve().then(async () => {
      try {
        if (
          currentAccountKey() !== accountKey ||
          storeResetEpoch !== resetEpochAtStart ||
          clearStorageEpoch !== writeEpochAtStart ||
          readEntryMutationEpoch(cKey) !== entryEpochAtStart
        ) {
          return;
        }
        let pending = activeClearPromise ?? pendingEntryWrites.get(sKey);
        while (pending) {
          await pending;
          if (
            currentAccountKey() !== accountKey ||
            storeResetEpoch !== resetEpochAtStart ||
            clearStorageEpoch !== writeEpochAtStart ||
            readEntryMutationEpoch(cKey) !== entryEpochAtStart
          ) {
            return;
          }
          const nextPending = activeClearPromise ?? pendingEntryWrites.get(sKey);
          if (nextPending === pending) break;
          pending = nextPending;
        }
        const raw = await AsyncStorage.getItem(sKey);
        if (
          currentAccountKey() !== accountKey ||
          storeResetEpoch !== resetEpochAtStart ||
          clearStorageEpoch !== writeEpochAtStart ||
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

export function clearPendingRemoteDraftClear(
  deviceId: string,
  sessionKey: string,
  confirmedRevision = 0,
  clearedAt?: number,
): void {
  const prev = readSyncedComposerDraftSync(deviceId, sessionKey);
  if (!prev?.pendingClear) return;
  const next: SyncedComposerDraftCacheEntry = {
    ...prev,
    revision: Math.max(prev.revision, confirmedRevision),
    pendingClear: undefined,
    localAttachmentHostState: confirmedRevision ? { revision: confirmedRevision, clearedAt } : undefined,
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
  const resetEpochAtRead = storeResetEpoch;
  try {
    let pending = activeClearPromise ?? pendingIndexFlushes.get(accountKey);
    while (pending) {
      await pending;
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return false;
      }
      if (hasSyncedComposerDraftSync(sessionKey)) return true;
      const nextPending = activeClearPromise ?? pendingIndexFlushes.get(accountKey);
      if (nextPending === pending) break;
      pending = nextPending;
    }
    const raw = await AsyncStorage.getItem(makeIndexStorageKey(accountKey));
    if (!raw || currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) return false;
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
      if (currentAccountKey() !== accountKey || storeResetEpoch !== resetEpochAtRead) {
        return false;
      }
      if (hasVisibleDraftContent(entry)) return true;
    }
  } catch {
  }
  return false;
}

export async function clearSyncedComposerDrafts(): Promise<void> {
  const inFlightDiskMerges = [...pendingDiskMerges.values()];
  clearInMemoryState();
  clearStorageEpoch += 1;
  for (const state of ownerIndexEdits.values()) state.edits.clear();
  ownerIndexEdits.clear();
  const prevClear = activeClearPromise;
  const inFlight = [
    ...inFlightDiskMerges,
    ...pendingEntryWrites.values(),
    ...pendingIndexFlushes.values(),
  ];
  let clearTask!: Promise<void>;
  clearTask = (async () => {
    try {
      if (prevClear) await prevClear;
      if (inFlight.length > 0) await Promise.allSettled(inFlight);
      if (typeof AsyncStorage.getAllKeys !== 'function') return;
      const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
      const ownedKeys = keys.filter(
        (key) => key.startsWith(STORAGE_PREFIX) || key.startsWith(STORAGE_INDEX_PREFIX),
      );
      if (ownedKeys.length === 0) return;
      if (typeof AsyncStorage.multiRemove === 'function') {
        await AsyncStorage.multiRemove(ownedKeys).catch(() => undefined);
      } else {
        await Promise.all(
          ownedKeys.map((key) => AsyncStorage.removeItem(key).catch(() => undefined)),
        );
      }
    } finally {
      if (activeClearPromise === clearTask) {
        activeClearPromise = null;
      }
    }
  })();
  activeClearPromise = clearTask;
  await clearTask;
}

export function resetSyncedComposerDraftStoreForTest(): void {
  clearInMemoryState();
}
