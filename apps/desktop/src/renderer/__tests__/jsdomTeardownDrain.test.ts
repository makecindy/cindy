// @vitest-environment jsdom
// Tier: unit/jsdom. Protects the jsdom teardown barrier against React 19
// scheduler `setImmediate` callbacks racing with Vitest's `setTimeout(0)`
// environment teardown (`ReferenceError: window is not defined`).
// Failure modes covered:
// 1. Queued `setImmediate` callbacks — including continuations re-queued from
//    within a callback (e.g. React scheduler yielding on `hasMoreWork`) — must
//    execute while `window` is still defined before the drain resolves.
// 2. Self-requeueing loops must terminate cleanly at the `maxTurns` bound.
// 3. Active fake timers must not stall teardown draining.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { drainPendingJsdomImmediates } from '../../test/vitest/jsdom-teardown-setup';

describe('drainPendingJsdomImmediates', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drains queued and re-queued setImmediate callbacks while window is still defined', async () => {
    const events: string[] = [];
    setImmediate(() => {
      events.push(`turn1:${typeof window}`);
      setImmediate(() => {
        events.push(`turn2:${typeof window}`);
        Promise.resolve().then(() => {
          setImmediate(() => {
            events.push(`turn3:${typeof window}`);
          });
        });
      });
    });

    await drainPendingJsdomImmediates();
    events.push('drained');

    expect(events).toEqual(['turn1:object', 'turn2:object', 'turn3:object', 'drained']);
  });

  it('stops at maxTurns when a callback keeps re-queueing itself', async () => {
    let ticks = 0;
    let handle: NodeJS.Immediate | null = null;
    const scheduleNext = () => {
      ticks += 1;
      handle = setImmediate(scheduleNext);
    };
    handle = setImmediate(scheduleNext);

    try {
      await drainPendingJsdomImmediates(3);
      expect(ticks).toBeGreaterThanOrEqual(3);
    } finally {
      if (handle) clearImmediate(handle);
    }
  });

  it('resolves without hanging when fake timers replace global setImmediate', async () => {
    vi.useFakeTimers();

    await expect(drainPendingJsdomImmediates()).resolves.toBeUndefined();
  });
});
