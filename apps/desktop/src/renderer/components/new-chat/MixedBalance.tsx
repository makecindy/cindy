import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { QUOTA_PIE_SIZE, QuotaExpiringBlock, QuotaLeftPie, QuotaRecoveryBlock } from '@/components/status/MixedBalanceCard';
import { shouldShowRecoveryPreview, summarizePoolExpiring } from '@cindy/maker-shared/quota-pool-math';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import { Tip } from '@/components/ui/tooltip';
import {
  routeBalanceKey,
  routeBalanceSignature,
  standaloneBalanceKey,
  useRouteBalancesState,
  type RouteBalance,
} from '@/features/model-groups/relationGraph';
import { isSourceRouteProviderId, SOURCE_ROUTE_PROVIDER_PREFIX } from '@/features/model-groups/sourceRouteProviders';
import { usePluginEnginesSettled } from '@/hooks/usePluginEngines';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';

import type { ModelGroupsConfig } from '../../../shared/modelGroups';

type Lookup = (providerId: string) => RouteBalance | null;
const NONE: Lookup = () => null;
const Context = createContext<Lookup>(NONE);

function balanceOf(balances: ReadonlyMap<string, RouteBalance>, providerId: string): RouteBalance | null {
  const found = balances.get(isSourceRouteProviderId(providerId)
    ? routeBalanceKey(providerId.slice(SOURCE_ROUTE_PROVIDER_PREFIX.length))
    : standaloneBalanceKey(providerId));
  return found && found.left != null ? found : null;
}

const NO_BALANCES: ReadonlyMap<string, RouteBalance> = new Map();
const mixedBalancesCache = createOwnerScopedLruCache<string, ReadonlyMap<string, RouteBalance>>(32);

function mixedBalancesConfigKey(config: ModelGroupsConfig): string {
  return JSON.stringify([
    config.routes.map((route) => [route.id, route.name, route.parent?.id ?? null]),
    (config.sourceRoutes ?? []).map((route) => [route.id, route.name, route.hidden ?? false]),
  ]);
}

function MixedBalanceReader({ config, cacheKey, onChange }: {
  config: ModelGroupsConfig;
  cacheKey: string;
  onChange: (balances: ReadonlyMap<string, RouteBalance>) => void;
}) {
  const { balances, ready } = useRouteBalancesState(config);
  const enginesSettled = usePluginEnginesSettled();
  const signature = [...balances].map(([key, balance]) => `${key}\u0000${routeBalanceSignature(balance)}`).join('\u0001');
  const latest = useRef(balances);
  latest.current = balances;
  useEffect(() => {
    const current = latest.current;
    const currentOwner = getDataOwnerGeneration();
    if (current.size > 0) {
      mixedBalancesCache.set(cacheKey, current, currentOwner);
    } else {
      if (!ready || !enginesSettled) return;
      mixedBalancesCache.delete(cacheKey, currentOwner);
    }
    onChange(current);
  }, [signature, cacheKey, ready, enginesSettled, onChange]);
  return null;
}

export function MixedBalanceProvider({ config, enabled, children }: {
  config: ModelGroupsConfig | null | undefined;
  enabled: boolean;
  children: ReactNode;
}) {
  const on = enabled && !!config;
  const cacheKey = useMemo(() => (on ? mixedBalancesConfigKey(config) : ''), [on, config]);
  const owner = getDataOwnerGeneration();
  const [balanceState, setBalanceState] = useState<{
    key: string;
    owner: typeof owner;
    balances: ReadonlyMap<string, RouteBalance>;
  }>(() => ({
    key: cacheKey,
    owner,
    balances: (cacheKey ? mixedBalancesCache.get(cacheKey, owner) : undefined) ?? NO_BALANCES,
  }));
  const handleBalancesChange = useMemo(
    () => (next: ReadonlyMap<string, RouteBalance>) => {
      setBalanceState({ key: cacheKey, owner, balances: next });
    },
    [cacheKey, owner],
  );
  const balances = !on
    ? NO_BALANCES
    : balanceState.key === cacheKey && balanceState.owner === owner && balanceState.balances.size > 0
      ? balanceState.balances
      : (mixedBalancesCache.get(cacheKey, owner)
        ?? (balanceState.key === cacheKey && balanceState.owner === owner ? balanceState.balances : NO_BALANCES));
  const lookup = useMemo<Lookup>(() => (on ? (providerId) => balanceOf(balances, providerId) : NONE), [balances, on]);
  return (
    <Context.Provider value={lookup}>
      {on && <MixedBalanceReader config={config} cacheKey={cacheKey} onChange={handleBalancesChange} />}
      {children}
    </Context.Provider>
  );
}

export function useMixedBalanceLookup(): Lookup {
  return useContext(Context);
}

export function mixedBalanceDescription(balance: RouteBalance, t: ReturnType<typeof useTranslation>['t']): string {
  const card = balance.usageCard;
  return [
    balance.left != null ? t('quotaCard.remainingPercent', { percent: balance.left }) : null,
    ...(card?.windows ?? []).map((row) => `${row.title} ${Math.round(100 - row.window.utilization)}%`),
    balance.resetSoon.length > 0 ? t('modelGroups.balance.expiringTitle', { count: balance.resetSoon.length }) : null,
  ].filter(Boolean).join(' · ');
}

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
      {pool?.recovery && shouldShowRecoveryPreview(pool, nowMs) && (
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
    </div>
  );
}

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

export function MixedBalanceLookupProvider({ lookup, children }: { lookup: Lookup; children: ReactNode }) {
  return <Context.Provider value={lookup}>{children}</Context.Provider>;
}
