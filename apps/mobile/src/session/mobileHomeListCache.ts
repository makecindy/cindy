import { timedLocalStallWork, timedStallWork } from '@/debug/stallWork';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { utf8ByteLength } from './utf8ByteLength';
export { utf8ByteLength } from './utf8ByteLength';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { projectAliasesForCache } from './remoteProjectAliases';
import { cachedProjectAliases, projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';
import { normalizeHomeDisplayOrder, type HomeDisplayOrder } from './homeProjectOrder';
import { parseTaskCompanion, parseTaskTeammate } from './teammateTaskSource';
import { getSessionListActivityAt, pendingSessionInterruptionKind, isSessionRightStatusWaitingOrError } from '@cindy/maker-shared/session-activity';
import { compareSessionListStrings, type RemoteScheduleAutoRun, type RemoteSessionScheduleInfo } from '@cindy/maker-shared/session-list';
import { normalizeTaskTags } from '@cindy/maker-shared';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  parseOfflineInboxSignals,
  type OfflineInboxSignalIndex,
  type OfflineInboxSignals,
} from '@/session/offlineInboxSignals';
import type { RemoteSession } from '@/session/types';
import { normalizeRemoteMoney } from '@/session/remoteMoney';
import { resolveMobileSessionRightStatus } from '@/session/sessionRightStatus';

const STORAGE_KEY_PREFIX = 'xdt.mobileHomeListCache.v2.';
const LEGACY_STORAGE_KEY = 'xdt.mobileHomeListCache.v1';
export const MAX_CACHED_HOME_DEVICES = 16;
export const MAX_CACHED_HOME_SESSIONS_PER_DEVICE = 240;
export const MIN_CACHED_HOME_SESSIONS_PER_DEVICE = 15;
export const MAX_CACHED_HOME_TEXT_CHARS = 240;
export const MAX_CACHED_HOME_PREVIEW_CHARS = 120;
export const MAX_CACHED_HOME_LIST_BYTES = 768 * 1024;
export const MAX_CACHED_UNREAD_RUN_IDS = 50;
export const MAX_CACHED_AUTO_RUNS = 20;
const MAX_CACHED_CREATOR_ID_CHARS = 512;
const HOME_LIST_PERSIST_DEBOUNCE_MS = 1200;
const UPDATED_AT_BYTES = 32;

export interface CachedHomeDeviceSnapshot {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: RemoteSession[];
  scheduleIndex?: Record<string, RemoteSessionScheduleInfo>;
  inboxSignals?: Record<string, OfflineInboxSignals>;
}

export interface HomeListSnapshotContext {
  scheduleIndex?: ReadonlyMap<string, RemoteSessionScheduleInfo>;
  inboxSignals?: OfflineInboxSignalIndex;
}

export interface HomeListSnapshot extends HomeListSnapshotContext {
  sessions: readonly RemoteSession[];
}

type StoredHomeListCache = {
  version: 1 | 2;
  updatedAt: number;
  devices: CachedHomeDeviceSnapshot[];
  displayOrder?: HomeDisplayOrder | null;
  scopeOwner?: string;
};

function homeListScopeOwner(scopeKey: string): string {
  return bytesToHex(sha256(utf8ToBytes(scopeKey)));
}

function homeListScopeRelayKey(userId: string, scopeKey: string): string {
  if (scopeKey === userId) return coldStartRelayKey(getActiveSelfHostedRelay());
  try {
    const scope = JSON.parse(scopeKey);
    if (Array.isArray(scope) && typeof scope[1] === 'string') return scope[1];
  } catch {
  }
  return coldStartRelayKey(getActiveSelfHostedRelay());
}

function legacyStorageKeyForUser(userId: string, scopeKey: string): string {
  const relayKey = homeListScopeRelayKey(userId, scopeKey);
  return relayKey === 'official'
    ? `${STORAGE_KEY_PREFIX}${userId}`
    : `${STORAGE_KEY_PREFIX}${userId}.${relayKey}`;
}

function storageKeyForUser(userId: string, scopeKey = userId): string {
  const legacyKey = legacyStorageKeyForUser(userId, scopeKey);
  return scopeKey === userId
    ? legacyKey
    : `${legacyKey}.scope.${homeListScopeOwner(scopeKey)}`;
}

export { getHomeDeviceDirectoryScopeKey } from './homeDeviceDirectoryScope';

export async function getCachedHomeListSnapshot(userId: string, scopeKey = userId): Promise<CachedHomeDeviceSnapshot[]> {
  return (await getCachedHomeListState(userId, scopeKey)).devices;
}

export type CachedHomeListState = {
  devices: CachedHomeDeviceSnapshot[];
  displayOrder: HomeDisplayOrder | null;
};

let prefetchedHomeList: { key: string; promise: Promise<CachedHomeListState> } | null = null;

const noDeviceDeletions: ReadonlyMap<string, symbol> = new Map();
const deviceDeletionsByScope = new Map<string, ReadonlyMap<string, symbol>>();
const deviceDeletionListeners = new Set<() => void>();

export function getHomeDeviceDeletions(scopeKey: string): ReadonlyMap<string, symbol> {
  return deviceDeletionsByScope.get(scopeKey) ?? noDeviceDeletions;
}

export function subscribeHomeDeviceDeletions(listener: () => void): () => void {
  deviceDeletionListeners.add(listener);
  return () => { deviceDeletionListeners.delete(listener); };
}

