import type { Message, Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import {
  isDataOwnerGenerationCurrent,
  getDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const log = createLogger('device-link:mirror-cache');

const SESSION_LIST_PERSIST_DEBOUNCE_MS = 1200;
const LIST_MESSAGE_PERSIST_DEBOUNCE_MS = SESSION_LIST_PERSIST_DEBOUNCE_MS;
const MAX_PENDING_LIST_MESSAGES = 50;

type MirrorCacheBridge = typeof window.electronAPI.deviceLink.mirrorCache;

function bridge(): MirrorCacheBridge | null {
  if (typeof window === 'undefined') return null;
  return (window.electronAPI?.deviceLink?.mirrorCache as MirrorCacheBridge | undefined) ?? null;
}

const TOKEN_READ_WAIT_TIMEOUT_MS = 3000;

function tokenReadWithin<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), TOKEN_READ_WAIT_TIMEOUT_MS);
  });
  return Promise.race([read, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

interface PendingProtectedRead {
  readonly owner: DataOwnerGeneration;
  readonly done: Promise<void>;
}

const pendingProtectedRead = new Map<string, PendingProtectedRead>();
const pendingMessageClears = new Map<string, Promise<number | undefined>>();

function afterProtectedRead<T>(
  sessionId: string,
  entry: PendingProtectedRead,
  pick: () => T | undefined,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), TOKEN_READ_WAIT_TIMEOUT_MS);
  });
  return Promise.race([entry.done.then(() => 'done' as const), timeout]).then((outcome) => {
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === 'timeout') {
      if (pendingProtectedRead.get(sessionId) === entry) pendingProtectedRead.delete(sessionId);
      return undefined;
    }
    if (!isDataOwnerGenerationCurrent(entry.owner)) return undefined;
    return pick();
  });
}

export async function readCachedMessages(deviceId: string, sessionId: string, onHistory?: (value: unknown) => void): Promise<Message[]> {
  const api = bridge();
  if (!api || !deviceId || !sessionId) return [];
  const ownerAtStart = getDataOwnerGeneration();
  const read = (async (): Promise<Message[]> => {
    try {
      const result = await api.getMessages(deviceId, sessionId);
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return [];
      const accountCounter =
        typeof result?.accountCounter === 'number'
        && Number.isInteger(result.accountCounter)
        && result.accountCounter >= 0
          ? result.accountCounter
          : undefined;
      if (accountCounter === undefined) return [];
      rememberMainInvalidation(sessionId, result?.invalidation);
      rememberOwnerToken(sessionId, result?.ownerToken);
      rememberAccountCounter(sessionId, accountCounter);
      onHistory?.(result.historyView);
      return Array.isArray(result?.messages) ? (result.messages as unknown as Message[]) : [];
    } catch (err) {
      log.debug('read cached messages failed', err);
      return [];
    }
  })();
  const done = read.then(() => undefined, () => undefined);
  const entry: PendingProtectedRead = { owner: ownerAtStart, done };
  pendingProtectedRead.set(sessionId, entry);
  void done.finally(() => {
    if (pendingProtectedRead.get(sessionId) === entry) pendingProtectedRead.delete(sessionId);
  });
  return read;
}

