/**
 * latestTurnUsage — 跨 Harness（Claude Code / Codex / Pi / ACP 插件引擎）共用的最近一轮明细投影。
 */

import type { TFunction } from 'i18next';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  formatOutputTokenRate,
  formatTurnDuration,
  getTurnUsageSuggestion,
} from '@/lib/turnUsageTooltip';
import { aggregateAssistantTurnUsageDetails } from '@/lib/userTurnUsage';
import {
  formatCompactTokens,
  formatItemizedUsageModelLabel,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import type { QuotaHoverCardTurnUsage } from './QuotaHoverCard';

export interface LatestTurnUsageSummary {
  money?: RegionalMoney;
  costUsd?: number;
  isEstimate?: boolean;
  isUserTurnTotal: boolean;
  details: TurnUsageDetails;
}

function formatTurnUsagePercent(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const percent = Math.min(100, Math.max(0, value * 100));
  if (Math.abs(percent - Math.round(percent)) < 0.05) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatQuotaCacheLine(details: TurnUsageDetails, t: TFunction): string {
  const read = formatCompactTokens(Math.max(0, Math.floor(details.cacheReadTokens)));
  const create = formatCompactTokens(Math.max(0, Math.floor(details.cacheCreateTokens)));
  const rate = formatTurnUsagePercent(details.cacheHitRate);
  const localized = t(rate ? 'usageDetails.cacheLine' : 'usageDetails.cacheLineNoRate', {
    read,
    create,
    rate: rate ?? '',
  });

  // 卡片左列已有“缓存”标题，复用既有 i18n 后去掉重复前缀；中文再收成短标签。
  return localized
    .replace(/^[^:：]+[:：]\s*/, '')
    .replace(/^读取\s/, '读 ')
    .replace(' · 写入 ', ' · 写 ')
    .replace(' · 命中率 ', ' · 命中 ');
}

function quotaTurnModel(details: TurnUsageDetails, t: TFunction): string | null {
  if (details.model) return details.model;
  if (details.models?.length === 1) return details.models[0];
  if (details.models && details.models.length > 1) {
    return t('usageDetails.multipleModels', { count: details.models.length });
  }
  return null;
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
      isUserTurnTotal: Boolean(userTurnMoney || userTurnCostUsd != null),
      details:
        aggregateAssistantTurnUsageDetails(messages as ChatMessage[], message.clientId) ??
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
  const costText = details.userTurnAmounts?.length
    ? details.userTurnAmounts.map(formatTurnCostMoney).join(' + ')
    : summary.money
      ? formatTurnCostMoney(summary.money)
      : summary.costUsd != null
        ? formatTurnCostUsd(summary.costUsd)
        : null;

  return {
    costText,
    costIsEstimate: summary.isEstimate,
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
    model: quotaTurnModel(details, t),
    ...(details.perModelCost
      ? {
          perModelCost: details.perModelCost.map((entry) => ({
            model: formatItemizedUsageModelLabel(entry.model),
            costText: formatTurnCostMoney(entry.money),
          })),
        }
      : {}),
    suggestionText: getTurnUsageSuggestion(details, t),
  };
}
