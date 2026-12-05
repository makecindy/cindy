/**
 * Quiet local subscription capacity reference strip shown beneath an account's quota windows
 * in Settings -> Model Providers -> Subscription Accounts.
 */
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  formatCapacityMoney,
  formatCapacityTokens,
  primaryCapacityEstimates,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import {
  computeWeightedQuotaPool,
  memberRecoveryTargetPercent,
  shouldShowRecoveryPreview,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { QUOTA_FILL_COLOR_CLASSES, QUOTA_TEXT_COLOR_CLASSES } from '../status/QuotaBar';
import { QuotaRecoveryBlock } from '../status/MixedBalanceCard';
import { DEFAULT_USAGE_CURRENCY } from '../../../shared/regionalMoney';
import type { SubscriptionAccountView } from '../../../shared/subscriptionAccounts';

function estimateTooltip(
  estimate: SubscriptionCapacityEstimate,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (estimate.status === 'ready') {
    if (estimate.cacheReadRatio !== null) {
      return t('subscriptionAccounts.capacity.provenanceCache', {
        samples: estimate.sampleCount,
        delta: Math.round(estimate.observedDeltaPercent),
        cache: Math.round(estimate.cacheReadRatio * 100),
      });
    }
    return t('subscriptionAccounts.capacity.provenance', {
      samples: estimate.sampleCount,
      delta: Math.round(estimate.observedDeltaPercent),
    });
  }
  return t('subscriptionAccounts.capacity.warmingDetail', {
    target: estimate.requiredDeltaPercent,
  });
}

function estimateValueText(
  estimate: SubscriptionCapacityEstimate,
  locale: string | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): { text: string; ready: boolean } {
  const currency = DEFAULT_USAGE_CURRENCY;
  if (estimate.status === 'ready' && estimate.fullUsd !== null) {
    const full = formatCapacityMoney(estimate.fullUsd, currency, locale);
    const remaining =
      estimate.remainingUsd !== null
        ? formatCapacityMoney(estimate.remainingUsd, currency, locale)
        : null;
    const tokens =
      estimate.fullTokens !== null && estimate.fullTokens > 0
        ? formatCapacityTokens(estimate.fullTokens)
        : null;
    if (remaining && tokens) {
      return {
        ready: true,
        text: t('subscriptionAccounts.capacity.readyFull', { full, remaining, tokens }),
      };
    }
    if (tokens) {
      return {
        ready: true,
        text: t('subscriptionAccounts.capacity.readyTokens', { full, tokens }),
      };
    }
    if (remaining) {
      return {
        ready: true,
        text: t('subscriptionAccounts.capacity.readyRemaining', { full, remaining }),
      };
    }
    return { ready: true, text: full };
  }
  const current = Math.round(estimate.observedDeltaPercent);
  return {
    ready: false,
    text:
      current > 0
        ? t('subscriptionAccounts.capacity.warmingProgress', {
            current,
            target: estimate.requiredDeltaPercent,
          })
        : t('subscriptionAccounts.capacity.warmingEmpty'),
  };
}

export function SubscriptionCapacityStrip({
  estimates,
  locale,
}: {
  estimates: readonly SubscriptionCapacityEstimate[] | undefined;
  locale: string | undefined;
}) {
  const { t } = useTranslation();
  if (!estimates || estimates.length === 0) return null;

  const primaryList = primaryCapacityEstimates(estimates);
  const multi = primaryList.length >= 2;
  const primary = primaryList[0]!;
  const labelKey =
    !multi && primary.windowMinutes >= 28 * 1440
      ? 'subscriptionAccounts.capacity.monthlyLabel'
      : !multi && primary.windowMinutes < 6 * 1440
        ? 'menubar.fact.windowCapacity'
        : 'subscriptionAccounts.capacity.weeklyLabel';

  if (!multi) {
    const value = estimateValueText(primary, locale, t);
    return (
      <div
        data-testid="subscription-account-capacity"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 pb-2 pt-0.5 text-12 tabular-nums text-[var(--text-secondary)]"
      >
        <span className="inline-flex items-center gap-1.5 text-[var(--text-tertiary)]">
          <span>{t(labelKey)}</span>
          <Tip text={estimateTooltip(primary, t)}>
            <span
              tabIndex={0}
              aria-label={estimateTooltip(primary, t)}
              className="inline-flex cursor-help items-center text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] rounded"
            >
              <Info size={12} aria-hidden="true" />
            </span>
          </Tip>
        </span>
        <span className={value.ready ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}>
          {value.text}
        </span>
      </div>
    );
  }

  return (
    <div
      data-testid="subscription-account-capacity"
      className="space-y-1 px-4 pb-2 pt-0.5 text-12 tabular-nums text-[var(--text-secondary)]"
    >
      <div className="text-[var(--text-tertiary)]">{t(labelKey)}</div>
      <div className="space-y-1">
        {primaryList.map((estimate) => {
          const value = estimateValueText(estimate, locale, t);
          const tipText = estimateTooltip(estimate, t);
          return (
            <div key={estimate.poolKey} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
              <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
                <span>{estimate.poolLabel ?? estimate.poolKey}</span>
                <Tip text={tipText}>
                  <span
                    tabIndex={0}
                    aria-label={tipText}
                    className="inline-flex cursor-help items-center text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] rounded"
                  >
                    <Info size={12} aria-hidden="true" />
                  </span>
                </Tip>
              </span>
              <span className={value.ready ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}>
                {value.text}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Compute weighted pool summary across active (non-paused) accounts in a Settings section. */
export function computeSettingsAccountsPool(
  accounts: readonly SubscriptionAccountView[],
  family: string,
  nowMs: number,
): WeightedQuotaPoolResult | null {
  const active = accounts.filter((account) => !account.paused);
  if (active.length < 2) return null;
  const computed = computeWeightedQuotaPool(
    active.map((account, index) => ({
      id: account.id,
      name: account.label || account.identity || `#${index + 1}`,
      family,
      plan:
        account.planDisplayName?.trim()
        || account.planTier?.trim()
        || account.planType?.trim()
        || account.plan?.trim()
        || null,
      capacity: account.capacity,
      usage: account.usage,
    })),
    nowMs,
  );
  return computed.measuredMemberCount >= 2 && computed.usableNowPercent !== null ? computed : null;
}

/**
 * Quiet pool summary banner rendered above multi-account lists in Settings
 * (local SubscriptionAccountsSection, remote OwnRemoteProviders / OwnRemotePluginEngines,
 * and ProviderGroup member lists).
 */
export function PoolQuotaSummaryBanner({
  pool,
  nowMs = Date.now(),
  className,
}: {
  pool: WeightedQuotaPoolResult | null;
  nowMs?: number;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!pool || pool.measuredMemberCount < 2 || pool.usableNowPercent === null) return null;
  const left = pool.usableNowPercent;
  const level = remainingQuotaLevel(left);
  const hasLockedCycle =
    pool.shortThrottled
    && pool.cycleRemainingPercent !== null
    && pool.cycleRemainingPercent > left + 1;
  const tokensText =
    pool.totalUsableTokens != null && pool.totalFullTokens != null
      ? t('modelGroups.balance.tokensRemaining', {
          remaining: formatCapacityTokens(pool.totalUsableTokens),
          total: formatCapacityTokens(pool.totalFullTokens),
        })
      : pool.totalRemainingTokens != null
        ? t('modelGroups.balance.tokensRemainingPartial', {
            remaining: formatCapacityTokens(pool.totalRemainingTokens),
          })
        : null;
  const hasRecovery = shouldShowRecoveryPreview(pool, nowMs);

  return (
    <div
      data-testid="settings-pool-quota-summary"
      className={cn(
        'mt-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-chip)]/50 px-3.5 py-2.5 text-12 tabular-nums',
        className,
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-medium text-[var(--text-primary)]">
            {t('quotaCard.remainingPercent', { percent: left })}
          </span>
          {tokensText && (
            <span className="text-11 text-[var(--text-secondary)]">{tokensText}</span>
          )}
        </div>
        {hasLockedCycle && pool.cycleRemainingPercent !== null && (
          <span className={cn('text-11', QUOTA_TEXT_COLOR_CLASSES[level])}>
            {t('modelGroups.balance.cycleRemaining', { percent: pool.cycleRemainingPercent })}
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={left}
        aria-label={t('quotaCard.remainingPercent', { percent: left })}
        data-testid="settings-pool-segmented-bar"
        className="mt-2 flex h-[7px] w-full gap-1.5"
      >
        {pool.members.map((member) => {
          const memberLeft = Math.round(Math.max(0, Math.min(100, member.usableNowPercent)));
          const memberLevel = remainingQuotaLevel(memberLeft);
          const memberRecovery = memberRecoveryTargetPercent(member, nowMs);
          const showMemberRecovery = memberRecovery !== null && memberRecovery > memberLeft + 0.5;
          const tipParts = [
            member.name,
            t('modelGroups.balance.memberShare', { percent: member.sharePercent }),
            t('quotaCard.remainingPercent', { percent: memberLeft }),
            member.lockedByShortPercent > 0
              ? t('modelGroups.balance.cycleRemaining', { percent: member.cycleRemainingPercent })
              : null,
          ].filter(Boolean);
          return (
            <Tip key={member.id} text={tipParts.join(' · ')}>
              <div
                data-pool-segment-id={member.id}
                data-pool-segment-share={member.sharePercent}
                data-pool-segment-remaining={memberLeft}
                className="relative h-full min-w-[10px] overflow-hidden rounded-full bg-[var(--quota-bar-track)]"
                style={{ flexGrow: Math.max(member.share, 0.04), flexBasis: 0 }}
              >
                {showMemberRecovery && (
                  <div
                    data-quota-cycle-layer={Math.round(memberRecovery)}
                    aria-hidden="true"
                    className={cn(
                      'absolute inset-y-0 left-0 rounded-full bg-[var(--quota-bar-fill)] opacity-35',
                      memberRecovery < 98.5 && 'border-r border-dashed border-[var(--text-secondary)]',
                    )}
                    style={{
                      width: `${memberRecovery}%`,
                      backgroundImage:
                        'repeating-linear-gradient(-45deg, transparent, transparent 3px, currentColor 3px, currentColor 4px)',
                    }}
                  />
                )}
                <div
                  className={cn(
                    'relative h-full rounded-full transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
                    memberLeft > 0 && 'min-w-[4px]',
                    QUOTA_FILL_COLOR_CLASSES[memberLevel],
                  )}
                  style={{ width: `${memberLeft}%` }}
                />
              </div>
            </Tip>
          );
        })}
      </div>
      {hasRecovery && (
        <div className="mt-2 border-t border-[var(--border-default)]/70 pt-1.5">
          <QuotaRecoveryBlock recovery={pool.recovery} nowMs={nowMs} t={t} plain maxWaves={2} />
        </div>
      )}
    </div>
  );
}
