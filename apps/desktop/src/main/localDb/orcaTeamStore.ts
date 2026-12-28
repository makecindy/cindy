import { orcaUpsertWorker } from './worker/opHandlers/tx.js';
import type { LeadOwnedWorker } from '../maker-ipc/orcaRemoteWorkerWorktreeCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type Database from 'better-sqlite3';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';
import { createOrcaTeamRosterNotes } from '../maker-ipc/orcaTeamRosterNote.js';
import { and, between, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { orcaWorkerSessionTitle } from '@cindy/maker-shared/orca-team';
import type { OrcaRemotePendingReport } from '../../shared/orcaRemoteWorker.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import type { OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';

import { drizzleForWrite } from './client/drizzleProxy.js';
import type { DbClient } from './client/DbClient.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { orcaWorkerModelSessionIds, type OrcaRemoteWorkerModelIdentity } from '@cindy/device-link';
import { projectSessionRuntimeFields, safeParseStringArray } from './mapper.js';
import { getDbClient, getCurrentDbClientSnapshot, onCurrentDbClientInstalled, type CurrentDbClientSnapshot } from './client/current.js';
import type { OrcaRemoteWorkerProxySessionSeed } from './client/tx/types.js';
import { botProfiles, botSessionLinks, orcaWorkers, orcaTeams, orcaWorkerCreationReservations, orcaRemoteOpens, sessions } from './schema.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { withSessionRouteLock, withSessionRouteLocks } from './sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from './sessionRuntimeCleanup.js';
import { notePersistedOrcaWorkerSession, noteSessionHidden } from './sessionFlagRegistry.js';

const log = createLogger('orca-team-store');

interface OrcaTeamStoreOutput {
  broadcastSessionPatch(sessionId: string, patch: Record<string, unknown>): void;
  compactSessionToolResults(input: { client: DbClient; sessionId: string; assertCurrent?: () => void }): Promise<void>;
}

let output: OrcaTeamStoreOutput | undefined;
export function bindOrcaTeamStoreOutput(ports: OrcaTeamStoreOutput): void {
  output = ports;
}


export type OrcaRole = 'lead' | 'worker';
export type OrcaTeamStatus = 'active' | 'completed' | 'cancelled' | 'failed';
export type MakerAgentKind = 'claude-code' | 'codex' | 'pi';

import {
  ACTIVE_WORKER_STATUSES,
  isActiveWorkerStatus,
  type OrcaWorkerStatus,
} from '../../shared/orca-worker-status.js';
export { ACTIVE_WORKER_STATUSES, isActiveWorkerStatus, type OrcaWorkerStatus };

export interface OrcaTeamRecord {
  id: string;
  leadSessionId: string;
  status: OrcaTeamStatus;
  workerPermissionMode: OrcaWorkerPermissionMode | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrcaWorkerBotIdentity {
  id: string;
  name: string;
  avatar: string;
  avatarColor: string;
}

export interface OrcaWorkerRecord {
  id: string;
  teamId: string;
  leadSessionId: string;
  sessionId: string;
  status: OrcaWorkerStatus;
  label: string | null;
  worktreeBranch: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
  bot?: OrcaWorkerBotIdentity;
  session: {
    id: string;
    title: string;
    agentKind: MakerAgentKind | 'acp';
    workingDir: string;
    model: string;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    sdkSessionId?: string;
    agentDeviceId?: string | null;
    providerId?: string;
    modelGroupRouteName?: string;
  };
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  executionDevice?: {
    deviceId: string;
    remoteSessionId: string;
    deviceName?: string;
    reachable?: boolean;
    workingDir?: string;
  };
}

type RemoteWorkerStatusProvider = (
  proxySessionId: string,
  deviceId: string,
) => {
  deviceName: string;
  reachable: boolean;
  workingDir?: string;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  bot?: OrcaWorkerBotIdentity;
};

let remoteWorkerStatusProvider: RemoteWorkerStatusProvider | null = null;

export function setRemoteWorkerStatusProvider(provider: RemoteWorkerStatusProvider | null): void {
  remoteWorkerStatusProvider = provider;
}

export interface OrcaWorkerLinkRecord {
  workerId: string;
  teamId: string;
  workerSessionId: string;
  leadSessionId: string;
  leadSession: {
    sessionId: string;
    agentKind: MakerAgentKind;
    workingDir: string;
    model: string;
    providerId?: string | null;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    sdkSessionId?: string;
    title: string;
    remoteHostId?: string | null;
  };
}

export type OrcaWorkerCreationReservationResult =
  | { ok: true; occupiedSlotsBefore: number }
  | { ok: false; errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED' };

export async function reserveWorkerCreation(input: {
  reservationId: string;
  teamId: string;
  label: string;
  hardLimit: number;
  leaseMs: number;
}, assertCurrent?: () => void): Promise<OrcaWorkerCreationReservationResult> {
  const now = Date.now();
  return getDbClient().tx('orca.reserveWorkerCreation', {
    ...input,
    label: input.label.toLowerCase(),
    now,
    expiresAt: now + input.leaseMs,
  }, [], assertCurrent);
}

export async function renewWorkerCreationReservation(
  reservationId: string,
  leaseMs: number,
  assertCurrent?: () => void,
): Promise<boolean> {
  const now = Date.now();
  return getDbClient().tx('orca.renewWorkerCreationReservation', {
    reservationId,
    now,
    expiresAt: now + leaseMs,
  }, [], assertCurrent);
}

export async function releaseWorkerCreationReservation(reservationId: string, assertCurrent?: () => void): Promise<void> {
  await getDbClient().tx('orca.releaseWorkerCreationReservation', { reservationId }, [], assertCurrent);
}

export async function createOrGetTeamForLead(input: {
  id?: string;
  leadSessionId: string;
  status?: OrcaTeamStatus;
}, assertCurrent?: () => void): Promise<OrcaTeamRecord> {
  const existing = await getTeamByLeadSession(input.leadSessionId);
  if (existing) {
    await setSessionOrcaRole(input.leadSessionId, 'lead', { assertCurrent });
    return existing;
  }

  const db = getDbClient().drizzle;
  const now = Date.now();
  const id = input.id ?? createId();
  assertCurrent?.();
  await db.insert(orcaTeams).values({
    id,
    leadSessionId: input.leadSessionId,
    status: input.status ?? 'active',
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  await setSessionOrcaRole(input.leadSessionId, 'lead', { assertCurrent });
  const created = await getTeamByLeadSession(input.leadSessionId);
  if (!created) throwIpcError('INTERNAL', `Orca team ${id} was not found after create`);
  return created;
}

export async function getTeamByLeadSession(
  leadSessionId: string,
): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(orcaTeams)
    .where(eq(orcaTeams.leadSessionId, leadSessionId))
    .orderBy(desc(sql`${orcaTeams.status} = 'active'`), desc(orcaTeams.updatedAt), desc(orcaTeams.createdAt))
    .limit(1);
  return row ? teamToRecord(row) : null;
}

export async function getLocalTeamByLeadSession(
  leadSessionId: string,
): Promise<(OrcaTeamRecord & { localWorkerCleanupConfirmed?: true }) | null> {
  const db = getDbClient().drizzle;
  const team = await getTeamByLeadSession(leadSessionId);
  if (team?.status !== 'failed' || !team.completedAt) return team;

  const unlinkedWorkers = db.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.orcaRole, 'worker'),
    eq(sessions.status, 'active'),
    between(sessions.createdAt, Date.parse(team.createdAt), Date.parse(team.completedAt)),
    notExists(db.select({ id: orcaWorkers.id }).from(orcaWorkers).where(eq(orcaWorkers.sessionId, sessions.id))),
  ));
  const [cleared] = await db.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.id, leadSessionId),
    eq(sessions.status, 'active'),
    isNull(sessions.orcaRole),
    notExists(db.select({ id: orcaTeams.id }).from(orcaTeams).where(and(
      eq(orcaTeams.leadSessionId, leadSessionId), eq(orcaTeams.status, 'active'),
    ))),
    notExists(db.select({ id: orcaWorkers.id }).from(orcaWorkers).where(eq(orcaWorkers.teamId, team.id))),
    notExists(db.select({ id: orcaWorkerCreationReservations.id }).from(orcaWorkerCreationReservations).where(and(
      eq(orcaWorkerCreationReservations.teamId, team.id), gt(orcaWorkerCreationReservations.expiresAt, Date.now()),
    ))),
    notExists(unlinkedWorkers),
  ));
  return cleared ? { ...team, localWorkerCleanupConfirmed: true } : team;
}

