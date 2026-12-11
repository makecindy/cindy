import { MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS } from '@cindy/maker-shared/agent-task';
import { remoteProjectAliases } from './remoteProjectAliases';
import { projectAliasesForSessionList } from '@cindy/maker-shared/project-alias-sync';

import { projectScheduleSidebarIndex } from '../scheduler/lib/projectScheduleSidebarIndex';
import { parseScheduleBindings } from '../scheduler/lib/scheduleBindingIndex';
import type { ScheduleSidebarIndexSnapshot } from '../scheduler/lib/scheduleSidebarIndexRuns';
import { isTeammateTaskSession } from '../../../shared/sessionSource';
import {
  coerceCachedSession,
  MAX_CACHED_DEVICES,
  MAX_CACHED_SESSIONS_PER_DEVICE,
  sessionListActivityTime,
} from '../../../shared/mirrorCacheSessionList';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';
import { readSessionBatch, isSessionListRow as isRemoteSessionListSession } from '@/lib/sessionBatchRead';
import { remoteProjectsStore, type RemoteSessionStatus } from './remoteProjectsStore';
import {
  hasRemoteSessionActivityToReconcile,
  reconcileRemoteLegacyErrorTurn,
  reconcileRemoteSessionActivityWithHostPhase,
  removeRemoteSessionActivityEntry,
  snapshotRemoteSessionActivityPushSeqs,
  type RemoteHostActivityPhase,
} from './remoteSessionActivityStore';
import { unresponsiveDevicesStore } from './unresponsiveDevicesStore';
import type { CachedDeviceSessionsSnapshot } from './mirrorCacheClient';

const log = createLogger('device-link-refresh');

export function collectSessionListSnapshot(): CachedDeviceSessionsSnapshot[] {
  const snapshots = remoteProjectAliases.getSnapshot();
  const devices: CachedDeviceSessionsSnapshot[] = [];
  for (const deviceId of remoteProjectsStore.getAllDeviceIds()) {
    const byId = new Map<string, Session>();
    for (const session of remoteProjectsStore.getDeviceSessions(deviceId)) {
      if (typeof session?.id !== 'string' || !session.id) continue;
      if (session.status !== 'active' && session.status !== 'archived') continue;
      byId.set(session.id, session);
    }
    const topSessions = [...byId.values()]
      .sort((a, b) => sessionListActivityTime(b) - sessionListActivityTime(a))
      .slice(0, MAX_CACHED_SESSIONS_PER_DEVICE);
    if (topSessions.length === 0) continue;
    const projectAliases = projectAliasesForSessionList(snapshots.get(deviceId), topSessions);
    const sessions: Session[] = [];
    for (const raw of topSessions) {
      const coerced = coerceCachedSession(raw);
      if (coerced) sessions.push(coerced as unknown as Session);
    }
    if (sessions.length === 0) continue;
    devices.push({
      deviceId,
      deviceName: remoteProjectsStore.getDeviceName(deviceId) ?? deviceId,
      sessions,
      ...(projectAliases ? { projectAliases } : {}),
    });
  }
  return devices
    .sort((a, b) => sessionListActivityTime(b.sessions[0]) - sessionListActivityTime(a.sessions[0]))
    .slice(0, MAX_CACHED_DEVICES);
}

const LIST_LIMIT = 200;

const ARCHIVED_LIST_LIMIT = 1000;

const MISSING_STATUS_PROBE_LIMIT = 8;

const DEFAULT_MAX_ATTEMPTS = 6;

const MAX_TIMEOUT_ATTEMPTS = 2;

const INTERACTIVE_SCHEDULE_READ_MAX_ATTEMPTS = 3;

const SLOW_TRANSIENT_MARKERS = [
  'DEVICE_LINK_TIMEOUT',
  'expired before dispatch',
  'expired before session dispatch',
  'expired before socket write',
  'timed out before socket write',
] as const;

function isSlowTransientError(message: string): boolean {
  return SLOW_TRANSIENT_MARKERS.some((marker) => message.includes(marker));
}

const PERMANENT_MARKERS = ['REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED'] as const;

const UNSUPPORTED_CHANNEL_BACKOFF_MS = 10 * 60_000;
const unsupportedChannelsByDevice = new Map<string, { lifecycleEpoch: number; at: number }>();

function unsupportedChannelKey(deviceId: string, channel: string): string {
  return `${deviceId}\0${channel}`;
}

