import { describe, expect, it, vi } from 'vitest';
import {
  PeerRecoveryOpenIntentRegistry,
  PeerRecoveryScheduler,
  type PeerRecoveryRound,
} from '../peerRecoveryScheduler.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('PeerRecoveryScheduler', () => {
  it('checks focus when a slot frees up and preserves FIFO for the other peers', async () => {
    let focus = '';
    const hold = deferred<{ retry: boolean }>();
    const started: string[] = [];
    const scheduler = new PeerRecoveryScheduler(async id => {
      started.push(id);
      return started.length <= 6 ? hold.promise : { retry: false };
    }, { isPriorityPeer: id => id === focus });
    scheduler.requestMany(Array.from({ length: 9 }, (_, i) => 'pc-' + i));
    focus = 'pc-7';
    scheduler.request(focus);
    expect(started).toHaveLength(6);
    hold.resolve({ retry: false });
    await hold.promise;
    await flush();
    expect(started.slice(6)).toEqual(['pc-7', 'pc-6', 'pc-8']);
  });

  it('puts the focused peer first in a cold batch even when all slots would fill', async () => {
    const started: string[] = [];
    const scheduler = new PeerRecoveryScheduler(async id => {
      started.push(id);
      return { retry: false };
    }, { maxConcurrent: 2, isPriorityPeer: id => id === 'front' });
    scheduler.requestMany(new Set(['a', 'b', 'front']));
    expect(started).toEqual(['front', 'a']);
    await flush();
    expect(started).toEqual(['front', 'a', 'b']);
  });

  it('lets a recovery request wake a peer before its old retry deadline', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ({ retry: true }));
    const scheduler = new PeerRecoveryScheduler(run);
    try {
      scheduler.request('a');
      await flush();
      expect(scheduler.getSnapshot('a').phase).toBe('waiting-retry');
      run.mockResolvedValue({ retry: false });
      scheduler.request('a');
      await flush();
      expect(run).toHaveBeenCalledTimes(2);
      expect(scheduler.getSnapshot('a').phase).toBe('idle');
      await vi.advanceTimersByTimeAsync(30000);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.clear();
      vi.useRealTimers();
    }
  });
  it('publishes stable active snapshots across queue, retry, completion and cancellation', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<{ retry: boolean }>();
      const scheduler = new PeerRecoveryScheduler(() => first.promise, { maxConcurrent: 1 });
      const changed = vi.fn();
      const off = scheduler.subscribe(changed);
      const initial = scheduler.getActiveDeviceIds();
      scheduler.requestMany(['a', 'b']);
      expect([...scheduler.getActiveDeviceIds()]).toEqual(['a', 'b']);
      expect(initial.size).toBe(0);
      const active = scheduler.getActiveDeviceIds();
      first.resolve({ retry: true });
      await flush();
      expect(scheduler.getActiveDeviceIds()).toBe(active);
      scheduler.cancel('a');
      expect([...scheduler.getActiveDeviceIds()]).toEqual(['b']);
      scheduler.pause();
      expect(scheduler.getActiveDeviceIds().size).toBe(0);
      const calls = changed.mock.calls.length;
      off();
      scheduler.clear();
      expect(changed).toHaveBeenCalledTimes(calls);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a re-request visible while a cancelled generation settles', async () => {
    const old = deferred<{ retry: boolean }>();
    const next = deferred<{ retry: boolean }>();
    const run = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const scheduler = new PeerRecoveryScheduler(run);
    scheduler.request('a');
    scheduler.cancel('a');
    expect(scheduler.getActiveDeviceIds().size).toBe(0);
    scheduler.request('a');
    expect(scheduler.getActiveDeviceIds().has('a')).toBe(true);
    old.resolve({ retry: false });
    await flush();
    expect(scheduler.getActiveDeviceIds().has('a')).toBe(true);
    next.resolve({ retry: false });
    await flush();
    expect(scheduler.getActiveDeviceIds().size).toBe(0);
  });
  it('does not let an old forced-open completion clear a newer intent for the same peer', () => {
    const intents = new PeerRecoveryOpenIntentRegistry();
    const first = intents.request('desktop-a');
    intents.cancel('desktop-a');
    const second = intents.request('desktop-a');

    expect(second).toBeGreaterThan(first);
    expect(intents.complete('desktop-a', first)).toBe(false);
    expect(intents.has('desktop-a')).toBe(true);
    expect(intents.complete('desktop-a', second)).toBe(true);
    expect(intents.has('desktop-a')).toBe(false);
  });

  it('runs up to six peer recoveries by default', () => {
    const started: string[] = [];
    const scheduler = new PeerRecoveryScheduler((deviceId) => {
      started.push(deviceId);
      return deferred<{ retry: boolean }>().promise;
    });

    scheduler.requestMany(['a', 'b', 'c', 'd', 'e', 'f', 'g']);

    expect(started).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(scheduler.getSnapshot('g').phase).toBe('queued');
  });

  it('lets healthy peers recover while one peer is stalled', async () => {
    const stalled = deferred<{ retry: boolean }>();
    const completed: string[] = [];
    const scheduler = new PeerRecoveryScheduler(
      async (deviceId) => {
        if (deviceId === 'desktop-a') return stalled.promise;
        completed.push(deviceId);
        return { retry: false };
      },
      { maxConcurrent: 3 },
    );

    scheduler.requestMany(['desktop-a', 'desktop-b', 'desktop-c']);
    await flush();

    expect(completed).toEqual(['desktop-b', 'desktop-c']);
    expect(scheduler.getSnapshot('desktop-a').phase).toBe('running');
    expect(scheduler.getSnapshot('desktop-b').phase).toBe('idle');
    stalled.resolve({ retry: true });
    await flush();
    scheduler.clear();
  });

  it('bounds recovery concurrency without making peers share lifecycle state', async () => {
    const releases = new Map<string, ReturnType<typeof deferred<{ retry: boolean }>>>();
    const started: string[] = [];
    const scheduler = new PeerRecoveryScheduler(
      (deviceId) => {
        started.push(deviceId);
        const run = deferred<{ retry: boolean }>();
        releases.set(deviceId, run);
        return run.promise;
      },
      { maxConcurrent: 2 },
    );

    scheduler.requestMany(['a', 'b', 'c']);
    expect(started).toEqual(['a', 'b']);
    expect(scheduler.getSnapshot('c').phase).toBe('queued');

    releases.get('b')?.resolve({ retry: false });
    await flush();
    expect(started).toEqual(['a', 'b', 'c']);
    expect(scheduler.getSnapshot('a').phase).toBe('running');
  });

  it('keeps retry backoff per peer', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const scheduler = new PeerRecoveryScheduler(
      async (deviceId) => {
        calls.push(deviceId);
        return { retry: deviceId === 'a' };
      },
      { retryBaseMs: 2_000, retryMaxMs: 30_000 },
    );

    scheduler.requestMany(['a', 'b']);
    await flush();
    expect(scheduler.getSnapshot('a')).toMatchObject({
      phase: 'waiting-retry',
      retryAttempt: 1,
    });
    expect(scheduler.getSnapshot('b').phase).toBe('idle');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(['a', 'b', 'a']);
    expect(scheduler.getSnapshot('a').retryAttempt).toBe(2);
    expect(scheduler.getSnapshot('b').retryAttempt).toBe(0);
    scheduler.clear();
    vi.useRealTimers();
  });

  it('cancels only the selected peer and ignores its late result', async () => {
    const a = deferred<{ retry: boolean }>();
    const b = deferred<{ retry: boolean }>();
    const scheduler = new PeerRecoveryScheduler((deviceId) => (
      deviceId === 'a' ? a.promise : b.promise
    ));

    scheduler.requestMany(['a', 'b']);
    scheduler.cancel('a');
    a.resolve({ retry: true });
    b.resolve({ retry: false });
    await flush();

    expect(scheduler.getSnapshot('a')).toEqual({
      deviceId: 'a',
      phase: 'idle',
      retryAttempt: 0,
    });
    expect(scheduler.getSnapshot('b').phase).toBe('idle');
  });

  it('reruns only the peer requested during its in-flight recovery', async () => {
    const firstA = deferred<{ retry: boolean }>();
    const calls: string[] = [];
    const scheduler = new PeerRecoveryScheduler(async (deviceId) => {
      calls.push(deviceId);
      if (deviceId === 'a' && calls.filter((item) => item === 'a').length === 1) {
        return firstA.promise;
      }
      return { retry: false };
    });

    scheduler.requestMany(['a', 'b']);
    scheduler.request('a');
    firstA.resolve({ retry: false });
    await flush();

    expect(calls).toEqual(['a', 'b', 'a']);
  });
});

