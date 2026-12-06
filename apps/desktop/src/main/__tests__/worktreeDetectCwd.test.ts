/**
 * worktree-parallel-sessions: detectCwd 的 isInsideWorktree 检测单测。
 *
 * I-1 修复: 不再仅靠托管目录名启发式; 改用
 *   git rev-parse --git-dir   vs   git rev-parse --git-common-dir
 * 不一致即 linked worktree。两种 worktree 都能识别:
 *   1) Cindy 自己创建的 worktree (路径含 .cindy-worktrees；兼容历史目录)
 *   2) 外部工具 (CC Desktop / 手工 git worktree add) 创建的 worktree (路径不含)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  detectCwd,
  isPathEnvCwdIndependent,
  resetDetectCwdGitAvailabilityCacheForTests,
} from '../worktree/detectCwd';
import { recordGitProcessObserved } from '../worktree/gitAvailabilityState';
import { GitExecError, type GitExecOpts } from '../worktree/gitExec';
import { OperationBudget, currentOperationBudget } from '../utils/operationBudget';

// ── mock gitExec, 控制 detectCwd 看到的 git 输出 ──────────────────────────
const { gitExecMock, realpathMock, statMock } = vi.hoisted(() => ({
  gitExecMock: vi.fn(),
  realpathMock: vi.fn(),
  statMock: vi.fn(),
}));
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  // Share the fake across default and named imports used by the real probe pool.
  return {
    ...actual,
    realpath: realpathMock,
    stat: statMock,
    default: { ...actual, realpath: realpathMock, stat: statMock },
  };
});
vi.mock('../worktree/gitExec', async () => {
  const actual = await vi.importActual<typeof import('../worktree/gitExec')>('../worktree/gitExec');
  return {
    ...actual,
    gitExec: (args: readonly string[], cwd?: string, opts?: GitExecOpts) => gitExecMock(args, cwd, opts),
  };
});

beforeEach(() => {
  resetDetectCwdGitAvailabilityCacheForTests();
  gitExecMock.mockReset();
  // Synchronous Git fixtures consume no work budget; fake-timer cases replace this clock.
  vi.spyOn(performance, 'now').mockReturnValue(0);
  // Synthetic paths need no filesystem I/O, including fake-timer timeout tests.
  realpathMock.mockReset().mockImplementation(async (cwd: string) => cwd);
  statMock.mockReset().mockImplementation(async () => ({ isDirectory: () => true }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function timeoutError() {
  return new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: 'timed out', stdout: '', timedOut: true });
}

/**
 * 通用 mock builder: 按 args[0] 分派, 让测试用例只关心两个 rev-parse 输出。
 *
 * @param opts
 *   - toplevel: rev-parse --show-toplevel 的输出
 *   - gitDir / gitCommonDir: rev-parse --git-dir / --git-common-dir 的输出
 *   - branch: rev-parse --abbrev-ref HEAD 的输出
 */
function setupGitMock(opts: {
  toplevel: string;
  gitDir: string;
  gitCommonDir: string;
  branch?: string;
}): void {
  gitExecMock.mockImplementation(async (args: readonly string[]) => {
    const a = args.join(' ');
    if (a === '--version') return { stdout: 'git version 2.45.0\n', stderr: '' };
    if (a === 'rev-parse --show-toplevel') return { stdout: `${opts.toplevel}\n`, stderr: '' };
    if (a === 'rev-parse --abbrev-ref HEAD')
      return { stdout: `${opts.branch ?? 'main'}\n`, stderr: '' };
    if (a === 'rev-parse --git-dir') return { stdout: `${opts.gitDir}\n`, stderr: '' };
    if (a === 'rev-parse --git-common-dir') return { stdout: `${opts.gitCommonDir}\n`, stderr: '' };
    throw new Error(`unexpected gitExec call: ${a}`);
  });
}