function publishHomeDeviceDeletions(scopeKey: string, deletions: ReadonlyMap<string, symbol>): void {
  if (deletions.size) deviceDeletionsByScope.set(scopeKey, deletions);
  else deviceDeletionsByScope.delete(scopeKey);
  for (const listener of deviceDeletionListeners) listener();
}

export function reconcileHomeDeviceDeletions(
  scopeKey: string,
  devices: readonly { deviceId: string }[],
  deletionsAtRequestStart: ReadonlyMap<string, symbol>,
): void {
  const current = getHomeDeviceDeletions(scopeKey);
  if (!current.size || !deletionsAtRequestStart.size) return;
  const remaining = new Map(current);
  for (const { deviceId } of devices) {
    if (current.get(deviceId) === deletionsAtRequestStart.get(deviceId)) remaining.delete(deviceId);
  }
  if (remaining.size !== current.size) publishHomeDeviceDeletions(scopeKey, remaining);
}

const parseCachedHomeListState = timedStallWork('home_restore', function (
  raw: string,
  expectedScopeOwner?: string,
  allowLegacyVersion = false,
): CachedHomeListState | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)
      || (parsed.version !== 2 && (!allowLegacyVersion || parsed.version !== 1))
      || !Array.isArray(parsed.devices)) return null;
    if (expectedScopeOwner && parsed.scopeOwner !== expectedScopeOwner) return null;
    return {
      devices: normalizeSnapshotDevices(parsed.devices),
      displayOrder: normalizeHomeDisplayOrder(parsed.displayOrder),
    };
  } catch {
    return null;
  }
});

async function claimLegacyHomeListScopeDirect(userId: string, scopeKey: string): Promise<boolean> {
  if (scopeKey === userId) return true;
  const legacyKey = legacyStorageKeyForUser(userId, scopeKey);
  const raw = await AsyncStorage.getItem(legacyKey);
  if (raw === null) return true;
  let saved: unknown;
  try {
    saved = JSON.parse(raw) as unknown;
  } catch {
    return false;
  }
  if (!isRecord(saved)
    || (saved.version !== 1 && saved.version !== 2)
    || !Array.isArray(saved.devices)) return false;
  const owner = homeListScopeOwner(scopeKey);
  if (typeof saved.scopeOwner === 'string') return saved.scopeOwner === owner;
  await AsyncStorage.setItem(legacyKey, JSON.stringify({ ...saved, version: 2, scopeOwner: owner }));
  const claimed = await AsyncStorage.getItem(legacyKey);
  const parsed = claimed ? parseCachedHomeListState(claimed, owner, true) : null;
  return parsed !== null;
}

async function readCachedHomeListStateFromStorage(
  userId: string,
  scopeKey = userId,
  inWriteQueue = false,
): Promise<CachedHomeListState> {
  const empty: CachedHomeListState = { devices: [], displayOrder: null };
  if (typeof AsyncStorage.removeItem === 'function') {
    void AsyncStorage.removeItem(LEGACY_STORAGE_KEY).catch(() => undefined);
  }
  if (!userId.trim()) return empty;
  const scopedKey = storageKeyForUser(userId, scopeKey);
  const scopeOwner = scopeKey === userId ? undefined : homeListScopeOwner(scopeKey);
  const scopedRaw = await AsyncStorage.getItem(scopedKey);
  if (scopedRaw !== null) {
    return parseCachedHomeListState(scopedRaw, scopeOwner, scopeKey !== userId) ?? empty;
  }
  if (scopedKey === legacyStorageKeyForUser(userId, scopeKey)) return empty;
  if (!inWriteQueue) {
    let state = empty;
    await enqueueHomeCacheWrite(async () => {
      state = await readCachedHomeListStateFromStorage(userId, scopeKey, true);
    }, true);
    return state;
  }
  if (!await claimLegacyHomeListScopeDirect(userId, scopeKey)) return empty;
  const legacyRaw = await AsyncStorage.getItem(legacyStorageKeyForUser(userId, scopeKey));
  if (legacyRaw === null) return empty;
  const state = parseCachedHomeListState(legacyRaw, scopeOwner, true);
  if (!state) return empty;
  let saved: unknown;
  try {
    saved = JSON.parse(legacyRaw) as unknown;
  } catch {
    return empty;
  }
  if (!isRecord(saved)) return empty;
  await AsyncStorage.setItem(scopedKey, JSON.stringify({
    ...saved,
    version: 2,
    scopeOwner,
  }));
  return state;
}

async function readCachedHomeListStateSafely(userId: string, scopeKey: string, inWriteQueue = false): Promise<CachedHomeListState> {
  try {
    return await readCachedHomeListStateFromStorage(userId, scopeKey, inWriteQueue);
  } catch {
    return { devices: [], displayOrder: null };
  }
}

export function prefetchCachedHomeListState(userId: string, scopeKey = userId): void {
  const trimmed = userId.trim();
  if (!trimmed) return;
  const key = JSON.stringify([trimmed, scopeKey]);
  if (prefetchedHomeList?.key === key) return;
  const epoch = writeEpoch;
  const promise = pendingWrite.then(() => epoch === writeEpoch
    ? readCachedHomeListStateSafely(trimmed, scopeKey)
    : { devices: [], displayOrder: null });
  prefetchedHomeList = { key, promise };
}

export async function getCachedHomeListState(userId: string, scopeKey = userId): Promise<CachedHomeListState> {
  return readHomeListStateForLookup(userId, scopeKey);
}

export interface CachedHomeSessionMatch {
  deviceId: string;
  deviceName: string;
  session: RemoteSession;
}

