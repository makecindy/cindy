import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
  isSharedTaskPeer,
  type LinkAcceptPayload,
} from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { MobileMakerTransport, RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { formatRemoteError, isAutoRecoveringRemoteError } from '@/device-link/remoteStatus';
import { isAsyncStorageFullError } from './asyncStorageFull';
import type { QueueEditLockCallback } from './queueEditLifecycle';
import { remoteSessionStore } from './remoteSessionStore';
import type { InputProjection } from './types';

const STORAGE_KEY_PREFIX = 'cindy.remoteQueueEditLocks.v1.';
const MAX_PERSISTED_LOCKS = 64;
const PROBE_CLIENT_ID = '__cindy_edit_lock_probe__';
const PROBE_CLIENT_ID_ALT = '__cindy_edit_lock_probe_alt__';
const PROBE_INVALID_LOCK_ID = '!';
const STORAGE_DIAGNOSTIC_THROTTLE_MS = 30_000;
const STORAGE_LOCKED_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i;
const STORAGE_IO_RE = /SQLITE_IOERR|SQLITE_CORRUPT|\b(?:EACCES|EIO|ENOENT|ENOSPC|EPERM|EROFS)\b/i;

type StorageDiagnosticOperation = 'persist' | 'remove' | 'hydrate' | 'clear';
type StorageDiagnosticStage = 'read' | 'write' | 'list' | 'remove' | 'parse';
type StorageDiagnosticCode =
  | 'STORAGE_FULL'
  | 'STORAGE_LOCKED'
  | 'STORAGE_IO_ERROR'
  | 'JSON_PARSE_FAILED'
  | 'STORAGE_UNAVAILABLE';

interface StorageFailureThrottleEntry {
  code: StorageDiagnosticCode;
  lastLoggedAt: number;
  suppressed: number;
}

export type QueueEditLockPeerOpen = (deviceId: string) => Promise<Pick<LinkAcceptPayload, 'capabilities'>>;

interface RemoteEdit {
  owner: MobileAuthOwnerGeneration;
  deviceId: string;
  sessionId: string;
  input: Pick<MobileMakerTransport['input'], 'setEditLock'>;
  editLockId: string;
}

interface PersistedQueueEditLock {
  deviceId: string;
  sessionId: string;
  clientId: string;
  editLockId: string;
  verified?: boolean;
}

interface PendingUnlock extends RemoteEdit {
  clientId: string;
  verified?: boolean;
  inFlight?: boolean;
  retryRequested?: boolean;
  lastGeneration?: string;
  useLatestInvoke?: boolean;
}

interface RecoveryContext {
  readyGeneration: (deviceId: string) => string | undefined;
  invoke?: RemoteInvoke;
  openLink?: QueueEditLockPeerOpen;
}

const pending = new WeakMap<MobileAuthOwnerGeneration, Set<PendingUnlock>>();
const ownedInGeneration = new WeakMap<MobileAuthOwnerGeneration, Set<string>>();
const hydratedOwners = new WeakSet<MobileAuthOwnerGeneration>();
const hydratingOwners = new WeakSet<MobileAuthOwnerGeneration>();
const latestRecovery = new WeakMap<MobileAuthOwnerGeneration, RecoveryContext>();
const storageQueues = new Map<string, Promise<void>>();
const cachedPersistedByAccount = new Map<string, Map<string, PersistedQueueEditLock>>();
const storageFailureThrottle = new Map<string, StorageFailureThrottleEntry>();

function classifyStorageDiagnosticCode(error: unknown): StorageDiagnosticCode {
  if (isAsyncStorageFullError(error)) return 'STORAGE_FULL';
  if (error instanceof SyntaxError) return 'JSON_PARSE_FAILED';
  const codeField = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : '';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const sample = `${codeField} ${message}`;
  if (STORAGE_LOCKED_RE.test(sample)) return 'STORAGE_LOCKED';
  if (STORAGE_IO_RE.test(sample)) return 'STORAGE_IO_ERROR';
  return 'STORAGE_UNAVAILABLE';
}

function reportStorageDegradation(
  operation: StorageDiagnosticOperation,
  stage: StorageDiagnosticStage,
  error: unknown,
  explicitCode?: StorageDiagnosticCode,
): void {
  const code = explicitCode ?? classifyStorageDiagnosticCode(error);
  const key = `${operation}:${stage}`;
  const now = Date.now();
  const prev = storageFailureThrottle.get(key);
  if (prev && prev.code === code && now - prev.lastLoggedAt < STORAGE_DIAGNOSTIC_THROTTLE_MS) {
    prev.suppressed += 1;
    return;
  }
  const suppressed = prev?.suppressed ?? 0;
  storageFailureThrottle.set(key, { code, lastLoggedAt: now, suppressed: 0 });
  mobileDebugLog('warn', 'recovery', 'queue edit lock storage degraded', {
    operation,
    stage,
    code,
    ...(suppressed > 0 ? { suppressed } : {}),
  });
}

function reportStorageRecovered(
  operation: StorageDiagnosticOperation,
  stage: StorageDiagnosticStage,
): void {
  const key = `${operation}:${stage}`;
  const prev = storageFailureThrottle.get(key);
  if (!prev) return;
  storageFailureThrottle.delete(key);
  mobileDebugLog('info', 'recovery', 'queue edit lock storage recovered', {
    operation,
    stage,
    ...(prev.suppressed > 0 ? { suppressed: prev.suppressed } : {}),
  });
}

function storageKey(accountKey: string): string {
  return `${STORAGE_KEY_PREFIX}${accountKey}`;
}

function persistedLockKey(
  record: Pick<PersistedQueueEditLock, 'deviceId' | 'sessionId' | 'clientId' | 'editLockId'>,
): string {
  return JSON.stringify([record.deviceId, record.sessionId, record.clientId, record.editLockId]);
}

function createRecoveryInput(
  deviceId: string,
  invoke: RemoteInvoke,
): Pick<MobileMakerTransport['input'], 'setEditLock'> {
  return {
    setEditLock: (sessionId, clientId, locked, editLockId) =>
      invoke<InputProjection & { editLockId?: string }>(
        deviceId,
        'maker:input:set-edit-lock',
        editLockId ? [sessionId, clientId, locked, { editLockId }] : [sessionId, clientId, locked],
      ),
  };
}

function trimPersistedMap(map: Map<string, PersistedQueueEditLock>): void {
  while (map.size > MAX_PERSISTED_LOCKS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function parsePersistedLocks(
  raw: string | null,
  operation: StorageDiagnosticOperation,
): Map<string, PersistedQueueEditLock> {
  const map = new Map<string, PersistedQueueEditLock>();
  if (!raw) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    reportStorageRecovered(operation, 'parse');
  } catch (error) {
    reportStorageDegradation(operation, 'parse', error, 'JSON_PARSE_FAILED');
    return map;
  }
  if (!Array.isArray(parsed)) return map;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Partial<PersistedQueueEditLock>;
    if (
      typeof record.deviceId === 'string' && record.deviceId.length > 0
      && typeof record.sessionId === 'string' && record.sessionId.length > 0
      && typeof record.clientId === 'string' && record.clientId.length > 0
      && typeof record.editLockId === 'string' && record.editLockId.length > 0
    ) {
      const normalized: PersistedQueueEditLock = {
        deviceId: record.deviceId,
        sessionId: record.sessionId,
        clientId: record.clientId,
        editLockId: record.editLockId,
        ...(record.verified === true ? { verified: true } : {}),
      };
      map.set(persistedLockKey(normalized), normalized);
    }
  }
  trimPersistedMap(map);
  return map;
}

function enqueueStorage<T>(accountKey: string, task: () => Promise<T>): Promise<T> {
  const prev = storageQueues.get(accountKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tracked = next.then(() => undefined, () => undefined);
  storageQueues.set(accountKey, tracked);
  void tracked.finally(() => {
    if (storageQueues.get(accountKey) === tracked) storageQueues.delete(accountKey);
  });
  return next;
}

async function readPersistedMap(
  accountKey: string,
  operation: StorageDiagnosticOperation,
): Promise<Map<string, PersistedQueueEditLock>> {
  const cached = cachedPersistedByAccount.get(accountKey);
  if (cached) return cached;
  if (typeof AsyncStorage?.getItem !== 'function') {
    const empty = new Map<string, PersistedQueueEditLock>();
    cachedPersistedByAccount.set(accountKey, empty);
    return empty;
  }
  const raw = await AsyncStorage.getItem(storageKey(accountKey));
  const map = parsePersistedLocks(raw, operation);
  cachedPersistedByAccount.set(accountKey, map);
  return map;
}

async function writePersistedMap(accountKey: string, map: Map<string, PersistedQueueEditLock>): Promise<void> {
  trimPersistedMap(map);
  if (map.size === 0) {
    if (typeof AsyncStorage?.removeItem === 'function') {
      await AsyncStorage.removeItem(storageKey(accountKey));
    } else if (typeof AsyncStorage?.setItem === 'function') {
      await AsyncStorage.setItem(storageKey(accountKey), '[]');
    }
    return;
  }
  if (typeof AsyncStorage?.setItem === 'function') {
    await AsyncStorage.setItem(storageKey(accountKey), JSON.stringify([...map.values()]));
  }
}

function markOwnedInGeneration(owner: MobileAuthOwnerGeneration, key: string): void {
  const owned = ownedInGeneration.get(owner) ?? new Set<string>();
  owned.add(key);
  ownedInGeneration.set(owner, owned);
}

async function persistQueueEditLock(owner: MobileAuthOwnerGeneration, record: PersistedQueueEditLock): Promise<void> {
  const { accountKey } = owner;
  if (!accountKey) return;
  let stage: StorageDiagnosticStage = 'read';
  await enqueueStorage(accountKey, async () => {
    if (!isMobileAuthOwnerCurrent(owner)) return;
    stage = 'read';
    const map = await readPersistedMap(accountKey, 'persist');
    reportStorageRecovered('persist', 'read');
    const next = new Map(map);
    const key = persistedLockKey(record);
    next.delete(key);
    next.set(key, record);
    stage = 'write';
    await writePersistedMap(accountKey, next);
    cachedPersistedByAccount.set(accountKey, next);
    reportStorageRecovered('persist', 'write');
  }).catch((error: unknown) => {
    reportStorageDegradation('persist', stage, error);
  });
}

async function removePersistedQueueEditLock(accountKey: string, key: string): Promise<void> {
  if (!accountKey) return;
  let stage: StorageDiagnosticStage = 'read';
  await enqueueStorage(accountKey, async () => {
    stage = 'read';
    const map = await readPersistedMap(accountKey, 'remove');
    reportStorageRecovered('remove', 'read');
    const next = new Map(map);
    if (!next.delete(key)) return;
    stage = 'write';
    await writePersistedMap(accountKey, next);
    cachedPersistedByAccount.set(accountKey, next);
    reportStorageRecovered('remove', 'write');
  }).catch((error: unknown) => {
    reportStorageDegradation('remove', stage, error);
  });
}

export async function clearPersistedQueueEditLocks(accountKey?: string): Promise<void> {
  const normalized = accountKey?.trim() ?? '';
  if (normalized) {
    await enqueueStorage(normalized, async () => {
      cachedPersistedByAccount.delete(normalized);
      if (typeof AsyncStorage?.removeItem === 'function') {
        await AsyncStorage.removeItem(storageKey(normalized));
        reportStorageRecovered('clear', 'remove');
      }
    }).catch((error: unknown) => {
      reportStorageDegradation('clear', 'remove', error);
    });
    return;
  }
  const pendingQueues = [...storageQueues.values()];
  if (pendingQueues.length > 0) {
    await Promise.allSettled(pendingQueues);
  }
  cachedPersistedByAccount.clear();
  if (typeof AsyncStorage?.getAllKeys !== 'function' || typeof AsyncStorage?.multiRemove !== 'function') return;
  let keys: readonly string[];
  try {
    keys = await AsyncStorage.getAllKeys();
    reportStorageRecovered('clear', 'list');
  } catch (error) {
    reportStorageDegradation('clear', 'list', error);
    return;
  }
  const targets = keys.filter(key => key.startsWith(STORAGE_KEY_PREFIX));
  if (targets.length > 0) {
    try {
      await AsyncStorage.multiRemove(targets);
      reportStorageRecovered('clear', 'remove');
    } catch (error) {
      reportStorageDegradation('clear', 'remove', error);
    }
  }
}

async function send(edit: RemoteEdit, clientId: string, locked: boolean) {
  if (!isMobileAuthOwnerCurrent(edit.owner)) throw new Error('OWNER_CHANGED');
  const epoch = remoteSessionStore.captureInputProjectionAuthorityEpoch(edit.sessionId);
  const projection = await edit.input.setEditLock(edit.sessionId, clientId, locked, edit.editLockId);
  if (isMobileAuthOwnerCurrent(edit.owner) && projection?.sessionId === edit.sessionId) {
    remoteSessionStore.setInputProjectionIfCurrent(edit.sessionId, projection, epoch, { expectedDeviceId: edit.deviceId });
  }
  return projection?.sessionId === edit.sessionId && projection.editLockId === edit.editLockId;
}

function isIdScopedEditLockSupportedError(error: unknown): boolean {
  const formatted = formatRemoteError(error);
  return formatted.includes('INVALID_PARAMS') && formatted.includes('Invalid queue edit lock id');
}

type IdScopedEditLockSupport = 'supported' | 'unsupported' | 'defer';

async function checkIdScopedEditLockSupport(
  edit: RemoteEdit,
  clientId: string,
  openLink?: QueueEditLockPeerOpen,
): Promise<IdScopedEditLockSupport> {
  if (!isMobileAuthOwnerCurrent(edit.owner)) throw new Error('OWNER_CHANGED');
  if (openLink) {
    const accepted = await openLink(edit.deviceId);
    if (!isMobileAuthOwnerCurrent(edit.owner)) throw new Error('OWNER_CHANGED');
    if (accepted?.capabilities?.includes(DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1)) {
      return 'supported';
    }
    if (isSharedTaskPeer(edit.deviceId)) return 'unsupported';
  } else if (isSharedTaskPeer(edit.deviceId)) {
    return 'defer';
  }
  const probeClientId = clientId === PROBE_CLIENT_ID ? PROBE_CLIENT_ID_ALT : PROBE_CLIENT_ID;
  try {
    await edit.input.setEditLock(edit.sessionId, probeClientId, false, PROBE_INVALID_LOCK_ID);
    return 'unsupported';
  } catch (error) {
    if (isIdScopedEditLockSupportedError(error)) return 'supported';
    throw error;
  }
}

async function retry(unlock: PendingUnlock, entries: Set<PendingUnlock>) {
  if (unlock.inFlight) {
    unlock.retryRequested = true;
    return;
  }
  unlock.inFlight = true;
  try {
    const latest = latestRecovery.get(unlock.owner);
    const target = unlock.useLatestInvoke && latest?.invoke
      ? { ...unlock, input: createRecoveryInput(unlock.deviceId, latest.invoke) }
      : unlock;
    if (!unlock.verified) {
      const support = await checkIdScopedEditLockSupport(target, unlock.clientId, latest?.openLink);
      if (support === 'defer') {
        unlock.lastGeneration = undefined;
        return;
      }
      if (support === 'unsupported') {
        entries.delete(unlock);
        void removePersistedQueueEditLock(unlock.owner.accountKey, persistedLockKey(unlock));
        return;
      }
      unlock.verified = true;
    }
    await send(target, unlock.clientId, false);
    entries.delete(unlock);
    void removePersistedQueueEditLock(unlock.owner.accountKey, persistedLockKey(unlock));
  } catch (error) {
    if (!isAutoRecoveringRemoteError(error)) {
      entries.delete(unlock);
      if (isMobileAuthOwnerCurrent(unlock.owner)) {
        void removePersistedQueueEditLock(unlock.owner.accountKey, persistedLockKey(unlock));
      }
    }
  } finally {
    unlock.inFlight = false;
    if (unlock.retryRequested && entries.has(unlock)) {
      unlock.retryRequested = false;
      void retry(unlock, entries);
    }
  }
}

function triggerPendingUnlocks(
  entries: Set<PendingUnlock>,
  readyGeneration: (deviceId: string) => string | undefined,
): void {
  for (const unlock of entries) {
    const generation = readyGeneration(unlock.deviceId);
    if (generation === undefined) {
      unlock.lastGeneration = undefined;
      continue;
    }
    if (generation === unlock.lastGeneration) continue;
    unlock.lastGeneration = generation;
    void retry(unlock, entries);
  }
}

function hydratePersistedUnlocks(owner: MobileAuthOwnerGeneration): void {
  const { accountKey } = owner;
  if (!accountKey || hydratedOwners.has(owner) || hydratingOwners.has(owner)) return;
  hydratingOwners.add(owner);
  void enqueueStorage(accountKey, async () => {
    if (!isMobileAuthOwnerCurrent(owner)) return;
    const map = await readPersistedMap(accountKey, 'hydrate');
    reportStorageRecovered('hydrate', 'read');
    if (!isMobileAuthOwnerCurrent(owner)) return;
    hydratedOwners.add(owner);
    if (map.size === 0) return;
    const owned = ownedInGeneration.get(owner);
    const latest = latestRecovery.get(owner);
    if (!latest?.invoke) return;
    const entries = pending.get(owner) ?? new Set<PendingUnlock>();
    const existingKeys = new Set<string>();
    for (const entry of entries) existingKeys.add(persistedLockKey(entry));
    let added = false;
    for (const [key, record] of map) {
      if (owned?.has(key) || existingKeys.has(key)) continue;
      entries.add({
        owner,
        deviceId: record.deviceId,
        sessionId: record.sessionId,
        clientId: record.clientId,
        editLockId: record.editLockId,
        verified: record.verified === true,
        input: createRecoveryInput(record.deviceId, latest.invoke),
        useLatestInvoke: true,
      });
      existingKeys.add(key);
      added = true;
    }
    if (!added) return;
    pending.set(owner, entries);
    const currentRecovery = latestRecovery.get(owner);
    if (currentRecovery && isMobileAuthOwnerCurrent(owner)) {
      triggerPendingUnlocks(entries, currentRecovery.readyGeneration);
    }
  })
    .catch((error: unknown) => {
      reportStorageDegradation('hydrate', 'read', error);
    })
    .finally(() => {
      hydratingOwners.delete(owner);
    });
}

export function recoverQueueEditUnlocks(
  readyGeneration: (deviceId: string) => string | undefined,
  invoke?: RemoteInvoke,
  openLink?: QueueEditLockPeerOpen,
): void {
  const owner = getMobileAuthOwner();
  if (owner.accountKey && (invoke || openLink)) {
    const prev = latestRecovery.get(owner);
    latestRecovery.set(owner, {
      readyGeneration,
      invoke: invoke ?? prev?.invoke,
      openLink: openLink ?? prev?.openLink,
    });
    if (invoke) hydratePersistedUnlocks(owner);
  }
  const entries = pending.get(owner);
  if (!entries) return;
  triggerPendingUnlocks(entries, readyGeneration);
}

export function createRemoteQueueEditLock({
  onError, ...edit
}: RemoteEdit & { onError(clientId: string, error: unknown): void }): QueueEditLockCallback {
  let mayBeHeld = false;
  let verified = false;
  const callback: QueueEditLockCallback = async (clientId, locked) => {
    const record: PersistedQueueEditLock = {
      deviceId: edit.deviceId,
      sessionId: edit.sessionId,
      clientId,
      editLockId: edit.editLockId,
    };
    const key = persistedLockKey(record);
    if (locked) {
      if (!isMobileAuthOwnerCurrent(edit.owner)) {
        throw new Error('OWNER_CHANGED');
      }
      mayBeHeld = true;
      markOwnedInGeneration(edit.owner, key);
      await persistQueueEditLock(edit.owner, record);
    }
    try {
      const matched = await send(edit, clientId, locked);
      if (locked) {
        mayBeHeld = matched;
        verified = matched;
        if (matched) {
          await persistQueueEditLock(edit.owner, { ...record, verified: true });
        } else {
          void removePersistedQueueEditLock(edit.owner.accountKey, key);
        }
      } else {
        mayBeHeld = false;
        verified = false;
        void removePersistedQueueEditLock(edit.owner.accountKey, key);
      }
    } catch (error) {
      if (locked) {
        if (!isAutoRecoveringRemoteError(error)) {
          mayBeHeld = false;
          verified = false;
          void removePersistedQueueEditLock(edit.owner.accountKey, key);
        }
      } else if (!isAutoRecoveringRemoteError(error) && isMobileAuthOwnerCurrent(edit.owner)) {
        mayBeHeld = false;
        verified = false;
        void removePersistedQueueEditLock(edit.owner.accountKey, key);
      }
      if (isMobileAuthOwnerCurrent(edit.owner)) onError(clientId, error);
      throw error;
    }
  };
  callback.onExitReleaseFailure = (clientId, error) => {
    if (!mayBeHeld || !isAutoRecoveringRemoteError(error) || !isMobileAuthOwnerCurrent(edit.owner)) return;
    const isVerified = verified;
    mayBeHeld = false;
    verified = false;
    const entries = pending.get(edit.owner) ?? new Set<PendingUnlock>();
    pending.set(edit.owner, entries);
    const unlock: PendingUnlock = { ...edit, clientId, verified: isVerified };
    entries.add(unlock);
    void retry(unlock, entries);
  };
  return callback;
}
