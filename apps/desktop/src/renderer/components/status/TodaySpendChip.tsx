import { isMiniMaxPlanProvider } from '../../../shared/minimaxPlanUsage';
import { currentCopilotUsage, isCopilotUsageProvider } from '../../../shared/copilotUsage';
import { isKimiCodingProviderView, kimiUsageWindowMinutes } from '../../../shared/kimiCodingUsage';
import { limitingBailianCodingWindow } from '../../../shared/bailianCodingUsage';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import { isVercelGatewayProvider } from '../../../shared/vercelGatewayUsage';
import { currentStepFunPlanBuckets, isStepFunPlanProvider } from '../../../shared/stepFunPlanUsage';
import { isOpenCodeGoProviderView, opencodeGoUsageWindowMinutes } from '../../../shared/opencodeGoUsage';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { CodexResetCredits } from './CodexResetCredits';
import {
  FIVE_HOUR_WINDOW_MINUTES,
  formatCompactTimeUntilReset,
  WEEKLY_WINDOW_MINUTES,
} from '@/lib/compactQuotaCountdown';
import { getModel, isClaudeSubscriptionProvider, isCodexGatewayWireModel, isOpenAiSubscriptionProvider, stripContextWindowSuffix, type AgentKind } from '@cindy/model-providers';
import { providerDisplayNameById } from '@/lib/providerDisplayName';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';

import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { Tip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { summarizeCodexRateLimitReset } from '@cindy/maker-shared/session-controls';

import { cn } from '@/lib/utils';
import { handOffTabFromCard, handOffTabIntoCard } from '@/lib/focusTraversal';
import { TASK_USAGE_ACCOUNT, type UsageAccountLocation } from '@/lib/usageAccountLocation';
import {
  DAILY_SOFT_LIMIT_FACTOR,
  formatCompactMoney,
  formatCompactTokens,
  formatTurnCostMoney,
} from '@/lib/usageFormat';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  isInRightSidebarTerritory,
  registerStatusBarCard,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';
import { useApiKey } from '@/hooks/useApiKey';
import { useClaudeOAuthConnected } from '@/hooks/useClaudeOAuthConnected';
import { useClaudeSessionRoute } from '@/hooks/useClaudeSessionRoute';
import { useSessionUsageMoney, type SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { useSessionTokens } from '@/hooks/useSessionTokens';
import { useUsageCostDetails } from '@/hooks/useUsageCostDetails';
import { attachCapacityNotesToCard, useSubscriptionCapacity } from '@/hooks/useSubscriptionCapacity';
import { codexLimitBucketKey, codexScopedQuotaGroupKey } from '@cindy/maker-shared/codex-usage-buckets';
import { UsageCostDetails } from './UsageCostDetails';
import {
  CollapsibleUsageCostDetails,
  useSessionQuotaInsights,
  type SessionQuotaRoutingContext,
} from './useSessionQuotaInsights';
import { useChatDisplaySnapshot } from '@/components/chat/ChatDisplaySnapshotContext';
import {
  requestCodexAccountRefresh,
  useAccountUsage,
  type RateLimitSnapshot,
} from '@/hooks/useAccountUsage';
import {
  useClaudeAccountUsage,
  type ClaudeAccountUsageSnapshot,
} from '@/hooks/useClaudeAccountUsage';
import { useModelAccessCreditUsageResult } from '@/hooks/useModelAccessCreditUsage';
import { BILLING_CURRENCY, formatBillingAmount, formatOutstandingDebt } from '@/features/billing/money';
import { resolveCreditTotals } from '@/lib/creditPoolTotals';
import {
  requestClaudeSubscriptionRefresh,
  useClaudeSubscriptionUsage,
  type ClaudeSubscriptionUsageSnapshot,
} from '@/hooks/useClaudeSubscriptionUsage';
import {
  requestRemoteClaudeSubscriptionRefresh,
  useRemoteClaudeSubscriptionUsage,
} from '@/hooks/useRemoteClaudeSubscriptionUsage';
import { useRemoteClaudeSessionRoute } from '@/hooks/useRemoteClaudeSessionRoute';
import {
  requestRemoteCodexAccountRefresh,
  requestRemoteXaiSubscriptionRefresh,
  selectRemoteCodexAccountUsage,
  useRemoteClaudeAccountUsage,
  useRemoteCodexAccountUsage,
  useRemoteCodexRefreshState,
  requestRemoteCodexLiveRefresh,
  useRemoteXaiRateLimit,
  useRemoteXaiSubscriptionUsage,
} from '@/hooks/useRemoteDeviceUsage';
import {
  matchScopedWindowForModel,
  type ClaudeUsageWindow,
} from '../../../shared/claudeSubscriptionUsage';
import { useCodexRuntimeRoute } from '@/hooks/useCodexRuntimeRoute';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { isOpenAiApiEndpoint } from '../../../shared/openAiAccountGroup';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useXaiRateLimit } from '@/hooks/useXaiRateLimit';
import {
  requestXaiSubscriptionRefresh,
  useXaiSubscriptionUsage,
  type XaiSubscriptionUsageSnapshot,
} from '@/hooks/useXaiSubscriptionUsage';
import {
  isXaiSubscriptionAlerting,
  isXaiWeeklyUsageCurrent,
} from '../../../shared/xaiSubscriptionUsage';
import { makerChatStore } from '@/lib/makerChatStore';
import { findLatestTurnUsageSummary, toQuotaHoverCardTurnUsage, type LatestTurnUsageSummary } from './latestTurnUsage';
import { isSessionSubscriptionEstimate } from '../../../shared/turnEstimateAmounts';
import {
  DEFAULT_USAGE_CURRENCY,
  gatewayMoney,
  type RegionalMoney,
} from '../../../shared/regionalMoney';
import { CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX } from '../../../shared/subscriptionModels';
import {
  RESET_PENDING_MAX_MS,
  computeCountdownTickDelayMs,
  useQuotaResetRollup,
  type ChipWindowSlot,
} from './quotaResetRollup';
import {
  QuotaHoverCard,
  QUOTA_STALE_AFTER_MS,
  type QuotaHoverCardSessionUsage,
} from './QuotaHoverCard';
import { QuotaResetConfetti } from './QuotaResetConfetti';
import { quotaFullCelebrations } from './quotaFullCelebrations';
import {
  buildClaudeUsageCard,
  buildCommandCodeUsageCard,
  COMMAND_CODE_WINDOW_LABELS,
  buildCodexUsageCard,
  buildDeepSeekUsageCard,
  buildXaiUsageCard,
  buildZhipuUsageCard,
  buildKimiUsageCard,
  buildOpenCodeGoUsageCard,
  buildStepFunPlanUsageCard,
  buildMiniMaxPlanUsageCard,
  miniMaxPlanWindowTitle,
  buildCopilotUsageCard,
  formatQuotaResetDuration,
  buildMimoTokenPlanUsageCard,
  buildBailianPersonalUsageCard,
  buildQianfanPersonalUsageCard,
  buildBailianCodingUsageCard,
  buildVercelGatewayUsageCard,
  formatDeepSeekBalanceAmount,
  type UsageCardAccount,
} from './usageCardModel';
import { isCommandCodeProviderView } from '../../../shared/commandCodeUsage';
import { useProviderAccountUsage } from '@/hooks/useProviderAccountUsage';
import {
  getProviderAccountUsageDashboardUrlView,
  isBailianPersonalProviderView,
  isQianfanPersonalProviderView,
  isBailianCodingProviderView,
  isMimoTokenPlanProviderView,
  hasDeepSeekOfficialRouteView,
  isZhipuCodingPlanProviderView,
} from '@/lib/providerAccountUsageView';
import { type ProviderAccountUsageSnapshot, type ZhipuCodingPlanQuotaSnapshot } from '../../../shared/providerAccountUsage';
import {
  quotaLevelFromRemaining,
  quotaLevelFromSeverity,
  quotaLevelFromUsed,
  strongerQuotaLevel,
  type QuotaLevel,
} from '@cindy/maker-shared/quota-level';
import { computeWeightedQuotaPool, quotaPoolWindowsFromCodexBucket, type WeightedQuotaPoolResult } from '@cindy/maker-shared/quota-pool-math';
import { QUOTA_TEXT_COLOR_CLASSES } from './QuotaBar';
import { MixedBalanceHeader, mixedBalanceSections, mixedBalanceSegments } from './MixedBalanceCard';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { creditsBackupOf, creditsBackupText } from '@/features/model-groups/creditsBackup';
import {
  sessionAccountCodexPayload,
  sessionAccountDisplay,
  useSessionSubscriptionAccount,
  sessionSubscriptionPoolProvider,
} from '../new-chat/SessionSubscriptionAccount';

const CODEX_USAGE_DASHBOARD_URL = 'https://chatgpt.com/settings/usage';
const XAI_USAGE_DASHBOARD_URL = 'https://grok.com';
const CLAUDE_USAGE_DASHBOARD_URL = 'https://claude.ai/settings/usage';

type MetricKey = 'daily' | 'monthly' | 'credit' | 'session';
const PRIMARY_GATEWAY_METRICS: readonly MetricKey[] = ['daily', 'credit', 'session'];
const DEFAULT_MONEY_SYMBOL = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';
const DEFAULT_MONEY_PLACEHOLDER = `${DEFAULT_MONEY_SYMBOL}—`;

interface MetricSlot {
  label: string;
  available: boolean;
}

function computeMetricSlots(
  claudeQuota: ClaudeAccountUsageSnapshot | null,
  balanceLabel: string | null,
  sessionLabel: string | null,
  t: TFunction,
): Record<MetricKey, MetricSlot> {
  const slots: Record<MetricKey, MetricSlot> = {
    daily: {
      label: t('todaySpend.dailyLimitLabel', {
        spend: DEFAULT_MONEY_PLACEHOLDER,
        limit: DEFAULT_MONEY_PLACEHOLDER,
      }),
      available: false,
    },
    monthly: {
      label: t('todaySpend.monthlyLimitLabel', {
        spend: DEFAULT_MONEY_PLACEHOLDER,
        limit: DEFAULT_MONEY_PLACEHOLDER,
      }),
      available: false,
    },
    credit: {
      label: balanceLabel ?? '',
      available: balanceLabel !== null,
    },
    session: {
      label: t('todaySpend.sessionCostLabel', { cost: DEFAULT_MONEY_PLACEHOLDER }),
      available: false,
    },
  };

  if (claudeQuota && claudeQuota.maxBudget > 0) {
    slots.monthly = {
      label: t('todaySpend.monthlyLimitLabel', {
        spend: formatCompactMoney(gatewayMoney(claudeQuota.spend, claudeQuota.currency)),
        limit: formatCompactMoney(gatewayMoney(claudeQuota.maxBudget, claudeQuota.currency)),
      }),
      available: true,
    };
    if (claudeQuota.dailyLimitEnabled !== false && typeof claudeQuota.todaySpend === 'number') {
      const softLimit = (claudeQuota.maxBudget / 30) * DAILY_SOFT_LIMIT_FACTOR;
      slots.daily = {
        label: t('todaySpend.dailyLimitLabel', {
          spend: formatCompactMoney(gatewayMoney(claudeQuota.todaySpend, claudeQuota.currency)),
          limit: formatCompactMoney(gatewayMoney(softLimit, claudeQuota.currency)),
        }),
        available: true,
      };
    }
  }

  if (sessionLabel) {
    slots.session = {
      label: sessionLabel,
      available: true,
    };
  }

  return slots;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function formatPercent(value: number): string {
  const clamped = clampPercent(value);
  if (Math.abs(clamped - Math.round(clamped)) < 0.05) return `${Math.round(clamped)}%`;
  return `${clamped.toFixed(1).replace(/\.0$/, '')}%`;
}

function toEpochMs(epochSeconds: number | null | undefined): number | null {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  return epochSeconds * 1000;
}

interface ChipWindowSegment extends ChipWindowSlot {
  expiresAtMs?: number;
  label: string;
  resetPending: boolean;
  level: QuotaLevel;
}

function claudeWindowLevel(window: { utilization?: number | null; severity?: string | null }): QuotaLevel {
  const used = typeof window.utilization === 'number' ? quotaLevelFromUsed(clampPercent(window.utilization)) : 'normal';
  return strongerQuotaLevel(used, quotaLevelFromSeverity(window.severity));
}

function isResetPending(resetsAtMs: number | null, nowMs: number): boolean {
  return (
    typeof resetsAtMs === 'number' &&
    resetsAtMs <= nowMs &&
    nowMs - resetsAtMs < RESET_PENDING_MAX_MS
  );
}

function formatWindowLabel(
  window: RateLimitSnapshot['primary'],
  fallback: string,
  t: TFunction,
  nowMs: number,
  options?: { preferResetCountdown?: boolean },
): string {
  if (options?.preferResetCountdown) {
    const countdown = formatCompactTimeUntilReset(
      window?.resetsAt,
      nowMs,
      t,
      window?.windowMinutes,
    );
    if (countdown !== null) return countdown;
  }

  const minutes = window?.windowMinutes;
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
    return fallback;
  }
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    if (options?.preferResetCountdown || days < 7) {
      return t('todaySpend.codex.daysWindow', { days });
    }
  }
  if (minutes >= 7 * 24 * 60) return t('todaySpend.codex.weekWindow');
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

function toCodexChipWindow(
  slotKey: 'primary' | 'secondary',
  window: RateLimitSnapshot['primary'],
  t: TFunction,
  nowMs: number,
): ChipWindowSegment | null {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
    return null;
  }
  const resetsAtMs = toEpochMs(window.resetsAt);
  return {
    key: `codex-${slotKey}:${window.windowMinutes ?? 'na'}`,
    label: formatWindowLabel(window, t('todaySpend.codex.limitWindow'), t, nowMs, {
      preferResetCountdown: true,
    }),
    remainingPercent: 100 - clampPercent(window.usedPercent),
    resetsAtMs,
    resetPending: isResetPending(resetsAtMs, nowMs),
    level: quotaLevelFromUsed(clampPercent(window.usedPercent)),
  };
}

