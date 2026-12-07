/**
 * 混合余额怎么写(2026-11-30 用户裁决，同日定稿的版式；任务右下角指示器按成员并列展开)：选的是一条路由，或一个有几个账号的供应商时——
 *   - 只放得下一个数的地方(模型选择器的左栏和分组标题)写「剩余 N%」：不写「平均」，不写重置时间；
 *   - 任务右下角指示器有横向空间，且成员数 ≥ 2 时按来源顺序列出各成员剩余百分比（「剩余 1% · 4% · 78%」，超过 4 个成员时展示前 3 个并折成 `+N`），
 *     每个百分比各自按余额着色，避免平均值把高余量账号与已用尽账号混成误导性的单数；只有 1 个可读成员或缺少明细时退回单个「剩余 N%」；
 *   - 悬停卡片从上到下：这条路由一共剩多少 → 可以尽情用的额度(有才出现；它是外面那个小饼图的解释，也是唯一请用户
 *     自己动手的事，所以紧跟在总数后面) → 正在用的那个账号和它各窗口的余额(由调用方给) → 全部来源各剩多少；
 *   - 可以尽情用的额度收成一块，一句话说有几份，下面只列最先回满的几个，其余折成「另有 N 份」。
 *   - 用一个小饼图表示(同日用户裁决，取代沙漏)：有颜色的那一块 = 这份配额还没用完的部分，一眼看出剩得多不多。
 *   - 「尽情用」(2026-12-05 用户裁决，取代「快过期」)：周限快重置、照现在的速度用不完，是好消息——这部分用了也会回满，
 *     请用户放开去做想做的事，不是损失警告。所以叫「尽情用」，饼图和「多久后回满」的时间各处都用同一种青绿
 *     (--quota-bar-spare)，不用黄色，离重置再近也不变红。
 * 这里只管写：余额由 features/model-groups/relationGraph.tsx 算好交进来。任务右下角的指示器、模型选择器的悬停提示、
 * 设置里关系图的悬停卡片共用这几块。
 */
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

// 排序、折叠条数与外面那个饼图画多少，在各端共用的模块里(Mobile 的选择器与任务菜单同一种写法)。
export { EXPIRING_ROWS, expiringLeft, sortExpiring };

/**
 * 饼图在各处画多大(px，2026-11-30 用户裁决)：跟在字旁边的(任务右下角的指示器、分组标题、悬停内容里的每一行)都一样大，
 * 比字小一圈，不抢字；模型选择器左栏那一格角上的，与它取代的那个提示点一样大(h-1.5 w-1.5 = 6px)，位置也不变。
 */
export const QUOTA_PIE_SIZE = { inline: 8, corner: 6 } as const;

/**
 * 小饼图：整个圆是一份配额，青绿的那一块是还没用完的部分——剩得多，青绿的就多。只用这一种青绿(这是请用户尽情用，不是报警)。
 * 不带文字，读屏内容由旁边的字给出。
 * 画法：底色的圆上盖一块青绿的扇形，都画到最外沿；不描边(2026-11-30 用户裁决：先是放大后看得到扇形与边之间的空隙，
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
        className="stroke-[var(--quota-bar-spare)]" strokeDasharray={`${(visual / 100) * circumference} ${circumference}`} />
    </svg>
  );
}

/** 任务右下角指示器最多直接展开几个成员；超过时展示前 3 个并折成 `+N`，避免状态栏过长。 */
export const MIXED_INDICATOR_MAX_MEMBERS = 4;
const MIXED_INDICATOR_COLLAPSED_MEMBERS = 3;

function memberRemainingPercent(utilization: number): number | null {
  if (!Number.isFinite(utilization)) return null;
  return Math.round(Math.max(0, Math.min(100, 100 - utilization)));
}

/**
 * 拆开 `quotaCard.remainingPercent` 模板（如「剩余 {{percent}}%」/「{{percent}} % verbleibend」），
 * 抽出前缀、百分号单位与后缀，让多账号并列写法在不同语言下都自然贴合本地语序。
 */
function splitRemainingPercentTemplate(t: TFunction): { before: string; unit: string; after: string } {
  const [before, rawAfter = ''] = t('quotaCard.remainingPercent', { percent: '\uE000' }).split('\uE000');
  const unitMatch = /^(\s*%)/.exec(rawAfter);
  const unit = unitMatch ? unitMatch[1] : '%';
  const after = unitMatch ? rawAfter.slice(unit.length) : rawAfter;
  return { before, unit, after };
}

