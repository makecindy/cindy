import { collectSharedQuotaAccounts, type SharedQuotaAccounts } from './mobileSharedQuota';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { capacityPlanLabel, sanitizeSubscriptionCapacityEstimates } from '@cindy/maker-shared/subscription-capacity';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { subscribeRemoteSubscriptionAccountsChanged } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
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
import {
  getCachedRouteQuotaSamples,
  getCachedSubscriptionPool,
  getModelQuotaCacheRevision,
  invalidateModelQuotaCacheForDevice,
  putCachedRouteQuotaSamples,
  putCachedSubscriptionPool,
  subscribeModelQuotaCache,
} from './mobileModelQuotaCache';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';
import type { HostModelGroupsPayload } from './sourceRouteProviders';

const NO_BALANCES: ReadonlyMap<string, MobileMixedBalance> = new Map();
const NO_READINGS: ReadonlyMap<string, number> = new Map();
const POOL_REUSE_MS = 10_000;
const getAuthOwnerGeneration = () => getMobileAuthOwner().generation;

function mergeRouteQuotaSamples(target: RouteQuotaSamples, source: RouteQuotaSamples): void {
  for (const [sampleKey, windows] of source) {
    const existing = target.get(sampleKey) ?? new Map<number | null, number>();
    for (const [resetAtMs, left] of windows) {
      existing.set(resetAtMs, Math.min(existing.get(resetAtMs) ?? 100, left));
    }
    target.set(sampleKey, existing);
  }
}

