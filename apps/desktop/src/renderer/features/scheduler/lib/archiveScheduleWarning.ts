import type { Schedule } from '@cindy/maker-scheduler';
import {
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  normalizeOrcaDeviceId,
  orcaLeadSessionKey,
  parseOrcaTeamWorkers,
  type OrcaBoundSessionRef,
  type OrcaRetainedWorkerProjection,
} from '@cindy/maker-shared/orca-team';
import { isSharedTaskPeer } from '@cindy/device-link';
import type { TFunction } from 'i18next';

import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { listRetainedWorkerProjections } from '@/features/cc-agent/hooks/workerProjectionStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { sessionsStore } from '@/lib/sessionsStore';

import {
  buildBindingMap,
  parseScheduleBindings,
  type ScheduleBinding,
} from './scheduleBindingIndex';
import {
  deleteScheduleOnDevice,
  getScheduleOnDevice,
  pauseScheduleOnDevice,
  resumeScheduleOnDevice,
} from './schedulerTransport';
import { schedulesStore } from './schedulesStore';

export interface ArchiveTarget {
  id: string;
  deviceLinkDeviceId?: string | null;
  orcaRole?: string | null;
}

export interface ActiveBoundSchedule {
  id: string;
  name: string;
  deviceId: string | null;
  targetSessionId?: string;
  deletable: boolean;
}

export const COLD_SCHEDULE_LOAD_WAIT_MS = 1500;

async function readLocalSchedules(strict = false) {
  const cached = schedulesStore.getSnapshot();
  const pending = schedulesStore.pendingRefresh() ?? (cached ? null : schedulesStore.ensure());
  if (!pending) return strict && schedulesStore.getError() ? null : cached;
  const fallback = strict ? null : cached;
  const timeout = new Promise<Schedule[] | null>((resolve) =>
    setTimeout(() => resolve(fallback), COLD_SCHEDULE_LOAD_WAIT_MS),
  );
  return Promise.race([pending.catch(() => fallback), timeout]);
}

async function readRemoteBindingsOnce(
  deviceId: string,
): Promise<readonly ScheduleBinding[] | null> {
  if (isSharedTaskPeer(deviceId)) return null;
  const timeout = new Promise<null>((resolve) =>
    setTimeout(() => resolve(null), COLD_SCHEDULE_LOAD_WAIT_MS),
  );
  const load = window.electronAPI.deviceLink
    .invoke(deviceId, 'maker:schedule:list', [null, { sessionBindings: true }])
    .then(parseScheduleBindings)
    .catch(() => null);
  return Promise.race([load, timeout]);
}

function collectRetainedOrcaWorkerProjections(): OrcaRetainedWorkerProjection[] {
  const projections: OrcaRetainedWorkerProjection[] = [];
  for (const [leadSessionId, snapshot] of listRetainedWorkerProjections()) {
    const leadDeviceId = remoteProjectsStore.getSessionDeviceId?.(leadSessionId) ?? null;
    const workers: OrcaBoundSessionRef[] = snapshot.workers.map((worker) =>
      worker.executionDevice
        ? { sessionId: worker.executionDevice.remoteSessionId, deviceId: worker.executionDevice.deviceId }
        : { sessionId: worker.sessionId, deviceId: leadDeviceId },
    );
    if (workers.length > 0) projections.push([leadSessionId, leadDeviceId, workers]);
  }
  return projections;
}

