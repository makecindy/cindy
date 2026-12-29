import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';

const STORAGE_KEY_PREFIX = 'xdt.mobileVoiceInteractionSound.v1';
const STORAGE_SCOPES_KEY = `${STORAGE_KEY_PREFIX}.scopes`;

let accountScope = '';
const knownScopes = new Set<string>(['']);
const memoryCache = new Map<string, boolean>();
const updatedHostRevisions = new Map<string, number>();
let revision = 0;
let cacheEpoch = 0;
let clearEpoch = 0;
let hydratedScope: string | null = null;
let hydrating: { scope: string; epoch: number; promise: Promise<void> } | null = null;
let persistQueue: Promise<void> = Promise.resolve();
const pendingWritesByScope = new Map<string, Promise<void>>();
let pendingClear: Promise<void> | null = null;

export function setMobileVoiceInteractionSoundAccountScope(accountId: string): void {
  const next = typeof accountId === 'string' ? accountId.trim() : '';
  knownScopes.add(next);
  if (next === accountScope) return;
  accountScope = next;
  cacheEpoch += 1;
  memoryCache.clear();
  hydratedScope = null;
  hydrating = null;
  updatedHostRevisions.clear();
}

export function readCachedMobileVoiceInteractionSound(hostDeviceId: string): boolean | undefined {
  const host = normalizeHostDeviceId(hostDeviceId);
  if (!host) return undefined;
  return memoryCache.get(host);
}

export function getMobileVoiceInteractionSoundScopeEpoch(): number {
  return cacheEpoch;
}

export function resolveMobileVoiceInteractionSound(hostDeviceId: string): boolean {
  return readCachedMobileVoiceInteractionSound(hostDeviceId) ?? true;
}

export function applyMobileVoiceInteractionSoundToCredential(
  credential: StoredMobileVoiceCredential,
  hostDeviceId: string,
): StoredMobileVoiceCredential {
  const playInteractionSound = resolveMobileVoiceInteractionSound(hostDeviceId);
  if (credential.settings?.playInteractionSound === playInteractionSound) {
    return credential;
  }
  return {
    ...credential,
    settings: {
      language: credential.settings?.language ?? 'auto',
      refinementEnabled: credential.settings?.refinementEnabled ?? true,
      ...credential.settings,
      playInteractionSound,
    },
  };
}

export function hydrateMobileVoiceInteractionSounds(): Promise<void> {
  const scope = accountScope;
  const epoch = cacheEpoch;
  if (hydratedScope === scope) return Promise.resolve();
  if (hydrating && hydrating.scope === scope && hydrating.epoch === epoch) {
    return hydrating.promise;
  }
  const read = () => AsyncStorage.getItem(storageKeyForScope(scope));
  const pending = pendingWritesByScope.get(scope) ?? pendingClear;
  const promise = (pending ? pending.catch(() => undefined).then(read) : read())
    .then((raw) => {
      if (epoch !== cacheEpoch || scope !== accountScope) return;
      if (raw) {
        const stored = parseStoredMap(raw);
        for (const [host, value] of Object.entries(stored)) {
          if (!updatedHostRevisions.has(host)) {
            memoryCache.set(host, value);
          }
        }
      }
      hydratedScope = scope;
    })
    .catch(() => undefined)
    .finally(() => {
      if (hydrating?.promise === promise) {
        hydrating = null;
      }
    });
  hydrating = { scope, epoch, promise };
  return promise;
}

export function beginMobileVoiceInteractionSoundRead(
  hostDeviceId: string,
): (enabled: boolean) => void {
  const host = normalizeHostDeviceId(hostDeviceId);
  const epoch = cacheEpoch;
  const readRevision = ++revision;
  return (enabled) => {
    if (epoch !== cacheEpoch || (updatedHostRevisions.get(host) ?? 0) >= readRevision) return;
    void writeMobileVoiceInteractionSound(host, enabled, readRevision);
  };
}

export function setMobileVoiceInteractionSound(
  hostDeviceId: string,
  enabled: boolean,
): Promise<void> {
  return writeMobileVoiceInteractionSound(normalizeHostDeviceId(hostDeviceId), enabled, ++revision);
}

