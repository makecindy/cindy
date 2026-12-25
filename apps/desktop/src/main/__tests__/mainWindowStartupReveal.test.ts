import { describe, expect, it, vi } from 'vitest';

import {
  createStartupReveal,
  type StartupRevealTrigger,
} from '../mainWindowStartupReveal';

interface FakeTimer {
  callback: () => void;
  delayMs: number;
  cancelled: boolean;
}

function createHarness(options: { destroyed?: boolean } = {}) {
  const timers: FakeTimer[] = [];
  const revealed: StartupRevealTrigger[] = [];
  const window = { isDestroyed: vi.fn(() => options.destroyed === true) };
  const cancel = vi.fn((handle: unknown) => {
    const timer = handle as FakeTimer;
    timer.cancelled = true;
  });

  const reveal = createStartupReveal({
    window,
    reveal: (trigger) => {
      revealed.push(trigger);
    },
    schedule: (callback, delayMs) => {
      const timer: FakeTimer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel,
    fallbackDelayMs: 5_000,
  });

  return {
    revealed,
    timers,
    cancel,
    reveal,
    runFallbacks: () => {
      for (const timer of timers) {
        if (!timer.cancelled) timer.callback();
      }
    },
  };
}

describe('createStartupReveal', () => {
  it('reveals the window once when ready-to-show arrives', () => {
    const harness = createHarness();

    harness.reveal.onReadyToShow();

    expect(harness.revealed).toEqual(['ready-to-show']);
  });

  it('cancels the pending fallback when ready-to-show arrives first', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();
    harness.reveal.onReadyToShow();
    harness.runFallbacks();

    expect(harness.revealed).toEqual(['ready-to-show']);
    expect(harness.cancel).toHaveBeenCalledOnce();
  });

  it('reveals the window anyway when ready-to-show never arrives', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();

    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]?.delayMs).toBe(5_000);
    expect(harness.revealed).toEqual([]);

    harness.runFallbacks();

    expect(harness.revealed).toEqual(['load-timeout']);
  });

  it('does not reveal twice when ready-to-show arrives after the fallback', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();
    harness.runFallbacks();
    harness.reveal.onReadyToShow();

    expect(harness.revealed).toEqual(['load-timeout']);
  });

  it('does not reveal a window that was destroyed before the fallback', () => {
    const harness = createHarness({ destroyed: true });

    harness.reveal.onDidFinishLoad();
    harness.runFallbacks();

    expect(harness.revealed).toEqual([]);
  });
});
