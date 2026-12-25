import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeWorkspaceClutterTier } from '../../../shared/worktreeWorkspaceClutter';
import { parseLinkedWorktreePaths, readRegisteredWorkspaceClutter, readWorkspaceClutterSummary } from '../workspaceClutter';

describe('computeWorkspaceClutterTier', () => {
  it('stays healthy below L1 thresholds', () => {
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 7,
        cindyBranchCount: 4,
        idleWorktreeCount: 1,
        failedCleanupCount: 0,
      }),
    ).toBe('healthy');
  });

  it('escalates to suggest (L1) on moderate branch or idle worktree buildup', () => {
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 8,
        cindyBranchCount: 0,
        idleWorktreeCount: 0,
        failedCleanupCount: 0,
      }),
    ).toBe('suggest');
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 5,
        cindyBranchCount: 5,
        idleWorktreeCount: 0,
        failedCleanupCount: 0,
      }),
    ).toBe('suggest');
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 2,
        cindyBranchCount: 0,
        idleWorktreeCount: 2,
        failedCleanupCount: 0,
      }),
    ).toBe('suggest');
  });

  it('escalates to urgent (L2) on heavy sprawl or any failed cleanup residual', () => {
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 20,
        cindyBranchCount: 0,
        idleWorktreeCount: 0,
        failedCleanupCount: 0,
      }),
    ).toBe('urgent');
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 12,
        cindyBranchCount: 12,
        idleWorktreeCount: 0,
        failedCleanupCount: 0,
      }),
    ).toBe('urgent');
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 3,
        cindyBranchCount: 0,
        idleWorktreeCount: 5,
        failedCleanupCount: 0,
      }),
    ).toBe('urgent');
    expect(
      computeWorkspaceClutterTier({
        localBranchCount: 1,
        cindyBranchCount: 0,
        idleWorktreeCount: 0,
        failedCleanupCount: 1,
      }),
    ).toBe('urgent');
  });
});

describe('readWorkspaceClutterSummary', () => {
  it('counts branches, separates active vs idle worktrees, and attributes failed recycle items', async () => {
    const gitExec = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'for-each-ref') {
        return {
          stdout: [
            'main',
            'feat/a',
            'cindy/alpha',
            'cindy/beta',
            'cindy/gamma',
            'xdt/legacy',
            'cindy/delta',
            'cindy/epsilon',
          ].join('\n'),
          stderr: '',
        };
      }
      if (args[0] === 'worktree') {
        return {
          stdout: [
            'worktree /repo',
            'HEAD aaa',
            'branch refs/heads/main',
            '',
            'worktree /repo/.cindy-worktrees/active-one',
            'HEAD bbb',
            'branch refs/heads/cindy/alpha',
            '',
            'worktree /repo/.cindy-worktrees/idle-one',
            'HEAD ccc',
            'branch refs/heads/cindy/beta',
            '',
            'worktree /repo/.cindy-worktrees/idle-two',
            'HEAD ddd',
            'branch refs/heads/cindy/gamma',
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      throw new Error(`Unexpected git args: ${args.join(' ')}`);
    });

    const summary = await readWorkspaceClutterSummary('/repo', {
      gitExec: gitExec as never,
      realpath: async (p) => p,
      readActiveWorktreePaths: async () => ['/repo/.cindy-worktrees/active-one'],
      listFailedRecyclePaths: async () => [
        '/repo/.cindy-worktrees/stale-failed',
        '/other-repo/.cindy-worktrees/unrelated',
      ],
    });

    expect(summary).toEqual({
      localBranchCount: 8,
      cindyBranchCount: 6,
      worktreeCount: 3,
      activeWorktreeCount: 1,
      idleWorktreeCount: 2,
      failedCleanupCount: 1,
      protectedWorktreePaths: ['/repo/.cindy-worktrees/active-one'],
      tier: 'urgent',
    });
  });

  it('ignores the primary checkout path when parsing porcelain output', () => {
    const repoRoot = path.resolve('/repo');
    const linkedPath = path.join(repoRoot, '.cindy-worktrees', 'wt-1');
    const linked = parseLinkedWorktreePaths(
      `worktree ${repoRoot}\nHEAD 111\n\nworktree ${linkedPath}\nHEAD 222\n`,
      process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot,
    );
    expect(linked).toEqual([linkedPath]);
  });

  it('protects a worktree used from a nested task directory and fails closed when references cannot be read', async () => {
    const gitExec = vi.fn(async (args: readonly string[]) => ({
      stdout: args[0] === 'worktree' ? 'worktree /repo\n\nworktree /repo/.cindy-worktrees/live\n' : 'main\ncindy/old\n',
      stderr: '',
    }));
    const deps = {
      gitExec: gitExec as never,
      realpath: async (p: string) => p,
      listFailedRecyclePaths: async () => [],
    };
    const summary = await readWorkspaceClutterSummary('/repo', {
      ...deps,
      readActiveWorktreePaths: async () => ['/repo/.cindy-worktrees/live/packages/app'],
    });
    expect(summary.activeWorktreeCount).toBe(1);
    expect(summary.protectedWorktreePaths).toEqual(['/repo/.cindy-worktrees/live']);
    await expect(readWorkspaceClutterSummary('/repo', {
      ...deps,
      readActiveWorktreePaths: async () => { throw new Error('DB unavailable'); },
    })).rejects.toThrow('DB unavailable');
  });

  it('fails fast without spawning git when baseRepo directory does not exist', async () => {
    const gitExec = vi.fn();
    const missingRepo = path.join(os.tmpdir(), `cindy-missing-clutter-repo-${Date.now()}-${Math.random()}`);
    await expect(readWorkspaceClutterSummary(missingRepo, {
      gitExec: gitExec as never,
      readActiveWorktreePaths: async () => [],
      listFailedRecyclePaths: async () => [],
    })).rejects.toThrow();
    expect(gitExec).not.toHaveBeenCalled();
  });
});

describe('readRegisteredWorkspaceClutter', () => {
  it('ignores missing idle checkouts from both sessions and the registry while keeping live paths', async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'clutter-'));
    try {
      const managed = path.join(repo, '.cindy-worktrees');
      const linked = path.join(managed, 'linked');
      const idle = path.join(managed, 'idle');
      await mkdir(linked, { recursive: true });
      const refs = Array.from({ length: 8 }, (_, index) => ({
        id: String(index), status: index % 2 ? 'deleted' : 'archived', projectDir: repo,
        worktreePath: path.join(managed, String(index)),
      }));
      refs.push({ id: 'live', status: 'active', projectDir: repo, worktreePath: linked });
      const registry = [{ sessionId: '0', path: idle, baseRepo: repo }];
      expect(await readRegisteredWorkspaceClutter(repo, registry, refs)).toMatchObject({
        worktreeCount: 1, idleWorktreeCount: 0, protectedWorktreePaths: [linked], tier: 'healthy',
      });
      await mkdir(idle);
      expect(await readRegisteredWorkspaceClutter(repo, registry, refs)).toMatchObject({
        worktreeCount: 2, idleWorktreeCount: 1, protectedWorktreePaths: [linked],
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('keeps the registered path casing when path keys are case-insensitive', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const linked = '/Repo/.cindy-worktrees/Linked';
      const summary = await readRegisteredWorkspaceClutter('/Repo', [
        { sessionId: 'session-a', path: '/repo/.cindy-worktrees/linked', baseRepo: '/repo' },
      ], [{ id: 'session-a', status: 'active', projectDir: '/Repo', worktreePath: linked }]);
      expect(summary.worktreeCount).toBe(1);
      expect(summary.protectedWorktreePaths).toEqual([linked]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