function isRemoteChannelBackedOff(deviceId: string, channel: string, lifecycleEpoch: number): boolean {
  const key = unsupportedChannelKey(deviceId, channel);
  const entry = unsupportedChannelsByDevice.get(key);
  if (!entry) return false;
  if (entry.lifecycleEpoch !== lifecycleEpoch || Date.now() - entry.at >= UNSUPPORTED_CHANNEL_BACKOFF_MS) {
    unsupportedChannelsByDevice.delete(key);
    return false;
  }
  return true;
}

function markRemoteChannelUnsupported(deviceId: string, channel: string, lifecycleEpoch: number): void {
  unsupportedChannelsByDevice.set(unsupportedChannelKey(deviceId, channel), {
    lifecycleEpoch,
    at: Date.now(),
  });
}

const ACCESS_REVOKED_MARKER = 'DEVICE_LINK_ACCESS_REVOKED';

export function isTransientRemoteError(message: string): boolean {
  if (PERMANENT_MARKERS.some((m) => message.includes(m))) return false;
  return MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS.some((m) => message.includes(m));
}

function parseRemoteSessionList(value: unknown, expectedStatus: RemoteSessionStatus): Session[] {
  if (
    !Array.isArray(value) ||
    !value.every((session) => isRemoteSessionListSession(session, expectedStatus))
  ) {
    throw new Error('Invalid remote sessions response');
  }
  return value as unknown as Session[];
}

async function readRemoteTeammateTasks(
  deviceId: string, status: RemoteSessionStatus, limit: number, current: () => boolean,
): Promise<Session[]> {
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  if (isRemoteChannelBackedOff(deviceId, 'local-db:history:query', lifecycleEpoch)) return [];
  const links = new Map<string, NonNullable<Session['companion']>>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      if (!current()) return [];
      const response = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:history:query', [{
        tool: 'list_sessions', args: { source: 'bot', time_field: 'activity', limit: 200, ...(cursor ? { cursor } : {}) },
      }]) as { ok?: boolean; sessions?: Array<{ id?: unknown; status?: unknown; source?: unknown; companion?: Session['companion'] }>; hasMore?: boolean; nextCursor?: string };
      if (!current() || response?.ok !== true || !Array.isArray(response.sessions)) return [];
      for (const row of response.sessions) {
        if (typeof row.id === 'string' && row.status === status && isTeammateTaskSession(row)
          && typeof row.companion?.id === 'string') links.set(row.id, row.companion);
      }
      if (!response.hasMore || links.size >= limit) break;
      if (!response.nextCursor || cursors.has(response.nextCursor)) return [];
      cursor = response.nextCursor;
      cursors.add(cursor);
    } while (current());
    if (!current() || links.size === 0) return [];
    const rows = await readSessionBatch([...links.keys()].slice(0, limit), deviceId);
    if (!current()) return [];
    return rows.flatMap(({ sessionId, value }) => value && value.source === 'bot' && value.status === status
      ? [{ ...value, companion: links.get(sessionId)! }] : []);
  } catch (error) {
    if (String(error).includes(ACCESS_REVOKED_MARKER)) throw error;
    if (extractRemoteOptionalReadMiss(error, 'local-db:history:query') !== null) {
      markRemoteChannelUnsupported(deviceId, 'local-db:history:query', lifecycleEpoch);
    }
    return [];
  }
}

function backoffMs(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 3000);
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface RefreshOptions {
  scope?: 'sessions' | 'schedule' | 'both';
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  snapshotMode?: 'replace' | 'merge';
  status?: RemoteSessionStatus;
  coalescingMode?: 'strong' | 'weak';
  background?: boolean;
}

export type RefreshResult = 'ok' | 'revoked' | 'superseded' | 'gave-up';

type RemoteScheduleIndex = ReturnType<typeof projectScheduleSidebarIndex>;

interface RefreshTask {
  promise: Promise<RefreshResult>;
  lifecycleEpoch: number;
  rerun: boolean;
  rerunEpoch?: number;
  name?: string;
  opts: RefreshOptions;
}

type ScheduleRefreshOptions = Pick<RefreshOptions, 'sleep' | 'maxAttempts' | 'coalescingMode'> & {
  tolerateIndexFailure?: boolean;
  includeBindings?: boolean;
  background?: boolean;
  maxTimeoutAttempts?: number;
};

interface ScheduleRefreshOutcome {
  result: RefreshResult;
  index?: RemoteScheduleIndex;
  error?: unknown;
  failure?: 'optional-index';
}

