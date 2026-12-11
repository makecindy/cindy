import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectSessionWithOfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { createPendingRemoteReadQueue } from '@cindy/maker-shared/optimistic-read-state';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getOfflineInboxIntent,
  subscribeOfflineInboxIntents,
} from './offlineInboxIntentsStore';

import { useCallback, useSyncExternalStore } from 'react';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import type { RecentWorkdirRow } from './remoteRecentWorkdirs';
import { areSessionsStructurallyEqual } from '@/lib/reconcileSessionIdentity';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { ListStatusFilter } from '@/lib/sessionService';
import type { AutomationScheduleSessionInfo } from '../cc-agent/lib/automationSidebarGrouping';
import { buildBindingMap, type ScheduleBinding } from '../scheduler/lib/scheduleBindingIndex';
import { clearCachedMessages } from './mirrorCacheClient';
import { clearStickySessionOrigin, getStickySessionDeviceId } from './stickySessionOrigin';
import {
  completePendingRemoteCreation,
  failPendingRemoteCreation,
} from '@/lib/desktopRemoteOutbox';

export type RemoteSessionStatus = Exclude<ListStatusFilter, 'all'>;

interface DeviceShard {
  deviceId: string;
  deviceName: string;
  connectionStatus: DeviceLinkConnectionStatus;
  sessions: Session[];
  loadedStatuses: Set<RemoteSessionStatus>;
  completeStatuses: Set<RemoteSessionStatus>;
  scheduleIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  filteredScheduleIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
  scheduleBindings?: ReadonlyMap<string, ScheduleBinding[]>;
}

const EMPTY_SCHEDULE_BINDINGS: readonly ScheduleBinding[] = Object.freeze([]);
export type CreationPreview = {
  row: Session;
  message: import('@/lib/makerChatStore').ChatMessage;
  kind?: 'task' | 'worktree';
  handedOff?: boolean;
  dispatching?: boolean;
  editAfterFailure?: () => void;
};
const creationPreviews = new Map<string, CreationPreview>();
const shards = new Map<string, DeviceShard>();
let recentWorkdirsByDevice: ReadonlyMap<string, readonly RecentWorkdirRow[]> = new Map();
let initialRecentWorkdirsLoads: ReadonlyMap<string, symbol> = new Map();
const pendingScheduleIndexTimings = new Map<string, Map<string, number>>();
const remoteScheduleReadQueue = createPendingRemoteReadQueue({
  current: () => getDataOwnerGeneration(),
  isCurrent: owner => isDataOwnerGenerationCurrent(owner),
});
const SCHEDULE_READ_DEVICE_KEY = '__device__';
let mergedScheduleIndex: ReadonlyMap<string, AutomationScheduleSessionInfo> = new Map();
let unreadScheduleRows: ReadonlySet<string> = new Set();
let failedScheduleRows: ReadonlySet<string> = new Set();

function filterScheduleSessionInfoWithOptimisticReads(
  info: AutomationScheduleSessionInfo,
  optimisticallyReadRunIds: ReadonlySet<string>,
): AutomationScheduleSessionInfo {
  if (optimisticallyReadRunIds.size === 0 || info.unreadRunIds.length === 0) return info;
  const unreadRunIds = info.unreadRunIds.filter((id) => !optimisticallyReadRunIds.has(id));
  if (unreadRunIds.length === info.unreadRunIds.length) return info;
  const unreadFailedRunIds = info.unreadFailedRunIds.filter((id) => !optimisticallyReadRunIds.has(id));
  const latestUnreadFailedRunId =
    info.latestUnreadFailedRunId && !optimisticallyReadRunIds.has(info.latestUnreadFailedRunId)
      ? info.latestUnreadFailedRunId
      : unreadFailedRunIds[0];
  return {
    ...info,
    unreadRunIds,
    hasUnreadRun: unreadRunIds.length > 0,
    unreadFailedRunIds,
    hasUnreadFailedRun: unreadFailedRunIds.length > 0,
    ...(latestUnreadFailedRunId !== undefined ? { latestUnreadFailedRunId } : { latestUnreadFailedRunId: undefined }),
  };
}

function recomputeScheduleIndex(): void {
  const next = new Map<string, AutomationScheduleSessionInfo>();
  const nextUnreadRows = new Set<string>();
  const nextFailedRows = new Set<string>();
  for (const shard of shards.values()) {
    const optimisticReadRunIds = remoteScheduleReadQueue.getOptimisticallyReadRunIds(shard.deviceId);
    const prevFiltered = shard.filteredScheduleIndex;
    let nextFiltered: Map<string, AutomationScheduleSessionInfo> | undefined;
    if (shard.scheduleIndex) {
      nextFiltered = new Map();
      for (const [id, rawInfo] of shard.scheduleIndex) {
        const computed = filterScheduleSessionInfoWithOptimisticReads(rawInfo, optimisticReadRunIds);
        const prev = prevFiltered?.get(id);
        const info =
          prev && (prev === computed || JSON.stringify(prev) === JSON.stringify(computed))
            ? prev
            : computed;
        nextFiltered.set(id, info);
        next.set(id, info);
        const row = sessionRowKey({ id, deviceLinkDeviceId: shard.deviceId });
        if (info.hasUnreadRun) nextUnreadRows.add(row);
        if (info.hasUnreadFailedRun) nextFailedRows.add(row);
      }
    }
    shard.filteredScheduleIndex = nextFiltered;
  }
  if (JSON.stringify([...next]) !== JSON.stringify([...mergedScheduleIndex]))
    mergedScheduleIndex = next;
  if (nextUnreadRows.size !== unreadScheduleRows.size || [...nextUnreadRows].some(key => !unreadScheduleRows.has(key)))
    unreadScheduleRows = nextUnreadRows;
  if (nextFailedRows.size !== failedScheduleRows.size || [...nextFailedRows].some(key => !failedScheduleRows.has(key)))
    failedScheduleRows = nextFailedRows;
}
let removeScheduleReadOwnerSubscription: (() => void) | undefined;
function applyScheduleTimings(
  index: ReadonlyMap<string, AutomationScheduleSessionInfo>,
  timings: ReadonlyMap<string, number>,
): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  if (timings.size === 0) return index;
  let next: Map<string, AutomationScheduleSessionInfo> | undefined;
  for (const [sessionId, info] of index) {
    const nextFireAt = timings.get(info.scheduleId);
    if (nextFireAt === undefined || nextFireAt === info.nextFireAt) continue;
    next ??= new Map(index);
    next.set(sessionId, {
      ...info,
      nextFireAt,
      ...(info.latestFailedRun && info.scheduleStatus === 'active'
        ? { latestFailedRun: { ...info.latestFailedRun, nextFireAt } }
        : {}),
    });
  }
  return next ?? index;
}
const subs = new Set<() => void>();
let recentWorkdirsOwnerSubscribed = false;
let initialDiscoverySettled = false;
let initialDiscoveryGeneration = 0;
let bootstrapLoadingDeviceIds: ReadonlySet<string> = new Set();
let archivedLoadingDeviceIds: ReadonlySet<string> = new Set();
let bootstrapFailedDeviceIds: ReadonlySet<string> = new Set();
let archivedFailedDeviceIds: ReadonlySet<string> = new Set();
const renameSubs = new Set<(deviceId: string, name: string) => void>();
const removedSubs = new Set<(sessionId: string) => void>();

function emitRemoved(sessionId: string): void {
  for (const fn of removedSubs) fn(sessionId);
}

type RemoteSessionPatchListener = (
  deviceId: string,
  sessionId: string,
  patch: Partial<Session>,
) => void;
const patchSubs = new Set<RemoteSessionPatchListener>();

function emitPatched(deviceId: string, sessionId: string, patch: Partial<Session>): void {
  for (const fn of patchSubs) fn(deviceId, sessionId, patch);
}

type SnoozeReceiptFields = Pick<Session, 'snoozedUntil' | 'snoozedAt'> &
  Partial<Pick<Session, 'status' | 'archivedAt' | 'pinnedAt' | 'summary' | 'userSendAt'>>;
const pendingSnoozeReceipts = new Set<{ deviceId: string; sessionId: string; snoozeSuperseded: boolean }>();
const pendingSessionLists = new Set<{ deviceId: string; protectedIds: Set<string> }>();

function latestUserSendAt(current: Session['userSendAt'], incoming: Session['userSendAt']): Session['userSendAt'] {
  if (incoming == null) return current ?? incoming;
  const incomingTime = Date.parse(incoming);
  const currentTime = Date.parse(current ?? '');
  return Number.isFinite(incomingTime) && (!Number.isFinite(currentTime) || incomingTime > currentTime)
    ? incoming
    : current;
}

function protectInFlightSessionLists(deviceId: string, sessionId: string): void {
  for (const snapshot of pendingSessionLists) {
    if (snapshot.deviceId === deviceId) snapshot.protectedIds.add(sessionId);
  }
}

const snapshotEpoch = new Map<string, number>();
const scheduleSnapshotEpoch = new Map<string, number>();
const detailDeviceEpoch = new Map<string, number>();
const detailPatchEpoch = new Map<string, number>();
const sessionContentOrigins = new WeakMap<Session, Session>();
const activityFields = ['totalMoney', 'totalCostUsd', 'totalTokenUsage', 'lastTurnEndedAt',
  'preview', 'title', 'userSendAt', 'lastActivityAt', 'updatedAt'] as const;
const activityFieldNames: ReadonlySet<string> = new Set(activityFields);
type ActivityField = typeof activityFields[number];
const sessionActivityChanges = new WeakMap<Session, Partial<Record<ActivityField, object>>>();

