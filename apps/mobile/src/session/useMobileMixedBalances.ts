import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { capacityPlanLabel, sanitizeSubscriptionCapacityEstimates } from '@cindy/maker-shared/subscription-capacity';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { subscribeRemoteSubscriptionAccountsChanged, useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  buildMobileMixedBalanceSnapshot,
  currentRouteQuotaReadings,
  parseRouteQuotaReadings,
  routeQuotaProbes,
  routeQuotaReadingKey as readingKey,
  type BalancePool,
  type BalancePoolTarget,
  type MixedBalanceInput,
  type MobileMixedBalance,
  type RouteQuotaSamples,
} from './mobileMixedBalance';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { HostModelGroupsPayload } from './sourceRouteProviders';

const NO_BALANCES: ReadonlyMap<string, MobileMixedBalance> = new Map();
const NO_READINGS: ReadonlyMap<string, number> = new Map();

export function useMixedBalanceSnapshot<T>(
  deviceId: string, routeIds: readonly string[], visible: boolean,
  calculate: (nowMs: number, readings: ReadonlyMap<string, number>) => { value: T; nextResetAtMs: number | null },
): T | null {
  const { invoke, status, connectionEpoch } = useDeviceLink(deviceId || undefined);
  const key = routeIds.join('\u0001');
  const binding = `${deviceId}\u0002${key}`;
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    if (!visible) return;
    setForeground(AppState.currentState === 'active');
    const sub = AppState.addEventListener('change', (next) => setForeground(next === 'active'));
    return () => sub.remove();
  }, [visible]);
  const [state, setState] = useState<{ binding: string; samples: RouteQuotaSamples } | null>(null);
  useEffect(() => {
    if (!visible || !key || !deviceId || status !== 'online' || !foreground || AppState.currentState !== 'active') return;
    let active = true;
    const owner = getMobileAuthOwner();
    void (async () => {
      const ids = key.split('\u0001');
      const samples: RouteQuotaSamples = new Map();
      for (let offset = 0; offset < ids.length; offset += 4) {
        if (!active || !isMobileAuthOwnerCurrent(owner) || AppState.currentState !== 'active') return;
        const results = await Promise.all(ids.slice(offset, offset + 4).map((id) =>
          invoke<unknown>(deviceId, 'model-groups:resolve', [{ selection: { type: 'route', id }, dryRun: true, cachedQuota: true, passiveQuota: true }], { background: true })
            .catch(() => null)));
        const now = Date.now();
        for (const result of results) parseRouteQuotaReadings(result, now, samples);
      }
      if (active && isMobileAuthOwnerCurrent(owner) && AppState.currentState === 'active') setState({ binding, samples });
    })();
    return () => { active = false; };
  }, [binding, deviceId, key, visible, foreground, status, connectionEpoch, invoke]);
  const [expiryTick, setExpiryTick] = useState(0);
  const samples = state?.binding === binding ? state.samples : null;
  const current = useMemo(() => {
    if (!visible || !foreground || AppState.currentState !== 'active') return null;
    const nowMs = Date.now();
    const fallback = samples && currentRouteQuotaReadings(samples, nowMs);
    const { value, nextResetAtMs } = calculate(nowMs, fallback?.readings ?? NO_READINGS);
    const next = Math.min(nextResetAtMs ?? Infinity, fallback?.nextResetAtMs ?? Infinity);
    return { value, next };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, foreground, samples, calculate, expiryTick]);
  useEffect(() => {
    if (!current || !Number.isFinite(current.next)) return;
    const timer = setTimeout(() => setExpiryTick((tick) => tick + 1),
      Math.min(Math.max(Math.ceil(current.next - Date.now()), 0), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [current]);
  return current?.value ?? null;
}

export interface MobileMixedBalanceOptions extends Pick<MixedBalanceInput, 'memberName' | 'candidateName' | 'accountName'> {
  deviceId: string;
  visible: boolean;
  payload: HostModelGroupsPayload | null | undefined;
  localProviderIds: readonly string[];
  poolsReady: boolean;
  poolOf(deviceId: string | null, providerId: string): BalancePool | undefined;
}

export function useMobileMixedBalances(options: MobileMixedBalanceOptions): ReadonlyMap<string, MobileMixedBalance> {
  const { deviceId, visible, payload, localProviderIds, poolsReady, poolOf, memberName, candidateName, accountName } = options;
  const probes = visible && poolsReady
    ? routeQuotaProbes(payload, (target, providerId) => !(target && isProviderShareAgentDeviceId(target)) && (poolOf(target, providerId)?.accounts.length ?? 0) > 0)
    : [];
  const localKey = localProviderIds.join('\u0001');
  const calculate = useCallback((nowMs: number, readings: ReadonlyMap<string, number>) => {
    const { balances, nextResetAtMs } = buildMobileMixedBalanceSnapshot({
      payload,
      localProviderIds: localKey ? localKey.split('\u0001') : [],
      poolOf,
      routeLeftOf: (target, providerId, accountId, modelId) => readings.get(readingKey(target, providerId, accountId, modelId)) ?? null,
      isShare: isProviderShareAgentDeviceId,
      memberName,
      candidateName,
      accountName,
      nowMs,
    });
    return { value: balances, nextResetAtMs };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload, localKey, poolOf, poolsReady]);
  return useMixedBalanceSnapshot(deviceId, probes, visible && (!!payload || !!localKey), calculate) ?? NO_BALANCES;
}

const NO_POOLS: ReadonlyMap<string, BalancePool> = new Map();
export const balancePoolKey = (deviceId: string | null, providerId: string): string => `${deviceId ?? ''}\u0000${providerId}`;

function parseBalancePool(raw: unknown, providerId: string): BalancePool | null {
  const pool = raw !== null && typeof raw === 'object' ? (raw as { providerId?: unknown; accounts?: unknown }) : null;
  if (!pool || pool.providerId !== providerId || !Array.isArray(pool.accounts)) return null;
  return {
    accounts: pool.accounts.slice(0, 64).flatMap((item): BalancePool['accounts'] => {
      if (item === null || typeof item !== 'object') return [];
      const account = item as Record<string, unknown>;
      const usage = account.usage !== null && typeof account.usage === 'object'
        ? account.usage as BalancePool['accounts'][number]['usage'] : undefined;
      const plan = capacityPlanLabel(usage?.claude ? 'claude' : usage?.codex ? 'codex' : providerId, account);
      const capacity = sanitizeSubscriptionCapacityEstimates(account.capacity);
      return [{
        ...(typeof account.id === 'string' ? { id: account.id.slice(0, 128) } : {}),
        paused: account.paused === true,
        ...(typeof account.status === 'string' ? { status: account.status.slice(0, 32) } : {}),
        ...(typeof account.running === 'number' ? { running: account.running } : {}),
        ...(typeof account.identity === 'string' && account.identity.trim() ? { identity: account.identity.trim().slice(0, 256) } : {}),
        ...(typeof account.accountKey === 'string' && account.accountKey ? { accountKey: account.accountKey.slice(0, 128) } : {}),
        ...(plan ? { plan: plan.slice(0, 128) } : {}),
        ...(capacity ? { capacity } : {}),
        ...(usage ? { usage } : {}),
      }];
    }),
  };
}

export function useBalancePools(hostDeviceId: string, targets: readonly BalancePoolTarget[], visible: boolean): {
  pools: ReadonlyMap<string, BalancePool>;
  settled: boolean;
} {
  const { invoke, status, connectionEpoch } = useDeviceLink(hostDeviceId || undefined);
  const key = [...new Set(targets
    .filter((target) => !(target.deviceId && isProviderShareAgentDeviceId(target.deviceId)))
    .map((target) => balancePoolKey(target.deviceId, target.providerId)))].sort().join('\u0001');
  const binding = `${hostDeviceId}\u0002${key}`;
  const [state, setState] = useState<{ binding: string; pools: ReadonlyMap<string, BalancePool> } | null>(null);
  useEffect(() => {
    if (!visible || !key || !hostDeviceId || status !== 'online') return;
    let active = true;
    const owner = getMobileAuthOwner();
    let pending = false;
    let queued = false;
    const read = () => {
      if (AppState.currentState !== 'active') return;
      if (pending) { queued = true; return; }
      pending = true;
      void Promise.all(key.split('\u0001').map(async (entry): Promise<[string, BalancePool] | null> => {
        const [device, providerId] = entry.split('\u0000') as [string, string];
        const raw = await invoke<unknown>(device || hostDeviceId, 'maker:subscription-accounts', [{ action: 'read', providerId }]).catch(() => null);
        const pool = parseBalancePool(raw, providerId);
        return pool ? [entry, pool] : null;
      })).then((results) => {
        pending = false;
        if (!active || !isMobileAuthOwnerCurrent(owner)) return;
        setState({ binding, pools: new Map(results.filter((item): item is [string, BalancePool] => item !== null)) });
        if (queued) { queued = false; read(); }
      });
    };
    read();
    const devices = new Set(key.split('\u0001').map((entry) => entry.split('\u0000')[0] || hostDeviceId));
    const unsubscribe = subscribeRemoteSubscriptionAccountsChanged((changed) => { if (devices.has(changed)) read(); });
    return () => { active = false; unsubscribe(); };
  }, [binding, hostDeviceId, key, visible, status, connectionEpoch, invoke]);
  const current = state?.binding === binding ? state.pools : null;
  return { pools: current ?? NO_POOLS, settled: !key || current !== null };
}
