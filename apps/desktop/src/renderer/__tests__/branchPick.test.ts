/**
 * branchPick.test.ts — 分支区点选语义(纯函数)回归。
 *
 * 验证主目录可切时未勾 worktree 触发真实 checkout，主目录受阻且允许回退时
 * 点选其它分支直接转为 worktree 并写入源分支；已勾时只改变源分支。
 * 最小失败输入是主目录受阻时点选远程默认分支或当前分支。Tier: unit。
 */
import { describe, expect, it } from 'vitest';

import { getMainCheckoutBlock, resolveBranchPick } from '../components/new-chat/branchPick';

describe('getMainCheckoutBlock', () => {
  it.each([
    {
      name: 'busy blocks remote default branch even when current branch is main',
      status: { blocked: 'busy', occupied: [] },
      currentBranch: 'main',
      branch: 'refs/remotes/origin/main',
      expected: 'busy',
    },
    {
      name: 'busy does not block selecting the current branch',
      status: { blocked: 'busy', occupied: [] },
      currentBranch: 'main',
      branch: 'main',
      expected: null,
    },
    {
      name: 'operation blocks other branches',
      status: { blocked: 'operation', occupied: [] },
      currentBranch: 'feat/a',
      branch: 'main',
      expected: 'operation',
    },
    {
      name: 'occupied matches local branch and its origin remote ref',
      status: { occupied: ['main', 'release'] },
      currentBranch: 'feat/a',
      branch: 'refs/remotes/origin/main',
      expected: 'occupied',
    },
    {
      name: 'occupied ignores unrelated branches',
      status: { occupied: ['release'] },
      currentBranch: 'main',
      branch: 'feat/a',
      expected: null,
    },
    {
      name: 'missing status returns null',
      status: undefined,
      currentBranch: 'main',
      branch: 'feat/a',
      expected: null,
    },
  ])('$name', ({ status, currentBranch, branch, expected }) => {
    expect(getMainCheckoutBlock(status, currentBranch, branch)).toBe(expected);
  });
});

describe('resolveBranchPick', () => {
  it('worktree ON: picking a different branch changes the source branch', () => {
    expect(
      resolveBranchPick(
        { worktreeEnabled: true, currentBranch: 'main', sourceBranch: 'feat/x' },
        'feat/y',
      ),
    ).toEqual({ kind: 'set-source', branch: 'feat/y' });
  });

  it('worktree ON: picking the current source branch is a no-op', () => {
    expect(
      resolveBranchPick(
        { worktreeEnabled: true, currentBranch: 'main', sourceBranch: 'feat/x' },
        'feat/x',
      ),
    ).toEqual({ kind: 'noop' });
  });

  it('worktree OFF: picking a branch requests checkout when fallback is off', () => {
    for (const { currentBranch, picked } of [
      { currentBranch: 'main', picked: 'feat/x' },
      { currentBranch: null, picked: 'feat/y' },
    ]) {
      expect(
        resolveBranchPick({ worktreeEnabled: false, currentBranch, sourceBranch: '' }, picked),
      ).toEqual({ kind: 'checkout', branch: picked });
    }
  });

  it('worktree OFF + fallbackToWorktree: picking another branch activates one-off worktree without changing defaults', () => {
    for (const { currentBranch, picked } of [
      { currentBranch: 'cindy/old', picked: 'refs/remotes/origin/main' },
      { currentBranch: 'main', picked: 'refs/remotes/origin/main' },
      { currentBranch: 'main', picked: 'feat/x' },
    ]) {
      expect(
        resolveBranchPick(
          {
            worktreeEnabled: false,
            currentBranch,
            sourceBranch: 'remembered-source',
            fallbackToWorktree: true,
          },
          picked,
        ),
      ).toEqual({ kind: 'use-worktree-once', branch: picked });
    }
  });

  it('worktree OFF + inExistingWorktree: picking main repo current branch returns to main directory', () => {
    expect(
      resolveBranchPick(
        {
          worktreeEnabled: false,
          currentBranch: 'main',
          sourceBranch: '',
          inExistingWorktree: true,
        },
        'main',
      ),
    ).toEqual({ kind: 'return-to-main' });
  });

  it('worktree OFF + fallbackToWorktree: picking the current branch stays a no-op', () => {
    expect(
      resolveBranchPick(
        {
          worktreeEnabled: false,
          currentBranch: 'main',
          sourceBranch: 'remembered-source',
          fallbackToWorktree: true,
        },
        'main',
      ),
    ).toEqual({ kind: 'noop' });
  });

  it('worktree OFF: picking the current branch never writes the source preference', () => {
    expect(
      resolveBranchPick(
        { worktreeEnabled: false, currentBranch: 'main', sourceBranch: 'feat/x' },
        'main',
      ),
    ).toEqual({ kind: 'noop' });
  });

  it('worktree OFF: the remembered source must still switch the current checkout', () => {
    expect(
      resolveBranchPick(
        { worktreeEnabled: false, currentBranch: 'main', sourceBranch: 'feat/x' },
        'feat/x',
      ),
    ).toEqual({ kind: 'checkout', branch: 'feat/x' });
  });
});