function preserveSessionContent(previous: Session, next: Session): Session {
  sessionContentOrigins.set(next, sessionContentOrigin(previous)!);
  const changes = sessionActivityChanges.get(previous);
  if (changes) sessionActivityChanges.set(next, changes);
  return next;
}

function sessionContentOrigin(session: Session | undefined): Session | undefined {
  return session && (sessionContentOrigins.get(session) ?? session);
}

function snapshotEpochKey(deviceId: string, status: RemoteSessionStatus): string {
  return `${deviceId}\u0000${status}`;
}

function invalidateDeviceSnapshotEpochs(deviceId: string): void {
  pendingScheduleIndexTimings.delete(deviceId);
  if (detailDeviceEpoch.has(deviceId)) {
    detailDeviceEpoch.set(deviceId, detailDeviceEpoch.get(deviceId)! + 1);
  }
  scheduleSnapshotEpoch.set(deviceId, (scheduleSnapshotEpoch.get(deviceId) ?? 0) + 1);
  for (const status of ['active', 'archived'] as const) {
    const key = snapshotEpochKey(deviceId, status);
    snapshotEpoch.set(key, (snapshotEpoch.get(key) ?? 0) + 1);
  }
}

function knownDeviceIds(): Set<string> {
  return new Set([
    ...shards.keys(), ...detailDeviceEpoch.keys(),
    ...scheduleSnapshotEpoch.keys(),
    ...[...snapshotEpoch.keys()].map((key) => key.slice(0, key.indexOf('\u0000'))),
    ...bootstrapLoadingDeviceIds, ...bootstrapFailedDeviceIds, ...initialRecentWorkdirsLoads.keys(),
    ...archivedLoadingDeviceIds, ...archivedFailedDeviceIds,
    ...explicitlyRemovedDevices,
    ...sessionDeviceIndex.values(), ...[...pendingStatuses.values()].map((entry) => entry.token.deviceId),
  ]);
}

let reseedImpl: ((deviceId: string, status: RemoteSessionStatus) => void) | null = null;
let bootstrapRetryImpl: ((deviceId: string) => void) | null = null;

let mergedSnapshot: Session[] = [];
let visibleMergedSnapshot: Session[] = [];
const sessionDeviceIndex = new Map<string, string>();
const sessionTitleIndex = new Map<string, string>();
interface PinnedOriginEntry {
  deviceId: string | null;
  companion: boolean;
}

const pinnedOrigins = new Map<string, PinnedOriginEntry>();
const explicitlyRemovedDevices = new Set<string>();

const EMPTY: Session[] = [];

export interface RemoteDeviceSummary {
  deviceId: string;
  deviceName: string;
  sessionCount: number;
  connected: boolean;
}

let deviceListSnapshot: RemoteDeviceSummary[] = [];
const EMPTY_DEVICES: RemoteDeviceSummary[] = [];
let archivedLoadedDeviceIds: ReadonlySet<string> = new Set();

function sameDeviceList(a: RemoteDeviceSummary[], b: RemoteDeviceSummary[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].deviceId !== b[i].deviceId ||
      a[i].deviceName !== b[i].deviceName ||
      a[i].sessionCount !== b[i].sessionCount ||
      a[i].connected !== b[i].connected
    ) {
      return false;
    }
  }
  return true;
}

function recomputeArchivedLoadedDeviceIds(): void {
  const next = new Set<string>();
  for (const shard of shards.values()) {
    if (shard.loadedStatuses.has('archived')) next.add(shard.deviceId);
  }
  if (
    next.size === archivedLoadedDeviceIds.size &&
    [...next].every((deviceId) => archivedLoadedDeviceIds.has(deviceId))
  ) {
    return;
  }
  archivedLoadedDeviceIds = next;
}

const DEFAULT_REMOTE_SESSION_TITLE = DEFAULT_DRAFT_SESSION_TITLE;
const FORK_PLACEHOLDER_TITLE_PREFIX = '[Fork';

const landedSystemTitles = new Map<string, string>();

const synthesizedPreviewSessions = new Set<string>();

const pendingTitlePreview = new Map<string, string>();

function isSystemOwnedTitle(session: Pick<Session, 'id' | 'title' | 'parentSessionId'>): boolean {
  if (session.title === DEFAULT_REMOTE_SESSION_TITLE) return true;
  if (session.parentSessionId && session.title.startsWith(FORK_PLACEHOLDER_TITLE_PREFIX))
    return true;
  return landedSystemTitles.get(session.id) === session.title;
}

function dropTitleOverlay(sessionId: string): void {
  pendingTitlePreview.delete(sessionId);
  landedSystemTitles.delete(sessionId);
  synthesizedPreviewSessions.delete(sessionId);
}

function withPendingTitle(session: Session): Session {
  const preview = pendingTitlePreview.get(session.id);
  if (!preview) return session;

  if (session.title === preview) {
    if (synthesizedPreviewSessions.has(session.id)) {
      synthesizedPreviewSessions.delete(session.id);
      pendingTitlePreview.delete(session.id);
      landedSystemTitles.set(session.id, session.title);
      return session;
    }
    dropTitleOverlay(session.id);
    return session;
  }
  if (!isSystemOwnedTitle(session)) {
    dropTitleOverlay(session.id);
    return session;
  }
  return { ...session, title: preview };
}

const pendingFirstSendAt = new Map<string, string>();

function withPendingFirstSend(session: Session): Session {
  const sentAt = pendingFirstSendAt.get(session.id);
  if (!sentAt) return session;
  if (session.userSendAt != null) {
    pendingFirstSendAt.delete(session.id);
    return session;
  }
  return { ...session, userSendAt: sentAt };
}

function dropSessionOverlays(sessionId: string): void {
  dropTitleOverlay(sessionId);
  pendingFirstSendAt.delete(sessionId);
}

export interface RemotePendingStatusToken {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly status: RemoteSessionStatus;
}

interface PendingStatusEntry {
  token: RemotePendingStatusToken;
  archivedAt: string | null;
  fence: Record<RemoteSessionStatus, number> | null;
  toleratedMismatch: boolean;
}

const pendingStatuses = new Map<string, PendingStatusEntry>();

function withPendingStatus(session: Session, deviceId: string): Session {
  const entry = pendingStatuses.get(session.id);
  if (!entry || entry.token.deviceId !== deviceId) return session;
  const { status } = entry.token;
  const unpin = status === 'archived' && session.pinnedAt != null;
  const nextArchivedAt = status === 'archived'
    ? (session.status === 'archived' && session.archivedAt ? session.archivedAt : entry.archivedAt)
    : null;
  const archiveChanged = (session.archivedAt ?? null) !== nextArchivedAt;
  if (session.status === status && !unpin && !archiveChanged) return session;
  return { ...session, status, ...(unpin ? { pinnedAt: null } : {}), archivedAt: nextArchivedAt };
}

function settlePendingStatuses(
  deviceId: string,
  status: RemoteSessionStatus,
  incoming: readonly Session[],
): boolean {
  if (pendingStatuses.size === 0) return false;
  const epoch = snapshotEpoch.get(snapshotEpochKey(deviceId, status)) ?? 0;
  let settled = false;
  for (const [sessionId, entry] of pendingStatuses) {
    if (entry.token.deviceId !== deviceId || !entry.fence || epoch <= entry.fence[status]) continue;
    const listed = incoming.some((session) => session.id === sessionId);
    if (listed !== (status === entry.token.status) && !entry.toleratedMismatch) {
      entry.toleratedMismatch = true;
      continue;
    }
    pendingStatuses.delete(sessionId);
    settled = true;
  }
  return settled;
}

function isVisibleSession(session: Session): boolean {
  return !isCindyMakeSource(session.source);
}

interface SessionIndexCandidate {
  connectionRank: number;
  live: boolean;
  activityMs: number;
}

function connectionStatusRank(status: DeviceLinkConnectionStatus): number {
  if (status === 'connected') return 2;
  if (status === 'connecting') return 1;
  return 0;
}

function sessionIndexActivityMs(session: Session): number {
  const ts = Date.parse(getSessionListActivityAt(session));
  return Number.isFinite(ts) ? ts : 0;
}

function shouldReplaceSessionIndex(
  existing: SessionIndexCandidate | undefined,
  incoming: SessionIndexCandidate,
): boolean {
  if (!existing) return true;
  if (incoming.connectionRank !== existing.connectionRank) {
    return incoming.connectionRank > existing.connectionRank;
  }
  if (incoming.live !== existing.live) return incoming.live;
  if (incoming.activityMs !== existing.activityMs) return incoming.activityMs > existing.activityMs;
  return true;
}