function pinTeamWrite(check?: () => void, owner = getCurrentDbClientSnapshot()) {
  if (!check) return undefined;
  return () => {
    check();
    if (!owner || getCurrentDbClientSnapshot() !== owner) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
  };
}

export async function getActiveTeamByLead(
  leadSessionId: string,
  check?: () => void,
): Promise<OrcaTeamRecord | null> {
  const assertCurrent = pinTeamWrite(check);
  const client = getDbClient();
  const db = client.drizzle;
  const rows = await db
    .select()
    .from(orcaTeams)
    .where(
      and(eq(orcaTeams.leadSessionId, leadSessionId), eq(orcaTeams.status, 'active')),
    )
    .orderBy(desc(orcaTeams.updatedAt), desc(orcaTeams.createdAt));

  assertCurrent?.();
  const latest = rows[0];
  if (!latest) return null;

  if (rows.length > 1) {
    await client.tx('orca.cancelStaleTeams', {
      leadSessionId,
      keepTeamId: latest.id,
      now: Date.now(),
    }, [], assertCurrent);
    log.warn('cancelled stale duplicate active orca teams', {
      leadSessionId,
      keptTeamId: latest.id,
      staleTeamIds: rows.slice(1).map((team) => team.id),
    });
  }

  return teamToRecord(latest);
}

function selectActiveRosterTeam(owner: CurrentDbClientSnapshot, leadSessionId: string) {
  return owner.client.drizzle.select({ id: orcaTeams.id }).from(orcaTeams)
    .where(and(eq(orcaTeams.leadSessionId, leadSessionId), sql`${orcaTeams.status} = 'active'`))
    .orderBy(desc(orcaTeams.updatedAt), desc(orcaTeams.createdAt))
    .limit(1);
}

let rosterOwnerResetRegistered = false;

export const orcaTeamRosterNotes = createOrcaTeamRosterNotes({
  getOwner(): CurrentDbClientSnapshot | null {
    if (!rosterOwnerResetRegistered) {
      onCurrentDbClientInstalled(orcaTeamRosterNotes.reset);
      rosterOwnerResetRegistered = true;
    }
    return getCurrentDbClientSnapshot();
  },
  async readTeamId(owner, leadSessionId) {
    const [team] = await selectActiveRosterTeam(owner, leadSessionId);
    return team?.id ?? null;
  },
  async readRoster(owner, leadSessionId) {
    const db = owner.client.drizzle;
    const team = selectActiveRosterTeam(owner, leadSessionId).as('roster_team');
    const rows = await db.select({
      teamId: team.id,
      workerId: orcaWorkers.id,
      label: orcaWorkers.label,
      role: orcaWorkers.role,
    }).from(team)
      .leftJoin(orcaWorkers, and(eq(orcaWorkers.teamId, team.id), exists(
        db.select({ id: sessions.id }).from(sessions)
          .where(and(eq(sessions.id, orcaWorkers.sessionId), eq(sessions.status, 'active'))),
      )))
      .orderBy(orcaWorkers.createdAt, orcaWorkers.id);
    if (!rows.length) return null;
    return {
      teamId: rows[0]!.teamId,
      members: rows.flatMap(({ workerId, label, role }) =>
        workerId === null || role === null ? [] : [{ workerId, label, role }]),
    };
  },
});

const ORPHAN_TEAM_MIN_AGE_MS = 60_000;

export async function isOrphanedTeamInit(teamId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [team] = await db
    .select({ createdAt: orcaTeams.createdAt })
    .from(orcaTeams)
    .where(eq(orcaTeams.id, teamId))
    .limit(1);
  if (!team) return false;
  if (Date.now() - team.createdAt < ORPHAN_TEAM_MIN_AGE_MS) return false;
  const [worker] = await db
    .select({ id: orcaWorkers.id })
    .from(orcaWorkers)
    .where(eq(orcaWorkers.teamId, teamId))
    .limit(1);
  if (worker) return false;
  const [reservation] = await db
    .select({ id: orcaWorkerCreationReservations.id })
    .from(orcaWorkerCreationReservations)
    .where(
      and(
        eq(orcaWorkerCreationReservations.teamId, teamId),
        gt(orcaWorkerCreationReservations.expiresAt, Date.now()),
      ),
    )
    .limit(1);
  return !reservation;
}

export async function createActiveTeam(input: {
  id?: string;
  leadSessionId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode | null;
}, check?: () => void): Promise<OrcaTeamRecord> {
  const assertCurrent = pinTeamWrite(check);
  const client = getDbClient();
  const db = client.drizzle;
  const now = Date.now();
  const id = input.id ?? createId();
  await withSessionRouteLock(input.leadSessionId, async () => {
    if (getDbClient().drizzle !== db) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
    assertCurrent?.();
    const [closed] = await db.select({ id: sessions.id }).from(sessions).where(and(
      eq(sessions.id, input.leadSessionId), eq(sessions.source, 'side-chat'), ne(sessions.status, 'active'),
    )).limit(1);
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Follow-up is no longer active');
    assertCurrent?.();
    await drizzleForWrite(client, assertCurrent).insert(orcaTeams).values({
      id,
      leadSessionId: input.leadSessionId,
      status: 'active',
      workerPermissionMode: input.workerPermissionMode ?? null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    }).run();
  });
  assertCurrent?.();
  const created = await getTeamById(id);
  if (!created) throwIpcError('INTERNAL', `Orca team ${id} not found after create`);
  return created;
}

export async function setTeamWorkerPermissionMode(
  teamId: string,
  mode: OrcaWorkerPermissionMode | null,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  await drizzleForWrite(getDbClient(), assertCurrent)
    .update(orcaTeams)
    .set({ workerPermissionMode: mode })
    .where(eq(orcaTeams.id, teamId)).run();
}

export async function markTeamEnded(
  teamId: string,
  status: 'completed' | 'cancelled' | 'failed',
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const owner = getCurrentDbClientSnapshot();
  const db = drizzleForWrite(getDbClient(), assertCurrent);
  const now = Date.now();
  const [ended] = await db
    .update(orcaTeams)
    .set({ status, completedAt: now, updatedAt: now })
    .where(eq(orcaTeams.id, teamId))
    .returning({ leadSessionId: orcaTeams.leadSessionId }).all();
  if (ended && getCurrentDbClientSnapshot() === owner) orcaTeamRosterNotes.forgetTeam(ended.leadSessionId, teamId);
}