export async function findCachedHomeSession(
  userId: string,
  sessionId: string,
  scopeKey = userId,
): Promise<CachedHomeSessionMatch | null> {
  const trimmedUserId = userId.trim();
  const trimmedSessionId = sessionId.trim();
  if (!trimmedUserId || !trimmedSessionId) return null;
  const state = await readHomeListStateForLookup(trimmedUserId, scopeKey, false);
  for (const device of state.devices) {
    const session = device.sessions.find((row) => row.id === trimmedSessionId);
    if (session) return { deviceId: device.deviceId, deviceName: device.deviceName, session };
  }
  return null;
}

let pendingWrite = Promise.resolve();
type HomeListOverlay = (saved: StoredHomeListCache) => boolean;
type PendingHomeListOverlay = Promise<HomeListOverlay | void>;
const activeHomeReads = new Set<{ key: string; restoringHome: boolean; stale: boolean; overlays: PendingHomeListOverlay[] }>();

function filterHomeListStateForDeletions(
  state: CachedHomeListState,
  scopeKey: string,
  deletionsAtReadStart: ReadonlyMap<string, symbol>,
): CachedHomeListState {
  const deletions = getHomeDeviceDeletions(scopeKey);
  if (!deletionsAtReadStart.size && !deletions.size) return state;
  return {
    ...state,
    devices: state.devices.filter(({ deviceId }) => !deletionsAtReadStart.has(deviceId) && !deletions.has(deviceId)),
  };
}

async function readHomeListStateForLookup(
  userId: string,
  scopeKey: string,
  consumePrefetch = true,
): Promise<CachedHomeListState> {
  const trimmed = userId.trim();
  const deletionsAtReadStart = getHomeDeviceDeletions(scopeKey);
  const key = JSON.stringify([trimmed, scopeKey]);
  const epoch = writeEpoch;
  const read = { key, restoringHome: consumePrefetch, stale: false, overlays: [] as PendingHomeListOverlay[] };
  const prefetchAtReadStart = trimmed && prefetchedHomeList?.key === key ? prefetchedHomeList : null;
  activeHomeReads.add(read);
  try {
    await pendingWrite;
    const empty: CachedHomeListState = { devices: [], displayOrder: null };
    if (epoch !== writeEpoch) return empty;
    let state = empty;
    if (!read.stale) {
      if (prefetchAtReadStart) {
        if (consumePrefetch && prefetchedHomeList === prefetchAtReadStart) prefetchedHomeList = null;
        state = await prefetchAtReadStart.promise;
      } else {
        state = await readCachedHomeListStateSafely(userId, scopeKey);
      }
    }
    if (read.stale && epoch === writeEpoch) {
      await enqueueHomeCacheWrite(async () => {
        state = await readCachedHomeListStateSafely(userId, scopeKey, true);
      });
    }
    if (!read.stale && read.overlays.length) {
      const saved: StoredHomeListCache = { version: 2, updatedAt: 0, devices: JSON.parse(JSON.stringify(state.devices)) };
      for (const overlay of read.overlays) (await overlay)?.(saved);
      state = { ...state, devices: saved.devices };
    }
    return epoch === writeEpoch ? filterHomeListStateForDeletions(state, scopeKey, deletionsAtReadStart) : empty;
  } finally {
    activeHomeReads.delete(read);
  }
}

function enqueueHomeCacheWrite(write: () => Promise<void>, preserveAcrossRouteChange = false): Promise<void> {
  const epoch = writeEpoch;
  const clearEpoch = cacheClearEpoch;
  const next = pendingWrite.then(() => {
    if (preserveAcrossRouteChange) return clearEpoch === cacheClearEpoch ? write() : undefined;
    return epoch === writeEpoch ? write() : undefined;
  });
  pendingWrite = next.catch(() => undefined);
  return next;
}

function enqueueHomeListMutation(
  userId: string,
  scopeKey: string,
  kind: 'snapshot' | 'status' | 'removeSession' | 'removeDevice',
  write: () => Promise<HomeListOverlay | void>,
): Promise<void> {
  const key = JSON.stringify([userId.trim(), scopeKey]);
  if (prefetchedHomeList?.key === key) prefetchedHomeList = null;
  let committedOverlay: HomeListOverlay | void;
  const result = enqueueHomeCacheWrite(async () => {
    committedOverlay = await write();
  }, kind === 'removeDevice');
  for (const read of activeHomeReads) {
    if (read.key !== key) continue;
    if (read.restoringHome && kind === 'snapshot') continue;
    if (read.restoringHome) read.overlays.push(pendingWrite.then(() => committedOverlay));
    else read.stale = true;
  }
  return result;
}

export function cacheHomeListSnapshot(
  userId: string,
  sessions: readonly RemoteSession[],
  scopeKey = userId,
  context: HomeListSnapshotContext = {},
): Promise<void> {
  const deletionsAtWriteStart = getHomeDeviceDeletions(scopeKey);
  return enqueueHomeListMutation(userId, scopeKey, 'snapshot', () =>
    writeHomeListSnapshot(userId, { ...context, sessions }, scopeKey, deletionsAtWriteStart));
}

export function removeDeletedHomeDevice(userId: string, deviceId: string, scopeKey = userId): Promise<void> {
  if (!userId || !deviceId) return Promise.resolve();
  const deletions = new Map(getHomeDeviceDeletions(scopeKey));
  deletions.set(deviceId, Symbol());
  publishHomeDeviceDeletions(scopeKey, deletions);
  const removeDevice: HomeListOverlay = (saved) => {
    const devices = saved.devices.filter(item => item?.deviceId !== deviceId);
    if (devices.length === saved.devices.length) return false;
    saved.devices = devices;
    return true;
  };
  const discardDevice = () => updateStoredHomeList(userId, scopeKey, removeDevice);
  return enqueueHomeListMutation(
    userId,
    scopeKey,
    'removeDevice',
    () => discardDevice().catch(discardDevice),
  ).catch(() => undefined);
}

