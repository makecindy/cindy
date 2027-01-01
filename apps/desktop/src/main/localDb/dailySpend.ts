import { gte, sql } from 'drizzle-orm';

import {
  addCompatibleRegionalMoney,
  addRegionalMoney,
  aggregateDisplayCurrency,
  convertMoneyForDisplay,
  legacyUsdMoney,
  normalizeRegionalMoney,
  zeroUsageMoney,
  type MoneyCurrency,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';
import { dailySpend } from './schema.js';
import { getDbClient } from './client/current.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';


export function localDayKey(ts: number = Date.now()): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

interface SpendRow {
  costUsd: number;
  costAmount: number;
  costCurrency: 'CNY' | 'USD' | null;
  costIsApproximate: boolean;
}

function rowMoney(row: SpendRow | undefined): RegionalMoney {
  const legacy = legacyUsdMoney(row?.costUsd ?? 0);
  const current =
    row?.costCurrency && row.costAmount > 0
      ? normalizeRegionalMoney({
          amount: row.costAmount,
          currency: row.costCurrency,
          approximate: row.costIsApproximate,
          kind: 'actual-cost',
        })
      : undefined;
  if (legacy.amount > 0 && current) {
    return legacy.currency === current.currency ? addRegionalMoney([legacy, current]) : current;
  }
  return current ?? (legacy.amount > 0 ? legacy : zeroUsageMoney());
}

function dayMonies(rows: readonly SpendRow[]): RegionalMoney[] {
  return rows.map(rowMoney).filter((money) => money.amount > 0);
}

export function collapseDayMonies(
  monies: readonly RegionalMoney[],
  ledgerCurrency: MoneyCurrency,
): RegionalMoney {
  const zero = (): RegionalMoney => ({
    amount: 0,
    currency: ledgerCurrency,
    approximate: false,
    kind: 'actual-cost',
  });
  if (monies.length === 0) return zero();
  return addCompatibleRegionalMoney(monies, ledgerCurrency) ?? zero();
}

async function getSpendMoniesForDay(day: string): Promise<RegionalMoney[]> {
  const rows = await getDbClient()
    .drizzle.select({
      costUsd: dailySpend.costUsd,
      costAmount: dailySpend.costAmount,
      costCurrency: dailySpend.costCurrency,
      costIsApproximate: dailySpend.costIsApproximate,
    })
    .from(dailySpend)
    .where(sql`${dailySpend.day} = ${day}`)
    .all();
  return dayMonies(rows);
}

async function getSpendForDay(day: string): Promise<RegionalMoney> {
  const monies = await getSpendMoniesForDay(day);
  const displayCurrency = aggregateDisplayCurrency(
    monies.map((money) => money.currency),
    currentLedgerCurrency(),
  );
  return collapseDayMonies(
    monies.map((money) => convertMoneyForDisplay(money, displayCurrency)),
    displayCurrency,
  );
}

export async function incrementDailySpend(
  money: RegionalMoney,
  ts: number = Date.now(),
): Promise<{ day: string; money: RegionalMoney }> {
  const day = localDayKey(ts);
  const normalized = normalizeRegionalMoney(money);
  if (!normalized || normalized.amount < 1e-10) {
    return { day, money: await getSpendForDay(day) };
  }
  const db = getDbClient().drizzle;
  await db
    .insert(dailySpend)
    .values({
      day,
      costAmount: normalized.amount,
      costCurrency: normalized.currency,
      costIsApproximate: normalized.approximate,
      updatedAt: ts,
    })
    .onConflictDoUpdate({
      target: [dailySpend.day, dailySpend.costCurrency],
      set: {
        costAmount: sql`${dailySpend.costAmount} + ${normalized.amount}`,
        costIsApproximate: sql`(${dailySpend.costIsApproximate} OR ${normalized.approximate ? 1 : 0})`,
        updatedAt: ts,
      },
    })
    .run();
  const persisted = await getSpendForDay(day);
  return { day, money: persisted };
}

export function getTodaySpend(): Promise<RegionalMoney> {
  return getSpendForDay(localDayKey());
}

export async function getAllSpendDays(sinceDay?: string): Promise<
  Array<{ day: string; monies: RegionalMoney[] }>
> {
  const rows = await getDbClient()
    .drizzle.select({
      day: dailySpend.day,
      costUsd: dailySpend.costUsd,
      costAmount: dailySpend.costAmount,
      costCurrency: dailySpend.costCurrency,
      costIsApproximate: dailySpend.costIsApproximate,
    })
    .from(dailySpend)
    .where(sinceDay === undefined ? undefined : gte(dailySpend.day, sinceDay))
    .orderBy(dailySpend.day)
    .all();
  const byDay = new Map<string, SpendRow[]>();
  for (const row of rows) {
    const bucket = byDay.get(row.day);
    if (bucket) bucket.push(row);
    else byDay.set(row.day, [row]);
  }
  return [...byDay.entries()].map(([day, dayRows]) => ({ day, monies: dayMonies(dayRows) }));
}
