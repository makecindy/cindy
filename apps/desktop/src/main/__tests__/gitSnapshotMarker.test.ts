/**
 * Fast unit coverage for createShadowMarker empty-tree construction and deadline
 * propagation through real production entrypoints without spawning real Git.
 */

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
  return {
    git: vi.fn<
      (
        args: readonly string[],
        cwd?: string,
        opts?: { deadlineAtMs?: number; input?: string | Buffer; extraEnv?: Record<string, string> },
      ) => Promise<{ stdout: string; stderr: string }>
    >(),
    warn: vi.fn(),
    MockGitExecError,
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
  isolatedGitExec: vi.fn(),
  snapshotGitIsolationArgs: vi.fn(),
  snapshotNoHooksArgs: async () => ['-c', 'core.hooksPath=/tmp/empty-hooks'],
  withScopedGitDriverIsolation: (_repo: string, fn: () => unknown) => fn(),
}));

import { createShadowMarker } from '../git-snapshot/gitSnapshotService';

const repo = path.resolve('fake-marker-repo');
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createShadowMarker', () => {
  it('writes empty tree via mktree without read-tree HEAD or temp index and forwards deadlineAtMs to every Git call', async () => {
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');
    const deadlineAtMs = performance.now() + 5_000;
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
    const deadlineAtMs = performance.now() + 5_000;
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
    await expect(
      createShadowMarker(repo, {
        sessionId: 'sess-expired',
        label: 'gap marker',
        meta: { kind: 'rewind-blocked' },
        deadlineAtMs: performance.now() - 1,
      }),
    ).rejects.toBeInstanceOf(SnapshotCaptureBudgetExceededError);
    expect(mocks.git).not.toHaveBeenCalled();
  });

  it('propagates mktree timeout instead of swallowing it as marker tree unresolved', async () => {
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
        deadlineAtMs: performance.now() + 5_000,
      }),
    ).rejects.toBe(timeoutErr);
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.git).toHaveBeenCalledTimes(2);
  });

  it('waits for both parallel metadata reads to settle before rejecting on timeout and skips commit-tree', async () => {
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
      deadlineAtMs: performance.now() + 5_000,
    }).catch((err) => err).finally(() => {
      finished = true;
    });

    let err: unknown;
    try {
      await Promise.all([headEntered, branchRejected]);
      // Allow rejection microtasks to drain; early-rejecting Promise.all would settle pending here.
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
      deadlineAtMs: performance.now() + 5_000,
    });

    expect(result).toBeNull();
    expect(mocks.warn).toHaveBeenCalledWith(
      '[createShadowMarker] marker tree unresolved, marker skipped',
      { sessionId: 'sess-git-err' },
    );
  });
});
