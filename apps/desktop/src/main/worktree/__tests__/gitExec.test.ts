import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import { OperationBudget, SnapshotOperationDeadlineError } from '../../utils/operationBudget';
import { enqueueGitRepoWrite } from '../../git-snapshot/gitRepoWriteQueue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void;

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  killProcessTree: vi.fn(),
  withCrossProcessLock: vi.fn(),
  listWin32ProcessesNative: vi.fn(() => null as unknown),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('node:child_process', () => ({ execFile: mocks.execFile, spawn: mocks.spawn }));
vi.mock('../../scheduler-host/proc-util', () => ({ killProcessTree: mocks.killProcessTree }));
vi.mock('../../device-link/crossProcessLock', () => ({
  withCrossProcessLock: mocks.withCrossProcessLock,
}));
vi.mock('../../utils/win32NativeProbe', () => ({
  listWin32ProcessesNative: mocks.listWin32ProcessesNative,
}));
vi.mock('../../logger', () => ({
  createLogger: () => mocks.logger,
}));
vi.mock('../../workdir-probe-host/index.js', () => ({
  realpathWorkingDirectory: async (cwd: string) => path.posix.join('/', path.basename(cwd)),
  statWorkingDirectory: async () => ({ isDirectory: () => true }),
  runBoundedWorkdirOperation: async () => null,
}));

import { detectCwd, resetDetectCwdGitAvailabilityCacheForTests } from '../detectCwd';
import { classifyError } from '../errorClassifier';
import { resetMacGitProbeDiagnosticsForTests } from '../macGitProbe';
import { probeMultiboxVersion, setMultiboxProbeCacheEnabledForTests } from '../multibox';
import { createReadOnlyGitBudget, readOnlyGitExec } from '../readOnlyGit';
import {
  getGitAvailableEpoch,
  gitExec,
  GitExecError,
  isGitProcessTreeAlive,
  normalizeSafeDirectorySpelling,
  safeDirectorySpellings,
} from '../gitExec';
import { gitExecSettledWrite } from '../gitExecSettledWrite';
import { GIT_LISTING_MAX_BUFFER } from '../gitOutputLimits';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';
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
  psTable: Array<{ ProcessId: number; ParentProcessId: number; CreationDate: string }> | null;
  psDelayFromCall: number;
  psDelayMs: number;
  psCalls: number;
  psTimeouts: number[];
  psHangUntilTimeout: boolean;
}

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
  resetMacGitProbeDiagnosticsForTests();
  mocks.execFile.mockReset();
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
  mocks.withCrossProcessLock.mockImplementation(
    (_lockPath: string, _opts: unknown, task: (status: unknown) => Promise<unknown>) =>
      task({ held: true }),
  );
});

