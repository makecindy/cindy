/**
 * branchPick — 分支区点选语义的纯函数(与 UI 解耦,便于单测)。
 *
 * 系统/环境探测无权改动 worktree 开关状态；仅以下用户显式操作可开启 worktree 并持久化偏好：
 *   - 直接切换 worktree 开关或点击「用 worktree 开始」/「都不动，改用 worktree」；
 *   - 主目录当前不可原地切分支（busy / operation / occupied）且具备 worktree 资格时，
 *     用户直接点选列表中的其它分支（如最新 origin/main）一步转为 worktree 并以该分支为基线。
 * 主目录可切且未开 worktree 时，选分支只切换主目录，不写 worktree 源分支记忆。
 */

export type MainCheckoutBlock = 'busy' | 'operation' | 'occupied';

export function normalizeLocalBranch(branch: string): string {
  return branch.replace(/^refs\/remotes\/origin\//, '');
}

/**
 * 判断在 worktree 关闭时，主目录原地切到 `branch` 是否被菜单已知的阻断项拦截。
 * 仅覆盖主目录运行中（busy）、整合中（operation）及目标分支已被其它 worktree 占用（occupied）。
 */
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
  /** worktree 勾选框当前显示状态(工作端保存的用户偏好)。 */
  worktreeEnabled: boolean;
  /** 仓库当前 HEAD 分支;保留在决策输入中,但不得据此联动 checkbox。 */
  currentBranch: string | null;
  /** worktree 源分支(仅 worktreeEnabled 时有意义)。 */
  sourceBranch: string;
  /** 主目录无法原地切到所选分支且允许改用 worktree 时，为 true。 */
  fallbackToWorktree?: boolean;
}

export type BranchPickEffect =
  | { kind: 'noop' }
  | { kind: 'set-source'; branch: string }
  | { kind: 'checkout'; branch: string }
  | { kind: 'use-worktree'; branch: string };

export function resolveBranchPick(state: BranchPickState, picked: string): BranchPickEffect {
  if (!state.worktreeEnabled) {
    if (picked === state.currentBranch) return { kind: 'noop' };
    return state.fallbackToWorktree
      ? { kind: 'use-worktree', branch: picked }
      : { kind: 'checkout', branch: picked };
  }
  if (picked === state.sourceBranch) return { kind: 'noop' };
  return { kind: 'set-source', branch: picked };
}
