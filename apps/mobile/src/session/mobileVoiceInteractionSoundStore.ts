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
  const scope = accountScope;
  updatedHostRevisions.set(host, writeRevision);
  memoryCache.set(host, enabled);
  knownScopes.add(scope);
  const writing = persistQueue
    .catch(() => undefined)
    .then(async () => {
      if (epoch !== cacheEpoch || scope !== accountScope) return;
      if (memoryCache.get(host) !== enabled) return;
      const storageKey = storageKeyForScope(scope);
      const existing = await readStoredMap(storageKey);
      if (epoch !== cacheEpoch || scope !== accountScope) return;
      if (memoryCache.get(host) !== enabled) return;
      existing[host] = enabled;
      try {
        await addScopeToIndex(scope);
      } catch {
        return;
      }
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
  memoryCache.clear();
  hydratedScope = null;
  hydrating = null;
  updatedHostRevisions.clear();
  const clearing = persistQueue.catch(() => undefined).then(async () => {
    const persistedScopes = await readScopeIndex();
    for (const scope of persistedScopes.scopes) scopes.add(scope);
    await Promise.all(
      [...scopes].map((scope) =>
        AsyncStorage.removeItem(storageKeyForScope(scope)).catch(() => undefined),
      ),
    );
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

async function readStoredMap(storageKey: string): Promise<Record<string, boolean>> {
  try {
    const raw = await AsyncStorage.getItem(storageKey);
    return raw ? parseStoredMap(raw) : {};
  } catch {
    return {};
  }
}

async function readScopeIndex(): Promise<{ scopes: string[]; readable: boolean }> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_SCOPES_KEY);
    if (!raw) return { scopes: [], readable: true };
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return { scopes: [], readable: false };
    return {
      scopes: parsed.filter((item): item is string => typeof item === 'string'),
      readable: true,
    };
  } catch {
    return { scopes: [], readable: false };
  }
}

async function addScopeToIndex(scope: string): Promise<void> {
  const index = await readScopeIndex();
  if (index.scopes.includes(scope)) return;
  await AsyncStorage.setItem(STORAGE_SCOPES_KEY, JSON.stringify([...index.scopes, scope]));
}

function storageKeyForScope(scope: string): string {
  return `${STORAGE_KEY_PREFIX}.scope.${encodeURIComponent(scope || 'anonymous')}`;
}

function normalizeHostDeviceId(hostDeviceId: string): string {
  return typeof hostDeviceId === 'string' ? hostDeviceId.trim() : '';
}
