import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMinuteClock, MINUTE_CLOCK_TICK_MS, type MinuteClockActivity } from '../minuteClock';

function fakeActivity(initiallyActive = true) {
  let active = initiallyActive;
  let onChange: (() => void) | null = null;
  const watch = vi.fn((listener: () => void) => {
    onChange = listener;
    return () => {
      onChange = null;
    };
  });
  const activity: MinuteClockActivity = { isActive: () => active, watch };
  return {
    activity,
    watch,
    watching: () => onChange !== null,
    set(next: boolean) {
      active = next;
      onChange?.();
    },
  };
}

describe('createMinuteClock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-16T12:00:30.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('owns no timer and no platform listener until the first subscriber', () => {
    const fake = fakeActivity();
    createMinuteClock({ activity: fake.activity });

    expect(vi.getTimerCount()).toBe(0);
    expect(fake.watch).not.toHaveBeenCalled();
  });

  it('shares one timer across subscribers and ticks on wall-clock minute boundaries', () => {
    const fake = fakeActivity();
    const clock = createMinuteClock({ activity: fake.activity });
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();
    clock.subscribe(a);
    clock.subscribe(b);
    clock.subscribe(c);
    a.mockClear();

    expect(vi.getTimerCount()).toBe(1);
    expect(fake.watch).toHaveBeenCalledTimes(1);

    // 12:00:30 -> the first tick waits for 12:01:00, then every full minute.
    vi.advanceTimersByTime(29_999);
    expect(a).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(c).toHaveBeenCalledTimes(1);
    expect(clock.getSnapshot()).toBe(Date.parse('2026-06-16T12:01:00.000Z'));

    vi.advanceTimersByTime(MINUTE_CLOCK_TICK_MS);
    expect(a).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('pauses in the background and refreshes at once on return after a long lock', () => {
    const fake = fakeActivity();
    const clock = createMinuteClock({ activity: fake.activity });
    const listener = vi.fn();
    clock.subscribe(listener);
    listener.mockClear();

    fake.set(false);
    expect(vi.getTimerCount()).toBe(0);

    // Locked for 23 minutes: nothing ticks in the background.
    vi.advanceTimersByTime(23 * MINUTE_CLOCK_TICK_MS);
    expect(listener).not.toHaveBeenCalled();

    fake.set(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(clock.getSnapshot()).toBe(Date.parse('2026-06-16T12:23:30.000Z'));
    expect(vi.getTimerCount()).toBe(1);
  });

  it('starts paused when the first subscriber arrives in the background', () => {
    const fake = fakeActivity(false);
    const clock = createMinuteClock({ activity: fake.activity });
    clock.subscribe(vi.fn());

    expect(vi.getTimerCount()).toBe(0);
    fake.set(true);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('clears the timer and detaches the listener after the last unsubscribe', () => {
    const fake = fakeActivity();
    const clock = createMinuteClock({ activity: fake.activity });
    const offA = clock.subscribe(vi.fn());
    const offB = clock.subscribe(vi.fn());

    offA();
    expect(vi.getTimerCount()).toBe(1);
    expect(fake.watching()).toBe(true);
    offA();
    expect(vi.getTimerCount()).toBe(1);

    offB();
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.watching()).toBe(false);
  });

  it('re-reads the wall clock when a subscriber returns after an idle gap', () => {
    const clock = createMinuteClock();
    clock.subscribe(vi.fn())();
    vi.setSystemTime(new Date('2026-06-16T15:00:00.000Z'));

    clock.subscribe(vi.fn());
    expect(clock.getSnapshot()).toBe(Date.parse('2026-06-16T15:00:00.000Z'));
  });
});
