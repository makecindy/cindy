import { eq } from 'drizzle-orm';
import { isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { getUserDataDir } from '../userDataPath.js';
import {
  mkdirWorkingDirectory,
  realpathWorkingDirectory,
  statWorkingDirectory,
} from '../workdir-probe-host/index.js';
import {
  allocateDialogueRecoveryWorkspace,
  clearExternalWorktreeMarker,
  findDialogueRecoveryWorkspace,
  findMissingDirectoryRecoveryWorkspace,
  readExternalWorktreeMarker,
  recordExternalWorktreeMarker,
  requiredDialogueRecoveryRoot,
} from './dialogueRecoveryWorkspace.js';
import {
  probeMissingExternalWorktree,
  resolveLinkedGitWorktreeRoot,
  type ExternalWorktreeSessionMeta,
} from './externalWorktreeDetection.js';
import {
  canRecreateOwnerWorkingDirectory,
  createWorkingDirectoryRecovery,
} from './workingDirectoryRecovery.js';

const workdirLog = createLogger('workdir-diagnostics');

async function readDesktopSessionWorktreeMeta(sessionId: string): Promise<ExternalWorktreeSessionMeta | null> {
  const client = tryGetDbClient();
  if (!client) return null;
  const [row] = await client.drizzle
    .select({ worktreePath: sessions.worktreePath, projectDir: sessions.projectDir })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row ?? null;
}

export const workingDirectoryRecovery = createWorkingDirectoryRecovery(
  {
    stat: (dir) => statWorkingDirectory(dir),
    mkdir: (dir, opts, isCurrent) => mkdirWorkingDirectory(dir, opts, isCurrent),
    realpath: (dir) => realpathWorkingDirectory(dir),
    requiredRoot: (dir) => requiredDialogueRecoveryRoot(dir),
    findFallback: (sessionId, workingDir) => findDialogueRecoveryWorkspace(sessionId, workingDir),
    findMissingFallback: (sessionId, workingDir) => findMissingDirectoryRecoveryWorkspace(sessionId, workingDir),
    resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
    recordExternalWorktreeMarker: (sessionId, worktreeRoot, observedWorkingDir, observedIsWorktreeRoot, assertWritable) =>
      recordExternalWorktreeMarker(sessionId, worktreeRoot, observedWorkingDir, observedIsWorktreeRoot, () => {
        assertWritable?.();
        if (isAppSessionBoundaryPending()) {
          throw new Error('Working directory recovery admission lost');
        }
      }),
    clearExternalWorktreeMarker: (sessionId, assertWritable) =>
      clearExternalWorktreeMarker(sessionId, () => {
        assertWritable?.();
        if (isAppSessionBoundaryPending()) {
          throw new Error('Working directory recovery admission lost');
        }
      }),
    probeExternalWorktree: (sessionId, workingDir) =>
      probeMissingExternalWorktree(sessionId, workingDir, {
        readSessionMeta: readDesktopSessionWorktreeMeta,
        readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
      }),
    canRecreateDirectory: (dir) =>
      !isAppSessionBoundaryPending() &&
      canRecreateOwnerWorkingDirectory(getUserDataDir(), ownerScopedUserDataPath(), dir),
  },
  (sessionId, workingDir, mode, assertWritable) =>
    allocateDialogueRecoveryWorkspace(sessionId, workingDir, mode, () => {
      assertWritable?.();
      if (isAppSessionBoundaryPending()) {
        throw new Error('Working directory recovery admission lost');
      }
    }),
  workdirLog,
);
