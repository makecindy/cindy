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

  it('releases waiting callers and their timers on dispose', async () => {
    void ask();
    revision++;
    const waiting = ask();
    expect(vi.getTimerCount()).toBe(1);
    reads.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    await finish(1);
    expect(await waiting).toEqual({ ok: true, read: 1 });
    await finish(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