export async function archiveWorkersByTeam(teamId: string, beforeMutation?: () => Promise<void>, check?: () => void): Promise<string[]> {
  const owner = getCurrentDbClientSnapshot();
  const assertCurrent = pinTeamWrite(check, owner);
  const client = owner?.client ?? getDbClient();
  const candidateIds = await listActiveWorkerSessionIdsForTeam(teamId);
  const updatedIds = await withSessionRouteLocks(candidateIds, async () => {
    await beforeMutation?.();
    assertCurrent?.();
    const ids = await client.tx('orca.archiveWorkersByTeam', {
      teamId,
      sessionIds: candidateIds,
      now: Date.now(),
    }, [], assertCurrent);
    if (getCurrentDbClientSnapshot() === owner) {
      for (const id of ids) cleanupSessionRuntimeForTerminalStatus(id, 'archived');
    }
    return ids;
  });
  if (getCurrentDbClientSnapshot() === owner) {
    for (const id of updatedIds) {
      output?.broadcastSessionPatch(id, { status: 'archived' });
    }
  }
  assertCurrent?.();
  if (getCurrentDbClientSnapshot() === owner) {
    for (const id of updatedIds) {
      void output?.compactSessionToolResults(assertCurrent ? { client, sessionId: id, assertCurrent } : { client, sessionId: id });
    }
  }
  return updatedIds;
}

export async function markWorkersStatusByTeam(
  teamId: string,
  status: OrcaWorkerStatus,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const db = drizzleForWrite(getDbClient(), assertCurrent);
  const now = Date.now();
  await db
    .update(orcaWorkers)
    .set({ status, updatedAt: now })
    .where(eq(orcaWorkers.teamId, teamId)).run();
}

export async function reconcileInactiveTeamWorkersForLead(
  leadSessionId: string,
  beforeMutation?: () => Promise<void>, check?: () => void,
): Promise<string[]> {
  const owner = getCurrentDbClientSnapshot();
  const assertCurrent = pinTeamWrite(check, owner);
  const client = owner?.client ?? getDbClient();
  const candidateIds = await listActiveWorkerSessionIdsForInactiveTeams(leadSessionId);
  const updatedIds = await withSessionRouteLocks(candidateIds, async () => {
    await beforeMutation?.();
    assertCurrent?.();
    const ids = await client.tx('orca.reconcileInactiveTeamWorkersForLead', {
      leadSessionId,
      sessionIds: candidateIds,
      now: Date.now(),
    }, [], assertCurrent);
    if (getCurrentDbClientSnapshot() === owner) {
      for (const id of ids) cleanupSessionRuntimeForTerminalStatus(id, 'archived');
    }
    return ids;
  });
  if (getCurrentDbClientSnapshot() === owner) {
    for (const id of updatedIds) {
      output?.broadcastSessionPatch(id, { status: 'archived' });
    }
  }
  assertCurrent?.();
  if (getCurrentDbClientSnapshot() === owner) {
    for (const id of updatedIds) {
      void output?.compactSessionToolResults(assertCurrent ? { client, sessionId: id, assertCurrent } : { client, sessionId: id });
    }
  }
  return updatedIds;
}

export async function getTeamByWorkerSession(
  workerSessionId: string,
): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .where(eq(orcaWorkers.sessionId, workerSessionId))
    .limit(1);
  return row ? teamToRecord(row.team) : null;
}

export async function addOrUpdateWorker(input: {
  id: string;
  teamId?: string;
  leadSessionId?: string;
  sessionId: string;
  status?: OrcaWorkerStatus;
  label?: string | null;
  worktreeBranch?: string | null;
  role?: string;
  focused?: boolean;
  idleSince?: number | null;
}, assertCurrent?: () => void): Promise<OrcaWorkerRecord> {
  const team =
    input.teamId
      ? await getTeamById(input.teamId)
      : input.leadSessionId
        ? await createOrGetTeamForLead({ leadSessionId: input.leadSessionId }, assertCurrent)
        : null;
  if (!team) {
    throwIpcError('INVALID_PARAMS', 'teamId or leadSessionId is required to add an Orca worker');
  }

  const now = Date.now();

  assertCurrent?.();
  await getDbClient().tx('orca.upsertWorker', {
    id: input.id,
    teamId: team.id,
    sessionId: input.sessionId,
    status: input.status,
    label: input.label?.toLowerCase() ?? input.label,
    worktreeBranch: input.worktreeBranch,
    role: input.role,
    focused: input.focused,
    idleSince: input.idleSince,
    now,
  }, [], assertCurrent);
  await setSessionOrcaRole(input.sessionId, 'worker', { assertCurrent });
  const workers = await listWorkersByLead(team.leadSessionId);
  const worker = workers.find((w) => w.id === input.id || w.sessionId === input.sessionId);
  if (!worker) throwIpcError('INTERNAL', `Orca worker ${input.id} was not found after save`);
  return worker;
}

function isWorkerLabelConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('uniq_orca_workers_team_label');
}

export type OrcaWorkerIdentityUpdateResult =
  | { ok: true }
  | { ok: false; errorCode: 'NOT_FOUND' | 'DUPLICATE_LABEL' };

export async function updateWorkerIdentity(input: {
  leadSessionId?: string;
  workerId: string;
  role: string;
  label: string | null;
  previousRole: string;
  previousLabel: string | null;
}, assertCurrent?: () => void): Promise<OrcaWorkerIdentityUpdateResult> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throwIpcError('PRECONDITION_FAILED', 'Account database is unavailable');
  const nextTitle = input.label === null ? null : orcaWorkerSessionTitle(input.role, input.label);
  const previousTitle = input.previousLabel === null ? null : orcaWorkerSessionTitle(input.previousRole, input.previousLabel);
  try {
    const result = await owner.client.tx('orca.updateWorkerIdentity', { ...input, previousTitle, nextTitle, now: Date.now() }, [], assertCurrent);
    if (!result.ok) return result;
    if (result.renamedSessionId && nextTitle && getCurrentDbClientSnapshot() === owner)
      output?.broadcastSessionPatch(result.renamedSessionId, { title: nextTitle });
    return { ok: true };
  } catch (error) {
    if (isWorkerLabelConstraintError(error)) return { ok: false, errorCode: 'DUPLICATE_LABEL' };
    throw error;
  }
}

