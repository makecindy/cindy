import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { sessions } from '../localDb/schema.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { ARCHIVE_CANDIDATE_SELECT, type ArchiveCandidateRow } from '../task-management/eligibility.js';
import { isPathWithin } from '../hook-control/paths.js';
import { hasIdleWorktreeHistory } from '../worktree/idleWorktreeCleanup.js';
import { createLogger } from '../logger.js';
import { isIdleInImDispatchers } from '../worktree/imActivity.js';
import { runWithLowPriorityGit } from '../worktree/gitPriority.js';
import type { HibernateTaskWorktreePorts } from './hibernateTaskWorktreeCore.js';
import { hibernateIdleTaskWorktree } from './hibernateTaskWorktreeCore.js';

const log = createLogger('idleImWorktrees');

export interface IdleImWorktreePorts {
  hibernation: HibernateTaskWorktreePorts;
  client: DbClient;
  assertCurrent(): void;
  policy(): { enabled: boolean; idleDays: number };
  hasBinding(sessionId: string, location: { workingDir: string; projectDir: string | null }): boolean;
}

function eligibleBefore(cutoff: number) {
  return and(
    eq(sessions.status, 'active'),
    isNull(sessions.remoteHostId),
    isNull(sessions.orcaRole),
    isNull(sessions.pinnedAt),
    or(isNull(sessions.snoozedUntil), lte(sessions.snoozedUntil, Date.now()),
      gt(sessions.userSendAt, sessions.snoozedAt)),
    isNotNull(sessions.worktreePath),
    isNotNull(sessions.workingDir),
    lte(sessions.inboxHandledAt, cutoff),
    or(isNull(sessions.userSendAt), lte(sessions.userSendAt, sessions.inboxHandledAt)),
    or(isNull(sessions.lastActivityAt), lte(sessions.lastActivityAt, sessions.inboxHandledAt)),
  );
}

export async function hibernateIdleImWorktrees(ports: IdleImWorktreePorts): Promise<number> {
  const { client, hibernation, assertCurrent, policy, hasBinding } = ports;
  const initial = policy();
  if (!initial.enabled) return 0;
  const cutoff = Date.now() - initial.idleDays * 86_400_000;
  assertCurrent();
  const candidates = await client.drizzle
    .select({
      id: sessions.id,
      handled: sessions.inboxHandledAt,
      path: sessions.worktreePath,
      dir: sessions.workingDir,
      projectDir: sessions.projectDir,
    })
    .from(sessions).where(eligibleBefore(cutoff));
  let removed = 0;
  for (const candidate of candidates) {
    assertCurrent();
    const { id, handled, path, dir } = candidate;
    if (!handled || !path || !dir) continue;
    const idle = () => {
      assertCurrent();
      const current = policy();
      return current.enabled && handled <= Date.now() - current.idleDays * 86_400_000
        && hasBinding(id, { workingDir: dir, projectDir: candidate.projectDir }) && isIdleInImDispatchers(id) && !hibernation.isSessionBusy(id);
    };
    try {
      if (!idle()) continue;
      const meta = await hibernation.getWorktreeForSession(id);
      if (!meta || meta.path !== path || meta.ephemeral || meta.pendingCommit !== undefined || !meta.generation) continue;
      const result = await runWithLowPriorityGit(() => hibernateIdleTaskWorktree(hibernation, id, {
        assertIdleBeforeRemove: () => {
          if (!idle()) throw new Error('IM task is no longer idle');
        },
        isStillEligible: async (context) => {
          if (context.client !== client || !idle()) return false;
          const [row] = await client.drizzle.select({ id: sessions.id }).from(sessions)
            .where(and(eligibleBefore(cutoff), eq(sessions.id, id), eq(sessions.inboxHandledAt, handled),
              candidate.projectDir === null ? isNull(sessions.projectDir) : eq(sessions.projectDir, candidate.projectDir),
              eq(sessions.worktreePath, path), eq(sessions.workingDir, dir))).limit(1);
          const current = await hibernation.getWorktreeForSession(id);
          return !!row && current !== null && current.generation === meta.generation && current.pendingCommit === undefined && current?.path === path && idle();
        },
      }));
      if (result.ok && !result.alreadyHibernated) removed++;
    } catch {
      log.warn('Skipped worktree hibernation after an interrupted eligibility check');
    }
  }
  return removed;
}

export interface IdleProjectWorktreePorts extends IdleImWorktreePorts {
  projectProtected(id: string): boolean;
  hasDraft?(id: string): Promise<boolean>;
}

interface ProjectCandidate extends ArchiveCandidateRow {
  workingDir: string;
  projectDir: string | null;
}

