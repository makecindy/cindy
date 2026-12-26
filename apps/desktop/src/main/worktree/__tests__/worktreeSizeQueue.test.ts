import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureWorktreeSize, preferredEstimate, WorktreeSizeQueue } from '../worktreeSizeQueue';
import { shareWorktreeProbeScan } from '../worktreeProbeDemand';
import { WorktreeProbeCache, WorktreeProbeQueue } from '../worktreeProbeQueue';

const estimate = { bytes: 42, approximate: false };

describe('worktree size measurements', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('serves the cache without waiting and serializes and deduplicates scans across callers', async () => {
    const completions: Array<() => void> = [];
    const firstMeasurementStarted = Promise.withResolvers<void>();
    const measure = vi.fn(() => new Promise<typeof estimate>((resolve) => {
      completions.push(() => resolve(estimate));
      firstMeasurementStarted.resolve();
    }));
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => false });
    expect(await Promise.all([
      queue.read('/a', '/a', 'background'),
      queue.read('/a', '/a', 'background'),
      queue.read('/b', '/b', 'background'),
    ])).toEqual([null, null, null]);
    await firstMeasurementStarted.promise;
    expect(measure).toHaveBeenCalledExactlyOnceWith('/a', 'background', expect.any(AbortSignal), expect.any(Function));
    completions[0]();
    await vi.advanceTimersByTimeAsync(250);
    expect(measure.mock.calls).toEqual([['/a', 'background', expect.any(AbortSignal), expect.any(Function)], ['/b', 'background', expect.any(AbortSignal), expect.any(Function)]]);
    expect(await queue.read('/a', '/a', 'background')).toMatchObject(estimate);
    expect(measure).toHaveBeenCalledTimes(2);
    completions[1]();
    await vi.advanceTimersByTimeAsync(250);
  });

  it('keeps manual requests in FIFO order and returns a snapshot immediately', async () => {
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => false });
    await queue.read('/a', '/a', 'background');
    await queue.read('/b', '/b', 'background');
    expect(await queue.read('/c', '/c', 'manual')).toBeNull();
    expect(measure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(measure.mock.calls).toEqual([['/a', 'background', expect.any(AbortSignal), expect.any(Function)], ['/b', 'background', expect.any(AbortSignal), expect.any(Function)], ['/c', 'manual', expect.any(AbortSignal), expect.any(Function)]]);
  });

  it('pauses background and explicit refreshes while the system is busy', async () => {
    let busy = true;
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => busy });
    await queue.read('/a', '/a', 'background');
    await queue.read('/b', '/b', 'manual');
    expect(measure).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(10_250);
    expect(measure.mock.calls).toEqual([['/a', 'background', expect.any(AbortSignal), expect.any(Function)], ['/b', 'manual', expect.any(AbortSignal), expect.any(Function)]]);
  });

  it('serves a stale estimate during manual refresh and drops it if the directory is replaced', async () => {
    let identity = 'a';
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async () => identity, measure, isBusy: () => false });
    await queue.read('/a', '/a', 'background');
    await vi.advanceTimersByTimeAsync(0);
    expect(await queue.read('/a', '/a', 'manual')).toMatchObject(estimate);
    expect(measure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(measure).toHaveBeenCalledTimes(2);
    identity = 'b';
    expect(await queue.read('/a', '/a', 'background')).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(measure).toHaveBeenCalledTimes(3);
  });

  it('shares the same slot between Git and disk measurements', async () => {
    const scheduler = new WorktreeProbeQueue(() => false);
    const sizes = new WorktreeSizeQueue({ identify: async () => 'identity', measure: async () => {
      order.push('du');
      return estimate;
    }, queue: scheduler });
    const git = new WorktreeProbeCache<number>(scheduler, 20 * 60_000, 60_000);
    const order: string[] = [];
    let releaseGit!: (value: number) => void;
    const probe = vi.fn(() => new Promise<number>(resolve => {
      order.push('git');
      releaseGit = resolve;
    }));
    expect(git.read('/a', 'identity', probe)).toBeNull();
    expect(await sizes.read('/a', '/a', 'manual')).toBeNull();
    expect(git.read('/a', 'identity', probe, { refresh: true })).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(order).toEqual(['git']);
    releaseGit(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(order).toEqual(['git', 'du']);
    expect(git.read('/a', 'identity', probe)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('reports pending cached reads without queuing work and measures a cold explicit removal with fallback', async () => {
    const du = vi.fn(async () => null);
    const walk = vi.fn(async () => estimate);
    const measure = vi.fn((directory: string, mode: Parameters<typeof measureWorktreeSize>[0]) =>
      measureWorktreeSize(mode, 'darwin', du, walk));
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => true });
    const onPending = vi.fn();
    expect(await queue.read('/cold', '/cold', 'cache-only', onPending)).toBeNull();
    expect(onPending).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
    await queue.read('/cold', '/cold', 'background');
    expect(await queue.read('/cold', '/cold', 'cache-only', onPending)).toBeNull();
    expect(onPending).toHaveBeenCalledOnce();
    expect(await queue.read('/cold', '/cold', 'before-removal')).toMatchObject(estimate);
    expect(measure).toHaveBeenCalledExactlyOnceWith('/cold', 'before-removal', undefined, undefined);
    expect(du).toHaveBeenCalledOnce();
    expect(walk).toHaveBeenCalledOnce();
  });

  it('replaces a complete size with a newer complete one but never with a partial quick scan', () => {
    const measured = { bytes: 90, approximate: false, measuredAt: 10 };
    expect(preferredEstimate(measured, { bytes: 95, approximate: false, measuredAt: 20 })?.bytes).toBe(95);
    expect(preferredEstimate(measured, { bytes: 6, approximate: true, measuredAt: 20 })).toBe(measured);
    expect(preferredEstimate(measured, { bytes: 80, approximate: false, measuredAt: 5 })).toBe(measured);
    expect(preferredEstimate(measured, null)).toBe(measured);
    expect(preferredEstimate(null, { bytes: 6, approximate: true, measuredAt: 20 })?.bytes).toBe(6);
  });

  it('measures Windows with the native listing, and walks only for quick and pre-removal reads', async () => {
    const native = vi.fn(async () => ({ bytes: 90, approximate: false }));
    const walk = vi.fn(async () => estimate);
    await expect(measureWorktreeSize('background', 'win32', native, walk)).resolves.toMatchObject({ bytes: 90 });
    expect(walk).not.toHaveBeenCalled();
    await measureWorktreeSize('quick', 'win32', native, walk);
    await measureWorktreeSize('before-removal', 'win32', native, walk);
    expect(native).toHaveBeenCalledTimes(1);
    expect(walk).toHaveBeenCalledTimes(2);
    await expect(measureWorktreeSize('background', 'win32', async () => null, walk)).resolves.toBeNull();
    expect(walk).toHaveBeenCalledTimes(2);
  });

  it('lets a visible request resume an interrupted scan at once but still backs off real failures', async () => {
    let result: typeof estimate | null = estimate;
    let release!: () => void;
    const measure = vi.fn((_directory: string, _mode: unknown, signal?: AbortSignal, onStart?: () => void) => {
      onStart?.();
      return new Promise<typeof estimate | null>(resolve => {
        release = () => resolve(result);
        signal?.addEventListener('abort', () => resolve(null));
      });
    });
    const queue = new WorktreeSizeQueue({ identify: async name => name, measure, isBusy: () => false });
    const read = (retry: boolean, signal = new AbortController().signal) =>
      queue.read('/a', '/a', 'background', undefined, signal, false, undefined, undefined, retry);
    const first = new AbortController();
    const interrupted = read(true, first.signal);
    await vi.advanceTimersByTimeAsync(0);
    first.abort();
    await expect(interrupted).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    await expect(read(false)).resolves.toBeNull();
    expect(measure).toHaveBeenCalledTimes(1);

    result = null;
    const failed = read(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(measure).toHaveBeenCalledTimes(2);
    release();
    await expect(failed).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    await expect(read(true)).resolves.toBeNull();
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('backs off longer each time a passive scan of the same directory is interrupted', async () => {
    let completes = false;
    const measure = vi.fn((_directory: string, _mode: unknown, signal?: AbortSignal, onStart?: () => void) => {
      onStart?.();
      if (completes) return Promise.resolve(estimate);
      return new Promise<typeof estimate | null>(resolve => { signal?.addEventListener('abort', () => resolve(null)); });
    });
    const queue = new WorktreeSizeQueue({ identify: async name => name, measure, isBusy: () => false });
    const glance = async () => {
      const view = new AbortController();
      const read = queue.read('/a', '/a', 'background', undefined, view.signal);
      await vi.advanceTimersByTimeAsync(0);
      view.abort();
      await read;
      await vi.advanceTimersByTimeAsync(250);
    };
    for (let visit = 0; visit < 60; visit += 1) {
      await glance();
      await vi.advanceTimersByTimeAsync(9_750);
    }
    expect(measure.mock.calls.length).toBeLessThanOrEqual(6);
    completes = true;
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await expect(queue.read('/a', '/a', 'background', undefined, new AbortController().signal)).resolves.toMatchObject(estimate);
  });

  it('spaces out passive scans that run out of time instead of rescanning a huge directory every few minutes', async () => {
    const measure = vi.fn((_directory: string, _mode: unknown, signal?: AbortSignal, onStart?: () => void) => {
      onStart?.();
      return new Promise<typeof estimate | null>(resolve => { signal?.addEventListener('abort', () => resolve(null)); });
    });
    const queue = new WorktreeSizeQueue({ identify: async name => name, measure, isBusy: () => false });
    for (let minute = 0; minute < 120; minute += 1) {
      const view = new AbortController();
      const read = queue.read('/huge', '/huge', 'background', undefined, view.signal);
      await vi.advanceTimersByTimeAsync(15_000);
      view.abort(new DOMException('Passive scan budget used', 'TimeoutError'));
      await read;
      await vi.advanceTimersByTimeAsync(45_000);
    }
    expect(measure.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it('bounds the shared backlog and revokes unopened work on closing a storage view', async () => {
    let busy = true;
    const queue = new WorktreeProbeQueue(() => busy);
    const closingView = new AbortController();
    const closedProbe = vi.fn(async () => 1);
    const closed = Array.from({ length: 16 }, () => queue.enqueue(closedProbe, closingView.signal));
    const otherProbe = vi.fn(async () => 2);
    await expect(queue.enqueue(otherProbe)).resolves.toBeNull();
    closingView.abort();
    await expect(Promise.all(closed)).resolves.toEqual(Array(16).fill(null));
    const other = queue.enqueue(otherProbe);
    busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(other).resolves.toBe(2);
    expect(closedProbe).not.toHaveBeenCalled();
    expect(otherProbe).toHaveBeenCalledOnce();
  });

  it('lets either subscriber close independently and backs off only an expired running probe', async () => {
    const queue = new WorktreeProbeQueue(() => false);
    const cache = new WorktreeProbeCache<number>(queue, 1000, 1000);
    const first = new AbortController();
    const second = new AbortController();
    let release!: (n: number) => void;
    const task = vi.fn((signal: AbortSignal, _admit: () => Promise<boolean>, markStarted: () => void) => new Promise<number>(resolve => {
      markStarted();
      release = resolve;
      signal.addEventListener('abort', () => resolve(0), { once: true });
    }));
    const a = cache.read('shared', 'first', task, { wait: true, signal: first.signal });
    const b = cache.read('shared', 'first', task, { wait: true, signal: second.signal });
    first.abort();
    await expect(a).resolves.toBeNull();
    release(4);
    await expect(b).resolves.toBe(4);
    const elapsed = new AbortController();
    const timed = cache.read('slow', 'first', task, { wait: true, signal: elapsed.signal });
    await vi.advanceTimersByTimeAsync(250);
    elapsed.abort(new DOMException('View budget expired', 'TimeoutError'));
    await expect(timed).resolves.toBeNull();
    await queue.whenIdle();
    expect(cache.wouldSchedule('slow', 'first', true)).toBe(false);
    const closed = new AbortController();
    const stopped = cache.read('closed', 'first', task, { wait: true, signal: closed.signal });
    await vi.advanceTimersByTimeAsync(250);
    closed.abort();
    await expect(stopped).resolves.toBeNull();
    await queue.whenIdle();
    expect(cache.wouldSchedule('closed', 'first')).toBe(true);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('keeps a shared scan alive for the other view and isolates a reopened or switched view', async () => {
    const popup = new AbortController();
    const settings = new AbortController();
    const reopen = new AbortController();
    const otherRepo = new AbortController();
    const complete = new Map<string, (value: number) => void>();
    const catalog = vi.fn((key: string, signal: AbortSignal) => new Promise<number>(resolve => {
      complete.set(key, resolve);
      signal.addEventListener('abort', () => resolve(-1), { once: true });
    }));
    const a = shareWorktreeProbeScan('repo-a', popup.signal, signal => catalog('first', signal));
    const b = shareWorktreeProbeScan('repo-a', settings.signal, signal => catalog('settings', signal));
    popup.abort();
    await expect(a).resolves.toBeNull();
    expect(catalog).toHaveBeenCalledTimes(1);
    const c = shareWorktreeProbeScan('repo-a', reopen.signal, signal => catalog('reopened', signal));
    reopen.abort();
    await expect(c).resolves.toBeNull();
    const d = shareWorktreeProbeScan('repo-b', otherRepo.signal, signal => catalog('other', signal));
    complete.get('other')?.(2);
    await expect(d).resolves.toBe(2);
    complete.get('first')?.(1);
    await expect(b).resolves.toBe(1);
    expect(catalog.mock.calls.map(([key]) => key)).toEqual(['first', 'other']);
  });

  it('publishes finished rows when a scan stops on its time budget', async () => {
    const view = new AbortController();
    const scan = shareWorktreeProbeScan('partial', view.signal, signal => new Promise<string[]>(resolve => {
      signal.addEventListener('abort', () => resolve(['finished']), { once: true });
    }));
    view.abort(new DOMException('View budget expired', 'TimeoutError'));
    await expect(scan).resolves.toEqual(['finished']);
  });

  it('does not launch after the last subscriber cancels during the second stat', async () => {
    const scheduler = new WorktreeProbeQueue(() => false);
    const statStarted = Promise.withResolvers<void>();
    const stat = Promise.withResolvers<string>();
    const identify = vi.fn(async () => 'same').mockImplementationOnce(async () => 'same')
      .mockImplementationOnce(() => { statStarted.resolve(); return stat.promise; });
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify, measure, queue: scheduler });
    const view = new AbortController();
    const read = queue.read('/a', '/a', 'background', undefined, view.signal);
    await statStarted.promise;
    view.abort();
    stat.resolve('same');
    await expect(read).resolves.toBeNull();
    await scheduler.whenIdle();
    expect(measure).not.toHaveBeenCalled();
    expect(queue.wouldSchedule('/a', 'same')).toBe(true);
  });

  it('does not let a protected-row cache read keep a cancelled size request alive', async () => {
    const scheduler = new WorktreeProbeQueue(() => false);
    const statStarted = Promise.withResolvers<void>();
    const stat = Promise.withResolvers<string>();
    const identify = vi.fn(async () => 'same').mockImplementationOnce(async () => 'same')
      .mockImplementationOnce(() => { statStarted.resolve(); return stat.promise; });
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify, measure, queue: scheduler });
    const task = new AbortController();
    const admit = vi.fn(async () => true);
    const request = queue.read('/a', '/a', 'background', undefined, task.signal, false, 'same', admit);
    await statStarted.promise;
    const protectedView = new AbortController();
    const cached = queue.read('/a', '/a', 'cache-only', undefined, protectedView.signal);
    await vi.advanceTimersByTimeAsync(0);
    task.abort();
    stat.resolve('same');
    await expect(request).resolves.toBeNull();
    await expect(cached).resolves.toBeNull();
    await scheduler.whenIdle();
    expect(admit).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
  });

  it('lets cache-only readers wait without granting execution after the real request is revoked', async () => {
    const queue = new WorktreeProbeQueue(() => false);
    const cache = new WorktreeProbeCache<number>(queue, 1000, 1000);
    const ready = Promise.withResolvers<void>();
    const measure = vi.fn(async () => 42);
    const task = new AbortController();
    const probe = async (signal: AbortSignal, hasAdmission: () => Promise<boolean>) => {
      await ready.promise;
      return !signal.aborted && await hasAdmission() ? measure() : null;
    };
    const active = cache.read('/a', 'first', probe, { signal: task.signal, wait: true });
    const passive = cache.read('/a', 'first', probe, { signal: new AbortController().signal, cacheOnly: true, wait: true });
    task.abort();
    ready.resolve();
    await expect(active).resolves.toBeNull();
    await expect(passive).resolves.toBeNull();
    expect(measure).not.toHaveBeenCalled();
  });

  it('keeps a started and interrupted measurement deduplicated until the short cooldown ends', async () => {
    const scheduler = new WorktreeProbeQueue(() => false);
    const launched = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<null>();
    const measure = vi.fn<(directory: string, mode: string, signal?: AbortSignal, onStart?: () => void) => Promise<typeof estimate | null>>()
      .mockResolvedValue(estimate).mockImplementationOnce(
      async (_directory?: string, _mode?: string, _signal?: AbortSignal, onStart?: () => void) => {
        onStart?.();
        launched.resolve();
        return closed.promise;
      },
    );
    const queue = new WorktreeSizeQueue({ identify: async () => 'same', measure, queue: scheduler });
    const first = new AbortController();
    const interrupted = queue.read('/a', '/a', 'background', undefined, first.signal);
    await launched.promise;
    first.abort();
    const second = queue.read('/a', '/a', 'background', undefined, new AbortController().signal);
    closed.resolve(null);
    await expect(interrupted).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(9999);
    await expect(queue.read('/a', '/a', 'background')).resolves.toBeNull();
    expect(measure).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(queue.read('/a', '/a', 'background', undefined, new AbortController().signal)).resolves.toMatchObject(estimate);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('rechecks admission after dequeue and accepts another live subscriber of the same path', async () => {
    let busy = true;
    const scheduler = new WorktreeProbeQueue(() => busy);
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async () => 'same', measure, queue: scheduler });
    const unauthorized = vi.fn(async () => false);
    const authorized = vi.fn(async () => true);
    const read = (path: string, admit: () => Promise<boolean>) =>
      queue.read(path, path, 'background', undefined, new AbortController().signal, false, 'same', admit);
    const rejected = read('/rejected', unauthorized);
    const first = read('/shared', unauthorized);
    const second = read('/shared', authorized);
    await vi.advanceTimersByTimeAsync(0);
    expect(authorized).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(10_250);
    await expect(rejected).resolves.toBeNull();
    await expect(first).resolves.toMatchObject(estimate);
    await expect(second).resolves.toMatchObject(estimate);
    expect(measure).toHaveBeenCalledExactlyOnceWith('/shared', 'background', expect.any(AbortSignal), expect.any(Function));
  });

  it('does not invoke measure if the checkout identity changes during asynchronous admission', async () => {
    const admitting = Promise.withResolvers<void>();
    const admission = Promise.withResolvers<boolean>();
    let identity = 'original';
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async () => identity, measure, isBusy: () => false });
    const result = queue.read('/a', '/a', 'background', undefined, new AbortController().signal, false, identity, () => {
      admitting.resolve();
      return admission.promise;
    });
    await admitting.promise;
    identity = 'replacement';
    admission.resolve(true);
    await expect(result).resolves.toBeNull();
    expect(measure).not.toHaveBeenCalled();
  });

  it('retains a visible session size for six hours across different views', async () => {
    const measure = vi.fn(async () => estimate);
    const sizes = new WorktreeSizeQueue({ identify: async () => 'identity', measure, isBusy: () => false });
    const read = () => sizes.read('/session', '/session', 'background', undefined, new AbortController().signal);
    await expect(read()).resolves.toMatchObject(estimate);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - 1);
    await expect(read()).resolves.toMatchObject(estimate);
    expect(measure).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(read()).resolves.toMatchObject(estimate);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('does not fall back to walking a directory after background du times out', async () => {
    const du = vi.fn(async () => null);
    const walk = vi.fn(async () => estimate);
    expect(await measureWorktreeSize('background', 'darwin', du, walk)).toBeNull();
    expect(walk).not.toHaveBeenCalled();
    expect(await measureWorktreeSize('manual', 'darwin', du, walk)).toEqual(estimate);
    expect(walk).toHaveBeenCalledTimes(1);
  });
});