export async function readVerifiedOrcaWorkerTarget(
  owner: CurrentDbClientSnapshot,
  leadSessionId: string,
  targetRef: string,
  getLiveSession?: (sessionId: string) => {
    getStatus(): string;
    stablePermissionModeState: { mode: string | null; generation: number } | null;
  } | undefined,
): Promise<{
  sameTeam: true;
  workingDir: string;
  writableRoots: string[];
  permissionMode: string;
  revision: string;
} | null> {
  const rows = await owner.client.drizzle
    .select({
      teamId: orcaTeams.id,
      workerId: orcaWorkers.id,
      sessionId: orcaWorkers.sessionId,
      executionDeviceId: orcaWorkers.executionDeviceId,
      remoteSessionId: orcaWorkers.remoteSessionId,
      workingDir: sessions.workingDir,
      writableDirs: sessions.writableDirs,
      permissionMode: sessions.permissionMode,
      remoteHostId: sessions.remoteHostId,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(
      eq(orcaTeams.leadSessionId, leadSessionId),
      eq(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
      or(eq(orcaWorkers.id, targetRef), eq(orcaWorkers.sessionId, targetRef)),
    ))
    .limit(2);
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (row.sessionId === leadSessionId || row.executionDeviceId || row.remoteSessionId || row.remoteHostId) {
    return null;
  }
  const workingDir = typeof row.workingDir === 'string' ? row.workingDir.trim() : '';
  if (!workingDir) return null;
  const live = getLiveSession?.(row.sessionId);
  let permissionMode: string = row.permissionMode;
  if (live && live.getStatus() === 'active') {
    const stable = live.stablePermissionModeState;
    if (!stable?.mode) return null;
    permissionMode = stable.mode;
  }
  const writableDirs = safeParseStringArray(row.writableDirs).map(dir => dir.trim()).filter(Boolean);
  const writableRoots = [...new Set([workingDir, ...writableDirs])];
  return {
    sameTeam: true,
    workingDir,
    writableRoots,
    permissionMode,
    revision: JSON.stringify([owner.clientEpoch, row.teamId, row.workerId, row.sessionId, workingDir, writableRoots, permissionMode]),
  };
}

export async function listWorkersByLead(
  leadSessionId: string,
): Promise<OrcaWorkerRecord[]> {
  const grouped = await listWorkersByLeads([leadSessionId]);
  return grouped[leadSessionId] ?? [];
}

export async function listWorkersByLeads(
  leadSessionIds: readonly string[],
): Promise<Record<string, OrcaWorkerRecord[]>> {
  const uniqueLeadSessionIds = [...new Set(leadSessionIds)];
  const grouped = Object.fromEntries(uniqueLeadSessionIds.map((id) => [id, [] as OrcaWorkerRecord[]]));
  if (uniqueLeadSessionIds.length === 0) {
    return grouped;
  }
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      worker: orcaWorkers,
      team: orcaTeams,
      session: sessions,
      botLinkRole: botSessionLinks.role,
      botId: botProfiles.id,
      botName: botProfiles.displayName,
      botAvatar: botProfiles.avatar,
      botAvatarColor: botProfiles.avatarColor,
      botStatus: botProfiles.status,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, orcaWorkers.sessionId))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      inArray(orcaTeams.leadSessionId, uniqueLeadSessionIds),
      eq(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
    ))
    .orderBy(orcaTeams.leadSessionId, desc(orcaWorkers.createdAt));
  for (const row of rows) {
    const bot: OrcaWorkerBotIdentity | undefined =
      row.botLinkRole === 'collab' && row.botId && row.botName && row.botStatus !== 'deleting'
        ? {
            id: row.botId,
            name: row.botName,
            avatar: row.botAvatar ?? '🤖',
            avatarColor: row.botAvatarColor ?? 'violet',
          }
        : undefined;
    grouped[row.team.leadSessionId]?.push(workerToRecord(row.worker, row.team, row.session, bot));
  }
  return grouped;
}

export async function listWorkersByTeamIncludingArchived(
  teamId: string,
): Promise<OrcaWorkerRecord[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      worker: orcaWorkers,
      team: orcaTeams,
      session: sessions,
      botLinkRole: botSessionLinks.role,
      botId: botProfiles.id,
      botName: botProfiles.displayName,
      botAvatar: botProfiles.avatar,
      botAvatarColor: botProfiles.avatarColor,
      botStatus: botProfiles.status,
    })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, orcaWorkers.sessionId))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      eq(orcaWorkers.teamId, teamId),
      inArray(sessions.status, ['active', 'archived']),
    ))
    .orderBy(desc(orcaWorkers.createdAt));
  return rows.map((row) => {
    const bot: OrcaWorkerBotIdentity | undefined =
      row.botLinkRole === 'collab' && row.botId && row.botName && row.botStatus !== 'deleting'
        ? {
            id: row.botId,
            name: row.botName,
            avatar: row.botAvatar ?? '🤖',
            avatarColor: row.botAvatarColor ?? 'violet',
          }
        : undefined;
    return workerToRecord(row.worker, row.team, row.session, bot);
  });
}

export async function linkBotToCollabSession(
  botId: string,
  sessionId: string,
  check?: () => void,
): Promise<OrcaWorkerBotIdentity | null> {
  const db = getDbClient().drizzle;
  const [profile] = await db
    .select({
      id: botProfiles.id,
      displayName: botProfiles.displayName,
      avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor,
      status: botProfiles.status,
      currentVersion: botProfiles.currentVersion,
    })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  if (!profile || profile.status !== 'active') return null;
  const now = Date.now();
  check?.();
  await db
    .insert(botSessionLinks)
    .values({
      id: createId(),
      botId: profile.id,
      sessionId,
      profileVersion: profile.currentVersion,
      role: 'collab',
      routeKey: null,
      createdAt: now,
      archivedAt: null,
    })
    .onConflictDoNothing({ target: botSessionLinks.sessionId });
  return {
    id: profile.id,
    name: profile.displayName,
    avatar: profile.avatar,
    avatarColor: profile.avatarColor,
  };
}

export async function unlinkBotCollabSession(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .delete(botSessionLinks)
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'collab')));
}

export async function getWorkerLink(input: {
  workerId?: string;
  workerSessionId?: string;
}): Promise<OrcaWorkerLinkRecord | null> {
  const conditions = [
    input.workerId ? eq(orcaWorkers.id, input.workerId) : null,
    input.workerSessionId ? eq(orcaWorkers.sessionId, input.workerSessionId) : null,
  ].filter((condition): condition is NonNullable<typeof condition> => condition !== null);
  if (conditions.length === 0) return null;

  const db = getDbClient().drizzle;
  const where = conditions.length === 1 ? conditions[0] : and(conditions[0], conditions[1]);
  const [row] = await db
    .select({ worker: orcaWorkers, team: orcaTeams, leadSession: sessions })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaTeams.leadSessionId))
    .where(where)
    .limit(1);
  if (!row) return null;
  return {
    workerId: row.worker.id,
    teamId: row.team.id,
    workerSessionId: row.worker.sessionId,
    leadSessionId: row.team.leadSessionId,
    leadSession: {
      sessionId: row.leadSession.id,
      agentKind: fromDbAgentKind(row.leadSession.agentKind),
      workingDir: row.leadSession.workingDir ?? '',
      model: row.leadSession.model,
      providerId: row.leadSession.providerId ?? null,
      effort: row.leadSession.effort,
      permissionMode: row.leadSession.permissionMode,
      fastMode: (row.leadSession.fastMode ?? false),
      sdkSessionId: row.leadSession.sdkSessionId ?? undefined,
      title: row.leadSession.title,
      remoteHostId: row.leadSession.remoteHostId ?? null,
    },
  };
}

export async function getSessionOrcaRole(sessionId: string): Promise<OrcaRole | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ orcaRole: sessions.orcaRole })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row?.orcaRole === 'lead' || row?.orcaRole === 'worker' ? row.orcaRole : null;
}

export async function getRemoteOrcaSession(sessionId: string) {
  const [row] = await getDbClient().drizzle
    .select({ status: sessions.status, orcaRemoteLead: sessions.orcaRemoteLead })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  return row ? { status: row.status, orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead) } : null;
}

