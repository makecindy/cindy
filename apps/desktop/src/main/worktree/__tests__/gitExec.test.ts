import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OperationBudget, operationWait } from '../../utils/operationBudget';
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
  setPlatform(realPlatform);
  vi.restoreAllMocks();
  vi.useRealTimers();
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

  it('recovers a quarantined Windows repository once timed-out descendants captured pre-kill exit and repo revalidation passes', async () => {
    setPlatform('win32');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-quarantine-'));
    fs.mkdirSync(path.join(repo, '.git'));
    try {
      const state = installExecFileMock();
      state.psTable = [
        { ProcessId: 4242, ParentProcessId: 1, CreationDate: '/Date(0)/' },
        { ProcessId: 5001, ParentProcessId: 4242, CreationDate: '/Date(1)/' },
      ];
      mocks.killProcessTree.mockImplementation(
        (_pid: number, _child: unknown, onSettled?: (terminated: boolean) => void) => onSettled?.(false),
      );
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
        if (pid === 4242 && signal === 0) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        return true;
      }) as typeof process.kill);

      const budget = new OperationBudget(50);
      const pending = budget.run(() => enqueueGitRepoWrite(repo, () => gitExec(['status'], repo)));
      probe(pending);
      await vi.advanceTimersByTimeAsync(3_050);
      await expect(pending).rejects.toThrow('deadline');

      state.gitCb!(new Error('killed'), '', '');
      const write = vi.fn(async () => 'recovered');
      await expect(enqueueGitRepoWrite(repo, write)).rejects.toThrow('cleanup unconfirmed');
      expect(write).not.toHaveBeenCalled();

      state.psTable = [];
      const indexLock = path.join(repo, '.git', 'index.lock');
      fs.writeFileSync(indexLock, '');
      let revParseCalls = 0;
      const baseExecFile = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(
        (file: string, args: string[], opts: unknown, cb?: ExecCb) => {
          if (file === 'git' && args.includes('rev-parse')) {
            revParseCalls += 1;
            const probeChild = new EventEmitter() as FakeChild;
            probeChild.stdout = new EventEmitter();
            probeChild.stderr = new EventEmitter();
            queueMicrotask(() => cb!(null, '.git\n.git\n', ''));
            return probeChild;
          }
          return baseExecFile(file, args, opts, cb);
        },
      );
      await expect(enqueueGitRepoWrite(repo, write)).rejects.toThrow('cleanup unconfirmed');
      expect(revParseCalls).toBe(1);
      expect(write).not.toHaveBeenCalled();

      fs.rmSync(indexLock);
      await expect(enqueueGitRepoWrite(repo, write)).resolves.toBe('recovered');
      expect(revParseCalls).toBe(2);
      expect(write).toHaveBeenCalledOnce();
      killSpy.mockRestore();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps a Windows repository fail-closed when the pre-kill process-table snapshot fails and killProcessTree does not confirm termination', async () => {
    setPlatform('win32');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-no-snapshot-'));
    fs.mkdirSync(path.join(repo, '.git'));
    try {
      const state = installExecFileMock();
      state.psHangUntilTimeout = true;
      mocks.killProcessTree.mockImplementation(
        (_pid: number, _child: unknown, onSettled?: (terminated: boolean) => void) => onSettled?.(false),
      );
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
        if (pid === 4242 && signal === 0) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        return true;
      }) as typeof process.kill);

      const budget = new OperationBudget(50);
      const pending = budget.run(() => enqueueGitRepoWrite(repo, () => gitExec(['status'], repo)));
      probe(pending);
      await vi.advanceTimersByTimeAsync(1_050);
      state.gitCb!(new Error('killed'), '', '');
      await expect(pending).rejects.toThrow('deadline');

      state.psHangUntilTimeout = false;
      state.psTable = [];
      const baseExecFile = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(
        (file: string, args: string[], opts: unknown, cb?: ExecCb) => {
          if (file === 'git' && args.includes('rev-parse')) {
            const probeChild = new EventEmitter() as FakeChild;
            probeChild.stdout = new EventEmitter();
            probeChild.stderr = new EventEmitter();
            queueMicrotask(() => cb!(null, '.git\n.git\n', ''));
            return probeChild;
          }
          return baseExecFile(file, args, opts, cb);
        },
      );
      const write = vi.fn(async () => 'should-not-run');
      await expect(enqueueGitRepoWrite(repo, write)).rejects.toThrow('cleanup unconfirmed');
      expect(write).not.toHaveBeenCalled();
      killSpy.mockRestore();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reports the currently stalled git subcommand on OperationBudget timeout before process-tree cleanup completes', async () => {
    setPlatform('linux');
    const state = installExecFileMock();
    const { group } = installProcessKillMock();
    const budget = new OperationBudget(50);
    let summaryAtTimeout: ReturnType<OperationBudget['getGitCommandSummary']>;

    const runPromise = budget.run(async () => {
      const first = gitExec(['status', '--porcelain'], '/timeout-diag-repo');
      await flushMicrotasks();
      state.gitCb!(null, '', '');
      await first;

      const hung = gitExec(['add', '-A'], '/timeout-diag-repo');
      try {
        await operationWait(hung);
      } catch (error) {
        summaryAtTimeout = budget.getGitCommandSummary();
        throw error;
      }
    });
    probe(runPromise);

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    expect(summaryAtTimeout).toMatchObject({
      gitCommandCount: 2,
      lastGitCommand: 'add',
      lastGitOutcome: 'in-flight',
      activeGitCommand: 'add',
      activeGitCommandMs: expect.any(Number),
      gitSubcommands: {
        status: { count: 1, totalMs: expect.any(Number) },
        add: { count: 1, totalMs: expect.any(Number) },
      },
    });

    group.alive = false;
    await vi.advanceTimersByTimeAsync(100);
    await expect(runPromise).rejects.toThrow('deadline');

    const summaryAfterDrain = budget.getGitCommandSummary();
    expect(summaryAfterDrain).toMatchObject({
      gitCommandCount: 2,
      lastGitCommand: 'add',
      lastGitOutcome: 'aborted',
      gitSubcommands: {
        status: { count: 1, totalMs: expect.any(Number) },
        add: { count: 1, totalMs: expect.any(Number) },
      },
    });
    expect(summaryAfterDrain?.activeGitCommand).toBeUndefined();
  });

  it('recovers a quarantined POSIX repository after a watchdog-expired process group later exits', async () => {
    setPlatform('linux');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-posix-quarantine-'));
    fs.mkdirSync(path.join(repo, '.git'));
    try {
      const state = installExecFileMock();
      const { group } = installProcessKillMock();
      mocks.killProcessTree.mockImplementation(
        (_pid: number, _child: unknown, onSettled?: () => void) => onSettled?.(),
      );
      const budget = new OperationBudget(50);
      const pending = budget.run(() => enqueueGitRepoWrite(repo, () => gitExec(['status'], repo)));
      probe(pending);
      await vi.advanceTimersByTimeAsync(3_050);
      await expect(pending).rejects.toThrow('deadline');

      const write = vi.fn(async () => 'recovered');
      await expect(enqueueGitRepoWrite(repo, write)).rejects.toThrow('cleanup unconfirmed');
      expect(write).not.toHaveBeenCalled();

      group.alive = false;
      state.child.emit('close', 137, 'SIGKILL');
      let revParseCalls = 0;
      const baseExecFile = mocks.execFile.getMockImplementation()!;
      mocks.execFile.mockImplementation(
        (file: string, args: string[], opts: unknown, cb?: ExecCb) => {
          if (file === 'git' && args.includes('rev-parse')) {
            revParseCalls += 1;
            const probeChild = new EventEmitter() as FakeChild;
            probeChild.stdout = new EventEmitter();
            probeChild.stderr = new EventEmitter();
            queueMicrotask(() => cb!(null, '.git\n.git\n', ''));
            return probeChild;
          }
          return baseExecFile(file, args, opts, cb);
        },
      );
      await expect(enqueueGitRepoWrite(repo, write)).resolves.toBe('recovered');
      expect(revParseCalls).toBe(1);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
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
