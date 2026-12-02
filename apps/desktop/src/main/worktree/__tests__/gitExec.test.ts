/**
 * gitExec 超时收口单测 —— child_process 与 proc-util 全 mock(不 spawn 真进程)。
 * 覆盖:Windows 超时走 killProcessTree(taskkill /T /F)且树杀收尾后 Promise 稳定
 * 收口(即使 git 回调因后代进程占住 stdio 永不到来)、POSIX 整组 SIGTERM 后按
 * **进程组清空**判定收口(直接 git 进程 exit ≠ 组清空,幸存后代在场时不得提前
 * 收口)+ 宽限期整组 SIGKILL 兜底、正常完成清理定时器、超时后迟到回调不覆盖结果。
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { OperationBudget } from '../../utils/operationBudget';
import { enqueueGitRepoWrite } from '../../git-snapshot/gitRepoWriteQueue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void;

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  killProcessTree: vi.fn(),
  withCrossProcessLock: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('node:child_process', () => ({ execFile: mocks.execFile, spawn: mocks.spawn }));
vi.mock('../../scheduler-host/proc-util', () => ({ killProcessTree: mocks.killProcessTree }));
vi.mock('../../device-link/crossProcessLock', () => ({
  withCrossProcessLock: mocks.withCrossProcessLock,
}));
vi.mock('../../logger', () => ({
  createLogger: () => mocks.logger,
}));
vi.mock('../../workdir-probe-host/index.js', () => ({
  // detectCwd schedules using the test runner's path format, but this fixture
  // supplies the canonical cwd a macOS filesystem would return.
  realpathWorkingDirectory: async (cwd: string) => path.posix.join('/', path.basename(cwd)),
  statWorkingDirectory: async () => ({ isDirectory: () => true }),
}));

import { detectCwd, resetDetectCwdGitAvailabilityCacheForTests } from '../detectCwd';
import {
  getGitAvailableEpoch,
  gitExec,
  GitExecError,
  isGitProcessTreeAlive,
  normalizeSafeDirectorySpelling,
  safeDirectorySpellings,
} from '../gitExec';
import { GIT_LISTING_MAX_BUFFER } from '../gitOutputLimits';
import { runWithLowPriorityGit } from '../gitPriority';

const realPlatform = process.platform;

function setPlatform(p: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

type FakeChild = EventEmitter & {
  pid: number;
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: string | null;
  stdout: EventEmitter;
  stderr: EventEmitter;
};

interface FakeGit {
  child: FakeChild;
  gitOpts: { detached?: boolean } | undefined;
  gitCb: ExecCb | undefined;
  /** powershell 进程表应答:null = 查询失败(降级路径),数组 = Win32_Process 行。 */
  psTable: Array<{ ProcessId: number; ParentProcessId: number; CreationDate: string }> | null;
  /** ≥1 时:从第 N 次 powershell 调用起,应答延迟该毫秒数(模拟 WMI 卡顿)。 */
  psDelayFromCall: number;
  psDelayMs: number;
  psCalls: number;
  /** 每次 powershell 调用收到的 execFile timeout 值。 */
  psTimeouts: number[];
  /** true = 查询永不应答,只在自身 execFile timeout 到点报错(模拟 WMI 挂死)。 */
  psHangUntilTimeout: boolean;
}

/** git 调用返回假 child 并捕获回调与 spawn 选项;powershell 调用按 psTable 应答。 */
function installExecFileMock(): FakeGit {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const state: FakeGit = {
    child,
    gitOpts: undefined,
    gitCb: undefined,
    psTable: null,
    psDelayFromCall: 0,
    psDelayMs: 0,
    psCalls: 0,
    psTimeouts: [],
    psHangUntilTimeout: false,
  };
  mocks.execFile.mockImplementation(
    (file: string, _args: string[], opts: FakeGit['gitOpts'] & { timeout?: number }, cb?: ExecCb) => {
      if (file === 'powershell.exe') {
        state.psCalls += 1;
        state.psTimeouts.push(opts?.timeout ?? -1);
        if (state.psHangUntilTimeout) {
          // 模拟 WMI 挂死:只有 execFile 自身的 timeout 到点才以错误收口
          setTimeout(() => cb!(new Error('powershell query timed out'), '', ''), opts?.timeout ?? 3_000);
          return new EventEmitter();
        }
        const answer = () => {
          if (state.psTable === null) cb!(new Error('powershell unavailable'), '', '');
          else cb!(null, JSON.stringify(state.psTable), '');
        };
        if (state.psDelayFromCall > 0 && state.psCalls >= state.psDelayFromCall) {
          setTimeout(answer, state.psDelayMs);
        } else {
          answer();
        }
        return new EventEmitter();
      }
      if (file !== 'git') throw new Error(`unexpected execFile: ${file}`);
      state.gitOpts = opts;
      state.gitCb = cb;
      return state.child;
    },
  );
  return state;
}

/**
 * 模拟 POSIX 进程组:kill(-pid, 0) 探测按 group.alive 应答(空组抛 ESRCH),
 * 其余信号记录后吞掉。返回可变的 group 状态与信号记录。
 */
function installProcessKillMock() {
  const group = { alive: true, signals: [] as (string | number)[] };
  const spy = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number,
  ) => {
    if (pid === -4242) {
      if (signal === 0) {
        if (group.alive) return true;
        const err = new Error('kill ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      group.signals.push(signal ?? 'SIGTERM');
      return true;
    }
    return true;
  }) as typeof process.kill);
  return { group, spy };
}

/** 探针:promise 是否已 settle(拒绝被吞掉,只记录状态)。 */
function probe(p: Promise<unknown>) {
  const s = { settled: false };
  p.then(
    () => {
      s.settled = true;
    },
    () => {
      s.settled = true;
    },
  );
  return s;
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.execFile.mockReset();
  // Drive the same lifecycle fixtures through spawn's actual stream/close API.
  mocks.spawn.mockReset().mockImplementation((file, args, opts) => {
    const child = mocks.execFile(file, args, opts, (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      if (error && typeof error.code !== 'number') child.emit('error', error);
      else child.emit('close', error?.code ?? 0, null);
    });
    child.stdout ??= new EventEmitter();
    child.stderr ??= new EventEmitter();
    return child;
  });
  mocks.killProcessTree.mockReset();
  mocks.withCrossProcessLock.mockReset();
  mocks.logger.debug.mockReset();
  mocks.logger.info.mockReset();
  mocks.logger.warn.mockReset();
  mocks.logger.error.mockReset();
  // 默认按「持锁成功」直通, 让 dubious-ownership 的 read+add 序列可逐步驱动;
  // 需要验证锁被使用时单独断言 mock 调用即可。
  mocks.withCrossProcessLock.mockImplementation(
    (_lockPath: string, _opts: unknown, task: (status: unknown) => Promise<unknown>) =>
      task({ held: true }),
  );
});