export async function updateWorkerStatus(
  workerId: string,
  status: OrcaWorkerStatus,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(orcaWorkers)
    .set({
      status,
      updatedAt: Date.now(),
      ...(status === 'running' ? { idleSince: null } : {}),
    })
    .where(eq(orcaWorkers.id, workerId));
}

type LifecycleTarget = { id: string; sessionId: string; teamId: string; executionDevice?: { deviceId: string; remoteSessionId: string } };
const archiveScope = new AsyncLocalStorage<{
  target: LifecycleTarget;
  confirm(id: string, stage: 'stop' | 'release'): void;
  commit(): void;
}>();

export function captureWorkerLifecycleWriter(owner: CurrentDbClientSnapshot | null, leadId: string,
  assertLease: () => void, assertAccess: () => void) {
  const changed = (): never => throwIpcError('PRECONDITION_FAILED', 'Worker lifecycle authority or target changed');
  if (!owner?.client.withMemberDatabase) return changed();
  const client = owner.client;
  const withDatabase = owner.client.withMemberDatabase.bind(client);
  const delivery = () => {
    assertAccess();
    if (owner !== getCurrentDbClientSnapshot()) changed();
  };
  const write = () => { delivery(); assertLease(); };
  write();
  type Receipt = { worker: LifecycleTarget; stamp: number; status: 'idle' | 'done'; archived: boolean };
  let pending: Receipt | undefined;
  function matchesReceipt(receipt: Receipt) {
    delivery();
    const { worker, stamp, status, archived } = receipt;
    const found = withDatabase(db => db.prepare(`SELECT 1 FROM orca_workers w JOIN sessions s ON s.id=w.session_id
      JOIN orca_teams t ON t.id=w.team_id WHERE w.id=? AND w.team_id=? AND s.id=? AND t.lead_session_id=?
      AND w.updated_at=? AND w.status=? AND (?=0 OR (s.status='archived' AND s.updated_at=?))`)
      .get(worker.id, worker.teamId, worker.sessionId, leadId, stamp, status, Number(archived), stamp));
    delivery();
    return Boolean(found);
  }
  function transaction(worker: LifecycleTarget, apply: (db: Database.Database, stamp: number) => Receipt | false) {
    write();
    const previous = pending;
    try {
      return withDatabase(db => db.transaction(() => {
        write();
        const row = db.prepare(`SELECT w.updated_at AS stamp FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id
          WHERE w.id=? AND w.session_id=? AND t.id=? AND t.lead_session_id=? AND t.status='active'
          AND w.execution_device_id IS ? AND w.remote_session_id IS ?`)
          .get(worker.id, worker.sessionId, worker.teamId, leadId, worker.executionDevice?.deviceId ?? null,
            worker.executionDevice?.remoteSessionId ?? null) as { stamp: number } | undefined;
        if (!row) return changed();
        const result = apply(db, Math.max(Date.now(), row.stamp + 1));
        write();
        if (result) pending = result;
        return Boolean(result);
      }).immediate());
    } catch (error) {
      if (pending && pending !== previous && matchesReceipt(pending)) return true;
      throw error;
    }
  }
  return {
    write, delivery,
    readReceipt() {
      return pending && (pending.archived || pending.status === 'idle') && matchesReceipt(pending)
        ? pending.worker.id : undefined;
    },
    acknowledge(worker: LifecycleTarget) {
      return transaction(worker, (db, stamp) => db.prepare(`UPDATE orca_workers SET status='idle',idle_since=?,updated_at=?
        WHERE id=? AND status='done'`).run(stamp, stamp, worker.id).changes
        ? {worker, stamp, status: 'idle', archived: false} : false);
    },
    restore(worker: LifecycleTarget) {
      write();
      if (!pending || pending.status !== 'idle' || pending.worker.id !== worker.id) return false;
      const original = pending;
      const restored = transaction(worker, (db, stamp) => db.prepare(`UPDATE orca_workers SET status='done',idle_since=NULL,updated_at=?
        WHERE id=? AND status='idle' AND idle_since=? AND updated_at=?`).run(stamp, worker.id, original.stamp, original.stamp).changes
        ? {worker, stamp, status: 'done', archived: false} : false);
      pending = undefined;
      return restored;
    },
    async archive(worker: LifecycleTarget, run: () => Promise<void>) {
      let stopped = false;
      let released = false;
      let active = true;
      const check = () => { write(); if (!active) changed(); };
      try {
        await archiveScope.run({ target: worker, confirm(id, stage) {
          check();
          if (id !== worker.id) changed();
          if (stage === 'stop') stopped = true;
          else released = true;
        }, commit() {
          check();
          transaction(worker, (db, stamp) => {
            const updated = db.prepare(`UPDATE sessions SET status='archived',updated_at=? WHERE id=? AND status!='deleted'`)
              .run(stamp, worker.sessionId);
            const member = db.prepare(`UPDATE orca_workers SET status='done',updated_at=?,
              remote_stop_confirmed_at=CASE WHEN ? THEN ? ELSE remote_stop_confirmed_at END,
              remote_released_at=CASE WHEN ? THEN ? ELSE remote_released_at END WHERE id=?
              AND ((execution_device_id IS NULL OR remote_session_id IS NULL) OR ?)`)
              .run(stamp, Number(stopped), stamp, Number(released), stamp, worker.id, Number(stopped && released));
            if (!updated.changes || !member.changes) return changed();
            return { worker, stamp, status: 'done', archived: true };
          });
          invalidateSessionGetFlight(worker.sessionId);
          write();
          cleanupSessionRuntimeForTerminalStatus(worker.sessionId, 'archived');
          output?.broadcastSessionPatch(worker.sessionId, { status: 'archived' });
          void output?.compactSessionToolResults({ client, sessionId: worker.sessionId, assertCurrent: write });
        } }, run);
        if (!pending?.archived) changed();
      } finally { active = false; }
    },
  };
}
export type WorkerLifecycleWriter = ReturnType<typeof captureWorkerLifecycleWriter>;

export async function markWorkerIdleIfStatus(
  workerId: string,
  expectedStatus: OrcaWorkerStatus,
): Promise<boolean> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const result = await db
    .update(orcaWorkers)
    .set({ status: 'idle', idleSince: now, updatedAt: now })
    .where(and(eq(orcaWorkers.id, workerId), eq(orcaWorkers.status, expectedStatus)))
    .run();
  return result.changes > 0;
}

export async function restoreWorkerDoneIfIdle(workerId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  const result = await db
    .update(orcaWorkers)
    .set({ status: 'done', idleSince: null, updatedAt: now })
    .where(and(eq(orcaWorkers.id, workerId), eq(orcaWorkers.status, 'idle')))
    .run();
  return result.changes > 0;
}

export async function removeWorker(workerId: string, assertCurrent?: () => void): Promise<void> {
  const client = getDbClient();
  const removedSessionId = await client.tx('orca.removeWorker', {
    workerId,
    now: Date.now(),
  }, [], assertCurrent);
  assertCurrent?.();
  if (removedSessionId) {
    output?.broadcastSessionPatch(removedSessionId, { status: 'archived', orcaRole: null });
    notePersistedOrcaWorkerSession(removedSessionId, false, client);
    void output?.compactSessionToolResults(assertCurrent ? { client, sessionId: removedSessionId, assertCurrent } : { client, sessionId: removedSessionId });
  }
}