describe('PeerRecoveryScheduler leading after a cancelled round', () => {
  type Run = { deviceId: string; round: PeerRecoveryRound; finish(retry?: boolean): Promise<void> };
  function lead(options: ConstructorParameters<typeof PeerRecoveryScheduler>[1] = {}) {
    const runs: Run[] = [];
    const scheduler = new PeerRecoveryScheduler((deviceId, round) => {
      const result = deferred<{ retry: boolean }>();
      runs.push({ deviceId, round, finish: async (retry = false) => { result.resolve({ retry }); await flush(); } });
      return result.promise;
    }, { leadAfterCancel: true, ...options });
    return { runs, scheduler };
  }
  const track = (round: PeerRecoveryRound) => {
    const settled = vi.fn();
    void round.waitForEarlier().then(settled);
    return settled;
  };

  it('starts the next round at once and holds its reads until the cancelled one settles', async () => {
    const { runs, scheduler } = lead();
    scheduler.request('a');
    expect(await runs[0].round.waitForEarlier()).toBe(true);
    scheduler.cancel('a');
    expect(runs[0].round.isCurrent()).toBe(false);
    scheduler.request('a');
    expect(runs).toHaveLength(2);
    expect(runs[1].round.hasEarlier()).toBe(true);
    const waited = track(runs[1].round);
    await flush();
    expect(waited).not.toHaveBeenCalled();
    await runs[0].finish();
    expect(waited).toHaveBeenCalledExactlyOnceWith(true);
    expect(scheduler.getSnapshot('a').phase).toBe('running');
    await runs[1].finish();
    expect(scheduler.getSnapshot('a').phase).toBe('idle');
  });

  it('keeps the original waiting behaviour unless a caller opts in', async () => {
    const { runs, scheduler } = lead({ leadAfterCancel: undefined });
    scheduler.request('a');
    scheduler.pause();
    scheduler.resume();
    scheduler.request('a');
    await flush();
    expect(runs).toHaveLength(1);
    await runs[0].finish();
    expect(runs).toHaveLength(2);
    expect(runs[1].round.hasEarlier()).toBe(false);
    expect(await runs[1].round.waitForEarlier()).toBe(true);
  });

  it('hands the reads to one trailing round when another request joins the wait', async () => {
    const { runs, scheduler } = lead();
    scheduler.request('a');
    scheduler.cancel('a');
    scheduler.request('a');
    const waited = track(runs[1].round);
    scheduler.request('a');
    scheduler.request('a');
    await runs[0].finish();
    expect(waited).toHaveBeenCalledExactlyOnceWith(false);
    await runs[1].finish();
    expect(runs).toHaveLength(3);
    expect(await runs[2].round.waitForEarlier()).toBe(true);
    await runs[2].finish();
    expect(runs).toHaveLength(3);
  });

  it('releases every superseded wait at once and lets only the newest round read', async () => {
    const { runs, scheduler } = lead();
    scheduler.request('a');
    const waits = [];
    for (let trip = 0; trip < 4; trip += 1) {
      scheduler.pause();
      scheduler.resume();
      scheduler.request('a');
      waits.push(track(runs.at(-1)!.round));
    }
    await flush();
    expect(waits.map((waited) => waited.mock.calls)).toEqual([[[false]], [[false]], [[false]], []]);
    for (const run of runs.slice(1, 4)) await run.finish(true);
    expect(waits[3]).not.toHaveBeenCalled();
    await runs[0].finish(true);
    expect(waits[3]).toHaveBeenCalledExactlyOnceWith(true);
    expect(runs).toHaveLength(5);
    expect(scheduler.getSnapshot('a')).toMatchObject({ phase: 'running', retryAttempt: 0 });
  });

  it('gives up only a waiting round on demand and keeps its retry backoff', async () => {
    vi.useFakeTimers();
    const { runs, scheduler } = lead({ retryBaseMs: 100 });
    try {
      scheduler.request('a');
      await runs[0].finish(true);
      scheduler.request('a');
      scheduler.cancelWaiting('a');
      expect(runs[1].round.isCurrent()).toBe(true);
      scheduler.cancel('a', false);
      scheduler.request('a');
      scheduler.cancelWaiting('a');
      expect(runs[2].round.isCurrent()).toBe(true);
      const waited = track(runs[2].round);
      scheduler.cancelWaiting('a');
      await flush();
      expect(waited).toHaveBeenCalledExactlyOnceWith(false);
      expect(runs[2].round.isCurrent()).toBe(false);
      scheduler.request('a');
      expect(runs).toHaveLength(4);
      expect(scheduler.getSnapshot('a')).toMatchObject({ phase: 'running', retryAttempt: 1 });
      await runs[3].finish(true);
      expect(scheduler.getSnapshot('a')).toMatchObject({ phase: 'waiting-retry', retryAttempt: 2 });
      await vi.advanceTimersByTimeAsync(199);
      expect(runs).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toHaveLength(5);
    } finally {
      scheduler.clear();
      vi.useRealTimers();
    }
  });

  it('counts one slot per peer however many rounds are unsettled', async () => {
    const { runs, scheduler } = lead({ maxConcurrent: 2 });
    scheduler.requestMany(['a', 'b', 'c']);
    expect(runs.map((run) => run.deviceId)).toEqual(['a', 'b']);
    scheduler.cancel('a');
    scheduler.request('a');
    expect(runs.map((run) => run.deviceId)).toEqual(['a', 'b', 'a']);
    await runs[2].finish();
    expect(runs).toHaveLength(3);
    await runs[0].finish();
    expect(runs.map((run) => run.deviceId)).toEqual(['a', 'b', 'a', 'c']);
    scheduler.request('d');
    expect(runs).toHaveLength(4);
    await runs[1].finish();
    expect(runs.at(-1)!.deviceId).toBe('d');
  });

  it('leads for a returning peer while every slot is taken and survives rounds settling out of order', async () => {
    const { runs, scheduler } = lead();
    scheduler.requestMany(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(runs).toHaveLength(6);
    for (let trip = 0; trip < 2; trip += 1) {
      scheduler.cancel('a');
      scheduler.request('a');
    }
    const [first, second, third] = runs.filter((run) => run.deviceId === 'a');
    const waited = track(third.round);
    await second.finish(true);
    expect(waited).not.toHaveBeenCalled();
    scheduler.request('a');
    await first.finish(true);
    expect(waited).toHaveBeenCalledExactlyOnceWith(false);
    expect(scheduler.getSnapshot('a')).toMatchObject({ phase: 'running', retryAttempt: 0 });
    expect(runs).toHaveLength(8);
    await third.finish();
    expect(runs.slice(8).map((run) => run.deviceId)).toEqual(['g']);
    await runs[1].finish();
    expect(runs.slice(8).map((run) => run.deviceId)).toEqual(['g', 'a']);
  });

  it('does not revive a cancelled retry and keeps cancelling when a state subscriber throws', async () => {
    vi.useFakeTimers();
    const { runs, scheduler } = lead();
    try {
      scheduler.subscribe(() => { throw new Error('subscriber failed'); });
      scheduler.requestMany(['a', 'b']);
      scheduler.pause();
      expect(runs.map((run) => run.round.isCurrent())).toEqual([false, false]);
      await runs[0].finish(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runs).toHaveLength(2);
      scheduler.resume();
      scheduler.requestMany(['a', 'b']);
      expect(runs.slice(2).map((run) => [run.deviceId, run.round.hasEarlier()])).toEqual([['a', false], ['b', true]]);
    } finally {
      scheduler.clear();
      vi.useRealTimers();
    }
  });
});
