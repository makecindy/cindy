import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../../usage/modelPricing', () => ({
  getGatewayModelPricing: vi.fn(),
  isModelPricingRefreshInFlight: vi.fn(),
}));
vi.mock('../../usage/referenceModelPricing', () => ({
  getReferenceModelPricing: vi.fn(() => ({})),
  readModelPriceOverridesSnapshot: vi.fn(() => ({})),
}));

import { createDbClientForHandle } from '../client/createDbClientForHandle';
import * as schema from '../schema';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import {
  collapseDayMonies,
  getAllSpendDays,
  getTodaySpend,
  incrementDailySpend,
  localDayKey,
} from '../dailySpend';
import { getModelUsageSince, incrementDailyModelUsage } from '../dailyModelUsage';
import { __resetUsageHistoryCacheForTesting, readUsageHistory, readUsageHistoryWith } from '../../usage/usageHistory';
import { __resetUsdCnyRateForTesting, applyUsdCnyRate } from '../../../shared/usdCnyRate';
import {
  __resetActiveLedgerCurrencyForTesting,
  setActiveLedgerCurrency,
} from '../../usage/ledgerCurrency';

const DDL = `
  CREATE TABLE daily_spend (
    day TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    cost_amount REAL NOT NULL DEFAULT 0,
    cost_currency TEXT NOT NULL DEFAULT 'USD',
    cost_is_approximate INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day, cost_currency)
  );
  CREATE TABLE daily_model_usage (
    day TEXT NOT NULL,
    agent_kind TEXT NOT NULL,
    model TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    cost_amount REAL NOT NULL DEFAULT 0,
    cost_currency TEXT NOT NULL DEFAULT 'USD',
    acp_missing_price INTEGER, cost_is_approximate INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_create_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day, agent_kind, model, cost_currency)
  );
`;

function createHarness() {
  const sqlite = new Database(':memory:');
  sqlite.exec(DDL);
  const db = drizzle(sqlite, { schema });
  const dbClient = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(dbClient, 'test-user');
  return {
    sqlite,
    dbClient,
    close: () => {
      __resetActiveLedgerCurrencyForTesting();
      clearCurrentDbClient(dbClient);
      sqlite.close();
    },
  };
}

const usd = (amount: number) => ({
  amount,
  currency: 'USD' as const,
  approximate: false,
  kind: 'actual-cost' as const,
});

const cny = (amount: number) => ({
  amount,
  currency: 'CNY' as const,
  approximate: false,
  kind: 'actual-cost' as const,
});

