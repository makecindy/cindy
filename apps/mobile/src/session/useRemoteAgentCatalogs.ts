/**
 * 远程 Agent:读同账号其他电脑的模型目录,供模型选择器按电脑分段列出(见 remoteAgentCatalogs)。
 *
 * - 电脑清单 = 账号设备列表(readDeviceList,与首页同一次 single-flight 读取);
 * - 每台电脑的目录 = 手机直接经 device-link 向那台电脑取 `maker:provider:list`(与被控电脑
 *   同参数、同一份按设备隔离的供应商缓存);有缓存先显示,再在后台刷新;
 * - 读不到(离线 / 没开远程控制 / 旧版本)只影响那一台,绝不挡住被控电脑自己的列表。
 * - 供应商分享:别人分享给被控电脑的供应商由被控电脑代读(手机读不到另一个账号的电脑),
 *   每个分享接在同账号电脑之后当作一台「电脑」(`share:<shareId>`);同样先用缓存再后台刷新。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  type ProviderPickerModel,
} from '@cindy/device-link';

import { useAuth } from '@/auth/AuthContext';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  fetchDeviceProviders,
  fetchDeviceProvidersFresh,
  getCachedDeviceProviders,
  subscribeDeviceProviders,
  subscribeDeviceProvidersError,
  subscribeDeviceProvidersGen,
  taskProviderCatalog,
  type DeviceProvidersPayload,
  type RetainedProviderCatalog,
} from '@/device-link/deviceProvidersCache';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { useRetainedProviderModel } from '@/device-link/useDeviceProviders';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  clearAllProviderShareCatalogs,
  getCachedProviderShareCatalogs,
  evictProviderShareCatalogsForVersion,
  isProviderShareCatalogComplete,
  refreshProviderShareCatalogs,
  subscribeProviderShareCatalogs,
  type ProviderShareCatalogEntry,
} from '@/device-link/providerShareCatalogCache';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';

import {
  isProviderShareAgentDeviceId,
  providerShareRemoteCatalogs,
  remoteAgentProviders,
  selectRemoteAgentDevices,
  type RemoteAgentCatalog,
} from './remoteAgentCatalogs';

type CatalogState = { status: RemoteAgentCatalog['status']; payload?: DeviceProvidersPayload };
type DeviceModelRoute = { deviceId: string; route: ProviderPickerModel };
/** 被控电脑收到的分享;loaded = 已拿到过一次权威列表(含缓存)。 */
type ShareState = {
  accountGeneration: number;
  controlledDeviceId: string;
  shares: readonly ProviderShareCatalogEntry[];
  loaded: boolean;
};

const NO_CATALOGS: RemoteAgentCatalog[] = [];
subscribeMobileAuthOwner(() => clearAllProviderShareCatalogs());
subscribeSelfHostedRelayRoute(() => clearAllProviderShareCatalogs());
/**
 * 被控电脑报了分享清单变化后，屏幕上已有的分享行最多留这么久等实时重读(被控电脑逐个读分享目录
 * 最多 10 秒)。缓存照旧立即作废；重读失败或超时就退回作废后的状态，不留无界的旧清单。
 */
const SHARE_CHANGE_DISPLAY_HOLD_MS = 12_000;
/** 每台同账号远程电脑的后台强刷冷却 TTL：冷却期内已有缓存时不再重复 openLink + fetchDeviceProvidersFresh。 */
export const REMOTE_CATALOG_REFRESH_TTL_MS = 30_000;
/** 跨设备打开隧道并读取目录的最大并发数，防止多设备同时争抢 Device Link。 */
export const REMOTE_CATALOG_FETCH_CONCURRENCY = 4;

const MAX_REFRESH_TIMESTAMPS = 128;
const lastRemoteRefreshAt = new Map<string, number>();

function remoteRefreshKey(accountGeneration: number, connectionEpoch: number, deviceId: string): string {
  return `${accountGeneration}\0${connectionEpoch}\0${deviceId}`;
}

function recordRemoteRefresh(key: string, now: number): void {
  if (lastRemoteRefreshAt.size >= MAX_REFRESH_TIMESTAMPS && !lastRemoteRefreshAt.has(key)) {
    const oldest = lastRemoteRefreshAt.keys().next().value;
    if (oldest !== undefined) lastRemoteRefreshAt.delete(oldest);
  }
  lastRemoteRefreshAt.set(key, now);
}

/** 仅单测重置冷却状态用。 */
export function clearRemoteAgentCatalogRefreshCooldowns(): void {
  lastRemoteRefreshAt.clear();
}

