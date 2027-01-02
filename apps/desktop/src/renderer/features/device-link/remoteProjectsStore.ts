import type { SchedulerInflightRunPolicy } from '@cindy/maker-scheduler';
import { isScheduleTimingOlderThanRun, type ScheduleEventRunPatch } from '@cindy/maker-shared/schedule-events';
import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectSessionWithOfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { createPendingRemoteReadQueue } from '@cindy/maker-shared/optimistic-read-state';
import {
  type DataOwnerGeneration,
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
import { removeRemoteSessionActivityEntry } from './remoteSessionActivityStore';
import {
  captureFailedCreationRemoval,
  completePendingRemoteCreation,
  retainFailedRemoteCreation,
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

interface ScheduleTimingPatch {
  scheduleId: string;
  nextFireAt: number;
  lastFiredAt?: number;
  lastFinishedAt?: number;
  preRunCheckSucceeded?: boolean;
}

const EMPTY_SCHEDULE_BINDINGS: readonly ScheduleBinding[] = Object.freeze([]);
export type CreationPreview = {
  row: Session;
  message: import('@/lib/makerChatStore').ChatMessage;
  kind?: 'task' | 'worktree';
  handedOff?: boolean;
  dispatching?: boolean;
  editAfterFailure?: () => void;
  failureMessage?: string;
};
const creationPreviews = new Map<string, CreationPreview>();
const shards = new Map<string, DeviceShard>();
let recentWorkdirsByDevice: ReadonlyMap<string, readonly RecentWorkdirRow[]> = new Map();
let initialRecentWorkdirsLoads: ReadonlyMap<string, symbol> = new Map();
const pendingScheduleIndexReads = new Map<string, {
  timings: Map<string, ScheduleTimingPatch>;
  runChanges: Map<string, string | null>;
}>();
const inflightRunsByDevice = new Map<string, Map<string, string>>();
let runningScheduleRows: ReadonlySet<string> = new Set();

const runningScheduleListeners = new Set<() => void>();

function subscribeRunningSchedules(listener: () => void) {
  runningScheduleListeners.add(listener);
  return () => { runningScheduleListeners.delete(listener); };
}

function syncRunningScheduleRows(): void {
  const rows = new Set<string>();
  for (const [deviceLinkDeviceId, runs] of inflightRunsByDevice) {
    for (const id of runs.values()) rows.add(sessionRowKey({ id, deviceLinkDeviceId }));
  }
  if (rows.size === runningScheduleRows.size && [...rows].every(key => runningScheduleRows.has(key))) return;
  runningScheduleRows = rows;
  runningScheduleListeners.forEach(fn => fn());
}

function setInflightRuns(deviceId: string, runs?: Map<string, string>): void {
  if (runs?.size) inflightRunsByDevice.set(deviceId, runs);
  else if (!inflightRunsByDevice.delete(deviceId)) return;
  syncRunningScheduleRows();
}

const remoteScheduleReadQueue = createPendingRemoteReadQueue({
  current: () => getDataOwnerGeneration(),
  isCurrent: owner => isDataOwnerGenerationCurrent(owner),
});
const SCHEDULE_READ_DEVICE_KEY = '__device__';
let scheduleBindingsRevision = 0;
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

function sameScheduleInfo(a: AutomationScheduleSessionInfo, b: AutomationScheduleSessionInfo): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameScheduleIndex(
  previous: DeviceShard['scheduleIndex'],
  next: ReadonlyMap<string, AutomationScheduleSessionInfo>,
): boolean {
  if (!previous) return next.size === 0;
  if (previous === next) return true;
  if (previous.size !== next.size) return false;
  const entries = previous.entries();
  for (const [id, info] of next) {
    const entry = entries.next().value;
    if (!entry || entry[0] !== id || !sameScheduleInfo(entry[1], info)) return false;
  }
  return true;
}

function recomputeScheduleIndex(changedDeviceId?: string): void {
  const next = new Map<string, AutomationScheduleSessionInfo>();
  const nextUnreadRows = new Set<string>();
  const nextFailedRows = new Set<string>();
  for (const shard of shards.values()) {
    if (!shard.scheduleIndex) continue;
    if (changedDeviceId === undefined || changedDeviceId === shard.deviceId || !shard.filteredScheduleIndex) {
      const optimisticReadRunIds = remoteScheduleReadQueue.getOptimisticallyReadRunIds(shard.deviceId);
      const nextFiltered = new Map<string, AutomationScheduleSessionInfo>();
      for (const [id, rawInfo] of shard.scheduleIndex) {
        const computed = filterScheduleSessionInfoWithOptimisticReads(rawInfo, optimisticReadRunIds);
        const prev = shard.filteredScheduleIndex?.get(id);
        nextFiltered.set(id, prev && sameScheduleInfo(prev, computed) ? prev : computed);
      }
      shard.filteredScheduleIndex = nextFiltered;
    }
    for (const [id, info] of shard.filteredScheduleIndex) {
      next.set(id, info);
      if (!info.hasUnreadRun && !info.hasUnreadFailedRun) continue;
      const row = sessionRowKey({ id, deviceLinkDeviceId: shard.deviceId });
      if (info.hasUnreadRun) nextUnreadRows.add(row);
      if (info.hasUnreadFailedRun) nextFailedRows.add(row);
    }
  }
  if (!sameScheduleIndex(mergedScheduleIndex, next)) mergedScheduleIndex = next;
  if (nextUnreadRows.size !== unreadScheduleRows.size || [...nextUnreadRows].some(key => !unreadScheduleRows.has(key)))
    unreadScheduleRows = nextUnreadRows;
  if (nextFailedRows.size !== failedScheduleRows.size || [...nextFailedRows].some(key => !failedScheduleRows.has(key)))
    failedScheduleRows = nextFailedRows;
}
let removeScheduleReadOwnerSubscription: (() => void) | undefined;
function applyScheduleTimings(
  index: ReadonlyMap<string, AutomationScheduleSessionInfo>,
  timings: ReadonlyMap<string, ScheduleTimingPatch>,
): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  if (timings.size === 0) return index;
  let next: Map<string, AutomationScheduleSessionInfo> | undefined;
  for (const [sessionId, info] of index) {
    const failedScheduleId = info.latestFailedRun?.scheduleId ?? info.scheduleId;
    const failedRunAt = info.latestFailedRun?.finishedAt ?? info.latestFailedRun?.firedAt;
    const failedTiming = timings.get(failedScheduleId);
    const failedTimingIsCurrent = !!failedTiming && !isScheduleTimingOlderThanRun(failedTiming, failedRunAt);
    const timingNextFireAt = failedScheduleId === info.scheduleId && !failedTimingIsCurrent
      ? undefined
      : timings.get(info.scheduleId)?.nextFireAt;
    const nextFireAt = timingNextFireAt ?? info.nextFireAt;
    const failedScheduleStatus = info.latestFailedRun?.scheduleStatus ?? info.scheduleStatus;
    const failedTimingNextFireAt = info.latestFailedRun && failedScheduleStatus === 'active' && failedTimingIsCurrent
      ? failedTiming.nextFireAt
      : undefined;
    const nextFailedRun =
      info.latestFailedRun
      && failedTimingNextFireAt !== undefined
      && info.latestFailedRun.nextFireAt !== failedTimingNextFireAt
        ? { ...info.latestFailedRun, nextFireAt: failedTimingNextFireAt }
        : info.latestFailedRun;
    if (nextFireAt === info.nextFireAt && nextFailedRun === info.latestFailedRun) continue;
    next ??= new Map(index);
    next.set(sessionId, {
      ...info,
      nextFireAt,
      ...(nextFailedRun !== info.latestFailedRun ? { latestFailedRun: nextFailedRun } : {}),
    });
  }
  return next ?? index;
}
const subs = new Set<() => void>();

function patchScheduleBindingTiming(shard: DeviceShard, patch: ScheduleTimingPatch): void {
  for (const [sessionId, bindings] of shard.scheduleBindings ?? []) {
    const index = bindings.findIndex((binding) => binding.id === patch.scheduleId);
    if (index < 0) continue;
    if (!(patch.nextFireAt > (bindings[index].nextFireAt ?? 0))) return;
    shard.scheduleBindings = new Map(shard.scheduleBindings).set(
      sessionId,
      bindings.with(index, { ...bindings[index], nextFireAt: patch.nextFireAt }),
    );
    scheduleBindingsRevision += 1;
    subs.forEach((fn) => fn());
    return;
  }
}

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
  pendingScheduleIndexReads.delete(deviceId);
  setInflightRuns(deviceId);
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
    ...shards.keys(), ...detailDeviceEpoch.keys(), ...inflightRunsByDevice.keys(),
    ...scheduleSnapshotEpoch.keys(),
    ...[...snapshotEpoch.keys()].map((key) => key.slice(0, key.indexOf('\u0000'))),
    ...bootstrapLoadingDeviceIds, ...bootstrapFailedDeviceIds, ...initialRecentWorkdirsLoads.keys(),
    ...archivedLoadingDeviceIds, ...archivedFailedDeviceIds,
    ...explicitlyRemovedDevices,
    ...sessionDeviceIndex.values(), ...[...pendingStatuses.values()].map((entry) => entry.token.deviceId),
  ]);
}

