/**
 * Tests for `@cindy/maker-shared/subscription-capacity`.
 *
 * Covers the pure state machine, anti-pollution P75 aggregation, reset-window boundaries,
 * warming threshold, multi-pool isolation, persistence sanitization, and display formatting.
 */
import { describe, expect, it } from 'vitest';
import {
  CAPACITY_MIN_SAMPLE_DELTA_PERCENT,
  CAPACITY_REQUIRED_DELTA_PERCENT,
  CAPACITY_SAMPLE_RETENTION_MS,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  compactCapacityPoolLabel,
  computeCapacityEstimate,
  formatCapacityMoney,
  formatCapacityTokens,
  normalizeCapacityPoolSlug,
  observeCapacityQuota,
  parseSubscriptionCapacityFile,
  percentileSorted,
  recordCapacityTurn,
  type SubscriptionCapacityPoolRecord,
} from '../subscriptionCapacity';

const BASE_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
const RESET_MS = BASE_MS + 5 * 86_400_000;
const WEEK_MINUTES = 10_080;

describe('subscriptionCapacity', () => {
  it('ignores unbracketed turns before any baseline quota snapshot exists', () => {
    const afterTurn = recordCapacityTurn(undefined, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 15,
      tokens: 2_000_000,
      cacheReadTokens: 1_600_000,
      atMs: BASE_MS,
    });
    expect(afterTurn).toBeUndefined();
  });

  it('holds the baseline for a quota reading taken mid-turn so the turn pairs with its full delta', () => {
    const pool = { accountScopeKey: 'openai:default', poolKey: CAPACITY_WEEKLY_POOL_KEY };
    const quota = { ...pool, resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 0, atMs: BASE_MS }).record;
    const midTurn = observeCapacityQuota(start, {
      ...quota,
      usedPercent: 6,
      atMs: BASE_MS + 10,
      localTurnInFlight: true,
    });
    expect(midTurn.sampleEmitted).toBe(false);
    expect(midTurn.record?.active?.baselineUsedPercent).toBe(0);

    const settled = recordCapacityTurn(midTurn.record, { ...pool, usd: 40, tokens: 3_000, atMs: BASE_MS + 20 });
    const closing = observeCapacityQuota(settled, { ...quota, usedPercent: 8, atMs: BASE_MS + 30 });
    expect(closing.record.samples).toMatchObject([{ deltaPercent: 8, usd: 40, fullUsd: 500 }]);

    // Without a local turn in flight the same rise is external usage and advances the baseline.
    const otherStart = observeCapacityQuota(undefined, { ...quota, usedPercent: 0, atMs: BASE_MS }).record;
    const external = observeCapacityQuota(otherStart, { ...quota, usedPercent: 6, atMs: BASE_MS + 10 });
    expect(external.sampleEmitted).toBe(false);
    expect(external.record?.active?.baselineUsedPercent).toBe(6);
  });

  it('waits for the in-flight turn before sampling when earlier spend is still unsettled', () => {
    const pool = { accountScopeKey: 'openai:default', poolKey: CAPACITY_WEEKLY_POOL_KEY };
    const quota = { ...pool, resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 0, atMs: BASE_MS }).record;
    const settledFirst = recordCapacityTurn(start, { ...pool, usd: 10, tokens: 3_000, atMs: BASE_MS + 10 });
    // The next turn is running and its own consumption is already visible: no sample yet, keep the baseline.
    const midNextTurn = observeCapacityQuota(settledFirst, {
      ...quota,
      usedPercent: 6,
      atMs: BASE_MS + 20,
      localTurnInFlight: true,
    });
    expect(midNextTurn.sampleEmitted).toBe(false);
    expect(midNextTurn.record?.active?.baselineUsedPercent).toBe(0);
    expect(midNextTurn.record?.active?.segmentUsd).toBe(10);

    const settledSecond = recordCapacityTurn(midNextTurn.record, { ...pool, usd: 40, tokens: 3_000, atMs: BASE_MS + 30 });
    const closing = observeCapacityQuota(settledSecond, { ...quota, usedPercent: 10, atMs: BASE_MS + 40 });
    expect(closing.record.samples).toMatchObject([{ deltaPercent: 10, usd: 50, fullUsd: 500 }]);
  });

  it('does not pair late-settled spend with a later percentage segment', () => {
    const pool = { accountScopeKey: 'openai:default', poolKey: CAPACITY_WEEKLY_POOL_KEY };
    const quota = { ...pool, resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 10, atMs: BASE_MS }).record;
    const advanced = observeCapacityQuota(start, { ...quota, usedPercent: 30, atMs: BASE_MS + 20 });
    expect(advanced.sampleEmitted).toBe(false);
    const delayed = recordCapacityTurn(advanced.record, { ...pool, usd: 15, tokens: 3_000, atMs: BASE_MS + 10 });
    const next = observeCapacityQuota(delayed, { ...quota, usedPercent: 33, atMs: BASE_MS + 30 });
    expect(next.record.samples).toEqual([]);

    const timely = recordCapacityTurn(next.record, { ...pool, usd: 15, tokens: 3_000, atMs: BASE_MS + 50 });
    const olderQuota = observeCapacityQuota(timely, { ...quota, usedPercent: 36, atMs: BASE_MS + 40 });
    expect(olderQuota.sampleEmitted).toBe(false);
    const closing = observeCapacityQuota(olderQuota.record, { ...quota, usedPercent: 53, atMs: BASE_MS + 60 });
    expect(closing.record.samples).toMatchObject([{ deltaPercent: 20, usd: 15, fullUsd: 75 }]);
  });

  it('calibrates a weekly capacity estimate after reaching the warming threshold across multiple segments', () => {
    let record: SubscriptionCapacityPoolRecord | undefined;

    // Baseline at 10% used.
    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
    }));

    // Segment 1: $10 spent, +5% used -> fullUsd = $200, still warming (5% < 10%).
    record = recordCapacityTurn(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 10,
      tokens: 2_000_000,
      cacheReadTokens: 1_500_000,
      atMs: BASE_MS + 60_000,
    });
    const obs1 = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 15,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 120_000,
    });
    record = obs1.record;
    expect(obs1.sampleEmitted).toBe(true);

    const warming = computeCapacityEstimate(record, { remainingPercent: 85, nowMs: BASE_MS + 120_000 });
    expect(warming.status).toBe('warming');
    expect(warming.fullUsd).toBeNull();
    expect(warming.observedDeltaPercent).toBe(5);
    expect(warming.requiredDeltaPercent).toBe(CAPACITY_REQUIRED_DELTA_PERCENT);
    expect(warming.sampleCount).toBe(1);

    // Identical repeated observation is strictly idempotent.
    const repeat = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 15,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 180_000,
    });
    expect(repeat.sampleEmitted).toBe(false);
    expect(repeat.record.samples).toHaveLength(1);

    // Segment 2: $13.20 spent, +6% used -> fullUsd = $220; cumulative Δp = 11% >= 10% -> ready!
    record = recordCapacityTurn(repeat.record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 13.2,
      tokens: 2_640_000,
      cacheReadTokens: 2_112_000,
      atMs: BASE_MS + 240_000,
    });
    const obs2 = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 21,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 300_000,
    });
    record = obs2.record;
    expect(obs2.sampleEmitted).toBe(true);

    const ready = computeCapacityEstimate(record, { remainingPercent: 79, nowMs: BASE_MS + 300_000 });
    expect(ready.status).toBe('ready');
    // P75 of [200, 220] = 200 + 0.75 * 20 = 215
    expect(ready.fullUsd).toBeCloseTo(215, 4);
    expect(ready.remainingUsd).toBeCloseTo(215 * 0.79, 4);
    // tokensPerUsd = 4,640,000 / 23.2 = 200,000 -> fullTokens = 43,000,000
    expect(ready.fullTokens).toBe(43_000_000);
    expect(ready.remainingTokens).toBe(Math.round(43_000_000 * 0.79));
    expect(ready.cacheReadRatio).toBeCloseTo((1_500_000 + 2_112_000) / 4_640_000, 4);
    expect(ready.currentWindowUsd).toBeCloseTo(23.2, 4);
    expect(ready.sampleCount).toBe(2);
    expect(ready.observedDeltaPercent).toBe(11);
  });

  it('rejects external-usage pollution via baseline advancement and P75 aggregation', () => {
    let record: SubscriptionCapacityPoolRecord | undefined;
    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'openai:acct-1',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 0,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
    }));

    // Pure external usage: +12% used on another device with 0 local turns.
    // Must advance baseline to 12% WITHOUT emitting a $0 sample.
    const externalOnly = observeCapacityQuota(record, {
      accountScopeKey: 'openai:acct-1',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 12,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 60_000,
    });
    expect(externalOnly.sampleEmitted).toBe(false);
    expect(externalOnly.record.samples).toHaveLength(0);
    expect(externalOnly.record.active?.baselineUsedPercent).toBe(12);
    record = externalOnly.record;

    // Mixed polluted segment: $5 local + $10 external -> +15% used -> apparent fullUsd = $33.33 (polluted low!)
    record = recordCapacityTurn(record, {
      accountScopeKey: 'openai:acct-1',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 5,
      tokens: 1_000_000,
      atMs: BASE_MS + 120_000,
    });
    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'openai:acct-1',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 27,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 180_000,
    }));

    // Three clean local segments at ~$100 fullUsd each.
    const cleanSegments: Array<[number, number]> = [
      [4.9, 32], // +5% -> $98
      [5.1, 37], // +5% -> $102
      [5.0, 42], // +5% -> $100
    ];
    let t = BASE_MS + 240_000;
    for (const [usd, nextUsed] of cleanSegments) {
      record = recordCapacityTurn(record, {
        accountScopeKey: 'openai:acct-1',
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        usd,
        tokens: usd * 200_000,
        atMs: t,
      });
      t += 60_000;
      ({ record } = observeCapacityQuota(record, {
        accountScopeKey: 'openai:acct-1',
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        usedPercent: nextUsed,
        resetsAtMs: RESET_MS,
        windowMinutes: WEEK_MINUTES,
        atMs: t,
      }));
      t += 60_000;
    }

    const estimate = computeCapacityEstimate(record!, { remainingPercent: 58, nowMs: t });
    expect(estimate.status).toBe('ready');
    // Sorted fullUsd: [33.33, 98, 100, 102] -> P75 = 100 + 0.25 * (102 - 100) = 100.5
    expect(estimate.fullUsd).toBeCloseTo(100.5, 2);
  });

  it('resets active window cleanly without emitting cross-reset samples', () => {
    let record: SubscriptionCapacityPoolRecord | undefined;
    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 80,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
    }));
    record = recordCapacityTurn(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 4,
      tokens: 800_000,
      atMs: BASE_MS + 60_000,
    });

    // Window rolls over to next week (usedPercent drops to 5%, new resetsAtMs).
    const rolled = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 5,
      resetsAtMs: RESET_MS + 7 * 86_400_000,
      windowMinutes: WEEK_MINUTES,
      atMs: RESET_MS + 60_000,
    });
    expect(rolled.sampleEmitted).toBe(false);
    expect(rolled.record.samples).toHaveLength(0);
    expect(rolled.record.active?.baselineUsedPercent).toBe(5);
    expect(rolled.record.active?.windowUsd).toBe(0);
  });

  it('keeps the segment through a small dip while the reported reset time stays put', () => {
    // 2026-12-04 (a Claude Max account): its usage endpoint (integer) and SDK headers (decimal)
    // alternate, and a reading 0.6 points under the last one restarted the window although
    // resetsAt never moved, wiping two calibrated segments ($81 of local spend).
    const observe = (
      record: SubscriptionCapacityPoolRecord | undefined,
      usedPercent: number,
      atMs: number,
      resetsAtMs = RESET_MS,
    ) => observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent,
      resetsAtMs,
      windowMinutes: WEEK_MINUTES,
      atMs,
      percentPrecision: 'integer',
    }).record;
    let record = observe(undefined, 40, BASE_MS);
    record = recordCapacityTurn(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 30,
      tokens: 1_000_000,
      atMs: BASE_MS + 60_000,
    })!;
    record = observe(record, 41.6, BASE_MS + 120_000);
    record = observe(record, 41, BASE_MS + 180_000);
    expect(record.active).toMatchObject({ baselineUsedPercent: 40, segmentUsd: 30, windowUsd: 30 });
    record = observe(record, 46, BASE_MS + 240_000);
    expect(record.samples).toMatchObject([{ deltaPercent: 6, usd: 30, fullUsd: 500 }]);

    // A larger drop, or a reset time that moved, is still a new window.
    expect(observe(record, 43.5, BASE_MS + 300_000).active)
      .toMatchObject({ baselineUsedPercent: 43.5, windowUsd: 0 });
    expect(observe(record, 45.5, BASE_MS + 300_000, RESET_MS + 7 * 86_400_000).active)
      .toMatchObject({ baselineUsedPercent: 45.5, windowUsd: 0 });
  });

  it('drops integer-percent samples kept from before the 5-point threshold', () => {
    // A Codex account kept six Δp=3 samples recorded before integer pools needed 5 points. Each
    // carries up to ±33% rounding error, and together they set the P75 of its estimate.
    const sample = (deltaPercent: number, fullUsd: number, observedAtMs: number) => ({
      resetsAtMs: RESET_MS,
      deltaPercent,
      usd: (fullUsd * deltaPercent) / 100,
      tokens: 1_000_000,
      cacheReadTokens: 0,
      fullUsd,
      fullTokens: 100_000_000,
      turnCount: 1,
      observedAtMs,
    });
    const stored = parseSubscriptionCapacityFile({
      version: 1,
      pools: {
        'openai:a|weekly': {
          accountScopeKey: 'openai:a',
          poolKey: CAPACITY_WEEKLY_POOL_KEY,
          windowMinutes: WEEK_MINUTES,
          updatedAtMs: BASE_MS - 1_000,
          active: null,
          samples: [
            sample(3, 900, BASE_MS - 5_000),
            sample(3, 1_000, BASE_MS - 4_000),
            sample(3, 1_100, BASE_MS - 3_000),
            sample(6, 400, BASE_MS - 2_000),
            sample(8, 420, BASE_MS - 1_000),
          ],
        },
      },
    }).pools['openai:a|weekly']!;
    expect(computeCapacityEstimate(stored, { nowMs: BASE_MS })).toMatchObject({ sampleCount: 5, fullUsd: 1_000 });

    const { record } = observeCapacityQuota(stored, {
      accountScopeKey: 'openai:a',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 20,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
      percentPrecision: 'integer',
    });
    expect(record.samples.map((entry) => entry.deltaPercent)).toEqual([6, 8]);
    expect(computeCapacityEstimate(record, { nowMs: BASE_MS })).toMatchObject({
      status: 'ready',
      sampleCount: 2,
      fullUsd: 415,
    });
    // The pool stays integer after a restart.
    expect(parseSubscriptionCapacityFile({ version: 1, pools: { pool: record } }).pools.pool)
      .toMatchObject({ percentPrecision: 'integer' });
  });

  it('waits until Δp >= 3% before emitting a sample so integer rounding noise does not distort estimates', () => {
    let record: SubscriptionCapacityPoolRecord | undefined;
    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'provider:xai',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
    }));
    record = recordCapacityTurn(record, {
      accountScopeKey: 'provider:xai',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 2,
      tokens: 400_000,
      atMs: BASE_MS + 60_000,
    });
    const smallDelta = observeCapacityQuota(record, {
      accountScopeKey: 'provider:xai',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10 + CAPACITY_MIN_SAMPLE_DELTA_PERCENT - 1,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 120_000,
    });
    expect(smallDelta.sampleEmitted).toBe(false);
    expect(smallDelta.record.active?.baselineUsedPercent).toBe(10);
    expect(smallDelta.record.active?.segmentUsd).toBe(2);
  });

  it('prunes expired samples beyond retention window and sanitizes parsed files', () => {
    const oldMs = BASE_MS - CAPACITY_SAMPLE_RETENTION_MS - 1_000;
    const raw = {
      version: 1,
      pools: {
        'anthropic:default|weekly': {
          accountScopeKey: 'anthropic:default',
          poolKey: 'weekly',
          windowMinutes: WEEK_MINUTES,
          active: null,
          samples: [
            {
              resetsAtMs: null,
              deltaPercent: 15,
              usd: 30,
              tokens: 5_000_000,
              cacheReadTokens: 3_000_000,
              fullUsd: 200,
              fullTokens: 33_333_333,
              turnCount: 4,
              observedAtMs: oldMs,
            },
            {
              resetsAtMs: null,
              deltaPercent: 1, // invalid (< 3%)
              usd: 2,
              tokens: 100_000,
              cacheReadTokens: 0,
              fullUsd: 200,
              fullTokens: 10_000_000,
              turnCount: 1,
              observedAtMs: BASE_MS,
            },
          ],
          updatedAtMs: BASE_MS,
        },
        corrupted: 'not-an-object',
      },
    };
    const parsed = parseSubscriptionCapacityFile(raw);
    expect(Object.keys(parsed.pools)).toEqual(['anthropic:default|weekly']);
    expect(parsed.pools['anthropic:default|weekly']!.samples).toHaveLength(1);
    const estimate = computeCapacityEstimate(parsed.pools['anthropic:default|weekly']!, {
      remainingPercent: 50,
      nowMs: BASE_MS,
    });
    expect(estimate.status).toBe('warming');
    expect(estimate.sampleCount).toBe(0);
  });

  it.each([
    ['Gemini Models', 'Gemini', 'gemini'],
    ['Claude and GPT Models', 'Claude & GPT', 'claude-gpt'],
    ['  文心\u00a0AND\nGPT MoDeLs', '文心 & GPT', '文心-gpt'],
    ['Claude and and GPT Models', 'Claude & and GPT', 'claude-and-gpt'],
    ['Claude and GPT Models ', 'Claude & GPT Models', 'claude-gpt-models'],
    ['and Gemini and', 'and Gemini and', 'and-gemini-and'],
    ['  Models', 'Models', 'models'],
    ['-- & --', '-- & --', 'default'],
  ])('keeps the display name and persisted group key for %j', (raw, label, slug) => {
    expect(compactCapacityPoolLabel(raw)).toBe(label);
    expect(normalizeCapacityPoolSlug(raw)).toBe(slug);
    expect(capacityGroupPoolKey(raw)).toBe('pool:' + slug);
  });

  it('formats capacity money & tokens cleanly', () => {
    expect(percentileSorted([100, 200, 300, 400], 0.75)).toBe(325);
    expect(formatCapacityMoney(220.4, 'en-US')).toBe('~$220');
    expect(formatCapacityMoney(4.56, 'en-US')).toBe('~$4.6');
    expect(formatCapacityMoney(12_500, 'en-US')).toBe('~$12.5k');
    expect(formatCapacityTokens(42_500_000)).toBe('42.5M');
    expect(formatCapacityTokens(1_250_000_000)).toBe('1.3B');
    expect(formatCapacityTokens(850_000)).toBe('850k');
    expect(formatCapacityTokens(999_990)).toBe('1M');
    expect(formatCapacityTokens(999_990_000)).toBe('1B');
    expect(formatCapacityTokens(400)).toBe('<1k');
  });

  it('guards against NaN usedPercent, out-of-order timestamps, $0 turns, and incompatible window lengths', () => {
    const t0 = BASE_MS;
    const weekReset = BASE_MS + 5 * 86_400_000;
    let rec = observeCapacityQuota(undefined, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 20,
      resetsAtMs: weekReset,
      windowMinutes: 10_080,
      atMs: t0,
    }).record;

    // $0 turn with tokens must be ignored so it cannot bias fullTokens
    const afterZero = recordCapacityTurn(rec, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 0,
      tokens: 5_000_000,
      atMs: t0 + 10_000,
    });
    expect(afterZero?.active?.segmentTokens).toBe(0);

    rec = recordCapacityTurn(rec, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 10,
      tokens: 1_000_000,
      atMs: t0 + 20_000,
    })!;

    // NaN usedPercent must not reset active window
    const afterNan = observeCapacityQuota(rec, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: Number.NaN,
      resetsAtMs: weekReset,
      windowMinutes: 10_080,
      atMs: t0 + 30_000,
    });
    expect(afterNan.sampleEmitted).toBe(false);
    expect(afterNan.record.active?.baselineUsedPercent).toBe(20);
    expect(afterNan.record.active?.segmentUsd).toBe(10);

    // Out-of-order stale snapshot with lower usedPercent must be dropped
    const afterStale = observeCapacityQuota(rec, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 12,
      resetsAtMs: weekReset,
      windowMinutes: 10_080,
      atMs: t0 - 60_000,
    });
    expect(afterStale.sampleEmitted).toBe(false);
    expect(afterStale.record.active?.baselineUsedPercent).toBe(20);
    expect(afterStale.record.active?.segmentUsd).toBe(10);

    // Emit valid sample at t0 + 40s (20% -> 25%, $10 -> fullUsd $200)
    const emitted = observeCapacityQuota(rec, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 25,
      resetsAtMs: weekReset,
      windowMinutes: 10_080,
      atMs: t0 + 40_000,
    });
    expect(emitted.sampleEmitted).toBe(true);
    expect(emitted.record.samples).toHaveLength(1);

    // Incompatible window length (5h vs 7d) clears incompatible sample history
    const incompatible = observeCapacityQuota(emitted.record, {
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 30,
      resetsAtMs: t0 + 5 * 3_600_000,
      windowMinutes: 300,
      atMs: t0 + 50_000,
    });
    expect(incompatible.sampleEmitted).toBe(false);
    expect(incompatible.record.samples).toHaveLength(0);
    expect(incompatible.record.windowMinutes).toBe(300);
  });
});
