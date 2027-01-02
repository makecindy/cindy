import {
  bookmarkHistoryReadingTail, historyReadingTailAdvanced, historyReadingTailChanged, type HistoryReadingTail,
} from '@cindy/maker-shared/message-window';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import type { MobileHistoryAnchor, MobileHistoryAnchorCandidate } from './messageHistoryAnchor';

export type MessageReadingPosition = {
  anchor: MobileHistoryAnchor | null;
  atEnd: boolean;
  readingTail?: HistoryReadingTail;
};

export function shouldRestoreMobileReadingPosition(
  saved: MessageReadingPosition | undefined,
  currentTail: HistoryReadingTail | undefined,
  tailFresh = true,
): boolean {
  if (!saved || saved.atEnd || !saved.anchor) return false;
  return !(tailFresh ? historyReadingTailChanged : historyReadingTailAdvanced)(saved.readingTail, currentTail);
}

interface ReadingPositionStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

const STORAGE_PREFIX = 'xdt.mobileReadingPositions.v1.';
const MAX_POSITIONS = 8;
const WRITE_DELAY_MS = 400;
const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const storageKeyFor = (accountKey: string) => `${STORAGE_PREFIX}${digest(accountKey)}`;

let storage: ReadingPositionStorage | undefined;
let owner = getMobileAuthOwner();
let storageEpoch = 0;
let restoredEpoch: number | undefined;
let retryRestore: (() => Promise<void>) | undefined;
let dirty = false;
let writeTimer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<void> = Promise.resolve();
let hydration: { owner: typeof owner; epoch: number; done: Promise<void> } | undefined;
const hydrationListeners = new Set<() => void>();
const touched = new Set<string>();
type PositionEntry = { device: string; session: string; value?: MessageReadingPosition };
const positions = new Map<string, PositionEntry>();
const observers = new WeakMap<PositionEntry, {
  handle: ReturnType<typeof positionHandle>;
  listeners: Set<() => void>;
}>();
const bookmarkScopeKey = (device?: string, session?: string) => JSON.stringify([device, session]);

export const __testing = { pendingScopeCount: () => touched.size };

export function installMessageReadingPositionStorage(port: ReadingPositionStorage | undefined): void {
  storage = port;
}

export function subscribeMessageReadingPositionHydration(listener: () => void): () => void {
  hydrationListeners.add(listener);
  return () => { hydrationListeners.delete(listener); };
}

function notifyHydrationChanged(): void {
  for (const listener of hydrationListeners) listener();
}

function finishRestore(): void {
  restoredEpoch = storageEpoch;
  touched.clear();
}

function enqueue(work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch(() => undefined);
  return queue;
}

function syncOwner(): ReturnType<typeof getMobileAuthOwner> {
  const current = getMobileAuthOwner();
  if (owner !== current) {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = undefined;
    }
    positions.clear();
    touched.clear();
    dirty = false;
    storageEpoch += 1;
    retryRestore = undefined;
    owner = current;
  }
  return current;
}

function schedulePersist(): void {
  if (!storage || !owner.accountKey) return;
  dirty = true;
  if (!writeTimer) {
    writeTimer = setTimeout(() => {
      writeTimer = undefined;
      void flushMessageReadingPositions();
    }, WRITE_DELAY_MS);
  }
}

function parseAnchorCandidate(raw: unknown): MobileHistoryAnchorCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.key !== 'string' || !candidate.key
    || typeof candidate.viewportOffset !== 'number' || !Number.isFinite(candidate.viewportOffset)) {
    return null;
  }
  if (candidate.identityKey !== undefined && (typeof candidate.identityKey !== 'string' || !candidate.identityKey)) {
    return null;
  }
  return {
    key: candidate.key,
    viewportOffset: candidate.viewportOffset,
    ...(candidate.identityKey !== undefined ? { identityKey: candidate.identityKey } : {}),
  };
}