const projectCandidates = `SELECT candidate.*, loc.working_dir AS workingDir, loc.project_dir AS projectDir FROM (
  ${ARCHIVE_CANDIDATE_SELECT}
  WHERE s.status = 'active' AND s.source = 'desktop' AND s.workspace_kind = 'project'
    AND s.worktree_path IS NOT NULL AND s.working_dir IS NOT NULL
    AND s.parent_session_id IS NULL AND s.pinned_at IS NULL AND s.hidden_at IS NULL
    AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL AND s.orca_role IS NULL AND s.orca_remote_lead IS NULL
    AND s.im_bot_context_id IS NULL AND s.feishu_bot_app_id IS NULL
    AND (s.snoozed_until IS NULL OR s.snoozed_until <= ? OR s.user_send_at > s.snoozed_at)
    AND COALESCE(s.active_turn_started_at, 0) <= COALESCE(s.last_turn_ended_at, 0)
    AND MAX(s.created_at, s.updated_at, COALESCE(s.last_activity_at, 0), COALESCE(s.user_send_at, 0),
      COALESCE(s.last_turn_ended_at, 0), COALESCE(s.inbox_handled_at, 0)) <= ?
    AND NOT EXISTS(SELECT 1 FROM schedules schedule WHERE schedule.target_session_id = s.id)
) candidate JOIN sessions loc ON loc.id = candidate.id
WHERE candidate.queued = 0 AND candidate.attached = 0 AND candidate.goal = 0
  AND candidate.shared = 0 AND candidate.automation = 0`;

export async function hibernateIdleProjectWorktrees(ports: IdleProjectWorktreePorts, now = Date.now()): Promise<number> {
  const { client, hibernation, assertCurrent, policy } = ports;
  const initial = policy();
  if (!initial.enabled) return 0;
  const cutoff = now - initial.idleDays * 86_400_000;
  assertCurrent();
  const candidates = await client.query<ProjectCandidate>(projectCandidates, [now, cutoff]);
  let removed = 0;
  for (const candidate of candidates) {
    assertCurrent();
    const { id, worktreePath } = candidate;
    if (!worktreePath || isPathWithin(worktreePath, process.cwd())) continue;
    const idle = () => {
      assertCurrent();
      const current = policy();
      return current.enabled && current.idleDays === initial.idleDays && !ports.projectProtected(id)
        && !hibernation.isSessionBusy(id) && !hibernation.hasLiveRuntime(id)
        && !hibernation.isSessionSharedTaskActive(id) && !ports.hasBinding(id, candidate);
    };
    try {
      if (!idle() || await ports.hasDraft?.(id) || await hibernation.isSessionWaitingOrPending(id)) continue;
      const meta = await hibernation.getWorktreeForSession(id);
      if (!meta || meta.path !== worktreePath || meta.ephemeral || meta.pendingCommit !== undefined || !meta.generation ||
        !await runWithLowPriorityGit(() => hasIdleWorktreeHistory(worktreePath, initial.idleDays, now))) continue;
      const result = await runWithLowPriorityGit(() => hibernateIdleTaskWorktree(hibernation, id, {
        lastFileActivityCutoff: cutoff,
        assertIdleBeforeRemove: () => {
          if (!idle()) throw new Error('Project is no longer idle');
        },
        isStillEligible: async context => {
          if (context.client !== client || !idle() || await ports.hasDraft?.(id)) return false;
          const row = await client.queryOne<ProjectCandidate>(projectCandidates + ' AND candidate.id = ?', [now, cutoff, id]);
          if (!row || row.updatedAt !== candidate.updatedAt || row.worktreePath !== worktreePath ||
            row.workingDir !== candidate.workingDir || row.projectDir !== candidate.projectDir) return false;
          const current = await hibernation.getWorktreeForSession(id);
          return current !== null && current.generation === meta.generation && current.pendingCommit === undefined && current?.path === worktreePath && idle();
        },
      }));
      if (result.ok && !result.alreadyHibernated) removed++;
    } catch {
      log.warn('Skipped idle project checkout after an interrupted eligibility check');
    }
  }
  return removed;
}

const POLICY_RESCAN_DELAY_MS = 15_000;
export function startIdleWorktreeMaintenance(read: () => IdleProjectWorktreePorts | null): (() => void) & { rescan(): void } {
  let stopped = false;
  let scanning = false, requested = false;
  let timer: ReturnType<typeof setTimeout>;
  const scan = async () => {
    scanning = true;
    try {
      const ports = read();
      if (ports && !stopped) {
        const scoped = {
          ...ports,
          assertCurrent() {
            if (stopped) throw new Error('Worktree maintenance stopped');
            ports.assertCurrent();
          },
        };
        await hibernateIdleImWorktrees(scoped);
        await hibernateIdleProjectWorktrees(scoped);
      }
    } catch {
      log.warn('Worktree maintenance postponed');
    } finally {
      scanning = false;
      if (!stopped) schedule(requested ? POLICY_RESCAN_DELAY_MS : 6 * 60 * 60_000);
      requested = false;
    }
  };
  const schedule = (delay: number) => {
    timer = setTimeout(() => { void scan(); }, delay);
    timer.unref?.();
  };
  schedule(60_000);
  return Object.assign(() => { stopped = true; clearTimeout(timer); }, {
    rescan() {
      if (stopped) return;
      if (scanning) requested = true;
      else { clearTimeout(timer); schedule(POLICY_RESCAN_DELAY_MS); }
    },
  });
}
