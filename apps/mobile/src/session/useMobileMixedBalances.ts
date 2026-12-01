/**
 * 读出手机上要写的混合余额(mobileMixedBalance.ts)：路由与账号池由调用方给(都已经在读)，这里只补一样——读不到账号的成员
 * (别人分享来的、插件引擎、此刻连不上的电脑)在被控电脑选路时读到的那一份。
 *
 * 读取(docs/dev-rules/server-channel-review.md)：只在界面看得见时读；只问含有这类成员的路由，账号都读得到的路由一次都不问；
 * 用被控电脑已有的选路试算(`model-groups:resolve`，只看不选、只取它手头已有的额度，不让它为此去采集)；同一组路由只读一次，
 * 不轮询、失败不重试(读不到的成员不算进平均，与 Desktop 读不到时相同)。
 */
import { useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { subscribeRemoteSubscriptionAccountsChanged, useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  buildMobileMixedBalances,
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

/** 这几条路由在被控电脑选路时各来源的余额；`routeIds` 为空或界面看不见时不读。 */
export function useHostRouteQuota(deviceId: string, routeIds: readonly string[], visible: boolean): ReadonlyMap<string, number> {
  const { invoke, status, connectionEpoch } = useDeviceLink();
  const key = routeIds.join('\u0001');
  const binding = `${deviceId}\u0002${key}`;
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    if (!visible || !key) return;
    setForeground(AppState.currentState === 'active');
    const sub = AppState.addEventListener('change', (next) => setForeground(next === 'active'));
    return () => sub.remove();
  }, [key, visible]);
  const [state, setState] = useState<{ binding: string; samples: RouteQuotaSamples } | null>(null);
  useEffect(() => {
    if (!visible || !key || !deviceId || status !== 'online' || !foreground || AppState.currentState !== 'active') return;
    let active = true;
    const owner = getMobileAuthOwner();
    void (async () => {
      const ids = key.split('\u0001');
      const samples: RouteQuotaSamples = new Map();
      // 每批只占四个低优先级调用的位置；隐藏、换账号或退到后台后不再启动下一批。
      for (let offset = 0; offset < ids.length; offset += 4) {
        if (!active || !isMobileAuthOwnerCurrent(owner) || AppState.currentState !== 'active') return;
        const results = await Promise.all(ids.slice(offset, offset + 4).map((id) =>
          invoke<unknown>(deviceId, 'model-groups:resolve', [{ selection: { type: 'route', id }, dryRun: true, cachedQuota: true, passiveQuota: true }], { background: true })
            // 旧电脑没有这个接口、此刻连不上：这个样本保持未知，不重试。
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
  const current = useMemo(() => visible && foreground && samples
    ? currentRouteQuotaReadings(samples, Date.now()) : null,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [visible, foreground, samples, expiryTick]);
  useEffect(() => {
    if (current?.nextResetAtMs == null) return;
    const timer = setTimeout(() => setExpiryTick((tick) => tick + 1),
      Math.min(Math.max(Math.ceil(current.nextResetAtMs - Date.now()), 0), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [current]);
  return current?.readings ?? NO_READINGS;
}

export interface MobileMixedBalanceOptions extends Pick<MixedBalanceInput, 'memberName' | 'candidateName' | 'accountName'> {
  /** 任务所在的那台被控电脑。 */
  deviceId: string;
  visible: boolean;
  payload: HostModelGroupsPayload | null | undefined;
  localProviderIds: readonly string[];
  /** 账号池读完第一遍了没有：没读完就不去问选路时的读数(否则每个成员都像是读不到)。 */
  poolsReady: boolean;
  poolOf(deviceId: string | null, providerId: string): BalancePool | undefined;
  nowMs: number;
}

/** 被控电脑上每条路由、每个多账号供应商的混合余额(键见 mobileMixedBalance.ts 的 mixedBalanceKeyOf*)。 */
export function useMobileMixedBalances(options: MobileMixedBalanceOptions): ReadonlyMap<string, MobileMixedBalance> {
  const { deviceId, visible, payload, localProviderIds, poolsReady, poolOf, memberName, candidateName, accountName, nowMs } = options;
  const probes = visible && poolsReady
    ? routeQuotaProbes(payload, (target, providerId) => !(target && isProviderShareAgentDeviceId(target)) && (poolOf(target, providerId)?.accounts.length ?? 0) > 0)
    : [];
  const readings = useHostRouteQuota(deviceId, probes, visible);
  const localKey = localProviderIds.join('\u0001');
  // 调用方每次渲染给的函数都是新的；它们读的数据随 nowMs(显示时钟与读取完成时都会变)更新，按 nowMs 重算即可。
  return useMemo(() => {
    if (!visible || !payload && !localKey) return NO_BALANCES;
    return buildMobileMixedBalances({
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, payload, localKey, readings, nowMs, poolsReady]);
}

const NO_POOLS: ReadonlyMap<string, BalancePool> = new Map();
export const balancePoolKey = (deviceId: string | null, providerId: string): string => `${deviceId ?? ''}\u0000${providerId}`;

/** 账号池读回来的一份(`maker:subscription-accounts` 的 `read`)，按不可信数据收：只留算余额要看的。形状不对就当读不到。 */
function parseBalancePool(raw: unknown, providerId: string): BalancePool | null {
  const pool = raw !== null && typeof raw === 'object' ? (raw as { providerId?: unknown; accounts?: unknown }) : null;
  if (!pool || pool.providerId !== providerId || !Array.isArray(pool.accounts)) return null;
  return {
    accounts: pool.accounts.slice(0, 64).flatMap((item): BalancePool['accounts'] => {
      if (item === null || typeof item !== 'object') return [];
      const account = item as Record<string, unknown>;
      return [{
        ...(typeof account.id === 'string' ? { id: account.id.slice(0, 128) } : {}),
        paused: account.paused === true,
        ...(typeof account.status === 'string' ? { status: account.status.slice(0, 32) } : {}),
        ...(typeof account.running === 'number' ? { running: account.running } : {}),
        ...(typeof account.identity === 'string' && account.identity.trim() ? { identity: account.identity.trim().slice(0, 256) } : {}),
        ...(typeof account.accountKey === 'string' && account.accountKey ? { accountKey: account.accountKey.slice(0, 128) } : {}),
        ...(account.usage !== null && typeof account.usage === 'object' ? { usage: account.usage as BalancePool['accounts'][number]['usage'] } : {}),
      }];
    }),
  };
}

/**
 * 任务菜单用：只读这个任务自己用到的那几个供应商的账号池(被控电脑上的，和路由里自己另外几台电脑上的)。
 * 读取：菜单看得见时读一次，那台电脑的账号变了(已有的通知)再读一次；不轮询、失败不重试(读不到的成员用选路时读到的那一份)。
 * 别人分享来的不读：账号管理通道不对分享开放。`settled`：这一轮都读完了(读到与否)，之后才去问选路时的读数。
 */
export function useBalancePools(hostDeviceId: string, targets: readonly BalancePoolTarget[], visible: boolean): {
  pools: ReadonlyMap<string, BalancePool>;
  settled: boolean;
} {
  const { invoke, status, connectionEpoch } = useDeviceLink();
  const key = [...new Set(targets
    .filter((target) => !(target.deviceId && isProviderShareAgentDeviceId(target.deviceId)))
    .map((target) => balancePoolKey(target.deviceId, target.providerId)))].sort().join('\u0001');
  const binding = `${hostDeviceId}\u0002${key}`;
  const [state, setState] = useState<{ binding: string; pools: ReadonlyMap<string, BalancePool> } | null>(null);
  useEffect(() => {
    if (!visible || !key || !hostDeviceId || status !== 'online') return;
    let active = true;
    const owner = getMobileAuthOwner();
    // 正在读时又来的变化合成读完后补读一次：额度刷新时账号池会连发几次变化，不堆起并发读取。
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
