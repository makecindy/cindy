import { Alert } from 'react-native';
import type { TFunction } from 'i18next';
import {
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  orcaLeadSessionKey,
  parseOrcaTeamWorkers,
  type OrcaBoundSessionRef,
  type OrcaLeadWorkerSessionLike,
} from '@cindy/maker-shared/orca-team';
import { normalizeScheduleList } from '@/scheduler/scheduleModel';
import type { RemoteSchedule } from '@/scheduler/types';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { sessionMayHaveScheduleRuns } from '@/session/scheduleIndex';

export const SCHEDULE_LOOKUP_WAIT_MS = 1500;

function withLookupDeadline<T>(lookup: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), SCHEDULE_LOOKUP_WAIT_MS);
    lookup.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

function listBindingSchedules(deviceId: string, invoke: RemoteInvoke): Promise<unknown> {
  return invoke(deviceId, 'maker:schedule:list', [null, { sessionBindings: true }]);
}

function hasActiveTarget(schedule: RemoteSchedule): boolean {
  return schedule.status === 'active' && !!schedule.targetSessionId;
}

export interface BulkArchiveCandidate {
  id: string;
  source?: string | null;
  orcaRole?: string | null;
}

interface CandidateCheckRef {
  sessionId: string;
  deviceId: string;
  source?: string | null;
  alwaysQuery?: boolean;
}

function buildKnownSessionMap(
  sessions: readonly OrcaLeadWorkerSessionLike[],
): Map<string, OrcaLeadWorkerSessionLike> {
  const knownByKey = new Map<string, OrcaLeadWorkerSessionLike>();
  for (const session of sessions) {
    knownByKey.set(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId), session);
    if (session.canonicalDeviceId && session.canonicalDeviceId !== session.deviceLinkDeviceId) {
      knownByKey.set(orcaLeadSessionKey(session.id, session.canonicalDeviceId), session);
    }
  }
  return knownByKey;
}

function isCandidateOrcaLead(
  deviceId: string,
  candidate: BulkArchiveCandidate,
  knownByKey: ReadonlyMap<string, OrcaLeadWorkerSessionLike>,
): { isLead: boolean; known?: OrcaLeadWorkerSessionLike } {
  const known = knownByKey.get(orcaLeadSessionKey(candidate.id, deviceId));
  const role = candidate.orcaRole !== undefined ? candidate.orcaRole : known?.orcaRole;
  return { isLead: role === 'lead', known };
}

async function fetchLeadWorkersOnce(
  deviceId: string,
  leadSessionId: string,
  invoke: RemoteInvoke,
): Promise<{ refs: CandidateCheckRef[]; ok: boolean }> {
  const failed = Symbol('failed');
  try {
    const raw = await withLookupDeadline<unknown>(
      invoke(deviceId, 'local-db:orca-workflows:list-workers-by-lead', [leadSessionId]),
      failed,
    );
    if (raw === failed || !Array.isArray(raw)) return { refs: [], ok: false };
    const parsed = parseOrcaTeamWorkers(raw);
    if (parsed.length !== raw.length) return { refs: [], ok: false };
    for (let i = 0; i < raw.length; i += 1) {
      const rawRow = raw[i] as Record<string, unknown> | null | undefined;
      if (
        rawRow?.executionDevice !== undefined
        && rawRow.executionDevice !== null
        && !parsed[i]?.executionDevice
      ) {
        return { refs: [], ok: false };
      }
    }
    return {
      ok: true,
      refs: parsed.map((worker) =>
        worker.executionDevice
          ? {
              sessionId: worker.executionDevice.remoteSessionId,
              deviceId: worker.executionDevice.deviceId,
              alwaysQuery: true,
            }
          : {
              sessionId: worker.sessionId,
              deviceId,
              alwaysQuery: true,
            },
      ),
    };
  } catch {
    return { refs: [], ok: false };
  }
}

