/**
 * Tests for `@cindy/maker-shared/quota-pool-math` and upgraded capacity weight resolution.
 *
 * 测试价值
 * - 生产入口与可观察结果：调用 `computeWeightedQuotaPool`、`extractAccountQuotaState`、
 *   `resolveMemberCapacityWeights`、`computeWeightedEffectiveTokens` 与 `willLeaveQuotaUnused`，
 *   验证跨端合并供应商/智能路由的容量加权余量%、5h/周双层锁定量、30 分钟聚类恢复波次、恢复节奏与 10% 统一快过期门槛。
 * - Bug／规则依据：2026-12-05 用户裁决（1A 双层可用口径 + 2A 等效价值加权 + 恢复波次与周期节奏提示），
 *   解决此前 Pro(100%) + Max20x(0%) 虚报 50%、5h 与周窗各端口径割裂、无报价模型丢轮及整数百分比抖动问题。
 * - 现有覆盖缺口：此前无容量加权池聚合、5h 解锁波次、同档位先验借用及无报价 weightedTokens 校准的测试。
 * - 最小失败输入：1 个 Pro(100%) + 1 个 Max 20x(0%) 合并池在旧等权平均下错误输出 50%；5h=0%/7d=80% 在旧周优先下错误输出 80%。
 * - tier：unit（纯数学，无 I/O 与 DOM，node 环境 < 1s）。
 */
import { describe, expect, it } from 'vitest';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  computeCapacityEstimate,
  computeWeightedEffectiveTokens,
  observeCapacityQuota,
  recordCapacityTurn,
  resolveMemberCapacityWeights,
  type SubscriptionCapacityEstimate,
  type SubscriptionCapacityPoolRecord,
} from '../subscriptionCapacity';
import {
  computeWeightedQuotaPool,
  extractAccountQuotaState,
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  projectPoolPercentAt,
  shouldShowRecoveryPreview,
  summarizePoolExpiring,
} from '../quotaPoolMath';
import { willLeaveQuotaUnused } from '../quotaLevel';

