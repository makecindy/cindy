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
import { Tip } from '@/components/ui/tooltip';
import { DEFAULT_USAGE_CURRENCY } from '../../../shared/regionalMoney';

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