export function useMixedBalanceSnapshot<T>(
  deviceId: string, routeIds: readonly string[], visible: boolean,
  calculate: (nowMs: number, readings: ReadonlyMap<string, number>, sharedQuotaAccounts?: SharedQuotaAccounts) => { value: T; nextResetAtMs: number | null },
): T | null {
  const { invoke } = useDeviceLinkActions();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(deviceId || undefined);
  const cacheRevision = useSyncExternalStore(
    subscribeModelQuotaCache,
    getModelQuotaCacheRevision,
    getModelQuotaCacheRevision,
  );
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const key = routeIds.join('\u0001');
  const displayBinding = `${deviceId}\u0002${key}\u0002${ownerGeneration}\u0002${relayGeneration}`;
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    if (!visible) return;
    setForeground(AppState.currentState === 'active');
    const sub = AppState.addEventListener('change', (next) => setForeground(next === 'active'));
    return () => sub.remove();
  }, [visible]);
  const [state, setState] = useState<{ binding: string; samples: RouteQuotaSamples; sharedQuotaAccounts: SharedQuotaAccounts } | null>(null);
  useEffect(() => {
    if (!visible || !key || !deviceId || status !== 'online' || !foreground || AppState.currentState !== 'active') return;
    let active = true;
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    void (async () => {
      const ids = key.split('\u0001');
      const samples: RouteQuotaSamples = new Map();
      const sharedQuotaAccounts: ReturnType<typeof collectSharedQuotaAccounts> = new Map();
      for (let offset = 0; offset < ids.length; offset += 4) {
        if (
          !active
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
          || AppState.currentState !== 'active'
        ) return;
        const chunk = ids.slice(offset, offset + 4);
        const results = await Promise.all(chunk.map((id) =>
          invoke<unknown>(deviceId, 'model-groups:resolve', [{ selection: { type: 'route', id }, dryRun: true, cachedQuota: true, passiveQuota: true }], { background: true })
            .catch(() => null)));
        if (
          !active
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
          || AppState.currentState !== 'active'
        ) return;
        const now = Date.now();
        for (let i = 0; i < chunk.length; i += 1) {
          const routeId = chunk[i]!;
          const result = results[i];
          if (result === null) {
            const stale = getCachedRouteQuotaSamples(deviceId, routeId, now);
            if (stale) mergeRouteQuotaSamples(samples, stale.samples);
            continue;
          }
          collectSharedQuotaAccounts(result, sharedQuotaAccounts);
          const perRoute = parseRouteQuotaReadings(result, now);
          putCachedRouteQuotaSamples(owner, capturedRelayGeneration, deviceId, routeId, perRoute, now);
          mergeRouteQuotaSamples(samples, perRoute);
        }
      }
      if (
        active
        && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
        && AppState.currentState === 'active'
      ) {
        setState({ binding: displayBinding, samples, sharedQuotaAccounts });
      }
    })();
    return () => { active = false; };
  }, [displayBinding, deviceId, key, visible, foreground, status, connectionEpoch, invoke]);
  const [expiryTick, setExpiryTick] = useState(0);
  const cachedSamples = useMemo<RouteQuotaSamples | null>(() => {
    void cacheRevision;
    void ownerGeneration;
    void relayGeneration;
    if (!visible || !key || !deviceId) return null;
    const merged: RouteQuotaSamples = new Map();
    const nowMs = Date.now();
    for (const id of key.split('\u0001')) {
      const entry = getCachedRouteQuotaSamples(deviceId, id, nowMs);
      if (entry) mergeRouteQuotaSamples(merged, entry.samples);
    }
    return merged.size > 0 ? merged : null;
  }, [visible, key, deviceId, cacheRevision, ownerGeneration, relayGeneration]);
  const currentState = state?.binding === displayBinding ? state : null;
  const samples = currentState?.samples ?? cachedSamples;
  const current = useMemo(() => {
    if (!visible || !foreground || AppState.currentState !== 'active') return null;
    const nowMs = Date.now();
    const fallback = samples && currentRouteQuotaReadings(samples, nowMs);
    const { value, nextResetAtMs } = calculate(nowMs, fallback?.readings ?? NO_READINGS, currentState?.sharedQuotaAccounts);
    const next = Math.min(nextResetAtMs ?? Infinity, fallback?.nextResetAtMs ?? Infinity);
    return { value, next };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, foreground, samples, currentState, calculate, expiryTick]);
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
  const calculate = useCallback((nowMs: number, readings: ReadonlyMap<string, number>, sharedQuotaAccounts?: SharedQuotaAccounts) => {
    const { balances, nextResetAtMs } = buildMobileMixedBalanceSnapshot({
      payload,
      localProviderIds: localKey ? localKey.split('\u0001') : [],
      poolOf,
      sharedQuotaAccounts,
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
  const { invoke } = useDeviceLinkActions();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection(hostDeviceId || undefined);
  const cacheRevision = useSyncExternalStore(
    subscribeModelQuotaCache,
    getModelQuotaCacheRevision,
    getModelQuotaCacheRevision,
  );
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const key = [...new Set(targets
    .filter((target) => !(target.deviceId && isProviderShareAgentDeviceId(target.deviceId)))
    .map((target) => balancePoolKey(target.deviceId, target.providerId)))].sort().join('\u0001');
  const displayBinding = `${hostDeviceId}\u0002${key}\u0002${ownerGeneration}\u0002${relayGeneration}`;
  const prevEpochRef = useRef<{ hostDeviceId: string; epoch: number } | null>(null);
  const reconnected =
    prevEpochRef.current !== null
    && prevEpochRef.current.hostDeviceId === hostDeviceId
    && prevEpochRef.current.epoch !== connectionEpoch;
  const pendingReconnectRef = useRef(false);
  if (reconnected) pendingReconnectRef.current = true;
  prevEpochRef.current = { hostDeviceId, epoch: connectionEpoch };
  const [state, setState] = useState<{ binding: string; pools: ReadonlyMap<string, BalancePool> } | null>(null);
  useEffect(() => {
    if (!visible || !key || !hostDeviceId || status !== 'online') return;
    let active = true;
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    const forceInitial = pendingReconnectRef.current;
    pendingReconnectRef.current = false;
    let pending = false;
    let queued: 'initial' | 'refresh' | null = forceInitial ? 'refresh' : 'initial';
    const entries = key.split('\u0001');
    const read = () => {
      if (!queued || pending || AppState.currentState !== 'active') return;
      const force = queued === 'refresh';
      queued = null;
      const now = Date.now();
      const toFetch: string[] = [];
      const reused = new Map<string, BalancePool>();
      for (const entry of entries) {
        const [device, providerId] = entry.split('\u0000') as [string, string];
        const targetDeviceId = device || hostDeviceId;
        const cached = getCachedSubscriptionPool(targetDeviceId, providerId, now);
        if (!force && cached && !cached.fromDisk && now - cached.fetchedAt < POOL_REUSE_MS) {
          reused.set(entry, cached.pool);
        } else {
          toFetch.push(entry);
        }
      }
      if (toFetch.length === 0) {
        setState({ binding: displayBinding, pools: reused });
        return;
      }
      pending = true;
      void Promise.all(toFetch.map(async (entry): Promise<[string, string, string, BalancePool] | null> => {
        const [device, providerId] = entry.split('\u0000') as [string, string];
        const targetDeviceId = device || hostDeviceId;
        const raw = await invoke<unknown>(targetDeviceId, 'maker:subscription-accounts', [{ action: 'read', providerId }]).catch(() => null);
        const pool = parseBalancePool(raw, providerId);
        return pool ? [entry, targetDeviceId, providerId, pool] : null;
      })).then((results) => {
        pending = false;
        if (
          !active
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
        ) return;
        if (queued) {
          read();
          return;
        }
        const completedAt = Date.now();
        const nextPools = new Map(reused);
        for (const item of results) {
          if (!item) continue;
          const [entry, targetDeviceId, providerId, pool] = item;
          putCachedSubscriptionPool(owner, capturedRelayGeneration, targetDeviceId, providerId, pool, completedAt);
          nextPools.set(entry, pool);
        }
        for (const entry of toFetch) {
          if (nextPools.has(entry)) continue;
          const [device, providerId] = entry.split('\u0000') as [string, string];
          const fallback = getCachedSubscriptionPool(device || hostDeviceId, providerId, completedAt);
          if (fallback) nextPools.set(entry, fallback.pool);
        }
        setState({ binding: displayBinding, pools: nextPools });
      });
    };
    read();
    const app = AppState.addEventListener('change', (next) => {
      if (next === 'active') read();
    });
    const devices = new Set(entries.map((entry) => entry.split('\u0000')[0] || hostDeviceId));
    const unsubscribe = subscribeRemoteSubscriptionAccountsChanged((changed) => {
      if (devices.has(changed)) {
        invalidateModelQuotaCacheForDevice(changed);
        queued = 'refresh';
        read();
      }
    });
    return () => { active = false; app.remove(); unsubscribe(); };
  }, [displayBinding, hostDeviceId, key, visible, status, connectionEpoch, invoke]);
  const cachedResult = useMemo(() => {
    void cacheRevision;
    void ownerGeneration;
    void relayGeneration;
    if (!key || !hostDeviceId) return { pools: NO_POOLS, allCached: true };
    const now = Date.now();
    const map = new Map<string, BalancePool>();
    let allCached = true;
    for (const entry of key.split('\u0001')) {
      const [device, providerId] = entry.split('\u0000') as [string, string];
      const cached = getCachedSubscriptionPool(device || hostDeviceId, providerId, now);
      if (cached) map.set(entry, cached.pool);
      else allCached = false;
    }
    return { pools: map.size > 0 ? map : NO_POOLS, allCached };
  }, [hostDeviceId, key, cacheRevision, ownerGeneration, relayGeneration]);
  const current = state?.binding === displayBinding ? state.pools : null;
  return {
    pools: current ?? cachedResult.pools,
    settled: !key || current !== null || cachedResult.allCached,
  };
}
