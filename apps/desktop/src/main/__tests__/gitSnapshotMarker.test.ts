import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationBudget, SnapshotOperationDeadlineError } from '../utils/operationBudget';
import { SnapshotCaptureBudgetExceededError } from '../git-snapshot/snapshotFileFilter';

const mocks = vi.hoisted(() => {
  class MockGitExecError extends Error {
    readonly args: readonly string[];
    readonly exitCode: number | null;
    readonly stderr: string;
    readonly stdout: string;
    readonly timedOut: boolean;
    readonly aborted: boolean;

    constructor(opts: {
      args: readonly string[];
      exitCode: number | null;
      stderr: string;
      stdout: string;
      timedOut?: boolean;
      aborted?: boolean;
    }) {
      super(`git ${opts.args.join(' ')} failed`);
      this.name = 'GitExecError';
      this.args = opts.args;
      this.exitCode = opts.exitCode;
      this.stderr = opts.stderr;
      this.stdout = opts.stdout;
      this.timedOut = opts.timedOut ?? false;
      this.aborted = opts.aborted ?? false;
    }
  }
  class MockSnapshotGitIsolationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'SnapshotGitIsolationError';
    }
  }
  return {
    git: vi.fn<
      (
        args: readonly string[],
        cwd?: string,
        opts?: { deadlineAtMs?: number; input?: string | Buffer; extraEnv?: Record<string, string> },
      ) => Promise<{ stdout: string; stderr: string }>
    >(),
    isolatedGit: vi.fn<
      (
        args: readonly string[],
        cwd?: string,
        opts?: { deadlineAtMs?: number; extraEnv?: Record<string, string> },
      ) => Promise<{ stdout: string; stderr: string }>
    >(),
    plan: vi.fn(),
    warn: vi.fn(),
    MockGitExecError,
    MockSnapshotGitIsolationError,
  };
});

vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.warn }),
}));
vi.mock('../worktree/gitExec', () => ({
  gitExec: mocks.git,
  GitExecError: mocks.MockGitExecError,
}));
vi.mock('../git-snapshot/isolatedGitExec', () => ({
  isolatedGitExec: mocks.isolatedGit,
  SnapshotGitIsolationError: mocks.MockSnapshotGitIsolationError,
  snapshotGitIsolationArgs: vi.fn(),
  snapshotNoHooksArgs: async () => ['-c', 'core.hooksPath=/tmp/empty-hooks'],
}));
vi.mock('../git-snapshot/snapshotFileFilter', async (original) => ({
  ...(await original<typeof import('../git-snapshot/snapshotFileFilter')>()),
  buildSnapshotFilePlan: mocks.plan,
}));

import { createShadowMarker, createShadowSavepoint, listShadowSavepoints, listSnapshots } from '../git-snapshot/gitSnapshotService';

const repo = path.resolve('fake-marker-repo');
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('listing snapshot history', () => {
  it('recognizes an unborn branch and a missing savepoint ref even with localized Git diagnostics', async () => {
    mocks.git.mockImplementation(async (args, _cwd, opts) => {
      const [english, localized] = args.some(arg => arg.startsWith('refs/cindy/savepoints/'))
        ? ['fatal: ambiguous argument', 'fatal: 有歧义的参数']
        : ["fatal: your current branch 'main' does not have any commits yet", "fatal: 您的当前分支 'main' 尚无任何提交"];
      const stderr = opts?.extraEnv?.LC_ALL === 'C' ? english : localized;
      throw new mocks.MockGitExecError({ args, exitCode: 128, stdout: '', stderr });
    });

    await expect(listSnapshots(repo)).resolves.toEqual([]);
    await expect(listShadowSavepoints(repo, 'missing')).resolves.toEqual({ entries: [], truncated: false });
  });

  it('does not treat other Git failures with the same exit code as empty history', async () => {
    const error = new mocks.MockGitExecError({ args: ['log'], exitCode: 128, stdout: '', stderr: 'fatal: bad object HEAD' });
    mocks.git.mockRejectedValue(error);
    await expect(listSnapshots(repo)).rejects.toBe(error);
    await expect(listShadowSavepoints(repo, 'broken')).rejects.toBe(error);
  });
});

