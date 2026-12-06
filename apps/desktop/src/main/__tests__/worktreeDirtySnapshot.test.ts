/**
 * dirty.ts 快照 ref 回归(P1):auto-stash 后把 stash 条目转存 refs/xdt/snapshots/<sid>。
 * stash 栈条目保留为冗余备份,避免按 stash index drop 时被进程外 stash 操作干扰。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

/** update-ref 写入(3 参无 -d) / 删除(-d)分开断言。 */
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
    // 栈里有更新的 `worktree=wt1-extra` 条目:includes 匹配会先命中它,把别的
    // worktree 的 sha 写进本会话快照 ref(review 反馈:快照串号)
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
    // 本轮内容只在 stash 栈,上一轮旧 ref 已过期 → 清,防止恢复 apply 过期内容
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
    // 两路并发回收:全程互斥锁下,第二路的 stash push 必须在第一路转存完成后才开始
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

  // Incomplete staged checkout (--no-checkout + aborted/failed background checkout)
  // leaves missing tracked files as ` D <path>` against a temp HEAD index. Any real
  // user modification, untracked file, staged addition, initialized submodule, or
  // git error must fail closed.
  it('treats only missing-from-checkout entries (and uninitialized submodules) as clean in isIncompleteCheckoutWorktreeDirty', async () => {
    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wt-dirty-'));
    const gitDir = path.join(tmpWt, '.git-meta');
    fs.mkdirSync(gitDir, { recursive: true });
    try {
      gitExecMock
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // diff --cached
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // read-tree HEAD
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' }) // rev-parse --git-dir
        .mockResolvedValueOnce({ stdout: '160000 1111111111111111111111111111111111111111 0\tlibs/sub\0', stderr: '' }) // ls-files --stage
        .mockResolvedValueOnce({ stdout: ' D README.md\0 D libs/sub\0', stderr: '' }); // status

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(false);
      const readTreeCall = gitExecMock.mock.calls[1];
      const statusCall = gitExecMock.mock.calls[4];
      expect(readTreeCall?.[0]).toEqual(['read-tree', 'HEAD']);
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
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // diff --cached
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // read-tree HEAD
        .mockResolvedValueOnce({ stdout: `${gitDir}\n`, stderr: '' }); // rev-parse --git-dir (modules/ exists)

      await expect(isIncompleteCheckoutWorktreeDirty(tmpWt)).resolves.toBe(true);

      // Even without `<gitdir>/modules`, a populated gitlink directory must fail closed.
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

// Protects archive preflight classification: distinguishes real file edits, unmerged conflicts,
// budget timeouts, Git errors, orphan REBASE_HEAD markers, and true active Git operations.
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
        extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
      }),
    );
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
