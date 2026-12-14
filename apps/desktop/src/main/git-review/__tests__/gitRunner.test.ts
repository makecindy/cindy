import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WINDOWS_CLONE_CANCELLED, WINDOWS_CLONE_GIT_MISSING } from '../windowsCloneJob';
import { GitRunError, runGit, runGitBuffer, withGitExecutionBackend, withGitReviewDispatchCheck } from '../gitRunner';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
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

  it('removes inherited Git configuration from both child environments', async () => {
    const injected = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'];
    try {
      for (const key of injected) vi.stubEnv(key, 'fixture');
      vi.mocked(spawn).mockImplementation(() => failedGitChild('') as never);
      await expect(runGit(['status'])).rejects.toBeInstanceOf(GitRunError);
      await expect(runGitBuffer(['status'])).rejects.toBeInstanceOf(GitRunError);
      expect(spawn).toHaveBeenCalledTimes(2);
      for (const call of vi.mocked(spawn).mock.calls) {
        const { env } = call[2] as { env: NodeJS.ProcessEnv };
        for (const key of injected) expect(env).not.toHaveProperty(key);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('preserves a signal failure for text and buffer commands even when zero is allowed', async () => {
    vi.mocked(spawn).mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
        stdin: { end: vi.fn() }, kill: vi.fn() });
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return child as never;
    });
    for (const run of [runGit, runGitBuffer]) {
      await expect(run(['push'], { cwd: '/repo', allowedExitCodes: [0] }))
        .rejects.toMatchObject({ name: 'GitRunError', exitCode: 143, signal: 'SIGTERM' });
    }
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

  it.each([
    [137, [], true, undefined], [1, [], true, undefined], [0, [], true, undefined], [1, [0], true, undefined],
    [1, [1, 1], true, undefined], [137, [137], true, undefined], [1, [1], false, undefined],
    [WINDOWS_CLONE_GIT_MISSING, [], true, undefined],
    [1, [WINDOWS_CLONE_GIT_MISSING], true, undefined],
    [WINDOWS_CLONE_GIT_MISSING, [WINDOWS_CLONE_GIT_MISSING], false, true],
  ] as const)('checks the Windows supervisor exit %s against receipt %j', async (code, receipt, unconfirmed, gitMissing) => {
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
        exitCode: code, cloneCleanupUnconfirmed: unconfirmed || undefined, gitMissing,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.skipIf(process.platform === 'win32')('distinguishes a missing Git executable from a vanished cwd or missing interpreter', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cindy clone path '));
    try {
      const cwd = path.join(root, 'checkout');
      const bin = path.join(root, 'bin');
      await mkdir(cwd);
      await mkdir(bin);
      const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      vi.mocked(spawn).mockImplementation(realSpawn);
      const options = { cwd, cloneIdleTimeoutMs: 300_000, extraEnv: { PATH: '../bin' } };
      await expect(runGit(['clone'], options)).rejects.toMatchObject({
        gitMissing: true, cause: { code: 'ENOENT' },
      });
      await writeFile(path.join(bin, 'git'), '#!/nonexistent/interpreter\n', { mode: 0o755 });
      await expect(runGit(['clone'], options)).rejects.toMatchObject({
        gitMissing: undefined, cause: { code: 'ENOENT' },
      });
      await rm(cwd, { recursive: true });
      await expect(runGit(['clone'], options)).rejects.toMatchObject({
        gitMissing: undefined, cause: { code: 'ENOENT' },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects both local spawn paths when the request retires during argument preparation', async () => {
    let retired = false;
    const check = vi.fn((_cwd, args: readonly string[]) => {
      if (retired) throw new Error('retired ' + args[0]);
    });
    const text = withGitReviewDispatchCheck(check, () => runGit(['add', '--', 'a'], { cwd: '/repo' }));
    const bytes = withGitReviewDispatchCheck(check, () => runGitBuffer(['show', 'HEAD:a'], { cwd: '/repo', readOnly: true }));
    retired = true;
    await expect(text).rejects.toThrow('retired add');
    await expect(bytes).rejects.toThrow('retired show');
    expect(spawn).not.toHaveBeenCalled();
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

  it('emits structured clone progress and retains non-progress diagnostic stderr on failure', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: { end: vi.fn() },
      kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as never);
    const updates: unknown[] = [];
    const pending = runGit(['clone', '--progress', 'https://example.com/repo.git', '/tmp/dest'], {
      timeoutMs: 60_000,
      cloneIdleTimeoutMs: 10_000,
      onCloneProgress: (progress) => updates.push(progress),
    });
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('Cloning into \'/tmp/dest\'...\n'));
      child.stderr.emit('data', Buffer.from('Receiving objects:  45% (450/1000), 12.50 MiB | 2.10 MiB/s\r'));
      child.stderr.emit('data', Buffer.from('fatal: Authentication failed for \'https://example.com/repo.git\'\n'));
      child.emit('close', 128);
    });
    await expect(pending).rejects.toMatchObject({
      name: 'GitRunError',
      exitCode: 128,
      stderr: expect.stringContaining('Authentication failed'),
    });
    expect(updates).toContainEqual(
      expect.objectContaining({
        phase: 'receiving',
        percent: 45,
        done: 450,
        total: 1000,
        bytesText: '12.50 MiB',
        rateText: '2.10 MiB/s',
      }),
    );
  });

  it('marks GitRunError as aborted when cancelled via AbortSignal', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: { end: vi.fn() },
      kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as never);
    const controller = new AbortController();
    const pending = runGit(['clone', '--progress', 'https://example.com/repo.git', '/tmp/dest'], {
      timeoutMs: 60_000,
      cloneIdleTimeoutMs: 10_000,
      signal: controller.signal,
    });
    setImmediate(() => controller.abort());
    await expect(pending).rejects.toMatchObject({
      name: 'GitRunError',
      aborted: true,
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
