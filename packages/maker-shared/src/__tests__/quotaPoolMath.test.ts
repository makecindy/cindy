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
  capacityGroupPoolKey,
  capacityShortPoolKey,
  computeCapacityEstimate,
  computeWeightedEffectiveTokens,
  normalizeCapacityPlanTier,
  observeCapacityQuota,
  recordCapacityTurn,
  resolveMemberCapacityWeights,
  sanitizeSubscriptionCapacityEstimates,
  type SubscriptionCapacityEstimate,
  type SubscriptionCapacityPoolRecord,
} from '../subscriptionCapacity';
import {
  computeWeightedQuotaPool,
  extractAccountQuotaState,
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  projectPoolPercentAt,
  quotaWindowGroupKey,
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
  it.each([
    ['  Gemini Models\t· 5h ', 'gemini models'],
    ['Claude Models | weekly · extra', 'claude models'],
    ['  weekly  ', ''],
    [' · weekly', ''],
  ])('reads the first quota label separator in %j', (label, expected) => {
    expect(quotaWindowGroupKey({ label })).toBe(expected);
  });

  it('prefers the declared models over the quota label', () => {
    expect(quotaWindowGroupKey({ label: 'Gemini Models · weekly', models: ['model-b', 'model-a'] }))
      .toBe('models:model-a\u0000model-b');
  });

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

  it.each([
    { short: 10, cycle: 80, shortTokens: 100_000_000, expected: 10_000_000 },
    { short: 10, cycle: 5, shortTokens: 800_000_000, expected: 50_000_000 },
    { short: 10, cycle: 80, shortTokens: null, expected: null },
    { short: 0, cycle: 80, shortTokens: 100_000_000, expected: 0 },
    { short: 0, cycle: 80, shortTokens: null, expected: 0 },
  ])('displays the cycle percentage while still bounding available tokens by both limits ($short, $cycle, $shortTokens)', ({ short, cycle, shortTokens, expected }) => {
    const pool = computeWeightedQuotaPool([{
      id: 'claude', name: 'Claude', family: 'claude',
      usage: { claude: { fiveHour: { utilization: 100 - short }, sevenDay: { utilization: 100 - cycle } } },
      capacity: [readyEst({ fullTokens: 1_000_000_000 }), readyEst({
        poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: shortTokens,
      })],
    }], NOW);
    expect(pool.usableNowPercent).toBe(short === 0 ? 0 : cycle);
    expect(pool.members[0]?.usableTokens).toBe(expected);
    expect(pool.totalUsableTokens).toBe(expected);
  });

  it.each([
    { shortPercent: 0, shortTokens: null, shortUsd: null, usable: 0, deltaTokens: null, deltaUsd: null },
    { shortPercent: 0, shortTokens: 100_000_000, shortUsd: null, usable: 0, deltaTokens: 100_000_000, deltaUsd: null },
    { shortPercent: 0, shortTokens: null, shortUsd: 50, usable: 0, deltaTokens: null, deltaUsd: 50 },
    { shortPercent: 100, shortTokens: null, shortUsd: null, usable: null, deltaTokens: null, deltaUsd: null },
  ])('does not infer missing short capacity from a known cycle percentage ($shortPercent, $shortTokens, $shortUsd)', ({ shortPercent, shortTokens, shortUsd, usable, deltaTokens, deltaUsd }) => {
    const pool = computeWeightedQuotaPool([{
      id: 'account', name: 'Claude', family: 'claude',
      usage: { claude: {
        fiveHour: { utilization: 100 - shortPercent, resetsAt: (NOW + HOUR) / 1000 },
        sevenDay: { utilization: 20, resetsAt: (NOW + DAY) / 1000 },
      } },
      capacity: [
        readyEst({ fullTokens: 1_000_000_000, fullUsd: 500 }),
        readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: shortTokens, fullUsd: shortUsd }),
      ],
    }], NOW);
    expect(pool.totalUsableTokens).toBe(usable);
    expect(pool.recovery.nextWave).toMatchObject({ deltaTokens, deltaUsd });
  });

  it.each([false, true])('keeps absolute quantities scoped when an account spans independent groups (reversed: %s)', (reversed) => {
    const claudeKey = capacityGroupPoolKey('Claude Models');
    const geminiKey = capacityGroupPoolKey('Gemini Models');
    const windows = [
      { label: 'Claude Models · weekly', windowMinutes: 10_080, remainingPercent: 40, resetsAt: NOW + DAY },
      { label: 'Claude Models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: NOW + 2 * HOUR },
      { label: 'Gemini Models · weekly', windowMinutes: 10_080, remainingPercent: 90, resetsAt: NOW + DAY },
      { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: NOW + HOUR },
    ];
    const member = {
      id: 'engine', name: 'Antigravity', family: 'plugin:agy',
      usage: { plugin: { windows: reversed ? [...windows].reverse() : windows } },
      capacity: [
        readyEst({ poolKey: claudeKey, fullTokens: 1_000_000_000, fullUsd: 500 }),
        readyEst({ poolKey: capacityShortPoolKey(claudeKey), windowMinutes: 300, fullTokens: 100_000_000, fullUsd: 50 }),
        readyEst({ poolKey: geminiKey, fullTokens: 200_000_000, fullUsd: 100 }),
        readyEst({ poolKey: capacityShortPoolKey(geminiKey), windowMinutes: 300, fullTokens: 20_000_000, fullUsd: 10 }),
      ],
    };
    const account = computeWeightedQuotaPool([member], NOW);
    expect(account).toMatchObject({ usableNowPercent: 0, cycleRemainingPercent: 40, totalUsableTokens: null, totalFullUsd: null });
    expect(account.recovery.nextWave).toMatchObject({ atMs: NOW + 2 * HOUR, projectedPercent: 40, deltaTokens: null, deltaUsd: null });
    expect(memberRecoveryTargetPercent(account.members[0], NOW)).toBe(40);
    expect(account.recovery.cadence).toMatchObject({ shortTypicalTokens: null, cycleTotalTokens: null });

    const claude = computeWeightedQuotaPool([{ ...member, model: { id: 'claude-opus-5-5' } }], NOW);
    expect(claude).toMatchObject({ usableNowPercent: 0, cycleRemainingPercent: 40, totalUsableTokens: 0 });
    expect(claude.recovery.nextWave).toMatchObject({ projectedPercent: 40, deltaTokens: 100_000_000, deltaUsd: 50 });
    const gemini = computeWeightedQuotaPool([{ ...member, model: { id: 'gemini-4-neon' } }], NOW);
    expect(gemini).toMatchObject({ usableNowPercent: 0, cycleRemainingPercent: 90, totalUsableTokens: 0 });
    expect(gemini.recovery.nextWave).toMatchObject({ projectedPercent: 90, deltaTokens: 20_000_000, deltaUsd: 10 });
  });

  it.each([false, true])('retains the account calibration for a named plugin window and its shared sibling (reversed: %s)', (reversed) => {
    const windows = [
      { label: 'Gemini Models · weekly', models: ['gemini-4-neon'], windowMinutes: 10_080, remainingPercent: 80, resetsAt: NOW + DAY },
      { label: '5h', windowMinutes: 300, remainingPercent: 0, resetsAt: NOW + HOUR },
    ];
    const member = {
      id: 'engine', name: 'Antigravity', family: 'plugin:agy',
      usage: { plugin: { windows: reversed ? [...windows].reverse() : windows } },
      capacity: [
        readyEst({ fullTokens: 1_000_000_000, fullUsd: 500 }),
        readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: 100_000_000, fullUsd: 40 }),
      ],
    };
    for (const model of [undefined, { id: 'gemini-4-neon' }]) {
      const pool = computeWeightedQuotaPool([{ ...member, model }], NOW);
      expect(pool).toMatchObject({ usableNowPercent: 0, cycleRemainingPercent: 80, totalUsableTokens: 0 });
      expect(pool.recovery.nextWave).toMatchObject({ projectedPercent: 80, deltaTokens: 100_000_000, deltaUsd: 40 });
    }
  });

  it('does not apply Claude account calibration to a model-specific denominator', () => {
    const opus = { id: 'claude-opus-4-6', displayName: 'Opus' };
    const scoped = { utilization: 90, resetsAt: (NOW + HOUR) / 1000, modelId: opus.id, modelDisplayName: opus.displayName };
    const member = {
      id: 'claude', name: 'Claude', family: 'claude', model: opus,
      usage: { claude: { sevenDay: { utilization: 20, resetsAt: (NOW + DAY) / 1000 }, scoped: [scoped] } },
      capacity: [readyEst({ fullTokens: 1_000_000_000, fullUsd: 500 })],
    };
    const direct = {
      ...member, usage: undefined, windows: [
        { kind: 'week' as const, windowMinutes: 10_080, remainingPercent: 80, resetsAtMs: NOW + DAY },
        { kind: 'scoped' as const, windowMinutes: 10_080, remainingPercent: 10, resetsAtMs: NOW + HOUR },
      ],
    };
    for (const input of [member, direct]) {
      const pool = computeWeightedQuotaPool([input], NOW);
      expect(pool).toMatchObject({ usableNowPercent: 10, totalUsableTokens: null, totalRemainingUsd: null });
      expect(pool.recovery.nextWave).toMatchObject({ deltaPercent: 70, projectedPercent: 80, deltaTokens: null, deltaUsd: null });
    }
    const sonnet = computeWeightedQuotaPool([{ ...member, model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet' } }], NOW);
    expect(sonnet).toMatchObject({ usableNowPercent: 80, totalUsableTokens: 800_000_000 });
    expect(sonnet.recovery.nextWave).toMatchObject({ deltaPercent: 20, deltaTokens: 200_000_000, deltaUsd: 100 });
  });

  it.each([false, true])('does not join disjoint model scopes under the same plugin label (reversed: %s)', (reversed) => {
    const windows = [
      { label: 'Models · 5h', models: ['claude-opus-4-6'], windowMinutes: 300, remainingPercent: 10, resetsAt: NOW + HOUR },
      { label: 'Models · weekly', models: ['gemini-4-neon'], windowMinutes: 10_080, remainingPercent: 80, resetsAt: NOW + DAY },
    ];
    const member = {
      id: 'engine', name: 'Antigravity', family: 'plugin:agy',
      usage: { plugin: { windows: reversed ? [...windows].reverse() : windows } },
      capacity: [
        readyEst({ fullTokens: 1_000_000_000, fullUsd: 500 }),
        readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: 100_000_000, fullUsd: 40 }),
      ],
    };
    const account = computeWeightedQuotaPool([member], NOW);
    expect(account).toMatchObject({ usableNowPercent: 10, cycleRemainingPercent: 10, shortThrottled: false, totalUsableTokens: null });
    expect(account.recovery.nextWave).toMatchObject({ projectedPercent: 80, deltaTokens: null, deltaUsd: null });
    const model = computeWeightedQuotaPool([{ ...member, model: { id: 'gemini-4-neon' } }], NOW);
    expect(model).toMatchObject({ usableNowPercent: 80, totalUsableTokens: null });
    expect(model.recovery.nextWave).toMatchObject({ projectedPercent: 100, deltaTokens: null, deltaUsd: null });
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
      deltaTokens: 0,
    });
    expect(pool.recovery.cadence.shortIntervalMinutes).toBe(300);
    expect(pool.recovery.cadence.shortTypicalTokens).toBe(360_000_000);
  });

  it.each([
    { short: 0, shortResetHours: 3, cycle: 0, shortTokens: 100_000_000, expected: [[100_000_000, 50]] },
    { short: 0, shortResetHours: 1.25, cycle: 0, shortTokens: 100_000_000, expected: [[100_000_000, 50]] },
    { short: 0, shortResetHours: 1.25, cycle: 80, shortTokens: 100_000_000, expected: [[100_000_000, 50]] },
    { short: 0, shortResetHours: 3, cycle: 80, shortTokens: null, expected: [[null, null]] },
    { short: 10, shortResetHours: 3, cycle: 80, shortTokens: 100_000_000, expected: [[0, 0]] },
  ])('measures recovery between the same usable quantities as the current balance ($short, $shortResetHours, $cycle, $shortTokens)', ({ short, shortResetHours, cycle, shortTokens, expected }) => {
    const shortUsd = shortTokens === null ? null : 50;
    const member = {
      id: 'solo', name: 'Solo', family: 'claude',
      windows: [
        { remainingPercent: short, resetsAtMs: NOW + shortResetHours * HOUR, windowMinutes: 300, kind: 'session' as const },
        { remainingPercent: cycle, resetsAtMs: NOW + HOUR, windowMinutes: 10_080, kind: 'week' as const },
      ],
      capacity: [
        readyEst({ fullUsd: 500, fullTokens: 1_000_000_000 }),
        readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullUsd: shortUsd, fullTokens: shortTokens }),
      ],
    };
    const pool = computeWeightedQuotaPool([member], NOW);
    expect(pool.recovery.waves.map((wave) => [wave.deltaTokens, wave.deltaUsd])).toEqual(expected);
  });

  it.each([
    { monthlyRemaining: null, percent: 100, tokens: 500_000_000, usd: 250 },
    { monthlyRemaining: 20, percent: 20, tokens: null, usd: null },
  ])('caps the 5h recovery estimate at the projected cycle (monthly remaining: $monthlyRemaining)', ({ monthlyRemaining, percent, tokens, usd }) => {
    const pool = computeWeightedQuotaPool(
      [
        {
          id: 'solo',
          name: 'Solo',
          family: 'claude',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 0, resetsAtMs: NOW + HOUR, windowMinutes: 10_080, kind: 'week' },
            ...(monthlyRemaining === null ? [] : [
              { remainingPercent: monthlyRemaining, resetsAtMs: NOW + DAY, windowMinutes: 43_200, kind: 'period' as const },
            ]),
          ],
          capacity: [
            readyEst({ fullUsd: 500, fullTokens: 1_000_000_000 }),
            readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullUsd: 250, fullTokens: 500_000_000 }),
          ],
        },
      ],
      NOW,
    );

    expect(pool.recovery.nextWave).toMatchObject({
      atMs: NOW + 2 * HOUR,
      kind: 'unlock',
      projectedPercent: percent,
      deltaTokens: tokens,
      deltaUsd: usd,
    });
  });

  it.each([
    { weeklyReset: NOW + 2 * DAY, monthly: true, percent: 10, tokens: null, recovery: 70, delta: null },
    { weeklyReset: NOW - HOUR, monthly: true, percent: 10, tokens: null, recovery: 90, delta: null },
    { weeklyReset: NOW + 2 * DAY, monthly: false, percent: 80, tokens: 800_000_000, recovery: 20, delta: 200_000_000 },
  ])('never prices a plugin monthly limit with a weekly estimate ($weeklyReset, $monthly)', ({ weeklyReset, monthly, percent, tokens, recovery, delta }) => {
    const pool = computeWeightedQuotaPool([{
      id: 'engine', name: 'Engine', family: 'plugin:example',
      usage: { plugin: { windows: [
        { label: 'Claude · weekly', remainingPercent: 80, resetsAt: weeklyReset, windowMinutes: 10_080 },
        ...(monthly ? [{ label: 'Claude · monthly', remainingPercent: 10, resetsAt: NOW + DAY, windowMinutes: 43_200 }] : []),
      ] } },
      capacity: [readyEst({ fullUsd: 500, fullTokens: 1_000_000_000 })],
    }], NOW);
    expect(pool).toMatchObject({ usableNowPercent: percent, totalUsableTokens: tokens });
    expect(pool.recovery.nextWave).toMatchObject({ deltaPercent: recovery, deltaTokens: delta, deltaUsd: delta === null ? null : 100 });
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
    // Account A unlocks first. With one runnable account the pool shows its cycle total again,
    // so the row reads the same 70% the hatched level promises for that moment (not A's 40 alone).
    expect(allBlocked.recovery.nextWave).toMatchObject({
      kind: 'unlock',
      deltaPercent: 70,
      projectedPercent: 70,
    });
    expect(projectPoolPercentAt(allBlocked, allBlocked.recovery.nextWave!.atMs, NOW)).toBe(70);
  });

  it.each([
    { shortTokens: 100_000_000, shortUsd: 50 },
    { shortTokens: null, shortUsd: null },
  ])('recovery uses the same pool totals as a fresh read when only one member unlocks ($shortTokens)', ({ shortTokens, shortUsd }) => {
    const membersAt = (firstUsable: number) => [1, 3].map((hours, index) => ({
      id: String(index), name: String(index), family: 'claude',
      usage: { claude: {
        fiveHour: { utilization: index === 0 ? 100 - firstUsable : 100, resetsAt: (NOW + (firstUsable > 0 && index === 0 ? 6 : hours) * HOUR) / 1000 },
        sevenDay: { utilization: 20, resetsAt: (NOW + 3 * DAY) / 1000 },
      } },
      capacity: [
        readyEst({ fullTokens: 1_000_000_000, fullUsd: 500 }),
        readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: shortTokens, fullUsd: shortUsd }),
      ],
    }));
    const before = computeWeightedQuotaPool(membersAt(0), NOW);
    const after = computeWeightedQuotaPool(membersAt(100), NOW + HOUR);
    expect(before).toMatchObject({ shortThrottled: true, totalUsableTokens: 0 });
    expect(after).toMatchObject({ shortThrottled: false, totalUsableTokens: 1_600_000_000 });
    expect(before.recovery.nextWave).toMatchObject({
      kind: 'unlock', projectedPercent: after.usableNowPercent, deltaTokens: after.totalUsableTokens, deltaUsd: 800,
    });
    expect(before.recovery.waves).toHaveLength(2);
    expect(before.recovery.waves[1]).toMatchObject({ kind: 'refill', deltaTokens: 400_000_000, deltaUsd: 200 });
  });

  it('keeps recovery rows, the hatched level and the final 100% on one projection', () => {
    // A bare period id is the account's 5h throttle, not a model group of its own
    // (OpenCode Go reports "rolling" / "weekly" / "monthly"). Only rolling === 0% triggers
    // shortThrottled; healthy rolling > 0% stays directly on the weekly cycle.
    const openCodeGoHealthy = computeWeightedQuotaPool(
      [
        {
          id: 'go',
          name: 'OpenCode Go',
          family: 'opencode-go',
          windows: [
            { remainingPercent: 10, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session', label: 'rolling' },
            { remainingPercent: 80, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080, kind: 'week', label: 'weekly' },
            { remainingPercent: 90, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200, kind: 'period', label: 'monthly' },
          ],
        },
      ],
      NOW,
    );
    expect(openCodeGoHealthy).toMatchObject({
      usableNowPercent: 80,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 0,
      shortThrottled: false,
    });
    expect(memberRecoveryTargetPercent(openCodeGoHealthy.members[0], NOW)).toBeNull();
    expect(poolRecoveryTargetPercent(openCodeGoHealthy, NOW)).toBeNull();

    const openCodeGoBlocked = computeWeightedQuotaPool(
      [
        {
          id: 'go',
          name: 'OpenCode Go',
          family: 'opencode-go',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session', label: 'rolling' },
            { remainingPercent: 80, resetsAtMs: NOW + 3 * DAY, windowMinutes: 10_080, kind: 'week', label: 'weekly' },
            { remainingPercent: 90, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200, kind: 'period', label: 'monthly' },
          ],
        },
      ],
      NOW,
    );
    expect(openCodeGoBlocked).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 80,
      shortThrottled: true,
    });
    expect(openCodeGoBlocked.recovery.nextWave).toMatchObject({ kind: 'unlock', deltaPercent: 80, projectedPercent: 80 });
    expect(memberRecoveryTargetPercent(openCodeGoBlocked.members[0], NOW)).toBe(80);
    expect(poolRecoveryTargetPercent(openCodeGoBlocked, NOW)).toBe(80);

    // A weekly reset does not clear the 5h window: nothing is usable until that opens too.
    const blockedPastReset = computeWeightedQuotaPool(
      [
        {
          id: 'solo',
          name: 'Solo',
          family: 'claude',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 4 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 30, resetsAtMs: NOW + 1 * HOUR, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(projectPoolPercentAt(blockedPastReset, NOW + 1 * HOUR, NOW)).toBe(0);
    expect(
      blockedPastReset.recovery.waves.map((wave) => [wave.atMs - NOW, wave.deltaPercent, wave.projectedPercent]),
    ).toEqual([[4 * HOUR, 100, 100]]);
    expect(memberRecoveryTargetPercent(blockedPastReset.members[0], NOW)).toBe(100);

    // A weekly reset does not lift the monthly limit either: the level stops at what the month holds,
    // and because the member is NOT 5h-blocked, no dashed waterline is drawn on the bar.
    const cappedByMonth = computeWeightedQuotaPool(
      [
        {
          id: 'go',
          name: 'OpenCode Go',
          family: 'opencode-go',
          windows: [
            { remainingPercent: 10, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 10_080, kind: 'week', label: 'weekly' },
            { remainingPercent: 40, resetsAtMs: NOW + 12 * DAY, windowMinutes: 43_200, kind: 'period', label: 'monthly' },
          ],
        },
      ],
      NOW,
    );
    expect(cappedByMonth).toMatchObject({ usableNowPercent: 10, cycleRemainingPercent: 10, shortThrottled: false });
    expect(projectPoolPercentAt(cappedByMonth, NOW + 3 * HOUR, NOW)).toBe(40);
    expect(memberRecoveryTargetPercent(cappedByMonth.members[0], NOW)).toBeNull();
    expect(
      cappedByMonth.recovery.waves.map((wave) => [wave.atMs - NOW, wave.kind, wave.deltaPercent, wave.projectedPercent]),
    ).toEqual([
      [3 * HOUR, 'refill', 30, 40],
      [12 * DAY, 'refill', 60, 100],
    ]);

    // Waves are differences of one running projection, so three thirds end on exactly 100.
    const thirds = computeWeightedQuotaPool(
      [1, 2, 3].map((n) => ({
        id: `third-${n}`,
        name: `Third ${n}`,
        family: 'claude',
        plan: 'Pro',
        windows: [{ remainingPercent: 0, resetsAtMs: NOW + n * DAY, windowMinutes: 10_080, kind: 'week' as const }],
      })),
      NOW,
    );
    expect(thirds.recovery.waves.map((wave) => wave.projectedPercent)).toEqual([33, 67, 100]);
    for (const wave of thirds.recovery.waves) {
      expect(projectPoolPercentAt(thirds, wave.atMs, NOW)).toBe(wave.projectedPercent);
    }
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

  it('gives every surface the same plan weights and drops out-of-range peer estimates', () => {
    // The menu bar passes a family name, pickers a provider id, some with an account suffix.
    const shareOf = (family: string) =>
      resolveMemberCapacityWeights([
        { id: 'max', family, plan: 'Max 20×' },
        { id: 'pro', family, plan: 'Pro' },
      ]).map((member) => Math.round(member.share * 100));
    for (const family of ['claude', 'anthropic', 'anthropic:account:work']) {
      expect(shareOf(family)).toEqual([95, 5]);
    }

    // A peer's full-cycle figure is its weight in the pool; one no local estimate can reach is dropped.
    const kept = sanitizeSubscriptionCapacityEstimates([
      readyEst({ fullUsd: 1e12 }),
      readyEst({ poolKey: 'monthly', windowMinutes: 43_200, fullTokens: 1e15 }),
      readyEst({ poolKey: '5h', windowMinutes: 300, fullUsd: 180, sampleCount: 9_999 }),
    ]);
    expect(kept?.map((entry) => [entry.poolKey, entry.fullUsd, entry.sampleCount])).toEqual([['5h', 180, 24]]);
  });

  it('reads the plugin plan table for every provider id of a plugin engine', () => {
    // Review 2026-12-05: only Antigravity ids were recognized. Any other engine arrives as
    // `acp-plugin:<plugin>:<engine>` and fell to the generic table (Pro = 120 a week, not 600).
    const engine = 'acp-plugin:_root__cindy-cursor-acp:cursor';
    const family = 'plugin:_root__cindy-cursor-acp:cursor';
    for (const id of [engine, `${engine}~a1b2c3d4`, `${engine}@anthropic`, `${engine}~a1b2c3d4@anthropic`, family]) {
      expect(normalizeCapacityPlanTier(id, 'Pro')).toEqual({ family, tierKey: 'pro', multiplier: 1, defaultWeeklyUsd: 600 });
    }
    expect(normalizeCapacityPlanTier('acp-plugin:someone:agy~a1b2c3d4', 'Ultra')).toMatchObject({ family: 'plugin:agy', defaultWeeklyUsd: 1200 });

    // Uncalibrated, it weighs its plan beside a calibrated account.
    const shares = (members: Parameters<typeof resolveMemberCapacityWeights>[0]) =>
      resolveMemberCapacityWeights(members).map((member) => [Math.round(member.share * 100), member.source]);
    expect(shares([
      { id: 'calibrated', family: 'claude', plan: 'Max 20x', estimate: readyEst({ fullUsd: 600 }) },
      { id: 'engine', family: engine, plan: 'Pro' },
    ])).toEqual([[50, 'calibrated'], [50, 'plan-prior']]);
    // An account taken out of the engine is the same engine: it borrows its sibling's calibration.
    expect(shares([
      { id: 'own', family: engine, plan: 'Pro', estimate: readyEst({ fullUsd: 900 }) },
      { id: 'taken-out', family: `${engine}~a1b2c3d4`, plan: 'Pro', primaryWindowMinutes: 10_080 },
    ])).toEqual([[50, 'calibrated'], [50, 'tier-calibrated']]);
  });

  it('weighs the two ChatGPT Pro sizes by their Codex allowance', () => {
    // Codex reports the $200 Pro tier as `promax` and the $100 tier as `prolite`. Neither matched
    // `pro`, so such accounts pooled with no plan weight at all.
    expect(normalizeCapacityPlanTier('codex', 'promax')).toMatchObject({ tierKey: 'pro-max', multiplier: 20 });
    expect(normalizeCapacityPlanTier('openai', 'Pro Lite')).toMatchObject({ tierKey: 'pro-lite', multiplier: 5 });
    const shares = resolveMemberCapacityWeights([
      { id: 'max', family: 'codex', plan: 'promax', estimate: readyEst({ fullUsd: 2_000 }) },
      { id: 'lite', family: 'codex', plan: 'prolite', primaryWindowMinutes: 10_080 },
    ]).map((member) => [Math.round(member.share * 100), member.source]);
    expect(shares).toEqual([[80, 'calibrated'], [20, 'tier-scaled']]);
  });

  it('looks a plugin estimate up under the key it was stored under', () => {
    const model = { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' };
    const week = (label: string, remainingPercent: number, days: number) =>
      ({ label, remainingPercent, resetsAt: NOW + days * DAY, windowMinutes: 10_080 });
    const estimatesOf = (windows: object[], capacity: SubscriptionCapacityEstimate[], ref?: typeof model) => {
      const state = extractAccountQuotaState({ usage: { plugin: { windows } } as never, capacity, model: ref }, NOW);
      return [state?.primaryEstimate ?? null, state?.shortEstimate ?? null];
    };
    const weekly = readyEst({ fullUsd: 300 });
    const short = readyEst({ poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullUsd: 30 });
    const claude = readyEst({ poolKey: capacityGroupPoolKey('Claude'), fullUsd: 100 });
    const gemini = readyEst({ poolKey: capacityGroupPoolKey('Gemini'), fullUsd: 900 });

    // Review 2026-12-05: windows naming one group are estimated as one pool (`weekly`, `5h`). A
    // routed model looked for `pool:claude` and lost both estimates; the unfiltered view kept them.
    const oneGroup = [week('Claude · weekly', 60, 3), { label: 'Claude · 5h', remainingPercent: 40, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 }];
    expect(estimatesOf(oneGroup, [weekly, short])).toEqual([weekly, short]);
    expect(estimatesOf(oneGroup, [weekly, short], model)).toEqual([weekly, short]);
    expect(estimatesOf([...oneGroup, week('monthly', 90, 20)], [weekly, short], model)).toEqual([weekly, short]);

    // Several groups: a reading uses its own group's estimate and never borrows another's. Read
    // as a whole, the account uses the group whose cycle governs it, not the first one calibrated.
    const twoGroups = [week('Gemini · weekly', 80, 3), week('Claude · weekly', 30, 2)];
    expect(estimatesOf(twoGroups, [gemini, claude], model)).toEqual([claude, null]);
    expect(estimatesOf(twoGroups, [gemini], model)).toEqual([null, null]);
    expect(estimatesOf(twoGroups, [gemini, claude])).toEqual([claude, null]);

    // Several groups beside a window naming none: the one estimate is taken off one window. It
    // stands for the account read as a whole and for no single group.
    const mixed = [...twoGroups, week('monthly', 90, 20)];
    expect(estimatesOf(mixed, [weekly], model)).toEqual([null, null]);
    expect(estimatesOf(mixed, [weekly])).toEqual([weekly, null]);
    expect(estimatesOf(mixed, [gemini])).toEqual([null, null]);
  });

  it.each(['codex', '__default__'])('does not calibrate Spark from the generic Codex bucket (%s)', (genericKey) => {
    const resetsAt = (NOW + 2 * HOUR) / 1000;
    const member = {
      id: 'codex', name: 'Codex', family: 'codex', plan: 'Plus',
      capacity: [readyEst({ fullUsd: 900, fullTokens: 20_000_000 }), readyEst({
        poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, fullTokens: 2_000_000,
      })],
      usage: { codex: { buckets: {
        [genericKey]: { limitName: 'Codex', primary: { usedPercent: 0, windowMinutes: 10_080, resetsAt } },
        codex_bengalfox: { limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 100, windowMinutes: 10_080, resetsAt } },
      } } },
    };
    const spark = { id: 'chatgpt/gpt-5.3-codex-spark' };
    const pool = computeWeightedQuotaPool([
      { ...member, dedupeKey: 'generic', model: { id: 'gpt-5.3-codex' } },
      { ...member, dedupeKey: 'spark', model: spark },
    ], NOW);
    expect(pool).toMatchObject({ usableNowPercent: 94, calibrationCoverage: 'partial', totalFullTokens: null });
    expect(pool.members[0]).toMatchObject({ fullTokens: 20_000_000, weightSource: 'calibrated' });
    expect(pool.members[1]).toMatchObject({ fullTokens: null, weightSource: 'plan-prior' });
    expect(pool.recovery.nextWave).toMatchObject({ projectedPercent: 100, deltaTokens: null });
    expect(extractAccountQuotaState({ ...member, model: spark }, NOW)).toMatchObject({ primaryEstimate: null, shortEstimate: null });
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

  it.each([
    { source: 'Claude', target: 'Gemini', plan: 'Pro', expectedWeight: 'plan-prior', expectedTokens: null },
    { source: 'Claude', target: 'Gemini', plan: 'Ultra', expectedWeight: 'plan-prior', expectedTokens: null },
    { source: 'Gemini', target: 'Gemini', plan: 'Pro', expectedWeight: 'tier-calibrated', expectedTokens: 20_000_000 },
    { source: 'Gemini', target: 'Gemini', plan: 'Ultra', expectedWeight: 'tier-scaled', expectedTokens: 40_000_000 },
    { source: 'account', target: 'Gemini', plan: 'Pro', expectedWeight: 'plan-prior', expectedTokens: null },
  ])('borrows calibration only for comparable quota groups ($source to $target, $plan)', ({ source, target, plan, expectedWeight, expectedTokens }) => {
    const window = (group: string, remainingPercent: number) => ({
      label: group === 'account' ? 'weekly' : `${group} · weekly`,
      remainingPercent,
      resetsAt: NOW + 2 * HOUR,
      windowMinutes: 10_080,
    });
    const modelFor = (group: string) => ({ id: group.toLowerCase() });
    const base = { family: 'plugin:agy', name: 'Antigravity' };
    const calibrated = {
      ...base,
      id: 'calibrated',
      plan: 'Pro',
      usage: { plugin: { windows: [window(source, 100), ...(source === 'account' ? [] : [window(source === 'Gemini' ? 'Claude' : 'Gemini', 50)])] } },
      model: modelFor(source),
      capacity: [readyEst({ poolKey: source === 'account' ? 'weekly' : capacityGroupPoolKey(source), fullUsd: 100, fullTokens: 20_000_000 })],
    };
    const warming = {
      ...base,
      id: 'warming',
      plan,
      usage: { plugin: { windows: [window('Claude', 90), window(target, 0)] } },
      model: modelFor(target),
      capacity: [readyEst({ poolKey: capacityGroupPoolKey(target), status: 'warming', fullUsd: null, fullTokens: null })],
    };

    for (const members of [[calibrated, warming], [warming, calibrated]]) {
      const pool = computeWeightedQuotaPool(members, NOW);
      expect(pool.members.find((member) => member.id === 'warming')).toMatchObject({
        weightSource: expectedWeight,
        fullTokens: expectedTokens,
      });
      expect(pool).toMatchObject({
        calibrationCoverage: expectedTokens === null ? 'partial' : 'full',
        totalFullTokens: expectedTokens === null ? null : 20_000_000 + expectedTokens,
      });
      expect(pool.recovery.nextWave).toMatchObject({ projectedPercent: 100, deltaTokens: expectedTokens });
    }
  });

  it.each([
    { donor: 'Claude', donorMinutes: 10_080, expectedWeight: 60 },
    { donor: 'Gemini', donorMinutes: 43_200, expectedWeight: 60 },
    { donor: 'Gemini', donorMinutes: 10_080, expectedWeight: 100 },
  ])('uses only comparable priced estimates to weigh unpriced calibration ($donor, $donorMinutes)', ({ donor, donorMinutes, expectedWeight }) => {
    const resolved = resolveMemberCapacityWeights([
      { id: 'priced', family: 'plugin:agy', quotaGroupKey: capacityGroupPoolKey(donor), estimate: readyEst({ windowMinutes: donorMinutes, fullUsd: 100, fullWeightedTokens: 20_000_000 }) },
      { id: 'unpriced', family: 'plugin:agy', quotaGroupKey: capacityGroupPoolKey('Gemini'), estimate: readyEst({ fullUsd: null, fullWeightedTokens: 20_000_000 }) },
    ]);
    expect(resolved[1]!.weight).toBeCloseTo(expectedWeight);
    expect(resolved[1]!.fullUsd).toBeNull();
  });

  it.each([
    { plan: 'Plus', windowMinutes: 300, fullTokens: null, weightSource: 'plan-prior' },
    { plan: 'Pro', windowMinutes: 300, fullTokens: null, weightSource: 'plan-prior' },
    { plan: 'Plus', windowMinutes: 43_200, fullTokens: null, weightSource: 'plan-prior' },
    { plan: 'Pro', windowMinutes: 10_080, fullTokens: 10_000_000_000, weightSource: 'tier-scaled' },
    { plan: 'Plus', windowMinutes: 10_080, fullTokens: 1_000_000_000, weightSource: 'tier-calibrated' },
  ])('borrows Codex capacity only for the live cycle ($plan, $windowMinutes)', ({ plan, windowMinutes, fullTokens, weightSource }) => {
    const usage = (minutes: number, usedPercent: number, resetHours: number) => ({
      codex: { buckets: { codex: { limitName: 'Codex', primary: {
        windowMinutes: minutes, usedPercent, resetsAt: (NOW + resetHours * HOUR) / 1000,
      } } } },
    });
    const donor = {
      id: 'donor', name: 'Codex Plus', family: 'codex', plan: 'Plus', usage: usage(10_080, 0, 48),
      capacity: [readyEst({ fullUsd: 500, fullTokens: 1_000_000_000 })],
    };
    const target = { id: 'target', name: 'Codex', family: 'codex', plan, usage: usage(windowMinutes, 90, 2) };
    for (const members of [[donor, target], [target, donor]]) {
      const pool = computeWeightedQuotaPool(members, NOW);
      expect(pool.members.find((member) => member.id === 'target')).toMatchObject({ weightSource, fullTokens });
      expect(pool.recovery.nextWave?.deltaTokens).toBe(fullTokens === null ? null : fullTokens * 0.9);
      expect(pool.totalFullTokens).toBe(fullTokens === null ? null : donor.capacity[0]!.fullTokens! + fullTokens);
    }
  });

  it.each([
    { kind: 'scoped', minutes: 10_080 },
    { kind: 'period', minutes: 43_200 },
    { kind: 'session', minutes: 60 },
  ] as const)('keeps the measured weight when a $kind limit prevents absolute amounts', ({ kind, minutes }) => {
    const weekly = { kind: 'week' as const, remainingPercent: 10, windowMinutes: 10_080, resetsAtMs: NOW + DAY };
    const donor = {
      id: 'donor', name: 'Claude', family: 'claude', plan: 'Pro',
      windows: [
        weekly,
        { kind, remainingPercent: 30, windowMinutes: minutes, resetsAtMs: NOW + 2 * HOUR },
        ...(kind === 'session' ? [{ kind: 'session' as const, remainingPercent: 40, windowMinutes: 300, resetsAtMs: NOW + HOUR }] : []),
      ],
      capacity: [readyEst({ fullUsd: 900, fullTokens: 1_000_000_000 })],
    };
    const peer = {
      id: 'peer', name: 'Claude', family: 'claude', plan: 'Pro',
      windows: [{ ...weekly, remainingPercent: 100 }],
    };
    const measured = computeWeightedQuotaPool([donor, {
      ...peer, capacity: [readyEst({ fullUsd: 100, fullTokens: 100_000_000 })],
    }], NOW);
    expect(measured).toMatchObject({ usableNowPercent: 19, totalUsableTokens: null, totalRemainingUsd: null });
    expect(measured.members[0]).toMatchObject({ weightSource: 'calibrated', sharePercent: 90, fullTokens: null, fullUsd: null });

    const borrowed = computeWeightedQuotaPool([peer, donor], NOW);
    expect(borrowed).toMatchObject({ usableNowPercent: 55, totalUsableTokens: null });
    expect(borrowed.members[0]).toMatchObject({ weightSource: 'tier-calibrated', sharePercent: 50, fullTokens: 1_000_000_000 });
    expect(borrowed.recovery.nextWave).toMatchObject({ deltaTokens: null, deltaUsd: null });
  });

  it.each([false, true])('keeps a distinct calibration for each quota bucket of one account (reversed: %s)', (reversed) => {
    const members = [
      { id: 'engine', dedupeKey: 'engine:claude', name: 'Engine', remainingPercent: 100, capacity: [readyEst({ fullUsd: 100, fullTokens: 20_000_000 })] },
      { id: 'engine', dedupeKey: 'engine:gemini', name: 'Engine', remainingPercent: 0, resetsAtMs: NOW + 2 * HOUR, capacity: [readyEst({ fullUsd: 900, fullTokens: 180_000_000 })] },
    ];
    const pool = computeWeightedQuotaPool(reversed ? [...members].reverse() : members, NOW);
    expect(pool).toMatchObject({ usableNowPercent: 10, totalFullTokens: 200_000_000, totalRemainingTokens: 20_000_000 });
    expect(pool.recovery.nextWave).toMatchObject({ projectedPercent: 100, deltaPercent: 90, deltaTokens: 180_000_000 });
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

    // Review 2026-12-05: a bare label is not a group, the models a window declares are. Antigravity's
    // "Claude" hourly window is that pool's own cycle, never a throttle on the "Gemini" weekly quota;
    // read for one model, every picked window limits it, so a shared weekly pairs with its hourly one.
    const windows = [
      { label: 'Gemini', remainingPercent: 23, resetsAt: NOW + 3 * DAY, models: ['gemini-4-neon'] },
      { label: 'Claude', remainingPercent: 20, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['claude-opus-5-5'] },
      { label: 'weekly', remainingPercent: 70, resetsAt: NOW + 2 * DAY, windowMinutes: 10_080 },
    ];
    const account = extractAccountQuotaState({ usage: { plugin: { windows } } }, NOW);
    expect([account?.usableNowPercent, account?.cycleRemainingPercent, account?.shortWindow]).toEqual([20, 20, null]);
    // Healthy 60m (20%) paired with shared weekly (70%): displays weekly 70% while tracking shortWindow.
    const claude = extractAccountQuotaState({ usage: { plugin: { windows } }, model: { id: 'claude-opus-5-5' } }, NOW);
    expect([claude?.usableNowPercent, claude?.cycleRemainingPercent]).toEqual([70, 70]);
    expect(claude?.shortWindow?.resetsAtMs).toBe(NOW + HOUR);
    // Exhausted 60m (0%) paired with shared weekly (70%): drops usableNow to 0% behind weekly 70%.
    const claudeBlocked = extractAccountQuotaState({
      usage: {
        plugin: {
          windows: [
            { label: 'Gemini', remainingPercent: 23, resetsAt: NOW + 3 * DAY, models: ['gemini-4-neon'] },
            { label: 'Claude', remainingPercent: 0, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['claude-opus-5-5'] },
            { label: 'weekly', remainingPercent: 70, resetsAt: NOW + 2 * DAY, windowMinutes: 10_080 },
          ],
        },
      },
      model: { id: 'claude-opus-5-5' },
    }, NOW);
    expect([claudeBlocked?.usableNowPercent, claudeBlocked?.cycleRemainingPercent]).toEqual([0, 70]);
    expect(claudeBlocked?.shortWindow?.resetsAtMs).toBe(NOW + HOUR);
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
    // 1. Single account 5h-blocked (0%): 0% now -> 84% at 5h reset, 100% at weekly reset.
    const singleThrottled = computeWeightedQuotaPool(
      [
        {
          id: 'grok',
          name: 'Grok',
          family: 'grok',
          windows: [
            { remainingPercent: 0, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 84, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(singleThrottled.usableNowPercent).toBe(0);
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
    // Healthy (55%) with A resetting in 3h (<= 5h): card recovery surfaces, while bar waterlines stay
    // clean because neither the pool nor any member is 5h-blocked at 0%.
    expect(shouldShowRecoveryPreview(imminentRefill, NOW)).toBe(true);
    expect(poolRecoveryTargetPercent(imminentRefill, NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(imminentRefill.members[0], NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(imminentRefill.members[1], NOW)).toBeNull();

    // Healthy 5h < weekly (e.g. 93% 5h vs 98% weekly): shows weekly 98% with no dashed waterline.
    const healthyShortLower = computeWeightedQuotaPool(
      [
        {
          id: 'gemini',
          name: 'Gemini',
          family: 'plugin:antigravity',
          windows: [
            { remainingPercent: 93, resetsAtMs: NOW + 3 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 98, resetsAtMs: NOW + 6 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(healthyShortLower).toMatchObject({ usableNowPercent: 98, cycleRemainingPercent: 98, shortThrottled: false });
    expect(poolRecoveryTargetPercent(healthyShortLower, NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(healthyShortLower.members[0], NOW)).toBeNull();

    // Fractional near-zero 5h (0.4% left, usedPercent=99.6) is NOT exhausted yet -> stays on weekly 80%, no dashed waterline.
    const fractionalShort = computeWeightedQuotaPool(
      [
        {
          id: 'near-zero',
          name: 'Near Zero',
          family: 'claude',
          windows: [
            { remainingPercent: 0.4, resetsAtMs: NOW + 2 * HOUR, windowMinutes: 300, kind: 'session' },
            { remainingPercent: 80, resetsAtMs: NOW + 4 * DAY, windowMinutes: 10_080, kind: 'week' },
          ],
        },
      ],
      NOW,
    );
    expect(fractionalShort).toMatchObject({ usableNowPercent: 80, cycleRemainingPercent: 80, shortThrottled: false });
    expect(poolRecoveryTargetPercent(fractionalShort, NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(fractionalShort.members[0], NOW)).toBeNull();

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
