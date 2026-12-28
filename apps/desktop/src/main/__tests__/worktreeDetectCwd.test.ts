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

const { gitExecMock, realpathMock, statMock } = vi.hoisted(() => ({
  gitExecMock: vi.fn(),
  realpathMock: vi.fn(),
  statMock: vi.fn(),
}));
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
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
  vi.spyOn(performance, 'now').mockReturnValue(0);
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
    expect(untrusted).toMatchObject({ isGitRepo: false, gitInstalled: true, dubiousOwnership: true });
  });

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
      const settled = vi.fn();
      const retry = detectCwd('/tmp/physical-hung-0').finally(settled);
      const timedOut = expect(retry).rejects.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      finishLookups[1]();
      await expect(queued).resolves.toMatchObject({ isGitRepo: true });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).not.toHaveBeenCalled();
      expect(realpathMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await timedOut;
      finishLookups[0]();
      await expect(detectCwd('/tmp/physical-hung-0')).resolves.toMatchObject({ isGitRepo: true });
      expect(gitExecMock).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finishLookups.forEach((finish) => finish());
      await Promise.allSettled([...pending, queued]);
    }
  });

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
      gitDir: path.join(baseRepo, '.git'),
      gitCommonDir: path.join(baseRepo, '.git'),
    });

    const out = await detectCwd(baseRepo);
    expect(out.isGitRepo).toBe(true);
    expect(out.isInsideWorktree).toBe(false);
  });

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
      supportsCheckout: true,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock.mock.calls[0][0][0]).toBe('rev-parse');
    expect(gitExecMock.mock.calls[0][2]?.spawnEnoentDiagnosticLevel).toBe('info');
    expect(statMock).toHaveBeenCalledTimes(1);
  });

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
        supportsCheckout: true,
      });
      expect(gitExecMock.mock.calls.some(([args, dir]) => args[0] === '--version' && dir === undefined)).toBe(true);
      expect(await detectCwd('/healthy-repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    },
  );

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
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    } finally {
      releaseStat?.();
      await probe;
    }
  });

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

      expect(await detectCwd('/dir-a')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);
      expect(gitExecMock.mock.calls[0][2]?.spawnEnoentDiagnosticLevel).toBe('info');

      await vi.advanceTimersByTimeAsync(30_000);
      expect(await detectCwd('/dir-b')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(await detectCwd('/dir-c')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(2);
      expect(gitExecMock.mock.calls[1][2]?.spawnEnoentDiagnosticLevel).toBe('silent');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(await detectCwd('/dir-d')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(await detectCwd('/dir-e')).toMatchObject({ gitInstalled: false, isGitRepo: false });
      expect(gitExecMock).toHaveBeenCalledTimes(3);
      expect(gitExecMock.mock.calls[2][2]?.spawnEnoentDiagnosticLevel).toBe('silent');

      gitExecMock.mockResolvedValueOnce({ stdout: '/installed-repo\nmain\n.git\n.git\n', stderr: '' });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await detectCwd('/installed-repo')).toMatchObject({
        isGitRepo: true,
        gitInstalled: true,
        currentBranch: 'main',
      });
      expect(gitExecMock).toHaveBeenCalledTimes(4);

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

      expect(await detectCwd('/dir-cached')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      process.env.PATH = `${baseAbsPath}${path.delimiter}${extraAbsDir}`;
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo-after-path\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo-after-path')).toMatchObject({ isGitRepo: true, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      gitExecMock.mockRejectedValueOnce(
        new GitExecError({ args: ['rev-parse'], exitCode: null, stderr: '', stdout: '', cause: enoent }),
      );
      expect(await detectCwd('/dir-before-epoch')).toMatchObject({ gitInstalled: false });
      expect(gitExecMock).toHaveBeenCalledTimes(3);
      recordGitProcessObserved();
      gitExecMock.mockResolvedValueOnce({ stdout: '/repo-after-epoch\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/repo-after-epoch')).toMatchObject({ isGitRepo: true, gitInstalled: true });
      expect(gitExecMock).toHaveBeenCalledTimes(4);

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

      gitExecMock.mockResolvedValueOnce({ stdout: '/fresh-repo\nmain\n.git\n.git\n', stderr: '' });
      expect(await detectCwd('/fresh-repo')).toMatchObject({ isGitRepo: true, gitInstalled: true });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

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
      expect(gitExecMock).toHaveBeenCalledTimes(1);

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
      supportsCheckout: true,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock.mock.calls[0][2]?.extraEnv).toEqual({ LC_ALL: 'C' });
  });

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
      supportsCheckout: true,
      repoRoot: cwd,
    });
    expect(gitExecMock).toHaveBeenCalledTimes(2);
    expect(gitExecMock.mock.calls.some(([args]) => args[0] === '--version')).toBe(false);
  });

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

      const repoGitDir = path.join(repoDir, '.git');
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nmain\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      const first = await detectCwd(subDir);
      expect(first).toMatchObject({ isGitRepo: true, currentBranch: 'main', repoRoot: repoDir });
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      const cached = await detectCwd(subDir);
      expect(cached).toEqual(first);
      expect(gitExecMock).toHaveBeenCalledTimes(1);

      await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nHEAD\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      const detached = await detectCwd(subDir);
      expect(detached.currentBranch).toBeUndefined();
      expect(gitExecMock).toHaveBeenCalledTimes(2);

      await fs.mkdir(path.join(subDir, '.git'));
      gitExecMock.mockResolvedValueOnce({ stdout: `${subDir}\nmain\n.git\n.git\n`, stderr: '' });
      const nested = await detectCwd(subDir);
      expect(nested.repoRoot).toBe(subDir);
      expect(gitExecMock).toHaveBeenCalledTimes(3);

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

      const toctouDir = path.join(repoDir, 'toctou');
      await fs.mkdir(toctouDir);
      await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat\n');
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nmain\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      expect(await detectCwd(toctouDir)).toMatchObject({ isGitRepo: true, currentBranch: 'main' });
      const callsAfterToctou = gitExecMock.mock.calls.length;
      gitExecMock.mockResolvedValueOnce({ stdout: `${repoDir}\nfeat\n${repoGitDir}\n${repoGitDir}\n`, stderr: '' });
      expect(await detectCwd(toctouDir)).toMatchObject({ isGitRepo: true, currentBranch: 'feat' });
      expect(gitExecMock.mock.calls.length).toBe(callsAfterToctou + 1);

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

      await fs.mkdir(path.join(nonGitDir, '.git'));
      await fs.writeFile(path.join(nonGitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      gitExecMock.mockResolvedValueOnce({ stdout: `${nonGitDir}\nmain\n.git\n.git\n`, stderr: '' });
      expect(await detectCwd(nonGitDir)).toMatchObject({ isGitRepo: true, repoRoot: nonGitDir });
      expect(gitExecMock).toHaveBeenCalledTimes(callsBeforeNonGit + 2);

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
