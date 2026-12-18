import { describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { capAppend, killProcessTree, observeProcess, SchedulerProcessScope } from '../proc-util';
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
        await shutdown;
        expect(scope.hasChildren).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(terminate).toHaveBeenCalledTimes(3);
      owner.confirmTree();
      await owner.ownershipReleased;
      expect(scope.hasChildren).toBe(false);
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

  it('falls back to child.kill when pid is missing', () => {
    const kill = vi.fn();
    killProcessTree(undefined, { kill } as unknown as ChildProcess);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
