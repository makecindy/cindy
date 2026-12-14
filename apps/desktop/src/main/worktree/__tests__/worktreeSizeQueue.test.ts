import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureWorktreeSize, WorktreeSizeQueue } from '../worktreeSizeQueue';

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

  it('puts manual requests ahead of the background queue and does not interrupt ongoing I/O', async () => {
    let release!: (value: typeof estimate) => void;
    const measure = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValue(estimate);
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => false });
    await queue.read('/a', '/a', 'background');
    await queue.read('/b', '/b', 'background');
    const manual = queue.read('/c', '/c', 'manual');
    await vi.advanceTimersByTimeAsync(0);
    expect(measure).toHaveBeenCalledTimes(1);
    release(estimate);
    expect(await manual).toMatchObject(estimate);
    expect(measure.mock.calls).toEqual([['/a', 'background'], ['/c', 'manual']]);
    await vi.advanceTimersByTimeAsync(250);
    expect(measure).toHaveBeenNthCalledWith(3, '/b', 'background');
  });

  it('waits for load to fall before starting background scans, but runs explicit refreshes', async () => {
    let busy = true;
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async (name) => name, measure, isBusy: () => busy });
    await queue.read('/a', '/a', 'background');
    expect(measure).not.toHaveBeenCalled();
    await queue.read('/b', '/b', 'manual');
    expect(measure).toHaveBeenCalledExactlyOnceWith('/b', 'manual');
    busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(measure).toHaveBeenNthCalledWith(2, '/a', 'background');
  });

  it('serves a stale estimate until it is updated and never reuses it after a directory is replaced', async () => {
    let identity = 'a';
    const measure = vi.fn(async () => estimate);
    const queue = new WorktreeSizeQueue({ identify: async () => identity, measure, isBusy: () => false });
    await queue.read('/a', '/a', 'manual');
    queue.markStale('/a');
    expect(measure).toHaveBeenCalledTimes(1);
    expect(await queue.read('/a', '/a', 'background')).toMatchObject(estimate);
    await vi.advanceTimersByTimeAsync(250);
    expect(measure).toHaveBeenCalledTimes(2);
    identity = 'b';
    expect(await queue.read('/a', '/a', 'background')).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(measure).toHaveBeenCalledTimes(3);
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
