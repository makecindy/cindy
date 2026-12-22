import { describe, expect, it } from 'vitest';

import {
  COUNTDOWN_TICK_FAST_MS,
  COUNTDOWN_TICK_SLOW_MS,
  RESET_PENDING_MAX_MS,
  ROLLUP_DURATION_MS,
  computeCountdownTickDelayMs,
  rollupDisplayPercent,
  shouldCelebrateQuotaReset,
  type ChipWindowSlot,
} from '../components/status/quotaResetRollup';

function slot(overrides: Partial<ChipWindowSlot>): ChipWindowSlot {
  return { key: 'claude-5h', remainingPercent: 0, resetsAtMs: null, ...overrides };
}

describe('shouldCelebrateQuotaReset', () => {
  it('triggers when the same window rolls to the next cycle with remaining restored', () => {
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 0, resetsAtMs: 1_000_000 }),
      slot({ remainingPercent: 100, resetsAtMs: 19_000_000 }),
      1_000_000,
    )).toBe(true);
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 92, resetsAtMs: 1_000_000 }),
      slot({ remainingPercent: 100, resetsAtMs: 19_000_000 }),
      1_000_000,
    )).toBe(true);
  });

  it('does not infer a reset from a percentage jump without cycle evidence', () => {
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 3 }),
      slot({ remainingPercent: 100 }),
    )).toBe(false);
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 60 }),
      slot({ remainingPercent: 72 }),
    )).toBe(false);
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 10 }),
      slot({ remainingPercent: 70 }),
    )).toBe(false);
  });

  it.each([
    [2_000_000, 2_000_000],
    [2_000_000, 1_500_000],
    [2_000_000, 2_001_000],
    [1_000_001, 19_000_000],
    [500_000, 900_000],
    [null, 2_000_000],
    [500_000, null],
    [Number.NaN, 2_000_000],
    [500_000, Number.POSITIVE_INFINITY],
  ])('rejects unconfirmed reset times %s → %s', (previousReset, nextReset) => {
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 60, resetsAtMs: previousReset }),
      slot({ remainingPercent: 98, resetsAtMs: nextReset }),
      1_000_000,
    )).toBe(false);
  });

  it('does not celebrate unchanged or sub-point remaining values even across cycles', () => {
    for (const remainingPercent of [98, 98.1, Number.NaN]) {
      expect(shouldCelebrateQuotaReset(
        slot({ remainingPercent: 98, resetsAtMs: 500_000 }),
        slot({ remainingPercent, resetsAtMs: 2_000_000 }),
        1_000_000,
      )).toBe(false);
    }
  });

  it('never triggers across window identities, on decreases, or without a baseline', () => {
    expect(shouldCelebrateQuotaReset(
      slot({ key: 'claude-weekly:total', remainingPercent: 0 }),
      slot({ key: 'claude-weekly:Fable', remainingPercent: 100 }),
    )).toBe(false);
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 100, resetsAtMs: 1_000_000 }),
      slot({ remainingPercent: 40, resetsAtMs: 1_000_000 }),
    )).toBe(false);
    expect(shouldCelebrateQuotaReset(null, slot({ remainingPercent: 100 }))).toBe(false);
    expect(shouldCelebrateQuotaReset(slot({ remainingPercent: 0 }), null)).toBe(false);
    expect(shouldCelebrateQuotaReset(
      slot({ remainingPercent: 50, resetsAtMs: 1_000_000 }),
      slot({ remainingPercent: 50, resetsAtMs: 1_000_000 }),
    )).toBe(false);
  });
});

describe('rollupDisplayPercent', () => {
  it('starts at 0, ends at the target, and is monotonic in between', () => {
    expect(rollupDisplayPercent(100, 0)).toBe(0);
    expect(rollupDisplayPercent(100, -5)).toBe(0);
    expect(rollupDisplayPercent(100, ROLLUP_DURATION_MS)).toBe(100);
    expect(rollupDisplayPercent(100, ROLLUP_DURATION_MS + 500)).toBe(100);
    let last = -1;
    for (let elapsed = 0; elapsed <= ROLLUP_DURATION_MS; elapsed += 100) {
      const value = rollupDisplayPercent(100, elapsed);
      expect(value).toBeGreaterThanOrEqual(last);
      last = value;
    }
  });

  it('ease-out: the first half covers most of the distance (数字前快后慢地跳)', () => {
    expect(rollupDisplayPercent(100, ROLLUP_DURATION_MS / 2)).toBeGreaterThan(80);
  });

  it('scales to non-100 targets (重置后立即有少量使用的快照)', () => {
    expect(rollupDisplayPercent(98, ROLLUP_DURATION_MS)).toBe(98);
    expect(rollupDisplayPercent(98, ROLLUP_DURATION_MS / 2)).toBeLessThan(98);
  });
});

describe('computeCountdownTickDelayMs', () => {
  const now = 10_000_000;

  it('ticks per second inside the last minute (含刚过点的宽限)', () => {
    expect(computeCountdownTickDelayMs([now + 45_000], now)).toBe(COUNTDOWN_TICK_FAST_MS);
    expect(computeCountdownTickDelayMs([now + 60_500], now)).toBe(COUNTDOWN_TICK_FAST_MS);
    expect(computeCountdownTickDelayMs([now - 2_000], now)).toBe(COUNTDOWN_TICK_FAST_MS);
    expect(computeCountdownTickDelayMs([now + 7 * 24 * 3600 * 1000, now + 30_000], now))
      .toBe(COUNTDOWN_TICK_FAST_MS);
  });

  it('stays on the slow minute tick otherwise', () => {
    expect(computeCountdownTickDelayMs([], now)).toBe(COUNTDOWN_TICK_SLOW_MS);
    expect(computeCountdownTickDelayMs([null], now)).toBe(COUNTDOWN_TICK_SLOW_MS);
    expect(computeCountdownTickDelayMs([now + 5 * 60_000], now)).toBe(COUNTDOWN_TICK_SLOW_MS);
    expect(computeCountdownTickDelayMs([now - 60_000], now)).toBe(COUNTDOWN_TICK_SLOW_MS);
  });

  it('never overshoots the pending-expiry boundary (悬念超时即刻退出, 不多挂一分钟)', () => {
    expect(computeCountdownTickDelayMs([now - (RESET_PENDING_MAX_MS - 20_000)], now))
      .toBe(20_000);
    expect(computeCountdownTickDelayMs([now - (RESET_PENDING_MAX_MS + 60_000)], now))
      .toBe(COUNTDOWN_TICK_SLOW_MS);
    expect(computeCountdownTickDelayMs([now - (RESET_PENDING_MAX_MS - 200)], now))
      .toBe(COUNTDOWN_TICK_FAST_MS);
  });

  it('never overshoots the last-minute boundary (剩 75 秒不能僵住一分钟)', () => {
    expect(computeCountdownTickDelayMs([now + 75_000], now)).toBe(75_000 - 61_000);
    expect(computeCountdownTickDelayMs([now + 90_000], now)).toBe(29_000);
    expect(computeCountdownTickDelayMs([now + 61_200], now)).toBe(COUNTDOWN_TICK_FAST_MS);
    expect(computeCountdownTickDelayMs([now + 7 * 24 * 3600 * 1000, now + 75_000], now))
      .toBe(75_000 - 61_000);
  });
});
