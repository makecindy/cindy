import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  killProcessTree: vi.fn<
    (
      pid: number | undefined,
      child: { kill: (signal?: NodeJS.Signals) => boolean },
      onSettled?: (treeTerminated: boolean) => void,
    ) => void
  >(),
}));

vi.mock('node:child_process', () => ({ spawn: h.spawn }));
vi.mock('../../scheduler-host/proc-util.js', () => ({
  killProcessTree: h.killProcessTree,
}));

import { runShellCommand } from '../shellCommandExecutor.js';

function makeUnresponsiveChild(pid?: number) {
  const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  return Object.assign(new EventEmitter(), {
    ...(pid !== undefined ? { pid } : {}),
    stdout,
    stderr,
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

describe('runShellCommand timeout recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.spawn.mockReset();
    h.killProcessTree.mockReset();
    h.killProcessTree.mockImplementation((_pid, child, onSettled) => {
      child.kill('SIGKILL');
      onSettled?.(false);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('settles after the kill grace and force-settle window when the child never emits close', async () => {
    const child = makeUnresponsiveChild();
    h.spawn.mockReturnValue(child);

    const result = runShellCommand({ cmdLine: 'hang', cwd: '/tmp' });
    await Promise.resolve();
    child.stdout.emit('data', Buffer.from('partial stdout'));
    child.stderr.emit('data', Buffer.from('partial stderr'));

    await vi.advanceTimersByTimeAsync(35_500);

    await expect(result).resolves.toMatchObject({
      exitCode: -1,
      timedOut: true,
      cmdLine: 'hang',
      cwd: '/tmp',
      stdout: 'partial stdout',
      stderr: 'partial stderr',
    });
    expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === 'win32')(
    'spawns detached on POSIX, sends SIGTERM to the process group, and escalates via killProcessTree',
    async () => {
      const child = makeUnresponsiveChild(43210);
      h.spawn.mockReturnValue(child);
      const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      const result = runShellCommand({ cmdLine: 'sleep 60; true', cwd: '/tmp' });
      await Promise.resolve();

      expect(h.spawn).toHaveBeenCalledWith(
        '/bin/sh',
        ['-c', expect.any(String), 'sh', 'sleep 60; true'],
        expect.objectContaining({
          detached: true,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        }),
      );

      await vi.advanceTimersByTimeAsync(30_000);
      expect(processKillSpy).toHaveBeenCalledWith(-43210, 'SIGTERM');
      expect(h.killProcessTree).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.killProcessTree).toHaveBeenCalledWith(43210, child, expect.any(Function));

      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toMatchObject({
        exitCode: -1,
        timedOut: true,
      });
      expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'clears grace timers when POSIX process group exits promptly on SIGTERM',
    async () => {
      const child = makeUnresponsiveChild(43211);
      h.spawn.mockReturnValue(child);
      const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      const result = runShellCommand({ cmdLine: 'sleep 60; true', cwd: '/tmp' });
      await Promise.resolve();
      child.stdout.emit('data', Buffer.from('started\n'));

      await vi.advanceTimersByTimeAsync(30_000);
      expect(processKillSpy).toHaveBeenCalledWith(-43211, 'SIGTERM');

      child.emit('close', 0);
      await expect(result).resolves.toMatchObject({
        exitCode: -1,
        timedOut: true,
        stdout: 'started\n',
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.killProcessTree).not.toHaveBeenCalled();
      expect(child.stdout.destroy).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not signal a process-group PID after the spawned leader has already exited',
    async () => {
      const child = makeUnresponsiveChild(43212);
      h.spawn.mockReturnValue(child);
      const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      const result = runShellCommand({ cmdLine: 'launcher-exits-early', cwd: '/tmp' });
      await Promise.resolve();
      child.stdout.emit('data', Buffer.from('started\n'));
      child.emit('exit', 0, null);

      await vi.advanceTimersByTimeAsync(35_500);
      await expect(result).resolves.toMatchObject({
        exitCode: -1,
        timedOut: true,
        stdout: 'started\n',
      });

      expect(processKillSpy).not.toHaveBeenCalled();
      expect(h.killProcessTree).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    },
  );

  it('uses killProcessTree directly on win32 without detached mode and avoids duplicate kills', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const child = makeUnresponsiveChild(54321);
      h.spawn.mockReturnValue(child);
      h.killProcessTree.mockImplementation((_pid, _child, onSettled) => {
        onSettled?.(true);
      });

      const result = runShellCommand({ cmdLine: 'ping -n 60 127.0.0.1', cwd: 'C:\\temp' });
      await Promise.resolve();

      expect(h.spawn).toHaveBeenCalledWith(
        'chcp 65001 >nul && ping -n 60 127.0.0.1',
        expect.objectContaining({
          shell: true,
          windowsHide: true,
        }),
      );
      expect(h.spawn.mock.calls[0]?.[1]).not.toHaveProperty('detached');

      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.killProcessTree).toHaveBeenCalledTimes(1);
      expect(h.killProcessTree).toHaveBeenCalledWith(54321, child, expect.any(Function));
      expect(child.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toMatchObject({
        exitCode: -1,
        timedOut: true,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.killProcessTree).toHaveBeenCalledTimes(1);
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    }
  });
});
