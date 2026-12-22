import React from 'react';
import type { TFunction } from 'i18next';
import { Sparkles } from 'lucide-react';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';
import { formatQuotaRemainingDuration } from '@/lib/compactQuotaCountdown';
import { EXPIRING_ROWS, expiringLeft, sortExpiring } from '@cindy/maker-shared/mixed-balance';
import {
  memberRecoveryTargetPercent,
  poolRecoveryTargetPercent,
  projectPoolPercentAt,
  shouldShowRecoveryPreview,
  summarizePoolExpiring,
  type QuotaRecoveryForecast,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import { cn } from '@/lib/utils';

import { QUOTA_FILL_COLOR_CLASSES, QUOTA_SPARE_TEXT_CLASS, QUOTA_TEXT_COLOR_CLASSES, QuotaBar } from './QuotaBar';
import { formatQuotaResetDuration, type UsageCardExpiring } from './usageCardModel';

export { EXPIRING_ROWS, expiringLeft, sortExpiring };

export const QUOTA_PIE_SIZE = { inline: 8, corner: 6 } as const;

export function QuotaLeftPie({ percent, size = QUOTA_PIE_SIZE.inline, className }: { percent: number; size?: number; className?: string }) {
  const left = Math.max(0, Math.min(100, percent));
  const visual = left > 0 ? Math.max(8, left) : 0;
  const outer = 5;
  const circumference = 2 * Math.PI * (outer / 2);
  return (
    <svg data-quota-left-pie={Math.round(left)} aria-hidden width={size} height={size} viewBox="0 0 10 10" className={cn('shrink-0', className)}>
      <circle cx="5" cy="5" r={outer} className="fill-[var(--quota-bar-track)]" />
      <circle cx="5" cy="5" r={outer / 2} fill="none" strokeWidth={outer} transform="rotate(-90 5 5)"
        className="stroke-[var(--quota-bar-spare)]" strokeDasharray={`${(visual / 100) * circumference} ${circumference}`} />
    </svg>
  );
}

export function mixedBalanceSegments(balance: RouteBalance, t: TFunction, nowMs = Date.now()): React.ReactNode[] {
  const left = balance.left ?? 0;
  const level = remainingQuotaLevel(left);
  const [before, after = ''] = t('quotaCard.remainingPercent', { percent: '' }).split('');
  const soon = summarizePoolExpiring(balance.resetSoon, balance.pool)?.poolPercent ?? null;
  const nextWave = balance.pool?.recovery.nextWave ?? null;
  const shortThrottled = balance.pool?.shortThrottled === true;
  const showRecoveryHint =
    nextWave !== null
    && nextWave.deltaPercent >= 5
    && (shortThrottled || left <= 30);
  const recoveryDuration = showRecoveryHint
    ? formatQuotaRemainingDuration(nextWave.atMs - nowMs, t, { compact: true })
    : null;
  const recoveryTarget =
    showRecoveryHint && balance.pool
      ? (projectPoolPercentAt(balance.pool, nextWave.atMs, nowMs) ?? nextWave.projectedPercent)
      : nextWave?.projectedPercent ?? null;
  return [
    <span key="mixed" data-testid="task-usage-mixed" data-mixed-remaining={left}>
      {before}
      {level !== 'normal' ? <span className={QUOTA_TEXT_COLOR_CLASSES[level]}>{left}</span> : left}
      {after}
    </span>,
    ...(showRecoveryHint && recoveryDuration && recoveryTarget !== null ? [
      <span key="mixed-recovery" data-testid="task-usage-recovery" className="text-[var(--text-secondary)]">
        {`${recoveryDuration} → ${recoveryTarget}%`}
      </span>,
    ] : []),
    ...(soon !== null ? [
      <span key="mixed-expiring" data-testid="task-usage-expiring" className="inline-flex items-center gap-1">
        <QuotaLeftPie percent={soon} />
        {t('modelGroups.balance.expiringShort')}
      </span>,
    ] : []),
  ];
}

export function QuotaCardDivider() {
  return <div aria-hidden="true" className="mx-4 my-1.5 h-px bg-[var(--border-default)]" />;
}

export function MixedBalanceHeader({
  balance,
  t,
  nowMs = Date.now(),
  isSmartRoute = false,
  strategyLabel = null,
}: {
  balance: RouteBalance;
  t: TFunction;
  nowMs?: number;
  isSmartRoute?: boolean;
  strategyLabel?: string | null;
}) {
  const left = balance.left;
  const level = left == null ? 'normal' : remainingQuotaLevel(left);
  const pool = balance.pool ?? null;
  const cycleLeft = pool?.cycleRemainingPercent ?? null;
  const hasLockedCycle = left != null && cycleLeft != null && cycleLeft > left + 1;
  const tokensText =
    pool?.totalUsableTokens != null && pool.totalFullTokens != null
      ? t('modelGroups.balance.tokensRemaining', {
          remaining: formatCapacityTokens(pool.totalUsableTokens),
          total: formatCapacityTokens(pool.totalFullTokens),
        })
      : null;
  const recovery = pool?.recovery ?? null;
  const hasRecovery = shouldShowRecoveryPreview(pool, nowMs);
  const headerRecoveryTarget = poolRecoveryTargetPercent(pool, nowMs) ?? (hasLockedCycle ? cycleLeft : null);
  return (
    <>
      <div data-testid="mixed-balance-header" className="px-4 pb-2 pt-3">
        {isSmartRoute ? (
          <div
            data-testid="mixed-balance-smart-route"
            className="mb-1 flex items-center justify-between gap-2 text-12 leading-[1.333] text-[var(--text-secondary)]"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Sparkles size={12} strokeWidth={1.85} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
              <span className="truncate">{t('modelGroups.title')}</span>
            </span>
            {strategyLabel ? (
              <span className="shrink-0 text-[var(--text-tertiary)]">{strategyLabel}</span>
            ) : null}
          </div>
        ) : null}
        <div className="flex items-baseline gap-3">
          <span className="min-w-0 flex-1 truncate font-medium">{balance.name}</span>
          {left != null && (
            <span className={cn('shrink-0 text-13 font-medium tabular-nums', QUOTA_TEXT_COLOR_CLASSES[level])}>
              {t('quotaCard.remainingPercent', { percent: left })}
            </span>
          )}
        </div>
        {(tokensText || hasLockedCycle) && (
          <div className="mt-0.5 flex items-baseline justify-between gap-2 text-11 text-[var(--text-secondary)] tabular-nums">
            <span>{tokensText ?? ''}</span>
            {hasLockedCycle && <span>{t('modelGroups.balance.cycleRemaining', { percent: cycleLeft })}</span>}
          </div>
        )}
        {hasLockedCycle && left != null && (
          <div className="mt-1.5">
            <QuotaBar
              usedPercent={100 - left}
              showRemaining
              cycleRemainingPercent={headerRecoveryTarget}
              ariaLabel={balance.name}
              className="h-[5px]"
            />
          </div>
        )}
      </div>
      {balance.resetSoon.length > 0 && (
        <>
          <QuotaCardDivider />
          <QuotaExpiringBlock items={balance.resetSoon} nowMs={nowMs} t={t} pool={pool} />
        </>
      )}
      {hasRecovery && recovery && (
        <>
          <QuotaCardDivider />
          <QuotaRecoveryBlock recovery={recovery} nowMs={nowMs} t={t} maxWaves={2} />
        </>
      )}
    </>
  );
}

export function QuotaRecoveryBlock({ recovery, nowMs, t, plain = false, maxWaves = 2 }: {
  recovery: QuotaRecoveryForecast;
  nowMs: number;
  t: TFunction;
  plain?: boolean;
  maxWaves?: number;
}) {
  const waves = recovery.waves.slice(0, maxWaves);
  if (waves.length === 0) return null;
  return (
    <section data-testid="quota-recovery" className={cn(!plain && 'px-4 py-2')}>
      <div className={cn('font-medium', plain ? 'text-12' : 'text-12 text-[var(--text-secondary)]')}>
        {t('modelGroups.balance.recoveryTitle')}
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2.5 gap-y-0.5 pt-1 tabular-nums">
        {waves.map((wave, index) => {
          const duration = formatQuotaResetDuration(Math.round(wave.atMs / 1000), nowMs, t) ?? t('quotaCard.resetPending');
          const kindText = t(
            wave.kind === 'unlock'
              ? 'modelGroups.balance.recoveryKindUnlock'
              : 'modelGroups.balance.recoveryKindRefill',
          );
          const tokensText =
            wave.deltaTokens !== null
              ? t('modelGroups.balance.recoveryWaveTokens', { tokens: formatCapacityTokens(wave.deltaTokens) })
              : null;
          return (
            <React.Fragment key={`${wave.atMs}-${wave.kind}-${index}`}>
              <span className={cn('whitespace-nowrap', plain ? 'opacity-75' : 'text-[var(--text-secondary)]')}>
                {duration}
              </span>
              <span className={cn('min-w-0 truncate', plain ? 'text-11 opacity-75' : 'text-11 text-[var(--text-secondary)]')}>
                {tokensText ? `${tokensText} · ${kindText}` : kindText}
              </span>
              <span className="text-right font-medium text-[var(--text-primary)]">
                +{wave.deltaPercent}%
              </span>
            </React.Fragment>
          );
        })}
      </div>
    </section>
  );
}

export function mixedBalanceSections(balance: RouteBalance, t: TFunction, nowMs = Date.now()): React.ReactNode[] {
  const card = balance.usageCard;
  return (card?.windows.length ?? 0) > 0 || (card?.details?.length ?? 0) > 0
    ? [<MixedBalanceMembers key="members" balance={balance} t={t} nowMs={nowMs} />] : [];
}

export function MixedBalanceMembers({ balance, t, nowMs = Date.now(), className }: { balance: RouteBalance; t: TFunction; nowMs?: number; className?: string }) {
  const rows = balance.usageCard?.windows ?? [];
  const notes = balance.usageCard?.details ?? [];
  if (rows.length === 0 && notes.length === 0) return null;
  const pool = balance.pool ?? null;
  const memberByKey = new Map(
    (pool?.members ?? []).map((member) => [member.id, member]),
  );
  const memberByName = new Map(
    (pool?.members ?? []).map((member) => [member.name, member]),
  );
  return (
    <section data-testid="mixed-balance-members" className={cn('px-4 py-2', className)}>
      <div className="pb-1 text-12 text-[var(--text-secondary)]">{t('modelGroups.balance.sources')}</div>
      <div className="grid grid-cols-[minmax(0,1fr)_56px_auto] items-center gap-x-3 gap-y-1">
        {rows.map((row) => {
          const left = Math.round(Math.max(0, Math.min(100, 100 - row.window.utilization)));
          const level = remainingQuotaLevel(left);
          const poolMember = memberByKey.get(row.key) ?? memberByName.get(row.title) ?? null;
          const sharePercent =
            row.sharePercent
            ?? (pool?.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0 ? poolMember.sharePercent : null);
          const memberRecovery = left === 0
            ? (poolMember ? memberRecoveryTargetPercent(poolMember, nowMs) : row.cycleRemainingPercent ?? null)
            : null;
          const showMemberRecovery = memberRecovery !== null && memberRecovery > left + 0.5;
          return (
            <React.Fragment key={row.key}>
              <span className="flex min-w-0 items-baseline gap-1.5" title={row.title}>
                <span className="min-w-0 truncate">{row.title}</span>
                {sharePercent !== null && (
                  <span className="shrink-0 text-11 text-[var(--text-tertiary)] tabular-nums">
                    {t('modelGroups.balance.memberShare', { percent: sharePercent })}
                  </span>
                )}
              </span>
              <span aria-hidden className="relative h-1.5 overflow-hidden rounded-full bg-[var(--quota-bar-track)]">
                {showMemberRecovery && (
                  <span
                    data-quota-cycle-layer={Math.round(memberRecovery)}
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
                <span className={cn('relative block h-full rounded-full', QUOTA_FILL_COLOR_CLASSES[level])} style={{ width: `${left}%` }} />
              </span>
              <span className={cn('text-right tabular-nums', QUOTA_TEXT_COLOR_CLASSES[level])}>{left}%</span>
            </React.Fragment>
          );
        })}
      </div>
      {notes.length > 0 && <div className="pt-1 text-12 text-[var(--text-secondary)]">{notes.join(' · ')}</div>}
    </section>
  );
}

export function QuotaExpiringBlock({ items, nowMs, t, plain = false, pool = null }: {
  items: readonly UsageCardExpiring[];
  nowMs: number;
  t: TFunction;
  plain?: boolean;
  pool?: WeightedQuotaPoolResult | null;
}) {
  if (items.length === 0) return null;
  const sorted = sortExpiring(items);
  const shown = sorted.slice(0, EXPIRING_ROWS);
  const more = sorted.length - shown.length;
  const summary = summarizePoolExpiring(sorted, pool);
  const showTotalSummary =
    summary !== null
    && pool !== null
    && (pool.measuredMemberCount >= 2 || summary.tokens !== null);
  const totalSummaryText = showTotalSummary
    ? summary.tokens !== null
      ? t('modelGroups.balance.expiringTotalTokens', {
          percent: summary.poolPercent,
          tokens: formatCapacityTokens(summary.tokens),
        })
      : t('modelGroups.balance.expiringTotal', { percent: summary.poolPercent })
    : null;
  return (
    <section data-testid="quota-expiring" className={cn(!plain && 'px-4 py-2')}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">{t('modelGroups.balance.expiringTitle', { count: sorted.length })}</span>
        {totalSummaryText && (
          <span
            data-expiring-pool-total
            className={cn('shrink-0 tabular-nums', plain ? 'text-11 opacity-75' : 'text-11 text-[var(--text-secondary)]')}
          >
            {totalSummaryText}
          </span>
        )}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-0.5 pt-1">
        {shown.map((item) => (
          <React.Fragment key={item.key}>
            <span className="min-w-0 truncate" title={item.name}>{item.name}</span>
            <span className="inline-flex items-center justify-end gap-1.5 tabular-nums">
              <QuotaLeftPie percent={item.remaining} size={QUOTA_PIE_SIZE.inline} />
              {item.remaining}%
            </span>
            <span data-expiring-time className={cn('text-right tabular-nums', QUOTA_SPARE_TEXT_CLASS)}>
              {formatQuotaResetDuration(item.resetsAt, nowMs, t) ?? t('quotaCard.resetPending')}
            </span>
          </React.Fragment>
        ))}
      </div>
      {more > 0 && (
        <div className={cn('pt-1', plain ? 'text-11 opacity-70' : 'text-12 text-[var(--text-secondary)]')}>
          {t('modelGroups.balance.expiringMore', { count: more })}
        </div>
      )}
    </section>
  );
}
