import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { usageScope } from '../../menubar/collect';
import { buildMenubarView } from '../../menubar/snapshot';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';
import { DEFAULT_MENUBAR_SETTINGS } from '../../../shared/menubarQuota';
import { MENUBAR_HARNESS_LOGOS } from '../../menubar/logos';
import { sanitizeUsageDeviceRows } from '../usageDeviceRows';

const currentDbClient = vi.hoisted(() => ({
  userId: 'user-a' as string | null,
}));
const mocks = vi.hoisted(() => ({
  electronAppGetPath: vi.fn(() => ''),
}));

vi.mock('../../localDb/dailySpend', () => ({
  getAllSpendDays: vi.fn(),
  localDayKey: () => '2026-06-11',
}));
vi.mock('../../localDb/dailyModelUsage', () => ({
  getModelUsageSince: vi.fn(),
}));
vi.mock('../../localDb/dailySessionUsage', () => ({
  getSessionUsageSince: vi.fn(async () => ({ rows: [], tasks: [] })),
  getUsageTaskMeta: vi.fn(async () => []),
}));
vi.mock('../../localDb/client/current', () => ({
  getCurrentDbClientUserId: () => currentDbClient.userId,
}));
vi.mock('../modelPricing', () => ({
  getGatewayModelPricing: vi.fn(),
  isModelPricingRefreshInFlight: vi.fn(() => false),
}));
vi.mock('../referenceModelPricingCore', async () => await import('../referenceModelPricing'));
vi.mock('../referenceModelPricing', () => ({
  getReferenceModelPricing: vi.fn(() => ({})),
  readModelPriceOverridesSnapshot: vi.fn(() => ({})),
  getClaudeSubscriptionValuePrice: (
    model: string,
    pricing: Record<string, Record<string, unknown>> | null | undefined,
    at?: string | Date,
  ) =>
    model === 'claude-sonnet-5'
      ? {
          providerId: 'anthropic',
          modelId: model,
          currency: 'USD',
          source: 'subscription-reference',
          approximate: true,
          inputPerMtok: String(at).slice(0, 10) < '2026-09-01' ? 2 : 3,
          outputPerMtok: String(at).slice(0, 10) < '2026-09-01' ? 10 : 15,
        }
      : pricing?.anthropic?.[model],
  getCodexSubscriptionValuePrice: (
    model: string,
    pricing: Record<string, Record<string, unknown>> | null | undefined,
  ) =>
    pricing?.openai?.[model] ??
    (model === 'gpt-5.5'
      ? {
          providerId: 'openai',
          modelId: model,
          currency: 'USD',
          source: 'subscription-reference',
          approximate: true,
          inputPerMtok: 2,
          outputPerMtok: 8,
        }
      : undefined),
  getCodexProviderSubscriptionValuePrice: (
    providerId: string,
    model: string,
  ) =>
    providerId === 'anthropic' && model === 'claude-sonnet-5'
      ? {
          providerId: 'anthropic',
          modelId: model,
          currency: 'USD',
          source: 'subscription-reference',
          approximate: true,
          inputPerMtok: 2,
          outputPerMtok: 10,
        }
      : undefined,
  getSubscriptionDirectValuePrice: (model: string, agent?: string) =>
    model === 'xai/grok-4.3' || (model === 'grok-4.6' && agent === 'pi')
      ? {
          providerId: 'xai',
          modelId: model,
          currency: 'USD',
          source: 'subscription-reference',
          approximate: true,
          inputPerMtok: model === 'grok-4.6' ? 2 : 3,
          outputPerMtok: model === 'grok-4.6' ? 6 : 15,
          cacheReadPerMtok: model === 'grok-4.6' ? 0.5 : undefined,
        }
      : undefined,
}));
vi.mock('electron', () => ({
  app: {
    getPath: mocks.electronAppGetPath,
  },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { getSessionUsageSince, getUsageTaskMeta } from '../../localDb/dailySessionUsage';
import {
  __resetUsageHistoryCacheForTesting,
  claudeSubscriptionUsageModelKey,
  codexApiUsageModelKey,
  codexSubscriptionUsageModelKey,
  computeAnomaly,
  computeStreaks,
  emptyUsageHistoryPayload,
  getSubscriptionValuePriceFor,
  piSubscriptionUsageModelKey,
  prevDayKey,
  readUsageHistory,
  readUsageHistoryWith,
  shiftDayKey,
  combineUsageDeviceRows,
  usageHistoryDepsForScope,
  clampPeerRowsToToday,
  type UsageHistoryDeps,
} from '../usageHistory';
import {
  __resetPeerUsageSyncForTesting,
  configurePeerUsageSync,
  type PeerUsageSyncDeps,
} from '../peerUsageSync';
import { readUsageDeviceRows } from '../usageDeviceRows';
import { getAllSpendDays } from '../../localDb/dailySpend';
import { getModelUsageSince } from '../../localDb/dailyModelUsage';
import { getGatewayModelPricing, isModelPricingRefreshInFlight } from '../modelPricing';
import { getReferenceModelPricing } from '../referenceModelPricing';
import {
  __resetActiveLedgerCurrencyForTesting,
  setActiveLedgerCurrency,
} from '../ledgerCurrency';
import {
  DEFAULT_USAGE_CURRENCY,
  zeroUsageMoney,
  type ModelPriceQuote,
  type RegionalMoney,
} from '../../../shared/regionalMoney';
import {
  __resetUsdCnyRateForTesting,
  applyUsdCnyRate,
  usdToCnyRate,
} from '../../../shared/usdCnyRate';

const TODAY = '2026-06-11';

function actual(amount: number, approximate = false): RegionalMoney {
  return {
    amount,
    currency: DEFAULT_USAGE_CURRENCY,
    approximate,
    kind: 'actual-cost',
    ...(approximate ? { estimateReasons: ['legacy-usd'] } : {}),
  };
}

function nativeUsd(amount: number): RegionalMoney {
  return { amount, currency: 'USD', approximate: false, kind: 'actual-cost' };
}

function subscriptionQuote(
  providerId: string,
  modelId: string,
  inputPerMtok: number,
  outputPerMtok: number,
): ModelPriceQuote {
  return {
    providerId,
    modelId,
    currency: 'USD',
    source: 'subscription-reference',
    approximate: true,
    inputPerMtok,
    outputPerMtok,
  };
}

function modelRow(
  day: string,
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
  model: string,
  money: RegionalMoney,
  tokens: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
  } = {},
) {
  return {
    day,
    agentKind,
    model,
    money,
    inputTokens: tokens.inputTokens ?? 0,
    outputTokens: tokens.outputTokens ?? 0,
    cacheReadTokens: tokens.cacheReadTokens ?? 0,
    cacheCreateTokens: tokens.cacheCreateTokens ?? 0,
  };
}

function makeDeps(overrides: Partial<UsageHistoryDeps> = {}): UsageHistoryDeps {
  return {
    getAllSpendDays: async () => [],
    getModelUsageSince: async () => [],
    getGatewayModelPricing: async () => null,
    getReferenceModelPricing: () => ({}),
    getModelPriceOverridesSnapshot: () => ({}),
    isModelPricingRefreshInFlight: () => false,
    todayKey: () => TODAY,
    ...overrides,
  };
}

function usageView(result: Awaited<ReturnType<typeof readUsageHistoryWith>>) {
  const scope = usageScope(result, [TODAY], []);
  return buildMenubarView({
    nowMs: Date.now(), locale: 'zh-CN', moneySymbol: result.totals.today.currency === 'CNY' ? '¥' : '$',
    settings: DEFAULT_MENUBAR_SETTINGS, sources: [], tasks: [], updatedAtMs: null,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    usage: { days: [TODAY], scopes: { local: scope, all: scope } }, uiStrings: {},
    t: (key, vars) => key === 'fact.about' ? `约 ${vars?.value}` : key,
  });
}

beforeEach(async () => {
  mocks.electronAppGetPath.mockReturnValue(
    await mkdtemp(path.join(os.tmpdir(), 'cindy-usage-history-')),
  );
  currentDbClient.userId = 'user-a';
  __resetUsageHistoryCacheForTesting();
  __resetPeerUsageSyncForTesting();
  __resetActiveLedgerCurrencyForTesting();
  setActiveLedgerCurrency(DEFAULT_USAGE_CURRENCY);
  vi.mocked(getAllSpendDays).mockResolvedValue([]);
  vi.mocked(getModelUsageSince).mockResolvedValue([]);
  vi.mocked(getSessionUsageSince).mockResolvedValue({ rows: [], tasks: [] });
  vi.mocked(getUsageTaskMeta).mockResolvedValue([]);
  vi.mocked(getGatewayModelPricing).mockResolvedValue(null);
  vi.mocked(getReferenceModelPricing).mockReturnValue({});
  vi.mocked(isModelPricingRefreshInFlight).mockReturnValue(false);
});

afterEach(async () => {
  const dir = mocks.electronAppGetPath();
  __resetUsdCnyRateForTesting();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (dir) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe('day arithmetic and streaks', () => {
  it('crosses month/year boundaries and shifts arbitrary deltas', () => {
    expect(prevDayKey('2026-01-01')).toBe('2025-12-31');
    expect(prevDayKey('2026-03-01')).toBe('2026-02-28');
    expect(shiftDayKey('2026-06-11', -30)).toBe('2026-05-12');
  });

  it('keeps today grace while preserving the longest historical run', () => {
    expect(computeStreaks(
      ['2026-05-01', '2026-05-02', '2026-05-03', '2026-06-09', '2026-06-10'],
      TODAY,
    )).toEqual({ current: 2, longest: 3 });
    expect(computeStreaks([], TODAY)).toEqual({ current: 0, longest: 0 });
  });
});

describe('anomaly detection', () => {
  function spendMap(trailing: number[], todayValue: number): Map<string, number> {
    const values = new Map<string, number>();
    trailing.forEach((value, index) => {
      values.set(shiftDayKey(TODAY, -(index + 1)), value);
    });
    values.set(TODAY, todayValue);
    return values;
  }

  it('requires three active baseline days and a strict two-times increase', () => {
    expect(computeAnomaly(
      spendMap([5, 0, 0, 0, 0, 0, 0], 100),
      TODAY,
    )).toEqual({ isAnomalous: false, trailing7DayAvg: null });
    expect(computeAnomaly(
      spendMap([7, 7, 7, 0, 0, 0, 0], 7),
      TODAY,
    )).toEqual({ isAnomalous: true, trailing7DayAvg: 3 });
    expect(computeAnomaly(
      spendMap([7, 7, 7, 7, 7, 7, 7], 14),
      TODAY,
    )).toEqual({ isAnomalous: false, trailing7DayAvg: 7 });
  });
});

describe('billing model keys', () => {
  it('keeps API and subscription accounting rows distinct', () => {
    expect(codexApiUsageModelKey('gpt-5.5')).toBe('gpt-5.5#billing=api');
    expect(codexSubscriptionUsageModelKey('gpt-5.5')).toBe(
      'gpt-5.5#billing=subscription',
    );
    expect(claudeSubscriptionUsageModelKey('claude-opus-4-8')).toBe(
      'claude-opus-4-8#billing=subscription',
    );
    expect(piSubscriptionUsageModelKey('chatgpt/gpt-5.6-sol')).toBe(
      'chatgpt/gpt-5.6-sol#billing=subscription',
    );
  });
});

describe('getSubscriptionValuePriceFor', () => {
  it('routes Pi exclusive Grok ids through the subscription-direct quote', () => {
    expect(getSubscriptionValuePriceFor('pi', 'grok-4.6', null)).toMatchObject({
      providerId: 'xai',
      modelId: 'grok-4.6',
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.5,
    });
  });

  it('routes Claude bridge subscription ids through their direct quote', () => {
    expect(getSubscriptionValuePriceFor('claude-code', 'xai/grok-4.3', null)).toMatchObject({
      providerId: 'xai',
      modelId: 'xai/grok-4.3',
      source: 'subscription-reference',
    });
  });
});

describe('readUsageHistoryWith', () => {
  it.each([
    {
      base: 'gpt-5.1-codex', variant: 'gpt-5.1-codex-max', vendor: 'openai',
      baseAlias: '-xhigh', variantAlias: ':beta', variantName: /Codex Max$/i,
    },
    {
      base: 'qwen3-235b-a22b', variant: 'qwen3-235b-a22b-2507', vendor: 'qwen',
      baseAlias: '-2601', variantAlias: '-v1:0', variantName: /2507$/i,
    },
    {
      base: 'gemma-4-31b-it', variant: 'gemma-4-31b-it:free', vendor: 'google',
      baseAlias: '-xhigh', variantAlias: '-xhigh', variantName: /free/i,
    },
  ])('retains the catalog identity of $variant through unlisted wire variants', async ({ base, variant, vendor, baseAlias, variantAlias, variantName }) => {
    const result = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [
        modelRow(TODAY, 'pi', vendor + '/' + base + '#billing=api', nativeUsd(2), { inputTokens: 10 }),
        modelRow(TODAY, 'pi', vendor + '/' + variant + '[200k]#billing=api', nativeUsd(2), { inputTokens: 15 }),
        modelRow(TODAY, 'pi', vendor + '/' + base + baseAlias, nativeUsd(1), { inputTokens: 5 }),
        modelRow(TODAY, 'pi', vendor + '/' + variant + variantAlias, nativeUsd(1), { inputTokens: 5 }),
      ],
    }), { currency: 'USD' });
    expect(result.models.map(({ model, money, inputTokens }) => [model, money.amount, inputTokens])).toEqual([
      [variant, 3, 20], [base, 3, 15],
    ]);
    const [variantLabel, baseLabel] = result.models.map(({ modelLabel }) => modelLabel);
    expect(variantLabel).toMatch(variantName);
    expect(baseLabel).toBeTruthy();
    expect(baseLabel).not.toBe(variantLabel);
    const scope = usageScope(result, [TODAY], []);
    expect(scope.models['30']).toEqual([
      { name: variantLabel, harness: 'pi', money: 3, tokens: 20 },
      { name: baseLabel, harness: 'pi', money: 3, tokens: 15 },
    ]);
    expect(scope.modelSeries?.models.map(({ name }) => name)).toEqual([variantLabel, baseLabel]);
    expect(scope.modelSeries?.tokens).toEqual([[20, 15, 0]]);
  });

  it('merges Claude wire variants without merging payment and reference value', async () => {
    const estimate: RegionalMoney = { ...nativeUsd(3), kind: 'value-estimate', approximate: true };
    const result = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [
        modelRow(TODAY, 'claude-code', 'claude-opus-5.5#billing=api', nativeUsd(2), { inputTokens: 10 }),
        modelRow(TODAY, 'claude-code', 'global.anthropic.claude-opus-5-5[1m]#billing=subscription', estimate, { outputTokens: 20 }),
      ],
    }), { currency: 'USD' });
    expect(result.models).toMatchObject([{
      model: 'claude-opus-5-5', money: { amount: 2 }, estimatedMoney: { amount: 3 },
      inputTokens: 10, outputTokens: 20,
    }]);
    expect(result.modelDaily.map(row => [row.apiMoney.amount, row.subscriptionEstimateMoney.amount])).toEqual([[2, 0], [0, 3]]);
  });

  it('keeps two named plugin engines distinct from legacy ACP rows after sync', async () => {
    const row = modelRow(TODAY, 'acp', 'google/gemini-4-neon-xhigh', actual(0), { inputTokens: 10 });
    const peer = sanitizeUsageDeviceRows({ spendDays: [], modelRows: [
      row,
      { ...row, providerId: 'acp-plugin:one:engine', engineName: 'Antigravity' },
      { ...row, providerId: 'acp-plugin:two:engine', engineName: 'My plugin engine' },
    ] });
    const result = await readUsageHistoryWith(makeDeps({ getModelUsageSince: async () => peer!.modelRows }));
    expect(result.models.map(model => [model.model, model.engineName, model.inputTokens])).toEqual([
      ['gemini-4-neon', undefined, 10], ['gemini-4-neon', 'Antigravity', 10], ['gemini-4-neon', 'My plugin engine', 10],
    ]);
  });

  it('selects the only source currency, then shows mixed windows in USD', async () => {
    setActiveLedgerCurrency('CNY');
    applyUsdCnyRate({ rate: 7.25, publishedAt: '2026-12-05T00:00:00Z' });
    const usd = nativeUsd(2);
    const cny = { ...usd, currency: 'CNY' as const, amount: 3 };
    const before = { day: '2026-06-10', monies: [usd] };
    const deps = makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [cny] }],
      getModelUsageSince: async () => [modelRow(TODAY, 'acp', 'gemini-4-hydrogen', {
        ...usd, amount: 0, kind: 'value-estimate', approximate: true,
      }, { inputTokens: 10 })],
    });
    const cnyOnly = await readUsageHistoryWith(deps);
    expect(cnyOnly.currencies).toEqual(['CNY']);
    expect(cnyOnly.totals.today).toEqual(cny);
    expect(cnyOnly.models[0]?.estimatedMoney?.amount).toBe(0);
    deps.getAllSpendDays = async () => [before];
    expect((await readUsageHistoryWith(deps)).totals.last30Days).toEqual(usd);
    deps.getAllSpendDays = async () => [before, { day: TODAY, monies: [cny] }];
    const mixed = await readUsageHistoryWith(deps);
    expect(mixed.currencies).toEqual(['CNY', 'USD']);
    expect(mixed.totals.today).toMatchObject({ currency: 'USD', approximate: true });
    expect(mixed.totals.today.amount).toBeCloseTo(3 / 7.25);
    expect(mixed.totals.last30Days).toMatchObject({
      currency: 'USD',
      approximate: true,
      estimateReasons: ['fixed-fx'],
      kind: 'actual-cost',
    });
    expect(mixed.totals.last30Days.amount).toBeCloseTo(2 + 3 / 7.25);
    const cnyChosen = await readUsageHistoryWith(deps, { currency: 'CNY' });
    expect(cnyChosen.totals.last30Days).toMatchObject({
      currency: 'CNY',
      approximate: true,
      estimateReasons: ['fixed-fx'],
      kind: 'actual-cost',
    });
    expect(cnyChosen.totals.last30Days.amount).toBeCloseTo(3 + 2 * 7.25);
  });

  it('ignores model rows outside the model window when choosing the display currency', async () => {
    setActiveLedgerCurrency('CNY');
    applyUsdCnyRate({ rate: 7.25, publishedAt: '2026-12-05T00:00:00Z' });
    const cny: RegionalMoney = { amount: 3, currency: 'CNY', approximate: false, kind: 'actual-cost' };
    const oldUsdEstimate: RegionalMoney = {
      amount: 2,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [cny] }],
      getModelUsageSince: async () => [
        modelRow('2026-04-01', 'claude-code', claudeSubscriptionUsageModelKey('claude-opus-4-8'), oldUsdEstimate, { inputTokens: 10 }),
        modelRow(TODAY, 'pi', 'recent-model', cny, { inputTokens: 20 }),
      ],
    }));
    expect(result.currencies).toEqual(['CNY']);
    expect(result.totals.today).toEqual(cny);
    expect(result.modelDaily.map((row) => row.money.currency)).toEqual(['CNY']);
  });

  it.each(['CNY', 'USD'] as const)('projects %s account and subscription presentation without dropping foreign rows', async (currency) => {
    setActiveLedgerCurrency(currency);
    const rate = usdToCnyRate();
    const paid: RegionalMoney = { amount: 3, currency, approximate: false, kind: 'actual-cost' };
    const zero = { ...paid, amount: 0 };
    const estimate = 2;
    const foreign: RegionalMoney = { ...paid, amount: 9, currency: 'CNY' };
    const foreignConverted = 9 / rate;
    const paidUsd = currency === 'USD' ? 3 : 3 / rate;
    const expectedPaid = currency === 'USD' ? 3 + foreignConverted : paidUsd;
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: currency === 'USD' ? [paid, foreign] : [paid] }],
      getModelUsageSince: async () => [
        modelRow(TODAY, 'claude-code', 'api-model', paid, { outputTokens: 20 }),
        modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-5.5'), zero, { inputTokens: 1_000_000 }),
        ...(currency === 'USD' ? [modelRow(TODAY, 'pi', 'foreign-model', foreign, { inputTokens: 30 })] : []),
      ],
    }));
    expect(result.totals.today.currency).toBe('USD');
    expect(result.totals.today.amount).toBeCloseTo(expectedPaid);
    expect(result.totals.today.approximate).toBe(true);
    expect(result.totals.last30DaysEstimatedValue).toMatchObject({ currency: 'USD', approximate: true });
    expect(result.totals.last30DaysEstimatedValue.amount).toBeCloseTo(estimate);
    expect(result.totals.last30DaysWithEstimatedValue.amount).toBeCloseTo(expectedPaid + estimate);
    const scope = usageScope(result, [TODAY], []);
    expect(scope.daily).toHaveLength(1);
    expect(scope.daily[0].money[0]).toBeCloseTo(paidUsd);
    expect(scope.daily[0].money[1]).toBeCloseTo(estimate);
    expect(scope.daily[0].money[2]).toBeCloseTo(currency === 'USD' ? foreignConverted : 0);
    expect(scope.daily[0].paid).toBeCloseTo(expectedPaid);
    expect(scope.daily[0].tokens).toEqual([20, 1_000_000, currency === 'USD' ? 30 : 0]);
    const view = usageView(result);
    expect(view.usage.scopes.all.daily).toEqual(scope.daily);
    expect(view.strings).not.toHaveProperty('moneyAbout');
    expect(buildUsageWidgetSnapshot(view, Date.now(), () => null)?.usage.daily).toEqual(scope.daily);
    if (currency === 'USD') {
      expect(result.modelDaily.find(row => row.model === 'foreign-model')?.money.amount).toBeCloseTo(foreignConverted);
      expect(result.totals.todayTokens).toBe(1_000_050);
    }
  });

  it('merges split-currency subscription rows and preserves cross-currency ACP estimates', async () => {
    setActiveLedgerCurrency('CNY');
    const cnyZeroMarker: RegionalMoney = {
      amount: 0,
      currency: 'CNY',
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const usdEstimate: RegionalMoney = {
      amount: 12,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const acpUsd: RegionalMoney = {
      amount: 1.5,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['reference-price'],
    };
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [{ amount: 5, currency: 'CNY', approximate: false, kind: 'actual-cost' }] }],
      getModelUsageSince: async () => [
        modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-6.2-sol'), cnyZeroMarker, {
          inputTokens: 800_000,
          outputTokens: 200_000,
        }),
        modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-6.2-sol'), usdEstimate, {
          inputTokens: 0,
          outputTokens: 0,
        }),
        modelRow(TODAY, 'acp', 'gemini-4-hydrogen', acpUsd, {
          inputTokens: 50_000,
          outputTokens: 10_000,
        }),
      ],
    }));

    const codexRows = result.modelDaily.filter(r => r.agentKind === 'codex' && r.model === 'gpt-6.2-sol');
    expect(codexRows).toHaveLength(1);
    expect(codexRows[0].tokens).toBe(1_000_000);
    expect(codexRows[0].money.currency).toBe('USD');
    expect(codexRows[0].money.amount).toBeCloseTo(12);
    expect(codexRows[0].money.estimateReasons).not.toContain('fixed-fx');

    const acpRows = result.modelDaily.filter(r => r.agentKind === 'acp');
    expect(acpRows).toHaveLength(1);
    expect(acpRows[0]).toMatchObject({ acpHasEstimate: true, acpMissingPrice: false });
    expect(acpRows[0].money.amount).toBeCloseTo(1.5);
    const scope = usageScope(result, [TODAY], []);
    expect(scope.daily[0].acpEstimate).toBeCloseTo(1.5);
  });

  it.each([
    { amount: null, partial: false }, { amount: 0, partial: false },
    { amount: 0.013841, partial: false }, { amount: 0.013841, partial: true },
  ])('preserves ACP identity, tokens and reference value ($amount, partial=$partial) across projections', async ({ amount, partial }) => {
    const usage = modelRow(TODAY, 'acp', 'gemini-4-hydrogen', amount === null ? actual(0) : { ...actual(amount), kind: 'value-estimate', approximate: true }, {
      inputTokens: 2161, outputTokens: 15, cacheReadTokens: 9459,
    });
    const ledgerRow = { ...usage, ...(partial ? { acpMissingPrice: true } : {}) };
    const synced = sanitizeUsageDeviceRows({ spendDays: [], modelRows: [ledgerRow] });
    expect(synced?.modelRows).toEqual([ledgerRow]);
    const otherSpend = actual(2);
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [otherSpend] }],
      getModelUsageSince: async () => [...synced!.modelRows, modelRow(TODAY, 'pi', 'other-model', otherSpend, { outputTokens: 1 })],
    }));
    expect(result.models.filter(row => row.agentKind === 'acp')).toEqual([expect.objectContaining({
      agentKind: 'acp', model: usage.model, inputTokens: 2161, outputTokens: 15, cacheReadTokens: 9459,
    })]);
    expect(result.totals.todayTokens).toBe(11636);
    const scope = usageScope(result, [TODAY], []);
    const view = usageView(result);
    const expectedDay = {
      ...(amount !== null ? { acpEstimate: amount } : {}),
      ...(partial || amount === null ? { acpMissingPrice: true } : {}),
      money: [0, 0, 2], paid: 2, tokens: [0, 0, 1, 0, 11635],
    };
    expect(result.models.find(row => row.agentKind === 'acp')?.estimatedMoney?.amount ?? null).toBe(amount);
    expect(result.totals.today.amount).toBe(2);
    expect(view.usage.scopes.all.daily).toEqual([expectedDay]);
    const widget = buildUsageWidgetSnapshot(view, Date.now(), () => null, scope.modelSeries)?.usage;
    expect(widget?.daily).toEqual([{ ...expectedDay, models: [amount ?? 0, 2, 0], modelTokens: [11635, 1, 0] }]);
    expect(widget?.models).toEqual([{ name: 'Gemini 4 Hydrogen', harness: 'acp' }, { name: 'other-model', harness: 'pi' }]);
  });

  it('keeps actual gateway ACP costs priced through history and dashboard totals', async () => {
    const paid = actual(0.25);
    const usage = modelRow(TODAY, 'acp', 'gemini-4-hydrogen', paid, {
      inputTokens: 1000, outputTokens: 100,
    });
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [paid] }],
      getModelUsageSince: async () => [usage],
    }));
    expect(result.totals.today.amount).toBeCloseTo(0.25);
    expect(result.modelDaily.find(row => row.agentKind === 'acp')).toMatchObject({
      acpHasEstimate: false,
      acpMissingPrice: false,
      money: expect.objectContaining({ amount: 0.25, kind: 'actual-cost', approximate: false }),
    });
    expect(result.models.find(row => row.agentKind === 'acp')).toMatchObject({
      money: expect.objectContaining({ amount: 0.25, kind: 'actual-cost' }),
      estimatedMoney: null,
    });
    const scope = usageScope(result, [TODAY], []);
    expect(scope.daily[0]).toMatchObject({ paid: 0.25, acpPaid: 0.25, acpMissingPrice: false });
    expect(scope.daily[0].acpEstimate).toBeUndefined();
    expect(buildUsageWidgetSnapshot(usageView(result), Date.now(), () => null)?.usage.daily[0]).toMatchObject({
      paid: 0.25, acpPaid: 0.25, acpMissingPrice: false,
    });
  });

  it('keeps a fully discounted priced-zero ACP turn as actual cost', async () => {
    const zeroPaid = { amount: 0, currency: 'USD' as const, approximate: false, kind: 'actual-cost' as const };
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [],
      getModelUsageSince: async () => [{
        ...modelRow(TODAY, 'acp', 'gemini-4-hydrogen', zeroPaid, { inputTokens: 1000, outputTokens: 100 }),
        acpMissingPrice: false,
      }],
    }));
    const row = result.modelDaily.find(entry => entry.agentKind === 'acp');
    expect(row).toMatchObject({
      acpHasEstimate: false,
      acpMissingPrice: false,
      money: expect.objectContaining({ amount: 0, currency: 'USD', kind: 'actual-cost' }),
      apiMoney: expect.objectContaining({ amount: 0, currency: 'USD', kind: 'actual-cost' }),
    });
    const scope = usageScope(result, [TODAY], []);
    expect(scope.daily[0]).toMatchObject({ paid: 0, acpPaid: 0, acpMissingPrice: false });
    expect(scope.daily[0].acpEstimate).toBeUndefined();
  });

  it('preserves missing-price flags on partially priced actual gateway ACP rows', async () => {
    const paid = actual(0.25);
    const partialRow = {
      ...modelRow(TODAY, 'acp', 'gemini-4-hydrogen', paid, { inputTokens: 1000, outputTokens: 100 }),
      acpMissingPrice: true,
    };
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [paid] }],
      getModelUsageSince: async () => [partialRow],
    }));
    expect(result.modelDaily.find(row => row.agentKind === 'acp')).toMatchObject({
      acpHasEstimate: false,
      acpMissingPrice: true,
      money: expect.objectContaining({ amount: 0.25, kind: 'actual-cost' }),
    });
    const scope = usageScope(result, [TODAY], []);
    expect(scope.daily[0]).toMatchObject({ paid: 0.25, acpMissingPrice: true });
  });

  it('keeps media fees in actual totals and model detail without inventing chat tokens', async () => {
    const money = actual(1.25);
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [money] }],
      getModelUsageSince: async () => [{
        ...modelRow(TODAY, 'pi', 'seedance-2.0', money), agentKind: 'media',
      }],
    }));
    expect(result.totals.today.amount).toBe(1.25);
    expect(result.totals.last30DaysTokens).toBe(0);
    expect(result.models).toEqual([expect.objectContaining({
      agentKind: 'media', model: 'seedance-2.0', money, estimatedMoney: null,
    })]);
    expect(result.modelDaily[0]).toMatchObject({ agentKind: 'media', apiMoney: money, tokens: 0 });
  });

  it('supports an all-time request without changing the default 30-day model window', async () => {
    const oldRow = modelRow('2026-04-01', 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 123,
    });
    const recentRow = modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 456,
    });
    let requestedSince = '';
    const deps = makeDeps({
      getModelUsageSince: async (sinceDayKey) => {
        requestedSince = sinceDayKey;
        return [oldRow, recentRow];
      },
    });

    const defaultResult = await readUsageHistoryWith(deps);
    expect(defaultResult.modelDaily.map((row) => row.day)).toEqual([TODAY]);

    const allResult = await readUsageHistoryWith(deps, { days: 'all', modelDays: 'all' });
    expect(requestedSince).toBe('0000-01-01');
    expect(allResult.modelDaily.map((row) => row.day)).toEqual(['2026-04-01', TODAY]);
    expect(allResult.totals.last30DaysTokens).toBe(579);
    expect(allResult.modelDaily[0]).toMatchObject({
      inputTokens: 123,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    });
  });

  it('keeps all-time heatmap token rows when the model window is finite', async () => {
    const oldRow = modelRow('2026-04-01', 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 123,
    });
    const recentRow = modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 456,
    });
    let requestedSince = '';
    const result = await readUsageHistoryWith(
      makeDeps({
        getModelUsageSince: async (sinceDayKey) => {
          requestedSince = sinceDayKey;
          return [oldRow, recentRow];
        },
      }),
      { days: 'all', modelDays: 30 },
    );

    expect(requestedSince).toBe('0000-01-01');
    expect(result.days.map((row) => row.day)).toEqual(['2026-04-01', TODAY]);
    expect(result.modelDaily.map((row) => row.day)).toEqual([TODAY]);
  });

  it('keeps all-time model rows when the heatmap window is finite', async () => {
    const oldRow = modelRow('2026-04-01', 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 123,
    });
    const recentRow = modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), {
      inputTokens: 456,
    });
    let requestedSince = '';
    const result = await readUsageHistoryWith(
      makeDeps({
        getModelUsageSince: async (sinceDayKey) => {
          requestedSince = sinceDayKey;
          return [oldRow, recentRow];
        },
      }),
      { days: 30, modelDays: 'all' },
    );

    expect(requestedSince).toBe('0000-01-01');
    expect(result.days.map((row) => row.day)).toEqual([TODAY]);
    expect(result.modelDaily.map((row) => row.day)).toEqual(['2026-04-01', TODAY]);
  });

  it('aggregates actual money and subscription value without double counting', async () => {
    const estimateAmount = 2;
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [
        { day: '2026-06-10', monies: [nativeUsd(3)] },
        { day: TODAY, monies: [nativeUsd(5)] },
      ],
      getModelUsageSince: async () => [
        modelRow(
          '2026-06-10',
          'claude-code',
          'claude-opus-4-8',
          nativeUsd(2),
          { inputTokens: 10, outputTokens: 20 },
        ),
        modelRow(
          TODAY,
          'claude-code',
          'claude-opus-4-8',
          nativeUsd(4),
          { inputTokens: 10, outputTokens: 20 },
        ),
        modelRow(
          TODAY,
          'codex',
          codexSubscriptionUsageModelKey('gpt-5.5'),
          nativeUsd(0),
          { inputTokens: 1_000_000 },
        ),
        modelRow(
          TODAY,
          'codex',
          codexApiUsageModelKey('gpt-5.5'),
          nativeUsd(1),
          { outputTokens: 100 },
        ),
      ],
      getReferenceModelPricing: () => ({
        openai: {
          'gpt-5.5': subscriptionQuote('openai', 'gpt-5.5', 2, 8),
        },
      }),
    }));

    expect(result.estimatesPending).toBe(false);
    expect(result.totals.today).toEqual(nativeUsd(5));
    expect(result.totals.last30Days).toEqual(nativeUsd(8));
    expect(result.totals.last30DaysEstimatedValue).toMatchObject({
      amount: estimateAmount,
      kind: 'value-estimate',
      approximate: true,
    });
    expect(result.totals.last30DaysWithEstimatedValue.amount).toBeCloseTo(
      8 + estimateAmount,
    );
    expect(result.totals.last30DaysWithEstimatedValue.approximate).toBe(true);
    expect(result.totals.todayTokens).toBe(1_000_130);
    expect(result.totals.last30DaysTokens).toBe(1_000_160);

    const subscription = result.models.find(
      (row) => row.agentKind === 'codex' && row.estimatedMoney,
    );
    expect(subscription?.estimatedMoney?.amount).toBeCloseTo(estimateAmount);
    const api = result.modelDaily.find(
      (row) => row.apiMoney.amount === 1,
    );
    expect(api?.subscriptionEstimateMoney.amount).toBe(0);
  });

  it('resolves subscription reference prices for each usage day', async () => {
    const result = await readUsageHistoryWith(
      makeDeps({
        todayKey: () => '2026-09-02',
        getModelUsageSince: async () => [
          modelRow(
            '2026-08-31',
            'claude-code',
            claudeSubscriptionUsageModelKey('claude-sonnet-5'),
            actual(0),
            { inputTokens: 1_000_000 },
          ),
          modelRow(
            '2026-09-01',
            'claude-code',
            claudeSubscriptionUsageModelKey('claude-sonnet-5'),
            actual(0),
            { inputTokens: 1_000_000 },
          ),
        ],
      }),
    );

    expect(result.modelDaily.map((row) => row.subscriptionEstimateMoney.amount)).toEqual([
      2,
      3,
    ]);
    expect(result.models[0].estimatedMoney?.amount).toBeCloseTo(5);
    expect(result.totals.last30DaysEstimatedValue.amount).toBeCloseTo(5);
  });

  it('uses the request-priced subscription value stored at write time', async () => {
    const stored: RegionalMoney = {
      amount: 1.25,
      currency: DEFAULT_USAGE_CURRENCY,
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const result = await readUsageHistoryWith(
      makeDeps({
        getModelUsageSince: async () => [
          modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-5.5'), stored, {
            inputTokens: 1_000_000,
          }),
        ],
        getReferenceModelPricing: () => ({
          openai: {
            'gpt-5.5': subscriptionQuote('openai', 'gpt-5.5', 9, 20),
          },
        }),
      }),
    );
    expect(result.models[0].estimatedMoney?.amount).toBeCloseTo(stored.amount);
    expect(result.modelDaily[0].subscriptionEstimateMoney.amount).toBeCloseTo(stored.amount);
  });

  it('does not reprice an explicitly unpriceable future subscription row', async () => {
    const unavailable: RegionalMoney = {
      amount: 0,
      currency: DEFAULT_USAGE_CURRENCY,
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const result = await readUsageHistoryWith(
      makeDeps({
        getModelUsageSince: async () => [
          modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-5.5'), unavailable, {
            inputTokens: 1_000_000,
          }),
        ],
        getReferenceModelPricing: () => ({
          openai: { 'gpt-5.5': subscriptionQuote('openai', 'gpt-5.5', 9, 20) },
        }),
        isModelPricingRefreshInFlight: () => true,
      }),
    );
    expect(result.estimatesPending).toBe(false);
    expect(result.models[0].estimatedMoney).toBeNull();
    expect(result.modelDaily[0].subscriptionEstimateMoney.amount).toBe(0);
  });

  it('does not reprice a value estimate after projecting it into another ledger currency', async () => {
    const historicalCurrency = DEFAULT_USAGE_CURRENCY === 'CNY' ? 'USD' : 'CNY';
    const stored: RegionalMoney = {
      amount: 4,
      currency: historicalCurrency,
      approximate: true,
      kind: 'value-estimate',
      estimateReasons: ['subscription-value', 'reference-price'],
    };
    const result = await readUsageHistoryWith(
      makeDeps({
        getModelUsageSince: async () => [
          modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-5.5'), stored, {
            inputTokens: 1_000_000,
          }),
        ],
        getReferenceModelPricing: () => ({
          openai: { 'gpt-5.5': subscriptionQuote('openai', 'gpt-5.5', 99, 199) },
        }),
      }),
    );

    expect(result.estimatesPending).toBe(false);
    expect(result.models[0].estimatedMoney).toMatchObject(stored);
    expect(result.modelDaily[0].subscriptionEstimateMoney).toMatchObject(stored);
  });

  it('selects native USD subscription estimates alongside converted CNY history', async () => {
    const historicalCurrency = 'CNY';
    const estimateAmount = 2;
    const historicalCost: RegionalMoney = {
      amount: 5 / usdToCnyRate(),
      currency: 'USD',
      approximate: true,
      kind: 'actual-cost',
      estimateReasons: ['fixed-fx'],
    };
    const historicalModelCost: RegionalMoney = {
      amount: 10 / usdToCnyRate(),
      currency: 'USD',
      approximate: true,
      kind: 'actual-cost',
      estimateReasons: ['fixed-fx'],
    };
    const result = await readUsageHistoryWith(
      makeDeps({
        getAllSpendDays: async () => [
          {
            day: TODAY,
            monies: [{
              amount: 5,
              currency: historicalCurrency,
              approximate: false,
              kind: 'actual-cost',
            }],
          },
        ],
        getModelUsageSince: async () => [
          modelRow(TODAY, 'codex', codexSubscriptionUsageModelKey('gpt-5.5'), actual(0), {
            inputTokens: 1_000_000,
          }),
          modelRow(
            TODAY,
            'claude-code',
            'legacy-mixed-currency',
            {
              amount: 10,
              currency: historicalCurrency,
              approximate: false,
              kind: 'actual-cost',
            },
            { outputTokens: 20 },
          ),
        ],
        getReferenceModelPricing: () => ({
          openai: {
            'gpt-5.5': subscriptionQuote('openai', 'gpt-5.5', 2, 8),
          },
        }),
      }),
      { currency: 'USD' },
    );

    expect(result.totals.today).toMatchObject({ currency: 'USD', approximate: true, estimateReasons: ['fixed-fx'] });
    expect(result.totals.today.amount).toBeCloseTo(historicalCost.amount);
    expect(result.totals.last30Days.amount).toBeCloseTo(historicalCost.amount);
    expect(result.totals.last30DaysEstimatedValue).toMatchObject({
      amount: estimateAmount,
      currency: 'USD',
    });
    expect(result.totals.last30DaysEstimatedValue.estimateReasons).not.toContain('fixed-fx');
    expect(result.totals.last30DaysWithEstimatedValue.amount).toBeCloseTo(estimateAmount + historicalCost.amount);
    expect(result.days[0]).toMatchObject({
      money: { currency: 'USD', approximate: true, estimateReasons: ['fixed-fx'] },
      tokens: 1_000_020,
    });
    expect(result.days[0].money.amount).toBeCloseTo(historicalCost.amount);
    const legacyModel = result.models.find((row) => row.model === 'legacy-mixed-currency');
    expect(legacyModel).toMatchObject({
      estimatedMoney: null,
      outputTokens: 20,
    });
    expect(legacyModel?.money.amount).toBeCloseTo(historicalModelCost.amount);
    const legacyDaily = result.modelDaily.find((row) => row.model === 'legacy-mixed-currency');
    expect(legacyDaily).toMatchObject({
      money: { currency: 'USD', approximate: true, estimateReasons: ['fixed-fx'] },
      tokens: 20,
    });
    expect(legacyDaily?.money.amount).toBeCloseTo(historicalModelCost.amount);
    expect(legacyDaily?.apiMoney.amount).toBeCloseTo(historicalModelCost.amount);
  });

  it('keeps a USD-settled account history intact regardless of build region', async () => {
    setActiveLedgerCurrency('USD');
    const usdRow = (amount: number): RegionalMoney => ({
      amount,
      currency: 'USD',
      approximate: false,
      kind: 'actual-cost',
    });
    const result = await readUsageHistoryWith(
      makeDeps({
        getAllSpendDays: async () => [
          { day: '2026-06-10', monies: [usdRow(3)] },
          { day: TODAY, monies: [usdRow(5)] },
        ],
        getModelUsageSince: async () => [],
        getGatewayModelPricing: async () => ({
          xd: {
            'gpt-5.5': {
              providerId: 'xd',
              modelId: 'gpt-5.5',
              currency: 'USD',
              source: 'gateway',
              approximate: false,
              inputPerMtok: 3,
              outputPerMtok: 15,
            },
          },
        }),
      }),
    );

    expect(result.totals.today).toMatchObject({ amount: 5, currency: 'USD' });
    expect(result.totals.last30Days).toMatchObject({ amount: 8, currency: 'USD' });
  });

  it('uses provider-scoped Anthropic reference pricing for Claude subscription rows', async () => {
    const expected = 5;
    const result = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [
        modelRow(
          TODAY,
          'claude-code',
          claudeSubscriptionUsageModelKey('claude-opus-4-8'),
          actual(0),
          { inputTokens: 1_000_000 },
        ),
      ],
      getReferenceModelPricing: () => ({
        anthropic: {
          'claude-opus-4-8': subscriptionQuote(
            'anthropic',
            'claude-opus-4-8',
            5,
            25,
          ),
        },
      }),
    }));

    expect(result.models[0]).toMatchObject({
      agentKind: 'claude-code',
      model: 'claude-opus-4-8',
    });
    expect(result.models[0].estimatedMoney?.amount).toBe(expected);
  });

  it('keeps Pi cache usage token-only when the quote omits a cache-read price', async () => {
    const result = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [
        modelRow(
          TODAY,
          'pi',
          piSubscriptionUsageModelKey('gpt-5.5'),
          actual(0),
          { inputTokens: 100_000, outputTokens: 2_000, cacheReadTokens: 900_000 },
        ),
      ],
    }));

    expect(result.models[0]).toMatchObject({
      agentKind: 'pi',
      model: 'gpt-5.5',
      inputTokens: 100_000,
      cacheReadTokens: 900_000,
    });
    expect(result.models[0].estimatedMoney).toBeNull();
    expect(result.totals.todayTokens).toBe(1_002_000);
  });

  it('estimates Pi SuperGrok subscription value for exclusive grok ids', async () => {
    const result = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [
        modelRow(
          TODAY,
          'pi',
          piSubscriptionUsageModelKey('grok-4.6'),
          actual(0),
          { inputTokens: 179_300, outputTokens: 9_300, cacheReadTokens: 1_600_000 },
        ),
      ],
    }));

    expect(result.models[0]).toMatchObject({
      agentKind: 'pi',
      model: 'grok-4.6',
      inputTokens: 179_300,
      cacheReadTokens: 1_600_000,
    });
    expect(result.models[0].estimatedMoney?.amount).toBeCloseTo(1.2144, 6);
  });

  it('marks estimates pending only when a subscription price is missing during refresh', async () => {
    const row = modelRow(
      TODAY,
      'codex',
      codexSubscriptionUsageModelKey('unknown-model'),
      actual(0),
      { inputTokens: 1_000 },
    );
    const pending = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [row],
      isModelPricingRefreshInFlight: () => true,
    }));
    const settled = await readUsageHistoryWith(makeDeps({
      getModelUsageSince: async () => [row],
      isModelPricingRefreshInFlight: () => false,
    }));
    expect(pending.estimatesPending).toBe(true);
    expect(settled.estimatesPending).toBe(false);
    expect(settled.models[0].estimatedMoney).toBeNull();
  });

  it('propagates approximate legacy history into anomaly and totals', async () => {
    const trailing = Array.from({ length: 7 }, (_, index) => ({
      day: shiftDayKey(TODAY, -(index + 1)),
      monies: [actual(1, true)],
    }));
    const result = await readUsageHistoryWith(makeDeps({
      getAllSpendDays: async () => [
        ...trailing,
        { day: TODAY, monies: [actual(7, true)] },
      ],
    }));
    expect(result.anomaly).toMatchObject({
      isAnomalous: true,
      trailing7DayAvg: {
        amount: 1,
        approximate: true,
      },
    });
    expect(result.totals.last30Days.approximate).toBe(true);
  });
});

