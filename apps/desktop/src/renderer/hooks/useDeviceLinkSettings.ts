/**
 * useDeviceLinkSettings —— device-link「远程控制」设置页的共享数据层。
 * ---------------------------------------------------------------------------
 * 从原 DevicesSection 抽出的数据逻辑,供合并后的「远程控制」页两个子面板共享一份
 * 状态(被控开关 + relay 状态 + 同账号设备列表 + 当前控制本机的设备),避免两个面板
 * 各自重复订阅 presence。
 *
 * - 列表来自 main 转发的 REST(device-link:list-devices)
 * - presence push(device-link:presence-changed)触发即时刷新;30s 轮询兜底
 * - controlledBy 来自 getState() 初值 + onControlledState push(谁在控制本机)
 * - 开关 / 重命名 / 删除 写 main,失败 toast,成功后 refresh
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getCachedDeviceLinkDeviceList,
  renameDeviceLinkDevice,
  removeDeviceLinkDevice,
} from '@/features/device-link/useDeviceLinkDeviceList';

const log = createLogger('useDeviceLinkSettings');

export type DeviceLinkLinkStatus = 'stopped' | 'connecting' | 'online';

export interface ActiveController {
  deviceId: string;
  name: string;
  activity?: 'viewing' | 'executing';
}

export interface DeviceLinkSettings {
  /** 「允许同账号设备控制本机」开关。 */
  enabled: boolean;
  /** 本机 relay 连接状态。 */
  linkStatus: DeviceLinkLinkStatus;
  /** 本机 relay 连接问题(鉴权失效/被顶号/超限/版本不符/反复掉线;null = 无异常)。 */
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
  /** 本机另一个 Cindy 实例正持有 device-link 连接,本实例处于待命。 */
  standby: boolean;
  /** 同账号设备列表(含本机 isSelf);null = 尚未加载。 */
  devices: DeviceLinkDeviceView[] | null;
  /** 当前正在控制本机的控制端。 */
  controlledBy: ActiveController[];
  /** 被撤销访问权限的控制端 deviceId 列表(逐设备黑名单)。 */
  revokedControllers: string[];
  /** 本机主动关闭控制的目标设备 deviceId 列表(控制端本地偏好)。 */
  disabledControlDeviceIds: string[];
  listError: string | null;
  refreshing: boolean;
  refresh: (showSpinner?: boolean) => Promise<void>;
  setEnabled: (next: boolean) => Promise<void>;
  rename: (deviceId: string, name: string | null) => Promise<void>;
  /** 删除设备;返回是否真正删除成功(失败已内部 toast,调用方据此决定后续清理)。 */
  remove: (deviceId: string) => Promise<boolean>;
  /** 一键断开当前所有正在控制本机的链路(被控开关 / WS 保持)。 */
  disconnectAll: () => Promise<void>;
  /** 撤销某设备的访问权限(逐设备黑名单,持久化;立即踢断 + 后续连接被拒)。 */
  revoke: (deviceId: string) => Promise<void>;
  /** 恢复某设备的访问权限(对方控制端随后自动重连)。 */
  restore: (deviceId: string) => Promise<void>;
  /** 控制端本地偏好:是否允许本机主动控制某个目标设备。 */
  setDeviceControlEnabled: (deviceId: string, enabled: boolean) => Promise<void>;
  /** 本机被移除后「重新加入」进行中。 */
  rejoining: boolean;
  /** 本机被移除后「重新加入」(官方网络;结果与失败原因已内部 toast)。 */
  rejoin: () => Promise<void>;
}

const POLL_INTERVAL_MS = 30_000;
/** 删除被拒后补拉列表的最长等待:列表请求没有截止时间,不能让删除弹窗一直停在「删除中」。 */
const REJECTED_DELETE_REFRESH_TIMEOUT_MS = 5_000;

interface CachedDeviceLinkStateFields {
  enabled: boolean;
  linkStatus: DeviceLinkLinkStatus;
  connectionIssue: DeviceLinkConnectionIssuePayload | null;
  standby: boolean;
  controlledBy: ActiveController[];
  revokedControllers: string[];
  disabledControlDeviceIds: string[];
}