type RemoteReseed = (deviceId: string, status: RemoteSessionStatus) => void;
let reseedImpl: RemoteReseed | null = null;
let retryImpl: RemoteReseed | null = null;
type RemoteSessionBootstrapRetry = (deviceId: string, mode?: 'full' | 'resubscribe') => void;
let bootstrapRetryImpl: RemoteSessionBootstrapRetry | null = null;

let mergedSnapshot: Session[] = [];
let visibleMergedSnapshot: Session[] = [];
interface RemoteWorkerLink {
  readonly deviceId: string;
  readonly workerId: string;
  readonly leadId: string;
  readonly leadDeviceId: string;
}
let activeWorkerLinks: readonly RemoteWorkerLink[] = [];
const sessionDeviceIndex = new Map<string, string>();
const sessionTitleIndex = new Map<string, string>();
const sessionPositions = new Map<string, SessionPosition>();
type OutboxOrigins = Map<string, { deviceId: string; companionId?: string }>;
type PinnedOriginEntry =
  | { kind: 'session'; deviceId: string }
  | { kind: 'outbox'; deviceId: string; receipts: OutboxOrigins }
  | { kind: 'companion'; deviceId: string | null; companionId?: string; receipts?: OutboxOrigins };

const pinnedOrigins = new Map<string, PinnedOriginEntry>();
let removeOriginOwnerSubscription: (() => void) | undefined;

