import { normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectSessionWithOfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import {
  getOfflineInboxIntent,
  subscribeOfflineInboxIntents,
} from './offlineInboxIntentsStore';

import { useCallback, useSyncExternalStore } from 'react';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { DeviceLinkConnectionStatus, Session } from '@/lib/ccAgent.types';
import { areSessionsStructurallyEqual } from '@/lib/reconcileSessionIdentity';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { ListStatusFilter } from '@/lib/sessionService';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';
import type { AutomationScheduleSessionInfo } from '../cc-agent/lib/automationSidebarGrouping';
import { buildBindingMap, type ScheduleBinding } from '../scheduler/lib/scheduleBindingIndex';
import { clearCachedMessages } from './mirrorCacheClient';
import { removeRemoteSessionActivityEntry } from './remoteSessionActivityStore';
import { getStickySessionDeviceId } from './stickySessionOrigin';

export type RemoteSessionStatus = Exclude<ListStatusFilter, 'all'>;

interface DeviceShard {
  deviceId: string;
  deviceName: string;
  connectionStatus: DeviceLinkConnectionStatus;
  sessions: Session[];
  loadedStatuses: Set<RemoteSessionStatus>;
  completeStatuses: Set<RemoteSessionStatus>;
  scheduleIndex?: ReadonlyMap<string, AutomationScheduleSessionInfo>;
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
const pendingScheduleIndexTimings = new Map<string, Map<string, number>>();
let mergedScheduleIndex: ReadonlyMap<string, AutomationScheduleSessionInfo> = new Map();
let unreadScheduleRows: ReadonlySet<string> = new Set();
let failedScheduleRows: ReadonlySet<string> = new Set();
function recomputeScheduleIndex(): void {
  const next = new Map<string, AutomationScheduleSessionInfo>();
  const nextUnreadRows = new Set<string>();
  const nextFailedRows = new Set<string>();
  for (const shard of shards.values()) {
    for (const [id, info] of shard.scheduleIndex ?? []) {
      next.set(id, info);
      const row = sessionRowKey({ id, deviceLinkDeviceId: shard.deviceId });
      if (info.hasUnreadRun) nextUnreadRows.add(row);
      if (info.hasUnreadFailedRun) nextFailedRows.add(row);
    }
  }
  if (JSON.stringify([...next]) !== JSON.stringify([...mergedScheduleIndex]))
    mergedScheduleIndex = next;
  if (nextUnreadRows.size !== unreadScheduleRows.size || [...nextUnreadRows].some(key => !unreadScheduleRows.has(key)))
    unreadScheduleRows = nextUnreadRows;
  if (nextFailedRows.size !== failedScheduleRows.size || [...nextFailedRows].some(key => !failedScheduleRows.has(key)))
    failedScheduleRows = nextFailedRows;
}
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

type SnoozeFields = Pick<Session, 'snoozedUntil' | 'snoozedAt'>;
type SnoozeObservation = SnoozeFields | 'membership-conflict';
type SnoozeEvidence = SnoozeObservation | 'mixed';
type SnoozeFence = {
  deviceId: string;
  sessionId: string;
  epoch: number;
  source: 'write' | 'push';
  state: 'pending' | 'conflicted' | 'ready' | 'reconciling' | 'settled' | 'superseded';
  writeFinished: boolean;
  expected?: SnoozeFields;
  observation?: SnoozeEvidence;
  unconfirmedOnFailure?: SnoozeEvidence;
};
const snoozeFences = new Set<SnoozeFence>();
type SnoozeReadScope = { sessionId: string; kind: 'detail' | 'confirmation' };
type SnoozeRead = {
  deviceId: string;
  scope?: SnoozeReadScope;
  fences: Map<string, SnoozeFence | undefined>;
};
const pendingSnoozeReads = new Set<SnoozeRead>();

function trackSnoozeRead(deviceId: string, scope?: SnoozeReadScope): SnoozeRead {
  const read: SnoozeRead = { deviceId, scope, fences: new Map() };
  pendingSnoozeReads.add(read);
  return read;
}

function releaseSnoozeRead(read: SnoozeRead): void {
  if (!pendingSnoozeReads.delete(read)) return;
  for (const receipt of read.fences.values()) if (receipt) forgetSnoozeFence(receipt);
}

function supersedeSnoozeDetailReads(
  deviceId: string, matches: (sessionId: string) => boolean, onlyConfirmations = false,
): void {
  for (const read of pendingSnoozeReads) {
    if (read.deviceId === deviceId && read.scope && matches(read.scope.sessionId) &&
      (!onlyConfirmations || read.scope.kind === 'confirmation')) releaseSnoozeRead(read);
  }
}
type SnoozeSnapshot = {
  protects: (sessionId: string) => boolean;
  observe: (sessionId: string, observed: SnoozeObservation) => void;
  release: () => void;
};

function sameSnooze(a: SnoozeObservation, b: SnoozeObservation): boolean {
  if (a === 'membership-conflict' || b === 'membership-conflict') return a === b;
  return a.snoozedUntil === b.snoozedUntil && (a.snoozedAt ?? null) === (b.snoozedAt ?? null);
}

function mergeSnoozeEvidence(previous: SnoozeEvidence | undefined, observed: SnoozeEvidence): SnoozeEvidence {
  if (previous === undefined) return observed;
  return previous !== 'mixed' && observed !== 'mixed' && sameSnooze(previous, observed)
    ? previous : 'mixed';
}

function observePendingSnoozeWrites(
  deviceId: string,
  sessionId: string,
  observed: SnoozeEvidence,
  source: 'overlap' | 'confirmation',
): boolean {
  const observation = typeof observed === 'string' ? observed : {
    snoozedUntil: observed.snoozedUntil, snoozedAt: observed.snoozedAt,
  };
  let pending = false;
  for (const receipt of snoozeFences) {
    if (!isUnacknowledgedSnooze(receipt, deviceId, sessionId)) continue;
    pending = true;
    receipt.observation = mergeSnoozeEvidence(receipt.observation, observation);
    if (source === 'overlap') {
      receipt.unconfirmedOnFailure = mergeSnoozeEvidence(receipt.unconfirmedOnFailure, observation);
    }
  }
  return pending;
}

function hasSnoozeConflict(observed: SnoozeEvidence | undefined, expected: SnoozeFields): boolean {
  return observed !== undefined && (observed === 'mixed' || !sameSnooze(observed, expected));
}

function isUnacknowledgedSnooze(receipt: SnoozeFence, deviceId: string, sessionId: string): boolean {
  return receipt.deviceId === deviceId && receipt.sessionId === sessionId &&
    receipt.epoch === detailDeviceEpoch.get(deviceId) && !receipt.writeFinished &&
    (receipt.state === 'pending' || receipt.state === 'conflicted');
}

function hasUnacknowledgedSnooze(deviceId: string, sessionId: string): boolean {
  for (const receipt of snoozeFences) {
    if (isUnacknowledgedSnooze(receipt, deviceId, sessionId)) return true;
  }
  return false;
}

function forgetSnoozeFence(receipt: SnoozeFence): void {
  if (!receipt.writeFinished || receipt.state === 'reconciling') return;
  for (const snapshot of pendingSnoozeReads) {
    if (snapshot.fences.get(receipt.sessionId) === receipt) return;
  }
  snoozeFences.delete(receipt);
}

function protectSnoozeInOlderSnapshots(deviceId: string, sessionId: string, receipt?: SnoozeFence): void {
  for (const snapshot of pendingSnoozeReads) {
    if (snapshot.deviceId !== deviceId || (snapshot.scope &&
      (snapshot.scope.sessionId !== sessionId || receipt?.source !== 'write'))) continue;
    if (receipt) snoozeFences.add(receipt);
    const previous = snapshot.fences.get(sessionId);
    snapshot.fences.set(sessionId, receipt);
    if (previous && previous !== receipt) forgetSnoozeFence(previous);
  }
}

function invalidateSessionDetailRead(deviceId: string, sessionId: string): void {
  const detailKey = `${deviceId}\u0000${sessionId}`;
  const epoch = detailPatchEpoch.get(detailKey);
  if (epoch !== undefined) detailPatchEpoch.set(detailKey, epoch + 1);
}

function updateSnoozeReceipts(
  deviceId: string,
  observed: (sessionId: string) => boolean,
  { before, snoozePush = false }: { before?: SnoozeFence; snoozePush?: boolean } = {},
): void {
  if (!before) supersedeSnoozeDetailReads(deviceId, observed);
  let afterWrite = false;
  for (const receipt of snoozeFences) {
    if (receipt === before) {
      afterWrite = true;
      continue;
    }
    if (afterWrite && receipt.source === 'write') continue;
    if (receipt.deviceId === deviceId && receipt.epoch === detailDeviceEpoch.get(deviceId) &&
      receipt.state !== 'superseded' && observed(receipt.sessionId)) {
      receipt.state = snoozePush && (receipt.state === 'pending' || receipt.state === 'conflicted')
        ? 'conflicted' : 'superseded';
    }
  }
}

function isCurrentSnoozeFence(fence: SnoozeFence): boolean {
  return fence.state !== 'superseded' && snoozeFences.has(fence) &&
    detailDeviceEpoch.get(fence.deviceId) === fence.epoch;
}

async function reconcileSnooze(fence: SnoozeFence): Promise<void> {
  if (!isCurrentSnoozeFence(fence) || fence.state !== 'ready') return;
  const { deviceId, sessionId } = fence;
  fence.state = 'reconciling';
  supersedeSnoozeDetailReads(deviceId, (id) => id === sessionId, true);
  const read = trackSnoozeRead(deviceId, { sessionId, kind: 'confirmation' });
  for (const receipt of snoozeFences) {
    if (isUnacknowledgedSnooze(receipt, deviceId, sessionId)) receipt.unconfirmedOnFailure = undefined;
  }
  const channel = 'local-db:sessions:get';
  try {
    let detail: Session | undefined;
    let missing = false;
    try {
      detail = await window.electronAPI.deviceLink.invoke(deviceId, channel, [sessionId]) as Session;
    } catch (error) {
      missing = isMissingSnoozeDetail(error);
      if (!missing) return;
    }
    if (!pendingSnoozeReads.has(read) || detailDeviceEpoch.get(deviceId) !== fence.epoch) return;
    const current = shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
    if (!current || (!missing && detail?.id !== sessionId)) return;
    if (!isCurrentSnoozeFence(fence)) {
      observeOverlappingSnoozeDetail(read, current, detail, missing);
      return;
    }
    if (missing || detail?.status === 'deleted') {
      actions.applyPatch(deviceId, sessionId, { status: 'deleted' }, 'snapshot');
      removeRemoteSessionActivityEntry(sessionId, deviceId);
    } else if (detail && (detail.status === 'active' || detail.status === 'archived')) {
      const snooze = detail.snoozedUntil === undefined ? {} : {
        snoozedUntil: detail.snoozedUntil, snoozedAt: detail.snoozedAt ?? null,
      };
      if (detail.status !== current.status) {
        actions.applyPatch(deviceId, sessionId, { status: detail.status, archivedAt: detail.archivedAt, ...snooze }, 'snapshot');
        if (detail.status === 'archived') removeRemoteSessionActivityEntry(sessionId, deviceId);
      } else if (detail.snoozedUntil !== undefined) {
        observePendingSnoozeWrites(deviceId, sessionId, detail, 'confirmation');
        if (!sameSnooze(current, detail)) {
          protectSnoozeInOlderSnapshots(deviceId, sessionId);
          actions.applyPatch(deviceId, sessionId, snooze, 'snooze-receipt');
        }
      }
    }
  } finally {
    releaseSnoozeRead(read);
    if (fence.state === 'reconciling') fence.state = 'settled';
    forgetSnoozeFence(fence);
  }
}

function reconcileSnoozeConflict(fence: SnoozeFence | undefined, observation: SnoozeEvidence | undefined): void {
  if (fence?.expected && hasSnoozeConflict(observation, fence.expected)) void reconcileSnooze(fence);
}

function observeOverlappingSnoozeRead(read: SnoozeRead, sessionId: string, observation: SnoozeObservation): void {
  if (observation !== 'membership-conflict' && observation.snoozedUntil === undefined) return;
  const pendingWrite = observePendingSnoozeWrites(read.deviceId, sessionId, observation, 'overlap');
  const fence = read.fences.get(sessionId);
  if (!(pendingWrite && fence?.source === 'push')) reconcileSnoozeConflict(fence, observation);
}

function isMissingSnoozeDetail(error: unknown): boolean {
  return extractIpcError(error)?.code === 'NOT_FOUND' &&
    !extractRemoteOptionalReadMiss(error, 'local-db:sessions:get');
}

function observeOverlappingSnoozeDetail(
  read: SnoozeRead, current: Session, detail: Session | null | undefined, missing: boolean,
): void {
  if (missing || (detail?.id === current.id && (detail.status === 'deleted' ||
    ((detail.status === 'active' || detail.status === 'archived') && detail.status !== current.status)))) {
    observeOverlappingSnoozeRead(read, current.id, 'membership-conflict');
  } else if (detail?.id === current.id && detail.status === current.status) {
    observeOverlappingSnoozeRead(read, current.id, detail);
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
    ...bootstrapLoadingDeviceIds, ...bootstrapFailedDeviceIds,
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
const pinnedOrigins = new Map<string, string>();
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

function recompute(): void {
  const previousMerged = mergedSnapshot;
  recomputeScheduleIndex();
  sessionDeviceIndex.clear();
  sessionTitleIndex.clear();
  for (const [sessionId, deviceId] of pinnedOrigins) sessionDeviceIndex.set(sessionId, deviceId);
  if (shards.size === 0) {
    mergedSnapshot = EMPTY;
  } else {
    const flat: Session[] = [];
    for (const shard of shards.values()) {
      for (const s of shard.sessions) {
        const projected = projectSessionWithOfflineInboxIntent(
          withPendingStatus(
            withPendingFirstSend(withPendingTitle(s)),
            shard.deviceId,
          ),
          getOfflineInboxIntent(shard.deviceId, s.id),
        );
        flat.push(projected);
        const pinnedDeviceId = pinnedOrigins.get(s.id);
        if (!pinnedDeviceId || pinnedDeviceId === shard.deviceId) {
          sessionDeviceIndex.set(s.id, shard.deviceId);
          if (projected.title) sessionTitleIndex.set(s.id, projected.title);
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

function markDeviceUnreachable(deviceId: string, target: UnreachableStatus): void {
  invalidateDeviceSnapshotEpochs(deviceId);
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  const shard = shards.get(deviceId);
  const archivedLoadedCleared = shard?.loadedStatuses.delete('archived') ?? false;
  if (!shard || skipUnreachableTransition(shard.connectionStatus, target)) {
    if (archivedLoadedCleared) recomputeArchivedLoadedDeviceIds();
    if (
      bootstrapStateCleared ||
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
  for (const session of shards.get(deviceId)?.sessions ?? []) {
    dropSessionOverlays(session.id);
  }
  for (const [sessionId, entry] of pendingStatuses) {
    if (entry.token.deviceId === deviceId) pendingStatuses.delete(sessionId);
  }
  const shardDeleted = shards.delete(deviceId);
  const bootstrapStateCleared = setBootstrapState(deviceId, 'idle');
  const archivedLoadingCleared = setSessionStatusLoading(deviceId, 'archived', false);
  const archivedFailureCleared = setSessionStatusFailed(deviceId, 'archived', false);
  if (shardDeleted || removedPreview) recompute();
  else if (
    explicitRemovalChanged ||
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
    if (previous?.row === preview.row) subs.forEach(fn => fn());
    else recompute();
  },
  getCreationPreview(sessionId?: string): CreationPreview | undefined {
    return sessionId ? creationPreviews.get(sessionId) : undefined;
  },
  clearCreationPreview(sessionId: string): void {
    if (creationPreviews.delete(sessionId)) recompute();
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
        const shard = shards.get(deviceId);
        const next = applyScheduleTimings(index, timings);
        if (shard && JSON.stringify([...(shard.scheduleIndex ?? [])]) !== JSON.stringify([...next])) {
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
    return deviceId ? shards.get(deviceId)?.scheduleIndex?.get(sessionId) : undefined;
  },
  setDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly Session[],
    status: RemoteSessionStatus = 'active',
    complete = true,
    options: { observedIds?: ReadonlySet<string>; snoozeSnapshot?: SnoozeSnapshot } = {},
  ): void {
    const { observedIds, snoozeSnapshot } = options;
    const protectsSnooze = snoozeSnapshot?.protects;
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    const connectionStatus: DeviceLinkConnectionStatus = 'connected';
    const existing = shards.get(deviceId);
    const knownUserSendAt = new Map<string, string>();
    const protectedRows = new Map<string, Session>();
    for (const session of existing?.sessions ?? []) {
      if (session.userSendAt != null) knownUserSendAt.set(session.id, session.userSendAt);
      if (protectsSnooze?.(session.id)) protectedRows.set(session.id, session);
    }
    const stamped: Session[] = [];
    for (const session of rawSessions) {
      const current = protectedRows.get(session.id);
      const changesBucket = current?.status !== status;
      if (current && (!observedIds || observedIds.has(session.id))) {
        snoozeSnapshot?.observe(session.id, changesBucket ? 'membership-conflict' : session);
      }
      if (changesBucket && protectsSnooze?.(session.id)) continue;
      const userSendAt = session.userSendAt ?? knownUserSendAt.get(session.id) ?? session.userSendAt;
      const snooze = current && { snoozedUntil: current.snoozedUntil, snoozedAt: current.snoozedAt };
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
    if (snoozeSnapshot && complete && !observedIds) {
      for (const session of protectedRows.values()) {
        if (session.status === status && session.source !== 'bot' && session.source !== 'side-chat' &&
          !incomingIds.has(session.id)) snoozeSnapshot.observe(session.id, 'membership-conflict');
      }
    }
    updateSnoozeReceipts(deviceId, (id) =>
      (observedIds ?? incomingIds).has(id) && !protectsSnooze?.(id));
    const preserved =
      existing?.sessions
        .filter(
          (session) =>
            !incomingIds.has(session.id) &&
            (session.status !== status || session.source === 'bot' || session.source === 'side-chat' ||
              protectsSnooze?.(session.id)),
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
        if (kept.has(session.id)) continue;
        updateSnoozeReceipts(deviceId, (id) => id === session.id);
        if (!creationPreviews.has(session.id)) dropSessionOverlays(session.id);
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
      const cachedSessions: Session[] = device.sessions.map((session) => ({
        ...session,
        status: session.status === 'archived' ? 'archived' : 'active',
      }));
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
    snoozeSnapshot?: SnoozeSnapshot,
  ): void {
    const existing = shards.get(deviceId);
    if (!existing) {
      actions.setDeviceSessions(deviceId, deviceName, rawSessions, status, false, { snoozeSnapshot });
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
      { observedIds: incomingIds, snoozeSnapshot },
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
    const statusPatch = source === 'snapshot' && rawPatch.status === 'archived' && rawPatch.pinnedAt !== null
      ? { ...rawPatch, pinnedAt: null }
      : rawPatch;
    const patch = (() => {
      if (!Object.prototype.hasOwnProperty.call(statusPatch, 'updatedAt')) return statusPatch;
      if (typeof statusPatch.updatedAt === 'string') return statusPatch;
      const next = { ...statusPatch };
      if (typeof statusPatch.updatedAt === 'number' && Number.isFinite(statusPatch.updatedAt)) {
        next.updatedAt = new Date(statusPatch.updatedAt).toISOString();
      } else {
        delete next.updatedAt;
      }
      return next;
    })();
    const changesDetail = Object.keys(patch).some((key) =>
      !activityFieldNames.has(key),
    );
    if (changesDetail) invalidateSessionDetailRead(deviceId, sessionId);
    const deleted = patch.status === 'deleted';
    if (deleted) clearCachedMessages(deviceId, sessionId);
    if (deleted) {
      if (creationPreviews.get(sessionId)?.row.deviceLinkDeviceId === deviceId) {
        dropSessionOverlays(sessionId);
        actions.clearCreationPreview(sessionId);
      }
      emitRemoved(sessionId);
    }
    if (source !== 'snooze-receipt' &&
      (deleted || patch.status !== undefined || patch.snoozedUntil !== undefined || patch.snoozedAt !== undefined)) {
      const previous = shards.get(deviceId)?.sessions.find((row) => row.id === sessionId);
      const changesStatus = deleted || ((patch.status === 'active' || patch.status === 'archived') &&
        previous !== undefined && patch.status !== previous.status);
      const observesSnooze = patch.snoozedUntil !== undefined || patch.snoozedAt !== undefined;
      if (observesSnooze || changesStatus) {
        const snoozePush = source === 'host' && !changesStatus;
        updateSnoozeReceipts(deviceId, (id) => id === sessionId, { snoozePush });
        if (deleted || previous) {
          const pushed = patch as Partial<SnoozeFields>;
          protectSnoozeInOlderSnapshots(deviceId, sessionId, snoozePush && previous ? {
            deviceId, sessionId, epoch: actions.getDeviceLifecycleEpoch(deviceId),
            source: 'push', state: 'ready', writeFinished: true,
            expected: {
              snoozedUntil: pushed.snoozedUntil === undefined ? previous.snoozedUntil : pushed.snoozedUntil,
              snoozedAt: pushed.snoozedAt === undefined ? previous.snoozedAt : pushed.snoozedAt,
            },
          } : undefined);
        }
      }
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
      else if (explicitRemovalCleared || bootstrapStateChanged || initialDiscoveryChanged) subs.forEach(fn => fn());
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

  beginSnoozeSnapshot(deviceId: string): SnoozeSnapshot {
    const snapshot = trackSnoozeRead(deviceId);
    return {
      protects: (sessionId) => snapshot.fences.has(sessionId) ||
        hasUnacknowledgedSnooze(deviceId, sessionId),
      observe: (sessionId, observed) => observeOverlappingSnoozeRead(snapshot, sessionId, observed),
      release: () => releaseSnoozeRead(snapshot),
    };
  },

  captureSnoozeReceipt(deviceId: string, sessionId: string): {
    apply: (fields: SnoozeFields) => Promise<void>;
    release: () => void;
  } {
    const mirrored = () => shards.get(deviceId)?.sessions.find((session) => session.id === sessionId);
    const receipt: SnoozeFence = {
      deviceId,
      sessionId,
      epoch: actions.getDeviceLifecycleEpoch(deviceId),
      source: 'write',
      state: mirrored() ? 'pending' : 'superseded',
      writeFinished: false,
    };
    snoozeFences.add(receipt);
    return {
      apply: async (fields) => {
        if (!isCurrentSnoozeFence(receipt)) return;
        const current = mirrored();
        if (!current) return;
        const sawPush = receipt.state === 'conflicted';
        updateSnoozeReceipts(deviceId, (id) => id === sessionId, { before: receipt });
        protectSnoozeInOlderSnapshots(deviceId, sessionId, receipt);
        receipt.state = 'ready';
        receipt.expected = fields;
        if (sawPush) {
          invalidateSessionDetailRead(deviceId, sessionId);
          if (!sameSnooze(current, fields)) {
            await reconcileSnooze(receipt);
            return;
          }
        } else {
          actions.applyPatch(deviceId, sessionId, fields, 'snooze-receipt');
        }
        reconcileSnoozeConflict(receipt, receipt.observation);
      },
      release: () => {
        const failed = isUnacknowledgedSnooze(receipt, deviceId, sessionId);
        receipt.writeFinished = true;
        const observed = receipt.unconfirmedOnFailure;
        if (failed && observed) {
          const pending = observePendingSnoozeWrites(deviceId, sessionId, observed, 'overlap');
          const current = mirrored();
          if (!pending && current && hasSnoozeConflict(observed, current)) {
            receipt.state = 'ready';
            void reconcileSnooze(receipt);
          }
        }
        forgetSnoozeFence(receipt);
      },
    };
  },

  async readSessionDetail(
    deviceId: string, sessionId: string,
    load = () => window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [sessionId]) as Promise<Session | null>,
  ) {
    const isCurrent = actions.captureSessionRead(deviceId, sessionId);
    const owner = getDataOwnerGeneration();
    const epoch = detailDeviceEpoch.get(deviceId);
    const read = trackSnoozeRead(deviceId, { sessionId, kind: 'detail' });
    const observe = (detail: Session | null | undefined, missing = false) => {
      if (!isDataOwnerGenerationCurrent(owner) || !pendingSnoozeReads.has(read) || detailDeviceEpoch.get(deviceId) !== epoch ||
        !(read.fences.has(sessionId) || hasUnacknowledgedSnooze(deviceId, sessionId))) return;
      const current = actions.getDeviceSessions(deviceId).find((row) => row.id === sessionId);
      if (current) observeOverlappingSnoozeDetail(read, current, detail, missing);
    };
    try {
      const value = await load();
      observe(value);
      return { value, isCurrent };
    } catch (error) {
      if (isMissingSnoozeDetail(error)) observe(undefined, true);
      throw error;
    } finally {
      releaseSnoozeRead(read);
    }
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
      !hasUnacknowledgedSnooze(deviceId, sessionId) &&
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
    const explicitRemovalCleared = explicitlyRemovedDevices.delete(deviceId);
    if (pinnedOrigins.get(sessionId) === deviceId) {
      if (explicitRemovalCleared) subs.forEach((fn) => fn());
      return;
    }
    pinnedOrigins.set(sessionId, deviceId);
    recompute();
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

export function useRemoteProjectSessionById(sessionId: string | undefined): Session | null {
  const getSnapshot = useCallback((): Session | null => {
    if (!sessionId) return null;
    return actions.getVisibleMergedRemoteSessions().find((s) => s.id === sessionId) ?? null;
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

export function useRemoteFailedScheduleRows(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => failedScheduleRows, () => failedScheduleRows);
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