afterEach(() => {
  resetMacGitProbeDiagnosticsForTests();
  setPlatform(realPlatform);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('gitExec after Git exits', () => {
  function installPipeMock() {
    setPlatform('win32');
    const state = installExecFileMock();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(state.child, { stdout, stderr });
    return { state, stdout, stderr };
  }

  it('waits for delayed read output and close by default', async () => {
    const { state, stdout, stderr } = installPipeMock();
    const read = gitExec(['status', '--porcelain'], '/repo');
    const status = probe(read);
    stdout.write('first\n');
    state.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(350);
    expect(status.settled).toBe(false);
    stdout.write('last\n');
    stderr.write('diagnostic\n');
    state.gitCb!(null, 'first\nlast\n', 'diagnostic\n');
    await expect(read).resolves.toEqual({ stdout: 'first\nlast\n', stderr: 'diagnostic\n' });
  });

  it('waits for known buffered data before settling an opted-in write', async () => {
    const { state, stderr } = installPipeMock();
    const write = gitExec(['checkout', 'HEAD', '--', 'file'], '/repo', { settleAfterExit: true });
    const status = probe(write);
    stderr.pause();
    stderr.write('buffered\n');
    expect(stderr.readableLength).toBeGreaterThan(0);
    state.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(350);
    expect(status.settled).toBe(false);
    stderr.resume();
    await vi.advanceTimersByTimeAsync(200);
    expect(status.settled).toBe(true);
    await expect(write).resolves.toEqual({ stdout: '', stderr: 'buffered\n' });
  });

  it('reports incomplete output at the deadline even when the paused stream is empty', async () => {
    const { state, stdout } = installPipeMock();
    const write = gitExec(['checkout', 'HEAD', '--', 'file'], '/repo', { settleAfterExit: true });
    const failure = write.catch((error: unknown) => error);
    const status = probe(write);
    stdout.pause();
    expect(stdout.readableLength).toBe(0);
    state.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(status.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(110);
    expect(status.settled).toBe(true);
    expect(await failure).toMatchObject({ exitCode: 0, message: expect.stringContaining('output could not be fully read') });
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it.each([0, 3])('preserves Git exit %s when an output pipe fails after exit', async (exitCode) => {
    const { state, stdout, stderr } = installPipeMock();
    state.psTable = [];
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => done?.());
    const args = ['checkout', 'HEAD', '--', 'file'];
    const write = exitCode === 0
      ? gitExecSettledWrite(args, '/repo').then(() => null, (error: unknown) => error)
      : gitExec(args, '/repo', { settleAfterExit: true }).catch((error: unknown) => error);
    stderr.emit('data', Buffer.from('checkout diagnostic'));
    state.child.emit('exit', exitCode, null);
    stdout.emit('error', Object.assign(new Error('read failed'), { code: 'EIO' }));
    await vi.advanceTimersByTimeAsync(20);
    state.gitCb!(null, '', '');
    await vi.advanceTimersByTimeAsync(30);
    if (exitCode === 0) {
      expect(await write).toBeNull();
      expect(mocks.logger.warn).toHaveBeenCalledWith('Git exited with 0, but its output could not be fully read');
    } else {
      expect(await write).toMatchObject({
        exitCode, stderr: 'checkout diagnostic', cause: { code: 'ERR_GIT_OUTPUT_INCOMPLETE' },
      });
    }
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it('does not report success when cancellation happens in the final progress callback', async () => {
    const { state, stderr } = installPipeMock();
    state.psTable = [];
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => done?.());
    const controller = new AbortController();
    const write = gitExec(['checkout', 'HEAD', '--', 'file'], '/repo', {
      settleAfterExit: true, signal: controller.signal, onStderrLine: () => controller.abort(),
    }).catch((error: unknown) => error);
    stderr.write('checkout progress without newline');
    state.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(130);
    state.gitCb!(null, '', '');
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.signal.aborted).toBe(true);
    expect(await write).toMatchObject({ aborted: true });
  });

  it('lets the checkout caller continue after a successful exit with incomplete output', async () => {
    const { state, stdout } = installPipeMock();
    const write = gitExecSettledWrite(['checkout', 'HEAD', '--', 'file'], '/repo');
    const status = probe(write);
    stdout.pause();
    state.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(2_010);
    expect(status.settled).toBe(true);
    await expect(write).resolves.toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith('Git exited with 0, but its output could not be fully read');
  });
});

describe('macOS Git discovery', () => {
  it.each([true, false])('skips a missing shim interpreter and checks Apple Git before continuing (repair=%s)', async repairSafeDirectory => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/shim:/usr/bin:/healthy');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/no-tools-' + repairSafeDirectory);
    mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, argv[3] === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(Object.assign(new Error('no tools'), { code: 2 }), '', 'unable to get active developer directory');
      } else throw new Error('Unexpected helper');
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation((file) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => {
        if (file === '/shim/git') {
          child.emit('error', Object.assign(new Error('missing interpreter'), { code: 'ENOENT', syscall: 'spawn ' + file }));
          return;
        }
        child.stdout.emit('data', Buffer.from('/project\nmain\n.git\n.git\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    try {
      for (const dir of ['/project', '/next']) {
        const probe = () => detectCwd(dir, { repairSafeDirectory });
        await expect(dir === '/next' ? new WorktreeProbeQueue(() => false).enqueue(probe) : probe()).resolves.toMatchObject({
          gitInstalled: true, isGitRepo: true, currentBranch: 'main',
        });
      }
      expect(mocks.spawn.mock.calls.map(([file]) => file)).toEqual(['/shim/git', '/healthy/git', '/shim/git', '/healthy/git']);
      expect(mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/xcode-select')).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  it('repairs dubious ownership without launching Apple Git when developer tools are missing', async () => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin:/healthy');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/no-tools-ownership');
    mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, argv[3] === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(Object.assign(new Error('no tools'), { code: 2 }), '', 'unable to get active developer directory');
      } else throw new Error(`Unexpected helper: ${file}`);
      return new EventEmitter();
    });
    const safeDirectories: string[] = [];
    const configCalls: string[][] = [];
    mocks.spawn.mockImplementation((file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      const finish = (code: number, stdout: string, stderr = '') => queueMicrotask(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', code, null);
      });
      if (file !== '/healthy/git') {
        finish(1, '', 'xcode-select: note: no developer tools were found, requesting install');
      } else if (args[0] === 'config') {
        configCalls.push(args);
        if (args.includes('--add')) {
          safeDirectories.push(args.at(-1)!);
          finish(0, '');
        } else finish(safeDirectories.length ? 0 : 1, safeDirectories.join('\n'));
      } else if (safeDirectories.includes('/owned')) finish(0, '/owned\nmain\n.git\n.git\n');
      else finish(128, '', "fatal: detected dubious ownership in repository at '/owned'");
      return child;
    });
    try {
      await expect(detectCwd('/owned')).resolves.toMatchObject({
        gitInstalled: true, isGitRepo: true, currentBranch: 'main',
      });
      expect(new Set(mocks.spawn.mock.calls.map(([file]) => file))).toEqual(new Set(['/healthy/git']));
      expect(configCalls).toEqual([
        ['config', '--global', '--get-all', 'safe.directory'],
        ['config', '--global', '--add', 'safe.directory', '/owned'],
      ]);
    } finally {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  describe('ownership repair failures seen by detectCwd', () => {
    type RepairStage = 'read' | 'add' | 'retry';

    function installOwnershipRepair(uncertainAt?: { stage: RepairStage; code: string }) {
      setPlatform('darwin');
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.stubEnv('PATH', '/healthy');
      let trusted = false;
      let failNextSelection = false;
      mocks.execFile.mockImplementation((_file, _args, _opts, callback: ExecCb) => {
        if (failNextSelection) {
          failNextSelection = false;
          const fault = Object.assign(new Error('selector unavailable'), { code: uncertainAt?.code });
          if (uncertainAt?.code === 'EPERM') throw fault;
          callback(fault, '', '');
        } else callback(null, '0 independent\n', '');
        return new EventEmitter();
      });
      mocks.spawn.mockImplementation((_file: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        const finish = (code: number, stdout: string, stderr = '') => queueMicrotask(() => {
          if (stdout) child.stdout.emit('data', Buffer.from(stdout));
          if (stderr) child.stderr.emit('data', Buffer.from(stderr));
          child.emit('close', code, null);
        });
        let finished: RepairStage | undefined;
        if (args.includes('--get-all')) {
          finished = 'add';
          finish(1, '');
        } else if (args.includes('--add')) {
          finished = 'retry';
          if (uncertainAt) {
            trusted = true;
            finish(0, '');
          } else finish(255, '', 'error: could not lock config file');
        } else if (trusted) finish(0, '/owned\nmain\n.git\n.git\n');
        else {
          finished = 'read';
          finish(128, '', "fatal: detected dubious ownership in repository at '/owned'");
        }
        failNextSelection = uncertainAt !== undefined && uncertainAt.stage === finished;
        return child;
      });
    }

    afterEach(() => {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    });

    it.each([
      { stage: 'read', code: 'EAGAIN' },
      { stage: 'add', code: 'EPERM' },
      { stage: 'retry', code: 'EAGAIN' },
    ] as const)('stays unknown when the $stage selection fails with $code', async (uncertainAt) => {
      installOwnershipRepair(uncertainAt);
      await expect(detectCwd('/owned')).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
    });

    it('keeps the ownership result when the repair itself fails', async () => {
      installOwnershipRepair();
      await expect(detectCwd('/owned')).resolves.toMatchObject({ gitInstalled: true, isGitRepo: false });
      await expect(gitExec(['status'], '/owned', { avoidMacGitInstallPrompt: true })).rejects.toMatchObject({
        exitCode: 128, stderr: expect.stringContaining('dubious ownership'),
      });
    });
  });

  it('read-only Git probes avoid Apple Git when developer tools are missing', async () => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin:/healthy');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/readonly-no-tools');
    mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, argv[3] === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(Object.assign(new Error('no tools'), { code: 2 }), '', 'unable to get active developer directory');
      } else throw new Error(`Unexpected helper: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation((file) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('git version fixture\n'));
        child.emit('close', 0, null);
      });
      return child;
    });
    try {
      await expect(readOnlyGitExec(['--version'], '/repo', createReadOnlyGitBudget({ timeoutMs: 1_000 })))
        .resolves.toMatchObject({ stdout: 'git version fixture\n' });
      expect(mocks.spawn.mock.calls.map(([file]) => file)).toEqual(['/healthy/git']);
    } finally {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  it('multibox version probes avoid Apple Git when developer tools are missing', async () => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin:/healthy');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/multibox-no-tools');
    setMultiboxProbeCacheEnabledForTests(false);
    mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, argv[3] === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(Object.assign(new Error('no tools'), { code: 2 }), '', 'unable to get active developer directory');
      } else throw new Error(`Unexpected helper: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation((file) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => {
        if (file === '/healthy/git') {
          child.stdout.emit('data', Buffer.from('git-multibox 0.2.1\n'));
          child.emit('close', 0, null);
        } else {
          child.stderr.emit('data', Buffer.from('xcode-select: note: no developer tools were found, requesting install'));
          child.emit('close', 1, null);
        }
      });
      return child;
    });
    try {
      await expect(probeMultiboxVersion('/repo')).resolves.toEqual({ available: true, version: '0.2.1' });
      expect(mocks.spawn.mock.calls.map(([file]) => file)).toEqual(['/healthy/git']);
    } finally {
      setMultiboxProbeCacheEnabledForTests(null);
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  it('reports multibox unavailable without launching Apple Git when developer tools are missing', async () => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/multibox-apple-only');
    setMultiboxProbeCacheEnabledForTests(false);
    mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
      if (file === '/bin/sh') callback(null, argv[3] === '/usr/bin/git' ? '0 apple\n' : '0 independent\n', '');
      else if (file === '/usr/bin/xcode-select') {
        callback(Object.assign(new Error('no tools'), { code: 2 }), '', 'unable to get active developer directory');
      } else throw new Error(`Unexpected helper: ${file}`);
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      throw new Error('must not launch Apple Git');
    });
    try {
      await expect(probeMultiboxVersion('/repo')).resolves.toEqual({ available: false, version: null });
      expect(mocks.spawn).not.toHaveBeenCalled();
    } finally {
      setMultiboxProbeCacheEnabledForTests(null);
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  it('keeps a started Git exit even if its diagnostic mentions ENOENT', async () => {
    setPlatform('darwin');
    mocks.execFile.mockImplementation((_file, _args, _opts, callback: ExecCb) => {
      callback(null, '0 independent\n', '');
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('ENOENT in helper'));
        child.emit('close', 127, null);
      });
      return child;
    });
    await expect(gitExec(['--version'], undefined, {
      extraEnv: { PATH: '/shim:/healthy' }, avoidMacGitInstallPrompt: true,
    })).rejects.toMatchObject({ exitCode: 127, stderr: 'ENOENT in helper' });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(['EAGAIN', 'EPERM'])('leaves a %s selector failure unknown at both probe stages', async code => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/healthy');
    let selections = 0;
    mocks.execFile.mockImplementation((_file, _args, _opts, callback: ExecCb) => {
      selections++;
      if (selections === 2 || selections === 4) callback(null, '0 independent\n', '');
      else {
        const fault = Object.assign(new Error('selector unavailable'), { code });
        if (code === 'EPERM') throw fault;
        callback(fault, '', '');
      }
      return new EventEmitter();
    });
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => {
        if (selections === 2) child.emit('error', Object.assign(new Error('busy'), { code: 'EAGAIN' }));
        else {
          child.stdout.emit('data', Buffer.from('/healthy\nmain\n.git\n.git\n'));
          child.emit('close', 0, null);
        }
      });
      return child;
    });
    try {
      await expect(detectCwd('/healthy')).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(selections).toBe(1);
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'execFile call failed',
        expect.objectContaining({ source: 'worktree.git.mac-probe.select-git', code }),
      );
      const firstWarnText = JSON.stringify(mocks.logger.warn.mock.calls);
      expect(firstWarnText).not.toContain('/healthy');
      expect(firstWarnText).not.toContain('selector unavailable');
      await expect(detectCwd('/healthy')).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(selections).toBe(3);
      const selectorWarns = mocks.logger.warn.mock.calls.filter(
        ([, meta]) => (meta as { source?: string } | undefined)?.source === 'worktree.git.mac-probe.select-git',
      );
      expect(selectorWarns).toHaveLength(1);
      await expect(detectCwd('/healthy')).resolves.toMatchObject({ isGitRepo: true, gitInstalled: true });
      expect(selections).toBe(4);
    } finally {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    }
  });

  it('preserves caller cancellation when the selector fails on abort', async () => {
    setPlatform('darwin');
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    mocks.execFile.mockImplementation((_file, _args, options, callback: ExecCb) => {
      options.signal.addEventListener('abort', () => callback(new Error('interrupted'), '', ''));
      return new EventEmitter();
    });
    const pending = gitExec(['--version'], undefined, { avoidMacGitInstallPrompt: true, signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('logs sanitized diagnostics for developer tools, selected Git, and invalid selector output with throttling', async () => {
    setPlatform('darwin');
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', '/private/dev-tools-fail');
    const runProbe = () => gitExec(['--version'], undefined, { avoidMacGitInstallPrompt: true });
    try {
      mocks.execFile.mockImplementation((file, _argv, _opts, callback: ExecCb) => {
        if (file === '/bin/sh') callback(null, '0 apple\n', '');
        else {
          callback(
            Object.assign(new Error('xcode-select timed out in /private/dev-tools-fail'), {
              code: null,
              killed: true,
              signal: 'SIGTERM',
            }),
            '',
            'secret stderr detail',
          );
        }
        return new EventEmitter();
      });

      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      const devToolWarns = () => mocks.logger.warn.mock.calls.filter(
        ([, meta]) => (meta as { source?: string } | undefined)?.source === 'worktree.git.mac-probe.check-developer-tools',
      );
      expect(devToolWarns()).toHaveLength(1);
      expect(devToolWarns()[0]).toEqual([
        'execFile call failed',
        expect.objectContaining({
          source: 'worktree.git.mac-probe.check-developer-tools',
          killed: true,
          signal: 'SIGTERM',
        }),
      ]);
      const devToolLogText = JSON.stringify(mocks.logger.warn.mock.calls);
      expect(devToolLogText).not.toContain('/private/dev-tools-fail');
      expect(devToolLogText).not.toContain('xcode-select timed out');
      expect(devToolLogText).not.toContain('secret stderr detail');

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(devToolWarns()).toHaveLength(2);

      mocks.logger.warn.mockClear();
      mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
        if (file === '/bin/sh' && argv[2] === 'git-path-probe') callback(null, '0 apple\n', '');
        else if (file === '/usr/bin/xcode-select') callback(null, '/private/SelectedDevDir\n', '');
        else {
          callback(
            Object.assign(new Error('selected git probe failed in /private/SelectedDevDir'), { code: 'EACCES', syscall: 'spawn /bin/sh' }),
            '',
            'selected stderr detail',
          );
        }
        return new EventEmitter();
      });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'execFile call failed',
        expect.objectContaining({
          source: 'worktree.git.mac-probe.check-selected-git',
          code: 'EACCES',
          syscall: 'spawn',
        }),
      );
      const selectedLogText = JSON.stringify(mocks.logger.warn.mock.calls);
      expect(selectedLogText).not.toContain('/private/SelectedDevDir');
      expect(selectedLogText).not.toContain('selected git probe failed');
      expect(selectedLogText).not.toContain('selected stderr detail');

      mocks.logger.warn.mockClear();
      mocks.execFile.mockImplementation((file, argv, _opts, callback: ExecCb) => {
        if (file === '/bin/sh' && argv[2] === 'git-path-probe') callback(null, '0 apple\n', '');
        else if (file === '/usr/bin/xcode-select') callback(null, '/private/SelectedDevDir\n', '');
        else throw Object.assign(new Error('sync spawn failure'), { code: 'EPERM', syscall: 'spawn /bin/sh' });
        return new EventEmitter();
      });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'execFile call failed',
        expect.objectContaining({
          source: 'worktree.git.mac-probe.check-selected-git',
          code: 'EPERM',
          syscall: 'spawn',
        }),
      );

      mocks.logger.warn.mockClear();
      mocks.execFile.mockImplementation((file, _argv, _opts, callback: ExecCb) => {
        if (file === '/bin/sh') callback(null, '0 apple\n', '');
        else throw Object.assign(new Error('sync xcode-select failure'), { code: 'EAGAIN', syscall: 'spawn /usr/bin/xcode-select' });
        return new EventEmitter();
      });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'execFile call failed',
        expect.objectContaining({
          source: 'worktree.git.mac-probe.check-developer-tools',
          code: 'EAGAIN',
          syscall: 'spawn',
        }),
      );

      mocks.logger.warn.mockClear();
      mocks.execFile.mockImplementation((_file, _argv, _opts, callback: ExecCb) => {
        callback(null, 'garbled-output-secret\n', '');
        return new EventEmitter();
      });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      mocks.execFile.mockImplementation((_file, _argv, _opts, callback: ExecCb) => {
        callback(null, '99 independent\n', '');
        return new EventEmitter();
      });
      await expect(runProbe()).rejects.toMatchObject({ name: 'MacGitProbeUncertainError' });
      expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'execFile call failed',
        expect.objectContaining({
          source: 'worktree.git.mac-probe.select-git',
          code: 'INVALID_OUTPUT',
        }),
      );
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('garbled-output-secret');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not log diagnostics for confirmed missing developer tools', async () => {
    setPlatform('darwin');
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', '/fixture/confirmed-missing');
    try {
      mocks.execFile.mockImplementation((file, _argv, _opts, callback: ExecCb) => {
        if (file === '/bin/sh') callback(null, '0 apple\n', '');
        else {
          callback(
            Object.assign(new Error('no tools'), { code: 2 }),
            '',
            'xcode-select: error: unable to get active developer directory',
          );
        }
        return new EventEmitter();
      });
      await expect(gitExec(['--version'], undefined, { avoidMacGitInstallPrompt: true })).rejects.toMatchObject({
        developerToolsUnavailable: true,
      });
      expect(mocks.logger.warn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('logs one throttled diagnostic when the selector stalls until the deadline', async () => {
    setPlatform('darwin');
    mocks.execFile.mockImplementation((_file, _argv, options, callback: ExecCb) => {
      options.signal.addEventListener('abort', () =>
        callback(Object.assign(new Error('aborted in /private/repo'), { code: 'ABORT_ERR' }), 'secret stdout', 'secret stderr'));
      return new EventEmitter();
    });
    const stall = async () => {
      const pending = Promise.allSettled([1, 2].map(() => gitExec(['-C', '/private/repo', 'status'], '/private/repo', {
        avoidMacGitInstallPrompt: true, timeoutMs: 100, extraEnv: { PATH: '/private/bin' },
      })));
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toEqual([1, 2].map(() => ({ status: 'rejected', reason: expect.objectContaining({ timedOut: true }) })));
    };
    await stall();
    await stall();
    expect(mocks.logger.warn.mock.calls).toEqual([['execFile call failed', {
      callId: expect.any(Number), source: 'worktree.git.mac-probe.select-git', durationMs: expect.any(Number),
      code: 'DEADLINE_EXCEEDED', timedOut: true,
    }]]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await stall();
    expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('names the developer tools phase when the deadline expires there', async () => {
    setPlatform('darwin');
    mocks.execFile.mockImplementation((file, argv, _options, callback: ExecCb) => {
      if (argv[2] === 'git-path-probe') callback(null, '0 apple\n', '');
      else if (file === '/usr/bin/xcode-select') setTimeout(() => callback(null, '/private/tools\n', ''), 200);
      else callback(null, '', '');
      return new EventEmitter();
    });
    const pending = gitExec(['--version'], undefined, {
      avoidMacGitInstallPrompt: true, timeoutMs: 100, extraEnv: { PATH: '/usr/bin', DEVELOPER_DIR: '/private/slow-tools' },
    });
    const expectation = expect(pending).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(200);
    await expectation;
    expect(mocks.logger.warn.mock.calls).toEqual([['execFile call failed', {
      callId: expect.any(Number), source: 'worktree.git.mac-probe.check-developer-tools', durationMs: expect.any(Number),
      code: 'DEADLINE_EXCEEDED', timedOut: true,
    }]]);
  });

  it.each([
    ['its own deadline', undefined, 1],
    ['a stopped or closed task', (budget: OperationBudget) => budget.cancel(), 0],
    ['an aborted send', (_budget: OperationBudget, send: AbortController) => send.abort(new Error('stopped by user')), 0],
    ['a stop just after its deadline', (budget: OperationBudget) => setTimeout(() => budget.cancel(), 1), 1],
  ] as const)('logs a snapshot that ends in Git discovery only when time ran out: %s', async (_name, end, warnings) => {
    setPlatform('darwin');
    vi.stubEnv('PATH', '/usr/bin');
    resetDetectCwdGitAvailabilityCacheForTests();
    mocks.execFile.mockImplementation((_file, _argv, options, callback: ExecCb) => {
      options.signal.addEventListener('abort', () => setTimeout(() =>
        callback(Object.assign(new Error('aborted in /private/repo'), { code: 'ABORT_ERR' }), 'secret stdout', 'secret stderr'), 5));
      return new EventEmitter();
    });
    try {
      const budget = new OperationBudget(8_000);
      const send = new AbortController();
      const settled = Promise.allSettled([budget.run(() => detectCwd('/private/repo'), send.signal)]);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(mocks.execFile).toHaveBeenCalledTimes(1);
      expect(mocks.logger.warn).not.toHaveBeenCalled();
      end?.(budget, send);
      await vi.advanceTimersByTimeAsync(100);
      const [result] = await settled;
      expect(result).toEqual({ status: 'rejected', reason: budget.signal.reason });
      expect(budget.signal.reason instanceof SnapshotOperationDeadlineError).toBe(warnings === 1);
      expect(mocks.logger.warn.mock.calls).toEqual(warnings ? [['execFile call failed', {
        callId: expect.any(Number), source: 'worktree.git.mac-probe.select-git', durationMs: expect.any(Number),
        code: 'DEADLINE_EXCEEDED', timedOut: true,
      }]] : []);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['caller', 'deadline'] as const)('classifies by whichever cancellation comes first: %s', async (first) => {
    setPlatform('darwin');
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    mocks.execFile.mockImplementation((_file, _argv, options, callback: ExecCb) => {
      options.signal.addEventListener('abort', () => {
        controller.abort(reason);
        setTimeout(() => callback(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }), '', ''), 0);
      });
      return new EventEmitter();
    });
    if (first === 'caller') setTimeout(() => controller.abort(reason), 100);
    const pending = gitExec(['--version'], undefined, { avoidMacGitInstallPrompt: true, timeoutMs: 100, signal: controller.signal });
    const expectation = first === 'caller'
      ? expect(pending).rejects.toBe(reason) : expect(pending).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(101);
    await expectation;
    expect(mocks.logger.warn).toHaveBeenCalledTimes(first === 'caller' ? 0 : 1);
  });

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

  describe('developer tools checks on a busy Mac', () => {
    function installSlowDeveloperToolsCheck(toolsMs: number, selectedGitMs: number) {
      setPlatform('darwin');
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.stubEnv('PATH', '/fixture/bin');
      vi.stubEnv('DEVELOPER_DIR', `/fixture/busy-${toolsMs}-${selectedGitMs}`);
      mocks.execFile.mockImplementation((file, argv, options, callback: ExecCb) => {
        if (argv[2] === 'git-path-probe') {
          callback(null, '0 apple\n', '');
          return new EventEmitter();
        }
        const [delay, stdout] = file === '/usr/bin/xcode-select' ? [toolsMs, '/Developer\n'] : [selectedGitMs, ''];
        if (delay < options.timeout) setTimeout(() => callback(null, stdout, ''), delay);
        else {
          setTimeout(() => callback(Object.assign(new Error('timed out'), {
            code: null, killed: true, signal: 'SIGTERM',
          }), '', ''), options.timeout);
        }
        return new EventEmitter();
      });
      mocks.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('/project\nmain\n.git\n.git\n'));
          child.emit('close', 0, null);
        });
        return child;
      });
    }

    const developerToolsChecks = () =>
      mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/xcode-select').length;

    afterEach(() => {
      vi.unstubAllEnvs();
      resetDetectCwdGitAvailabilityCacheForTests();
    });

    it('waits for slow checks and shares one that is still running', async () => {
      installSlowDeveloperToolsCheck(3_000, 4_000);
      const first = detectCwd('/project');
      await vi.advanceTimersByTimeAsync(6_000);
      const second = detectCwd('/another');
      await vi.advanceTimersByTimeAsync(1_000);
      const repository = { gitInstalled: true, isGitRepo: true, currentBranch: 'main' };
      await expect(first).resolves.toMatchObject(repository);
      await expect(second).resolves.toMatchObject(repository);
      expect(developerToolsChecks()).toBe(1);
      expect(mocks.logger.warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_999);
      await detectCwd('/cached');
      expect(developerToolsChecks()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const refreshed = detectCwd('/refreshed');
      await vi.advanceTimersByTimeAsync(7_000);
      await expect(refreshed).resolves.toMatchObject(repository);
      expect(developerToolsChecks()).toBe(2);
    });

    it('reports a Git timeout without launching Apple Git when a check never finishes', async () => {
      installSlowDeveloperToolsCheck(0, Number.POSITIVE_INFINITY);
      const [result] = await Promise.all([
        Promise.allSettled([detectCwd('/project')]),
        vi.advanceTimersByTimeAsync(10_000),
      ]);
      const reason = (result[0] as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(GitExecError);
      expect(reason).toMatchObject({ timedOut: true });
      expect(classifyError({ stderr: reason.stderr, cause: reason, timedOut: reason.timedOut }))
        .toMatchObject({ message: 'Git 操作超时' });
      expect(mocks.spawn).not.toHaveBeenCalled();
    });
  });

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

  it.each([true, false])('rechecks Apple Git after tools become available (repairSafeDirectory=%s)', async repairSafeDirectory => {
    setPlatform('darwin');
    resetDetectCwdGitAvailabilityCacheForTests();
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('DEVELOPER_DIR', `/fixture/recovery-${repairSafeDirectory}`);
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
      await expect(detectCwd('/recovery', { repairSafeDirectory })).resolves.toMatchObject({ gitInstalled: false });
      expect(mocks.spawn).not.toHaveBeenCalled();
      developerTools = true;
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(detectCwd('/recovery', { repairSafeDirectory })).resolves.toMatchObject({ gitInstalled: true, isGitRepo: true });
      expect(mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/xcode-select')).toHaveLength(2);
    } finally {
      resetDetectCwdGitAvailabilityCacheForTests();
      vi.unstubAllEnvs();
    }
  });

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

  it('accepts index-sized listing output up to the caller-provided ceiling', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['ls-files', '--stage', '-z'], '/repo', { maxBuffer: GIT_LISTING_MAX_BUFFER });
    state.child.stdout.emit('data', Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    state.child.emit('close', 0, null);
    const { stdout } = await pending;
    expect(stdout.length).toBe(16 * 1024 * 1024 + 1);
  });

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

  it('keeps checkout progress alive beyond the idle budget and terminates a silent checkout', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [];
    mocks.killProcessTree.mockImplementation((_pid, _child, done) => done?.());
    const result = gitExec(
      ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'],
      '/repo',
      { idleTimeoutMs: 60_000 },
    );
    const rejected = expect(result).rejects.toMatchObject({ timedOut: true });
    for (const percent of [10, 35, 60, 85]) {
      await vi.advanceTimersByTimeAsync(50_000);
      state.child.stderr.emit('data', Buffer.from(`Updating files: ${percent}% (${percent * 10}/1000)\r`));
    }
    await vi.advanceTimersByTimeAsync(50_000);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.killProcessTree).toHaveBeenCalledTimes(1);
    state.gitCb!(new Error('terminated'), '', '');
    await rejected;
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
    state.psTable = [
      { ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' },
      { ProcessId: 9999, ParentProcessId: 1, CreationDate: '/Date(2)/' },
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
    state.gitCb!(new Error('killed'), '', '');
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    state.psTable = [{ ProcessId: 9999, ParentProcessId: 1, CreationDate: '/Date(2)/' }];
    await vi.advanceTimersByTimeAsync(250);
    await expectation;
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

    state.psTable = [{ ProcessId: 5002, ParentProcessId: 5001, CreationDate: '/Date(9)/' }];
    await vi.advanceTimersByTimeAsync(250);
    expect(s.settled).toBe(false);

    state.gitCb!(new Error('killed'), '', '');
    state.psTable = [];
    await vi.advanceTimersByTimeAsync(250);
    await expectation;
  });

  it('Windows 进程表轮询串行化 → 上一轮查询未完成不叠加新的 PowerShell 查询', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    state.psDelayFromCall = 2;
    state.psDelayMs = 600;
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 1000 });
    probe(p);
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(state.psCalls).toBe(2);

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
    expect(s.settled).toBe(false);

    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows 中间父在快照前已亡 → 其孤儿后代血缘不可见,靠 stdio 信号封堵不误判', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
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
    state.psTable = [{ ProcessId: 5002, ParentProcessId: 4700, CreationDate: '/Date(3)/' }];
    await vi.advanceTimersByTimeAsync(250);
    expect(s.settled).toBe(false);

    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows 进程表不可用 → 降级 stdio 放手信号收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = null;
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
    state.psHangUntilTimeout = true;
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
    expect(state.psTimeouts[0]).toBe(1_000);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));

    state.gitCb!(new Error('killed'), '', '');
    await expectation;
  });

  it('Windows taskkill 自身卡住(killProcessTree 收尾永不回调)→ 入口看门狗有界收口', async () => {
    setPlatform('win32');
    const state = installExecFileMock();
    state.psTable = [{ ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' }];
    mocks.killProcessTree.mockImplementation(() => {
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

    state.child.exitCode = 0;
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(state.gitOpts?.detached).toBe(true);
    expect(group.signals).toContain('SIGTERM');
    expect(s.settled).toBe(false);
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
  });

  it('POSIX 宽限期到点整组 SIGKILL → 硬杀后组仍在(将死进程)不立即收口,组消失才收口', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();
    mocks.killProcessTree.mockImplementation(
      (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
    );

    const p = gitExec(['fetch'], '/repo', { timeoutMs: 500 });
    const s = probe(p);
    const expectation = expect(p).rejects.toBeInstanceOf(GitExecError);

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(s.settled).toBe(false);

    vi.advanceTimersByTime(1_500);
    await flushMicrotasks();
    expect(mocks.killProcessTree).toHaveBeenCalledWith(4242, state.child, expect.any(Function));
    expect(s.settled).toBe(false);

    group.alive = false;
    vi.advanceTimersByTime(100);
    await expectation;
  });

  it('POSIX 硬杀后组始终不消失(不可杀进程)→ 入口看门狗按 cleanup unconfirmed 收口,不永悬', async () => {
    setPlatform('linux');
    installExecFileMock();
    installProcessKillMock();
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

    expect(mocks.withCrossProcessLock).toHaveBeenCalledTimes(1);

    expect(calls[1]).toEqual(['config', '--global', '--get-all', 'safe.directory']);
    cbs[1](Object.assign(new Error('exit 1'), { code: 1 }), '', '');
    await flushDeep();

    expect(calls[2]).toEqual(['config', '--global', '--add', 'safe.directory', '/repo']);
    cbs[2](null, '', '');
    await flushDeep();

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
    const readErr = Object.assign(new Error('bad config'), { code: 3 });
    cbs[1](readErr, '', 'error: could not lock config file');
    await flushDeep();

    expect(calls.some((a) => a.includes('--add'))).toBe(false);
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
        const normal = installExecFileMock();
        const pNormal = gitExec(['status'], '/repo');
        normal.gitCb!(null, '', '');
        await pNormal;
        expect(prioritySpy).not.toHaveBeenCalled();

        const explicit = installExecFileMock();
        const pExplicit = gitExec(['status'], '/repo', { lowPriority: true });
        expect(prioritySpy).toHaveBeenCalledWith(4242, os.constants.priority.PRIORITY_BELOW_NORMAL);
        explicit.gitCb!(null, '', '');
        await pExplicit;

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

  it('only logs allowlisted Git subcommands after configuration flags', async () => {
    setPlatform('win32');
    for (const [name, expected] of [['status', 'status'], ['private-argument', 'other']]) {
      const state = installExecFileMock();
      const read = gitExec(['-c', 'key=private-value', name, 'private-path'], '/repo', {
        disableAutoMaintenance: true, lowPriority: true,
      });
      state.gitCb!(Object.assign(new Error('failed'), { code: 'EACCES' }), '', '');
      await expect(read).rejects.toMatchObject({ exitCode: null });
      expect(mocks.logger.warn).toHaveBeenLastCalledWith(
        'execFile call failed', expect.objectContaining({ gitCommand: expected, lowPriority: true }),
      );
    }
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('private-');
  });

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
      expect.objectContaining({ source: 'worktree.git', gitCommand: 'rev-parse', code: 'EACCES', syscall: 'spawn' }),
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
      expect.objectContaining({ source: 'worktree.git', gitCommand: '--version', timedOut: true }),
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

  it('streams CR/LF-delimited stderr lines via onStderrLine and flushes trailing tail on close', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const lines: string[] = [];
    const pending = gitExec(['multibox', 'add', '/wt', 'main'], '/repo', {
      onStderrLine: (line) => {
        lines.push(line);
        if (line.includes('throw-test')) throw new Error('listener boom');
      },
    });
    state.child.stderr.emit('data', Buffer.from('multibox: cloning 10 files ...\rmultibox: 50.0%'));
    state.child.stderr.emit('data', Buffer.from('  5/10 files\nthrow-test\nmultibox: checking out ...'));
    state.child.stdout.emit('data', Buffer.from('{"ok":true}\n'));
    state.child.emit('close', 0, null);
    await expect(pending).resolves.toMatchObject({ stdout: '{"ok":true}\n' });
    expect(lines).toEqual([
      'multibox: cloning 10 files ...',
      'multibox: 50.0%  5/10 files',
      'throw-test',
      'multibox: checking out ...',
    ]);
  });

  it('enables long paths for the requested Windows checkout only', async () => {
    setPlatform('win32');
    const args = ['checkout', '--no-recurse-submodules', 'HEAD', '--', '.'];
    const state = installExecFileMock();
    const pending = gitExec(args, '/repo', { disableAutoMaintenance: true, enableLongPaths: true });
    state.gitCb!(null, '', '');
    await pending;
    expect(mocks.execFile).toHaveBeenCalledWith(
      'git',
      ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.longpaths=true', ...args],
      expect.objectContaining({ cwd: '/repo', windowsHide: true }),
      expect.any(Function),
    );

    const normal = installExecFileMock();
    const next = gitExec(args, '/repo');
    normal.gitCb!(null, '', '');
    await next;
    expect(mocks.execFile).toHaveBeenLastCalledWith('git', args, expect.any(Object), expect.any(Function));
  });

  it('leaves checkout arguments unchanged for long paths on POSIX', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const args = ['checkout', '--no-recurse-submodules', 'HEAD', '--', '.'];
    const pending = gitExec(args, '/repo', { enableLongPaths: true });
    state.child.emit('close', 0, null);
    await pending;
    expect(mocks.spawn).toHaveBeenCalledWith('git', args, expect.objectContaining({ cwd: '/repo' }));
  });

  it('prepends core.fsmonitor overrides when disableFsMonitor is set alongside disableAutoMaintenance', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['status', '--porcelain=v1', '-z'], '/repo', {
      disableAutoMaintenance: true,
      disableFsMonitor: true,
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'git',
      [
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-c',
        'core.fsmonitor=',
        '-c',
        'core.useBuiltinFSMonitor=false',
        'status',
        '--porcelain=v1',
        '-z',
      ],
      expect.objectContaining({ cwd: '/repo', detached: true }),
    );
    state.child.emit('close', 0, null);
    await expect(pending).resolves.toEqual({ stdout: '', stderr: '' });
  });

  it('forces the builtin fsmonitor for reuse so a repo-configured fsmonitor hook never runs', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['status', '--porcelain'], '/repo', { reuseBuiltinFsMonitor: true });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'git',
      ['-c', 'core.fsmonitor=true', 'status', '--porcelain'],
      expect.objectContaining({ cwd: '/repo' }),
    );
    state.child.emit('close', 0, null);
    await expect(pending).resolves.toEqual({ stdout: '', stderr: '' });
  });

  it('lets disableFsMonitor win over reuse so hardened read-only callers stay fsmonitor-free', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const pending = gitExec(['status', '--porcelain'], '/repo', {
      disableFsMonitor: true,
      reuseBuiltinFsMonitor: true,
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'git',
      ['-c', 'core.fsmonitor=', '-c', 'core.useBuiltinFSMonitor=false', 'status', '--porcelain'],
      expect.objectContaining({ cwd: '/repo' }),
    );
    state.child.emit('close', 0, null);
    await expect(pending).resolves.toEqual({ stdout: '', stderr: '' });
  });
});

