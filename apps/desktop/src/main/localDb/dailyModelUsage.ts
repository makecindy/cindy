import { decodePluginUsageModel, type UsagePluginEngine } from '../../shared/usagePluginEngine.js';
import type { UsageAttribution } from './worker/opHandlers/modelUsageTx.js';
import type { RecapUsageRow } from '@cindy/maker-shared/recap-usage';
import type { EngineKind } from '@cindy/maker-core';
import { sql } from 'drizzle-orm';

import {
  addRegionalMoney,
  legacyUsdMoney,
  normalizeRegionalMoney,
  zeroUsageMoney,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';
import { dailyModelUsage } from './schema.js';
import { localDayKey } from './dailySpend.js';
import { getDbClient } from './client/current.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';


export interface DailyModelUsageDelta extends UsagePluginEngine {
  attribution?: UsageAttribution;
  agentKind: EngineKind;
  model: string;
  money?: RegionalMoney | null;
  inputTokensDelta: number;
  outputTokensDelta: number;
  cacheReadTokensDelta: number;
  cacheCreateTokensDelta: number;
}

export interface DailyModelUsageRow {
  day: string;
  agentKind: string;
  acpMissingPrice?: boolean;
  requestCount?: number;
  source?: string;
  providerId?: string;
  engineName?: string;
  model: string;
  money: RegionalMoney;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

function sanitizeTokens(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export async function incrementDailyModelUsage(
  delta: DailyModelUsageDelta,
  ts: number = Date.now(),
): Promise<void> {
  const money = delta.money ? normalizeRegionalMoney(delta.money) : undefined;
  const ledgerCurrency = currentLedgerCurrency();

  const rowCurrency = money?.currency ?? ledgerCurrency;
  const inputTokens = sanitizeTokens(delta.inputTokensDelta);
  const outputTokens = sanitizeTokens(delta.outputTokensDelta);
  const cacheReadTokens = sanitizeTokens(delta.cacheReadTokensDelta);
  const cacheCreateTokens = sanitizeTokens(delta.cacheCreateTokensDelta);
  if (
    delta.agentKind !== 'acp' &&
    !money?.amount &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheCreateTokens === 0
  ) {
    return;
  }

  const day = localDayKey(ts);
  const model = delta.model || 'unknown';
  await getDbClient().tx('usage.recordModelUsage', {
    day, agentKind: delta.agentKind, model, currency: rowCurrency,
    amount: money?.amount ?? 0, approximate: money?.approximate ?? false,
    inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens,
    recordedAt: ts, attribution: delta.attribution, providerId: delta.providerId, engineName: delta.engineName,
  });
}

export async function getRecapModelUsage(start: string, through: string) {
  const client = getDbClient();
  const rows = await client.drizzle.select({
    day: dailyModelUsage.day,
    agentKind: dailyModelUsage.agentKind,
    model: dailyModelUsage.model,
    inputTokens: dailyModelUsage.inputTokens,
    outputTokens: dailyModelUsage.outputTokens,
    cacheReadTokens: dailyModelUsage.cacheReadTokens,
    cacheCreateTokens: dailyModelUsage.cacheCreateTokens,
  }).from(dailyModelUsage).where(sql`${dailyModelUsage.day} BETWEEN ${start} AND ${through}`).all();
  const auxiliary = await client.query<RecapUsageRow & { providerId: string }>(
    `SELECT day, 'auxiliary' AS agentKind, model, provider_id AS providerId,
     SUM(COALESCE(input_tokens, 0)) AS inputTokens, SUM(COALESCE(output_tokens, 0)) AS outputTokens,
     SUM(COALESCE(cache_read_tokens, 0)) AS cacheReadTokens, SUM(COALESCE(cache_create_tokens, 0)) AS cacheCreateTokens
     FROM auxiliary_usage_receipts WHERE day BETWEEN ? AND ? GROUP BY day, model, provider_id`,
    [start, through],
  );
  return [...rows.map((row) => ({ ...row,
    model: row.agentKind === 'acp' ? decodePluginUsageModel(row.model).model : row.model,
  })), ...auxiliary];
}

export async function getModelUsageSince(sinceDayKey: string): Promise<DailyModelUsageRow[]> {
  const client = getDbClient();
  const rows = await client.drizzle
    .select({
      day: dailyModelUsage.day,
      agentKind: dailyModelUsage.agentKind,
      model: dailyModelUsage.model,
      acpMissingPrice: dailyModelUsage.acpMissingPrice,
      costUsd: dailyModelUsage.costUsd,
      costAmount: dailyModelUsage.costAmount,
      costCurrency: dailyModelUsage.costCurrency,
      costIsApproximate: dailyModelUsage.costIsApproximate,
      inputTokens: dailyModelUsage.inputTokens,
      outputTokens: dailyModelUsage.outputTokens,
      cacheReadTokens: dailyModelUsage.cacheReadTokens,
      cacheCreateTokens: dailyModelUsage.cacheCreateTokens,
    })
    .from(dailyModelUsage)
    .where(sql`${dailyModelUsage.day} >= ${sinceDayKey}`)
    .all();
  const auxiliary = await client.query<DailyModelUsageRow>(
    `SELECT day, 'auxiliary' AS agentKind, model, source, provider_id AS providerId, COUNT(*) AS requestCount,
    SUM(COALESCE(input_tokens, 0)) AS inputTokens, SUM(COALESCE(output_tokens, 0)) AS outputTokens,
    SUM(COALESCE(cache_read_tokens, 0)) AS cacheReadTokens, SUM(COALESCE(cache_create_tokens, 0)) AS cacheCreateTokens
    FROM auxiliary_usage_receipts WHERE day >= ? GROUP BY day, model, source, provider_id`,
    [sinceDayKey],
  );
  return [
    ...rows.map((row) => {
      const isEstimate = row.agentKind === 'acp' ? row.costIsApproximate : row.model.endsWith('#billing=subscription');
      const explicitZeroEstimate =
        isEstimate && row.costAmount === 0 && Boolean(row.costIsApproximate);
      const legacy = legacyUsdMoney(row.costUsd);
      const current =
        row.costCurrency && (row.costAmount > 0 || explicitZeroEstimate)
          ? normalizeRegionalMoney({
              amount: row.costAmount,
              currency: row.costCurrency,
              approximate: isEstimate || row.costIsApproximate,
              kind: isEstimate ? 'value-estimate' : 'actual-cost',
              ...(isEstimate
                ? { estimateReasons: ['subscription-value', 'reference-price'] }
                : {}),
            })
          : undefined;
      return {
        ...(row.agentKind === 'acp' && row.acpMissingPrice !== false ? { acpMissingPrice: true } : {}),
        day: row.day,
        agentKind: row.agentKind,
        ...(row.agentKind === 'acp' ? decodePluginUsageModel(row.model) : { model: row.model }),
        money:
          legacy.amount > 0 && current
            ? legacy.currency === current.currency
              ? addRegionalMoney([legacy, current])
              : current
            : (current ?? (legacy.amount > 0 ? legacy : zeroUsageMoney())),
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheCreateTokens: row.cacheCreateTokens,
      };
    }),
    ...auxiliary.map((row) => ({ ...row, money: zeroUsageMoney() })),
  ];
}