function parseSavedPosition(raw: unknown): MessageReadingPosition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.atEnd !== 'boolean') return null;
  let anchor: MobileHistoryAnchor | null = null;
  if (candidate.anchor !== null) {
    const base = parseAnchorCandidate(candidate.anchor);
    if (!base) return null;
    const rawFallbacks = (candidate.anchor as Record<string, unknown>).fallbacks;
    let fallbacks: MobileHistoryAnchorCandidate[] | undefined;
    if (rawFallbacks !== undefined) {
      if (!Array.isArray(rawFallbacks)) return null;
      const parsed: MobileHistoryAnchorCandidate[] = [];
      for (const item of rawFallbacks.slice(0, 8)) {
        const parsedItem = parseAnchorCandidate(item);
        if (!parsedItem) return null;
        parsed.push(parsedItem);
      }
      fallbacks = parsed;
    }
    anchor = fallbacks ? { ...base, fallbacks } : base;
  }
  let readingTail: HistoryReadingTail | undefined;
  if (candidate.readingTail !== undefined) {
    if (!candidate.readingTail || typeof candidate.readingTail !== 'object' || Array.isArray(candidate.readingTail)) {
      return null;
    }
    const tail = candidate.readingTail as Record<string, unknown>;
    const parsedTail: HistoryReadingTail = {};
    if (tail.clientId !== undefined) {
      if (typeof tail.clientId !== 'string' || !tail.clientId) return null;
      parsedTail.clientId = tail.clientId;
    }
    if (tail.storedId !== undefined) {
      if (typeof tail.storedId !== 'string' || !tail.storedId) return null;
      parsedTail.storedId = tail.storedId;
    }
    if (tail.precedingClientId !== undefined) {
      if (typeof tail.precedingClientId !== 'string' || !tail.precedingClientId) return null;
      parsedTail.precedingClientId = tail.precedingClientId;
    }
    if (tail.precedingStoredId !== undefined) {
      if (typeof tail.precedingStoredId !== 'string' || !tail.precedingStoredId) return null;
      parsedTail.precedingStoredId = tail.precedingStoredId;
    }
    if (tail.range !== undefined) {
      if (!tail.range || typeof tail.range !== 'object' || Array.isArray(tail.range)) return null;
      const r = tail.range as Record<string, unknown>;
      if (
        typeof r.key !== 'string' || !r.key
        || typeof r.firstId !== 'string' || !r.firstId
        || typeof r.count !== 'number' || !Number.isFinite(r.count)
        || (r.anchorClientId !== undefined && typeof r.anchorClientId !== 'string')
      ) return null;
      parsedTail.range = {
        key: r.key,
        firstId: r.firstId,
        count: r.count,
        ...(r.anchorClientId !== undefined ? { anchorClientId: r.anchorClientId } : {}),
      };
    }
    if (!parsedTail.clientId && !parsedTail.storedId && !parsedTail.range) return null;
    readingTail = parsedTail;
  }
  return readingTail ? { anchor, atEnd: candidate.atEnd, readingTail } : { anchor, atEnd: candidate.atEnd };
}

export function hydrateMessageReadingPositions(accountKey = getMobileAuthOwner().accountKey): Promise<void> {
  const capturedOwner = syncOwner();
  if (!storage || !accountKey || capturedOwner.accountKey !== accountKey) return queue;
  const epoch = storageEpoch;
  if (hydration?.owner === capturedOwner && hydration.epoch === epoch) return hydration.done;
  if (restoredEpoch === epoch) return queue;
  const key = storageKeyFor(accountKey);
  const ownerDigest = digest(accountKey);
  const isCurrent = () => epoch === storageEpoch && getMobileAuthOwner() === capturedOwner;
  const restore = async () => {
    if (!storage || !isCurrent() || restoredEpoch === epoch) return;
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      if (isCurrent()) retryRestore = restore;
      return;
    }
    if (!isCurrent()) return;
    retryRestore = undefined;
    if (raw === null) return finishRestore();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const saved = parsed as { version?: unknown; owner?: unknown; entries?: unknown };
    if (saved.version !== 1 || saved.owner !== ownerDigest || !Array.isArray(saved.entries)) return;
    const restored: Array<[string, { device: string; session: string; value: MessageReadingPosition }]> = [];
    for (const item of saved.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as { device?: unknown; session?: unknown; value?: unknown };
      if (typeof entry.device !== 'string' || !entry.device || typeof entry.session !== 'string' || !entry.session) continue;
      const value = parseSavedPosition(entry.value);
      if (!value) continue;
      const entryKey = bookmarkScopeKey(entry.device, entry.session);
      if (touched.has(entryKey) || touched.has(bookmarkScopeKey(entry.device))
        || touched.has(bookmarkScopeKey(undefined, entry.session)) || touched.has(bookmarkScopeKey())) continue;
      const existingEntry = positions.get(entryKey);
      if (existingEntry) {
        if (existingEntry.value === undefined) existingEntry.value = value;
        continue;
      }
      restored.push([entryKey, { device: entry.device, session: entry.session, value }]);
    }
    finishRestore();
    if (!restored.length) return;
    const existing = [...positions.entries()];
    positions.clear();
    for (const [entryKey, entry] of [...restored, ...existing]) {
      positions.set(entryKey, entry);
    }
    while (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value!);
  };
  const done = enqueue(restore).then(() => {
    if (hydration?.done === done) {
      hydration = undefined;
      notifyHydrationChanged();
    }
  });
  hydration = { owner: capturedOwner, epoch, done };
  notifyHydrationChanged();
  return done;
}

