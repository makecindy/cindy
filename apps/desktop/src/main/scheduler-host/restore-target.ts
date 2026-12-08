import path from 'node:path';

import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot';
import { withSessionRouteLock } from '../localDb/sessionRouteLock';
import type { getManagedWorktreeReadinessForSession } from '../worktree/restore';

type ScheduledTargetLifecycle = Pick<SessionRowSnapshot, 'source' | 'orcaRole' | 'orcaRemoteLead'>;

export function isManagedScheduledTarget(target: ScheduledTargetLifecycle): boolean {
  return target.source === 'bot' || target.source === 'review'
    || target.orcaRole === 'worker' || !!target.orcaRemoteLead;
}

export interface RestoreScheduledTargetOptions {
  allowUnrestoredWorktreeFallback?: boolean;
  restoreArchivedStatus?: boolean;
  routeLockHeld?: boolean;
  onArchivedStatusRestored?: () => void;
}

export function createScheduledTargetRestorer(runtime: {
  getSessionRowSnapshotStrict: typeof import('../localDb/sessionDispatchSnapshot').getSessionRowSnapshotStrict;
  restoreArchivedSessionForSend: typeof import('../localDb/ipc/sessions').restoreArchivedSessionForSend;
  getManagedWorktreeReadinessForSession: typeof getManagedWorktreeReadinessForSession;
  isWorkingDirectoryFallback?: (sessionId: string, workingDir: string) => boolean;
  recoverUnrestoredWorktree?: (sessionId: string, workingDir: string) => Promise<boolean>;
}) {
return async function restoreScheduledTarget(
  sessionId: string,
  target: Pick<SessionRowSnapshot, 'status' | 'workingDir' | 'remoteHostId'> & ScheduledTargetLifecycle,
  signal?: AbortSignal,
  options?: RestoreScheduledTargetOptions,
): Promise<void> {
  signal?.throwIfAborted();
  if (isManagedScheduledTarget(target)) return;
  const restoreArchivedStatus = options?.restoreArchivedStatus !== false;
  const dir = target.workingDir;
  const isManagedDir = (candidate: string | null | undefined): boolean =>
    Boolean(!target.remoteHostId && candidate && getManagedWorktreeBasePath(path.resolve(candidate).replace(/\\/g, '/')));
  const managed = isManagedDir(dir);
  if ((target.status !== 'archived' || !restoreArchivedStatus) && !managed) return;
  let stage = 'scheduler:restore-target:check';
  const run = async (): Promise<void> => {
    signal?.throwIfAborted();
    let effectiveDir = dir;
    if (target.status === 'archived' && restoreArchivedStatus) {
      stage = 'scheduler:restore-target:unarchive';
      await runtime.restoreArchivedSessionForSend(sessionId, { routeLockHeld: true, signal });
      options?.onArchivedStatusRestored?.();
    } else if (target.status === 'archived') {
      const current = await runtime.getSessionRowSnapshotStrict(sessionId);
      if (!current || current.status === 'deleted' || (current.status === 'archived' && isManagedScheduledTarget(current))) {
        throw new Error('Scheduled target became unavailable during preparation');
      }
      if (current.workingDir !== undefined) effectiveDir = current.workingDir;
    } else {
      const current = await runtime.getSessionRowSnapshotStrict(sessionId);
      if (!current || current.status === 'archived' || current.status === 'deleted') {
        throw new Error('Scheduled target became unavailable during preparation');
      }
      if (current.workingDir !== undefined) effectiveDir = current.workingDir;
    }
    if (isManagedDir(effectiveDir) && effectiveDir) {
      stage = 'scheduler:restore-target:worktree';
      const allowFallback = options?.allowUnrestoredWorktreeFallback !== false;
      if (allowFallback && runtime.isWorkingDirectoryFallback?.(sessionId, effectiveDir)) {
        const ok = (await runtime.recoverUnrestoredWorktree?.(sessionId, effectiveDir)) === true;
        if (!ok) throw new Error('Scheduled task worktree could not be restored');
      } else {
        const ready = await runtime.getManagedWorktreeReadinessForSession(sessionId, effectiveDir);
        if (ready !== 'ready') {
          const recovered =
            ready === 'gone' &&
            allowFallback &&
            (await runtime.recoverUnrestoredWorktree?.(sessionId, effectiveDir)) === true;
          if (!recovered) throw new Error('Scheduled task worktree could not be restored');
        }
      }
    }
    signal?.throwIfAborted();
  };
  if (options?.routeLockHeld) {
    await run();
  } else {
    await withSessionRouteLock(sessionId, run, signal, () => stage);
  }
};
}
