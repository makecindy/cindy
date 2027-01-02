import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { killProcessTree, observeProcess, ownProcess } from '../proc-util';

type FakeChild = EventEmitter & {
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: string | null;
};

function fakeProcess(alive = true): FakeChild {
  const proc = new EventEmitter() as FakeChild;
  proc.kill = vi.fn();
  proc.exitCode = alive ? null : 0;
  proc.signalCode = null;
  return proc;
}

type FakeKiller = EventEmitter & {
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
};

function fakeKiller(): FakeKiller {
  const killer = new EventEmitter() as FakeKiller;
  killer.kill = vi.fn();
  killer.unref = vi.fn();
  return killer;
}

describe('killProcessTree win32 PID identity safety', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    spawnMock.mockReset();
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('reports identity-bound termination as unconfirmed and permits retry', async () => {
    const child = Object.assign(fakeProcess(), { pid: 123 });
    const owner = ownProcess(child as unknown as ChildProcess, {
      requireWindowsIdentityBoundTermination: true,
      requireTreeConfirmation: true,
    });
    expect(await owner.terminate(100)).toBe(false);
    expect(await owner.terminate(100)).toBe(false);
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(owner.treeConfirmed).toBe(false);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds observation even when taskkill never reports completion', async () => {
    const killer = new EventEmitter();
    spawnMock.mockReturnValue(killer);
    const child = Object.assign(fakeProcess(), { pid: 123 });
    const lifecycle = observeProcess(child as unknown as ChildProcess, 1_000);
    lifecycle.killTree();
    expect(spawnMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(lifecycle.completion).resolves.toEqual({ kind: 'kill-timeout', code: null });
    expect(child.exitCode).toBeNull();
    killer.emit('exit', 0);
    child.emit('close', null, 'SIGKILL');
    await expect(lifecycle.completion).resolves.toEqual({ kind: 'kill-timeout', code: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('普通模式重试三次成功，不回落直接 kill', async () => {
    const killers = [new EventEmitter(), new EventEmitter(), new EventEmitter()];
    spawnMock
      .mockImplementationOnce(() => killers[0])
      .mockImplementationOnce(() => killers[1])
      .mockImplementationOnce(() => killers[2]);
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    killers[0].emit('exit', 1);
    await vi.advanceTimersByTimeAsync(150);
    killers[1].emit('exit', 1);
    await vi.advanceTimersByTimeAsync(150);
    killers[2].emit('exit', 0);

    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock.mock.calls.every(([command]) => command === 'taskkill')).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(true);
  });

  it('普通模式重试耗尽后只 kill Node 直接子进程', async () => {
    const killers = [new EventEmitter(), new EventEmitter(), new EventEmitter()];
    spawnMock
      .mockImplementationOnce(() => killers[0])
      .mockImplementationOnce(() => killers[1])
      .mockImplementationOnce(() => killers[2]);
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    killers[0].emit('exit', 1);
    await vi.advanceTimersByTimeAsync(150);
    killers[1].emit('exit', 1);
    await vi.advanceTimersByTimeAsync(150);
    killers[2].emit('exit', 1);

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock.mock.calls.every(([command]) => command === 'taskkill')).toBe(true);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(false);
  });

  it('普通模式重试间隙父进程退出，不再向可复用 PID 发 taskkill', async () => {
    const killer = new EventEmitter();
    spawnMock.mockImplementationOnce(() => killer);
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    killer.emit('exit', 1);
    child.exitCode = 0;
    await vi.advanceTimersByTimeAsync(150);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(false);
  });

  it.each(['already-exited', 'exit-during-failure', 'spawn-throws'])(
    'reports unconfirmed tree termination for %s', (scenario) => {
      const child = fakeProcess(scenario !== 'already-exited');
      const killer = new EventEmitter();
      spawnMock.mockImplementation(() => {
        if (scenario === 'spawn-throws') throw new Error('spawn failed');
        return killer;
      });
      const onSettled = vi.fn();
      killProcessTree(123, child as unknown as ChildProcess, onSettled);
      if (scenario === 'exit-during-failure') {
        child.exitCode = 0;
        killer.emit('error', new Error('taskkill failed'));
        killer.emit('exit', 1);
      }
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(false);
    },
  );

  it('严格模式只终止原始 ChildProcess 句柄，不向裸 PID 发 taskkill 并保持 fail closed', () => {
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled, {
      requireWindowsIdentityBoundTermination: true,
    });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(onSettled).not.toHaveBeenCalled();

    child.exitCode = 1;
    child.emit('exit', 1);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('严格模式入口发现原始子进程已退出时不查询、不 kill、不 settle', () => {
    const child = fakeProcess(false);
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled, {
      requireWindowsIdentityBoundTermination: true,
    });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('spawns taskkill with stdio ignored and windowsHide enabled', () => {
    const killer = fakeKiller();
    spawnMock
      .mockImplementationOnce(() => killer)
      .mockImplementation(() => {
        throw new Error('unexpected taskkill spawn');
      });
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);

    expect(spawnMock).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '123', '/T', '/F'],
      expect.objectContaining({ windowsHide: true, stdio: 'ignore' }),
    );
    expect(killer.unref).toHaveBeenCalledOnce();
    killer.emit('exit', 0);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('terminates a hung taskkill attempt after timeout, falls back to direct kill, and settles once', async () => {
    const killer = fakeKiller();
    spawnMock
      .mockImplementationOnce(() => killer)
      .mockImplementation(() => {
        throw new Error('unexpected taskkill retry after timeout');
      });
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(killer.kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(killer.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    killer.emit('error', new Error('terminated'));
    killer.emit('exit', null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('does not kill direct child when child exited before hung taskkill times out', async () => {
    const killer = fakeKiller();
    spawnMock
      .mockImplementationOnce(() => killer)
      .mockImplementation(() => {
        throw new Error('unexpected taskkill retry after timeout');
      });
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    child.exitCode = 0;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(killer.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('aborts retries when a subsequent taskkill attempt hangs past timeout', async () => {
    const first = fakeKiller();
    const second = fakeKiller();
    spawnMock
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second)
      .mockImplementation(() => {
        throw new Error('unexpected third taskkill after retry timeout');
      });
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    first.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(150);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(false);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('clears the attempt timeout once taskkill exits successfully', async () => {
    const killer = fakeKiller();
    spawnMock
      .mockImplementationOnce(() => killer)
      .mockImplementation(() => {
        throw new Error('unexpected taskkill spawn');
      });
    const child = fakeProcess();
    const onSettled = vi.fn();

    killProcessTree(123, child as unknown as ChildProcess, onSettled);
    killer.emit('exit', 0);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(killer.kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(true);
  });
});
