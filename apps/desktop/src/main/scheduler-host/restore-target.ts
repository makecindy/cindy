import path from 'node:path';

import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot';
import { withSessionRouteLock } from '../localDb/sessionRouteLock';
import type {
  ensureAttachedWorktreeReadyForSession,
  getManagedWorktreeReadinessForSession,
} from '../worktree/restore';

type ScheduledTargetLifecycle = Pick<SessionRowSnapshot, 'source' | 'orcaRole' | 'orcaRemoteLead'>;

export function isManagedScheduledTarget(target: ScheduledTargetLifecycle): boolean {
  return target.source === 'bot' || target.source === 'review'
    || target.orcaRole === 'worker' || !!target.orcaRemoteLead;
}

export interface RestoreScheduledTargetOptions {
  allowUnrestoredWorktreeFallback?: boolean;
  routeLockHeld?: boolean;
  onTargetRestoredFromArchive?: (sessionId: string, archivedAt: number | null) => void;
}

function isMissingDirectoryError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export function createScheduledTargetRestorer(runtime: {
  getSessionRowSnapshotStrict: typeof import('../localDb/sessionDispatchSnapshot').getSessionRowSnapshotStrict;
  restoreArchivedSessionForSend: typeof import('../localDb/ipc/sessions').restoreArchivedSessionForSend;
  getManagedWorktreeReadinessForSession: typeof getManagedWorktreeReadinessForSession;
  ensureAttachedWorktreeReadyForSession: typeof ensureAttachedWorktreeReadyForSession;
  statWorkingDirectory: (workingDir: string) => Promise<{ isDirectory(): boolean }>;
  isCindyMakeWorktreePath: (workingDir: string) => boolean;
  isWorkingDirectoryFallback: (sessionId: string, workingDir: string) => boolean;
  recoverUnrestoredWorktree: (sessionId: string, workingDir: string) => Promise<boolean>;
  recoverMissingWorkingDir: (sessionId: string, workingDir: string) => Promise<boolean>;
}) {
return async function restoreScheduledTarget(
  sessionId: string,
  target: Pick<SessionRowSnapshot, 'status' | 'workingDir' | 'worktreePath' | 'remoteHostId'> & ScheduledTargetLifecycle,
  signal?: AbortSignal,
  options?: RestoreScheduledTargetOptions,
): Promise<void> {
  signal?.throwIfAborted();
  if (isManagedScheduledTarget(target)) return;
  const allowFallback = options?.allowUnrestoredWorktreeFallback !== false;
  const isManagedLocalDir = (
    candidate: string | null | undefined,
    remoteHostId: string | null | undefined,
  ): boolean =>
    Boolean(!remoteHostId && candidate && getManagedWorktreeBasePath(path.resolve(candidate).replace(/\\/g, '/')));
  const isNonManagedLocalDir = (
    candidate: string | null | undefined,
    remoteHostId: string | null | undefined,
  ): candidate is string =>
    Boolean(
      !remoteHostId &&
      candidate?.trim() &&
      !isManagedLocalDir(candidate, remoteHostId) &&
      !runtime.isCindyMakeWorktreePath(candidate),
    );
  const probeDirMissing = async (dir: string): Promise<boolean> => {
    try {
      await runtime.statWorkingDirectory(dir);
      return false;
    } catch (error) {
      return isMissingDirectoryError(error);
    }
  };
  const dir = target.workingDir;
  const managed = isManagedLocalDir(dir, target.remoteHostId);
  const attachedManaged = !managed && isManagedLocalDir(target.worktreePath, target.remoteHostId);
  if (target.status !== 'archived' && !managed && !attachedManaged) {
    if (!isNonManagedLocalDir(dir, target.remoteHostId)) return;
    const inFallback = allowFallback && runtime.isWorkingDirectoryFallback(sessionId, dir);
    if (!inFallback) {
      const missing = await probeDirMissing(dir);
      signal?.throwIfAborted();
      if (!missing) return;
    }
  }
  const prepare = async (): Promise<void> => {
    signal?.throwIfAborted();
    let current = await runtime.getSessionRowSnapshotStrict(sessionId);
    signal?.throwIfAborted();
    if (!current || current.status === 'deleted') {
      throw new Error('Scheduled target became unavailable during preparation');
    }
    if (isManagedScheduledTarget(current)) return;
    if (current.status === 'archived') {
      const archivedAt = current.archivedAt ?? null;
      await runtime.restoreArchivedSessionForSend(sessionId, { routeLockHeld: true, signal });
      signal?.throwIfAborted();
      current = await runtime.getSessionRowSnapshotStrict(sessionId);
      signal?.throwIfAborted();
      if (!current || current.status === 'archived' || current.status === 'deleted') {
        throw new Error('Scheduled target became unavailable during preparation');
      }
      options?.onTargetRestoredFromArchive?.(sessionId, archivedAt);
      if (isManagedScheduledTarget(current)) return;
    }
    const effectiveDir = current.workingDir ?? null;
    const effectiveWorktreePath = current.worktreePath ?? null;
    const effectiveRemoteHostId = current.remoteHostId ?? null;
    if (isManagedLocalDir(effectiveDir, effectiveRemoteHostId) && effectiveDir) {
      if (allowFallback && runtime.isWorkingDirectoryFallback(sessionId, effectiveDir)) {
        const ok = (await runtime.recoverUnrestoredWorktree(sessionId, effectiveDir)) === true;
        if (!ok) throw new Error('Scheduled task worktree could not be restored');
      } else {
        const ready = await runtime.getManagedWorktreeReadinessForSession(sessionId, effectiveDir);
        if (ready !== 'ready') {
          const recovered =
            ready === 'gone' &&
            allowFallback &&
            (await runtime.recoverUnrestoredWorktree(sessionId, effectiveDir)) === true;
          if (!recovered) throw new Error('Scheduled task worktree could not be restored');
        }
      }
    } else {
      if (effectiveDir && isManagedLocalDir(effectiveWorktreePath, effectiveRemoteHostId)) {
        const attached = await runtime.ensureAttachedWorktreeReadyForSession(sessionId, effectiveDir);
        if (attached.status !== 'ready') {
          throw new Error('Scheduled task worktree could not be restored');
        }
      }
      if (isNonManagedLocalDir(effectiveDir, effectiveRemoteHostId)) {
        if (allowFallback && runtime.isWorkingDirectoryFallback(sessionId, effectiveDir)) {
          const ok = (await runtime.recoverMissingWorkingDir(sessionId, effectiveDir)) === true;
          if (!ok) throw new Error('Scheduled task working directory could not be recovered');
        } else if (await probeDirMissing(effectiveDir)) {
          signal?.throwIfAborted();
          if (!allowFallback) throw new Error('Scheduled task working directory does not exist');
          const recovered = (await runtime.recoverMissingWorkingDir(sessionId, effectiveDir)) === true;
          if (!recovered) throw new Error('Scheduled task working directory could not be recovered');
        }
      }
    }
    signal?.throwIfAborted();
  };
  if (options?.routeLockHeld) return prepare();
  return withSessionRouteLock(sessionId, prepare, signal);
};
}