const NOW = Date.UTC(2026, 11, 5, 9, 30, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

function readyEst(overrides: Partial<SubscriptionCapacityEstimate> = {}): SubscriptionCapacityEstimate {
  return {
    poolKey: CAPACITY_WEEKLY_POOL_KEY,
    windowMinutes: 10_080,
    status: 'ready',
    fullUsd: 1200,
    fullTokens: 2_400_000_000,
    remainingUsd: 600,
    remainingTokens: 1_200_000_000,
    remainingPercent: 50,
    currentWindowUsd: 100,
    currentWindowTokens: 200_000_000,
    cacheReadRatio: 0.95,
    sampleCount: 4,
    observedDeltaPercent: 16,
    requiredDeltaPercent: 10,
    updatedAtMs: NOW,
    ...overrides,
  };
}

describe('quotaPoolMath & upgraded subscriptionCapacity', () => {
  it('weights heterogeneous plans accurately instead of unweighted 50/50 averaging', () => {
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'pro',
          name: 'Pro',
          family: 'claude',
          plan: 'Pro',
          usage: { claude: { sevenDay: { utilization: 0, resetsAt: (NOW + 5 * DAY) / 1000 } } },
        },
        {
          id: 'max20',
          name: 'Max 20x',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 100, resetsAt: (NOW + 20 * HOUR) / 1000 } } },
        },
      ],
      NOW,
    );

    // 1 / (1 + 20) = 4.76% -> 5%, NOT 50%!
    expect(pool.usableNowPercent).toBe(5);
    expect(pool.cycleRemainingPercent).toBe(5);
    expect(pool.lockedByShortPercent).toBe(0);
    expect(pool.hasWeightedCapacity).toBe(true);
    expect(pool.members.find((m) => m.id === 'max20')?.sharePercent).toBe(95);
    expect(pool.members.find((m) => m.id === 'pro')?.sharePercent).toBe(5);
    // Max 20x resets in 20h -> restores +95% back to 100%.
    expect(pool.recovery.nextWave).toMatchObject({
      kind: 'refill',
      deltaPercent: 95,
      projectedPercent: 100,
      memberCount: 1,
    });
  });

  it('models 5h throttling as dual-layer usableNow vs cycleRemaining and forecasts 5h unlock wave', () => {
    const fiveHourEst = readyEst({
      poolKey: CAPACITY_FIVE_HOUR_POOL_KEY,
      windowMinutes: 300,
      fullUsd: 180,
      fullTokens: 360_000_000,
    });
    const weeklyEst = readyEst({ fullUsd: 1400, fullTokens: 2_500_000_000 });
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'claude-1',
          name: 'Claude Max',
          family: 'claude',
          plan: 'Max 20x',
          usage: {
            claude: {
              fiveHour: { utilization: 100, resetsAt: (NOW + 2 * HOUR) / 1000 },
              sevenDay: { utilization: 20, resetsAt: (NOW + 4 * DAY) / 1000 },
            },
          },
          capacity: [weeklyEst, fiveHourEst],
        },
      ],
      NOW,
    );

    expect(pool.usableNowPercent).toBe(0);
    expect(pool.cycleRemainingPercent).toBe(80);
    expect(pool.lockedByShortPercent).toBe(80);
    expect(pool.shortThrottled).toBe(true);
    expect(pool.recovery.waves).toHaveLength(2);
    expect(pool.recovery.waves[0]).toMatchObject({
      kind: 'unlock',
      deltaPercent: 80,
      projectedPercent: 80,
      deltaTokens: 360_000_000,
    });
    expect(pool.recovery.waves[1]).toMatchObject({
      kind: 'refill',
      deltaPercent: 20,
      projectedPercent: 100,
      deltaTokens: 500_000_000,
    });
    expect(pool.recovery.cadence.shortIntervalMinutes).toBe(300);
    expect(pool.recovery.cadence.shortTypicalTokens).toBe(360_000_000);
  });

  it('keeps multi-account pool on cycle capacity while any account is runnable, and switches to dual-layer 5h throttle only when all accounts are 5h-blocked', () => {
    const weeklyEst = readyEst({ fullUsd: 1000, fullTokens: 2_000_000_000 });
    // Case 1: Only 1 of 2 accounts is 5h-blocked; sibling is healthy -> NOT shortThrottled.
    const partial = computeWeightedQuotaPool(
      [
        {
          id: 'acct-a',
          name: 'Account A',
          family: 'claude',
          usage: {
            claude: {
              fiveHour: { utilization: 100, resetsAt: (NOW + 2 * HOUR) / 1000 },
              sevenDay: { utilization: 20, resetsAt: (NOW + 3 * DAY) / 1000 },
            },
          },
          capacity: [weeklyEst],
        },
        {
          id: 'acct-b',
          name: 'Account B',
          family: 'claude',
          usage: {
            claude: {
              fiveHour: { utilization: 40, resetsAt: (NOW + 4 * HOUR) / 1000 },
              sevenDay: { utilization: 40, resetsAt: (NOW + 5 * DAY) / 1000 },
            },
          },
          capacity: [weeklyEst],
        },
      ],
      NOW,
    );

    expect(partial.shortThrottled).toBe(false);
    // Weighted cycle remaining = (80% + 60%) / 2 = 70%, NOT distorted down to 30%.
    expect(partial.usableNowPercent).toBe(70);
    expect(partial.cycleRemainingPercent).toBe(70);
    expect(partial.lockedByShortPercent).toBe(0);
    // Recovery only forecasts cycle refills (70% -> 80% -> 100%), no false 5h unlock wave.
    expect(partial.recovery.waves.every((w) => w.kind === 'refill')).toBe(true);
    expect(partial.recovery.waves.reduce((sum, w) => sum + w.deltaPercent, 0)).toBe(30);
    // Per-member detail still shows acct-a is individually 5h-throttled.
    expect(partial.members.find((m) => m.id === 'acct-a')).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 80,
    });

    // Case 2: ALL accounts in the pool hit 5h limit (0% usable) while weekly remains -> shortThrottled!
    const allBlocked = computeWeightedQuotaPool(
      [
        {
          id: 'acct-a',
          name: 'Account A',
          family: 'claude',
          usage: {
            claude: {
              fiveHour: { utilization: 100, resetsAt: (NOW + 1 * HOUR) / 1000 },
              sevenDay: { utilization: 20, resetsAt: (NOW + 3 * DAY) / 1000 },
            },
          },
          capacity: [weeklyEst],
        },
        {
          id: 'acct-b',
          name: 'Account B',
          family: 'claude',
          usage: {
            claude: {
              fiveHour: { utilization: 100, resetsAt: (NOW + 3 * HOUR) / 1000 },
              sevenDay: { utilization: 40, resetsAt: (NOW + 5 * DAY) / 1000 },
            },
          },
          capacity: [weeklyEst],
        },
      ],
      NOW,
    );

    expect(allBlocked.shortThrottled).toBe(true);
    expect(allBlocked.usableNowPercent).toBe(0);
    expect(allBlocked.cycleRemainingPercent).toBe(70);
    expect(allBlocked.lockedByShortPercent).toBe(70);
    expect(allBlocked.recovery.nextWave).toMatchObject({
      kind: 'unlock',
      deltaPercent: 40,
      projectedPercent: 40,
    });
  });

  it('clusters simultaneous multi-account resets, deduplicates same login, and borrows sibling tier capacity', () => {
    const calibratedMax = readyEst({ fullUsd: 1400, fullTokens: 2_500_000_000 });
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'local-a',
          dedupeKey: 'claude:fp:aaa',
          name: 'Account A',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 12, resetsAt: (NOW + 6 * DAY) / 1000 } } },
          capacity: [calibratedMax],
        },
        // Duplicate of Account A seen on another computer -> must be deduplicated.
        {
          id: 'remote-a',
          dedupeKey: 'claude:fp:aaa',
          name: 'Account A · Mini',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 12, resetsAt: (NOW + 6 * DAY) / 1000 } } },
        },
        // Uncalibrated sibling of same tier -> borrows $1400 / 2.5B immediately.
        {
          id: 'local-b',
          dedupeKey: 'claude:fp:bbb',
          name: 'Account B',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 100, resetsAt: (NOW + 20 * HOUR) / 1000 } } },
        },
      ],
      NOW,
    );

    expect(pool.measuredMemberCount).toBe(2);
    expect(pool.calibrationCoverage).toBe('full');
    expect(pool.usableNowPercent).toBe(44); // (88% + 0%) / 2
    expect(pool.totalFullTokens).toBe(5_000_000_000);
    expect(pool.totalRemainingTokens).toBe(2_200_000_000);
    expect(pool.recovery.nextWave).toMatchObject({
      kind: 'refill',
      deltaPercent: 50,
      projectedPercent: 94,
      deltaTokens: 2_500_000_000,
    });
    expect(pool.recovery.cadence.staggeredWavesPerCycle).toBe(2);
    expect(pool.recovery.cadence.averageWaveIntervalMs).toBe(Math.round((7 * DAY) / 2));
  });

  it('prevents unknown-tier accounts from collapsing to weight=1 beside calibrated peers', () => {
    const resolved = resolveMemberCapacityWeights([
      { id: 'cal', family: 'claude', plan: 'Max 20x', estimate: readyEst({ fullUsd: 1400 }) },
      { id: 'unknown-peer', family: 'claude', plan: null, estimate: null },
    ]);
    expect(resolved[0]!.share).toBeCloseTo(0.5, 4);
    expect(resolved[1]!.share).toBeCloseTo(0.5, 4);
    expect(resolved[1]!.source).toBe('equal');
    expect(resolved[1]!.fullUsd).toBeNull();
  });

  it('calibrates unpriced models via cache-weighted effective tokens and uses 5% threshold for integer local samples', () => {
    const quota = {
      accountScopeKey: 'openai:acct-1',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      resetsAtMs: NOW + 5 * DAY,
      windowMinutes: 10_080,
      percentPrecision: 'integer' as const,
    };
    let rec: SubscriptionCapacityPoolRecord | undefined = observeCapacityQuota(undefined, {
      ...quota,
      usedPercent: 10,
      atMs: NOW,
    }).record;

    // Unpriced turn ($0) still records weighted effective tokens.
    const wt = computeWeightedEffectiveTokens({
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 1_000_000,
      cacheCreateTokens: 0,
    }); // 100k + 100k + 100k = 300k
    expect(wt).toBe(300_000);

    rec = recordCapacityTurn(rec, {
      accountScopeKey: quota.accountScopeKey,
      poolKey: quota.poolKey,
      usd: 0,
      tokens: 1_120_000,
      cacheReadTokens: 1_000_000,
      weightedTokens: wt,
      atMs: NOW + 1_000,
    });

    // +3% on an integer source with local spend holds off until +5% to avoid ±33% rounding noise.
    const obs3 = observeCapacityQuota(rec, { ...quota, usedPercent: 13, atMs: NOW + 2_000 });
    expect(obs3.sampleEmitted).toBe(false);

    // +5% emits a weightedTokens-calibrated sample without fabricating fullUsd.
    const obs5 = observeCapacityQuota(obs3.record, { ...quota, usedPercent: 15, atMs: NOW + 3_000 });
    expect(obs5.sampleEmitted).toBe(true);
    expect(obs5.record.samples[0]?.fullUsd).toBe(0);
    expect(obs5.record.samples[0]?.fullWeightedTokens).toBeCloseTo(6_000_000, 0);

    // Second +5% segment reaches 10% ready threshold.
    rec = recordCapacityTurn(obs5.record, {
      accountScopeKey: quota.accountScopeKey,
      poolKey: quota.poolKey,
      usd: 0,
      tokens: 1_120_000,
      cacheReadTokens: 1_000_000,
      weightedTokens: wt,
      atMs: NOW + 4_000,
    });
    const obs10 = observeCapacityQuota(rec, { ...quota, usedPercent: 20, atMs: NOW + 5_000 });
    const est = computeCapacityEstimate(obs10.record, { remainingPercent: 80, nowMs: NOW + 5_000 });
    expect(est.status).toBe('ready');
    expect(est.fullUsd).toBeNull();
    expect(est.fullWeightedTokens).toBe(6_000_000);
    expect(est.fullTokens).toBe(22_400_000);
  });

  it('unifies expiring-soon waste threshold at 10% across quotaLevel', () => {
    const windowMs = 7 * DAY;
    // 6h left, 10% remaining -> projected unused ~6.7% (<10%) -> NOT expiring.
    expect(willLeaveQuotaUnused({ usedPercent: 90, windowMs, leftMs: 6 * HOUR })).toBe(false);
    // 6h left, 14% remaining -> projected unused ~10.8% (>=10%) -> expiring!
    expect(willLeaveQuotaUnused({ usedPercent: 86, windowMs, leftMs: 6 * HOUR })).toBe(true);
  });

  it('extractAccountQuotaState isolates plugin model groups cleanly', () => {
    const state = extractAccountQuotaState(
      {
        usage: {
          plugin: {
            windows: [
              { label: 'Gemini Models · Weekly', remainingPercent: 85, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080 },
              { label: 'Claude and GPT Models · Weekly', remainingPercent: 5, resetsAt: NOW + 2 * DAY, windowMinutes: 10_080 },
            ],
          },
        },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      },
      NOW,
    );
    expect(state?.usableNowPercent).toBe(85);
    expect(state?.cycleRemainingPercent).toBe(85);
  });

  it('converts expiring-unused accounts into pool-total percentage and calibrated tokens', () => {
    const proEst = readyEst({ fullUsd: 70, fullTokens: 140_000_000 });
    const maxEst = readyEst({ fullUsd: 1330, fullTokens: 2_660_000_000 });
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'pro',
          dedupeKey: 'claude:pro',
          name: 'Pro',
          family: 'claude',
          plan: 'Pro',
          usage: { claude: { sevenDay: { utilization: 20, resetsAt: (NOW + 4 * HOUR) / 1000 } } },
          capacity: [proEst],
        },
        {
          id: 'max20',
          dedupeKey: 'claude:max20',
          name: 'Max 20x',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 50, resetsAt: (NOW + 5 * HOUR) / 1000 } } },
          capacity: [maxEst],
        },
      ],
      NOW,
    );

    // Pro has 5% share and 80% remaining -> 4% of full pool (112M tokens).
    const proOnly = summarizePoolExpiring([{ key: 'claude:pro', name: 'Pro', remaining: 80 }], pool);
    expect(proOnly?.poolPercent).toBe(4);
    expect(proOnly?.tokens).toBe(112_000_000);

    // Max 20x has 95% share and 50% remaining -> 48% of full pool (1.33B tokens).
    const maxOnly = summarizePoolExpiring([{ key: 'claude:max20', name: 'Max 20x', remaining: 50 }], pool);
    expect(maxOnly?.poolPercent).toBe(48);
    expect(maxOnly?.tokens).toBe(1_330_000_000);

    // Both expiring together sum cleanly: 4% + 47.5% = 51.5% -> 52% (capped at cycleRemainingPercent=52%).
    const both = summarizePoolExpiring(
      [
        { key: 'claude:pro', name: 'Pro', remaining: 80 },
        { key: 'claude:max20', name: 'Max 20x', remaining: 50 },
      ],
      pool,
    );
    expect(both?.poolPercent).toBe(52);
    expect(both?.tokens).toBe(1_442_000_000);
  });

  it('recognizes Unicode multiplication sign in Claude Max 20× / Max 5× plan labels', () => {
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'max20',
          name: 'Max 20×',
          family: 'anthropic',
          plan: 'Max 20×',
          usage: { claude: { sevenDay: { utilization: 92, resetsAt: (NOW + 3 * DAY) / 1000 } } },
        },
        {
          id: 'max5',
          name: 'Max 5×',
          family: 'anthropic',
          plan: 'Max 5×',
          usage: { claude: { sevenDay: { utilization: 24, resetsAt: (NOW + 5 * DAY) / 1000 } } },
        },
      ],
      NOW,
    );
    expect(pool.members[0]?.sharePercent).toBe(80);
    expect(pool.members[1]?.sharePercent).toBe(20);
    // 0.8 * 8% + 0.2 * 76% = 21.6% -> 22%
    expect(pool.usableNowPercent).toBe(22);
  });

  it('projects post-reset usable percentage accurately for 5h unlocks, weekly refills, and staggered pools', () => {
    // 1. Single account 5h-throttled: 18% now -> 84% at 5h reset, 100% at weekly reset.
    const singleThrottled = computeWeightedQuotaPool(
      [
        {
          id: 'grok',
          name: 'Grok',
          family: 'grok',
          windows: [
            { remainingPercent: 18, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 84, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(projectPoolPercentAt(singleThrottled, NOW + 2 * HOUR, NOW)).toBe(84);
    expect(projectPoolPercentAt(singleThrottled, NOW + 5 * DAY, NOW)).toBe(100);

    // 2. Multi-account all 5h-blocked: 0% now -> 75% at earliest 5h unlock.
    const allShortBlocked = computeWeightedQuotaPool(
      [
        {
          id: 'a',
          name: 'A',
          family: 'codex',
          plan: 'Pro',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 1 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 82, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
        {
          id: 'b',
          name: 'B',
          family: 'codex',
          plan: 'Pro',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 68, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(allShortBlocked.usableNowPercent).toBe(0);
    expect(projectPoolPercentAt(allShortBlocked, NOW + 1 * HOUR, NOW)).toBe(75);

    // 3. Multi-account weekly-exhausted staggered: Max 5× (20% share) resets at 1d -> 20%; Max 20× (80% share) at 5d -> 100%.
    const weeklyExhausted = computeWeightedQuotaPool(
      [
        {
          id: 'max20',
          name: 'Max 20×',
          family: 'claude',
          plan: 'Max 20×',
          windows: [{ remainingPercent: 0, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
        {
          id: 'max5',
          name: 'Max 5×',
          family: 'claude',
          plan: 'Max 5×',
          windows: [{ remainingPercent: 0, resetsAtMs: NOW + 1 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    expect(weeklyExhausted.usableNowPercent).toBe(0);
    expect(projectPoolPercentAt(weeklyExhausted, NOW + 1 * DAY, NOW)).toBe(20);
    expect(projectPoolPercentAt(weeklyExhausted, NOW + 5 * DAY, NOW)).toBe(100);

    // 4. Multi-account with expiring account partially used: at 5h expiry reset, pool rises from 77% -> 82%.
    const expiringPartial = computeWeightedQuotaPool(
      [
        {
          id: 'max20',
          name: 'Max 20×',
          family: 'claude',
          plan: 'Max 20×',
          windows: [{ remainingPercent: 78, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
        {
          id: 'max5',
          name: 'Max 5×',
          family: 'claude',
          plan: 'Max 5×',
          windows: [{ remainingPercent: 75, resetsAtMs: NOW + 5 * HOUR, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    expect(expiringPartial.usableNowPercent).toBe(77);
    expect(projectPoolPercentAt(expiringPartial, NOW + 5 * HOUR, NOW)).toBe(82);
  });

  it('shows recovery previews and bar waterlines only on demand or within the 5h horizon', () => {
    const healthyDistant = computeWeightedQuotaPool(
      [
        {
          id: 'max20',
          name: 'Max 20×',
          family: 'claude',
          plan: 'Max 20×',
          windows: [{ remainingPercent: 80, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
        {
          id: 'max5',
          name: 'Max 5×',
          family: 'claude',
          plan: 'Max 5×',
          windows: [{ remainingPercent: 70, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    expect(shouldShowRecoveryPreview(healthyDistant, NOW)).toBe(false);
    expect(poolRecoveryTargetPercent(healthyDistant, NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(healthyDistant.members[0], NOW)).toBeNull();

    const lowDistant = computeWeightedQuotaPool(
      [
        {
          id: 'max20',
          name: 'Max 20×',
          family: 'claude',
          plan: 'Max 20×',
          windows: [{ remainingPercent: 8, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
        {
          id: 'max5',
          name: 'Max 5×',
          family: 'claude',
          plan: 'Max 5×',
          windows: [{ remainingPercent: 76, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    // Usable is 22% (<= 30%): card surfaces recovery, while bars stay clean because resets are > 5h away.
    expect(lowDistant.usableNowPercent).toBe(22);
    expect(shouldShowRecoveryPreview(lowDistant, NOW)).toBe(true);
    expect(poolRecoveryTargetPercent(lowDistant, NOW)).toBeNull();

    const imminentRefill = computeWeightedQuotaPool(
      [
        {
          id: 'a',
          name: 'A',
          family: 'openai',
          plan: 'Pro',
          windows: [{ remainingPercent: 40, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 10_080, kind: 'week' }],
        },
        {
          id: 'b',
          name: 'B',
          family: 'openai',
          plan: 'Pro',
          windows: [{ remainingPercent: 70, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    // Healthy (55%), yet A resets in 3h (<= 5h): both card recovery and bar waterline surface.
    expect(shouldShowRecoveryPreview(imminentRefill, NOW)).toBe(true);
    expect(poolRecoveryTargetPercent(imminentRefill, NOW)).toBe(85);
    expect(memberRecoveryTargetPercent(imminentRefill.members[0], NOW)).toBe(100);
    expect(memberRecoveryTargetPercent(imminentRefill.members[1], NOW)).toBeNull();

    const shortBlocked = computeWeightedQuotaPool(
      [
        {
          id: 'a',
          name: 'A',
          family: 'claude',
          plan: 'Max 20×',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 80, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(shouldShowRecoveryPreview(shortBlocked, NOW)).toBe(true);
    expect(poolRecoveryTargetPercent(shortBlocked, NOW)).toBe(80);
    expect(memberRecoveryTargetPercent(shortBlocked.members[0], NOW)).toBe(80);
  });
});