describe('createShadowMarker', () => {
  it('writes empty tree via mktree without read-tree HEAD or temp index and forwards deadlineAtMs to every Git call', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');
    const deadlineAtMs = 6_000;
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        throw new mocks.MockGitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      if (args[0] === 'mktree') return { stdout: `${EMPTY_TREE}\n`, stderr: '' };
      if (args[0] === 'branch') return { stdout: 'main\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'headsha123\n', stderr: '' };
      }
      if (args.includes('commit-tree')) return { stdout: 'markersha456\n', stderr: '' };
      if (args.includes('update-ref')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    const commit = await createShadowMarker(repo, {
      sessionId: 'sess-empty',
      label: 'gap marker',
      meta: { kind: 'rewind-blocked', anchor: 'm1' },
      deadlineAtMs,
    });

    expect(commit).toBe('markersha456');
    expect(mkdtempSpy).not.toHaveBeenCalled();
    expect(mocks.git).toHaveBeenCalledTimes(6);
    expect(mocks.git.mock.calls.some(([args]) => args.includes('read-tree'))).toBe(false);
    const mktreeCall = mocks.git.mock.calls.find(([args]) => args[0] === 'mktree');
    expect(mktreeCall?.[2]).toMatchObject({ deadlineAtMs, input: '' });
    const updateRefCall = mocks.git.mock.calls.find(([args]) => args.includes('update-ref'));
    expect(updateRefCall?.[0]).toContain('core.hooksPath=/tmp/empty-hooks');
    for (const [, , opts] of mocks.git.mock.calls) {
      expect(opts?.deadlineAtMs).toBe(deadlineAtMs);
    }
  });

  it('forwards deadlineAtMs to every Git call on a non-empty chain', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const deadlineAtMs = 6_000;
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: 'parentsha111\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'parentsha111^{tree}') {
        return { stdout: 'treesha222\n', stderr: '' };
      }
      if (args[0] === 'branch') return { stdout: 'main\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'headsha123\n', stderr: '' };
      }
      if (args.includes('commit-tree')) return { stdout: 'markersha789\n', stderr: '' };
      if (args.includes('update-ref')) return { stdout: '', stderr: '' };
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    const commit = await createShadowMarker(repo, {
      sessionId: 'sess-nonempty',
      label: 'gap marker',
      meta: { kind: 'rewind-blocked' },
      deadlineAtMs,
    });

    expect(commit).toBe('markersha789');
    expect(mocks.git).toHaveBeenCalledTimes(6);
    for (const [, , opts] of mocks.git.mock.calls) {
      expect(opts?.deadlineAtMs).toBe(deadlineAtMs);
    }
  });

  it('aborts before spawning any Git child when deadlineAtMs is already expired', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    await expect(
      createShadowMarker(repo, {
        sessionId: 'sess-expired',
        label: 'gap marker',
        meta: { kind: 'rewind-blocked' },
        deadlineAtMs: 999,
      }),
    ).rejects.toBeInstanceOf(SnapshotCaptureBudgetExceededError);
    expect(mocks.git).not.toHaveBeenCalled();
  });

  it('propagates mktree timeout instead of swallowing it as marker tree unresolved', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const timeoutErr = new mocks.MockGitExecError({
      args: ['mktree'],
      exitCode: null,
      stderr: 'timed out after 200ms',
      stdout: '',
      timedOut: true,
    });
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        throw new mocks.MockGitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      if (args[0] === 'mktree') throw timeoutErr;
      throw new Error(`unexpected git call after timeout: ${args.join(' ')}`);
    });

    await expect(
      createShadowMarker(repo, {
        sessionId: 'sess-timeout',
        label: 'gap marker',
        meta: { kind: 'rewind-blocked' },
        deadlineAtMs: 6_000,
      }),
    ).rejects.toBe(timeoutErr);
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.git).toHaveBeenCalledTimes(2);
  });

  it('waits for both parallel metadata reads to settle before rejecting on timeout and skips commit-tree', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    let headSettled = false;
    let markHeadEntered!: () => void;
    const headEntered = new Promise<void>((resolve) => {
      markHeadEntered = resolve;
    });
    let markBranchRejected!: () => void;
    const branchRejected = new Promise<void>((resolve) => {
      markBranchRejected = resolve;
    });
    let releaseHead!: () => void;
    const headGate = new Promise<void>((resolve) => {
      releaseHead = resolve;
    });
    const branchTimeout = new mocks.MockGitExecError({
      args: ['branch', '--show-current'],
      exitCode: null,
      stderr: 'timed out',
      stdout: '',
      timedOut: true,
    });
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        throw new mocks.MockGitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      if (args[0] === 'mktree') return { stdout: `${EMPTY_TREE}\n`, stderr: '' };
      if (args[0] === 'branch') {
        markBranchRejected();
        throw branchTimeout;
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        markHeadEntered();
        await headGate;
        headSettled = true;
        return { stdout: 'headsha\n', stderr: '' };
      }
      throw new Error(`unexpected git call after metadata timeout: ${args.join(' ')}`);
    });

    let finished = false;
    const pending = createShadowMarker(repo, {
      sessionId: 'sess-meta-timeout',
      label: 'gap marker',
      meta: { kind: 'rewind-blocked' },
      deadlineAtMs: 6_000,
    }).catch((err) => err).finally(() => {
      finished = true;
    });

    let err: unknown;
    try {
      await Promise.all([headEntered, branchRejected]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
      expect(headSettled).toBe(false);
      releaseHead();
      err = await pending;
    } finally {
      releaseHead();
      await pending;
    }
    expect(headSettled).toBe(true);
    expect(err).toBe(branchTimeout);
    expect(mocks.git.mock.calls.some(([args]) => args.includes('commit-tree'))).toBe(false);
  });

  it('inherits OperationBudget deadline and propagates cancellation without swallowing', async () => {
    const budget = new OperationBudget(5_000);
    const reason = new SnapshotOperationDeadlineError();
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        throw new mocks.MockGitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      if (args[0] === 'mktree') {
        budget.cancel(reason);
        throw reason;
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    await expect(
      budget.run(() =>
        createShadowMarker(repo, {
          sessionId: 'sess-op-budget',
          label: 'gap marker',
          meta: { kind: 'rewind-blocked' },
        }),
      ),
    ).rejects.toBe(reason);
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.git.mock.calls[0][2]?.deadlineAtMs).toBe(budget.deadlineAtMs);
  });

  it('still degrades to null and warns when mktree fails for a non-budget Git error', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        throw new mocks.MockGitExecError({ args, exitCode: 1, stderr: '', stdout: '' });
      }
      if (args[0] === 'mktree') {
        throw new mocks.MockGitExecError({
          args,
          exitCode: 128,
          stderr: 'fatal: not a git repository',
          stdout: '',
        });
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    const result = await createShadowMarker(repo, {
      sessionId: 'sess-git-err',
      label: 'gap marker',
      meta: { kind: 'rewind-blocked' },
      deadlineAtMs: 6_000,
    });

    expect(result).toBeNull();
    expect(mocks.warn).toHaveBeenCalledWith(
      '[createShadowMarker] marker tree unresolved, marker skipped',
      { sessionId: 'sess-git-err' },
    );
  });
});

