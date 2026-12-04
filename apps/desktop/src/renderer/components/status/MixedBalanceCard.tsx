/**
 * 混合余额怎么写(2026-11-30 用户裁决，同日定稿的版式)：选的是一条路由，或一个有几个账号的供应商时——
 *   - 只放得下一个数的地方(任务右下角、模型选择器的分组标题)写「剩余 N%」：不写「平均」，不写重置时间；
 *   - 悬停卡片从上到下：这条路由一共剩多少 → 快过期还没用完的额度(有才出现；它是外面那个沙漏的解释，也是唯一要用户
 *     自己动手的事，所以紧跟在总数后面) → 正在用的那个账号和它各窗口的余额(由调用方给) → 全部来源各剩多少；
 *   - 快过期的额度不逐条标红：收成一块，一句话说有几份，下面只列最急的几个，其余折成「另有 N 份」。
 *   - 「快过期」用一个小饼图表示(同日用户裁决，取代沙漏)：黄色的那一块 = 这份配额还没用完的部分，一眼看出剩得多不多；
 *     目的是让用户把配额用足，不是报警，所以外面(指示器、左栏的点、分组标题)只用黄色，不用红色。多久后重置写成字，
 *     只在悬停的内容里按紧急程度着色(一天内黄、六小时内红)。
 * 这里只管写：余额由 features/model-groups/relationGraph.tsx 算好交进来。任务右下角的指示器、模型选择器的悬停提示、
 * 设置里关系图的悬停卡片共用这几块，三处看到的是同一种写法。
 */
import React from 'react';
import type { TFunction } from 'i18next';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';
import { EXPIRING_ROWS, expiringLeft, sortExpiring } from '@cindy/maker-shared/mixed-balance';
import {
  summarizePoolExpiring,
  type QuotaRecoveryForecast,
  type WeightedQuotaPoolResult,
} from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import { cn } from '@/lib/utils';

import { QUOTA_FILL_COLOR_CLASSES, QUOTA_TEXT_COLOR_CLASSES, QuotaBar } from './QuotaBar';
import { formatQuotaResetDuration, type UsageCardExpiring } from './usageCardModel';

// 排序、折叠条数与外面那个饼图画多少，在各端共用的模块里(Mobile 的选择器与任务菜单同一种写法)。
export { EXPIRING_ROWS, expiringLeft, sortExpiring };

/**
 * 饼图在各处画多大(px，2026-11-30 用户裁决)：跟在字旁边的(任务右下角的指示器、分组标题、悬停内容里的每一行)都一样大，
 * 比字小一圈，不抢字；模型选择器左栏那一格角上的，与它取代的那个提示点一样大(h-1.5 w-1.5 = 6px)，位置也不变。
 */
export const QUOTA_PIE_SIZE = { inline: 8, corner: 6 } as const;

/**
 * 小饼图：整个圆是一份配额，黄色的那一块是还没用完的部分——剩得多，黄的就多。只用黄色(这是提醒用足，不是报警)。
 * 不带文字，读屏内容由旁边的字给出。
 * 画法：底色的圆上盖一块黄色的扇形，都画到最外沿；不描边(2026-11-30 用户裁决：先是放大后看得到扇形与边之间的空隙，
 * 随后定为外圈完全不要)。用掉的那部分只是底色。
 */
export function QuotaLeftPie({ percent, size = QUOTA_PIE_SIZE.inline, className }: { percent: number; size?: number; className?: string }) {
  const left = Math.max(0, Math.min(100, percent));
  // 最小可见扇角 8%，避免小号折算成池子总量 2%–4% 时在 6px/8px 图标里缩成看不见的细线。
  const visual = left > 0 ? Math.max(8, left) : 0;
  // 用粗描边的圆画扇形：半径取外沿的一半，描边宽等于外沿半径，虚线长度就是扇形的弧长。
  const outer = 5;
  const circumference = 2 * Math.PI * (outer / 2);
  return (
    <svg data-quota-left-pie={Math.round(left)} aria-hidden width={size} height={size} viewBox="0 0 10 10" className={cn('shrink-0', className)}>
      <circle cx="5" cy="5" r={outer} className="fill-[var(--quota-bar-track)]" />
      <circle cx="5" cy="5" r={outer / 2} fill="none" strokeWidth={outer} transform="rotate(-90 5 5)"
        className="stroke-[var(--quota-bar-warn)]" strokeDasharray={`${(visual / 100) * circumference} ${circumference}`} />
    </svg>
  );
}

