import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { utf8ByteLength } from './utf8ByteLength';
export { utf8ByteLength } from './utf8ByteLength';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { projectAliasesForCache } from './remoteProjectAliases';
import { cachedProjectAliases, projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';
import { normalizeHomeDisplayOrder, type HomeDisplayOrder } from './homeProjectOrder';
import { parseTaskCompanion, parseTaskTeammate } from './teammateTaskSource';
import { orcaLeadSessionKey } from '@cindy/maker-shared/orca-team';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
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
import type { RemoteSession } from '@/session/types';
import { normalizeRemoteMoney } from '@/session/remoteMoney';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';

const STORAGE_KEY_PREFIX = 'xdt.mobileHomeListCache.v2.';
const LEGACY_STORAGE_KEY = 'xdt.mobileHomeListCache.v1';
export const MAX_CACHED_HOME_DEVICES = 8;
export const MAX_CACHED_HOME_SESSIONS_PER_DEVICE = 100;
export const MAX_CACHED_HOME_TEXT_CHARS = 240;
export const MAX_CACHED_HOME_LIST_BYTES = 512 * 1024;
const SHRINK_STEPS = [MAX_CACHED_HOME_SESSIONS_PER_DEVICE, 40, 15] as const;
const HOME_LIST_PERSIST_DEBOUNCE_MS = 1200;

export interface CachedHomeFollowUp {
  sessionId: string;
  scheduleId: string;
  scheduleName: string;
}

export interface CachedHomeDeviceSnapshot {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: RemoteSession[];
  followUps?: CachedHomeFollowUp[];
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

export function getHomeDeviceDirectoryScopeKey(accountKey: string): string {
  return JSON.stringify([accountKey, coldStartRelayKey(getActiveSelfHostedRelay())]);
}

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

function parseCachedHomeListState(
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
      devices: normalizeSnapshotDevices(parsed.devices, MAX_CACHED_HOME_SESSIONS_PER_DEVICE),
      displayOrder: normalizeHomeDisplayOrder(parsed.displayOrder),
    };
  } catch {
    return null;
  }
}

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

