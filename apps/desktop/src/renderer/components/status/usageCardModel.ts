import type { MiniMaxPlanUsageSnapshot, MiniMaxPlanWindow } from '../../../shared/minimaxPlanUsage';
import { currentCopilotUsage, type CopilotUsageSnapshot } from '../../../shared/copilotUsage';
import { currentStepFunPlanBuckets, type StepFunPlanUsageSnapshot } from '../../../shared/stepFunPlanUsage';
import type { QianfanPersonalUsageSnapshot } from '../../../shared/qianfanPersonalUsage';
import type { BailianPersonalUsageSnapshot } from '../../../shared/bailianPersonalUsage';
import type { BailianCodingUsageSnapshot } from '../../../shared/bailianCodingUsage';
/** Provider snapshots are adapted here; the card renders only this common presentation model. */
import type { CommandCodeUsageSnapshot } from '../../../shared/commandCodeUsage';
import { kimiUsageWindowMinutes, type KimiCodingUsageSnapshot } from '../../../shared/kimiCodingUsage';
import { currentMimoTokenPlanSnapshot, type MimoTokenPlanUsageSnapshot } from '../../../shared/mimoTokenPlanUsage';
import type { TFunction } from 'i18next';
import type { CodexRateLimitResetSummary } from '@cindy/maker-shared/session-controls';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { XaiRateLimitSnapshot } from '@/hooks/useXaiRateLimit';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { selectCodexCapacityWindow } from '@cindy/maker-shared/subscription-capacity';
import type {
  DeepSeekAccountUsageSnapshot,
  ZhipuCodingPlanQuotaSnapshot,
} from '../../../shared/providerAccountUsage';
import type { OpenCodeGoUsageSnapshot } from '../../../shared/opencodeGoUsage';
import {
  isXaiWeeklyUsageCurrent,
  type XaiSubscriptionUsageSnapshot,
} from '../../../shared/xaiSubscriptionUsage';
import { formatCompactTokens } from '@/lib/usageFormat';
import { formatQuotaRemainingDuration } from '@/lib/compactQuotaCountdown';
import {
  formatClaudeSubscriptionPlanLabel,
  formatCodexPlanLabel,
} from '@/lib/subscriptionPlanLabel';
import appI18n from 'i18next';

export interface UsageCardWindow {
  key: string;
  title: string;
  /** Weekly quotas show the available percentage; other windows retain used percentage. */
  showRemaining?: boolean;
  window: {
    utilization: number;
    /** Epoch seconds, matching provider reset timestamps. */
    resetsAt?: number | null;
    severity?: string | null;
  };
  /** Only set when the provider supplies a known duration and observation time. */
  paceWindowMinutes?: number;
  capacityWindow?: { poolKey: string; windowMinutes: number } | null;
  /** Ready-only local API-equivalent capacity line rendered under the calibrated window in popovers. */
  capacityNote?: string;
  /** Optional upper-layer cycle remaining percent when the row is currently throttled by a tighter 5h window. */
  cycleRemainingPercent?: number | null;
  /** Optional capacity share percentage (0–100) when displayed inside a weighted multi-account pool card. */
  sharePercent?: number | null;
  detail?: string;
  /** Composition of this window, not independently enforceable quota windows. */
  breakdown?: ReadonlyArray<{ label: string; value: string }>;
}

/** 一份可以尽情用的额度(快重置、照现在的速度还用不完)：是谁的、还剩多少、什么时候重置(epoch 秒)。`level` 只是离重置的远近，界面不再按它变色。 */
export interface UsageCardExpiring { key: string; name: string; remaining: number; resetsAt: number; level: 'warn' | 'crit' }