interface ScheduleRefreshTask {
  promise: Promise<ScheduleRefreshOutcome>;
  lifecycleEpoch: number;
  rerun: boolean;
  rerunEpoch?: number;
  opts: ScheduleRefreshOptions;
}

const refreshTasks = new Map<string, RefreshTask>();
const scheduleRefreshTasks = new Map<string, ScheduleRefreshTask>();

let scheduleIndexReadSeq = 0;
const lastScheduleIndexRead = new Map<string, { seq: number; startedAt: number }>();

export function remoteScheduleIndexLastRead(deviceId: string): { seq: number; startedAt: number } | undefined {
  return lastScheduleIndexRead.get(deviceId);
}

export function remoteScheduleIndexReadSeq(): number {
  return scheduleIndexReadSeq;
}

function refreshTaskKey(deviceId: string, status: RemoteSessionStatus): string {
  return `${deviceId}\u0000${status}`;
}

const missingStatusProbeQueues = new Map<string, string[]>();

function reconcileMissingStatusProbeQueue(
  queueKey: string,
  missingSessionIds: readonly string[],
): string[] {
  if (missingSessionIds.length === 0) {
    missingStatusProbeQueues.delete(queueKey);
    return [];
  }
  const missingIds = new Set(missingSessionIds);
  const previous = missingStatusProbeQueues.get(queueKey) ?? [];
  const queuedIds = new Set<string>();
  const queue: string[] = [];
  for (const sessionId of previous) {
    if (!missingIds.has(sessionId) || queuedIds.has(sessionId)) continue;
    queuedIds.add(sessionId);
    queue.push(sessionId);
  }
  for (const sessionId of missingSessionIds) {
    if (queuedIds.has(sessionId)) continue;
    queuedIds.add(sessionId);
    queue.push(sessionId);
  }
  missingStatusProbeQueues.set(queueKey, queue);
  return queue;
}

export async function readRemoteScheduleIndex(
  deviceId: string,
  scheduling?: { background?: boolean },
) {
  const raw = scheduling?.background === undefined
    ? await window.electronAPI.deviceLink.invoke(deviceId, 'maker:schedule:list-sidebar-index-runs', [])
    : await window.electronAPI.deviceLink.invoke(
        deviceId,
        'maker:schedule:list-sidebar-index-runs',
        [],
        { background: scheduling.background },
      );
  const snapshot = raw as Partial<ScheduleSidebarIndexSnapshot> | null;
  if (!Array.isArray(snapshot?.runs)) throw new Error('Invalid remote schedule index');
  return projectScheduleSidebarIndex(snapshot.runs);
}

export type ReadAndSyncRemoteScheduleIndexResult =
  | { status: 'ok'; index: RemoteScheduleIndex }
  | { status: 'superseded' };

export async function readAndSyncRemoteScheduleIndex(
  deviceId: string,
): Promise<ReadAndSyncRemoteScheduleIndexResult> {
  if (unresponsiveDevicesStore.has(deviceId)) {
    throw new Error('DEVICE_UNRESPONSIVE');
  }
  const readOnce = () =>
    refreshRemoteDeviceSchedule(deviceId, {
      includeBindings: false,
      maxAttempts: INTERACTIVE_SCHEDULE_READ_MAX_ATTEMPTS,
      maxTimeoutAttempts: 1,
      tolerateIndexFailure: false,
      background: false,
    });
  let outcome = await readOnce();
  if (outcome.result === 'superseded' && remoteProjectsStore.getDeviceIds().includes(deviceId)) {
    outcome = await readOnce();
  }
  if (outcome.result === 'ok' && outcome.index) {
    return { status: 'ok', index: outcome.index };
  }
  if (outcome.result === 'superseded') {
    return { status: 'superseded' };
  }
  if (outcome.error !== undefined) throw outcome.error;
  throw new Error(
    outcome.result === 'revoked' ? `[${ACCESS_REVOKED_MARKER}]` : 'DEVICE_UNRESPONSIVE',
  );
}

export async function refreshRemoteDeviceSessions(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  if (opts.scope === 'schedule') {
    return (await refreshRemoteScheduleMirror(deviceId, opts)).result;
  }
  if (opts.scope !== 'both') {
    return refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
  }
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const sessionsResult = await refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
  if (sessionsResult !== 'ok') return sessionsResult;
  if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch) return 'superseded';
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  const scheduleOutcome = await refreshRemoteDeviceSchedule(deviceId, {
    sleep: opts.sleep,
    maxAttempts: opts.maxAttempts,
    coalescingMode: opts.coalescingMode,
    tolerateIndexFailure: true,
    includeBindings: true,
  });
  if (scheduleOutcome.result === 'revoked' || scheduleOutcome.result === 'superseded') return scheduleOutcome.result;
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  return scheduleOutcome.failure === 'optional-index' ? 'ok' : scheduleOutcome.result;
}

