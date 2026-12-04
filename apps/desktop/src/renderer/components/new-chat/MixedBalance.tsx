/**
 * 模型选择器里的混合余额(2026-11-30 用户裁决)：选的是一条路由，或一个有几个账号的供应商时，左栏那一格和分组标题写的是它
 * 一共剩多少(成员的平均)——与设置里关系图上那一格同一个数(features/model-groups/relationGraph.tsx)。哪个账号快用完由路由
 * 去换，不再为它单独提醒；只在有额度快重置了、照现在的速度还用不完时提醒，那是唯一要用户自己加快用的情况。
 * 写法与任务右下角的指示器同一套(components/status/MixedBalanceCard.tsx)：「剩余 N%」，不写「平均」和重置时间。
 * 只管任务所在电脑就是本机的情况：另一台电脑上的路由和账号按那台电脑自己读到的显示，这里不代它算。
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { QUOTA_PIE_SIZE, QuotaExpiringBlock, QuotaLeftPie, QuotaRecoveryBlock } from '@/components/status/MixedBalanceCard';
import { summarizePoolExpiring } from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import { Tip } from '@/components/ui/tooltip';
import {
  routeBalanceKey,
  routeBalanceSignature,
  standaloneBalanceKey,
  useRouteBalances,
  type RouteBalance,
} from '@/features/model-groups/relationGraph';
import { isSourceRouteProviderId, SOURCE_ROUTE_PROVIDER_PREFIX } from '@/features/model-groups/sourceRouteProviders';

import type { ModelGroupsConfig } from '../../../shared/modelGroups';

type Lookup = (providerId: string) => RouteBalance | null;
const NONE: Lookup = () => null;
const Context = createContext<Lookup>(NONE);

/** 面板里一格(合并供应商的路由 `sroute:…`，或一个本机供应商)对应哪份混合余额。 */
function balanceOf(balances: ReadonlyMap<string, RouteBalance>, providerId: string): RouteBalance | null {
  const found = balances.get(isSourceRouteProviderId(providerId)
    ? routeBalanceKey(providerId.slice(SOURCE_ROUTE_PROVIDER_PREFIX.length))
    : standaloneBalanceKey(providerId));
  // 读不到数的不算：那一格照旧按单个账号显示(或不显示)。
  return found && found.left != null ? found : null;
}

const NO_BALANCES: ReadonlyMap<string, RouteBalance> = new Map();

/** 真正去读的那一个：只在要读时才挂上(读取用到的那些订阅不该在面板关着时也开着)。 */
function MixedBalanceReader({ config, onChange }: {
  config: ModelGroupsConfig;
  onChange: (balances: ReadonlyMap<string, RouteBalance>) => void;
}) {
  const balances = useRouteBalances(config);
  // 内容变了才交出去：结果每次算出来都是新的对象，按对象比较会让面板跟着一直重画。
  const signature = [...balances].map(([key, balance]) => `${key}\u0000${routeBalanceSignature(balance)}`).join('\u0001');
  const latest = useRef(balances);
  latest.current = balances;
  useEffect(() => { onChange(latest.current); }, [signature, onChange]);
  return null;
}

/** 面板打开时读一次这台电脑的路由与账号；`enabled` 为 false(面板关着、任务不在本机)时什么都不读。 */
export function MixedBalanceProvider({ config, enabled, children }: {
  config: ModelGroupsConfig | null | undefined;
  enabled: boolean;
  children: ReactNode;
}) {
  const [balances, setBalances] = useState(NO_BALANCES);
  const on = enabled && !!config;
  const lookup = useMemo<Lookup>(() => (on ? (providerId) => balanceOf(balances, providerId) : NONE), [balances, on]);
  return (
    <Context.Provider value={lookup}>
      {on && <MixedBalanceReader config={config} onChange={setBalances} />}
      {children}
    </Context.Provider>
  );
}

/** 面板里按格查混合余额；不在 MixedBalanceProvider 里时一律查不到。 */
export function useMixedBalanceLookup(): Lookup {
  return useContext(Context);
}

/** 一句话写完这份混合余额(读屏用)：一共剩多少、逐个来源、有几份快过期。 */
export function mixedBalanceDescription(balance: RouteBalance, t: ReturnType<typeof useTranslation>['t']): string {
  const card = balance.usageCard;
  return [
    balance.left != null ? t('quotaCard.remainingPercent', { percent: balance.left }) : null,
    ...(card?.windows ?? []).map((row) => `${row.title} ${Math.round(100 - row.window.utilization)}%`),
    balance.resetSoon.length > 0 ? t('modelGroups.balance.expiringTitle', { count: balance.resetSoon.length }) : null,
  ].filter(Boolean).join(' · ');
}

/**
 * 悬停时展开的内容：名字和一共剩多少、快过期还没用完的额度、逐个来源各剩多少(平均会盖住个别用完的)、没在用或读不到的来源。
 * `title`：这一格的名字(路由或供应商)，与数字写在同一行。
 */
