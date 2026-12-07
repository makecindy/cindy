export type MainCheckoutBlock = 'busy' | 'operation' | 'occupied';

export function normalizeLocalBranch(branch: string): string {
  return branch.replace(/^refs\/remotes\/origin\//, '');
}

export function getMainCheckoutBlock(
  status: { blocked?: string; occupied?: readonly string[] } | undefined,
  currentBranch: string | null,
  branch: string,
): MainCheckoutBlock | null {
  if (!status || branch === currentBranch) return null;
  if (status.blocked === 'busy' || status.blocked === 'operation') return status.blocked;
  if (status.occupied?.includes(normalizeLocalBranch(branch))) return 'occupied';
  return null;
}

export interface BranchPickState {
  worktreeEnabled: boolean;
  currentBranch: string | null;
  sourceBranch: string;
  inExistingWorktree?: boolean;
  fallbackToWorktree?: boolean;
}

export type BranchPickEffect =
  | { kind: 'noop' }
  | { kind: 'set-source'; branch: string }
  | { kind: 'checkout'; branch: string }
  | { kind: 'return-to-main' }
  | { kind: 'use-worktree-once'; branch: string };

export function resolveBranchPick(state: BranchPickState, picked: string): BranchPickEffect {
  if (!state.worktreeEnabled) {
    if (picked === state.currentBranch) {
      return state.inExistingWorktree ? { kind: 'return-to-main' } : { kind: 'noop' };
    }
    return state.fallbackToWorktree
      ? { kind: 'use-worktree-once', branch: picked }
      : { kind: 'checkout', branch: picked };
  }
  if (picked === state.sourceBranch) return { kind: 'noop' };
  return { kind: 'set-source', branch: picked };
}