async function readLocalLeadWorkersOnce(
  leadSessionId: string,
  selfDeviceId: string | null,
): Promise<{ workers: OrcaBoundSessionRef[]; ok: boolean }> {
  const listWorkers = typeof window !== 'undefined'
    ? window.electronAPI?.localDb?.orcaWorkflows?.listWorkersByLead
    : undefined;
  if (!listWorkers) return { workers: [], ok: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race([
      listWorkers(leadSessionId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), COLD_SCHEDULE_LOAD_WAIT_MS);
      }),
    ]);
    if (!Array.isArray(rows)) return { workers: [], ok: false };
    return {
      ok: true,
      workers: rows.map((worker) => {
        const exec = (worker as { executionDevice?: { deviceId?: unknown; remoteSessionId?: unknown } })
          .executionDevice;
        return typeof exec?.deviceId === 'string' && typeof exec?.remoteSessionId === 'string'
          ? {
              sessionId: exec.remoteSessionId,
              deviceId: normalizeOrcaDeviceId(exec.deviceId, selfDeviceId),
            }
          : { sessionId: worker.sessionId, deviceId: null };
      }),
    };
  } catch {
    return { workers: [], ok: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readRemoteLeadWorkersOnce(
  deviceId: string,
  leadSessionId: string,
  selfDeviceId: string | null,
): Promise<{ workers: OrcaBoundSessionRef[]; ok: boolean }> {
  const invoke = typeof window !== 'undefined' ? window.electronAPI?.deviceLink?.invoke : undefined;
  if (!invoke || isSharedTaskPeer(deviceId)) return { workers: [], ok: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      invoke(deviceId, 'local-db:orca-workflows:list-workers-by-lead', [leadSessionId]),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), COLD_SCHEDULE_LOAD_WAIT_MS);
      }),
    ]);
    if (!Array.isArray(raw)) return { workers: [], ok: false };
    const workers = parseOrcaTeamWorkers(raw);
    return {
      ok: workers.length === raw.length && workers.every((worker, index) =>
        raw[index].executionDevice == null || worker.executionDevice != null,
      ),
      workers: workers.map((worker) =>
        worker.executionDevice
          ? {
              sessionId: worker.executionDevice.remoteSessionId,
              deviceId: normalizeOrcaDeviceId(worker.executionDevice.deviceId, selfDeviceId),
            }
          : { sessionId: worker.sessionId, deviceId },
      ),
    };
  } catch {
    return { workers: [], ok: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function expandTargetsWithOrcaWorkers(
  targets: readonly ArchiveTarget[],
  selfDeviceId: string | null,
): Promise<{
  refsByTarget: Map<ArchiveTarget, OrcaBoundSessionRef[]>;
  workersConfirmed: boolean;
}> {
  const localSessions = sessionsStore.getByFilter?.('active') ?? sessionsStore.getByFilter?.('all') ?? [];
  const remoteSessions = remoteProjectsStore.getVisibleMergedRemoteSessions?.() ?? [];
  const knownByKey = new Map<string, { orcaRole?: string | null }>();
  for (const session of localSessions) {
    knownByKey.set(orcaLeadSessionKey(session.id, null, selfDeviceId), session);
  }
  for (const session of remoteSessions) {
    knownByKey.set(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId, selfDeviceId), session);
  }
  const workerIndex = indexActiveOrcaWorkersByLead(
    [...localSessions, ...remoteSessions],
    {
      selfDeviceId,
      retainedProjections: collectRetainedOrcaWorkerProjections(),
    },
  );
  const leadWorkerReads = new Map<string, Promise<{ workers: OrcaBoundSessionRef[]; ok: boolean }>>();
  const refsByTarget = new Map<ArchiveTarget, OrcaBoundSessionRef[]>();

  for (const target of targets) {
    const normalizedDevice = normalizeOrcaDeviceId(target.deviceLinkDeviceId, selfDeviceId);
    const selfRef: OrcaBoundSessionRef = { sessionId: target.id, deviceId: normalizedDevice };
    const leadKey = orcaLeadSessionKey(target.id, normalizedDevice, selfDeviceId);
    const known = knownByKey.get(leadKey);
    const effectiveRole = target.orcaRole !== undefined ? target.orcaRole : known?.orcaRole;
    const refs: OrcaBoundSessionRef[] = [selfRef];
    if (effectiveRole === 'lead') {
      for (const worker of getActiveOrcaWorkersForLead(workerIndex, target, selfDeviceId)) {
        if (!refs.some((item) => item.sessionId === worker.sessionId && item.deviceId === worker.deviceId)) {
          refs.push(worker);
        }
      }
      if (!leadWorkerReads.has(leadKey)) {
        leadWorkerReads.set(
          leadKey,
          normalizedDevice === null
            ? readLocalLeadWorkersOnce(target.id, selfDeviceId)
            : readRemoteLeadWorkersOnce(normalizedDevice, target.id, selfDeviceId),
        );
      }
    }
    refsByTarget.set(target, refs);
  }

  let workersConfirmed = true;
  if (leadWorkerReads.size > 0) {
    const resolved = new Map<string, { workers: OrcaBoundSessionRef[]; ok: boolean }>(
      await Promise.all(
        [...leadWorkerReads.entries()].map(async ([leadKey, read]) => [leadKey, await read] as const),
      ),
    );
    for (const [target, refs] of refsByTarget) {
      const normalizedDevice = normalizeOrcaDeviceId(target.deviceLinkDeviceId, selfDeviceId);
      const entry = resolved.get(orcaLeadSessionKey(target.id, normalizedDevice, selfDeviceId));
      if (!entry) continue;
      if (!entry.ok) workersConfirmed = false;
      for (const worker of entry.workers) {
        if (!refs.some((item) => item.sessionId === worker.sessionId && item.deviceId === worker.deviceId)) {
          refs.push(worker);
        }
      }
    }
  }

  return { refsByTarget, workersConfirmed };
}

async function resolveActiveBoundSchedules(
  targets: readonly ArchiveTarget[],
  strict: boolean,
): Promise<{ schedules: Map<string, ActiveBoundSchedule[]>; confirmed: boolean }> {
  const selfDeviceId = getCurrentAuthDeviceId();
  const { refsByTarget, workersConfirmed } = await expandTargetsWithOrcaWorkers(targets, selfDeviceId);
  const allRefs = [...refsByTarget.values()].flat();
  const needsLocal = allRefs.some((ref) => ref.deviceId === null);
  const localRead = needsLocal ? readLocalSchedules(strict) : null;
  const remoteReads = new Map<string, Promise<ReadonlyMap<string, ScheduleBinding[]> | null>>();
  for (const ref of allRefs) {
    const deviceId = ref.deviceId;
    if (deviceId && !remoteReads.has(deviceId)) {
      remoteReads.set(
        deviceId,
        readRemoteBindingsOnce(deviceId).then((list) => (list ? buildBindingMap(list) : null)),
      );
    }
  }
  const localSchedules = localRead ? await localRead : null;
  let confirmed = (!strict || workersConfirmed) && !(strict && needsLocal && !localSchedules);
  const localMap: ReadonlyMap<string, readonly ScheduleBinding[]> = localSchedules
    ? buildBindingMap(localSchedules)
    : new Map();
  const result = new Map<string, ActiveBoundSchedule[]>();
  for (const target of targets) {
    const refs = refsByTarget.get(target) ?? [
      { sessionId: target.id, deviceId: normalizeOrcaDeviceId(target.deviceLinkDeviceId, selfDeviceId) },
    ];
    const seenScheduleKeys = new Set<string>();
    const bound: ActiveBoundSchedule[] = [];
    for (const ref of refs) {
      const deviceId = ref.deviceId;
      let bindings: readonly ScheduleBinding[];
      if (!deviceId) bindings = localMap.get(ref.sessionId) ?? [];
      else {
        const fresh = await remoteReads.get(deviceId);
        if (!fresh && strict) confirmed = false;
        bindings = fresh
          ? (fresh.get(ref.sessionId) ?? [])
          : remoteProjectsStore.getSessionScheduleBindings(deviceId, ref.sessionId);
      }
      for (const schedule of bindings) {
        if (schedule.status !== 'active') continue;
        const scheduleKey = `${deviceId ?? ''}\0${schedule.id}`;
        if (seenScheduleKeys.has(scheduleKey)) continue;
        seenScheduleKeys.add(scheduleKey);
        bound.push({
          id: schedule.id,
          name: schedule.name,
          deviceId: deviceId ?? null,
          targetSessionId: ref.sessionId,
          deletable: schedule.source === 'user',
        });
      }
    }
    if (bound.length > 0) result.set(target.id, bound);
  }
  return { schedules: result, confirmed };
}

function projectScheduleNames(
  schedules: Map<string, ActiveBoundSchedule[]>,
): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const [targetId, items] of schedules) {
    names.set(targetId, items.map((item) => item.name));
  }
  return names;
}