interface PendingListBatch {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly owner: DataOwnerGeneration;
  readonly localToken: number;
  queued: Message[];
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingListMessages = new Map<string, PendingListBatch>();

const listBatchKey = (deviceId: string, sessionId: string) => `${deviceId}\0${sessionId}`;

function enqueueListMessage(list: readonly Message[], message: Message): Message[] {
  return [...list.filter((row) => row.id !== message.id && (!message.clientId || row.clientId !== message.clientId)), message];
}

function dispatchListBatch(deviceId: string, sessionId: string, rows: readonly Message[]): void {
  void persistCachedMessages(deviceId, sessionId, rows, invalidationAtRequestStart(deviceId, sessionId),
    ownerTokenAtRequestStart(sessionId), accountCounterAtRequestStart(sessionId), undefined, true);
}

function flushPendingListBatch(key: string, entry: PendingListBatch): void {
  entry.timer = null;
  if (pendingListMessages.get(key) !== entry) return;
  if (!isDataOwnerGenerationCurrent(entry.owner) || entry.localToken !== sessionCacheInvalidationToken(entry.sessionId) || entry.queued.length === 0) {
    pendingListMessages.delete(key);
    return;
  }
  const batch = entry.queued;
  entry.queued = [];
  entry.timer = setTimeout(() => flushPendingListBatch(key, entry), LIST_MESSAGE_PERSIST_DEBOUNCE_MS);
  dispatchListBatch(entry.deviceId, entry.sessionId, batch);
}

function cancelPendingListMessages(predicate?: (entry: PendingListBatch) => boolean): void {
  for (const [key, entry] of pendingListMessages) {
    if (predicate && !predicate(entry)) continue;
    if (entry.timer) clearTimeout(entry.timer);
    pendingListMessages.delete(key);
  }
}

export function persistListMessage(deviceId: string, sessionId: string, message: Message): void {
  const pending = pendingProtectedRead.get(sessionId);
  if (!knownOwnerToken.has(sessionId) && (!pending || !isDataOwnerGenerationCurrent(pending.owner))) {
    void readCachedMessages(deviceId, sessionId);
  }
  const owner = getDataOwnerGeneration();
  const localToken = sessionCacheInvalidationToken(sessionId);
  const key = listBatchKey(deviceId, sessionId);
  let existing = pendingListMessages.get(key);
  if (existing && (!isDataOwnerGenerationCurrent(existing.owner) || existing.localToken !== localToken)) {
    if (existing.timer) clearTimeout(existing.timer);
    pendingListMessages.delete(key);
    existing = undefined;
  }
  if (!existing) {
    const entry: PendingListBatch = { deviceId, sessionId, owner, localToken, queued: [], timer: null };
    entry.timer = setTimeout(() => flushPendingListBatch(key, entry), LIST_MESSAGE_PERSIST_DEBOUNCE_MS);
    pendingListMessages.set(key, entry);
    dispatchListBatch(deviceId, sessionId, [message]);
    return;
  }
  existing.queued = enqueueListMessage(existing.queued, message);
  if (existing.queued.length >= MAX_PENDING_LIST_MESSAGES) {
    if (existing.timer) clearTimeout(existing.timer);
    flushPendingListBatch(key, existing);
  } else if (!existing.timer) {
    existing.timer = setTimeout(() => flushPendingListBatch(key, existing), LIST_MESSAGE_PERSIST_DEBOUNCE_MS);
  }
}

const knownMainInvalidation = new Map<string, number>();

const knownOwnerToken = new Map<string, string>();

const knownAccountCounter = new Map<string, number>();

function rememberMainInvalidation(sessionId: string, value: number | undefined): void {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    knownMainInvalidation.set(sessionId, value);
  }
}

function rememberOwnerToken(sessionId: string, value: string | undefined): void {
  if (typeof value === 'string' && value.length > 0) {
    knownOwnerToken.set(sessionId, value);
  }
}

function rememberAccountCounter(sessionId: string, value: number | undefined): void {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    knownAccountCounter.set(sessionId, value);
  }
}

export function knownOwnerTokenFor(sessionId: string): string | undefined {
  return knownOwnerToken.get(sessionId);
}

export function ownerTokenAtRequestStart(
  sessionId: string,
): string | undefined | Promise<string | undefined> {
  const known = knownOwnerToken.get(sessionId);
  if (typeof known === 'string') return known;
  const pending = pendingProtectedRead.get(sessionId);
  if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
    return afterProtectedRead(sessionId, pending, () => knownOwnerToken.get(sessionId));
  }
  return undefined;
}

export function accountCounterAtRequestStart(
  sessionId: string,
): number | undefined | Promise<number | undefined> {
  const known = knownAccountCounter.get(sessionId);
  if (typeof known === 'number') return known;
  const pending = pendingProtectedRead.get(sessionId);
  if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
    return afterProtectedRead(sessionId, pending, () => knownAccountCounter.get(sessionId));
  }
  return undefined;
}

