import { isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { getUserDataDir } from '../userDataPath.js';
import {
  mkdirWorkingDirectory,
  realpathWorkingDirectory,
  statWorkingDirectory,
} from '../workdir-probe-host/index.js';
import {
  allocateDialogueRecoveryWorkspace,
  findDialogueRecoveryWorkspace,
  findMissingDirectoryRecoveryWorkspace,
  requiredDialogueRecoveryRoot,
} from './dialogueRecoveryWorkspace.js';
import {
  canRecreateOwnerWorkingDirectory,
  createWorkingDirectoryRecovery,
} from './workingDirectoryRecovery.js';

const workdirLog = createLogger('workdir-diagnostics');

export const workingDirectoryRecovery = createWorkingDirectoryRecovery(
  {
    stat: (dir) => statWorkingDirectory(dir),
    mkdir: (dir, opts, isCurrent) => mkdirWorkingDirectory(dir, opts, isCurrent),
    realpath: (dir) => realpathWorkingDirectory(dir),
    requiredRoot: (dir) => requiredDialogueRecoveryRoot(dir),
    findFallback: (sessionId, workingDir) => findDialogueRecoveryWorkspace(sessionId, workingDir),
    findMissingFallback: (sessionId, workingDir) => findMissingDirectoryRecoveryWorkspace(sessionId, workingDir),
    canRecreateDirectory: (dir) =>
      !isAppSessionBoundaryPending() &&
      canRecreateOwnerWorkingDirectory(getUserDataDir(), ownerScopedUserDataPath(), dir),
  },
  (sessionId, workingDir, mode, assertWritable) =>
    allocateDialogueRecoveryWorkspace(sessionId, workingDir, mode, assertWritable),
  workdirLog,
);