function pinScopedOrigin(sessionId: string, entry: Exclude<PinnedOriginEntry, { kind: 'session' }>): void {
  removeOriginOwnerSubscription ??= subscribeDataOwnerGeneration(() => {
    let changed = false;
    for (const [id, origin] of pinnedOrigins) {
      if (origin.kind === 'session') continue;
      pinnedOrigins.delete(id);
      clearStickySessionOrigin(id);
      changed = true;
    }
    if (changed) recompute();
  });
  pinnedOrigins.set(sessionId, entry);
}

const explicitlyRemovedDevices = new Set<string>();

const EMPTY: Session[] = [];

export interface RemoteDeviceSummary {
  deviceId: string;
  deviceName: string;
  sessionCount: number;
  connected: boolean;
}

let deviceListSnapshot: RemoteDeviceSummary[] = [];
let nextDeviceConnectionGeneration = 0;
let deviceConnectionGenerations = new Map<string, number>();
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

function updateDeviceList(next: RemoteDeviceSummary[]): void {
  if (sameDeviceList(deviceListSnapshot, next)) return;
  const previous = new Map(deviceListSnapshot.map(({ deviceId, connected }) => [deviceId, connected]));
  deviceConnectionGenerations = new Map(next.map(({ deviceId, connected }) => {
    const generation = previous.get(deviceId) === connected ? deviceConnectionGenerations.get(deviceId) : undefined;
    return [deviceId, generation ?? ++nextDeviceConnectionGeneration];
  }));
  deviceListSnapshot = next;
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

interface SessionPosition {
  shardIndex: number;
  mergedIndex: number;
  visibleIndex: number;
  duplicate: boolean;
  connectionRank: number;
  live: boolean;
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
  existing: SessionPosition,
  incoming: SessionPosition,
  rows: readonly Session[],
): boolean {
  if (incoming.connectionRank !== existing.connectionRank) {
    return incoming.connectionRank > existing.connectionRank;
  }
  if (incoming.live !== existing.live) return incoming.live;
  return sessionIndexActivityMs(rows[incoming.mergedIndex]) >= sessionIndexActivityMs(rows[existing.mergedIndex]);
}

function projectRemoteSession(session: Session, deviceId: string): Session {
  return projectSessionWithOfflineInboxIntent(
    withPendingStatus(withPendingFirstSend(withPendingTitle(session)), deviceId),
    getOfflineInboxIntent(deviceId, session.id),
  );
}

function sameVisibleSession(a: Session, b: Session): boolean {
  return a === b || (
    a.title === b.title && a.preview === b.preview && JSON.stringify(a) === JSON.stringify(b)
  );
}

function recompute(): void {
  const previousMerged = mergedSnapshot;
  const nextVisible: Session[] = [];
  const workers: RemoteWorkerLink[] = [];
  const overlays = pendingTitlePreview.size + pendingFirstSendAt.size;
  sessionPositions.clear();
  sessionDeviceIndex.clear();
  sessionTitleIndex.clear();
  for (const [sessionId, entry] of pinnedOrigins) {
    if (entry.deviceId !== null) sessionDeviceIndex.set(sessionId, entry.deviceId);
  }
  if (shards.size === 0) {
    mergedSnapshot = EMPTY;
  } else {
    const flat: Session[] = [];
    for (const shard of shards.values()) {
      const connectionRank = connectionStatusRank(shard.connectionStatus);
      for (let shardIndex = 0; shardIndex < shard.sessions.length; shardIndex++) {
        const s = shard.sessions[shardIndex];
        const projected = projectRemoteSession(s, shard.deviceId);
        if (projected.status === 'active' && projected.deviceLinkDeviceId
          && projected.deviceLinkConnectionStatus !== 'disconnected' && projected.deviceLinkConnectionStatus !== 'connecting') {
          if (projected.orcaLeadSessionId) {
            workers.push({
              deviceId: projected.deviceLinkDeviceId,
              workerId: projected.id,
              leadId: projected.orcaLeadSessionId,
              leadDeviceId: projected.deviceLinkDeviceId,
            });
          } else if (projected.orcaRemoteLead && projected.orcaRemoteLead.releasedAt == null) {
            workers.push({
              deviceId: projected.deviceLinkDeviceId,
              workerId: projected.id,
              leadId: projected.orcaRemoteLead.leadSessionId,
              leadDeviceId: projected.orcaRemoteLead.leadDeviceId,
            });
          }
        }
        const visible = CINDY_MAKE_ENABLED || isVisibleSession(projected);
        const existing = sessionPositions.get(s.id);
        const position: SessionPosition = {
          shardIndex,
          mergedIndex: flat.length,
          visibleIndex: visible ? nextVisible.length : -1,
          duplicate: existing !== undefined,
          connectionRank,
          live: shard.loadedStatuses.has(projected.status === 'archived' ? 'archived' : 'active'),
        };
        if (visible) nextVisible.push(projected);
        flat.push(projected);
        const pinnedDeviceId = pinnedOrigins.get(s.id)?.deviceId;
        if (pinnedDeviceId) {
          sessionPositions.set(s.id, position);
          if (pinnedDeviceId === shard.deviceId) {
            sessionDeviceIndex.set(s.id, shard.deviceId);
            if (projected.title) sessionTitleIndex.set(s.id, projected.title);
          }
        } else if (!existing || shouldReplaceSessionIndex(existing, position, flat)) {
          sessionPositions.set(s.id, position);
          sessionDeviceIndex.set(s.id, shard.deviceId);
          if (projected.title) sessionTitleIndex.set(s.id, projected.title);
          else sessionTitleIndex.delete(s.id);
        } else {
          existing.duplicate = true;
        }
      }
    }
    mergedSnapshot = flat;
  }
  activeWorkerLinks = workers;
  if (overlays !== pendingTitlePreview.size + pendingFirstSendAt.size) sessionPositions.clear();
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
    return previousProjection[index] === session || sameVisibleSession(previous, session)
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
    updateDeviceList(EMPTY_DEVICES);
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
    updateDeviceList(nextDevices);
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

function patchSession(
  shard: DeviceShard,
  session: Session,
  patch: Partial<Session>,
  changesDetail: boolean,
): Session {
  const next = stamp({ ...session, ...patch }, shard.deviceId, shard.deviceName, shard.connectionStatus);
  if (changesDetail) return next;
  preserveSessionContent(session, next);
  const changes = { ...sessionActivityChanges.get(session) };
  for (const field of activityFields) {
    if (Object.prototype.hasOwnProperty.call(patch, field)) changes[field] = {};
  }
  sessionActivityChanges.set(next, changes);
  return next;
}

function hasMessages(session: Pick<Session, '_count'>): boolean {
  return (session._count?.messages ?? 0) > 0;
}

function hasPendingOverlay(sessionId: string): boolean {
  return pendingTitlePreview.has(sessionId)
    || pendingFirstSendAt.has(sessionId)
    || pendingStatuses.has(sessionId)
    || creationPreviews.has(sessionId);
}

function leavesVisibleSessionUnchanged(session: Session, patch: Partial<Session>): boolean {
  if (hasPendingOverlay(session.id)) return false;
  return (Object.keys(patch) as (keyof Session)[]).every((field) => {
    if (Object.is(session[field], patch[field])) return true;
    if (field === '_count') return hasMessages(session) === hasMessages(patch);
    return JSON.stringify(session[field]) === JSON.stringify(patch[field]);
  });
}

function uniqueSessionPosition(deviceId: string, sessionId: string): SessionPosition | undefined {
  const position = sessionPositions.get(sessionId);
  if (!position || position.duplicate || sessionDeviceIndex.get(sessionId) !== deviceId || creationPreviews.has(sessionId)) {
    return undefined;
  }
  return position;
}

function publishIndexedSessions(shard: DeviceShard, next: Session[], start = 0, end = next.length): void {
  const merged = mergedSnapshot.slice();
  let visible = visibleMergedSnapshot;
  for (let i = start; i < end; i++) {
    const row = next[i];
    if (row === shard.sessions[i]) continue;
    const { mergedIndex, visibleIndex } = sessionPositions.get(row.id)!;
    const projected = projectRemoteSession(row, shard.deviceId);
    merged[mergedIndex] = projected;
    if (projected.title) sessionTitleIndex.set(row.id, projected.title);
    else sessionTitleIndex.delete(row.id);
    if (visibleIndex < 0 || sameVisibleSession(visible[visibleIndex], projected)) continue;
    if (visible === visibleMergedSnapshot) visible = visible.slice();
    visible[visibleIndex] = projected;
  }
  shard.sessions = next;
  mergedSnapshot = merged;
  visibleMergedSnapshot = visible;
  subs.forEach((fn) => fn());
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
    if (archivedLoadedCleared) {
      sessionPositions.clear();
      recomputeArchivedLoadedDeviceIds();
    }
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
  pendingScheduleIndexReads.clear();
  inflightRunsByDevice.clear();
  syncRunningScheduleRows();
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
    if (archivedLoadedChanged) {
      sessionPositions.clear();
      recomputeArchivedLoadedDeviceIds();
    }
    if (bootstrapStateChanged || archivedLoadedChanged) subs.forEach((fn) => fn());
  }
}

function removeDeviceInternal(deviceId: string, markExplicitlyRemoved: boolean): void {
  const explicitRemovalChanged = markExplicitlyRemoved
    ? !explicitlyRemovedDevices.has(deviceId)
    : explicitlyRemovedDevices.has(deviceId);
  if (markExplicitlyRemoved) explicitlyRemovedDevices.add(deviceId);
  else explicitlyRemovedDevices.delete(deviceId);
  let previewsChanged = false;
  for (const preview of creationPreviews.values()) {
    if (preview.row.deviceLinkDeviceId !== deviceId) continue;
    dropSessionOverlays(preview.row.id);
    if (markExplicitlyRemoved) {
      if (preview.row.deviceLinkConnectionStatus === 'disconnected') continue;
      creationPreviews.set(preview.row.id, {
        ...preview, row: { ...preview.row, deviceLinkConnectionStatus: 'disconnected' },
      });
    } else {
      creationPreviews.delete(preview.row.id);
    }
    previewsChanged = true;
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
  if (shardDeleted) recomputeScheduleIndex(deviceId);
  const recentWorkdirsLoadingCleared = clearInitialRecentWorkdirsLoad(deviceId);
  if (recentWorkdirsByDevice.has(deviceId)) {
    const next = new Map(recentWorkdirsByDevice);
    next.delete(deviceId);
    recentWorkdirsByDevice = next;
  }
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  if (shardDeleted || previewsChanged) recompute();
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

function standaloneCreation(session: Pick<Session, 'id' | 'deviceLinkDeviceId'>) {
  const deviceId = session.deviceLinkDeviceId;
  const preview = creationPreviews.get(session.id);
  if (!deviceId || preview?.row.deviceLinkDeviceId !== deviceId ||
    shards.get(deviceId)?.sessions.some(row => row.id === session.id)) return;
  return preview;
}

type PreviewDeletion = { kind: 'blocked' } | { kind: 'discard'; discard: () => Promise<boolean> };

export function capturePreviewDeletion(session?: Pick<Session, 'id' | 'deviceLinkDeviceId'>): PreviewDeletion | undefined {
  if (!session || !creationPreviews.has(session.id)) return;
  const deviceId = session.deviceLinkDeviceId;
  if (!deviceId || creationPreviews.get(session.id)?.row.deviceLinkDeviceId !== deviceId) return { kind: 'blocked' };
  const preview = standaloneCreation(session);
  if (!preview) return;
  if (!preview.editAfterFailure || preview.dispatching || preview.handedOff) return { kind: 'blocked' };
  const { id } = session;
  const remove = captureFailedCreationRemoval(id, deviceId, preview.message.clientId);
  const matches = (candidate?: CreationPreview) =>
    candidate?.row.deviceLinkDeviceId === deviceId && candidate.message.clientId === preview.message.clientId &&
    candidate.editAfterFailure === preview.editAfterFailure && !candidate.dispatching && !candidate.handedOff;
  const discard = async () => {
    if (!remove) return false;
    const { sessionsStore } = await import('@/lib/sessionsStore');
    if (!await remove(() => matches(standaloneCreation(session)))) return false;
    if (!matches(creationPreviews.get(id))) return false;
    const stillStandalone = !!standaloneCreation(session);
    creationPreviews.delete(id);
    const pin = pinnedOrigins.get(id);
    if (stillStandalone && pin?.kind === 'session' && pin.deviceId === deviceId) {
      pinnedOrigins.delete(id);
      clearStickySessionOrigin(id);
      dropSessionOverlays(id);
    }
    recompute();
    if (stillStandalone && !sessionDeviceIndex.has(id) && !sessionsStore.findById(id)) emitRemoved(id);
    return stillStandalone;
  };
  return { kind: 'discard', discard };
}

const actions = {
  setCreationPreview(preview: CreationPreview): void {
    const previous = creationPreviews.get(preview.row.id);
    if (!previous && preview.row.deviceLinkDeviceId) explicitlyRemovedDevices.delete(preview.row.deviceLinkDeviceId);
    creationPreviews.set(preview.row.id, preview);
    if (preview.editAfterFailure) {
      retainFailedRemoteCreation(preview.row.id, preview.message.clientId);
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
    scheduleBindingsRevision += 1;
    subs.forEach((fn) => fn());
  },
  getSessionScheduleBindings(deviceId: string, sessionId: string): readonly ScheduleBinding[] {
    return shards.get(deviceId)?.scheduleBindings?.get(sessionId) ?? EMPTY_SCHEDULE_BINDINGS;
  },
  applyScheduleRunPatch(deviceId: string, patch: ScheduleEventRunPatch): void {
    const { runId, status } = patch;
    if (!runId || (status !== 'bound' && status !== 'terminal' && status !== 'deferred')) return;
    const sessionId = status === 'bound' ? patch.sessionId : null;
    const connection = shards.get(deviceId)?.connectionStatus;
    if (sessionId && connection && connection !== 'connected') return;
    pendingScheduleIndexReads.get(deviceId)?.runChanges.set(runId, sessionId);
    const runs = inflightRunsByDevice.get(deviceId) ?? new Map<string, string>();
    if (sessionId) runs.set(runId, sessionId);
    else if (!runs.delete(runId)) return;
    setInflightRuns(deviceId, runs);
  },
  beginDeviceScheduleIndexRead(deviceId: string) {
    const timings = new Map<string, ScheduleTimingPatch>();
    const runChanges = new Map<string, string | null>();
    pendingScheduleIndexReads.set(deviceId, { timings, runChanges });
    return {
      commit(index: ReadonlyMap<string, AutomationScheduleSessionInfo>, policies?: readonly SchedulerInflightRunPolicy[]) {
        if (pendingScheduleIndexReads.get(deviceId)?.timings !== timings) return false;
        if (Array.isArray(policies)) {
          const runs = new Map<string, string>();
          for (const policy of policies) {
            if (typeof policy?.runId === 'string' && typeof policy.sessionId === 'string' && policy.sessionId)
              runs.set(policy.runId, policy.sessionId);
          }
          for (const [id, session] of runChanges) {
            if (session) runs.set(id, session);
            else runs.delete(id);
          }
          setInflightRuns(deviceId, runs);
        }
        const authoritativeUnread = new Set<string>();
        for (const info of index.values()) {
          for (const runId of info.unreadRunIds) authoritativeUnread.add(runId);
        }
        const beforeQueueVersion = remoteScheduleReadQueue.getVersion();
        remoteScheduleReadQueue.reconcileDeviceUnreadRuns(deviceId, authoritativeUnread);
        const queueChanged = remoteScheduleReadQueue.getVersion() !== beforeQueueVersion;
        const shard = shards.get(deviceId);
        const next = applyScheduleTimings(index, timings);
        if (shard && (queueChanged || !sameScheduleIndex(shard.scheduleIndex, next))) {
          shard.scheduleIndex = next;
          recomputeScheduleIndex(deviceId);
          subs.forEach((fn) => fn());
        }
        return true;
      },
      release() {
        if (pendingScheduleIndexReads.get(deviceId)?.timings === timings)
          pendingScheduleIndexReads.delete(deviceId);
      },
    };
  },
  clearPendingDeviceScheduleTiming(deviceId: string, scheduleId?: string): void {
    const timings = pendingScheduleIndexReads.get(deviceId)?.timings;
    if (scheduleId === undefined) timings?.clear();
    else timings?.delete(scheduleId);
  },
  patchDeviceScheduleTiming(
    deviceId: string,
    patch: ScheduleTimingPatch,
  ): boolean {
    const shard = shards.get(deviceId);
    if (shard) patchScheduleBindingTiming(shard, patch);
    if (!shard?.scheduleIndex) return false;
    for (const info of shard.scheduleIndex.values()) {
      if (
        patch.preRunCheckSucceeded
        && (info.hasFailedRun || !!info.latestFailedRun)
        && (
          info.scheduleId === patch.scheduleId
          || info.latestFailedRun?.scheduleId === patch.scheduleId
          || info.failedScheduleIds?.includes(patch.scheduleId)
        )
      ) {
        return false;
      }
    }
    pendingScheduleIndexReads.get(deviceId)?.timings.set(patch.scheduleId, patch);
    const next = applyScheduleTimings(shard.scheduleIndex, new Map([[patch.scheduleId, patch]]));
    if (next !== shard.scheduleIndex) {
      shard.scheduleIndex = next;
      recomputeScheduleIndex(deviceId);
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
    recomputeScheduleIndex(deviceId);
    subs.forEach((fn) => fn());
  },
  confirmScheduleRunRead(deviceId: string, runId: string): void {
    remoteScheduleReadQueue.confirmScheduleRunRead(deviceId, runId);
  },
  revertScheduleRunRead(deviceId: string, runId: string): void {
    const beforeVersion = remoteScheduleReadQueue.getVersion();
    remoteScheduleReadQueue.revertScheduleRunRead(deviceId, runId);
    if (remoteScheduleReadQueue.getVersion() === beforeVersion) return;
    recomputeScheduleIndex(deviceId);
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
  ): void {
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const connectionStatus: DeviceLinkConnectionStatus = 'connected';
    const existing = shards.get(deviceId);
    const knownUserSendAt = new Map<string, string>();
    for (const session of existing?.sessions ?? []) {
      if (session.userSendAt != null) knownUserSendAt.set(session.id, session.userSendAt);
    }
    const stamped = rawSessions.filter((session) =>
      session.source !== 'bot' || !actions.hasLocalCompanionSessionOrigin(session.id),
    ).map((session) => {
      const userSendAt = session.userSendAt ?? knownUserSendAt.get(session.id) ?? session.userSendAt;
      return stamp({ ...session, status, userSendAt }, deviceId, deviceName, connectionStatus);
    });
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
            (session.status !== status || session.source === 'bot' || session.source === 'side-chat') && !incomingIds.has(session.id),
        )
        .map((session) =>
          session.deviceLinkDeviceName === deviceName &&
          session.deviceLinkConnectionStatus === connectionStatus
            ? session
            : stamp(session, deviceId, deviceName, connectionStatus),
        ) ?? [];
    const nextSessions =
      status === 'active' ? [...stamped, ...preserved] : [...preserved, ...stamped];
    const sameLayout = existing &&
      existing.connectionStatus === connectionStatus &&
      existing.deviceName === deviceName &&
      existing.sessions.length === nextSessions.length &&
      existing.sessions.every((session, index) => session.id === nextSessions[index].id);
    if (sameLayout && existing.sessions.every((session, index) =>
      areSessionsStructurallyEqual(session, nextSessions[index]),
    )) {
      if (!statusWasLoaded) {
        existing.loadedStatuses.add(status);
        sessionPositions.clear();
        recomputeArchivedLoadedDeviceIds();
      }
      if (pendingStatusSettled) {
        recompute();
      } else if (completenessChanged || explicitRemovalCleared || loadingStateCleared || failedStateCleared || !statusWasLoaded) {
        subs.forEach((fn) => fn());
      }
      return;
    }
    if (sameLayout && statusWasLoaded && !pendingStatusSettled && existing.sessions.every((session, i) =>
      session.status === nextSessions[i].status &&
      session.source === nextSessions[i].source &&
      session.orcaLeadSessionId === nextSessions[i].orcaLeadSessionId &&
      session.orcaRemoteLead?.leadSessionId === nextSessions[i].orcaRemoteLead?.leadSessionId &&
      session.orcaRemoteLead?.leadDeviceId === nextSessions[i].orcaRemoteLead?.leadDeviceId &&
      session.orcaRemoteLead?.releasedAt === nextSessions[i].orcaRemoteLead?.releasedAt &&
      uniqueSessionPosition(deviceId, session.id)?.shardIndex === i,
    )) {
      publishIndexedSessions(existing, nextSessions);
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
          return pinned?.kind !== 'companion' || pinned.deviceId === deviceId;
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
  ): void {
    const existing = shards.get(deviceId);
    if (!existing) {
      actions.setDeviceSessions(deviceId, deviceName, rawSessions, status, false);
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
  applyPatch(deviceId: string, sessionId: string, rawPatch: Record<string, unknown>): void {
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
    if (patch.status === 'archived' || deleted) {
      removeRemoteSessionActivityEntry(sessionId, deviceId);
    }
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
    const position = uniqueSessionPosition(deviceId, sessionId);
    const indexed = position !== undefined && shard.sessions[position.shardIndex]?.id === sessionId;
    const idx = indexed ? position.shardIndex : shard.sessions.findIndex((s) => s.id === sessionId);
    if (idx !== -1 && leavesVisibleSessionUnchanged(shard.sessions[idx], patch as Partial<Session>)) {
      shard.sessions = shard.sessions.with(
        idx,
        patchSession(shard, shard.sessions[idx], patch as Partial<Session>, changesDetail),
      );
      return;
    }
    if (indexed && !changesDetail) {
      const next = shard.sessions.slice();
      next[idx] = patchSession(shard, next[idx], patch as Partial<Session>, false);
      publishIndexedSessions(shard, next, idx, idx + 1);
      return;
    }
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
    shard.sessions = shard.sessions.map((session) => session.id === sessionId
      ? patchSession(shard, session, patch as Partial<Session>, changesDetail)
      : session);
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
    pendingScheduleIndexReads.clear();
    inflightRunsByDevice.clear();
    syncRunningScheduleRows();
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
    recomputeScheduleIndex();
    recompute();
  },

  getMergedRemoteSessions(): Session[] {
    return mergedSnapshot;
  },

  getActiveWorkerLinks(): readonly RemoteWorkerLink[] {
    return activeWorkerLinks;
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
    if (existing?.deviceId === deviceId && existing.kind !== 'outbox') {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinnedOrigins.set(sessionId, { deviceId, kind: 'session' });
    recompute();
  },

  restoreUnconfirmedOutboxOrigin(deviceId: string, sessionId: string, clientId: string, companionId?: string): void {
    const existing = pinnedOrigins.get(sessionId);
    if (existing?.kind === 'session' || (existing?.kind === 'companion' && existing.deviceId !== null)) return;
    const receipts: OutboxOrigins = existing?.receipts ?? new Map();
    receipts.set(clientId, { deviceId, companionId });
    pinScopedOrigin(sessionId, existing ? { ...existing, receipts } : { deviceId, kind: 'outbox', receipts });
    if (!existing) recompute();
    else subs.forEach(fn => fn());
  },

  settleOutboxOrigin(sessionId: string, clientId: string | null): void {
    const entry = pinnedOrigins.get(sessionId);
    if (!entry || entry.kind === 'session' || !entry.receipts?.size) return;
    if (clientId === null) entry.receipts.clear();
    else if (!entry.receipts.delete(clientId)) return;
    subs.forEach(fn => fn());
  },

  getCompanionOutboxConflict(sessionId: string, companionId: string): string | undefined {
    const entry = pinnedOrigins.get(sessionId);
    if (!entry || entry.kind === 'session' || !entry.receipts) return;
    for (const receipt of entry.receipts.values()) {
      if (receipt.companionId === companionId) continue;
      if (!receipt.companionId && shards.get(receipt.deviceId)?.sessions.some(row => row.id === sessionId && row.source === 'bot')) continue;
      return receipt.deviceId;
    }
  },

  hasUnverifiedOutboxOrigin(sessionId: string, deviceId: string, clientId: string): boolean {
    const entry = pinnedOrigins.get(sessionId);
    const receipt = entry?.kind !== 'session' ? entry?.receipts?.get(clientId) : undefined;
    return receipt?.deviceId === deviceId && !receipt.companionId && !creationPreviews.has(sessionId)
      && ![...shards.values()].some(shard => shard.sessions.some(row => row.id === sessionId));
  },

  getRemoteCompanionId(sessionId: string, deviceId: string): string | undefined {
    const entry = pinnedOrigins.get(sessionId);
    return entry?.kind === 'companion' && entry.deviceId === deviceId ? entry.companionId : undefined;
  },

  markCompanionSessionOrigin(deviceId: string, sessionId: string, companionId?: string): void {
    if (!deviceId || !sessionId || actions.hasLocalCompanionSessionOrigin(sessionId)) return;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const existing = pinnedOrigins.get(sessionId);
    if (existing?.deviceId === deviceId && existing.kind === 'companion' && existing.companionId === companionId) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinScopedOrigin(sessionId, { deviceId, kind: 'companion', companionId });
    recompute();
  },

  hasLocalCompanionSessionOrigin(sessionId: string): boolean {
    return pinnedOrigins.get(sessionId)?.deviceId === null;
  },

  hasRemoteCompanionSessionOrigin(sessionId: string, deviceId: string): boolean {
    const origin = pinnedOrigins.get(sessionId);
    return origin?.deviceId === deviceId && origin.kind === 'companion';
  },

  canRebindCompanionSessionOrigin(sessionId: string, targetDeviceId: string | null, localCompanionId?: string): boolean {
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
    if (pinned?.kind === 'companion' && localCompanionId && pinned.companionId && pinned.companionId !== localCompanionId) return false;
    if (targetDeviceId === null && localCompanionId && actions.getCompanionOutboxConflict(sessionId, localCompanionId)) return false;
    if (pinned?.deviceId && pinned.deviceId !== targetDeviceId && pinned.kind !== 'companion') {
      if (targetDeviceId === null && pinned.kind === 'outbox' && localCompanionId) return true;
      const pinnedRow = shards.get(pinned.deviceId)?.sessions.find((session) => session.id === sessionId);
      if (pinnedRow?.source !== 'bot') return false;
    }
    return true;
  },

  claimLocalCompanionSessionOrigin(sessionId: string, home?: { companionId: string; owner: DataOwnerGeneration }): void {
    if (home && (!home.owner.dataOwnerId || !isDataOwnerGenerationCurrent(home.owner))) return;
    const companionId = home?.companionId;
    if (actions.hasLocalCompanionSessionOrigin(sessionId)
      || !actions.canRebindCompanionSessionOrigin(sessionId, null, companionId)) return;
    for (const shard of shards.values()) {
      shard.sessions = shard.sessions.filter((row) => row.id !== sessionId);
    }
    pendingStatuses.delete(sessionId);
    dropSessionOverlays(sessionId);
    pinScopedOrigin(sessionId, { deviceId: null, kind: 'companion', companionId });
    clearStickySessionOrigin(sessionId);
    recompute();
  },

  rebindCompanionSessionOrigin(
    targetDeviceId: string,
    targetDeviceName: string,
    session: Session,
    options?: { merge?: boolean; companionId?: string },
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
    pinScopedOrigin(session.id, { deviceId: targetDeviceId, kind: 'companion', companionId: options?.companionId });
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

  getDeviceConnectionGeneration(deviceId: string): number {
    return deviceConnectionGenerations.get(deviceId) ?? 0;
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

export function setRemoteReseedImpl(fn: RemoteReseed | null, retry = fn): void {
  reseedImpl = fn;
  retryImpl = retry;
}

export function setRemoteSessionBootstrapRetryImpl(fn: RemoteSessionBootstrapRetry | null): void {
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
  startSessionStatusRead(deviceId, status, reseedImpl);
}

export function retryRemoteSessionStatus(deviceId: string, status: RemoteSessionStatus): void {
  startSessionStatusRead(deviceId, status, retryImpl);
}

function startSessionStatusRead(deviceId: string, status: RemoteSessionStatus, read: RemoteReseed | null): void {
  if (!read || actions.isSessionStatusLoading(deviceId, status)) return;
  actions.markSessionStatusLoading(deviceId, status);
  read(deviceId, status);
}

export function retryRemoteSessionBootstrap(deviceId: string): void {
  bootstrapRetryImpl?.(deviceId);
}

export function requestRemoteSessionActivityReplay(deviceId: string): void {
  bootstrapRetryImpl?.(deviceId, 'resubscribe');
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
    if (!creationPreviews.has(sessionId)) {
      if (deviceId === undefined) return null;
      const position = sessionPositions.get(sessionId);
      if (position && !position.duplicate) {
        const row = visibleMergedSnapshot[position.visibleIndex];
        return row && (!deviceId || row.deviceLinkDeviceId === deviceId) ? row : null;
      }
    }
    return visibleMergedSnapshot.find((s) => s.id === sessionId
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

export function useRemoteRunningScheduleRows(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeRunningSchedules, () => runningScheduleRows, () => runningScheduleRows);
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

export function useRemoteScheduleBindingsRevision(): number {
  return useSyncExternalStore(
    subscribe,
    () => scheduleBindingsRevision,
    () => scheduleBindingsRevision,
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
