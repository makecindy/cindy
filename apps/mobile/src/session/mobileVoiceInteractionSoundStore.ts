import AsyncStorage from '@react-native-async-storage/async-storage';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';

const STORAGE_KEY_PREFIX = 'xdt.mobileVoiceInteractionSound.v1';
const STORAGE_SCOPES_KEY = `${STORAGE_KEY_PREFIX}.scopes`;
const SAVE_OPERATION = 'mobile_voice_interaction_sound_save';
const CLEAR_OPERATION = 'mobile_voice_interaction_sound_clear';
const STORAGE_FAILURE_LOG_THROTTLE_MS = 30_000;
const KNOWN_STORAGE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EACCES', 'EBUSY', 'EIO', 'ENOENT', 'ENOMEM', 'ENOSPC', 'EPERM', 'EROFS',
]);

type ScopeIndexFailureStage = 'read_failed' | 'index_corrupt';
type StorageFailureOperation = typeof SAVE_OPERATION | typeof CLEAR_OPERATION;
type StorageFailureStage =
  | ScopeIndexFailureStage
  | 'data_read_failed'
  | 'index_write_failed'
  | 'data_write_failed'
  | 'remove_failed'
  | 'index_shrink_failed'
  | 'index_remove_failed';
type ScopeIndexReadResult =
  | { scopes: string[]; readable: true }
  | { scopes: string[]; readable: false; stage: ScopeIndexFailureStage; errorCode: string };