export interface UsageCardAccount {
  title?: string;
  identity?: string | null;
  planLabel?: string | null;
  windows: UsageCardWindow[];
  details?: string[];
  notices?: Array<{ text: string; tone: 'warn' | 'crit' }>;
  /** 这张卡片说的这几个成员里，可以尽情用的额度(几个成员合成的卡片才有)；卡片把它们收成一块写(MixedBalanceCard.tsx)。 */
  expiring?: UsageCardExpiring[];
  emptyText?: string;
  updatedAt?: number | null;
  /** Optional recovery for a failed read; counters and other usage stay intact. */
  refreshFailure?: { retry: () => void; retrying: boolean };
}

/** Compact surfaces lead with time remaining; round up to minutes and show
 * at most two units. An elapsed timestamp awaits a new authoritative snapshot. */
export function formatQuotaResetCountdown(
  resetsAt: number | null | undefined,
  nowMs: number,
  t: TFunction,
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const duration = formatQuotaResetDuration(resetsAt, nowMs, t);
  return duration === null ? t('quotaCard.resetPending') : t('quotaCard.resetIn', { duration });
}

/** The bare time left in a window, without the "resets in" wording; null when unknown or elapsed.
 * 与胶囊共用同一分解(compactQuotaCountdown): 胶囊的 label 必是本串的前缀。 */
export function formatQuotaResetDuration(
  resetsAt: number | null | undefined,
  nowMs: number,
  t: TFunction,
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  return formatQuotaRemainingDuration(resetsAt * 1000 - nowMs, t);
}

export function formatQuotaResetAt(
  resetsAt: number | null | undefined,
  nowMs: number,
  locale?: string,
): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const date = new Date(resetsAt * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return sameDay
    ? time
    : `${new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)} ${time}`;
}

export function buildClaudeUsageCard(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  t: TFunction,
): UsageCardAccount {
  if (!snapshot) return { title: 'Claude', windows: [], emptyText: t('quotaCard.waiting') };
  const windows: UsageCardWindow[] = [];
  const add = (
    key: string,
    title: string,
    window: UsageCardWindow['window'] | null | undefined,
    paceWindowMinutes?: number,
  ) => {
    if (window && Number.isFinite(window.utilization))
      windows.push({ key, title, window, paceWindowMinutes, showRemaining: true });
  };
  add('five-hour', t('quotaCard.fiveHourLabel'), snapshot.fiveHour);
  add('seven-day', t('quotaCard.weeklyLabel'), snapshot.sevenDay, 10_080);
  for (const [index, scoped] of (Array.isArray(snapshot.scoped) ? snapshot.scoped : []).entries()) {
    if (!scoped) continue;
    add(
      `scoped-${index}`,
      t('quotaCard.modelWeeklyLabel', { model: scoped.modelDisplayName }),
      scoped,
    );
  }
  const rawRateLimitStatus = snapshot.rateLimitStatus;
  const status =
    typeof rawRateLimitStatus === 'string' ? rawRateLimitStatus.trim().toLowerCase() : undefined;
  return {
    title: 'Claude',
    planLabel: formatClaudeSubscriptionPlanLabel(snapshot.subscriptionType, snapshot.planTier, snapshot.planDisplayName),
    windows,
    updatedAt: snapshot.updatedAt,
    emptyText: windows.length ? undefined : t('quotaCard.noWindows'),
    notices:
      status === 'rejected'
        ? [{ text: t('quotaCard.limitRejected'), tone: 'crit' }]
        : status === 'allowed_warning'
          ? [{ text: t('quotaCard.limitWarning'), tone: 'warn' }]
          : [],
    details: snapshot.extraUsage?.isEnabled === true ? [t('quotaCard.extraUsageEnabled')] : [],
  };
}

