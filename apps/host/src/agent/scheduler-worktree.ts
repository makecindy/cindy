import * as WorktreeManager from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { resolveFreshSourceBranch } from '../../../desktop/src/main/worktree/freshBase.js';
import { createWorkdirResolver } from '../../../desktop/src/main/scheduler-host/workdirResolverCore.js';

export const resolveScheduledWorkingDir = createWorkdirResolver({
  detectCwd: (cwd, opts) => WorktreeManager.detectCwd(cwd, { ...opts, repairSafeDirectory: false }),
  freshSourceBranch: (...args) => resolveFreshSourceBranch(...args),
  acquireWorktree: req => WorktreeManager.createWorktree(req),
});

export async function releaseCancelledScheduledWorktree(sessionId: string): Promise<'preserved' | false> {
  const before = WorktreeManager.getForSession(sessionId);
  if (!before?.ephemeral) return false;
  await WorktreeManager.removeWorktreeForSession(sessionId, { preserveDirty: true });
  return WorktreeManager.getForSession(sessionId) ? 'preserved' : false;
}
