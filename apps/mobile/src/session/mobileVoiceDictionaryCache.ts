import AsyncStorage from '@react-native-async-storage/async-storage';
import { hlcNodeId, isCanonicalHlc } from '@cindy/voice-input-core';
import { listMobileVoiceHistoryHosts } from '@/session/mobileVoiceHistoryStore';
import { isFresherSameHostMobileVoiceDictionarySnapshot } from '@/session/mobileVoiceDictionaryView';
import type {
  MobileVoiceCredentialSyncDictionaryEntry,
  MobileVoiceDictionarySnapshotResult,
} from '@cindy/maker-shared/device-link-contract';

const STORAGE_KEY_PREFIX = 'xdt.mobileVoiceDictionary.v2';
const LEGACY_STORAGE_KEY_PREFIX = 'xdt.mobileVoiceDictionary.v1';
const STORAGE_INDEX_KEY = `${STORAGE_KEY_PREFIX}.hosts`;
const LEGACY_STORAGE_INDEX_KEY = `${LEGACY_STORAGE_KEY_PREFIX}.hosts`;

let accountScope = '';

const knownScopes = new Set<string>(['']);

export function setMobileVoiceDictionaryAccountScope(accountId: string): void {
  const next = typeof accountId === 'string' ? accountId.trim() : '';
  knownScopes.add(next);
  if (next === accountScope) return;
  accountScope = next;
  cacheEpoch += 1;
  memoryCache.clear();
  inFlight.clear();
}
const MAX_ENTRIES = 1_000;
const MAX_ALIASES_PER_ENTRY = 8;
const REFETCH_INTERVAL_MS = 5 * 60 * 1000;

type CachedDictionary = {
  entries: MobileVoiceCredentialSyncDictionaryEntry[];
  fetchedAt: number;
  stateVector?: Record<string, string>;
  emittedAt?: number;
};

const memoryCache = new Map<string, CachedDictionary>();
const cacheListeners = new Set<() => void>();
const inFlight = new Map<string, Promise<void>>();
let cacheEpoch = 0;
let pendingClear: Promise<void> | null = null;

export function readCachedMobileVoiceDictionary(
  hostDeviceId: string,
): MobileVoiceCredentialSyncDictionaryEntry[] {
  return memoryCache.get(normalizeHostDeviceId(hostDeviceId))?.entries ?? [];
}

export function readMobileVoiceDictionaryFetchedAt(hostDeviceId: string): number | null {
  const cached = memoryCache.get(normalizeHostDeviceId(hostDeviceId));
  return cached && cached.fetchedAt > 0 ? cached.fetchedAt : null;
}

export function readCachedMobileVoiceDictionarySnapshot(hostDeviceId: string): {
  entries: MobileVoiceCredentialSyncDictionaryEntry[];
  fetchedAt: number;
  stateVector?: Record<string, string>;
  emittedAt?: number;
} {
  const cached = memoryCache.get(normalizeHostDeviceId(hostDeviceId));
  return {
    entries: cached?.entries ?? [],
    fetchedAt: cached?.fetchedAt ?? 0,
    stateVector: cached?.stateVector,
    emittedAt: cached?.emittedAt,
  };
}

export function subscribeMobileVoiceDictionaryCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => cacheListeners.delete(listener);
}

export async function listCachedMobileVoiceDictionaryHosts(): Promise<string[]> {
  const [ownHosts, historyHosts] = await Promise.all([
    readHostIndex(),
    listMobileVoiceHistoryHosts().catch(() => [] as string[]),
  ]);
  const hosts = new Set<string>();
  for (const host of memoryCache.keys()) {
    if (host) hosts.add(host);
  }
  for (const host of ownHosts.hosts) {
    const normalized = normalizeHostDeviceId(host);
    if (normalized) hosts.add(normalized);
  }
  for (const host of historyHosts) {
    const normalized = normalizeHostDeviceId(host);
    if (normalized) hosts.add(normalized);
  }
  return [...hosts];
}

export async function hydrateAllCachedMobileVoiceDictionaries(): Promise<string[]> {
  const hosts = await listCachedMobileVoiceDictionaryHosts();
  if (hosts.length === 0) return [];
  await Promise.all(hosts.map((host) => hydrateMobileVoiceDictionary(host)));
  return hosts.filter((host) => readCachedMobileVoiceDictionarySnapshot(host).fetchedAt > 0);
}

