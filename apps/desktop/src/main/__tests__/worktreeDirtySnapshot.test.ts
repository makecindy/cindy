import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const gitExecMock = vi.fn();

vi.mock('../worktree/gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
}));

import {
  autoStashDirtyWorktree,
  clearSnapshotRef,
  getAutoStashSha,
  getRestorableAutoStashSha,
  getSnapshotSha,
  inspectWorktreeStatus,
  isIncompleteCheckoutWorktreeDirty,
  listNonReproducibleIgnoredFiles,
  restoreAutoStashToPreservedWorktree,
  snapshotRefForSession,
} from '../worktree/dirty';
import {
  hasActiveGitOperation,
  hasActiveGitOperationInDir,
  hasPreservableGitDirStateInDir,
  inspectGitOperationStateInDir,
} from '../worktree/conflictSnapshot';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget';

const WT = '/repo/.xdt-worktrees/wt1';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const REF = 'refs/xdt/snapshots/s1';
const CONSUMED_REF = 'refs/xdt/snapshots-consumed/s1';
const OURS = `${SHA}\tOn xdt/wt1: xdt-auto-stash: session s1 worktree=wt1`;
const THEIRS = `${SHA2}\tOn other: someone else`;

function argsOf(call: unknown[]): string[] {
  return call[0] as string[];
}

function pushedStashMessage(cwd = WT): string {
  const call = gitExecMock.mock.calls.find((entry) => {
    const args = argsOf(entry);
    return entry[1] === cwd && args[0] === 'stash' && args[1] === 'push';
  });
  const args = call ? argsOf(call) : [];
  return args[args.indexOf('-m') + 1] ?? '';
}

function pushedStashEntry(sha = SHA, cwd = WT): string {
  return `${sha}\tOn xdt/wt1: ${pushedStashMessage(cwd)}`;
}

function refWrites(calls: string[][]): string[][] {
  return calls.filter((a) => a[0] === 'update-ref' && a[1] !== '-d');
}
function refDeletes(calls: string[][]): string[][] {
  return calls.filter((a) => a[0] === 'update-ref' && a[1] === '-d' && a[2] === REF);
}
function consumedRefDeletes(calls: string[][]): string[][] {
  return calls.filter((a) => a[0] === 'update-ref' && a[1] === '-d' && a[2] === CONSUMED_REF);
}