export async function loadActiveBoundSchedules(
  targets: readonly ArchiveTarget[],
): Promise<Map<string, ActiveBoundSchedule[]>> {
  return (await resolveActiveBoundSchedules(targets, false)).schedules;
}

export async function loadActiveBoundScheduleNames(
  targets: readonly ArchiveTarget[],
): Promise<Map<string, string[]>> {
  return projectScheduleNames((await resolveActiveBoundSchedules(targets, false)).schedules);
}

export async function loadConfirmedActiveBoundScheduleNames(
  targets: readonly ArchiveTarget[],
): Promise<Map<string, string[]> | null> {
  const { schedules, confirmed } = await resolveActiveBoundSchedules(targets, true);
  return confirmed ? projectScheduleNames(schedules) : null;
}

function isScheduleNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /schedule not found/i.test(message);
}

function matchesBinding(item: ActiveBoundSchedule, current: Schedule): boolean {
  return current.id === item.id && current.source === 'user' && current.name === item.name
    && !!item.targetSessionId && current.targetSessionId === item.targetSessionId;
}

function requireCurrentOwner(owner: DataOwnerGeneration): void {
  if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Archive account changed');
}

export class ArchiveScheduleStateError extends Error {}

export async function archiveWithBoundSchedules<Result>(
  schedules: readonly ActiveBoundSchedule[],
  owner: DataOwnerGeneration,
  archive: () => Promise<Result>,
): Promise<{ value: Result; failed: ActiveBoundSchedule[] }> {
  const held: { item: ActiveBoundSchedule; paused: Schedule }[] = [];
  const seen = new Set<string>();
  let prepared = false;
  let value: Result;
  try {
    for (const item of schedules) {
      if (!item.deletable) continue;
      const key = `${item.deviceId ?? ''}\0${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      requireCurrentOwner(owner);
      const current = await getScheduleOnDevice(item.deviceId, item.id);
      if (!current) continue;
      if (!matchesBinding(item, current) || current.status !== 'active') {
        throw new ArchiveScheduleStateError('Schedule changed before archive');
      }
      requireCurrentOwner(owner);
      const paused = await pauseScheduleOnDevice(item.deviceId, item.id);
      if (!paused || paused.status !== 'paused' || !matchesBinding(item, paused)
        || paused.createdAt !== current.createdAt || !Number.isFinite(paused.updatedAt)) {
        throw new ArchiveScheduleStateError('Schedule pause unconfirmed');
      }
      held.push({ item, paused });
    }
    requireCurrentOwner(owner);
    prepared = true;
    value = await archive();
  } catch (error) {
    let rollbackFailed = false;
    for (const { item, paused } of held) {
      try {
        requireCurrentOwner(owner);
        await resumeScheduleOnDevice(item.deviceId, item.id, paused);
      } catch (err) {
        if (!isScheduleNotFoundError(err)) rollbackFailed = true;
      }
    }
    if (!prepared || rollbackFailed) throw new ArchiveScheduleStateError('Schedule state unconfirmed', { cause: error });
    throw error;
  }

  const failed: ActiveBoundSchedule[] = [];
  for (const { item, paused } of held) {
    try {
      requireCurrentOwner(owner);
      const latest = await getScheduleOnDevice(item.deviceId, item.id);
      if (!latest) continue;
      if (!matchesBinding(item, latest) || latest.status !== 'paused' || latest.createdAt !== paused.createdAt
        || latest.updatedAt !== paused.updatedAt || latest.scheduleRevision !== paused.scheduleRevision) {
        failed.push(item);
        continue;
      }
      requireCurrentOwner(owner);
      await deleteScheduleOnDevice(item.deviceId, item.id);
    } catch (err) {
      if (!isScheduleNotFoundError(err)) failed.push(item);
    }
  }
  return { value, failed };
}

export function archiveScheduleWarning(t: TFunction, names: readonly string[]): string {
  if (names.length === 0) return '';
  return t('ccAgent.sidebar.confirmArchive.scheduleWarning', {
    count: names.length,
    names: names
      .map((name) => t('ccAgent.sidebar.confirmArchive.scheduleName', { name }))
      .join(t('ccAgent.sidebar.confirmArchive.scheduleNameSeparator')),
  });
}

export function archiveDeleteScheduleWarning(t: TFunction, names: readonly string[]): string {
  if (names.length === 0) return '';
  return t('ccAgent.sidebar.confirmArchive.deleteScheduleWarning', {
    count: names.length,
    names: names
      .map((name) => t('ccAgent.sidebar.confirmArchive.scheduleName', { name }))
      .join(t('ccAgent.sidebar.confirmArchive.scheduleNameSeparator')),
  });
}

export async function archiveScheduleWarningMany(
  t: TFunction,
  targets: readonly ArchiveTarget[],
): Promise<string> {
  const count = (await loadActiveBoundScheduleNames(targets)).size;
  return count > 0 ? t('ccAgent.sidebar.confirmArchive.scheduleWarningMany', { count }) : '';
}

export function archiveConfirmDescription(
  t: TFunction,
  {
    dirtyWorktree,
    unmergedWorktree = false,
    gitOperationWorktree = false,
    worktreeCheckStatus,
    scheduleNames,
  }: {
    dirtyWorktree: boolean;
    unmergedWorktree?: boolean;
    gitOperationWorktree?: boolean;
    worktreeCheckStatus?: 'unknown';
    scheduleNames: readonly string[];
  },
  baseDescription = t('ccAgent.sidebar.confirmArchive.description'),
): string {
  const worktreeWarning = unmergedWorktree
    ? t('ccAgent.sidebar.confirmArchive.unmergedWorktreeWarning')
    : gitOperationWorktree
      ? t('ccAgent.sidebar.confirmArchive.gitOperationWorktreeWarning')
      : worktreeCheckStatus === 'unknown'
        ? t('ccAgent.sidebar.confirmArchive.unknownWorktreeWarning')
        : dirtyWorktree
          ? t('ccAgent.sidebar.confirmArchive.dirtyWorktreeWarning')
          : '';
  return [
    baseDescription,
    worktreeWarning,
    archiveScheduleWarning(t, scheduleNames),
  ]
    .filter(Boolean)
    .join(' ');
}