function recompute(): void {
  const previousMerged = mergedSnapshot;
  recomputeScheduleIndex();
  sessionDeviceIndex.clear();
  sessionTitleIndex.clear();
  for (const [sessionId, entry] of pinnedOrigins) {
    if (entry.deviceId !== null) sessionDeviceIndex.set(sessionId, entry.deviceId);
  }
  if (shards.size === 0) {
    mergedSnapshot = EMPTY;
  } else {
    const flat: Session[] = [];
    const indexCandidates = new Map<string, SessionIndexCandidate>();
    for (const shard of shards.values()) {
      const connectionRank = connectionStatusRank(shard.connectionStatus);
      for (const s of shard.sessions) {
        const projected = projectSessionWithOfflineInboxIntent(
          withPendingStatus(
            withPendingFirstSend(withPendingTitle(s)),
            shard.deviceId,
          ),
          getOfflineInboxIntent(shard.deviceId, s.id),
        );
        flat.push(projected);
        const pinnedDeviceId = pinnedOrigins.get(s.id)?.deviceId;
        if (pinnedDeviceId) {
          if (pinnedDeviceId === shard.deviceId) {
            sessionDeviceIndex.set(s.id, shard.deviceId);
            if (projected.title) sessionTitleIndex.set(s.id, projected.title);
          }
        } else {
          const status: RemoteSessionStatus = projected.status === 'archived' ? 'archived' : 'active';
          const candidate: SessionIndexCandidate = {
            connectionRank,
            live: shard.loadedStatuses.has(status),
            activityMs: sessionIndexActivityMs(projected),
          };
          if (shouldReplaceSessionIndex(indexCandidates.get(s.id), candidate)) {
            indexCandidates.set(s.id, candidate);
            sessionDeviceIndex.set(s.id, shard.deviceId);
            if (projected.title) sessionTitleIndex.set(s.id, projected.title);
            else sessionTitleIndex.delete(s.id);
          }
        }
      }
    }
    mergedSnapshot = flat;
  }
  const nextVisible = CINDY_MAKE_ENABLED
    ? [...mergedSnapshot]
    : mergedSnapshot.filter(isVisibleSession);
  for (const preview of creationPreviews.values()) {
    if (!nextVisible.some(row => row.id === preview.row.id && row.deviceLinkDeviceId === preview.row.deviceLinkDeviceId)) {
      nextVisible.push(preview.row);
      sessionTitleIndex.set(preview.row.id, preview.row.title);
    }
  }
  const previousProjection = CINDY_MAKE_ENABLED
    ? previousMerged
    : previousMerged.filter(isVisibleSession);
  const previousVisibleIndexes = new Map<Session['deviceLinkDeviceId'], Map<string, number>>();
  visibleMergedSnapshot.forEach((visible, index) => {
    let indexes = previousVisibleIndexes.get(visible.deviceLinkDeviceId);
    if (!indexes) {
      indexes = new Map();
      previousVisibleIndexes.set(visible.deviceLinkDeviceId, indexes);
    }
    indexes.set(visible.id, index);
  });
  const sharedVisible = nextVisible.map((session) => {
    const index = previousVisibleIndexes.get(session.deviceLinkDeviceId)?.get(session.id);
    if (index === undefined) return session;
    const previous = visibleMergedSnapshot[index];
    return previous === session || previousProjection[index] === session ||
      JSON.stringify(previous) === JSON.stringify(session)
      ? previous
      : session;
  });
  if (
    visibleMergedSnapshot.length !== sharedVisible.length ||
    visibleMergedSnapshot.some((session, index) => session !== sharedVisible[index])
  ) {
    visibleMergedSnapshot = sharedVisible;
  }
  if (shards.size === 0) {
    if (deviceListSnapshot.length !== 0) deviceListSnapshot = EMPTY_DEVICES;
  } else {
    const nextDevices: RemoteDeviceSummary[] = [...shards.values()]
      .map((shard) => ({
        deviceId: shard.deviceId,
        deviceName: shard.deviceName,
        sessionCount: shard.sessions.length,
        connected: shard.connectionStatus === 'connected',
      }))
      .sort(
        (a, b) => a.deviceName.localeCompare(b.deviceName) || a.deviceId.localeCompare(b.deviceId),
      );
    if (!sameDeviceList(deviceListSnapshot, nextDevices)) deviceListSnapshot = nextDevices;
  }
  recomputeArchivedLoadedDeviceIds();
  subs.forEach((fn) => fn());
}

subscribeOfflineInboxIntents(() => {
  if (shards.size > 0) recompute();
});

function setSessionStatusLoading(
  deviceId: string,
  status: RemoteSessionStatus,
  loading: boolean,
): boolean {
  const source = status === 'active' ? bootstrapLoadingDeviceIds : archivedLoadingDeviceIds;
  const had = source.has(deviceId);
  if (had === loading) return false;
  const next = new Set(source);
  if (loading) next.add(deviceId);
  else next.delete(deviceId);
  if (status === 'active') bootstrapLoadingDeviceIds = next;
  else archivedLoadingDeviceIds = next;
  return true;
}

function setSessionStatusFailed(
  deviceId: string,
  status: RemoteSessionStatus,
  failed: boolean,
): boolean {
  const source = status === 'active' ? bootstrapFailedDeviceIds : archivedFailedDeviceIds;
  const had = source.has(deviceId);
  if (had === failed) return false;
  const next = new Set(source);
  if (failed) next.add(deviceId);
  else next.delete(deviceId);
  if (status === 'active') bootstrapFailedDeviceIds = next;
  else archivedFailedDeviceIds = next;
  return true;
}

function setBootstrapState(deviceId: string, state: 'idle' | 'loading' | 'failed'): boolean {
  const wasLoading = bootstrapLoadingDeviceIds.has(deviceId);
  const wasFailed = bootstrapFailedDeviceIds.has(deviceId);
  const loading = state === 'loading';
  const failed = state === 'failed';
  if (wasLoading === loading && wasFailed === failed) return false;

  if (wasLoading !== loading) setSessionStatusLoading(deviceId, 'active', loading);
  if (wasFailed !== failed) setSessionStatusFailed(deviceId, 'active', failed);
  return true;
}

function stamp(
  session: Session,
  deviceId: string,
  deviceName: string,
  connectionStatus: DeviceLinkConnectionStatus,
): Session {
  const stamped: Session = {
    ...session,
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: deviceName,
    deviceLinkConnectionStatus: connectionStatus,
  };
  return preserveSessionContent(session, stamped);
}

type UnreachableStatus = Exclude<DeviceLinkConnectionStatus, 'connected'>;

function skipUnreachableTransition(current: DeviceLinkConnectionStatus, target: UnreachableStatus): boolean {
  return current === target || (target === 'connecting' && current === 'disconnected');
}

function clearInitialRecentWorkdirsLoad(deviceId: string, expected?: symbol): boolean {
  const active = initialRecentWorkdirsLoads.get(deviceId);
  if (active === undefined || (expected !== undefined && active !== expected)) return false;
  const next = new Map(initialRecentWorkdirsLoads);
  next.delete(deviceId);
  initialRecentWorkdirsLoads = next;
  return true;
}

function markDeviceUnreachable(deviceId: string, target: UnreachableStatus): void {
  invalidateDeviceSnapshotEpochs(deviceId);
  const recentWorkdirsLoadingCleared = clearInitialRecentWorkdirsLoad(deviceId);
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  const shard = shards.get(deviceId);
  const archivedLoadedCleared = shard?.loadedStatuses.delete('archived') ?? false;
  if (!shard || skipUnreachableTransition(shard.connectionStatus, target)) {
    if (archivedLoadedCleared) recomputeArchivedLoadedDeviceIds();
    if (
      bootstrapStateCleared ||
      recentWorkdirsLoadingCleared ||
      archivedLoadingCleared ||
      archivedFailureCleared ||
      archivedLoadedCleared
    ) {
      subs.forEach((fn) => fn());
    }
    return;
  }
  shard.connectionStatus = target;
  shard.sessions = shard.sessions.map((s) => ({
    ...s,
    deviceLinkConnectionStatus: target,
  }));
  recompute();
}

function markAllUnreachable(target: UnreachableStatus, matchesDevice?: (deviceId: string) => boolean): void {
  if (matchesDevice) {
    for (const deviceId of knownDeviceIds()) {
      if (matchesDevice(deviceId)) markDeviceUnreachable(deviceId, target);
    }
    return;
  }
  pendingScheduleIndexTimings.clear();
  for (const [k, v] of snapshotEpoch) snapshotEpoch.set(k, v + 1);
  for (const [k, v] of scheduleSnapshotEpoch) scheduleSnapshotEpoch.set(k, v + 1);
  for (const [k, v] of detailDeviceEpoch) detailDeviceEpoch.set(k, v + 1);
  const bootstrapStateChanged =
    bootstrapLoadingDeviceIds.size > 0 ||
    archivedLoadingDeviceIds.size > 0 ||
    bootstrapFailedDeviceIds.size > 0 ||
    archivedFailedDeviceIds.size > 0;
  if (bootstrapLoadingDeviceIds.size > 0) bootstrapLoadingDeviceIds = new Set();
  if (archivedLoadingDeviceIds.size > 0) archivedLoadingDeviceIds = new Set();
  if (bootstrapFailedDeviceIds.size > 0) bootstrapFailedDeviceIds = new Set();
  if (archivedFailedDeviceIds.size > 0) archivedFailedDeviceIds = new Set();
  let shardChanged = false;
  let archivedLoadedChanged = false;
  for (const shard of shards.values()) {
    if (!scheduleSnapshotEpoch.has(shard.deviceId)) scheduleSnapshotEpoch.set(shard.deviceId, 1);
    for (const status of ['active', 'archived'] as const) {
      const key = snapshotEpochKey(shard.deviceId, status);
      if (!snapshotEpoch.has(key)) snapshotEpoch.set(key, 1);
    }
    if (shard.loadedStatuses.delete('archived')) archivedLoadedChanged = true;
    if (skipUnreachableTransition(shard.connectionStatus, target)) continue;
    shardChanged = true;
    shard.connectionStatus = target;
    shard.sessions = shard.sessions.map((s) => ({
      ...s,
      deviceLinkConnectionStatus: target,
    }));
  }
  if (shardChanged) recompute();
  else {
    if (archivedLoadedChanged) recomputeArchivedLoadedDeviceIds();
    if (bootstrapStateChanged || archivedLoadedChanged) subs.forEach((fn) => fn());
  }
}

