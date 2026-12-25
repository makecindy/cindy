import { isCindyMakeManagedWorktreePath } from '../cindy-make/sourcePaths';
import { getSessionRowSnapshotStrict, restoreArchivedSessionForSend } from '../localDb/ipc/sessions';
import { workingDirectoryRecovery } from '../maker-ipc/workingDirectoryRecovery.desktop.js';
import { getUserDataDir } from '../userDataPath.js';
import { statWorkingDirectory } from '../workdir-probe-host/index.js';
import { ensureAttachedWorktreeReadyForSession, getManagedWorktreeReadinessForSession } from '../worktree/restore';
import { createScheduledTargetRestorer } from './restore-target';
export { isManagedScheduledTarget } from './restore-target';

export const restoreScheduledTarget = createScheduledTargetRestorer({
  getSessionRowSnapshotStrict: (...args) => getSessionRowSnapshotStrict(...args),
  restoreArchivedSessionForSend: (...args) => restoreArchivedSessionForSend(...args),
  getManagedWorktreeReadinessForSession: (...args) => getManagedWorktreeReadinessForSession(...args),
  ensureAttachedWorktreeReadyForSession: (...args) => ensureAttachedWorktreeReadyForSession(...args),
  statWorkingDirectory: (workingDir) => statWorkingDirectory(workingDir),
  isCindyMakeWorktreePath: (workingDir) => isCindyMakeManagedWorktreePath(getUserDataDir(), workingDir),
  isWorkingDirectoryFallback: (sessionId, workingDir) =>
    workingDirectoryRecovery.isFallback(sessionId, workingDir),
  recoverUnrestoredWorktree: (sessionId, workingDir) =>
    workingDirectoryRecovery.recover(sessionId, workingDir, undefined, [], 'unrestored-worktree'),
  recoverMissingWorkingDir: (sessionId, workingDir) =>
    workingDirectoryRecovery.recover(sessionId, workingDir, undefined, [], 'missing-directory'),
});
