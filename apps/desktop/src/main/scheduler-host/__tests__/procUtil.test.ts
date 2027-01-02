import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { capAppend, killProcessTree, observeProcess, ownProcess, SchedulerProcessScope } from '../proc-util';
import { ownChildProcess } from '../../utils/process-observation';

describe('capAppend', () => {
  it('caps accumulated output at the given limit', () => {
    expect(capAppend('', 'abc', 5)).toBe('abc');
    expect(capAppend('abc', 'defg', 5)).toBe('abcde');
    expect(capAppend('abcde', 'x', 5)).toBe('abcde');
  });
});

describe('observeProcess', () => {
  it.each(['close', 'error', 'kill-timeout'] as const)('settles once on %s and clears the kill timer', async (kind) => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      const lifecycle = observeProcess(child as unknown as ChildProcess, 1_000);
      lifecycle.killTree();
      lifecycle.killTree();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      if (kind === 'close') child.emit('close', null, 'SIGKILL');
      if (kind === 'error') child.emit('error', new Error('spawn failed'));
      if (kind === 'kill-timeout') await vi.advanceTimersByTimeAsync(1_000);
      const result = await lifecycle.completion;
      expect(result).toEqual(kind === 'close'
        ? { kind, code: null, signal: 'SIGKILL' }
        : kind === 'error' ? { kind, code: null, spawnError: 'spawn failed' } : { kind, code: null });
      expect(vi.getTimerCount()).toBe(0);
      if (kind !== 'close') {
        child.emit('error', new Error('late error'));
        child.emit('close', 0, null);
      }
      expect(await lifecycle.completion).toBe(result);
      lifecycle.killTree();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.listenerCount('error')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SchedulerProcessScope', () => {
  it('retains a POSIX process group after root exit until the group is gone', async () => {
    vi.useFakeTimers();
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    let empty = false;
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0 && empty) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    try {
      const scope = new SchedulerProcessScope();
      const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn() });
      const owner = ownProcess(child as unknown as ChildProcess, { scoped: true });
      scope.track(owner);
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(scope.hasChildren).toBe(true);
      const shutdown = scope.shutdown(200);
      expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      empty = true;
      await vi.advanceTimersByTimeAsync(100);
      await shutdown;
      expect(scope.hasChildren).toBe(false);
      child.emit('close', 0, null);
    } finally {
      kill.mockRestore();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.useRealTimers();
    }
  });

  it('leaves unscoped POSIX owners dependent only on root exit', async () => {
    vi.useFakeTimers();
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn() });
      const owner = ownProcess(child as unknown as ChildProcess);
      child.emit('exit', 0, null);
      await owner.ownershipReleased;
      await vi.advanceTimersByTimeAsync(200);
      expect(kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);
    } finally {
      kill.mockRestore();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.useRealTimers();
    }
  });

  it('confirms POSIX termination when the opted-in group becomes empty', async () => {
    vi.useFakeTimers();
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    let empty = false;
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0 && empty) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    try {
      const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn() });
      const owner = ownProcess(child as unknown as ChildProcess, { scoped: true });
      const termination = owner.terminate(500);
      empty = true;
      await vi.advanceTimersByTimeAsync(100);
      await expect(termination).resolves.toBe(true);
      expect(owner.treeConfirmed).toBe(true);
      child.emit('exit', 0, null);
      await owner.ownershipReleased;
      child.emit('close', 0, null);
    } finally {
      kill.mockRestore();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.useRealTimers();
    }
  });

  it('tracks an injected scope after root exit and releases only when empty', async () => {
    vi.useFakeTimers();
    try {
      const scope = new SchedulerProcessScope();
      const child = Object.assign(new EventEmitter(), { pid: 123 });
      let empty = false;
      const terminate = vi.fn();
      const owner = ownProcess({ child: child as unknown as ChildProcess, scopeEmpty: () => empty, terminate });
      scope.track(owner);
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(scope.hasChildren).toBe(true);
      const shutdown = scope.shutdown(100);
      await vi.advanceTimersByTimeAsync(100);
      await shutdown;
      expect(scope.hasChildren).toBe(true);
      const retry = scope.shutdown(100);
      expect(terminate).toHaveBeenCalledTimes(2);
      empty = true;
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(scope.hasChildren).toBe(false);
      child.emit('close', 0, null);
    } finally { vi.useRealTimers(); }
  });

  it('retains strict ownership after exit and bounded shutdown until tree confirmation', async () => {
    vi.useFakeTimers();
    try {
      const scope = new SchedulerProcessScope();
      const child = Object.assign(new EventEmitter(), { pid: 123 });
      const terminate = vi.fn((settled: (confirmed: boolean) => void) => settled(false));
      const owner = ownChildProcess(child as unknown as ChildProcess, { terminate, requireTreeConfirmation: true });
      scope.track(owner);
      child.emit('exit', 0, null);
      for (let i = 0; i < 3; i++) {
        const shutdown = scope.shutdown(100);
        await vi.advanceTimersByTimeAsync(100);
        expect(await shutdown).toBe(false);
        expect(scope.hasChildren).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(terminate).toHaveBeenCalledTimes(3);
      owner.confirmTree();
      await owner.ownershipReleased;
      expect(scope.hasChildren).toBe(false);
      expect(await scope.shutdown(100)).toBe(true);
      child.emit('close', 0, null);
    } finally { vi.useRealTimers(); }
  });
});

describe('killProcessTree', () => {
  it.runIf(process.platform === 'win32')(
    'win32: taskkill 对不存在的 pid 失败后回落 child.kill(Greptile P1 回归)',
    async () => {
      const kill = vi.fn();
      const fakeChild = { pid: 4_294_000_111, kill } as unknown as ChildProcess;
      killProcessTree(4_294_000_111, fakeChild);
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('SIGKILL'), { timeout: 10_000 });
    },
    15_000,
  );

  it.runIf(process.platform === 'win32')(
    'win32: terminates a real child and grandchild tree via taskkill and settles true',
    async () => {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const grand = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });',
        'process.stdout.write(String(grand.pid) + "\\n");',
        'process.stdin.resume();',
      ].join(' ');
      const child = spawn(process.execPath, ['-e', parentScript], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      let grandchildPid: number | undefined;
      try {
        let buf = '';
        child.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
        });
        await vi.waitFor(() => {
          const nl = buf.indexOf('\n');
          expect(nl).toBeGreaterThan(0);
          grandchildPid = Number(buf.slice(0, nl).trim());
          expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
        }, { timeout: 5_000 });

        const settled = await new Promise<boolean>((resolve) => {
          killProcessTree(child.pid, child, resolve);
        });
        expect(settled).toBe(true);
        await vi.waitFor(() => {
          let alive = true;
          try {
            process.kill(grandchildPid!, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          }
          expect(alive).toBe(false);
        }, { timeout: 5_000 });
      } finally {
        try { child.kill('SIGKILL'); } catch {}
        if (grandchildPid) {
          try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
        }
      }
    },
    15_000,
  );

  it('falls back to child.kill when pid is missing', () => {
    const kill = vi.fn();
    killProcessTree(undefined, { kill } as unknown as ChildProcess);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
