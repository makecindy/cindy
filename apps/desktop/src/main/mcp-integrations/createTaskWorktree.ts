import { eq } from 'drizzle-orm';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import { sessions } from '../localDb/schema.js';
import { broadcastWorktreeChanged, recycleSessionWorktreeForStatusChange } from '../localDb/ipc/sessions.js';
import { prepareTaskWorktree } from '../maker-ipc/handoffWorktree.js';
import { hasAppliedTaskSnapshot } from '../worktree/appliedTaskSnapshot.js';
import { hasNothingToRestore, restoreWorktreeForSession, WorktreeManager } from '../worktree/index.js';
import { handoffSourceResolvers } from '../maker-ipc/handoffSourceResolvers.js';
import { isInSystemTemporaryDirectory } from '../worktree/temporaryLocation.js';
import { withLocalProjectContext } from './createProject.js';

type CreateTaskWorktree = NonNullable<XdtHelperMcpDeps['createTaskWorktree']>;
type CreateTaskWorktreeResult = Awaited<ReturnType<CreateTaskWorktree>>;

export function createTaskWorktreeHost(): CreateTaskWorktree {
  const inFlight = new Map<string, Promise<CreateTaskWorktreeResult>>();
  const worktree = {
    getForSession: WorktreeManager.getForSession,
    listAll: WorktreeManager.listAll,
    detectCwd: WorktreeManager.detectCwd,
    suggestName: WorktreeManager.suggestName,
    listBranches: WorktreeManager.listBranches,
    resolveCommit: WorktreeManager.revParseCommit,
    createWorktree: (req: Parameters<typeof WorktreeManager.createWorktree>[0]) => WorktreeManager.createWorktree(req, { awaitFullCheckout: true }),
    ...handoffSourceResolvers,
  };
  return ({ callerSessionId, repoDir, baseRef }) => {
    const pending = inFlight.get(callerSessionId);
    if (pending) return pending;
    const run = withLocalProjectContext<Omit<Extract<CreateTaskWorktreeResult, { ok: true }>, 'ok'>>(
      callerSessionId,
      async ({ client, owner, assertCurrent }) => {
        const [caller] = await client.drizzle
          .select({ workingDir: sessions.workingDir, worktreePath: sessions.worktreePath, status: sessions.status, source: sessions.source })
          .from(sessions)
          .where(eq(sessions.id, callerSessionId))
          .limit(1);
        assertCurrent();
        if (!caller) {
          return { ok: false, errorCode: 'NO_SESSION_CONTEXT', message: 'The calling task is not available in this account.' };
        }
        const result = await prepareTaskWorktree({
          ...worktree,
          hasAppliedTaskSnapshot,
          restore: id => restoreWorktreeForSession(id, { task: { owner, assertCurrent, path: caller.worktreePath! } }),
          nothingToRestore: async id => {
            assertCurrent();
            const missing = await hasNothingToRestore(id);
            assertCurrent();
            return missing;
          },
        }, {
          sessionId: callerSessionId,
          caller,
          ...(repoDir ? { repoDir } : {}),
          ...(baseRef ? { baseRef } : {}),
        });
        if (!result.ok) return result;
        if (result.created || result.restored) {
          try {
            assertCurrent();
          } catch (error) {
            if (result.created) await WorktreeManager.removeWorktreeForSession(callerSessionId).catch(() => undefined);
            throw error;
          }
          const [after] = await client.drizzle
            .select({ status: sessions.status })
            .from(sessions)
            .where(eq(sessions.id, callerSessionId))
            .limit(1);
          assertCurrent();
          if (after?.status !== 'active') {
            if (result.restored) {
              return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'The task ended while restoring its worktree.' };
            }
            await recycleSessionWorktreeForStatusChange(callerSessionId, after?.status ?? 'deleted');
            if (!after) await WorktreeManager.removeWorktreeForSession(callerSessionId).catch(() => undefined);
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'The task ended while its worktree was being created.' };
          }
        }
        if (result.created || result.restored) broadcastWorktreeChanged(callerSessionId);
        return {
          ok: true,
          worktreePath: result.meta.path,
          branch: result.meta.branch,
          baseRepo: result.meta.baseRepo,
          sourceBranch: result.meta.sourceBranch,
          created: result.created,
          ...(result.staleBaseReason ? { staleBaseReason: result.staleBaseReason } : {}),
          ...(await isInSystemTemporaryDirectory(result.meta.baseRepo) ? { temporaryLocation: true as const } : {}),
          ...(result.meta.multiboxWarnings?.length ? { multiboxWarnings: result.meta.multiboxWarnings } : {}),
        };
      },
    ).finally(() => inFlight.delete(callerSessionId));
    inFlight.set(callerSessionId, run);
    return run;
  };
}
