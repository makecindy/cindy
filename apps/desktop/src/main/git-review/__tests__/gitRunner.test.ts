import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GitRunError, runGit, runGitBuffer, withGitExecutionBackend } from '../gitRunner';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

const dubiousStderr = [
  "fatal: detected dubious ownership in repository at '/tmp/repo'",
  "To add an exception for this directory, call:",
  '',
  "\tgit config --global --add safe.directory '/tmp/repo'",
  '',
].join('\n');

function failedGitChild(stderr: string): EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: vi.fn() };
  child.kill = vi.fn();
  setImmediate(() => {
    child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', 128);
  });
  return child;
}

function spawnedArgs(): readonly string[][] {
  return vi.mocked(spawn).mock.calls.map((call) => call[1] as string[]);
}

describe('git-review gitRunner', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
  });

  it('throws dubious ownership errors without writing global safe.directory', async () => {
    vi.mocked(spawn).mockImplementation(() => failedGitChild(dubiousStderr) as never);

    await expect(runGit(['status'], { cwd: '/tmp/repo' })).rejects.toMatchObject({
      name: 'GitRunError',
      stderr: dubiousStderr,
    } satisfies Partial<GitRunError>);

    expect(spawnedArgs()).toEqual([['status']]);
    expect(spawnedArgs().some((args) => args.includes('--global') || args.includes('safe.directory'))).toBe(false);
  });

  it('throws dubious ownership buffer errors without writing global safe.directory', async () => {
    vi.mocked(spawn).mockImplementation(() => failedGitChild(dubiousStderr) as never);

    await expect(runGitBuffer(['cat-file', 'blob', 'HEAD:file.txt'], { cwd: '/tmp/repo' })).rejects.toMatchObject({
      name: 'GitRunError',
      stderr: dubiousStderr,
    } satisfies Partial<GitRunError>);

    expect(spawnedArgs()).toEqual([['cat-file', 'blob', 'HEAD:file.txt']]);
    expect(spawnedArgs().some((args) => args.includes('--global') || args.includes('safe.directory'))).toBe(false);
  });

  it('adds lock-free read flags only when a caller asks for a read-only run', async () => {
    vi.mocked(spawn).mockImplementation(() => failedGitChild('') as never);

    await expect(runGit(['status', '--porcelain=v2'], { cwd: '/tmp/repo', readOnly: true })).rejects.toBeInstanceOf(GitRunError);
    await expect(runGitBuffer(['cat-file', 'blob', 'HEAD:a'], { cwd: '/tmp/repo', readOnly: true })).rejects.toBeInstanceOf(GitRunError);
    await expect(runGit(['status', '--porcelain=v2'], { cwd: '/tmp/repo', readOnly: false })).rejects.toBeInstanceOf(GitRunError);

    expect(spawnedArgs()).toEqual([
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', 'status', '--porcelain=v2'],
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', 'cat-file', 'blob', 'HEAD:a'],
      ['status', '--porcelain=v2'],
    ]);
    const envs = vi.mocked(spawn).mock.calls.map((call) => (call[2] as { env: NodeJS.ProcessEnv }).env);
    expect(envs.map(env => [env.GIT_OPTIONAL_LOCKS, env.GIT_NO_LAZY_FETCH, env.LC_ALL])).toEqual([
      ['0', '1', 'C'],
      ['0', '1', 'C'],
      [process.env.GIT_OPTIONAL_LOCKS, process.env.GIT_NO_LAZY_FETCH, 'C'],
    ]);
  });

  it('settles a timeout at once and ends the process group', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { end: vi.fn() }, kill: vi.fn(), pid: 4242 });
      vi.mocked(spawn).mockReturnValueOnce(child as never);
      const pulled = runGit(['pull'], { cwd: '/tmp/repo', timeoutMs: 1000, killProcessGroup: true });
      const settled = expect(pulled).rejects.toMatchObject({ timeoutMs: 1000, message: 'git pull timed out after 1000ms' });
      await vi.advanceTimersByTimeAsync(1000);
      await settled;
      expect(vi.mocked(spawn).mock.calls.at(-1)![2]).toMatchObject(process.platform === 'win32' ? {} : { detached: true });
      if (process.platform !== 'win32') expect(kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['complete', 'idle', 'absolute'] as const)('observes clone progress until %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { end: vi.fn() }, kill: vi.fn() });
      vi.mocked(spawn).mockReturnValueOnce(child as never);
      const minute = 60_000;
      const result = runGit(['clone', '--progress'], { timeoutMs: 60 * minute, cloneIdleTimeoutMs: 5 * minute });
      const expected = outcome === 'complete'
        ? expect(result).resolves.toMatchObject({ exitCode: 0, stderr: '' })
        : expect(result).rejects.toMatchObject({ cloneStalled: outcome === 'idle', timeoutMs: (outcome === 'idle' ? 5 : 60) * minute });
      await vi.advanceTimersByTimeAsync(4 * minute);
      const report = (line: string) => child.stderr.emit('data', Buffer.from(line));
      report('Receiving objects: 1% (1/100), ');
      report('1.00 MiB | 1 MiB/s\r');
      await vi.advanceTimersByTimeAsync(4 * minute);
      if (outcome === 'idle') {
        report('Receiving objects: 1% (1/100), 1.00 MiB | 2 MiB/s\r');
        await vi.advanceTimersByTimeAsync(minute);
      } else {
        report('Receiving objects: 1% (1/100), 2.00 MiB | 2 MiB/s\r');
        await vi.advanceTimersByTimeAsync(4 * minute);
        for (let step = 1; step <= (outcome === 'complete' ? 1 : 12); step++) {
          report(`Updating files: ${step}% (${step}/100)\r`);
          await vi.advanceTimersByTimeAsync(4 * minute);
        }
        if (outcome === 'complete') child.emit('close', 0);
      }
      await expected;
      expect(child.kill).toHaveBeenCalledTimes(outcome === 'complete' ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates request-scoped execution backends from the local runner', async () => {
    const backend = {
      run: vi.fn().mockResolvedValue({ stdout: 'remote', stderr: '', exitCode: 0 }),
      runBuffer: vi.fn().mockResolvedValue({ stdout: Buffer.from([0, 255]), stderr: '', exitCode: 0 }),
    };

    await expect(withGitExecutionBackend(backend, () => runGit(['status'], { cwd: '/remote/repo' })))
      .resolves.toMatchObject({ stdout: 'remote' });
    await expect(withGitExecutionBackend(backend, () => runGitBuffer(['cat-file', 'blob', 'abc'], { cwd: '/remote/repo' })))
      .resolves.toMatchObject({ stdout: Buffer.from([0, 255]) });

    expect(backend.run).toHaveBeenCalledWith(['status'], { cwd: '/remote/repo' });
    expect(backend.runBuffer).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('Windows clone termination', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.mocked(execFile).mockReset();
  });

  it.each(['idle', 'absolute', 'abort'] as const)('waits for both tree termination and closed pipes on %s', async (reason) => {
    vi.useFakeTimers();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { end: vi.fn() }, kill: vi.fn(), pid: 4242, exitCode: null, signalCode: null });
      vi.mocked(spawn).mockReturnValueOnce(child as never);
      const controller = new AbortController();
      const result = runGit(['clone', '--progress'], { killProcessGroup: true,
        timeoutMs: reason === 'absolute' ? 100 : 1000, cloneIdleTimeoutMs: 200, signal: controller.signal });
      let returned = false;
      const outcome = result.catch((error: GitRunError) => { returned = true; return error; });
      await vi.advanceTimersByTimeAsync(0);
      if (reason === 'abort') controller.abort();
      else await vi.advanceTimersByTimeAsync(reason === 'idle' ? 200 : 100);
      expect(execFile).toHaveBeenCalledWith('taskkill.exe', ['/PID', '4242', '/T', '/F'],
        { windowsHide: true, timeout: 5000 }, expect.any(Function));
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(returned).toBe(false);
      const callback = vi.mocked(execFile).mock.calls[0]![3] as (error: Error | null) => void;
      callback(null);
      expect(await outcome).toMatchObject({ cloneCleanupSafe: true,
        ...(reason === 'abort' ? { message: 'git clone --progress aborted' }
          : { timeoutMs: reason === 'idle' ? 200 : 100, cloneStalled: reason === 'idle' }) });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it.each(['failed', 'open-pipes', 'hung', 'exited'] as const)('retains the directory when termination is %s', async (failure) => {
    vi.useFakeTimers();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { end: vi.fn() }, kill: vi.fn(), pid: 4242,
        exitCode: failure === 'exited' ? 1 : null, signalCode: null });
      vi.mocked(spawn).mockReturnValueOnce(child as never);
      const outcome = runGit(['clone'], { killProcessGroup: true, timeoutMs: 1000, cloneIdleTimeoutMs: 100 })
        .catch((error: GitRunError) => error);
      await vi.advanceTimersByTimeAsync(100);
      if (failure === 'exited') expect(execFile).not.toHaveBeenCalled();
      else {
        const callback = vi.mocked(execFile).mock.calls[0]![3] as (error: Error | null) => void;
        if (failure !== 'hung') callback(failure === 'failed' ? new Error('denied') : null);
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(await outcome).toMatchObject({ timeoutMs: 100, cloneStalled: true, cloneCleanupSafe: false });
      expect(child.kill).toHaveBeenCalledTimes(failure === 'exited' ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
