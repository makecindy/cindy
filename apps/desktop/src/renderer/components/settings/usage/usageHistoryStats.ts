import type { MoneyCurrency } from '../../../../shared/regionalMoney';
import { usageEngineKey, type UsagePluginEngine } from '../../../../shared/usagePluginEngine';
import { usageModelKey } from '../../new-chat/usagePalette';

import type { UsageHistoryModel, UsageHistoryPayload } from '@/hooks/useUsageHistory';

export type UsageAgentKind = UsageHistoryModel['agentKind'];

export interface UsageDay {
  day: string;
  tokens: number;
}

export type UsageHistoryRange = 'all' | '30d' | '7d' | 'today' | `day:${string}`;

export interface ModelTokenRow extends UsagePluginEngine {
  modelLabel?: string;
  estimate?: UsageHistoryModel['estimatedMoney'];
  acpMissingPrice?: boolean;
  key: string;
  agentKind: UsageAgentKind;
  model: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  share: number;
  cacheHitRate: number | null;
}

export interface AgentTokenRow extends UsagePluginEngine {
  agentKind: UsageAgentKind;
  tokens: number;
  todayTokens: number;
  share: number;
  cacheHitRate: number | null;
  modelCount: number;
}

export function cacheHitRate(input: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}): number | null {
  const denominator = input.inputTokens + input.cacheReadTokens + input.cacheCreateTokens;
  if (denominator <= 0) return null;
  return input.cacheReadTokens / denominator;
}

export interface UsageSubscriptionValue {
  amounts: Partial<Record<MoneyCurrency, number>>;
  missing: boolean;
}

export function buildSubscriptionValues(payload: UsageHistoryPayload | null) {
  if (!payload) return;
  const total: UsageSubscriptionValue = { amounts: {}, missing: false };
  const byEngine = new Map<string, UsageSubscriptionValue>();
  for (const row of payload.modelDaily) {
    if (row.agentKind === 'auxiliary') continue;
    const estimate = row.subscriptionEstimateMoney;
    const hasEstimate = estimate.kind === 'value-estimate' &&
      (estimate.amount > 0 || (row.acpHasEstimate === true && row.tokens > 0));
    const missing = row.agentKind === 'acp' && row.tokens > 0 &&
      (row.acpMissingPrice === true || !hasEstimate);
    if (!hasEstimate && !missing) continue;

    const key = usageEngineKey(row.agentKind, row.providerId);
    let engine = byEngine.get(key);
    if (!engine) {
      engine = { amounts: {}, missing: false };
      byEngine.set(key, engine);
    }
    if (missing) {
      engine.missing = true;
      total.missing = true;
    }
    if (hasEstimate) {
      const { currency, amount } = estimate;
      engine.amounts[currency] = (engine.amounts[currency] ?? 0) + amount;
      total.amounts[currency] = (total.amounts[currency] ?? 0) + amount;
    }
  }
  if (byEngine.size > 0) return { total, byEngine };
}

export function modelTokenTotal(model: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}): number {
  return model.inputTokens + model.outputTokens + model.cacheReadTokens + model.cacheCreateTokens;
}

function shiftDayKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

export function usageRangeDay(range: UsageHistoryRange, todayKey?: string): string | null {
  if (range === 'today') return todayKey ?? null;
  return range.startsWith('day:') ? range.slice(4) : null;
}

export function isUsageHistorySingleDay(range: UsageHistoryRange): boolean {
  return range === 'today' || usageRangeDay(range) !== null;
}

export function createUsageDayRangeMatcher(
  todayKey: string,
  range: UsageHistoryRange,
): (day: string) => boolean {
  const selectedDay = usageRangeDay(range);
  if (selectedDay) return (day) => day === selectedDay;
  if (range === 'all') return () => true;
  if (range === 'today') return (day) => day === todayKey;
  const days = range === '7d' ? 7 : 30;
  const firstDay = shiftDayKey(todayKey, -(days - 1));
  return (day) => day >= firstDay && day <= todayKey;
}

export function isUsageDayInRange(
  day: string,
  todayKey: string,
  range: UsageHistoryRange,
): boolean {
  return createUsageDayRangeMatcher(todayKey, range)(day);
}