async function refreshRemoteDeviceSessionsOnly(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
  const status = opts.status ?? 'active';
  const taskKey = refreshTaskKey(deviceId, status);
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const existing = refreshTasks.get(taskKey);
  if (existing) {
    if (existing.lifecycleEpoch !== lifecycleEpoch) {
      await existing.promise;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return 'superseded';
      return refreshRemoteDeviceSessionsOnly(deviceId, name, opts);
    }
    const requestedSnapshotMode = opts.snapshotMode ?? 'merge';
    if (opts.coalescingMode === 'weak') return existing.promise;

    existing.rerun = true;
    existing.name = name ?? existing.name;
    existing.opts = {
      ...existing.opts,
      ...opts,
      scope: 'sessions',
      snapshotMode:
        (existing.opts.snapshotMode ?? 'merge') === 'replace' || requestedSnapshotMode === 'replace'
          ? 'replace'
          : 'merge',
      coalescingMode: undefined,
    };
    existing.rerunEpoch = remoteProjectsStore.nextSnapshotEpoch(deviceId, status);
    return existing.promise;
  }

  const task: RefreshTask = {
    promise: Promise.resolve('gave-up'),
    lifecycleEpoch,
    rerun: false,
    name,
    opts: { ...opts, scope: 'sessions' },
  };
  refreshTasks.set(taskKey, task);
  task.promise = drainRefreshTask(deviceId, taskKey, task);
  return task.promise;
}

async function drainRefreshTask(
  deviceId: string,
  taskKey: string,
  task: RefreshTask,
): Promise<RefreshResult> {
  let result: RefreshResult = 'gave-up';
  try {
    do {
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== task.lifecycleEpoch)
        return 'superseded';
      task.rerun = false;
      result = await runRefreshRemoteDeviceSessions(deviceId, task.name, task.opts);
      if (result === 'revoked') return result;
      if (
        task.rerun &&
        task.rerunEpoch !== undefined &&
        !remoteProjectsStore.isLatestSnapshotEpoch(deviceId, task.rerunEpoch, task.opts.status ?? 'active')
      ) {
        return 'superseded';
      }
    } while (task.rerun);
    return result;
  } finally {
    if (refreshTasks.get(taskKey) === task) refreshTasks.delete(taskKey);
  }
}

export function refreshRemoteScheduleMirror(
  deviceId: string,
  opts: Pick<RefreshOptions, 'sleep' | 'maxAttempts' | 'coalescingMode'> & {
    background?: boolean;
    includeBindings?: boolean;
    maxTimeoutAttempts?: number;
  } = {},
): Promise<ScheduleRefreshOutcome> {
  return refreshRemoteDeviceSchedule(deviceId, opts);
}