export function MixedBalanceDetails({ balance, title }: { balance: RouteBalance; title?: string }) {
  const { t } = useTranslation();
  const card = balance.usageCard;
  const rows = card?.windows ?? [];
  const pool = balance.pool ?? null;
  const cycleLeft = pool?.cycleRemainingPercent ?? null;
  const hasLockedCycle = balance.left != null && cycleLeft != null && cycleLeft > balance.left + 1;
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
  const nowMs = Date.now();
  return (
    <div className="min-w-[200px] space-y-2" data-mixed-balance>
      <div>
        <div className="flex items-baseline justify-between gap-4 font-medium">
          <span className="min-w-0 truncate">{title ?? balance.name}</span>
          {balance.left != null && <span className="shrink-0 tabular-nums">{t('quotaCard.remainingPercent', { percent: balance.left })}</span>}
        </div>
        {(tokensText || hasLockedCycle) && (
          <div className="mt-0.5 flex items-baseline justify-between gap-3 text-11 opacity-75 tabular-nums">
            <span>{tokensText ?? ''}</span>
            {hasLockedCycle && <span>{t('modelGroups.balance.cycleRemaining', { percent: cycleLeft })}</span>}
          </div>
        )}
      </div>
      <QuotaExpiringBlock items={balance.resetSoon} nowMs={nowMs} t={t} plain pool={pool} />
      {pool?.recovery && (
        <QuotaRecoveryBlock recovery={pool.recovery} nowMs={nowMs} t={t} plain maxWaves={2} />
      )}
      {rows.length > 0 && (
        <div className="space-y-0.5">
          {rows.map((row) => {
            const left = Math.round(Math.max(0, Math.min(100, 100 - row.window.utilization)));
            const matchedMember =
              pool?.members.find((member) => member.id === row.key || member.name === row.title) ?? null;
            const sharePercent =
              row.sharePercent
              ?? (pool?.hasWeightedCapacity && pool.measuredMemberCount >= 2 && matchedMember && matchedMember.sharePercent > 0
                ? matchedMember.sharePercent
                : null);
            const memberCycle =
              row.cycleRemainingPercent
              ?? (matchedMember?.cycleRemainingPercent != null && matchedMember.cycleRemainingPercent > left + 1
                ? matchedMember.cycleRemainingPercent
                : null);
            return (
              <div key={row.key} className="flex items-baseline justify-between gap-4">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="min-w-0 truncate">{row.title}</span>
                  {sharePercent !== null && (
                    <span className="shrink-0 text-11 opacity-65 tabular-nums">
                      {t('modelGroups.balance.memberShare', { percent: sharePercent })}
                    </span>
                  )}
                </span>
                <span className="shrink-0 tabular-nums">
                  {left}%
                  {memberCycle !== null && (
                    <span className="ml-1 text-11 opacity-70">
                      ({t('modelGroups.balance.cycleRemaining', { percent: memberCycle })})
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {(card?.details?.length ?? 0) > 0 && <div className="text-11 opacity-70">{card!.details!.join(' · ')}</div>}
      {pool && pool.hasWeightedCapacity && pool.calibrationCoverage !== 'full' && pool.measuredMemberCount >= 2 && (
        <div className="text-11 opacity-65">{t('modelGroups.balance.weightingEstimatedNote')}</div>
      )}
    </div>
  );
}

/** 分组标题右边那一个数：一共剩多少；有额度快过期还没用完时跟一个小饼图(还没用完的那部分)。点开或悬停看来源。 */
export function MixedBalanceSummary({ balance, sourceName }: { balance: RouteBalance; sourceName?: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const soon = summarizePoolExpiring(balance.resetSoon, balance.pool)?.poolPercent ?? null;
  return (
    <Tip
      text={<MixedBalanceDetails balance={balance} />}
      side="bottom"
      controlledOpen={open || undefined}
      onOpenChange={setOpen}
      contentClassName="max-w-[320px] break-words"
    >
      <button
        type="button"
        data-pool-quota-summary
        data-mixed-balance-summary
        aria-expanded={open}
        aria-label={[sourceName, mixedBalanceDescription(balance, t)].filter(Boolean).join(' · ')}
        onClick={() => setOpen((value) => !value)}
        className="ml-auto flex min-w-0 items-center justify-end gap-x-1.5 rounded-full text-12 font-normal text-[var(--text-secondary)]"
      >
        {sourceName && <span className="truncate" data-quota-source-name>{sourceName}</span>}
        <span className="tabular-nums">{balance.left}%</span>
        {soon !== null && <span data-pool-reset-soon className="inline-flex"><QuotaLeftPie percent={soon} size={QUOTA_PIE_SIZE.inline} /></span>}
      </button>
    </Tip>
  );
}

/**
 * 直接给定每一格的混合余额(不去读)：演示页和测试用，写法与 MixedBalanceProvider 读出来的完全一样。
 */
export function MixedBalanceLookupProvider({ lookup, children }: { lookup: Lookup; children: ReactNode }) {
  return <Context.Provider value={lookup}>{children}</Context.Provider>;
}