async function expandCandidateRefsWithAuthoritativeWorkers(
  deviceId: string,
  candidates: readonly BulkArchiveCandidate[],
  invoke: RemoteInvoke,
  sessions: readonly OrcaLeadWorkerSessionLike[] = remoteSessionStore.getSessions(),
): Promise<{ byCandidate: Map<string, CandidateCheckRef[]>; workersConfirmed: boolean }> {
  const knownByKey = buildKnownSessionMap(sessions);
  const workerIndex = indexActiveOrcaWorkersByLead(sessions);
  const byCandidate = new Map<string, CandidateCheckRef[]>();
  const leadReads = new Map<string, Promise<{ refs: CandidateCheckRef[]; ok: boolean }>>();

  for (const candidate of candidates) {
    const refs: CandidateCheckRef[] = [{ sessionId: candidate.id, deviceId, source: candidate.source }];
    const { isLead, known } = isCandidateOrcaLead(deviceId, candidate, knownByKey);
    if (isLead) {
      const workers: readonly OrcaBoundSessionRef[] = getActiveOrcaWorkersForLead(workerIndex, {
        id: candidate.id,
        deviceLinkDeviceId: known?.deviceLinkDeviceId ?? deviceId,
        canonicalDeviceId: known?.canonicalDeviceId,
      });
      for (const worker of workers) {
        if (!worker.deviceId) continue;
        if (!refs.some((item) => item.sessionId === worker.sessionId && item.deviceId === worker.deviceId)) {
          const workerSession = knownByKey.get(orcaLeadSessionKey(worker.sessionId, worker.deviceId));
          refs.push({
            sessionId: worker.sessionId,
            deviceId: worker.deviceId,
            source: (workerSession as { source?: string | null } | undefined)?.source,
          });
        }
      }
      if (!leadReads.has(candidate.id)) {
        leadReads.set(candidate.id, fetchLeadWorkersOnce(deviceId, candidate.id, invoke));
      }
    }
    byCandidate.set(candidate.id, refs);
  }

  let workersConfirmed = true;
  if (leadReads.size > 0) {
    const resolved = new Map<string, { refs: CandidateCheckRef[]; ok: boolean }>(
      await Promise.all(
        [...leadReads.entries()].map(async ([leadId, read]) => [leadId, await read] as const),
      ),
    );
    for (const [leadId, entry] of resolved) {
      if (!entry.ok) workersConfirmed = false;
      const refs = byCandidate.get(leadId);
      if (!refs) continue;
      for (const workerRef of entry.refs) {
        const existing = refs.find(
          (item) => item.sessionId === workerRef.sessionId && item.deviceId === workerRef.deviceId,
        );
        if (existing) existing.alwaysQuery = true;
        else refs.push(workerRef);
      }
    }
  }
  return { byCandidate, workersConfirmed };
}

function refNeedsScheduleQuery(ref: CandidateCheckRef): boolean {
  return ref.alwaysQuery === true || sessionMayHaveScheduleRuns(ref.deviceId, ref.sessionId, ref.source);
}

export function anyMayHaveBoundSchedules(
  deviceId: string,
  candidates: readonly BulkArchiveCandidate[],
  sessions: readonly OrcaLeadWorkerSessionLike[] = remoteSessionStore.getSessions(),
): boolean {
  const knownByKey = buildKnownSessionMap(sessions);
  const workerIndex = indexActiveOrcaWorkersByLead(sessions);
  for (const candidate of candidates) {
    if (sessionMayHaveScheduleRuns(deviceId, candidate.id, candidate.source)) return true;
    const { isLead, known } = isCandidateOrcaLead(deviceId, candidate, knownByKey);
    if (!isLead) continue;
    const workers = getActiveOrcaWorkersForLead(workerIndex, {
      id: candidate.id,
      deviceLinkDeviceId: known?.deviceLinkDeviceId ?? deviceId,
      canonicalDeviceId: known?.canonicalDeviceId,
    });
    if (workers.some((w) => w.deviceId && sessionMayHaveScheduleRuns(w.deviceId, w.sessionId))) return true;
    return true;
  }
  return false;
}