export async function hydrateMobileVoiceDictionary(hostDeviceId: string): Promise<void> {
  const host = normalizeHostDeviceId(hostDeviceId);
  if (memoryCache.has(host)) return;
  const epoch = cacheEpoch;
  const scope = accountScope;
  try {
    if (pendingClear) await pendingClear;
    const currentKey = storageKeyForHost(host, scope);
    const raw = await AsyncStorage.getItem(currentKey);
    await AsyncStorage.removeItem(legacyStorageKeyForHost(host)).catch(() => undefined);
    if (!raw) return;
    if (epoch !== cacheEpoch) return;
    const parsed = JSON.parse(raw) as Partial<CachedDictionary>;
    const restored = {
      entries: normalizeEntries(parsed?.entries),
      fetchedAt: typeof parsed?.fetchedAt === 'number' ? parsed.fetchedAt : 0,
      stateVector: normalizeStateVector(parsed?.stateVector),
      emittedAt: normalizeEmittedAt(parsed?.emittedAt),
    };
    const current = memoryCache.get(host);
    if (current && current.fetchedAt >= restored.fetchedAt) return;
    memoryCache.set(host, restored);
  } catch {
  }
}

export async function refreshMobileVoiceDictionary(
  hostDeviceId: string,
  fetchSnapshot: () => Promise<MobileVoiceDictionarySnapshotResult>,
  options?: { force?: boolean },
): Promise<void> {
  const host = normalizeHostDeviceId(hostDeviceId);
  if (!host) return;
  const epoch = cacheEpoch;
  const scope = accountScope;
  await hydrateMobileVoiceDictionary(host);

  const cached = memoryCache.get(host);
  if (!options?.force && cached && Date.now() - cached.fetchedAt < REFETCH_INTERVAL_MS) return;

  const inFlightKey = `${scope}\u0000${host}`;
  const existing = inFlight.get(inFlightKey);
  if (existing) return existing;

  const task = (async () => {
    try {
      const result = await fetchSnapshot();
      await storeSnapshot(host, result, epoch, scope);
    } catch {
    } finally {
      inFlight.delete(inFlightKey);
    }
  })();
  inFlight.set(inFlightKey, task);
  return task;
}

export async function applyMobileVoiceDictionarySnapshot(
  hostDeviceId: string,
  result: MobileVoiceDictionarySnapshotResult,
): Promise<void> {
  const host = normalizeHostDeviceId(hostDeviceId);
  if (!host) return;
  const epoch = cacheEpoch;
  const scope = accountScope;
  await storeSnapshot(host, result, epoch, scope);
}

async function storeSnapshot(
  host: string,
  result: MobileVoiceDictionarySnapshotResult,
  epoch: number,
  scope: string,
): Promise<void> {
  if (!result?.ok || epoch !== cacheEpoch) return;
  const next: CachedDictionary = {
    entries: normalizeEntries(result.entries),
    fetchedAt: Date.now(),
    stateVector: normalizeStateVector(result.stateVector),
    emittedAt: normalizeEmittedAt(result.emittedAt),
  };
  const current = memoryCache.get(host);
  if (current && !shouldAcceptIncomingSnapshot(current, next)) return;
  memoryCache.set(host, next);
  for (const listener of cacheListeners) {
    try {
      listener();
    } catch {
    }
  }
  await persistAcceptedSnapshot(host, next, epoch, scope);
}

function shouldAcceptIncomingSnapshot(
  current: CachedDictionary,
  next: CachedDictionary,
): boolean {
  return isFresherSameHostMobileVoiceDictionarySnapshot(next, current);
}

export async function clearAllMobileVoiceDictionaryCaches(): Promise<void> {
  cacheEpoch += 1;
  memoryCache.clear();
  inFlight.clear();
  const task = persistQueue.catch(() => undefined).then(removeStoredDictionaries);
  persistQueue = task;
  pendingClear = task;
  try {
    await task;
  } finally {
    if (pendingClear === task) pendingClear = null;
  }
}

async function removeStoredDictionaries(): Promise<void> {
  const index = await readHostIndex();
  let complete = index.readable;
  let keys: readonly string[];
  try {
    keys = (await AsyncStorage.getAllKeys()).filter(
      (key) =>
        key.startsWith(`${STORAGE_KEY_PREFIX}.`) || key.startsWith(`${LEGACY_STORAGE_KEY_PREFIX}.`),
    );
  } catch {
    complete = false;
    keys = await listKnownDictionaryKeys(index.hosts);
  }
  await Promise.all(
    keys
      .filter((key) => key !== STORAGE_INDEX_KEY && key !== LEGACY_STORAGE_INDEX_KEY)
      .map((key) =>
        AsyncStorage.removeItem(key).catch(() => {
          complete = false;
        }),
      ),
  );
  if (!complete) return;
  await AsyncStorage.removeItem(STORAGE_INDEX_KEY).catch(() => undefined);
  await AsyncStorage.removeItem(LEGACY_STORAGE_INDEX_KEY).catch(() => undefined);
}

