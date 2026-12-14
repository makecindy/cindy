import { useCallback, useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { startBoundedStartupRead } from './mobileHomeStartup';

const STORAGE_PREFIX = 'cindy.mobile.home.teammate-pins.v1.';
const MAX_KEYS_PER_BUCKET = 500;
const MAX_WRITE_CHARS = 65_536;
const MAX_READ_CHARS = 1_048_576;

export interface TeammateLocalPins {
  groups: Readonly<Record<string, number>>;
  bots: Readonly<Record<string, number>>;
}

interface Snapshot extends TeammateLocalPins {
  hydrated: boolean;
}

interface PendingEdit {
  value: number | null;
  token: number;
}

interface PendingEdits {
  groups: Map<string, PendingEdit>;
  bots: Map<string, PendingEdit>;
}

interface Entry {
  snapshot: Snapshot;
  persisted: TeammateLocalPins;
  persistedHydrated: boolean;
  persistedVersion: number;
  edits: PendingEdits;
  loading?: Promise<void>;
}

const EMPTY_MAP: Readonly<Record<string, number>> = Object.freeze(Object.create(null));
const EMPTY_PINS: TeammateLocalPins = { groups: EMPTY_MAP, bots: EMPTY_MAP };
const INITIAL: Snapshot = { hydrated: false, groups: EMPTY_MAP, bots: EMPTY_MAP };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let writeChain: Promise<void> = Promise.resolve();
let nextEditToken = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

function emptyPinMap(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function normalizePinMap(value: unknown): Record<string, number> {
  const result = emptyPinMap();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  const valid: Array<[string, number]> = [];
  for (const [key, timestamp] of Object.entries(value as Record<string, unknown>)) {
    if (key && key.length <= 512 && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
      valid.push([key, timestamp]);
    }
  }
  valid.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [key, timestamp] of valid.slice(0, MAX_KEYS_PER_BUCKET)) {
    result[key] = timestamp;
  }
  return result;
}

function normalizeStoredPins(value: unknown): TeammateLocalPins {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { groups: emptyPinMap(), bots: emptyPinMap() };
  }
  const record = value as Record<string, unknown>;
  return {
    groups: normalizePinMap(record.groups),
    bots: normalizePinMap(record.bots),
  };
}

function applyEdits(base: Readonly<Record<string, number>>, edits: Map<string, PendingEdit>): Record<string, number> {
  const next = Object.assign(emptyPinMap(), base);
  for (const [key, edit] of edits) {
    if (edit.value === null) delete next[key];
    else next[key] = edit.value;
  }
  return normalizePinMap(next);
}

function recomputeSnapshot(entry: Entry, hydrated: boolean): void {
  entry.snapshot = {
    hydrated,
    groups: applyEdits(entry.persisted.groups, entry.edits.groups),
    bots: applyEdits(entry.persisted.bots, entry.edits.bots),
  };
  notify();
}

function serializeBoundedPins(groups: Record<string, number>, bots: Record<string, number>): {
  groups: Record<string, number>;
  bots: Record<string, number>;
  raw: string;
} {
  let raw = JSON.stringify({ groups, bots });
  if (raw.length <= MAX_WRITE_CHARS) return { groups, bots, raw };
  const combined: Array<{ bucket: 'groups' | 'bots'; key: string; timestamp: number }> = [
    ...Object.entries(groups).map(([key, timestamp]) => ({ bucket: 'groups' as const, key, timestamp })),
    ...Object.entries(bots).map(([key, timestamp]) => ({ bucket: 'bots' as const, key, timestamp })),
  ].sort((a, b) => b.timestamp - a.timestamp || a.key.localeCompare(b.key));
  const boundedGroups = emptyPinMap();
  const boundedBots = emptyPinMap();
  let usedChars = '{"groups":{},"bots":{}}'.length;
  for (const item of combined) {
    const target = item.bucket === 'groups' ? boundedGroups : boundedBots;
    const entryChars = (Object.keys(target).length > 0 ? 1 : 0) + JSON.stringify(item.key).length + 1 + String(item.timestamp).length;
    if (usedChars + entryChars > MAX_WRITE_CHARS) continue;
    target[item.key] = item.timestamp;
    usedChars += entryChars;
  }
  raw = JSON.stringify({ groups: boundedGroups, bots: boundedBots });
  return { groups: boundedGroups, bots: boundedBots, raw };
}

function storageKey(owner: string): string {
  return STORAGE_PREFIX + encodeURIComponent(owner);
}

async function readStoredPins(owner: string): Promise<TeammateLocalPins> {
  if (!owner) return { groups: emptyPinMap(), bots: emptyPinMap() };
  const raw = await AsyncStorage.getItem(storageKey(owner));
  if (!raw || raw.length > MAX_READ_CHARS) return { groups: emptyPinMap(), bots: emptyPinMap() };
  try {
    return normalizeStoredPins(JSON.parse(raw));
  } catch {
    return { groups: emptyPinMap(), bots: emptyPinMap() };
  }
}

function entryFor(owner: string): Entry {
  let entry = entries.get(owner);
  if (!entry) {
    entry = {
      snapshot: INITIAL,
      persisted: EMPTY_PINS,
      persistedHydrated: false,
      persistedVersion: 0,
      edits: { groups: new Map(), bots: new Map() },
    };
    entries.set(owner, entry);
  }
  return entry;
}