export function removeMissingHomeSession(
  userId: string,
  deviceId: string,
  sessionId: string,
  isCurrent: () => boolean,
  scopeKey = userId,
): Promise<void> {
  if (!userId) return Promise.resolve();
  const removeSession: HomeListOverlay = (saved) => {
    const device = saved.devices.find(item => item?.deviceId === deviceId);
    if (!device || !Array.isArray(device.sessions) || !device.sessions.some(row => row?.id === sessionId)) return false;
    device.sessions = device.sessions.filter(row => row?.id !== sessionId);
    if (!device.sessions.length) saved.devices = saved.devices.filter(item => item !== device);
    return true;
  };
  return enqueueHomeListMutation(
    userId,
    scopeKey,
    'removeSession',
    () => updateStoredHomeList(userId, scopeKey, removeSession, isCurrent),
  ).catch(() => undefined);
}

async function updateStoredHomeList(
  userId: string,
  scopeKey: string,
  update: HomeListOverlay,
  isCurrent?: () => boolean,
): Promise<HomeListOverlay | void> {
  if (scopeKey !== userId) await readCachedHomeListStateFromStorage(userId, scopeKey, true);
  const key = storageKeyForUser(userId, scopeKey);
  const raw = await AsyncStorage.getItem(key);
  if (isCurrent && !isCurrent()) return;
  if (!raw) return update;
  const saved: StoredHomeListCache = JSON.parse(raw);
  if (scopeKey !== userId && saved.scopeOwner !== homeListScopeOwner(scopeKey)) return;
  if ((saved?.version !== 2 && !(scopeKey !== userId && saved?.version === 1))
    || !Array.isArray(saved.devices)) return;
  if (!update(saved)) return update;
  saved.version = 2;
  if (scopeKey !== userId) saved.scopeOwner = homeListScopeOwner(scopeKey);
  lastPersistedContentByUser.delete(JSON.stringify([userId, scopeKey]));
  if (saved.devices.length || scopeKey !== userId) await AsyncStorage.setItem(key, JSON.stringify(saved));
  else await AsyncStorage.removeItem(key);
  return update;
}

export function cacheConfirmedHomeSessionStatus(
  userId: string,
  deviceId: string,
  sessionId: string,
  patch: Partial<RemoteSession>,
  isCurrent: () => boolean,
  scopeKey = userId,
): Promise<void> {
  const { status, archivedAt, updatedAt } = patch;
  if (!userId || (status !== 'archived' && status !== 'active')) return Promise.resolve();
  if (!isCurrent()) return Promise.resolve();
  const epoch = writeEpoch;
  const canWrite = () => epoch === writeEpoch && isCurrent();
  const applyStatus: HomeListOverlay = (saved) => {
    const device = saved.devices.find(item => item?.deviceId === deviceId);
    const row = Array.isArray(device?.sessions) ? device.sessions.find(item => item?.id === sessionId) : undefined;
    if (!row) return false;
    const statusChanged = row.status !== status;
    const nextArchivedAt = status === 'active' ? null
      : typeof archivedAt === 'string' ? archivedAt : (statusChanged ? null : row.archivedAt);
    const snoozeValue = (field: 'snoozedAt' | 'snoozedUntil') => {
      const value = patch[field];
      return typeof value === 'string' || value === null ? value : (statusChanged ? null : row[field]);
    };
    const snoozedAt = snoozeValue('snoozedAt');
    const snoozedUntil = snoozeValue('snoozedUntil');
    if (!statusChanged && (row.archivedAt ?? null) === (nextArchivedAt ?? null)
      && (row.snoozedAt ?? null) === (snoozedAt ?? null)
      && (row.snoozedUntil ?? null) === (snoozedUntil ?? null)) return false;
    row.status = status;
    row.archivedAt = nextArchivedAt;
    row.snoozedAt = snoozedAt;
    row.snoozedUntil = snoozedUntil;
    if (typeof updatedAt === 'string' && updatedAt > row.updatedAt) row.updatedAt = updatedAt;
    return true;
  };
  return enqueueHomeListMutation(userId, scopeKey, 'status', async () => {
    if (!canWrite()) return;
    return updateStoredHomeList(userId, scopeKey, applyStatus, canWrite);
  }).catch(() => undefined);
}

const prepareHomeListSnapshot = timedLocalStallWork('home_snapshot', function (
  userId: string,
  snapshot: HomeListSnapshot,
  scopeKey: string,
  ownerKey: string,
  deletionsAtWriteStart: ReadonlyMap<string, symbol>,
): string | undefined {
  const deletions = getHomeDeviceDeletions(scopeKey);
  const scheduleIndex = Object.fromEntries(snapshot.scheduleIndex ?? []);
  const inboxSignals = Object.fromEntries(snapshot.inboxSignals ?? []);
  const grouped = groupSessionsByDevice(snapshot.sessions).filter(({ deviceId }) => (
    !deletionsAtWriteStart.has(deviceId) && !deletions.has(deviceId)
  ));
  for (const device of grouped) {
    device.projectAliases = projectAliasesForSessionList(projectAliasesForCache(userId, device.deviceId), device.sessions);
    device.scheduleIndex = scheduleIndex;
    device.inboxSignals = inboxSignals;
  }
  const serialize = (devices: readonly CachedHomeDeviceSnapshot[]) => JSON.stringify({
    version: 2 as const,
    devices,
    displayOrder: displayOrderOwner === ownerKey ? displayOrder : null,
    ...(scopeKey === userId ? {} : { scopeOwner: homeListScopeOwner(scopeKey) }),
  });
  const devices = fitSnapshotDevices(
    normalizeSnapshotDevices(grouped),
    MAX_CACHED_HOME_LIST_BYTES - utf8ByteLength(serialize([])) - UPDATED_AT_BYTES,
  );
  if (devices.length === 0 && scopeKey === userId) return undefined;
  return serialize(devices);
});

