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
import { accountRemainingPercent, accountResetSoon } from '../mixedBalance';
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

    expect(pool.usableNowPercent).toBe(9);
    expect(pool.cycleRemainingPercent).toBe(9);
    expect(pool.lockedByShortPercent).toBe(0);
    expect(pool.hasWeightedCapacity).toBe(true);
    expect(pool.members.find((m) => m.id === 'max20')?.sharePercent).toBe(91);
    expect(pool.members.find((m) => m.id === 'pro')?.sharePercent).toBe(9);
    expect(pool.recovery.nextWave).toMatchObject({
      kind: 'refill',
      deltaPercent: 91,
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
    expect(account).toMatchObject({ usableNowPercent: 0, cycleRemainingPercent: 90, totalUsableTokens: null, totalFullUsd: null });
    expect(account.recovery.nextWave).toMatchObject({ atMs: NOW + HOUR, projectedPercent: 90, deltaTokens: null, deltaUsd: null });
    expect(memberRecoveryTargetPercent(account.members[0], NOW)).toBe(90);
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
    expect(account).toMatchObject({ usableNowPercent: 80, cycleRemainingPercent: 80, shortThrottled: false, totalUsableTokens: null });
    expect(account.recovery.nextWave).toMatchObject({ projectedPercent: 100, deltaTokens: null, deltaUsd: null });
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
    expect(partial.usableNowPercent).toBe(70);
    expect(partial.cycleRemainingPercent).toBe(70);
    expect(partial.lockedByShortPercent).toBe(0);
    expect(partial.recovery.waves.every((w) => w.kind === 'refill')).toBe(true);
    expect(partial.recovery.waves.reduce((sum, w) => sum + w.deltaPercent, 0)).toBe(30);
    expect(partial.members.find((m) => m.id === 'acct-a')).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 80,
    });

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
        {
          id: 'remote-a',
          dedupeKey: 'claude:fp:aaa',
          name: 'Account A · Mini',
          family: 'claude',
          plan: 'Max 20x',
          usage: { claude: { sevenDay: { utilization: 12, resetsAt: (NOW + 6 * DAY) / 1000 } } },
        },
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
    expect(pool.usableNowPercent).toBe(44);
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
    const shareOf = (family: string) =>
      resolveMemberCapacityWeights([
        { id: 'max', family, plan: 'Max 20×' },
        { id: 'pro', family, plan: 'Pro' },
      ]).map((member) => Math.round(member.share * 100));
    for (const family of ['claude', 'anthropic', 'anthropic:account:work']) {
      expect(shareOf(family)).toEqual([91, 9]);
    }

    const kept = sanitizeSubscriptionCapacityEstimates([
      readyEst({ fullUsd: 1e12 }),
      readyEst({ poolKey: 'monthly', windowMinutes: 43_200, fullTokens: 1e15 }),
      readyEst({ poolKey: '5h', windowMinutes: 300, fullUsd: 180, sampleCount: 9_999 }),
    ]);
    expect(kept?.map((entry) => [entry.poolKey, entry.fullUsd, entry.sampleCount])).toEqual([['5h', 180, 24]]);
  });

  it('reads the plugin plan table for every provider id of a plugin engine', () => {
    const engine = 'acp-plugin:_root__cindy-cursor-acp:cursor';
    const family = 'plugin:_root__cindy-cursor-acp:cursor';
    for (const id of [engine, `${engine}~a1b2c3d4`, `${engine}@anthropic`, `${engine}~a1b2c3d4@anthropic`, family]) {
      expect(normalizeCapacityPlanTier(id, 'Pro')).toEqual({ family, tierKey: 'pro', multiplier: 1, defaultWeeklyUsd: 600 });
    }
    expect(normalizeCapacityPlanTier('acp-plugin:someone:agy~a1b2c3d4', 'Ultra')).toMatchObject({ family: 'plugin:agy', multiplier: 10, defaultWeeklyUsd: 6000 });

    const shares = (members: Parameters<typeof resolveMemberCapacityWeights>[0]) =>
      resolveMemberCapacityWeights(members).map((member) => [Math.round(member.share * 100), member.source]);
    expect(shares([
      { id: 'calibrated', family: 'claude', plan: 'Max 20x', estimate: readyEst({ fullUsd: 600 }) },
      { id: 'engine', family: engine, plan: 'Pro' },
    ])).toEqual([[50, 'calibrated'], [50, 'plan-prior']]);
    expect(shares([
      { id: 'own', family: engine, plan: 'Pro', estimate: readyEst({ fullUsd: 900 }) },
      { id: 'taken-out', family: `${engine}~a1b2c3d4`, plan: 'Pro', primaryWindowMinutes: 10_080 },
    ])).toEqual([[50, 'calibrated'], [50, 'tier-calibrated']]);
  });

  it('weighs the two ChatGPT Pro sizes by their Codex allowance', () => {
    expect(normalizeCapacityPlanTier('codex', 'promax')).toMatchObject({ tierKey: 'pro-max', multiplier: 50 });
    expect(normalizeCapacityPlanTier('openai', 'Pro Lite')).toMatchObject({ tierKey: 'pro-lite', multiplier: 10 });
    const shares = resolveMemberCapacityWeights([
      { id: 'max', family: 'codex', plan: 'promax', estimate: readyEst({ fullUsd: 2_000 }) },
      { id: 'lite', family: 'codex', plan: 'prolite', primaryWindowMinutes: 10_080 },
    ]).map((member) => [Math.round(member.share * 100), member.source]);
    expect(shares).toEqual([[83, 'calibrated'], [17, 'tier-scaled']]);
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

    const oneGroup = [week('Claude · weekly', 60, 3), { label: 'Claude · 5h', remainingPercent: 40, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 }];
    expect(estimatesOf(oneGroup, [weekly, short])).toEqual([weekly, short]);
    expect(estimatesOf(oneGroup, [weekly, short], model)).toEqual([weekly, short]);
    expect(estimatesOf([...oneGroup, week('monthly', 90, 20)], [weekly, short], model)).toEqual([weekly, short]);

    const twoGroups = [week('Gemini · weekly', 80, 3), week('Claude · weekly', 30, 2)];
    expect(estimatesOf(twoGroups, [gemini, claude], model)).toEqual([claude, null]);
    expect(estimatesOf(twoGroups, [gemini], model)).toEqual([null, null]);
    expect(estimatesOf(twoGroups, [gemini, claude])).toEqual([gemini, null]);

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
    expect(pool).toMatchObject({ usableNowPercent: 96, calibrationCoverage: 'partial', totalFullTokens: null });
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
    { source: 'Gemini', target: 'Gemini', plan: 'Ultra', expectedWeight: 'tier-scaled', expectedTokens: 200_000_000 },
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
    { target: 'Claude & GPT', plan: 'Pro', weight: 15, weightSource: 'plan-prior' },
    { target: 'Claude & GPT', plan: 'Ultra', weight: 150, weightSource: 'plan-prior' },
    { target: 'Gemini', plan: 'Pro', weight: 900, weightSource: 'tier-calibrated' },
  ])('uses the named Antigravity pool for calibration with one online group ($target, $plan)', ({ target, plan, weight, weightSource }) => {
    const weekly = (label: string) => ({ label: `${label} · weekly`, remainingPercent: 50, resetsAt: NOW + DAY, windowMinutes: 10_080 });
    const account = { family: 'plugin:agy', name: 'Antigravity' };
    const measured = {
      ...account, id: 'measured', plan: 'Pro', usage: { plugin: { windows: [weekly('Gemini')] } },
      capacity: [readyEst({ fullUsd: 900 })],
    };
    const unmeasured = { ...account, id: 'unmeasured', plan, usage: { plugin: { windows: [weekly(target)] } } };
    expect(extractAccountQuotaState(measured, NOW)).toMatchObject({ quotaGroupKey: null });
    expect(extractAccountQuotaState(unmeasured, NOW)).toMatchObject({ quotaGroupKey: null });
    const pool = computeWeightedQuotaPool([measured, unmeasured], NOW);
    const targetMember = pool.members.find((member) => member.id === 'unmeasured');
    expect(targetMember?.weightSource).toBe(weightSource);
    expect(targetMember?.share).toBeCloseTo(weight / (900 + weight), 6);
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
    { plan: 'Pro', windowMinutes: 10_080, fullTokens: 20_000_000_000, weightSource: 'tier-scaled' },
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

    const wt = computeWeightedEffectiveTokens({
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 1_000_000,
      cacheCreateTokens: 0,
    });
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

    const obs3 = observeCapacityQuota(rec, { ...quota, usedPercent: 13, atMs: NOW + 2_000 });
    expect(obs3.sampleEmitted).toBe(false);

    const obs5 = observeCapacityQuota(obs3.record, { ...quota, usedPercent: 15, atMs: NOW + 3_000 });
    expect(obs5.sampleEmitted).toBe(true);
    expect(obs5.record.samples[0]?.fullUsd).toBe(0);
    expect(obs5.record.samples[0]?.fullWeightedTokens).toBeCloseTo(6_000_000, 0);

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
    expect(willLeaveQuotaUnused({ usedPercent: 90, windowMs, leftMs: 6 * HOUR })).toBe(false);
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

    const windows = [
      { label: 'Gemini', remainingPercent: 23, resetsAt: NOW + 3 * DAY, models: ['gemini-4-neon'] },
      { label: 'Claude', remainingPercent: 20, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['claude-opus-5-5'] },
      { label: 'weekly', remainingPercent: 70, resetsAt: NOW + 2 * DAY, windowMinutes: 10_080 },
    ];
    const account = extractAccountQuotaState({ usage: { plugin: { windows } } }, NOW);
    expect([account?.usableNowPercent, account?.cycleRemainingPercent, account?.shortWindow?.resetsAtMs]).toEqual([70, 70, NOW + HOUR]);
    const claude = extractAccountQuotaState({ usage: { plugin: { windows } }, model: { id: 'claude-opus-5-5' } }, NOW);
    expect([claude?.usableNowPercent, claude?.cycleRemainingPercent]).toEqual([70, 70]);
    expect(claude?.shortWindow?.resetsAtMs).toBe(NOW + HOUR);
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

    const proOnly = summarizePoolExpiring([{ key: 'claude:pro', name: 'Pro', remaining: 80 }], pool);
    expect(proOnly?.poolPercent).toBe(4);
    expect(proOnly?.tokens).toBe(112_000_000);

    const maxOnly = summarizePoolExpiring([{ key: 'claude:max20', name: 'Max 20x', remaining: 50 }], pool);
    expect(maxOnly?.poolPercent).toBe(48);
    expect(maxOnly?.tokens).toBe(1_330_000_000);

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
    expect(pool.members[0]?.sharePercent).toBe(67);
    expect(pool.members[1]?.sharePercent).toBe(33);
    expect(pool.usableNowPercent).toBe(31);
  });

  it('projects post-reset usable percentage accurately for 5h unlocks, weekly refills, and staggered pools', () => {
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
    expect(projectPoolPercentAt(weeklyExhausted, NOW + 1 * DAY, NOW)).toBe(33);
    expect(projectPoolPercentAt(weeklyExhausted, NOW + 5 * DAY, NOW)).toBe(100);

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
    expect(projectPoolPercentAt(expiringPartial, NOW + 5 * HOUR, NOW)).toBe(85);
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
          windows: [{ remainingPercent: 60, resetsAtMs: NOW + 5 * DAY, windowMinutes: 10_080, kind: 'week' }],
        },
      ],
      NOW,
    );
    expect(lowDistant.usableNowPercent).toBe(25);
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
    expect(shouldShowRecoveryPreview(imminentRefill, NOW)).toBe(true);
    expect(poolRecoveryTargetPercent(imminentRefill, NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(imminentRefill.members[0], NOW)).toBeNull();
    expect(memberRecoveryTargetPercent(imminentRefill.members[1], NOW)).toBeNull();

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

  it.each([
    { label: 'both Antigravity pools are live', geminiLive: true },
    { label: 'only the Claude and GPT pool is live', geminiLive: false },
  ])('gives an unmeasured Antigravity Claude and GPT pool a small share next to Claude Pro when $label', ({ geminiLive }) => {
    const pool = computeWeightedQuotaPool([
      {
        id: 'claude', name: 'Claude', family: 'claude', plan: 'Pro',
        usage: { claude: { sevenDay: { utilization: 0, resetsAt: (NOW + 3 * DAY) / 1000 } } },
        model: { id: 'claude-opus-5-5' },
      },
      {
        id: 'agy', name: 'Antigravity', family: 'acp-plugin:_root__cindy-antigravity-acp:agy', plan: 'Pro',
        usage: { plugin: { windows: [
          { label: 'Claude and GPT models · weekly', remainingPercent: 100, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080 },
          ...(geminiLive ? [{ label: 'Gemini models · weekly', remainingPercent: 100, resetsAt: NOW + 3 * DAY, windowMinutes: 10_080 }] : []),
        ] } },
        model: { id: 'claude-opus-5-5' },
      },
    ], NOW);
    expect(pool.members.map((member) => [member.sharePercent, member.weightSource])).toEqual([[93, 'plan-prior'], [7, 'plan-prior']]);
  });

  it('rejects a lone legacy Claude and GPT window when querying a Gemini model on Antigravity', () => {
    const claudeOnlyUsage = {
      plugin: {
        windows: [
          {
            label: 'Claude and GPT models · weekly',
            remainingPercent: 0,
            resetsAt: NOW + 2 * DAY,
            windowMinutes: 10_080,
          },
        ],
      },
    };
    const claudeExpiringUsage = {
      plugin: {
        windows: [
          {
            label: 'Claude and GPT models · weekly',
            remainingPercent: 55,
            resetsAt: NOW + 6 * HOUR,
            windowMinutes: 10_080,
          },
        ],
      },
    };
    const gemini = { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' };
    const claude = { id: 'claude-opus-4-6-thinking', displayName: 'Claude Opus 4.6' };
    const agyFamily = 'acp-plugin:_root__cindy-antigravity-acp:agy';

    expect(accountRemainingPercent(claudeOnlyUsage, NOW, gemini, { strictModelMatch: true, knownMultiPool: true })).toBeNull();
    expect(accountRemainingPercent(claudeOnlyUsage, NOW, claude, { strictModelMatch: true, knownMultiPool: true })).toBe(0);
    expect(accountResetSoon(claudeExpiringUsage, NOW, gemini, undefined, { strictModelMatch: true, knownMultiPool: true })).toBeNull();
    expect(accountResetSoon(claudeExpiringUsage, NOW, claude, undefined, { strictModelMatch: true, knownMultiPool: true })).not.toBeNull();
    expect(extractAccountQuotaState({ family: agyFamily, usage: claudeOnlyUsage, model: gemini }, NOW)).toBeNull();
    expect(extractAccountQuotaState({ family: agyFamily, usage: claudeOnlyUsage, model: claude }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 0,
    });
  });

  it.each([false, true])('picks the highest usable weekly pool for unscoped multi-pool plugin accounts and pairs subset short windows (reversed: %s)', (reversed) => {
    const geminiReset = NOW + 41 * HOUR;
    const claudeReset = NOW + 154 * HOUR;
    const windows = [
      { label: 'Gemini Models · 5 小时', remainingPercent: 100, resetsAt: NOW + 288 * 60_000, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
      { label: 'Gemini Models · 5 小时', remainingPercent: 100, resetsAt: NOW + 296 * 60_000, windowMinutes: 300, models: ['gemini-3-flash'] },
      { label: 'Gemini Models · 周限', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
      { label: 'Claude and GPT models · 周限', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking', 'gpt-oss-120b'] },
    ];
    const ordered = reversed ? [...windows].reverse() : windows;
    const usage = { plugin: { windows: ordered } };

    expect(accountRemainingPercent(usage, NOW)).toBe(8);
    expect(accountRemainingPercent(usage, NOW, { id: 'claude-opus-4-6-thinking' })).toBe(0);
    expect(accountRemainingPercent(usage, NOW, { id: 'gemini-3.1-pro-high' })).toBe(8);

    const state = extractAccountQuotaState({ usage }, NOW);
    expect(state).toMatchObject({
      usableNowPercent: 8,
      cycleRemainingPercent: 8,
      lockedByShortPercent: 0,
      mainWindow: { remainingPercent: 8, resetsAtMs: geminiReset },
    });
    const pool = computeWeightedQuotaPool([{ id: 'acc', name: 'acc', family: 'acp-plugin:agy', usage }], NOW);
    expect(pool.usableNowPercent).toBe(8);
    expect(pool.recovery.nextWave).toMatchObject({
      atMs: geminiReset,
      kind: 'refill',
      deltaPercent: 92,
      projectedPercent: 100,
    });

    const partialShortBlocked = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5 小时', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          { label: 'Gemini Models · 5 小时', remainingPercent: 100, resetsAt: NOW + 3 * HOUR, windowMinutes: 300, models: ['gemini-3-flash'] },
          { label: 'Gemini Models · 周限', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
          { label: 'Claude and GPT models · 周限', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    };
    expect(accountRemainingPercent(partialShortBlocked, NOW)).toBe(8);

    const allGeminiShortBlocked = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5 小时', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          { label: 'Gemini Models · 5 小时', remainingPercent: 0, resetsAt: NOW + 3 * HOUR, windowMinutes: 300, models: ['gemini-3-flash'] },
          { label: 'Gemini Models · 周限', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
          { label: 'Claude and GPT models · 周限', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    };
    expect(accountRemainingPercent(allGeminiShortBlocked, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: allGeminiShortBlocked }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 8,
      lockedByShortPercent: 8,
    });

    const usablePoolBeatsShortBlockedHigherWeekly = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW + HOUR, windowMinutes: 300, models: ['gemini-4-neon'] },
          { label: 'Gemini Models · weekly', remainingPercent: 50, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
          { label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
          { label: 'Claude and GPT models · weekly', remainingPercent: 8, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    };
    expect(accountRemainingPercent(usablePoolBeatsShortBlockedHigherWeekly, NOW)).toBe(8);
    expect(extractAccountQuotaState({ usage: usablePoolBeatsShortBlockedHigherWeekly }, NOW)).toMatchObject({
      usableNowPercent: 8,
      cycleRemainingPercent: 8,
      lockedByShortPercent: 0,
    });

    const allWeeklyExhausted = {
      plugin: {
        windows: [
          { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
          { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
        ],
      },
    };
    const exhaustedPool = computeWeightedQuotaPool([{ id: 'acc', name: 'acc', family: 'acp-plugin:agy', usage: allWeeklyExhausted }], NOW);
    expect(exhaustedPool.usableNowPercent).toBe(0);
    expect(exhaustedPool.recovery.nextWave).toMatchObject({
      atMs: geminiReset,
      kind: 'refill',
      deltaPercent: 100,
      projectedPercent: 100,
    });

    const sharedWeeklyCap = {
      plugin: {
        windows: [
          { label: 'Gemini', remainingPercent: 23, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
          { label: 'Claude', remainingPercent: 20, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['claude-opus-5-5'] },
          { label: 'weekly', remainingPercent: 10, resetsAt: claudeReset, windowMinutes: 10_080 },
        ],
      },
    };
    expect(accountRemainingPercent(sharedWeeklyCap, NOW)).toBe(10);
    expect(extractAccountQuotaState({ usage: sharedWeeklyCap }, NOW)).toMatchObject({
      usableNowPercent: 10,
      cycleRemainingPercent: 10,
    });

    const supersetShortAcrossDisjointPools = {
      plugin: {
        windows: [
          { label: 'All Models · 5h', remainingPercent: 100, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['gemini-3.1-pro', 'claude-opus-4-6'] },
          { label: 'Gemini · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
          { label: 'Claude · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    expect(accountRemainingPercent(supersetShortAcrossDisjointPools, NOW)).toBe(80);
    expect(extractAccountQuotaState({ usage: supersetShortAcrossDisjointPools }, NOW)).toMatchObject({
      usableNowPercent: 80,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 0,
    });

    const supersetShortBlockedAcrossDisjointPools = {
      plugin: {
        windows: [
          { label: 'All Models · 5h', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['gemini-3.1-pro', 'claude-opus-4-6'] },
          { label: 'Gemini · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
          { label: 'Claude · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    expect(accountRemainingPercent(supersetShortBlockedAcrossDisjointPools, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: supersetShortBlockedAcrossDisjointPools }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 80,
    });

    const labelOnlyShortBlocksScopedWeekly = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 },
          { label: 'Gemini Models · 1h', remainingPercent: 100, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['gemini-3.1-pro'] },
          { label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
          { label: 'Claude · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    expect(accountRemainingPercent(labelOnlyShortBlocksScopedWeekly, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: labelOnlyShortBlocksScopedWeekly }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 8,
      lockedByShortPercent: 8,
    });

    const subsetShortPreservesSupersetOwnShort = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
          { label: 'Gemini Models · weekly', remainingPercent: 50, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
          { label: 'Gemini Models · 1h', remainingPercent: 100, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['gemini-3.1-pro'] },
          { label: 'Claude · weekly', remainingPercent: 10, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    expect(accountRemainingPercent(subsetShortPreservesSupersetOwnShort, NOW)).toBe(10);
    expect(extractAccountQuotaState({ usage: subsetShortPreservesSupersetOwnShort }, NOW)).toMatchObject({
      usableNowPercent: 10,
      cycleRemainingPercent: 10,
      lockedByShortPercent: 0,
    });

    const subsetWeeklyConstrainedBySupersetWeekly = {
      plugin: {
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
          { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
        ],
      },
    };
    expect(accountRemainingPercent(subsetWeeklyConstrainedBySupersetWeekly, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: subsetWeeklyConstrainedBySupersetWeekly }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 0,
    });

    const scopedWeeklyConstrainedByLabelOnlyWeekly = {
      plugin: {
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
          { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080 },
        ],
      },
    };
    expect(accountRemainingPercent(scopedWeeklyConstrainedByLabelOnlyWeekly, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: scopedWeeklyConstrainedByLabelOnlyWeekly }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 0,
    });

    const allSubsetsWeeklyExhaustedUnderSuperset = {
      plugin: {
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro'] },
          { label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3-flash'] },
          { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: claudeReset, windowMinutes: 10_080, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
        ],
      },
    };
    expect(accountRemainingPercent(allSubsetsWeeklyExhaustedUnderSuperset, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: allSubsetsWeeklyExhaustedUnderSuperset }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 0,
    });

    const fractionalShortBlockedDoesNotBeatHigherBlockedCycle = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: NOW + HOUR, windowMinutes: 300, models: ['gemini-4-neon'] },
          { label: 'Gemini Models · weekly', remainingPercent: 0.4, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
          { label: 'Claude Models · 5h', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['claude-opus-4-6'] },
          { label: 'Claude Models · weekly', remainingPercent: 50, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    expect(accountRemainingPercent(fractionalShortBlockedDoesNotBeatHigherBlockedCycle, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: fractionalShortBlockedDoesNotBeatHigherBlockedCycle }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 50,
      lockedByShortPercent: 50,
    });

    const nestedStrictSubsetShorts = {
      plugin: {
        windows: [
          { label: 'Models · weekly', remainingPercent: 50, resetsAt: geminiReset, windowMinutes: 10_080, models: ['m1', 'm2', 'm3'] },
          { label: 'Models · 5h', remainingPercent: 0, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['m1', 'm2'] },
          { label: 'Models · 1h', remainingPercent: 100, resetsAt: NOW + HOUR, windowMinutes: 60, models: ['m1'] },
          { label: 'Models · 5h', remainingPercent: 0, resetsAt: NOW + 3 * HOUR, windowMinutes: 300, models: ['m3'] },
        ],
      },
    };
    expect(accountRemainingPercent(nestedStrictSubsetShorts, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: nestedStrictSubsetShorts }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 50,
      lockedByShortPercent: 50,
    });

    const shortSpanningExhaustedSubsetLongs = {
      plugin: {
        windows: [
          { label: 'Models · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['m1', 'm2', 'm3'] },
          { label: 'Models · monthly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 43_200, models: ['m1'] },
          { label: 'Models · monthly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 43_200, models: ['m2'] },
          { label: 'Models · 5h', remainingPercent: 100, resetsAt: NOW + 2 * HOUR, windowMinutes: 300, models: ['m1', 'm2'] },
          { label: 'Models · 5h', remainingPercent: 0, resetsAt: NOW + 3 * HOUR, windowMinutes: 300, models: ['m3'] },
        ],
      },
    };
    expect(accountRemainingPercent(shortSpanningExhaustedSubsetLongs, NOW)).toBe(0);
    expect(extractAccountQuotaState({ usage: shortSpanningExhaustedSubsetLongs }, NOW)).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 80,
      lockedByShortPercent: 80,
    });
  });

  it('keeps tightest cross-pool cycle, short lock, and recovery wave aligned under multiPoolAggregation tightest', () => {
    const geminiReset = NOW + 4 * DAY;
    const claudeReset = NOW + 5 * DAY;
    const claudeShortReset = NOW + 2 * HOUR;
    const usage = {
      plugin: {
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: NOW + HOUR, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          { label: 'Gemini Models · weekly', remainingPercent: 10, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high'] },
          { label: 'Claude Models · 5h', remainingPercent: 0, resetsAt: claudeShortReset, windowMinutes: 300, models: ['claude-opus-4-6'] },
          { label: 'Claude Models · weekly', remainingPercent: 50, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
        ],
      },
    };
    const state = extractAccountQuotaState({ usage, multiPoolAggregation: 'tightest' }, NOW);
    expect(state).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 10,
      lockedByShortPercent: 10,
      mainWindow: { remainingPercent: 10, resetsAtMs: geminiReset },
      shortWindow: { remainingPercent: 0, resetsAtMs: claudeShortReset },
    });
    const pool = computeWeightedQuotaPool(
      [{ id: 'acc', name: 'acc', family: 'acp-plugin:agy', usage, multiPoolAggregation: 'tightest' }],
      NOW,
    );
    expect(pool).toMatchObject({
      usableNowPercent: 0,
      cycleRemainingPercent: 10,
      lockedByShortPercent: 10,
    });
    expect(pool.recovery.nextWave).toMatchObject({
      atMs: claudeShortReset,
      kind: 'unlock',
      deltaPercent: 10,
      projectedPercent: 10,
    });
  });

  it('ignores non-finite plugin window remainingPercent values in accountRemainingPercent', () => {
    expect(accountRemainingPercent({
      plugin: {
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: Number.NaN, resetsAt: NOW + DAY, windowMinutes: 10_080 },
          { label: 'Claude Models · weekly', remainingPercent: 50, resetsAt: NOW + DAY, windowMinutes: 10_080 },
        ],
      },
    }, NOW)).toBe(50);
    expect(accountRemainingPercent({
      plugin: {
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: Number.NaN, resetsAt: NOW + DAY, windowMinutes: 10_080 },
        ],
      },
    }, NOW)).toBeNull();
  });
});