function formatCadenceInterval(ms: number, nowMs: number, t: TFunction): string | null {
  return formatQuotaResetDuration(Math.round((nowMs + ms) / 1000), nowMs, t);
}

/** 指示器上的那一段：「剩余 68%」(数字按余额着色)；受 5h 限流或余量较低时附一句恢复预报；有快过期未用完配额时跟一个小饼图和「快过期」。 */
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
    ? formatQuotaResetDuration(Math.round(nextWave.atMs / 1000), nowMs, t)
    : null;
  return [
    <span key="mixed" data-testid="task-usage-mixed" data-mixed-remaining={left}>
      {before}
      {level !== 'normal' ? <span className={QUOTA_TEXT_COLOR_CLASSES[level]}>{left}</span> : left}
      {after}
    </span>,
    ...(showRecoveryHint && recoveryDuration ? [
      <span key="mixed-recovery" data-testid="task-usage-recovery" className="text-[var(--text-secondary)]">
        {t(
          nextWave.kind === 'unlock'
            ? 'modelGroups.balance.recoveryUnlockShort'
            : 'modelGroups.balance.recoveryRefillShort',
          { duration: recoveryDuration, percent: nextWave.deltaPercent },
        )}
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

/** 卡片里两块之间的分隔线(QuotaHoverCard 自己的各块也用这一条)。 */
export function QuotaCardDivider() {
  return <div aria-hidden="true" className="mx-4 my-1.5 h-px bg-[var(--border-default)]" />;
}

/**
 * 卡片最上面：路由(或供应商)的名字，右边是它一共剩多少；受 5h 限流或已校准容量时附双层进度条与约略 token 总量；
 * 有额度快过期还没用完或即将恢复波次时紧跟着写出来。
 * `nowMs`：算「多久后重置」用的此刻。
 */
export function MixedBalanceHeader({ balance, t, nowMs = Date.now() }: { balance: RouteBalance; t: TFunction; nowMs?: number }) {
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
      : pool?.totalRemainingTokens != null
        ? t('modelGroups.balance.tokensRemainingPartial', {
            remaining: formatCapacityTokens(pool.totalRemainingTokens),
          })
        : null;
  const recovery = pool?.recovery ?? null;
  const hasRecovery = Boolean(
    recovery
    && (
      recovery.waves.length > 0
      || (recovery.cadence.staggeredWavesPerCycle >= 2 && recovery.cadence.averageWaveIntervalMs !== null)
      || (recovery.cadence.shortIntervalMinutes !== null && recovery.cadence.shortTypicalTokens !== null)
    ),
  );
  return (
    <>
      <div data-testid="mixed-balance-header" className="px-4 pb-2 pt-3">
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
              cycleRemainingPercent={cycleLeft}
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
          <QuotaRecoveryBlock recovery={recovery} nowMs={nowMs} t={t} />
        </>
      )}
    </>
  );
}

/** 下一阶段恢复预报：展示最近 2–3 波预计恢复/解锁的配额与约略 tokens，以及一句话恢复节奏。 */
export function QuotaRecoveryBlock({ recovery, nowMs, t, plain = false, maxWaves = 3 }: {
  recovery: QuotaRecoveryForecast;
  nowMs: number;
  t: TFunction;
  plain?: boolean;
  maxWaves?: number;
}) {
  const waves = recovery.waves.slice(0, maxWaves);
  const { cadence } = recovery;
  const cadenceParts: string[] = [];
  if (cadence.staggeredWavesPerCycle >= 2 && cadence.averageWaveIntervalMs !== null) {
    const interval = formatCadenceInterval(cadence.averageWaveIntervalMs, nowMs, t);
    if (interval) {
      cadenceParts.push(
        t('modelGroups.balance.recoveryCadenceStaggered', {
          count: cadence.staggeredWavesPerCycle,
          interval,
        }),
      );
    }
  }
  const hasUnlockWave = recovery.waves.some((wave) => wave.kind === 'unlock');
  if (
    cadence.shortIntervalMinutes !== null
    && cadence.shortIntervalMinutes > 0
    && (cadence.shortTypicalTokens !== null || hasUnlockWave)
  ) {
    const hours = Math.max(1, Math.round(cadence.shortIntervalMinutes / 60));
    cadenceParts.push(
      cadence.shortTypicalTokens !== null
        ? t('modelGroups.balance.recoveryCadenceShortTokens', {
            hours,
            tokens: formatCapacityTokens(cadence.shortTypicalTokens),
          })
        : t('modelGroups.balance.recoveryCadenceShort', { hours }),
    );
  }
  if (waves.length === 0 && cadenceParts.length === 0) return null;
  return (
    <section data-testid="quota-recovery" className={cn(!plain && 'px-4 py-2')}>
      <div className={cn('font-medium', plain ? 'text-12' : 'text-12 text-[var(--text-secondary)]')}>
        {t('modelGroups.balance.recoveryTitle')}
      </div>
      {waves.length > 0 && (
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
      )}
      {cadenceParts.length > 0 && (
        <div className={cn('pt-1', plain ? 'text-11 opacity-70' : 'text-11 text-[var(--text-secondary)]')}>
          {cadenceParts.join(' · ')}
        </div>
      )}
    </section>
  );
}

/** 卡片里跟在「正在用」的账号后面的几块(各自上面有一条分隔线)：全部来源各剩多少。没有内容的不出现。 */
export function mixedBalanceSections(balance: RouteBalance, t: TFunction): React.ReactNode[] {
  const card = balance.usageCard;
  return (card?.windows.length ?? 0) > 0 || (card?.details?.length ?? 0) > 0
    ? [<MixedBalanceMembers key="members" balance={balance} t={t} />] : [];
}

/** 全部来源各剩多少：一行一个，名字（按容量加权时附占比）、细条（5h 限流时双层显示）、百分比；没在用或读不到的写在最后一行小字里。 */
export function MixedBalanceMembers({ balance, t, className }: { balance: RouteBalance; t: TFunction; className?: string }) {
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
  const showEstimatedWeightNote =
    pool !== null
    && pool.hasWeightedCapacity
    && pool.calibrationCoverage !== 'full';
  return (
    <section data-testid="mixed-balance-members" className={cn('px-4 py-2', className)}>
      <div className="pb-1 text-12 text-[var(--text-secondary)]">{t('modelGroups.balance.sources')}</div>
      <div className="grid grid-cols-[minmax(0,1fr)_56px_auto] items-center gap-x-3 gap-y-1">
        {rows.map((row) => {
          const left = Math.round(Math.max(0, Math.min(100, 100 - row.window.utilization)));
          const level = remainingQuotaLevel(left);
          const poolMember = memberByKey.get(row.key) ?? memberByName.get(row.title) ?? null;
          const sharePercent =
            pool?.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
              ? poolMember.sharePercent
              : null;
          const memberCycle = poolMember?.cycleRemainingPercent ?? null;
          const showMemberCycle = memberCycle !== null && memberCycle > left + 1;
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
              <span aria-hidden className="relative h-1 overflow-hidden rounded-full bg-[var(--quota-bar-track)]">
                {showMemberCycle && (
                  <span
                    className="absolute inset-y-0 left-0 rounded-full bg-[var(--quota-bar-fill)] opacity-25"
                    style={{ width: `${memberCycle}%` }}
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
      {showEstimatedWeightNote && (
        <div className="pt-1 text-11 text-[var(--text-tertiary)]">
          {t('modelGroups.balance.weightingEstimatedNote')}
        </div>
      )}
    </section>
  );
}

/**
 * 快过期还没用完的额度：一句话说有几份，下面列最急的几个(谁、饼图和还剩多少、多久后重置)，其余折成一句；末尾一行说明为什么要管
 * (重置后不保留)。`plain`：放在模型选择器的悬停提示里时不带卡片的内边距。
 */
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
            <span data-expiring-time className={cn('text-right tabular-nums', QUOTA_TEXT_COLOR_CLASSES[item.level])}>
              {formatQuotaResetDuration(item.resetsAt, nowMs, t) ?? t('quotaCard.resetPending')}
            </span>
          </React.Fragment>
        ))}
      </div>
      <div className={cn('pt-1', plain ? 'text-11 opacity-70' : 'text-12 text-[var(--text-secondary)]')}>
        {more > 0 ? `${t('modelGroups.balance.expiringMore', { count: more })} · ` : ''}
        {t('modelGroups.balance.expiringHint')}
      </div>
    </section>
  );
}
