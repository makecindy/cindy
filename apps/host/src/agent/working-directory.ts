import fs from 'node:fs/promises';
import path from 'node:path';
import { canRecreateOwnerWorkingDirectory, createWorkingDirectoryRecovery, isUnavailableFilesystemError } from '../../../desktop/src/main/maker-ipc/workingDirectoryRecovery.ts';
import {
  probeMissingExternalWorktree,
  resolveLinkedGitWorktreeRoot,
  type ExternalWorktreeSessionMeta,
} from '../../../desktop/src/main/maker-ipc/externalWorktreeDetection.ts';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import {
  createWorkingDirectoryPreflight,
  type AttachedWorktreeReadiness,
} from '../../../desktop/src/main/maker-ipc/workingDirectoryPreflight.ts';
import {
  allocateDialogueRecoveryWorkspace, clearExternalWorktreeMarker, findDialogueRecoveryWorkspace,
  findMissingDirectoryRecoveryWorkspace, readExternalWorktreeMarker,
  recordExternalWorktreeMarker, requiredDialogueRecoveryRoot,
} from '../../../desktop/src/main/maker-ipc/dialogueRecoveryWorkspace.ts';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/dialogue-workspace-settings.ts';
import {
  findSimilarWorkingDirectory, mkdirWorkingDirectory, realpathWorkingDirectory, runBoundedWorkdirOperation, statWorkingDirectory,
} from '../../../desktop/src/main/workdir-probe-host/index.ts';
import { getManagedWorktreeBasePath } from '../../../desktop/src/shared/managedWorktreePaths.ts';
import { recoveredProjectGeneration, reserveRecoveredProject, type ProjectBinding } from '../../../desktop/src/main/worktree/recoveredProjectCore.js';
import { hasRecordedRecovery } from '../../../desktop/src/main/worktree/recycleRecordCore.js';
import { physicalWorktreeKey } from '../../../desktop/src/main/worktree/resourceLock.js';
import { readHostWorktreeRecycleRecords } from './worktree-restore-status.js';
import { isCindyMakeManagedWorktreePath, isCindyMakeWorktreePath } from '../../../desktop/src/main/cindy-make/sourcePaths.ts';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.ts';
import { explicitPorts } from './explicit-ports.ts';

type Stat = Parameters<typeof createWorkingDirectoryPreflight>[0]['statWorkingDirectory'];

export interface HostWorkingDirectoryRecoveryPorts {
  statDirectory: Stat;
  isCindyMakeWorktreePath(dir: string): boolean;
  isWorkingDirectoryFallback(sessionId: string, dir: string): boolean;
  recoverUnrestoredWorktree(
    sessionId: string,
    dir: string,
    options?: { assertWritable?: () => void },
  ): Promise<boolean>;
  recoverMissingWorkingDir(
    sessionId: string,
    dir: string,
    options?: { assertWritable?: () => void },
  ): Promise<boolean>;
  resolveRecoveredWorkingDir(sessionId: string, dir: string): string;
  peekWorkingDirectoryRecoveryNote(sessionId: string, dir: string): string | null;
  consumeWorkingDirectoryRecoveryNote(sessionId: string, note: string): void;
}

export function hostSchedulerWorkingDirectoryPorts(
  get: () => HostWorkingDirectoryRecoveryPorts,
): HostWorkingDirectoryRecoveryPorts {
  return {
    statDirectory: dir => get().statDirectory(dir),
    isCindyMakeWorktreePath: dir => get().isCindyMakeWorktreePath(dir),
    isWorkingDirectoryFallback: (sessionId, dir) => get().isWorkingDirectoryFallback(sessionId, dir),
    recoverUnrestoredWorktree: (sessionId, dir, options) =>
      get().recoverUnrestoredWorktree(sessionId, dir, options),
    recoverMissingWorkingDir: (sessionId, dir, options) =>
      get().recoverMissingWorkingDir(sessionId, dir, options),
    resolveRecoveredWorkingDir: (sessionId, dir) => get().resolveRecoveredWorkingDir(sessionId, dir),
    peekWorkingDirectoryRecoveryNote: (sessionId, dir) => get().peekWorkingDirectoryRecoveryNote(sessionId, dir),
    consumeWorkingDirectoryRecoveryNote: (sessionId, note) => get().consumeWorkingDirectoryRecoveryNote(sessionId, note),
  };
}

