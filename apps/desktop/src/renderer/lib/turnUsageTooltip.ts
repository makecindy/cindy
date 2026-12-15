import type { TFunction } from 'i18next';

import type { TurnUsageDetails } from '../../shared/turnUsageDetails';
import type { RegionalMoney } from '../../shared/regionalMoney';
import {
  formatCompactTokens,
  formatItemizedUsageModelLabel,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';

export interface TurnUsageTooltipInput {
  details: TurnUsageDetails;
  t: TFunction;
  money?: RegionalMoney;
  costUsd?: number;
  isEstimate?: boolean;
  title?: string;
  usageOnly?: boolean;
}

function formatPercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const pct = Math.min(100, Math.max(0, value * 100));
  if (Math.abs(pct - Math.round(pct)) < 0.05) return `${Math.round(pct)}%`;
  return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatTokens(value: number): string {
  return formatCompactTokens(Math.max(0, Math.floor(value)));
}

export function formatOutputTokenRateValue(
  outputTokens: number,
  durationMs: number,
): string | null {
  if (
    outputTokens <= 0 ||
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return null;
  }
  const rate = (outputTokens * 1000) / durationMs;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  if (rate < 0.1) return '<0.1';
  return rate >= 100 ? rate.toFixed(0) : rate.toFixed(1).replace(/\.0$/, '');
}

export function formatOutputTokenRate(details: TurnUsageDetails): string | null {
  if (typeof details.durationMs !== 'number') return null;
  const durationMs =
    typeof details.turnDurationMs === 'number' && details.turnDurationMs > 0
      ? Math.min(details.durationMs, details.turnDurationMs)
      : details.durationMs;
  return formatOutputTokenRateValue(details.outputTokens, durationMs);
}

export function formatTurnDuration(durationMs: number, t?: TFunction): string | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    const precision = seconds >= 10 ? 1 : 2;
    const rounded = Number(seconds.toFixed(precision));
    if (rounded < 60) {
      return t
        ? t('usageDetails.durationSeconds', { value: String(rounded) })
        : `${rounded}s`;
    }
  }
  const roundedSeconds = Math.round(seconds);
  if (roundedSeconds >= 86_400) {
    const days = Math.floor(roundedSeconds / 86_400);
    const hours = Math.floor((roundedSeconds % 86_400) / 3_600);
    const minutes = Math.floor((roundedSeconds % 3_600) / 60);
    return t
      ? t('usageDetails.durationDaysHoursMinutes', { days, hours, minutes })
      : `${days}d ${hours}h ${minutes}m`;
  }
  if (roundedSeconds >= 3_600) {
    const hours = Math.floor(roundedSeconds / 3_600);
    const minutes = Math.floor((roundedSeconds % 3_600) / 60);
    return t
      ? t('usageDetails.durationHoursMinutes', { hours, minutes })
      : `${hours}h ${minutes}m`;
  }
  const minutes = Math.floor(roundedSeconds / 60);
  const remainder = roundedSeconds % 60;
  const paddedSeconds = String(remainder).padStart(2, '0');
  return t
    ? t('usageDetails.durationMinutesSeconds', {
        minutes: String(minutes),
        seconds: paddedSeconds,
      })
    : `${minutes}m ${paddedSeconds}s`;
}

function modelLabel(details: TurnUsageDetails, t: TFunction): string | null {
  if (details.model) return details.model;
  if (details.models && details.models.length === 1) return details.models[0];
  if (details.models && details.models.length > 1) {
    return t('usageDetails.multipleModels', { count: details.models.length });
  }
  return null;
}

const LOW_CACHE_MIN_INPUT_TOKENS = 50_000;
const LOW_CACHE_MAX_HIT_RATE = 0.2;

export function getTurnUsageSuggestion(details: TurnUsageDetails, t: TFunction): string | null {
  if (details.firstUserRound) return null;
  const inputTotal = details.inputTokens + details.cacheReadTokens + details.cacheCreateTokens;
  if (
    inputTotal >= LOW_CACHE_MIN_INPUT_TOKENS &&
    details.cacheHitRate !== null &&
    details.cacheHitRate < LOW_CACHE_MAX_HIT_RATE
  ) {
    return t('usageDetails.suggestion.lowCache');
  }
  return null;
}

export function buildTurnUsageTooltipLines({
  details,
  t,
  money,
  costUsd,
  isEstimate = false,
  title,
  usageOnly = false,
}: TurnUsageTooltipInput): string[] {
  const lines: string[] = [];
  if (title) lines.push(title);
  const formattedCost = money && money.amount > 0
    ? formatTurnCostMoney(money)
    : typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0
      ? formatTurnCostUsd(costUsd)
      : null;
  if (formattedCost && !usageOnly) {
    lines.push(t(isEstimate ? 'usageDetails.valueLine' : 'usageDetails.costLine', {
      cost: formattedCost,
    }));
  }
  const perModelCost = details.perModelCost;
  const showBreakdown = !usageOnly && Array.isArray(perModelCost) && perModelCost.length >= 2;
  if (showBreakdown) {
    lines.push(t('usageDetails.costBreakdownHeader'));
    for (const m of perModelCost) {
      lines.push(t('usageDetails.modelCostLine', {
        model: formatItemizedUsageModelLabel(m.model),
        cost: formatTurnCostMoney(m.money),
      }));
    }
  }
  lines.push(t('usageDetails.tokenLine', {
    total: formatTokens(details.totalTokens),
    input: formatTokens(details.inputTokens),
    output: formatTokens(details.outputTokens),
  }));
  const hitRate = formatPercent(details.cacheHitRate);
  lines.push(t(hitRate ? 'usageDetails.cacheLine' : 'usageDetails.cacheLineNoRate', {
    read: formatTokens(details.cacheReadTokens),
    create: formatTokens(details.cacheCreateTokens),
    rate: hitRate ?? '',
  }));
  if (details.steps && details.steps >= 2 && details.stepContextTokens) {
    lines.push(t('usageDetails.stepsLine', {
      steps: details.steps,
      context: formatTokens(details.stepContextTokens),
    }));
  }
  const outputRate = formatOutputTokenRate(details);
  const turnDuration = typeof details.turnDurationMs === 'number'
    ? formatTurnDuration(details.turnDurationMs, t)
    : null;
  if (outputRate && turnDuration) {
    lines.push(t('usageDetails.performanceLine', {
      rate: outputRate,
      duration: turnDuration,
    }));
  } else if (outputRate) {
    lines.push(t('usageDetails.performanceRateLine', { rate: outputRate }));
  } else if (turnDuration) {
    lines.push(t('usageDetails.timeLine', { duration: turnDuration }));
  }
  if (!showBreakdown && !usageOnly) {
    const model = modelLabel(details, t);
    if (model) lines.push(t('usageDetails.modelLine', { model }));
  }
  const suggestionText = getTurnUsageSuggestion(details, t);
  if (suggestionText) {
    lines.push(t('usageDetails.suggestionLine', { suggestion: suggestionText }));
  }
  if (!formattedCost && !usageOnly) {
    lines.push(t('usageDetails.noBilledCost'));
  }
  return lines;
}