export async function setWorkerFocus(teamId: string, workerId: string, leadSessionId?: string, assertCurrent?: () => void): Promise<void> {
  await getDbClient().tx('orca.setWorkerFocus', { teamId, workerId, leadSessionId, now: Date.now() }, [], assertCurrent);
}

export async function archiveSingleWorkerSession(sessionId: string, beforeMutation?: () => Promise<void>, assertCurrent?: () => void): Promise<void> {
  const scoped = archiveScope.getStore();
  if (scoped) {
    if (sessionId !== scoped.target.sessionId) throwIpcError('PRECONDITION_FAILED', 'Worker archive target changed');
    return withSessionRouteLock(sessionId, async () => { await beforeMutation?.(); scoped.commit(); });
  }
  const client = getDbClient();
  const changed = await withSessionRouteLock(sessionId, async () => {
    await beforeMutation?.();
    const result = await client.drizzle
      .update(sessions)
      .set({ status: 'archived', updatedAt: Date.now() })
      .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted')))
      .run();
    if (result.changes === 0) return false;
    cleanupSessionRuntimeForTerminalStatus(sessionId, 'archived');
    return true;
  });
  if (changed) {
    output?.broadcastSessionPatch(sessionId, { status: 'archived' });
    void output?.compactSessionToolResults(assertCurrent ? { client, sessionId, assertCurrent } : { client, sessionId });
  }
}

async function listActiveWorkerSessionIdsForTeam(teamId: string): Promise<string[]> {
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(orcaWorkers)
    .innerJoin(sessions, eq(orcaWorkers.sessionId, sessions.id))
    .where(and(eq(orcaWorkers.teamId, teamId), eq(sessions.status, 'active')))
    .orderBy(sessions.id);
  return rows.map((row) => row.id);
}

async function listActiveWorkerSessionIdsForInactiveTeams(
  leadSessionId: string,
): Promise<string[]> {
  const rows = await getDbClient().drizzle
    .select({ id: sessions.id })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .innerJoin(sessions, eq(orcaWorkers.sessionId, sessions.id))
    .where(and(
      eq(orcaTeams.leadSessionId, leadSessionId),
      ne(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
    ))
    .orderBy(sessions.id);
  return rows.map((row) => row.id);
}

export async function setSessionOrcaRole(
  sessionId: string,
  role: OrcaRole | null,
  options: { owner?: CurrentDbClientSnapshot; assertCurrent?: () => void } = {},
): Promise<void> {
  const owner = options.owner ?? getCurrentDbClientSnapshot();
  const assertCurrent = () => {
    options.assertCurrent?.();
    if (!owner || getCurrentDbClientSnapshot() !== owner) {
      throw new Error('[REMOTE_AGENT_EXPIRED] The task owner has changed.');
    }
  };
  assertCurrent();
  const db = drizzleForWrite(owner!.client, options.assertCurrent && assertCurrent);
  const changed = await db.update(sessions).set({ orcaRole: role }).where(and(
    eq(sessions.id, sessionId),
    role === 'lead' ? sql`NOT (${sessions.source} = 'side-chat' AND ${sessions.status} <> 'active')` : undefined,
  )).returning({ orcaRemoteLead: sessions.orcaRemoteLead }).all();
  assertCurrent();
  if (changed[0]) {
    notePersistedOrcaWorkerSession(sessionId, role === 'worker' || Boolean(changed[0].orcaRemoteLead), owner!.client);
    output?.broadcastSessionPatch(sessionId, { orcaRole: role });
  } else if (role === 'lead') {
    throwIpcError('PRECONDITION_FAILED', 'Lead is no longer active');
  }
}

export async function getTeamById(id: string): Promise<OrcaTeamRecord | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select()
    .from(orcaTeams)
    .where(eq(orcaTeams.id, id))
    .limit(1);
  return row ? teamToRecord(row) : null;
}