export function createHostWorkingDirectory(deps: {
  stat?: Stat;
  readBoundWorkingDir(sessionId: string): Promise<readonly (string | null)[]>;
  readSessionWorktreeMeta?(sessionId: string): Promise<(ExternalWorktreeSessionMeta & ProjectBinding) | null | undefined>;
  listActiveSessions(): { id: string; workDir: string; remoteHostId?: string | null }[];
  isCurrent?: () => boolean;
  isProfileHeld?: () => boolean;
  restoreManagedWorktree(sessionId: string, workingDir: string): Promise<'ready' | 'gone' | 'retry'>;
  ensureAttachedWorktreeReady(sessionId: string, workingDir: string): Promise<AttachedWorktreeReadiness>;
  log: Pick<Logger, 'debug' | 'info' | 'warn'>;
}) {
  const stat = deps.stat ?? statWorkingDirectory;
  const workdirLog = createLogger('workdir-diagnostics');
  const canWriteNow = (): boolean =>
    !isAppSessionBoundaryPending() && deps.isCurrent?.() !== false && !deps.isProfileHeld?.();
  const recovery = createWorkingDirectoryRecovery(explicitPorts<Parameters<typeof createWorkingDirectoryRecovery>[0]>({
    stat, mkdir: mkdirWorkingDirectory, realpath: realpathWorkingDirectory,
    requiredRoot: requiredDialogueRecoveryRoot, findFallback: findDialogueRecoveryWorkspace,
    findMissingFallback: findMissingDirectoryRecoveryWorkspace,
    isLinkedGitWorktree: undefined,
    resolveLinkedGitWorktreeRoot: (dir) => resolveLinkedGitWorktreeRoot(dir),
    recordExternalWorktreeMarker: (sessionId, worktreeRoot, observedWorkingDir, observedIsWorktreeRoot, assertWritable) =>
      recordExternalWorktreeMarker(sessionId, worktreeRoot, observedWorkingDir, observedIsWorktreeRoot, () => {
        assertWritable?.();
        if (!canWriteNow()) throw new Error('Working directory recovery admission lost');
      }),
    clearExternalWorktreeMarker: (sessionId, assertWritable) =>
      clearExternalWorktreeMarker(sessionId, () => {
        assertWritable?.();
        if (!canWriteNow()) throw new Error('Working directory recovery admission lost');
      }),
    probeExternalWorktree: (sessionId, workingDir) =>
      probeMissingExternalWorktree(sessionId, workingDir, {
        readSessionMeta: deps.readSessionWorktreeMeta,
        readWorktreeMarker: (sid) => readExternalWorktreeMarker(sid),
      }),
    canRecreateDirectory: (dir: string) => canWriteNow()
      && canRecreateOwnerWorkingDirectory(getUserDataDir(), ownerScopedPath(), dir),
  }), (sessionId, workingDir, mode, assertWritable) =>
    allocateDialogueRecoveryWorkspace(sessionId, workingDir, mode, () => {
      assertWritable?.();
      if (!canWriteNow()) throw new Error('Working directory recovery admission lost');
    }), workdirLog);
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
    reserveRecoveredProject: (id, dir, kind) => reserveRecoveredProject(id, dir, kind, async () => deps.readSessionWorktreeMeta?.(id), () => {
      if (!canWriteNow()) throw new Error('Working directory recovery admission lost');
    }),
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
    recoveredProjectGeneration,
    statDirectory: stat,
    isCindyMakeWorktreePath: (dir: string) => isCindyMakeManagedWorktreePath(getUserDataDir(), dir),
    isWorkingDirectoryFallback: (sessionId: string, dir: string) => recovery.isFallback(sessionId, dir),
    recoverUnrestoredWorktree: (
      sessionId: string,
      dir: string,
      options?: { assertWritable?: () => void },
    ) => recovery.recover(sessionId, dir, undefined, [], 'unrestored-worktree', options),
    recoverMissingWorkingDir: (
      sessionId: string,
      dir: string,
      options?: { assertWritable?: () => void },
    ) => recovery.recover(sessionId, dir, undefined, [], 'missing-directory', options),
    resolveRecoveredWorkingDir: (sessionId: string, dir: string) => recovery.resolve(sessionId, dir),
    isPersistedWorktreeFallback: (dir: string) => dialogueWorkspaceRoots().some(root =>
      path.dirname(path.resolve(dir)) === path.join(root, 'worktree-recovery')),
    peekWorkingDirectoryRecoveryNote: (sessionId: string, workingDir: string) => recovery.peek(sessionId, workingDir),
    consumeWorkingDirectoryRecoveryNote: (sessionId: string, note: string) => recovery.consume(sessionId, note),
    discardWorkingDirectoryRecovery: (sessionId: string) => recovery.discard(sessionId),
  };
}