async function refreshRemoteDeviceSchedule(
  deviceId: string,
  opts: ScheduleRefreshOptions = {},
): Promise<ScheduleRefreshOutcome> {
  if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
  const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
  const existing = scheduleRefreshTasks.get(deviceId);
  if (existing) {
    if (existing.lifecycleEpoch !== lifecycleEpoch) {
      await existing.promise;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return { result: 'superseded' };
      return refreshRemoteDeviceSchedule(deviceId, opts);
    }
    const prevAttempts = existing.opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const nextAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const prevTimeoutAttempts = existing.opts.maxTimeoutAttempts ?? MAX_TIMEOUT_ATTEMPTS;
    const nextTimeoutAttempts = opts.maxTimeoutAttempts ?? MAX_TIMEOUT_ATTEMPTS;
    const priorityOf = (background: boolean | undefined) =>
      background === false ? 2 : background === true ? 0 : 1;
    const existingPriority = priorityOf(existing.opts.background);
    const nextPriority = priorityOf(opts.background);
    const mergedPriority = Math.max(existingPriority, nextPriority);
    const useNextBudgets = nextPriority > existingPriority;
    const samePriority = existingPriority === nextPriority;
    const mergedAttempts = samePriority
      ? (mergedPriority === 2 ? Math.min(prevAttempts, nextAttempts) : Math.max(prevAttempts, nextAttempts))
      : useNextBudgets ? nextAttempts : prevAttempts;
    const mergedTimeoutAttempts = samePriority
      ? (mergedPriority === 2
        ? Math.min(prevTimeoutAttempts, nextTimeoutAttempts)
        : Math.max(prevTimeoutAttempts, nextTimeoutAttempts))
      : useNextBudgets ? nextTimeoutAttempts : prevTimeoutAttempts;
    const prevBindings = existing.opts.includeBindings ?? true;
    const nextBindings = opts.includeBindings ?? true;
    const mergedBindings = prevBindings || nextBindings;
    if (opts.coalescingMode === 'weak') {
      const coversRequest =
        (opts.includeBindings === false || existing.opts.includeBindings !== false) &&
        (opts.tolerateIndexFailure || !existing.opts.tolerateIndexFailure) &&
        (opts.background !== false || existing.opts.background === false) &&
        prevAttempts >= nextAttempts &&
        prevTimeoutAttempts >= nextTimeoutAttempts;
      if (coversRequest) return existing.promise;
      const outcome = await existing.promise;
      if (outcome.result === 'revoked' || outcome.result === 'superseded') return outcome;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return { result: 'superseded' };
      return refreshRemoteDeviceSchedule(deviceId, opts);
    }

    if (nextBindings && !prevBindings) {
      const outcome = await existing.promise;
      if (outcome.result === 'revoked' || outcome.result === 'superseded') return outcome;
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== lifecycleEpoch)
        return { result: 'superseded' };
      return refreshRemoteDeviceSchedule(deviceId, opts);
    }

    existing.rerun = true;
    Object.assign(existing.opts, {
      sleep: opts.sleep ?? existing.opts.sleep,
      maxAttempts: mergedAttempts,
      maxTimeoutAttempts: mergedTimeoutAttempts,
      background: mergedPriority === 2 ? false : mergedPriority === 1 ? undefined : true,
      coalescingMode: undefined,
      tolerateIndexFailure: Boolean(existing.opts.tolerateIndexFailure && opts.tolerateIndexFailure),
      includeBindings: mergedBindings,
    });
    existing.rerunEpoch = remoteProjectsStore.nextScheduleSnapshotEpoch(deviceId);
    return existing.promise;
  }

  const task: ScheduleRefreshTask = {
    promise: Promise.resolve({ result: 'gave-up' }),
    lifecycleEpoch,
    rerun: false,
    opts: { ...opts },
  };
  scheduleRefreshTasks.set(deviceId, task);
  task.promise = drainScheduleRefreshTask(deviceId, task);
  return task.promise;
}

async function drainScheduleRefreshTask(
  deviceId: string,
  task: ScheduleRefreshTask,
): Promise<ScheduleRefreshOutcome> {
  let outcome: ScheduleRefreshOutcome = { result: 'gave-up' };
  try {
    do {
      if (remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) !== task.lifecycleEpoch)
        return { result: 'superseded' };
      task.rerun = false;
      outcome = await runRefreshRemoteDeviceSchedule(deviceId, task.opts);
      if (outcome.result === 'revoked') return outcome;
      if (
        task.rerun &&
        task.rerunEpoch !== undefined &&
        !remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, task.rerunEpoch)
      ) {
        return { result: 'superseded' };
      }
    } while (task.rerun);
    return outcome;
  } finally {
    if (scheduleRefreshTasks.get(deviceId) === task) scheduleRefreshTasks.delete(deviceId);
  }
}