describe('detectCwd → isInsideWorktree (I-1 fix)', () => {
  // PR #10251, unit tier: a read-only status probe must not inherit the result of
  // a same-directory probe that repairs global trust. Existing tests share one policy.
  it('keeps read-only ownership failures separate from pending repairing probes', async () => {
    let releaseRepair!: () => void;
    let enteredRepair!: () => void;
    const entered = new Promise<void>((resolve) => { enteredRepair = resolve; });
    gitExecMock.mockImplementation((args: readonly string[], _cwd: string, opts: GitExecOpts) => {
      if (args[0] === '--version') return Promise.resolve({ stdout: 'git version 2.45.0\n', stderr: '' });
      if (opts.repairSafeDirectory === false) {
        throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal: detected dubious ownership' });
      }
      enteredRepair();
      return new Promise((resolve) => {
        releaseRepair = () => resolve({ stdout: '/probe-repo\nmain\n.git\n.git\n', stderr: '' });
      });
    });
    const repairing = detectCwd('/probe-repo');
    await entered;
    const readOnly = detectCwd('/probe-repo', { repairSafeDirectory: false });
    releaseRepair();
    const [repaired, untrusted] = await Promise.all([repairing, readOnly]);
    expect(repaired.isGitRepo).toBe(true);
    expect(untrusted).toMatchObject({ isGitRepo: false, gitInstalled: true });
  });

  // #7259, unit tier: a cancellable snapshot probe must not share a pending UI
  // probe. The two callers own different lifetimes even for the same directory.
  it('isolates a cancelled snapshot probe from a pending UI probe of the same directory', async () => {
    realpathMock.mockResolvedValue(path.resolve('/probe-repo'));
    let releaseUi!: () => void;
    let enteredSnapshot!: () => void;
    const entered = new Promise<void>((resolve) => { enteredSnapshot = resolve; });
    const budget = new OperationBudget(1_000);
    const answer = { stdout: '/probe-repo\nmain\n.git\n.git\n', stderr: '' };
    gitExecMock.mockImplementation(() => {
      if (currentOperationBudget()) {
        enteredSnapshot();
        return new Promise((_resolve, reject) => budget.signal.addEventListener('abort', () => reject(budget.signal.reason), { once: true }));
      }
      return new Promise((resolve) => { releaseUi = () => resolve(answer); });
    });
    const ui = detectCwd('/probe-repo');
    const snapshot = budget.run(() => detectCwd('/probe-repo'));
    await entered;
    budget.cancel(new Error('snapshot stopped'));
    await expect(snapshot).rejects.toThrow('snapshot stopped');
    releaseUi();
    await expect(ui).resolves.toMatchObject({ isGitRepo: true });
    expect(gitExecMock).toHaveBeenCalledTimes(2);
  });
  // PR #6544: 5s realpath + 10s Git leaves no headroom in Mobile's 15s wait.
  // Existing coverage bounds each phase separately, not their sum (unit tier).
  it.each([
    { fallback: false, realpathMs: 4_999 },
    { fallback: true, realpathMs: 4_999 },
    { fallback: true, realpathMs: 4_000 },
  ])('shares the deadline across slow realpath and Git ($fallback, $realpathMs ms)', async ({ fallback, realpathMs }) => {
    vi.useFakeTimers();
    realpathMock.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(path.resolve('/repo')), realpathMs);
    }));
    gitExecMock.mockImplementation((args: readonly string[], _cwd: string, opts: GitExecOpts) => {
      const duration = fallback ? 2_000 : 6_000;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (duration > opts.timeoutMs!) reject(timeoutError());
          else resolve({ stdout: args.length > 3 && !fallback ? '/repo\nmain\n.git\n.git\n'
            : args.includes('--show-toplevel') && args.length === 2 ? '/repo' : '.git' });
        }, Math.min(duration, opts.timeoutMs!));
      });
    });
    let failure: unknown;
    const probe = detectCwd('/repo').catch((error) => { failure = error; });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failure).toMatchObject({ timedOut: true });
      await probe;
      expect(gitExecMock.mock.calls[0][2].timeoutMs).toBe(10_000 - realpathMs);
      for (const [, , opts] of gitExecMock.mock.calls) {
        expect(opts.deadlineAtMs).toBe(10_000);
      }
      if (realpathMs === 4_000) expect(gitExecMock).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await vi.runAllTimersAsync();
      await probe;
    }
  });

  // PR #6544: Git deadlines do not cover a stalled realpath. Four unresolved
  // lookups must reject as unknown state and release queued probes (unit tier).
  it('bounds physical-directory lookups and releases queued probes and same-path retries', async () => {
    vi.useFakeTimers();
    const finishLookups: Array<() => void> = [];
    vi.mocked(fs.realpath).mockImplementation((cwd) => new Promise<string>((resolve) => {
      finishLookups.push(() => resolve(String(cwd)));
    }));
    gitExecMock.mockResolvedValue({ stdout: '/repo\nmain\n.git\n.git\n' });
    const pending = Array.from({ length: 4 }, (_, i) => detectCwd(path.resolve('/tmp', `physical-hung-${i}`)));
    const errors: unknown[] = [];
    const failures = pending.map((probe) => probe.catch((error) => { errors.push(error); }));
    const queued = detectCwd('/tmp/physical-healthy');
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(gitExecMock).not.toHaveBeenCalled();
      expect(finishLookups).toHaveLength(2);
      vi.mocked(fs.realpath).mockResolvedValue(path.resolve('/tmp/physical-healthy'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(errors).toHaveLength(4);
      expect(errors.every((error) => (error as { code?: string }).code === 'WORKDIR_PROBE_TIMEOUT')).toBe(true);
      await Promise.all(failures);
      // Uncancellable I/O retains its bounded pool slots and same-path single flight.
      await expect(detectCwd('/tmp/physical-hung-0')).rejects.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      finishLookups.forEach((finish) => finish());
      await expect(queued).resolves.toMatchObject({ isGitRepo: true });
      await expect(detectCwd('/tmp/physical-hung-0')).resolves.toMatchObject({ isGitRepo: true });
      // Timeout never launches Git for the stalled paths or caches a negative result.
      expect(gitExecMock).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      // Settle even the intentionally unresponsive fake I/O after a red run.
      finishLookups.forEach((finish) => finish());
      await Promise.allSettled([...pending, queued]);
    }
  });

  // #13175, unit tier: realpath ENOENT/ENOTDIR used to launch Git in the invalid cwd
  // despite returning the correct status. Only the installation check can succeed.
  it.each([
    { code: 'ENOENT', gitInstalled: true },
    { code: 'ENOENT', gitInstalled: false },
    { code: 'ENOTDIR', gitInstalled: true },
    { code: 'ENOTDIR', gitInstalled: false },
  ])('preserves invalid-directory results on $code when gitInstalled=$gitInstalled', async ({ code, gitInstalled }) => {
    realpathMock.mockRejectedValueOnce(Object.assign(new Error(`invalid directory (${code})`), { code }));
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (gitInstalled && args[0] === '--version') return { stdout: 'git version 2.45.0\n', stderr: '' };
      throw new GitExecError({ args, exitCode: null, stderr: '', stdout: '',
        cause: Object.assign(new Error('not found'), { code: 'ENOENT' }) });
    });
    expect(await detectCwd('/missing')).toEqual({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled,
      supportsRecoveryKeyDiscard: true,
      supportsIdempotentCreate: true,
      supportsCheckout: true,
    });
    expect(gitExecMock.mock.calls.map(([args, cwd]) => [args, cwd])).toEqual([[['--version'], undefined]]);
  });

  it('uses the supplied directory when realpath fails with a permission error', async () => {
    const cwd = path.resolve('/repo');
    realpathMock.mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    gitExecMock.mockResolvedValue({ stdout: `${cwd}\nmain\n.git\n.git\n` });
    expect(await detectCwd(cwd)).toMatchObject({ isGitRepo: true, repoRoot: cwd });
    expect(gitExecMock.mock.calls[0][1]).toBe(cwd);
  });

  it('releases all four hung probes after Git timeout and allows queued work and same-path retries', async () => {
    vi.useFakeTimers();
    gitExecMock.mockImplementation((_args: readonly string[], _cwd: string, opts: GitExecOpts) => (
      new Promise((_resolve, reject) => setTimeout(() => reject(timeoutError()), opts.timeoutMs))
    ));
    const pending = Array.from({ length: 4 }, (_, i) => detectCwd(path.resolve('/tmp', `hung-${i}`)));
    const failures = pending.map((p) => expect(p).rejects.toMatchObject({ timedOut: true }));
    const queued = detectCwd('/tmp/healthy');
    await vi.advanceTimersByTimeAsync(0);
    expect(gitExecMock).toHaveBeenCalledTimes(4);
    expect(gitExecMock.mock.calls.every((call) => call[2]?.timeoutMs === 10_000)).toBe(true);
    gitExecMock.mockResolvedValue({ stdout: '/tmp/healthy\nmain\n.git\n.git\n' });
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(failures);
    await expect(queued).resolves.toMatchObject({ isGitRepo: true });
    await expect(detectCwd('/tmp/hung-0')).resolves.toMatchObject({ isGitRepo: true });
    // 超时不进入 fallback，也不缓存拒绝结果。
    expect(gitExecMock).toHaveBeenCalledTimes(6);
  });

  it.each(['--version', '--show-toplevel', '--abbrev-ref', '--git-dir', '--git-common-dir'])(
    'bounds fallback %s and does not report a timeout as a missing directory',
    async (command) => {
      gitExecMock.mockImplementation(async (args: readonly string[], _cwd: string, opts: GitExecOpts) => {
        expect(opts.timeoutMs).toBe(10_000);
        if (args.length > 3) return { stdout: 'ambiguous' };
        if (args.includes(command)) throw timeoutError();
        return { stdout: args.includes('--show-toplevel') ? '/repo' : '.git' };
      });
      await expect(detectCwd('/repo')).rejects.toMatchObject({ timedOut: true });
    },
  );

  it('waits for both fallback metadata processes to settle before returning a timeout', async () => {
    let finishOther!: () => void;
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.length > 3) return { stdout: 'ambiguous' };
      if (args.includes('--git-dir')) throw timeoutError();
      if (args.includes('--git-common-dir')) {
        await new Promise<void>((resolve) => { finishOther = resolve; });
      }
      return { stdout: args.includes('--show-toplevel') ? '/repo' : '.git' };
    });
    const pending = detectCwd('/repo');
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(finishOther).toBeTypeOf('function');
    expect(settled).toBe(false);
    finishOther();
    await expect(pending).rejects.toMatchObject({ timedOut: true });
  });

  it.each([
    ['linked', '/repo/.git/worktrees/feature', '/repo/.git', 'feature', true],
    ['main', '.git', '.git', 'main', false],
    ['detached', '/repo/.git/worktrees/feature', '/repo/.git', 'HEAD', true],
  ])(
    'reads a %s worktree snapshot with one Git process',
    async (_label, gitDir, commonDir, branch, linked) => {
      gitExecMock.mockResolvedValue({ stdout: `/repo\n${branch}\n${gitDir}\n${commonDir}\n` });
      expect(await detectCwd('/repo')).toEqual({
        isGitRepo: true,
        isInsideWorktree: linked,
        gitInstalled: true,
        supportsRecoveryKeyDiscard: true,
        supportsIdempotentCreate: true,
        supportsCheckout: true,
        repoRoot: path.resolve('/repo'),
        ...(branch !== 'HEAD' ? { currentBranch: branch } : {}),
      });
      expect(gitExecMock).toHaveBeenCalledOnce();
    },
  );

  it('retains separate queries when combined output has ambiguous newlines', async () => {
    setupGitMock({ toplevel: '/repo', gitDir: '.git', gitCommonDir: '.git' });
    gitExecMock.mockResolvedValueOnce({ stdout: '/repo\nwith-newline\nmain\n.git\n.git\n' });
    expect(await detectCwd('/repo')).toMatchObject({ isGitRepo: true, isInsideWorktree: false });
    expect(gitExecMock).toHaveBeenCalledTimes(6);
  });

  it('coalesces concurrent directory probes but reads fresh Git state after completion', async () => {
    const wtPath = path.resolve('/tmp/feature');
    const gitState = {
      toplevel: wtPath,
      gitDir: path.resolve('/tmp/repo/.git/worktrees/feature'),
      gitCommonDir: path.resolve('/tmp/repo/.git'),
      branch: 'before',
    };
    setupGitMock(gitState);
    const first = detectCwd(wtPath);
    const duplicate = detectCwd(path.join(wtPath, '.'));
    expect(duplicate).toBe(first);
    expect((await first).currentBranch).toBe('before');
    expect(gitExecMock).toHaveBeenCalledTimes(6);

    setupGitMock({ ...gitState, branch: 'after' });
    expect((await detectCwd(wtPath)).currentBranch).toBe('after');
    expect(gitExecMock).toHaveBeenCalledTimes(12);
  });

  it('returns isInsideWorktree=true for a Cindy-created worktree', async () => {
    const baseRepo = path.resolve('/tmp/repo');
    const wtPath = path.join(baseRepo, '.cindy-worktrees', 'jolly-turing');
    setupGitMock({
      toplevel: wtPath,
      // 在 linked worktree 里, --git-dir 指向主仓库 .git/worktrees/<name>
      gitDir: path.join(baseRepo, '.git', 'worktrees', 'jolly-turing'),
      gitCommonDir: path.join(baseRepo, '.git'),
    });

    const out = await detectCwd(wtPath);
    expect(out.isGitRepo).toBe(true);
    expect(out.isInsideWorktree).toBe(true);
  });

  it('falls back to current managed directory detection when git metadata lookup fails', async () => {
    const baseRepo = path.resolve('/tmp/repo');
    const wtPath = path.join(baseRepo, '.cindy-worktrees', 'jolly-turing');
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      const a = args.join(' ');
      if (a === '--version') return { stdout: 'git version 2.45.0\n', stderr: '' };
      if (a === 'rev-parse --show-toplevel') return { stdout: `${wtPath}\n`, stderr: '' };
      if (a === 'rev-parse --abbrev-ref HEAD') return { stdout: 'xdt/jolly-turing\n', stderr: '' };
      if (a === 'rev-parse --git-dir' || a === 'rev-parse --git-common-dir') {
        throw new Error('metadata unavailable');
      }
      throw new Error(`unexpected gitExec call: ${a}`);
    });

    const out = await detectCwd(wtPath);
    expect(out.isInsideWorktree).toBe(true);
  });

  it('returns isInsideWorktree=true for an externally-created worktree (path outside managed roots)', async () => {
    // 模拟 CC Desktop 等外部工具用 `git worktree add ../feature-x` 创建的 worktree:
    // 路径完全不含 Cindy 托管目录名,旧的目录名启发式漏检,新逻辑必须正确识别。
    const mainRepo = path.resolve('/tmp/repo');
    const wtPath = path.resolve('/tmp/feature-x');
    setupGitMock({
      toplevel: wtPath,
      gitDir: path.join(mainRepo, '.git', 'worktrees', 'feature-x'),
      gitCommonDir: path.join(mainRepo, '.git'),
    });

    const out = await detectCwd(wtPath);
    expect(out.isGitRepo).toBe(true);
    expect(out.isInsideWorktree).toBe(true);
  });

  it('returns isInsideWorktree=false for the main worktree (git-dir == git-common-dir)', async () => {
    const baseRepo = path.resolve('/tmp/repo');
    setupGitMock({
      toplevel: baseRepo,
      // 主 worktree 里 --git-dir 与 --git-common-dir 一致, 都指向同一个 .git
      gitDir: path.join(baseRepo, '.git'),
      gitCommonDir: path.join(baseRepo, '.git'),
    });

    const out = await detectCwd(baseRepo);
    expect(out.isGitRepo).toBe(true);
    expect(out.isInsideWorktree).toBe(false);
  });

  // Regression (unit tier): on hosts without git, detectCwd previously swallowed
  // rev-parse ENOENT and immediately spawned `git --version`, producing paired
  // spawn failures and thousands of WARN logs per day.
  it('does not spawn git --version after rev-parse ENOENT when cwd is a confirmed directory', async () => {
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
    gitExecMock.mockRejectedValue(
      new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
    );

    const out = await detectCwd('/existing-dir');
    expect(out).toEqual({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: false,
      supportsRecoveryKeyDiscard: true,
      supportsIdempotentCreate: true,
      supportsCheckout: true,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock.mock.calls[0][0][0]).toBe('rev-parse');
    expect(gitExecMock.mock.calls[0][2]?.spawnEnoentDiagnosticLevel).toBe('info');
    expect(statMock).toHaveBeenCalledTimes(1);
  });

  // Regression (unit tier): libuv emits ENOENT on both Windows and POSIX when
  // cwd vanishes in a race (or is a regular file on Windows). Confirming cwd via
  // stat prevents misclassifying those cases as gitInstalled=false.
  it.each([
    {
      label: 'race-deleted directory',
      setupStat: () => statMock.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' })),
    },
    {
      label: 'regular file path (Windows ENOENT cwd)',
      setupStat: () => statMock.mockResolvedValueOnce({ isDirectory: () => false }),
    },
    {
      label: 'unverifiable directory (stat EACCES)',
      setupStat: () => statMock.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' })),
    },
  ])(
    'falls back to cwd-independent git --version on $label and preserves gitInstalled=true',
    async ({ setupStat }) => {
      setupStat();
      const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
      gitExecMock.mockImplementation(async (args: readonly string[], dir?: string) => {
        if (args[0] === '--version') return { stdout: 'git version 2.45.0\n', stderr: '' };
        if (dir === path.resolve('/race-target')) {
          throw new GitExecError({ args, exitCode: null, stderr: '', stdout: '', cause: enoent });
        }
        return { stdout: '/healthy-repo\nmain\n.git\n.git\n', stderr: '' };
      });

      const out = await detectCwd('/race-target');
      expect(out).toEqual({
        isGitRepo: false,
        isInsideWorktree: false,
        gitInstalled: true,
        supportsRecoveryKeyDiscard: true,
        supportsIdempotentCreate: true,
        supportsCheckout: true,
      });
      expect(gitExecMock.mock.calls.some(([args, dir]) => args[0] === '--version' && dir === undefined)).toBe(true);
      // Must not have poisoned the missing-git negative cache.
      expect(await detectCwd('/healthy-repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    },
  );

  // Regression (unit tier): when stat times out confirming cwd after rev-parse
  // ENOENT, propagate unknown state rather than caching gitInstalled=false.
  it('propagates WORKDIR_PROBE_TIMEOUT when cwd confirmation hangs after rev-parse ENOENT', async () => {
    vi.useFakeTimers();
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
    gitExecMock.mockRejectedValueOnce(
      new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
    );
    let releaseStat!: () => void;
    statMock.mockImplementationOnce(
      () => new Promise((resolve) => { releaseStat = () => resolve({ isDirectory: () => true }); }),
    );

    let failure: unknown;
    const probe = detectCwd('/stalled-dir').catch((err) => { failure = err; });
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      await probe;
      expect(failure).toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      // Must not cache gitInstalled=false after a probe timeout.
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    } finally {
      releaseStat?.();
      await probe;
    }
  });

  // Regression (unit tier): missing-git negative cache suppresses repeated failed
  // spawns within TTL, backs off across consecutive misses (60s -> 120s -> 300s)
  // while quieting re-probe ENOENT diagnostics, and recovers promptly once git
  // is installed.
  it('caches gitInstalled=false with stepped backoff, quiets re-probes, and recovers after git installation', async () => {
    vi.useFakeTimers();
    const originalPath = process.env.PATH;
    const absPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32;C:\\Windows;'
      : '/usr/local/bin:/usr/bin:/bin';
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
    gitExecMock.mockRejectedValue(
      new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
    );

    try {
      process.env.PATH = absPath;

      // Miss #1 at t=0: single spawn at info level, caches for 60s.
      expect(await detectCwd('/dir-a')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);
      expect(gitExecMock.mock.calls[0][2]?.spawnEnoentDiagnosticLevel).toBe('info');

      // Within 60s TTL: another directory hits negative cache with zero spawns.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await detectCwd('/dir-b')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      // At t=60s (TTL expired): re-probes once silently, backs off to 120s.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await detectCwd('/dir-c')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(2);
      expect(gitExecMock.mock.calls[1][2]?.spawnEnoentDiagnosticLevel).toBe('silent');

      // 60s later (t=120s): still inside 120s backoff window -> zero spawns.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await detectCwd('/dir-d')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      // At t=180s (120s elapsed): re-probes silently, backs off to 300s cap.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await detectCwd('/dir-e')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(3);
      expect(gitExecMock.mock.calls[2][2]?.spawnEnoentDiagnosticLevel).toBe('silent');

      // User installs git; once the 300s backoff expires, detectCwd recovers and resets state.
      gitExecMock.mockResolvedValueOnce({ stdout: '/installed-repo\nmain\n.git\n.git\n', stderr: '' });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await detectCwd('/installed-repo')).toMatchObject({
        isGitRepo: true,
        gitInstalled: true,
        currentBranch: 'main',
      });
      expect(gitExecMock).toHaveBeenCalledTimes(4);

      // After recovery, a future missing-git transition logs at info again.
      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
      );
      expect(await detectCwd('/dir-after-uninstall')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock.mock.calls[4][2]?.spawnEnoentDiagnosticLevel).toBe('info');
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  // Regression (unit tier): changing PATH invalidates the missing-git cache
  // immediately, and a stale in-flight ENOENT probe cannot poison the cache after
  // a newer probe observes working git.
  it('invalidates missing-git cache on PATH change and blocks stale in-flight ENOENT writeback', async () => {
    const originalPath = process.env.PATH;
    const baseAbsPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32'
      : '/usr/local/bin:/usr/bin';
    const extraAbsDir = process.platform === 'win32'
      ? 'C:\\Program Files\\Git\\cmd'
      : '/custom/git/bin';
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
    try {
      process.env.PATH = baseAbsPath;
      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
      );
      expect(await detectCwd('/dir-before-path')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      // Same PATH -> cached.
      expect(await detectCwd('/dir-cached')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      // PATH changes (e.g. git directory added) -> cache invalidates immediately.
      process.env.PATH = `${baseAbsPath}${path.delimiter}${extraAbsDir}`;
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo-after-path\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo-after-path')).toMatchObject({ isGitRepo: true, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      // Another gitExec observing a live git process invalidates the cache immediately.
      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
      );
      expect(await detectCwd('/dir-before-epoch')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock).toHaveBeenCalledTimes(3);
      recordGitProcessObserved();
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo-after-epoch\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo-after-epoch')).toMatchObject({ isGitRepo: true, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(4);

      // Stale in-flight ENOENT must not write back after a concurrent probe succeeded.
      resetDetectCwdGitAvailabilityCacheForTests();
      let rejectSlow!: (err: Error) => void;
      let slowEntered!: () => void;
      const entered = new Promise<void>((resolve) => { slowEntered = resolve; });
      gitExecMock.mockImplementationOnce(() => {
        slowEntered();
        return new Promise((_resolve, reject) => { rejectSlow = reject; });
      });
      gitExecMock.mockResolvedValueOnce({ stdout: '/fast-repo\nmain\n.git\n.git\n', stderr: '' });

      const slow = detectCwd('/slow-dir');
      await entered;
      expect(await detectCwd('/fast-repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
      rejectSlow(new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }));
      expect(await slow).toMatchObject({ gitInstalled: false });

      // Next probe must still run fresh (not hit a poisoned negative cache).
      gitExecMock.mockResolvedValueOnce({ stdout: '/fresh-repo\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/fresh-repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  // PR #14209 review (unit tier): when PATH contains relative or cwd-dependent
  // entries, ENOENT in one directory does not prove git is unavailable in other
  // directories; disable process-wide negative caching while keeping single-spawn.
  it('disables cross-directory negative cache when PATH contains relative entries', async () => {
    const originalPath = process.env.PATH;
    const enoent = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' });
    try {
      process.env.PATH = process.platform === 'win32'
        ? '.\\bin;C:\\Windows\\System32'
        : './bin:/usr/bin';

      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
      );
      expect(await detectCwd('/dir-without-local-git')).toMatchObject({
        isGitRepo: false,
        gitInstalled: false,
      });
      // Still avoids duplicate `git --version` spawn for the confirmed directory.
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      // Must NOT poison another directory that resolves git via the relative PATH entry.
      gitExecMock.mockResolvedValueOnce({ stdout: '/dir-with-local-git\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/dir-with-local-git')).toMatchObject({
        isGitRepo: true,
        gitInstalled: true,
      });
      expect(gitExecMock).toHaveBeenCalledTimes(2);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it.each([
    { platform: 'linux' as const, value: '/usr/local/bin:/usr/bin:/bin', expected: true },
    { platform: 'darwin' as const, value: '/opt/homebrew/bin:/usr/bin', expected: true },
    { platform: 'linux' as const, value: '', expected: false },
    { platform: 'linux' as const, value: ':/usr/bin', expected: false },
    { platform: 'linux' as const, value: '/usr/bin:', expected: false },
    { platform: 'linux' as const, value: '/usr/bin::/bin', expected: false },
    { platform: 'linux' as const, value: '.:/usr/bin', expected: false },
    { platform: 'linux' as const, value: './bin:/usr/bin', expected: false },
    { platform: 'win32' as const, value: 'C:\\Windows\\System32;C:\\Windows;', expected: true },
    { platform: 'win32' as const, value: '"C:\\Program Files\\Git\\cmd";\\\\server\\share\\bin', expected: true },
    { platform: 'win32' as const, value: '', expected: false },
    { platform: 'win32' as const, value: ';;;', expected: false },
    { platform: 'win32' as const, value: '"";C:\\Windows\\System32', expected: false },
    { platform: 'win32' as const, value: '.;C:\\Windows\\System32', expected: false },
    { platform: 'win32' as const, value: '.\\bin;C:\\Windows\\System32', expected: false },
    { platform: 'win32' as const, value: '\\Windows\\System32', expected: false },
    { platform: 'win32' as const, value: 'C:Windows\\System32', expected: false },
  ])('classifies PATH cwd-independence ($platform, $value) => $expected', ({ platform, value, expected }) => {
    expect(isPathEnvCwdIndependent(value, platform)).toBe(expected);
  });

  // Regression (unit tier): Windows perf reports CN-FFWA-VSGT / CN-7DQH-VAEY —
  // when git IS installed, a non-git directory previously fell through from
  // combined rev-parse (exitCode 128) to `git --version` AND `rev-parse
  // --show-toplevel`, causing 3 synchronous Windows spawns per probe.
  it('returns non-git in a single spawn without redundant git --version or rev-parse', async () => {
    gitExecMock.mockRejectedValueOnce(
      new GitExecError({
        args: ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD', '--git-dir', '--git-common-dir'],
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
      }),
    );

    const out = await detectCwd('/non-git-dir');
    expect(out).toEqual({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: true,
      supportsIdempotentCreate: true,
      supportsCheckout: true,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock.mock.calls[0][2]?.extraEnv).toEqual({ LC_ALL: 'C' });
  });

  // Regression (unit tier): unborn HEAD should skip redundant `git --version`
  // and resolve in 2 spawns via the 3-flag rev-parse fallback.
  it('resolves unborn HEAD without spawning git --version', async () => {
    const cwd = path.resolve('/unborn-repo');
    gitExecMock
      .mockRejectedValueOnce(
        new GitExecError({
          args: ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD', '--git-dir', '--git-common-dir'],
          exitCode: 128,
          stdout: '',
          stderr: "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\n",
        }),
      )
      .mockResolvedValueOnce({ stdout: `${cwd}\n.git\n.git\n`, stderr: '' });

    const out = await detectCwd(cwd);
    expect(out).toEqual({
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: true,
      supportsIdempotentCreate: true,
      supportsCheckout: true,
      repoRoot: cwd,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(2);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === '--version')).toBe(false);
  });

  // Regression (unit tier): stat-validated short-TTL cache eliminates repeated
  // git spawns across rapid focus/switch/tool bursts on real disk paths while
  // invalidating immediately on HEAD change, nested git init, or TTL expiry.
  it('reuses stat-validated repo and non-git probes within TTL and invalidates immediately on fs changes', async () => {
    vi.useFakeTimers();
    const originalPath = process.env.PATH;
    const absPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd'
      : '/usr/local/bin:/usr/bin:/bin';
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-detect-cwd-cache-'));
    const repoDir = path.join(tmpRoot, 'repo');
    const subDir = path.join(repoDir, 'sub');
    const nonGitDir = path.join(tmpRoot, 'plain');
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.mkdir(subDir, { recursive: true });
    await fs.mkdir(nonGitDir, { recursive: true });

    try {
      process.env.PATH = absPath;

      // 1. Repo probe: first call spawns git, second call hits stat-validated cache (0 spawns).
      const repoGitDir = path.join(repoDir, '.git');
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nmain\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      const first = await detectCwd(subDir);
      expect(first).toMatchObject({ isGitRepo: true, currentBranch: 'main', repoRoot: repoDir });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      const cached = await detectCwd(subDir);
      expect(cached).toEqual(first);
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      // HEAD change (e.g. git checkout --detach) invalidates immediately (0ms staleness).
      await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nHEAD\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      const detached = await detectCwd(subDir);
      expect(detached.currentBranch).toBeUndefined();
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      // Nested `git init` inside subDir invalidates immediately.
      await fs.mkdir(path.join(subDir, '.git'));
      gitExecMock.mockResolvedValueOnce({ stdout: `${subDir}\nmain\n.git\n.git\n`, stderr: '' });
      const nested = await detectCwd(subDir);
      expect(nested.repoRoot).toBe(subDir);
      expect(gitExecMock).toHaveBeenCalledTimes(3);

      // Replacing a cached subdirectory with a regular file invalidates immediately
      // (even on Windows where lstat('file\\.git') returns ENOENT).
      const replaceableSub = path.join(repoDir, 'replaceable');
      await fs.mkdir(replaceableSub);
      await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nmain\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      expect(await detectCwd(replaceableSub)).toMatchObject({ isGitRepo: true, currentBranch: 'main' });
      const callsBeforeReplace = gitExecMock.mock.calls.length;
      await fs.rm(replaceableSub, { recursive: true, force: true });
      await fs.writeFile(replaceableSub, 'not-a-directory');
      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: 128, stdout: '', stderr: 'fatal: not a git repository\n' }),
      );
      expect(await detectCwd(replaceableSub)).toMatchObject({ isGitRepo: false });
      expect(gitExecMock.mock.calls.length).toBe(callsBeforeReplace + 1);

      // TOCTOU guard: if HEAD on disk disagrees with git's returned branch, do not cache.
      const toctouDir = path.join(repoDir, 'toctou');
      await fs.mkdir(toctouDir);
      await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat\n');
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nmain\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      expect(await detectCwd(toctouDir)).toMatchObject({ isGitRepo: true, currentBranch: 'main' });
      const callsAfterToctou = gitExecMock.mock.calls.length;
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nfeat\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      expect(await detectCwd(toctouDir)).toMatchObject({ isGitRepo: true, currentBranch: 'feat' });
      expect(gitExecMock.mock.calls.length).toBe(callsAfterToctou + 1);

      // 2. Non-git dir: first call spawns git once, second call hits cache (0 spawns).
      const callsBeforeNonGit = gitExecMock.mock.calls.length;
      gitExecMock.mockRejectedValueOnce(
        new GitExecError({
          args: ['rev-parse'],
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
        }),
      );
      expect(await detectCwd(nonGitDir)).toMatchObject({ isGitRepo: false, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 1);

      expect(await detectCwd(nonGitDir)).toMatchObject({ isGitRepo: false, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 1);

      // Creating `.git` inside nonGitDir (`git init`) invalidates immediately.
      await fs.mkdir(path.join(nonGitDir, '.git'));
      await fs.writeFile(path.join(nonGitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      gitExecMock.mockResolvedValueOnce({ stdout: `${nonGitDir}\nmain\n.git\n.git\n`, stderr: '' });
      expect(await detectCwd(nonGitDir)).toMatchObject({ isGitRepo: true, repoRoot: nonGitDir });
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 2);

      // Within stat-validated 60s TTL (e.g. composing a prompt for 30s): hits cache (0 spawns);
      // after TTL expires, probe refreshes.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await detectCwd(nonGitDir)).toMatchObject({ isGitRepo: true, repoRoot: nonGitDir });
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 2);
      await vi.advanceTimersByTimeAsync(30_001);
      gitExecMock.mockResolvedValueOnce({ stdout: `${nonGitDir}\nmain\n.git\n.git\n`, stderr: '' });
      await detectCwd(nonGitDir);
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 3);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