interface CachedDeviceLinkSettings {
  owner: DataOwnerGeneration;
  /** 仅在 getState() 返回后才存在，避免 listDevices() 先到达或 stopped→online 重连时用假默认值覆盖真实开关/撤销状态。 */
  state?: CachedDeviceLinkStateFields;
  devices: DeviceLinkDeviceView[] | null;
  devicesUpdatedAt: number;
  devicesAuthoritative: boolean;
}

interface HydratedDeviceLinkSettings {
  state?: CachedDeviceLinkStateFields;
  seedEnabled?: boolean;
  seedLinkStatus?: DeviceLinkLinkStatus;
  seedDisabledControlDeviceIds?: string[];
  devices: DeviceLinkDeviceView[] | null;
}

// 按 window.electronAPI.deviceLink 引用与账号代次隔离的内存缓存（stale-while-revalidate）：
//  - 生产态：关闭/重开设备弹窗或在弹窗与设置页间切换时，首帧直接回填上次快照并静默后台刷新，
//    不再先闪空态再 Loading；
//  - 切账号 / 登出：subscribeDataOwnerGeneration 立刻清仓，绝不残留上一账号设备；
//  - 单测：每次用例替换 window.electronAPI.deviceLink 引用自动隔离，无需手动 reset。
let settingsCacheByApi = new WeakMap<object, CachedDeviceLinkSettings>();
subscribeDataOwnerGeneration(() => {
  settingsCacheByApi = new WeakMap<object, CachedDeviceLinkSettings>();
});

function currentDeviceLinkApi(): object | null {
  return typeof window !== 'undefined' ? (window.electronAPI?.deviceLink ?? null) : null;
}

function readCachedSettings(api: object | null): HydratedDeviceLinkSettings | null {
  if (!api) return null;
  const cached = settingsCacheByApi.get(api);
  const liveList = getCachedDeviceLinkDeviceList(api);
  if (cached && isDataOwnerGenerationCurrent(cached.owner)) {
    const canAdoptLiveList =
      liveList !== null
      && liveList.updatedAt > cached.devicesUpdatedAt
      && (liveList.authoritative || !cached.devicesAuthoritative);
    const devices = canAdoptLiveList ? liveList.devices : cached.devices;
    if (cached.state) {
      return { state: cached.state, devices };
    }
    if (devices) {
      const self = devices.find((d) => d.isSelf);
      return {
        devices,
        seedEnabled: self?.remoteControlEnabled,
        seedLinkStatus: self ? (self.online ? 'online' : 'connecting') : undefined,
        seedDisabledControlDeviceIds: devices
          .filter((d) => !d.isSelf && !d.controlEnabled)
          .map((d) => d.deviceId),
      };
    }
    return null;
  }
  if (!liveList) return null;
  const self = liveList.devices.find((d) => d.isSelf);
  return {
    devices: liveList.devices,
    seedEnabled: self?.remoteControlEnabled,
    seedLinkStatus: self ? (self.online ? 'online' : 'connecting') : undefined,
    seedDisabledControlDeviceIds: liveList.devices
      .filter((d) => !d.isSelf && !d.controlEnabled)
      .map((d) => d.deviceId),
  };
}

function writeCachedStateFull(
  api: object | null,
  owner: DataOwnerGeneration,
  nextState: CachedDeviceLinkStateFields,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  const base = existing && isDataOwnerGenerationCurrent(existing.owner) ? existing : null;
  settingsCacheByApi.set(api, {
    owner,
    state: nextState,
    devices: base?.devices ?? null,
    devicesUpdatedAt: base?.devicesUpdatedAt ?? 0,
    devicesAuthoritative: base?.devicesAuthoritative ?? false,
  });
}

function writeCachedStatePatch(
  api: object | null,
  owner: DataOwnerGeneration,
  patch: Partial<CachedDeviceLinkStateFields>,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  if (!existing || !isDataOwnerGenerationCurrent(existing.owner) || !existing.state) return;
  settingsCacheByApi.set(api, {
    ...existing,
    owner,
    state: { ...existing.state, ...patch },
  });
}