function removeDeviceInternal(deviceId: string, markExplicitlyRemoved: boolean): void {
  const explicitRemovalChanged = markExplicitlyRemoved
    ? !explicitlyRemovedDevices.has(deviceId)
    : explicitlyRemovedDevices.has(deviceId);
  if (markExplicitlyRemoved) explicitlyRemovedDevices.add(deviceId);
  else explicitlyRemovedDevices.delete(deviceId);
  let removedPreview = false;
  for (const preview of creationPreviews.values()) {
    if (preview.row.deviceLinkDeviceId !== deviceId) continue;
    dropSessionOverlays(preview.row.id);
    creationPreviews.delete(preview.row.id);
    removedPreview = true;
  }
  invalidateDeviceSnapshotEpochs(deviceId);
  remoteScheduleReadQueue.clearDevice(deviceId);
  for (const session of shards.get(deviceId)?.sessions ?? []) {
    dropSessionOverlays(session.id);
  }
  for (const [sessionId, entry] of pendingStatuses) {
    if (entry.token.deviceId === deviceId) pendingStatuses.delete(sessionId);
  }
  const shardDeleted = shards.delete(deviceId);
  const recentWorkdirsLoadingCleared = clearInitialRecentWorkdirsLoad(deviceId);
  if (recentWorkdirsByDevice.has(deviceId)) {
    const next = new Map(recentWorkdirsByDevice);
    next.delete(deviceId);
    recentWorkdirsByDevice = next;
  }
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  if (shardDeleted || removedPreview) recompute();
  else if (
    explicitRemovalChanged ||
    recentWorkdirsLoadingCleared ||
    bootstrapStateCleared ||
    archivedLoadingCleared ||
    archivedFailureCleared
  ) {
    subs.forEach((fn) => fn());
  }
}