function teamToRecord(row: typeof orcaTeams.$inferSelect): OrcaTeamRecord {
  return {
    id: row.id,
    leadSessionId: row.leadSessionId,
    status: row.status as OrcaTeamStatus,
    workerPermissionMode: (row.workerPermissionMode as OrcaWorkerPermissionMode | null) ?? null,
    completedAt: msToIso(row.completedAt),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

type WorkerModelSessionRow = Pick<typeof sessions.$inferSelect, 'id' | 'agentKind' | 'agentDeviceId'
  | 'providerId' | 'model' | 'effort' | 'fastMode' | 'scheduledModelBaseline' | 'pendingModelChoice' | 'remoteHostId'>;

function projectWorkerModelIdentity(session: WorkerModelSessionRow): OrcaRemoteWorkerModelIdentity {
  const projected = projectSessionRuntimeFields({
    id: session.id,
    agentKind: session.agentKind as Parameters<typeof projectSessionRuntimeFields>[0]['agentKind'],
    agentDeviceId: session.agentDeviceId,
    providerId: session.providerId,
    model: session.model,
    effort: session.effort as Parameters<typeof projectSessionRuntimeFields>[0]['effort'],
    fastMode: session.fastMode ?? false,
    scheduledModelBaseline: session.scheduledModelBaseline,
    pendingModelChoice: session.pendingModelChoice,
  });
  const providerId = projected.providerId === undefined ? session.providerId : projected.providerId;
  return {
    agentKind: dbToMakerEngineKind(projected.agentKind ?? session.agentKind),
    model: projected.model ?? session.model,
    effort: projected.runtimeEffective ? projected.runtimeEffective.effort : projected.effort ?? session.effort ?? null,
    ...(providerId ? { providerId } : {}),
    ...(projected.modelGroupBinding?.routeName ? { modelGroupRouteName: projected.modelGroupBinding.routeName } : {}),
    ...(session.agentDeviceId && !session.remoteHostId ? { agentDeviceId: session.agentDeviceId } : {}),
  };
}

export async function attachRemoteWorkerModelIdentities(
  rows: Array<Record<string, unknown>>,
  options: unknown,
  leadDeviceId: string | undefined,
): Promise<Array<Record<string, unknown>>> {
  const ids = leadDeviceId ? orcaWorkerModelSessionIds(options) : [];
  if (!ids.length) return rows;
  const owner = getCurrentDbClientSnapshot();
  if (!owner) return rows;
  try {
    const linked = await owner.client.drizzle.select({
      id: sessions.id, agentKind: sessions.agentKind, agentDeviceId: sessions.agentDeviceId,
      providerId: sessions.providerId, model: sessions.model, effort: sessions.effort,
      fastMode: sessions.fastMode, scheduledModelBaseline: sessions.scheduledModelBaseline,
      pendingModelChoice: sessions.pendingModelChoice, remoteHostId: sessions.remoteHostId,
      orcaRemoteLead: sessions.orcaRemoteLead,
    }).from(sessions).where(and(
      inArray(sessions.id, ids), eq(sessions.status, 'active'), isNotNull(sessions.orcaRemoteLead),
    ));
    if (getCurrentDbClientSnapshot() !== owner) return rows;
    const result = [...rows];
    for (const session of linked) {
      const lead = parseOrcaRemoteLead(session.orcaRemoteLead);
      if (!lead || lead.leadDeviceId !== leadDeviceId || lead.releasedAt !== undefined) continue;
      const workerModelIdentity = projectWorkerModelIdentity(session);
      const index = result.findIndex(row => row.sessionId === session.id);
      if (index < 0) result.push({ sessionId: session.id, isTurnRunning: false, workerModelIdentity });
      else result[index] = { ...result[index], workerModelIdentity };
    }
    return result;
  } catch {
    return rows;
  }
}

function workerToRecord(
  worker: typeof orcaWorkers.$inferSelect,
  team: typeof orcaTeams.$inferSelect,
  session: typeof sessions.$inferSelect,
  bot?: OrcaWorkerBotIdentity,
): OrcaWorkerRecord {
  const execution = worker.executionDeviceId && worker.remoteSessionId
    ? remoteWorkerStatusProvider?.(worker.sessionId, worker.executionDeviceId)
    : undefined;
  const { modelIdentity, bot: remoteBot, ...executionStatus } = execution ?? {};
  const resolvedBot = bot ?? remoteBot;
  const identity = worker.executionDeviceId ? modelIdentity : projectWorkerModelIdentity(session);
  const sourceId = identity ? identity.providerId : session.agentKind === 'acp' ? session.providerId : undefined;
  const modelGroupRouteName = identity?.modelGroupRouteName;
  return {
    id: worker.id,
    teamId: worker.teamId,
    leadSessionId: team.leadSessionId,
    sessionId: worker.sessionId,
    status: worker.status as OrcaWorkerStatus,
    label: worker.label,
    worktreeBranch: worker.worktreeBranch,
    role: worker.role,
    focused: worker.focused,
    idleSince: msToIso(worker.idleSince),
    createdAt: new Date(worker.createdAt).toISOString(),
    updatedAt: new Date(worker.updatedAt).toISOString(),
    ...(session.status === 'archived' ? { archived: true } : {}),
    ...(resolvedBot ? { bot: resolvedBot } : {}),
    session: {
      id: session.id,
      title: session.title,
      agentKind: session.agentKind === 'acp' ? 'acp' : fromDbAgentKind(session.agentKind),
      workingDir: session.workingDir ?? '',
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      fastMode: (session.fastMode ?? false),
      sdkSessionId: session.sdkSessionId ?? undefined,
      agentDeviceId: session.agentDeviceId && !session.remoteHostId ? session.agentDeviceId : null,
      ...(sourceId ? { providerId: sourceId } : {}),
      ...(modelGroupRouteName ? { modelGroupRouteName } : {}),
    },
    ...(identity ? { modelIdentity: identity } : {}),
    ...(worker.executionDeviceId && worker.remoteSessionId
      ? {
          executionDevice: {
            deviceId: worker.executionDeviceId,
            remoteSessionId: worker.remoteSessionId,
            ...executionStatus,
          },
        }
      : {}),
  };
}

export interface RemoteWorkerRow {
  workerId: string;
  teamId: string;
  leadSessionId: string;
  proxySessionId: string;
  deviceId: string;
  remoteSessionId: string;
  lastBridgedMessageId: string | null;
  pendingReport: OrcaRemotePendingReport | null;
  remoteStopConfirmedAt: number | null;
  worktreeBranch?: string;
}

export async function addRemoteWorker(input: {
  workerId: string; teamId: string; proxySessionId: string;
  deviceId: string; remoteSessionId: string; label: string; role: string;
  proxySession?: OrcaRemoteWorkerProxySessionSeed;
  ownedWorktree?: { branch: string; leadSessionId: string; assertCurrent(): void };
}): Promise<void> {
  const client = getDbClient();
  const args = {
    id: input.workerId, teamId: input.teamId, sessionId: input.proxySessionId,
    label: input.label, role: input.role, status: 'idle', focused: false,
    remoteExecution: { deviceId: input.deviceId, remoteSessionId: input.remoteSessionId, proxySession: input.proxySession },
    now: Date.now(),
  };
  if (input.ownedWorktree) {
    const { branch, leadSessionId, assertCurrent } = input.ownedWorktree;
    if (!input.proxySession || !client.withMemberDatabase) throw new Error('[PRECONDITION_FAILED] Worker registration writer unavailable');
    client.withMemberDatabase(db => orcaUpsertWorker(db, { ...args, worktreeBranch: branch, ownedLeadId: leadSessionId }, assertCurrent));
    invalidateSessionGetFlight();
  } else {
    await client.tx('orca.upsertWorker', args);
  }
  if (input.proxySession?.hiddenAt != null) noteSessionHidden(input.proxySessionId, true, client);
}

export async function readOwnedRemoteWorkerRegistration(entry: LeadOwnedWorker) {
  const db = getDbClient().drizzle;
  const [row] = await db.select({ worker: orcaWorkers, team: orcaTeams, session: sessions })
    .from(orcaWorkers).innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .leftJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(eq(orcaWorkers.id, entry.workerId)).limit(1);
  if (!row) {
    const [proxy] = await db.select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.id, entry.proxySessionId)).limit(1);
    return proxy ? 'changed' : 'missing';
  }
  if (row.worker.teamId !== entry.teamId || row.team.leadSessionId !== entry.leadSessionId ||
      row.worker.sessionId !== entry.proxySessionId || !row.session ||
      row.worker.executionDeviceId !== entry.deviceId || row.worker.remoteSessionId !== entry.sessionId ||
      !entry.ready || row.worker.worktreeBranch !== entry.ready.branch) return 'changed';
  return row.team.status === 'active' && row.session.status === 'active' ? 'attached' : 'archived';
}

export async function settleOwnedRemoteWorkerRegistration(entry: LeadOwnedWorker, assertCurrent: () => void) {
  const client = getDbClient();
  if (!entry.ready || !client.withMemberDatabase) throw new Error('[PRECONDITION_FAILED] Worker registration writer unavailable');
  const branch = entry.ready.branch;
  let archivedProxy = false;
  await withSessionRouteLock(entry.proxySessionId, async () => {
    assertCurrent();
    client.withMemberDatabase!(db => db.transaction(() => {
      assertCurrent();
      const worker = db.prepare(`SELECT 1 FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id
        WHERE w.id=? AND w.team_id=? AND w.session_id=? AND w.remote_session_id=? AND
        w.execution_device_id=? AND w.worktree_branch=? AND t.lead_session_id=?`)
        .get(entry.workerId, entry.teamId, entry.proxySessionId, entry.sessionId, entry.deviceId, branch, entry.leadSessionId);
      if (!worker) throw new Error('[PRECONDITION_FAILED] Worker registration changed');
      const now = Date.now();
      const proxy = db.prepare(`UPDATE sessions SET status='archived',updated_at=? WHERE id=? AND status!='deleted'`)
        .run(now, entry.proxySessionId);
      archivedProxy = proxy.changes > 0;
      if (!archivedProxy && !db.prepare("SELECT 1 FROM sessions WHERE id=? AND status='deleted'").get(entry.proxySessionId)) {
        throw new Error('[PRECONDITION_FAILED] Worker proxy is unavailable');
      }
      db.prepare(`UPDATE orca_workers SET status='done',remote_stop_confirmed_at=?,remote_released_at=?,updated_at=? WHERE id=?`)
        .run(now, now, now, entry.workerId);
      assertCurrent();
    }).immediate());
    cleanupSessionRuntimeForTerminalStatus(entry.proxySessionId, 'archived');
    invalidateSessionGetFlight(entry.proxySessionId);
  });
  assertCurrent();
  if (archivedProxy) output?.broadcastSessionPatch(entry.proxySessionId, { status: 'archived' });
}

