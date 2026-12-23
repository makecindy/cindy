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
  version: 2;
  updatedAt: number;
  devices: CachedHomeDeviceSnapshot[];
  displayOrder?: HomeDisplayOrder | null;
};

function storageKeyForUser(userId: string): string {
  const relay = getActiveSelfHostedRelay();
  if (!relay) return `${STORAGE_KEY_PREFIX}${userId}`;
  return `${STORAGE_KEY_PREFIX}${userId}.${coldStartRelayKey(relay)}`;
}

export async function getCachedHomeListSnapshot(userId: string): Promise<CachedHomeDeviceSnapshot[]> {
  return (await getCachedHomeListState(userId)).devices;
}

export type CachedHomeListState = {
  devices: CachedHomeDeviceSnapshot[];
  displayOrder: HomeDisplayOrder | null;
};

let prefetchedHomeList: { userId: string; promise: Promise<CachedHomeListState> } | null = null;

async function readCachedHomeListStateFromStorage(userId: string): Promise<CachedHomeListState> {
  const empty: CachedHomeListState = { devices: [], displayOrder: null };
  if (typeof AsyncStorage.removeItem === 'function') {
    void AsyncStorage.removeItem(LEGACY_STORAGE_KEY).catch(() => undefined);
  }
  if (!userId.trim()) return empty;
  const raw = await AsyncStorage.getItem(storageKeyForUser(userId)).catch(() => null);
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const devices = isRecord(parsed) && parsed.version === 2 && Array.isArray((parsed as StoredHomeListCache).devices)
      ? (parsed as StoredHomeListCache).devices
      : [];
    return {
      devices: normalizeSnapshotDevices(devices, MAX_CACHED_HOME_SESSIONS_PER_DEVICE),
      displayOrder: isRecord(parsed) ? normalizeHomeDisplayOrder(parsed.displayOrder) : null,
    };
  } catch {
    return empty;
  }
}

export function prefetchCachedHomeListState(userId: string): void {
  const trimmed = userId.trim();
  if (!trimmed) return;
  if (prefetchedHomeList?.userId === trimmed) return;
  const epoch = writeEpoch;
  const promise = readCachedHomeListStateFromStorage(trimmed).then((state) => {
    if (epoch !== writeEpoch && prefetchedHomeList?.promise === promise) {
      prefetchedHomeList = null;
    }
    return state;
  });
  prefetchedHomeList = { userId: trimmed, promise };
}

export interface CachedHomeSessionMatch {
  deviceId: string;
  deviceName: string;
  session: RemoteSession;
}

export async function getCachedHomeListState(userId: string): Promise<CachedHomeListState> {
  const trimmed = userId.trim();
  await pendingWrite;
  if (trimmed && prefetchedHomeList?.userId === trimmed) {
    const { promise } = prefetchedHomeList;
    prefetchedHomeList = null;
    return promise;
  }
  return readCachedHomeListStateFromStorage(userId);
}

export async function findCachedHomeSession(
  userId: string,
  sessionId: string,
): Promise<CachedHomeSessionMatch | null> {
  const trimmedUserId = userId.trim();
  const trimmedSessionId = sessionId.trim();
  if (!trimmedUserId || !trimmedSessionId) return null;
  const state = prefetchedHomeList?.userId === trimmedUserId
    ? await prefetchedHomeList.promise
    : await readCachedHomeListStateFromStorage(trimmedUserId);
  for (const device of state.devices) {
    const session = device.sessions.find((row) => row.id === trimmedSessionId);
    if (session) {
      return {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        session,
      };
    }
  }
  return null;
}

let pendingWrite = Promise.resolve();
function enqueueHomeCacheWrite(write: () => Promise<void>): Promise<void> {
  const epoch = writeEpoch;
  const next = pendingWrite.then(() => epoch === writeEpoch ? write() : undefined);
  pendingWrite = next.catch(() => undefined);
  return next;
}

export function cacheHomeListSnapshot(userId: string, sessions: readonly RemoteSession[]): Promise<void> {
  return enqueueHomeCacheWrite(() => writeHomeListSnapshot(userId, sessions));
}

export function removeMissingHomeSession(userId: string, deviceId: string, sessionId: string, isCurrent: () => boolean): Promise<void> {
  if (!userId) return Promise.resolve();
  return enqueueHomeCacheWrite(async () => {
    const key = storageKeyForUser(userId);
    const raw = await AsyncStorage.getItem(key);
    if (!raw || !isCurrent()) return;
    const saved: StoredHomeListCache = JSON.parse(raw);
    if (saved?.version !== 2 || !Array.isArray(saved.devices)) return;
    const device = saved.devices.find(item => item?.deviceId === deviceId);
    if (!device || !Array.isArray(device.sessions) || !device.sessions.some(row => row?.id === sessionId)) return;
    device.sessions = device.sessions.filter(row => row?.id !== sessionId);
    if (!device.sessions.length) saved.devices = saved.devices.filter(item => item !== device);
    lastPersistedContentByUser.delete(userId);
    if (saved.devices.length) await AsyncStorage.setItem(key, JSON.stringify(saved));
    else await AsyncStorage.removeItem(key);
  }).catch(() => undefined);
}