const actions = {
  setCreationPreview(preview: CreationPreview): void {
    const previous = creationPreviews.get(preview.row.id);
    if (preview.row.deviceLinkDeviceId) explicitlyRemovedDevices.delete(preview.row.deviceLinkDeviceId);
    creationPreviews.set(preview.row.id, preview);
    if (preview.editAfterFailure) {
      failPendingRemoteCreation(preview.row.id);
    }
    if (previous?.row === preview.row) subs.forEach(fn => fn());
    else recompute();
  },
  getCreationPreview(sessionId?: string): CreationPreview | undefined {
    return sessionId ? creationPreviews.get(sessionId) : undefined;
  },
  clearCreationPreview(sessionId: string): void {
    const deleted = creationPreviews.delete(sessionId);
    completePendingRemoteCreation(sessionId);
    if (deleted) recompute();
  },
  beginInitialDiscovery(): () => void {
    const generation = ++initialDiscoveryGeneration;
    initialDiscoverySettled = false;
    subs.forEach((fn) => fn());
    return () => {
      if (generation !== initialDiscoveryGeneration || initialDiscoverySettled) return;
      initialDiscoverySettled = true;
      subs.forEach((fn) => fn());
    };
  },

  getInitialDiscoverySettled(): boolean {
    return initialDiscoverySettled;
  },
  setDeviceScheduleBindings(deviceId: string, bindings: readonly ScheduleBinding[]): void {
    const shard = shards.get(deviceId);
    if (!shard) return;
    const next = buildBindingMap(bindings);
    if (JSON.stringify([...(shard.scheduleBindings ?? [])]) === JSON.stringify([...next])) return;
    shard.scheduleBindings = next;
    subs.forEach((fn) => fn());
  },
  getSessionScheduleBindings(deviceId: string, sessionId: string): readonly ScheduleBinding[] {
    return shards.get(deviceId)?.scheduleBindings?.get(sessionId) ?? EMPTY_SCHEDULE_BINDINGS;
  },
  beginDeviceScheduleIndexRead(deviceId: string) {
    const timings = new Map<string, number>();
    pendingScheduleIndexTimings.set(deviceId, timings);
    return {
      commit(index: ReadonlyMap<string, AutomationScheduleSessionInfo>) {
        if (pendingScheduleIndexTimings.get(deviceId) !== timings) return false;
        const authoritativeUnread = new Set<string>();
        for (const info of index.values()) {
          for (const runId of info.unreadRunIds) authoritativeUnread.add(runId);
        }
        const beforeQueueVersion = remoteScheduleReadQueue.getVersion();
        remoteScheduleReadQueue.reconcileDeviceUnreadRuns(deviceId, authoritativeUnread);
        const queueChanged = remoteScheduleReadQueue.getVersion() !== beforeQueueVersion;
        const shard = shards.get(deviceId);
        const next = applyScheduleTimings(index, timings);
        if (shard && (queueChanged || JSON.stringify([...(shard.scheduleIndex ?? [])]) !== JSON.stringify([...next]))) {
          shard.scheduleIndex = next;
          recomputeScheduleIndex();
          subs.forEach((fn) => fn());
        }
        return true;
      },
      release() {
        if (pendingScheduleIndexTimings.get(deviceId) === timings)
          pendingScheduleIndexTimings.delete(deviceId);
      },
    };
  },
  clearPendingDeviceScheduleTiming(deviceId: string, scheduleId?: string): void {
    const timings = pendingScheduleIndexTimings.get(deviceId);
    if (scheduleId === undefined) timings?.clear();
    else timings?.delete(scheduleId);
  },
  patchDeviceScheduleTiming(
    deviceId: string,
    patch: { scheduleId: string; nextFireAt: number; preRunCheckSucceeded?: boolean },
  ): boolean {
    const shard = shards.get(deviceId);
    if (!shard?.scheduleIndex) return false;
    for (const info of shard.scheduleIndex.values()) {
      if (info.scheduleId === patch.scheduleId && patch.preRunCheckSucceeded && info.hasFailedRun) {
        return false;
      }
    }
    pendingScheduleIndexTimings.get(deviceId)?.set(patch.scheduleId, patch.nextFireAt);
    const next = applyScheduleTimings(shard.scheduleIndex, new Map([[patch.scheduleId, patch.nextFireAt]]));
    if (next !== shard.scheduleIndex) {
      shard.scheduleIndex = next;
      recomputeScheduleIndex();
      subs.forEach((fn) => fn());
    }
    return true;
  },
  getSessionScheduleInfo(sessionId: string, origin?: string | null): AutomationScheduleSessionInfo | undefined {
    const deviceId = origin === undefined ? sessionDeviceIndex.get(sessionId) : origin;
    if (!deviceId) return undefined;
    return shards.get(deviceId)?.filteredScheduleIndex?.get(sessionId);
  },
  markScheduleRunsReadOptimistically(
    deviceId: string,
    runIds: readonly string[],
    options?: { pendingReplay?: boolean },
  ): void {
    if (!deviceId || runIds.length === 0) return;
    removeScheduleReadOwnerSubscription ??= subscribeDataOwnerGeneration(() => {
      remoteScheduleReadQueue.reset();
      recomputeScheduleIndex();
      subs.forEach((fn) => fn());
    });
    if (!remoteScheduleReadQueue.markScheduleRunsRead(deviceId, SCHEDULE_READ_DEVICE_KEY, runIds, options)) return;
    recomputeScheduleIndex();
    subs.forEach((fn) => fn());
  },
  confirmScheduleRunRead(deviceId: string, runId: string): void {
    remoteScheduleReadQueue.confirmScheduleRunRead(deviceId, runId);
  },
  revertScheduleRunRead(deviceId: string, runId: string): void {
    const beforeVersion = remoteScheduleReadQueue.getVersion();
    remoteScheduleReadQueue.revertScheduleRunRead(deviceId, runId);
    if (remoteScheduleReadQueue.getVersion() === beforeVersion) return;
    recomputeScheduleIndex();
    subs.forEach((fn) => fn());
  },
  getPendingScheduleRunReads(deviceId: string): string[] {
    return remoteScheduleReadQueue
      .getPendingScheduleReads(deviceId)
      .flatMap((entry) => entry.runIds);
  },
  resetScheduleRunReadQueueForTests(): void {
    remoteScheduleReadQueue.reset();
    recomputeScheduleIndex();
    subs.forEach((fn) => fn());
  },
  setDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly Session[],
    status: RemoteSessionStatus = 'active',
    complete = true,
    protectedIds?: ReadonlySet<string>,
  ): void {
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const connectionStatus: DeviceLinkConnectionStatus = 'connected';
    const existing = shards.get(deviceId);
    const knownUserSendAt = new Map<string, string>();
    const protectedRows = new Map<string, Session>();
    for (const session of existing?.sessions ?? []) {
      if (session.userSendAt != null) knownUserSendAt.set(session.id, session.userSendAt);
      if (protectedIds?.has(session.id)) protectedRows.set(session.id, session);
    }
    const stamped: Session[] = [];
    for (const session of rawSessions) {
      if (session.source === 'bot' && actions.hasLocalCompanionSessionOrigin(session.id)) continue;
      const current = protectedRows.get(session.id);
      if (protectedIds?.has(session.id) && current?.status !== status) continue;
      const snooze = current && { snoozedUntil: current.snoozedUntil, snoozedAt: current.snoozedAt };
      const userSendAt = current
        ? latestUserSendAt(current.userSendAt, session.userSendAt)
        : session.userSendAt ?? knownUserSendAt.get(session.id) ?? session.userSendAt;
      stamped.push(stamp({ ...session, ...snooze, status, userSendAt }, deviceId, deviceName, connectionStatus));
    }
    const loadingStateCleared =
      status === 'active'
        ? setBootstrapState(deviceId, 'idle')
        : setSessionStatusLoading(deviceId, 'archived', false);
    const failedStateCleared =
      status === 'active' ? false : setSessionStatusFailed(deviceId, 'archived', false);
    const statusWasLoaded = existing?.loadedStatuses.has(status) ?? false;
    const completenessChanged = (existing?.completeStatuses.has(status) ?? false) !== complete;
    const completeStatuses = existing?.completeStatuses ?? new Set<RemoteSessionStatus>();
    if (complete) completeStatuses.add(status);
    else completeStatuses.delete(status);
    const pendingStatusSettled = settlePendingStatuses(deviceId, status, stamped);
    const incomingIds = new Set(stamped.map((session) => session.id));
    const preserved =
      existing?.sessions
        .filter(
          (session) =>
            !incomingIds.has(session.id) &&
            (session.status !== status || session.source === 'bot' || session.source === 'side-chat' ||
              protectedIds?.has(session.id)),
        )
        .map((session) =>
          session.deviceLinkDeviceName === deviceName &&
          session.deviceLinkConnectionStatus === connectionStatus
            ? session
            : stamp(session, deviceId, deviceName, connectionStatus),
        ) ?? [];
    const nextSessions =
      status === 'active' ? [...stamped, ...preserved] : [...preserved, ...stamped];
    if (
      existing &&
      existing.connectionStatus === connectionStatus &&
      existing.deviceName === deviceName &&
      existing.sessions.length === nextSessions.length &&
      existing.sessions.every((session, index) => session.id === nextSessions[index].id) &&
      existing.sessions.every((session, index) =>
        areSessionsStructurallyEqual(session, nextSessions[index]),
      )
    ) {
      if (!statusWasLoaded) {
        existing.loadedStatuses.add(status);
        recomputeArchivedLoadedDeviceIds();
      }
      if (pendingStatusSettled) {
        recompute();
      } else if (completenessChanged || explicitRemovalCleared || loadingStateCleared || failedStateCleared || !statusWasLoaded) {
        subs.forEach((fn) => fn());
      }
      return;
    }
    if (existing) {
      const kept = new Set(nextSessions.map((session) => session.id));
      for (const session of existing.sessions) {
        if (!kept.has(session.id) && !creationPreviews.has(session.id)) dropSessionOverlays(session.id);
      }
    }
    const loadedStatuses = new Set(existing?.loadedStatuses ?? []);
    loadedStatuses.add(status);
    shards.set(deviceId, {
      deviceId,
      deviceName,
      connectionStatus,
      sessions: nextSessions,
      scheduleIndex: existing?.scheduleIndex,
      filteredScheduleIndex: existing?.filteredScheduleIndex,
      scheduleBindings: existing?.scheduleBindings,
      loadedStatuses,
      completeStatuses,
    });
    recompute();
  },

  hydrateFromCache(
    devices: ReadonlyArray<{ deviceId: string; deviceName: string; sessions: readonly Session[] }>,
  ): void {
    let changed = false;
    for (const device of devices) {
      const deviceId = device.deviceId?.trim();
      if (!deviceId || shards.has(deviceId)) continue;
      if (device.sessions.length === 0) continue;
      const deviceName = device.deviceName?.trim() || deviceId;
      const cachedSessions: Session[] = device.sessions
        .filter((session) => {
          if (session.source !== 'bot') return true;
          const pinned = pinnedOrigins.get(session.id);
          return !pinned || !pinned.companion || pinned.deviceId === deviceId;
        })
        .map((session) => ({
          ...session,
          status: session.status === 'archived' ? 'archived' : 'active',
        }));
      if (cachedSessions.length === 0) continue;
      explicitlyRemovedDevices.delete(deviceId);
      shards.set(deviceId, {
        deviceId,
        deviceName,
        connectionStatus: 'connecting',
        sessions: cachedSessions.map((s) => stamp(s, deviceId, deviceName, 'connecting')),
        loadedStatuses: new Set(),
        completeStatuses: new Set(),
      });
      changed = true;
    }
    if (changed) recompute();
  },

  markBootstrapLoading(deviceId: string): void {
    if (!setBootstrapState(deviceId, 'loading')) return;
    subs.forEach((fn) => fn());
  },

  markBootstrapFailed(deviceId: string): void {
    if (!setBootstrapState(deviceId, 'failed')) return;
    subs.forEach((fn) => fn());
  },

  clearBootstrapLoading(deviceId: string): void {
    if (!setSessionStatusLoading(deviceId, 'active', false)) return;
    subs.forEach((fn) => fn());
  },

  clearBootstrapFailure(deviceId: string): void {
    if (!setSessionStatusFailed(deviceId, 'active', false)) return;
    subs.forEach((fn) => fn());
  },

  mergeDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly Session[],
    status: RemoteSessionStatus = 'active',
    protectedIds?: ReadonlySet<string>,
  ): void {
    const existing = shards.get(deviceId);
    if (!existing) {
      actions.setDeviceSessions(deviceId, deviceName, rawSessions, status, false, protectedIds);
      return;
    }
    const complete = existing.completeStatuses.has(status);
    const incomingIds = new Set(rawSessions.map((session) => session.id));
    actions.setDeviceSessions(
      deviceId,
      deviceName,
      [
        ...rawSessions,
        ...existing.sessions.filter(
          (session) =>
            session.source !== 'bot' && session.status === status && !incomingIds.has(session.id),
        ),
      ],
      status,
      complete,
      protectedIds,
    );
  },

  applyTagCatalog(deviceId: string, tags: unknown): void {
    const shard = shards.get(deviceId);
    for (const status of ['active', 'archived'] as const) {
      actions.nextSnapshotEpoch(deviceId, status);
      if (
        shard?.loadedStatuses.has(status) ||
        actions.isSessionStatusLoading(deviceId, status) ||
        (!shard && status === 'active')
      ) {
        requestRemoteReseed(deviceId, status);
      }
    }
    if (!shard) return;
    const catalog = normalizeTaskTags(tags, 256);
    shard.sessions = shard.sessions.map((session) => ({
      ...session,
      tags: reconcileTaskTags(session.tags, catalog),
    }));
    recompute();
  },
  applyPatch(
    deviceId: string,
    sessionId: string,
    rawPatch: Record<string, unknown>,
    source: 'host' | 'snapshot' | 'snooze-receipt' = 'host',
  ): void {
    if (source !== 'snooze-receipt' && (
      rawPatch.status !== undefined || rawPatch.snoozedUntil !== undefined || rawPatch.snoozedAt !== undefined
    )) {
      const current = shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
      const changesStatus = rawPatch.status === 'deleted' ||
        (current && rawPatch.status !== undefined && rawPatch.status !== current.status);
      const writesSnooze = (rawPatch.snoozedUntil !== undefined && (source === 'host' || rawPatch.snoozedUntil !== current?.snoozedUntil)) ||
        (rawPatch.snoozedAt !== undefined && (source === 'host' || rawPatch.snoozedAt !== (current?.snoozedAt ?? null)));
      if (changesStatus || writesSnooze) {
        let supersededReceipt = false;
        for (const receipt of pendingSnoozeReceipts) {
          if (receipt.deviceId !== deviceId || receipt.sessionId !== sessionId || receipt.snoozeSuperseded) continue;
          receipt.snoozeSuperseded = true;
          supersededReceipt = true;
        }
        if (supersededReceipt) protectInFlightSessionLists(deviceId, sessionId);
      }
    }
    const patch = (() => {
      if (!Object.prototype.hasOwnProperty.call(rawPatch, 'updatedAt')) return rawPatch;
      if (typeof rawPatch.updatedAt === 'string') return rawPatch;
      const next = { ...rawPatch };
      if (typeof rawPatch.updatedAt === 'number' && Number.isFinite(rawPatch.updatedAt)) {
        next.updatedAt = new Date(rawPatch.updatedAt).toISOString();
      } else {
        delete next.updatedAt;
      }
      return next;
    })();
    const changesDetail = Object.keys(patch).some((key) =>
      !activityFieldNames.has(key),
    );
    const detailKey = `${deviceId}\u0000${sessionId}`;
    if (changesDetail && detailPatchEpoch.has(detailKey)) {
      detailPatchEpoch.set(detailKey, detailPatchEpoch.get(detailKey)! + 1);
    }
    const deleted = patch.status === 'deleted';
    if (deleted) clearCachedMessages(deviceId, sessionId);
    if (deleted) {
      if (creationPreviews.get(sessionId)?.row.deviceLinkDeviceId === deviceId) {
        dropSessionOverlays(sessionId);
        actions.clearCreationPreview(sessionId);
      }
      emitRemoved(sessionId);
    }
    emitPatched(deviceId, sessionId, patch as Partial<Session>);
    if (deleted && pendingStatuses.get(sessionId)?.token.deviceId === deviceId) {
      pendingStatuses.delete(sessionId);
    }
    const shard = shards.get(deviceId);
    if (!shard) return;
    const idx = shard.sessions.findIndex((s) => s.id === sessionId);
    if (idx === -1) {
      if (patch.status === 'active' || patch.sideChatPromoted === true) requestRemoteReseed(deviceId, 'active');
      if (patch.status === 'archived' && shard.loadedStatuses.has('archived')) {
        requestRemoteReseed(deviceId, 'archived');
      }
      return;
    }
    const status = patch.status;
    if (status === 'deleted') {
      dropSessionOverlays(sessionId);
      shard.sessions = shard.sessions.filter((s) => s.id !== sessionId);
      recompute();
      return;
    }
    if (status === 'archived') {
      dropSessionOverlays(sessionId);
    }
    const wasPinned = shard.sessions[idx]?.pinnedAt != null;
    const unpinned =
      Object.prototype.hasOwnProperty.call(patch, 'pinnedAt') && patch.pinnedAt == null;
    shard.sessions = shard.sessions.map((session) => {
      if (session.id !== sessionId) return session;
      const next = stamp({ ...session, ...(patch as Partial<Session>) },
        shard.deviceId, shard.deviceName, shard.connectionStatus);
      if (!changesDetail) {
        preserveSessionContent(session, next);
        const changes = { ...sessionActivityChanges.get(session) };
        for (const field of activityFields) {
          if (Object.prototype.hasOwnProperty.call(patch, field)) changes[field] = {};
        }
        sessionActivityChanges.set(next, changes);
      }
      return next;
    });
    recompute();
    if (wasPinned && unpinned) requestRemoteReseed(deviceId, 'active');
  },

  renameDevice(deviceId: string, name: string): void {
    const shard = shards.get(deviceId);
    if (shard && shard.deviceName !== name) {
      shard.deviceName = name;
      shard.sessions = shard.sessions.map((session) =>
        stamp(session, deviceId, name, shard.connectionStatus),
      );
      recompute();
    }
    renameSubs.forEach((fn) => fn(deviceId, name));
  },

  markDeviceDisconnected(deviceId: string): void {
    markDeviceUnreachable(deviceId, 'disconnected');
  },

  markDeviceConnecting(deviceId: string): void {
    markDeviceUnreachable(deviceId, 'connecting');
  },

  markAllDisconnected(matchesDevice?: (deviceId: string) => boolean): void {
    markAllUnreachable('disconnected', matchesDevice);
  },

  markAllConnecting(matchesDevice?: (deviceId: string) => boolean): void {
    markAllUnreachable('connecting', matchesDevice);
  },

  removeDevice(deviceId: string): void {
    removeDeviceInternal(deviceId, true);
  },

  clear(matchesDevice?: (deviceId: string) => boolean): void {
    const initialDiscoveryChanged = !initialDiscoverySettled;
    initialDiscoveryGeneration += 1;
    initialDiscoverySettled = true;
    if (matchesDevice) {
      for (const sessionId of new Set([
        ...pendingTitlePreview.keys(), ...landedSystemTitles.keys(),
        ...synthesizedPreviewSessions, ...pendingFirstSendAt.keys(),
      ])) {
        const deviceId = sessionDeviceIndex.get(sessionId);
        if (deviceId && matchesDevice(deviceId)) dropSessionOverlays(sessionId);
      }
      for (const deviceId of knownDeviceIds()) {
        if (matchesDevice(deviceId)) removeDeviceInternal(deviceId, false);
      }
      if (initialDiscoveryChanged) subs.forEach((fn) => fn());
      return;
    }
    pendingScheduleIndexTimings.clear();
    if (recentWorkdirsByDevice.size > 0) recentWorkdirsByDevice = new Map();
    const initialRecentWorkdirsLoadingCleared = initialRecentWorkdirsLoads.size > 0;
    if (initialRecentWorkdirsLoadingCleared) initialRecentWorkdirsLoads = new Map();
    remoteScheduleReadQueue.reset();
    const explicitRemovalCleared = explicitlyRemovedDevices.size > 0;
    explicitlyRemovedDevices.clear();
    for (const [k, v] of snapshotEpoch) snapshotEpoch.set(k, v + 1);
    for (const [k, v] of scheduleSnapshotEpoch) scheduleSnapshotEpoch.set(k, v + 1);
    for (const [k, v] of detailDeviceEpoch) detailDeviceEpoch.set(k, v + 1);
    const previewsChanged = creationPreviews.size > 0;
    creationPreviews.clear();
    pendingTitlePreview.clear();
    landedSystemTitles.clear();
    synthesizedPreviewSessions.clear();
    pendingFirstSendAt.clear();
    pendingStatuses.clear();
    const bootstrapStateChanged =
      bootstrapLoadingDeviceIds.size > 0 ||
      archivedLoadingDeviceIds.size > 0 ||
      bootstrapFailedDeviceIds.size > 0 ||
      archivedFailedDeviceIds.size > 0;
    if (bootstrapLoadingDeviceIds.size > 0) bootstrapLoadingDeviceIds = new Set();
    if (archivedLoadingDeviceIds.size > 0) archivedLoadingDeviceIds = new Set();
    if (bootstrapFailedDeviceIds.size > 0) bootstrapFailedDeviceIds = new Set();
    if (archivedFailedDeviceIds.size > 0) archivedFailedDeviceIds = new Set();
    if (shards.size === 0) {
      if (previewsChanged) recompute();
      else if (explicitRemovalCleared || bootstrapStateChanged || initialDiscoveryChanged || initialRecentWorkdirsLoadingCleared) subs.forEach(fn => fn());
      return;
    }
    shards.clear();
    recompute();
  },

  getMergedRemoteSessions(): Session[] {
    return mergedSnapshot;
  },

  getVisibleMergedRemoteSessions(): Session[] {
    return visibleMergedSnapshot;
  },

  getDeviceLatestActivityAt(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const session of visibleMergedSnapshot) {
      const deviceId = session.deviceLinkDeviceId;
      if (!deviceId || session.status === 'deleted') continue;
      const ts = Date.parse(getSessionListActivityAt(session));
      if (Number.isFinite(ts) && ts > (out[deviceId] ?? 0)) {
        out[deviceId] = ts;
      }
    }
    return out;
  },

  setPendingTitlePreview(sessionId: string, title: string, isUserText = true): void {
    const next = title.trim();
    if (!sessionId || !next) return;
    const previous = pendingTitlePreview.get(sessionId);
    if (previous === next) {
      if (!isUserText) synthesizedPreviewSessions.add(sessionId);
      return;
    }
    const known = sessionDeviceIndex.get(sessionId);
    if (known) {
      const row = shards.get(known)?.sessions.find((s) => s.id === sessionId);
      if (row && !isSystemOwnedTitle(row)) return;
    }
    if (previous && synthesizedPreviewSessions.has(sessionId)) {
      landedSystemTitles.set(sessionId, previous);
    }
    if (isUserText) synthesizedPreviewSessions.delete(sessionId);
    else synthesizedPreviewSessions.add(sessionId);
    pendingTitlePreview.set(sessionId, next);
    recompute();
  },

  clearPendingTitlePreview(sessionId: string): void {
    if (!sessionId || !pendingTitlePreview.has(sessionId)) return;
    dropTitleOverlay(sessionId);
    recompute();
  },

  setPendingFirstSend(sessionId: string, sentAtIso: string): void {
    if (!sessionId || !sentAtIso || pendingFirstSendAt.get(sessionId) === sentAtIso) return;
    pendingFirstSendAt.set(sessionId, sentAtIso);
    recompute();
  },

  clearPendingFirstSend(sessionId: string): void {
    if (!sessionId || !pendingFirstSendAt.has(sessionId)) return;
    pendingFirstSendAt.delete(sessionId);
    recompute();
  },

  beginPendingStatus(
    deviceId: string,
    sessionId: string,
    status: RemoteSessionStatus,
  ): RemotePendingStatusToken {
    const token: RemotePendingStatusToken = { deviceId, sessionId, status };
    pendingStatuses.set(sessionId, {
      token,
      archivedAt: status === 'archived' ? new Date().toISOString() : null,
      fence: null,
      toleratedMismatch: false,
    });
    recompute();
    return token;
  },

  completePendingStatus(
    token: RemotePendingStatusToken,
    persisted?: Partial<Session> | null,
  ): boolean {
    const entry = pendingStatuses.get(token.sessionId);
    if (entry?.token !== token) return false;
    entry.fence = {
      active: snapshotEpoch.get(snapshotEpochKey(token.deviceId, 'active')) ?? 0,
      archived: snapshotEpoch.get(snapshotEpochKey(token.deviceId, 'archived')) ?? 0,
    };
    const patch: Record<string, unknown> = { status: token.status };
    if (persisted && Object.prototype.hasOwnProperty.call(persisted, 'pinnedAt')) {
      patch.pinnedAt = persisted.pinnedAt ?? null;
    } else if (token.status === 'archived') {
      patch.pinnedAt = null;
    }
    if (persisted && Object.prototype.hasOwnProperty.call(persisted, 'archivedAt')) {
      entry.archivedAt = persisted.archivedAt ?? null;
      patch.archivedAt = entry.archivedAt;
    } else {
      entry.archivedAt = null;
      patch.archivedAt = null;
    }
    if (typeof persisted?.updatedAt === 'string') patch.updatedAt = persisted.updatedAt;
    actions.applyPatch(token.deviceId, token.sessionId, patch);
    return true;
  },

  isPendingStatusCurrent(token: RemotePendingStatusToken): boolean {
    return pendingStatuses.get(token.sessionId)?.token === token;
  },

  rollbackPendingStatus(token: RemotePendingStatusToken): boolean {
    if (pendingStatuses.get(token.sessionId)?.token !== token) return false;
    pendingStatuses.delete(token.sessionId);
    recompute();
    return true;
  },

  __resetPendingTitlePreviewForTest(): void {
    pendingTitlePreview.clear();
    landedSystemTitles.clear();
    synthesizedPreviewSessions.clear();
    pendingFirstSendAt.clear();
    pendingStatuses.clear();
  },

  __resetPinnedOriginsForTest(): void {
    pinnedOrigins.clear();
    recompute();
  },

  addSessionDetail(deviceId: string, row: Session): void {
    if (row.source === 'bot' && actions.hasLocalCompanionSessionOrigin(row.id)) return;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const shard = shards.get(deviceId) ?? {
      deviceId, deviceName: '', connectionStatus: 'connected', sessions: [],
      loadedStatuses: new Set<RemoteSessionStatus>(), completeStatuses: new Set<RemoteSessionStatus>(),
    };
    if (shard.sessions.some(session => session.id === row.id)) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    shards.set(deviceId, {
      ...shard,
      sessions: [...shard.sessions, stamp(row, deviceId, shard.deviceName, shard.connectionStatus)],
    });
    recompute();
  },

  getDeviceSessions(deviceId: string, status?: RemoteSessionStatus): readonly Session[] {
    const sessions = shards.get(deviceId)?.sessions ?? EMPTY;
    return status ? sessions.filter((session) => session.status === status) : sessions;
  },

  getDeviceLifecycleEpoch(deviceId: string): number {
    const epoch = detailDeviceEpoch.get(deviceId) ?? 0;
    detailDeviceEpoch.set(deviceId, epoch);
    return epoch;
  },

  beginSnoozeSnapshot(deviceId: string) {
    const snapshot = { deviceId, protectedIds: new Set<string>() };
    pendingSessionLists.add(snapshot);
    return {
      protectedIds: snapshot.protectedIds,
      release: () => { pendingSessionLists.delete(snapshot); },
    };
  },

  captureSnoozeReceipt(deviceId: string, sessionId: string) {
    const currentRow = () => shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
    const status = currentRow()?.status;
    const owner = getDataOwnerGeneration();
    const epoch = actions.getDeviceLifecycleEpoch(deviceId);
    const receipt = { deviceId, sessionId, snoozeSuperseded: false };
    if (status !== undefined) pendingSnoozeReceipts.add(receipt);
    return {
      apply: ({ userSendAt, ...fields }: SnoozeReceiptFields) => {
        if (!pendingSnoozeReceipts.has(receipt) || !isDataOwnerGenerationCurrent(owner) ||
          actions.getDeviceLifecycleEpoch(deviceId) !== epoch) return;
        const current = currentRow();
        if (!current || current.status !== status) return;
        const latestSend = latestUserSendAt(current.userSendAt, userSendAt ?? null);
        const advancedSend = latestSend != null && latestSend !== current.userSendAt;
        const sendPatch = advancedSend ? { userSendAt: latestSend } : {};
        if (receipt.snoozeSuperseded) {
          if (!advancedSend || (fields.status !== undefined && fields.status !== current.status) ||
            fields.snoozedUntil !== current.snoozedUntil || fields.snoozedAt !== (current.snoozedAt ?? null)) return;
        } else {
          for (const pending of pendingSnoozeReceipts) {
            if (pending === receipt) break;
            if (pending.deviceId === deviceId && pending.sessionId === sessionId) pending.snoozeSuperseded = true;
          }
        }
        pendingSnoozeReceipts.delete(receipt);
        protectInFlightSessionLists(deviceId, sessionId);
        actions.applyPatch(deviceId, sessionId, receipt.snoozeSuperseded ? sendPatch : { ...fields, ...sendPatch }, 'snooze-receipt');
      },
      release: () => { pendingSnoozeReceipts.delete(receipt); },
    };
  },

  captureSessionRead(deviceId: string, sessionId: string): (() => boolean) & { mergeActivity: (detail: Session) => Session } {
    const beforeRow = shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
    const before = sessionContentOrigin(beforeRow);
    const beforeActivity = beforeRow ? sessionActivityChanges.get(beforeRow) : undefined;
    const deviceEpoch = detailDeviceEpoch.get(deviceId) ?? 0;
    detailDeviceEpoch.set(deviceId, deviceEpoch);
    const detailKey = `${deviceId}\u0000${sessionId}`;
    const patchEpoch = detailPatchEpoch.get(detailKey) ?? 0;
    detailPatchEpoch.set(detailKey, patchEpoch);
    const isCurrent = () =>
      sessionContentOrigin(
        shards.get(deviceId)?.sessions.find((session) => session.id === sessionId),
      ) === before &&
      detailDeviceEpoch.get(deviceId) === deviceEpoch &&
      detailPatchEpoch.get(detailKey) === patchEpoch;
    return Object.assign(isCurrent, {
      mergeActivity(detail: Session): Session {
        const current = shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
        if (!current || !isCurrent()) return detail;
        const changes = sessionActivityChanges.get(current);
        const overrides: Partial<Session> = {};
        for (const field of activityFields) {
          if (changes?.[field] && changes[field] !== beforeActivity?.[field]) {
            Object.assign(overrides, { [field]: current[field] });
          }
        }
        return { ...detail, ...overrides };
      },
    });
  },

  hasLoadedSessionStatus(deviceId: string, status: RemoteSessionStatus): boolean {
    return shards.get(deviceId)?.loadedStatuses.has(status) ?? false;
  },

  hasCompleteSessionSnapshot(deviceId: string, status: RemoteSessionStatus): boolean {
    return shards.get(deviceId)?.completeStatuses.has(status) ?? false;
  },

  markSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): void {
    const loadingChanged = setSessionStatusLoading(deviceId, status, true);
    const failureCleared = setSessionStatusFailed(deviceId, status, false);
    if (!loadingChanged && !failureCleared) return;
    subs.forEach((fn) => fn());
  },

  isSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): boolean {
    return (status === 'active' ? bootstrapLoadingDeviceIds : archivedLoadingDeviceIds).has(
      deviceId,
    );
  },

  clearSessionStatusLoading(deviceId: string, status: RemoteSessionStatus): void {
    if (!setSessionStatusLoading(deviceId, status, false)) return;
    subs.forEach((fn) => fn());
  },

  markSessionStatusFailed(deviceId: string, status: RemoteSessionStatus): void {
    const loadingCleared = setSessionStatusLoading(deviceId, status, false);
    const failureChanged = setSessionStatusFailed(deviceId, status, true);
    if (!loadingCleared && !failureChanged) return;
    subs.forEach((fn) => fn());
  },

  getSessionTitle(sessionId: string): string | null {
    return sessionTitleIndex.get(sessionId)?.trim() || null;
  },

  getSessionDeviceId(sessionId: string): string | undefined {
    return sessionDeviceIndex.get(sessionId);
  },

  pinSessionOrigin(deviceId: string, sessionId: string): void {
    if (actions.hasLocalCompanionSessionOrigin(sessionId)) return;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const existing = pinnedOrigins.get(sessionId);
    if (existing?.deviceId === deviceId) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinnedOrigins.set(sessionId, { deviceId, companion: false });
    recompute();
  },

  markCompanionSessionOrigin(deviceId: string, sessionId: string): void {
    if (!deviceId || !sessionId || actions.hasLocalCompanionSessionOrigin(sessionId)) return;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const existing = pinnedOrigins.get(sessionId);
    if (existing?.deviceId === deviceId && existing.companion) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinnedOrigins.set(sessionId, { deviceId, companion: true });
    recompute();
  },

  hasLocalCompanionSessionOrigin(sessionId: string): boolean {
    return pinnedOrigins.get(sessionId)?.deviceId === null;
  },

  canRebindCompanionSessionOrigin(sessionId: string, targetDeviceId: string | null): boolean {
    if (!sessionId || targetDeviceId === '') return false;
    for (const [shardId, shard] of shards) {
      if (shardId === targetDeviceId) continue;
      const conflict = shard.sessions.find((session) => session.id === sessionId);
      if (conflict && conflict.source !== 'bot') return false;
    }
    const preview = creationPreviews.get(sessionId);
    if (preview && preview.row.deviceLinkDeviceId !== targetDeviceId && preview.row.source !== 'bot') {
      return false;
    }
    const pinned = pinnedOrigins.get(sessionId);
    if (pinned?.deviceId && pinned.deviceId !== targetDeviceId && !pinned.companion) {
      const pinnedRow = shards.get(pinned.deviceId)?.sessions.find((session) => session.id === sessionId);
      if (pinnedRow?.source !== 'bot') return false;
    }
    return true;
  },

  claimLocalCompanionSessionOrigin(sessionId: string): void {
    if (actions.hasLocalCompanionSessionOrigin(sessionId)
      || !actions.canRebindCompanionSessionOrigin(sessionId, null)) return;
    for (const shard of shards.values()) {
      shard.sessions = shard.sessions.filter((row) => row.id !== sessionId);
    }
    pendingStatuses.delete(sessionId);
    dropSessionOverlays(sessionId);
    pinnedOrigins.set(sessionId, { deviceId: null, companion: true });
    clearStickySessionOrigin(sessionId);
    recompute();
  },

  rebindCompanionSessionOrigin(
    targetDeviceId: string,
    targetDeviceName: string,
    session: Session,
    options?: { merge?: boolean },
  ): boolean {
    if (!targetDeviceId || session.source !== 'bot') return false;
    if (!actions.canRebindCompanionSessionOrigin(session.id, targetDeviceId)) return false;
    let evicted = false;
    for (const [shardId, shard] of shards) {
      if (shardId === targetDeviceId) continue;
      const filtered = shard.sessions.filter((row) => row.id !== session.id);
      if (filtered.length !== shard.sessions.length) {
        shard.sessions = filtered;
        evicted = true;
      }
    }
    const previousOrigin = sessionDeviceIndex.get(session.id) ?? pinnedOrigins.get(session.id)?.deviceId;
    if (pendingStatuses.get(session.id)?.token.deviceId !== targetDeviceId) {
      pendingStatuses.delete(session.id);
    }
    if (evicted || (previousOrigin && previousOrigin !== targetDeviceId)) dropSessionOverlays(session.id);
    explicitlyRemovedDevices.delete(targetDeviceId);
    pinnedOrigins.set(session.id, { deviceId: targetDeviceId, companion: true });
    if (options?.merge !== false) {
      const before = mergedSnapshot;
      actions.mergeDeviceSessions(
        targetDeviceId,
        targetDeviceName,
        [session],
        session.status === 'archived' ? 'archived' : 'active',
      );
      if (mergedSnapshot === before) recompute();
    } else {
      recompute();
    }
    return true;
  },

  getDeviceName(deviceId: string): string | undefined {
    return shards.get(deviceId)?.deviceName;
  },

  hasDevice(deviceId: string): boolean {
    return shards.has(deviceId);
  },

  wasDeviceExplicitlyRemoved(deviceId: string): boolean {
    return explicitlyRemovedDevices.has(deviceId);
  },

  getDeviceIds(): string[] {
    return [...shards.values()]
      .filter((shard) => shard.connectionStatus === 'connected')
      .map((shard) => shard.deviceId);
  },

  getAllDeviceIds(): string[] {
    return [...shards.keys()];
  },

  getDeviceList(): RemoteDeviceSummary[] {
    return deviceListSnapshot;
  },

  beginInitialRecentWorkdirsLoad(deviceId: string): () => void {
    if (recentWorkdirsByDevice.has(deviceId) || explicitlyRemovedDevices.has(deviceId)) return () => {};
    const token = Symbol();
    initialRecentWorkdirsLoads = new Map(initialRecentWorkdirsLoads).set(deviceId, token);
    subs.forEach(fn => fn());
    return () => {
      if (clearInitialRecentWorkdirsLoad(deviceId, token)) subs.forEach(fn => fn());
    };
  },

  getInitialRecentWorkdirsLoading(): ReadonlyMap<string, symbol> {
    return initialRecentWorkdirsLoads;
  },

  getRecentWorkdirs(): ReadonlyMap<string, readonly RecentWorkdirRow[]> {
    return recentWorkdirsByDevice;
  },

  setRecentWorkdirs(deviceId: string, rows: readonly RecentWorkdirRow[]): void {
    if (!shards.has(deviceId) || explicitlyRemovedDevices.has(deviceId)) return;
    if (!recentWorkdirsOwnerSubscribed) {
      subscribeDataOwnerGeneration(() => {
        if (recentWorkdirsByDevice.size === 0) return;
        recentWorkdirsByDevice = new Map();
        subs.forEach(fn => fn());
      });
      recentWorkdirsOwnerSubscribed = true;
    }
    const previous = recentWorkdirsByDevice.get(deviceId);
    if (JSON.stringify(previous) === JSON.stringify(rows)) return;
    recentWorkdirsByDevice = new Map(recentWorkdirsByDevice).set(deviceId, rows);
    subs.forEach(fn => fn());
  },

  getBootstrapLoadingDeviceIds(): ReadonlySet<string> {
    return bootstrapLoadingDeviceIds;
  },

  getBootstrapFailedDeviceIds(): ReadonlySet<string> {
    return bootstrapFailedDeviceIds;
  },

  getArchivedLoadingDeviceIds(): ReadonlySet<string> {
    return archivedLoadingDeviceIds;
  },

  getArchivedFailedDeviceIds(): ReadonlySet<string> {
    return archivedFailedDeviceIds;
  },

  getArchivedLoadedDeviceIds(): ReadonlySet<string> {
    return archivedLoadedDeviceIds;
  },

  nextSnapshotEpoch(deviceId: string, status: RemoteSessionStatus = 'active'): number {
    const key = snapshotEpochKey(deviceId, status);
    const n = (snapshotEpoch.get(key) ?? 0) + 1;
    snapshotEpoch.set(key, n);
    return n;
  },

  isLatestSnapshotEpoch(
    deviceId: string,
    epoch: number,
    status: RemoteSessionStatus = 'active',
  ): boolean {
    return snapshotEpoch.get(snapshotEpochKey(deviceId, status)) === epoch;
  },

  nextScheduleSnapshotEpoch(deviceId: string): number {
    const n = (scheduleSnapshotEpoch.get(deviceId) ?? 0) + 1;
    scheduleSnapshotEpoch.set(deviceId, n);
    return n;
  },

  isLatestScheduleSnapshotEpoch(deviceId: string, epoch: number): boolean {
    return scheduleSnapshotEpoch.get(deviceId) === epoch;
  },
};

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

