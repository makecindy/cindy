import { describe, expect, it, vi } from 'vitest';

import { withScheduleLock } from '../scheduleLock';

describe('withScheduleLock', () => {
  it('skips a queued callback that was aborted before it acquired the lock', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstController = new AbortController();
    const queuedController = new AbortController();
    const queuedCallback = vi.fn(async () => 'should not run');

    const first = withScheduleLock('schedule-1', firstController.signal, async () => firstGate);
    const queued = withScheduleLock('schedule-1', queuedController.signal, queuedCallback);

    queuedController.abort();
    await expect(queued).rejects.toThrow(/aborted while waiting for schedule lock/);
    expect(queuedCallback).not.toHaveBeenCalled();
    releaseFirst();

    await expect(first).resolves.toBeUndefined();
  });

  // Per-schedule concurrency semaphore (PR #14678 review): allow up to maxConcurrency simultaneous
  // executions for fresh-session concurrent schedules while queuing overflow and respecting abort.
  it('allows up to maxConcurrency concurrent callbacks and queues excess until a permit frees or aborts', async () => {
    const releases: Array<() => void> = [];
    const started: number[] = [];
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const c4 = new AbortController();

    const run = (index: number, signal: AbortSignal) =>
      withScheduleLock(
        'schedule-concurrent',
        signal,
        async () => {
          started.push(index);
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          return index;
        },
        2,
      );

    const p1 = run(1, c1.signal);
    const p2 = run(2, c2.signal);
    const p3 = run(3, c3.signal);
    const p4 = run(4, c4.signal);

    await Promise.resolve();
    expect(started).toEqual([1, 2]);

    c4.abort();
    await expect(p4).rejects.toThrow(/aborted while waiting for schedule lock/);

    releases[0]!();
    await expect(p1).resolves.toBe(1);
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));

    releases[1]!();
    releases[2]!();
    await expect(p2).resolves.toBe(2);
    await expect(p3).resolves.toBe(3);
  });
});
