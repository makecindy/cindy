import { formatModelShort } from '@/lib/usageFormat';

import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  formatCompactMoney,
  formatCompactTokens,
  formatMoney,
} from '@/lib/usageFormat';
import type { UsageHistoryModelDay } from '@/hooks/useUsageHistory';
import { usageModelKey, usageRankColor, usageRankOf } from './usagePalette';
import {
  DEFAULT_USAGE_CURRENCY,
  type MoneyCurrency,
  type MoneyKind,
  type RegionalMoney,
} from '../../../shared/regionalMoney';

const WINDOW_DAYS = 30;
const CHART_HEIGHT_PX = 96;

function shiftDayKeyLocal(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

interface DaySegment {
  rank: number;
  label: string;
  amount: number;
  apiAmount: number;
  subscriptionEstimateAmount: number;
  tokens: number;
}

interface DayBar {
  day: string;
  actualAmount: number;
  tokens: number;
  segments: DaySegment[];
  effectiveAmount: number;
  approximate: boolean;
}

export function UsageDailyBars({
  days,
  modelDaily,
  colorOrder,
  todayKey,
}: {
  days: Array<{ day: string; money: RegionalMoney; tokens?: number }>;
  modelDaily: UsageHistoryModelDay[];
  colorOrder: string[];
  todayKey: string;
}): React.JSX.Element {
  const { t } = useTranslation();
  const latestPositiveCurrency = (
    rows: ReadonlyArray<{ day: string; money: RegionalMoney }>,
  ): MoneyCurrency | undefined => {
    let best: { day: string; currency: MoneyCurrency } | undefined;
    for (const row of rows) {
      if (row.money.amount <= 0) continue;
      if (!best || row.day > best.day) {
        best = { day: row.day, currency: row.money.currency };
      }
    }
    return best?.currency;
  };
  const currency: MoneyCurrency =
    latestPositiveCurrency(days) ??
    latestPositiveCurrency(modelDaily) ??
    DEFAULT_USAGE_CURRENCY;
  const money = (
    amount: number,
    approximate: boolean,
    kind: MoneyKind = 'actual-cost',
  ): RegionalMoney => ({
    amount,
    currency,
    approximate,
    kind,
    ...(approximate
      ? {
          estimateReasons:
            kind === 'value-estimate'
              ? (['subscription-value'] as const)
              : (['reference-price'] as const),
        }
      : {}),
  });

  const bars = useMemo(() => {
    const byDay = new Map(days.map((d) => [d.day, d]));
    const amountIn = (m: RegionalMoney): number =>
      m.currency === currency ? m.amount : 0;
    const segsByDay = new Map<string, Map<number, DaySegment>>();
    for (const row of modelDaily) {
      if (row.money.amount <= 0 && row.tokens <= 0) continue;
      const rank = usageRankOf(colorOrder, usageModelKey(row.agentKind, row.model, row.providerId));
      let daySegs = segsByDay.get(row.day);
      if (!daySegs) {
        daySegs = new Map();
        segsByDay.set(row.day, daySegs);
      }
      const seg = daySegs.get(rank);
      if (seg) {
        seg.amount += amountIn(row.money);
        seg.apiAmount += amountIn(row.apiMoney);
        seg.subscriptionEstimateAmount += amountIn(row.subscriptionEstimateMoney);
        seg.tokens += row.tokens;
        if (rank < colorOrder.length) seg.label = row.modelLabel ?? formatModelShort(row.model);
      } else {
        daySegs.set(rank, {
          rank,
          label: rank < colorOrder.length ? (row.modelLabel ?? formatModelShort(row.model)) : t('usageDashboard.othersLegend'),
          amount: amountIn(row.money),
          apiAmount: amountIn(row.apiMoney),
          subscriptionEstimateAmount: amountIn(row.subscriptionEstimateMoney),
          tokens: row.tokens,
        });
      }
    }

    const list: DayBar[] = [];
    for (let i = WINDOW_DAYS - 1; i >= 0; i--) {
      const day = shiftDayKeyLocal(todayKey, -i);
      const row = byDay.get(day);
      const segments = [...(segsByDay.get(day)?.values() ?? [])].sort((a, b) => a.rank - b.rank);
      const actualAmount = row ? amountIn(row.money) : 0;
      const segSum = segments.reduce((a, s) => a + s.amount, 0);
      const subscriptionEstimateSum = segments.reduce(
        (a, s) => a + s.subscriptionEstimateAmount,
        0,
      );
      const effectiveAmount = Math.max(
        actualAmount + subscriptionEstimateSum,
        segSum,
      );
      list.push({
        day,
        actualAmount,
        tokens: row?.tokens ?? 0,
        segments,
        effectiveAmount,
        approximate:
          Boolean(row?.money.approximate) ||
          segments.some((segment) => segment.subscriptionEstimateAmount > 0),
      });
    }
    const max = Math.max(...list.map((b) => b.effectiveAmount), 0);
    return { list, max };
  }, [days, modelDaily, colorOrder, todayKey, t]);

  const ticks = niceTicks(bars.max);

  return (
    <div className="flex gap-1.5" style={{ height: CHART_HEIGHT_PX }}>
      {ticks.length > 0 && (
        <div className="relative w-[30px] shrink-0">
          {ticks.map((v) => (
            <span
              key={v}
              className="absolute right-0 translate-y-1/2 text-10 leading-none tabular-nums text-[var(--text-tertiary)]"
              style={{ bottom: (v / bars.max) * CHART_HEIGHT_PX }}
            >
              {tickLabel(v, currency)}
            </span>
          ))}
        </div>
      )}
      <div className="relative min-w-0 flex-1">
        {ticks.map((v) => (
          <div
            key={v}
            className="absolute left-0 right-0 border-t border-[var(--border-default)] opacity-50"
            style={{ bottom: (v / bars.max) * CHART_HEIGHT_PX }}
          />
        ))}
        <div className="absolute inset-0 flex items-end gap-[3px]">
          {bars.list.map((b) => {
        const ratio = bars.max > 0 ? b.effectiveAmount / bars.max : 0;
        const h = b.effectiveAmount > 0 ? Math.max(3, Math.round(ratio * CHART_HEIGHT_PX)) : 2;
        const drawSegs = b.segments.filter((s) => s.amount > 0);
        const segSum = drawSegs.reduce((a, s) => a + s.amount, 0);
        const subscriptionEstimateSum = b.segments.reduce(
          (a, s) => a + s.subscriptionEstimateAmount,
          0,
        );
        const remainder = Math.max(0, b.effectiveAmount - segSum);
        const showRemainder = segSum > 0 && remainder > b.effectiveAmount * 0.01;
        const titleLines = [
          `${b.day} · ${formatMoney(money(b.effectiveAmount, b.approximate))}${
            b.tokens > 0 ? ` · ${t('usageDashboard.tokensOnly', { tokens: formatCompactTokens(b.tokens) })}` : ''
          }`,
          ...(subscriptionEstimateSum > 0
            ? [
                t('usageDashboard.dailyEstimatedTooltip', {
                  api: formatMoney(money(b.actualAmount, false)),
                  subscription: formatMoney(
                    money(subscriptionEstimateSum, true, 'value-estimate'),
                  ),
                }),
              ]
            : []),
          ...b.segments.map((s) => {
            const tokensPart = t('usageDashboard.tokensOnly', { tokens: formatCompactTokens(s.tokens) });
            return s.amount > 0
              ? `${s.label}: ${formatMoney(money(s.amount, s.subscriptionEstimateAmount > 0))} · ${tokensPart}`
              : `${s.label}: ${tokensPart}`;
          }),
          ...(showRemainder
            ? [
                `${t('usageDashboard.unclassified')}: ${formatMoney(
                  money(remainder, b.approximate),
                )}`,
              ]
            : []),
        ];
        return (
          <div
            key={b.day}
            title={titleLines.join('\n')}
            className="flex min-w-0 flex-1 flex-col justify-end overflow-hidden rounded-[2px]"
            style={{ height: h, backgroundColor: segSum > 0 ? undefined : barFallbackColor(b.effectiveAmount, ratio) }}
          >
            {showRemainder && (
              <div
                style={{
                  height: `${(remainder / b.effectiveAmount) * 100}%`,
                  backgroundColor: 'var(--surface-chip)',
                }}
              />
            )}
            {segSum > 0 &&
              [...drawSegs].reverse().map((s) => (
                <div
                  key={s.rank}
                  style={{
                    height: `${(s.amount / b.effectiveAmount) * 100}%`,
                    backgroundColor: usageRankColor(s.rank),
                  }}
                />
              ))}
          </div>
        );
          })}
        </div>
      </div>
    </div>
  );
}

function barFallbackColor(amount: number, ratio: number): string {
  return amount > 0
    ? `color-mix(in srgb, var(--accent-emphasis) ${Math.round(35 + ratio * 55)}%, var(--surface-chip))`
    : 'var(--surface-chip)';
}

function tickLabel(v: number, currency: MoneyCurrency): string {
  const money: RegionalMoney = {
    amount: v,
    currency,
    approximate: false,
    kind: 'actual-cost',
  };
  if (v >= 10) return formatCompactMoney(money);
  return `${currency === 'CNY' ? '¥' : '$'}${Number(v.toFixed(2))}`;
}

function niceTicks(max: number): number[] {
  if (!(max > 0)) return [];
  const rawStep = max / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rawStep) ?? 10 * pow;
  const ticks: number[] = [];
  for (let v = step; v <= max * 0.95 && ticks.length < 3; v += step) ticks.push(v);
  return ticks;
}