function writeCachedDevices(
  api: object | null,
  owner: DataOwnerGeneration,
  devices: DeviceLinkDeviceView[] | null,
  authoritative = true,
): void {
  if (!api || !isDataOwnerGenerationCurrent(owner)) return;
  const existing = settingsCacheByApi.get(api);
  const base = existing && isDataOwnerGenerationCurrent(existing.owner) ? existing : null;
  settingsCacheByApi.set(api, {
    owner,
    ...(base?.state ? { state: base.state } : {}),
    devices,
    devicesUpdatedAt: devices !== null ? Date.now() : 0,
    devicesAuthoritative: devices !== null && authoritative,
  });
}

export function useDeviceLinkSettings(active = true): DeviceLinkSettings {
  const { t } = useTranslation();
  const ownerGeneration = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const initialCache = readCachedSettings(currentDeviceLinkApi());
  const [enabled, setEnabledState] = useState(
    initialCache?.state?.enabled ?? initialCache?.seedEnabled ?? false,
  );
  const [linkStatus, setLinkStatus] = useState<DeviceLinkLinkStatus>(
    initialCache?.state?.linkStatus ?? initialCache?.seedLinkStatus ?? 'stopped',
  );
  const [connectionIssue, setConnectionIssue] = useState<DeviceLinkConnectionIssuePayload | null>(
    initialCache?.state?.connectionIssue ?? null,
  );
  const [standby, setStandby] = useState(initialCache?.state?.standby ?? false);
  const [devices, setDevices] = useState<DeviceLinkDeviceView[] | null>(initialCache?.devices ?? null);
  const [controlledBy, setControlledBy] = useState<ActiveController[]>(
    initialCache?.state?.controlledBy ?? [],
  );
  const [revokedControllers, setRevokedControllers] = useState<string[]>(
    initialCache?.state?.revokedControllers ?? [],
  );
  const initialDisabledIds =
    initialCache?.state?.disabledControlDeviceIds ?? initialCache?.seedDisabledControlDeviceIds ?? [];
  const [disabledControlDeviceIds, setDisabledControlDeviceIds] = useState<string[]>(initialDisabledIds);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [rejoining, setRejoining] = useState(false);
  const mounted = useRef(true);
  const refreshGeneration = useRef(0);
  // 最近一次已返回（成功或失败）的刷新代次；与 refreshGeneration 不同说明还有刷新在途。
  const settledRefreshGeneration = useRef(0);
  const disabledControlDeviceIdsRef = useRef<string[]>(initialDisabledIds);
  // getState() 与 ownership push 可能乱序返回;事件版本推进后,旧快照不得覆盖新事实。
  const ownershipEventVersion = useRef(0);
  const enabledEventVersion = useRef(0);
  // 界面此刻展示的列表。删除被拒时要按它选提示:异步调用里读闭包的 devices 会拿到发起删除
  // 那一刻的旧列表;ok 记录最近一次拉取是否成功(失败时界面显示错误块,不再显示设备行)。
  const latestList = useRef<{ devices: DeviceLinkDeviceView[] | null; ok: boolean }>({
    devices: initialCache?.devices ?? null,
    ok: initialCache?.devices !== null && initialCache?.devices !== undefined,
  });

  // 账号切换 / 同账号代次推进时同步重置本地视图态；随后主 effect 会以新 ownerGeneration 重新建连并拉取。
  const seenOwnerRef = useRef<DataOwnerGeneration>(ownerGeneration);
  useEffect(() => {
    if (seenOwnerRef.current === ownerGeneration) return;
    seenOwnerRef.current = ownerGeneration;
    refreshGeneration.current += 1;
    latestList.current = { devices: null, ok: false };
    disabledControlDeviceIdsRef.current = [];
    setEnabledState(false);
    setLinkStatus('stopped');
    setConnectionIssue(null);
    setStandby(false);
    setDevices(null);
    setControlledBy([]);
    setRevokedControllers([]);
    setDisabledControlDeviceIds([]);
    setListError(null);
  }, [ownerGeneration]);

  const applyDisabledControlDeviceIds = useCallback((ids: string[]) => {
    disabledControlDeviceIdsRef.current = ids;
    setDisabledControlDeviceIds(ids);
    const disabled = new Set(ids);
    const owner = getDataOwnerGeneration();
    const api = currentDeviceLinkApi();
    writeCachedStatePatch(api, owner, { disabledControlDeviceIds: ids });
    setDevices(
      (current) => {
        const next = current?.map((device) => ({
          ...device,
          controlEnabled: !disabled.has(device.deviceId),
        })) ?? current;
        if (next !== null) writeCachedDevices(api, owner, next, true);
        return next;
      },
    );
  }, []);

  const refresh = useCallback(
    async (showSpinner = false) => {
      if (!active) return;
      const generation = ++refreshGeneration.current;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      if (showSpinner) setRefreshing(true);
      try {
        const { devices: list } = await window.electronAPI.deviceLink.listDevices();
        if (!mounted.current || generation !== refreshGeneration.current || !isDataOwnerGenerationCurrent(owner)) return;
        settledRefreshGeneration.current = generation;
        latestList.current = { devices: list, ok: true };
        writeCachedDevices(api, owner, list, true);
        setDevices(list);
        setListError(null);
      } catch (err) {
        log.warn('listDevices failed', err);
        if (!mounted.current || generation !== refreshGeneration.current || !isDataOwnerGenerationCurrent(owner)) return;
        settledRefreshGeneration.current = generation;
        latestList.current = { ...latestList.current, ok: false };
        const ipcErr = extractIpcError(err);
        setListError(
          ipcErr?.code === 'DEVICE_LINK_UNAVAILABLE'
            ? t('settings.devices.error.unavailable')
            : t('settings.devices.error.listFailed'),
        );
      } finally {
        if (mounted.current && showSpinner) setRefreshing(false);
      }
    },
    [active, t],
  );

  useEffect(() => {
    mounted.current = true;
    if (!active) {
      // 关闭弹窗时仅停止后台订阅与轮询，保留同账号内存缓存，下次打开首帧即可秒开。
      return () => {
        mounted.current = false;
      };
    }
    const api = currentDeviceLinkApi();
    const owner = ownerGeneration;
    // 弹窗从关闭切到打开时（首次打开或重开），先同步从缓存/常驻设备列表预热首帧，再后台静默拉取最新态。
    const warm = readCachedSettings(api);
    if (warm) {
      if (warm.state) {
        setEnabledState(warm.state.enabled);
        setLinkStatus(warm.state.linkStatus);
        setConnectionIssue(warm.state.connectionIssue);
        setStandby(warm.state.standby);
        setControlledBy(warm.state.controlledBy);
        setRevokedControllers(warm.state.revokedControllers);
        disabledControlDeviceIdsRef.current = warm.state.disabledControlDeviceIds;
        setDisabledControlDeviceIds(warm.state.disabledControlDeviceIds);
      } else {
        if (warm.seedEnabled !== undefined) setEnabledState(warm.seedEnabled);
        if (warm.seedLinkStatus !== undefined) setLinkStatus(warm.seedLinkStatus);
        if (warm.seedDisabledControlDeviceIds !== undefined) {
          disabledControlDeviceIdsRef.current = warm.seedDisabledControlDeviceIds;
          setDisabledControlDeviceIds(warm.seedDisabledControlDeviceIds);
        }
      }
      if (warm.devices !== null) {
        latestList.current = { devices: warm.devices, ok: true };
        setDevices(warm.devices);
        setListError(null);
      }
    }

    let controllerRevision = 0;
    let disposed = false;
    let latestEnabled = warm?.state?.enabled ?? warm?.seedEnabled ?? false;
    let latestStandby = warm?.state?.standby ?? false;
    let latestControlledBy = warm?.state?.controlledBy ?? [];

    const offOwnership = window.electronAPI.deviceLink.onOwnershipChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      ownershipEventVersion.current += 1;
      const nextStandby = p.standby === true;
      latestStandby = nextStandby;
      writeCachedStatePatch(api, owner, { standby: nextStandby });
      setStandby(nextStandby);
    });
    const offEnabled = window.electronAPI.deviceLink.onControlEnabledChanged?.((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      enabledEventVersion.current++;
      latestEnabled = p.remoteControlEnabled;
      writeCachedStatePatch(api, owner, { enabled: p.remoteControlEnabled });
      setEnabledState(p.remoteControlEnabled);
    });
    const offControlled = window.electronAPI.deviceLink.onControlledState((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      controllerRevision++;
      const nextControllers = p.controllers ?? [];
      latestControlledBy = nextControllers;
      writeCachedStatePatch(api, owner, { controlledBy: nextControllers });
      setControlledBy(nextControllers);
    });
    const loadState = () => {
      const ownershipVersionAtGetState = ownershipEventVersion.current;
      const enabledVersionAtGetState = enabledEventVersion.current;
      const controllerRevisionAtGetState = controllerRevision;
      void window.electronAPI.deviceLink
        .getState()
        .then((s) => {
          if (disposed || !mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
          const nextEnabled =
            enabledEventVersion.current === enabledVersionAtGetState ? s.remoteControlEnabled : latestEnabled;
          const nextStandby =
            ownershipEventVersion.current === ownershipVersionAtGetState ? s.standby === true : latestStandby;
          const nextControllers =
            controllerRevision === controllerRevisionAtGetState ? (s.controlledBy ?? []) : latestControlledBy;
          latestEnabled = nextEnabled;
          latestStandby = nextStandby;
          latestControlledBy = nextControllers;
          if (enabledEventVersion.current === enabledVersionAtGetState) setEnabledState(nextEnabled);
          setLinkStatus(s.linkStatus);
          setConnectionIssue(s.connectionIssue ?? null);
          if (ownershipEventVersion.current === ownershipVersionAtGetState) setStandby(nextStandby);
          if (controllerRevision === controllerRevisionAtGetState) setControlledBy(nextControllers);
          const nextRevoked = s.revokedControllers ?? [];
          const nextDisabled = s.disabledControlDeviceIds ?? [];
          setRevokedControllers(nextRevoked);
          writeCachedStateFull(api, owner, {
            enabled: nextEnabled,
            linkStatus: s.linkStatus,
            connectionIssue: s.connectionIssue ?? null,
            standby: nextStandby,
            controlledBy: nextControllers,
            revokedControllers: nextRevoked,
            disabledControlDeviceIds: nextDisabled,
          });
          applyDisabledControlDeviceIds(nextDisabled);
        })
        .catch((err) => log.warn('getState failed', err));
    };
    loadState();
    void refresh();

    const offPresence = window.electronAPI.deviceLink.onPresenceChanged(() => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      void refresh();
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      setLinkStatus(p.status);
      if (p.status === 'stopped') {
        writeCachedStatePatch(api, owner, { linkStatus: 'stopped', controlledBy: [] });
        writeCachedDevices(api, owner, null, false);
      } else {
        writeCachedStatePatch(api, owner, { linkStatus: p.status });
      }
      if (p.status === 'online') {
        loadState();
        void refresh();
      }
    });
    const offIssue = window.electronAPI.deviceLink.onConnectionIssue((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      writeCachedStatePatch(api, owner, { connectionIssue: p.issue });
      setConnectionIssue(p.issue);
    });
    const offControlTarget = window.electronAPI.deviceLink.onControlTargetChanged((p) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      applyDisabledControlDeviceIds(p.disabledControlDeviceIds ?? []);
    });
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      mounted.current = false;
      offPresence();
      offStatus();
      offIssue();
      offOwnership();
      offEnabled?.();
      offControlled();
      offControlTarget();
      clearInterval(timer);
    };
  }, [active, applyDisabledControlDeviceIds, ownerGeneration, refresh]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      const prev = enabled;
      const version = ++enabledEventVersion.current;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      setEnabledState(next);
      writeCachedStatePatch(api, owner, { enabled: next });
      try {
        await window.electronAPI.deviceLink.setEnabled(next);
        toast.success(
          t(next ? 'settings.devices.toast.enabled' : 'settings.devices.toast.disabled'),
        );
      } catch (err) {
        log.warn('setEnabled failed', err);
        if (version === enabledEventVersion.current) {
          setEnabledState(prev);
          writeCachedStatePatch(api, owner, { enabled: prev });
        }
        toast.error(t('settings.devices.toast.toggleFailed'));
      }
    },
    [enabled, t],
  );

  const rename = useCallback(
    async (deviceId: string, name: string | null) => {
      const nextName = typeof name === 'string' ? name.trim() : null;
      if (typeof name === 'string' && !nextName) return;
      try {
        const result = await window.electronAPI.deviceLink.renameDevice(deviceId, nextName);
        // 服务端会广播在线设备 presence,但发起改名的窗口先乐观推进两份渲染层缓存,
        // 使离线设备 / 被拒设备 / 已同步分片也能立刻显示新名:
        //  - remoteProjectsStore:已同步设备的会话分片名(tooltip 用的 deviceLinkDeviceName)+ 接入器缓存名;
        //  - useDeviceLinkDeviceList:切换栏「全量设备」单例,覆盖连接中 / 被拒(无同步分片)设备的 chip 名。
        remoteProjectsStore.renameDevice(deviceId, result.name);
        renameDeviceLinkDevice(deviceId, result.name);
        void refresh();
      } catch (err) {
        log.warn('renameDevice failed', err);
        toast.error(t('settings.devices.toast.renameFailed'));
        if (mounted.current) void refresh();
      }
    },
    [refresh, t],
  );

  const remove = useCallback(
    async (deviceId: string): Promise<boolean> => {
      try {
        const result = await window.electronAPI.deviceLink.deleteDevice(deviceId);
        if (!result.deleted || result.deviceId !== deviceId) {
          toast.error(t('settings.devices.toast.deleteFailed'));
          return false;
        }
        refreshGeneration.current += 1;
        const owner = getDataOwnerGeneration();
        const api = currentDeviceLinkApi();
        setDevices((current) => {
          const next = current?.filter((device) => device.deviceId !== deviceId) ?? current;
          if (next !== null) {
            latestList.current = { devices: next, ok: true };
            writeCachedDevices(api, owner, next, true);
          }
          return next;
        });
        remoteProjectsStore.removeDevice(deviceId);
        removeDeviceLinkDevice(deviceId);
        void refresh();
        toast.success(t('settings.devices.toast.deleted'));
        return true;
      } catch (err) {
        log.warn('deleteDevice failed', err);
        const ipcErr = extractIpcError(err);
        if (ipcErr?.code !== 'ALREADY_EXISTS') {
          toast.error(t('settings.devices.toast.deleteFailed'));
          // Either directory may have committed before the other failed. Keep
          // the failed result and local sessions, but reconcile the visible list.
          if (mounted.current) void refresh();
          return false;
        }
        // 服务端以「设备在线」拒绝删除，删除没有发生。先刷新一次列表与服务端对齐(最多等一会儿)，
        // 再按此刻界面上的列表选提示：仍显示离线(含刷新超时、界面仍是原列表)说明两边的在线判断
        // 不一致，不能再提示「尚不支持移除在线设备」让用户误以为设备真在线；显示在线或刷新失败
        // (界面换成错误块、看不到设备行)时沿用原提示；列表里暂时没有这台设备时只报删除失败——
        // 在线设备可能被单次列表偶发漏掉，没有服务端的删除确认就不能推断已删除。
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const refreshing = refresh();
        const rejectedRefreshGeneration = refreshGeneration.current;
        await Promise.race([
          refreshing,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, REJECTED_DELETE_REFRESH_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
        // 超时后才返回的这次补拉作废：提示与返回值按此刻的列表给出，迟到结果不能再改动设备行，
        // 否则保持打开的确认框会指向一个已经消失的设备。期间若已有更新的刷新发起，它不受影响；
        // 它还没返回时列表的在线状态未定，提示不引用在线状态。
        const newerPending =
          timedOut &&
          refreshGeneration.current !== rejectedRefreshGeneration &&
          refreshGeneration.current !== settledRefreshGeneration.current;
        if (timedOut && refreshGeneration.current === rejectedRefreshGeneration) {
          refreshGeneration.current += 1;
        }
        const { devices: listed, ok } = latestList.current;
        const target = ok ? listed?.find((device) => device.deviceId === deviceId) : undefined;
        toast.error(
          t(
            newerPending || (ok && listed && !target)
              ? 'settings.devices.toast.deleteFailed'
              : target && !target.online
                ? 'settings.devices.toast.deleteRejectedWhileOffline'
                : 'settings.devices.toast.deleteOnline',
          ),
        );
        return false;
      }
    },
    [refresh, t],
  );

  const disconnectAll = useCallback(async () => {
    try {
      await window.electronAPI.deviceLink.disconnectAll();
      toast.success(t('settings.devices.toast.disconnected'));
    } catch (err) {
      log.warn('disconnectAll failed', err);
      toast.error(t('settings.devices.toast.disconnectFailed'));
    }
  }, [t]);

  const revoke = useCallback(
    async (deviceId: string) => {
      const prev = revokedControllers;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const optimistic = prev.includes(deviceId) ? prev : [...prev, deviceId];
      setRevokedControllers(optimistic); // 乐观
      writeCachedStatePatch(api, owner, { revokedControllers: optimistic });
      try {
        await window.electronAPI.deviceLink.revoke(deviceId);
        toast.success(t('settings.remoteControl.toast.revoked'));
      } catch (err) {
        log.warn('revoke failed', err);
        setRevokedControllers(prev);
        writeCachedStatePatch(api, owner, { revokedControllers: prev });
        toast.error(t('settings.remoteControl.toast.revokeFailed'));
      }
    },
    [revokedControllers, t],
  );

  const restore = useCallback(
    async (deviceId: string) => {
      const prev = revokedControllers;
      const owner = getDataOwnerGeneration();
      const api = currentDeviceLinkApi();
      const optimistic = prev.filter((id) => id !== deviceId);
      setRevokedControllers(optimistic); // 乐观
      writeCachedStatePatch(api, owner, { revokedControllers: optimistic });
      try {
        await window.electronAPI.deviceLink.restore(deviceId);
        toast.success(t('settings.remoteControl.toast.restored'));
      } catch (err) {
        log.warn('restore failed', err);
        setRevokedControllers(prev);
        writeCachedStatePatch(api, owner, { revokedControllers: prev });
        toast.error(t('settings.remoteControl.toast.restoreFailed'));
      }
    },
    [revokedControllers, t],
  );

  const setDeviceControlEnabled = useCallback(
    async (deviceId: string, next: boolean) => {
      const prev = disabledControlDeviceIdsRef.current;
      applyDisabledControlDeviceIds(
        next
          ? prev.filter((id) => id !== deviceId)
          : prev.includes(deviceId)
            ? prev
            : [...prev, deviceId],
      );
      try {
        const result = await window.electronAPI.deviceLink.setDeviceControlEnabled(deviceId, next);
        applyDisabledControlDeviceIds(result.disabledControlDeviceIds);
        toast.success(
          t(
            next
              ? 'settings.devices.toast.controlEnabled'
              : 'settings.devices.toast.controlDisabled',
          ),
        );
      } catch (err) {
        log.warn('setDeviceControlEnabled failed', err);
        const current = disabledControlDeviceIdsRef.current;
        applyDisabledControlDeviceIds(
          next
            ? current.includes(deviceId)
              ? current
              : [...current, deviceId]
            : current.filter((id) => id !== deviceId),
        );
        toast.error(t('settings.devices.toast.controlToggleFailed'));
      }
    },
    [applyDisabledControlDeviceIds, t],
  );

  const rejoinInFlight = useRef(false);
  const rejoin = useCallback(async () => {
    if (rejoinInFlight.current) return;
    rejoinInFlight.current = true;
    setRejoining(true);
    try {
      const result = await window.electronAPI.deviceLink.rejoin();
      if (result.agentNet === 'requires-approval') {
        toast.error(t('settings.remoteControl.v2.refusedRejoinRequiresRemoval'));
      } else {
        toast.success(
          t(result.agentNet === 'failed' ? 'settings.devices.rejoin.doneWithoutAgentNet' : 'settings.devices.rejoin.done'),
        );
      }
      if (mounted.current) void refresh();
    } catch (err) {
      log.warn('rejoin failed', err);
      const code = extractIpcError(err)?.code;
      toast.error(
        t(
          code === 'NOT_FOUND'
            ? 'settings.devices.rejoin.unsupported'
            : code === 'PRECONDITION_FAILED'
              ? 'settings.devices.rejoin.agentNetFailed'
              : 'settings.devices.rejoin.failed',
        ),
      );
    } finally {
      rejoinInFlight.current = false;
      if (mounted.current) setRejoining(false);
    }
  }, [refresh, t]);

  return {
    enabled,
    linkStatus,
    connectionIssue,
    standby,
    devices,
    controlledBy,
    revokedControllers,
    disabledControlDeviceIds,
    listError,
    refreshing,
    refresh,
    setEnabled,
    rename,
    remove,
    disconnectAll,
    revoke,
    restore,
    setDeviceControlEnabled,
    rejoining,
    rejoin,
  };
}