async function probeMissingSessionStatuses(
  deviceId: string,
  epoch: number,
  missingSessionIds: readonly string[],
  status: RemoteSessionStatus,
): Promise<void> {
  const queueKey = refreshTaskKey(deviceId, status);
  const queue = reconcileMissingStatusProbeQueue(queueKey, missingSessionIds);
  if (queue.length === 0) return;
  const count = Math.min(MISSING_STATUS_PROBE_LIMIT, queue.length);
  const candidates = queue.slice(0, count);
  const snapshots = new Map(
    remoteProjectsStore.getDeviceSessions(deviceId).map((session) => [session.id, session]),
  );
  const results = await readSessionBatch(candidates, deviceId);
  if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return;
  const terminalIds = new Set<string>();
  for (const result of results) {
    const current = remoteProjectsStore
      .getDeviceSessions(deviceId)
      .find((session) => session.id === result.sessionId);
    if (current !== snapshots.get(result.sessionId)) continue;
    if (result.errorCode === 'NOT_FOUND') {
      terminalIds.add(result.sessionId);
      remoteProjectsStore.applyPatch(deviceId, result.sessionId, { status: 'deleted' });
      removeRemoteSessionActivityEntry(result.sessionId, deviceId);
      continue;
    }
    if (!result.value || typeof result.value !== 'object') continue;
    const session = result.value as Partial<Session>;
    if (session.id !== result.sessionId) continue;
    if (session.status === 'deleted' || (status === 'active' && session.status === 'archived')) {
      terminalIds.add(result.sessionId);
      remoteProjectsStore.applyPatch(deviceId, result.sessionId, {
        status: session.status,
        updatedAt: session.updatedAt,
      });
      removeRemoteSessionActivityEntry(result.sessionId, deviceId);
      continue;
    }
    if (session.status !== status) terminalIds.add(result.sessionId);
    remoteProjectsStore.applyPatch(deviceId, result.sessionId, { ...session });
  }
  const nextQueue = [
    ...queue.slice(count),
    ...candidates.filter((sessionId) => !terminalIds.has(sessionId)),
  ];
  if (nextQueue.length === 0) {
    missingStatusProbeQueues.delete(queueKey);
  } else {
    missingStatusProbeQueues.set(queueKey, nextQueue);
  }
}

const phaseReadSeqByDevice = new Map<string, number>();

const visibleSessionIdsByDevice = new Map<string, ReadonlySet<string>>();

const NO_VISIBLE_SESSION_IDS: ReadonlySet<string> = new Set();

async function reconcileRemoteSessionActivity(deviceId: string, isCurrent: () => boolean): Promise<void> {
  if (!hasRemoteSessionActivityToReconcile(deviceId)) return;
  const readSeq = (phaseReadSeqByDevice.get(deviceId) ?? 0) + 1;
  phaseReadSeqByDevice.set(deviceId, readSeq);
  const stillLatest = () => isCurrent() && phaseReadSeqByDevice.get(deviceId) === readSeq;
  const pushSeqsAtRequest = snapshotRemoteSessionActivityPushSeqs(deviceId);
  let rows: unknown;
  try {
    rows = await window.electronAPI.deviceLink.invoke(
      deviceId,
      'maker:list-active',
      [{ summary: true, snapshotVersion: 2 }],
      { background: true },
    );
  } catch (error) {
    if (String(error).includes(ACCESS_REVOKED_MARKER)) throw error;
    return;
  }
  if (!stillLatest()) return;
  const sessions = Array.isArray(rows)
    ? rows
    : rows && typeof rows === 'object' && Array.isArray((rows as { sessions?: unknown }).sessions)
      ? (rows as { sessions: unknown[] }).sessions
      : [];
  const completeSnapshot = !Array.isArray(rows)
    && rows !== null
    && typeof rows === 'object'
    && (rows as { format?: unknown }).format === 'active-sessions-v2'
    && Array.isArray((rows as { sessions?: unknown }).sessions);
  const hostActivity = new Map<string, RemoteHostActivityPhase | undefined>();
  let phasedRows = 0;
  for (const row of sessions) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    if (typeof item.sessionId !== 'string' || !item.sessionId) continue;
    if (typeof item.activityPhase !== 'string') {
      hostActivity.set(item.sessionId, undefined);
      continue;
    }
    phasedRows += 1;
    hostActivity.set(item.sessionId, {
      phase: item.activityPhase,
      attention: item.activityAttention === true,
      lastActivityAtMs: typeof item.activityLastActivityAtMs === 'number' ? item.activityLastActivityAtMs : undefined,
      startedAtMs: typeof item.activityStartedAtMs === 'number' ? item.activityStartedAtMs : undefined,
    });
  }
  const absentMeansInactive = completeSnapshot && (hostActivity.size === 0 || phasedRows > 0);
  if (hostActivity.size === 0 && !absentMeansInactive) return;
  const coveredSessionIds = visibleSessionIdsByDevice.get(deviceId) ?? NO_VISIBLE_SESSION_IDS;
  reconcileRemoteSessionActivityWithHostPhase(
    deviceId, hostActivity, pushSeqsAtRequest, absentMeansInactive, coveredSessionIds,
  );
}

