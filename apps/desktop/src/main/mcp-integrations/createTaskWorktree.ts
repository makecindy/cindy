import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import { sessions } from '../localDb/schema.js';
import { broadcastWorktreeChanged, recycleSessionWorktreeForStatusChange } from '../localDb/ipc/sessions.js';
import {
  prepareTaskWorktree,
  resolveHandoffBaseRepo,
  sameTaskWorktreeRequest,
  taskWorktreeRequestFingerprint,
  type TaskWorktreeRequestFingerprint,
} from '../maker-ipc/handoffWorktree.js';
import { WorktreeManager } from '../worktree/index.js';
import { handoffSourceResolvers } from '../maker-ipc/handoffSourceResolvers.js';
import { isInSystemTemporaryDirectory } from '../worktree/temporaryLocation.js';
import { withLocalProjectContext } from './createProject.js';

type CreateTaskWorktree = NonNullable<XdtHelperMcpDeps['createTaskWorktree']>;
type CreateTaskWorktreeResult = Awaited<ReturnType<CreateTaskWorktree>>;
type CreatedWorktree = Omit<Extract<CreateTaskWorktreeResult, { ok: true }>, 'ok'>;

export function createTaskWorktreeHost(): CreateTaskWorktree {
  const inFlight = new Map<string, { request: TaskWorktreeRequestFingerprint; run: Promise<CreateTaskWorktreeResult> }>();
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
  return ({ callerSessionId, repoDir, baseRef, sparseProfile }) => {
    const request = taskWorktreeRequestFingerprint({ repoDir, baseRef, sparseProfile });
    const pending = inFlight.get(callerSessionId);
    if (pending) {
      if (sameTaskWorktreeRequest(pending.request, request)) return pending.run;
      const conflict = {
        ok: false as const,
        errorCode: 'WORKTREE_UNAVAILABLE',
        message: 'Another worktree request is in progress with a different repository, base_ref, or sparse_profile.',
      };
      if (
        pending.request.baseRef !== request.baseRef ||
        pending.request.sparseProfile !== undefined ||
        request.sparseProfile !== undefined ||
        (pending.request.repoDir !== undefined && request.repoDir !== undefined)
      ) return Promise.resolve(conflict);
      return withLocalProjectContext<CreatedWorktree>(callerSessionId, async ({ client, assertCurrent }) => {
        const directory = repoDir ?? (await client.drizzle
          .select({ workingDir: sessions.workingDir })
          .from(sessions)
          .where(eq(sessions.id, callerSessionId))
          .limit(1))[0]?.workingDir;
        assertCurrent();
        if (!directory || !path.isAbsolute(directory)) return conflict;
        const target = await resolveHandoffBaseRepo(worktree, undefined, directory);
        assertCurrent();
        if (!target.baseRepo) return conflict;
        const result = await pending.run;
        return result.ok && path.relative(target.baseRepo, result.baseRepo) === '' ? result : conflict;
      });
    }
    let entry: { request: TaskWorktreeRequestFingerprint; run: Promise<CreateTaskWorktreeResult> };
    const run = withLocalProjectContext<CreatedWorktree>(
      callerSessionId,
      async ({ client, assertCurrent }) => {
        const [caller] = await client.drizzle
          .select({ workingDir: sessions.workingDir, status: sessions.status, source: sessions.source })
          .from(sessions)
          .where(eq(sessions.id, callerSessionId))
          .limit(1);
        assertCurrent();
        if (!caller) {
          return { ok: false, errorCode: 'NO_SESSION_CONTEXT', message: 'The calling task is not available in this account.' };
        }
        const result = await prepareTaskWorktree(worktree, {
          sessionId: callerSessionId,
          caller,
          ...(repoDir ? { repoDir } : {}),
          ...(sparseProfile !== undefined ? { sparseProfile } : {}),
          ...(baseRef ? { baseRef } : {}),
        });
        if (!result.ok) return result;
        if (result.created) {
          let accountChanged = false;
          try { assertCurrent(); } catch { accountChanged = true; }
          if (accountChanged) {
            await WorktreeManager.removeWorktreeForSession(callerSessionId).catch(() => undefined);
            assertCurrent();
          }
          const [after] = await client.drizzle
            .select({ status: sessions.status })
            .from(sessions)
            .where(eq(sessions.id, callerSessionId))
            .limit(1);
          assertCurrent();
          if (after?.status !== 'active') {
            await recycleSessionWorktreeForStatusChange(callerSessionId, after?.status ?? 'deleted');
            if (!after) await WorktreeManager.removeWorktreeForSession(callerSessionId).catch(() => undefined);
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'The task ended while its worktree was being created.' };
          }
        }
        if (result.created) broadcastWorktreeChanged(callerSessionId);
        return {
          ok: true,
          worktreePath: result.meta.path,
          branch: result.meta.branch,
          baseRepo: result.meta.baseRepo,
          sourceBranch: result.meta.sourceBranch,
          created: result.created,
          ...(result.meta.sparseProfile ? { sparseProfile: result.meta.sparseProfile } : {}),
          ...(result.staleBaseReason ? { staleBaseReason: result.staleBaseReason } : {}),
          ...(await isInSystemTemporaryDirectory(result.meta.baseRepo) ? { temporaryLocation: true as const } : {}),
          ...(result.meta.multiboxWarnings?.length ? { multiboxWarnings: result.meta.multiboxWarnings } : {}),
        };
      },
    ).finally(() => {
      if (inFlight.get(callerSessionId) === entry) inFlight.delete(callerSessionId);
    });
    entry = { request, run };
    inFlight.set(callerSessionId, entry);
    return run;
  };
}
