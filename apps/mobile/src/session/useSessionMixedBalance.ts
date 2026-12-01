/**
 * 一个任务此刻选的那一个(一条路由，或被控电脑上一个有几个账号的供应商)的混合余额，给任务菜单的用量写(2026-12-01 用户要求
 * 手机同样支持；规则见 docs/product-rules/model-groups.md §3.5「别处的余额也写混合的」)。不是这两种、或读不到时为 null，
 * 菜单照旧只写任务此刻落在的那个账号。
 *
 * 只读它自己用到的那几处：路由只带上它自己(合并整个供应商的路由连同它展开的那几条)，供应商只读它一个。读取都在菜单看得见时
 * 才发生，次数与间隔见 useMobileMixedBalances.ts。Agent 在另一台电脑上运行、又没绑路由的任务不算：账号是那台电脑的，
 * 菜单已经按那台读到的单个账号显示(与 Desktop 相同)。
 */
import { useCallback, useMemo } from 'react';
import { getCachedDeviceProviders } from '@/device-link/deviceProvidersCache';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { useHostModelGroupsPayload } from './hostModelGroups';
import {
  buildMobileMixedBalanceSnapshot,
  routeQuotaProbes,
  routeQuotaReadingKey,
  sessionMixedBalanceScope,
  type MobileMixedBalance,
} from './mobileMixedBalance';
import { getCachedPluginEngines, isPluginEngineProviderId } from './pluginEngines';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { RemoteSession } from './types';
import { balancePoolKey, useBalancePools, useMixedBalanceSnapshot } from './useMobileMixedBalances';

export function useSessionMixedBalance(
  session: RemoteSession,
  visible: boolean,
  /** `remoteProvider`：不在被控电脑上的来源怎么称呼(这里读不到那台电脑叫什么，由调用方给一个说法)。 */
  labels: { remoteProvider(provider: string): string; account(index: number): string },
): MobileMixedBalance | null {
  const deviceId = session.deviceLinkDeviceId ?? '';
  const maker = useMobileMakerTransport(deviceId);
  const bound = !!session.modelGroupBinding;
  const payload = useHostModelGroupsPayload(deviceId, maker, visible && bound);
  const scope = useMemo(
    () => sessionMixedBalanceScope(session, payload),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.modelGroupBinding, session.providerId, session.model, session.agentDeviceId, session.agentKind, payload],
  );
  const { pools, settled } = useBalancePools(deviceId, scope?.targets ?? [], visible && !!scope);
  const readable = (target: string | null, providerId: string) =>
    !(target && isProviderShareAgentDeviceId(target)) && (pools.get(balancePoolKey(target, providerId))?.accounts.length ?? 0) > 0;
  const probes = visible && scope && settled ? routeQuotaProbes(scope.payload, readable) : [];
  const calculate = useCallback((nowMs: number, readings: ReadonlyMap<string, number>) => {
    if (!scope) return { value: null, nextResetAtMs: null };
    // 名字只用手头已有的那台电脑的供应商目录，不为取名字另读一次。
    const cachedProviders = getCachedDeviceProviders(deviceId)?.providers;
    const nameOf = (target: string | null, providerId: string) => {
      // 路由里的插件引擎写它的名字，不写内部的来源编号(同样只用手头已有的那份引擎列表)。
      const engine = isPluginEngineProviderId(providerId)
        ? getCachedPluginEngines(target ?? deviceId).find((item) => item.providerId === providerId)?.name : undefined;
      const provider = engine ?? (target ? getCachedDeviceProviders(target)?.providers : cachedProviders)?.find((item) => item.id === providerId)?.name ?? providerId;
      return target ? labels.remoteProvider(provider) : provider;
    };
    const standaloneModelName = !scope.title && session.model && session.providerId
      ? Object.values(cachedProviders?.find((item) => item.id === session.providerId)?.models ?? {})
        .flatMap((list) => list ?? [])
        .find((item) => item.id === session.model)?.name ?? null
      : null;
    const scopedModel = scope.model
      ? (standaloneModelName && !scope.model.displayName ? { ...scope.model, displayName: standaloneModelName } : scope.model)
      : null;
    const { balances, nextResetAtMs } = buildMobileMixedBalanceSnapshot({
      payload: scope.payload,
      localProviderIds: scope.localProviderIds,
      ...(scope.localPickedAccounts ? { localPickedAccounts: scope.localPickedAccounts } : {}),
      ...(scopedModel ? { model: scopedModel } : {}),
      expandedRouteId: scope.expandedRouteId,
      poolOf: (target, providerId) => pools.get(balancePoolKey(target, providerId)),
      routeLeftOf: (target, providerId, accountId, modelId) => readings.get(routeQuotaReadingKey(target, providerId, accountId, modelId)) ?? null,
      isShare: isProviderShareAgentDeviceId,
      memberName: nameOf,
      candidateName: (candidate) => `${candidate.model} · ${nameOf(candidate.agentDeviceId ?? null, candidate.providerId)}`,
      accountName: labels.account,
      nowMs,
    });
    const balance = balances.get(scope.key);
    if (!balance) return { value: null, nextResetAtMs };
    const title = scope.title ?? (standaloneModelName && balance.name !== standaloneModelName ? `${standaloneModelName} · ${balance.name}` : balance.name);
    return { value: title === balance.name ? balance : { ...balance, name: title }, nextResetAtMs };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, pools, deviceId, session.model, session.providerId]);
  return useMixedBalanceSnapshot(deviceId, probes, visible && !!scope, calculate);
}