/** DeepSeek 余额卡：余额不是限额窗口，与 Codex credits 同层走 details 行。 */
export function buildDeepSeekUsageCard(
  snapshot: DeepSeekAccountUsageSnapshot | null,
  t: TFunction,
  locale?: string,
): UsageCardAccount {
  if (!snapshot) return { title: 'DeepSeek', windows: [], emptyText: t('quotaCard.waiting') };
  const format = (value: string, currency: string): string => {
    try {
      const fractionLength = value.split('.')[1]?.replace(/0+$/, '').length ?? 0;
      const defaultDigits =
        new Intl.NumberFormat(locale, { style: 'currency', currency }).resolvedOptions()
          .minimumFractionDigits ?? 0;
      const formatter = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        maximumFractionDigits: Math.max(defaultDigits, fractionLength),
      });
      // ECMA-402 允许直接 format 十进制字符串，避免先过 Number 再舍入。
      return (formatter.format as unknown as (input: string) => string)(value);
    } catch {
      return `${value} ${currency}`;
    }
  };
  // isAvailable=false 时上游仍会返回余额明细：保留展示，另用警示条说明账户状态，
  // 不能与输入框积分条（同源数据仍显示余额）互相矛盾。
  const details = snapshot.balances.map((balance) =>
    t('providerAccountUsage.deepSeek.balanceLine', {
      total: format(balance.totalBalance, balance.currency),
      granted: format(balance.grantedBalance, balance.currency),
      toppedUp: format(balance.toppedUpBalance, balance.currency),
    }),
  );
  if (!snapshot.isAvailable || snapshot.balances.length === 0) {
    return {
      title: 'DeepSeek',
      windows: [],
      details: snapshot.balances.length > 0 ? details : undefined,
      notices: snapshot.balances.length > 0
        ? [{ text: t('providerAccountUsage.deepSeek.unavailable'), tone: 'warn' }]
        : undefined,
      updatedAt: snapshot.fetchedAt,
      emptyText: snapshot.balances.length > 0 ? undefined : t('quotaCard.noWindows'),
    };
  }
  return {
    title: 'DeepSeek',
    windows: [],
    details,
    updatedAt: snapshot.fetchedAt,
  };
}

/** 智谱 GLM Coding Plan 额度卡：与 Claude 订阅同构（5 小时 + 每周窗口）。 */
export function buildZhipuUsageCard(
  snapshot: ZhipuCodingPlanQuotaSnapshot | null,
  t: TFunction,
): UsageCardAccount {
  if (!snapshot) return { title: 'GLM Coding Plan', windows: [], emptyText: t('quotaCard.waiting') };
  if (snapshot.noPlan) {
    return {
      title: 'GLM Coding Plan',
      windows: [],
      updatedAt: snapshot.fetchedAt,
      emptyText: t('providerAccountUsage.zhipuCodingPlan.noPlan'),
    };
  }
  const windows: UsageCardWindow[] = [];
  if (snapshot.fiveHour) {
    windows.push({
      key: 'five-hour',
      title: t('quotaCard.fiveHourLabel'),
      showRemaining: true,
      window: {
        utilization: snapshot.fiveHour.usedPercent,
        resetsAt: snapshot.fiveHour.resetsAt != null ? snapshot.fiveHour.resetsAt / 1000 : null,
      },
    });
  }
  if (snapshot.weekly) {
    windows.push({
      key: 'weekly',
      title: t('quotaCard.weeklyLabel'),
      showRemaining: true,
      window: {
        utilization: snapshot.weekly.usedPercent,
        resetsAt: snapshot.weekly.resetsAt != null ? snapshot.weekly.resetsAt / 1000 : null,
      },
    });
  }
  return {
    title: 'GLM Coding Plan',
    planLabel: snapshot.level ? snapshot.level.toUpperCase() : undefined,
    windows,
    updatedAt: snapshot.fetchedAt,
    emptyText: windows.length ? undefined : t('quotaCard.noWindows'),
  };
}

