import type { SharedQuotaAccounts } from './mobileSharedQuota';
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
  const probes = visible && scope && settled ? routeQuotaProbes(scope.payload, readable, scope.expandedRouteId) : [];
  const calculate = useCallback((nowMs: number, readings: ReadonlyMap<string, number>, sharedQuotaAccounts?: SharedQuotaAccounts) => {
    if (!scope) return { value: null, nextResetAtMs: null };
    const cachedProviders = getCachedDeviceProviders(deviceId, { allowRetainedDisplay: true })?.providers;
    const nameOf = (target: string | null, providerId: string) => {
      const engine = isPluginEngineProviderId(providerId)
        ? getCachedPluginEngines(target ?? deviceId).find((item) => item.providerId === providerId)?.name : undefined;
      const provider = engine ?? (target ? getCachedDeviceProviders(target, { allowRetainedDisplay: true })?.providers : cachedProviders)?.find((item) => item.id === providerId)?.name ?? providerId;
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
      sharedQuotaAccounts,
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
