import type { DetectCwdResp } from '@/lib/worktree.types';

/** Validate the displayed branch before an ordinary project task can consume its draft. */
export async function checkDraftBranchBeforeStart({
  workingDir,
  deviceId,
  ssh,
  worktree,
  displayedBranch,
}: {
  workingDir: string | undefined;
  deviceId?: string | null;
  ssh: boolean;
  displayedBranch: string | null | undefined;
  worktree: {
    enabled: boolean;
    confirmedIneligible: boolean | null;
    baseRepo: string | null;
    branchPreferenceReady: boolean;
    existingWorktreePath?: string | null;
    existingWorktreeBranch?: string | null;
  };
}): Promise<
  | 'ccAgent.draft.deviceStillLoading'
  | 'ccAgent.draft.branchCheckFailed'
  | { code: 'ccAgent.draft.branchChanged'; branch: string }
  | null
> {
  if (!workingDir || ssh || worktree.enabled || worktree.confirmedIneligible === true) return null;
  // Wait until the project's preferences have resolved before consuming its draft.
  // Source memory is deliberately not the OFF branch comparison.
  if (worktree.baseRepo && !worktree.branchPreferenceReady)
    return 'ccAgent.draft.deviceStillLoading';
  const expectedBranch = worktree.existingWorktreePath ? worktree.existingWorktreeBranch : displayedBranch;
  if (expectedBranch === undefined) return 'ccAgent.draft.deviceStillLoading';
  // Initial probe settled without confirming an eligible Git repo (e.g. probe failed or
  // older host lacks worktree:detect-cwd), so no branch chip is displayed; allow ordinary start.
  if (expectedBranch === null) return worktree.existingWorktreePath ? 'ccAgent.draft.branchCheckFailed' : null;

  // The page's initial probe can be stale after a checkout elsewhere. Reuse the
  // existing target-computer probe once per explicit start, under the route's
  // in-flight lock; no polling, new protocol, checkout or preference mutation.
  let current: DetectCwdResp;
  try {
    current = deviceId
      ? ((await window.electronAPI.deviceLink.invoke(deviceId, 'worktree:detect-cwd', [
          { cwd: workingDir },
        ])) as DetectCwdResp)
      : await window.electronAPI.worktreeDetectCwd({ cwd: workingDir });
  } catch {
    return 'ccAgent.draft.branchCheckFailed';
  }
  // Hidden branch controls do not apply to non-Git directories, machines without Git
  // (unless a Git repo was previously confirmed on this page), or existing worktrees.
  if (!current.gitInstalled) return worktree.baseRepo ? 'ccAgent.draft.branchCheckFailed' : null;
  // When entering an explicit existing linked worktree, fail closed if the directory vanished
  // (detectCwd returns isGitRepo: false on ENOENT) instead of starting in a deleted folder.
  if (worktree.existingWorktreePath) {
    if (!current.isGitRepo || !current.isInsideWorktree) return 'ccAgent.draft.branchCheckFailed';
  } else if (!current.isGitRepo || current.isInsideWorktree) {
    return null;
  }
  const normalize = (branch?: string) =>
    !branch?.trim() || branch.trim() === 'HEAD' ? 'HEAD' : branch.trim();
  return normalize(expectedBranch) === normalize(current.currentBranch)
    ? null
    : { code: 'ccAgent.draft.branchChanged', branch: normalize(current.currentBranch) };
}