afterEach(() => {
  setPlatform(realPlatform);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('macOS Git discovery', () => {
  // #8454: even --version can start the Apple installer. Intercept the
  // executable boundary while driving the real Git wrapper (unit tier).
  it.each([
    { selected: '/usr/bin/git', developerTools: false, blocked: true },
    { selected: '/usr/bin/git', developerTools: true, blocked: false },
    { selected: '/opt/homebrew/bin/git', developerTools: false, blocked: false },
  ])('handles $selected with developer tools available=$developerTools', async ({
    selected, developerTools, blocked,
  }) => {
    setPlatform('darwin');
    mocks.execFile.mockImplementation((file, _args, _options, callback: ExecCb) => {
      if (file === '/bin/sh') {
        callback(null, selected === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
        return new EventEmitter();
      }
      callback(developerTools ? null : Object.assign(new Error('no developer directory'), { code: 2 }),
        developerTools ? '/Developer\n' : '',
        developerTools ? '' : 'xcode-select: error: unable to get active developer directory');
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      void Promise.resolve().then(() => {
        child.stdout.emit('data', Buffer.from('git version fixture\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    const version = () => gitExec(['--version'], undefined, {
      avoidMacGitInstallPrompt: true,
      extraEnv: { PATH: '/fixture/bin', DEVELOPER_DIR: `/fixture/${selected}/${developerTools}` },
    });
    if (blocked) {
      const results = await Promise.allSettled([version(), version()]);
      expect(results.map((result) =>
        result.status === 'rejected' ? result.reason.cause?.code : result.status,
      )).toEqual(['ENOENT', 'ENOENT']);
      expect(mocks.spawn).not.toHaveBeenCalled();
    } else {
      await expect(version()).resolves.toMatchObject({ stdout: 'git version fixture\n' });
    }
    expect(mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/xcode-select'))
      .toHaveLength(selected === '/usr/bin/git' ? 1 : 0);
  });

  // #8454 P1: four hung executable lookups must leave the directory scheduler
  // at its existing deadline. Existing Git timeout tests start after lookup.
  // Unit tier: production detectCwd with a fake clock and a stalled subprocess.
  it('returns unknown for stalled PATH checks and advances the next directory', async () => {
    setPlatform('darwin');
    const stalledSignals: AbortSignal[] = [];
    mocks.execFile.mockImplementation((file, argv, options, callback: ExecCb) => {
      if (file !== '/bin/sh') throw new Error(`Unexpected probe: ${file}`);
      if (argv[3] === '/healthy/bin/git') {
        callback(null, '0 independent\n', '');
      } else {
        stalledSignals.push(options.signal);
      }
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      void Promise.resolve().then(() => {
        child.stdout.emit('data', Buffer.from('/healthy\nmain\n.git\n.git\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    vi.stubEnv('PATH', 'bin:/usr/bin');
    try {
      const slow = Array.from({ length: 4 }, (_, index) => detectCwd(`/slow-${index}`));
      const results = Promise.allSettled(slow);
      const healthy = detectCwd('/healthy');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(stalledSignals).toHaveLength(4);
      expect(mocks.spawn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await results).map((result) =>
        result.status === 'rejected' && result.reason.timedOut,
      )).toEqual([true, true, true, true]);
      expect(stalledSignals.map((signal) => signal.aborted)).toEqual([true, true, true, true]);
      await expect(healthy).resolves.toMatchObject({ isGitRepo: true, repoRoot: path.resolve('/healthy') });
      expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
        '/healthy/bin/git', expect.any(Array), expect.objectContaining({ cwd: '/healthy' }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // #8454: a missing Apple developer directory is temporary, unlike a missing
  // executable. Unit tier: exercise detectCwd through the real Git wrapper;
  // the 5-second tools cache must not become the longer missing-Git backoff.
  it('rechecks Apple Git shortly after developer tools become available', async () => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/recovery');
    let developerTools = false;
    mocks.execFile.mockImplementation((file, _args, _options, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, '0 apple\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(developerTools ? null : Object.assign(new Error('no developer directory'), { code: 2 }),
          developerTools ? '/Developer\n' : '',
          developerTools ? '' : 'xcode-select: error: unable to get active developer directory');
      } else throw new Error(`Unexpected probe: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      void Promise.resolve().then(() => {
        child.stdout.emit('data', Buffer.from('/recovery\nmain\n.git\n.git\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    try {
      await expect(detectCwd('/recovery')).resolves.toMatchObject({ gitInstalled: false });
      expect(mocks.spawn).not.toHaveBeenCalled();
      developerTools = true;
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(detectCwd('/recovery')).resolves.toMatchObject({ gitInstalled: true, isGitRepo: true });
      expect(mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/xcode-select')).toHaveLength(2);
    } finally {
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.unstubAllEnvs();
    }
  });

  // #8454 review: transient xcode-select failures must not become a missing-Git
  // result. Unit tier: drive the production directory probe, then immediately
  // retry to verify that an uncertain result is neither cached nor run as Git.
  it.each([
    {
      name: 'a timed-out tools check',
      error: Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }),
      stderr: '',
    },
    {
      name: 'a tools check that could not start',
      error: Object.assign(new Error('temporarily unavailable'), { code: 'EAGAIN' }),
      stderr: '',
    },
    {
      name: 'an unrecognized tools-check failure',
      error: Object.assign(new Error('failed'), { code: 2 }),
      stderr: 'unexpected failure',
    },
  ])('keeps $name unknown and retries without launching Apple Git', async ({ name, error, stderr }) => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', `/fixture/unknown/${name}`);
    let checks = 0;
    mocks.execFile.mockImplementation((file, _args, _options, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, '0 apple\n', '');
      else if (file === '/usr/bin/xcode-select') {
        checks += 1;
        callback(checks === 1 ? error : null, checks === 1 ? '' : '/Developer\n', checks === 1 ? stderr : '');
      } else throw new Error(`Unexpected probe: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      void Promise.resolve().then(() => {
        child.stdout.emit('data', Buffer.from('/unknown\nmain\n.git\n.git\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    try {
      await expect(detectCwd('/unknown')).rejects.toBeInstanceOf(Error);
      expect(mocks.spawn).not.toHaveBeenCalled();
      await expect(detectCwd('/unknown')).resolves.toMatchObject({ gitInstalled: true, isGitRepo: true });
      expect(checks).toBe(2);
    } finally {
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.unstubAllEnvs();
    }
  });

  // #8454: xcode-select can echo an invalid DEVELOPER_DIR with exit 0.
  // Unit tier: the production probe must not launch the Apple shim when the
  // returned developer directory does not contain an executable Git.
  it.each([
    { name: 'missing', error: Object.assign(new Error('not found'), { code: 1 }) },
    { name: 'timed out', error: Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }) },
  ])('keeps a $name selected developer Git unknown and retries safely', async ({ name, error }) => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', `/__cindy_nonexistent_developer_dir__/${name}`);
    let executableChecks = 0;
    mocks.execFile.mockImplementation((file, args: string[], _options, callback: ExecCb) => {
      if (file === '/bin/sh' && args[2] === 'selected-developer-git-probe') {
        executableChecks += 1;
        callback(executableChecks === 1 ? error : null, '', '');
      } else if (file === '/bin/sh') callback(null, '0 apple\n', '');
      else if (file === '/usr/bin/xcode-select') callback(null, '/__cindy_nonexistent_developer_dir__\n', '');
      else throw new Error(`Unexpected probe: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      void Promise.resolve().then(() => {
        child.stdout.emit('data', Buffer.from('/unknown\nmain\n.git\n.git\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    try {
      await expect(detectCwd('/unknown')).rejects.toBeInstanceOf(Error);
      expect(mocks.spawn).not.toHaveBeenCalled();
      await expect(detectCwd('/unknown')).resolves.toMatchObject({ gitInstalled: true, isGitRepo: true });
      expect(executableChecks).toBe(2);
    } finally {
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.unstubAllEnvs();
    }
  });

  it('preserves raw Git failures for explicit worktree commands', async () => {
    setPlatform('darwin');
    const fake = installExecFileMock();
    const pending = gitExec(['worktree', 'add', 'fixture'], '/repo');
    fake.gitCb!(Object.assign(new Error('git failed'), { code: 128 }), '', 'fatal: branch already checked out\n');
    await expect(pending).rejects.toMatchObject({
      exitCode: 128,
      stderr: 'fatal: branch already checked out\n',
    });
    expect(mocks.execFile).toHaveBeenCalledOnce();
  });
});

describe('gitExec timeoutMs', () => {
  // #7351 CI: execFile silently discarded detached. Exercise spawn's actual
  // boundary and byte streams; the old mock only checked the ignored option.
  it.each([0, 128])('uses a detached POSIX spawn and preserves UTF-8 output for exit %s', async (code) => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['status'], '/repo');
    expect(mocks.spawn).toHaveBeenCalledWith('git', ['status'], expect.objectContaining({ detached: true }));
    const bytes = Buffer.from('\u4e2d\u6587');
    state.child.stdout.emit('data', bytes.subarray(0, 2));
    state.child.stdout.emit('data', bytes.subarray(2));
    state.child.stderr.emit('data', Buffer.from('diagnostic'));
    state.child.emit('close', code, null);
    const output = { stdout: '\u4e2d\u6587', stderr: 'diagnostic' };
    if (code === 0) await expect(pending).resolves.toEqual(output);
    else await expect(pending).rejects.toMatchObject({ ...output, exitCode: code });
  });

  it.each(['stdout', 'stderr'] as const)('bounds POSIX %s and drains the process group on overflow', async (stream) => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();
    const pending = gitExec(['status'], '/repo');
    const observed = probe(pending);
    state.child[stream].emit('data', Buffer.alloc(16 * 1024 * 1024 + 1));
    await flushMicrotasks();
    expect(group.signals).toContain('SIGTERM');
    expect(observed.settled).toBe(false);
    group.alive = false;
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).rejects.toMatchObject({
      cleanupUnconfirmed: false, cause: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    });
  });

  // A ~1M-file repository prints 100+ MB from `ls-files --stage`; recycling such worktrees always
  // failed at the default ceiling. Minimal input: one byte over 16 MiB with the listing ceiling.
  it('accepts index-sized listing output up to the caller-provided ceiling', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['ls-files', '--stage', '-z'], '/repo', { maxBuffer: GIT_LISTING_MAX_BUFFER });
    state.child.stdout.emit('data', Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    state.child.emit('close', 0, null);
    const { stdout } = await pending;
    expect(stdout.length).toBe(16 * 1024 * 1024 + 1);
  });

  // #7259: unit tier. Explicit abort must kill the tree, not only drop its
  // promise; a blocked child is the minimal reproduction. No wall-clock waits.
  it.each(['win32', 'linux'] as const)('abort terminates the %s tree before settling', async (platform) => {
    setPlatform(platform);
    const state = installExecFileMock();
    state.psTable = [];
    const { group } = installProcessKillMock();
    let finish!: () => void;
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => { finish = done; });
    const controller = new AbortController();
    const pending = gitExec(['status'], undefined, { signal: controller.signal });
    const observed = probe(pending);
    controller.abort();
    await flushMicrotasks();
    expect(observed.settled).toBe(false);
    if (platform === 'win32') {
      expect(mocks.killProcessTree).toHaveBeenCalledOnce();
      state.gitCb!(null, 'late success', '');
      finish();
    } else {
      expect(group.signals).toContain('SIGTERM');
      group.alive = false;
      await vi.advanceTimersByTimeAsync(100);
    }
    await expect(pending).rejects.toMatchObject({ aborted: true, cleanupUnconfirmed: false });
  });

  it('does not spawn Git for an already-aborted request', async () => {
    installExecFileMock();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(gitExec(['add', '-A'], undefined, { signal: controller.signal })).rejects.toThrow('stopped');
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('cleans the automatic status process tree when its output overflows', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();
    const pending = gitExec(['status'], undefined, { signal: new AbortController().signal });
    const observed = probe(pending);
    state.gitCb!(Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), '', '');
    await flushMicrotasks();
    expect(group.signals).toContain('SIGTERM');
    expect(observed.settled).toBe(false);
    group.alive = false;
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).rejects.toMatchObject({
      cleanupUnconfirmed: false, cause: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    });
  });

  it('quarantines only the affected repository when automatic cleanup cannot be confirmed', async () => {
    setPlatform('win32');
    installExecFileMock();
    const budget = new OperationBudget(50);
    const pending = budget.run(() => enqueueGitRepoWrite('/uncertain-snapshot', () => gitExec(['status'], '/uncertain-snapshot')));
    probe(pending);
    await vi.advanceTimersByTimeAsync(3_050);
    await expect(pending).rejects.toThrow('deadline');
    const write = vi.fn(async () => {});
    await expect(enqueueGitRepoWrite('/uncertain-snapshot', write)).rejects.toThrow('cleanup unconfirmed');
    expect(write).not.toHaveBeenCalled();
    await enqueueGitRepoWrite('/independent-snapshot', write);
    expect(write).toHaveBeenCalledOnce();
  });
  // Regression: manual fetch used to die at 30s even while downloading. Existing
  // tests only cover absolute deadlines. Unit tier: real gitExec, fake child/time.
  it('keeps advancing Git progress alive beyond the idle budget, but repeated progress still times out', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [];
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => done?.());
    const result = gitExec(['fetch', '--progress'], undefined, { idleTimeoutMs: 60_000 });
    const rejected = expect(result).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(50_000);
    state.child.stderr.emit('data', Buffer.from('Receiving objects: 1% (1/100), 10.00 Ki'));
    state.child.stderr.emit('data', Buffer.from('B | 1.00 KiB/s\r'));
    await vi.advanceTimersByTimeAsync(50_000);
    state.child.stderr.emit('data', Buffer.from('Receiving objects: 1% (1/100), 20.00 KiB | 1.00 KiB/s\r'));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
    state.child.stderr.emit('data', Buffer.from('Receiving objects: 1% (1/100), 20.00 KiB | 2.00 KiB/s\r'));
    state.child.stderr.emit('data', Buffer.from('remote: keepalive\n'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.killProcessTree).toHaveBeenCalledTimes(1);
    state.gitCb!(new Error('terminated'), '', '');
    await rejected;
    expect(mocks.killProcessTree).toHaveBeenCalledTimes(1);
  });

  it('cleans up an idle watchdog on success and still honors an explicit absolute deadline', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [];
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => done?.());
    const success = gitExec(['fetch', '--progress'], undefined, { idleTimeoutMs: 60_000 });
    state.gitCb!(null, 'done', '');
    await expect(success).resolves.toMatchObject({ stdout: 'done' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
    const bounded = gitExec(['fetch', '--progress'], undefined, { idleTimeoutMs: 60_000, timeoutMs: 30_000 });
    const rejected = expect(bounded).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(20_000);
    state.child.stderr.emit('data', 'Resolving deltas: 10% (1/10)\r');
    await vi.advanceTimersByTimeAsync(10_000);
    state.gitCb!(new Error('terminated'), '', '');
    await rejected;
  });

  it('keeps a dead checkout root leased while a Windows descendant remains', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 4343, ParentProcessId: 4242, CreationDate: 'x' }];
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    await expect(isGitProcessTreeAlive(4242)).resolves.toBe(true);
  });

  it('keeps a lease when the Windows snapshot has already lost the checkout root', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [];
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    await expect(isGitProcessTreeAlive(4242)).resolves.toBe(true);
  });

  it('records the spawned checkout PID before completion', async () => {
    const state = installExecFileMock();
    const onSpawn = vi.fn();
    const result = gitExec(['checkout', 'HEAD', '--', '.'], undefined, { onSpawn });
    expect(onSpawn).toHaveBeenCalledExactlyOnceWith(state.child.pid);
    state.gitCb!(null, '', '');
    await expect(result).resolves.toEqual({ stdout: '', stderr: '' });
  });

  it('stdout ENOTCONN 先完成整树清理，再收口为 GitExecError', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [];
    let finishTreeCleanup!: () => void;
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => {
        finishTreeCleanup = onSettled ?? (() => undefined);
      },
    );
    const pending = gitExec(['status'], '/repo');
    const status = probe(pending);
    expect(mocks.execFile).toHaveBeenCalledWith(
      'git', ['status'], expect.objectContaining({ windowsHide: true }), expect.any(Function),
    );
    state.child.stdout.emit(
      'error',
      Object.assign(new Error('read ENOTCONN'), { code: 'ENOTCONN', syscall: 'read' }),
    );
    await flushMicrotasks();
    await flushMicrotasks();
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));

    // execFile 回调只证明继承的 stdio 已放手；树杀尚未确认前不得向调用方返回。
    state.gitCb!(new Error('killed'), '', '');
    await flushMicrotasks();
    expect(status.settled).toBe(false);
    finishTreeCleanup();

    await expect(pending).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'ENOTCONN', syscall: 'read' }),
    });
  });

  it('Windows 超时 → 快照确认 git 树幸存者(含 git.exe 已退但后代仍活)全部消失才收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    // git.exe(4242)已退出不在表里,但它的后代 credential helper(5001)仍存活
    state.psTable = [
      { ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' },
      { ProcessId: 9999, ParentProcessId: 1, CreationDate: '/Date(2)/' }, // 无关进程
    ];
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch', 'origin', 'main'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      name: 'GitExecError',
      exitCode: null,
      stderr: expect.stringContaining('timed out after 1000ms'),
      timedOut: true,
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));
    // 后代 5001 仍在进程表 → 不收口;stdio 放手也不当作证明
    state.gitCb!(new Error('killed'), '', '');
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    // 后代退出(从进程表消失)→ 下一轮轮询确认后收口
    state.psTable = [{ ProcessId: 9999, ParentProcessId: 1, CreationDate: '/Date(2)/' }];
    await vi.advanceTimersByTimeAsync(250);
    await expectation;
    // Windows 不开 detached(语义是脱离控制台,树杀走 taskkill /T)
    expect(state.gitOpts?.detached).toBe(false);
  });

  it('Windows 快照后新派生的后代按闭包并入追踪 → 初始成员消失但新后代仍活时不收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('timed out'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    // 5001 在两轮之间 fork 出 5002 后自己退出:初始快照键全部消失,但树未退净
    state.psTable = [{ ProcessId: 5002, ParentProcessId: 5001, CreationDate: '/Date(9)/' }];
    await vi.advanceTimersByTimeAsync(250);
    expect(s.settled).toBe(false);

    // 新后代也退出且 stdio 放手 → 血缘清空 + 句柄释放双信号,下一轮确认后收口
    state.gitCb!(new Error('killed'), '', '');
    state.psTable = [];
    await vi.advanceTimersByTimeAsync(250);
    await expectation;
  });

  it('Windows 进程表轮询串行化 → 上一轮查询未完成不叠加新的 PowerShell 查询', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    // 从第 2 次查询(首轮轮询)起模拟 WMI 卡顿 600ms(> 250ms 轮询间隔)
    state.psDelayFromCall = 2;
    state.psDelayMs = 600;
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    probe(p);
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(state.psCalls).toBe(2); // 杀前血缘快照 + 树杀收尾后的首轮查询(在途,延迟应答)

    // 首轮轮询 t≈+600 才完成,+850 启动第二轮(其应答 +1450);若是 setInterval
    // 会在 250/500/750/1000 不断叠加新查询
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.psCalls).toBe(3);
  });

  it('Windows 血缘集为空(树在表中不可见)≠ 树已清空 → 还要等 stdio 放手才判 terminated', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 9999, ParentProcessId: 1, CreationDate: '/Date(2)/' }];
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('process tree terminated'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    // trackedKeys 为空不等于树已退净:血缘不可见的孤儿可能仍持有继承句柄
    expect(s.settled).toBe(false);

    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows 中间父在快照前已亡 → 其孤儿后代血缘不可见,靠 stdio 信号封堵不误判', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    // 快照时 git.exe(4242)还在,但 credential helper(5002)的父 4700 已退出:
    // 5002 的 ppid 链断裂,血缘追踪不到它
    state.psTable = [
      { ProcessId: 4242, ParentProcessId: 100, CreationDate: '/Date(0)/' },
      { ProcessId: 5002, ParentProcessId: 4700, CreationDate: '/Date(3)/' },
    ];
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('process tree terminated'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    // 树杀后 git.exe 消失,血缘集清空——但 5002(孤儿)仍在且持有继承的 stdio:
    // 不得判 terminated
    state.psTable = [{ ProcessId: 5002, ParentProcessId: 4700, CreationDate: '/Date(3)/' }];
    await vi.advanceTimersByTimeAsync(250);
    expect(s.settled).toBe(false);

    // 孤儿退出并放开 stdio → 双信号满足,收口
    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows 进程表不可用 → 降级 stdio 放手信号收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = null; // PowerShell 查询失败
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toBeInstanceOf(GitExecError);
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows 幸存者始终不消失 → 总看门狗按 cleanup unconfirmed 收口(有界,不当清空证明)', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('cleanup unconfirmed'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(3_000);
    await expectation;
  });

  it('Windows 血缘快照挂死 → 独立短预算(1s)失效后树杀仍在总看门狗到期前启动', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psHangUntilTimeout = true; // WMI 挂死:快照只能靠自身 timeout 结束
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('cleanup unconfirmed'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    // 快照使用独立短预算,不与总看门狗(3s)同预算
    expect(state.psTimeouts[0]).toBe(1_000);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();

    // 快照 1s 到点失败 → 树杀立刻启动,距总看门狗(+3s)还有 2s 余量
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));

    // 进程表不可用 → 降级 stdio 等待;放手后按 cleanup unconfirmed 收口
    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows taskkill 自身卡住(killProcessTree 收尾永不回调)→ 入口看门狗有界收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    mocks.killProcessTree.mockImplementation(() => {
      /* 收尾回调永不触发:看门狗必须先于树杀武装,否则 Promise 永悬 */
    });

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('cleanup unconfirmed'),
    });
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(s.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    await expectation;
  });

  it('POSIX 超时 → 整组 SIGTERM;直接 git 已 exit 但后代仍存活 → 不提前收口,组清空才收口', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();

    const p = gitExec(['fetch', 'origin', 'main'], '/repo', { timeoutMs: 500 });
    const s = probe(p);
    const expectation = expect(p).rejects.toBeInstanceOf(GitExecError);

    // 直接 git 进程已退出(exit ≠ 组清空),组里的 git-remote-http 仍存活
    state.child.exitCode = 0;
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(state.gitOpts?.detached).toBe(true);
    expect(group.signals).toContain('SIGTERM');
    // 组未清空 → 不许收口,后续 rev-parse/createWorktree 不得与幸存后代并发
    expect(s.settled).toBe(false);
    vi.advanceTimersByTime(300); // 几个轮询周期后依旧存活 → 仍不收口
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    // 后代终于退出,组清空 → 下一个轮询周期收口
    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it('POSIX 宽限期到点整组 SIGKILL → 硬杀后组仍在(将死进程)不立即收口,组消失才收口', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock(); // group.alive 始终 true
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 500 });
    const s = probe(p);
    const expectation = expect(p).rejects.toBeInstanceOf(GitExecError);

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    // 宽限期到点 → 整组硬杀;SIGKILL 发送成功 ≠ 组已消失,仍不许收口
    vi.advanceTimersByTime(1_500);
    await flushMicrotasks();
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));
    expect(s.settled).toBe(false);

    // 将死进程被内核回收、组消失 → 轮询确认后收口
    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;
  });

  it('POSIX 硬杀后组始终不消失(不可杀进程)→ 入口看门狗按 cleanup unconfirmed 收口,不永悬', async () => {
    setPlatform('linux');
    installExecFileMock();
    installProcessKillMock(); // group.alive 始终 true
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 500 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('cleanup unconfirmed'),
    });

    vi.advanceTimersByTime(500 + 1_500);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    vi.advanceTimersByTime(1_500);
    await expectation;
  });

  it('POSIX 超时时进程组已清空(回调被继承的 stdio 拖住)→ 直接收口,不发终止信号', async () => {
    setPlatform('linux');
    installExecFileMock();
    const { group } = installProcessKillMock();
    group.alive = false;

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 500 });
    const expectation = expect(p).rejects.toBeInstanceOf(GitExecError);
    vi.advanceTimersByTime(500);
    await expectation;

    expect(group.signals).toEqual([]);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it('正常完成 → 清理定时器,超时到点不再触发终止', async () => {
    setPlatform('linux');
    const state = installExecFileMock();

    const p = gitExec(['status'], '/repo', { timeoutMs: 1000 });
    state.gitCb!(null, 'clean', '');
    await expect(p).resolves.toEqual({ stdout: 'clean', stderr: '' });

    vi.advanceTimersByTime(2000);
    expect(state.child.kill).not.toHaveBeenCalled();
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it('超时后 execFile 回调先到而组未清空 → 不提前 settle,组清空才 reject', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 500 });
    const s = probe(p);
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('timed out'),
    });

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    // leader 退出、stdio 关闭 → execFile 回调到了,但 credential helper 还活着:
    // 回调不得抢先 settle,否则调用方与幸存后代并发争锁
    state.gitCb!(new Error('killed'), '', '');
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;
  });

  it('超时收口后迟到的 git 回调不覆盖结果', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 300 });
    const expectation = expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('timed out'),
    });
    vi.advanceTimersByTime(300);
    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;

    // 后代进程终于释放 stdio,回调姗姗来迟——结果必须仍是超时错误,且不抛未处理异常
    expect(() => state.gitCb!(null, 'late-output', '')).not.toThrow();
  });

  it('未传 timeoutMs → 不设定时器,等回调正常 resolve', async () => {
    setPlatform('linux');
    const state = installExecFileMock();

    const p = gitExec(['status'], '/repo');
    state.gitCb!(null, 'ok', '');
    await expect(p).resolves.toEqual({ stdout: 'ok', stderr: '' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('gitExec dubious-ownership safe.directory', () => {
  /**
   * 只按调用顺序捕获每次 git execFile 的 args 与回调(不 spawn 真进程),
   * 供 dubious-ownership 的「幂等 add + 重试一次」路径逐步驱动。
   */
  function installSequenceMock() {
    const calls: string[][] = [];
    const cbs: ExecCb[] = [];
    mocks.execFile.mockImplementation(
      (file: string, args: string[], _opts: unknown, cb?: ExecCb) => {
        if (file !== 'git') throw new Error(`unexpected execFile: ${file}`);
        calls.push(args as string[]);
        cbs.push(cb as ExecCb);
        return new EventEmitter();
      },
    );
    return { calls, cbs };
  }

  async function flushDeep() {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  // PR #6544: caller deadlines must include ownership repair, not restart for
  // config/read/add/retry. Existing timeoutMs tests cover only individual steps.
  // Production entry gitExec, unit tier: virtual 4999ms realpath + slow repair.
  it.each(['read', 'add', 'retry'])('shares the absolute deadline through ownership %s', async (stage) => {
    setPlatform('linux');
    const { calls, cbs } = installSequenceMock();
    mocks.withCrossProcessLock.mockImplementation(async (_lp, _opts, task) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return task({ held: true });
    });
    await vi.advanceTimersByTimeAsync(4_999);
    let failure: unknown;
    const pending = gitExec(['rev-parse'], '/repo', { timeoutMs: 5_001, deadlineAtMs: 10_000 })
      .catch((error) => { failure = error; });
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      cbs[0](new Error('dubious'), '', "fatal: detected dubious ownership in repository at '/repo'");
      await vi.advanceTimersByTimeAsync(500);
      if (stage !== 'read') {
        await vi.advanceTimersByTimeAsync(100);
        cbs[1](Object.assign(new Error('absent'), { code: 1 }), '', '');
        await flushDeep();
      }
      if (stage === 'retry') {
        await vi.advanceTimersByTimeAsync(100);
        cbs[2](null, '', '');
        await flushDeep();
      }
      await vi.advanceTimersByTimeAsync(10_000 - performance.now());
      expect(failure).toMatchObject({ timedOut: true });
      await pending;
      expect(calls).toHaveLength(stage === 'read' ? 2 : stage === 'add' ? 3 : 4);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cbs.at(-1)?.(null, '/repo\n', '');
      await vi.runAllTimersAsync();
      await pending;
    }
  });

  it.each([false, true])('caps lock waiting and never starts config after expiry (held=%s)', async (held) => {
    const { calls, cbs } = installSequenceMock();
    mocks.withCrossProcessLock.mockImplementation(async (_lp, opts, task) => {
      await new Promise((resolve) => setTimeout(resolve, opts.waitMs));
      return task({ held, reason: held ? undefined : 'busy' });
    });
    let failure: unknown;
    const pending = gitExec(['rev-parse'], '/repo', { timeoutMs: 10_000, deadlineAtMs: 10_000 })
      .catch((error) => { failure = error; });
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      cbs[0](new Error('dubious'), '', "fatal: detected dubious ownership in repository at '/repo'");
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ timedOut: true });
      expect(mocks.withCrossProcessLock.mock.calls[0][1].waitMs).toBe(1);
      expect(calls).toEqual([['rev-parse']]);
      await pending;
    } finally {
      await vi.runAllTimersAsync();
      await pending;
    }
  });

  it('completes ownership repair and retry within the shared deadline', async () => {
    const { calls, cbs } = installSequenceMock();
    mocks.withCrossProcessLock.mockImplementation(async (_lp, _opts, task) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return task({ held: true });
    });
    await vi.advanceTimersByTimeAsync(4_999);
    const pending = gitExec(['rev-parse'], '/repo', { timeoutMs: 5_001, deadlineAtMs: 10_000 });
    await vi.advanceTimersByTimeAsync(4_000);
    cbs[0](new Error('dubious'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(100);
    cbs[1](Object.assign(new Error('absent'), { code: 1 }), '', '');
    await flushDeep();
    await vi.advanceTimersByTimeAsync(100);
    cbs[2](null, '', '');
    await flushDeep();
    await vi.advanceTimersByTimeAsync(100);
    cbs[3](null, '/repo\n', '');
    await expect(pending).resolves.toEqual({ stdout: '/repo\n', stderr: '' });
    expect(calls).toEqual([
      ['rev-parse'],
      ['config', '--global', '--get-all', 'safe.directory'],
      ['config', '--global', '--add', 'safe.directory', '/repo'],
      ['rev-parse'],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an expired deadline before starting a Git process', async () => {
    const { calls, cbs } = installSequenceMock();
    let failure: unknown;
    const pending = gitExec(['status'], '/repo', { deadlineAtMs: performance.now() })
      .catch((error) => { failure = error; });
    try {
      await flushDeep();
      expect(failure).toMatchObject({ timedOut: true });
      expect(calls).toHaveLength(0);
      await pending;
    } finally {
      cbs.at(-1)?.(null, '', '');
      await pending;
    }
  });

  it.each(['read', 'add', 'retry'])('bounds the safe.directory %s stage with the caller timeout', async (stage) => {
    setPlatform('linux');
    const { calls, cbs } = installSequenceMock();
    const pending = gitExec(['rev-parse'], '/repo', { timeoutMs: 100 });
    const rejected = expect(pending).rejects.toMatchObject({ timedOut: true });
    cbs[0](new Error('dubious'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await flushDeep();
    if (stage !== 'read') {
      cbs[1](Object.assign(new Error('absent'), { code: 1 }), '', '');
      await flushDeep();
    }
    if (stage === 'retry') {
      cbs[2](null, '', '');
      await flushDeep();
    }
    const expectedCalls = stage === 'read' ? 2 : stage === 'add' ? 3 : 4;
    expect(calls).toHaveLength(expectedCalls);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(calls).toHaveLength(expectedCalls);
  });

  it('首次 dubious ownership → 幂等加入 safe.directory 后重试一次', async () => {
    const { calls, cbs } = installSequenceMock();

    const p = gitExec(['status'], '/repo');
    expect(calls).toEqual([['status']]);
    cbs[0](new Error('boom'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await flushDeep();

    // read+add 必须包在跨进程锁里, 保证并发实例下仍是原子的
    expect(mocks.withCrossProcessLock).toHaveBeenCalledTimes(1);

    // 读取现有 safe.directory → 未配置(exit 1)按空处理
    expect(calls[1]).toEqual(['config', '--global', '--get-all', 'safe.directory']);
    cbs[1](Object.assign(new Error('exit 1'), { code: 1 }), '', '');
    await flushDeep();

    // 尚不存在 → 幂等 add 一次
    expect(calls[2]).toEqual(['config', '--global', '--add', 'safe.directory', '/repo']);
    cbs[2](null, '', '');
    await flushDeep();

    // 重试原命令
    expect(calls[3]).toEqual(['status']);
    cbs[3](null, 'ok', '');
    await expect(p).resolves.toEqual({ stdout: 'ok', stderr: '' });
  });

  it('路径已在 safe.directory 中 → 不重复 --add, 直接重试原命令', async () => {
    const { calls, cbs } = installSequenceMock();

    const p = gitExec(['status'], '/repo');
    cbs[0](new Error('boom'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await flushDeep();

    expect(calls[1]).toEqual(['config', '--global', '--get-all', 'safe.directory']);
    cbs[1](null, '/repo\n', '');
    await flushDeep();

    // 已存在 → 跳过 --add, 直接重试
    expect(calls[2]).toEqual(['status']);
    cbs[2](null, 'ok', '');
    await expect(p).resolves.toEqual({ stdout: 'ok', stderr: '' });
    expect(calls.some((a) => a.includes('--add'))).toBe(false);
  });

  it('--get-all 读取失败(非「键不存在」) → 不 --add, 原错误上抛', async () => {
    const { calls, cbs } = installSequenceMock();

    const p = gitExec(['status'], '/repo');
    cbs[0](new Error('boom'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await flushDeep();

    expect(calls[1]).toEqual(['config', '--global', '--get-all', 'safe.directory']);
    // 读取错误(exit 3 = 配置文件损坏/锁冲突)不得被当成「未配置」,后续 --add 不得发生
    const readErr = Object.assign(new Error('bad config'), { code: 3 });
    cbs[1](readErr, '', 'error: could not lock config file');
    await flushDeep();

    expect(calls.some((a) => a.includes('--add'))).toBe(false);
    // 原 dubious-ownership 错误上抛(不再重试)
    await expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
  });

  it('未持锁(held:false) → 不做无锁 read+add, 原错误上抛', async () => {
    const { calls, cbs } = installSequenceMock();
    mocks.withCrossProcessLock.mockImplementation((_lp, _opts, task) =>
      task({ held: false, reason: 'busy' }),
    );

    const p = gitExec(['status'], '/repo');
    cbs[0](new Error('boom'), '', "fatal: detected dubious ownership in repository at '/repo'");
    await flushDeep();

    // 锁未拿到 → 不得执行任何 config 读写, 原 dubious-ownership 错误上抛
    expect(calls).toEqual([['status']]);
    await expect(p).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
  });
});

describe('safe.directory path spelling', () => {
  it('normalizes Windows backslashes to forward slashes', () => {
    setPlatform('win32');
    expect(normalizeSafeDirectorySpelling('C:\\repo\\.xdt-worktrees\\s1')).toBe(
      'C:/repo/.xdt-worktrees/s1',
    );
    expect(normalizeSafeDirectorySpelling('C:/repo/.xdt-worktrees/s1')).toBe(
      'C:/repo/.xdt-worktrees/s1',
    );
  });

  it('returns the native spelling only on POSIX', () => {
    setPlatform('linux');
    expect(normalizeSafeDirectorySpelling('/repo/.xdt-worktrees/s1')).toBe(
      '/repo/.xdt-worktrees/s1',
    );
    expect(safeDirectorySpellings('/repo/.xdt-worktrees/s1')).toEqual([
      '/repo/.xdt-worktrees/s1',
    ]);
  });

  it('covers both spellings on Windows for exact --fixed-value cleanup', () => {
    setPlatform('win32');
    expect(safeDirectorySpellings('C:\\repo\\s1')).toEqual(['C:/repo/s1', 'C:\\repo\\s1']);
    expect(safeDirectorySpellings('C:/repo/s1')).toEqual(['C:/repo/s1']);
  });
});

describe('lowPriority OS process scheduling', () => {
  it.each(['darwin', 'win32'] as const)(
    'lowers spawned git priority on %s when lowPriority is enabled or inside runWithLowPriorityGit',
    async (platform) => {
      setPlatform(platform);
      const prioritySpy = vi.spyOn(os, 'setPriority').mockImplementation(() => {});
      try {
        // Default call does not touch process priority.
        const normal = installExecFileMock();
        const pNormal = gitExec(['status'], '/repo');
        normal.gitCb!(null, '', '');
        await pNormal;
        expect(prioritySpy).not.toHaveBeenCalled();

        // Explicit lowPriority: true sets PRIORITY_BELOW_NORMAL.
        const explicit = installExecFileMock();
        const pExplicit = gitExec(['status'], '/repo', { lowPriority: true });
        expect(prioritySpy).toHaveBeenCalledWith(4242, os.constants.priority.PRIORITY_BELOW_NORMAL);
        explicit.gitCb!(null, '', '');
        await pExplicit;

        // AsyncLocalStorage scope applies automatically; lowPriority: false opts out.
        prioritySpy.mockClear();
        await runWithLowPriorityGit(async () => {
          const scoped = installExecFileMock();
          const pScoped = gitExec(['worktree', 'prune'], '/repo');
          expect(prioritySpy).toHaveBeenCalledWith(4242, os.constants.priority.PRIORITY_BELOW_NORMAL);
          scoped.gitCb!(null, '', '');
          await pScoped;

          prioritySpy.mockClear();
          const optedOut = installExecFileMock();
          const pOptOut = gitExec(['status'], '/repo', { lowPriority: false });
          expect(prioritySpy).not.toHaveBeenCalled();
          optedOut.gitCb!(null, '', '');
          await pOptOut;
        });
      } finally {
        prioritySpy.mockRestore();
      }
    },
  );

  it('swallows os.setPriority failures (e.g. ESRCH when child exits immediately)', async () => {
    setPlatform('darwin');
    const esrch = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    const prioritySpy = vi.spyOn(os, 'setPriority').mockImplementation(() => {
      throw esrch;
    });
    try {
      const state = installExecFileMock();
      const p = gitExec(['status'], '/repo', { lowPriority: true });
      state.gitCb!(null, 'ok', '');
      await expect(p).resolves.toEqual({ stdout: 'ok', stderr: '' });
      expect(prioritySpy).toHaveBeenCalledOnce();
    } finally {
      prioritySpy.mockRestore();
    }
  });
});

// Unit tier: verify spawnEnoentDiagnosticLevel quiets expected missing-git ENOENT
// only when requested by read-only probes, never masking write-path ENOENT or
// non-ENOENT execution anomalies (EACCES, timeout), and verify gitAvailableEpoch.
describe('gitExec spawn ENOENT diagnostics and availability epoch', () => {
  it.each([
    { level: undefined, expectWarn: true, expectInfo: false },
    { level: 'info' as const, expectWarn: false, expectInfo: true },
    { level: 'silent' as const, expectWarn: false, expectInfo: false },
  ])(
    'routes spawn ENOENT diagnostics for spawnEnoentDiagnosticLevel=$level without advancing epoch',
    async ({ level, expectWarn, expectInfo }) => {
      setPlatform('win32');
      const state = installExecFileMock();
      const epochBefore = getGitAvailableEpoch();
      const pending = gitExec(
        ['rev-parse', '--show-toplevel'],
        '/repo',
        level ? { spawnEnoentDiagnosticLevel: level } : undefined,
      );
      const enoent = Object.assign(new Error('spawn git ENOENT'), {
        code: 'ENOENT',
        syscall: 'spawn git',
      });
      state.gitCb!(enoent, '', '');
      await expect(pending).rejects.toMatchObject({ exitCode: null, cause: { code: 'ENOENT' } });
      expect(getGitAvailableEpoch()).toBe(epochBefore);
      expect(mocks.logger.warn.mock.calls.length > 0).toBe(expectWarn);
      expect(mocks.logger.info.mock.calls.length > 0).toBe(expectInfo);
    },
  );

  it('keeps non-ENOENT spawn errors and timeouts at warn even when ENOENT is downgraded', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    const pendingEacces = gitExec(['rev-parse', '--show-toplevel'], '/repo', {
      spawnEnoentDiagnosticLevel: 'silent',
    });
    const eacces = Object.assign(new Error('spawn git EACCES'), {
      code: 'EACCES',
      syscall: 'spawn git',
    });
    state.gitCb!(eacces, '', '');
    await expect(pendingEacces).rejects.toMatchObject({ exitCode: null, cause: { code: 'EACCES' } });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'execFile call failed',
      expect.objectContaining({ source: 'worktree.git', code: 'EACCES', syscall: 'spawn' }),
    );
    expect(mocks.logger.info).not.toHaveBeenCalled();

    mocks.logger.warn.mockReset();
    const state2 = installExecFileMock();
    mocks.killProcessTree.mockImplementation((_pid: unknown, _child: unknown, cb?: () => void) => cb?.());
    const pendingTimeout = gitExec(['--version'], undefined, {
      timeoutMs: 100,
      spawnEnoentDiagnosticLevel: 'silent',
    });
    const settledTimeout = expect(pendingTimeout).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(100);
    state2.gitCb!(Object.assign(new Error('killed'), { code: null }), '', '');
    await vi.advanceTimersByTimeAsync(3_500);
    await settledTimeout;
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'execFile call failed',
      expect.objectContaining({ source: 'worktree.git' }),
    );
  });

  it('advances gitAvailableEpoch on any numeric exit code (0 and non-zero)', async () => {
    setPlatform('win32');
    const initial = getGitAvailableEpoch();

    const okState = installExecFileMock();
    const ok = gitExec(['--version']);
    okState.gitCb!(null, 'git version 2.45.0\n', '');
    await expect(ok).resolves.toEqual({ stdout: 'git version 2.45.0\n', stderr: '' });
    expect(getGitAvailableEpoch()).toBe(initial + 1);

    const errState = installExecFileMock();
    const nonZero = gitExec(['rev-parse', '--show-toplevel'], '/non-repo');
    errState.gitCb!(Object.assign(new Error('exit 128'), { code: 128 }), '', 'fatal: not a git repository');
    await expect(nonZero).rejects.toMatchObject({ exitCode: 128 });
    expect(getGitAvailableEpoch()).toBe(initial + 2);
  });
});
