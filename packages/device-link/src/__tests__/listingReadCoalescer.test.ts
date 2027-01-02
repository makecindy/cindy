import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '../protocol.js';
import { RemoteListingReadCoalescer } from '../listingReadCoalescer.js';

describe('RemoteListingReadCoalescer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears stale follow-up timer on promotion so later admission extension enforces admissionDeadlineAt', async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const advance = async (ms: number) => {
      nowMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    const coalescer = new RemoteListingReadCoalescer(() => nowMs);
    const key = { channel: 'maker:list-agent-commands', args: ['/repo'] as unknown[] };
    const freshKey = { channel: 'maker:list-agent-commands', args: ['/repo', { forceReload: true }] as unknown[] };

    let resolveFirst!: (value: { ok: true; result: unknown }) => void;
    let firstDispatched = false;
    const first = coalescer.run(
      'scope',
      'desktop',
      key,
      'foreground',
      5_000,
      undefined,
      (_p, _b, exec) => exec(),
      () => {
        firstDispatched = true;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      },
    )!;
    expect(firstDispatched).toBe(true);

    let promotedExec: (() => Promise<unknown>) | null = null;
    let promotedDispatched = false;
    const schedulePromoted = (_p: unknown, _b: () => number, exec: () => Promise<unknown>) => {
      promotedExec = exec;
      return new Promise<never>(() => {});
    };

    await advance(10);
    const waiterA = coalescer
      .run(
        'scope',
        'desktop',
        freshKey,
        'foreground',
        50_000,
        undefined,
        schedulePromoted,
        () => {
          promotedDispatched = true;
          return new Promise(() => {});
        },
      )!
      .catch((error: unknown) => error);

    await advance(90);
    resolveFirst({ ok: true, result: ['first'] });
    await expect(first).resolves.toEqual({ ok: true, result: ['first'] });
    expect(promotedExec).not.toBeNull();
    expect(promotedDispatched).toBe(false);

    await advance(5_000);
    const waiterB = coalescer
      .run(
        'scope',
        'desktop',
        key,
        'foreground',
        50_000,
        undefined,
        schedulePromoted,
        () => new Promise(() => {}),
      )!
      .catch((error: unknown) => error);

    let settledA = false;
    void waiterA.then(() => {
      settledA = true;
    });
    let settledB = false;
    void waiterB.then(() => {
      settledB = true;
    });

    await advance(25_000);
    await Promise.resolve();
    expect(settledA).toBe(true);
    expect(settledB).toBe(false);
    expect(await waiterA).toMatchObject({ code: 'BACKPRESSURE', inFlight: false });
  });

  it('preserves everDispatched INVOKE_TIMEOUT semantics when a wire-timed-out waiter promotes and expires in admission', async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const advance = async (ms: number) => {
      nowMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    const coalescer = new RemoteListingReadCoalescer(() => nowMs);
    const key = { channel: 'maker:list-agent-commands', args: ['/repo'] as unknown[] };

    let rejectFirstWire!: (error: unknown) => void;
    let scheduleCalls = 0;
    let rejectPromotedSchedule!: (error: unknown) => void;
    const schedule = (_p: unknown, _b: () => number, exec: () => Promise<unknown>) => {
      scheduleCalls += 1;
      if (scheduleCalls === 1) return exec();
      return new Promise<never>((_resolve, reject) => {
        rejectPromotedSchedule = reject;
      });
    };

    const first = coalescer
      .run(
        'scope',
        'desktop',
        key,
        'foreground',
        5_000,
        undefined,
        schedule,
        () => new Promise((_resolve, reject) => {
          rejectFirstWire = reject;
        }),
      )!
      .catch((error: unknown) => error);

    await advance(3_000);
    const longWaiter = coalescer
      .run(
        'scope',
        'desktop',
        key,
        'foreground',
        25_000,
        undefined,
        schedule,
        () => new Promise(() => {}),
      )!
      .catch((error: unknown) => error);

    await advance(1_999);
    const wireTimeout = new DeviceLinkError('INVOKE_TIMEOUT', 'wire timed out');
    wireTimeout.inFlight = true;
    rejectFirstWire(wireTimeout);

    expect(await first).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
    await Promise.resolve();
    expect(scheduleCalls).toBe(2);

    const bp = new DeviceLinkError('BACKPRESSURE', 'admission expired');
    bp.inFlight = false;
    rejectPromotedSchedule(bp);
    expect(await longWaiter).toMatchObject({ code: 'INVOKE_TIMEOUT', inFlight: true });
  });
});