describe('gitExec settleAfterExit', () => {
  function installSettlingGit(): FakeGit {
    setPlatform('linux');
    const state = installExecFileMock();
    for (const pipe of [state.child.stdout, state.child.stderr]) {
      Object.assign(pipe, { readableLength: 0, isPaused: () => false });
    }
    return state;
  }

  it.each([0, 3])('settles a normal exit %s without waiting for held output pipes', async (code) => {
    const state = installSettlingGit();
    const pending = gitExec(['worktree', 'add'], '/repo', { settleAfterExit: true });
    const observed = probe(pending);
    state.child.emit('exit', code, null);
    await vi.advanceTimersByTimeAsync(200);
    expect(observed.settled).toBe(true);
    if (code === 0) await expect(pending).resolves.toEqual({ stdout: '', stderr: '' });
    else await expect(pending).rejects.toMatchObject({ exitCode: code });
  });

  it('keeps waiting for held output pipes after a signal exit', async () => {
    const state = installSettlingGit();
    const pending = gitExec(['worktree', 'add'], '/repo', { settleAfterExit: true });
    const observed = probe(pending);
    state.child.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(observed.settled).toBe(false);
    state.child.emit('close', null, 'SIGKILL');
    await expect(pending).rejects.toMatchObject({ exitCode: null, cause: { signal: 'SIGKILL' } });
  });

  it.each(['timeoutMs', 'idleTimeoutMs'] as const)('keeps the %s timer after a signal exit', async (option) => {
    const state = installSettlingGit();
    const { group } = installProcessKillMock();
    const pending = gitExec(['worktree', 'add'], '/repo', { settleAfterExit: true, [option]: 5_000 });
    const observed = probe(pending);
    state.child.emit('exit', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(group.signals).toEqual([]);
    expect(observed.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(group.signals).toContain('SIGTERM');
    group.alive = false;
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).rejects.toMatchObject({ timedOut: true, cleanupUnconfirmed: false });
  });
});