export async function setWorkerRemoteExecution(
  workerId: string,
  input: { deviceId: string; remoteSessionId: string },
): Promise<void> {
  const db = getDbClient();
  await db
    .drizzle.update(orcaWorkers)
    .set({ executionDeviceId: input.deviceId, remoteSessionId: input.remoteSessionId, updatedAt: Date.now() })
    .where(eq(orcaWorkers.id, workerId));
  await db.drizzle.delete(orcaRemoteOpens).where(eq(orcaRemoteOpens.remoteSessionId, input.remoteSessionId));
}

export async function saveWorkerRemoteReport(
  workerId: string,
  pending: OrcaRemotePendingReport | null,
  lastBridgedMessageId?: string,
  markWorkerDone = false,
): Promise<void> {
  const db = getDbClient();
  await db
    .drizzle.update(orcaWorkers)
    .set({ pendingRemoteReport: pending ? JSON.stringify(pending) : null,
      ...(lastBridgedMessageId ? { lastBridgedMessageId } : {}),
      ...(markWorkerDone ? { status: 'done' as const, updatedAt: Date.now() } : {}) })
    .where(eq(orcaWorkers.id, workerId));
}

export async function saveRemoteWorkerOpen(deviceId: string, remoteSessionId: string): Promise<void> {
  await getDbClient().drizzle.insert(orcaRemoteOpens).values({ deviceId, remoteSessionId, createdAt: Date.now() });
}

export async function removeRemoteWorkerOpen(remoteSessionId: string): Promise<void> {
  await getDbClient().drizzle.delete(orcaRemoteOpens).where(eq(orcaRemoteOpens.remoteSessionId, remoteSessionId));
}

export async function listOrphanRemoteWorkerOpens(remoteSessionId?: string) {
  return getDbClient().drizzle.select({ deviceId: orcaRemoteOpens.deviceId,
    remoteSessionId: orcaRemoteOpens.remoteSessionId, createdAt: orcaRemoteOpens.createdAt })
    .from(orcaRemoteOpens).leftJoin(orcaWorkers, and(
      eq(orcaWorkers.remoteSessionId, orcaRemoteOpens.remoteSessionId),
      eq(orcaWorkers.executionDeviceId, orcaRemoteOpens.deviceId),
    )).where(and(isNull(orcaWorkers.id),
      remoteSessionId ? eq(orcaRemoteOpens.remoteSessionId, remoteSessionId) : undefined));
}

export async function markWorkerRemoteStopConfirmed(workerId: string, at = Date.now()): Promise<void> {
  const scoped = archiveScope.getStore();
  if (scoped) return scoped.confirm(workerId, 'stop');
  await getDbClient().drizzle.update(orcaWorkers)
    .set({ remoteStopConfirmedAt: at }).where(eq(orcaWorkers.id, workerId));
}

export async function getWorkerRemoteReleaseState(workerId: string) {
  const [row] = await getDbClient().drizzle.select({
    remoteStopConfirmedAt: orcaWorkers.remoteStopConfirmedAt, remoteReleasedAt: orcaWorkers.remoteReleasedAt,
    sessionStatus: sessions.status, orcaRole: sessions.orcaRole,
  }).from(orcaWorkers).innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(eq(orcaWorkers.id, workerId)).limit(1);
  return row ? { remoteStopConfirmedAt: row.remoteStopConfirmedAt, remoteReleasedAt: row.remoteReleasedAt,
    removeAfterRelease: row.sessionStatus !== 'active' && row.orcaRole === null } : null;
}

function parsePendingReport(raw: string | null): OrcaRemotePendingReport | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as OrcaRemotePendingReport;
    if (!Array.isArray(value.clientIds) || value.clientIds.length === 0 || value.clientIds.length > 64 ||
      !value.clientIds.every((id) => typeof id === 'string' && id.length > 0) ||
      !(value.baselineMessageId === null || typeof value.baselineMessageId === 'string')) return null;
    const delivery = value.delivery;
    for (let receipt = delivery; receipt !== undefined; receipt = receipt.previous) {
      if (!receipt || typeof receipt.clientId !== 'string' || !receipt.clientId ||
        !Array.isArray(receipt.inputClientIds) || !receipt.inputClientIds.length || receipt.inputClientIds.length > 64 ||
        !receipt.inputClientIds.every(id => typeof id === 'string' && id.length > 0) ||
        (receipt.kind !== 'manual' && receipt.kind !== 'automatic') ||
        (receipt.messageId !== undefined && typeof receipt.messageId !== 'string')) return null;
    }
    return { clientIds: value.clientIds, baselineMessageId: value.baselineMessageId,
      ...(delivery ? { delivery } : {}) };
  } catch { return null; }
}

export async function markWorkerRemoteReleased(workerId: string, at = Date.now()): Promise<void> {
  const scoped = archiveScope.getStore();
  if (scoped) return scoped.confirm(workerId, 'release');
  await getDbClient()
    .drizzle.update(orcaWorkers)
    .set({ remoteReleasedAt: at })
    .where(eq(orcaWorkers.id, workerId));
}

function remoteWorkerRow(
  worker: typeof orcaWorkers.$inferSelect,
  team: typeof orcaTeams.$inferSelect,
): RemoteWorkerRow | null {
  if (!worker.executionDeviceId || !worker.remoteSessionId) return null;
  return {
    workerId: worker.id,
    teamId: worker.teamId,
    leadSessionId: team.leadSessionId,
    proxySessionId: worker.sessionId,
    deviceId: worker.executionDeviceId,
    remoteSessionId: worker.remoteSessionId,
    lastBridgedMessageId: worker.lastBridgedMessageId,
    pendingReport: parsePendingReport(worker.pendingRemoteReport),
    remoteStopConfirmedAt: worker.remoteStopConfirmedAt,
    ...(worker.worktreeBranch ? { worktreeBranch: worker.worktreeBranch } : {}),
  };
}

export async function listActiveRemoteWorkers(): Promise<RemoteWorkerRow[]> {
  const rows = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(
      eq(orcaTeams.status, 'active'),
      eq(sessions.status, 'active'),
      isNotNull(orcaWorkers.executionDeviceId),
    ));
  return rows.flatMap((row) => remoteWorkerRow(row.worker, row.team) ?? []);
}

export async function listUnreleasedEndedRemoteWorkers(): Promise<RemoteWorkerRow[]> {
  const rows = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams, session: sessions })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .innerJoin(sessions, eq(sessions.id, orcaWorkers.sessionId))
    .where(and(isNotNull(orcaWorkers.executionDeviceId), isNull(orcaWorkers.remoteReleasedAt)));
  return rows
    .filter((row) => row.team.status !== 'active' || row.session.status !== 'active')
    .flatMap((row) => remoteWorkerRow(row.worker, row.team) ?? []);
}

export async function getRemoteWorkerByProxySession(proxySessionId: string): Promise<RemoteWorkerRow | null> {
  const [row] = await getDbClient()
    .drizzle.select({ worker: orcaWorkers, team: orcaTeams })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
    .where(eq(orcaWorkers.sessionId, proxySessionId))
    .limit(1);
  return row ? remoteWorkerRow(row.worker, row.team) : null;
}

function fromDbAgentKind(agentKind: string): MakerAgentKind {
  return agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'claude-code';
}

function msToIso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}
