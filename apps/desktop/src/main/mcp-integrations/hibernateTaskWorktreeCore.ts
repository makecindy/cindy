import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import type { SchedulerInflightRunAttribution, WorktreeWorkingDirFence } from '@cindy/maker-scheduler';

import type { DbClient } from '../localDb/client/DbClient.js';
import { botSessionLinks, orcaTeams, orcaWorkers, scheduleRuns, schedules, sessions } from '../localDb/schema.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
  isTaskActionRevoked,
  taskActionRevocationCode,
} from '../maker-ipc/taskActionAuthorization.js';
import {
  findAlreadyHibernatedWorktree,
  isPathWithinWorktreeSync,
  preflightHibernateManagedWorktree,
  type HibernateFailureCode,
  type HibernateFsOps,
  type HibernateWorktreeOptions,
  type HibernateWorktreeResult,
} from '../worktree/hibernateWorktreeCore.js';
import { physicalWorktreeKey } from '../worktree/resourceLock.js';
import { withWorktreeRestoreMutation } from '../worktree/restoreLock.js';
import { removeWorktreeSafeDirectory } from '../worktree/WorktreeManager.js';
import type { WorktreeMeta } from '../worktree/types.js';

export type HibernateTaskWorktree = NonNullable<XdtHelperMcpDeps['hibernateTaskWorktree']>;
export type HibernateTaskWorktreeResult = Awaited<ReturnType<HibernateTaskWorktree>>;

export interface HibernateSchedulerPort {
  getInflightRunAttributions(): readonly SchedulerInflightRunAttribution[];
  withWorkingDirFence<T>(fence: WorktreeWorkingDirFence, run: () => Promise<T>): Promise<T>;
}

export interface HibernateAccountContext {
  client: DbClient;
  ownerId: string;
  assertCurrent: () => void;
}

export interface HibernateTaskWorktreePorts {
  fsOps: HibernateFsOps;
  withAccountContext(
    callerSessionId: string,
    run: (ctx: HibernateAccountContext) => Promise<HibernateTaskWorktreeResult>,
  ): Promise<HibernateTaskWorktreeResult>;
  getScheduler(): HibernateSchedulerPort | null;
  getWorktreeForSession(sessionId: string): Promise<WorktreeMeta | null>;
  isSessionBusy(sessionId: string): boolean;
  isSessionWaitingOrPending(sessionId: string): Promise<boolean>;
  isSessionSharedTaskActive(sessionId: string): boolean;
  hasLiveRuntime(sessionId: string): boolean;
  quiesceIdleRuntime(sessionId: string): Promise<void>;
  hibernateWorktree(
    meta: WorktreeMeta,
    params: {
      ownerId: string;
      assertAdmission: () => void;
      withScheduleFence: <T>(task: () => Promise<T>) => Promise<T>;
      canHibernate: () => Promise<{ ok: true } | { ok: false; code: HibernateFailureCode; reason: string; message: string }>;
      onRemoved: () => Promise<void>;
      options?: HibernateWorktreeOptions;
    },
  ): Promise<HibernateWorktreeResult>;
  onWorktreeChanged(sessionId: string, workingDir?: string): void;
}

interface SessionGuardRow {
  id: string;
  status: string;
  source: string | null;
  workingDir: string | null;
  worktreePath: string | null;
  remoteHostId: string | null;
  orcaRole: string | null;
}

type GuardOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode: string; code?: HibernateFailureCode; reason?: string; message: string };

function mapFailureToErrorCode(code: HibernateFailureCode): string {
  if (code === 'WORKTREE_BUSY') return 'TASK_BUSY';
  if (code === 'OWNER_CHANGED') return 'OWNER_SCOPE_CHANGED';
  return code;
}