export function filterUsageHistoryPayload(
  payload: UsageHistoryPayload | null,
  range: UsageHistoryRange,
): UsageHistoryPayload | null {
  if (!payload) return null;

  const selectedDay = usageRangeDay(range, payload.todayKey);
  const rangeTodayKey = selectedDay ?? payload.todayKey;
  const matchesDay = createUsageDayRangeMatcher(payload.todayKey, range);
  const modelDaily: UsageHistoryPayload['modelDaily'] = [];
  const modelByKey = new Map<string, UsageHistoryModel>();
  let todayTokens = 0;
  for (const row of payload.modelDaily) {
    if (!matchesDay(row.day)) continue;
    modelDaily.push(row);
    if (row.day === rangeTodayKey) todayTokens += row.tokens;
    if (row.tokens <= 0 && row.agentKind !== 'acp') continue;
    const key = usageModelKey(row.agentKind, row.model, row.providerId);
    const existing = modelByKey.get(key);
    const componentTotal =
      (row.inputTokens ?? 0) +
      (row.outputTokens ?? 0) +
      (row.cacheReadTokens ?? 0) +
      (row.cacheCreateTokens ?? 0);
    const inputTokens = row.inputTokens ?? (componentTotal === 0 ? row.tokens : 0);
    const outputTokens = row.outputTokens ?? 0;
    const cacheReadTokens = row.cacheReadTokens ?? 0;
    const cacheCreateTokens = row.cacheCreateTokens ?? 0;
    if (existing) {
      if (row.agentKind === 'acp') {
        if (row.acpMissingPrice || !row.acpHasEstimate) existing.acpMissingPrice = true;
        if (row.acpHasEstimate) existing.estimatedMoney = { ...row.subscriptionEstimateMoney,
          amount: (existing.estimatedMoney?.amount ?? 0) + row.subscriptionEstimateMoney.amount };
      }
      existing.inputTokens += inputTokens;
      existing.outputTokens += outputTokens;
      existing.cacheReadTokens += cacheReadTokens;
      existing.cacheCreateTokens += cacheCreateTokens;
      continue;
    }
    modelByKey.set(key, {
      agentKind: row.agentKind,
      model: row.model,
      ...(row.modelLabel && { modelLabel: row.modelLabel }),
      ...(row.providerId && { providerId: row.providerId }),
      ...(row.engineName && { engineName: row.engineName }),
      money: row.money,
      ...(row.agentKind === 'acp' ? { acpMissingPrice: row.acpMissingPrice || !row.acpHasEstimate } : {}),
      estimatedMoney:
        row.acpHasEstimate || row.subscriptionEstimateMoney.amount > 0 ? row.subscriptionEstimateMoney : null,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens,
    });
  }

  const days = payload.days.filter((row) => matchesDay(row.day));
  const models = [...modelByKey.values()];
  const lastRangeTokens = models.reduce((sum, model) => sum + modelTokenTotal(model), 0);

  return {
    ...payload,
    todayKey: rangeTodayKey,
    days,
    modelDaily,
    models,
    totals: {
      ...payload.totals,
      todayTokens,
      last30DaysTokens: lastRangeTokens,
    },
    streak: computeTokenStreak(
      days
        .map((row) => ({ day: row.day, tokens: row.tokens ?? 0 }))
        .filter((row) => row.tokens > 0),
      rangeTodayKey,
    ),
  };
}

export function chartUsageHistoryPayload(
  payload: UsageHistoryPayload | null,
): UsageHistoryPayload | null {
  if (!payload) return null;
  const charts = filterUsageHistoryPayload(payload, '30d');
  return {
    ...(charts ?? payload),
    days: payload.days,
  };
}

export function toUsageDays(payload: UsageHistoryPayload | null): UsageDay[] {
  if (!payload) return [];
  return payload.days
    .map((row) => ({ day: row.day, tokens: row.tokens ?? 0 }))
    .filter((row) => row.tokens > 0)
    .sort((a, b) => (a.day < b.day ? -1 : 1));
}

export function computeTokenStreak(
  days: UsageDay[],
  todayKey: string,
): { current: number; longest: number } {
  const active = new Set(days.filter((d) => d.tokens > 0).map((d) => d.day));
  if (active.size === 0 || !todayKey) return { current: 0, longest: 0 };

  let current = 0;
  let cursor = active.has(todayKey) ? todayKey : shiftDayKey(todayKey, -1);
  while (active.has(cursor)) {
    current += 1;
    cursor = shiftDayKey(cursor, -1);
  }

  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const day of [...active].sort()) {
    run = previous !== null && shiftDayKey(previous, 1) === day ? run + 1 : 1;
    if (run > longest) longest = run;
    previous = day;
  }

  return { current, longest };
}

export function buildModelRows(payload: UsageHistoryPayload | null): ModelTokenRow[] {
  if (!payload) return [];
  const merged = new Map<string, ModelTokenRow>();
  for (const model of payload.models) {
    const tokens = modelTokenTotal(model);
    if (tokens <= 0 && model.agentKind !== 'acp') continue;
    const key = usageModelKey(model.agentKind, model.model, model.providerId);
    const existing = merged.get(key);
    if (existing) {
      existing.tokens += tokens;
      existing.inputTokens += model.inputTokens;
      existing.outputTokens += model.outputTokens;
      existing.cacheReadTokens += model.cacheReadTokens;
      existing.cacheCreateTokens += model.cacheCreateTokens;
      continue;
    }
    merged.set(key, {
      key,
      ...(model.agentKind === 'acp' ? { estimate: model.estimatedMoney, acpMissingPrice: model.acpMissingPrice || !model.estimatedMoney } : {}),
      agentKind: model.agentKind,
      model: model.model,
      ...(model.modelLabel && { modelLabel: model.modelLabel }),
      ...(model.providerId && { providerId: model.providerId }),
      ...(model.engineName && { engineName: model.engineName }),
      tokens,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      cacheReadTokens: model.cacheReadTokens,
      cacheCreateTokens: model.cacheCreateTokens,
      share: 0,
      cacheHitRate: null,
    });
  }
  const rows = [...merged.values()].sort((a, b) => b.tokens - a.tokens);

  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  return rows.map((row) => ({
    ...row,
    share: total > 0 ? row.tokens / total : 0,
    cacheHitRate: cacheHitRate(row),
  }));
}

