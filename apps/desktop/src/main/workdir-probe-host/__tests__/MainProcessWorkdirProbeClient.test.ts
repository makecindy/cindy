import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MainProcessWorkdirProbeClient,
  type MainProcessWorkdirProbeFs,
} from '../MainProcessWorkdirProbeClient.js';

const log = { info: vi.fn(), warn: vi.fn() };

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('MainProcessWorkdirProbeClient', () => {
  it('performs directory operations asynchronously in the main process', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-main-probe-'));
    const client = new MainProcessWorkdirProbeClient({ log });
    try {
      await expect(client.probe(root, root, 1_000)).resolves.toMatchObject({
        ok: true,
        isDirectory: true,
      });
      await expect(
        client.probe(path.join(root, 'created'), `${root}/created`, 1_000, 'mkdir'),
      ).resolves.toEqual({ ok: true, isDirectory: true });
      await expect(
        client.probe(path.join(root, 'created'), `${root}/created`, 1_000, 'realpath'),
      ).resolves.toMatchObject({ ok: true, path: await fs.realpath(path.join(root, 'created')) });
      await expect(
        client.probe(path.join(root, 'created '), `${root}/created `, 1_000, 'similar'),
      ).resolves.toMatchObject({ ok: true, path: path.join(root, 'created') });
      await expect(
        client.probe(path.join(root, 'missing'), `${root}/missing`, 1_000),
      ).resolves.toEqual({ ok: false, code: 'ENOENT' });
    } finally {
      client.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed at the deadline while keeping in-flight I/O bounded', async () => {
    vi.useFakeTimers();
    let resolveSlow!: (value: { isDirectory(): boolean }) => void;
    let active = 0;
    let maxActive = 0;
    const slow = new Promise<{ isDirectory(): boolean }>((resolve) => {
      resolveSlow = resolve;
    });
    const fsMock: MainProcessWorkdirProbeFs = {
      stat: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          return await slow;
        } finally {
          active -= 1;
        }
      },
      mkdir: async () => undefined,
      realpath: async (dir) => dir,
      readdir: async () => [],
    };
    const client = new MainProcessWorkdirProbeClient({ log, fs: fsMock, maxInFlight: 1 });
    const first = client.probe('/slow/a', '/slow/a', 20).catch((error) => error);
    const second = client.probe('/slow/b', '/slow/b', 100).catch((error) => error);

    await vi.advanceTimersByTimeAsync(20);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    expect(maxActive).toBe(1);
    await vi.advanceTimersByTimeAsync(80);
    await expect(second).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });

    resolveSlow({ isDirectory: () => true });
    await vi.runAllTimersAsync();
    expect(maxActive).toBe(1);
    client.dispose();
  });

  it('keeps a timed-out path single-flighted until its filesystem operation settles', async () => {
    vi.useFakeTimers();
    let resolveSlow!: (value: { isDirectory(): boolean }) => void;
    let calls = 0;
    const slow = new Promise<{ isDirectory(): boolean }>((resolve) => {
      resolveSlow = resolve;
    });
    const fsMock: MainProcessWorkdirProbeFs = {
      stat: async () => {
        calls += 1;
        return slow;
      },
      mkdir: async () => undefined,
      realpath: async (dir) => dir,
      readdir: async () => [],
    };
    const client = new MainProcessWorkdirProbeClient({ log, fs: fsMock });
    const first = client.probe('/slow', '/slow', 20);
    const firstError = first.catch((error) => error);

    await vi.advanceTimersByTimeAsync(20);
    await expect(firstError).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    const retryWhileIoPending = client.probe('/slow', '/slow', 100);
    const retryWhileIoPendingError = retryWhileIoPending.catch((error) => error);
    expect(retryWhileIoPending).not.toBe(first);
    const settled = vi.fn();
    void retryWhileIoPendingError.then(settled);
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(retryWhileIoPendingError).resolves.toMatchObject({
      code: 'WORKDIR_PROBE_TIMEOUT',
    });

    resolveSlow({ isDirectory: () => true });
    await vi.runAllTimersAsync();
    expect(log.warn).toHaveBeenCalledTimes(1);
    const retryAfterIoSettles = client.probe('/slow', '/slow', 100);
    expect(retryAfterIoSettles).not.toBe(first);
    expect(calls).toBe(2);
    await expect(retryAfterIoSettles).resolves.toMatchObject({ ok: true, isDirectory: true });
    client.dispose();
  });

  it('accepts a new probe caller after all previous callers expired while stat was running', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(async () => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const first = client.probe('/slow', '/slow', 20).catch((error) => error);
    await vi.advanceTimersByTimeAsync(25);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });

    const retry = client.probe('/slow', '/slow', 100);
    const result = retry.catch((error) => error);
    await vi.advanceTimersByTimeAsync(90);
    slow.resolve({ isDirectory: () => true });
    await expect(result).resolves.toMatchObject({ ok: true, isDirectory: true });
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
    expect(log.warn).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('lets a realpath caller wait for the original read after the previous caller timed out', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<string>();
    const realpath = vi.fn(async () => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat: async () => ({ isDirectory: () => true }), mkdir: async () => undefined, realpath, readdir: async () => [] },
    });
    const rawFirst = client.probe('/slow', '/slow', 20, 'realpath');
    const first = rawFirst.catch((error) => error);
    await vi.advanceTimersByTimeAsync(20);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });

    const retry = client.probe('/slow', '/slow', 100, 'realpath');
    const retryResult = retry.catch((error) => error);
    expect(retry).not.toBe(rawFirst);
    let settled = false;
    void retryResult.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);

    slow.resolve('/resolved');
    await expect(retryResult).resolves.toMatchObject({ ok: true, path: '/resolved' });
    expect(realpath).toHaveBeenCalledExactlyOnceWith('/slow');
    client.dispose();
  });

  it('waits for the same directory listing after an earlier similar-name search timed out', async () => {
    vi.useFakeTimers();
    const listing = Promise.withResolvers<string[]>();
    const readdir = vi.fn(async () => listing.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat: async () => ({ isDirectory: () => true }), mkdir: async () => undefined, realpath: async dir => dir, readdir },
    });
    const dir = path.join('/projects', 'notes ');
    try {
      const first = client.probe(dir, dir, 20, 'similar').catch(error => error);
      await vi.advanceTimersByTimeAsync(20);
      await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      const retry = client.probe(dir, dir, 100, 'similar');
      listing.resolve(['notes']);
      await expect(retry).resolves.toEqual({ ok: true, isDirectory: false, path: path.join('/projects', 'notes') });
      expect(readdir).toHaveBeenCalledExactlyOnceWith(path.dirname(dir));
    } finally {
      listing.resolve([]);
      client.dispose();
    }
  });

  it.each(['realpath', 'similar'] as const)('expires an overdue %s caller before dispatching its result', async kind => {
    vi.useFakeTimers();
    const read = Promise.withResolvers<void>();
    const realpath = vi.fn(async () => { await read.promise; return '/resolved'; });
    const readdir = vi.fn(async () => { await read.promise; return ['Notes']; });
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat: async () => ({ isDirectory: () => true }), mkdir: async () => undefined, realpath, readdir },
    });
    try {
      const slow = client.probe('/notes', '/notes', 100, kind);
      const fast = client.probe('/notes', '/notes', 20, kind).catch(error => error);
      vi.setSystemTime(Date.now() + 21);
      read.resolve();
      await expect(fast).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      await expect(slow).resolves.toMatchObject({ ok: true, path: kind === 'realpath' ? '/resolved' : path.join('/', 'Notes') });
      expect(kind === 'realpath' ? realpath : readdir).toHaveBeenCalledOnce();
    } finally {
      read.resolve();
      client.dispose();
    }
  });

  it('keeps a later caller alive after the first probe caller times out', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(async () => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const first = client.probe('/slow', '/slow', 20).catch((error) => error);
    const later = client.probe('/slow', '/slow', 100);

    await vi.advanceTimersByTimeAsync(20);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    slow.resolve({ isDirectory: () => true });
    await expect(later).resolves.toMatchObject({ ok: true, isDirectory: true });
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
    expect(log.warn).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('times out a late short-budget probe caller without ending a longer first caller', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(async () => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const first = client.probe('/slow', '/slow', 100);
    const later = client.probe('/slow', '/slow', 20).catch((error) => error);
    let laterSettled = false;
    void later.then(() => { laterSettled = true; });

    await vi.advanceTimersByTimeAsync(20);
    expect(laterSettled).toBe(true);
    await expect(later).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    slow.resolve({ isDirectory: () => true });
    await expect(first).resolves.toMatchObject({ ok: true, isDirectory: true });
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
    expect(log.warn).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('times out a new caller when a late shared failure settles after its deadline', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(() => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const first = client.probe('/slow', '/slow', 20).catch((error) => error);
    const second = client.probe('/slow', '/slow', 40).catch((error) => error);
    await vi.advanceTimersByTimeAsync(40);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    await expect(second).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });

    const retry = client.probe('/slow', '/slow', 50).catch((error) => error);
    await vi.advanceTimersByTimeAsync(10);
    vi.setSystemTime(Date.now() + 45);
    slow.reject(new Error('late failure'));
    await expect(retry).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    expect(stat).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('times out the short caller and keeps the original failure for the long caller when a paused loop fails a shared stat', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(() => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const short = client.probe('/slow', '/slow', 20).catch((error) => error);
    const long = client.probe('/slow', '/slow', 200).catch((error) => error);
    await vi.advanceTimersByTimeAsync(5);
    vi.setSystemTime(Date.now() + 25);
    slow.reject(Object.assign(new Error('disk failure'), { code: 'EIO' }));
    await expect(short).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    await expect(long).resolves.toEqual({ ok: false, code: 'EIO' });
    expect(stat).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('shares a queued stat without spending the second budget before it joins', async () => {
    vi.useFakeTimers();
    const slot = Promise.withResolvers<void>();
    const stat = vi.fn(async () => ({ isDirectory: () => true }));
    const client = new MainProcessWorkdirProbeClient({
      log, maxInFlight: 1,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const occupying = client.runBounded('/other', 'other', 100, () => slot.promise);
    const first = client.probe('/slow', '/slow', 50).catch((error) => error);
    await vi.advanceTimersByTimeAsync(30);
    const later = client.probe('/slow', '/slow', 50);
    await vi.advanceTimersByTimeAsync(25);
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    expect(stat).not.toHaveBeenCalled();
    slot.resolve();
    await occupying;
    await expect(later).resolves.toMatchObject({ ok: true, isDirectory: true });
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
    expect(log.warn).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('drops an expired batch before dispatch and permits a new probe for the same path', async () => {
    vi.useFakeTimers();
    const slot = Promise.withResolvers<void>();
    const stat = vi.fn(async () => ({ isDirectory: () => true }));
    const client = new MainProcessWorkdirProbeClient({
      log, maxInFlight: 1, maxQueued: 1,
      fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const occupying = client.runBounded('/other', 'other', 100, () => slot.promise);
    const first = client.probe('/slow', '/slow', 15).catch((error) => error);
    const second = client.probe('/slow', '/slow', 30).catch((error) => error);
    vi.setSystemTime(Date.now() + 40);
    slot.resolve();
    await occupying;
    for (const call of [first, second]) {
      await expect(call).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    }
    expect(stat).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    await expect(client.probe('/slow', '/slow', 50)).resolves.toMatchObject({ ok: true });
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
    client.dispose();
  });

  it('settles all remaining callers on disposal even after the first deadline', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const stat = vi.fn(() => slow.promise);
    const client = new MainProcessWorkdirProbeClient({
      log, fs: { stat, mkdir: async () => undefined, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const first = client.probe('/slow', '/slow', 20).catch((error) => error);
    const second = client.probe('/slow', '/slow', 80).catch((error) => error);
    await vi.advanceTimersByTimeAsync(25);
    const third = client.probe('/slow', '/slow', 80).catch((error) => error);
    client.dispose();
    await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    for (const call of [second, third]) {
      await expect(call).resolves.toMatchObject({ code: 'WORKDIR_PROBE_UNAVAILABLE' });
    }
    expect(vi.getTimerCount()).toBe(0);
    slow.resolve({ isDirectory: () => true });
    await vi.runAllTimersAsync();
    expect(stat).toHaveBeenCalledExactlyOnceWith('/slow');
  });

  it('does not dispatch a queued guarded mkdir after its deadline when the event loop catches up', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ isDirectory(): boolean }>();
    const mkdir = vi.fn(async () => undefined);
    const client = new MainProcessWorkdirProbeClient({
      log,
      maxInFlight: 1,
      fs: { stat: async () => slow.promise, mkdir, realpath: async (dir) => dir, readdir: async () => [] },
    });
    const blocker = client.probe('/busy', '/busy', 1_000);
    const expiredMkdir = client.probe('/target', '/target', 20, 'mkdir', () => true).catch((error) => error);
    vi.setSystemTime(Date.now() + 30);

    slow.resolve({ isDirectory: () => true });
    await expect(blocker).resolves.toMatchObject({ ok: true, isDirectory: true });
    await expect(expiredMkdir).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
    expect(mkdir).not.toHaveBeenCalled();
    client.dispose();
  });

  it('rejects active probes immediately when disposed while letting I/O settle', async () => {
    let resolveSlow!: (value: { isDirectory(): boolean }) => void;
    const slow = new Promise<{ isDirectory(): boolean }>((resolve) => {
      resolveSlow = resolve;
    });
    const fsMock: MainProcessWorkdirProbeFs = {
      stat: async () => slow,
      mkdir: async () => undefined,
      realpath: async (dir) => dir,
      readdir: async () => [],
    };
    const client = new MainProcessWorkdirProbeClient({ log, fs: fsMock });
    const probe = client.probe('/slow', '/slow', 5_000).catch((error) => error);

    await Promise.resolve();
    client.dispose();
    await expect(probe).resolves.toMatchObject({ code: 'WORKDIR_PROBE_UNAVAILABLE' });
    await expect(client.probe('/slow', '/slow', 5_000)).rejects.toMatchObject({
      code: 'WORKDIR_PROBE_UNAVAILABLE',
    });

    resolveSlow({ isDirectory: () => true });
    await Promise.resolve();
  });

  it('keeps guarded writes independent while preserving the shared I/O limit', async () => {
    const slot = Promise.withResolvers<{ isDirectory(): boolean }>();
    const mkdir = vi.fn(async () => {});
    const client = new MainProcessWorkdirProbeClient({
      log, maxInFlight: 1,
      fs: { stat: () => slot.promise, mkdir, realpath: async (dir) => dir, readdir: async () => [] },
    });
    let current = true;
    const blocker = client.probe('/busy', '/busy', 5_000);
    const stale = client.probe('/project', '/project', 5_000, 'mkdir', () => current);
    current = false;
    const replacement = client.probe('/project', '/project', 5_000, 'mkdir', () => true);
    try {
      expect(mkdir).not.toHaveBeenCalled();
      slot.resolve({ isDirectory: () => true });
      await expect(stale).resolves.toEqual({ ok: false, code: 'WORKDIR_PROBE_UNAVAILABLE' });
      await expect(replacement).resolves.toEqual({ ok: true, isDirectory: true });
      expect(mkdir).toHaveBeenCalledExactlyOnceWith('/project');
    } finally {
      slot.resolve({ isDirectory: () => true });
      client.dispose();
      await blocker;
    }
  });

  it('bounds runBounded concurrency and retains a timed-out slot until I/O settles', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<string>();
    let active = 0;
    let maxActive = 0;
    let secondStarted = false;
    const client = new MainProcessWorkdirProbeClient({ log, maxInFlight: 1 });
    try {
      const first = client
        .runBounded('/slow/a', 'check:/slow/a', 20, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            return await slow.promise;
          } finally {
            active -= 1;
          }
        })
        .catch((error) => error);
      const second = client.runBounded('/slow/b', 'check:/slow/b', 1_000, async () => {
        secondStarted = true;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          return 'ok';
        } finally {
          active -= 1;
        }
      });

      await vi.advanceTimersByTimeAsync(20);
      await expect(first).resolves.toMatchObject({ code: 'WORKDIR_PROBE_TIMEOUT' });
      expect(secondStarted).toBe(false);
      expect(maxActive).toBe(1);

      slow.resolve('late');
      await expect(second).resolves.toBe('ok');
      expect(secondStarted).toBe(true);
      expect(maxActive).toBe(1);
    } finally {
      slow.resolve('cleanup');
      client.dispose();
    }
  });
});