describe('production cache and empty payload', () => {
  it.each([5, 6, 7, 8, 9, 10, 11, 12, 13])('recomputes old caches and reuses v13 cache (version %i)', async (version) => {
    setActiveLedgerCurrency('CNY');
    const usd: RegionalMoney = { amount: 10, currency: 'USD', approximate: false, kind: 'actual-cost' };
    const cached = emptyUsageHistoryPayload();
    cached.generatedAt = Date.now();
    cached.todayKey = TODAY;
    cached.totals.today = { amount: version === 5 ? 0 : 67, currency: 'CNY', approximate: false, kind: 'actual-cost' };
    const file = path.join(mocks.electronAppGetPath(), 'cache', 'usage-history.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version, optsKey: 'user=user-a|days=30', payload: cached }));
    vi.mocked(getAllSpendDays).mockResolvedValue([{ day: TODAY, monies: [usd] }]);
    const result = await readUsageHistory({ days: 30 });
    expect(result.totals.today.amount).toBe(version === 13 ? 67 : 10);
    expect(result.stale).toBe(version === 13);
    await readUsageHistory({ days: 30, forceRefresh: true });
  });

  it('overlays current local task metadata on a cached aggregate', async () => {
    const meta = (sessionId: string, title: string, source: string | null = null) => ({
      sessionId,
      title,
      model: 'gpt-5.5',
      providerId: null,
      source,
      contextTokens: 0,
      contextWindow: 0,
      lastActiveAt: 1,
    });
    vi.mocked(getSessionUsageSince).mockResolvedValue({
      rows: [
        { day: TODAY, sessionId: 's1', tokens: 5 },
        { day: TODAY, sessionId: 's2', tokens: 7 },
      ],
      tasks: [meta('s1', 'Old title'), meta('s2', 'Doomed')],
    });
    vi.mocked(getUsageTaskMeta).mockResolvedValue([meta('s1', 'Old title'), meta('s2', 'Doomed')]);
    const first = await readUsageHistory({ days: 30, includeTasks: true });
    expect(first.tasks?.map((task) => task.title)).toEqual(['Old title', 'Doomed']);
    vi.mocked(getUsageTaskMeta).mockResolvedValue([meta('s1', 'New title', 'cindy-make')]);
    const second = await readUsageHistory({ days: 30, includeTasks: true });
    expect(second.tasks?.map((task) => [task.sessionId, task.title])).toEqual([['s1', 'New title']]);
    expect(second.tasks?.[0].source).toBe('cindy-make');
    expect(second.taskDaily).toEqual(first.taskDaily);
    expect(getSessionUsageSince).toHaveBeenCalledTimes(1);
  });

  it('skips task data unless the caller asks for it (home dashboard reads)', async () => {
    const payload = await readUsageHistory({ days: 30 });
    expect(payload.tasks).toBeUndefined();
    expect(payload.taskDaily).toBeUndefined();
    expect(getSessionUsageSince).not.toHaveBeenCalled();
    expect(getUsageTaskMeta).not.toHaveBeenCalled();
  });

  it('marks an unreadable first read stale so callers retry instead of caching zero usage', async () => {
    vi.mocked(getAllSpendDays).mockRejectedValueOnce(new Error('DbClient not ready'));
    const first = await readUsageHistory({ days: 30 });
    expect(first.stale).toBe(true);
    expect(first.totals.today).toEqual(zeroUsageMoney());
    vi.mocked(getAllSpendDays).mockResolvedValue([{ day: TODAY, monies: [actual(2)] }]);
    const second = await readUsageHistory({ days: 30 });
    expect(second.stale).toBe(false);
    expect(second.totals.today).toEqual(actual(2));
  });

  it('writes a structured fresh payload and serves it from memory', async () => {
    vi.mocked(getAllSpendDays).mockResolvedValue([
      { day: TODAY, monies: [actual(2)] },
    ]);
    const first = await readUsageHistory({ days: 30 });
    const second = await readUsageHistory({ days: 30 });
    expect(first.stale).toBe(false);
    expect(second.stale).toBe(false);
    expect(second.totals.today).toEqual(actual(2));

    await vi.waitFor(async () => {
      const raw = JSON.parse(
        await readFile(
          path.join(mocks.electronAppGetPath(), 'cache', 'usage-history.json'),
          'utf8',
        ),
      );
      expect(raw).toMatchObject({
        version: 13,
        optsKey: 'user=user-a|days=30',
        payload: {
          totals: {
            today: actual(2),
          },
        },
      });
    });
  });

  it('returns structured USD zero money on fallback', () => {
    const empty = emptyUsageHistoryPayload();
    expect(empty.totals.today).toEqual(zeroUsageMoney());
    expect(empty.totals.last30DaysEstimatedValue).toEqual(
      zeroUsageMoney('value-estimate'),
    );
  });
});

describe('multi-device scope', () => {
  const peerRows = {
    sessionRows: [],
    tasks: [],
    spendDays: [
      { day: '2026-06-10', monies: [actual(3)] },
      { day: TODAY, monies: [actual(3)] },
    ],
    modelRows: [
      modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), { inputTokens: 100 }),
      modelRow('2026-06-10', 'claude-code', 'claude-sonnet-5', actual(3), { outputTokens: 50 }),
    ],
  };

  it('shows mixed all-device scope in USD while keeping single-device scopes native', async () => {
    setActiveLedgerCurrency('CNY');
    const cny: RegionalMoney = Object.freeze({ amount: 3, currency: 'CNY', approximate: false, kind: 'actual-cost' });
    const usd: RegionalMoney = Object.freeze({ ...cny, amount: 10, currency: 'USD' });
    const peer = {
      spendDays: [{ day: TODAY, monies: [usd] }],
      modelRows: [modelRow(TODAY, 'pi', 'same-model', usd, { inputTokens: 1_000_000_000 })],
      sessionRows: [], tasks: [],
    };
    const base = makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [cny] }],
      getModelUsageSince: async () => [modelRow(TODAY, 'pi', 'same-model', cny, { inputTokens: 20 })],
    });
    const snapshot = { peerRows: new Map([['mate-b13', peer]]) };
    for (const [device, amount, tokens, mixed] of [
      ['all', 10 + 3 / usdToCnyRate(), 1_000_000_020, true],
      ['mate-b13', 10, 1_000_000_000, false],
      ['local', 3, 20, false],
    ] as const) {
      const result = await readUsageHistoryWith(usageHistoryDepsForScope(base, device, snapshot));
      expect(result.days[0]).toMatchObject({
        money: { amount, currency: device === 'local' ? 'CNY' : 'USD', approximate: mixed },
        tokens,
      });
      if (mixed) expect(result.days[0].money.estimateReasons).toEqual(['fixed-fx']);
      else expect(result.days[0].money.estimateReasons).toBeUndefined();
      expect(result.modelDaily).toHaveLength(1);
      expect(result.modelDaily[0].money.amount).toBeCloseTo(amount);
      const view = usageView(result);
      const desktopDay = view.usage.scopes.all.daily[0];
      expect(desktopDay.money.reduce((a, b) => a + b, 0)).toBeCloseTo(amount);
      expect(desktopDay.tokens.reduce((a, b) => a + b, 0)).toBe(tokens);
      expect(desktopDay).not.toHaveProperty('approximate');
      expect(buildUsageWidgetSnapshot(view, Date.now(), () => null)?.usage.daily[0]).toEqual(desktopDay);
    }
    expect(peer.spendDays[0].monies[0]).toBe(usd);
    expect(peer.modelRows[0].money).toBe(usd);
  });

  it('merges identical model keys from different devices into one row', () => {
    const combined = combineUsageDeviceRows([
      {
        sessionRows: [],
        tasks: [],
        spendDays: [{ day: TODAY, monies: [actual(1)] }],
        modelRows: [modelRow(TODAY, 'codex', 'gpt-5.5', actual(1), { inputTokens: 10 })],
      },
      {
        sessionRows: [],
        tasks: [],
        spendDays: [{ day: TODAY, monies: [actual(2)] }],
        modelRows: [modelRow(TODAY, 'codex', 'gpt-5.5', actual(2), { inputTokens: 5, outputTokens: 7 })],
      },
    ]);
    expect(combined.spendDays).toEqual([{ day: TODAY, monies: [actual(1), actual(2)] }]);
    expect(combined.modelRows).toHaveLength(1);
    expect(combined.modelRows[0]).toMatchObject({
      money: actual(3),
      inputTokens: 15,
      outputTokens: 7,
    });
  });

  it('unions providers only for active years and the chosen computers, keeping legacy peers partial', async () => {
    const year = TODAY.slice(0, 4);
    const shared = 'a'.repeat(24);
    const base = makeDeps({
      getProviderYears: () => ({ [year]: [shared, 'b'.repeat(24)] }),
      getModelUsageSince: async () => [modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), { inputTokens: 10 })],
    });
    const remote = { ...peerRows, providerYears: { [year]: [shared, 'c'.repeat(24)], 2019: [shared] } };
    const snapshot = { peerRows: new Map([['one', remote], ['legacy', peerRows]]) };
    const read = (id: string) => readUsageHistoryWith(usageHistoryDepsForScope(base, id, snapshot), { modelDays: 'all' });
    expect((await read('all')).providersByYear).toEqual({ [year]: { count: 3, partial: true } });
    expect((await read('one')).providersByYear).toEqual({ [year]: { count: 2, partial: false } });
    expect((await read('local')).providersByYear).toEqual({ [year]: { count: 2, partial: false } });
    expect((await readUsageHistoryWith(base)).providersByYear).toBeUndefined();
  });

  it('aggregates local plus peer rows for all devices, and only the peer for a device scope', async () => {
    const base = makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [actual(2)] }],
      getModelUsageSince: async () => [
        modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), { inputTokens: 40 }),
      ],
    });
    const snapshot = { peerRows: new Map([['device-b', peerRows]]) };

    const all = await readUsageHistoryWith(usageHistoryDepsForScope(base, 'all', snapshot), {
      days: 'all',
      modelDays: 'all',
    });
    expect(all.totals.today).toEqual(actual(5));
    expect(all.totals.todayTokens).toBe(140);
    expect(all.activeComputersByYear?.[TODAY.slice(0, 4)]).toBe(2);
    expect(all.modelDaily.filter((row) => row.day === TODAY)).toHaveLength(1);
    expect(all.streak.current).toBe(2);

    const peerOnly = await readUsageHistoryWith(usageHistoryDepsForScope(base, 'device-b', snapshot), {
      days: 'all',
      modelDays: 'all',
    });
    expect(peerOnly.totals.today).toEqual(actual(3));
    expect(peerOnly.totals.todayTokens).toBe(100);

    const unknown = await readUsageHistoryWith(usageHistoryDepsForScope(base, 'device-x', snapshot));
    expect(unknown.days).toEqual([]);

    expect(usageHistoryDepsForScope(base, 'local', snapshot)).toBe(base);
  });

  it('counts a peer that is already on tomorrow into the controller today', async () => {
    const tomorrow = shiftDayKey(TODAY, 1);
    const ahead = {
      sessionRows: [],
      tasks: [],
      spendDays: [{ day: tomorrow, monies: [actual(4)] }],
      modelRows: [modelRow(tomorrow, 'codex', 'gpt-5.5', actual(0), { inputTokens: 70 })],
    };
    expect(clampPeerRowsToToday(ahead, TODAY).modelRows[0].day).toBe(TODAY);

    const base = makeDeps({
      getAllSpendDays: async () => [{ day: TODAY, monies: [actual(2)] }],
      getModelUsageSince: async () => [
        modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), { inputTokens: 30 }),
      ],
    });
    const snapshot = { peerRows: new Map([['device-b', ahead]]) };
    const all = await readUsageHistoryWith(usageHistoryDepsForScope(base, 'all', snapshot), {
      days: 'all',
      modelDays: 'all',
    });
    expect(all.totals.today).toEqual(actual(6));
    expect(all.totals.todayTokens).toBe(100);
    expect(all.days.map((d) => d.day)).toEqual([TODAY]);

    const peerOnly = await readUsageHistoryWith(
      usageHistoryDepsForScope(base, 'device-b', snapshot),
      { days: 'all', modelDays: 'all' },
    );
    expect(peerOnly.totals.todayTokens).toBe(70);
  });

  it('round-trips a peer through the device-rows wire format into the all-devices payload', async () => {
    vi.mocked(getAllSpendDays).mockResolvedValue([{ day: TODAY, monies: [actual(2)] }]);
    const response = await readUsageDeviceRows(
      {
        getAllSpendDays: async () => peerRows.spendDays,
        getModelUsageSince: async () => peerRows.modelRows,
        getSessionUsageSince: async () => ({ rows: [], tasks: [] }),
        remoteVisibleTaskIds: async (ids) => new Set(ids),
todayKey: () => TODAY,
      },
      { sinceDay: null },
    );
    let resolveInvoke!: () => void;
    const invokeGate = new Promise<void>((resolve) => {
      resolveInvoke = resolve;
    });
    const deps: PeerUsageSyncDeps = {
      userId: () => 'user-a',
      selfDeviceId: () => 'device-a',
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'device-a', name: 'Studio', platform: 'darwin', appVersion: null, lastSeenAt: null,
            online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true,
          },
          {
            deviceId: 'device-b', name: 'Laptop', platform: 'darwin', appVersion: '0.1.94', lastSeenAt: null,
            online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
          },
        ],
      }),
      invoke: async () => {
        await invokeGate;
        return { ok: true, result: response };
      },
      readCache: async () => null,
      writeCache: async () => true,
      now: () => Date.now(),
    };
    configurePeerUsageSync(deps);

    const first = await readUsageHistory({ days: 'all', modelDays: 'all', device: 'all' });
    expect(first.stale).toBe(true);
    expect(first.devicesSyncing).toBe(true);
    expect(first.totals.today).toEqual(actual(2));

    resolveInvoke();
    await vi.waitFor(async () => {
      const next = await readUsageHistory({ days: 'all', modelDays: 'all', device: 'all' });
      expect(next.stale).toBe(false);
      expect(next.totals.today).toEqual(actual(5));
      expect(next.devices?.map((device) => [device.name, device.isSelf, device.status])).toEqual([
        ['Studio', true, 'ok'],
        ['Laptop', false, 'ok'],
      ]);
    });

    const local = await readUsageHistory({ days: 'all', modelDays: 'all' });
    expect(local.totals.today).toEqual(actual(2));
    expect(local.devices).toBeUndefined();
  });

  it('does not mark an aggregate fresh when the peer sync finished while it was being computed', async () => {
    const response = await readUsageDeviceRows(
      {
        getAllSpendDays: async () => peerRows.spendDays,
        getModelUsageSince: async () => peerRows.modelRows,
        getSessionUsageSince: async () => ({ rows: [], tasks: [] }),
        remoteVisibleTaskIds: async (ids) => new Set(ids),
todayKey: () => TODAY,
      },
      { sinceDay: null },
    );
    let releaseInvoke!: () => void;
    const invokeGate = new Promise<void>((resolve) => {
      releaseInvoke = resolve;
    });
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    let localReads = 0;
    vi.mocked(getAllSpendDays).mockImplementation(async () => {
      localReads += 1;
      if (localReads === 1) await localGate;
      return [{ day: TODAY, monies: [actual(2)] }];
    });
    configurePeerUsageSync({
      userId: () => 'user-a',
      selfDeviceId: () => 'device-a',
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'device-b', name: 'Laptop', platform: 'darwin', appVersion: '0.1.94', lastSeenAt: null,
            online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
          },
        ],
      }),
      invoke: async () => {
        await invokeGate;
        return { ok: true, result: response };
      },
      readCache: async () => null,
      writeCache: async () => true,
      now: () => Date.now(),
    });

    const opts = { days: 'all' as const, modelDays: 'all' as const, device: 'all' };
    const first = readUsageHistory(opts);
    await vi.waitFor(() => expect(localReads).toBe(1));
    releaseInvoke();
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseLocal();
    const settled = await first;
    expect(settled.stale).toBe(true);
    expect(settled.totals.today).toEqual(actual(2));

    await vi.waitFor(async () => {
      const next = await readUsageHistory(opts);
      expect(next.stale).toBe(false);
      expect(next.totals.today).toEqual(actual(5));
    });
  });

  it('does not re-aggregate the full history on periodic re-reads when nothing changed', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.mocked(getAllSpendDays).mockResolvedValue([{ day: TODAY, monies: [actual(2)] }]);
    configurePeerUsageSync({
      userId: () => 'user-a',
      selfDeviceId: () => 'device-a',
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'device-a', name: 'Studio', platform: 'darwin', appVersion: null, lastSeenAt: null,
            online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true,
          },
        ],
      }),
      invoke: async () => ({ ok: false, error: { code: 'TIMEOUT', message: 'unused' } }),
      readCache: async () => null,
      writeCache: async () => true,
      now: () => now,
    });
    const opts = { days: 'all' as const, modelDays: 'all' as const, device: 'all' };
    await vi.waitFor(async () => expect((await readUsageHistory(opts)).stale).toBe(false));
    const readsAfterSettle = vi.mocked(getAllSpendDays).mock.calls.length;

    for (let i = 0; i < 3; i += 1) {
      now += 61_000;
      await readUsageHistory(opts);
      await vi.waitFor(async () => expect((await readUsageHistory(opts)).stale).toBe(false));
    }
    expect(vi.mocked(getAllSpendDays).mock.calls.length).toBe(readsAfterSettle);

    now += 1_000;
    await readUsageHistory({ ...opts, forceRefresh: true });
    expect(vi.mocked(getAllSpendDays).mock.calls.length).toBeGreaterThan(readsAfterSettle);
  });

  it('refreshes peer sync time without re-aggregating until peer rows actually change', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.mocked(getAllSpendDays).mockResolvedValue([{ day: TODAY, monies: [actual(2)] }]);
    let peerTokens = 10;
    configurePeerUsageSync({
      userId: () => 'user-a',
      selfDeviceId: () => 'device-a',
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'device-b', name: 'Laptop', platform: 'darwin', appVersion: '0.1.94', lastSeenAt: null,
            online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
          },
        ],
      }),
      invoke: async () => ({
        ok: true,
        result: await readUsageDeviceRows(
          {
            getAllSpendDays: async () => [],
            getModelUsageSince: async () => [
              modelRow(TODAY, 'codex', 'gpt-5.5', actual(0), { inputTokens: peerTokens }),
            ],
            getSessionUsageSince: async () => ({ rows: [], tasks: [] }),
            remoteVisibleTaskIds: async (ids) => new Set(ids),
todayKey: () => TODAY,
          },
          { sinceDay: null },
        ),
      }),
      readCache: async () => null,
      writeCache: async () => true,
      now: () => now,
    });
    const opts = { days: 'all' as const, modelDays: 'all' as const, device: 'all' };
    const settled = async () => {
      let last!: Awaited<ReturnType<typeof readUsageHistory>>;
      await vi.waitFor(async () => {
        last = await readUsageHistory(opts);
        expect(last.stale).toBe(false);
      });
      return last;
    };
    const first = await settled();
    expect(first.totals.todayTokens).toBe(10);
    const aggregations = vi.mocked(getAllSpendDays).mock.calls.length;
    const firstSyncedAt = first.devices?.find((d) => d.deviceId === 'device-b')?.syncedAt;

    now += 61_000;
    await readUsageHistory(opts);
    const second = await settled();
    expect(vi.mocked(getAllSpendDays).mock.calls.length).toBe(aggregations);
    expect(second.devices?.find((d) => d.deviceId === 'device-b')?.syncedAt).toBeGreaterThan(
      firstSyncedAt ?? 0,
    );

    peerTokens = 25;
    now += 61_000;
    await readUsageHistory(opts);
    const third = await settled();
    expect(third.totals.todayTokens).toBe(25);
    expect(vi.mocked(getAllSpendDays).mock.calls.length).toBeGreaterThan(aggregations);
  });
});