describe('ignored file protection', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  it('allows an exact base copy but reports unique or changed ignored files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ignored-worktree-'));
    const baseRepo = path.join(root, 'base');
    const worktree = path.join(root, 'worktree');
    fs.mkdirSync(baseRepo);
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(baseRepo, '.env'), 'same');
    fs.writeFileSync(path.join(worktree, '.env'), 'same');
    fs.writeFileSync(path.join(baseRepo, '.settings'), 'base');
    fs.writeFileSync(path.join(worktree, '.settings'), 'changed');
    fs.writeFileSync(path.join(worktree, '.secret'), 'unique');
    gitExecMock.mockResolvedValue({
      stdout: '.env\0.settings\0.secret\0',
      stderr: '',
    });

    try {
      await expect(
        listNonReproducibleIgnoredFiles(baseRepo, worktree),
      ).resolves.toEqual(['.settings', '.secret']);
      expect(gitExecMock).toHaveBeenCalledWith(
        ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
        worktree,
        expect.objectContaining({ disableFsMonitor: true }),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('autoStashDirtyWorktree snapshot transfer', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  it('happy path: transfers stash commit to snapshot ref without dropping stash index', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${THEIRS}\n${pushedStashEntry()}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(true);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(refWrites(calls)).toEqual([['update-ref', REF, SHA]]);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'drop')).toBe(false);
    expect(refDeletes(calls)).toEqual([]);
    expect(consumedRefDeletes(calls)).toEqual([['update-ref', '-d', CONSUMED_REF]]);
  });

  it('locates own entry by exact suffix match, not includes (wt1 vs wt1-extra)', async () => {
    const EXTRA = `${SHA2}\tOn xdt/wt1-extra: xdt-auto-stash: session s1 worktree=wt1-extra`;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${EXTRA}\n${pushedStashEntry()}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(true);
    expect(refWrites(gitExecMock.mock.calls.map(argsOf))).toEqual([['update-ref', REF, SHA]]);
  });

  it('does not issue a second stash list after writing the snapshot ref', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${pushedStashEntry()}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(true);
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(refWrites(calls)).toEqual([['update-ref', REF, SHA]]);
    expect(calls.filter((a) => a[0] === 'stash' && a[1] === 'list')).toHaveLength(1);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'drop')).toBe(false);
    expect(refDeletes(calls)).toEqual([]);
    expect(consumedRefDeletes(calls)).toEqual([['update-ref', '-d', CONSUMED_REF]]);
  });

  it('push failure (no local changes) → false, no transfer attempted', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'push') {
        throw new Error('No local changes to save');
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    expect(gitExecMock.mock.calls.map(argsOf).some((a) => a[0] === 'update-ref')).toBe(false);
  });

  it('still dirty after stash → reapplies partial auto-stash and returns false', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return { stdout: ' M sub\n', stderr: '' };
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${pushedStashEntry()}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    expect(gitExecMock.mock.calls.map(argsOf)).toContainEqual(['stash', 'apply', SHA]);
  });

  it('does not reapply a retained stash when this push creates no new entry', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'push') {
        return { stdout: 'No local changes to save\n', stderr: '' };
      }
      if (args[0] === 'status') return { stdout: ' M submodule\n', stderr: '' };
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${OURS}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    expect(gitExecMock.mock.calls.map(argsOf).some((a) => a[0] === 'stash' && a[1] === 'apply')).toBe(false);
  });

  it('stash list transfer failure → reapplies the new auto-stash before preserving', async () => {
    let listCalls = 0;
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        listCalls += 1;
        if (listCalls === 1) throw new Error('boom');
        return { stdout: `${pushedStashEntry()}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual(['stash', 'apply', SHA]);
    expect(refWrites(calls)).toContainEqual(['update-ref', CONSUMED_REF, SHA]);
    expect(refDeletes(calls)).toEqual([['update-ref', '-d', REF]]);
  });

  it('entry not found in stash list → false, stale ref cleared, no drop', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${THEIRS}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(refWrites(calls)).toEqual([]);
    expect(refDeletes(calls)).toEqual([['update-ref', '-d', REF]]);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'drop')).toBe(false);
  });

  it('update-ref write failure → false, stale ref cleared, no drop', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { stdout: `${pushedStashEntry()}\n`, stderr: '' };
      }
      if (args[0] === 'update-ref' && args[1] !== '-d') throw new Error('ref locked');
      return { stdout: '', stderr: '' };
    });

    await expect(autoStashDirtyWorktree(WT, 's1')).resolves.toBe(false);
    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(refDeletes(calls)).toEqual([['update-ref', '-d', REF]]);
    expect(calls.some((a) => a[0] === 'stash' && a[1] === 'drop')).toBe(false);
  });

  it('concurrent invocations are serialized (no interleaved stash ops)', async () => {
    const order: string[] = [];
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    gitExecMock.mockImplementation(async (args: string[], cwd: string) => {
      const tag = cwd === WT ? 'A' : 'B';
      if (args[0] === 'stash' && args[1] === 'push') order.push(`${tag}:push`);
      if (args[0] === 'update-ref' && args[1] !== '-d') order.push(`${tag}:ref`);
      if (tag === 'A' && args[0] === 'stash' && args[1] === 'list') await gate1;
      if (args[0] === 'stash' && args[1] === 'list') {
        const sha = tag === 'A' ? SHA : SHA2;
        const msg = `${sha}\tOn x: ${pushedStashMessage(cwd)}`;
        return { stdout: `${msg}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const p1 = autoStashDirtyWorktree(WT, 's1');
    const p2 = autoStashDirtyWorktree('/repo/.xdt-worktrees/wt2', 's2');
    release1();
    await expect(Promise.all([p1, p2])).resolves.toEqual([true, true]);
    expect(order).toEqual(['A:push', 'A:ref', 'B:push', 'B:ref']);
  });

  it('reapplies a completed snapshot when session removal is cancelled', async () => {
    gitExecMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args.includes(REF)) {
        return { stdout: `${SHA}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(restoreAutoStashToPreservedWorktree(WT, 's1')).resolves.toBe(true);

    const calls = gitExecMock.mock.calls.map(argsOf);
    expect(calls).toContainEqual(['stash', 'apply', SHA]);
    expect(calls).toContainEqual(['update-ref', '-d', REF]);
    expect(calls).toContainEqual(['update-ref', CONSUMED_REF, SHA]);
  });
});

describe('clearSnapshotRef', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  it('issues update-ref -d; git failure is swallowed', async () => {
    gitExecMock.mockResolvedValueOnce({ stdout: '', stderr: '' });
    await clearSnapshotRef('/repo', 's1');
    expect(gitExecMock).toHaveBeenCalledWith(['update-ref', '-d', REF], '/repo');

    gitExecMock.mockRejectedValueOnce(new Error('no such ref'));
    await expect(clearSnapshotRef('/repo', 's1')).resolves.toBeUndefined();
  });
});

describe('getSnapshotSha / snapshotRefForSession', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  it('ref naming is per-session', () => {
    expect(snapshotRefForSession('abc')).toBe('refs/xdt/snapshots/abc');
  });

  it('returns sha when ref exists, null when missing', async () => {
    gitExecMock.mockResolvedValueOnce({ stdout: `${SHA}\n`, stderr: '' });
    await expect(getSnapshotSha('/repo', 's1')).resolves.toBe(SHA);

    gitExecMock.mockRejectedValueOnce(new Error('not found'));
    await expect(getSnapshotSha('/repo', 's1')).resolves.toBeNull();
  });

  it('finds an auto-stash entry for restore fallback', async () => {
    gitExecMock.mockResolvedValueOnce({ stdout: `${THEIRS}\n${OURS}\n`, stderr: '' });

    await expect(getAutoStashSha('/repo', 's1', 'wt1')).resolves.toBe(SHA);
  });

  it('does not match auto-stash entries whose worktree name only shares a prefix', async () => {
    const prefixCollision = `${SHA2}\tOn xdt/wt1-extra: xdt-auto-stash: session s1 worktree=wt1-extra`;
    gitExecMock.mockResolvedValueOnce({ stdout: `${prefixCollision}\n${OURS}\n`, stderr: '' });

    await expect(getAutoStashSha('/repo', 's1', 'wt1')).resolves.toBe(SHA);
  });

  it('ignores an auto-stash entry that was already consumed by restore', async () => {
    gitExecMock
      .mockResolvedValueOnce({ stdout: `${OURS}\n`, stderr: '' })
      .mockResolvedValueOnce({ stdout: `${SHA}\n`, stderr: '' });

    await expect(getRestorableAutoStashSha('/repo', 's1', 'wt1')).resolves.toBeNull();
  });

  it('treats only missing-from-checkout entries (and uninitialized submodules) as clean in isIncompleteCheckoutWorktreeDirty', async () => {
    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wt-dirty-'));
    const gitDir = path.join(tmpWt, '.git-meta');
    fs.mkdirSync(gitDir, { recursive: true });
    try {
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' })
        .mockResolvedValueOnce({ stdout: '160000 1111111111111111111111111111111111111111 0\tlibs/sub\0', stderr: '' })
        .mockResolvedValueOnce({ stdout: ' D README.md\0 D libs/sub\0', stderr: '' });

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(false);
      const cachedCall = gitExecMock.mock.calls[0];
      const readTreeCall = gitExecMock.mock.calls[1];
      const stageCall = gitExecMock.mock.calls[3];
      const statusCall = gitExecMock.mock.calls[4];
      expect((cachedCall?.[2] as { disableFsMonitor?: boolean })?.disableFsMonitor).toBe(true);
      expect(readTreeCall?.[0]).toEqual(['read-tree', 'HEAD']);
      expect((readTreeCall?.[2] as { disableFsMonitor?: boolean })?.disableFsMonitor).toBe(true);
      expect((stageCall?.[2] as { disableFsMonitor?: boolean })?.disableFsMonitor).toBe(true);
      expect(statusCall?.[0]).toEqual([
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ]);
      const indexPath = (readTreeCall?.[2] as { extraEnv?: Record<string, string> })?.extraEnv?.GIT_INDEX_FILE;
      expect(indexPath).toBeTruthy();
      expect((statusCall?.[2] as { extraEnv?: Record<string, string> })?.extraEnv?.GIT_INDEX_FILE).toBe(indexPath);
      expect((statusCall?.[2] as { disableFsMonitor?: boolean })?.disableFsMonitor).toBe(true);
      expect(fs.existsSync(path.dirname(indexPath!))).toBe(false);
    } finally {
      fs.rmSync(tmpWt, { recursive: true, force: true });
    }
  });

  it.each([
    ['untracked file', '', ' D README.md\0?? user-notes.txt\0'],
    ['modified file', '', ' M README.md\0 D src/app.ts\0'],
    ['staged addition', 'added.ts\n', ''],
  ])('fails closed when incomplete checkout contains %s', async (_label, cachedStdout, statusStdout) => {
    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wt-dirty-'));
    const gitDir = path.join(tmpWt, '.git-meta');
    fs.mkdirSync(gitDir, { recursive: true });
    try {
      gitExecMock.mockReset();
      gitExecMock
        .mockResolvedValueOnce({ stdout: cachedStdout, stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: statusStdout, stderr: '' });

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(true);
    } finally {
      fs.rmSync(tmpWt, { recursive: true, force: true });
    }
  });

  it('fails closed when incomplete checkout has an initialized submodule even if status ignores it', async () => {
    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wt-submod-'));
    const gitDir = path.join(tmpWt, '.git-meta');
    fs.mkdirSync(path.join(gitDir, 'modules', 'libs', 'sub'), { recursive: true });
    try {
      gitExecMock.mockReset();
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' });

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(true);

      fs.rmSync(path.join(gitDir, 'modules'), { recursive: true, force: true });
      fs.mkdirSync(path.join(tmpWt, 'libs', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tmpWt, 'libs', 'sub', 'user.txt'), 'precious');
      gitExecMock.mockReset();
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' })
        .mockResolvedValueOnce({ stdout: '160000 1111111111111111111111111111111111111111 0\tlibs/sub\0', stderr: '' });

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(true);
    } finally {
      fs.rmSync(tmpWt, { recursive: true, force: true });
    }
  });
});

describe('inspectWorktreeStatus and Git operation state classification', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  it.each([
    ['clean working tree', async () => ({ stdout: '', stderr: '' }), { status: 'clean' }],
    ['uncommitted file change', async () => ({ stdout: ' M src/index.ts\n', stderr: '' }), { status: 'dirty' }],
    ['unmerged conflict entry', async () => ({ stdout: 'UU src/conflict.ts\n', stderr: '' }), { status: 'unmerged' }],
    ['operation budget deadline', async () => { throw new SnapshotOperationDeadlineError(); }, { status: 'timed-out' }],
    ['git subprocess timeout', async () => { throw Object.assign(new Error('timeout'), { timedOut: true }); }, { status: 'timed-out' }],
    ['git subprocess abort', async () => { throw Object.assign(new Error('aborted'), { aborted: true }); }, { status: 'timed-out' }],
    ['git non-zero error', async () => { throw new Error('fatal: not a git repository'); }, { status: 'error' }],
  ] as const)('classifies %s accurately with GIT_OPTIONAL_LOCKS=0', async (_label, impl, expected) => {
    gitExecMock.mockImplementationOnce(impl);
    await expect(inspectWorktreeStatus(WT, { repairSafeDirectory: false })).resolves.toEqual(expected);
    expect(gitExecMock).toHaveBeenCalledWith(
      ['status', '--porcelain'],
      WT,
      expect.objectContaining({
        repairSafeDirectory: false,
        disableFsMonitor: true,
        extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
      }),
    );
  });

  it.each(['2.38.0', '2.50.1.windows.1', '2.54.0 (Apple Git-157)'])(
    'reuses a running builtin fsmonitor without recursing into submodules on Git %s',
    async (version) => {
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: `git version ${version}\n`, stderr: '' })
        .mockResolvedValueOnce({ stdout: '100644\n100755\n', stderr: '' })
        .mockResolvedValueOnce({ stdout: ' M src/index.ts\n', stderr: '' });
      await expect(
        inspectWorktreeStatus(WT, { repairSafeDirectory: false, reuseRunningFsMonitor: true }),
      ).resolves.toEqual({ status: 'dirty' });
      expect(gitExecMock.mock.calls.map((call) => call[0])).toEqual([
        ['fsmonitor--daemon', 'status'],
        ['--version'],
        ['ls-files', '--format=%(objectmode)'],
        ['status', '--porcelain', '--ignore-submodules=dirty'],
      ]);
      for (const call of gitExecMock.mock.calls.slice(0, 3)) {
        expect(call[2]).toMatchObject({ disableFsMonitor: true, repairSafeDirectory: false });
      }
      expect(gitExecMock.mock.calls[3][2]).toMatchObject({ reuseBuiltinFsMonitor: true, repairSafeDirectory: false });
      expect(gitExecMock.mock.calls[3][2]).not.toHaveProperty('disableFsMonitor');
      expect(gitExecMock.mock.calls[3][2]).not.toHaveProperty('reuseRunningFsMonitor');
    },
  );

  it.each(['git version 2.35.1', 'git version 2.37.5', 'git version 2.38.0-rc0', 'unknown'])(
    'keeps fsmonitor disabled when the Git version is not supported: %s',
    async (version) => {
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: version, stderr: '' })
        .mockResolvedValueOnce({ stdout: ' M tracked.txt\n', stderr: '' });

      await expect(inspectWorktreeStatus(WT, { reuseRunningFsMonitor: true })).resolves.toEqual({ status: 'dirty' });
      expect(gitExecMock).toHaveBeenCalledTimes(3);
      expect(gitExecMock).toHaveBeenLastCalledWith(['status', '--porcelain'], WT, expect.objectContaining({ disableFsMonitor: true }));
    },
  );

  it.each(['100644\n160000\n100755\n', null])('checks submodule dirtiness without fsmonitor when index modes are %s', async (indexModes) => {
    gitExecMock
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'git version 2.50.1\n', stderr: '' });
    if (indexModes === null) {
      gitExecMock.mockRejectedValueOnce(new Error('cannot read index modes'));
    } else {
      gitExecMock.mockResolvedValueOnce({ stdout: indexModes, stderr: '' });
    }
    gitExecMock.mockResolvedValueOnce({ stdout: ' M submodule\n', stderr: '' });

    await expect(inspectWorktreeStatus(WT, { reuseRunningFsMonitor: true })).resolves.toEqual({ status: 'dirty' });
    expect(gitExecMock).toHaveBeenLastCalledWith(['status', '--porcelain'], WT, expect.objectContaining({ disableFsMonitor: true }));
  });

  it('keeps fsmonitor disabled when no daemon is watching so a cold worktree never starts one', async () => {
    gitExecMock
      .mockRejectedValueOnce(Object.assign(new Error('fsmonitor-daemon is not watching'), { exitCode: 1 }))
      .mockResolvedValueOnce({ stdout: '', stderr: '' });
    await expect(
      inspectWorktreeStatus(WT, { repairSafeDirectory: false, reuseRunningFsMonitor: true }),
    ).resolves.toEqual({ status: 'clean' });
    expect(gitExecMock.mock.calls[1][0]).toEqual(['status', '--porcelain']);
    expect(gitExecMock.mock.calls[1][2]).toMatchObject({ disableFsMonitor: true });
    expect(gitExecMock.mock.calls[1][2]).not.toHaveProperty('reuseBuiltinFsMonitor');
  });

  it('reports timed-out without running status when the daemon probe exhausts the budget', async () => {
    gitExecMock.mockRejectedValueOnce(new SnapshotOperationDeadlineError());
    await expect(
      inspectWorktreeStatus(WT, { repairSafeDirectory: false, reuseRunningFsMonitor: true }),
    ).resolves.toEqual({ status: 'timed-out' });
    expect(gitExecMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['empty gitdir', [], [], 'none', false, false],
    ['orphan REBASE_HEAD only', ['REBASE_HEAD'], [], 'orphan-rebase-head', false, true],
    ['active rebase-merge with REBASE_HEAD', ['REBASE_HEAD'], ['rebase-merge'], 'active', true, true],
    ['active rebase-apply', [], ['rebase-apply'], 'active', true, true],
    ['active sequencer', [], ['sequencer'], 'active', true, true],
    ['active MERGE_HEAD', ['MERGE_HEAD'], [], 'active', true, true],
    ['active MERGE_AUTOSTASH', ['MERGE_AUTOSTASH'], [], 'active', true, true],
    ['active CHERRY_PICK_HEAD', ['CHERRY_PICK_HEAD'], [], 'active', true, true],
    ['active REVERT_HEAD', ['REVERT_HEAD'], [], 'active', true, true],
  ] as const)('classifies gitdir state for %s', async (_label, files, dirs, expectedKind, expectedActive, expectedPreservable) => {
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-gitdir-state-'));
    try {
      for (const file of files) fs.writeFileSync(path.join(gitDir, file), `${SHA}\n`);
      for (const dir of dirs) fs.mkdirSync(path.join(gitDir, dir));

      await expect(inspectGitOperationStateInDir(gitDir)).resolves.toBe(expectedKind);
      await expect(hasActiveGitOperationInDir(gitDir)).resolves.toBe(expectedActive);
      await expect(hasPreservableGitDirStateInDir(gitDir)).resolves.toBe(expectedPreservable);
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });
});

describe('active Git operation fallback', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves the git dir without launching Apple Git when fast resolution is unavailable', async () => {
    vi.stubEnv('GIT_DIR', '/external/git-dir');
    gitExecMock.mockResolvedValue({ stdout: '/repo/.git/worktrees/wt1\n', stderr: '' });

    await expect(hasActiveGitOperation(WT)).resolves.toBe(false);
    await expect(hasActiveGitOperation(WT, { repairSafeDirectory: false, avoidMacGitInstallPrompt: true }))
      .resolves.toBe(false);

    expect(gitExecMock.mock.calls.length).toBe(2);
    for (const call of gitExecMock.mock.calls) {
      expect(call[0]).toEqual(['rev-parse', '--path-format=absolute', '--git-dir']);
      expect(call[1]).toBe(WT);
      expect(call[2]).toEqual(expect.objectContaining({ avoidMacGitInstallPrompt: true }));
    }
  });
});
