import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WINDOWS_CLONE_CANCELLED } from '../windowsCloneJob';
import { GitRunError, runGit, runGitBuffer, withGitExecutionBackend } from '../gitRunner';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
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

  // 2026-11-13 group checkout stall: `git pull` timed out but the runner waited ~8 more minutes,
  // because the `fetch` it started still held the output pipes. A timeout now settles at once and
  // ends the whole process group when asked to. Unit: the real runner over a child that never closes.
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

  // #15173, unit: the pull timeout case cannot detect clone progress or a
  // constantly refreshed absolute deadline. Drive Git's CR-delimited stderr.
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

  // #15627: a deadline must survive teardown, and directory cleanup needs an exit acknowledgement.
  it.each(['acknowledged', 'unresponsive'] as const)('preserves a Windows clone timeout when the job is %s', async (outcome) => {
    vi.useFakeTimers();
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: vi.fn() }, kill: vi.fn(),
      });
      vi.mocked(spawn).mockReturnValueOnce(child as never);
      const result = runGit(['clone', '--progress'], { killProcessGroup: true, cloneIdleTimeoutMs: 300_000, timeoutMs: 3_600_000 });
      const expected = expect(result).rejects.toMatchObject({
        timeoutMs: 300_000, cloneStalled: true, cloneCleanupUnconfirmed: outcome === 'unresponsive',
      });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(child.stdin.end).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      if (outcome === 'acknowledged') {
        child.stdout.emit('data', Buffer.from([WINDOWS_CLONE_CANCELLED]));
        child.emit('close', WINDOWS_CLONE_CANCELLED);
      } else await vi.advanceTimersByTimeAsync(5000);
      await expected;
      expect(child.kill).toHaveBeenCalledTimes(outcome === 'unresponsive' ? 1 : 0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  // A supervisor crash can return any numeric exit code, including the normal Git failure code.
  it.each([
    [137, [], true], [1, [], true], [0, [], true], [1, [0], true],
    [1, [1, 1], true], [137, [137], true], [1, [1], false],
  ] as const)('checks the Windows supervisor exit %s against receipt %j', async (code, receipt, unconfirmed) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    try {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: vi.fn() }, kill: vi.fn(),
      });
      vi.mocked(spawn).mockImplementationOnce(() => {
        queueMicrotask(() => {
          for (const byte of receipt) child.stdout.emit('data', Buffer.from([byte]));
          child.emit('close', code);
        });
        return child as never;
      });
      const result = runGit(['clone'], { killProcessGroup: true, cloneIdleTimeoutMs: 300_000 });
      await expect(result).rejects.toMatchObject({
        exitCode: code, cloneCleanupUnconfirmed: unconfirmed || undefined,
      });
    } finally {
      vi.unstubAllGlobals();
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