function writeMobileVoiceInteractionSound(host: string, enabled: boolean, writeRevision: number): Promise<void> {
  if (!host || typeof enabled !== 'boolean') return Promise.resolve();
  const epoch = cacheEpoch;
  const writeClearEpoch = clearEpoch;
  const scope = accountScope;
  updatedHostRevisions.set(host, writeRevision);
  memoryCache.set(host, enabled);
  knownScopes.add(scope);
  const writing = persistQueue
    .catch(() => undefined)
    .then(async () => {
      if (epoch !== cacheEpoch || scope !== accountScope || writeClearEpoch !== clearEpoch) return;
      if (memoryCache.get(host) !== enabled) return;
      const storageKey = storageKeyForScope(scope);
      const existing = await readStoredMap(storageKey);
      if (!existing) return;
      if (epoch !== cacheEpoch || scope !== accountScope || writeClearEpoch !== clearEpoch) return;
      if (memoryCache.get(host) !== enabled) return;
      existing[host] = enabled;
      let indexed = false;
      try {
        indexed = await addScopeToIndex(scope, () => writeClearEpoch === clearEpoch);
      } catch {
        return;
      }
      if (!indexed || writeClearEpoch !== clearEpoch) return;
      await AsyncStorage.setItem(storageKey, JSON.stringify(existing)).catch(() => undefined);
    })
    .finally(() => {
      if (pendingWritesByScope.get(scope) === writing) pendingWritesByScope.delete(scope);
    });
  pendingWritesByScope.set(scope, writing);
  persistQueue = writing;
  return writing;
}

export function clearAllMobileVoiceInteractionSounds(): Promise<void> {
  const scopes = new Set(knownScopes);
  cacheEpoch += 1;
  clearEpoch += 1;
  memoryCache.clear();
  hydratedScope = null;
  hydrating = null;
  updatedHostRevisions.clear();
  const clearing = persistQueue.catch(() => undefined).then(async () => {
    const persistedScopes = await readScopeIndex();
    for (const scope of persistedScopes.scopes) scopes.add(scope);
    const failedScopes: string[] = [];
    await Promise.all(
      [...scopes].map(async (scope) => {
        try {
          await AsyncStorage.removeItem(storageKeyForScope(scope));
        } catch {
          failedScopes.push(scope);
        }
      }),
    );
    if (failedScopes.length > 0) {
      for (const scope of failedScopes) knownScopes.add(scope);
      if (persistedScopes.readable) {
        await AsyncStorage.setItem(STORAGE_SCOPES_KEY, JSON.stringify(failedScopes)).catch(() => undefined);
      }
      return;
    }
    if (persistedScopes.readable) {
      await AsyncStorage.removeItem(STORAGE_SCOPES_KEY).catch(() => undefined);
    }
  }).finally(() => {
    if (pendingClear === clearing) pendingClear = null;
  });
  pendingWritesByScope.clear();
  persistQueue = clearing;
  pendingClear = clearing;
  return clearing;
}

export function __resetMobileVoiceInteractionSoundCacheForTests(): void {
  cacheEpoch += 1;
  clearEpoch += 1;
  accountScope = '';
  knownScopes.clear();
  knownScopes.add('');
  memoryCache.clear();
  hydratedScope = null;
  hydrating = null;
  updatedHostRevisions.clear();
  pendingWritesByScope.clear();
  persistQueue = Promise.resolve();
  pendingClear = null;
}

function parseStoredMap(raw: string): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    for (const [rawHost, value] of Object.entries(parsed as Record<string, unknown>)) {
      const host = normalizeHostDeviceId(rawHost);
      if (host && typeof value === 'boolean') {
        result[host] = value;
      }
    }
  } catch {
    return result;
  }
  return result;
}

async function readStoredMap(storageKey: string): Promise<Record<string, boolean> | null> {
  try {
    const raw = await AsyncStorage.getItem(storageKey);
    if (raw === null) return {};
    return parseStoredMap(raw);
  } catch {
    return null;
  }
}

async function readScopeIndex(): Promise<{ scopes: string[]; readable: boolean }> {
  try {
    if (typeof AsyncStorage.multiGet !== 'function') {
      return { scopes: [], readable: false };
    }
    const entries: unknown = await AsyncStorage.multiGet([STORAGE_SCOPES_KEY]);
    if (!Array.isArray(entries) || entries.length !== 1) {
      return { scopes: [], readable: false };
    }
    const entry: unknown = entries[0];
    if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== STORAGE_SCOPES_KEY) {
      return { scopes: [], readable: false };
    }
    const raw: unknown = entry[1];
    if (raw === null) return { scopes: [], readable: true };
    if (typeof raw !== 'string') return { scopes: [], readable: false };
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return { scopes: [], readable: false };
    const scopes = parsed.filter((item): item is string => typeof item === 'string');
    return {
      scopes,
      readable: scopes.length === parsed.length,
    };
  } catch {
    return { scopes: [], readable: false };
  }
}

async function addScopeToIndex(scope: string, shouldContinue: () => boolean): Promise<boolean> {
  const index = await readScopeIndex();
  if (!index.readable || !shouldContinue()) return false;
  if (index.scopes.includes(scope)) return true;
  await AsyncStorage.setItem(STORAGE_SCOPES_KEY, JSON.stringify([...index.scopes, scope]));
  return true;
}

function storageKeyForScope(scope: string): string {
  return `${STORAGE_KEY_PREFIX}.scope.${encodeURIComponent(scope || 'anonymous')}`;
}

function normalizeHostDeviceId(hostDeviceId: string): string {
  return typeof hostDeviceId === 'string' ? hostDeviceId.trim() : '';
}
