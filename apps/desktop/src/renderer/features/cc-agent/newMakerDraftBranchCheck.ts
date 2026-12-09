import type { DetectCwdResp } from '@/lib/worktree.types';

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
  if (worktree.baseRepo && !worktree.branchPreferenceReady)
    return 'ccAgent.draft.deviceStillLoading';
  const expectedBranch = worktree.existingWorktreePath ? worktree.existingWorktreeBranch : displayedBranch;
  if (expectedBranch === undefined) return 'ccAgent.draft.deviceStillLoading';
  if (expectedBranch === null) return worktree.existingWorktreePath ? 'ccAgent.draft.branchCheckFailed' : null;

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
  if (!current.gitInstalled) return worktree.baseRepo ? 'ccAgent.draft.branchCheckFailed' : null;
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