async function validateTargetRow(
  client: DbClient,
  sessionId: string,
  ports: Pick<
    HibernateTaskWorktreePorts,
    'isSessionBusy' | 'isSessionWaitingOrPending' | 'isSessionSharedTaskActive'
  >,
  assertCurrent: () => void,
): Promise<GuardOutcome<SessionGuardRow>> {
  const [target] = await client.drizzle
    .select({
      id: sessions.id,
      status: sessions.status,
      source: sessions.source,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  assertCurrent();
  if (!target) {
    return { ok: false, errorCode: 'NOT_FOUND', code: 'INVALID_WORKTREE', reason: 'target-not-found', message: 'Target task does not exist in this account.' };
  }
  if (target.remoteHostId) {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'remote-target', message: 'Remote task worktrees cannot be hibernated.' };
  }
  if (target.status === 'deleted') {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', code: 'INVALID_WORKTREE', reason: 'target-deleted', message: 'Deleted tasks cannot be hibernated.' };
  }
  if (target.source === 'bot' || target.source === 'review' || target.source === 'shared') {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'unsupported-target-source', message: 'Bot, review, and shared task worktrees cannot be hibernated.' };
  }
  if (target.orcaRole === 'worker') {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'orca-worker-target', message: 'Orca worker worktrees cannot be hibernated directly.' };
  }
  const [botLink] = await client.drizzle
    .select({ botId: botSessionLinks.botId })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  assertCurrent();
  if (botLink) {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', code: 'WORKTREE_UNSUPPORTED_STATE', reason: 'bot-linked-target', message: 'Bot-linked task worktrees cannot be hibernated.' };
  }
  if (ports.isSessionSharedTaskActive(sessionId)) {
    return { ok: false, errorCode: 'PRECONDITION_FAILED', code: 'WORKTREE_BUSY', reason: 'active-shared-task', message: 'Active shared task worktrees cannot be hibernated.' };
  }
  if (ports.isSessionBusy(sessionId) || await ports.isSessionWaitingOrPending(sessionId)) {
    return { ok: false, errorCode: 'TASK_BUSY', code: 'WORKTREE_BUSY', reason: 'target-busy', message: 'Target task is currently running or has pending input.' };
  }
  const activeWorkers = await client.drizzle
    .select({ sessionId: orcaWorkers.sessionId })
    .from(orcaWorkers)
    .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
    .where(and(eq(orcaTeams.leadSessionId, sessionId), eq(orcaTeams.status, 'active')));
  assertCurrent();
  for (const worker of activeWorkers) {
    if (ports.isSessionBusy(worker.sessionId) || await ports.isSessionWaitingOrPending(worker.sessionId)) {
      return { ok: false, errorCode: 'TASK_BUSY', code: 'WORKTREE_BUSY', reason: 'active-orca-workers', message: 'Lead task has running Orca workers and cannot be hibernated.' };
    }
  }
  return { ok: true, value: target };
}

async function checkScheduleSafety(
  client: DbClient,
  scheduler: HibernateSchedulerPort,
  targetSessionId: string,
  targetWorkingDir: string | null,
  worktreePath: string,
  physicalWorktreePath: string,
  assertCurrent: () => void,
): Promise<{ ok: true } | { ok: false; code: HibernateFailureCode; errorCode: string; reason: string; message: string }> {
  let inflight: readonly SchedulerInflightRunAttribution[];
  try {
    inflight = scheduler.getInflightRunAttributions();
  } catch {
    return {
      ok: false,
      code: 'WORKTREE_BUSY',
      errorCode: 'TASK_BUSY',
      reason: 'scheduler-snapshot-unavailable',
      message: 'Unable to inspect in-flight scheduled runs.',
    };
  }
  for (const run of inflight) {
    if (!run.scheduleAttributed) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-loading',
        message: 'A scheduled task is starting and may use this worktree; retry shortly.',
      };
    }
    if (run.targetSessionId === targetSessionId) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-active',
        message: 'A scheduled run targeting this task is currently in flight.',
      };
    }
    if (run.workingDir && isPathWithinWorktreeSync(run.workingDir, worktreePath, physicalWorktreePath)) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-active-in-worktree',
        message: 'A scheduled run executing inside this worktree is currently in flight.',
      };
    }
  }

  const runningRows = await client.drizzle
    .select({
      runId: scheduleRuns.id,
      sessionId: scheduleRuns.sessionId,
      scheduleRowId: schedules.id,
      targetSessionId: schedules.targetSessionId,
      workingDir: schedules.workingDir,
    })
    .from(scheduleRuns)
    .leftJoin(schedules, eq(scheduleRuns.scheduleId, schedules.id))
    .where(eq(scheduleRuns.status, 'running'));
  assertCurrent();
  for (const row of runningRows) {
    if (row.sessionId === targetSessionId) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-persisted-running',
        message: 'Target task has a running scheduled execution.',
      };
    }
    if (row.scheduleRowId === null) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-orphaned',
        message: 'An unattributed scheduled run is currently active.',
      };
    }
    if (row.targetSessionId === targetSessionId) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-persisted-running',
        message: 'A schedule bound to target task has a running execution.',
      };
    }
    if (row.workingDir && isPathWithinWorktreeSync(row.workingDir, worktreePath, physicalWorktreePath)) {
      return {
        ok: false,
        code: 'WORKTREE_BUSY',
        errorCode: 'TASK_BUSY',
        reason: 'schedule-run-persisted-running',
        message: 'A schedule executing in this worktree has a running execution.',
      };
    }
  }

  const targetWorkingDirInsideWorktree = Boolean(
    targetWorkingDir && isPathWithinWorktreeSync(targetWorkingDir, worktreePath, physicalWorktreePath),
  );
  const allSchedules = await client.drizzle
    .select({
      id: schedules.id,
      name: schedules.name,
      workingDir: schedules.workingDir,
      targetSessionId: schedules.targetSessionId,
    })
    .from(schedules);
  assertCurrent();
  for (const row of allSchedules) {
    if (!row.workingDir) continue;
    if (!isPathWithinWorktreeSync(row.workingDir, worktreePath, physicalWorktreePath)) continue;
    if (row.targetSessionId === targetSessionId && targetWorkingDirInsideWorktree) continue;
    return {
      ok: false,
      code: 'WORKTREE_REFERENCED',
      errorCode: 'WORKTREE_REFERENCED',
      reason: 'schedule-working-dir-reference',
      message: `Schedule "${row.name}" references this worktree directory without auto-restore binding to this task.`,
    };
  }
  return { ok: true };
}

