/**
 * 混合余额怎么写(2026-11-30 用户裁决，同日定稿的版式；任务右下角指示器按成员并列展开)：选的是一条路由，或一个有几个账号的供应商时——
 *   - 只放得下一个数的地方(模型选择器的左栏和分组标题)写「剩余 N%」：不写「平均」，不写重置时间；
 *   - 任务右下角指示器有横向空间，且成员数 ≥ 2 时按来源顺序列出各成员剩余百分比（「剩余 1% · 4% · 78%」，超过 4 个成员时展示前 3 个并折成 `+N`），
 *     每个百分比各自按余额着色，避免平均值把高余量账号与已用尽账号混成误导性的单数；只有 1 个可读成员或缺少明细时退回单个「剩余 N%」；
 *   - 悬停卡片从上到下：这条路由一共剩多少 → 快过期还没用完的额度(有才出现；它是外面那个小饼图的解释，也是唯一要用户
 *     自己动手的事，所以紧跟在总数后面) → 正在用的那个账号和它各窗口的余额(由调用方给) → 全部来源各剩多少；
 *   - 快过期的额度不逐条标红：收成一块，一句话说有几份，下面只列最急的几个，其余折成「另有 N 份」。
 *   - 「快过期」用一个小饼图表示(同日用户裁决，取代沙漏)：黄色的那一块 = 这份配额还没用完的部分，一眼看出剩得多不多；
 *     目的是让用户把配额用足，不是报警，所以外面(指示器、左栏的点、分组标题)只用黄色，不用红色。多久后重置写成字，
 *     只在悬停的内容里按紧急程度着色(一天内黄、六小时内红)。
 * 这里只管写：余额由 features/model-groups/relationGraph.tsx 算好交进来。任务右下角的指示器、模型选择器的悬停提示、
 * 设置里关系图的悬停卡片共用这几块。
 */
import React from 'react';
import type { TFunction } from 'i18next';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';
import { EXPIRING_ROWS, expiringLeft, sortExpiring } from '@cindy/maker-shared/mixed-balance';
import { cn } from '@/lib/utils';

import { QUOTA_FILL_COLOR_CLASSES, QUOTA_TEXT_COLOR_CLASSES } from './QuotaBar';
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
  // 用粗描边的圆画扇形：半径取外沿的一半，描边宽等于外沿半径，虚线长度就是扇形的弧长。
  const outer = 5;
  const circumference = 2 * Math.PI * (outer / 2);
  return (
    <svg data-quota-left-pie={Math.round(left)} aria-hidden width={size} height={size} viewBox="0 0 10 10" className={cn('shrink-0', className)}>
      <circle cx="5" cy="5" r={outer} className="fill-[var(--quota-bar-track)]" />
      <circle cx="5" cy="5" r={outer / 2} fill="none" strokeWidth={outer} transform="rotate(-90 5 5)"
        className="stroke-[var(--quota-bar-warn)]" strokeDasharray={`${(left / 100) * circumference} ${circumference}`} />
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
 * 有额度快过期还没用完时跟一个小饼图和「快过期」。
 */
export function mixedBalanceSegments(
  balance: RouteBalance,
  t: TFunction,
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
  const soon = expiringLeft(balance.resetSoon);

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
 * 卡片最上面：路由(或供应商)的名字，右边是它一共剩多少；有额度快过期还没用完时紧跟着写出来。
 * `nowMs`：算「多久后重置」用的此刻。
 */
export function MixedBalanceHeader({ balance, t, nowMs = Date.now() }: { balance: RouteBalance; t: TFunction; nowMs?: number }) {
  const left = balance.left;
  const level = left == null ? 'normal' : remainingQuotaLevel(left);
  return (
    <>
      <div data-testid="mixed-balance-header" className="flex items-baseline gap-3 px-4 pb-2 pt-3">
        <span className="min-w-0 flex-1 truncate font-medium">{balance.name}</span>
        {left != null && (
          <span className={cn('shrink-0 text-13 font-medium tabular-nums', QUOTA_TEXT_COLOR_CLASSES[level])}>
            {t('quotaCard.remainingPercent', { percent: left })}
          </span>
        )}
      </div>
      {balance.resetSoon.length > 0 && (
        <>
          <QuotaCardDivider />
          <QuotaExpiringBlock items={balance.resetSoon} nowMs={nowMs} t={t} />
        </>
      )}
    </>
  );
}

/** 卡片里跟在「正在用」的账号后面的几块(各自上面有一条分隔线)：全部来源各剩多少。没有内容的不出现。 */
export function mixedBalanceSections(balance: RouteBalance, t: TFunction): React.ReactNode[] {
  const card = balance.usageCard;
  return (card?.windows.length ?? 0) > 0 || (card?.details?.length ?? 0) > 0
    ? [<MixedBalanceMembers key="members" balance={balance} t={t} />] : [];
}

/** 全部来源各剩多少：一行一个，名字、细条、百分比；没在用或读不到的写在最后一行小字里。 */
export function MixedBalanceMembers({ balance, t, className }: { balance: RouteBalance; t: TFunction; className?: string }) {
  const rows = balance.usageCard?.windows ?? [];
  const notes = balance.usageCard?.details ?? [];
  if (rows.length === 0 && notes.length === 0) return null;
  return (
    <section data-testid="mixed-balance-members" className={cn('px-4 py-2', className)}>
      <div className="pb-1 text-12 text-[var(--text-secondary)]">{t('modelGroups.balance.sources')}</div>
      <div className="grid grid-cols-[minmax(0,1fr)_56px_auto] items-center gap-x-3 gap-y-1">
        {rows.map((row) => {
          const left = memberRemainingPercent(row.window.utilization) ?? 0;
          const level = remainingQuotaLevel(left);
          return (
            <React.Fragment key={row.key}>
              <span className="min-w-0 truncate" title={row.title}>{row.title}</span>
              <span aria-hidden className="h-1 overflow-hidden rounded-full bg-[var(--quota-bar-track)]">
                <span className={cn('block h-full rounded-full', QUOTA_FILL_COLOR_CLASSES[level])} style={{ width: `${left}%` }} />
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
 * 快过期还没用完的额度：一句话说有几份，下面列最急的几个(谁、饼图和还剩多少、多久后重置)，其余折成一句；末尾一行说明为什么要管
 * (重置后不保留)。`plain`：放在模型选择器的悬停提示里时不带卡片的内边距。
 */
export function QuotaExpiringBlock({ items, nowMs, t, plain = false }: {
  items: readonly UsageCardExpiring[];
  nowMs: number;
  t: TFunction;
  plain?: boolean;
}) {
  if (items.length === 0) return null;
  const sorted = sortExpiring(items);
  const shown = sorted.slice(0, EXPIRING_ROWS);
  const more = sorted.length - shown.length;
  return (
    <section data-testid="quota-expiring" className={cn(!plain && 'px-4 py-2')}>
      <div className="font-medium">{t('modelGroups.balance.expiringTitle', { count: sorted.length })}</div>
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