export function buildAgentRows(payload: UsageHistoryPayload | null): AgentTokenRow[] {
  if (!payload) return [];

  const todayByAgent = new Map<string, number>();
  for (const row of payload.modelDaily) {
    if (row.day !== payload.todayKey || row.tokens <= 0) continue;
    const key = usageEngineKey(row.agentKind, row.providerId);
    todayByAgent.set(key, (todayByAgent.get(key) ?? 0) + row.tokens);
  }

  interface AgentAcc extends AgentTokenRow {
    inputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  }
  const byAgent = new Map<string, AgentAcc>();
  for (const model of buildModelRows(payload)) {
    if (model.agentKind === 'auxiliary') continue;
    const tokens = model.tokens;
    if (tokens <= 0) continue;
    const key = usageEngineKey(model.agentKind, model.providerId);
    const acc: AgentAcc = byAgent.get(key) ?? {
      agentKind: model.agentKind,
      tokens: 0,
      todayTokens: todayByAgent.get(key) ?? 0,
      share: 0,
      cacheHitRate: null,
      modelCount: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    };
    acc.tokens += tokens;
    acc.modelCount += 1;
    acc.inputTokens += model.inputTokens;
    acc.cacheReadTokens += model.cacheReadTokens;
    acc.cacheCreateTokens += model.cacheCreateTokens;
    if (model.providerId) acc.providerId = model.providerId;
    if (model.engineName) acc.engineName = model.engineName;
    byAgent.set(key, acc);
  }

  const rows = [...byAgent.values()].sort((a, b) => b.tokens - a.tokens);
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  return rows.map((row) => ({
    agentKind: row.agentKind,
    ...(row.providerId && { providerId: row.providerId }),
    ...(row.engineName && { engineName: row.engineName }),
    tokens: row.tokens,
    todayTokens: row.todayTokens,
    share: total > 0 ? row.tokens / total : 0,
    cacheHitRate: cacheHitRate(row),
    modelCount: row.modelCount,
  }));
}

export interface UsageSummary {
  todayTokens: number;
  last30DaysTokens: number;
  streak: { current: number; longest: number };
  cacheHitRate: number | null;
  modelCount: number;
}

export function buildSummary(payload: UsageHistoryPayload | null): UsageSummary {
  const models = buildModelRows(payload);
  return {
    todayTokens: payload?.totals.todayTokens ?? 0,
    last30DaysTokens: payload?.totals.last30DaysTokens ?? 0,
    streak: computeTokenStreak(toUsageDays(payload), payload?.todayKey ?? ''),
    cacheHitRate: cacheHitRate({
      inputTokens: models.reduce((sum, m) => sum + m.inputTokens, 0),
      cacheReadTokens: models.reduce((sum, m) => sum + m.cacheReadTokens, 0),
      cacheCreateTokens: models.reduce((sum, m) => sum + m.cacheCreateTokens, 0),
    }),
    modelCount: models.length,
  };
}

export function isUsageHistoryEmpty(payload: UsageHistoryPayload | null): boolean {
  if (!payload) return true;
  return (
    (payload.totals.last30DaysTokens ?? 0) <= 0 &&
    toUsageDays(payload).length === 0 &&
    buildModelRows(payload).length === 0
  );
}

export interface AuxiliaryTokenRow {
  source: string;
  tokens: number;
  requests: number;
  share: number;
  models: string[];
}
export function buildAuxiliaryRows(payload: UsageHistoryPayload | null): AuxiliaryTokenRow[] {
  if (!payload) return [];
  const total = payload.modelDaily.reduce((sum, row) => sum + row.tokens, 0);
  const rows = new Map<string, AuxiliaryTokenRow>();
  for (const row of payload.modelDaily) {
    if (row.agentKind !== 'auxiliary') continue;
    const source = row.source ?? 'auxiliary';
    const current = rows.get(source) ?? { source, tokens: 0, requests: 0, share: 0, models: [] };
    current.tokens += row.tokens;
    current.requests += row.requestCount ?? 0;
    const model =
      row.providerId && row.providerId !== 'unknown'
        ? `${row.model} · ${row.providerId}`
        : row.model;
    if (!current.models.includes(model)) current.models.push(model);
    rows.set(source, current);
  }
  return [...rows.values()]
    .map((row) => ({ ...row, share: total > 0 ? row.tokens / total : 0 }))
    .sort((a, b) => b.tokens - a.tokens || a.source.localeCompare(b.source));
}