describe('daily ledger multi-currency rows', () => {
  it('round-trips independent plugin buckets through the SQLite writer and reader', async () => {
    const harness = createHarness();
    try {
      harness.sqlite.exec(await readFile(new URL('../../../../drizzle/0151_opposite_nightcrawler.sql', import.meta.url), 'utf8'));
      const delta = { agentKind: 'acp' as const, model: 'gemini-4-neon', inputTokensDelta: 10,
        outputTokensDelta: 0, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0 };
      await incrementDailyModelUsage(delta);
      await incrementDailyModelUsage({ ...delta, providerId: 'acp-plugin:example:first', engineName: 'Antigravity' });
      await incrementDailyModelUsage({ ...delta, providerId: 'acp-plugin:example:second', engineName: 'Other engine' });
      await incrementDailyModelUsage({ ...delta, providerId: 'acp-plugin:example:first', engineName: 'Antigravity' });
      const rows = await getModelUsageSince('2026-01-01');
      expect(rows.map(row => [row.model, row.providerId, row.engineName, row.inputTokens])).toEqual(expect.arrayContaining([
        ['gemini-4-neon', undefined, undefined, 10],
        ['gemini-4-neon', 'acp-plugin:example:first', 'Antigravity', 20],
        ['gemini-4-neon', 'acp-plugin:example:second', 'Other engine', 10],
      ]));
      expect(rows).toHaveLength(3);
    } finally { harness.close(); }
  });

  it('persists actual gateway ACP costs without marking them as missing prices', async () => {
    const harness = createHarness();
    try {
      harness.sqlite.exec(await readFile(new URL('../../../../drizzle/0151_opposite_nightcrawler.sql', import.meta.url), 'utf8'));
      setActiveLedgerCurrency('USD');
      await incrementDailyModelUsage({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        money: usd(0.25),
        inputTokensDelta: 100,
        outputTokensDelta: 20,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });
      const rows = await getModelUsageSince('0000-01-01');
      expect(rows).toEqual([expect.objectContaining({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        acpMissingPrice: false,
        money: expect.objectContaining({ amount: 0.25, currency: 'USD', kind: 'actual-cost' }),
      })]);
      expect(harness.sqlite.prepare('SELECT acp_missing_price FROM daily_model_usage').pluck().get()).toBe(0);
    } finally { harness.close(); }
  });

  it('keeps XD actual-cost kind when currency inference made the charge approximate', async () => {
    const harness = createHarness();
    try {
      harness.sqlite.exec(await readFile(new URL('../../../../drizzle/0151_opposite_nightcrawler.sql', import.meta.url), 'utf8'));
      setActiveLedgerCurrency('USD');
      const providerId = 'acp-plugin:_ns__local__dsh-acp:dsh@xd';
      await incrementDailyModelUsage({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId,
        money: { amount: 0.25, currency: 'USD', approximate: true, kind: 'actual-cost', estimateReasons: ['inferred-currency'] },
        inputTokensDelta: 100,
        outputTokensDelta: 20,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });
      await incrementDailyModelUsage({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId,
        money: usd(0.75),
        inputTokensDelta: 100,
        outputTokensDelta: 20,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });
      const rows = await getModelUsageSince('0000-01-01');
      expect(rows).toEqual([expect.objectContaining({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId,
        acpMissingPrice: false,
        money: expect.objectContaining({ amount: 1, currency: 'USD', kind: 'actual-cost', approximate: true }),
      })]);
    } finally { harness.close(); }
  });

  it('keeps a fully discounted priced-zero ACP charge as actual cost', async () => {
    const harness = createHarness();
    try {
      harness.sqlite.exec(await readFile(new URL('../../../../drizzle/0151_opposite_nightcrawler.sql', import.meta.url), 'utf8'));
      setActiveLedgerCurrency('USD');
      await incrementDailyModelUsage({
        agentKind: 'acp',
        model: 'discounted-model',
        providerId: 'acp-plugin:_ns__local__dsh-acp:dsh@xd',
        money: { amount: 0, currency: 'USD', approximate: false, kind: 'actual-cost' },
        inputTokensDelta: 100,
        outputTokensDelta: 20,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });
      const rows = await getModelUsageSince('0000-01-01');
      expect(rows).toEqual([expect.objectContaining({
        agentKind: 'acp',
        model: 'discounted-model',
        acpMissingPrice: false,
        money: expect.objectContaining({ amount: 0, currency: 'USD', kind: 'actual-cost', approximate: false }),
      })]);
    } finally { harness.close(); }
  });

  it('never overwrites an existing day total when the ledger currency flips', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('CNY');
      await incrementDailySpend(cny(149.13));
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(15.44));

      const rows = harness.sqlite
        .prepare('SELECT cost_currency, cost_amount FROM daily_spend ORDER BY cost_currency')
        .all() as Array<{ cost_currency: string; cost_amount: number }>;
      expect(rows).toEqual([
        { cost_currency: 'CNY', cost_amount: 149.13 },
        { cost_currency: 'USD', cost_amount: 15.44 },
      ]);
    } finally {
      harness.close();
    }
  });

  it('keeps accumulating within each currency instead of restarting', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(1.5));
      setActiveLedgerCurrency('CNY');
      await incrementDailySpend(cny(10));
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(2.5));

      const rows = harness.sqlite
        .prepare('SELECT cost_currency, cost_amount FROM daily_spend ORDER BY cost_currency')
        .all() as Array<{ cost_currency: string; cost_amount: number }>;
      expect(rows).toEqual([
        { cost_currency: 'CNY', cost_amount: 10 },
        { cost_currency: 'USD', cost_amount: 4 },
      ]);
    } finally {
      harness.close();
    }
  });

  it.each(['CNY', 'USD'] as const)('aligns today reads and write receipts with history for a %s ledger without converting stored rows', async (currency) => {
    const harness = createHarness();
    const rate = 7.25;
    applyUsdCnyRate({ rate, publishedAt: '2026-12-05T00:00:00Z' });
    try {
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(4));
      setActiveLedgerCurrency('CNY');
      await incrementDailySpend(cny(10));
      setActiveLedgerCurrency(currency);

      const rawRows = () => harness.sqlite.prepare('SELECT * FROM daily_spend ORDER BY cost_currency').all();
      const beforeRead = rawRows();
      const readHistory = () => readUsageHistoryWith({
        getAllSpendDays,
        getModelUsageSince: async () => [],
        getGatewayModelPricing: async () => null,
        getReferenceModelPricing: () => ({}),
        getModelPriceOverridesSnapshot: () => ({}),
        isModelPricingRefreshInFlight: () => false,
        todayKey: () => localDayKey(),
      });
      const expected = 4 + 10 / rate;
      const today = await getTodaySpend();
      expect(today).toMatchObject({
        currency: 'USD',
        approximate: true,
        estimateReasons: ['fixed-fx'],
      });
      expect(today.amount).toBeCloseTo(expected);
      expect(today).toEqual((await readHistory()).totals.today);
      expect(rawRows()).toEqual(beforeRead);

      const receipt = await incrementDailySpend(currency === 'CNY' ? cny(2) : usd(2));
      expect(receipt).toEqual({ day: localDayKey(), money: (await readHistory()).totals.today });
      expect(receipt.money.amount).toBeCloseTo(expected + (currency === 'CNY' ? 2 / rate : 2));
      expect(rawRows()).toEqual([
        expect.objectContaining({ cost_currency: 'CNY', cost_amount: currency === 'CNY' ? 12 : 10, cost_usd: 0, cost_is_approximate: 0 }),
        expect.objectContaining({ cost_currency: 'USD', cost_amount: currency === 'USD' ? 6 : 4, cost_usd: 0, cost_is_approximate: 0 }),
      ]);
    } finally {
      harness.close();
      __resetUsdCnyRateForTesting();
    }
  });

  it('preserves native single-currency foreign spend in getTodaySpend to match single-currency history', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('CNY');
      await incrementDailySpend(usd(4));
      const today = await getTodaySpend();
      const history = await readUsageHistoryWith({
        getAllSpendDays,
        getModelUsageSince: async () => [],
        getGatewayModelPricing: async () => null,
        getReferenceModelPricing: () => ({}),
        getModelPriceOverridesSnapshot: () => ({}),
        isModelPricingRefreshInFlight: () => false,
        todayKey: () => localDayKey(),
      });
      expect(today).toEqual({ amount: 4, currency: 'USD', approximate: false, kind: 'actual-cost' });
      expect(today).toEqual(history.totals.today);
    } finally {
      harness.close();
    }
  });

  it('returns per-day rows unfolded so the caller collapses after the currency is known', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('CNY');
      await incrementDailySpend(cny(149.13));
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(15.44));

      const days = await getAllSpendDays();
      expect(days).toHaveLength(1);
      const monies = [...days[0].monies].sort((a, b) => a.currency.localeCompare(b.currency));
      expect(monies.map((m) => [m.currency, m.amount])).toEqual([
        ['CNY', 149.13],
        ['USD', 15.44],
      ]);

      expect(collapseDayMonies(days[0].monies, 'USD')).toMatchObject({
        amount: 15.44,
        currency: 'USD',
      });
      expect(collapseDayMonies(days[0].monies, 'CNY')).toMatchObject({
        amount: 149.13,
        currency: 'CNY',
      });
    } finally {
      harness.close();
    }
  });

  it('accepts the account settlement currency even when it differs from the build region', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('USD');
      await incrementDailySpend(usd(1.5));
      await incrementDailyModelUsage({
        agentKind: 'claude-code',
        model: 'claude-opus-4-8',
        money: usd(2),
        inputTokensDelta: 100,
        outputTokensDelta: 10,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });

      expect(
        harness.sqlite.prepare('SELECT cost_amount, cost_currency FROM daily_spend').get(),
      ).toEqual({ cost_amount: 1.5, cost_currency: 'USD' });
      expect(
        harness.sqlite
          .prepare('SELECT cost_amount, cost_currency FROM daily_model_usage WHERE day = ?')
          .get(localDayKey()),
      ).toMatchObject({ cost_amount: 2, cost_currency: 'USD' });
    } finally {
      harness.close();
    }
  });

  it('refreshes the history cache while preserving model keys and independent daily spend', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'usage-history-ledger-'));
    const harness = createHarness();
    const getPath = vi.spyOn(app, 'getPath').mockReturnValue(root);
    try {
      harness.sqlite.exec(await readFile(new URL('../../../../drizzle/0151_opposite_nightcrawler.sql', import.meta.url), 'utf8'));
      const timestamp = Date.now();
      await incrementDailySpend(usd(7), timestamp);
      await incrementDailyModelUsage({
        agentKind: 'claude-code', model: 'group/fixture', money: usd(2),
        inputTokensDelta: 10, outputTokensDelta: 3, cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0,
      }, timestamp);
      const ledger = () => ({
        models: harness.sqlite.prepare('SELECT * FROM daily_model_usage').all(),
        spend: harness.sqlite.prepare('SELECT * FROM daily_spend').all(),
      });
      const before = ledger();
      const history = await readUsageHistory({ currency: 'USD', device: 'local', forceRefresh: true });
      expect(history.totals.last30Days.amount).toBe(7);
      expect(history.modelDaily).toMatchObject([{ model: 'group/fixture', tokens: 13, apiMoney: { amount: 2 } }]);
      await vi.waitFor(async () => {
        const cache = JSON.parse(await readFile(path.join(root, 'cache', 'usage-history.json'), 'utf8'));
        expect(cache.payload.modelDaily).toEqual(history.modelDaily);
      });
      expect(ledger()).toEqual(before);
    } finally {
      getPath.mockRestore();
      __resetUsageHistoryCacheForTesting();
      harness.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('splits model usage rows per currency without dropping tokens', async () => {
    const harness = createHarness();
    try {
      setActiveLedgerCurrency('USD');
      await incrementDailyModelUsage({
        agentKind: 'claude-code',
        model: 'claude-opus-4-8',
        money: usd(2),
        inputTokensDelta: 100,
        outputTokensDelta: 10,
        cacheReadTokensDelta: 0,
        cacheCreateTokensDelta: 0,
      });
      setActiveLedgerCurrency('CNY');
      await incrementDailyModelUsage({
        agentKind: 'claude-code',
        model: 'claude-opus-4-8',
        money: cny(13.4),
        inputTokensDelta: 50,
        outputTokensDelta: 5,
        cacheReadTokensDelta: 7,
        cacheCreateTokensDelta: 0,
      });

      const rows = harness.sqlite
        .prepare(
          `SELECT cost_currency, cost_amount, input_tokens, output_tokens, cache_read_tokens
           FROM daily_model_usage WHERE day = ? ORDER BY cost_currency`,
        )
        .all(localDayKey()) as Array<Record<string, number | string>>;
      expect(rows).toEqual([
        {
          cost_currency: 'CNY',
          cost_amount: 13.4,
          input_tokens: 50,
          output_tokens: 5,
          cache_read_tokens: 7,
        },
        {
          cost_currency: 'USD',
          cost_amount: 2,
          input_tokens: 100,
          output_tokens: 10,
          cache_read_tokens: 0,
        },
      ]);
    } finally {
      harness.close();
    }
  });
});