export function persistCachedMessages(
  deviceId: string,
  sessionId: string,
  rows: readonly Message[],
  expectedInvalidation?: number | Promise<number | undefined>,
  expectedOwnerToken?: string | Promise<string | undefined>,
  expectedAccountCounter?: number | Promise<number | undefined>,
  historyView?: string,
  mergeListMessage?: boolean,
): Promise<number | undefined> {
  const api = bridge();
  if (!api || !deviceId || !sessionId) return Promise.resolve(undefined);
  if (!mergeListMessage && rows.length > 0) {
    cancelPendingListMessages((entry) => entry.deviceId === deviceId && entry.sessionId === sessionId);
  }
  const historyArgs: [historyView?: string, mergeListMessage?: boolean] = mergeListMessage
    ? [historyView, true] : historyView !== undefined ? [historyView] : [];
  const owner = getDataOwnerGeneration();
  const localToken = sessionCacheInvalidationToken(sessionId);
  const dispatch = (
    expected: number | undefined,
    ownerToken: string | undefined,
    accountCounter: number | undefined,
  ): Promise<number | undefined> => {
    if (!isDataOwnerGenerationCurrent(owner) || localToken !== sessionCacheInvalidationToken(sessionId)) return Promise.resolve(undefined);
    return api
      .putMessages(
        deviceId,
        sessionId,
        rows as unknown as Record<string, unknown>[],
        expected,
        ownerToken,
        accountCounter,
        ...historyArgs,
      )
      .then((result) => {
        if (!isDataOwnerGenerationCurrent(owner) || localToken !== sessionCacheInvalidationToken(sessionId)) return undefined;
        rememberMainInvalidation(sessionId, result?.invalidation);
        return result?.invalidation;
      })
      .catch((err: unknown) => { log.debug('persist cached messages failed', err); return undefined; });
  };
  if (
    (typeof expectedInvalidation === 'number' || expectedInvalidation === undefined)
    && (typeof expectedOwnerToken === 'string' || expectedOwnerToken === undefined)
    && (typeof expectedAccountCounter === 'number' || expectedAccountCounter === undefined)
  ) {
    return dispatch(expectedInvalidation, expectedOwnerToken, expectedAccountCounter);
  }
  return Promise.all([
    expectedInvalidation instanceof Promise
      ? expectedInvalidation
      : Promise.resolve(expectedInvalidation),
    expectedOwnerToken instanceof Promise ? expectedOwnerToken : Promise.resolve(expectedOwnerToken),
    expectedAccountCounter instanceof Promise
      ? expectedAccountCounter
      : Promise.resolve(expectedAccountCounter),
  ] as const)
    .then(([expected, ownerToken, accountCounter]) =>
      dispatch(expected, ownerToken, accountCounter),
    )
    .catch((err: unknown) => { log.debug('persist cached messages failed', err); return undefined; });
}

export function invalidationAtRequestStart(
  deviceId: string,
  sessionId: string,
): number | Promise<number | undefined> {
  const clearing = pendingMessageClears.get(sessionId);
  if (clearing) return clearing;
  const known = knownMainInvalidation.get(sessionId);
  if (typeof known === 'number') return known;
  const api = bridge();
  if (!api || !deviceId || !sessionId) return Promise.resolve(undefined);
  const ownerAtStart = getDataOwnerGeneration();
  return tokenReadWithin(api.getMessages(deviceId, sessionId))
    .then((result) => {
      if (!result || !isDataOwnerGenerationCurrent(ownerAtStart)) return undefined;
      rememberMainInvalidation(sessionId, result.invalidation);
      return typeof result.invalidation === 'number' ? result.invalidation : undefined;
    })
    .catch(() => undefined);
}

export function knownMainInvalidationFor(sessionId: string): number | undefined {
  return knownMainInvalidation.get(sessionId);
}