function subscribeRename(fn: (deviceId: string, name: string) => void): () => void {
  renameSubs.add(fn);
  return () => {
    renameSubs.delete(fn);
  };
}

export function subscribeRemoteSessionRemoval(fn: (sessionId: string) => void): () => void {
  removedSubs.add(fn);
  return () => {
    removedSubs.delete(fn);
  };
}

export function subscribeRemoteSessionPatches(fn: RemoteSessionPatchListener): () => void {
  patchSubs.add(fn);
  return () => {
    patchSubs.delete(fn);
  };
}

export function setRemoteReseedImpl(
  fn: ((deviceId: string, status: RemoteSessionStatus) => void) | null,
): void {
  reseedImpl = fn;
}

export function setRemoteSessionBootstrapRetryImpl(fn: ((deviceId: string) => void) | null): void {
  bootstrapRetryImpl = fn;
}

export function requestRemoteReseed(
  deviceId: string,
  status: RemoteSessionStatus = 'active',
): void {
  reseedImpl?.(deviceId, status);
}

export function requestRemoteSessionStatus(deviceId: string, status: RemoteSessionStatus): void {
  if (actions.hasLoadedSessionStatus(deviceId, status)) return;
  retryRemoteSessionStatus(deviceId, status);
}

export function retryRemoteSessionStatus(deviceId: string, status: RemoteSessionStatus): void {
  if (actions.isSessionStatusLoading(deviceId, status)) return;
  if (!reseedImpl) return;
  actions.markSessionStatusLoading(deviceId, status);
  reseedImpl(deviceId, status);
}

