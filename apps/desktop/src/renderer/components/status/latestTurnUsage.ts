import type { TFunction } from 'i18next';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  formatOutputTokenRate,
  formatTurnDuration,
  getTurnUsageSuggestion,
} from '@/lib/turnUsageTooltip';
import { aggregateAssistantTurnUsageDetails } from '@/lib/userTurnUsage';
import { turnUsageModels } from '@/lib/turnUsageModels';
import {
  formatCompactTokens,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { hasSubscriptionEstimateSource } from '../../../shared/turnEstimateAmounts';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import type { QuotaHoverCardTurnUsage } from './QuotaHoverCard';

export interface LatestTurnUsageSummary {
  money?: RegionalMoney;
  costUsd?: number;
  isEstimate?: boolean;
  isSubscriptionValue?: boolean;
  isUserTurnTotal: boolean;
  details: TurnUsageDetails;
}

export function formatTurnUsagePercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const percent = Math.min(100, Math.max(0, value * 100));
  if (Math.abs(percent - Math.round(percent)) < 0.05) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatQuotaCacheLine(details: TurnUsageDetails, t: TFunction): string {
  const read = formatCompactTokens(Math.max(0, Math.floor(details.cacheReadTokens)));
  const create = formatCompactTokens(Math.max(0, Math.floor(details.cacheCreateTokens)));
  const rate = details.cacheUsageUnavailable ? '—' : formatTurnUsagePercent(details.cacheHitRate);
  const localized = t(rate ? 'usageDetails.cacheLine' : 'usageDetails.cacheLineNoRate', {
    read: details.cacheUsageUnavailable ? '—' : read,
    create: details.cacheUsageUnavailable ? '—' : create,
    rate: rate ?? '',
  });

  return localized
    .replace(/^[^:：]+[:：]\s*/, '')
    .replace(/^读取\s/, '读 ')
    .replace(' · 写入 ', ' · 写 ')
    .replace(' · 命中率 ', ' · 命中 ');
}

export function findLatestTurnUsageSummary(
  messages: readonly ChatMessage[],
): LatestTurnUsageSummary | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || !message.turnUsageDetails) continue;
    const userTurnMoney = message.userTurnMoney?.amount ? message.userTurnMoney : undefined;
    const userTurnCostUsd =
      typeof message.userTurnCostUsd === 'number' && message.userTurnCostUsd > 0
        ? message.userTurnCostUsd
        : undefined;
    const displayedMoney = userTurnMoney ?? message.turnMoney;
    const isUserTurnTotal = Boolean(userTurnMoney || userTurnCostUsd != null);
    const subscriptionSegments: boolean[] = [];
    let coversDisplayedCost = !isUserTurnTotal;
    for (let j = i; j >= 0 && (j === i || !coversDisplayedCost); j--) {
      const { role, systemCardType, turnMoney, turnCostUsd, turnUsageDetails } = messages[j];
      if (role === 'user' && systemCardType !== 'auto-resume') coversDisplayedCost = true;
      const charged = Boolean(turnUsageDetails?.actualAmounts?.length);
      if (role !== 'assistant' || !(turnMoney?.amount || turnCostUsd || charged || turnUsageDetails?.estimatedAmounts?.length)) continue;
      subscriptionSegments.push(!charged && turnMoney?.kind !== 'actual-cost' && hasSubscriptionEstimateSource(turnMoney, turnUsageDetails));
    }
    return {
      ...(userTurnMoney
        ? { money: userTurnMoney }
        : userTurnCostUsd != null
          ? { costUsd: userTurnCostUsd }
          : message.turnMoney?.amount
            ? { money: message.turnMoney }
            : typeof message.turnCostUsd === 'number' && message.turnCostUsd > 0
              ? { costUsd: message.turnCostUsd }
              : {}),
      ...((userTurnMoney || userTurnCostUsd != null
        ? message.userTurnCostIsEstimate
        : message.turnCostIsEstimate) === true || displayedMoney?.kind === 'value-estimate'
        ? { isEstimate: true }
        : {}),
      isSubscriptionValue: subscriptionSegments.every(Boolean)
        && ((coversDisplayedCost && subscriptionSegments.length > 0) || hasSubscriptionEstimateSource(displayedMoney)),
      isUserTurnTotal,
      details:
        aggregateAssistantTurnUsageDetails(messages, message.clientId) ??
        message.turnUsageDetails,
    };
  }
  return null;
}

export function toQuotaHoverCardTurnUsage(
  summary: LatestTurnUsageSummary | null,
  t: TFunction,
): QuotaHoverCardTurnUsage | null {
  if (!summary) return null;
  const { details } = summary;
  const costIsEstimate = details.userTurnAmounts?.length
    ? details.userTurnAmounts.some(money => money.kind === 'value-estimate')
    : summary.isEstimate;
  const costText = details.userTurnAmounts?.length
    ? details.userTurnAmounts.map(formatTurnCostMoney).join(' + ')
    : summary.money
      ? formatTurnCostMoney(summary.money)
      : summary.costUsd != null
        ? formatTurnCostUsd(summary.costUsd)
        : null;

  return {
    costText,
    costIsEstimate,
    costIsSubscriptionValue: costIsEstimate
      && summary.money?.kind !== 'actual-cost'
      && !details.additionalCosts?.length
      && !details.actualAmounts?.length
      && !details.userTurnAmounts?.some(money => money.kind === 'actual-cost')
      && (summary.isSubscriptionValue ?? hasSubscriptionEstimateSource(summary.money, details)),
    isUserTurnTotal: summary.isUserTurnTotal,
    totalTokensText: formatCompactTokens(Math.max(0, Math.floor(details.totalTokens))),
    inputTokensText: formatCompactTokens(details.inputTokens),
    outputTokensText: formatCompactTokens(details.outputTokens),
    outputRateText: formatOutputTokenRate(details),
    turnDurationText:
      typeof details.turnDurationMs === 'number'
        ? formatTurnDuration(details.turnDurationMs, t)
        : null,
    cacheLineText: formatQuotaCacheLine(details, t),
    ...turnUsageModels(details, t),
    suggestionText: getTurnUsageSuggestion(details, t),
  };
}