const lastStorageFailureLogAtMs = new Map<string, number>();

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
      const isCurrentWrite = () =>
        epoch === cacheEpoch && scope === accountScope && writeClearEpoch === clearEpoch;
      if (!isCurrentWrite()) return;
      if (memoryCache.get(host) !== enabled) return;
      const storageKey = storageKeyForScope(scope);
      const stored = await readStoredMap(storageKey);
      if (!stored.ok) {
        if (isCurrentWrite()) {
          recordStorageFailure(SAVE_OPERATION, 'data_read_failed', stored.errorCode);
        }
        return;
      }
      clearStorageFailureThrottle(SAVE_OPERATION, 'data_read_failed');
      const existing = stored.map;
      if (!isCurrentWrite()) return;
      if (memoryCache.get(host) !== enabled) return;
      existing[host] = enabled;
      let indexed = false;
      try {
        indexed = await addScopeToIndex(scope, () => writeClearEpoch === clearEpoch);
      } catch (error) {
        if (isCurrentWrite()) {
          recordStorageFailure(SAVE_OPERATION, 'index_write_failed', readKnownErrorCode(error));
        }
        return;
      }
      if (indexed) clearStorageFailureThrottle(SAVE_OPERATION, 'index_write_failed');
      if (!indexed || writeClearEpoch !== clearEpoch) return;
      await AsyncStorage.setItem(storageKey, JSON.stringify(existing)).then(
        () => {
          clearStorageFailureThrottle(SAVE_OPERATION, 'data_write_failed');
        },
        (error) => {
          if (isCurrentWrite()) {
            recordStorageFailure(SAVE_OPERATION, 'data_write_failed', readKnownErrorCode(error));
          }
        },
      );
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
    if (persistedScopes.readable) {
      clearStorageFailureThrottle(CLEAR_OPERATION, 'read_failed');
      clearStorageFailureThrottle(CLEAR_OPERATION, 'index_corrupt');
    } else {
      recordStorageFailure(CLEAR_OPERATION, persistedScopes.stage, persistedScopes.errorCode);
    }
    for (const scope of persistedScopes.scopes) scopes.add(scope);
    const failedScopes: string[] = [];
    const failedErrorCodes: string[] = [];
    await Promise.all(
      [...scopes].map(async (scope) => {
        try {
          await AsyncStorage.removeItem(storageKeyForScope(scope));
        } catch (error) {
          failedScopes.push(scope);
          failedErrorCodes.push(readKnownErrorCode(error));
        }
      }),
    );
    if (failedScopes.length > 0) {
      recordStorageFailure(CLEAR_OPERATION, 'remove_failed', failedErrorCodes[0] ?? 'UNKNOWN');
      for (const scope of failedScopes) knownScopes.add(scope);
      if (persistedScopes.readable) {
        await AsyncStorage.setItem(STORAGE_SCOPES_KEY, JSON.stringify(failedScopes)).then(
          () => {
            clearStorageFailureThrottle(CLEAR_OPERATION, 'index_shrink_failed');
          },
          (error) => {
            recordStorageFailure(CLEAR_OPERATION, 'index_shrink_failed', readKnownErrorCode(error));
          },
        );
      }
      return;
    }
    clearStorageFailureThrottle(CLEAR_OPERATION, 'remove_failed');
    if (persistedScopes.readable) {
      await AsyncStorage.removeItem(STORAGE_SCOPES_KEY).then(
        () => {
          clearStorageFailureThrottle(CLEAR_OPERATION, 'index_remove_failed');
        },
        (error) => {
          recordStorageFailure(CLEAR_OPERATION, 'index_remove_failed', readKnownErrorCode(error));
        },
      );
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
  resetStorageFailureDiagnosticsForTests();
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

type StoredMapReadResult =
  | { ok: true; map: Record<string, boolean> }
  | { ok: false; errorCode: string };

async function readStoredMap(storageKey: string): Promise<StoredMapReadResult> {
  try {
    const raw = await AsyncStorage.getItem(storageKey);
    return { ok: true, map: raw === null ? {} : parseStoredMap(raw) };
  } catch (error) {
    return { ok: false, errorCode: readKnownErrorCode(error) };
  }
}

function readKnownErrorCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return typeof code === 'string' && KNOWN_STORAGE_ERROR_CODES.has(code) ? code : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

function storageFailureKey(operation: StorageFailureOperation, stage: StorageFailureStage): string {
  return `${operation}:${stage}`;
}

function recordStorageFailure(
  operation: StorageFailureOperation,
  stage: StorageFailureStage,
  errorCode: string,
): void {
  try {
    const key = storageFailureKey(operation, stage);
    const now = Date.now();
    const last = lastStorageFailureLogAtMs.get(key);
    if (last !== undefined && now >= last && now - last < STORAGE_FAILURE_LOG_THROTTLE_MS) return;
    lastStorageFailureLogAtMs.set(key, now);
    mobileDebugLog('warn', 'voice', 'interaction sound persist skipped', {
      operation,
      stage,
      errorCode,
    });
  } catch {
  }
}

function clearStorageFailureThrottle(
  operation: StorageFailureOperation,
  stage: StorageFailureStage,
): void {
  lastStorageFailureLogAtMs.delete(storageFailureKey(operation, stage));
}

function resetScopeIndexReadFailureDiagnostic(): void {
  clearStorageFailureThrottle(SAVE_OPERATION, 'read_failed');
  clearStorageFailureThrottle(SAVE_OPERATION, 'index_corrupt');
}

function resetStorageFailureDiagnosticsForTests(): void {
  lastStorageFailureLogAtMs.clear();
}

async function readScopeIndex(): Promise<ScopeIndexReadResult> {
  try {
    if (typeof AsyncStorage.multiGet !== 'function') {
      return { scopes: [], readable: false, stage: 'read_failed', errorCode: 'MULTI_GET_UNAVAILABLE' };
    }
    const entries: unknown = await AsyncStorage.multiGet([STORAGE_SCOPES_KEY]);
    if (!Array.isArray(entries) || entries.length !== 1) {
      return { scopes: [], readable: false, stage: 'read_failed', errorCode: 'STORAGE_ENTRY_INVALID' };
    }
    const entry: unknown = entries[0];
    if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== STORAGE_SCOPES_KEY) {
      return { scopes: [], readable: false, stage: 'read_failed', errorCode: 'STORAGE_ENTRY_INVALID' };
    }
    const raw: unknown = entry[1];
    if (raw === null) {
      resetScopeIndexReadFailureDiagnostic();
      return { scopes: [], readable: true };
    }
    if (typeof raw !== 'string') {
      return { scopes: [], readable: false, stage: 'read_failed', errorCode: 'STORAGE_ENTRY_INVALID' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { scopes: [], readable: false, stage: 'index_corrupt', errorCode: 'INVALID_JSON' };
    }
    if (!Array.isArray(parsed)) {
      return { scopes: [], readable: false, stage: 'index_corrupt', errorCode: 'INVALID_INDEX_FORMAT' };
    }
    const scopes = parsed.filter((item): item is string => typeof item === 'string');
    if (scopes.length !== parsed.length) {
      return { scopes, readable: false, stage: 'index_corrupt', errorCode: 'INVALID_INDEX_ENTRY' };
    }
    resetScopeIndexReadFailureDiagnostic();
    return { scopes, readable: true };
  } catch (error) {
    return { scopes: [], readable: false, stage: 'read_failed', errorCode: readKnownErrorCode(error) };
  }
}

async function addScopeToIndex(scope: string, shouldContinue: () => boolean): Promise<boolean> {
  const index = await readScopeIndex();
  if (!shouldContinue()) return false;
  if (!index.readable) {
    recordStorageFailure(SAVE_OPERATION, index.stage, index.errorCode);
    return false;
  }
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
