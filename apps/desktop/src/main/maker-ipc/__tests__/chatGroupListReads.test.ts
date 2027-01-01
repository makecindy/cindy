import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroupListReads } from '../chatGroupListReads.js';

type Result = { ok: boolean; read: number };

describe('group list reads', () => {
  let revision: number;
  let calls: Array<PromiseWithResolvers<Result> & { at: number }>;
  let reads: ReturnType<typeof createGroupListReads<Result>>;
  const ask = (key = 'list') => reads.run(key, () => {
    const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
    calls.push(call);
    return call.promise;
  });
  const finish = async (index: number, ok = true) => {
    calls[index]!.resolve({ ok, read: index });
    await vi.advanceTimersByTimeAsync(0);
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    revision = 0;
    calls = [];
    reads = createGroupListReads<Result>(() => revision);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('shares an unchanged read and leaves no timer behind', async () => {
    const pair = [ask(), ask()];
    await finish(0);
    expect(await Promise.all(pair)).toEqual([{ ok: true, read: 0 }, { ok: true, read: 0 }]);
    expect(vi.getTimerCount()).toBe(0);
    void ask();
    expect(calls).toHaveLength(2);
  });

  it('waits after the older read, then answers every later caller from one read', async () => {
    void ask();
    revision++;
    const later = [ask()];
    await vi.advanceTimersByTimeAsync(200);
    await finish(0);
    revision++;
    later.push(ask());
    await vi.advanceTimersByTimeAsync(399);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    later.push(ask());
    await finish(1);
    expect((await Promise.all(later)).map(result => result.read)).toEqual([1, 1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps windows that take turns on one read, then answers at once after a quiet spell', async () => {
    void ask();
    revision++;
    void ask();
    await finish(0);
    await vi.advanceTimersByTimeAsync(400);
    await finish(1);
    await vi.advanceTimersByTimeAsync(300);
    revision++;
    const turns = [ask()];
    await vi.advanceTimersByTimeAsync(99);
    turns.push(ask());
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    await finish(2);
    expect((await Promise.all(turns)).map(result => result.read)).toEqual([2, 2]);
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
    void ask();
    expect(calls).toHaveLength(4);
  });

  it('keeps the first deadline while the older read hangs and the revision keeps moving', async () => {
    void ask();
    for (let step = 0; step < 50; step++) {
      revision++;
      void ask();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(calls.map(call => call.at)).toEqual([0, 2000, 4000]);
  });

  it('counts the pause after a slow read toward the same deadline', async () => {
    void ask();
    revision++;
    void ask();
    await vi.advanceTimersByTimeAsync(1800);
    await finish(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.map(call => call.at)).toEqual([0, 2000]);
  });

  it.each(['failed', 'rejected'])('does not pause after a %s read', async outcome => {
    const first = ask();
    revision++;
    void ask();
    if (outcome === 'failed') await finish(0, false);
    else {
      calls[0]!.reject(new Error('offline'));
      await expect(first).rejects.toThrow('offline');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps different keys apart and starts afresh after a clear', () => {
    void ask('one');
    void ask('two');
    reads.clear();
    void ask('one');
    expect(calls).toHaveLength(3);
  });

  it('bounds cached and backoff entries across changing list versions', async () => {
    const bounded = createGroupListReads<Result>(() => revision, { ttlMs: 15_000, swrMs: 60_000 });
    for (let version = 0; version < 100; version++) {
      await bounded.run(`list:${version}`, async () => ({ ok: true, read: version }), { allowCache: true });
    }
    expect(bounded.trackedKeyCount().cached).toBeLessThanOrEqual(64);
    await vi.advanceTimersByTimeAsync(15_001);
    for (let version = 0; version < 100; version++) {
      await bounded.run(`list:${version}`, async () => ({ ok: false, read: version }), { allowCache: true });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(bounded.trackedKeyCount().backoff).toBeLessThanOrEqual(64);
  });

  it('does not repopulate cleared cache or backoff from an older in-flight read', async () => {
    const bounded = createGroupListReads<Result>(() => revision, { ttlMs: 15_000, swrMs: 60_000 });
    const old = bounded.run('list', () => {
      const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
      calls.push(call);
      return call.promise;
    }, { allowCache: true });
    bounded.clear();
    await finish(0);
    await old;
    expect(bounded.trackedKeyCount()).toEqual({ cached: 0, backoff: 0 });
    const current = bounded.run('list', async () => ({ ok: true, read: 1 }), { allowCache: true });
    await expect(current).resolves.toEqual({ ok: true, read: 1 });
    expect(bounded.trackedKeyCount().cached).toBe(1);
  });

  it('does not let a queued read from before clear overwrite the new generation', async () => {
    const bounded = createGroupListReads<Result>(() => revision, { ttlMs: 15_000, swrMs: 60_000 });
    const first = bounded.run('list', () => {
      const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
      calls.push(call);
      return call.promise;
    }, { allowCache: true });
    revision += 1;
    const queued = bounded.run('list', () => {
      const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
      calls.push(call);
      return call.promise;
    }, { allowCache: true });
    bounded.clear();
    const current = bounded.run('list', () => {
      const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
      calls.push(call);
      return call.promise;
    }, { allowCache: true });

    expect(calls).toHaveLength(2);
    await finish(1);
    await vi.advanceTimersByTimeAsync(0);
    await expect(current).resolves.toEqual({ ok: true, read: 1 });
    await finish(0);
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toEqual({ ok: true, read: 0 });
    await expect(queued).resolves.toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(2);
    expect(await bounded.run('list', async () => ({ ok: true, read: 2 }), { allowCache: true }))
      .toEqual({ ok: true, read: 1 });
    expect(calls).toHaveLength(2);
  });

  it('does not let a disposed queued read restart after the wait is released', async () => {
    const first = ask();
    revision += 1;
    const queued = ask();
    reads.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await finish(0);
    await expect(first).resolves.toEqual({ ok: true, read: 0 });
    await expect(queued).resolves.toEqual({ ok: false });
    expect(calls).toHaveLength(1);
  });

  it('releases waiting callers and their timers on dispose', async () => {
    void ask();
    revision++;
    const waiting = ask();
    expect(vi.getTimerCount()).toBe(1);
    reads.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    await finish(0);
    expect(await waiting).toEqual({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serves cached reads within TTL, revalidates via SWR with dedup and backoff, and invalidates on revision change', async () => {
    const cachedReads = createGroupListReads<Result>(() => revision, { ttlMs: 15_000, swrMs: 60_000 });
    const askCached = (key = 'list') => cachedReads.run(key, () => {
      const call = { ...Promise.withResolvers<Result>(), at: Date.now() };
      calls.push(call);
      return call.promise;
    }, { allowCache: true });

    const cold = askCached();
    await finish(0);
    expect(await cold).toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await askCached()).toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(6_000);
    const [swrA, swrB] = await Promise.all([askCached(), askCached()]);
    expect(swrA).toEqual({ ok: true, read: 0 });
    expect(swrB).toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(2);

    await finish(1, false);
    expect(await askCached()).toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await askCached()).toEqual({ ok: true, read: 0 });
    expect(calls).toHaveLength(3);
    await finish(2, true);

    expect(await askCached()).toEqual({ ok: true, read: 2 });
    expect(calls).toHaveLength(3);

    revision += 1;
    const afterWrite = askCached();
    expect(calls).toHaveLength(4);
    await finish(3, true);
    expect(await afterWrite).toEqual({ ok: true, read: 3 });

    cachedReads.clear();
    const afterClear = askCached();
    expect(calls).toHaveLength(5);
    await finish(4, true);
    expect(await afterClear).toEqual({ ok: true, read: 4 });
  });
});