async function runRefreshRemoteDeviceSessions(
  deviceId: string,
  name?: string,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  const sleep = opts.sleep ?? realSleep;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const status = opts.status ?? 'active';
  const listLimit = status === 'archived' ? ARCHIVED_LIST_LIMIT : LIST_LIMIT;
  const deviceName = name ?? remoteProjectsStore.getDeviceName(deviceId) ?? deviceId;
  const epoch = remoteProjectsStore.nextSnapshotEpoch(deviceId, status);
  let timeoutAttempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (unresponsiveDevicesStore.has(deviceId)) return 'gave-up';
    if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return 'superseded';
    try {
      if (opts.scope !== 'schedule') {
        const value = await window.electronAPI.deviceLink.invoke(
          deviceId,
          'local-db:sessions:list',
          [
            listLimit,
            status,
            {
              includePinned: true,
              ...(opts.coalescingMode === 'weak' ? {} : { fresh: true }),
            },
          ],
          { background: status === 'archived' || opts.coalescingMode === 'weak' },
        );
        if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status))
          return 'superseded';
        const ordinary = parseRemoteSessionList(value, status);
        if (status === 'active') {
          visibleSessionIdsByDevice.set(deviceId, new Set(ordinary.map((session) => session.id)));
        }
        remoteProjectsStore.mergeDeviceSessions(deviceId, deviceName, ordinary, status);
        if (status === 'active') {
          for (const session of ordinary) reconcileRemoteLegacyErrorTurn(deviceId, session);
        }
        const teammateTasks = await readRemoteTeammateTasks(deviceId, status, listLimit,
          () => remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status));
        if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) return 'superseded';
        const sessions = [...new Map([...teammateTasks, ...ordinary].map(session => [session.id, session])).values()];
        const incomingIds = new Set(sessions.map((session) => session.id));
        const missingSessions = remoteProjectsStore
          .getDeviceSessions(deviceId, status)
          .filter((session) => !incomingIds.has(session.id));
        const missingCompanionIds = missingSessions
          .filter((session) => session.source === 'bot')
          .map((session) => session.id);
        if ((opts.snapshotMode ?? 'merge') === 'merge') {
          const missingSessionIds = missingSessions.map((session) => session.id);
          if (status === 'archived' || sessions.length < LIST_LIMIT) {
            if (status === 'active') {
              for (const session of missingSessions) {
                if (session.source !== 'bot')
                  removeRemoteSessionActivityEntry(session.id, deviceId);
              }
            }
            remoteProjectsStore.setDeviceSessions(deviceId, deviceName, sessions, status, ordinary.length < listLimit);
            await probeMissingSessionStatuses(deviceId, epoch, missingCompanionIds, status);
          } else {
            remoteProjectsStore.mergeDeviceSessions(deviceId, deviceName, sessions, status);
            if (status === 'active') {
              await probeMissingSessionStatuses(deviceId, epoch, missingSessionIds, status);
            }
          }
        } else {
          remoteProjectsStore.setDeviceSessions(deviceId, deviceName, sessions, status, ordinary.length < listLimit);
          await probeMissingSessionStatuses(deviceId, epoch, missingCompanionIds, status);
        }
        await reconcileRemoteSessionActivity(deviceId, () =>
          remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status));
      }
      return remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)
        ? 'ok'
        : 'superseded';
    } catch (err) {
      if (!remoteProjectsStore.isLatestSnapshotEpoch(deviceId, epoch, status)) {
        return 'superseded';
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes(ACCESS_REVOKED_MARKER)) {
        log.debug(`refreshRemoteDeviceSessions access revoked for ${deviceId.slice(0, 8)}`);
        return 'revoked';
      }
      if (isSlowTransientError(message)) timeoutAttempts++;
      const canRetry =
        attempt < maxAttempts - 1 &&
        timeoutAttempts < MAX_TIMEOUT_ATTEMPTS &&
        isTransientRemoteError(message);
      if (!canRetry) {
        log.debug(`refreshRemoteDeviceSessions gave up for ${deviceId.slice(0, 8)}`, err);
        return 'gave-up';
      }
      log.debug(
        `refreshRemoteDeviceSessions transient for ${deviceId.slice(0, 8)} (attempt ${attempt + 1}/${maxAttempts}), retrying`,
        message,
      );
      await sleep(backoffMs(attempt));
    }
  }
  return 'gave-up';
}

function scheduleDeviceFailure(error: unknown): 'revoked' | 'gave-up' | undefined {
  const code = extractIpcError(error)?.code;
  if (code === ACCESS_REVOKED_MARKER || String(error).includes(ACCESS_REVOKED_MARKER)) return 'revoked';
  if (code === 'DEVICE_LINK_DEVICE_UNRESPONSIVE') return 'gave-up';
  return undefined;
}

