/**
 * branchPick — 分支与已有 worktree 点选语义的纯函数（与 UI 解耦，便于单测）。
 *
 * 规则（P0 + P1）：
 *   1. 系统探测和冲突回退**绝不改动**用户的持久化 worktree 偏好。
 *   2. 关闭新建副本时，点选「已有 worktree」直接进入该工作目录（保留未提交改动，不新建副本）；
 *      如果该 worktree 正有任务运行，交由界面给出「仅本次新建 / 仍直接进入」选择。
 *   3. 关闭新建副本时，主目录受阻（busy / operation，或旧执行端无 linkedWorktrees 详情时的 occupied）
 *      点选其它分支触发 `use-worktree-once`（仅本次生效，发完自动恢复关闭）。
 *   4. 开启新建副本（含仅本次）时，点选分支只切换新建副本的起点分支。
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
  /** 是否处于「新建隔离副本」模式（含项目默认 ON 或仅本次 ON）。 */
  worktreeEnabled: boolean;
  /** 仓库主目录当前 HEAD 分支。 */
  currentBranch: string | null;
  /** 新建副本的起点分支（仅 worktreeEnabled 时有意义）。 */
  sourceBranch: string;
  /** 当前是否已选中某个已有 worktree。 */
  inExistingWorktree?: boolean;
  /** 主目录无法原地切到所选分支且允许仅本次改用 worktree 时，为 true。 */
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