describe('createShadowSavepoint deadline propagation', () => {
  const blockedMarkersStdout = [
    '.git/MERGE_HEAD',
    '.git/rebase-merge',
    '.git/rebase-apply',
    '.git/CHERRY_PICK_HEAD',
    '.git/REVERT_HEAD',
  ].join('\n') + '\n';

  it('forwards the exact shared deadlineAtMs across clean fast-path metadata and commit steps', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    vi.spyOn(fs, 'realpath').mockResolvedValue(repo);
    vi.spyOn(fs, 'lstat').mockRejectedValue(Object.assign(new Error('absent'), { code: 'ENOENT' }));
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');

    mocks.plan.mockResolvedValue({ includedFiles: [], skippedFiles: [] });
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args.includes('--git-path')) {
        return { stdout: blockedMarkersStdout, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') {
        return { stdout: 'headtree111\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'baseline000^{tree}') {
        return { stdout: 'headtree111\n', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        return { stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'headsha123\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: 'baseline000\n', stderr: '' };
      }
      if (args.includes('commit-tree')) {
        return { stdout: 'savepoint999\n', stderr: '' };
      }
      if (args.includes('update-ref')) {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    const result = await createShadowSavepoint(repo, {
      sessionId: 'sess-clean-deadline',
      label: 'turn-start',
      meta: { kind: 'after-edit', baselineCommit: 'baseline000' },
      skipIfTreeEquals: 'baseline000',
      recordUnchanged: true,
      captureBudget: { maxFiles: 100, maxTotalBytes: 1024 * 1024, timeoutMs: 5_000 },
    });

    expect(result.commit).toBe('savepoint999');
    expect(mkdtempSpy).not.toHaveBeenCalled();
    expect(mocks.isolatedGit).not.toHaveBeenCalled();
    const expectedDeadline = 6_000;
    const commitSteps = mocks.git.mock.calls.filter(([args]) =>
      args[0] === 'branch' ||
      (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[1] === '--verify' || args[1]?.endsWith('^{tree}'))) ||
      args.includes('commit-tree') ||
      args.includes('update-ref'),
    );
    expect(commitSteps).toHaveLength(7);
    for (const [, , opts] of mocks.git.mock.calls) {
      expect(opts?.deadlineAtMs).toBe(expectedDeadline);
    }
    const updateRefCall = mocks.git.mock.calls.find(([args]) => args.includes('update-ref'));
    expect(updateRefCall?.[0]).toContain('core.hooksPath=/tmp/empty-hooks');
  });

  it('forwards the exact shared deadlineAtMs across dirty staging, diff, metadata, and commit steps', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(2_000);
    vi.spyOn(fs, 'realpath').mockResolvedValue(repo);
    vi.spyOn(fs, 'mkdtemp').mockResolvedValue(path.join(repo, '.tmp-mock'));
    vi.spyOn(fs, 'writeFile').mockResolvedValue();
    vi.spyOn(fs, 'rm').mockResolvedValue();
    vi.spyOn(fs, 'lstat').mockImplementation(async (target) => {
      if (String(target) === path.join(repo, 'a.txt')) {
        return { isDirectory: () => false } as never;
      }
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    });

    mocks.plan.mockResolvedValue({
      includedFiles: [{ path: 'a.txt', pathsForPathspec: [':(literal)a.txt'] }],
      skippedFiles: [],
    });
    mocks.isolatedGit.mockImplementation(async (args) => {
      if (args[0] === 'read-tree' || args[0] === 'add') return { stdout: '', stderr: '' };
      if (args[0] === 'write-tree') return { stdout: 'dirtytree222\n', stderr: '' };
      if (args[0] === 'diff') return { stdout: 'a.txt\0', stderr: '' };
      throw new Error(`unexpected isolatedGit call: ${args.join(' ')}`);
    });
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args.includes('--git-path')) {
        return { stdout: blockedMarkersStdout, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'baseline000^{tree}') {
        return { stdout: 'oldtree111\n', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        return { stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'headsha123\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: 'baseline000\n', stderr: '' };
      }
      if (args.includes('commit-tree')) {
        return { stdout: 'dirtycommit888\n', stderr: '' };
      }
      if (args.includes('update-ref')) {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });

    const result = await createShadowSavepoint(repo, {
      sessionId: 'sess-dirty-deadline',
      label: (paths) => `edited:${paths.length}`,
      meta: { kind: 'after-edit', baselineCommit: 'baseline000' },
      skipIfTreeEquals: 'baseline000',
      recordUnchanged: true,
      captureBudget: { maxFiles: 100, maxTotalBytes: 1024 * 1024, timeoutMs: 5_000 },
    });

    expect(result.commit).toBe('dirtycommit888');
    const expectedDeadline = 7_000;
    expect(mocks.plan).toHaveBeenCalledWith(
      repo,
      expect.objectContaining({ deadlineAtMs: expectedDeadline }),
    );
    expect(mocks.isolatedGit.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(mocks.isolatedGit.mock.calls.filter(([args]) => args[0] === 'diff')).toHaveLength(1);
    for (const [, , opts] of mocks.isolatedGit.mock.calls) {
      expect(opts?.deadlineAtMs).toBe(expectedDeadline);
    }
    const seed = mocks.isolatedGit.mock.calls.find(([args]) => args[0] === 'read-tree');
    expect(seed?.[2]?.extraEnv).toMatchObject({ LC_ALL: 'C', GIT_INDEX_FILE: expect.any(String) });
    const commitSteps = mocks.git.mock.calls.filter(([args]) =>
      args[0] === 'branch' ||
      (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[1] === '--verify' || args[1] === 'baseline000^{tree}')) ||
      args.includes('commit-tree') ||
      args.includes('update-ref'),
    );
    expect(commitSteps).toHaveLength(6);
    for (const [, , opts] of mocks.git.mock.calls) {
      expect(opts?.deadlineAtMs).toBe(expectedDeadline);
    }
  });

  it('aborts without publishing a savepoint when label diff hits SnapshotGitIsolationError', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(2_000);
    vi.spyOn(fs, 'realpath').mockResolvedValue(repo);
    vi.spyOn(fs, 'mkdtemp').mockResolvedValue(path.join(repo, '.tmp-mock'));
    vi.spyOn(fs, 'writeFile').mockResolvedValue();
    vi.spyOn(fs, 'rm').mockResolvedValue();
    vi.spyOn(fs, 'lstat').mockImplementation(async (target) => {
      if (String(target) === path.join(repo, 'a.txt')) {
        return { isDirectory: () => false } as never;
      }
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    });

    mocks.plan.mockResolvedValue({
      includedFiles: [{ path: 'a.txt', pathsForPathspec: [':(literal)a.txt'] }],
      skippedFiles: [],
    });
    const isolationErr = new mocks.MockSnapshotGitIsolationError('unrepresentable driver key');
    mocks.isolatedGit.mockImplementation(async (args) => {
      if (args[0] === 'read-tree' || args[0] === 'add') return { stdout: '', stderr: '' };
      if (args[0] === 'write-tree') return { stdout: 'dirtytree222\n', stderr: '' };
      if (args[0] === 'diff') throw isolationErr;
      throw new Error(`unexpected isolatedGit call: ${args.join(' ')}`);
    });
    mocks.git.mockImplementation(async (args) => {
      if (args[0] === 'rev-parse' && args.includes('--git-path')) {
        return { stdout: blockedMarkersStdout, stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        return { stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: 'headsha123\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: 'baseline000\n', stderr: '' };
      }
      throw new Error(`unexpected git call after isolation error: ${args.join(' ')}`);
    });

    const label = vi.fn(() => 'should not be called');
    await expect(
      createShadowSavepoint(repo, {
        sessionId: 'sess-label-isolation',
        label,
        meta: { kind: 'after-edit' },
        captureBudget: { maxFiles: 100, maxTotalBytes: 1024 * 1024, timeoutMs: 5_000 },
      }),
    ).rejects.toBe(isolationErr);
    expect(label).not.toHaveBeenCalled();
    expect(mocks.git.mock.calls.some(([args]) => args.includes('commit-tree'))).toBe(false);
    expect(mocks.git.mock.calls.some(([args]) => args.includes('update-ref'))).toBe(false);
  });
});