function hydrate(owner: string, entry: Entry): Promise<void> {
  if (!owner || entry.snapshot.hydrated) return Promise.resolve();
  if (entry.loading) return entry.loading;
  const startVersion = entry.persistedVersion;
  const restore = (stored: TeammateLocalPins, authoritative: boolean) => {
    if (entry.persistedVersion !== startVersion) return;
    entry.persisted = stored;
    if (authoritative) entry.persistedHydrated = true;
    recomputeSnapshot(entry, true);
  };
  const read = startBoundedStartupRead<TeammateLocalPins>(
    readStoredPins(owner),
    { groups: emptyPinMap(), bots: emptyPinMap() },
  );
  entry.loading = read.initial.then(({ value }) => {
    restore(value, false);
    void read.completion.then((result) => {
      if (result.ok) restore(result.value, true);
    });
  });
  return entry.loading;
}

async function mutatePin(
  owner: string,
  bucket: 'groups' | 'bots',
  key: string,
  pinned: boolean,
  pinnedAt?: number,
): Promise<boolean> {
  if (!owner || !key) return false;
  const entry = entryFor(owner);
  const timestamp = pinned
    ? (typeof pinnedAt === 'number' && Number.isFinite(pinnedAt) && pinnedAt > 0 ? pinnedAt : Date.now())
    : null;
  const alreadyMatches = pinned
    ? (entry.snapshot[bucket][key] ?? 0) > 0 && (pinnedAt === undefined || entry.snapshot[bucket][key] === timestamp)
    : !(key in entry.snapshot[bucket]);
  if (entry.persistedHydrated && alreadyMatches) return true;

  const token = ++nextEditToken;
  entry.edits[bucket].set(key, { value: timestamp, token });
  recomputeSnapshot(entry, entry.snapshot.hydrated);

  const run = writeChain.then(async (): Promise<boolean> => {
    const stored = await readStoredPins(owner);
    const editMap = new Map<string, PendingEdit>([[key, { value: timestamp, token }]]);
    const nextGroups = bucket === 'groups'
      ? applyEdits(stored.groups, editMap)
      : normalizePinMap(stored.groups);
    const nextBots = bucket === 'bots'
      ? applyEdits(stored.bots, editMap)
      : normalizePinMap(stored.bots);
    const bounded = serializeBoundedPins(nextGroups, nextBots);
    await AsyncStorage.setItem(storageKey(owner), bounded.raw);
    entry.persistedVersion += 1;
    entry.persistedHydrated = true;
    entry.persisted = { groups: bounded.groups, bots: bounded.bots };
    if (entry.edits[bucket].get(key)?.token === token) {
      entry.edits[bucket].delete(key);
    }
    recomputeSnapshot(entry, true);
    return true;
  }).catch(() => {
    if (entry.edits[bucket].get(key)?.token === token) {
      entry.edits[bucket].delete(key);
      recomputeSnapshot(entry, entry.snapshot.hydrated);
    }
    return false;
  });
  writeChain = run.then(() => undefined);
  return run;
}

export function botPinFallbackKey(deviceId: string, botId: string): string {
  return JSON.stringify([deviceId, botId]);
}

export function setMobileBotGroupPinned(owner: string, groupId: string, pinned: boolean, pinnedAt?: number): Promise<boolean> {
  return mutatePin(owner, 'groups', groupId, pinned, pinnedAt);
}

export function unpinMobileBotGroup(owner: string, groupId: string): Promise<boolean> {
  return mutatePin(owner, 'groups', groupId, false);
}

export function setMobileBotFallbackPinned(owner: string, botKey: string, pinned: boolean, pinnedAt?: number): Promise<boolean> {
  return mutatePin(owner, 'bots', botKey, pinned, pinnedAt);
}

export function clearMobileBotFallbackPin(owner: string, botKey: string): Promise<boolean> {
  return mutatePin(owner, 'bots', botKey, false);
}

export function useTeammateLocalPins(owner: string) {
  const entry = owner ? entryFor(owner) : null;
  useEffect(() => {
    if (owner && entry) void hydrate(owner, entry);
  }, [entry, owner]);
  const snapshot = useSyncExternalStore(
    subscribe,
    () => entry?.snapshot ?? INITIAL,
    () => INITIAL,
  );
  const setGroupPinned = useCallback(
    (groupId: string, pinned: boolean, pinnedAt?: number) => setMobileBotGroupPinned(owner, groupId, pinned, pinnedAt),
    [owner],
  );
  const setBotFallbackPinned = useCallback(
    (botKey: string, pinned: boolean, pinnedAt?: number) => setMobileBotFallbackPinned(owner, botKey, pinned, pinnedAt),
    [owner],
  );
  const clearBotFallback = useCallback(
    (botKey: string) => clearMobileBotFallbackPin(owner, botKey),
    [owner],
  );
  return {
    hydrated: snapshot.hydrated,
    groups: snapshot.groups,
    bots: snapshot.bots,
    setGroupPinned,
    setBotFallbackPinned,
    clearBotFallback,
  };
}

export const __testing = {
  storagePrefix: STORAGE_PREFIX,
  maxWriteChars: MAX_WRITE_CHARS,
  reset() {
    entries.clear();
    writeChain = Promise.resolve();
    nextEditToken = 0;
    notify();
  },
};
