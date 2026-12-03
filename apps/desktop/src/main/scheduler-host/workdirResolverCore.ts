import type { Schedule } from '@cindy/maker-scheduler';
import type { CreateWorktreeReq, CreateWorktreeResp, DetectCwdResp } from '../worktree/types.js';

export interface WorkdirResolveResult {
  ok: boolean;
  path?: string;
  branch?: string;
  worktreeSessionId?: string;
  error?: string;
}

/** The schedule directory decision is shared; each launcher owns its worktree lifecycle. */
export function createWorkdirResolver(ports: {
  detectCwd(path: string): Promise<DetectCwdResp>;
  freshSourceBranch(baseRepo: string, fallback: string): Promise<{ sourceBranch: string }>;
  acquireWorktree(req: CreateWorktreeReq): Promise<CreateWorktreeResp>;
}) {
  return async (schedule: Schedule, sessionId: string): Promise<WorkdirResolveResult> => {
    if (!schedule.useWorktree) return { ok: true, path: schedule.workingDir };
    if (!schedule.workingDir) return { ok: false, error: 'useWorktree=true requires workingDir as base repo' };

    const cwd = await ports.detectCwd(schedule.workingDir);
    if (!cwd.gitInstalled) return { ok: false, error: 'git not installed' };
    if (!cwd.isGitRepo) return { ok: false, error: 'workingDir not a git repo' };
    const fresh = await ports.freshSourceBranch(schedule.workingDir, cwd.currentBranch ?? 'main');
    const res = await ports.acquireWorktree({
      sessionId, name: `sched-${sessionId.slice(0, 8)}`,
      baseRepo: schedule.workingDir, sourceBranch: fresh.sourceBranch, ephemeral: true,
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, path: res.meta.path, branch: res.meta.branch, worktreeSessionId: sessionId };
  };
}
