import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