/** Window labels follow the upstream duration, never assume a fixed pair of windows. */
export function quotaWindowLabel(minutes: number | null | undefined, t: TFunction): string {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0)
    return t('todaySpend.codex.limitWindow');
  if (minutes === 10_080) return t('quotaCard.weeklyLabel');
  if (minutes % 1440 === 0) return t('todaySpend.codex.daysWindow', { days: minutes / 1440 });
  if (minutes === 300) return t('quotaCard.fiveHourLabel');
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.round(minutes)}m`;
}

export function buildCodexUsageCard(
  snapshot: RateLimitSnapshot | null,
  resetSummary: CodexRateLimitResetSummary | null,
  t: TFunction,
  nowMs: number,
  locale?: string,
): UsageCardAccount {
  const windows: UsageCardWindow[] = [];
  const capacityWindow = selectCodexCapacityWindow(snapshot, nowMs);
  for (const key of ['primary', 'secondary'] as const) {
    const window = snapshot?.[key];
    if (!window || !Number.isFinite(window.usedPercent)) continue;
    windows.push({
      key,
      title: quotaWindowLabel(window.windowMinutes, t),
      showRemaining: true,
      window: { utilization: window.usedPercent, resetsAt: window.resetsAt },
      paceWindowMinutes: window.windowMinutes === 10_080 ? 10_080 : undefined,
      capacityWindow: capacityWindow?.slot === key ? capacityWindow : null,
    });
  }
  const details: string[] = [];
  const credits = snapshot?.credits;
  const balance =
    typeof credits?.balance === 'string' ? credits.balance.trim().replace(/,/g, '') : '';
  const numericBalance = balance ? Number(balance) : NaN;
  const hasBalance = Number.isFinite(numericBalance);
  if (hasBalance)
    details.push(
      t('todaySpend.codex.creditsLine', {
        credits: numericBalance.toLocaleString(locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }),
      }),
    );
  if (credits?.unlimited) details.push(t('todaySpend.codex.balanceUnlimited'));
  else if (credits && !credits.hasCredits) details.push(t('todaySpend.codex.balanceDepleted'));
  else if (credits?.hasCredits && !hasBalance) details.push(t('todaySpend.codex.balanceAvailable'));
  if (resetSummary?.hasResetCreditCount)
    details.push(
      t('todaySpend.codex.resetCreditsAvailableLine', { count: resetSummary.availableCount }),
    );
  const expiryAt = formatQuotaResetAt(resetSummary?.earliestExpiryAt, nowMs, locale);
  if (expiryAt) details.push(t('todaySpend.codex.resetCreditEarliestExpiryLine', { at: expiryAt }));
  const reason = snapshot?.rateLimitReachedType;
  const exhausted = windows.some(({ window }) => window.utilization >= 99.95);
  return {
    title: 'ChatGPT',
    planLabel: formatCodexPlanLabel(snapshot?.planType),
    windows,
    details,
    updatedAt: snapshot?.updatedAt,
    emptyText: windows.length ? undefined : t('quotaCard.noWindows'),
    notices:
      exhausted && reason && !reason.includes('credits_depleted')
        ? [
            {
              text: t('todaySpend.codex.limitReached', {
                reason: reason
                  .replace(/[_-]+/g, ' ')
                  .replace(/\b\w/g, (char) => char.toUpperCase()),
              }),
              tone: 'crit',
            },
          ]
        : [],
    ...(!snapshot ? { emptyText: t('quotaCard.waiting') } : {}),
  };
}

/** One pooled subscription account's own snapshot, rendered with the provider's usage card. */
export function buildSubscriptionAccountUsageCard(
  usage: SubscriptionAccountUsage | undefined,
  t: TFunction,
  nowMs: number,
  locale?: string,
): UsageCardAccount | null {
  if (usage?.claude) return buildClaudeUsageCard(usage.claude, t);
  if (!usage?.codex) return null;
  // As in the settings card, the generic bucket stands for the account; an empty one stays empty.
  const bucket = matchCodexBucketForModel(usage.codex.buckets, undefined, nowMs);
  const window = (value: NonNullable<typeof bucket>['primary'] | undefined) =>
    value?.usedPercent === undefined ? null : { ...value, usedPercent: value.usedPercent };
  return buildCodexUsageCard(
    {
      ...bucket,
      primary: window(bucket?.primary),
      secondary: window(bucket?.secondary),
      credits: usage.codex.credits,
    },
    null,
    t,
    nowMs,
    locale,
  );
}

export function buildXaiUsageCard(
  usage: XaiSubscriptionUsageSnapshot | null,
  rateLimit: XaiRateLimitSnapshot | null,
  t: TFunction,
  nowMs: number,
): UsageCardAccount {
  const weekly = isXaiWeeklyUsageCurrent(usage, nowMs) ? usage : null;
  const windows: UsageCardWindow[] = [];
  const details: string[] = [];
  if (weekly && typeof weekly.creditUsagePercent === 'number') {
    windows.push({
      key: 'weekly',
      title: t('quotaCard.weeklyLabel'),
      showRemaining: true,
      window: { utilization: weekly.creditUsagePercent, resetsAt: weekly.resetsAt },
      paceWindowMinutes: 10_080,
      detail: t('todaySpend.xai.accountWeeklyHint'),
    });
    if (
      typeof weekly.prepaidBalance === 'number' &&
      Number.isFinite(weekly.prepaidBalance) &&
      weekly.prepaidBalance > 0
    ) {
      details.push(
        t('todaySpend.xai.extraCreditsLine', { amount: `US$${weekly.prepaidBalance.toFixed(2)}` }),
      );
    }
  }
  if (
    rateLimit &&
    typeof rateLimit.remainingRequests === 'number' &&
    typeof rateLimit.limitRequests === 'number'
  ) {
    details.push(
      t('todaySpend.xai.requestsLine', {
        remaining: rateLimit.remainingRequests.toLocaleString(appI18n.language),
        limit: rateLimit.limitRequests.toLocaleString(appI18n.language),
      }),
    );
  }
  if (
    rateLimit &&
    typeof rateLimit.remainingTokens === 'number' &&
    typeof rateLimit.limitTokens === 'number'
  ) {
    details.push(
      t('todaySpend.xai.tokensLine', {
        remaining: formatCompactTokens(rateLimit.remainingTokens),
        limit: formatCompactTokens(rateLimit.limitTokens),
      }),
    );
  }
  return {
    title: 'Grok',
    planLabel: usage?.planLabel,
    windows,
    details,
    updatedAt: usage?.updatedAt,
    emptyText: windows.length ? undefined : t('todaySpend.xai.noQuotaDetail'),
  };
}

/** All returned Kimi windows retain their own period; never call a monthly window weekly. */

export function miniMaxPlanWindowTitle(window: MiniMaxPlanWindow, t: TFunction): string {
  return t(window.id === 'weekly' ? 'providerAccountUsage.kimi.limit_7d'
    : window.durationMs === 5 * 60 * 60_000 ? 'providerAccountUsage.kimi.limit_5h'
    : 'providerAccountUsage.minimax.currentWindow');
}

export function buildMiniMaxPlanUsageCard(snapshot: MiniMaxPlanUsageSnapshot | null, t: TFunction, nowMs: number): UsageCardAccount {
  const windows = snapshot?.windows.filter(window => window.resetsAt === null || window.resetsAt > nowMs) ?? [];
  return {
    title: t('providerAccountUsage.minimax.title'),
    windows: windows.map(window => ({
      key: `minimax-${window.id}`,
      title: miniMaxPlanWindowTitle(window, t),
      showRemaining: true,
      window: { utilization: 100 - window.remainingPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    })),
    updatedAt: snapshot?.fetchedAt,
    emptyText: windows.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

export function buildKimiUsageCard(snapshot: KimiCodingUsageSnapshot | null, t: TFunction): UsageCardAccount {
  return {
    title: 'Kimi Code',
    windows: snapshot?.windows.map(window => ({
      key: window.id,
      title: t(`providerAccountUsage.kimi.${window.id}`),
      showRemaining: true,
      window: { utilization: window.usedPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
      paceWindowMinutes: kimiUsageWindowMinutes(window.id),
    })) ?? [],
    updatedAt: snapshot?.fetchedAt,
    emptyText: snapshot?.windows.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

/** OpenCode Go exposes independent rolling, weekly, and monthly used meters. */
export function buildOpenCodeGoUsageCard(snapshot: OpenCodeGoUsageSnapshot | null, t: TFunction): UsageCardAccount {
  const labels = {
    rolling: 'providerAccountUsage.kimi.limit_5h',
    weekly: 'providerAccountUsage.kimi.limit_7d',
    monthly: 'providerAccountUsage.kimi.limit_month_total',
  } as const;
  const windows: UsageCardWindow[] = snapshot?.windows.map(window => ({
    key: window.id,
    title: t(labels[window.id]),
    showRemaining: true,
    window: { utilization: window.usedPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    paceWindowMinutes: window.id === 'rolling' ? 300 : window.id === 'weekly' ? 10_080 : undefined,
  })) ?? [];
  return {
    title: 'OpenCode Go',
    windows,
    updatedAt: snapshot?.fetchedAt,
    emptyText: windows.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
    notices: snapshot?.windows.some(window => window.limited) ? [{ text: t('quotaCard.limitRejected'), tone: 'crit' }] : [],
  };
}

export const COMMAND_CODE_WINDOW_LABELS = {
  fiveHour: 'providerAccountUsage.kimi.limit_5h',
  weekly: 'providerAccountUsage.kimi.limit_7d',
  monthly: 'providerAccountUsage.kimi.limit_month_total',
} as const;

/** Command Code exposes 5-hour, weekly, and optional monthly subscription windows. */
export function buildCommandCodeUsageCard(
  snapshot: CommandCodeUsageSnapshot | null,
  t: TFunction,
  nowMs: number,
  locale?: string,
): UsageCardAccount {
  const activeWindows = snapshot?.windows.filter(window => window.resetsAt === null || window.resetsAt > nowMs) ?? [];
  const windows: UsageCardWindow[] = activeWindows.map(window => ({
    key: window.id,
    title: t(COMMAND_CODE_WINDOW_LABELS[window.id]),
    showRemaining: true,
    window: { utilization: window.usedPercent, resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    paceWindowMinutes: window.id === 'fiveHour' ? 300 : window.id === 'weekly' ? 10_080 : undefined,
  }));
  const monthly = activeWindows.find(window => window.id === 'monthly');
  const details: string[] = [];
  if (snapshot && monthly && snapshot.monthlyCreditsGranted !== null && snapshot.monthlyCreditsGranted > 0) {
    const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
    details.push(t('providerAccountUsage.commandCode.creditsLine', {
      remaining: format.format(snapshot.monthlyCredits),
      total: format.format(snapshot.monthlyCreditsGranted),
    }));
  }
  return {
    title: 'Command Code',
    details,
    planLabel: snapshot?.planId ? snapshot.planId.toUpperCase() : undefined,
    windows,
    updatedAt: snapshot?.fetchedAt,
    emptyText: windows.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

export function buildQianfanPersonalUsageCard(snapshot: QianfanPersonalUsageSnapshot | null, t: TFunction, locale?: string): UsageCardAccount {
  const current = snapshot && snapshot.expiresAt > Date.now() ? snapshot : null;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  return {
    title: t('providerAccountUsage.qianfan.title'),
    windows: current ? [{
      key: 'qianfan-personal',
      title: t('providerAccountUsage.kimi.limit_month_total'),
      showRemaining: true,
      window: { utilization: 100 * (current.used / current.total), resetsAt: null },
    }] : [],
    updatedAt: current?.fetchedAt,
    details: current
      ? [t(current.unit === 'credits' ? 'providerAccountUsage.mimo.creditsLine' : 'providerAccountUsage.qianfan.tokensLine', {
          remaining: number.format(current.total - current.used), total: number.format(current.total),
        }), t('providerAccountUsage.mimo.expiresAt', { at: date.format(current.expiresAt) })]
      : undefined,
    emptyText: current ? undefined : t('quotaCard.waiting'),
  };
}

export function buildBailianPersonalUsageCard(snapshot: BailianPersonalUsageSnapshot | null, t: TFunction): UsageCardAccount {
  const current = snapshot && (snapshot.resetsAt === null || snapshot.resetsAt > Date.now()) ? snapshot : null;
  return {
    title: t('providerAccountUsage.bailian.title'),
    windows: current ? [{
      key: 'bailian-monthly',
      title: t('providerAccountUsage.kimi.limit_month_total'),
      showRemaining: true,
      window: { utilization: current.usedPercent, resetsAt: current.resetsAt === null ? null : current.resetsAt / 1000 },
    }] : [],
    updatedAt: current?.fetchedAt,
    emptyText: current ? undefined : t('quotaCard.waiting'),
  };
}

export function buildBailianCodingUsageCard(snapshot: BailianCodingUsageSnapshot | null, t: TFunction, locale: string, now = Date.now()): UsageCardAccount {
  const labels = {
    per5Hour: 'providerAccountUsage.kimi.limit_5h',
    perWeek: 'providerAccountUsage.kimi.limit_7d',
    perBillMonth: 'providerAccountUsage.kimi.limit_month_total',
  } as const;
  const format = new Intl.NumberFormat(locale);
  const current = snapshot?.windows.filter(window => window.resetsAt === null || window.resetsAt > now) ?? [];
  return {
    title: 'Bailian Coding Plan',
    planLabel: snapshot?.level ?? undefined,
    windows: current.map(window => ({
      key: window.id,
      title: t(labels[window.id]),
      showRemaining: true,
      window: { utilization: 100 * (1 - window.remaining / window.total), resetsAt: window.resetsAt === null ? null : window.resetsAt / 1000 },
    })),
    details: current.map(window => `${t(labels[window.id])} · ${format.format(window.remaining)} / ${format.format(window.total)}`),
    updatedAt: snapshot?.fetchedAt,
    emptyText: current.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

export function buildStepFunPlanUsageCard(
  snapshot: StepFunPlanUsageSnapshot | null,
  t: TFunction,
  locale: string,
  now = Date.now(),
): UsageCardAccount {
  const format = new Intl.NumberFormat(locale);
  const buckets = currentStepFunPlanBuckets(snapshot, now);
  const windows = buckets.map((bucket, index) => ({
    key: `stepfun-plan-${index}`,
    title: t('providerAccountUsage.stepFunPlan.allowance'),
    showRemaining: true,
    window: { utilization: bucket.usedPercent, resetsAt: bucket.resetsAt === null ? null : bucket.resetsAt / 1000 },

  }));
  return {
    title: 'Step Plan', windows, updatedAt: snapshot?.fetchedAt,
    details: buckets.flatMap(bucket => {
      const credits = `${format.format(BigInt(bucket.remaining))} / ${format.format(BigInt(bucket.total))} Credits`;
      const at = formatPlanPeriodEndAt(bucket.resetsAt ?? bucket.expiresAt, now, locale);
      return at ? [credits, t(bucket.resetsAt === null
        ? 'providerAccountUsage.stepFunPlan.expiresAt'
        : 'providerAccountUsage.stepFunPlan.resetsAt', { at })] : [credits];
    }),
    emptyText: windows.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

function formatMimoCompactCredits(credits: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(credits);
  } catch {
    return Math.round(credits).toLocaleString(locale);
  }
}

function formatPlanPeriodEndAt(
  resetsAtMs: number | null,
  nowMs: number,
  locale?: string,
): string | null {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) return null;
  const date = new Date(resetsAtMs);
  if (!Number.isFinite(date.getTime())) return null;
  const now = new Date(nowMs);
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear) return formatQuotaResetAt(resetsAtMs / 1000, nowMs, locale);
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  const dateText = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
  return `${dateText} ${time}`;
}

/** 小米 MiMo Token Plan 套餐配额卡：展示整周期余量、剩余 credits 与恢复/到期时间。 */
export function buildCopilotUsageCard(snapshot: CopilotUsageSnapshot | null, t: TFunction, now: number, locale?: string): UsageCardAccount {
  const active = currentCopilotUsage(snapshot, now);
  const details: string[] = [];
  if (active?.unit && (active.used !== null || active.remaining !== null)) {
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
    const unit = t(`providerAccountUsage.copilot.${active.unit}`);
    if (active.used !== null) details.push(t('providerAccountUsage.copilot.used', { value: number.format(active.used), unit }));
    if (active.remaining !== null) details.push(t('providerAccountUsage.copilot.remaining', { value: number.format(active.remaining), unit }));
  } else if (active?.state === 'shared') {
    details.push(t(active.hasQuota === false ? 'providerAccountUsage.copilot.sharedExhausted' : 'providerAccountUsage.copilot.shared'));
  } else if (active?.state === 'unlimited') {
    details.push(t('providerAccountUsage.copilot.unlimited'));
  }
  const reset = formatQuotaResetAt(active?.resetsAt == null ? null : active.resetsAt / 1000, now, locale);
  if (reset) details.push(t('providerAccountUsage.mimo.resetsAt', { at: reset }));
  return {
    title: 'GitHub Copilot',
    planLabel: snapshot?.plan.replace(/[_-]/g, ' '),
    updatedAt: snapshot?.fetchedAt,
    details,
    windows: active?.percentRemaining == null ? [] : [{
      key: 'copilot-period',
      title: t('providerAccountUsage.mimo.period'),
      showRemaining: true,
      window: { utilization: 100 - active.percentRemaining, resetsAt: active.resetsAt === null ? null : active.resetsAt / 1000 },
    }],
    emptyText: details.length ? undefined : t(snapshot ? 'quotaCard.noWindows' : 'quotaCard.waiting'),
  };
}

export function buildMimoTokenPlanUsageCard(
  snapshot: MimoTokenPlanUsageSnapshot | null,
  t: TFunction,
  nowMs: number,
  locale?: string,
): UsageCardAccount {
  if (!snapshot) {
    return {
      title: 'MiMo Token Plan',
      windows: [],
      emptyText: t('quotaCard.waiting'),
    };
  }
  const current = currentMimoTokenPlanSnapshot(snapshot, nowMs);
  if (!current) {
    return {
      title: 'MiMo Token Plan',
      planLabel: snapshot.planCode ? snapshot.planCode.toUpperCase() : undefined,
      windows: [],
      updatedAt: snapshot.fetchedAt,
      emptyText: t('quotaCard.noWindows'),
    };
  }
  const details: string[] = [];
  if (current.totalCredits > 0) {
    details.push(
      t('providerAccountUsage.mimo.creditsLine', {
        remaining: formatMimoCompactCredits(current.remainingCredits, locale),
        total: formatMimoCompactCredits(current.totalCredits, locale),
      }),
    );
  }
  const periodEndText = formatPlanPeriodEndAt(current.resetsAt, nowMs, locale);
  if (periodEndText) {
    details.push(
      t(
        current.autoRenew === false
          ? 'providerAccountUsage.mimo.expiresAt'
          : 'providerAccountUsage.mimo.resetsAt',
        { at: periodEndText },
      ),
    );
  }
  return {
    title: 'MiMo Token Plan',
    planLabel: current.planCode ? current.planCode.toUpperCase() : undefined,
    windows: [
      {
        key: 'mimo-period',
        title: t('providerAccountUsage.mimo.period'),
        showRemaining: true,
        window: {
          utilization: current.usedPercent,
          resetsAt: current.resetsAt === null ? null : current.resetsAt / 1000,
        },
      },
    ],
    details,
    updatedAt: snapshot.fetchedAt,
  };
}