function getCodexChipWindows(
  snapshot: RateLimitSnapshot | null,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment[] {
  if (!snapshot) return [];
  return [
    toCodexChipWindow('primary', snapshot.primary, t, nowMs),
    toCodexChipWindow('secondary', snapshot.secondary, t, nowMs),
  ]
    .filter((v): v is ChipWindowSegment => Boolean(v))
    .map((window) => ({
      ...window,
      key: JSON.stringify([
        window.key,
        snapshot.accountId ?? null,
        snapshot.source ?? null,
        snapshot.limitId ?? null,
      ]),
    }));
}

function getGatewayChipSegments(slots: Record<MetricKey, MetricSlot>): string[] {
  return PRIMARY_GATEWAY_METRICS.filter((key) => slots[key].available).map(
    (key) => slots[key].label,
  );
}

function hasPositiveSessionTokens(sessionTokens: number | null): boolean {
  return typeof sessionTokens === 'number' && Number.isFinite(sessionTokens) && sessionTokens > 0;
}

function getCodexApiEmptyState(
  latestTurnUsage: LatestTurnUsageSummary | null,
): 'no-usage' | 'unavailable' {
  return latestTurnUsage ? 'unavailable' : 'no-usage';
}

function isClaudeSessionRejected(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId: string | null | undefined,
): boolean {
  if (snapshot?.rateLimitStatus?.trim().toLowerCase() !== 'rejected') return false;
  if (snapshot.representativeClaim === 'five_hour' || snapshot.representativeClaim === 'seven_day') return true;
  const exhausted = (window: ClaudeUsageWindow | null | undefined) =>
    !!window && Number.isFinite(window.utilization) && window.utilization >= 100;
  const scoped = matchScopedWindowForModel(snapshot.scoped, modelId);
  if ([snapshot.fiveHour, snapshot.sevenDay, scoped].some(exhausted)) return true;
  return !snapshot.scoped?.some(exhausted);
}

function resolveClaudeWeeklyWindow(
  snapshot: ClaudeSubscriptionUsageSnapshot,
  modelId: string | null | undefined,
  t: TFunction,
): { label: string; window: ClaudeUsageWindow; modelDisplayName?: string } | null {
  const scoped = matchScopedWindowForModel(snapshot.scoped, modelId);
  if (scoped) {
    return {
      label: t('todaySpend.claude.modelWeeklyLabel', { model: scoped.modelDisplayName }),
      window: scoped,
      modelDisplayName: scoped.modelDisplayName,
    };
  }
  if (snapshot.sevenDay) {
    return { label: t('todaySpend.claude.weeklyLabel'), window: snapshot.sevenDay };
  }
  return null;
}

function getClaudeChipWindows(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId: string | null | undefined,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment[] {
  if (!snapshot) return [];
  const windows: ChipWindowSegment[] = [];
  const fiveHour = snapshot.fiveHour;
  if (
    fiveHour &&
    typeof fiveHour.utilization === 'number' &&
    Number.isFinite(fiveHour.utilization)
  ) {
    const countdown = formatCompactTimeUntilReset(
      fiveHour.resetsAt,
      nowMs,
      t,
      FIVE_HOUR_WINDOW_MINUTES,
    );
    const resetsAtMs = toEpochMs(fiveHour.resetsAt);
    windows.push({
      key: 'claude-5h',
      label: countdown ?? '5h',
      remainingPercent: 100 - clampPercent(fiveHour.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      level: claudeWindowLevel(fiveHour),
    });
  }
  const weekly = resolveClaudeWeeklyWindow(snapshot, modelId, t);
  if (
    weekly &&
    typeof weekly.window.utilization === 'number' &&
    Number.isFinite(weekly.window.utilization)
  ) {
    const countdown = formatCompactTimeUntilReset(
      weekly.window.resetsAt,
      nowMs,
      t,
      WEEKLY_WINDOW_MINUTES,
    );
    const label = countdown
      ? weekly.modelDisplayName
        ? `${weekly.modelDisplayName} ${countdown}`
        : countdown
      : weekly.label;
    const resetsAtMs = toEpochMs(weekly.window.resetsAt);
    windows.push({
      key: weekly.modelDisplayName
        ? `claude-weekly:${weekly.modelDisplayName}`
        : 'claude-weekly:total',
      label,
      remainingPercent: 100 - clampPercent(weekly.window.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      level: claudeWindowLevel(weekly.window),
    });
  }
  const totalWeek = snapshot.sevenDay;
  if (
    weekly?.modelDisplayName && totalWeek && Number.isFinite(totalWeek.utilization)
    && claudeWindowLevel(totalWeek) !== 'normal'
  ) {
    const resetsAtMs = toEpochMs(totalWeek.resetsAt);
    windows.push({
      key: 'claude-weekly:total',
      label: t('todaySpend.claude.totalWeeklyLabel'),
      remainingPercent: 100 - clampPercent(totalWeek.utilization),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      level: claudeWindowLevel(totalWeek),
    });
  }
  return windows.map((window) => ({
    ...window,
    key: JSON.stringify([window.key, snapshot.accountFingerprint ?? null]),
  }));
}

function getZhipuChipWindows(
  snapshot: ZhipuCodingPlanQuotaSnapshot | null,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment[] {
  if (!snapshot) return [];
  const windows: ChipWindowSegment[] = [];
  const push = (
    key: string,
    window: { usedPercent: number; resetsAt: number | null } | null,
    fallbackLabel: string,
    windowMinutes: number,
  ) => {
    if (!window || !Number.isFinite(window.usedPercent)) return;
    const resetsAtMs =
      typeof window.resetsAt === 'number' && window.resetsAt > 0 ? window.resetsAt : null;
    const countdown = formatCompactTimeUntilReset(
      resetsAtMs != null ? resetsAtMs / 1000 : null,
      nowMs,
      t,
      windowMinutes,
    );
    const remainingPercent = 100 - clampPercent(window.usedPercent);
    windows.push({
      key,
      label: countdown ?? fallbackLabel,
      remainingPercent,
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      level: quotaLevelFromRemaining(remainingPercent),
    });
  };
  push('zhipu-5h', snapshot.fiveHour, '5h', FIVE_HOUR_WINDOW_MINUTES);
  push('zhipu-weekly', snapshot.weekly, t('quotaCard.weeklyLabel'), WEEKLY_WINDOW_MINUTES);
  return windows;
}

function formatSessionAmounts(amounts: RegionalMoney[] | undefined, fallback: RegionalMoney): string {
  return (amounts?.length ? amounts : [fallback]).map(money =>
    money.kind === 'actual-cost' && money.approximate ? `≈${formatTurnCostMoney(money)}` : formatTurnCostMoney(money),
  ).join(' + ');
}

function toQuotaHoverCardSessionUsage(
  sessionUsage: SessionUsageMoney,
  sessionTokens: number | null,
  cacheHitRateText: string | null,
): QuotaHoverCardSessionUsage | null {
  const { actualMoney, estimatedValueMoney, totalMoney } = sessionUsage;
  if (
    !actualMoney?.amount &&
    !estimatedValueMoney?.amount &&
    !hasPositiveSessionTokens(sessionTokens)
  )
    return null;

  return {
    costText: totalMoney?.amount ? formatTurnCostMoney(totalMoney) : null,
    cacheHitRateText,
    tokensText: hasPositiveSessionTokens(sessionTokens)
      ? formatCompactTokens(Math.floor(sessionTokens!))
      : null,
    costIsEstimate:
      totalMoney?.kind === 'value-estimate' ||
      Boolean(!actualMoney?.amount && estimatedValueMoney?.amount),
    costIsSubscriptionValue: isSessionSubscriptionEstimate(sessionUsage),
    ...(actualMoney?.amount ? { actualCostText: formatSessionAmounts(sessionUsage.actualAmounts, actualMoney) } : {}),
    ...(estimatedValueMoney?.amount
      ? { estimatedValueText: formatSessionAmounts(sessionUsage.estimatedAmounts, estimatedValueMoney) }
      : {}),
  };
}

function useLatestTurnUsageSummary(sessionId: string | undefined): LatestTurnUsageSummary | null {
  const displaySnapshot = useChatDisplaySnapshot(sessionId);
  const displaySummary = React.useMemo(
    () => (displaySnapshot ? findLatestTurnUsageSummary(displaySnapshot.messages) : null),
    [displaySnapshot],
  );
  const [summary, setSummary] = React.useState<LatestTurnUsageSummary | null>(() => {
    if (!sessionId) return null;
    return findLatestTurnUsageSummary(makerChatStore.getSnapshot(sessionId).messages);
  });

  React.useEffect(() => {
    if (displaySnapshot) return undefined;
    if (!sessionId) {
      setSummary(null);
      return undefined;
    }
    const update = () => {
      setSummary(findLatestTurnUsageSummary(makerChatStore.getSnapshot(sessionId).messages));
    };
    update();
    return makerChatStore.subscribe(sessionId, update);
  }, [displaySnapshot, sessionId]);

  return displaySnapshot ? displaySummary : summary;
}

function getXaiChipWindows(
  snapshot: XaiSubscriptionUsageSnapshot | null,
  t: TFunction,
  nowMs: number,
): ChipWindowSegment[] {
  if (!isXaiWeeklyUsageCurrent(snapshot, nowMs) || !snapshot) return [];
  const used = snapshot.creditUsagePercent ?? 0;
  const countdown = formatCompactTimeUntilReset(snapshot.resetsAt ?? undefined, nowMs, t);
  const resetsAtMs = toEpochMs(snapshot.resetsAt ?? undefined);
  return [
    {
      key: JSON.stringify(['xai-weekly', snapshot.accountFingerprint ?? null]),
      label: countdown ?? t('todaySpend.xai.weeklyLabel'),
      remainingPercent: 100 - clampPercent(used),
      resetsAtMs,
      resetPending: isResetPending(resetsAtMs, nowMs),
      level: quotaLevelFromUsed(clampPercent(used)),
    },
  ];
}

const REMAINING_PLACEHOLDER = '\uE000';

function interpolateRemaining(text: string, remaining: React.ReactNode): React.ReactNode {
  const index = text.indexOf(REMAINING_PLACEHOLDER);
  if (index < 0) return text;
  return (
    <>
      {text.slice(0, index)}
      {remaining}
      {text.slice(index + REMAINING_PLACEHOLDER.length)}
    </>
  );
}

function formatDeepSeekBalanceSegment(
  snapshot: ProviderAccountUsageSnapshot | null,
  t: TFunction,
  locale?: string,
): string | null {
  if (!snapshot || snapshot.kind !== 'deepseek-balance') return null;
  const line = snapshot.balances[0];
  if (!line) return null;
  let balance = `${line.totalBalance} ${line.currency}`;
  try {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: line.currency,
      maximumFractionDigits: 2,
    });
    balance = (formatter.format as unknown as (input: string) => string)(line.totalBalance);
  } catch {
  }
  return t('providerAccountUsage.deepSeek.chipBalance', { balance });
}

function formatVercelBalanceSegment(
  snapshot: ProviderAccountUsageSnapshot | null,
  t: TFunction,
  locale?: string,
): string | null {
  if (!snapshot || snapshot.kind !== 'vercel-gateway-credits') return null;
  return t('providerAccountUsage.vercel.balance', {
    amount: formatDeepSeekBalanceAmount(snapshot.balance, 'USD', locale),
  });
}

function renderSegmentedLabel(segments: React.ReactNode[], wrap = false): React.ReactNode {
  if (wrap) return (
    <span className="flex min-w-0 max-w-full overflow-x-clip">
      <span className="-mr-[17px] flex min-w-0 flex-wrap items-center justify-end gap-y-1">
        {segments.map((seg, i) => (
          <span key={i} className="inline-flex min-h-5 items-center whitespace-nowrap tabular-nums">
            {seg}
            <span aria-hidden="true" className="mx-2 inline-block h-3 w-px shrink-0 bg-current opacity-30" />
          </span>
        ))}
      </span>
    </span>
  );
  return segments.map((seg, i) => (
    <React.Fragment key={i}>
      {i > 0 && (
        <span aria-hidden="true" className="mx-2 inline-block h-3 w-px bg-current opacity-30" />
      )}
      <span className="tabular-nums">{seg}</span>
    </React.Fragment>
  ));
}

interface TodaySpendChipProps {
  vendorKey?: 'cc' | 'codex' | 'pi';
  modelId?: string | null;
  providerId?: string | null;
  sessionId?: string;
  sessionInitialMoney?: RegionalMoney | null;
  sessionInitialCostUsd?: number | null;
  sessionInitialUsdApproximate?: boolean;
  sessionInitialTokens?: number | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  usageAccount?: UsageAccountLocation;
  mixedBalance?: RouteBalance | null;
  modelName?: string | null;
  routingContext?: SessionQuotaRoutingContext | null;
  visible?: boolean;
}

export function TodaySpendChip({
  vendorKey = 'cc',
  modelId,
  modelName = null,
  providerId,
  sessionId,
  sessionInitialMoney,
  sessionInitialCostUsd,
  sessionInitialUsdApproximate,
  sessionInitialTokens,
  remoteHostId,
  deviceLinkDeviceId,
  usageAccount = TASK_USAGE_ACCOUNT,
  mixedBalance = null,
  routingContext = null,
  visible = true,
}: TodaySpendChipProps) {
  const { t, i18n } = useTranslation();
  const mixed = mixedBalance && mixedBalance.left != null ? mixedBalance : null;
  const formatterLocale = i18n.resolvedLanguage ?? i18n.language;
  const accountDeviceId =
    usageAccount.kind === 'device'
      ? usageAccount.deviceId
      : usageAccount.kind === 'task'
        ? (deviceLinkDeviceId ?? null)
        : null;
  const accountUnreadable = usageAccount.kind === 'unreadable';
  const isDeviceLinkRemote = Boolean(accountDeviceId) || accountUnreadable;
  const { authInjection: codexAuthInjection } = useCodexRuntimeRoute({
    enabled: vendorKey === 'codex' && !isDeviceLinkRemote,
    refreshKey: sessionId,
  });
  const isRemoteClaudeSession = vendorKey === 'cc' && Boolean(remoteHostId);
  const isDefaultRouteClaudeSession =
    vendorKey === 'cc' && !isRemoteClaudeSession && !isDeviceLinkRemote && providerId == null;
  const { hasSavedKey: hasGatewayKey, isReconciling: gatewayKeyReconciling } = useApiKey();
  const claudeOAuthConnected = useClaudeOAuthConnected(isDefaultRouteClaudeSession);
  const observedClaudeRoute = useClaudeSessionRoute(sessionId, isDefaultRouteClaudeSession);
  const implicitClaudeBinding = useSessionSubscriptionAccount(
    null, null, isDefaultRouteClaudeSession && observedClaudeRoute !== 'gateway',
  );
  const implicitClaudeAccount = implicitClaudeBinding?.providerId === 'anthropic'
    ? implicitClaudeBinding : null;
  const hasImplicitClaudeBinding = implicitClaudeAccount?.state === 'bound';
  const ccBillingFormPending =
    isDefaultRouteClaudeSession && !hasImplicitClaudeBinding &&
    observedClaudeRoute == null &&
    (gatewayKeyReconciling || (!hasGatewayKey && claudeOAuthConnected == null));
  const { providers: localQuotaProviders, loading: localQuotaLoading, error: localQuotaError } = useProviders();
  const { providers: deviceQuotaProviders, loading: deviceQuotaLoading, error: deviceQuotaError } = useDeviceProviders(accountDeviceId ?? undefined);
  const quotaProviders = isDeviceLinkRemote ? deviceQuotaProviders : localQuotaProviders;
  const selectedQuotaProvider = quotaProviders.find((provider) => provider.id === providerId);
  const isClaudeAccount =
    providerId === 'anthropic' || selectedQuotaProvider?.auth?.native === 'claude' ||
    isClaudeSubscriptionProvider(selectedQuotaProvider);
  const isXaiAccount = providerId === 'xai' || selectedQuotaProvider?.auth?.native === 'xai';
  const isDeviceLinkRemoteBridgeModel =
    typeof modelId === 'string' &&
    (modelId.startsWith(CHATGPT_MODEL_PREFIX) || modelId.startsWith(XAI_MODEL_PREFIX));
  const remoteClaudeRoute = useRemoteClaudeSessionRoute(
    isDeviceLinkRemote && vendorKey === 'cc' && providerId == null && !isDeviceLinkRemoteBridgeModel
      ? accountDeviceId
      : null,
    sessionId,
  );
  const isDeviceLinkRemoteClaudeSubscription =
    isDeviceLinkRemote &&
    (vendorKey === 'cc' || vendorKey === 'pi' || vendorKey === 'codex') &&
    (isClaudeAccount ||
      (vendorKey === 'cc' &&
        providerId == null &&
        !isDeviceLinkRemoteBridgeModel &&
        remoteClaudeRoute === 'subscription'));
  const isClaudeSubscription =
    isDeviceLinkRemoteClaudeSubscription ||
    (!isDeviceLinkRemote &&
      ((vendorKey === 'cc' &&
        !isRemoteClaudeSession &&
        (isClaudeAccount ||
          (providerId == null &&
            (hasImplicitClaudeBinding || (observedClaudeRoute != null
              ? observedClaudeRoute === 'subscription'
              : !gatewayKeyReconciling && !hasGatewayKey && claudeOAuthConnected === true))))) ||
        ((vendorKey === 'pi' || vendorKey === 'codex') && !remoteHostId && isClaudeAccount)));
  const isOpenAiAccount =
    providerId === 'openai' || isOpenAiSubscriptionProvider(selectedQuotaProvider);
  const isChatgptBridge =
    (vendorKey === 'cc' || vendorKey === 'pi') &&
    (providerId == null || isOpenAiAccount) &&
    typeof modelId === 'string' &&
    modelId.startsWith(CHATGPT_MODEL_PREFIX);
  const isXaiPrefixedModel = typeof modelId === 'string' && modelId.startsWith(XAI_MODEL_PREFIX);
  const isXaiBridge =
    (vendorKey === 'cc' || vendorKey === 'pi') &&
    (isXaiAccount || (providerId == null && isXaiPrefixedModel));
  const isSubscriptionBridge = isChatgptBridge || isXaiBridge;
  const isRemoteCodexSession = vendorKey === 'codex' && Boolean(remoteHostId);
  const isCodexBudgetModel = typeof modelId === 'string' && isCodexGatewayWireModel(modelId);
  const isCodexGatewayBudgetModel =
    isCodexBudgetModel && (providerId == null || providerId === 'xd');
  const isCodexXaiProvider =
    vendorKey === 'codex' && (isXaiAccount || (providerId == null && isXaiPrefixedModel));
  const implicitCodexAccount = useSessionSubscriptionAccount(null, accountDeviceId,
    !accountUnreadable && vendorKey === 'codex' && providerId == null &&
    !remoteHostId && !isCodexXaiProvider && !isCodexGatewayBudgetModel &&
    sessionSubscriptionPoolProvider('codex', providerId, remoteHostId, undefined, true, {
      modelId, providers: quotaProviders,
      catalogReady: isDeviceLinkRemote
        ? !deviceQuotaLoading && !deviceQuotaError
        : !localQuotaLoading && !localQuotaError,
    }) === 'openai');
  const explicitTaskAccount = useSessionSubscriptionAccount(accountUnreadable ? null : providerId, accountDeviceId);
  const sessionAccount = implicitCodexAccount ?? explicitTaskAccount;
  const codexMemberKind = vendorKey === 'codex' && sessionAccount?.providerId === 'openai' && sessionAccount.state === 'bound'
    ? sessionAccount.account.kind : undefined;
  const explicitCodexRoute = selectedQuotaProvider?.routing?.codex;
  const explicitCodexModel = selectedQuotaProvider?.models?.codex?.find(model => model.id === modelId);
  const hasCodexApiKey = codexMemberKind === 'apiKey' ||
    (vendorKey === 'codex' && !remoteHostId && !accountUnreadable && Boolean(providerId) && providerId !== 'xd' &&
      (isDeviceLinkRemote ? !deviceQuotaLoading && !deviceQuotaError : !localQuotaLoading && !localQuotaError) &&
      selectedQuotaProvider?.connected === true && selectedQuotaProvider.auth?.method === 'apiKey' &&
      explicitCodexRoute?.authStrategy === 'api-key-header' && !explicitCodexRoute.disabled &&
      (!modelId || (explicitCodexModel && !explicitCodexModel.interfaceUnavailable)) &&
      !selectedQuotaProvider.subscriptionAccountPool && !selectedQuotaProvider.subscriptionPool &&
      !selectedQuotaProvider.subscriptionPoolAlias && !sessionAccount);
  const hasImplicitCodexBinding = implicitCodexAccount?.state === 'bound';
  const isDeviceLinkRemoteCodexOauth =
    isDeviceLinkRemote &&
    vendorKey === 'codex' &&
    !isCodexXaiProvider &&
    !isCodexGatewayBudgetModel &&
    (providerId == null || isOpenAiAccount);
  const isCodexOauth =
    vendorKey === 'codex' &&
    !isCodexXaiProvider &&
    codexMemberKind !== 'apiKey' &&
    (codexMemberKind === 'subscription' || isRemoteCodexSession ||
      isDeviceLinkRemoteCodexOauth ||
      (!isCodexGatewayBudgetModel &&
        (isOpenAiAccount || (providerId == null && (hasImplicitCodexBinding || codexAuthInjection === 'oauth-bearer')))));
  const isCodexSubscription = isCodexOauth || isCodexXaiProvider;
  const isCodexApi = vendorKey === 'codex' && !isCodexSubscription;
  const isPiGateway =
    vendorKey === 'pi' &&
    !remoteHostId &&
    !isDeviceLinkRemote &&
    (providerId == null || providerId === 'xd') &&
    !isClaudeSubscription &&
    !isChatgptBridge &&
    !isXaiBridge;
  const usesCodexQuotaForm = isCodexOauth || isChatgptBridge;
  const wrapCodexQuota = usesCodexQuotaForm && !mixed;
  const usesXaiQuotaForm = isCodexXaiProvider || isXaiBridge;
  const codexFamilyQuotaForm = usesCodexQuotaForm || isCodexXaiProvider;
  const isAnyRemoteSession = Boolean(remoteHostId) || isDeviceLinkRemote;
  const providerAccountAgent: AgentKind | undefined =
    vendorKey === 'cc'
      ? 'claude-code'
      : vendorKey === 'codex'
        ? 'codex'
        : vendorKey === 'pi'
          ? 'pi'
          : undefined;
  const usesCommandCodeForm = !isAnyRemoteSession && !!providerAccountAgent
    && isCommandCodeProviderView(selectedQuotaProvider, providerAccountAgent);
  const usesStepFunPlanForm = !isAnyRemoteSession && !!providerAccountAgent && isStepFunPlanProvider(selectedQuotaProvider, providerAccountAgent);
  const usesDeepSeekAccountForm =
    !usesCommandCodeForm && !usesStepFunPlanForm && !isAnyRemoteSession && Boolean(hasDeepSeekOfficialRouteView(selectedQuotaProvider));
  const usesZhipuCodingPlanForm =
    !usesCommandCodeForm && !usesStepFunPlanForm && !isAnyRemoteSession && Boolean(isZhipuCodingPlanProviderView(selectedQuotaProvider));
  const usesKimiCodingForm = !usesCommandCodeForm && !usesStepFunPlanForm && !remoteHostId && !accountUnreadable && isKimiCodingProviderView(selectedQuotaProvider);
  const usesOpenCodeGoForm = !usesCommandCodeForm && !usesStepFunPlanForm && !remoteHostId && !accountUnreadable && isOpenCodeGoProviderView(selectedQuotaProvider);
  const usesBailianPersonalForm = !usesStepFunPlanForm && !isAnyRemoteSession && !!providerAccountAgent && isBailianPersonalProviderView(selectedQuotaProvider, providerAccountAgent);
  const usesBailianCodingForm = !usesStepFunPlanForm && !isAnyRemoteSession && !!providerAccountAgent && isBailianCodingProviderView(selectedQuotaProvider, providerAccountAgent);
  const usesMimoTokenPlanForm = !usesStepFunPlanForm && !isAnyRemoteSession && !!providerAccountAgent && Boolean(isMimoTokenPlanProviderView(selectedQuotaProvider, providerAccountAgent));
  const usesVercelGatewayForm = !isAnyRemoteSession && !remoteHostId && !!providerAccountAgent
    && isVercelGatewayProvider(selectedQuotaProvider, providerAccountAgent);
  const canReadMiniMaxPlan = !isAnyRemoteSession && !!providerAccountAgent
    && isMiniMaxPlanProvider(selectedQuotaProvider, providerAccountAgent);
  const usesQianfanPersonalForm = !isAnyRemoteSession && !!providerAccountAgent && isQianfanPersonalProviderView(selectedQuotaProvider, providerAccountAgent);
  const usesCopilotUsageForm = !isAnyRemoteSession && !!providerAccountAgent && isCopilotUsageProvider(selectedQuotaProvider, providerAccountAgent);
  const usesExistingProviderAccountForm = usesQianfanPersonalForm || usesCopilotUsageForm || usesStepFunPlanForm || usesBailianPersonalForm || usesBailianCodingForm || usesMimoTokenPlanForm || usesVercelGatewayForm || usesDeepSeekAccountForm || usesZhipuCodingPlanForm || usesKimiCodingForm || usesOpenCodeGoForm;
  const usesOtherProviderAccountForm = usesExistingProviderAccountForm || usesCommandCodeForm;
  const providerAccountUsage = useProviderAccountUsage(
    (usesOtherProviderAccountForm || canReadMiniMaxPlan) && providerAccountAgent ? selectedQuotaProvider : undefined,
    providerAccountAgent,
    usesKimiCodingForm || usesOpenCodeGoForm ? accountDeviceId : null,
  );
  const usesMiniMaxPlanForm = canReadMiniMaxPlan && providerAccountUsage.result?.status !== 'unsupported';
  const usesProviderAccountUsageForm = usesOtherProviderAccountForm || usesMiniMaxPlanForm;
  const providerAccountSnapshot =
    providerAccountUsage.result?.status === 'ready' ? providerAccountUsage.result.snapshot : null;
  const isClaudeGateway =
    vendorKey === 'cc' &&
    !isAnyRemoteSession &&
    !isSubscriptionBridge &&
    !ccBillingFormPending && !hasImplicitClaudeBinding &&
    (providerId === 'xd' ||
      (providerId == null &&
        (observedClaudeRoute != null
          ? observedClaudeRoute === 'gateway'
          : !gatewayKeyReconciling && hasGatewayKey)));
  const isCodexGateway =
    vendorKey === 'codex' &&
    !isAnyRemoteSession &&
    !isCodexSubscription && codexMemberKind !== 'apiKey' &&
    (providerId === 'xd' ||
      (providerId == null &&
        (codexAuthInjection === 'env-key' ||
          isCodexGatewayBudgetModel ||
          (codexAuthInjection === 'provider-oauth' && hasGatewayKey))));
  const usesGatewayQuota = isClaudeGateway || isCodexGateway || isPiGateway;
  const isDeviceLinkRemoteGateway =
    isDeviceLinkRemote &&
    ((vendorKey === 'cc' &&
      !isSubscriptionBridge &&
      (providerId === 'xd' ||
        (providerId == null &&
          !isDeviceLinkRemoteBridgeModel &&
          remoteClaudeRoute === 'gateway'))) ||
      (vendorKey === 'codex' &&
        !isCodexSubscription &&
        (providerId === 'xd' || isCodexGatewayBudgetModel)) ||
      (vendorKey === 'pi' &&
        !isClaudeSubscription &&
        !isSubscriptionBridge &&
        (providerId == null || providerId === 'xd')));
  const claudeTaskAccount = isClaudeSubscription && !isSubscriptionBridge ? implicitClaudeAccount : null;
  const taskAccount = sessionAccountDisplay(
    claudeTaskAccount?.state === 'unassigned' ? { providerId: 'anthropic', state: 'loading' }
      : claudeTaskAccount ?? (usesCodexQuotaForm || (isClaudeSubscription && !isSubscriptionBridge)
        ? sessionAccount : null),
    t,
  );
  const readsTaskAccountUsage = taskAccount?.replacesUsage === true;
  const hasPerProviderUsageReader =
    !selectedQuotaProvider?.subscriptionPool && !isSourceRouteProviderId(providerId);
  const shouldReadLocalCodexAccountUsage =
    usesCodexQuotaForm && !isAnyRemoteSession && !readsTaskAccountUsage && hasPerProviderUsageReader;
  const sessionUsage = useSessionUsageMoney(sessionId, sessionInitialMoney, sessionInitialCostUsd, sessionInitialUsdApproximate);
  const sessionTokens = useSessionTokens(
    vendorKey === 'pi' ||
      isCodexApi ||
      isCodexSubscription ||
      isSubscriptionBridge ||
      isDeviceLinkRemote ||
      Boolean(deviceLinkDeviceId)
      ? sessionId
      : undefined,
    sessionInitialTokens,
  );
  const localAccountUsage = useAccountUsage(
    sessionId,
    shouldReadLocalCodexAccountUsage ? 'codex' : undefined,
    isChatgptBridge ? 'openai-web' : 'app-server',
    modelId,
    providerId ?? 'openai',
  );
  const remoteCodexDeviceId =
    isDeviceLinkRemote && usesCodexQuotaForm && !readsTaskAccountUsage && hasPerProviderUsageReader
      ? accountDeviceId
      : null;
  const liveRemoteCodex = Boolean(remoteCodexDeviceId && !isChatgptBridge && !isProviderShareAgentDeviceId(remoteCodexDeviceId));
  const remoteCodexAccountPayload = useRemoteCodexAccountUsage(
    remoteCodexDeviceId,
    providerId ?? 'openai',
    { live: liveRemoteCodex, poll: false },
  );
  const remoteCodexRefresh = useRemoteCodexRefreshState(liveRemoteCodex ? remoteCodexDeviceId : null, providerId ?? 'openai');
  const taskAccountCodexPayload = React.useMemo(
    () =>
      readsTaskAccountUsage && usesCodexQuotaForm
        ? sessionAccountCodexPayload(taskAccount?.usage ?? null)
        : null,
    [readsTaskAccountUsage, usesCodexQuotaForm, taskAccount?.usage],
  );
  const accountUsage =
    isDeviceLinkRemote || readsTaskAccountUsage
      ? selectRemoteCodexAccountUsage(
          readsTaskAccountUsage ? taskAccountCodexPayload : remoteCodexAccountPayload,
          isChatgptBridge && !readsTaskAccountUsage ? 'openai-web' : 'app-server',
          readsTaskAccountUsage && isChatgptBridge
            ? modelId?.slice(CHATGPT_MODEL_PREFIX.length)
            : modelId,
        )
      : localAccountUsage;
  const localCodexTaskAccount = isCodexOauth && !isAnyRemoteSession && sessionAccount?.state === 'bound'
    && (sessionAccount.account.status === 'ready' || sessionAccount.account.status === 'limited')
    ? sessionAccount.account : null;
  const taskCredits = creditsBackupOf(localCodexTaskAccount);
  const taskCreditsSnapshot = localCodexTaskAccount?.usage?.codex?.credits;
  const codexQuotaGroupKey = usesCodexQuotaForm ? codexScopedQuotaGroupKey([codexLimitBucketKey(accountUsage)]) : null;
  const {
    snapshot: codexRateLimits,
    refresh: refreshCodexRateLimits,
    failed: codexQuotaReadFailed,
    refreshing: codexQuotaRefreshing,
  } = useCodexRateLimits(
    usesCodexQuotaForm && !isAnyRemoteSession && !readsTaskAccountUsage && hasPerProviderUsageReader,
    providerId ?? 'openai',
  );
  const manualReset = useCodexRateLimitReset(codexRateLimits, refreshCodexRateLimits, providerId ?? 'openai');
  const remoteXaiDeviceId = isDeviceLinkRemote && usesXaiQuotaForm ? accountDeviceId : null;
  const localXaiRateLimit = useXaiRateLimit(
    usesXaiQuotaForm && !isAnyRemoteSession,
    providerId ?? 'xai',
  );
  const remoteXaiRateLimit = useRemoteXaiRateLimit(remoteXaiDeviceId, providerId ?? 'xai');
  const xaiRateLimit = isDeviceLinkRemote ? remoteXaiRateLimit : localXaiRateLimit;
  const localXaiSubscriptionUsage = useXaiSubscriptionUsage(
    usesXaiQuotaForm && !isAnyRemoteSession,
    providerId ?? 'xai',
  );
  const remoteXaiSubscriptionUsage = useRemoteXaiSubscriptionUsage(
    remoteXaiDeviceId,
    providerId ?? 'xai',
  );
  const xaiSubscriptionUsage = isDeviceLinkRemote
    ? remoteXaiSubscriptionUsage
    : localXaiSubscriptionUsage;
  const localClaudeQuota = useClaudeAccountUsage(usesGatewayQuota);
  const remoteClaudeQuota = useRemoteClaudeAccountUsage(
    isDeviceLinkRemoteGateway ? accountDeviceId : null,
  );
  const claudeQuota = isDeviceLinkRemote ? remoteClaudeQuota : localClaudeQuota;
  const { usage: creditUsage, balance, issue: balanceIssue } = useModelAccessCreditUsageResult(
    usesGatewayQuota, { fallbackToBalance: true },
  );
  const creditTotals = React.useMemo(() => resolveCreditTotals(creditUsage), [creditUsage]);
  const localClaudeSubscriptionUsage = useClaudeSubscriptionUsage(
    isClaudeSubscription &&
      !isSubscriptionBridge &&
      !isDeviceLinkRemote &&
      !readsTaskAccountUsage &&
      hasPerProviderUsageReader,
    providerId ?? 'anthropic',
  );
  const remoteClaudeSubscriptionUsage = useRemoteClaudeSubscriptionUsage(
    isDeviceLinkRemoteClaudeSubscription &&
      !isSubscriptionBridge &&
      !readsTaskAccountUsage &&
      hasPerProviderUsageReader
      ? accountDeviceId
      : null,
    providerId ?? 'anthropic',
  );
  const claudeSubscriptionUsage = readsTaskAccountUsage
    ? (taskAccount?.usage?.claude ?? null)
    : isDeviceLinkRemote
      ? remoteClaudeSubscriptionUsage
      : localClaudeSubscriptionUsage;
  const latestTurnUsage = useLatestTurnUsageSummary(sessionId);
  const quotaCardTurnUsage = toQuotaHoverCardTurnUsage(latestTurnUsage, t);
  const [quotaPopoverOpen, setQuotaPopoverOpen] = React.useState(false);
  const refreshRemoteCodex = React.useCallback(() => {
    if (liveRemoteCodex && remoteCodexDeviceId) requestRemoteCodexLiveRefresh(remoteCodexDeviceId, providerId ?? 'openai');
  }, [liveRemoteCodex, remoteCodexDeviceId, providerId]);
  React.useEffect(() => {
    if (quotaPopoverOpen) refreshRemoteCodex();
  }, [quotaPopoverOpen, refreshRemoteCodex]);
  const usageDetails = useUsageCostDetails(sessionId, quotaPopoverOpen);
  const costDetails = usageDetails?.rows;
  const resolvedCurrentProviderId =
    providerId ??
    (usesGatewayQuota || isDeviceLinkRemoteGateway
      ? 'xd'
      : usesCodexQuotaForm
        ? 'openai'
        : usesXaiQuotaForm
          ? 'xai'
          : isClaudeSubscription
            ? 'anthropic'
            : null);
  const effectiveRoutingContext = React.useMemo<SessionQuotaRoutingContext | null>(() => {
    if (!routingContext && quotaProviders.length === 0) return null;
    if (routingContext?.providers?.length && !isDeviceLinkRemote) return routingContext;
    return {
      ...routingContext,
      providers: quotaProviders.length > 0 ? quotaProviders : routingContext?.providers,
    };
  }, [routingContext, quotaProviders, isDeviceLinkRemote]);
  const currentProviderLabel =
    (resolvedCurrentProviderId ? providerDisplayNameById(resolvedCurrentProviderId, quotaProviders, t) : null) ??
    (usesCodexQuotaForm
      ? 'OpenAI'
      : usesXaiQuotaForm
        ? 'xAI'
        : isClaudeSubscription
          ? 'Anthropic'
          : null);
  const selectedQuotaModel =
    quotaPopoverOpen && selectedQuotaProvider?.models && modelId && providerAccountAgent
      ? getModel(selectedQuotaProvider, modelId, providerAccountAgent)
      : undefined;
  const isClaudeFamilySelection = vendorKey === 'cc' && /^(?:opus|sonnet|haiku|fable)$/i.test(
    stripContextWindowSuffix(modelId?.trim() ?? ''),
  );
  const { routingInfo, switchNotice, consumptionSummary, sessionTokenTotal, sessionCacheHitRateText } = useSessionQuotaInsights({
    sessionId,
    enabled: quotaPopoverOpen,
    routingContext: effectiveRoutingContext,
    currentProviderId: resolvedCurrentProviderId,
    currentProviderName: currentProviderLabel,
    currentModelId: modelId,
    currentModelName: modelName,
    currentModelIsDelegated:
      isClaudeFamilySelection || selectedQuotaModel?.opaqueModelId === true || selectedQuotaModel?.discoveredSource?.kind === 'magpie',
    costDetails,
    recordedTaskTokens: usageDetails?.recordedTaskTokens,
    sessionUsage,
    sessionTokens,
  });
  const quotaCardSessionUsage = toQuotaHoverCardSessionUsage(sessionUsage, sessionTokenTotal, sessionCacheHitRateText);
  const capacityProviderId =
    providerId ??
    (usesCodexQuotaForm
      ? 'openai'
      : usesXaiQuotaForm
        ? 'xai'
        : isClaudeSubscription
          ? 'anthropic'
          : null);
  const localSubscriptionCapacity = useSubscriptionCapacity({
    providerId: capacityProviderId,
    sessionId,
    enabled:
      quotaPopoverOpen &&
      !isAnyRemoteSession &&
      !remoteHostId &&
      !mixed &&
      !usesDeepSeekAccountForm &&
      (usesCodexQuotaForm ||
        usesXaiQuotaForm ||
        isClaudeSubscription ||
        usesKimiCodingForm ||
        usesOpenCodeGoForm ||
        usesZhipuCodingPlanForm),
  });
  const [resetListOpen, setResetListOpen] = React.useState(false);
  const [inRightSidebar, setInRightSidebar] = React.useState(false);
  const quotaPopoverOpenTimerRef = React.useRef<number | null>(null);
  const quotaPopoverCloseTimerRef = React.useRef<number | null>(null);
  const quotaPopoverPointerInsideRef = React.useRef(false);
  const quotaPopoverFocusInsideRef = React.useRef(false);
  const quotaPopoverOpenSourceRef = React.useRef<'hover' | 'focus' | null>(null);
  const quotaPopoverFocusTakenRef = React.useRef(false);
  const quotaPopoverRestoringFocusRef = React.useRef(false);
  const visibleRef = React.useRef(visible);
  visibleRef.current = visible;
  const quotaPopoverTriggerRef = React.useRef<HTMLElement>(null);
  const quotaPopoverContentRef = React.useRef<HTMLDivElement>(null);
  const quotaPopoverDashboardButtonRef = React.useRef<HTMLButtonElement>(null);
  const statusCardHandleRef = React.useRef<StatusBarCardHandle | null>(null);
  const setQuotaPopoverFocusTarget = React.useCallback((node: HTMLElement | null) => {
    quotaPopoverTriggerRef.current = node;
  }, []);

  const clearQuotaPopoverOpenTimer = React.useCallback(() => {
    if (quotaPopoverOpenTimerRef.current === null) return;
    window.clearTimeout(quotaPopoverOpenTimerRef.current);
    quotaPopoverOpenTimerRef.current = null;
  }, []);
  const clearQuotaPopoverCloseTimer = React.useCallback(() => {
    if (quotaPopoverCloseTimerRef.current === null) return;
    window.clearTimeout(quotaPopoverCloseTimerRef.current);
    quotaPopoverCloseTimerRef.current = null;
  }, []);
  const keepQuotaPopoverOpen = React.useCallback(() => {
    clearQuotaPopoverOpenTimer();
    clearQuotaPopoverCloseTimer();
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer]);
  const restoreQuotaPopoverFocus = React.useCallback(() => {
    const shouldRestoreFocus = quotaPopoverFocusTakenRef.current;
    quotaPopoverFocusTakenRef.current = false;
    quotaPopoverOpenSourceRef.current = null;
    if (!shouldRestoreFocus || !visibleRef.current) return;
    const activeElement = document.activeElement;
    const focusStillOwned =
      quotaPopoverTriggerRef.current === activeElement ||
      quotaPopoverContentRef.current?.contains(activeElement) === true;
    const focusLostOrDetached =
      activeElement === null || activeElement === document.body || !activeElement.isConnected;
    if (!focusStillOwned && !focusLostOrDetached) return;
    quotaPopoverRestoringFocusRef.current = true;
    quotaPopoverTriggerRef.current?.focus({ preventScroll: true });
    quotaPopoverRestoringFocusRef.current = false;
  }, []);
  const openQuotaPopoverImmediately = React.useCallback(() => {
    if (!visibleRef.current) return;
    keepQuotaPopoverOpen();
    quotaPopoverOpenSourceRef.current = 'focus';
    setWindowLabelNowMs(Date.now());
    setQuotaPopoverOpen(true);
  }, [keepQuotaPopoverOpen]);
  const closeQuotaPopoverImmediately = React.useCallback(() => {
    keepQuotaPopoverOpen();
    setQuotaPopoverOpen(false);
    restoreQuotaPopoverFocus();
  }, [keepQuotaPopoverOpen, restoreQuotaPopoverFocus]);
  const scheduleQuotaPopoverOpen = React.useCallback(() => {
    if (!visibleRef.current) return;
    clearQuotaPopoverCloseTimer();
    clearQuotaPopoverOpenTimer();
    quotaPopoverOpenTimerRef.current = window.setTimeout(() => {
      quotaPopoverOpenTimerRef.current = null;
      if (!visibleRef.current) return;
      quotaPopoverOpenSourceRef.current = 'hover';
      setWindowLabelNowMs(Date.now());
      setQuotaPopoverOpen(true);
    }, STATUS_CARD_HOVER_OPEN_DELAY_MS);
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer]);
  const scheduleQuotaPopoverClose = React.useCallback(() => {
    clearQuotaPopoverOpenTimer();
    clearQuotaPopoverCloseTimer();
    quotaPopoverCloseTimerRef.current = window.setTimeout(() => {
      quotaPopoverCloseTimerRef.current = null;
      setQuotaPopoverOpen(false);
      restoreQuotaPopoverFocus();
    }, STATUS_CARD_HOVER_CLOSE_GRACE_MS);
  }, [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer, restoreQuotaPopoverFocus]);
  const handleQuotaPopoverMouseEnter = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = true;
    keepQuotaPopoverOpen();
  }, [keepQuotaPopoverOpen]);
  const scheduleQuotaPopoverCloseIfOutside = React.useCallback(() => {
    if (quotaPopoverPointerInsideRef.current || quotaPopoverFocusInsideRef.current) return;
    scheduleQuotaPopoverClose();
  }, [scheduleQuotaPopoverClose]);
  const handleQuotaPopoverMouseLeave = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = false;
    scheduleQuotaPopoverCloseIfOutside();
  }, [scheduleQuotaPopoverCloseIfOutside]);
  const handleQuotaPopoverTriggerMouseEnter = React.useCallback(() => {
    quotaPopoverPointerInsideRef.current = true;
    scheduleQuotaPopoverOpen();
  }, [scheduleQuotaPopoverOpen]);

  React.useEffect(() => {
    const handle = registerStatusBarCard('quota', () => {
      keepQuotaPopoverOpen();
      setQuotaPopoverOpen(false);
      restoreQuotaPopoverFocus();
    });
    statusCardHandleRef.current = handle;
    return () => {
      statusCardHandleRef.current = null;
      handle.unregister();
    };
  }, [keepQuotaPopoverOpen, restoreQuotaPopoverFocus]);
  React.useEffect(() => {
    if (!quotaPopoverOpen) {
      statusCardHandleRef.current?.release();
      return;
    }
    statusCardHandleRef.current?.request();
  }, [quotaPopoverOpen]);
  React.useEffect(() => {
    if (visible) return;
    keepQuotaPopoverOpen();
    quotaPopoverPointerInsideRef.current = false;
    quotaPopoverFocusInsideRef.current = false;
    quotaPopoverFocusTakenRef.current = false;
    quotaPopoverOpenSourceRef.current = null;
    setQuotaPopoverOpen(false);
    setResetListOpen(false);
    statusCardHandleRef.current?.release();
  }, [visible, keepQuotaPopoverOpen]);
  React.useLayoutEffect(() => {
    if (visible && (quotaPopoverOpen || resetListOpen)) {
      setInRightSidebar(isInRightSidebarTerritory(quotaPopoverTriggerRef.current ?? chipRef.current));
    }
  }, [visible, quotaPopoverOpen, resetListOpen]);

  const quotaPopoverContextRef = React.useRef({
    identity: JSON.stringify([
      sessionId,
      providerId,
      modelId,
      vendorKey,
      remoteHostId,
      accountDeviceId,
      accountUnreadable,
      usesCodexQuotaForm,
      usesXaiQuotaForm,
      isClaudeSubscription,
      usesGatewayQuota,
    ]),
  });
  React.useLayoutEffect(() => {
    const previousContext = quotaPopoverContextRef.current;
    const identity = JSON.stringify([
      sessionId,
      providerId,
      modelId,
      vendorKey,
      remoteHostId,
      accountDeviceId,
      accountUnreadable,
      usesCodexQuotaForm,
      usesXaiQuotaForm,
      isClaudeSubscription,
      usesGatewayQuota,
    ]);
    const contextInvalidated = previousContext.identity !== identity;
    quotaPopoverContextRef.current = {
      identity,
    };
    if (!contextInvalidated) return;
    setResetListOpen(false);

    quotaPopoverPointerInsideRef.current = false;
    quotaPopoverFocusInsideRef.current = false;
    closeQuotaPopoverImmediately();
  }, [
    closeQuotaPopoverImmediately,
    sessionId,
    providerId,
    modelId,
    vendorKey,
    remoteHostId,
    accountDeviceId,
    accountUnreadable,
    usesCodexQuotaForm,
    usesXaiQuotaForm,
    isClaudeSubscription,
    usesGatewayQuota,
  ]);

  React.useEffect(
    () => () => {
      clearQuotaPopoverOpenTimer();
      clearQuotaPopoverCloseTimer();
    },
    [clearQuotaPopoverCloseTimer, clearQuotaPopoverOpenTimer],
  );

  const sessionEstimateLabel = quotaCardSessionUsage?.costIsSubscriptionValue
    ? 'todaySpend.sessionValueEstimateLabel'
    : 'todaySpend.sessionEstimateLabel';
  const sessionSegment = sessionUsage.totalMoney?.amount
    ? t(
        sessionUsage.totalMoney.kind === 'value-estimate'
          ? sessionEstimateLabel
          : 'todaySpend.sessionCostLabel',
        { cost: formatTurnCostMoney(sessionUsage.totalMoney) },
      )
    : [
        sessionUsage.actualMoney?.amount
          ? t('todaySpend.tooltip.sessionUsed', {
              cost: formatSessionAmounts(sessionUsage.actualAmounts, sessionUsage.actualMoney),
            })
          : null,
        sessionUsage.estimatedValueMoney?.amount
          ? t(sessionEstimateLabel, {
              cost: formatSessionAmounts(sessionUsage.estimatedAmounts, sessionUsage.estimatedValueMoney),
            })
          : null,
      ]
        .filter(Boolean)
        .join(' · ') || null;
  const usageDashboardUrl: string | null = isDeviceLinkRemote
    ? null
    : usesXaiQuotaForm
      ? XAI_USAGE_DASHBOARD_URL
      : isCodexOauth || isChatgptBridge
        ? CODEX_USAGE_DASHBOARD_URL
        : isClaudeSubscription
          ? CLAUDE_USAGE_DASHBOARD_URL
          : usesProviderAccountUsageForm
            ? providerAccountUsage.result?.dashboardUrl
              ?? getProviderAccountUsageDashboardUrlView(selectedQuotaProvider, providerAccountAgent)
              ?? null
            : null;
  const usageDashboardLabel: string | null = isDeviceLinkRemote
    ? null
    : usesXaiQuotaForm
      ? t('todaySpend.openXaiUsage')
      : isCodexOauth || isChatgptBridge
        ? t('todaySpend.openCodexUsage')
        : isClaudeSubscription
          ? t('todaySpend.openClaudeUsage')
          : usesKimiCodingForm
            ? t('providerAccountUsage.kimi.usage')
            : usesQianfanPersonalForm
              ? t('todaySpend.openProxyUsage')
            : usesBailianPersonalForm || usesBailianCodingForm
              ? t('providerAccountUsage.bailian.dashboard')
            : usesMimoTokenPlanForm
              ? t('providerAccountUsage.mimo.usage')
            : usesCopilotUsageForm ? t('providerAccountUsage.copilot.dashboard')
            : usesStepFunPlanForm ? 'Step Plan'
            : usesDeepSeekAccountForm
            ? t('providerAccountUsage.openDashboard')
            : usesZhipuCodingPlanForm
              ? t('providerAccountUsage.zhipuCodingPlan.usage')
              : null;
  const [windowLabelNowMs, setWindowLabelNowMs] = React.useState(() => Date.now());
  React.useLayoutEffect(() => {
    if (usesStepFunPlanForm || usesMiniMaxPlanForm) setWindowLabelNowMs(Date.now());
  }, [usesStepFunPlanForm, usesMiniMaxPlanForm, providerId]);
  const codexResetSummary = React.useMemo(
    () => summarizeCodexRateLimitReset(codexRateLimits, windowLabelNowMs),
    [codexRateLimits, windowLabelNowMs],
  );

  const bailianWindow = providerAccountSnapshot?.kind === 'bailian-personal-quota'
    && (providerAccountSnapshot.resetsAt === null || providerAccountSnapshot.resetsAt > windowLabelNowMs) ? providerAccountSnapshot : null;
  const bailianChipWindow = providerAccountUsage.result?.status === 'ready' && providerAccountUsage.result.stale
    ? null
    : bailianWindow;
  const mimoChipWindow =
    providerAccountSnapshot?.kind === 'mimo-token-plan-quota'
    && providerAccountUsage.result?.status === 'ready'
    && !providerAccountUsage.result.stale
    && (
      providerAccountSnapshot.resetsAt === null
      || providerAccountSnapshot.resetsAt > windowLabelNowMs
      || (providerAccountSnapshot.autoRenew !== false && isResetPending(providerAccountSnapshot.resetsAt, windowLabelNowMs))
    )
      ? providerAccountSnapshot
      : null;
  const qianfanWindow = providerAccountSnapshot?.kind === 'qianfan-personal-quota' &&
    providerAccountSnapshot.expiresAt > Date.now() ? providerAccountSnapshot : null;
  const qianfanUsed = qianfanWindow ? 100 * (qianfanWindow.used / qianfanWindow.total) : null;
  const copilotWindow = usesCopilotUsageForm && providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
    && providerAccountSnapshot?.kind === 'copilot-quota'
    ? currentCopilotUsage(providerAccountSnapshot, windowLabelNowMs) : null;
  const codingSnapshot = providerAccountSnapshot?.kind === 'bailian-coding-quota' ? providerAccountSnapshot : null;
  const codingChipWindow = providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
    ? limitingBailianCodingWindow(codingSnapshot, windowLabelNowMs)
    : undefined;
  const codingPercent = codingChipWindow ? 100 * codingChipWindow.remaining / codingChipWindow.total : 0;
  const commandCodeSnapshot = providerAccountSnapshot?.kind === 'command-code-quota' ? providerAccountSnapshot : null;
  const miniMaxSnapshot = providerAccountSnapshot?.kind === 'minimax-plan-quota' ? providerAccountSnapshot : null;
  const chipWindows: ChipWindowSegment[] = usesMiniMaxPlanForm
    ? (providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
      ? (miniMaxSnapshot?.windows ?? []).filter(window => window.resetsAt === null
          || window.resetsAt > windowLabelNowMs || isResetPending(window.resetsAt, windowLabelNowMs)).map(window => ({
          key: `minimax-${window.id}`,
          label: formatCompactTimeUntilReset(window.resetsAt === null ? null : window.resetsAt / 1000, windowLabelNowMs, t)
            ?? miniMaxPlanWindowTitle(window, t),
          remainingPercent: window.remainingPercent,
          resetsAtMs: window.resetsAt,
          resetPending: isResetPending(window.resetsAt, windowLabelNowMs),
          level: quotaLevelFromUsed(100 - window.remainingPercent),
        }))
      : [])
    : copilotWindow?.percentRemaining != null ? [{
    key: 'copilot-period',
    label: formatQuotaResetDuration(copilotWindow.resetsAt === null ? null : copilotWindow.resetsAt / 1000, windowLabelNowMs, t)
      ?? t('providerAccountUsage.mimo.period'),
    remainingPercent: copilotWindow.percentRemaining,
    resetsAtMs: copilotWindow.resetsAt,
    resetPending: false,
    level: quotaLevelFromUsed(100 - copilotWindow.percentRemaining),
  }] : usesQianfanPersonalForm && qianfanUsed !== null
    ? [{ key: 'qianfan-personal', label: t('providerAccountUsage.kimi.limit_month_total'),
        remainingPercent: 100 - qianfanUsed, resetsAtMs: null, resetPending: false, level: quotaLevelFromUsed(qianfanUsed) }]
    : usesCommandCodeForm
    ? (commandCodeSnapshot && providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
      ? commandCodeSnapshot.windows
          .filter(w => w.resetsAt === null || w.resetsAt > windowLabelNowMs || isResetPending(w.resetsAt, windowLabelNowMs))
          .map(w => ({
            key: `command-code-${w.id}`,
            label: formatCompactTimeUntilReset(w.resetsAt === null ? null : w.resetsAt / 1000, windowLabelNowMs, t)
              ?? t(COMMAND_CODE_WINDOW_LABELS[w.id]),
            remainingPercent: 100 - w.usedPercent,
            resetsAtMs: w.resetsAt,
            resetPending: isResetPending(w.resetsAt, windowLabelNowMs),
            level: quotaLevelFromUsed(w.usedPercent),
          }))
      : [])
    : usesBailianCodingForm && codingChipWindow
    ? [{ key: codingChipWindow.id, label: t(codingChipWindow.id === 'perWeek' ? 'providerAccountUsage.kimi.limit_7d' : codingChipWindow.id === 'per5Hour' ? 'providerAccountUsage.kimi.limit_5h' : 'providerAccountUsage.kimi.limit_month_total'),
        remainingPercent: codingPercent, resetsAtMs: codingChipWindow.resetsAt, resetPending: false, level: quotaLevelFromUsed(100 - codingPercent) }]
    : usesBailianPersonalForm && bailianChipWindow
    ? [{ key: 'bailian-monthly', label: t('providerAccountUsage.kimi.limit_month_total'),
        remainingPercent: 100 - bailianChipWindow.usedPercent, resetsAtMs: bailianChipWindow.resetsAt,
        resetPending: false, level: quotaLevelFromUsed(bailianChipWindow.usedPercent) }]
    : usesMimoTokenPlanForm && mimoChipWindow
    ? [{
        key: 'mimo-period',
        label: formatCompactTimeUntilReset(
          mimoChipWindow.resetsAt !== null ? mimoChipWindow.resetsAt / 1000 : null,
          windowLabelNowMs,
          t,
        ) ?? t('providerAccountUsage.mimo.period'),
        remainingPercent: 100 - clampPercent(mimoChipWindow.usedPercent),
        resetsAtMs: mimoChipWindow.resetsAt,
        resetPending: isResetPending(mimoChipWindow.resetsAt, windowLabelNowMs),
        level: quotaLevelFromUsed(mimoChipWindow.usedPercent),
      }]
    : usesKimiCodingForm
    ? (providerAccountSnapshot?.kind === 'kimi-coding-quota' && providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
      ? providerAccountSnapshot.windows.slice(0, 2).map(w => ({
        key: w.id,
        label: w.id === 'limit_month_total' || w.id === 'limit_month_code'
          ? t(`providerAccountUsage.kimi.${w.id}`)
          : formatCompactTimeUntilReset(w.resetsAt === null ? null : w.resetsAt / 1000, windowLabelNowMs, t, kimiUsageWindowMinutes(w.id)) ?? t(`providerAccountUsage.kimi.${w.id}`),
        remainingPercent: 100 - w.usedPercent,
        resetsAtMs: w.resetsAt,
        resetPending: isResetPending(w.resetsAt, windowLabelNowMs),
        level: quotaLevelFromUsed(w.usedPercent),
      })) : [])
    : usesStepFunPlanForm
    ? (providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
      ? currentStepFunPlanBuckets(providerAccountSnapshot?.kind === 'stepfun-plan-quota' ? providerAccountSnapshot : null, windowLabelNowMs).map((w, index) => {
        const time = formatCompactTimeUntilReset((w.resetsAt ?? w.expiresAt) / 1000, windowLabelNowMs, t);
        return {
          key: `stepfun-plan-${index}`,
          label: time && w.resetsAt === null ? t('providerAccountUsage.stepFunPlan.expiresIn', { time })
            : time ?? t('providerAccountUsage.stepFunPlan.allowance'),
          remainingPercent: 100 - w.usedPercent, resetsAtMs: w.resetsAt,
          ...(w.resetsAt === null ? { expiresAtMs: w.expiresAt } : {}),
          resetPending: false, level: quotaLevelFromUsed(w.usedPercent),
        };
      }) : [])
    : usesOpenCodeGoForm
    ? (providerAccountSnapshot?.kind === 'opencode-go-quota' && providerAccountUsage.result?.status === 'ready' && !providerAccountUsage.result.stale
      ? providerAccountSnapshot.windows.map(w => ({
        key: w.id,
        label: w.id === 'monthly'
          ? t('providerAccountUsage.kimi.limit_month_total')
          : formatCompactTimeUntilReset(w.resetsAt === null ? null : w.resetsAt / 1000, windowLabelNowMs, t, opencodeGoUsageWindowMinutes(w.id)) ?? t(w.id === 'rolling' ? 'providerAccountUsage.kimi.limit_5h' : 'providerAccountUsage.kimi.limit_7d'),
        remainingPercent: 100 - w.usedPercent,
        resetsAtMs: w.resetsAt,
        resetPending: isResetPending(w.resetsAt, windowLabelNowMs),
        level: quotaLevelFromUsed(w.usedPercent),
      })) : [])
    : usesCodexQuotaForm
    ? getCodexChipWindows(accountUsage, t, windowLabelNowMs)
    : usesXaiQuotaForm
      ? getXaiChipWindows(xaiSubscriptionUsage, t, windowLabelNowMs)
      : isClaudeSubscription
        ? getClaudeChipWindows(claudeSubscriptionUsage, modelId, t, windowLabelNowMs)
        : usesZhipuCodingPlanForm
          ? getZhipuChipWindows(
              providerAccountSnapshot?.kind === 'zhipu-coding-plan-quota'
                ? providerAccountSnapshot
                : null,
              t,
              windowLabelNowMs,
            )
          : [];
  const windowSlotA = chipWindows[0] ?? null;
  const windowSlotB = chipWindows[1] ?? null;
  const windowSlotC = chipWindows[2] ?? null;
  const rollupA = useQuotaResetRollup(windowSlotA);
  const rollupB = useQuotaResetRollup(windowSlotB);
  const rollupC = useQuotaResetRollup(windowSlotC);
  const segmentElsRef = React.useRef<Record<string, HTMLSpanElement | null>>({});
  const creditsWindow = taskCredits ? chipWindows.findIndex((window) => !window.resetPending && window.remainingPercent === 0) : -1;
  const taskCreditsLabel = taskCredits && creditsWindow !== -1 ? creditsBackupText(taskCredits, 0, t, formatterLocale) : null;
  const windowSegments: React.ReactNode[] = chipWindows.map((window, index) => {
    if (window.resetPending) {
      return (
        <React.Fragment key={window.key}>
          {t('todaySpend.resetPendingSegment', { label: window.label })}
          <span className="motion-safe:animate-pulse">…</span>
        </React.Fragment>
      );
    }
    const rollup = index === 0 ? rollupA : index === 1 ? rollupB : rollupC;
    const text = t(
      usesCodexQuotaForm
        ? 'todaySpend.codex.windowSegment'
        : usesXaiQuotaForm
          ? 'todaySpend.xai.windowSegment'
          : 'todaySpend.claude.windowSegment',
      { label: window.label, remaining: REMAINING_PLACEHOLDER },
    );
    const remaining = formatPercent(rollup?.percent ?? window.remainingPercent);
    return (
      <span
        key={window.key}
        ref={(el) => {
          segmentElsRef.current[window.key] = el;
        }}
      >
        {interpolateRemaining(
          text,
          taskCreditsLabel && window.remainingPercent === 0
            ? <span className={QUOTA_TEXT_COLOR_CLASSES.warn}>{index === creditsWindow ? taskCreditsLabel : remaining}</span>
            : window.level !== 'normal' ? <span className={QUOTA_TEXT_COLOR_CLASSES[window.level]}>{remaining}</span> : remaining,
        )}
      </span>
    );
  });

  const chipRef = React.useRef<HTMLDivElement | null>(null);
  const celebrationProvider = JSON.stringify([
    isDeviceLinkRemote ? accountDeviceId : 'local',
    providerId ?? (usesCodexQuotaForm ? 'openai' : usesXaiQuotaForm ? 'xai' : 'anthropic'),
  ]);
  const quotaSnapshotUpdatedAt = usesCodexQuotaForm
    ? accountUsage?.updatedAt
    : usesXaiQuotaForm
      ? xaiSubscriptionUsage?.updatedAt
      : claudeSubscriptionUsage?.updatedAt;
  const [confettiBurst, setConfettiBurst] = React.useState<{
    nonce: number;
    anchor: HTMLElement;
  } | null>(null);
  React.useEffect(() => {
    if (!chipRef.current) return;
    const key = quotaFullCelebrations.observe(
      celebrationProvider,
      chipWindows,
      quotaSnapshotUpdatedAt,
    );
    if (
      key === null ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    )
      return;
    const anchor = segmentElsRef.current[key] ?? chipRef.current;
    setConfettiBurst((prev) => ({ nonce: (prev?.nonce ?? 0) + 1, anchor }));
  });

  const mixedRecoveryAtMs = mixed?.pool?.recovery.nextWave?.atMs ?? null;
  const resetsAtSignature = [
    ...chipWindows.map((window) => window.resetsAtMs ?? 'na'),
    ...chipWindows.flatMap((window) => window.expiresAtMs === undefined ? [] : [window.expiresAtMs]),
    ...(mixedRecoveryAtMs !== null ? [mixedRecoveryAtMs] : []),
  ].join(',');
  const chipResetsAtMsList = React.useMemo(
    () =>
      resetsAtSignature === ''
        ? []
        : resetsAtSignature.split(',').map((value) => (value === 'na' ? null : Number(value))),
    [resetsAtSignature],
  );

  React.useEffect(() => {
    if (
      !usesCodexQuotaForm
      && !usesXaiQuotaForm
      && !isClaudeSubscription
      && !usesZhipuCodingPlanForm
      && !usesMiniMaxPlanForm
      && !usesCopilotUsageForm
      && !usesMimoTokenPlanForm
      && !usesCommandCodeForm
      && !usesKimiCodingForm
      && !usesStepFunPlanForm
      && !usesOpenCodeGoForm
      && !usesBailianPersonalForm
      && !usesBailianCodingForm
      && !quotaPopoverOpen
      && mixedRecoveryAtMs === null
    ) {
      return undefined;
    }
    const delay = computeCountdownTickDelayMs(chipResetsAtMsList, Date.now());
    const timer = window.setTimeout(() => {
      setWindowLabelNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    usesCodexQuotaForm,
    usesXaiQuotaForm,
    isClaudeSubscription,
    usesZhipuCodingPlanForm,
    usesMiniMaxPlanForm,
    usesCopilotUsageForm,
    usesMimoTokenPlanForm,
    usesCommandCodeForm,
    usesKimiCodingForm,
    usesStepFunPlanForm,
    usesOpenCodeGoForm,
    usesBailianPersonalForm,
    usesBailianCodingForm,
    quotaPopoverOpen,
    mixedRecoveryAtMs,
    windowLabelNowMs,
    chipResetsAtMsList,
  ]);

  const hasPendingResetWindow = chipWindows.some((window) => window.resetPending);
  const xaiNeedsWeeklyRefresh =
    usesXaiQuotaForm && !isXaiWeeklyUsageCurrent(xaiSubscriptionUsage, windowLabelNowMs);
  React.useEffect(() => {
    if (!hasPendingResetWindow && !xaiNeedsWeeklyRefresh) return;
    if (isChatgptBridge || (isDeviceLinkRemote && usesCodexQuotaForm)) {
      if (!hasPerProviderUsageReader || readsTaskAccountUsage) return;
      if (isDeviceLinkRemote) {
        if (accountDeviceId)
          requestRemoteCodexAccountRefresh(accountDeviceId, providerId ?? 'openai');
      } else {
        requestCodexAccountRefresh(providerId ?? undefined);
      }
    } else if (usesXaiQuotaForm) {
      if (isDeviceLinkRemote) {
        if (accountDeviceId)
          requestRemoteXaiSubscriptionRefresh(accountDeviceId, providerId ?? 'xai');
      } else {
        requestXaiSubscriptionRefresh(providerId ?? 'xai');
      }
    } else if (isClaudeSubscription && !usesCodexQuotaForm) {
      if (!hasPerProviderUsageReader || readsTaskAccountUsage) return;
      if (isDeviceLinkRemoteClaudeSubscription && accountDeviceId) {
        requestRemoteClaudeSubscriptionRefresh(accountDeviceId, providerId ?? 'anthropic');
      } else if (!isDeviceLinkRemote) {
        requestClaudeSubscriptionRefresh(providerId ?? 'anthropic');
      }
    }
  }, [
    hasPendingResetWindow,
    xaiNeedsWeeklyRefresh,
    isChatgptBridge,
    isClaudeSubscription,
    isDeviceLinkRemote,
    isDeviceLinkRemoteClaudeSubscription,
    accountDeviceId,
    usesCodexQuotaForm,
    usesXaiQuotaForm,
    hasPerProviderUsageReader,
    readsTaskAccountUsage,
    providerId,
    windowLabelNowMs,
  ]);

  const handleClick = () => {
    if (!usageDashboardUrl) return;
    void window.electronAPI.openExternal(usageDashboardUrl);
  };

  const deviceLinkRemoteFormResolved =
    !accountUnreadable &&
    (isDeviceLinkRemoteClaudeSubscription ||
      usesOpenCodeGoForm ||
      (isDeviceLinkRemote &&
        (hasCodexApiKey || usesCodexQuotaForm || usesXaiQuotaForm || isDeviceLinkRemoteGateway)));
  let apiKeyLabel: React.ReactNode = null;
  if (isCodexApi && hasCodexApiKey) {
    const upstream = explicitCodexModel?.route?.baseUrl ?? explicitCodexRoute?.upstream;
    apiKeyLabel = codexMemberKind === 'apiKey' || (upstream && isOpenAiApiEndpoint(upstream))
      ? t('todaySpend.codex.openAiApiLabel')
      : <span className="uppercase">{t('menubar.detail.apiKey')}</span>;
  }
  const providerResult = providerAccountUsage.result;
  const subscription = usesCodexQuotaForm || usesXaiQuotaForm || isClaudeSubscription;
  const customWithoutQuota = !isAnyRemoteSession && !usesGatewayQuota &&
    !usesProviderAccountUsageForm && !subscription && !sessionAccount &&
    !localQuotaLoading && !localQuotaError && hasPerProviderUsageReader &&
    selectedQuotaProvider?.source === 'user' && selectedQuotaProvider.connected &&
    !selectedQuotaProvider.suspended && !selectedQuotaProvider.removed &&
    !selectedQuotaProvider.subscriptionAccountPool && !selectedQuotaProvider.subscriptionPoolAlias &&
    (isCodexApi ? hasCodexApiKey : selectedQuotaProvider.auth?.method === 'apiKey' &&
      !!providerAccountAgent && !selectedQuotaProvider.routing[providerAccountAgent]?.disabled);
  const quotaNotProvided = providerResult?.status === 'unsupported' || customWithoutQuota || balanceIssue === 'notProvided';
  const sourceLabel = !mixed && !accountUnreadable && (
    usesGatewayQuota || selectedQuotaProvider?.name || quotaNotProvided || (subscription && !sessionAccount)
  ) ? currentProviderLabel : null;
  const wrapLabel = wrapCodexQuota || isClaudeSubscription || Boolean(sourceLabel);
  const renderLabel = (segments: React.ReactNode[], emptyLabel = DEFAULT_MONEY_SYMBOL) => {
    const empty = <span className="tabular-nums opacity-60">{emptyLabel}</span>;
    if (!sourceLabel) return segments.length ? renderSegmentedLabel(segments, wrapLabel) : empty;
    return renderSegmentedLabel([
      <span className="max-w-32 truncate">{sourceLabel}</span>,
      ...(segments.length ? segments : [empty]),
    ], true);
  };
  let labelNode: React.ReactNode;
  let account: UsageCardAccount = { title: t('quotaCard.usageTitle'), windows: [] };
  const codexEmptyState = getCodexApiEmptyState(latestTurnUsage);
  if (isDeviceLinkRemote && !deviceLinkRemoteFormResolved) {
    labelNode = renderLabel(sessionSegment ? [sessionSegment] : []);
  } else if (subscription || usesProviderAccountUsageForm) {
    const deepSeekBalanceSegment = usesDeepSeekAccountForm
      ? formatDeepSeekBalanceSegment(providerAccountSnapshot, t, formatterLocale)
      : null;
    const vercelBalanceSegment = usesVercelGatewayForm
      ? formatVercelBalanceSegment(providerAccountSnapshot, t, formatterLocale)
      : null;
    const chipSegments = [
      ...(apiKeyLabel ? [apiKeyLabel] : []),
      ...(usesDeepSeekAccountForm && deepSeekBalanceSegment ? [deepSeekBalanceSegment] : []),
      ...(usesVercelGatewayForm && vercelBalanceSegment ? [vercelBalanceSegment] : []),
      ...windowSegments,
    ];
    if (isClaudeSubscription && isClaudeSessionRejected(claudeSubscriptionUsage, modelId)) {
      chipSegments.push(
        <span key="claude-rejected" className="text-[var(--error-fg)]">
          {t('todaySpend.claude.temporarilyLimited')}
        </span>,
      );
    }
    if (usesCopilotUsageForm && !windowSegments.length) {
      chipSegments.push(copilotWindow?.state === 'shared'
        ? t(copilotWindow.hasQuota === false ? 'providerAccountUsage.copilot.sharedExhausted' : 'providerAccountUsage.copilot.shared')
        : 'GitHub Copilot');
    }
    if (quotaNotProvided) {
      chipSegments.push(t('todaySpend.quotaNotProvided'));
    } else if (providerResult?.status === 'unavailable' ||
      (usesCodexQuotaForm && (codexQuotaReadFailed || remoteCodexRefresh.failed))) {
      chipSegments.push(t('todaySpend.quotaReadFailed'));
    } else if (providerResult?.status === 'ready' && providerResult.stale) {
      chipSegments.push(t('todaySpend.quotaStale'));
    }
    if (sessionSegment) chipSegments.push(sessionSegment);
    const codexQuotaTokenFallback =
      codexFamilyQuotaForm && chipSegments.length === 0 && hasPositiveSessionTokens(sessionTokens);
    if (codexQuotaTokenFallback) {
      chipSegments.push(
        t('todaySpend.codex.sessionTokensLine', {
          tokens: formatCompactTokens(Math.floor(sessionTokens ?? 0)),
        }),
      );
    }
    const codexQuotaEmptyState =
      codexFamilyQuotaForm &&
      chipSegments.length === 0 &&
      !hasPositiveSessionTokens(sessionTokens)
        ? codexEmptyState
        : null;
    labelNode = renderLabel(chipSegments, codexQuotaEmptyState
      ? t(codexQuotaEmptyState === 'no-usage' ? 'todaySpend.codex.noUsageLabel' : 'todaySpend.codex.unavailableLabel')
      : undefined);
    if (!remoteHostId) {
      account = usesCopilotUsageForm
        ? buildCopilotUsageCard(providerAccountSnapshot?.kind === 'copilot-quota' ? providerAccountSnapshot : null, t, windowLabelNowMs, formatterLocale)
        : usesQianfanPersonalForm
        ? buildQianfanPersonalUsageCard(qianfanWindow, t)
        : usesCommandCodeForm
        ? buildCommandCodeUsageCard(commandCodeSnapshot, t, windowLabelNowMs, formatterLocale)
        : usesBailianCodingForm
        ? buildBailianCodingUsageCard(codingSnapshot, t, i18n.resolvedLanguage ?? i18n.language, windowLabelNowMs)
        : usesBailianPersonalForm
        ? buildBailianPersonalUsageCard(bailianWindow, t)
        : usesMiniMaxPlanForm
        ? buildMiniMaxPlanUsageCard(miniMaxSnapshot, t, windowLabelNowMs)
        : usesMimoTokenPlanForm
        ? buildMimoTokenPlanUsageCard(
            providerAccountSnapshot?.kind === 'mimo-token-plan-quota' ? providerAccountSnapshot : null,
            t,
            windowLabelNowMs,
            formatterLocale,
          )
        : usesKimiCodingForm
        ? buildKimiUsageCard(providerAccountSnapshot?.kind === 'kimi-coding-quota' ? providerAccountSnapshot : null, t)
        : usesStepFunPlanForm
        ? buildStepFunPlanUsageCard(providerAccountSnapshot?.kind === 'stepfun-plan-quota' ? providerAccountSnapshot : null, t, formatterLocale, windowLabelNowMs)
        : usesOpenCodeGoForm
        ? buildOpenCodeGoUsageCard(providerAccountSnapshot?.kind === 'opencode-go-quota' ? providerAccountSnapshot : null, t)
        : usesVercelGatewayForm
        ? buildVercelGatewayUsageCard(
            providerAccountSnapshot?.kind === 'vercel-gateway-credits' ? providerAccountSnapshot : null,
            t,
            windowLabelNowMs,
            formatterLocale,
          )
        : usesCodexQuotaForm
        ? buildCodexUsageCard(
            accountUsage && taskCreditsSnapshot ? { ...accountUsage, credits: taskCreditsSnapshot } : accountUsage,
            !isAnyRemoteSession && codexRateLimits?.rateLimitResetCredits ? null : codexResetSummary,
            t,
            windowLabelNowMs,
            formatterLocale,
          )
        : usesXaiQuotaForm
          ? buildXaiUsageCard(xaiSubscriptionUsage, xaiRateLimit, t, windowLabelNowMs)
          : usesDeepSeekAccountForm
            ? buildDeepSeekUsageCard(
                providerAccountSnapshot?.kind === 'deepseek-balance' ? providerAccountSnapshot : null,
                t,
                formatterLocale,
              )
            : usesZhipuCodingPlanForm
              ? buildZhipuUsageCard(
                  providerAccountSnapshot?.kind === 'zhipu-coding-plan-quota'
                    ? providerAccountSnapshot
                    : null,
                  t,
                )
              : buildClaudeUsageCard(claudeSubscriptionUsage, t);
      if (providerResult?.status === 'ready' && providerResult.stale) {
        account.notices = [...(account.notices ?? []), { text: t('providerAccountUsage.kimi.stale'), tone: 'warn' }];
      }
      if (usesProviderAccountUsageForm && providerResult?.status === 'unavailable') {
        const error = providerResult.error;
        account.emptyText = usesQianfanPersonalForm && (error === 'auth' || error === 'no-credentials' || error === 'updating')
          ? t('providerAccountUsage.qianfan.connect')
          : usesBailianCodingForm && error === 'bailian-confirmation-required'
          ? t('providerAccountUsage.bailianCodingNote')
          : t(`providerAccountUsage.${usesBailianPersonalForm || usesBailianCodingForm ? 'bailian.' : usesMimoTokenPlanForm ? 'mimo.' : usesKimiCodingForm ? 'kimi.' : ''}error.${error}`);
      }
      if (!usesProviderAccountUsageForm && subscription) {
        const identityProvider = quotaProviders.find(
          (provider) =>
            provider.id ===
            (providerId ?? (usesCodexQuotaForm ? 'openai' : usesXaiQuotaForm ? 'xai' : 'anthropic')),
        );
        account.identity = taskAccount
          ? taskAccount.identity
          : usesCodexQuotaForm
            ? identityProvider?.openAiAccount?.identity
            : identityProvider?.subscriptionAccount?.identity;
      }
      if (!isAnyRemoteSession && !mixed && !usesDeepSeekAccountForm && localSubscriptionCapacity.length > 0
        && !codexQuotaGroupKey) {
        account = attachCapacityNotesToCard(
          account,
          localSubscriptionCapacity,
          formatterLocale,
          t,
        );
      }
    }
  } else {
    const observedAt = Date.parse(balance?.observedAt ?? '');
    const amount = balance && (formatOutstandingDebt(balance, formatterLocale)
      ?? formatBillingAmount(balance.available, BILLING_CURRENCY, formatterLocale));
    const balanceLabel = amount ? `${t('billing.balance.title')} ${amount}`
      : quotaNotProvided ? t('todaySpend.quotaNotProvided')
      : balanceIssue === 'notProvisioned' ? t('billing.balance.notProvisioned')
      : balanceIssue === 'unavailable' ? t('todaySpend.quotaReadFailed')
      : balance === null ? t('quotaCard.retryingQuota') : null;
    const stale = Date.now() - observedAt > QUOTA_STALE_AFTER_MS;
    const slots = computeMetricSlots(claudeQuota, stale ? t('todaySpend.quotaStale') : balanceLabel, sessionSegment, t);
    const chipSegments: React.ReactNode[] = getGatewayChipSegments(slots);
    const codexApiHasTokenFallback =
      isCodexApi && !slots.session.available && hasPositiveSessionTokens(sessionTokens);
    const codexApiEmptyState =
      isCodexApi && !slots.credit.available && !slots.session.available && !hasPositiveSessionTokens(sessionTokens)
        ? codexEmptyState
        : null;
    if (codexApiHasTokenFallback) {
      chipSegments.push(
        t('todaySpend.codex.sessionTokensLine', {
          tokens: formatCompactTokens(Math.floor(sessionTokens ?? 0)),
        }),
      );
    }
    if (usesGatewayQuota || isDeviceLinkRemoteGateway) {
      account.title = providerDisplayNameById('xd', quotaProviders, t);
      if (Number.isFinite(observedAt)) account.updatedAt = observedAt;
      if (creditTotals && balanceLabel) {
        account.windows.push({
          key: 'balance',
          title: balanceLabel,
          window: {
            utilization:
              creditTotals.total > 0 ? (creditTotals.used / creditTotals.total) * 100 : 0,
          },
          detail: t('todaySpend.tooltip.creditUsed', {
            used: formatCompactMoney(gatewayMoney(creditTotals.used)),
            total: formatCompactMoney(gatewayMoney(creditTotals.total)),
          }),
        });
      }
      if (claudeQuota && claudeQuota.maxBudget > 0) {
        if (claudeQuota.dailyLimitEnabled !== false && typeof claudeQuota.todaySpend === 'number') {
          const softLimit = (claudeQuota.maxBudget / 30) * DAILY_SOFT_LIMIT_FACTOR;
          account.windows.push({
            key: 'daily',
            title: t('quotaCard.dailyLabel'),
            window: { utilization: (claudeQuota.todaySpend / softLimit) * 100 },
            detail: slots.daily.label,
          });
        }
        account.windows.push({
          key: 'monthly',
          title: t('quotaCard.monthlyLabel'),
          window: {
            utilization: (claudeQuota.spend / claudeQuota.maxBudget) * 100,
            resetsAt: claudeQuota.budgetResetAt
              ? Date.parse(claudeQuota.budgetResetAt) / 1000
              : null,
          },
          detail: slots.monthly.label,
        });
        account.updatedAt = claudeQuota.fetchedAt;
      }
      if (balanceLabel && !creditTotals) {
        account.emptyText = balanceIssue === 'unavailable' ? t('billing.balance.unavailable') : balanceLabel;
      } else if (!claudeQuota && !creditTotals) {
        account.emptyText = t('todaySpend.tooltip.monthlyUnavailable');
      } else if (claudeQuota?.dailyLimitEnabled !== false && claudeQuota?.todaySpend === null) {
        account.details = [t('todaySpend.tooltip.dailyUnavailable')];
      }
    }
    if (codexApiEmptyState) {
      account.emptyText = t(
        codexApiEmptyState === 'no-usage'
          ? 'todaySpend.codex.noUsageDetail'
          : 'todaySpend.codex.unavailableDetail',
      );
    }

    if (!chipSegments.length && codexApiEmptyState && !(apiKeyLabel && codexApiEmptyState === 'no-usage')) {
      chipSegments.push(
        <span className="opacity-60">{t(codexApiEmptyState === 'unavailable'
          ? 'todaySpend.codex.unavailableLabel' : 'todaySpend.codex.noUsageLabel')}</span>,
      );
    }
    if (apiKeyLabel) chipSegments.unshift(apiKeyLabel);
    labelNode = renderLabel(chipSegments);
  }

  if (quotaNotProvided) account.emptyText = t('todaySpend.quotaNotProvided');
  if (sourceLabel && !routingInfo && (quotaNotProvided || selectedQuotaProvider?.name)) {
    account.title = sourceLabel;
  }

  if (mixed) {
    const segments = mixedBalanceSegments(mixed, t, windowLabelNowMs);
    if (taskCreditsLabel) {
      const credits = <span key="current-credits" className={QUOTA_TEXT_COLOR_CLASSES.warn}>{taskCreditsLabel}</span>;
      if (mixed.left === 0) segments[0] = credits;
      else segments.push(credits);
    }
    if (sessionSegment) segments.push(sessionSegment);
    labelNode = renderSegmentedLabel(segments);
    account = account.windows.length > 0 || account.identity
      ? { ...account, title: t('modelGroups.balance.current') }
      : { windows: [] };
  }

  let singleAccountPool: WeightedQuotaPoolResult | null = null;
  if (!mixed && account.windows.length > 0) {
    const claudePoolUsage = isClaudeSubscription && claudeSubscriptionUsage ? { claude: claudeSubscriptionUsage } : undefined;
    const poolWindows = usesCodexQuotaForm ? quotaPoolWindowsFromCodexBucket(accountUsage, windowLabelNowMs)
      : claudePoolUsage ? undefined : account.windows.flatMap((row) => {
      const windowMinutes = row.capacityWindow?.windowMinutes ?? row.paceWindowMinutes;
      if (typeof windowMinutes !== 'number' || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return [];
      return [{
        label: row.title,
        remainingPercent: Math.max(0, Math.min(100, 100 - row.window.utilization)),
        windowMinutes,
        resetsAtMs:
          typeof row.window.resetsAt === 'number' && Number.isFinite(row.window.resetsAt) && row.window.resetsAt > 0
            ? row.window.resetsAt * 1000
            : null,
      }];
    });
    if (poolWindows?.length || claudePoolUsage) {
      const computed = computeWeightedQuotaPool(
        [
          {
            id: account.identity ?? capacityProviderId ?? 'current',
            name: account.identity ?? account.title ?? 'current',
            family: capacityProviderId ?? null,
            capacity: localSubscriptionCapacity ?? undefined,
            quotaGroupKey: codexQuotaGroupKey,
            windows: poolWindows,
            usage: claudePoolUsage,
            model: modelId ? { id: modelId } : undefined,
          },
        ],
        windowLabelNowMs,
      );
      if (
        computed.shortThrottled
        || (computed.usableNowPercent !== null && computed.usableNowPercent <= 50 && computed.recovery.waves.length > 0)
      ) {
        singleAccountPool = computed;
      }
    }
  }

  if (
    !mixed &&
    !account.emptyText &&
    !account.windows.length &&
    !quotaCardSessionUsage &&
    !quotaCardTurnUsage
  ) {
    account.emptyText = t('todaySpend.codex.noUsageDetail');
  }

  const chipAlertingFallback = !mixed && usesXaiQuotaForm
    && !chipWindows.some((window) => window.level !== 'normal')
    && isXaiSubscriptionAlerting(xaiSubscriptionUsage);

  const chipLayout = cn(
    wrapLabel
      ? 'inline-flex min-h-5 min-w-0 max-w-full items-center justify-end'
      : 'inline-flex h-5 shrink-0 items-center',
  );
  const buttonClass = cn(
    chipLayout,
    'text-12 font-medium leading-none tabular-nums',
    chipAlertingFallback
      ? 'text-[var(--error-fg)] hover:text-[var(--error-fg-strong)]'
      : 'text-[var(--msg-tool-card-chevron)] hover:text-foreground',
    'border-0 bg-transparent p-0 m-0',
    'transition-colors',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] rounded-full',
  );

  return (
    <div
      ref={chipRef}
      className={cn(chipLayout, 'gap-3')}
      onMouseEnter={refreshCodexRateLimits}
      onFocusCapture={(event) => {
        if (event.target === quotaPopoverTriggerRef.current) refreshCodexRateLimits();
      }}
    >
      <Popover
        open={visible && quotaPopoverOpen && !resetListOpen}
        onOpenChange={(open) => {
          if (!open) closeQuotaPopoverImmediately();
        }}
        modal={false}
      >
        <PopoverTrigger asChild>
          <button
            ref={setQuotaPopoverFocusTarget}
            type="button"
            onClick={(event) => {
              event.preventDefault();
              openQuotaPopoverImmediately();
            }}
            onMouseEnter={handleQuotaPopoverTriggerMouseEnter}
            onMouseLeave={handleQuotaPopoverMouseLeave}
            onFocus={() => {
              if (quotaPopoverRestoringFocusRef.current) return;
              quotaPopoverFocusInsideRef.current = true;
              openQuotaPopoverImmediately();
            }}
            onBlur={() => {
              quotaPopoverFocusInsideRef.current = false;
              scheduleQuotaPopoverClose();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeQuotaPopoverImmediately();
                return;
              }
              if (event.key === 'Tab' && handOffTabIntoCard(quotaPopoverContentRef.current, event)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            className={buttonClass}
            aria-label={t('quotaCard.usageTitle')}
            data-testid="task-usage-trigger"
          >
            {labelNode}
          </button>
        </PopoverTrigger>
        <PopoverContent
          ref={quotaPopoverContentRef}
          data-rsb-territory={inRightSidebar ? '' : undefined}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Tab') return;
            const cardRoot = event.currentTarget;
            if (!(cardRoot instanceof HTMLElement)) return;
            if (handOffTabFromCard(cardRoot, event, quotaPopoverTriggerRef.current)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (quotaPopoverOpenSourceRef.current !== 'focus') return;
            const dashboardButton = quotaPopoverDashboardButtonRef.current;
            const focusTarget =
              dashboardButton ??
              quotaPopoverContentRef.current?.querySelector<HTMLElement>('[role=region]');
            focusTarget?.focus({ preventScroll: true });
            quotaPopoverFocusTakenRef.current = Boolean(
              focusTarget && document.activeElement === focusTarget,
            );
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreQuotaPopoverFocus();
          }}
          onEscapeKeyDown={closeQuotaPopoverImmediately}
          onMouseEnter={handleQuotaPopoverMouseEnter}
          onMouseLeave={handleQuotaPopoverMouseLeave}
          onFocusCapture={() => {
            quotaPopoverFocusInsideRef.current = true;
            quotaPopoverFocusTakenRef.current = true;
            keepQuotaPopoverOpen();
          }}
          onBlurCapture={(event) => {
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
            if (quotaPopoverRestoringFocusRef.current) return;
            quotaPopoverFocusInsideRef.current = false;
            quotaPopoverFocusTakenRef.current = false;
            quotaPopoverOpenSourceRef.current = null;
            scheduleQuotaPopoverClose();
          }}
          className="w-auto max-w-[calc(100vw-16px)] border-0 bg-transparent p-0 shadow-none"
        >
          <QuotaHoverCard
            header={
              mixed ? (
                <MixedBalanceHeader
                  balance={mixed}
                  t={t}
                  nowMs={windowLabelNowMs}
                  isSmartRoute={Boolean(routingInfo)}
                  strategyLabel={routingInfo?.strategyLabel ?? null}
                />
              ) : undefined
            }
            sections={mixed ? mixedBalanceSections(mixed, t) : undefined}
            pool={singleAccountPool}
            routingInfo={routingInfo}
            switchNotice={switchNotice}
            consumptionSummary={consumptionSummary}
            account={codexQuotaReadFailed || remoteCodexRefresh.failed ? {
              ...account,
              refreshFailure: liveRemoteCodex
                ? { retry: refreshRemoteCodex, retrying: remoteCodexRefresh.refreshing }
                : { retry: refreshCodexRateLimits, retrying: codexQuotaRefreshing },
            } : account}
            nowMs={windowLabelNowMs}
            sessionUsage={quotaCardSessionUsage}
            turnUsage={quotaCardTurnUsage}
            dashboardLabel={usageDashboardLabel}
            onOpenDashboard={handleClick}
            dashboardButtonRef={quotaPopoverDashboardButtonRef}
            windowAction={usesCodexQuotaForm && !isAnyRemoteSession && !readsTaskAccountUsage && (codexRateLimits?.rateLimitResetCredits || manualReset.canRetry) ? (
              <Button size="xs" compact tone="quiet" aria-label={t('codexResets.title')} title={t('codexResets.title')}
                onClick={() => {
                  quotaPopoverFocusTakenRef.current = false;
                  closeQuotaPopoverImmediately();
                  setResetListOpen(true);
                }}>
                {manualReset.canRetry ? t('codexResets.retryReset') : t('codexResets.available', { count: codexRateLimits?.rateLimitResetCredits?.availableCount ?? 0 })}
              </Button>
            ) : null}
          >
            {sessionId ? (
              consumptionSummary ? (
                <CollapsibleUsageCostDetails rows={costDetails} />
              ) : (
                <div className="px-4 py-3"><UsageCostDetails rows={costDetails} /></div>
              )
            ) : null}
          </QuotaHoverCard>
        </PopoverContent>
      </Popover>
      <Dialog.Root open={visible && resetListOpen && usesCodexQuotaForm && !isAnyRemoteSession && !readsTaskAccountUsage} onOpenChange={setResetListOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
          <Dialog.Content
            aria-describedby={undefined}
            data-rsb-territory={inRightSidebar ? '' : undefined}
            onPointerDownOutside={(event) => event.preventDefault()}
            className="modal-panel fixed left-1/2 top-1/2 z-modal w-[400px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 p-4"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!manualReset.busy) {
                quotaPopoverFocusTakenRef.current = true;
                restoreQuotaPopoverFocus();
              }
            }}
          >
            <Dialog.Title className="sr-only">{t('codexResets.title')}</Dialog.Title>
            <div className="max-h-[60vh] overflow-y-auto">
              <CodexResetCredits providerId={providerId ?? 'openai'} onChanged={refreshCodexRateLimits} variant="dialog" snapshot={codexRateLimits} busy={manualReset.busy}
                canReset={manualReset.canReset} canRetry={manualReset.canRetry} onReset={(credit) => {
                  setResetListOpen(false);
                  const context = quotaPopoverContextRef.current.identity;
                  void manualReset.reset(credit).finally(() => {
                    if (quotaPopoverContextRef.current.identity !== context) return;
                    quotaPopoverFocusTakenRef.current = true;
                    restoreQuotaPopoverFocus();
                  });
                }} />
            </div>
            <Dialog.Close asChild>
              <Tip text={t('common.dismiss')}>
                <button type="button" aria-label={t('common.dismiss')}
                  className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full text-[var(--confirm-desc)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--confirm-title)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </Tip>
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {confettiBurst && (
        <QuotaResetConfetti
          key={confettiBurst.nonce}
          anchor={confettiBurst.anchor}
          onDone={() => setConfettiBurst(null)}
        />
      )}
    </div>
  );
}
