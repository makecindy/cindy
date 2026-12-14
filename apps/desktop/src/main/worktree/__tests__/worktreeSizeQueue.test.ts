import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureWorktreeSize, WorktreeSizeQueue } from '../worktreeSizeQueue';
import { WorktreeProbeCache, WorktreeProbeQueue } from '../worktreeProbeQueue';

const estimate = { bytes: 42, approximate: false };

describe('worktree size measurements', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('serves the cache without waiting and serializes and deduplicates scans across callers', async () => {
    const completions: Array<() => void> = [];
    const measure = vi.fn(() => new Promise<typeof estimate>((resolve) => {
      completions.push(() => resolve(estimate));
    }));
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => false });
    expect(await Promise.all([
      queue.read('/a', '/a', 'background'),
      queue.read('/a', '/a', 'background'),
      queue.read('/b', '/b', 'background'),
    ])).toEqual([null, null, null]);
    expect(measure).toHaveBeenCalledExactlyOnceWith('/a', 'background');
    completions[0]();
    await vi.advanceTimersByTimeAsync(250);
    expect(measure.mock.calls).toEqual([['/a', 'background'], ['/b', 'background']]);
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
    expect(measure.mock.calls).toEqual([['/a', 'background'], ['/b', 'background'], ['/c', 'manual']]);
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
    expect(measure.mock.calls).toEqual([['/a', 'background'], ['/b', 'manual']]);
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
    expect(measure).toHaveBeenCalledExactlyOnceWith('/cold', 'before-removal');
    expect(du).toHaveBeenCalledOnce();
    expect(walk).toHaveBeenCalledOnce();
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
