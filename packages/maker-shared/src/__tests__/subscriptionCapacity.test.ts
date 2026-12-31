import { describe, expect, it } from 'vitest';
import {
  CAPACITY_MIN_SAMPLE_DELTA_PERCENT,
  CAPACITY_REQUIRED_DELTA_PERCENT,
  CAPACITY_SAMPLE_RETENTION_MS,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  capacityPlanLabel,
  capacityPlanTierKey,
  compactCapacityPoolLabel,
  computeCapacityEstimate,
  formatCapacityMoney,
  formatCapacityTokens,
  normalizeCapacityPlanTier,
  normalizeCapacityPoolSlug,
  observeCapacityQuota,
  parseSubscriptionCapacityFile,
  percentileSorted,
  recordCapacityTurn,
  resolveMemberCapacityWeights,
  type SubscriptionCapacityEstimate,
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
      usedPercent: 5,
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

  it('freezes a reading taken during overlapping turns and settles it with their pre-reading share of spend', () => {
    const pool = { accountScopeKey: 'anthropic:a', poolKey: CAPACITY_WEEKLY_POOL_KEY };
    const quota = { ...pool, resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES, percentPrecision: 'integer' as const };
    const at = (seconds: number) => BASE_MS + seconds * 1_000;
    const launch = { localTurnTrackerId: 'launch-a' };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 12, atMs: at(0) }).record;
    const firstTurn = recordCapacityTurn(start, { ...pool, usd: 100, tokens: 3_000, atMs: at(100), spanStartMs: at(0) });
    const belowDouble = observeCapacityQuota(firstTurn, {
      ...quota, usedPercent: 21, atMs: at(190), ...launch, localTurnInFlight: true, localTurnsUnbookedSinceMs: at(100),
    });
    expect(belowDouble.record.active).toMatchObject({ baselineUsedPercent: 12, segmentUsd: 100 });
    expect(belowDouble.record.active?.pendingCut).toBeUndefined();

    const frozen = observeCapacityQuota(belowDouble.record, {
      ...quota, usedPercent: 22, atMs: at(200), ...launch, localTurnInFlight: true, localTurnsUnbookedSinceMs: at(100),
    });
    expect(frozen.sampleEmitted).toBe(false);
    expect(frozen.record.active).toMatchObject({
      baselineUsedPercent: 22,
      segmentUsd: 0,
      pendingCut: { baselineUsedPercent: 12, baselineAtMs: at(0), usedPercent: 22, atMs: at(200), segmentUsd: 100, turnTrackerId: 'launch-a' },
    });
    const restored = parseSubscriptionCapacityFile({ version: 1, pools: { weekly: frozen.record } }).pools.weekly;
    expect(restored?.active?.pendingCut).toEqual(frozen.record.active?.pendingCut);
    const writtenAfterFreeze = recordCapacityTurn(restored, { ...pool, usd: 10, tokens: 1_000, atMs: at(195), spanStartMs: at(150) });
    expect(writtenAfterFreeze?.active).toMatchObject({ segmentUsd: 0, pendingCut: { segmentUsd: 110 } });
    expect(recordCapacityTurn(restored, { ...pool, usd: 10, tokens: 1_000, atMs: at(0) })).toBe(restored);

    const secondTurn = recordCapacityTurn(restored, { ...pool, usd: 160, tokens: 3_000, atMs: at(300), spanStartMs: at(100) });
    const stillRunning = observeCapacityQuota(secondTurn, {
      ...quota, usedPercent: 27, atMs: at(320), ...launch, localTurnInFlight: true, localTurnsUnbookedSinceMs: at(150),
    });
    expect(stillRunning.sampleEmitted).toBe(false);
    const thirdTurn = recordCapacityTurn(stillRunning.record, { ...pool, usd: 80, tokens: 3_000, atMs: at(350), spanStartMs: at(150) });
    const settled = observeCapacityQuota(thirdTurn, {
      ...quota, usedPercent: 29, atMs: at(360), ...launch, localTurnInFlight: true, localTurnsUnbookedSinceMs: at(355),
    });
    expect(settled.record.samples).toMatchObject([{ deltaPercent: 10, usd: 200, fullUsd: 2_000, observedAtMs: at(200) }]);
    expect(settled.record.active).toMatchObject({ baselineUsedPercent: 22, segmentUsd: 140 });
    expect(settled.record.active?.pendingCut).toBeUndefined();

    const idle = observeCapacityQuota(settled.record, { ...quota, ...launch, usedPercent: 29, atMs: at(400) });
    expect(idle.record.samples).toHaveLength(2);
    expect(idle.record.samples[1]).toMatchObject({ deltaPercent: 7, usd: 140 });
    expect(idle.record.samples[1]?.fullUsd).toBeCloseTo(2_000, 6);
    expect(computeCapacityEstimate(idle.record, { nowMs: at(400) }).fullUsd).toBeCloseTo(2_000, 6);

    const relaunched = observeCapacityQuota(secondTurn, { ...quota, localTurnTrackerId: 'launch-b', usedPercent: 29, atMs: at(600) });
    expect(relaunched.record.samples).toEqual([]);
    expect(relaunched.record.active).toMatchObject({ baselineUsedPercent: 29, segmentUsd: 0, segmentTurns: 0 });
    expect(relaunched.record.active?.pendingCut).toBeUndefined();
    expect(relaunched.discardedSegment).toMatchObject({ reason: 'turn-tracking-restarted', turns: 3, usd: 260 });

    const relaunchedMidTurn = observeCapacityQuota(secondTurn, {
      ...quota, localTurnTrackerId: 'launch-b', usedPercent: 29, atMs: at(600), localTurnInFlight: true, localTurnsUnbookedSinceMs: at(500),
    });
    expect(relaunchedMidTurn.record.samples).toEqual([]);
    expect(relaunchedMidTurn.record.active).toMatchObject({
      baselineUsedPercent: 29,
      segmentUsd: 0,
      pendingCut: { usedPercent: 29, atMs: at(600), discard: true, segmentUsd: 0, turnTrackerId: 'launch-b' },
    });
    const relaunchedRestored = parseSubscriptionCapacityFile({ version: 1, pools: { weekly: relaunchedMidTurn.record } }).pools.weekly;
    expect(relaunchedRestored?.active?.pendingCut).toEqual(relaunchedMidTurn.record.active?.pendingCut);
    const straddling = recordCapacityTurn(relaunchedRestored, { ...pool, usd: 60, tokens: 3_000, atMs: at(700), spanStartMs: at(500) });
    expect(straddling?.active).toMatchObject({ segmentUsd: 30, pendingCut: { segmentUsd: 30 } });
    const discardSettled = observeCapacityQuota(straddling, { ...quota, localTurnTrackerId: 'launch-b', usedPercent: 31, atMs: at(720) });
    expect(discardSettled.record.samples).toEqual([]);
    expect(discardSettled.record.active).toMatchObject({ baselineUsedPercent: 29, segmentUsd: 30 });
    expect(discardSettled.record.active?.pendingCut).toBeUndefined();

    const reset = observeCapacityQuota(frozen.record, {
      ...quota, usedPercent: 2, resetsAtMs: RESET_MS + 7 * 86_400_000, atMs: at(500), ...launch, localTurnInFlight: true, localTurnsUnbookedSinceMs: at(100),
    });
    expect(reset.record.samples).toEqual([]);
    expect(reset.record.active?.pendingCut).toBeUndefined();
    expect(reset.discardedSegment).toMatchObject({ reason: 'window-reset', turns: 1, usd: 100 });
  });

  it('reports the local spend it throws away when the quota window restarts', () => {
    const pool = { accountScopeKey: 'anthropic:a', poolKey: CAPACITY_WEEKLY_POOL_KEY };
    const quota = { ...pool, resetsAtMs: RESET_MS, windowMinutes: WEEK_MINUTES, percentPrecision: 'integer' as const };
    const start = observeCapacityQuota(undefined, { ...quota, usedPercent: 12, atMs: BASE_MS });
    expect(start.discardedSegment).toBeUndefined();
    const booked = recordCapacityTurn(start.record, { ...pool, usd: 30, tokens: 3_000, atMs: BASE_MS + 10 });
    const shifted = observeCapacityQuota(booked, {
      ...quota, usedPercent: 14, resetsAtMs: RESET_MS + 86_400_000, atMs: BASE_MS + 20,
    });
    expect(shifted.discardedSegment).toEqual({
      reason: 'window-reset', turns: 1, droppedSamples: 0, usd: 30, baselineUsedPercent: 12, lastUsedPercent: 12, usedPercent: 14, resetShiftMinutes: 1_440,
    });
    expect(observeCapacityQuota(shifted.record, { ...quota, usedPercent: 3, resetsAtMs: RESET_MS + 2 * 86_400_000, atMs: BASE_MS + 30 }).discardedSegment)
      .toBeUndefined();
  });

  it.each([
    { account: { plan: 'max', planTier: 'max_5x', planDisplayName: 'Ultra' }, label: 'Ultra', tierKey: 'max-20x' },
    { account: { plan: 'max', planTier: 'max_20x', planDisplayName: 'Max' }, label: 'max_20x', tierKey: 'max-20x' },
    { account: { plan: 'max', planTier: 'max_5x', planDisplayName: 'Max' }, label: 'max_5x', tierKey: 'max-5x' },
    { account: { plan: 'max', planTier: 'max_20x', planDisplayName: 'Max 5x' }, label: 'Max 5x', tierKey: 'max-5x' },
  ])('reads the Claude tier from $account.planDisplayName before a stale $account.planTier', ({ account, label, tierKey }) => {
    expect(capacityPlanLabel('claude', account)).toBe(label);
    expect(normalizeCapacityPlanTier('claude', capacityPlanLabel('claude', account))?.tierKey).toBe(tierKey);
  });

  it.each([
    { account: { plan: 'team', planTier: 'max_5x', planDisplayName: 'Team' }, label: 'max_5x', tierKey: 'max-5x' },
    { account: { plan: 'team', planDisplayName: 'Team Premium' }, label: 'Team Premium', tierKey: 'max-5x' },
    { account: { plan: 'team', planTier: 'team_labs_premium', planDisplayName: 'Team' }, label: 'team_labs_premium', tierKey: 'max-5x' },
    { account: { plan: 'team', planTier: 'team_labs_standard', planDisplayName: 'Team' }, label: 'Team', tierKey: 'team' },
    { account: { plan: 'team', planTier: 'pro', planDisplayName: 'Team' }, label: 'Team', tierKey: 'team' },
    { account: { plan: 'free' }, label: null, tierKey: null },
  ])('separates premium Claude Team seats from standard ones for $account', ({ account, label, tierKey }) => {
    expect(capacityPlanLabel('claude', account)).toBe(label);
    expect(capacityPlanTierKey('claude', account)).toBe(tierKey);
    expect(capacityPlanTierKey('claude', { plan: tierKey })).toBe(tierKey);
  });

  it.each([
    ['anthropic-0b90b56c', 'max-20x', 'claude'], ['anthropic-sub-0b90b56c', 'max-20x', 'claude'],
    ['openai-0b90b56c', 'pro-lite', 'codex'], ['openai-sub-0b90b56c', 'pro-max', 'codex'],
  ])('reads the tier key sent for a %s share back as the same tier', (providerId, tierKey, family) => {
    expect(normalizeCapacityPlanTier(providerId, tierKey)).toMatchObject({ family, tierKey });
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
    expect(ready.fullUsd).toBeCloseTo(23.2 / 0.11, 4);
    expect(ready.remainingUsd).toBeCloseTo((23.2 / 0.11) * 0.79, 4);
    expect(ready.fullTokens).toBe(Math.round(4_640_000 / 0.11));
    expect(ready.remainingTokens).toBe(Math.round(Math.round(4_640_000 / 0.11) * 0.79));
    expect(ready.cacheReadRatio).toBeCloseTo((1_500_000 + 2_112_000) / 4_640_000, 4);
    expect(ready.currentWindowUsd).toBeCloseTo(23.2, 4);
    expect(ready.sampleCount).toBe(2);
    expect(ready.observedDeltaPercent).toBe(11);
  });

  it('rejects external-usage pollution via baseline advancement and delta-weighted trimming', () => {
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
    expect(estimate.fullUsd).toBeCloseTo(100, 6);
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
            sample(6, 800, BASE_MS - 2_000),
            sample(8, 840, BASE_MS - 1_000),
          ],
        },
      },
    }).pools['openai:a|weekly']!;
    expect(computeCapacityEstimate(stored, { nowMs: BASE_MS })).toMatchObject({ sampleCount: 5, observedDeltaPercent: 23 });
    expect(computeCapacityEstimate(stored, { nowMs: BASE_MS }).fullUsd).toBeCloseTo((27 + 30 + 33 + 48 + 67.2) / 0.23, 6);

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
      fullUsd: (48 + 67.2) / 0.14,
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

  it('keeps the measured capacity when another device on the same account pollutes most samples', () => {
    const sample = (deltaPercent: number, fullUsd: number, observedAtMs: number) => ({
      resetsAtMs: RESET_MS,
      deltaPercent,
      usd: (fullUsd * deltaPercent) / 100,
      tokens: fullUsd * deltaPercent * 1_000,
      cacheReadTokens: 0,
      fullUsd,
      fullTokens: fullUsd * 100_000,
      turnCount: 1,
      observedAtMs,
    });
    const record = parseSubscriptionCapacityFile({
      version: 1,
      pools: {
        'openai:a|weekly': {
          accountScopeKey: 'openai:a',
          poolKey: CAPACITY_WEEKLY_POOL_KEY,
          windowMinutes: WEEK_MINUTES,
          updatedAtMs: BASE_MS,
          active: null,
          samples: [
            sample(5, 80, BASE_MS - 7_000),
            sample(5, 100, BASE_MS - 6_000),
            sample(5, 120, BASE_MS - 5_000),
            sample(40, 1_000, BASE_MS - 4_000),
            sample(5, 150, BASE_MS - 3_000),
            sample(5, 200, BASE_MS - 2_000),
            sample(10, 1_000, BASE_MS - 1_000),
          ],
        },
      },
    }).pools['openai:a|weekly']!;

    expect(computeCapacityEstimate(record, { nowMs: BASE_MS })).toMatchObject({
      status: 'ready',
      sampleCount: 2,
      observedDeltaPercent: 50,
      fullUsd: 1_000,
      fullTokens: 100_000_000,
    });
  });

  it.each([
    { label: 'one sample reads far above the rest', samples: [[5, 100], [5, 100], [5, 100], [5, 100], [5, 1_000]], expected: { status: 'ready', sampleCount: 4, fullUsd: 100 } },
    { label: 'one contaminated sample spans most of the quota', samples: [[5, 1_000], [5, 1_000], [5, 1_000], [70, 100]], expected: { status: 'ready', sampleCount: 3, observedDeltaPercent: 15, fullUsd: 1_000 } },
    { label: 'a cleaner interval covers more quota than several small low samples combined', samples: [[5, 100], [5, 100], [5, 100], [5, 100], [60, 1_000]], expected: { status: 'ready', sampleCount: 1, observedDeltaPercent: 60, fullUsd: 1_000 } },
    { label: 'one high outlier is large but does not cover most of the quota', samples: [[5, 100], [5, 100], [5, 100], [5, 100], [20, 1_000]], expected: { status: 'ready', sampleCount: 4, observedDeltaPercent: 20, fullUsd: 100 } },
    { label: 'trimming leaves too little quota to trust', samples: [[5, 400], [5, 150]], expected: { status: 'warming', sampleCount: 1, fullUsd: null } },
  ])('keeps the estimate honest when $label', ({ samples, expected }) => {
    const record = parseSubscriptionCapacityFile({
      version: 1,
      pools: {
        'openai:a|weekly': {
          accountScopeKey: 'openai:a',
          poolKey: CAPACITY_WEEKLY_POOL_KEY,
          windowMinutes: WEEK_MINUTES,
          updatedAtMs: BASE_MS,
          active: null,
          samples: samples.map(([deltaPercent, fullUsd], index) => ({
            resetsAtMs: RESET_MS,
            deltaPercent,
            usd: (fullUsd! * deltaPercent!) / 100,
            tokens: 1_000_000,
            cacheReadTokens: 0,
            fullUsd,
            fullTokens: 100_000_000,
            weightedTokens: fullUsd! * deltaPercent! * 1_000,
            fullWeightedTokens: fullUsd! * 100_000,
            turnCount: 1,
            observedAtMs: BASE_MS - (samples.length - index) * 1_000,
          })),
        },
      },
    }).pools['openai:a|weekly']!;
    const estimate = computeCapacityEstimate(record, { nowMs: BASE_MS });
    expect(estimate).toMatchObject(expected);
    expect(estimate.fullWeightedTokens).toBe(expected.fullUsd === null ? undefined : expected.fullUsd * 100_000);
  });

  it.each([
    { basis: 'priced', priced: true, weighted: false },
    { basis: 'weighted', priced: false, weighted: true },
    { basis: 'priced with independent weighted coverage', priced: true, weighted: true },
  ])('reports cache reads from the same samples as the $basis estimate', ({ priced, weighted }) => {
    const estimate = computeCapacityEstimate({
      accountScopeKey: 'openai:a', poolKey: CAPACITY_WEEKLY_POOL_KEY, windowMinutes: WEEK_MINUTES,
      updatedAtMs: BASE_MS, active: null,
      samples: [5, 5, 40].map((deltaPercent, index) => ({
        resetsAtMs: RESET_MS, deltaPercent, tokens: 1_000_000,
        cacheReadTokens: index === 2 ? 0 : 900_000,
        usd: priced ? 5 : 0, fullUsd: priced ? 500 / deltaPercent : 0,
        fullTokens: 100_000_000 / deltaPercent, turnCount: 1, observedAtMs: BASE_MS + index,
        ...(weighted ? {
          weightedTokens: priced ? 80_000 * deltaPercent : 400_000,
          fullWeightedTokens: priced ? 8_000_000 : 40_000_000 / deltaPercent,
        } : {}),
      })),
    }, { nowMs: BASE_MS + 3 });
    expect(estimate).toMatchObject({
      status: 'ready', sampleCount: 2, observedDeltaPercent: 10, cacheReadRatio: 0.9,
    });
  });

  it.each([
    { pricedCount: 1, weightedCount: 3, fullUsd: null, fullWeightedTokens: 8_000_000, count: 3 },
    { pricedCount: 3, weightedCount: 1, fullUsd: 100, fullWeightedTokens: undefined, count: 3 },
  ])('reports only the capacity metrics with sufficient independent coverage ($pricedCount priced, $weightedCount weighted)', ({
    pricedCount, weightedCount, fullUsd, fullWeightedTokens, count,
  }) => {
    const record: SubscriptionCapacityPoolRecord = {
      accountScopeKey: 'openai:a', poolKey: CAPACITY_WEEKLY_POOL_KEY, windowMinutes: WEEK_MINUTES,
      updatedAtMs: BASE_MS, active: null,
      samples: Array.from({ length: 3 }, (_, index) => ({
        resetsAtMs: RESET_MS, deltaPercent: 5, tokens: 1_000_000, cacheReadTokens: 0,
        usd: index < pricedCount ? 5 : 0, fullUsd: index < pricedCount ? 100 : 0,
        fullTokens: 20_000_000, turnCount: 1, observedAtMs: BASE_MS - index * 1_000,
        ...(index < weightedCount ? { weightedTokens: 400_000, fullWeightedTokens: 8_000_000 } : {}),
      })),
    };
    const estimate = computeCapacityEstimate(record, { nowMs: BASE_MS, remainingPercent: 50 });
    expect(estimate).toMatchObject({
      status: 'ready', fullUsd, fullTokens: 20_000_000,
      sampleCount: count, observedDeltaPercent: 15,
      remainingUsd: fullUsd === null ? null : fullUsd / 2,
    });
    expect(estimate.fullWeightedTokens).toBe(fullWeightedTokens);
    expect(estimate.remainingWeightedTokens).toBe(fullWeightedTokens === undefined ? undefined : fullWeightedTokens / 2);
  });

  const readyEstimate = (fullUsd: number): SubscriptionCapacityEstimate => ({
    poolKey: CAPACITY_WEEKLY_POOL_KEY,
    windowMinutes: WEEK_MINUTES,
    status: 'ready',
    fullUsd,
    fullTokens: null,
    remainingUsd: null,
    remainingTokens: null,
    remainingPercent: null,
    currentWindowUsd: 0,
    currentWindowTokens: 0,
    cacheReadRatio: null,
    sampleCount: 2,
    observedDeltaPercent: 20,
    requiredDeltaPercent: CAPACITY_REQUIRED_DELTA_PERCENT,
    updatedAtMs: BASE_MS,
  });

  it.each([
    { label: 'max_20x', otherPlan: 'Max', expectedUsd: 1_200 },
    { label: 'Max 20x', otherPlan: 'Pro', expectedUsd: 240 },
  ])('scales a measured Claude $label week to an unmeasured $otherPlan by weekly multiples', ({ label, otherPlan, expectedUsd }) => {
    const [, other] = resolveMemberCapacityWeights([
      { id: 'measured', family: 'claude', plan: label, primaryWindowMinutes: WEEK_MINUTES, estimate: readyEstimate(2_400) },
      { id: 'other', family: 'claude', plan: otherPlan, primaryWindowMinutes: WEEK_MINUTES },
    ]);
    expect(other).toMatchObject({ source: 'tier-scaled', fullUsd: expectedUsd });
  });

  it('scales a measured ChatGPT Pro Max week to Pro Lite by the published weekly multiples', () => {
    const [, lite] = resolveMemberCapacityWeights([
      { id: 'max', family: 'codex', plan: 'promax', primaryWindowMinutes: WEEK_MINUTES, estimate: readyEstimate(1_650) },
      { id: 'lite', family: 'codex', plan: 'prolite', primaryWindowMinutes: WEEK_MINUTES },
    ]);
    expect(lite).toMatchObject({ source: 'tier-scaled', fullUsd: 330 });
  });
});