export function retryRemoteSessionBootstrap(deviceId: string): void {
  bootstrapRetryImpl?.(deviceId);
}

export function useRemoteSessionTitle(sessionId: string | undefined, deviceId?: string): string | null {
  return useSyncExternalStore(subscribe, () => {
    if (!sessionId) return null;
    if (deviceId && actions.getSessionDeviceId(sessionId) !== deviceId) return null;
    return actions.getSessionTitle(sessionId);
  });
}

export function useRemoteProjectSessions(): Session[] {
  return useSyncExternalStore(subscribe, actions.getVisibleMergedRemoteSessions);
}

export function useInitialRemoteRecentWorkdirsLoading(): ReadonlyMap<string, symbol> {
  return useSyncExternalStore(subscribe, actions.getInitialRecentWorkdirsLoading);
}

export function useRemoteRecentWorkdirs(): ReadonlyMap<string, readonly RecentWorkdirRow[]> {
  return useSyncExternalStore(subscribe, actions.getRecentWorkdirs);
}

export function useRemoteProjectSessionById(sessionId: string | undefined): Session | null {
  const getSnapshot = useCallback((): Session | null => {
    if (!sessionId) return null;
    const deviceId = actions.getSessionDeviceId(sessionId);
    return actions.getVisibleMergedRemoteSessions().find((s) => s.id === sessionId
      && (!deviceId || s.deviceLinkDeviceId === deviceId)) ?? null;
  }, [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRemoteSessionDeviceId(sessionId: string | undefined): string | undefined {
  const getSnapshot = useCallback(
    (): string | undefined => (sessionId ? actions.getSessionDeviceId(sessionId) : undefined),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useStickyRemoteSessionDeviceId(sessionId: string | undefined): string | undefined {
  const getSnapshot = useCallback(
    (): string | undefined => (sessionId ? getStickySessionDeviceId(sessionId) : undefined),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRemoteInitialDiscoverySettled(): boolean {
  return useSyncExternalStore(subscribe, actions.getInitialDiscoverySettled);
}

export function useRemoteDevices(): RemoteDeviceSummary[] {
  return useSyncExternalStore(subscribe, actions.getDeviceList);
}

export function useRemoteBootstrapFailedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getBootstrapFailedDeviceIds);
}

export function useRemoteArchivedLoadingDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedLoadingDeviceIds);
}

export function useRemoteArchivedFailedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedFailedDeviceIds);
}

export function useRemoteArchivedLoadedDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getArchivedLoadedDeviceIds);
}

export function useRemoteBootstrapLoadingDeviceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, actions.getBootstrapLoadingDeviceIds);
}

export const remoteProjectsStore = {
  ...actions,
  subscribe,
  subscribeRename,
  subscribeRemoved: subscribeRemoteSessionRemoval,
  subscribePatches: subscribeRemoteSessionPatches,
};

export function getSessionDeviceId(sessionId: string): string | undefined {
  return actions.getSessionDeviceId(sessionId);
}

export function isRemoteDeviceMarkedDisconnected(deviceId: string): boolean {
  return shards.get(deviceId)?.connectionStatus === 'disconnected';
}

export function useRemoteSessionScheduleInfo(
  sessionId: string,
  deviceId?: string | null,
): AutomationScheduleSessionInfo | undefined {
  return useSyncExternalStore(
    subscribe,
    () => actions.getSessionScheduleInfo(sessionId, deviceId),
    () => undefined,
  );
}

export function useRemoteScheduleIndex(): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  return useSyncExternalStore(
    subscribe,
    () => mergedScheduleIndex,
    () => mergedScheduleIndex,
  );
}

export function useRemoteUnreadScheduleRows(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => unreadScheduleRows, () => unreadScheduleRows);
}

const EMPTY_REMOTE_FAILED_SCHEDULE_ROWS: ReadonlySet<string> = new Set();
const subscribeNeverRemoteSchedules = () => () => {};

function getRemoteFailedScheduleRowsSnapshot(): ReadonlySet<string> {
  return failedScheduleRows;
}

function getEmptyRemoteFailedScheduleRows(): ReadonlySet<string> {
  return EMPTY_REMOTE_FAILED_SCHEDULE_ROWS;
}

export function useRemoteFailedScheduleRows(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeNeverRemoteSchedules,
    enabled ? getRemoteFailedScheduleRowsSnapshot : getEmptyRemoteFailedScheduleRows,
    enabled ? getRemoteFailedScheduleRowsSnapshot : getEmptyRemoteFailedScheduleRows,
  );
}

export function useRemoteSessionScheduleBindings(
  deviceId: string | null | undefined,
  sessionId: string,
): readonly ScheduleBinding[] {
  return useSyncExternalStore(
    subscribe,
    () => deviceId ? actions.getSessionScheduleBindings(deviceId, sessionId) : EMPTY_SCHEDULE_BINDINGS,
    () => EMPTY_SCHEDULE_BINDINGS,
  );
}