it('keeps auxiliary sources across devices while counting their shared model once in totals', async () => {
  const row = (source: string, tokens: number) => ({
    ...modelRow(TODAY, 'codex', 'helper', actual(0), { inputTokens: tokens }),
    agentKind: 'auxiliary', source, providerId: 'gateway-a', requestCount: 1,
  });
  const local = { spendDays: [], sessionRows: [], tasks: [], modelRows: [row('title', 10), row('voice-refinement', 20)] };
  const peer = { ...local, modelRows: [row('title', 5)] };
  const combined = combineUsageDeviceRows([local, peer]);
  expect(combined.modelRows).toHaveLength(2);
  expect(combined.modelRows.find(row => row.source === 'title')).toMatchObject({ inputTokens: 15, requestCount: 2,
    providerId: 'gateway-a', agentKind: 'auxiliary' });
  const history = await readUsageHistoryWith(makeDeps({ getModelUsageSince: async () => combined.modelRows }));
  expect(history.totals.todayTokens).toBe(35);
  expect(history.models).toEqual([expect.objectContaining({ agentKind: 'auxiliary', inputTokens: 35,
    estimatedMoney: null, money: expect.objectContaining({ amount: 0 }) })]);
  expect(history.modelDaily.map(row => row.source).sort()).toEqual(['title', 'voice-refinement']);
});