async function runRefreshRemoteDeviceSchedule(
  deviceId: string,
  opts: ScheduleRefreshOptions = {},
): Promise<ScheduleRefreshOutcome> {
  const sleep = opts.sleep ?? realSleep;
  const includeBindings = opts.includeBindings !== false;
  const epoch = remoteProjectsStore.nextScheduleSnapshotEpoch(deviceId);
  let timeoutAttempts = 0;

  for (let attempt = 0; attempt < (opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS); attempt++) {
    if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
    if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
      return { result: 'superseded' };
    let optionalIndexFailure = false;
    try {
      const lifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
      let scheduleIndexError: unknown;
      let committedIndex: RemoteScheduleIndex | undefined;
      if (isRemoteChannelBackedOff(deviceId, 'maker:schedule:list-sidebar-index-runs', lifecycleEpoch)) {
        scheduleIndexError = new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] cached unsupported');
      } else {
        const pendingIndex = remoteProjectsStore.beginDeviceScheduleIndexRead(deviceId);
        try {
          const indexRead = { seq: ++scheduleIndexReadSeq, startedAt: Date.now() };
          const index = await readRemoteScheduleIndex(
            deviceId,
            opts.background !== undefined ? { background: opts.background } : undefined,
          );
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          if (!pendingIndex.commit(index)) return { result: 'superseded' };
          committedIndex = index;
          if (indexRead.seq > (lastScheduleIndexRead.get(deviceId)?.seq ?? 0)) {
            lastScheduleIndexRead.set(deviceId, indexRead);
          }
        } catch (error) {
          if (scheduleDeviceFailure(error)) throw error;
          if (extractRemoteOptionalReadMiss(error, 'maker:schedule:list-sidebar-index-runs') !== null) {
            markRemoteChannelUnsupported(
              deviceId,
              'maker:schedule:list-sidebar-index-runs',
              lifecycleEpoch,
            );
          }
          scheduleIndexError = error;
          log.debug('remote schedule index unavailable');
        } finally {
          pendingIndex.release();
        }
      }
      if (
        includeBindings &&
        !isRemoteChannelBackedOff(deviceId, 'maker:schedule:list', lifecycleEpoch)
      ) {
        try {
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          if (unresponsiveDevicesStore.has(deviceId)) return { result: 'gave-up' };
          const raw = await window.electronAPI.deviceLink.invoke(
            deviceId, 'maker:schedule:list', [null, { sessionBindings: true }],
          );
          if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch))
            return { result: 'superseded' };
          remoteProjectsStore.setDeviceScheduleBindings(deviceId, parseScheduleBindings(raw));
        } catch (error) {
          if (scheduleDeviceFailure(error)) throw error;
          if (extractRemoteOptionalReadMiss(error, 'maker:schedule:list') !== null) {
            markRemoteChannelUnsupported(deviceId, 'maker:schedule:list', lifecycleEpoch);
          }
          log.debug('remote schedule bindings unavailable');
        }
      }
      if (scheduleIndexError && !opts.tolerateIndexFailure) {
        optionalIndexFailure = true;
        throw scheduleIndexError;
      }
      return remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch)
        ? { result: 'ok', index: committedIndex }
        : { result: 'superseded' };
    } catch (err) {
      if (!remoteProjectsStore.isLatestScheduleSnapshotEpoch(deviceId, epoch)) {
        return { result: 'superseded' };
      }
      const deviceFailure = scheduleDeviceFailure(err);
      if (deviceFailure) return { result: deviceFailure, error: err };
      const message = err instanceof Error ? err.message : String(err);
      if (isSlowTransientError(message)) timeoutAttempts++;
      const canRetry =
        attempt < (opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) - 1 &&
        timeoutAttempts < (opts.maxTimeoutAttempts ?? MAX_TIMEOUT_ATTEMPTS) &&
        isTransientRemoteError(message);
      if (!canRetry) {
        log.debug(`refreshRemoteDeviceSchedule gave up for ${deviceId.slice(0, 8)}`, err);
        return { result: 'gave-up', error: err, ...(optionalIndexFailure ? { failure: 'optional-index' } : {}) };
      }
      log.debug(
        `refreshRemoteDeviceSchedule transient for ${deviceId.slice(0, 8)} (attempt ${attempt + 1}/${opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS}), retrying`,
        message,
      );
      await sleep(backoffMs(attempt));
    }
  }
  return { result: 'gave-up' };
}