export function clearCachedMessages(deviceId: string, sessionId: string): void {
  cancelPendingListMessages((entry) => entry.sessionId === sessionId);
  invalidationTokens.set(sessionId, (invalidationTokens.get(sessionId) ?? 0) + 1);
  knownMainInvalidation.delete(sessionId);
  const clearing = tokenReadWithin(persistCachedMessages(deviceId, sessionId, []));
  pendingMessageClears.set(sessionId, clearing);
  void clearing.finally(() => {
    if (pendingMessageClears.get(sessionId) === clearing) pendingMessageClears.delete(sessionId);
  });
}

const invalidationTokens = new Map<string, number>();

export function sessionCacheInvalidationToken(sessionId: string): number {
  return invalidationTokens.get(sessionId) ?? 0;
}

export interface CachedDeviceSessionsSnapshot {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: Session[];
}

let knownSessionListOwnerToken: string | undefined;

let knownSessionListAccountCounter: number | undefined;

export function sessionListOwnerTokensReady(): boolean {
  return typeof knownSessionListOwnerToken === 'string'
    && typeof knownSessionListAccountCounter === 'number';
}

export async function readCachedSessionList(isActive?: () => boolean): Promise<CachedDeviceSessionsSnapshot[]> {
  const api = bridge();
  if (!api) return [];
  const ownerAtStart = getDataOwnerGeneration();
  try {
    const result = await api.getSessionList();
    if (!isDataOwnerGenerationCurrent(ownerAtStart) || isActive?.() === false) return [];
    if (typeof result?.ownerToken === 'string' && result.ownerToken.length > 0) {
      knownSessionListOwnerToken = result.ownerToken;
    }
    if (
      typeof result?.accountCounter === 'number'
      && Number.isInteger(result.accountCounter)
      && result.accountCounter >= 0
    ) {
      knownSessionListAccountCounter = result.accountCounter;
    }
    if (!Array.isArray(result?.devices)) return [];
    return result.devices.map((device) => ({
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      projectAliases: device.projectAliases,
      sessions: (device.sessions ?? []) as unknown as Session[],
    }));
  } catch (err) {
    log.debug('read cached session list failed', err);
    return [];
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCollect: (() => readonly CachedDeviceSessionsSnapshot[]) | null = null;

export function scheduleSessionListPersist(
  collect: () => readonly CachedDeviceSessionsSnapshot[],
  debounceMs: number = SESSION_LIST_PERSIST_DEBOUNCE_MS,
): void {
  if (!bridge()) return;
  const ownerAtSchedule = getDataOwnerGeneration();
  pendingCollect = collect;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const fn = pendingCollect;
    pendingCollect = null;
    if (!fn) return;
    if (!isDataOwnerGenerationCurrent(ownerAtSchedule)) return;
    try {
      writeSessionListNow(fn(), knownSessionListOwnerToken, knownSessionListAccountCounter);
    } catch (err) {
      log.debug('collect session list snapshot failed', err);
    }
  }, debounceMs);
}

function writeSessionListNow(
  devices: readonly CachedDeviceSessionsSnapshot[],
  expectedOwnerToken?: string,
  expectedAccountCounter?: number,
): void {
  const api = bridge();
  if (!api) return;
  void api
    .putSessionList(
      devices.map((device) => ({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        projectAliases: device.projectAliases,
        sessions: device.sessions as unknown as Record<string, unknown>[],
      })),
      expectedOwnerToken,
      expectedAccountCounter,
    )
    .catch((err: unknown) => log.debug('persist session list failed', err));
}

export function clearCachedDevice(deviceId: string): void {
  cancelPendingListMessages((entry) => entry.deviceId === deviceId);
  const api = bridge();
  if (!api || !deviceId) return;
  void api.clear(deviceId).catch((err: unknown) => log.debug('clear device cache failed', err));
}

export function cancelSessionListPersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingCollect = null;
}

export function clearMirrorCacheAccountState(): void {
  cancelPendingListMessages();
  knownOwnerToken.clear();
  knownMainInvalidation.clear();
  knownAccountCounter.clear();
  knownSessionListOwnerToken = undefined;
  knownSessionListAccountCounter = undefined;
  pendingProtectedRead.clear();
  pendingMessageClears.clear();
}

export const __testing = {
  writeSessionListNow,
  clearMirrorCacheAccountState,
};