async function readCachedHomeListStateSafely(userId: string, scopeKey = userId): Promise<CachedHomeListState> {
  try {
    return await readCachedHomeListStateFromStorage(userId, scopeKey);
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
  const promise = readCachedHomeListStateSafely(trimmed, scopeKey).then((state) => {
    if (epoch !== writeEpoch && prefetchedHomeList?.promise === promise) {
      prefetchedHomeList = null;
    }
    return state;
  });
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
  await pendingWrite;
  const usePrefetch = trimmed.length > 0 && prefetchedHomeList?.key === key;
  let read: Promise<CachedHomeListState>;
  if (usePrefetch) {
    read = prefetchedHomeList!.promise;
    if (consumePrefetch) prefetchedHomeList = null;
  } else {
    read = readCachedHomeListStateSafely(userId, scopeKey);
  }
  return filterHomeListStateForDeletions(await read, scopeKey, deletionsAtReadStart);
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

export function cacheHomeListSnapshot(userId: string, sessions: readonly RemoteSession[], scopeKey = userId): Promise<void> {
  const deletionsAtWriteStart = getHomeDeviceDeletions(scopeKey);
  return enqueueHomeCacheWrite(() => writeHomeListSnapshot(userId, sessions, scopeKey, deletionsAtWriteStart));
}

export function removeDeletedHomeDevice(userId: string, deviceId: string, scopeKey = userId): Promise<void> {
  if (!userId || !deviceId) return Promise.resolve();
  const deletions = new Map(getHomeDeviceDeletions(scopeKey));
  deletions.set(deviceId, Symbol());
  publishHomeDeviceDeletions(scopeKey, deletions);
  if (prefetchedHomeList?.key === JSON.stringify([userId, scopeKey])) prefetchedHomeList = null;
  const discardDevice = () => updateStoredHomeList(userId, scopeKey, (saved) => {
    const devices = saved.devices.filter(item => item?.deviceId !== deviceId);
    if (devices.length === saved.devices.length) return false;
    saved.devices = devices;
    return true;
  });
  return enqueueHomeCacheWrite(() => discardDevice().catch(discardDevice), true).catch(() => undefined);
}

export function removeMissingHomeSession(
  userId: string,
  deviceId: string,
  sessionId: string,
  isCurrent: () => boolean,
  scopeKey = userId,
): Promise<void> {
  if (!userId) return Promise.resolve();
  return enqueueHomeCacheWrite(() => updateStoredHomeList(userId, scopeKey, (saved) => {
    if (!isCurrent()) return false;
    const device = saved.devices.find(item => item?.deviceId === deviceId);
    if (!device || !Array.isArray(device.sessions) || !device.sessions.some(row => row?.id === sessionId)) return false;
    device.sessions = device.sessions.filter(row => row?.id !== sessionId);
    if (!device.sessions.length) saved.devices = saved.devices.filter(item => item !== device);
    return true;
  })).catch(() => undefined);
}

async function updateStoredHomeList(
  userId: string,
  scopeKey: string,
  update: (saved: StoredHomeListCache) => boolean,
): Promise<void> {
  if (scopeKey !== userId) await readCachedHomeListStateFromStorage(userId, scopeKey, true);
  const key = storageKeyForUser(userId, scopeKey);
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return;
  const saved: StoredHomeListCache = JSON.parse(raw);
  if (scopeKey !== userId && saved.scopeOwner !== homeListScopeOwner(scopeKey)) return;
  if ((saved?.version !== 2 && !(scopeKey !== userId && saved?.version === 1))
    || !Array.isArray(saved.devices) || !update(saved)) return;
  saved.version = 2;
  if (scopeKey !== userId) saved.scopeOwner = homeListScopeOwner(scopeKey);
  lastPersistedContentByUser.delete(JSON.stringify([userId, scopeKey]));
  if (saved.devices.length || scopeKey !== userId) await AsyncStorage.setItem(key, JSON.stringify(saved));
  else await AsyncStorage.removeItem(key);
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
  const ownerKey = JSON.stringify([userId, scopeKey]);
  return enqueueHomeCacheWrite(async () => {
    if (epoch !== writeEpoch || !isCurrent()) return;
    let changed = false;
    await updateStoredHomeList(userId, scopeKey, (saved) => {
      if (epoch !== writeEpoch || !isCurrent()) return false;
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
      changed = true;
      return true;
    });
    if (changed && prefetchedHomeList?.key === ownerKey) prefetchedHomeList = null;
  }).catch(() => undefined);
}

async function writeHomeListSnapshot(
  userId: string,
  sessions: readonly RemoteSession[],
  scopeKey: string,
  deletionsAtWriteStart: ReadonlyMap<string, symbol>,
): Promise<void> {
  if (!userId.trim()) return;
  if (scopeKey !== userId) await claimLegacyHomeListScopeDirect(userId, scopeKey).catch(() => false);
  const storageKey = storageKeyForUser(userId, scopeKey);
  const ownerKey = JSON.stringify([userId, scopeKey]);
  const epoch = writeEpoch;
  const deletions = getHomeDeviceDeletions(scopeKey);
  const grouped = groupSessionsByDevice(homeWorkOwner === userId ? sessions.map(withLastKnownWork) : sessions).filter(({ deviceId }) => (
    !deletionsAtWriteStart.has(deviceId) && !deletions.has(deviceId)
  ));
  for (const device of grouped) {
    device.projectAliases = projectAliasesForSessionList(projectAliasesForCache(userId, device.deviceId), device.sessions);
    device.followUps = followUpsOwner === userId ? followUpsByDevice.get(device.deviceId) : undefined;
  }
  for (const perDeviceLimit of SHRINK_STEPS) {
    const devices = normalizeSnapshotDevices(grouped, perDeviceLimit);
    if (devices.length === 0) {
      if (scopeKey === userId) {
        lastPersistedContentByUser.delete(ownerKey);
        await AsyncStorage.removeItem(storageKey).catch(() => undefined);
        return;
      }
      const contentPayload = {
        version: 2 as const,
        devices,
        displayOrder: displayOrderOwner === ownerKey ? displayOrder : null,
        scopeOwner: homeListScopeOwner(scopeKey),
      };
      const contentSerialized = JSON.stringify(contentPayload);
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
      return;
    }
    const contentPayload = {
      version: 2 as const,
      devices,
      displayOrder: displayOrderOwner === ownerKey ? displayOrder : null,
      ...(scopeKey === userId ? {} : { scopeOwner: homeListScopeOwner(scopeKey) }),
    };
    const contentSerialized = JSON.stringify(contentPayload);
    const serialized = `${contentSerialized.slice(0, -1)},"updatedAt":${Date.now()}}`;
    if (utf8ByteLength(serialized) > MAX_CACHED_HOME_LIST_BYTES) continue;
    if (epoch !== writeEpoch) return;
    if (lastPersistedContentByUser.get(ownerKey) === contentSerialized) return;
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
    return;
  }
}

let displayOrderOwner = '';
let displayOrder: HomeDisplayOrder | null = null;
const lastPersistedContentByUser = new Map<string, string>();
export function rememberHomeDisplayOrder(userId: string, order: HomeDisplayOrder, scopeKey = userId): void {
  displayOrderOwner = JSON.stringify([userId, scopeKey]);
  displayOrder = normalizeHomeDisplayOrder(order);
}

let followUpsOwner = '';
const followUpsByDevice = new Map<string, CachedHomeFollowUp[]>();

function claimFollowUps(userId: string): void {
  if (followUpsOwner === userId) return;
  followUpsByDevice.clear();
  followUpsOwner = userId;
}

export function rememberHomeFollowUps(
  userId: string,
  deviceId: string,
  index: ReadonlyMap<string, RemoteSessionScheduleInfo>,
): { changed: boolean; endedSessionIds: string[] } {
  claimFollowUps(userId);
  const previous = followUpsByDevice.get(deviceId) ?? [];
  const next = normalizeFollowUps([...index].flatMap(([sessionId, info]) => (
    info.hasActiveFollowUp ? [{ sessionId, scheduleId: info.scheduleId, scheduleName: info.scheduleName }] : []
  )));
  followUpsByDevice.set(deviceId, next);
  const stillFollowed = new Set([...followUpsByDevice.values()].flatMap(items => items.map(item => item.sessionId)));
  return {
    changed: JSON.stringify(previous) !== JSON.stringify(next),
    endedSessionIds: previous.map(item => item.sessionId).filter(id => !stillFollowed.has(id)),
  };
}

export function restoreHomeFollowUps(
  userId: string,
  device: Pick<CachedHomeDeviceSnapshot, 'deviceId' | 'followUps'>,
): Map<string, RemoteSessionScheduleInfo> {
  claimFollowUps(userId);
  const followUps = followUpsByDevice.get(device.deviceId) ?? device.followUps ?? [];
  followUpsByDevice.set(device.deviceId, followUps);
  return new Map(followUps.map(({ sessionId, scheduleId, scheduleName }) => [sessionId, {
    scheduleId,
    scheduleName,
    hasActiveFollowUp: true,
    allSchedulesStopped: false,
    unreadRunIds: [],
    unreadCount: 0,
    running: false,
    latestRunAt: 0,
  }]));
}

export interface HomeWork {
  runningSessionIds: ReadonlySet<string>;
  waitingSessionIds: ReadonlySet<string>;
  liveActivityIndex: ReadonlyMap<string, unknown>;
  orcaLeadFollowingKeys: ReadonlySet<string>;
}

let homeWorkOwner = '';
let homeWork: HomeWork | null = null;
export function rememberHomeWork(userId: string, work: HomeWork): void {
  homeWorkOwner = userId;
  homeWork = work;
}

function lastKnownWorkOf(session: RemoteSession, work: HomeWork): RemoteSession['lastKnownWork'] {
  if (work.waitingSessionIds.has(session.id)) return undefined;
  if (work.runningSessionIds.has(session.id)) return 'running';
  if ([session.deviceLinkDeviceId, session.canonicalDeviceId]
    .some(deviceId => deviceId && work.orcaLeadFollowingKeys.has(orcaLeadSessionKey(session.id, deviceId)))) return 'following';
  return session.cacheSeeded && !work.liveActivityIndex.has(session.id) ? session.lastKnownWork : undefined;
}

function withLastKnownWork(session: RemoteSession): RemoteSession {
  const lastKnownWork = homeWork ? lastKnownWorkOf(session, homeWork) : session.lastKnownWork;
  return lastKnownWork === session.lastKnownWork ? session : { ...session, lastKnownWork };
}

export function dropLastKnownWork(session: RemoteSession): RemoteSession {
  return session.lastKnownWork ? { ...session, lastKnownWork: undefined } : session;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let writeEpoch = 0;
let cacheClearEpoch = 0;
type HomeListPersist = {
  userId: string;
  scopeKey: string;
  collect: () => readonly RemoteSession[];
  owner: ReturnType<typeof getMobileAuthOwner>;
  route: number;
};
let pendingPersist: HomeListPersist | null = null;
let latestPersist: HomeListPersist | null = null;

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
    return cacheHomeListSnapshot(pending.userId, pending.collect(), pending.scopeKey).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

export function scheduleHomeListSnapshotPersist(
  userId: string,
  collect: () => readonly RemoteSession[],
  debounceMs: number = HOME_LIST_PERSIST_DEBOUNCE_MS,
  scopeKey = userId,
): void {
  const owner = getMobileAuthOwner();
  if (owner.switching || (owner.accountId && owner.accountId !== userId)) return;
  pendingPersist = latestPersist = { userId, scopeKey, collect, owner, route: getSelfHostedRelayRouteGeneration() };
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    void flushHomeListSnapshotPersist();
  }, debounceMs);
}

registerBackgroundCacheFlusher('home-list', () => {
  if (!pendingPersist && latestPersist?.collect().length) pendingPersist = latestPersist;
  return flushHomeListSnapshotPersist();
});

function resetHomeListMemoryOnRouteChange(): void {
  writeEpoch += 1;
  prefetchedHomeList = null;
  displayOrderOwner = '';
  displayOrder = null;
  followUpsOwner = '';
  followUpsByDevice.clear();
  homeWorkOwner = '';
  homeWork = null;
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
  cacheClearEpoch += 1;
  prefetchedHomeList = null;
  displayOrderOwner = '';
  displayOrder = null;
  followUpsOwner = '';
  followUpsByDevice.clear();
  homeWorkOwner = '';
  homeWork = null;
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

function normalizeSnapshotDevices(
  input: readonly unknown[],
  perDeviceLimit: number,
): CachedHomeDeviceSnapshot[] {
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
    const sessions = [...byId.values()]
      .sort((a, b) => Number(isTaskListSession(b)) - Number(isTaskListSession(a))
        || lastActivityTime(b).localeCompare(lastActivityTime(a)))
      .slice(0, perDeviceLimit);
    if (sessions.length === 0) continue;
    const deviceName = typeof item.deviceName === 'string' && item.deviceName.trim()
      ? item.deviceName.trim()
      : deviceId;
    const cachedIds = new Set(sessions.map(session => session.id));
    const followUps = normalizeFollowUps(item.followUps)
      .sort((a, b) => Number(cachedIds.has(b.sessionId)) - Number(cachedIds.has(a.sessionId)))
      .slice(0, perDeviceLimit);
    devices.push({
      deviceId,
      deviceName,
      sessions,
      projectAliases: cachedProjectAliases(item.projectAliases),
      ...(followUps.length > 0 ? { followUps } : {}),
    });
  }
  return devices
    .sort((a, b) => lastActivityTime(b.sessions[0]).localeCompare(lastActivityTime(a.sessions[0])))
    .slice(0, MAX_CACHED_HOME_DEVICES);
}

function normalizeFollowUps(input: unknown): CachedHomeFollowUp[] {
  if (!Array.isArray(input)) return [];
  const bySession = new Map<string, CachedHomeFollowUp>();
  for (const item of input) {
    if (!isRecord(item) || typeof item.sessionId !== 'string' || !item.sessionId) continue;
    if (typeof item.scheduleId !== 'string' || !item.scheduleId || typeof item.scheduleName !== 'string') continue;
    bySession.set(item.sessionId, {
      sessionId: item.sessionId,
      scheduleId: item.scheduleId,
      scheduleName: truncateText(item.scheduleName),
    });
  }
  return [...bySession.values()].sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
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
  const createdBySession = cachedTaskCreator(item.createdBySession);
  if (createdBySession) session.createdBySession = createdBySession;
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
  if (typeof item.pinnedAt === 'string') session.pinnedAt = item.pinnedAt;
  for (const field of ['snoozedUntil', 'snoozedAt', 'archivedAt'] as const) {
    session[field] = typeof item[field] === 'string' && Number.isFinite(Date.parse(item[field]))
      ? item[field] : null;
  }
  if (item.lastKnownWork === 'running' || item.lastKnownWork === 'following') session.lastKnownWork = item.lastKnownWork;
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
  if (typeof item.preview === 'string') session.preview = truncateText(item.preview);

  const extras: Record<string, unknown> = {};
  for (const key of ['hasDraft', 'hasPausedQueue', 'composerDraft'] as const) {
    if (item[key] === true) extras[key] = true;
  }
  return Object.keys(extras).length > 0 ? ({ ...session, ...extras } as RemoteSession) : session;
}

function cachedTaskCreator(value: unknown): RemoteSession['createdBySession'] {
  if (!isRecord(value) || value.kind !== 'session' || typeof value.sessionId !== 'string' || !value.sessionId) return undefined;
  const ids = Object.fromEntries((['deviceId', 'botId', 'groupId'] as const)
    .flatMap(field => typeof value[field] === 'string' && value[field] ? [[field, value[field]]] : []));
  return { kind: 'session', sessionId: value.sessionId, ...ids };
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
