import fs from 'node:fs/promises';
import path from 'node:path';
import { canRecreateOwnerWorkingDirectory, createWorkingDirectoryRecovery, isUnavailableFilesystemError } from '../../../desktop/src/main/maker-ipc/workingDirectoryRecovery.ts';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import {
  createWorkingDirectoryPreflight,
  type AttachedWorktreeReadiness,
} from '../../../desktop/src/main/maker-ipc/workingDirectoryPreflight.ts';
import {
  allocateDialogueRecoveryWorkspace, findDialogueRecoveryWorkspace, requiredDialogueRecoveryRoot,
} from '../../../desktop/src/main/maker-ipc/dialogueRecoveryWorkspace.ts';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/dialogue-workspace-settings.ts';
import {
  findSimilarWorkingDirectory, mkdirWorkingDirectory, realpathWorkingDirectory, runBoundedWorkdirOperation, statWorkingDirectory,
} from '../../../desktop/src/main/workdir-probe-host/index.ts';
import { getManagedWorktreeBasePath } from '../../../desktop/src/shared/managedWorktreePaths.ts';
import { hasRecordedRecovery } from '../../../desktop/src/main/worktree/recycleRecordCore.js';
import { physicalWorktreeKey } from '../../../desktop/src/main/worktree/resourceLock.js';
import { readHostWorktreeRecycleRecords } from './worktree-restore-status.js';
import { isCindyMakeWorktreePath } from '../../../desktop/src/main/cindy-make/sourcePaths.ts';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.ts';
import { explicitPorts } from './explicit-ports.ts';

type Stat = Parameters<typeof createWorkingDirectoryPreflight>[0]['statWorkingDirectory'];

export function createHostWorkingDirectory(deps: {
  stat?: Stat;
  readBoundWorkingDir(sessionId: string): Promise<readonly (string | null)[]>;
  listActiveSessions(): { id: string; workDir: string; remoteHostId?: string | null }[];
  restoreManagedWorktree(sessionId: string, workingDir: string): Promise<'ready' | 'gone' | 'retry'>;
  ensureAttachedWorktreeReady(sessionId: string, workingDir: string): Promise<AttachedWorktreeReadiness>;
  log: Pick<Logger, 'debug' | 'info' | 'warn'>;
}) {
  const stat = deps.stat ?? statWorkingDirectory;
  const workdirLog = createLogger('workdir-diagnostics');
  const recovery = createWorkingDirectoryRecovery(explicitPorts<Parameters<typeof createWorkingDirectoryRecovery>[0]>({
    stat, mkdir: mkdirWorkingDirectory, realpath: realpathWorkingDirectory,
    requiredRoot: requiredDialogueRecoveryRoot, findFallback: findDialogueRecoveryWorkspace,
    canRecreateDirectory: (dir: string) => !isAppSessionBoundaryPending()
      && canRecreateOwnerWorkingDirectory(getUserDataDir(), ownerScopedPath(), dir),
  }), allocateDialogueRecoveryWorkspace, workdirLog);
  const checkWorkDirExists = createWorkingDirectoryPreflight(explicitPorts<Parameters<typeof createWorkingDirectoryPreflight>[0]>({
    workingDirectoryRecovery: recovery,
    statWorkingDirectory: stat,
    readBoundWorkingDir: deps.readBoundWorkingDir,
    getUserDataPath: getUserDataDir,
    isCindyMakeWorktreePath,
    assertCindyMakeWorkspace: async () => {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support managed product tasks');
    },
    getManagedWorktreeBasePath,
    getManagedWorktreeReadinessForSession: async (sessionId, workingDir) => {
      const normalized = path.resolve(workingDir);
      const baseRepo = getManagedWorktreeBasePath(normalized.replace(/\\/g, '/'));
      if (!baseRepo) return 'retry';
      const [container, name] = path.relative(baseRepo, normalized).split(path.sep);
      try {
        const dirExists = await fs.stat(workingDir).then((entry) => entry.isDirectory(), () => false);
        const { current, record } = await runBoundedWorkdirOperation(workingDir, Symbol('worktree-send-journal'), 5000, async () => {
          const profile = await fs.realpath(getUserDataDir());
          const key = await physicalWorktreeKey(path.join(baseRepo, container, name));
          return readHostWorktreeRecycleRecords(profile, key, sessionId);
        });
        const currentTransitioning = current?.phase === 'removing' || current?.phase === 'restoring';
        if (currentTransitioning) {
          const isOwnRecoverable = Boolean(record && current && record.id === current.id
            && record.meta.sessionId === sessionId && hasRecordedRecovery(record));
          return isOwnRecoverable ? await deps.restoreManagedWorktree(sessionId, workingDir) : 'retry';
        }
        if (dirExists && !(record?.phase === 'removed' && hasRecordedRecovery(record))) return 'ready';
        return await deps.restoreManagedWorktree(sessionId, workingDir);
      } catch {
        return 'retry';
      }
    },
    ensureAttachedWorktreeReadyForSession: (sessionId, workingDir) =>
      deps.ensureAttachedWorktreeReady(sessionId, workingDir),
    findSimilarDirOnDisk: dir => findSimilarWorkingDirectory(dir).catch((error) => {
      if (isUnavailableFilesystemError(error)) throw error;
      return null;
    }),
    listActiveSessions: deps.listActiveSessions,
    emitWorkDirMissingError: (sessionId, workingDir, _source, reason, similarPath) => {
      deps.log.warn('send aborted: workdir missing', { sessionId, workingDir, reason, similarPath: similarPath ?? undefined });
    },
    workdirLog,
    log: deps.log,
  }));
  return {
    checkWorkDirExists,
    statDirectory: stat,
    resolveRecoveredWorkingDir: (sessionId: string, dir: string) => recovery.resolve(sessionId, dir),
    isPersistedWorktreeFallback: (dir: string) => dialogueWorkspaceRoots().some(root =>
      path.dirname(path.resolve(dir)) === path.join(root, 'worktree-recovery')),
    peekWorkingDirectoryRecoveryNote: (sessionId: string, workingDir: string) => recovery.peek(sessionId, workingDir),
    consumeWorkingDirectoryRecoveryNote: (sessionId: string, note: string) => recovery.consume(sessionId, note),
    discardWorkingDirectoryRecovery: (sessionId: string) => recovery.discard(sessionId),
  };
}