async function writeHomeListSnapshot(
  userId: string,
  snapshot: HomeListSnapshot,
  scopeKey: string,
  deletionsAtWriteStart: ReadonlyMap<string, symbol>,
): Promise<void> {
  if (!userId.trim()) return;
  if (scopeKey !== userId) await claimLegacyHomeListScopeDirect(userId, scopeKey).catch(() => false);
  const storageKey = storageKeyForUser(userId, scopeKey);
  const ownerKey = JSON.stringify([userId, scopeKey]);
  const epoch = writeEpoch;
  const contentSerialized = prepareHomeListSnapshot(userId, snapshot, scopeKey, ownerKey, deletionsAtWriteStart);
  if (contentSerialized === undefined) {
    lastPersistedContentByUser.delete(ownerKey);
    await AsyncStorage.removeItem(storageKey).catch(() => undefined);
    return;
  }
  if (epoch !== writeEpoch) return;
  if (lastPersistedContentByUser.get(ownerKey) === contentSerialized) return;
  const serialized = `${contentSerialized.slice(0, -1)},"updatedAt":${Date.now()}}`;
  let wrote = false;
  await AsyncStorage.setItem(storageKey, serialized).then(
    () => { wrote = true; },
    () => undefined,
  );
  if (epoch !== writeEpoch) {
    lastPersistedContentByUser.delete(ownerKey);
  } else if (wrote) {
    lastPersistedContentByUser.set(ownerKey, contentSerialized);
    if (prefetchedHomeList?.key === ownerKey) prefetchedHomeList = null;
  }
}

