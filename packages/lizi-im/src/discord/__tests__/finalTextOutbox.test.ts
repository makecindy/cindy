import { describe, expect, it, vi, afterEach } from 'vitest';
import { DiscordFinalTextOutbox, type DiscordFinalTextStorage } from '../finalTextOutbox.js';

afterEach(() => vi.useRealTimers());
function harness() {
  let contents: string | null = null;
  let authorization = 'grant-1';
  let identity = 'bot:owner';
  let ready = true;
  let now = 1000;
  const startedAt = Date.now();
  const send = vi.fn<(text: string, nonce: string) => Promise<string>>(async () => 'sent-1');
  const store: DiscordFinalTextStorage = { key: 'test', read: () => contents, write: value => { contents = value; }, assertCurrent: () => {}, authorizationStamp: () => authorization };
  const removeProgress = vi.fn<(messageId: string) => Promise<void>>(async () => {});
  const prepare = vi.fn<ConstructorParameters<typeof DiscordFinalTextOutbox>[0]['prepare']>(async () => ({ assertCurrent: () => {}, send, removeProgress }));
  const warn = vi.fn();
  const create = () => new DiscordFinalTextOutbox({ storage: () => store, identity: () => identity, ready: () => ready, prepare, warn, now: () => now + Date.now() - startedAt });
  return { create, send, prepare, removeProgress, store, warn, get json() { return JSON.parse(contents!); }, set contents(v: string | null) { contents = v; }, get contents() { return contents; }, offline: () => { ready = false; }, online: () => { ready = true; }, revoke: () => { authorization = 'grant-2'; }, changeIdentity: () => { identity = 'other:owner'; }, advance: (ms: number) => { now += ms; } };
}
describe('Discord text-only outbox', () => {
  it('removes progress after offline recovery, without coupling cleanup to media', async () => {
    const h = harness(); h.offline(); const first = h.create();
    await first.complete('trigger', 'g/10/20', 'finished', '20|7'); first.stop();
    expect(h.json.entries[0].progressMessageId).toBe('20|7');
    const { removeProgress } = h;
    h.online(); const restarted = h.create();
    try {
      await restarted.drain();
      expect(h.send).toHaveBeenCalledOnce();
      expect(removeProgress).toHaveBeenCalledExactlyOnceWith('20|7');
      expect(h.json.entries[0].progressMessageId).toBeUndefined();
      await restarted.drain(); expect(removeProgress).toHaveBeenCalledOnce();
    } finally { restarted.stop(); }
  });
  it.each([400, 403])('finishes rejected progress cleanup and continues other lanes after HTTP %s', async status => {
    const h = harness(); h.offline(); const first = h.create();
    await first.complete('first', 'g/10/20', 'first final', '20|7');
    await first.complete('second', 'g/10/21', 'second final', '21|8'); first.stop();
    h.removeProgress.mockRejectedValueOnce({ status }); h.online();
    const recovered = h.create();
    try {
      await recovered.drain();
      expect(h.removeProgress.mock.calls.map(c => c[0])).toEqual(['20|7', '21|8']);
      expect(h.json.entries.map((e: { state: string; progressMessageId?: string }) => [e.state, e.progressMessageId]))
        .toEqual([['delivered', undefined], ['delivered', undefined]]);
      h.advance(3000); await recovered.drain();
      expect(h.removeProgress).toHaveBeenCalledTimes(2);
      expect(h.send.mock.calls.map(c => c[0])).toEqual(['first final', 'second final']);
    } finally { recovered.stop(); }
  });
  it('delivers an empty terminal as zero segments without sending text', async () => {
    const h = harness(); const outbox = h.create();
    try {
      expect(await outbox.complete('image-only', 'g/10/20', '')).toBe('delivered');
      expect(h.send).not.toHaveBeenCalled();
      expect(h.json.entries[0]).toMatchObject({ state: 'delivered', segments: [] });
    } finally { outbox.stop(); }
  });
  it('skips blank chunks in an existing pending final after restart', async () => {
    const h = harness();
    h.offline();
    const original = h.create();
    await original.complete('trigger', 'g/10/20', 'remaining answer');
    original.stop();
    const snapshot = h.json;
    snapshot.entries[0].segments.unshift({ text: '\n'.repeat(2000), state: 'pending' });
    h.contents = JSON.stringify(snapshot);
    h.send.mockImplementation(async text => {
      if (!text.trim()) throw Object.assign(new Error('Cannot send an empty message'), { status: 400 });
      return 'sent-1';
    });

    h.online();
    const recovered = h.create();
    try {
      await recovered.drain();
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.send.mock.calls[0]?.[0].trim()).toBe('remaining answer');
      expect(h.json.entries[0]).toMatchObject({ state: 'delivered', receipts: ['sent-1'] });
    } finally {
      recovered.stop();
    }
  });

  it('continues recovery after an uncertain POST while never resending that entry', async () => {
    const h = harness(); h.offline(); const first = h.create();
    await first.complete('first', 'g/10/20', 'unknown');
    await first.complete('second', 'g/10/21', 'remaining'); first.stop();
    h.send.mockRejectedValueOnce(new Error('lost receipt')); h.online();
    const restarted = h.create();
    try {
      await restarted.drain();
      expect(h.send.mock.calls.map(c => c[0])).toEqual(['unknown', 'remaining']);
      expect(h.json.entries.map((e: { state: string }) => e.state)).toEqual(['uncertain', 'delivered']);
    } finally { restarted.stop(); }
  });
  it('shares a 429 deadline across new completions and concurrent drain requests', async () => {
    vi.useFakeTimers(); const h = harness(); const outbox = h.create();
    const entered = Promise.withResolvers<void>(); const response = Promise.withResolvers<string>();
    h.send.mockImplementationOnce(async () => { entered.resolve(); return response.promise; });
    try {
      const first = outbox.complete('first', 'g/10/20', 'limited'); await entered.promise;
      const second = outbox.complete('second', 'g/10/21', 'later');
      response.reject({ status: 429, retry_after: 10 }); await Promise.all([first, second]);
      await vi.advanceTimersByTimeAsync(5000);
      await outbox.complete('third', 'g/10/22', 'newer'); await outbox.drain();
      expect(h.send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4999); expect(h.send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.send.mock.calls.map(c => c[0])).toEqual(['limited', 'limited', 'later', 'newer']);
    } finally { outbox.stop(); }
  });
  it('persists final text before delivery, recovers offline completion after restart and leaves a completed-input tombstone', async () => {
    const h = harness(); h.offline(); const first = h.create();
    expect(await first.complete('trigger', 'g/10/20', 'finished')).toBe('pending'); first.stop();
    expect(h.send).not.toHaveBeenCalled(); expect(h.json.entries[0].segments[0].text).toBe('finished');
    const restarted = h.create(); expect(restarted.hasCompleted('trigger', 'g/10/20')).toBe(true);
    h.online(); await restarted.drain();
    expect(h.send).toHaveBeenCalledTimes(1); expect(h.json.entries[0]).toMatchObject({ state: 'delivered', segments: [], receipts: ['sent-1'] });
    await restarted.complete('trigger', 'g/10/20', 'do not generate/send again'); expect(h.send).toHaveBeenCalledTimes(1);
    h.advance(60 * 60 * 1000 + 1); await restarted.drain();
    expect(h.json.entries[0].receipts).toBeUndefined(); expect(restarted.hasCompleted('trigger', 'g/10/20')).toBe(true); restarted.stop();
  });
  it('restarts only the unsent suffix, never confirmed segments', async () => {
    const h = harness(); h.prepare.mockImplementationOnce(async () => ({ assertCurrent: () => {}, send: h.send })).mockRejectedValueOnce(new Error('DISCORD_NOT_CONNECTED'));
    const first = h.create(); await first.complete('trigger', 'g/10/20', 'x'.repeat(2500)); first.stop();
    expect(h.send).toHaveBeenCalledTimes(1); expect(h.json.entries[0].segments[0].state).toBe('sent');
    const next = h.create(); await next.drain(); expect(h.send).toHaveBeenCalledTimes(2); expect(h.json.entries[0].state).toBe('delivered'); next.stop();
  });
  it('holds an ambiguous POST (and crash while sending) instead of using nonce as 24-hour exactly-once', async () => {
    const h = harness(); h.send.mockRejectedValueOnce(new Error('lost receipt'));
    const first = h.create(); expect(await first.complete('trigger', 'g/10/20', 'done')).toBe('uncertain');
    const snapshot = h.json; snapshot.entries[0].state = 'pending'; snapshot.entries[0].segments[0].state = 'sending'; h.contents = JSON.stringify(snapshot);
    const next = h.create(); await next.drain(); expect(h.send).toHaveBeenCalledTimes(1); expect(next.summary()).toMatchObject({ uncertain: 1, pending: 0 });
    expect(next.hasCompleted('trigger', 'g/10/20')).toBe(true); first.stop(); next.stop();
  });
  it.each(['authorization', 'identity'])('cancels pending output after %s changes', async change => {
    const h = harness(); h.offline(); const first = h.create(); await first.complete('trigger', 'g/10/20', 'private'); first.stop();
    if (change === 'authorization') h.revoke(); else h.changeIdentity();
    h.online(); const next = h.create(); await next.drain(); expect(h.send).not.toHaveBeenCalled(); expect(h.json.entries[0]).toMatchObject({ state: 'cancelled', segments: [] }); next.stop();
  });
  it('does not send after revocation while resolving a target, and preserves the ledger when persistence fails', async () => {
    const h = harness(); h.prepare.mockImplementationOnce(async () => { h.revoke(); return { assertCurrent: () => {}, send: h.send }; });
    const outbox = h.create(); await outbox.complete('trigger', 'g/10/20', 'private'); expect(h.send).not.toHaveBeenCalled(); outbox.stop();
    const broken = harness(); broken.store.write = () => { throw new Error('disk'); };
    await expect(broken.create().complete('trigger', 'g/10/20', 'done')).rejects.toThrow('disk'); expect(broken.send).not.toHaveBeenCalled();
  });
  it('respects a definite 429 retryAfter without rerunning or duplicating confirmed sends', async () => {
    vi.useFakeTimers(); const h = harness(); h.send.mockRejectedValueOnce({ status: 429, retry_after: 10 }); const outbox = h.create();
    expect(await outbox.complete('trigger', 'g/10/20', 'done')).toBe('pending');
    await vi.advanceTimersByTimeAsync(9999); expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(h.send).toHaveBeenCalledTimes(2);
    outbox.stop();
  });
  it('expires delivery and text after 24 hours while retaining the capacity-bounded completed-input tombstone', async () => {
    const h = harness(); h.offline(); const first = h.create();
    await first.complete('trigger', 'g/10/20', 'finished'); first.stop();
    h.advance(24 * 60 * 60 * 1000 + 1); h.online(); const restarted = h.create(); await restarted.drain();
    expect(h.send).not.toHaveBeenCalled(); expect(h.json.entries[0]).toMatchObject({ state: 'expired', segments: [] });
    expect(restarted.hasCompleted('trigger', 'g/10/20')).toBe(true);
    await restarted.complete('trigger', 'g/10/20', 'must not replay'); expect(h.send).not.toHaveBeenCalled(); restarted.stop();
  });
  it('holds a sending checkpoint when its write commits then throws, instead of claiming delivery or blindly retrying', async () => {
    const h = harness(); const write = h.store.write;
    h.store.write = value => {
      write(value);
      if (JSON.parse(value).entries.some((e: { segments: { state: string }[] }) => e.segments.some(s => s.state === 'sending'))) throw new Error('receipt of disk write lost');
    };
    const outbox = h.create(); expect(await outbox.complete('trigger', 'g/10/20', 'done')).toBe('uncertain');
    h.store.write = write; await outbox.drain();
    expect(h.send).not.toHaveBeenCalled(); expect(h.json.entries[0].state).toBe('uncertain');
    expect(outbox.hasCompleted('trigger', 'g/10/20')).toBe(true); outbox.stop();
  });
  it('keeps text pending when shutdown happens while resolving the target', async () => {
    const h = harness(); const outbox = h.create();
    h.prepare.mockImplementationOnce(async () => { outbox.stop(); return { assertCurrent() {}, send: h.send }; });
    expect(await outbox.complete('trigger', 'g/10/20', 'done')).toBe('pending'); expect(h.send).not.toHaveBeenCalled();
    const restarted = h.create(); await restarted.drain(); expect(h.send).toHaveBeenCalledTimes(1); restarted.stop();
  });
  it('reclaims the oldest tombstone at capacity and preserves live pending delivery', async () => {
    const h = harness(); h.offline(); const outbox = h.create();
    await outbox.complete('trigger', 'g/10/20', 'live');
    const live = h.json.entries[0];
    h.contents = JSON.stringify({ version: 1, entries: [live, ...Array.from({ length: 4095 }, (_, i) => ({ ...live, key: `old-${i}`, createdAt: i, state: 'delivered', segments: [] }))] });
    await outbox.complete('another', 'g/10/20', 'new');
    expect(h.json.entries).toHaveLength(4096); expect(h.json.entries.some((e: { key: string }) => e.key === 'old-0')).toBe(false);
    expect(outbox.hasCompleted('trigger', 'g/10/20')).toBe(true); outbox.stop();
  });

  it('delivers DM and channel B immediately when channel A prepare fails with 503, then delivers channel A after recovery', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const h = harness();
    h.offline();
    const first = h.create();
    await first.complete('req-a', 'g/10/100', 'channel-a-body');
    await first.complete('req-dm', 'owner-dm', 'dm-body');
    await first.complete('req-b', 'g/10/200', 'channel-b-body');
    first.stop();

    let channelAFailing = true;
    const delivered: Array<{ lane: string; text: string }> = [];
    h.prepare.mockImplementation(async (lane: string) => {
      if (lane === 'g/10/100' && channelAFailing) {
        throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      }
      return {
        assertCurrent: () => {},
        send: async (text: string) => {
          delivered.push({ lane, text });
          return `sent-${delivered.length}`;
        },
      };
    });

    h.online();
    const outbox = h.create();
    try {
      await outbox.drain();
      expect(delivered).toEqual([
        { lane: 'owner-dm', text: 'dm-body' },
        { lane: 'g/10/200', text: 'channel-b-body' },
      ]);
      expect(h.json.entries.map((e: { lane: string; state: string }) => [e.lane, e.state])).toEqual([
        ['g/10/100', 'pending'],
        ['owner-dm', 'delivered'],
        ['g/10/200', 'delivered'],
      ]);

      channelAFailing = false;
      await vi.advanceTimersByTimeAsync(1600);
      expect(delivered).toEqual([
        { lane: 'owner-dm', text: 'dm-body' },
        { lane: 'g/10/200', text: 'channel-b-body' },
        { lane: 'g/10/100', text: 'channel-a-body' },
      ]);
      expect(h.json.entries.every((e: { state: string }) => e.state === 'delivered')).toBe(true);
    } finally {
      outbox.stop();
      random.mockRestore();
    }
  });

  it('keeps strict per-lane FIFO ordering and isolates per-channel 429 from DM while still honoring global 429', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.offline();
    const seeded = h.create();
    await seeded.complete('a1', 'g/10/100', 'A1');
    await seeded.complete('a2', 'g/10/100', 'A2');
    await seeded.complete('dm1', 'owner-dm', 'DM1');
    seeded.stop();

    let channelARateLimited = true;
    let globalRateLimited = false;
    const delivered: Array<{ lane: string; text: string }> = [];
    h.prepare.mockImplementation(async (lane: string) => ({
      assertCurrent: () => {},
      send: async (text: string) => {
        if (lane === 'g/10/100' && channelARateLimited) {
          channelARateLimited = false;
          throw { status: 429, rawError: { global: false, retry_after: 10 } };
        }
        if (globalRateLimited) {
          globalRateLimited = false;
          throw { status: 429, global: true, retry_after: 8 };
        }
        delivered.push({ lane, text });
        return `msg-${delivered.length}`;
      },
    }));

    h.online();
    const outbox = h.create();
    try {
      await outbox.drain();
      expect(delivered).toEqual([{ lane: 'owner-dm', text: 'DM1' }]);
      expect(h.json.entries.map((e: { state: string }) => e.state)).toEqual(['pending', 'pending', 'delivered']);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(delivered).toEqual([{ lane: 'owner-dm', text: 'DM1' }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(delivered).toEqual([
        { lane: 'owner-dm', text: 'DM1' },
        { lane: 'g/10/100', text: 'A1' },
        { lane: 'g/10/100', text: 'A2' },
      ]);

      globalRateLimited = true;
      await outbox.complete('a3', 'g/10/100', 'A3');
      await outbox.complete('dm2', 'owner-dm', 'DM2');
      expect(delivered.map(d => d.text)).toEqual(['DM1', 'A1', 'A2']);

      await vi.advanceTimersByTimeAsync(7_999);
      expect(delivered.map(d => d.text)).toEqual(['DM1', 'A1', 'A2']);
      await vi.advanceTimersByTimeAsync(1);
      expect(delivered.map(d => d.text)).toEqual(['DM1', 'A1', 'A2', 'A3', 'DM2']);
    } finally {
      outbox.stop();
    }
  });

  it('isolates failing removeProgress 503, wakes at earliest multi-lane backoff, and clears backoff state on stop and invalidate', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const h = harness();
    h.offline();
    const seeded = h.create();
    await seeded.complete('prog-a', 'g/10/100', 'pa', '100|1');
    await seeded.complete('prog-b', 'g/10/200', 'pb', '200|2');
    seeded.stop();

    const snapshot = h.json;
    snapshot.entries[0].state = 'delivered';
    snapshot.entries[0].segments = [];
    snapshot.entries[1].state = 'delivered';
    snapshot.entries[1].segments = [];
    h.contents = JSON.stringify(snapshot);

    let failProgressA = true;
    const removedProgress: string[] = [];
    const sent: Array<{ lane: string; text: string }> = [];
    let failPrepareA = false;
    let failPrepareB = false;
    h.prepare.mockImplementation(async (lane: string) => {
      if (lane === 'g/10/100' && failPrepareA) throw { status: 429, global: false, retry_after: 15 };
      if (lane === 'g/10/200' && failPrepareB) throw { status: 503 };
      return {
        assertCurrent: () => {},
        send: async (text: string) => {
          sent.push({ lane, text });
          return `m-${sent.length}`;
        },
        removeProgress: async (messageId: string) => {
          if (lane === 'g/10/100' && failProgressA) throw { status: 503 };
          removedProgress.push(messageId);
        },
      };
    });

    h.online();
    const outbox = h.create();
    try {
      await outbox.drain();
      expect(removedProgress).toEqual(['200|2']);
      expect(h.json.entries[0].progressMessageId).toBe('100|1');
      expect(h.json.entries[1].progressMessageId).toBeUndefined();

      await outbox.complete('dm-live', 'owner-dm', 'dm-while-progress-503');
      expect(sent).toEqual([{ lane: 'owner-dm', text: 'dm-while-progress-503' }]);

      failProgressA = false;
      await vi.advanceTimersByTimeAsync(1600);
      expect(removedProgress).toEqual(['200|2', '100|1']);

      failPrepareA = true;
      failPrepareB = true;
      await outbox.complete('wake-a', 'g/10/100', 'A-slow');
      await outbox.complete('wake-b', 'g/10/200', 'B-fast');
      expect(sent).toEqual([{ lane: 'owner-dm', text: 'dm-while-progress-503' }]);

      failPrepareA = false;
      failPrepareB = false;
      await vi.advanceTimersByTimeAsync(1600);
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast']);

      await vi.advanceTimersByTimeAsync(13_399);
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast']);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast', 'A-slow']);

      failPrepareA = true;
      await outbox.complete('after-stop', 'g/10/100', 'after-stop-msg');
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast', 'A-slow']);
      outbox.stop();
      failPrepareA = false;
      outbox.start();
      await outbox.drain();
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast', 'A-slow', 'after-stop-msg']);

      failPrepareA = true;
      await outbox.complete('before-inv', 'g/10/100', 'cancelled-msg');
      outbox.invalidate();
      failPrepareA = false;
      await outbox.complete('after-inv', 'g/10/100', 'fresh-after-inv');
      expect(sent.map(s => s.text)).toEqual(['dm-while-progress-503', 'B-fast', 'A-slow', 'after-stop-msg', 'fresh-after-inv']);
    } finally {
      outbox.stop();
      random.mockRestore();
    }
  });

  it('does not stall pending entries when the injected clock crosses lane or global backoff deadline during store.read', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.offline();
    const seeded = h.create();
    await seeded.complete('cross-a', 'g/10/100', 'A-cross');
    await seeded.complete('cross-b', 'g/10/200', 'B-slow');
    seeded.stop();

    let failA = true;
    let failB = true;
    const delivered: Array<{ lane: string; text: string }> = [];
    h.prepare.mockImplementation(async (lane: string) => {
      if (lane === 'g/10/100' && failA) throw { status: 429, global: false, retry_after: 5 };
      if (lane === 'g/10/200' && failB) throw { status: 429, global: false, retry_after: 20 };
      return {
        assertCurrent: () => {},
        send: async (text: string) => {
          delivered.push({ lane, text });
          return `m-${delivered.length}`;
        },
      };
    });

    h.online();
    const outbox = h.create();
    const rawRead = h.store.read;
    try {
      await outbox.drain();
      expect(delivered).toEqual([]);

      failA = false;
      h.advance(4_999);
      let readCalls = 0;
      h.store.read = () => {
        readCalls += 1;
        if (readCalls === 2) h.advance(2);
        return rawRead();
      };
      await outbox.drain();
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toEqual([{ lane: 'g/10/100', text: 'A-cross' }]);

      h.store.read = rawRead;
      h.offline();
      await outbox.complete('cross-g', 'owner-dm', 'G-cross');
      let failGlobal = true;
      h.prepare.mockImplementation(async (lane: string) => {
        if (failGlobal) {
          failGlobal = false;
          throw { status: 429, global: true, retry_after: 5 };
        }
        return {
          assertCurrent: () => {},
          send: async (text: string) => {
            delivered.push({ lane, text });
            return `m-${delivered.length}`;
          },
        };
      });
      h.online();
      await outbox.drain();
      expect(delivered).toEqual([{ lane: 'g/10/100', text: 'A-cross' }]);

      h.advance(4_999);
      let globalReadCalls = 0;
      h.store.read = () => {
        globalReadCalls += 1;
        if (globalReadCalls === 2) h.advance(2);
        return rawRead();
      };
      await outbox.drain();
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toEqual([
        { lane: 'g/10/100', text: 'A-cross' },
        { lane: 'owner-dm', text: 'G-cross' },
      ]);
    } finally {
      h.store.read = rawRead;
      outbox.stop();
    }
  });

  it('prevents stale in-flight prepare, removeProgress, and send rejections after invalidate or stop/start from poisoning new-generation backoff while keeping confirmed segment receipts', async () => {
    vi.useFakeTimers();
    const h = harness();
    const outbox = h.create();
    const delivered: Array<{ lane: string; text: string }> = [];

    const prepEntered = Promise.withResolvers<void>();
    const prepGate = Promise.withResolvers<never>();
    h.prepare.mockImplementationOnce(async () => {
      prepEntered.resolve();
      return prepGate.promise;
    });
    h.prepare.mockImplementation(async (lane: string) => ({
      assertCurrent: () => {},
      send: async (text: string) => {
        delivered.push({ lane, text });
        return `msg-${delivered.length}`;
      },
      removeProgress: async () => {},
    }));

    try {
      const oldA = outbox.complete('stale-prep-a', 'g/10/100', 'old-a');
      await prepEntered.promise;
      outbox.invalidate();
      const freshDm = outbox.complete('fresh-dm-1', 'owner-dm', 'fresh-dm-1');
      prepGate.reject({ status: 429, global: true, retry_after: 10 });
      expect(await oldA).toBe('cancelled');
      expect(await freshDm).toBe('delivered');
      expect(delivered).toEqual([{ lane: 'owner-dm', text: 'fresh-dm-1' }]);

      const progEntered = Promise.withResolvers<void>();
      const progGate = Promise.withResolvers<void>();
      h.offline();
      await outbox.complete('prog-stale', 'g/10/100', 'p', '100|9');
      const snap = h.json;
      const progEntry = snap.entries.find((e: { progressMessageId?: string }) => e.progressMessageId === '100|9');
      progEntry.state = 'delivered';
      progEntry.segments = [];
      h.contents = JSON.stringify(snap);
      h.prepare.mockImplementationOnce(async () => ({
        assertCurrent: () => {},
        send: async () => 'unused',
        removeProgress: async () => {
          progEntered.resolve();
          return progGate.promise;
        },
      }));
      h.online();
      const progDrain = outbox.drain();
      await progEntered.promise;
      outbox.invalidate();
      const freshDm2 = outbox.complete('fresh-dm-2', 'owner-dm', 'fresh-dm-2');
      progGate.reject({ status: 429, global: true, retry_after: 10 });
      await progDrain;
      expect(await freshDm2).toBe('delivered');
      expect(delivered.map(d => d.text)).toEqual(['fresh-dm-1', 'fresh-dm-2']);

      const sendRejectEntered = Promise.withResolvers<void>();
      const sendRejectGate = Promise.withResolvers<string>();
      h.prepare.mockImplementationOnce(async () => ({
        assertCurrent: () => {},
        send: async () => {
          sendRejectEntered.resolve();
          return sendRejectGate.promise;
        },
      }));
      const oldSend = outbox.complete('stale-send-429', 'g/10/100', 'retry-me');
      await sendRejectEntered.promise;
      outbox.stop();
      outbox.start();
      const dmAfterRestart = outbox.complete('fresh-dm-3', 'owner-dm', 'fresh-dm-3');
      sendRejectGate.reject({ status: 429, global: true, retry_after: 10 });
      await Promise.all([oldSend, dmAfterRestart]);
      expect(delivered.map(d => d.text)).toEqual(['fresh-dm-1', 'fresh-dm-2', 'retry-me', 'fresh-dm-3']);

      const seg0Entered = Promise.withResolvers<void>();
      const seg0Gate = Promise.withResolvers<string>();
      const segCalls: string[] = [];
      let firstSegAttempt = true;
      h.prepare.mockImplementation(async () => ({
        assertCurrent: () => {},
        send: async (text: string) => {
          segCalls.push(text);
          if (firstSegAttempt) {
            firstSegAttempt = false;
            seg0Entered.resolve();
            return seg0Gate.promise;
          }
          return `seg-msg-${segCalls.length}`;
        },
      }));
      const multiSeg = outbox.complete('multi-seg', 'g/10/100', 'x'.repeat(2500));
      await seg0Entered.promise;
      outbox.stop();
      outbox.start();
      seg0Gate.resolve('seg-msg-1');
      expect(await multiSeg).toBe('delivered');
      expect(segCalls).toHaveLength(2);
    } finally {
      outbox.stop();
    }
  });
});
