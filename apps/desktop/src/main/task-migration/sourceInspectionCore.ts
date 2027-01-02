import { TASK_MIGRATION_ESTIMATE_TIMEOUT_MS, TASK_MIGRATION_MAX_FILES, type TaskMigrationView } from '@cindy/device-link';
import {
  hasRestorableQueueSnapshotItem,
  isOrcaReportStopSnapshotMarker,
  queuedSnapshotMessages,
} from '../localDb/agentInputQueueSnapshots';
import type { DbClient } from '../localDb/client/DbClient';
import type { XdtshareAgentKind } from '../session-share/xdtshareFormat.pure';
import { MOVABLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { physicalWorktreeKey } from '../worktree/resourceLock';
import { queuedForMove, type LeftBehind, type QueuedMessage } from './leftBehindCore.js';
import { estimateWorkspace } from './workspace';

type Scope = { db: DbClient; assertCurrent(): void };

export interface SourceSession {
  id: string;
  workingDir: string;
  projectDir: string | null;
  workspaceKind: string;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  orcaRemoteLead: string | null;
  status: string;
  source: string;
  orcaRole: string | null;
  agentKind: XdtshareAgentKind;
  providerId: string | null;
  updatedAt: number;
}

const COPYABLE_SOURCES: readonly string[] = ['desktop', 'shared', 'feishu'];

export async function queuedInputForMove(
  scope: Scope,
  members: readonly Pick<SourceSession, 'id'>[],
): Promise<LeftBehind['queued']> {
  const messages: QueuedMessage[] = [];
  let unreadable = 0;
  for (const [index, member] of members.entries()) {
    const row = await scope.db.queryOne<{ payload: string; title: string | null }>(
      'SELECT q.payload, s.title FROM agent_input_queue_snapshots q JOIN sessions s ON s.id = q.session_id WHERE q.session_id = ?',
      [member.id],
    );
    scope.assertCurrent();
    if (!row?.payload) continue;
    const queue = queuedSnapshotMessages(row.payload);
    unreadable += queue.unreadable;
    for (const { text, files } of queue.messages)
      messages.push({
        text,
        ...(files ? { files } : {}),
        ...(index && row.title ? { member: row.title.slice(0, 200) } : {}),
      });
  }
  return queuedForMove(messages, unreadable);
}

export async function persistedQueuedInputState(
  scope: Scope,
  sessionId: string,
): Promise<'none' | 'queued' | 'corrupt'> {
  const queued = await scope.db.queryOne<{ payload: string }>(
    'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?',
    [sessionId],
  );
  scope.assertCurrent();
  if (!queued?.payload) return 'none';
  let messages: unknown;
  try {
    messages = JSON.parse(queued.payload);
  } catch {
    return 'corrupt';
  }
  if (!Array.isArray(messages)) return 'corrupt';
  if (messages.some(hasRestorableQueueSnapshotItem)) return 'queued';
  return messages.some(item => !isOrcaReportStopSnapshotMarker(item)) ? 'corrupt' : 'none';
}

export function createTaskSourceInspection(
  checkBusy: (sessionId: string, allowRunning: boolean) => void,
  activeTeam: (sessionId: string, check: () => void) => Promise<{ id: string } | null>,
) {
  async function assertSource(
    scope: Scope,
    sessionId: string,
    worker = false,
    allowRunning = false,
    allowQueued = false,
    moving = false,
  ): Promise<SourceSession> {
    const row = await scope.db.queryOne<SourceSession>(
      'SELECT id, working_dir AS workingDir, project_dir AS projectDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId, orca_remote_lead AS orcaRemoteLead, status, source, orca_role AS orcaRole, agent_kind AS agentKind, provider_id AS providerId, updated_at AS updatedAt FROM sessions WHERE id = ?',
      [sessionId],
    );
    scope.assertCurrent();
    if (
      !row ||
      !(row.status === 'active' || (worker && row.status === 'archived')) ||
      !row.workingDir ||
      row.remoteHostId ||
      row.orcaRemoteLead ||
      (worker ? row.orcaRole !== 'worker' : row.orcaRole === 'worker') ||
      !(moving ? MOVABLE_SESSION_SOURCES : COPYABLE_SOURCES).includes(row.source)
    )
      throw new Error('MIGRATION_TASK_UNSUPPORTED');
    if (row.agentDeviceId && !moving) throw new Error('MIGRATION_REMOTE_AGENT_UNSUPPORTED');
    if (!allowQueued) {
      const queue = await persistedQueuedInputState(scope, sessionId);
      if (queue === 'queued' || (queue === 'corrupt' && !moving)) throw new Error('MIGRATION_TASK_QUEUED');
    }
    checkBusy(sessionId, allowRunning);
    return row;
  }

  async function sourceGroup(
    scope: Scope,
    sessionId: string,
    allowRunning = false,
    allowQueued = false,
    moving = false,
  ): Promise<SourceSession[]> {
    const lead = await assertSource(scope, sessionId, false, allowRunning, allowQueued, moving);
    if (lead.orcaRole !== 'lead') return [lead];
    scope.assertCurrent();
    const team = await activeTeam(sessionId, scope.assertCurrent);
    scope.assertCurrent();
    if (!team) {
      if (moving) return [{ ...lead, orcaRole: null }];
      throw new Error('MIGRATION_TEAM_CHANGED');
    }
    const reservations = await scope.db.queryOne<{ n: number }>(
      'SELECT count(*) AS n FROM orca_worker_creation_reservations WHERE team_id = ? AND expires_at > ?',
      [team.id, Date.now()],
    );
    scope.assertCurrent();
    if (reservations?.n) throw new Error('MIGRATION_TASK_BUSY');
    const rows = await scope.db.query<{ sessionId: string }>(
      moving
        ? "SELECT w.session_id AS sessionId FROM orca_workers w JOIN sessions s ON s.id = w.session_id AND s.status <> 'deleted' WHERE w.team_id = ? ORDER BY w.created_at ASC, w.id ASC"
        : 'SELECT session_id AS sessionId FROM orca_workers WHERE team_id = ? ORDER BY created_at ASC, id ASC',
      [team.id],
    );
    scope.assertCurrent();
    const members = [lead];
    for (const row of rows)
      members.push(await assertSource(scope, row.sessionId, true, allowRunning, allowQueued, moving));
    scope.assertCurrent();
    return members;
  }

  return sourceGroup;
}

export async function estimateTaskSource(
  scope: Scope,
  members: SourceSession[],
  changesOnly?: typeof import('./gitMove').estimateGitMove,
  estimateProject?: typeof import('./packProject').estimateProject,
): Promise<NonNullable<TaskMigrationView['estimate']>> {
  const roots = new Set(await Promise.all(members.map((member) => physicalWorktreeKey(member.workingDir))));
  scope.assertCurrent();
  const estimate: NonNullable<TaskMigrationView['estimate']> = { fileCount: 0, bytes: 0 };
  const deadline = Date.now() + TASK_MIGRATION_ESTIMATE_TIMEOUT_MS;
  const check = () => {
    scope.assertCurrent();
    if (Date.now() > deadline) throw new Error('MIGRATION_TIMEOUT');
  };
  if (changesOnly && roots.size === 1 && members[0].workspaceKind !== 'dialogue') {
    const changes = await changesOnly([...roots][0], check);
    scope.assertCurrent();
    if (changes) return {
      fileCount: changes.fileCount,
      bytes: changes.bytes,
      changesOnly: { commits: changes.commits },
    };
  }
  for (const root of roots) {
    const next: NonNullable<TaskMigrationView['estimate']> = estimateProject
      ? await estimateProject(root, check)
      : await estimateWorkspace(root, check, TASK_MIGRATION_MAX_FILES - estimate.fileCount);
    if (next.leaves && estimate.leaves !== 'files') estimate.leaves = next.leaves;
    estimate.fileCount += next.fileCount;
    estimate.bytes += next.bytes;
    scope.assertCurrent();
  }
  return estimate;
}
