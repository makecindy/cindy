import type { Schedule } from '@cindy/maker-scheduler';
import type { WorktreeBaseStaleInfo } from '../../shared/worktreeBaseRefresh.js';
import { UNTRUSTED_REPOSITORY_HINT } from '../worktree/errorClassifier.js';
import type { CreateWorktreeReq, CreateWorktreeResp, DetectCwdResult } from '../worktree/types.js';

export interface WorkdirResolveResult {
  ok: boolean;
  path?: string;
  branch?: string;
  worktreeSessionId?: string;
  error?: string;
}

export function createWorkdirResolver(ports: {
  detectCwd(path: string): Promise<DetectCwdResult>;
  freshSourceBranch(baseRepo: string, fallback: string): Promise<{ sourceBranch: string; staleBase?: WorktreeBaseStaleInfo }>;
  acquireWorktree(req: CreateWorktreeReq): Promise<CreateWorktreeResp>;
}) {
  return async (schedule: Schedule, sessionId: string): Promise<WorkdirResolveResult> => {
    if (!schedule.useWorktree) return { ok: true, path: schedule.workingDir };
    if (!schedule.workingDir) return { ok: false, error: 'useWorktree=true requires workingDir as base repo' };

    const cwd = await ports.detectCwd(schedule.workingDir);
    if (!cwd.gitInstalled) return { ok: false, error: 'git not installed' };
    if (cwd.dubiousOwnership) return { ok: false, error: UNTRUSTED_REPOSITORY_HINT };
    if (!cwd.isGitRepo) return { ok: false, error: 'workingDir not a git repo' };
    const fresh = await ports.freshSourceBranch(schedule.workingDir, cwd.currentBranch ?? 'main');
    const res = await ports.acquireWorktree({
      sessionId, name: `sched-${sessionId.slice(0, 8)}`,
      baseRepo: schedule.workingDir, sourceBranch: fresh.sourceBranch, ephemeral: true,
      ...(fresh.staleBase ? { baseStale: fresh.staleBase } : {}),
    });
    if (!res.ok) return { ok: false, error: res.error.message };
    return { ok: true, path: res.meta.path, branch: res.meta.branch, worktreeSessionId: sessionId };
  };
}
