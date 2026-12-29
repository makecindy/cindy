import { realpathSync } from 'node:fs';
import { constants } from 'node:os';
import type { Maker } from '@cindy/maker-core';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { withWorktreeGitAdmission } from '../../../../desktop/src/main/worktree/gitExec.js';
import { cleanupIdleWorktrees } from '../../../../desktop/src/main/worktree/idleWorktreeCleanup.js';
import { parseWorktreeCleanup } from '../../../../desktop/src/main/worktree/worktreeMaintenanceInputCore.js';
import { readOwnerWorktreeScope, resolveOwnedDirectory } from '../worktree-read-scope.js';
import type { captureMaintenanceRequest } from './db-workspace-maintenance-sources.js';
import { worktreeMaintenancePolicyStore } from './worktreeMaintenanceCore.js';

export function createWorktreeMaintenanceSources(
  capture: ReturnType<typeof captureMaintenanceRequest>,
  getMaker: () => Pick<Maker, 'listActiveSessions'> | null,
  queueBusy: (id: string) => boolean,
) {
  const { scope, database, profileDir, request, registerReplyCheck } = capture;
  const policy = worktreeMaintenancePolicyStore(profileDir);
  return {
    getAutoCleanupPolicy: scope.admitted(() => getWorktreeAutoCleanupPolicy(policy)),
    cleanupIdle: scope.committed(async (input: unknown) => {
      const args = parseWorktreeCleanup(input);
      const maker = getMaker();
      if (!database || !maker) throwIpcError('PRECONDITION_FAILED', 'Active worktree sessions unavailable');
      let reportedProfileError = false;
      const original = () => {
        if (getMaker() !== maker) return false;
        try {
          return realpathSync.native(getUserDataDir()) === profileDir;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (!reportedProfileError && code !== 'ENOENT') {
            reportedProfileError = true;
            console.warn('[worktree] Failed to resolve cleanup profile', {
              code: typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN',
            });
          }
          return false;
        }
      };
      const check = () => {
        scope.check();
        if (!original()) throwIpcError('PRECONDITION_FAILED', 'Worktree service changed');
      };
      check();
      registerReplyCheck(original);
      const owned = await readOwnerWorktreeScope(database, request.signal);
      if (!await resolveOwnedDirectory(args.baseRepo, owned))
        throwIpcError('PERMISSION_DENIED', 'Repository is outside the active account');
      for (const dir of args.paths) {
        if (!await resolveOwnedDirectory(dir, owned))
          throwIpcError('PERMISSION_DENIED', 'Worktree is outside the active account');
      }
      const runningPaths = async () => {
        check();
        const latest = await readOwnerWorktreeScope(database, request.signal);
        check();
        const paths = new Set<string>();
        for (const session of maker.listActiveSessions()) {
          if (!session.remoteHostId && (session.isTurnRunning() || queueBusy(session.id))) paths.add(session.workDir);
        }
        for (const row of latest.sessions.values()) {
          if (queueBusy(row.id)) for (const dir of [row.worktreePath, row.workingDir, row.projectDir]) if (dir) paths.add(dir);
        }
        return [...paths];
      };
      const guard = () => {
        try { check(); return true; } catch { return false; }
      };
      check();
      const result = await withWorktreeGitAdmission(check, () => cleanupIdleWorktrees(args, {
        readRunningSessionPaths: runningPaths, assertWriteAllowed: check,
        withLegacyGuard: run => run(guard),
      }));
      if (!result.removedCount) check();
      if (!original()) throwIpcError('PRECONDITION_FAILED', 'Worktree service changed');
      return result;
    }),
  };
}