export function createHibernateTaskWorktreeService(
  ports: HibernateTaskWorktreePorts,
): HibernateTaskWorktree {
  return ({ callerSessionId, sessionId, requireClean }) => {
    if (callerSessionId === sessionId) {
      return Promise.resolve({
        ok: false,
        errorCode: 'PRECONDITION_FAILED',
        message: 'Cannot hibernate the calling task worktree while it is running.',
      });
    }

    return (async (): Promise<HibernateTaskWorktreeResult> => {
      try {
        return await ports.withAccountContext(callerSessionId, async ({ client, ownerId, assertCurrent }) => {
          const actionSyncGuard = captureTaskActionSyncGuard();
          const assertSyncAdmission = () => {
            assertCurrent();
            actionSyncGuard?.();
          };
          const assertAsyncAdmission = async () => {
            assertCurrent();
            await assertTaskActionCurrent();
            assertCurrent();
          };

          await assertAsyncAdmission();

          const [caller] = await client.drizzle
            .select({
              id: sessions.id,
              status: sessions.status,
              source: sessions.source,
              remoteHostId: sessions.remoteHostId,
              orcaRole: sessions.orcaRole,
            })
            .from(sessions)
            .where(eq(sessions.id, callerSessionId))
            .limit(1);
          assertSyncAdmission();
          if (!caller) {
            return { ok: false, errorCode: 'NO_SESSION_CONTEXT', message: 'The calling task is not available in this account.' };
          }
          if (caller.remoteHostId) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Task worktrees can only be hibernated from local tasks.' };
          }
          if (caller.status !== 'active') {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'The calling task is not active.' };
          }
          if (caller.source === 'shared' || caller.source === 'review' || caller.source === 'bot') {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'This calling task cannot hibernate worktrees.' };
          }
          if (caller.orcaRole === 'worker') {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Orca workers cannot hibernate task worktrees.' };
          }
          const [callerBotLink] = await client.drizzle
            .select({ botId: botSessionLinks.botId })
            .from(botSessionLinks)
            .where(eq(botSessionLinks.sessionId, callerSessionId))
            .limit(1);
          assertSyncAdmission();
          if (callerBotLink) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Bot-linked tasks cannot hibernate worktrees.' };
          }

          return hibernateTarget(ports, sessionId, { client, ownerId, assertCurrent }, requireClean,
            assertSyncAdmission, assertAsyncAdmission);
        });
      } catch (error) {
        if (isTaskActionRevoked(error)) {
          return {
            ok: false,
            errorCode: taskActionRevocationCode(error) ?? 'TASK_ACTION_AUTHORIZATION_EXPIRED',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (error instanceof Error && error.message === 'HOST_NOT_READY') {
          return {
            ok: false,
            errorCode: 'HOST_NOT_READY',
            message: 'Scheduler is not ready; refusing to hibernate worktree.',
          };
        }
        throw error;
      }
    })();
  };
}