export function flushMessageReadingPositions(): Promise<void> {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = undefined;
  }
  const capturedOwner = syncOwner();
  if (!storage || !capturedOwner.accountKey || !dirty) return queue;
  const epoch = storageEpoch;
  const isCurrent = () => epoch === storageEpoch && getMobileAuthOwner() === capturedOwner;
  const key = storageKeyFor(capturedOwner.accountKey);
  const ownerDigest = digest(capturedOwner.accountKey);
  dirty = false;
  return enqueue(async () => {
    if (!storage || !isCurrent()) return;
    if (retryRestore !== undefined) {
      await retryRestore();
      if (!storage || !isCurrent()) return;
      if (retryRestore !== undefined) {
        dirty = true;
        return;
      }
    }
    const snapshot = [...positions.values()]
      .filter((entry) => entry.value !== undefined)
      .slice(-MAX_POSITIONS);
    try {
      if (snapshot.length) {
        await storage.setItem(key, JSON.stringify({ version: 1, owner: ownerDigest, entries: snapshot }));
      } else {
        await storage.removeItem(key);
      }
      if (isCurrent()) finishRestore();
    } catch {
      if (isCurrent()) dirty = true;
    }
  });
}

registerBackgroundCacheFlusher('reading-positions', flushMessageReadingPositions);

export function clearPersistedMessageReadingPositions(accountKey?: string): Promise<void> {
  const activeOwner = syncOwner();
  if (!accountKey || activeOwner.accountKey === accountKey) {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = undefined;
    }
    positions.clear();
    touched.clear();
    dirty = false;
    storageEpoch += 1;
    retryRestore = undefined;
  }
  if (!storage) return queue;
  return enqueue(async () => {
    if (!storage) return;
    try {
      if (accountKey) {
        await storage.removeItem(storageKeyFor(accountKey));
      } else {
        const keys = await storage.getAllKeys();
        for (const key of keys) {
          if (key.startsWith(STORAGE_PREFIX)) await storage.removeItem(key);
        }
      }
    } catch {
    }
  });
}

function recentPosition(device: string, session: string) {
  syncOwner();
  const key = bookmarkScopeKey(device, session);
  const entry = positions.get(key) ?? { device, session };
  positions.delete(key);
  positions.set(key, entry);
  while (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value!);
  return entry;
}

function positionHandle(entry: PositionEntry) {
  const capturedOwner = getMobileAuthOwner();
  const key = bookmarkScopeKey(entry.device, entry.session);
  const current = () => capturedOwner === getMobileAuthOwner() && positions.get(key) === entry;
  return {
    read: () => current() ? entry.value : undefined,
    isHydrating: () => current() && hydration?.owner === capturedOwner && hydration.epoch === storageEpoch,
    write: (value: MessageReadingPosition) => {
      if (!current()) return;
      const tail = value.readingTail;
      entry.value = tail?.hasEarlier ? { ...value, readingTail: bookmarkHistoryReadingTail(tail) } : value;
      if (restoredEpoch !== storageEpoch) touched.add(key);
      schedulePersist();
    },
  };
}

export function messageReadingPosition(device: string, session: string) {
  return positionHandle(recentPosition(device, session));
}

export function observeMessageReadingPosition(device: string, session: string) {
  const entry = recentPosition(device, session);
  const observer = observers.get(entry) ?? { handle: positionHandle(entry), listeners: new Set<() => void>() };
  observers.set(entry, observer);
  return {
    getSnapshot: () => observer.handle,
    subscribe(notify: () => void) {
      observer.listeners.add(notify);
      return () => { observer.listeners.delete(notify); };
    },
  };
}

export function clearMessageReadingPositions(device?: string, session?: string, options?: { keepObservers: boolean }) {
  syncOwner();
  let removed = false;
  const notify = new Set<() => void>();
  for (const [key, entry] of positions) {
    if ((device === undefined || device === entry.device) && (session === undefined || session === entry.session)) {
      const observer = options?.keepObservers && observers.get(entry);
      if (observer) {
        const next = { device: entry.device, session: entry.session };
        positions.set(key, next);
        observers.delete(entry);
        observers.set(next, observer);
        observer.handle = positionHandle(next);
        for (const listener of observer.listeners) notify.add(listener);
      } else {
        positions.delete(key);
      }
      touched.add(key);
      removed = true;
    }
  }
  const pendingRead = retryRestore !== undefined
    || (hydration?.owner === owner && hydration.epoch === storageEpoch);
  if (restoredEpoch === storageEpoch) {
    touched.clear();
  } else if (pendingRead || (device !== undefined && session !== undefined)) {
    touched.add(bookmarkScopeKey(device, session));
  }
  if (removed || pendingRead) schedulePersist();
  for (const listener of notify) listener();
}