export function cacheConfirmedHomeSessionStatus(
  userId: string,
  deviceId: string,
  sessionId: string,
  patch: Partial<RemoteSession>,
  isCurrent: () => boolean,
): Promise<void> {
  const { status, archivedAt, updatedAt } = patch;
  if (!userId || (status !== 'archived' && status !== 'active')) return Promise.resolve();
  if (!isCurrent()) return Promise.resolve();
  const epoch = writeEpoch;
  return enqueueHomeCacheWrite(async () => {
    const key = storageKeyForUser(userId);
    const raw = await AsyncStorage.getItem(key);
    if (!raw || epoch !== writeEpoch || !isCurrent()) return;
    const saved: StoredHomeListCache = JSON.parse(raw);
    if (saved?.version !== 2 || !Array.isArray(saved.devices)) return;
    const device = saved.devices.find(item => item?.deviceId === deviceId);
    const row = Array.isArray(device?.sessions) ? device.sessions.find(item => item?.id === sessionId) : undefined;
    if (!row) return;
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
      && (row.snoozedUntil ?? null) === (snoozedUntil ?? null)) return;
    row.status = status;
    row.archivedAt = nextArchivedAt;
    row.snoozedAt = snoozedAt;
    row.snoozedUntil = snoozedUntil;
    if (typeof updatedAt === 'string' && updatedAt > row.updatedAt) row.updatedAt = updatedAt;
    lastPersistedContentByUser.delete(userId);
    await AsyncStorage.setItem(key, JSON.stringify(saved));
    if (prefetchedHomeList?.userId === userId) prefetchedHomeList = null;
  }).catch(() => undefined);
}

async function writeHomeListSnapshot(userId: string, sessions: readonly RemoteSession[]): Promise<void> {
  if (!userId.trim()) return;
  const storageKey = storageKeyForUser(userId);
  const epoch = writeEpoch;
  const grouped = groupSessionsByDevice(homeWorkOwner === userId ? sessions.map(withLastKnownWork) : sessions);
  for (const device of grouped) {
    device.projectAliases = projectAliasesForSessionList(projectAliasesForCache(userId, device.deviceId), device.sessions);
    device.followUps = followUpsOwner === userId ? followUpsByDevice.get(device.deviceId) : undefined;
  }
  for (const perDeviceLimit of SHRINK_STEPS) {
    const devices = normalizeSnapshotDevices(grouped, perDeviceLimit);
    if (devices.length === 0) {
      lastPersistedContentByUser.delete(userId);
      await AsyncStorage.removeItem(storageKey).catch(() => undefined);
      return;
    }
    const contentPayload = {
      version: 2 as const,
      devices,
      displayOrder: displayOrderOwner === userId ? displayOrder : null,
    };
    const contentSerialized = JSON.stringify(contentPayload);
    const serialized = `${contentSerialized.slice(0, -1)},"updatedAt":${Date.now()}}`;
    if (utf8ByteLength(serialized) > MAX_CACHED_HOME_LIST_BYTES) continue;
    if (epoch !== writeEpoch) return;
    if (lastPersistedContentByUser.get(userId) === contentSerialized) return;
    let wrote = false;
    await AsyncStorage.setItem(storageKey, serialized).then(
      () => { wrote = true; },
      () => undefined,
    );
    if (epoch !== writeEpoch) {
      lastPersistedContentByUser.delete(userId);
      await AsyncStorage.removeItem(storageKey).catch(() => undefined);
    } else if (wrote) {
      lastPersistedContentByUser.set(userId, contentSerialized);
      if (prefetchedHomeList?.userId === userId) prefetchedHomeList = null;
    }
    return;
  }
}

let displayOrderOwner = '';
let displayOrder: HomeDisplayOrder | null = null;
const lastPersistedContentByUser = new Map<string, string>();
export function rememberHomeDisplayOrder(userId: string, order: HomeDisplayOrder): void {
  displayOrderOwner = userId;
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
type HomeListPersist = {
  userId: string;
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
    return cacheHomeListSnapshot(pending.userId, pending.collect()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

export function scheduleHomeListSnapshotPersist(
  userId: string,
  collect: () => readonly RemoteSession[],
  debounceMs: number = HOME_LIST_PERSIST_DEBOUNCE_MS,
): void {
  const owner = getMobileAuthOwner();
  if (owner.switching || (owner.accountId && owner.accountId !== userId)) return;
  pendingPersist = latestPersist = { userId, collect, owner, route: getSelfHostedRelayRouteGeneration() };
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
  });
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
