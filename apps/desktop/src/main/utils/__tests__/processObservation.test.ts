import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { observeChildProcess, ownChildProcess } from '../process-observation';

function fakeChild(pid?: number) {
  return Object.assign(new EventEmitter(), { pid });
}

describe('ownChildProcess', () => {
  it('retains a failed spawn until the scope is observed empty', async () => {
    const child = fakeChild();
    let empty = false;
    const onError = vi.fn();
    const onExit = vi.fn();
    const owner = ownChildProcess(child as unknown as ChildProcess, {
      scopeEmpty: () => empty, terminate: settled => settled(true), onError, onExit,
    });
    const error = new Error('launcher failed');
    child.emit('error', error);
    expect(await owner.physicalCompletion).toEqual({ kind: 'spawn-failure', error });
    expect(await owner.completion).toEqual({ kind: 'error', code: null, spawnError: error.message });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, true);
    expect(await owner.terminate(100)).toBe(false);
    expect(owner.treeConfirmed).toBe(false);
    expect(await owner.waitForRelease(0)).toBeUndefined();
    child.emit('exit', 1, null);
    expect(onExit).toHaveBeenCalledExactlyOnceWith({ code: 1, signal: null });
    expect(await owner.completion).toEqual({ kind: 'error', code: null, spawnError: error.message });
    empty = true;
    owner.checkScopeRelease();
    expect(await owner.ownershipReleased).toBe(true);
    expect(owner.treeConfirmed).toBe(true);
    child.emit('close', 1, null);
  });

  it('deduplicates failed-spawn termination across budgets and releases on confirmed callback', async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      let callback!: (confirmed: boolean) => void;
      const terminate = vi.fn((settled: (confirmed: boolean) => void) => { callback = settled; });
      const owner = ownChildProcess(child as unknown as ChildProcess, { terminate, requireTreeConfirmation: true });
      child.emit('error', new Error('launcher failed'));
      const first = owner.terminate(50);
      const second = owner.terminate(100);
      await vi.advanceTimersByTimeAsync(50);
      expect(await first).toBe(false);
      expect(owner.treeConfirmed).toBe(false);
      expect(terminate).toHaveBeenCalledOnce();
      callback(true);
      expect(await second).toBe(true);
      expect(await owner.ownershipReleased).toBe(true);
      expect(owner.treeConfirmed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      child.emit('close', 1, null);
    } finally { vi.useRealTimers(); }
  });

  it('immediately releases an unscoped failed spawn', async () => {
    const child = fakeChild();
    const terminate = vi.fn();
    const owner = ownChildProcess(child as unknown as ChildProcess, { terminate });
    child.emit('error', new Error('spawn failed'));
    expect(await owner.completion).toEqual({ kind: 'error', code: null, spawnError: 'spawn failed' });
    expect(await owner.ownershipReleased).toBe(true);
    expect(owner.treeConfirmed).toBe(true);
    expect(await owner.terminate(100)).toBe(true);
    expect(terminate).not.toHaveBeenCalled();
    child.emit('close', 1, null);
  });

  it('requires scope evidence even after root exit and successful termination request', async () => {
    const child = fakeChild(123);
    let empty = false;
    const scopeEmpty = vi.fn(() => empty);
    const owner = ownChildProcess(child as unknown as ChildProcess, {
      scopeEmpty, terminate: settled => settled(true),
    });
    child.emit('exit', 0, null);
    await owner.physicalCompletion;
    expect(scopeEmpty).toHaveBeenCalled();
    expect(await owner.terminate(100)).toBe(false);
    expect(owner.treeConfirmed).toBe(false);
    expect(await owner.waitForRelease(0)).toBeUndefined();
    empty = true;
    owner.checkScopeRelease();
    expect(await owner.ownershipReleased).toBe(true);
    expect(owner.treeConfirmed).toBe(true);
  });

  it('deduplicates pending attempts across deadlines and retries an unconfirmed result', async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild(123);
      const callbacks: Array<(confirmed: boolean) => void> = [];
      const terminate = vi.fn((settled: (confirmed: boolean) => void) => { callbacks.push(settled); });
      const owner = ownChildProcess(child as unknown as ChildProcess, { terminate, requireTreeConfirmation: true });
      const first = owner.terminate(100);
      const second = owner.terminate(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await first).toBe(false);
      expect(await second).toBe(false);
      expect(terminate).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      const pending = owner.terminate(100);
      callbacks[0](false);
      expect(await pending).toBe(false);
      child.emit('exit', 0, null);
      const release = owner.waitForRelease(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await release).toBeUndefined();
      const retry = owner.terminate(100);
      expect(terminate).toHaveBeenCalledTimes(2);
      callbacks[1](true);
      expect(await retry).toBe(true);
      expect(await owner.ownershipReleased).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      child.emit('close', 0, null);
    } finally { vi.useRealTimers(); }
  });

  it('bounds output drain independently of exit and destroys streams once', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(fakeChild(123), {
        stdin: { destroy: vi.fn() }, stdout: { destroy: vi.fn() }, stderr: { destroy: vi.fn() },
      });
      const owner = ownChildProcess(child as unknown as ChildProcess, { terminate: vi.fn() });
      const physical = owner.waitForPhysical(100);
      child.emit('exit', 0, null);
      expect(await physical).toEqual({ kind: 'exit', code: 0, signal: null });
      const drain = owner.drain(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await drain).toBeUndefined();
      owner.cleanupStreams();
      for (const stream of [child.stdin, child.stdout, child.stderr]) expect(stream.destroy).toHaveBeenCalledOnce();
      child.emit('close', 0, null);
      expect(await owner.waitForOutput(100)).toEqual({ kind: 'close', code: 0, signal: null });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('observeChildProcess', () => {
  it('observes a real child and drains its output before completion', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("observed"); process.exitCode = 7'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const observation = observeChildProcess(child);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    try {
      expect(await observation.physicalCompletion).toEqual({ kind: 'exit', code: 7, signal: null });
      expect(await observation.completion).toEqual({ kind: 'close', code: 7, signal: null });
      expect(output).toBe('observed');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });

  it('observes real termination independently of the wait deadline', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const observation = observeChildProcess(child);
    try {
      observation.boundCompletion(2000, () => { child.kill('SIGKILL'); });
      const physical = await observation.physicalCompletion;
      expect(physical.kind).toBe('exit');
      expect((await observation.completion).kind).toBe('close');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });

  it('records late exit without changing bounded completion', async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild(123);
      const onExit = vi.fn();
      const terminate = vi.fn();
      const observation = observeChildProcess(child as unknown as ChildProcess, { onExit });
      const physicallyCompleted = vi.fn();
      void observation.physicalCompletion.then(physicallyCompleted);
      observation.boundCompletion(100, terminate);
      observation.boundCompletion(100, terminate);
      await vi.advanceTimersByTimeAsync(100);
      expect(terminate).toHaveBeenCalledOnce();
      expect(observation.exit).toBeUndefined();
      expect(await observation.completion).toEqual({ kind: 'kill-timeout', code: null });
      expect(observation.close).toBeUndefined();
      expect(physicallyCompleted).not.toHaveBeenCalled();
      observation.boundCompletion(100, terminate);
      expect(terminate).toHaveBeenCalledTimes(2);
      child.emit('exit', null, 'SIGKILL');
      expect(await observation.physicalCompletion).toEqual({ kind: 'exit', code: null, signal: 'SIGKILL' });
      observation.boundCompletion(100, terminate);
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(observation.close).toBeUndefined();
      child.emit('close', null, 'SIGKILL');
      expect(observation.close).toEqual({ code: null, signal: 'SIGKILL' });
      expect(observation.exit).toEqual({ code: null, signal: 'SIGKILL' });
      expect(onExit).toHaveBeenCalledExactlyOnceWith(observation.exit);
      expect(await observation.completion).toEqual({ kind: 'kill-timeout', code: null });
      expect(child.listenerCount('error')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the wait deadline active after a post-spawn error', async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild(123);
      const observation = observeChildProcess(child as unknown as ChildProcess);
      const terminate = vi.fn();
      observation.boundCompletion(100, terminate);
      child.emit('error', new Error('kill failed'));
      expect(observation.spawnFailed).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(await observation.completion).toEqual({ kind: 'kill-timeout', code: null });
      expect(observation.exit).toBeUndefined();
      expect(observation.close).toBeUndefined();
      observation.boundCompletion(100, terminate);
      expect(terminate).toHaveBeenCalledTimes(2);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records exit before stdio closes without completing early', async () => {
    const child = fakeChild(123);
    const observation = observeChildProcess(child as unknown as ChildProcess);
    const completed = vi.fn();
    void observation.completion.then(completed);
    child.emit('exit', 0, null);
    await Promise.resolve();
    expect(observation.exit).toEqual({ code: 0, signal: null });
    expect(completed).not.toHaveBeenCalled();
    child.emit('close', 0, null);
    expect(await observation.completion).toEqual({ kind: 'close', code: 0, signal: null });
  });

  it.each([undefined, 123])('distinguishes spawn failure from post-spawn error (pid %s)', async (pid) => {
    const child = fakeChild(pid);
    const onError = vi.fn();
    const observation = observeChildProcess(child as unknown as ChildProcess, { onError });
    const error = new Error('process error');
    child.emit('error', error);
    expect(observation.spawnFailed).toBe(pid === undefined);
    expect(observation.exit).toBeUndefined();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, pid === undefined);
    if (pid === undefined) {
      expect(await observation.completion).toEqual({ kind: 'error', code: null, spawnError: 'process error' });
      expect(await observation.physicalCompletion).toEqual({ kind: 'spawn-failure', error });
    } else {
      const completed = vi.fn();
      void observation.completion.then(completed);
      await Promise.resolve();
      expect(completed).not.toHaveBeenCalled();
      const physicallyCompleted = vi.fn();
      void observation.physicalCompletion.then(physicallyCompleted);
      await Promise.resolve();
      expect(physicallyCompleted).not.toHaveBeenCalled();
      child.emit('exit', 1, null);
      expect(observation.exit).toEqual({ code: 1, signal: null });
      expect(await observation.physicalCompletion).toEqual({ kind: 'exit', code: 1, signal: null });
    }
    child.emit('close', 1, null);
    if (pid !== undefined) expect(await observation.completion).toEqual({ kind: 'close', code: 1, signal: null });
    expect(child.listenerCount('error')).toBe(0);
  });
});