interface IdleHibernationGuard {
  lastFileActivityCutoff?: number;
  isStillEligible(context: HibernateAccountContext): Promise<boolean>;
  assertIdleBeforeRemove(): void;
}

export function hibernateIdleTaskWorktree(
  ports: HibernateTaskWorktreePorts,
  sessionId: string,
  idle: IdleHibernationGuard,
): Promise<HibernateTaskWorktreeResult> {
  return ports.withAccountContext(sessionId, (context) =>
    hibernateTarget(ports, sessionId, context, true, context.assertCurrent, async () => context.assertCurrent(), idle),
  );
}

function hibernateTarget(
  ports: HibernateTaskWorktreePorts,
  sessionId: string,
  context: HibernateAccountContext,
  requireClean: boolean | undefined,
  assertSyncAdmission: () => void,
  assertAsyncAdmission: () => Promise<void>,
  idle?: IdleHibernationGuard,
): Promise<HibernateTaskWorktreeResult> {
  const { client, ownerId } = context;
  return withSessionRouteLock(sessionId, async () => {
    await assertAsyncAdmission();
    if (idle && !await idle.isStillEligible(context)) {
      return { ok: false, errorCode: 'TASK_BUSY', message: 'Task is no longer eligible for hibernation.' };
    }
    const targetCheck = await validateTargetRow(client, sessionId, ports, assertSyncAdmission);
    if (!targetCheck.ok) {
      return { ok: false, errorCode: targetCheck.errorCode, message: targetCheck.message };
    }
    const target = targetCheck.value;

    const meta = await ports.getWorktreeForSession(sessionId);
    assertSyncAdmission();
    if (!meta) {
      const already = await findAlreadyHibernatedWorktree(sessionId, target.worktreePath, ownerId, ports.fsOps);
      assertSyncAdmission();
      if (already) {
        if (requireClean && already.dirtyArchived) {
          return {
            ok: false,
            errorCode: 'WORKTREE_DIRTY',
            message: 'Worktree was already hibernated with archived uncommitted changes and require_clean is enabled.',
          };
        }
        return {
          ok: true,
          sessionId,
          worktreePath: already.worktreePath,
          baseRepo: already.baseRepo,
          branch: already.branch,
          ...(already.sourceBranch ? { sourceBranch: already.sourceBranch } : {}),
          snapshotHead: already.snapshotHead,
          dirtyArchived: already.dirtyArchived,
          alreadyHibernated: true,
          restorable: true,
        };
      }
      return { ok: false, errorCode: 'NO_WORKTREE', message: 'Target task does not have a Cindy-managed worktree.' };
    }

    if (target.worktreePath === null) {
      try {
        assertSyncAdmission();
        await client.drizzle
          .update(sessions)
          .set({ worktreePath: meta.path })
          .where(eq(sessions.id, sessionId));
      } catch (error) {
        return {
          ok: false,
          errorCode: 'PRECONDITION_FAILED',
          message: `Could not persist worktree binding before hibernation: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const [verifiedRow] = await client.drizzle
        .select({ worktreePath: sessions.worktreePath })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      assertSyncAdmission();
      if (!verifiedRow?.worktreePath || path.resolve(verifiedRow.worktreePath) !== path.resolve(meta.path)) {
        return {
          ok: false,
          errorCode: 'PRECONDITION_FAILED',
          message: 'Failed to verify SQLite worktree binding before hibernation.',
        };
      }
    } else if (path.resolve(target.worktreePath) !== path.resolve(meta.path)) {
      return {
        ok: false,
        errorCode: 'PRECONDITION_FAILED',
        message: 'Target task SQLite worktree binding does not match its registered worktree.',
      };
    }

    const scheduler = ports.getScheduler();
    if (!scheduler) {
      return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Scheduler is not ready; refusing to hibernate worktree.' };
    }

    const physicalPath = await physicalWorktreeKey(meta.path);
    assertSyncAdmission();
    const schedulePreflight = await checkScheduleSafety(
      client,
      scheduler,
      sessionId,
      target.workingDir,
      meta.path,
      physicalPath,
      assertSyncAdmission,
    );
    if (!schedulePreflight.ok) {
      return { ok: false, errorCode: schedulePreflight.errorCode, message: schedulePreflight.message };
    }

    const preflight = await preflightHibernateManagedWorktree(meta, ownerId, ports.fsOps, { requireClean });
    assertSyncAdmission();
    if (!preflight.ok) {
      return {
        ok: false,
        errorCode: mapFailureToErrorCode(preflight.code),
        message: preflight.message,
      };
    }

    if (ports.hasLiveRuntime(sessionId)) {
      if (idle?.lastFileActivityCutoff !== undefined) {
        return { ok: false, errorCode: 'TASK_BUSY', message: 'Project runtime reopened during hibernation.' };
      }
      await ports.quiesceIdleRuntime(sessionId);
      assertSyncAdmission();
      if (ports.hasLiveRuntime(sessionId)) {
        return {
          ok: false,
          errorCode: 'TASK_BUSY',
          message: 'Target task runtime could not be quiesced cleanly.',
        };
      }
    }

    await assertAsyncAdmission();
    const recheckTarget = await validateTargetRow(client, sessionId, ports, assertSyncAdmission);
    if (!recheckTarget.ok) {
      return { ok: false, errorCode: recheckTarget.errorCode, message: recheckTarget.message };
    }

    const fence: WorktreeWorkingDirFence = {
      targetSessionId: sessionId,
      matchesWorkingDir: (dir) => isPathWithinWorktreeSync(dir, meta.path, physicalPath),
    };

    const result = await withWorktreeRestoreMutation(sessionId, () =>
      ports.hibernateWorktree(meta, {
        ownerId,
        assertAdmission: assertSyncAdmission,
        withScheduleFence: (task) => {
          const currentScheduler = ports.getScheduler();
          if (!currentScheduler) {
            return Promise.reject(new Error('HOST_NOT_READY'));
          }
          return currentScheduler.withWorkingDirFence(fence, task);
        },
        canHibernate: async () => {
          try {
            await assertAsyncAdmission();
            if (idle && !await idle.isStillEligible(context)) {
              return { ok: false, code: 'WORKTREE_BUSY', reason: 'activity-changed', message: 'Task is no longer idle.' };
            }
          } catch (error) {
            return {
              ok: false,
              code: 'OWNER_CHANGED',
              reason: 'admission-revoked',
              message: error instanceof Error ? error.message : String(error),
            };
          }
          if (ports.hasLiveRuntime(sessionId)) {
            return {
              ok: false,
              code: 'WORKTREE_BUSY',
              reason: 'runtime-active',
              message: 'Target task runtime reopened during hibernation.',
            };
          }
          const liveTarget = await validateTargetRow(client, sessionId, ports, assertSyncAdmission);
          if (!liveTarget.ok) {
            return {
              ok: false,
              code: liveTarget.code ?? 'WORKTREE_BUSY',
              reason: liveTarget.reason ?? 'target-invalid',
              message: liveTarget.message,
            };
          }
          const currentScheduler = ports.getScheduler();
          if (!currentScheduler) {
            return {
              ok: false,
              code: 'WORKTREE_BUSY',
              reason: 'scheduler-unavailable',
              message: 'Scheduler became unavailable during hibernation.',
            };
          }
          const liveSchedule = await checkScheduleSafety(
            client,
            currentScheduler,
            sessionId,
            liveTarget.value.workingDir,
            meta.path,
            physicalPath,
            assertSyncAdmission,
          );
          if (!liveSchedule.ok) {
            return {
              ok: false,
              code: liveSchedule.code,
              reason: liveSchedule.reason,
              message: liveSchedule.message,
            };
          }
          return { ok: true };
        },
        onRemoved: () => removeWorktreeSafeDirectory(meta.baseRepo, meta.path),
        options: {
          requireClean,
          ...(idle && {
            automatic: true,
            lastFileActivityCutoff: idle.lastFileActivityCutoff,
            assertIdleBeforeRemove: idle.assertIdleBeforeRemove,
          }),
        },
      }),
    );

    if (!result.ok) {
      return {
        ok: false,
        errorCode: mapFailureToErrorCode(result.code),
        message: result.message,
      };
    }

    ports.onWorktreeChanged(sessionId);
    return {
      ok: true,
      sessionId,
      worktreePath: result.worktreePath,
      baseRepo: result.baseRepo,
      branch: result.branch,
      ...(result.sourceBranch ? { sourceBranch: result.sourceBranch } : {}),
      snapshotHead: result.snapshotHead,
      dirtyArchived: result.dirtyArchived,
      alreadyHibernated: result.alreadyHibernated,
      restorable: true,
    };
  });
}