export async function countSessionsWithActiveBoundSchedules(
  deviceId: string,
  invoke: RemoteInvoke,
  candidates: readonly BulkArchiveCandidate[],
  sessions?: readonly OrcaLeadWorkerSessionLike[],
): Promise<number> {
  const { byCandidate } = await expandCandidateRefsWithAuthoritativeWorkers(deviceId, candidates, invoke, sessions);
  const devicesToQuery = new Set<string>();
  for (const refs of byCandidate.values()) {
    for (const ref of refs) {
      if (refNeedsScheduleQuery(ref)) devicesToQuery.add(ref.deviceId);
    }
  }
  if (devicesToQuery.size === 0) return 0;
  try {
    const schedulesByDevice = new Map<string, RemoteSchedule[]>(
      await Promise.all(
        [...devicesToQuery].map(async (targetDeviceId) => {
          try {
            const raw = await withLookupDeadline(listBindingSchedules(targetDeviceId, invoke), []);
            return [targetDeviceId, normalizeScheduleList(raw)] as const;
          } catch {
            return [targetDeviceId, [] as RemoteSchedule[]] as const;
          }
        }),
      ),
    );
    let count = 0;
    for (const refs of byCandidate.values()) {
      const hasBound = refs.some((ref) =>
        (schedulesByDevice.get(ref.deviceId) ?? []).some(
          (schedule) => schedule.targetSessionId === ref.sessionId && hasActiveTarget(schedule),
        ),
      );
      if (hasBound) count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

export async function loadActiveBoundScheduleNames({
  deviceId,
  invoke,
  sessionId,
  source,
  orcaRole,
  sessions,
}: {
  deviceId: string;
  invoke: RemoteInvoke;
  sessionId: string;
  source?: string | null;
  orcaRole?: string | null;
  sessions?: readonly OrcaLeadWorkerSessionLike[];
}): Promise<string[]> {
  const { byCandidate } = await expandCandidateRefsWithAuthoritativeWorkers(
    deviceId,
    [{ id: sessionId, source, orcaRole }],
    invoke,
    sessions,
  );
  const refs = byCandidate.get(sessionId) ?? [{ sessionId, deviceId, source }];
  const devicesToQuery = new Set(refs.filter(refNeedsScheduleQuery).map((ref) => ref.deviceId));
  if (devicesToQuery.size === 0) return [];
  try {
    const schedulesByDevice = new Map<string, RemoteSchedule[]>(
      await Promise.all(
        [...devicesToQuery].map(async (targetDeviceId) => {
          try {
            const raw = await withLookupDeadline(listBindingSchedules(targetDeviceId, invoke), []);
            return [targetDeviceId, normalizeScheduleList(raw)] as const;
          } catch {
            return [targetDeviceId, [] as RemoteSchedule[]] as const;
          }
        }),
      ),
    );
    const seen = new Set<string>();
    const names: string[] = [];
    for (const ref of refs) {
      for (const schedule of schedulesByDevice.get(ref.deviceId) ?? []) {
        if (schedule.targetSessionId !== ref.sessionId || !hasActiveTarget(schedule)) continue;
        const key = `${ref.deviceId}\0${schedule.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(schedule.name || schedule.id);
      }
    }
    return names;
  } catch {
    return [];
  }
}

export function parseConfirmedScheduleBindings(raw: unknown): RemoteSchedule[] | null {
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { schedules?: unknown }).schedules)
      ? (raw as { schedules: unknown[] }).schedules
      : null;
  if (!items) return null;
  const result: RemoteSchedule[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || row.id.trim().length === 0) return null;
    if (row.status !== 'active' && row.status !== 'paused' && row.status !== 'expired') return null;
    if (
      row.targetSessionId !== undefined
      && row.targetSessionId !== null
      && typeof row.targetSessionId !== 'string'
    ) {
      return null;
    }
    if (row.name !== undefined && row.name !== null && typeof row.name !== 'string') return null;
    const id = row.id.trim();
    const targetSessionId =
      typeof row.targetSessionId === 'string' && row.targetSessionId.trim().length > 0
        ? row.targetSessionId.trim()
        : undefined;
    const name = typeof row.name === 'string' && row.name.trim().length > 0 ? row.name.trim() : id;
    result.push({
      ...row,
      id,
      name,
      status: row.status,
      ...(targetSessionId !== undefined ? { targetSessionId } : { targetSessionId: undefined }),
    } as RemoteSchedule);
  }
  return result;
}

export async function loadConfirmedActiveBoundScheduleNames({
  deviceId,
  invoke,
  sessionId,
  source,
  orcaRole,
  sessions,
}: {
  deviceId: string;
  invoke: RemoteInvoke;
  sessionId: string;
  source?: string | null;
  orcaRole?: string | null;
  sessions?: readonly OrcaLeadWorkerSessionLike[];
}): Promise<string[] | null> {
  const { byCandidate, workersConfirmed } = await expandCandidateRefsWithAuthoritativeWorkers(
    deviceId,
    [{ id: sessionId, source, orcaRole }],
    invoke,
    sessions,
  );
  if (!workersConfirmed) return null;
  const refs = byCandidate.get(sessionId) ?? [{ sessionId, deviceId, source }];
  const devicesToQuery = new Set(refs.map((ref) => ref.deviceId));
  if (devicesToQuery.size === 0) return [];
  const failed = Symbol('failed');
  try {
    const entries = await Promise.all(
      [...devicesToQuery].map(async (targetDeviceId) => {
        try {
          const raw = await withLookupDeadline<unknown>(listBindingSchedules(targetDeviceId, invoke), failed);
          if (raw === failed) return [targetDeviceId, null] as const;
          return [targetDeviceId, parseConfirmedScheduleBindings(raw)] as const;
        } catch {
          return [targetDeviceId, null] as const;
        }
      }),
    );
    if (entries.some(([, list]) => list === null)) return null;
    const schedulesByDevice = new Map<string, RemoteSchedule[]>(
      entries.map(([targetDeviceId, list]) => [targetDeviceId, list!]),
    );
    const seen = new Set<string>();
    const names: string[] = [];
    for (const ref of refs) {
      for (const schedule of schedulesByDevice.get(ref.deviceId) ?? []) {
        if (schedule.targetSessionId !== ref.sessionId || !hasActiveTarget(schedule)) continue;
        const key = `${ref.deviceId}\0${schedule.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(schedule.name || schedule.id);
      }
    }
    return names;
  } catch {
    return null;
  }
}

export function confirmArchiveWithSchedules(t: TFunction, names: readonly string[]): Promise<boolean> {
  if (names.length === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    Alert.alert(
      t('session.menu.archiveScheduleConfirmTitle'),
      t('session.menu.archiveScheduleConfirmBody', {
        count: names.length,
        names: names
          .map((name) => t('session.menu.archiveScheduleName', { name }))
          .join(t('session.menu.archiveScheduleNameSeparator')),
      }),
      [
        { style: 'cancel', text: t('devices.common.cancel'), onPress: () => resolve(false) },
        { text: t('session.menu.archive'), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
