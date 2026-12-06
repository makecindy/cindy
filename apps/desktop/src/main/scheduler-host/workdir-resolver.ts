/** Desktop's pooled worktree adapter for the shared scheduler directory resolver. */
import { resolveFreshSourceBranch, WorktreeManager, WorktreePool } from '../worktree';
import { createWorkdirResolver } from './workdirResolverCore.js';

export type { WorkdirResolveResult } from './workdirResolverCore.js';
export const resolveWorkingDir = createWorkdirResolver({
  detectCwd: (...args) => WorktreeManager.detectCwd(...args),
  freshSourceBranch: (...args) => resolveFreshSourceBranch(...args),
  acquireWorktree: req => WorktreePool.acquireWorktree(req, { sourceFetchAlreadyAttempted: true }),
});
