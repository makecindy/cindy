import type { OrcaExecutionDirectory } from './orcaRemoteWorkers.js';
import type { OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import type { EngineKind } from '@cindy/maker-core';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { WorkerOwnedWorktree } from '../../shared/orca-worker-project';
import type { OrcaRemoteWorkerRuntime } from './orcaRemoteWorkerRuntime.js';

export interface OrcaDiagnosticTeamSnapshot {
  id: string;
  leadSessionId: string;
  status: string;
}

export interface OrcaDiagnosticWorkerSnapshot {
  id: string;
  sessionId: string;
  status: string;
  label: string | null;
  role: string;
  focused: boolean;
  idleSince: string | null;
  updatedAt: string;
  archived?: boolean;
  session: {
    agentKind: EngineKind;
    model: string;
    effort: string | null;
    workingDir: string;
  };
  executionDevice?: {
    deviceId: string;
    deviceName?: string;
    reachable?: boolean;
    workingDir?: string;
  };
}

export interface OrcaTurnErrorSummary {
  message: string;
  reason?: string;
  sdkError?: string;
  toolLoop?: string;
  createdAt: number;
}

export function projectOrcaTurnErrorSummary(
  content: unknown,
  createdAt: number,
): OrcaTurnErrorSummary | null {
  if (!content || typeof content !== 'object') return null;
  const row = content as Record<string, unknown>;
  const message = typeof row.message === 'string' && row.message
    ? redactSensitiveText(row.message)
    : '';
  if (!message) return null;
  const toolLoop =
    typeof row.toolLoop === 'string'
      ? row.toolLoop
      : row.toolLoop && typeof row.toolLoop === 'object'
        ? JSON.stringify(row.toolLoop)
        : '';
  return {
    message,
    ...(typeof row.reason === 'string' && row.reason
      ? { reason: redactSensitiveText(row.reason) }
      : {}),
    ...(typeof row.sdkError === 'string' && row.sdkError
      ? { sdkError: redactSensitiveText(row.sdkError) }
      : {}),
    ...(toolLoop ? { toolLoop: redactSensitiveText(toolLoop) } : {}),
    createdAt,
  };
}

function redactTurnErrorSummary(summary: OrcaTurnErrorSummary): OrcaTurnErrorSummary {
  return {
    ...summary,
    message: redactSensitiveText(summary.message),
    ...(summary.reason ? { reason: redactSensitiveText(summary.reason) } : {}),
    ...(summary.sdkError ? { sdkError: redactSensitiveText(summary.sdkError) } : {}),
    ...(summary.toolLoop ? { toolLoop: redactSensitiveText(summary.toolLoop) } : {}),
  };
}

export interface OrcaDiagnosticsDeps {
  readActiveTeam(leadSessionId: string): Promise<OrcaDiagnosticTeamSnapshot | null>;
  readLatestTeam?(leadSessionId: string): Promise<OrcaDiagnosticTeamSnapshot | null>;
  listWorkersByLead(leadSessionId: string): Promise<OrcaDiagnosticWorkerSnapshot[]>;
  listWorkersByTeamIncludingArchived?(teamId: string): Promise<OrcaDiagnosticWorkerSnapshot[]>;
  getSessionStatus(sessionId: string): string;
  readSessionActivity?(sessionId: string): Promise<Pick<SessionActivitySnapshot, 'phase' | 'interactionKind'> | null>;
  getWorkerFlowStatus(sessionId: string): Promise<{
    isWorking: boolean;
    willQueue: boolean;
    queuedCount: number;
    queuePaused: boolean;
  }>;
  readLatestAssistantMessage(workerSessionId: string): Promise<string>;
  readLatestTurnError?(workerSessionId: string): Promise<OrcaTurnErrorSummary | null>;
  getWorkerWorktree?(sessionId: string): WorkerOwnedWorktree | undefined;
}

export function withRemoteWorkerDiagnostics(
  local: OrcaDiagnosticsDeps,
  remote?: Pick<OrcaRemoteWorkerRuntime, 'isRemote' | 'isReachable' | 'isTurnRunning' | 'latestReply'>,
): OrcaDiagnosticsDeps {
  if (!remote) return local;
  return {
    ...local,
    async readSessionActivity(id) {
      return remote.isRemote(id) ? null : (local.readSessionActivity?.(id) ?? null);
    },
    getSessionStatus(id) {
      if (!remote.isRemote(id)) return local.getSessionStatus(id);
      if (!remote.isReachable(id)) return 'unreachable';
      return remote.isTurnRunning(id, 'confirmed') ? 'running' : 'idle';
    },
    async getWorkerFlowStatus(id) {
      if (!remote.isRemote(id)) return local.getWorkerFlowStatus(id);
      const running = remote.isReachable(id) && remote.isTurnRunning(id, 'confirmed');
      return { isWorking: running, willQueue: running, queuedCount: 0, queuePaused: false };
    },
    readLatestAssistantMessage: id => remote.isRemote(id) ? remote.latestReply(id) : local.readLatestAssistantMessage(id),
    async readLatestTurnError(id) {
      return remote.isRemote(id) ? null : (local.readLatestTurnError?.(id) ?? null);
    },
  };
}

export type OrcaDiagnosticResult<T extends object> =
  | ({ ok: true } & T)
  | { ok: false; errorCode: 'WORKER_NOT_FOUND'; message: string };

function idleMs(worker: OrcaDiagnosticWorkerSnapshot): number | null {
  const source = worker.idleSince
    ? Date.parse(worker.idleSince)
    : Date.parse(worker.updatedAt);
  if (!Number.isFinite(source)) return null;
  return Math.max(0, Date.now() - source);
}

async function toWorkerSummary(deps: OrcaDiagnosticsDeps, worker: OrcaDiagnosticWorkerSnapshot) {
  const archived = worker.archived === true;
  const worktree = archived || worker.executionDevice ? undefined : deps.getWorkerWorktree?.(worker.sessionId);
  const sessionStatus = archived ? 'archived' : deps.getSessionStatus(worker.sessionId);
  const remoteRunning = worker.executionDevice && sessionStatus === 'running';
  const flow = archived
    ? { isWorking: false, willQueue: false, queuedCount: 0, queuePaused: false }
    : await deps.getWorkerFlowStatus(worker.sessionId);
  const activity = archived || worker.executionDevice ? null : await deps.readSessionActivity?.(worker.sessionId);
  const waitingForUser = activity ? activity.phase === 'needs-interaction' : null;
  return {
    worker_id: worker.id,
    session_id: worker.sessionId,
    status: remoteRunning ? 'running' : worker.status,
    ...(archived ? { archived: true } : {}),
    session_status: sessionStatus,
    activity_phase: activity?.phase ?? null,
    waiting_for_user: waitingForUser,
    interaction_kind: waitingForUser ? activity?.interactionKind ?? null : null,
    idle_ms: remoteRunning ? null : idleMs(worker),
    restored_from_storage: sessionStatus === 'not_running',
    is_working: flow.isWorking,
    will_queue: flow.willQueue,
    queued_count: flow.queuedCount,
    queue_paused: flow.queuePaused,
    label: worker.label,
    role: worker.role,
    agent_kind: worker.session.agentKind,
    model: worker.session.model,
    effort: worker.session.effort ?? null,
    focused: worker.focused,
    working_dir: worker.executionDevice?.workingDir ?? worker.session.workingDir,
    owns_worktree: !!worktree,
    ...(worktree ? { worktree } : {}),
    ...(worker.executionDevice
      ? {
          execution_device: {
            device_id: worker.executionDevice.deviceId,
            device_name: worker.executionDevice.deviceName ?? null,
            reachable: worker.executionDevice.reachable ?? null,
          },
        }
      : {}),
  };
}

type OrcaWorkerSummary = Awaited<ReturnType<typeof toWorkerSummary>>;

async function readDiagnosticWorkers(
  deps: OrcaDiagnosticsDeps,
  leadSessionId: string,
): Promise<OrcaWorkerSummary[]> {
  const workers = await deps.listWorkersByLead(leadSessionId);
  return Promise.all(workers.map((worker) => toWorkerSummary(deps, worker)));
}

async function findDiagnosticWorker(
  deps: OrcaDiagnosticsDeps,
  leadSessionId: string,
  workerId: string,
): Promise<OrcaWorkerSummary | null> {
  const workers = await readDiagnosticWorkers(deps, leadSessionId);
  return workers.find((w) => w.worker_id === workerId || w.session_id === workerId) ?? null;
}

export async function getOrcaWorkspaceInfoReadOnly(
  deps: OrcaDiagnosticsDeps,
  leadSessionId: string,
  listExecutionDirectory?: () => Promise<OrcaExecutionDirectory>,
  remoteWorkerModel?: OrcaRemoteWorkerDefault,
  options?: { includeArchived?: boolean },
): Promise<{
  ok: true;
  workflow: {
    workflow_id: string;
    lead_session_id: string;
    status: string;
  } | null;
  ui_capacity: number;
  worker_count: number;
  workers: OrcaWorkerSummary[];
  executionDirectoryAuthoritative?: true;
  remote_worker_default?: OrcaRemoteWorkerDefault;
  execution_devices?: Array<{ device_id: string; name: string; platform: string | null; supported: boolean }>;
}> {
  const includeArchived = options?.includeArchived === true;
  const active = await deps.readActiveTeam(leadSessionId);
  const team = active ?? (includeArchived ? (await deps.readLatestTeam?.(leadSessionId)) ?? null : null);
  const workers = !team
    ? []
    : includeArchived && deps.listWorkersByTeamIncludingArchived
      ? await Promise.all((await deps.listWorkersByTeamIncludingArchived(team.id)).map((worker) => toWorkerSummary(deps, worker)))
      : active
        ? await readDiagnosticWorkers(deps, leadSessionId)
        : [];
  const activeWorkerCount = workers.filter((worker) => worker.archived !== true).length;
  const directory = listExecutionDirectory
    ? await listExecutionDirectory().catch(() => ({ devices: [], authoritative: false }))
    : undefined;
  return {
    ok: true,
    workflow: team ? {
      workflow_id: team.id,
      lead_session_id: team.leadSessionId,
      status: team.status,
    } : null,
    ui_capacity: 1,
    worker_count: activeWorkerCount,
    workers,
    ...(directory?.authoritative ? { executionDirectoryAuthoritative: true } : {}),
    ...(remoteWorkerModel ? { remote_worker_default: remoteWorkerModel } : {}),
    ...(directory ? { execution_devices: directory.devices.map(device => ({
      device_id: device.deviceId,
      name: device.name,
      platform: device.platform,
      supported: device.supported,
    })) } : {}),
  };
}

export async function getOrcaWorkerDiagnosticStatusReadOnly(
  deps: OrcaDiagnosticsDeps,
  leadSessionId: string,
  workerId: string,
): Promise<OrcaDiagnosticResult<{
  worker_id: string;
  session_id: string;
  status: string;
  session_status: string;
  idle_ms: number | null;
  restored_from_storage: boolean;
  activity_phase: string | null;
  waiting_for_user: boolean | null;
  interaction_kind: string | null;
}>> {
  const worker = await findDiagnosticWorker(deps, leadSessionId, workerId);
  if (!worker) {
    return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${workerId} not found` };
  }
  return {
    ok: true,
    worker_id: worker.worker_id,
    session_id: worker.session_id,
    status: worker.status,
    session_status: worker.session_status,
    idle_ms: worker.idle_ms,
    restored_from_storage: worker.restored_from_storage,
    activity_phase: worker.activity_phase,
    waiting_for_user: worker.waiting_for_user,
    interaction_kind: worker.interaction_kind,
  };
}

export async function readOrcaWorkerOutputReadOnly(
  deps: OrcaDiagnosticsDeps,
  leadSessionId: string,
  workerId: string,
): Promise<OrcaDiagnosticResult<{
  worker_id: string;
  session_id: string;
  status: string;
  session_status: string;
  idle_ms: number | null;
  restored_from_storage: boolean;
  activity_phase: string | null;
  waiting_for_user: boolean | null;
  interaction_kind: string | null;
  result: string;
  turnError: {
    message: string;
    reason?: string;
    sdkError?: string;
    toolLoop?: string;
    createdAt: string;
  } | null;
}>> {
  const worker = await findDiagnosticWorker(deps, leadSessionId, workerId);
  if (!worker) {
    return { ok: false, errorCode: 'WORKER_NOT_FOUND', message: `worker ${workerId} not found` };
  }
  const summary = deps.readLatestTurnError
    ? await deps.readLatestTurnError(worker.session_id)
    : null;
  const safe = summary ? redactTurnErrorSummary(summary) : null;
  return {
    ok: true,
    worker_id: worker.worker_id,
    session_id: worker.session_id,
    status: worker.status,
    session_status: worker.session_status,
    idle_ms: worker.idle_ms,
    restored_from_storage: worker.restored_from_storage,
    activity_phase: worker.activity_phase,
    waiting_for_user: worker.waiting_for_user,
    interaction_kind: worker.interaction_kind,
    result: await deps.readLatestAssistantMessage(worker.session_id),
    turnError: safe
      ? {
          message: safe.message,
          ...(safe.reason ? { reason: safe.reason } : {}),
          ...(safe.sdkError ? { sdkError: safe.sdkError } : {}),
          ...(safe.toolLoop ? { toolLoop: safe.toolLoop } : {}),
          createdAt: new Date(safe.createdAt).toISOString(),
        }
      : null,
  };
}