async function listKnownDictionaryKeys(indexedHosts: string[]): Promise<string[]> {
  const historyHosts = await listMobileVoiceHistoryHosts().catch(() => [] as string[]);
  return [...new Set([...indexedHosts, ...historyHosts])].flatMap((host) => [
    ...[...knownScopes].map((scope) => storageKeyForHost(host, scope)),
    legacyStorageKeyForHost(host),
  ]);
}

async function readHostIndex(): Promise<{ hosts: string[]; readable: boolean }> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_INDEX_KEY);
    if (!raw) return { hosts: [], readable: true };
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return { hosts: [], readable: false };
    return {
      hosts: parsed.filter((item): item is string => typeof item === 'string'),
      readable: true,
    };
  } catch {
    return { hosts: [], readable: false };
  }
}

let hostIndexQueue: Promise<void> = Promise.resolve();

let persistQueue: Promise<void> = Promise.resolve();

function persistAcceptedSnapshot(
  host: string,
  next: CachedDictionary,
  epoch: number,
  scope: string,
): Promise<void> {
  persistQueue = persistQueue
    .catch(() => undefined)
    .then(async () => {
      if (epoch !== cacheEpoch || memoryCache.get(host) !== next) return;
      try {
        await addHostToIndex(host);
      } catch {
        return;
      }
      if (epoch !== cacheEpoch || memoryCache.get(host) !== next) return;
      await AsyncStorage.setItem(storageKeyForHost(host, scope), JSON.stringify(next)).catch(
        () => undefined,
      );
      if (epoch !== cacheEpoch) {
        if (memoryCache.get(host) === next) memoryCache.delete(host);
        await AsyncStorage.removeItem(storageKeyForHost(host, scope)).catch(() => undefined);
      }
    });
  return persistQueue;
}

function addHostToIndex(hostDeviceId: string): Promise<void> {
  hostIndexQueue = hostIndexQueue
    .catch(() => undefined)
    .then(async () => {
      const index = await readHostIndex();
      if (index.hosts.includes(hostDeviceId)) return;
      await AsyncStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify([...index.hosts, hostDeviceId]));
    });
  return hostIndexQueue;
}

export function __resetMobileVoiceDictionaryCacheForTests(): void {
  cacheEpoch += 1;
  memoryCache.clear();
  inFlight.clear();
  cacheListeners.clear();
  persistQueue = Promise.resolve();
  pendingClear = null;
}

function normalizeEntries(raw: unknown): MobileVoiceCredentialSyncDictionaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: MobileVoiceCredentialSyncDictionaryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<MobileVoiceCredentialSyncDictionaryEntry>;
    const text = typeof candidate.text === 'string' ? candidate.text.trim() : '';
    if (!text) continue;
    entries.push({
      text,
      frequency: readPositiveInt(candidate.frequency),
      aliases: Array.isArray(candidate.aliases)
        ? candidate.aliases
            .map((alias) => {
              const aliasText = typeof alias?.text === 'string' ? alias.text.trim() : '';
              return aliasText ? { text: aliasText, count: readPositiveInt(alias?.count) } : null;
            })
            .filter((alias): alias is { text: string; count: number } => alias !== null)
            .slice(0, MAX_ALIASES_PER_ENTRY)
        : [],
    });
    if (entries.length >= MAX_ENTRIES) break;
  }
  return entries;
}

function readPositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
}

function normalizeEmittedAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function normalizeStateVector(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const vector = Object.create(null) as Record<string, string>;
  for (const [nodeId, stamp] of Object.entries(raw as Record<string, unknown>)) {
    if (!nodeId || typeof stamp !== 'string' || !isCanonicalHlc(stamp)) continue;
    if (hlcNodeId(stamp) !== nodeId) continue;
    vector[nodeId] = stamp;
  }
  return Object.keys(vector).length > 0 ? vector : undefined;
}

function storageKeyForHost(hostDeviceId: string, scope: string = accountScope): string {
  return `${STORAGE_KEY_PREFIX}.${scope || 'anonymous'}.${hostDeviceId}`;
}

function legacyStorageKeyForHost(hostDeviceId: string): string {
  return `${LEGACY_STORAGE_KEY_PREFIX}.${hostDeviceId}`;
}

function normalizeHostDeviceId(hostDeviceId: string): string {
  return typeof hostDeviceId === 'string' ? hostDeviceId.trim() : '';
}