function cachedShareState(accountGeneration: number, controlledDeviceId: string): ShareState {
  const cached = controlledDeviceId ? getCachedProviderShareCatalogs(controlledDeviceId) : undefined;
  return {
    accountGeneration,
    controlledDeviceId,
    shares: cached ?? [],
    loaded: !!cached && isProviderShareCatalogComplete(controlledDeviceId) !== false,
  };
}

export function useRemoteAgentCatalogs(input: RemoteAgentCatalogsInput): RemoteAgentCatalog[] {
  return useRemoteAgentCatalogsWithStatus(input).catalogs;
}

export interface RemoteAgentCatalogsInput {
  /** 只在需要时读(选择器打开,或任务的 Agent 在另一台电脑)。 */
  enabled: boolean;
  controlledDeviceId: string;
  /** 任务当前 / 挂着的 Agent 所在电脑:离线也保留在清单里。 */
  keepDeviceIds: readonly string[];
  /** 只读 keepDeviceIds 里的电脑(选择器没打开、只为模型药丸取 Agent 所在那台的目录时)。 */
  keepOnly?: boolean;
  retainedModel?: DeviceModelRoute;
  pendingModel?: DeviceModelRoute;
}

/** settled = 电脑清单(和分享清单)已读到过一次:此后清单里没有的电脑 / 分享才算真的不在了。 */
export function useRemoteAgentCatalogsWithStatus(input: RemoteAgentCatalogsInput): {
  catalogs: RemoteAgentCatalog[];
  settled: boolean;
  retainedCatalog?: RetainedProviderCatalog;
  pendingCatalog?: RetainedProviderCatalog;
} {
  const { readDeviceList, invoke, openLink, connectionEpoch, status, presenceVersion,
    getPresenceAvailability, rosterVersion = 0, providerShareCatalogVersions = {} } =
    useDeviceLink(input.controlledDeviceId);
  const { accountGeneration } = useAuth();
  const { t } = useTranslation();
  const revoked = useRevokedDevices();
  const [devices, setDevices] = useState<{ deviceId: string; name: string; canOpen: boolean }[]>([]);
  const [catalogs, setCatalogs] = useState<ReadonlyMap<string, CatalogState>>(new Map());
  const [devicesLoadedFor, setDevicesLoadedFor] = useState<{
    accountGeneration: number;
    controlledDeviceId: string;
  } | null>(null);
  const [shareState, setShareState] = useState<ShareState>(() =>
    cachedShareState(accountGeneration, input.controlledDeviceId),
  );
  const ownerRef = useRef({ accountGeneration, controlledDeviceId: input.controlledDeviceId });
  const shareCatalogVersion = providerShareCatalogVersions[input.controlledDeviceId] ?? 0;
  const shareCatalogVersionRef = useRef({ deviceId: input.controlledDeviceId, version: shareCatalogVersion });
  const prevKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: input.keepOnly === true });
  const prevShareKeepOnlyRef = useRef<{ scope: string; value: boolean }>({ scope: '', value: input.keepOnly === true });
  const keepKey = input.keepDeviceIds.join('\n');
  const keepOnly = input.keepOnly === true;
  // 选择器没打开时只为药丸取目录:Agent 不在某个分享上就不必去读分享。
  const readShares = !keepOnly || input.keepDeviceIds.some(isProviderShareAgentDeviceId);

  // 换账号 / 换被控电脑:旧清单不再属于当前视图。
  useEffect(() => {
    const owner = ownerRef.current;
    if (owner.accountGeneration === accountGeneration
      && owner.controlledDeviceId === input.controlledDeviceId) return;
    ownerRef.current = { accountGeneration, controlledDeviceId: input.controlledDeviceId };
    shareCatalogVersionRef.current = { deviceId: input.controlledDeviceId, version: shareCatalogVersion };
    setDevices([]);
    setDevicesLoadedFor(null);
    setCatalogs(new Map());
    setShareState(cachedShareState(accountGeneration, input.controlledDeviceId));
  }, [accountGeneration, input.controlledDeviceId, shareCatalogVersion]);

  // A late roster denial retires same-account directory rows; share catalogs are a
  // separate authority and stay untouched. The read effect deliberately does not
  // depend on rosterVersion: retrying from the denial itself would recreate the
  // 403 -> notification -> read feedback loop. Reconnect/focus/picker triggers
  // may read again later.
  useEffect(() => {
    if (!input.enabled) return;
    setDevices([]);
    setDevicesLoadedFor(null);
    setCatalogs(new Map());
  }, [input.enabled, rosterVersion]);

  // 供应商分享:被控电脑代读它收到的分享与各自的目录。有缓存先显示,再在后台刷新;
  // 读不到(离线 / 旧版桌面)保留上一份,绝不影响被控电脑自己与同账号电脑的列表。
  useEffect(() => {
    const controlledDeviceId = input.controlledDeviceId;
    if (!input.enabled || !controlledDeviceId || status !== 'online' || !readShares) return;
    const scope = `${accountGeneration}\0${controlledDeviceId}\0${connectionEpoch}`;
    const narrowedKeepOnly =
      prevShareKeepOnlyRef.current.scope === scope
      && prevShareKeepOnlyRef.current.value === false
      && keepOnly === true;
    prevShareKeepOnlyRef.current = { scope, value: keepOnly };
    let cancelled = false;
    let retired = false;
    const previousVersion = shareCatalogVersionRef.current;
    if (previousVersion.deviceId !== controlledDeviceId) {
      shareCatalogVersionRef.current = { deviceId: controlledDeviceId, version: shareCatalogVersion };
    } else if (previousVersion.version !== shareCatalogVersion) {
      // The controlled host reported a received-share catalog/list change. Retire
      // only this target's cached share rows once per version across mounted hooks so
      // sibling instances share the same in-flight refresh promise.
      evictProviderShareCatalogsForVersion(controlledDeviceId, shareCatalogVersion);
      retired = true;
      shareCatalogVersionRef.current = { deviceId: controlledDeviceId, version: shareCatalogVersion };
    }
    // 分享者电脑上线/离线都会推一次清单变化。缓存已作废，但屏幕上的行留到这次重读有结果(最多
    // SHARE_CHANGE_DISPLAY_HOLD_MS)，不让分享在一次来回(实测约 2 秒)里消失又出现
    // (2026-11-23 用户裁决「保留并标注」)；重读失败或超时就退回作废后的状态。
    let hold: ReturnType<typeof setTimeout> | undefined;
    const cachedSnapshot = cachedShareState(accountGeneration, controlledDeviceId);
    const showCache = () => {
      if (hold) clearTimeout(hold);
      hold = undefined;
      if (!cancelled) setShareState(cachedShareState(accountGeneration, controlledDeviceId));
    };
    if (retired) hold = setTimeout(showCache, SHARE_CHANGE_DISPLAY_HOLD_MS);
    else showCache();
    const unsubscribe = subscribeProviderShareCatalogs(controlledDeviceId, (shares) => {
      if (hold) clearTimeout(hold);
      hold = undefined;
      if (!cancelled) setShareState({
        accountGeneration,
        controlledDeviceId,
        shares,
        loaded: isProviderShareCatalogComplete(controlledDeviceId) === true,
      });
    });
    // 关闭选择器(keepOnly false -> true)且已有完整缓存、无版本变更时，不重复发 RPC 强刷。
    if (!narrowedKeepOnly || retired || !cachedSnapshot.loaded) {
      void refreshProviderShareCatalogs(controlledDeviceId, () => invoke(
        controlledDeviceId,
        PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
        [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
      )).catch(() => {
        // 保留缓存;下次打开选择器或重连时再读。清单变化后的重读失败时，不再留着作废前的行。
        if (hold) showCache();
      });
    }
    return () => {
      cancelled = true;
      if (hold) clearTimeout(hold);
      unsubscribe();
    };
    // keepOnly 也在依赖里:打开选择器时即使分享列表已在显示,也在后台再读一次。
  }, [accountGeneration, connectionEpoch, input.controlledDeviceId, input.enabled, invoke, keepOnly,
    readShares, shareCatalogVersion, status]);

  useEffect(() => {
    if (!input.enabled || !input.controlledDeviceId || status !== 'online') return;
    const scope = `${accountGeneration}\0${input.controlledDeviceId}\0${connectionEpoch}`;
    const narrowedKeepOnly =
      prevKeepOnlyRef.current.scope === scope
      && prevKeepOnlyRef.current.value === false
      && keepOnly === true;
    prevKeepOnlyRef.current = { scope, value: keepOnly };
    let cancelled = false;
    const cleanups: (() => void)[] = [];
    const patch = (deviceId: string, next: CatalogState) => {
      if (cancelled) return;
      setCatalogs((current) => {
        const prev = current.get(deviceId);
        if (prev && prev.status === next.status && prev.payload === next.payload) return current;
        const map = new Map(current);
        map.set(deviceId, next);
        return map;
      });
    };
    void readDeviceList()
      .then((response) => {
        if (cancelled) return;
        const keepDeviceIds = keepKey ? keepKey.split('\n') : [];
        const keepSet = new Set(keepDeviceIds);
        const selected = selectRemoteAgentDevices({
          devices: response.devices,
          controlledDeviceId: input.controlledDeviceId,
          keepDeviceIds,
          revokedDeviceIds: revoked,
        }).filter((device) => !keepOnly || keepSet.has(device.deviceId));
        setDevices(selected);
        setDevicesLoadedFor({ accountGeneration, controlledDeviceId: input.controlledDeviceId });

        // 合并同步缓存初始化为单次 setCatalogs，避免每台远程设备各自触发一次 state 拷贝与重渲染。
        const initialStates = new Map<string, CatalogState>();
        const toFetch: { device: (typeof selected)[number]; cached: DeviceProvidersPayload | undefined }[] = [];
        const now = Date.now();
        for (const device of selected) {
          const cached = getCachedDeviceProviders(device.deviceId);
          initialStates.set(
            device.deviceId,
            cached
              ? { status: 'ready', payload: cached }
              : { status: device.canOpen ? 'loading' : 'error' },
          );
          cleanups.push(subscribeDeviceProviders(device.deviceId, (payload) => {
            patch(device.deviceId, { status: 'ready', payload });
          }));
          cleanups.push(subscribeDeviceProvidersError(device.deviceId, () => {
            // 有缓存继续显示缓存;从未读到过才标成读不到。
            const fallback = getCachedDeviceProviders(device.deviceId);
            patch(device.deviceId, fallback ? { status: 'ready', payload: fallback } : { status: 'error' });
          }));
          cleanups.push(subscribeDeviceProvidersGen(device.deviceId, reason => {
            patch(device.deviceId, { status: reason === 'fresh-invalidate' ? 'loading' : 'error' });
          }));
          if (!device.canOpen) continue;
          // 选完关闭选择器(keepOnly: false -> true)且已有缓存时不重发 openLink + 强刷；
          // 冷却 TTL 内已有缓存时也跳过重复强刷。无缓存始终拉取。
          if (cached) {
            if (narrowedKeepOnly) continue;
            const refreshKey = remoteRefreshKey(accountGeneration, connectionEpoch, device.deviceId);
            const lastAt = lastRemoteRefreshAt.get(refreshKey);
            if (lastAt !== undefined && now - lastAt < REMOTE_CATALOG_REFRESH_TTL_MS) continue;
          }
          toFetch.push({ device, cached });
        }
        if (initialStates.size > 0) {
          setCatalogs((current) => {
            let changed = false;
            for (const [deviceId, next] of initialStates) {
              const prev = current.get(deviceId);
              if (!prev || prev.status !== next.status || prev.payload !== next.payload) {
                changed = true;
                break;
              }
            }
            if (!changed) return current;
            const map = new Map(current);
            for (const [deviceId, next] of initialStates) map.set(deviceId, next);
            return map;
          });
        }
        if (toFetch.length === 0) return;

        // 优先加载 keepDeviceIds 中的目标设备，再按并发上限分批拉取其余设备。
        toFetch.sort((a, b) => Number(keepSet.has(b.device.deviceId)) - Number(keepSet.has(a.device.deviceId)));
        let cursor = 0;
        const worker = async () => {
          while (!cancelled) {
            const index = cursor++;
            if (index >= toFetch.length) return;
            const { device, cached } = toFetch[index]!;
            const transport = createMobileMakerTransport({
              deviceId: device.deviceId,
              invoke,
              isCurrent: () => !cancelled,
            });
            const read = () => transport.listProviders();
            try {
              await openLink(device.deviceId);
              if (cancelled) return;
              await (cached
                ? fetchDeviceProvidersFresh(device.deviceId, read)
                : fetchDeviceProviders(device.deviceId, read));
              recordRemoteRefresh(
                remoteRefreshKey(accountGeneration, connectionEpoch, device.deviceId),
                Date.now(),
              );
            } catch {
              if (!cancelled && !getCachedDeviceProviders(device.deviceId)) {
                patch(device.deviceId, { status: 'error' });
              }
            }
          }
        };
        const workerCount = Math.min(REMOTE_CATALOG_FETCH_CONCURRENCY, toFetch.length);
        for (let i = 0; i < workerCount; i++) void worker();
      })
      .catch(() => {
        // 设备清单读不到时保留上一份;被控电脑自己的列表不受影响。
      });
    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    accountGeneration,
    connectionEpoch,
    input.controlledDeviceId,
    input.enabled,
    invoke,
    keepKey,
    keepOnly,
    openLink,
    readDeviceList,
    revoked,
    status,
  ]);

  const shareCatalogs = useMemo(() => {
    if (!input.enabled || !readShares
      || shareState.accountGeneration !== accountGeneration
      || shareState.controlledDeviceId !== input.controlledDeviceId) {
      return NO_CATALOGS;
    }
    // 只写来自谁，不写分享者的电脑名(provider-sharing.md §5.1、§6)；同一位分享者的同一个供应商
    // 分享了不止一份时，按列表顺序给后面的加序号(与桌面一致)。
    const names = new Map<string, string>();
    const seen = new Map<string, number>();
    for (const share of shareState.shares) {
      const base = t('providerShare.picker.shareName', { owner: share.ownerName });
      const key = `${share.ownerName}\n${share.providerLabel}`;
      const index = (seen.get(key) ?? 0) + 1;
      seen.set(key, index);
      names.set(share.agentDeviceId, index > 1 ? t('providerShare.picker.numbered', { name: base, index }) : base);
    }
    return providerShareRemoteCatalogs({
      shares: shareState.shares,
      loaded: shareState.loaded,
      keepDeviceIds: keepKey ? keepKey.split('\n') : [],
      keepOnly,
      deviceName: (share) => names.get(share.agentDeviceId) ?? t('providerShare.picker.shareName', { owner: share.ownerName }),
      offlineName: (name) => t('providerShare.picker.offline', { name }),
      unavailableName: t('providerShare.picker.unavailable'),
    });
  }, [accountGeneration, input.controlledDeviceId, input.enabled, keepKey, keepOnly, readShares, shareState, t]);

  const retained = useRemoteRetainedModel(input.retainedModel, catalogs, input.enabled, !keepOnly);
  const pending = useRemoteRetainedModel(input.pendingModel, catalogs, input.enabled, !keepOnly);
  const retainedDevice = input.retainedModel?.deviceId;
  const pendingDevice = input.pendingModel?.deviceId;
  const result = useMemo(() => {
    if (devices.length === 0 && shareCatalogs.length === 0) return NO_CATALOGS;
    void presenceVersion;
    const deviceCatalogs = devices.map((device): RemoteAgentCatalog => {
      const state = catalogs.get(device.deviceId);
      const retainedHere = device.deviceId === retainedDevice ? retained : undefined;
      const pendingHere = device.deviceId === pendingDevice ? pending : undefined;
      const payload = state?.payload && taskProviderCatalog(state.payload, retainedHere?.catalog, pendingHere?.catalog);
      // 设备清单是打开时的快照;面板开着期间上下线以实时 presence 为准(未知时沿用清单)。
      const presence = getPresenceAvailability(device.deviceId);
      const offline = presence === false || (presence !== true && !device.canOpen);
      return {
        deviceId: device.deviceId,
        name: device.name,
        status: retainedHere?.error || pendingHere?.error ? 'error'
          : retainedHere?.loading || pendingHere?.loading ? 'loading'
          : state?.status ?? (device.canOpen ? 'loading' : 'error'),
        ...(offline ? { offline: true as const } : {}),
        providers: payload ? remoteAgentProviders(payload.providers) : [],
        ...(payload?.modelVisibilityOverrides !== undefined
          ? { modelVisibilityOverrides: payload.modelVisibilityOverrides }
          : {}),
      };
    });
    return shareCatalogs.length === 0 ? deviceCatalogs : [...deviceCatalogs, ...shareCatalogs];
  }, [catalogs, devices, shareCatalogs, presenceVersion, getPresenceAvailability, retainedDevice, retained.catalog, retained.loading, retained.error,
    pendingDevice, pending.catalog, pending.loading, pending.error]);
  const devicesLoaded = !!input.controlledDeviceId
    && devicesLoadedFor?.accountGeneration === accountGeneration
    && devicesLoadedFor.controlledDeviceId === input.controlledDeviceId;
  const settled = input.enabled && devicesLoaded
    && (!readShares || (
      shareState.accountGeneration === accountGeneration
      && shareState.controlledDeviceId === input.controlledDeviceId
      && shareState.loaded
    ));
  return { catalogs: result, settled, retainedCatalog: retained.catalog, pendingCatalog: pending.catalog };
}

function useRemoteRetainedModel(
  target: DeviceModelRoute | undefined,
  catalogs: ReadonlyMap<string, CatalogState>,
  enabled: boolean,
  pickerOpen: boolean,
) {
  const device = target?.deviceId;
  const base = device && enabled ? catalogs.get(device) : undefined;
  const maker = useMobileMakerTransport(device ?? '');
  return useRetainedProviderModel(device, maker, base?.status === 'ready' ? base.payload : undefined, target?.route, pickerOpen, remoteAgentProviders);
}