/**
 * 指示器上的那一段：有足够横向空间且存在多个可读成员时，按来源顺序列出各成员剩余百分比（「剩余 1% · 4% · 78%」），
 * 超过 4 个成员时展示前 3 个并折成 `+N`；每个百分比各自按余额着色，分隔符与前后文案保持中性。
 * 窄窗/紧凑面板（`options.compact`）或只有 1 个可读成员 / 缺少成员明细时退回单个「剩余 N%」。
 * 受 5h 限流或余量较低时附简洁恢复目标「2小时 → 79%」；有可以尽情用的配额时跟一个小饼图和「尽情用」。
 */
export function mixedBalanceSegments(
  balance: RouteBalance,
  t: TFunction,
  nowMs = Date.now(),
  options?: { compact?: boolean },
): React.ReactNode[] {
  const left = balance.left ?? 0;
  const members = (balance.usageCard?.windows ?? [])
    .map((row) => {
      const remaining = memberRemainingPercent(row.window.utilization);
      return remaining === null ? null : { key: row.key, remaining };
    })
    .filter((item): item is { key: string; remaining: number } => item !== null);
  const { before, unit, after } = splitRemainingPercentTemplate(t);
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

  let valueNode: React.ReactNode;
  if (!options?.compact && members.length >= 2) {
    const collapsed = members.length > MIXED_INDICATOR_MAX_MEMBERS;
    const shown = collapsed ? members.slice(0, MIXED_INDICATOR_COLLAPSED_MEMBERS) : members;
    const overflow = members.length - shown.length;
    valueNode = (
      <>
        {before}
        {shown.map((member, index) => {
          const level = remainingQuotaLevel(member.remaining);
          const text = `${member.remaining}${unit}`;
          return (
            <React.Fragment key={member.key}>
              {index > 0 && ' · '}
              {level !== 'normal' ? (
                <span className={QUOTA_TEXT_COLOR_CLASSES[level]}>{text}</span>
              ) : (
                text
              )}
            </React.Fragment>
          );
        })}
        {overflow > 0 && ` · +${overflow}`}
        {after}
      </>
    );
  } else {
    const singleLeft = members.length === 1 ? members[0].remaining : left;
    const level = remainingQuotaLevel(singleLeft);
    const text = `${singleLeft}${unit}`;
    valueNode = (
      <>
        {before}
        {level !== 'normal' ? <span className={QUOTA_TEXT_COLOR_CLASSES[level]}>{text}</span> : text}
        {after}
      </>
    );
  }
  return [
    <span key="mixed" data-testid="task-usage-mixed" data-mixed-remaining={left}>
      {valueNode}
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

/** 卡片里两块之间的分隔线(QuotaHoverCard 自己的各块也用这一条)。 */
export function QuotaCardDivider() {
  return <div aria-hidden="true" className="mx-4 my-1.5 h-px bg-[var(--border-default)]" />;
}

/**
 * 卡片最上面：路由(或供应商)的名字，右边是它一共剩多少；受 5h 限流或已校准容量时附双层进度条与约略 token 总量；
 * 有额度可以尽情用或即将恢复波次时紧跟着写出来。
 * `nowMs`：算「多久后重置」用的此刻。
 */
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
  /** 由智能路由托管时标注路由身份与选路策略，区分普通多账号供应商。 */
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

/** 下一阶段恢复预报：按需展示最近 1–2 波预计恢复/解锁的配额与约略 tokens。 */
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

/** 卡片里跟在「正在用」的账号后面的几块(各自上面有一条分隔线)：全部来源各剩多少。没有内容的不出现。 */
export function mixedBalanceSections(balance: RouteBalance, t: TFunction, nowMs = Date.now()): React.ReactNode[] {
  const card = balance.usageCard;
  return (card?.windows.length ?? 0) > 0 || (card?.details?.length ?? 0) > 0
    ? [<MixedBalanceMembers key="members" balance={balance} t={t} nowMs={nowMs} />] : [];
}

/** 全部来源各剩多少：一行一个，名字（按容量加权时附占比）、细条（仅 5h=0% 限流时双层虚线水位）、百分比；没在用或读不到的写在最后一行小字里。 */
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
          const left = memberRemainingPercent(row.window.utilization) ?? 0;
          const level = remainingQuotaLevel(left);
          const poolMember = memberByKey.get(row.key) ?? memberByName.get(row.title) ?? null;
          // A row standing for several accounts (a provider inside a route) matches no single pool
          // member: it keeps the share and the cycle level the graph worked out for it.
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

/**
 * 可以尽情用的额度：一句话说有几份，下面列最先回满的几个(谁、饼图和还剩多少、多久后回满)，超出时折成「另有 N 份」。
 * `plain`：放在模型选择器的悬停提示里时不带卡片的内边距。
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
