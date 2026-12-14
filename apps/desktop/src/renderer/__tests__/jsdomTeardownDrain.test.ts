// @vitest-environment jsdom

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
