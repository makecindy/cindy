// @vitest-environment jsdom
// Tier: unit/jsdom. Protects the jsdom teardown barrier against React 19
// scheduler `setImmediate` callbacks racing with Vitest's `setTimeout(0)`
// environment teardown (`ReferenceError: window is not defined`).
// Failure modes covered:
// 1. A queued `setImmediate` callback must execute before the drain resolves.
// 2. Active fake timers must not stall teardown draining.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { drainPendingJsdomImmediates } from '../../test/vitest/jsdom-teardown-setup';

describe('drainPendingJsdomImmediates', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drains queued setImmediate callbacks while window is still defined', async () => {
    const events: string[] = [];
    setImmediate(() => {
      events.push(`immediate:${typeof window}`);
    });

    await drainPendingJsdomImmediates();
    events.push('drained');

    expect(events).toEqual(['immediate:object', 'drained']);
  });

  it('resolves without hanging when fake timers replace global setImmediate', async () => {
    vi.useFakeTimers();

    await expect(drainPendingJsdomImmediates()).resolves.toBeUndefined();
  });
});
