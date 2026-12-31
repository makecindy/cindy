import './foregroundScopeFixture.js';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, spawnScoped } = vi.hoisted(() => ({ spawnMock: vi.fn(), spawnScoped: vi.fn() }));
vi.mock('../../../scheduler-host/posix-scoped-process.js', () => ({ spawnPosixScopedProcess: spawnScoped }));
vi.mock('../../../scheduler-host/windows-background-process.js', () => ({ spawnWindowsJobProcess: spawnScoped }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import { runOnce, ShellSession } from '../shell';

function fakeChild() {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null as number | null, signalCode: null, kill: vi.fn() });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawnMock.mockReset();
  spawnScoped.mockReset();
});

describe('foreground command termination', () => {
  it.each(['timeout', 'abort', 'signal', 'timeout-after-exit', 'abort-after-exit'] as const)('returns a terminal result without close (%s)', async kind => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-foreground-'));
    const child = fakeChild();
    const controller = new AbortController();
    let launched!: () => void;
    const started = new Promise<void>(resolve => { launched = resolve; });
    const terminate = vi.fn((done: (confirmed: boolean) => void) => done(true));
    spawnScoped.mockImplementationOnce(() => {
      launched();
      return { child, scopeEmpty: () => terminate.mock.calls.length > 0, terminate };
    });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      vi.useFakeTimers();
      const timedOut = kind.startsWith('timeout');
      const aborted = kind.startsWith('abort');
      const rootExited = kind.endsWith('after-exit');
      const result = runOnce('echo hello', { cwd: dir, timeoutMs: timedOut ? 4_000 : undefined, signal: controller.signal });
      await started;
      if (rootExited) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      }
      if (timedOut) {
        await vi.advanceTimersByTimeAsync(3_999);
        expect(terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(terminate).toHaveBeenCalledOnce();
      }
      if (timedOut || aborted) controller.abort();
      if (kind === 'signal') child.emit('exit', null, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(2_600);
      expect(await result).toMatchObject({
        exitCode: rootExited ? 0 : null,
        timedOut,
        aborted,
        observationUnconfirmed: true,
        ...(kind === 'signal' ? { signal: 'SIGKILL' } : {}),
      });
      expect(terminate).toHaveBeenCalledOnce();
      expect(kill).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      child.emit('close', 0, null);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('completes normally without terminating the scope when the shell exits on its own', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-foreground-'));
    const child = fakeChild();
    let launched!: () => void;
    const started = new Promise<void>(resolve => { launched = resolve; });
    const terminate = vi.fn((done: (confirmed: boolean) => void) => done(true));
    const abandon = vi.fn();
    spawnScoped.mockImplementationOnce(() => {
      launched();
      return { child, scopeEmpty: () => false, terminate, abandon };
    });
    try {
      const pending = runOnce('echo done', { cwd: dir });
      await started;
      child.emit('close', 0, null);
      const result = await pending;
      expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false });
      expect(result.observationUnconfirmed).toBeUndefined();
      expect(terminate).not.toHaveBeenCalled();
      expect(abandon).toHaveBeenCalledTimes(1);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ShellSession background observation', () => {
  it('keeps an error notification logical while still terminating a live child on session close', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-observation-'));
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child).mockImplementation(() => new EventEmitter());
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const onBackgroundJobExit = vi.fn();
    const onBackgroundTaskUpdate = vi.fn();
    const session = new ShellSession({
      workingDir: dir, tempDir: dir, isAllowedCwd: () => true,
      backgroundWorkTimeoutMs: 0, onBackgroundJobExit, onBackgroundTaskUpdate,
    });
    try {
      expect((await session.startBackground('echo hello', dir)).isError).toBe(false);
      const id = session.listActiveBackgroundTasks()[0].taskId;
      child.emit('error', new Error('post-spawn error'));
      expect(session.listActiveBackgroundTasks()).toEqual([]);
      expect(onBackgroundJobExit).toHaveBeenCalledExactlyOnceWith({ id, exitCode: null, errored: true }, 0);
      expect(onBackgroundTaskUpdate.mock.calls.map(([update]) => update.status)).toEqual(['running', 'failed']);
      vi.useFakeTimers();
      const closing = session.close();
      if (process.platform === 'win32') await vi.advanceTimersByTimeAsync(2_600);
      await closing;
      if (process.platform === 'win32') {
        const kills = spawnMock.mock.calls.slice(1);
        expect(kills.length).toBeGreaterThanOrEqual(1);
        expect(kills.every(([cmd, args]) => cmd === 'taskkill' && Array.isArray(args) && args.includes('123'))).toBe(true);
      } else {
        expect(kill).toHaveBeenCalledWith(-123, 'SIGTERM');
      }
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      expect(onBackgroundJobExit).toHaveBeenCalledOnce();
      expect(onBackgroundTaskUpdate).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['error', 'timeout'] as const)('allows stop retries after logical %s without rewriting the result', async (kind) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-observation-'));
    const child = fakeChild();
    spawnMock.mockReturnValueOnce(child).mockImplementation(() => new EventEmitter());
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const onBackgroundJobExit = vi.fn();
    const onBackgroundTaskUpdate = vi.fn();
    const onBackgroundJobObserved = vi.fn();
    const session = new ShellSession({
      workingDir: dir, tempDir: dir, isAllowedCwd: () => true,
      backgroundWorkTimeoutMs: kind === 'timeout' ? 100 : 0,
      onBackgroundJobExit, onBackgroundTaskUpdate, onBackgroundJobObserved,
    });
    const terminationCount = () => process.platform === 'win32' ? spawnMock.mock.calls.length - 1 : kill.mock.calls.length;
    try {
      vi.useFakeTimers();
      expect((await session.startBackground('echo hello', dir)).isError).toBe(false);
      const id = session.listActiveBackgroundTasks()[0].taskId;
      if (kind === 'error') child.emit('error', new Error('post-spawn error'));
      else await vi.advanceTimersByTimeAsync(2_600);
      expect(session.listActiveBackgroundTasks()).toEqual([]);
      expect(onBackgroundJobExit).toHaveBeenCalledExactlyOnceWith({
        id, exitCode: null, errored: kind === 'error', ...(kind === 'timeout' ? { timedOut: true } : {}),
      }, 0);
      const before = terminationCount();
      expect(session.killBackground(id).text).toContain('Termination requested');
      expect(session.killBackground(id).text).toContain('Termination requested');
      expect(terminationCount()).toBe(before + 2);
      expect(onBackgroundJobObserved).toHaveBeenCalledExactlyOnceWith(id);
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      expect(session.killBackground(id).text).toContain('already finished');
      expect(onBackgroundJobExit).toHaveBeenCalledOnce();
      expect(onBackgroundTaskUpdate.mock.calls.map(([update]) => update.status)).toEqual(['running', 'failed']);
      const output = await session.readBackground(id);
      expect(output.text).toContain(`<status>${kind === 'timeout' ? 'timed_out' : 'completed'}</status>`);
      expect(output.text).not.toContain('<exit_code>');
    } finally {
      await session.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('finalizes at exit rather than waiting for close, and preserves output', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-observation-'));
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const onBackgroundJobExit = vi.fn();
    const session = new ShellSession({
      workingDir: dir, tempDir: dir, isAllowedCwd: () => true,
      backgroundWorkTimeoutMs: 0, onBackgroundJobExit,
    });
    try {
      expect((await session.startBackground('echo hello', dir)).isError).toBe(false);
      const task = session.listActiveBackgroundTasks()[0];
      await fsp.writeFile(task.outputFile!, 'hello\n');
      child.emit('exit', 0, null);
      expect(onBackgroundJobExit).toHaveBeenCalledExactlyOnceWith({ id: task.taskId, exitCode: 0, errored: false }, 0);
      expect((await session.readBackground(task.taskId)).text).toBe('<status>completed</status>\n<exit_code>0</exit_code>\n<output>\nhello\n</output>');
      child.emit('close', 0, null);
      expect(onBackgroundJobExit).toHaveBeenCalledOnce();
    } finally {
      await session.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
