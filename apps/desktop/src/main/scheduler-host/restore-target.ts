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
}

export function createScheduledTargetRestorer(runtime: {
  getSessionRowSnapshotStrict: typeof import('../localDb/sessionDispatchSnapshot').getSessionRowSnapshotStrict;
  restoreArchivedSessionForSend: typeof import('../localDb/ipc/sessions').restoreArchivedSessionForSend;
  getManagedWorktreeReadinessForSession: typeof getManagedWorktreeReadinessForSession;
  ensureAttachedWorktreeReadyForSession: typeof ensureAttachedWorktreeReadyForSession;
  isWorkingDirectoryFallback?: (sessionId: string, workingDir: string) => boolean;
  recoverUnrestoredWorktree?: (sessionId: string, workingDir: string) => Promise<boolean>;
}) {
return async function restoreScheduledTarget(
  sessionId: string,
  target: Pick<SessionRowSnapshot, 'status' | 'workingDir' | 'worktreePath' | 'remoteHostId'> & ScheduledTargetLifecycle,
  signal?: AbortSignal,
  options?: RestoreScheduledTargetOptions,
): Promise<void> {
  signal?.throwIfAborted();
  if (isManagedScheduledTarget(target)) return;
  const dir = target.workingDir;
  const isManagedDir = (candidate: string | null | undefined): boolean =>
    Boolean(!target.remoteHostId && candidate && getManagedWorktreeBasePath(path.resolve(candidate).replace(/\\/g, '/')));
  const managed = isManagedDir(dir);
  const attachedManaged = !managed && isManagedDir(target.worktreePath);
  if (target.status !== 'archived' && !managed && !attachedManaged) return;
  await withSessionRouteLock(sessionId, async () => {
    signal?.throwIfAborted();
    let effectiveDir = dir;
    let effectiveWorktreePath = target.worktreePath;
    if (target.status === 'archived') {
      await runtime.restoreArchivedSessionForSend(sessionId, { routeLockHeld: true, signal });
    } else {
      const current = await runtime.getSessionRowSnapshotStrict(sessionId);
      if (!current || current.status === 'archived' || current.status === 'deleted') {
        throw new Error('Scheduled target became unavailable during preparation');
      }
      if (current.workingDir !== undefined) effectiveDir = current.workingDir;
      if (current.worktreePath !== undefined) effectiveWorktreePath = current.worktreePath;
    }
    if (isManagedDir(effectiveDir) && effectiveDir) {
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
    } else if (effectiveDir && isManagedDir(effectiveWorktreePath)) {
      const attached = await runtime.ensureAttachedWorktreeReadyForSession(sessionId, effectiveDir);
      if (attached.status !== 'ready') {
        throw new Error('Scheduled task worktree could not be restored');
      }
    }
    signal?.throwIfAborted();
  });
};
}
