import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { sessions } from '../localDb/schema.js';
import type { DbClient } from '../localDb/client/DbClient.js';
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
      if (!meta || meta.path !== path || meta.ephemeral || !meta.generation) continue;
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
          return !!row && current?.generation === meta.generation && current?.path === path && idle();
        },
      }));
      if (result.ok && !result.alreadyHibernated) removed++;
    } catch {
      log.warn('Skipped worktree hibernation after an interrupted eligibility check');
    }
  }
  return removed;
}

export function startIdleImWorktreeMaintenance(read: () => IdleImWorktreePorts | null): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const scan = async () => {
    try {
      const ports = read();
      if (ports && !stopped) {
        await hibernateIdleImWorktrees({
          ...ports,
          assertCurrent() {
            if (stopped) throw new Error('IM worktree maintenance stopped');
            ports.assertCurrent();
          },
        });
      }
    } catch {
      log.warn('IM worktree maintenance postponed');
    } finally {
      if (!stopped) schedule(6 * 60 * 60_000);
    }
  };
  const schedule = (delay: number) => {
    timer = setTimeout(() => { void scan(); }, delay);
    timer.unref?.();
  };
  schedule(60_000);
  return () => { stopped = true; clearTimeout(timer); };
}
