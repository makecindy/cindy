import { modelAccountQuotaStatus, modelQuotaWarning } from './modelAccountQuotaStatus';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import {
  computeWeightedQuotaPool,
  extractAccountQuotaState,
  shouldShowRecoveryPreview,
  summarizePoolExpiring,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { Tip } from '@/components/ui/tooltip';
import { QUOTA_PIE_SIZE, QuotaLeftPie, QuotaRecoveryBlock } from '@/components/status/MixedBalanceCard';
import { MixedBalanceSummary, useMixedBalanceLookup } from './MixedBalance';
import { useModelPickerAccount } from './ModelPickerAccount';
import { useModelSourceNow, useModelSourceUsage } from './ModelSourceDetails';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts';
import { pickerAccountWeeklyQuota, type ProviderUsageSnapshots } from './useProviderWeeklyQuota';
import { QUOTA_SPARE_TEXT_CLASS } from '../status/QuotaBar';
import { formatQuotaResetCountdown, formatQuotaResetDuration } from '../status/usageCardModel';

export function useModelPoolQuota(providerId: string, deviceId?: string | null, fallback?: ProviderUsageSnapshots) {
  const { t } = useTranslation();
  const account = useModelPickerAccount(providerId, deviceId);
  const now = useModelSourceNow() || Date.now();
  const directoryUsage = useModelSourceUsage(providerId);
  // Explicit rail devices must never borrow the open directory's snapshots.
  const legacy = !account ? (deviceId === undefined ? directoryUsage : fallback) : null;
  const legacyUsage: SubscriptionAccountUsage | null = legacy?.source === 'claude' && legacy.claude
    ? { claude: legacy.claude }
    : legacy?.source === 'codex' && legacy.codex?.buckets ? { codex: { credits: null,
        buckets: Object.fromEntries(Object.entries(legacy.codex.buckets).map(([key, bucket]) => {
          const window = (w: typeof bucket.primary) => w ? { usedPercent: w.usedPercent, windowMinutes: w.windowMinutes ?? null, resetsAt: w.resetsAt ?? null } : null;
          return [key, { limitId: bucket.limitId ?? null, limitName: bucket.limitName ?? null, updatedAt: null,
            primary: window(bucket.primary), secondary: window(bucket.secondary) }];
        })),
      } } : null;
  const accounts = account?.members ?? (account?.usage ? [account] : legacyUsage ? [{ usage: legacyUsage, identity: providerId }] : []);
  const quotaProviderId = account?.kind ?? (legacy?.source === 'codex' ? 'openai' : legacy?.source === 'claude' ? 'anthropic' : providerId);
  const weightedPool: WeightedQuotaPoolResult | null = accounts.length > 0
    ? computeWeightedQuotaPool(
        accounts.map((member, index) => {
          const id = 'id' in member && typeof member.id === 'string' ? member.id : String(index);
          const identity = member.identity ?? t('providerGroup.member.accountFallback', { index: index + 1 });
          const plan =
            ('planDisplayName' in member ? member.planDisplayName : undefined)
            ?? ('planTier' in member ? member.planTier : undefined)
            ?? ('planType' in member ? member.planType : undefined)
            ?? ('plan' in member ? member.plan : undefined)
            ?? null;
          const capacity = 'capacity' in member ? member.capacity : undefined;
          return {
            id,
            name: identity,
            family: quotaProviderId,
            plan,
            capacity,
            usage: member.usage,
          };
        }),
        now,
      )
    : null;
  const extractedList = accounts.map((member) => extractAccountQuotaState({ usage: member.usage }, now));
  const anyRunnable = accounts.length >= 2 && extractedList.some((ext) => ext !== null && ext.usableNowPercent > 0);
  const members = accounts.map((member, index) => {
    const quota = pickerAccountWeeklyQuota(quotaProviderId, member, now);
    const status = modelAccountQuotaStatus(quotaProviderId, member.usage, now);
    const extracted = extractedList[index] ?? null;
    const id = 'id' in member && typeof member.id === 'string' ? member.id : String(index);
    // The pool leaves out accounts it cannot read, so positions do not line up: match by id.
    const weightedMember = weightedPool?.members.find((item) => item.id === id) ?? null;
    // "Use freely" is about the cycle: its own reset, never the 5h countdown shown while throttled.
    const cycleResetsAt = extracted?.mainWindow
      ? (extracted.mainWindow.resetsAtMs !== null ? extracted.mainWindow.resetsAtMs / 1000 : null)
      : quota?.shortThrottled ? null : quota?.resetsAt ?? null;
    const recovery = status.pending ? t('quotaCard.resetPending')
      : status.reset ? t('subscriptionAccounts.quotaRecoverIn', { duration: formatQuotaResetDuration(status.reset, now, t) })
      : t('subscriptionAccounts.quotaExhausted');
    const preferredRemaining = extracted !== null
      ? Math.round(anyRunnable ? extracted.cycleRemainingPercent : extracted.usableNowPercent)
      : quota ? Math.round(100 - quota.usedPercent) : null;
    return {
      id,
      status,
      recovery: status.limited ? recovery : null,
      fiveHourLabel: status.fiveHourExhausted ? t('subscriptionAccounts.quotaFiveHourExhausted')
        : status.fiveHourRemaining !== null ? t('subscriptionAccounts.quotaFiveHourRemaining', { percent: status.fiveHourRemaining }) : null,
      identity: member.identity ?? t('providerGroup.member.accountFallback', { index: index + 1 }),
      remaining: preferredRemaining,
      cycleRemaining: extracted !== null ? Math.round(extracted.cycleRemainingPercent) : null,
      sharePercent: weightedPool?.hasWeightedCapacity && weightedMember && weightedMember.sharePercent > 0
        ? weightedMember.sharePercent
        : null,
      weight: weightedMember?.share ?? 1,
      resetsAt: quota?.resetsAt,
      reset: formatQuotaResetCountdown(quota?.resetsAt, now, t),
      cycleResetsAt,
      cycleReset: formatQuotaResetCountdown(cycleResetsAt, now, t),
    };
  });
  if (!members?.length) return null;
  const overview = subscriptionQuotaOverview(
    members.map((member) => ({
      remaining: member.cycleRemaining ?? member.remaining,
      resetsAt: member.cycleResetsAt,
      weight: member.weight,
    })),
    now,
  );
  const average = overview.average === null ? null : (weightedPool?.usableNowPercent ?? overview.average);
  const warning = modelQuotaWarning(members.map(m => m.status));
  const warningLabel = !warning ? null : warning.kind === 'low'
    ? t('subscriptionAccounts.quotaFiveHourRemaining', { percent: warning.remaining })
    : warning.pending ? t('quotaCard.resetPending')
    : warning.reset ? t('subscriptionAccounts.quotaRecoverIn', { duration: formatQuotaResetDuration(warning.reset, now, t) })
    : t('subscriptionAccounts.quotaExhausted');
  const nextReset = overview.nextResetIndex === null ? null : members[overview.nextResetIndex];
  const mergedMembers = members.map((member, index) => {
    const judged = overview.members[index]!;
    return {
      ...member,
      remaining: judged.remaining === null ? null : member.remaining,
      resetLevel: judged.resetLevel,
      resetSoon: judged.resetSoon,
    };
  });
  const expiringItems = mergedMembers
    .filter((member) => member.resetSoon && member.remaining !== null && member.cycleResetsAt != null)
    .map((member) => ({
      key: member.id,
      remaining: member.cycleRemaining ?? member.remaining!,
    }));
  const poolExpiringPercent =
    members.length > 1 && expiringItems.length > 0
      ? summarizePoolExpiring(expiringItems, weightedPool)?.poolPercent ?? null
      : null;
  return {
    ...overview,
    average,
    weightedPool,
    now,
    shortThrottled: weightedPool?.shortThrottled ?? false,
    cycleRemaining: weightedPool?.cycleRemainingPercent ?? null,
    poolExpiringPercent,
    isPool: members.length > 1,
    hasAccountDetails: !!account,
    warning,
    warningLabel,
    resetParts: t('quotaCard.resetIn', { duration: '{time}' }).split('{time}'),
    resetDescription: nextReset
      ? [nextReset.cycleReset, t('quotaCard.remainingPercent', { percent: overview.members[overview.nextResetIndex!].remaining })].join(' · ')
      : null,
    label:
      average === null
        ? t('subscriptionAccounts.quotaUpdating')
        : t(members.length > 1 ? 'subscriptionAccounts.quotaAverage' : 'quotaCard.remainingPercent', { percent: average }),
    members: mergedMembers,
  };
}
export type ModelPoolQuota = NonNullable<ReturnType<typeof useModelPoolQuota>>;

/** accountInTitle: the caller's title already names the only account, so its line would repeat it. */
export function ModelPoolQuotaDetails({ pool, accountInTitle = false }: { pool: ModelPoolQuota; accountInTitle?: boolean }) {
  const { t } = useTranslation();
  const wp = pool.weightedPool;
  const hasLockedCycle =
    pool.shortThrottled
    && pool.average !== null
    && pool.cycleRemaining !== null
    && pool.cycleRemaining > pool.average + 1;
  const tokensText =
    wp?.totalUsableTokens != null && wp.totalFullTokens != null
      ? t('modelGroups.balance.tokensRemaining', {
          remaining: formatCapacityTokens(wp.totalUsableTokens),
          total: formatCapacityTokens(wp.totalFullTokens),
        })
      : wp?.totalRemainingTokens != null
        ? t('modelGroups.balance.tokensRemainingPartial', {
            remaining: formatCapacityTokens(wp.totalRemainingTokens),
          })
        : null;
  return (
    <div className="space-y-2">
      <div>
        <div>
          {hasLockedCycle
            ? `${pool.label} · ${t('modelGroups.balance.cycleRemaining', { percent: pool.cycleRemaining })}`
            : `${pool.label} · ${t('quotaCard.weeklyLabel')}`}
        </div>
        {tokensText && <div className="text-11 opacity-75 tabular-nums">{tokensText}</div>}
      </div>
      {wp?.recovery && shouldShowRecoveryPreview(wp, pool.now) && (
        <QuotaRecoveryBlock recovery={wp.recovery} nowMs={pool.now} t={t} plain maxWaves={2} />
      )}
      {pool.members.map((member, index) => (
        <div key={index}>
          {pool.hasAccountDetails && (pool.isPool || !accountInTitle) && <div>
            {member.identity}
            {pool.isPool && member.sharePercent !== null && (
              <span className="ml-1 text-11 opacity-70 tabular-nums">
                {t('modelGroups.balance.memberShare', { percent: member.sharePercent })}
              </span>
            )}
            {' · '}
            {member.remaining === null
              ? '—'
              : t('quotaCard.remainingPercent', { percent: member.remaining })}
            {member.remaining !== null && member.cycleRemaining !== null && member.cycleRemaining > member.remaining + 1 && (
              <span className="ml-1 text-11 opacity-70 tabular-nums">
                ({t('modelGroups.balance.cycleRemaining', { percent: member.cycleRemaining })})
              </span>
            )}
          </div>}
          {member.fiveHourLabel && <div className={member.status.limited ? 'opacity-70' : member.status.low ? 'text-[var(--quota-bar-warn)]' : undefined}>{member.fiveHourLabel}</div>}
          {member.recovery && <div className="opacity-70">{member.recovery}</div>}
          {member.resetSoon && member.cycleReset ? (
            <div className={QUOTA_SPARE_TEXT_CLASS}>
              {t('subscriptionAccounts.quotaResetSoon')} · {member.cycleReset}
            </div>
          ) : member.reset ? (
            <div>{member.reset}</div>
          ) : null}
        </div>
      ))}
      {pool.isPool && <div className="text-11">{t('subscriptionAccounts.quotaAverageHint')}</div>}
      {!!pool.resetSoonCount && (
        <div className="text-11">{t('subscriptionAccounts.quotaResetHint')}</div>
      )}
    </div>
  );
}

/** One overview per provider section. Opening details never changes the model or account. */
export function ModelPoolQuotaSummary({ providerId, sourceName }: { providerId: string; sourceName?: string }) {
  const { t } = useTranslation();
  const pool = useModelPoolQuota(providerId);
  const [open, setOpen] = useState(false);
  // 一条路由、或有几个账号的供应商：与左栏那一格一样写成员的平均余额。
  // 非供应商分组标题(如「推荐」)里写上简洁来源名，让用户一眼看清是谁的额度。
  const mixed = useMixedBalanceLookup()(providerId);
  if (mixed) return <MixedBalanceSummary balance={mixed} {...(sourceName ? { sourceName: mixed.name || sourceName } : {})} />;
  if (!pool) return null;
  const warning = pool.resetSoonCount ? t('subscriptionAccounts.quotaResetSoon') : null;
  return (
    <Tip
      text={<ModelPoolQuotaDetails pool={pool} />}
      side="bottom"
      controlledOpen={open || undefined}
      onOpenChange={setOpen}
      contentClassName="max-w-[320px] break-words"
    >
      <button
        type="button"
        data-pool-quota-summary
        aria-expanded={open}
        aria-label={[sourceName, pool.label, pool.warningLabel, warning, pool.resetDescription].filter(Boolean).join(' · ')}
        onClick={() => setOpen((value) => !value)}
        className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-1 rounded-full text-12 font-normal text-[var(--text-secondary)]"
      >
        {sourceName && <span className="truncate" data-quota-source-name>{sourceName}</span>}
        <span className="tabular-nums">{pool.average === null ? pool.label : `${pool.average}%`}</span>
        {pool.poolExpiringPercent !== null && (
          <span data-pool-reset-soon className="inline-flex">
            <QuotaLeftPie percent={pool.poolExpiringPercent} size={QUOTA_PIE_SIZE.inline} />
          </span>
        )}
        {pool.warningLabel && <span data-quota-warning className={pool.warning?.kind === 'limited' ? 'text-[var(--text-tertiary)]' : 'text-[var(--quota-bar-warn)]'}>· {pool.warningLabel}</span>}
        {!pool.warningLabel && pool.reset && (
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1 text-left tabular-nums">
            <span aria-hidden>·</span>
            <span>{pool.reset.remaining}%</span>
            {pool.resetParts[0] && <span>{pool.resetParts[0]}</span>}
            <span data-pool-reset-time className={pool.reset.level === 'crit' || pool.reset.level === 'warn' ? QUOTA_SPARE_TEXT_CLASS : undefined}>{pool.reset.time}</span>
            {pool.resetParts[1] && <span>{pool.resetParts[1]}</span>}
          </span>
        )}
      </button>
    </Tip>
  );
}