let displayOrderOwner = '';
let displayOrder: HomeDisplayOrder | null = null;
const lastPersistedContentByUser = new Map<string, string>();
export function rememberHomeDisplayOrder(userId: string, order: HomeDisplayOrder, scopeKey = userId): void {
  displayOrderOwner = JSON.stringify([userId, scopeKey]);
  displayOrder = normalizeHomeDisplayOrder(order);
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let writeEpoch = 0;
let cacheClearEpoch = 0;
interface HomeListPersist {
  userId: string;
  scopeKey: string;
  collect: () => HomeListSnapshot;
  owner: ReturnType<typeof getMobileAuthOwner>;
  route: number;
}
let pendingPersist: HomeListPersist | null = null;
let latestPersist: HomeListPersist | null = null;

const stagedRestores = new Set<{ userId: string; scopeKey: string }>();

export function deferHomeListSnapshotPersist(userId: string, scopeKey: string): () => void {
  const token = { userId, scopeKey };
  stagedRestores.add(token);
  if (pendingPersist?.userId === userId && pendingPersist.scopeKey === scopeKey) pendingPersist = null;
  if (latestPersist?.userId === userId && latestPersist.scopeKey === scopeKey) latestPersist = null;
  return () => { stagedRestores.delete(token); };
}

export function flushHomeListSnapshotPersist(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const pending = pendingPersist;
  pendingPersist = null;
  if (!pending || !isMobileAuthOwnerCurrent(pending.owner) || pending.route !== getSelfHostedRelayRouteGeneration()) {
    return pendingWrite;
  }
  try {
    const { sessions, ...context } = pending.collect();
    return cacheHomeListSnapshot(pending.userId, sessions, pending.scopeKey, context).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

export function scheduleHomeListSnapshotPersist(
  userId: string,
  collect: () => HomeListSnapshot,
  debounceMs: number = HOME_LIST_PERSIST_DEBOUNCE_MS,
  scopeKey = userId,
): void {
  const owner = getMobileAuthOwner();
  if (owner.switching || (owner.accountId && owner.accountId !== userId)) return;
  for (const staged of stagedRestores) {
    if (staged.userId === userId && staged.scopeKey === scopeKey) return;
  }
  latestPersist = pendingPersist = { userId, scopeKey, collect, owner, route: getSelfHostedRelayRouteGeneration() };
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    void flushHomeListSnapshotPersist();
  }, debounceMs);
}

registerBackgroundCacheFlusher('home-list', () => {
  pendingPersist ??= latestPersist;
  return flushHomeListSnapshotPersist();
});

function resetHomeListMemoryOnRouteChange(): void {
  stagedRestores.clear();
  writeEpoch += 1;
  prefetchedHomeList = null;
  displayOrderOwner = '';
  displayOrder = null;
  lastPersistedContentByUser.clear();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPersist = null;
  latestPersist = null;
}

subscribeSelfHostedRelayRoute(() => {
  resetHomeListMemoryOnRouteChange();
});

export async function clearCachedHomeListSnapshot(): Promise<void> {
  writeEpoch += 1;
  stagedRestores.clear();
  cacheClearEpoch += 1;
  prefetchedHomeList = null;
  displayOrderOwner = '';
  displayOrder = null;
  lastPersistedContentByUser.clear();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPersist = null;
  latestPersist = null;
  await enqueueHomeCacheWrite(async () => {
    const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
    const targets = keys.filter((key) => key.startsWith(STORAGE_KEY_PREFIX));
    await AsyncStorage.multiRemove([...targets, LEGACY_STORAGE_KEY]).catch(() => undefined);
  }, true);
}

function groupSessionsByDevice(sessions: readonly RemoteSession[]): CachedHomeDeviceSnapshot[] {
  const byDevice = new Map<string, CachedHomeDeviceSnapshot>();
  for (const session of sessions) {
    const deviceId = session.deviceLinkDeviceId?.trim();
    if (!deviceId) continue;
    const shard = byDevice.get(deviceId) ?? {
      deviceId,
      deviceName: session.deviceLinkDeviceName?.trim() || deviceId,
      sessions: [],
    };
    shard.sessions.push(session);
    byDevice.set(deviceId, shard);
  }
  return [...byDevice.values()];
}

function normalizeSnapshotDevices(input: readonly unknown[]): CachedHomeDeviceSnapshot[] {
  const devices: CachedHomeDeviceSnapshot[] = [];
  for (const item of input) {
    if (!isRecord(item)) continue;
    const deviceId = typeof item.deviceId === 'string' ? item.deviceId.trim() : '';
    if (!deviceId) continue;
    const rawSessions = Array.isArray(item.sessions) ? item.sessions : [];
    const byId = new Map<string, RemoteSession>();
    for (const raw of rawSessions) {
      const session = coerceCachedSession(raw);
      if (session) byId.set(session.id, session);
    }
    const sessions = rankCachedSessions([...byId.values()], item)
      .slice(0, MAX_CACHED_HOME_SESSIONS_PER_DEVICE)
      .map(({ session }) => session)
      .sort(compareCachedSessions);
    if (sessions.length === 0) continue;
    const deviceName = typeof item.deviceName === 'string' && item.deviceName.trim()
      ? item.deviceName.trim()
      : deviceId;
    devices.push({
      deviceId,
      deviceName,
      sessions,
      projectAliases: cachedProjectAliases(item.projectAliases),
      scheduleIndex: pickCachedTaskEntries(item.scheduleIndex, sessions, coerceCachedScheduleInfo),
      inboxSignals: pickCachedTaskEntries(item.inboxSignals, sessions, parseOfflineInboxSignals),
    });
  }
  return devices
    .sort((a, b) => lastActivityTime(b.sessions[0]).localeCompare(lastActivityTime(a.sessions[0])))
    .slice(0, MAX_CACHED_HOME_DEVICES);
}

function compareCachedSessions(a: RemoteSession, b: RemoteSession): number {
  return Number(isTaskListSession(b)) - Number(isTaskListSession(a))
    || compareSessionListStrings(lastActivityTime(b), lastActivityTime(a));
}

function staysListedWithTaskCreatedHidden(session: RemoteSession, inboxSignals: unknown, scheduleInfo: unknown): boolean {
  if (!isTaskListSession(session)) return false;
  if (!session.createdBySession || session.pinnedAt || parseOfflineInboxSignals(inboxSignals)?.waiting) return true;
  const schedule = coerceCachedScheduleInfo(scheduleInfo);
  return isSessionRightStatusWaitingOrError(resolveMobileSessionRightStatus({
    interruption: session,
    livePhase: undefined,
    liveAttention: false,
    pendingInteractionCount: 0,
    running: false,
    scheduleUnreadCount: schedule?.unreadCount ?? 0,
    scheduleHasUnreadFailedRun: schedule?.hasUnreadFailedRun,
  }));
}

function rankCachedSessions(
  sessions: readonly RemoteSession[],
  device: { inboxSignals?: unknown; scheduleIndex?: unknown },
): { session: RemoteSession; listed: boolean }[] {
  const signals = isRecord(device.inboxSignals) ? device.inboxSignals : {};
  const schedules = isRecord(device.scheduleIndex) ? device.scheduleIndex : {};
  return sessions
    .map(session => ({
      session,
      listed: staysListedWithTaskCreatedHidden(session, signals[session.id], schedules[session.id]),
    }))
    .sort((a, b) => Number(b.listed) - Number(a.listed) || compareCachedSessions(a.session, b.session));
}

function fitSnapshotDevices(devices: readonly CachedHomeDeviceSnapshot[], maxBytes: number): CachedHomeDeviceSnapshot[] {
  let remaining = maxBytes;
  const rows = devices.flatMap((device) => {
    remaining -= jsonBytes({ ...device, sessions: [], scheduleIndex: {}, inboxSignals: {} }) + 1;
    return rankCachedSessions(device.sessions, device).map(({ session, listed }, index) => ({
      device, session, tier: index < MIN_CACHED_HOME_SESSIONS_PER_DEVICE ? 0 : listed ? 1 : 2,
    }));
  }).sort((a, b) => a.tier - b.tier || compareCachedSessions(a.session, b.session));
  const kept = new Set<RemoteSession>();
  for (const { device, session } of rows) {
    let bytes = jsonBytes(session) + 1;
    for (const entry of [device.scheduleIndex?.[session.id], device.inboxSignals?.[session.id]]) {
      if (entry) bytes += jsonBytes({ [session.id]: entry });
    }
    if (bytes > remaining) continue;
    remaining -= bytes;
    kept.add(session);
  }
  if (kept.size === rows.length) return [...devices];
  return devices.flatMap((device) => {
    const sessions = device.sessions.filter(session => kept.has(session));
    return sessions.length === 0 ? [] : [{
      ...device,
      sessions,
      scheduleIndex: pickCachedTaskEntries(device.scheduleIndex, sessions, coerceCachedScheduleInfo),
      inboxSignals: pickCachedTaskEntries(device.inboxSignals, sessions, parseOfflineInboxSignals),
    }];
  });
}

function jsonBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

function pickCachedTaskEntries<T>(
  raw: unknown,
  sessions: readonly RemoteSession[],
  coerce: (value: unknown) => T | undefined,
): Record<string, T> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: [string, T][] = [];
  for (const { id } of sessions) {
    const value = Object.hasOwn(raw, id) ? coerce(raw[id]) : undefined;
    if (value !== undefined) entries.push([id, value]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function coerceCachedScheduleInfo(value: unknown): RemoteSessionScheduleInfo | undefined {
  if (!isRecord(value) || typeof value.scheduleId !== 'string' || typeof value.scheduleName !== 'string') return undefined;
  const unreadRunIds = cachedRunIds(value.unreadRunIds);
  const info: RemoteSessionScheduleInfo = {
    scheduleId: value.scheduleId,
    scheduleName: truncateText(value.scheduleName),
    unreadRunIds,
    unreadCount: finiteNumber(value.unreadCount) ?? unreadRunIds.length,
    running: false,
    latestRunAt: finiteNumber(value.latestRunAt) ?? 0,
  };
  if (value.running === true || value.runningBeforeOffline === true) info.runningBeforeOffline = true;
  if (value.scheduleStatus === 'active' || value.scheduleStatus === 'paused' || value.scheduleStatus === 'expired') {
    info.scheduleStatus = value.scheduleStatus;
  }
  const nextFireAt = finiteNumber(value.nextFireAt);
  if (nextFireAt !== undefined) info.nextFireAt = nextFireAt;
  if (value.allSchedulesStopped === true) info.allSchedulesStopped = true;
  if (value.hasActiveFollowUp === true) info.hasActiveFollowUp = true;
  if (!isRecord(value.latestFailedRun)) {
    const autoRuns = cachedAutoRuns(value.autoRuns);
    if (autoRuns) info.autoRuns = autoRuns;
  }
  if (value.hasUnreadFailedRun === true) info.hasUnreadFailedRun = true;
  const unreadFailedRunIds = cachedRunIds(value.unreadFailedRunIds);
  if (unreadFailedRunIds.length > 0) info.unreadFailedRunIds = unreadFailedRunIds;
  return info;
}

function cachedAutoRuns(value: unknown): RemoteScheduleAutoRun[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const runs: RemoteScheduleAutoRun[] = [];
  for (const run of value.slice(0, MAX_CACHED_AUTO_RUNS)) {
    if (!isRecord(run) || typeof run.scheduleId !== 'string' || !run.scheduleId) continue;
    const nextFireAt = finiteNumber(run.nextFireAt);
    runs.push({ scheduleId: run.scheduleId, ...(nextFireAt !== undefined ? { nextFireAt } : {}) });
  }
  return runs.length > 0 ? runs : undefined;
}

function cachedRunIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_CACHED_UNREAD_RUN_IDS) return [];
  return value.filter((id): id is string => typeof id === 'string');
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function coerceCachedSession(item: unknown): RemoteSession | null {
  if (!isRecord(item) || item.creationPreviewOnly === true) return null;
  const id = typeof item.id === 'string' ? item.id : '';
  const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
  if (!id || !createdAt) return null;
  const status = item.status === 'active' ? 'active' : item.status === 'archived' ? 'archived' : null;
  if (!status) return null;
  const orcaRole = typeof item.orcaRole === 'string' ? item.orcaRole : null;
  if (orcaRole === 'worker') return null;

  const session: RemoteSession = {
    ...(Array.isArray(item.tags) ? { tags: normalizeTaskTags(item.tags) } : {}),
    id,
    userId: typeof item.userId === 'string' ? item.userId : '',
    title: truncateText(typeof item.title === 'string' ? item.title : ''),
    workingDir: typeof item.workingDir === 'string' ? item.workingDir : null,
    workspaceKind: item.workspaceKind === 'dialogue' ? 'dialogue' : 'project',
    model: typeof item.model === 'string' ? truncateText(item.model) : '',
    effort: typeof item.effort === 'string' ? item.effort : '',
    permissionMode: typeof item.permissionMode === 'string' ? item.permissionMode : '',
    fastMode: (item.fastMode === 'ultrafast' ? 'ultrafast' : item.fastMode === true),
    status,
    agentKind: item.agentKind === 'codex' || item.agentKind === 'pi' || item.agentKind === 'acp' ? item.agentKind : 'cc',
    userSendAt: typeof item.userSendAt === 'string' ? item.userSendAt : null,
    lastActivityAt: typeof item.lastActivityAt === 'string' ? item.lastActivityAt : null,
    createdAt,
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : createdAt,
  };
  if (session.agentKind === 'acp') {
    if (typeof item.providerId === 'string' && item.providerId.trim()) {
      session.providerId = truncateText(item.providerId.trim());
    }
    if (typeof item.agentDeviceId === 'string' && item.agentDeviceId.trim()) {
      session.agentDeviceId = truncateText(item.agentDeviceId.trim());
    }
  }
  if (typeof item.projectDir === 'string' || item.projectDir === null) session.projectDir = item.projectDir;
  if (session.projectDir != null && session.workingDir) session.workingDir = truncateText(session.workingDir);
  if (typeof item.worktreePath === 'string') session.worktreePath = truncateText(item.worktreePath);
  if (typeof item.totalTokenUsage === 'number' && Number.isFinite(item.totalTokenUsage)) {
    session.totalTokenUsage = item.totalTokenUsage;
  }
  if (typeof item.totalCostUsd === 'number' && Number.isFinite(item.totalCostUsd)) {
    session.totalCostUsd = item.totalCostUsd;
    if (item.totalCostUsdIsApproximate === true) session.totalCostUsdIsApproximate = true;
  }
  const totalMoney = normalizeRemoteMoney(item.totalMoney);
  if (totalMoney) session.totalMoney = totalMoney;
  if (typeof item.remoteHostId === 'string') session.remoteHostId = item.remoteHostId;
  if (typeof item.source === 'string' || item.source === null) session.source = item.source;
  if (typeof item.imChannel === 'string' && item.imChannel.trim()) {
    session.imChannel = truncateText(item.imChannel.trim());
  }
  if (item.sideChatPromoted === true) session.sideChatPromoted = true;
  session.companion = parseTaskCompanion(item.companion);
  session.taskTeammate = parseTaskTeammate(item.taskTeammate);
  if (orcaRole) session.orcaRole = orcaRole;
  const remote = item.orcaRemoteLead;
  if (remote != null) {
    if (!isRecord(remote) || typeof remote.leadDeviceId !== 'string' || !remote.leadDeviceId
      || typeof remote.leadSessionId !== 'string' || !remote.leadSessionId
      || typeof remote.leadDeviceName !== 'string' || typeof remote.leadTitle !== 'string'
      || typeof remote.workerLabel !== 'string'
      || (remote.releasedAt != null && (typeof remote.releasedAt !== 'number' || !Number.isFinite(remote.releasedAt)))) return null;
    session.orcaRemoteLead = {
      leadDeviceId: remote.leadDeviceId,
      leadDeviceName: truncateText(remote.leadDeviceName),
      leadSessionId: remote.leadSessionId,
      leadTitle: truncateText(remote.leadTitle),
      workerLabel: truncateText(remote.workerLabel),
      ...(typeof remote.releasedAt === 'number' ? { releasedAt: remote.releasedAt } : {}),
    };
  }
  const createdBySession = coerceCreatedBySession(item.createdBySession);
  if (createdBySession) session.createdBySession = createdBySession;
  if (typeof item.pinnedAt === 'string') session.pinnedAt = item.pinnedAt;
  for (const field of ['snoozedUntil', 'snoozedAt', 'archivedAt'] as const) {
    session[field] = typeof item[field] === 'string' && Number.isFinite(Date.parse(item[field]))
      ? item[field] : null;
  }
  if (item.imInboxBound === true) session.imInboxBound = true;
  if (typeof item.inboxHandledAt === 'string' && Number.isFinite(Date.parse(item.inboxHandledAt))) {
    session.inboxHandledAt = item.inboxHandledAt;
  } else if (item.inboxHandledAt === null) {
    session.inboxHandledAt = null;
  }
  if (item.lastTurnInboxPolicy === 'silent' || item.lastTurnInboxPolicy === 'notify' || item.lastTurnInboxPolicy === null) {
    session.lastTurnInboxPolicy = item.lastTurnInboxPolicy;
  }
  if (session.pinnedAt && typeof item.summary === 'string') session.summary = truncateText(item.summary);
  if (typeof item.preview === 'string') session.preview = item.preview.slice(0, MAX_CACHED_HOME_PREVIEW_CHARS);
  const interruption = pendingSessionInterruptionKind(item);
  if (interruption) {
    session.activeTurnStartedAt = finiteNumber(item.activeTurnStartedAt);
    session.interruptedTurnStartedAt = finiteNumber(item.interruptedTurnStartedAt);
    if (interruption === 'awaiting-answer') session.interruptedAwaitingAnswerAt = session.interruptedTurnStartedAt;
  }

  const extras: Record<string, unknown> = {};
  for (const key of ['hasDraft', 'hasPausedQueue', 'composerDraft'] as const) {
    if (item[key] === true) extras[key] = true;
  }
  return Object.keys(extras).length > 0 ? ({ ...session, ...extras } as RemoteSession) : session;
}

function coerceCreatedBySession(value: unknown): RemoteSession['createdBySession'] {
  if (!isRecord(value) || value.kind !== 'session') return null;
  const cachedId = (id: unknown) =>
    typeof id === 'string' && id && id.length <= MAX_CACHED_CREATOR_ID_CHARS ? id : undefined;
  const sessionId = cachedId(value.sessionId);
  if (!sessionId) return null;
  const creator: NonNullable<RemoteSession['createdBySession']> = { kind: 'session', sessionId };
  for (const key of ['messageClientId', 'deviceId', 'botId', 'groupId'] as const) {
    const id = cachedId(value[key]);
    if (id) creator[key] = id;
  }
  for (const key of ['title', 'deviceName', 'botName', 'groupName'] as const) {
    const label = value[key];
    if (typeof label === 'string' && label) creator[key] = truncateText(label);
  }
  return creator;
}

function lastActivityTime(session: RemoteSession): string {
  return getSessionListActivityAt(session) ?? session.createdAt;
}

function truncateText(value: string): string {
  return value.length > MAX_CACHED_HOME_TEXT_CHARS ? value.slice(0, MAX_CACHED_HOME_TEXT_CHARS) : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export const __testing = {
  storageKeyForUser,
  legacyStorageKey: LEGACY_STORAGE_KEY,
  coerceCachedSession,
  groupSessionsByDevice,
};
