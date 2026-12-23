import { createUsageDayRangeMatcher, isUsageDayInRange, modelTokenTotal, type UsageHistoryRange } from '@/components/settings/usage/usageHistoryStats';
import { usageModelKey } from '@/components/new-chat/usagePalette';

import type {
  ProviderOwnUsageView,
  ProviderShareMemberView,
  ProviderShareModelUsageView,
  ProviderShareMoney,
  ProviderUsageHistoryView,
} from '../../../shared/providerShare';

export const SELF_PARTY = 'self';
export const memberParty = (memberId: string) => `member:${memberId}`;
export const relayParty = (deviceId: string) => `relay:${deviceId}`;

export interface ProviderUsageRow extends ProviderShareModelUsageView {
  party: string;
  day: string | null;
  computer: string | null;
}

export interface ProviderUsageFilter {
  range: UsageHistoryRange;
  todayKey: string;
  party: string;
  computer: string;
}

export interface ProviderUsageTotals {
  tokens: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  amount: ProviderShareMoney | null;
  cacheHitRate: number | null;
  pricedTokens: number;
  pricedAmount: ProviderShareMoney | null;
}

function computerOf(memberKey: string | null, aliases?: ReadonlyMap<string, string>): string | null {
  return memberKey === null ? null : aliases?.get(memberKey) ?? memberKey;
}

export function rowsFromHistory(
  history: ProviderUsageHistoryView,
  aliases?: ReadonlyMap<string, string>,
): ProviderUsageRow[] {
  const rows: ProviderUsageRow[] = [];
  const push = (party: string, days: ProviderUsageHistoryView['self']['days']) => {
    for (const day of days) rows.push({ ...day, party, computer: computerOf(day.memberKey, aliases) });
  };
  push(SELF_PARTY, history.self.days);
  for (const member of history.members) push(memberParty(member.memberId), member.days);
  for (const relay of history.relays) push(relayParty(relay.deviceId), relay.days);
  return rows;
}

export function rowsFromLegacy(
  own: ProviderOwnUsageView | null,
  members: readonly ProviderShareMemberView[],
  aliases?: ReadonlyMap<string, string>,
): ProviderUsageRow[] {
  const rows: ProviderUsageRow[] = [];
  const push = (party: string, models: readonly ProviderShareModelUsageView[]) => {
    for (const model of models) rows.push({ ...model, party, day: null, computer: computerOf(model.memberKey, aliases) });
  };
  for (const part of [own?.local, ...(own?.devices ?? [])]) if (part) push(SELF_PARTY, part.models);
  for (const member of members) push(memberParty(member.memberId), member.models);
  for (const relay of own?.relays ?? []) if (relay.deviceId) push(relayParty(relay.deviceId), relay.models);
  return rows;
}

export function inRange(row: ProviderUsageRow, filter: Pick<ProviderUsageFilter, 'range' | 'todayKey'>): boolean {
  return row.day === null ? filter.range === 'all' : isUsageDayInRange(row.day, filter.todayKey, filter.range);
}

export function filterUsageRows(
  rows: readonly ProviderUsageRow[],
  filter: ProviderUsageFilter,
  skip: { party?: boolean; computer?: boolean; range?: boolean } = {},
): ProviderUsageRow[] {
  const matchesDay = skip.range ? null : createUsageDayRangeMatcher(filter.todayKey, filter.range);
  return rows.filter((row) =>
    (skip.party || filter.party === 'all' || row.party === filter.party)
    && (skip.computer || filter.computer === 'all' || row.computer === filter.computer)
    && (!matchesDay || (row.day === null ? filter.range === 'all' : matchesDay(row.day))));
}

export function summarizeUsageRows(rows: readonly ProviderUsageRow[]): ProviderUsageTotals {
  const totals: ProviderUsageTotals = {
    tokens: 0,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    amount: null,
    cacheHitRate: null,
    pricedTokens: 0,
    pricedAmount: null,
  };
  let mixedCurrency = false;
  let pricedMixedCurrency = false;
  for (const row of rows) {
    totals.inputTokens += Math.max(0, row.inputTokens);
    totals.outputTokens += Math.max(0, row.outputTokens);
    totals.cacheReadTokens += Math.max(0, row.cacheReadTokens);
    totals.cacheCreateTokens += Math.max(0, row.cacheCreateTokens);
    totals.turns += Math.max(0, row.turns);
    if (!row.amount) continue;
    if (!totals.amount) totals.amount = { ...row.amount };
    else if (totals.amount.currency === row.amount.currency) totals.amount.amount += row.amount.amount;
    else mixedCurrency = true;
    const rowTokens = Math.max(0, row.inputTokens) + Math.max(0, row.outputTokens)
      + Math.max(0, row.cacheReadTokens) + Math.max(0, row.cacheCreateTokens);
    if (rowTokens === 0) continue;
    totals.pricedTokens += rowTokens;
    if (!totals.pricedAmount) totals.pricedAmount = { ...row.amount };
    else if (totals.pricedAmount.currency === row.amount.currency) totals.pricedAmount.amount += row.amount.amount;
    else pricedMixedCurrency = true;
  }
  totals.tokens = modelTokenTotal(totals);
  if (mixedCurrency) totals.amount = null;
  if (pricedMixedCurrency) totals.pricedAmount = null;
  const prompt = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreateTokens;
  totals.cacheHitRate = prompt > 0 ? totals.cacheReadTokens / prompt : null;
  return totals;
}

export function groupUsageRows<K>(rows: readonly ProviderUsageRow[], keyOf: (row: ProviderUsageRow) => K): Map<K, ProviderUsageRow[]> {
  const groups = new Map<K, ProviderUsageRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export const modelKeyOf = (row: Pick<ProviderUsageRow, 'kind' | 'model'>) => usageModelKey(row.kind, row.model);

export function keysByTokens(rows: readonly ProviderUsageRow[], keyOf: (row: ProviderUsageRow) => string): string[] {
  const tokens = new Map<string, number>();
  for (const row of rows) tokens.set(keyOf(row), (tokens.get(keyOf(row)) ?? 0) + modelTokenTotal(row));
  return [...tokens.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key]) => key);
}

export function currentComputerKey(memberKeys: readonly string[], computer: string | null): string | null {
  return computer !== null && memberKeys.includes(computer) ? computer : null;
}

export function computerOrder(
  memberKeys: readonly string[],
  rows: readonly ProviderUsageRow[],
): Array<string | null> {
  const hasEarlier = rows.some((row) => currentComputerKey(memberKeys, row.computer) === null);
  return [...memberKeys, ...(hasEarlier ? [null] : [])];
}

export function usageRowsByDay(rows: readonly ProviderUsageRow[]): Array<{ day: string; tokens: number }> {
  const byDay = new Map<string, number>();
  for (const row of rows) {
    if (row.day === null) continue;
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + modelTokenTotal(row));
  }
  return [...byDay.entries()].map(([day, tokens]) => ({ day, tokens }));
}
