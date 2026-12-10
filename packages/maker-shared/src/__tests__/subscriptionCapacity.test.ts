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
  normalizeCapacityObservedPlanTier,
  normalizeCapacityPoolSlug,
  observeCapacityQuota,
  parseSubscriptionCapacityFile,
  percentileSorted,
  reconcileCapacityRecordPlanTier,
  recordCapacityTurn,
  type SubscriptionCapacityPoolRecord,
} from '../subscriptionCapacity';

const BASE_MS = Date.UTC(2026, 11, 1, 10, 0, 0);
const RESET_MS = BASE_MS + 5 * 86_400_000;
const WEEK_MINUTES = 10_080;

describe('subscriptionCapacity', () => {
  it('starts a sourced interval without billing the gap from a legacy baseline', () => {
    const quota = { accountScopeKey: 'openai:default', poolKey: 'weekly', resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 49, atMs: BASE_MS }).record;
    const booked = recordCapacityTurn(start, { ...quota, usd: 10, tokens: 1_000, atMs: BASE_MS + 1 });
    const restored = parseSubscriptionCapacityFile({ version: 1, pools: { weekly: booked } }).pools.weekly;
    const result = observeCapacityQuota(restored, {
      ...quota, quotaSource: 'codex-app-server', usedPercent: 65, atMs: BASE_MS + 2,
    });
    expect(result.sampleEmitted).toBe(false);
    expect(result.record.active).toMatchObject({ baselineUsedPercent: 65, segmentUsd: 0, quotaSource: 'codex-app-server' });
  });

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

    ({ record } = observeCapacityQuota(record, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS,
    }));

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
    expect(ready.fullUsd).toBeCloseTo(215, 4);
    expect(ready.remainingUsd).toBeCloseTo(215 * 0.79, 4);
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

    const cleanSegments: Array<[number, number]> = [
      [4.9, 32],
      [5.1, 37],
      [5.0, 42],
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

    expect(observe(record, 43.5, BASE_MS + 300_000).active)
      .toMatchObject({ baselineUsedPercent: 43.5, windowUsd: 0 });
    expect(observe(record, 45.5, BASE_MS + 300_000, RESET_MS + 7 * 86_400_000).active)
      .toMatchObject({ baselineUsedPercent: 45.5, windowUsd: 0 });
  });

  it('drops integer-percent samples kept from before the 5-point threshold', () => {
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
              deltaPercent: 1,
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

  it('invalidates capacity samples when planTier changes while preserving legacy backfill and transient gaps', () => {
    const t0 = BASE_MS;
    const weekReset = BASE_MS + 5 * 86_400_000;
    const pool = {
      accountScopeKey: 'plugin:antigravity:agy:default',
      poolKey: capacityGroupPoolKey('Gemini'),
      resetsAtMs: weekReset,
      windowMinutes: WEEK_MINUTES,
    };

    let record = observeCapacityQuota(undefined, { ...pool, usedPercent: 10, atMs: t0 }).record;
    record = recordCapacityTurn(record, {
      accountScopeKey: pool.accountScopeKey,
      poolKey: pool.poolKey,
      usd: 24.8,
      tokens: 80_000_000,
      atMs: t0 + 10_000,
    })!;
    record = observeCapacityQuota(record, { ...pool, usedPercent: 30, atMs: t0 + 20_000 }).record;
    expect(computeCapacityEstimate(record, { remainingPercent: 70, nowMs: t0 + 20_000 }))
      .toMatchObject({ status: 'ready', fullUsd: 124 });

    record = observeCapacityQuota(record, {
      ...pool,
      usedPercent: 31,
      atMs: t0 + 30_000,
      planTier: normalizeCapacityObservedPlanTier('plugin:agy', 'Google AI Pro'),
    }).record;
    expect(record.planTier).toBe('pro');
    expect(record.samples).toHaveLength(1);

    record = observeCapacityQuota(record, {
      ...pool,
      usedPercent: 32,
      atMs: t0 + 40_000,
      planTier: null,
    }).record;
    expect(record.planTier).toBe('pro');
    expect(record.samples).toHaveLength(1);

    const parsed = parseSubscriptionCapacityFile({
      version: 1,
      pools: { 'plugin:antigravity:agy:default|pool:gemini': record },
    }).pools['plugin:antigravity:agy:default|pool:gemini']!;
    expect(parsed.planTier).toBe('pro');

    const upgraded = observeCapacityQuota(parsed, {
      ...pool,
      usedPercent: 3,
      atMs: t0 + 50_000,
      planTier: normalizeCapacityObservedPlanTier('plugin:agy', 'Google AI Ultra'),
    });
    expect(upgraded.sampleEmitted).toBe(false);
    expect(upgraded.record.planTier).toBe('ultra');
    expect(upgraded.record.samples).toHaveLength(0);
    expect(upgraded.record.active?.baselineUsedPercent).toBe(3);
    expect(computeCapacityEstimate(upgraded.record, { remainingPercent: 97, nowMs: t0 + 50_000 }))
      .toMatchObject({ status: 'warming', fullUsd: null });
  });

  it('refines generic Claude max without clearing while invalidating pro-to-max and 5x-to-20x transitions', () => {
    const baseRecord: SubscriptionCapacityPoolRecord = {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: WEEK_MINUTES,
      planTier: normalizeCapacityObservedPlanTier('claude', 'max')!,
      active: null,
      samples: [{
        resetsAtMs: RESET_MS,
        deltaPercent: 20,
        usd: 60,
        tokens: 10_000_000,
        cacheReadTokens: 0,
        fullUsd: 300,
        fullTokens: 50_000_000,
        turnCount: 2,
        observedAtMs: BASE_MS,
      }],
      updatedAtMs: BASE_MS,
    };
    expect(baseRecord.planTier).toBe('max');

    const refined = reconcileCapacityRecordPlanTier(
      baseRecord,
      normalizeCapacityObservedPlanTier('claude', 'max_20x'),
    );
    expect(refined.samplesCleared).toBe(false);
    expect(refined.record.planTier).toBe('max-20x');
    expect(refined.record.samples).toHaveLength(1);

    const coarsened = reconcileCapacityRecordPlanTier(
      refined.record,
      normalizeCapacityObservedPlanTier('claude', 'max'),
    );
    expect(coarsened.changed).toBe(false);
    expect(coarsened.samplesCleared).toBe(false);
    expect(coarsened.record.planTier).toBe('max-20x');
    expect(coarsened.record.samples).toHaveLength(1);

    const downgraded = reconcileCapacityRecordPlanTier(
      refined.record,
      normalizeCapacityObservedPlanTier('claude', 'max_5x'),
      BASE_MS + 50_000,
    );
    expect(downgraded.changed).toBe(true);
    expect(downgraded.samplesCleared).toBe(true);
    expect(downgraded.record.planTier).toBe('max-5x');
    expect(downgraded.record.planTierUpdatedAtMs).toBe(BASE_MS + 50_000);
    expect(downgraded.record.active).toBeNull();
    expect(downgraded.record.samples).toHaveLength(0);

    const parsedDowngraded = parseSubscriptionCapacityFile({
      version: 1,
      pools: { 'anthropic:default|weekly': downgraded.record },
    }).pools['anthropic:default|weekly']!;
    expect(parsedDowngraded.planTierUpdatedAtMs).toBe(BASE_MS + 50_000);

    const staleAfterClear = observeCapacityQuota(parsedDowngraded, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 40_000,
      planTier: 'max-20x',
    });
    expect(staleAfterClear.record.active).toBeNull();
    expect(staleAfterClear.record.planTier).toBe('max-5x');

    const staleReconcile = reconcileCapacityRecordPlanTier(parsedDowngraded, 'max-20x', BASE_MS + 40_000);
    expect(staleReconcile.changed).toBe(false);
    expect(staleReconcile.record.planTier).toBe('max-5x');

    const freshAfterClear = observeCapacityQuota(parsedDowngraded, {
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 45,
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
      atMs: BASE_MS + 60_000,
      planTier: 'max-5x',
    });
    expect(freshAfterClear.record.active?.baselineUsedPercent).toBe(45);
    expect(freshAfterClear.record.planTier).toBe('max-5x');
  });

  it('drops stale lower-tier samples after two consecutive upward-shifted samples without falsely triggering on single spikes, model shifts, or downward pollution', () => {
    const pool = {
      accountScopeKey: 'plugin:antigravity:agy:default',
      poolKey: capacityGroupPoolKey('Gemini'),
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
    };
    let record = observeCapacityQuota(undefined, { ...pool, usedPercent: 0, atMs: BASE_MS }).record;
    let t = BASE_MS + 10_000;
    let used = 0;

    const addSegment = (usd: number, delta: number, weightedTokens = usd * 100_000) => {
      record = recordCapacityTurn(record, {
        accountScopeKey: pool.accountScopeKey,
        poolKey: pool.poolKey,
        usd,
        tokens: usd * 200_000,
        weightedTokens,
        atMs: t,
      })!;
      t += 10_000;
      used += delta;
      ({ record } = observeCapacityQuota(record, { ...pool, usedPercent: used, atMs: t }));
      t += 10_000;
    };

    addSegment(6.2, 5);
    addSegment(6.1, 5);
    addSegment(6.3, 5);
    addSegment(6.2, 5);
    expect(record.samples).toHaveLength(4);
    expect(computeCapacityEstimate(record, { remainingPercent: 80, nowMs: t }).fullUsd).toBeCloseTo(124.5, 1);

    addSegment(6.2, 5, 6.2 * 1_000_000);
    addSegment(6.2, 5, 6.2 * 1_000_000);
    expect(record.samples).toHaveLength(6);

    addSegment(1.5, 5);
    addSegment(1.5, 5);
    expect(record.samples).toHaveLength(8);
    expect(computeCapacityEstimate(record, { remainingPercent: 60, nowMs: t }).fullUsd).toBeCloseTo(124, 1);

    addSegment(30, 5);
    expect(record.samples).toHaveLength(9);
    expect(computeCapacityEstimate(record, { remainingPercent: 55, nowMs: t }).fullUsd).toBeCloseTo(124, 1);

    addSegment(31, 5);
    expect(record.samples).toHaveLength(2);
    const estimate = computeCapacityEstimate(record, { remainingPercent: 50, nowMs: t });
    expect(estimate.status).toBe('ready');
    expect(estimate.fullUsd).toBeCloseTo(615, 1);
  });

  it('preserves priced history when an unpriced recent sample leaves USD shift confirmation incomplete', () => {
    const pool = {
      accountScopeKey: 'plugin:antigravity:agy:default',
      poolKey: capacityGroupPoolKey('Gemini'),
      resetsAtMs: RESET_MS,
      windowMinutes: WEEK_MINUTES,
    };
    let record = observeCapacityQuota(undefined, { ...pool, usedPercent: 0, atMs: BASE_MS }).record;
    let t = BASE_MS + 10_000;
    let used = 0;

    const addSegment = (usd: number, delta: number, weightedTokens: number) => {
      record = recordCapacityTurn(record, {
        accountScopeKey: pool.accountScopeKey,
        poolKey: pool.poolKey,
        usd,
        tokens: weightedTokens,
        weightedTokens,
        atMs: t,
      })!;
      t += 10_000;
      used += delta;
      ({ record } = observeCapacityQuota(record, { ...pool, usedPercent: used, atMs: t }));
      t += 10_000;
    };

    addSegment(5, 5, 250_000);
    addSegment(5, 5, 250_000);
    expect(record.samples).toHaveLength(2);
    expect(computeCapacityEstimate(record, { remainingPercent: 90, nowMs: t }).fullUsd).toBeCloseTo(100, 1);

    addSegment(2.5, 5, 1_000_000);
    addSegment(0, 5, 1_000_000);
    expect(record.samples).toHaveLength(4);
    expect(computeCapacityEstimate(record, { remainingPercent: 80, nowMs: t }).fullUsd).toBeCloseTo(100, 1);
  });
});
