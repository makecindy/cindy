/**
 * useMultiDeviceSchedules — 自动化页多设备调度聚合与实时同步 hook。
 * ---------------------------------------------------------------------------
 * - 本机数据完全复用既有 useSchedules()（零回归、共享 schedulesStore）。
 * - 远程数据按需拉取：
 *   - scope === 'local'：不向任何远程设备发请求。
 *   - scope === 'all'：并行向所有在线可控设备发 { summaryOnly: true } 列表请求 + runtime-state，
 *     快设备先渲染，慢/失败设备独立呈态，不阻塞本机或其它在线设备。
 *   - scope === <deviceId>：只拉取该目标设备；若目标离线则保留会话内已缓存的只读快照。
 * - 监听 deviceLink.onRemotePush 的 'maker:schedule:event'，按设备防抖静默刷新，不暴露手动刷新按钮。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Schedule, SchedulerEvent, SchedulerRuntimeSnapshot } from '@cindy/maker-scheduler';
import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListRequestState,
} from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { DeviceLinkDeviceView } from '../../../../shared/deviceLinkIpc';
import { useSchedules } from './useSchedules';
import {
  ALL_SCHEDULE_DEVICES,
  LOCAL_SCHEDULE_DEVICE,
  getScheduleOnDevice,
  getScheduleRuntimeStateOnDevice,
  listSchedulesOnDevice,
  scheduleItemKey,
  type ScopedSchedule,
  type SchedulerDeviceScope,
} from '../lib/schedulerTransport';
import { resolveEffectiveDeviceScope } from '../lib/deviceScopeStorage';

const REMOTE_EVENT_REFRESH_DEBOUNCE_MS = 800;

export interface SchedulerRemoteDeviceInfo {
  deviceId: string;
  name: string;
  platform: string | null;
  online: boolean;
  revoked: boolean;
  schedules: Schedule[];
  runtimeSnapshot: SchedulerRuntimeSnapshot | null;
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
}

interface RemoteDeviceBucket {
  schedules: Schedule[];
  summaryOnly: boolean;
  runtimeSnapshot: SchedulerRuntimeSnapshot | null;
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
}

const EMPTY_BUCKET: RemoteDeviceBucket = {
  schedules: [],
  summaryOnly: false,
  runtimeSnapshot: null,
  loading: false,
  loadedOnce: false,
  error: null,
};

function isEligibleSchedulerPeer(d: DeviceLinkDeviceView): boolean {
  if (d.isSelf || !d.controlEnabled || !isCindyApp(d.app) || isMobilePlatform(d.platform)) {
    return false;
  }
  return d.online ? d.remoteControlEnabled : true;
}

function isSummarySchedule(schedule: Schedule): boolean {
  return (schedule as Schedule & { summaryOnly?: boolean }).summaryOnly === true;
}

/**
 * 与某台远程设备的最新列表对齐完整定义缓存：
 * - 非摘要条目直接写入完整缓存，避免编辑时多打一次 get；
 * - 摘要条目若 updatedAt 变化则失效旧缓存；
 * - 从列表消失（已删除/不可见）的条目立即淘汰，防止长期会话内存无界增长。
 */
export function reconcileRemoteFullScheduleCache(
  cache: Map<string, Map<string, Schedule>>,
  deviceId: string,
  schedules: readonly Schedule[],
): void {
  let deviceCache = cache.get(deviceId);
  const liveIds = new Set<string>();
  for (const item of schedules) {
    liveIds.add(item.id);
    if (!isSummarySchedule(item)) {
      if (!deviceCache) {
        deviceCache = new Map<string, Schedule>();
        cache.set(deviceId, deviceCache);
      }
      deviceCache.set(item.id, item);
    } else if (deviceCache) {
      const cached = deviceCache.get(item.id);
      if (cached && cached.updatedAt !== item.updatedAt) {
        deviceCache.delete(item.id);
      }
    }
  }
  if (deviceCache) {
    for (const cachedId of [...deviceCache.keys()]) {
      if (!liveIds.has(cachedId)) {
        deviceCache.delete(cachedId);
      }
    }
    if (deviceCache.size === 0) {
      cache.delete(deviceId);
    }
  }
}

/**
 * 同步解析远程任务的完整定义缓存：
 * - 本机任务或已含完整字段的非摘要任务直接返回；
 * - 摘要任务命中同 updatedAt 的完整缓存时直接返回，无需发起远程 RPC（支持离线复制与详情预览）；
 * - 未命中或版本已过期时返回 null，交由调用方决定走在线水合或离线提示。
 */
export function resolveCachedRemoteFullSchedule(
  cache: ReadonlyMap<string, ReadonlyMap<string, Schedule>>,
  deviceId: string | null,
  schedule: Schedule,
): Schedule | null {
  if (!deviceId || !isSummarySchedule(schedule)) return schedule;
  const cached = cache.get(deviceId)?.get(schedule.id);
  if (cached && cached.updatedAt === schedule.updatedAt) {
    return cached;
  }
  return null;
}

/**
 * 筛选当前范围允许汇聚到任务列表中的远程设备：
 * 无论单机还是「全部设备」视图，都必须排除已被撤销控制权限的设备。
 */
export function selectAggregatedRemoteDevices<
  T extends Pick<SchedulerRemoteDeviceInfo, 'deviceId' | 'revoked'>,
>(remoteDevices: readonly T[], effectiveScope: SchedulerDeviceScope): T[] {
  if (effectiveScope === LOCAL_SCHEDULE_DEVICE) return [];
  return remoteDevices.filter(
    (d) =>
      !d.revoked && (effectiveScope === ALL_SCHEDULE_DEVICES || d.deviceId === effectiveScope),
  );
}

/**
 * 剔除已解绑或被撤销控制权限的远程设备桶（纯函数，无变化时原样返回以跳过重渲染）。
 */
export function pruneDisallowedRemoteBuckets<TBucket>(
  buckets: Record<string, TBucket>,
  isAllowed: (deviceId: string) => boolean,
): Record<string, TBucket> {
  let next: Record<string, TBucket> | null = null;
  for (const deviceId of Object.keys(buckets)) {
    if (!isAllowed(deviceId)) {
      if (!next) next = { ...buckets };
      delete next[deviceId];
    }
  }
  return next ?? buckets;
}

/**
 * 清理已解绑或被撤销控制权限的远程设备完整定义缓存，并递增序号令在途请求失效。
 */
export function pruneDisallowedRemoteRefs(
  fullCache: Map<string, Map<string, Schedule>>,
  seqByDevice: Map<string, number>,
  isAllowed: (deviceId: string) => boolean,
): void {
  for (const deviceId of [...fullCache.keys()]) {
    if (!isAllowed(deviceId)) {
      fullCache.delete(deviceId);
    }
  }
  for (const [deviceId, seq] of [...seqByDevice.entries()]) {
    if (!isAllowed(deviceId)) {
      seqByDevice.set(deviceId, seq + 1);
    }
  }
}

export interface UseMultiDeviceSchedulesResult {
  /** 归一化后的实际生效设备范围（已移除/被拒设备在加载完成后自动回落到 'local'）。 */
  effectiveScope: SchedulerDeviceScope;
  /** 当前展示范围内合并后的任务列表（已过滤 bot 专属调度）。 */
  items: ScopedSchedule[];
  /** 本机任务快照（用于空态、计数、菜单展示）。 */
  localSchedules: Schedule[];
  localLoading: boolean;
  localError: string | null;
  localRuntimeSnapshot: SchedulerRuntimeSnapshot | null;
  localDevice: { deviceId: string | null; name: string | null; platform: string | null };
  /** 全部可展示远程设备（在线优先，其次离线，末尾被拒）。 */
  remoteDevices: SchedulerRemoteDeviceInfo[];
  /** 远程设备列表是否已完成首次加载（用于安全归一化持久化 scope）。 */
  devicesLoaded: boolean;
  /** 设备 ID → 运行时快照（key 为 deviceId 或 'local'）。 */
  runtimeSnapshotsByDevice: ReadonlyMap<string, SchedulerRuntimeSnapshot>;
  /** 刷新指定设备（null = 本机）。 */
  refreshDevice: (deviceId: string | null) => Promise<void>;
  /** 刷新当前范围内所有在线设备。 */
  refreshScope: () => Promise<void>;
  /** 同步读取本机/非摘要/同版本已缓存的完整 Schedule；未命中时返回 null。 */
  getCachedFullSchedule: (deviceId: string | null, schedule: Schedule) => Schedule | null;
  /** 编辑前按需水合完整 Schedule（含 prompt / preRunHook 等字段）。 */
  hydrateSchedule: (deviceId: string | null, schedule: Schedule) => Promise<Schedule>;
}

export function useMultiDeviceSchedules(scope: SchedulerDeviceScope): UseMultiDeviceSchedulesResult {
  const local = useSchedules();
  const deviceList = useDeviceLinkDeviceList();
  const { status: deviceListStatus } = useDeviceLinkDeviceListRequestState();
  const revokedSet = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const [relayOnline, setRelayOnline] = useState(true);

  useEffect(() => {
    const dl = window.electronAPI?.deviceLink;
    if (!dl) {
      setRelayOnline(false);
      return;
    }
    let disposed = false;
    let revision = 0;
    const off = dl.onStatusChanged?.((state) => {
      revision += 1;
      setRelayOnline(state.status === 'online');
    });
    const start = revision;
    void dl
      .getState?.()
      .then((state) => {
        if (!disposed && revision === start) {
          setRelayOnline(state.linkStatus === 'online');
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  const selfDevice = useMemo(() => {
    const self = deviceList?.find((d) => d.isSelf) ?? null;
    return {
      deviceId: self?.deviceId ?? null,
      name: self?.name ?? null,
      platform: self?.platform ?? window.electronAPI?.platform ?? null,
    };
  }, [deviceList]);

  const peerDescriptors = useMemo(() => {
    if (!deviceList) return [];
    return deviceList
      .filter(isEligibleSchedulerPeer)
      .map((d) => {
        const revoked = revokedSet.has(d.deviceId);
        const online = Boolean(d.online) && relayOnline && !revoked;
        return {
          deviceId: d.deviceId,
          name: d.name,
          platform: d.platform,
          online,
          revoked,
        };
      })
      .sort((a, b) => {
        if (a.revoked !== b.revoked) return a.revoked ? 1 : -1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [deviceList, relayOnline, revokedSet]);

  const [buckets, setBuckets] = useState<Record<string, RemoteDeviceBucket>>({});
  const seqByDeviceRef = useRef<Map<string, number>>(new Map());
  const fullCacheRef = useRef<Map<string, Map<string, Schedule>>>(new Map());
  const mountedRef = useRef(true);

  const devicesLoaded =
    deviceListStatus === 'ready' || deviceListStatus === 'error' || deviceList !== null;

  const availableRemoteIds = useMemo(
    () => new Set(peerDescriptors.filter((d) => !d.revoked).map((d) => d.deviceId)),
    [peerDescriptors],
  );

  // 对端设备解绑、移除或被撤销控制权限时，立即清理该设备的桶缓存与完整定义缓存，并令在途拉取失效。
  useEffect(() => {
    const isAllowed = (id: string) =>
      !revokedSet.has(id) && (deviceList === null || availableRemoteIds.has(id));
    pruneDisallowedRemoteRefs(fullCacheRef.current, seqByDeviceRef.current, isAllowed);
    setBuckets((prev) => pruneDisallowedRemoteBuckets(prev, isAllowed));
  }, [availableRemoteIds, deviceList, revokedSet]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchRemoteDevice = useCallback(async (deviceId: string, opts?: { silent?: boolean }) => {
    if (revokedDevicesStore.getSnapshot().has(deviceId)) return;
    const nextSeq = (seqByDeviceRef.current.get(deviceId) ?? 0) + 1;
    seqByDeviceRef.current.set(deviceId, nextSeq);

    if (!opts?.silent) {
      setBuckets((prev) => {
        const current = prev[deviceId] ?? EMPTY_BUCKET;
        return {
          ...prev,
          [deviceId]: {
            ...current,
            loading: true,
            error: current.loadedOnce ? current.error : null,
          },
        };
      });
    }

    try {
      const [rawList, runtimeSnapshot] = await Promise.all([
        listSchedulesOnDevice(deviceId, { summaryOnly: true }),
        getScheduleRuntimeStateOnDevice(deviceId).catch(() => null),
      ]);
      if (
        !mountedRef.current ||
        seqByDeviceRef.current.get(deviceId) !== nextSeq ||
        revokedDevicesStore.getSnapshot().has(deviceId)
      ) {
        return;
      }
      const filtered = rawList.filter((item) => item && item.source !== 'bot');
      const summaryOnly = filtered.some(isSummarySchedule);
      reconcileRemoteFullScheduleCache(fullCacheRef.current, deviceId, filtered);
      setBuckets((prev) => ({
        ...prev,
        [deviceId]: {
          schedules: filtered,
          summaryOnly,
          runtimeSnapshot: runtimeSnapshot ?? prev[deviceId]?.runtimeSnapshot ?? null,
          loading: false,
          loadedOnce: true,
          error: null,
        },
      }));
    } catch (err) {
      if (
        !mountedRef.current ||
        seqByDeviceRef.current.get(deviceId) !== nextSeq ||
        revokedDevicesStore.getSnapshot().has(deviceId)
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setBuckets((prev) => {
        const current = prev[deviceId] ?? EMPTY_BUCKET;
        return {
          ...prev,
          [deviceId]: {
            ...current,
            loading: false,
            error: message,
          },
        };
      });
    }
  }, []);

  // 设备列表就绪后，若当前 scope 指向已解绑或被撤销控制权的设备，立即回落到本机，
  // 保证 items、远程同步和顶部选择器始终使用同一份 effectiveScope。
  const effectiveScope = useMemo(
    () => resolveEffectiveDeviceScope(scope, availableRemoteIds, devicesLoaded),
    [availableRemoteIds, devicesLoaded, scope],
  );

  // 需要活跃同步的在线远程设备 ID 列表
  const activeRemoteDeviceIds = useMemo(() => {
    if (effectiveScope === LOCAL_SCHEDULE_DEVICE) return [];
    if (effectiveScope === ALL_SCHEDULE_DEVICES) {
      return peerDescriptors.filter((d) => d.online).map((d) => d.deviceId);
    }
    const target = peerDescriptors.find((d) => d.deviceId === effectiveScope);
    return target?.online ? [target.deviceId] : [];
  }, [effectiveScope, peerDescriptors]);

  const activeRemoteSignature = activeRemoteDeviceIds.join('|');

  useEffect(() => {
    if (!activeRemoteSignature) return;
    const ids = activeRemoteSignature.split('|').filter(Boolean);
    for (const id of ids) {
      void fetchRemoteDevice(id);
    }
  }, [activeRemoteSignature, fetchRemoteDevice]);

  // 订阅远程 maker:schedule:event，防抖刷新对应设备列表、实时更新 runtimeSnapshot
  useEffect(() => {
    const onRemotePush = window.electronAPI?.deviceLink?.onRemotePush;
    if (!onRemotePush || !activeRemoteSignature) return;
    const activeSet = new Set(activeRemoteSignature.split('|').filter(Boolean));
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    const scheduleSilentRefresh = (deviceId: string) => {
      if (timers.has(deviceId)) return;
      const timer = setTimeout(() => {
        timers.delete(deviceId);
        if (mountedRef.current) {
          void fetchRemoteDevice(deviceId, { silent: true });
        }
      }, REMOTE_EVENT_REFRESH_DEBOUNCE_MS);
      timers.set(deviceId, timer);
    };

    const off = onRemotePush((push, stamp) => {
      if (push.channel !== 'maker:schedule:event') return;
      if (!activeSet.has(push.deviceId)) return;
      if (revokedDevicesStore.getSnapshot().has(push.deviceId)) return;
      if (!isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const ev = push.payload as SchedulerEvent | undefined;
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'runtime-state') {
        setBuckets((prev) => {
          const current = prev[push.deviceId] ?? EMPTY_BUCKET;
          return {
            ...prev,
            [push.deviceId]: { ...current, runtimeSnapshot: ev.snapshot },
          };
        });
        return;
      }
      if (
        ev.type === 'changed' ||
        ev.type === 'ready' ||
        ev.type === 'fired' ||
        ev.type === 'completed' ||
        ev.type === 'failed' ||
        ev.type === 'skipped' ||
        ev.type === 'deferred'
      ) {
        scheduleSilentRefresh(push.deviceId);
      }
    });

    return () => {
      off();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [activeRemoteSignature, fetchRemoteDevice]);

  const remoteDevices = useMemo<SchedulerRemoteDeviceInfo[]>(
    () =>
      peerDescriptors.map((peer) => {
        const bucket = buckets[peer.deviceId] ?? EMPTY_BUCKET;
        return {
          deviceId: peer.deviceId,
          name: peer.name,
          platform: peer.platform,
          online: peer.online,
          revoked: peer.revoked,
          schedules: bucket.schedules,
          runtimeSnapshot: bucket.runtimeSnapshot,
          loading: bucket.loading,
          loadedOnce: bucket.loadedOnce,
          error: bucket.error,
        };
      }),
    [peerDescriptors, buckets],
  );

  const items = useMemo<ScopedSchedule[]>(() => {
    const out: ScopedSchedule[] = [];
    if (effectiveScope === LOCAL_SCHEDULE_DEVICE || effectiveScope === ALL_SCHEDULE_DEVICES) {
      for (const s of local.schedules) {
        if (s.source === 'bot') continue;
        out.push({
          key: scheduleItemKey(null, s.id),
          deviceId: null,
          deviceName: null,
          deviceOnline: true,
          devicePlatform: selfDevice.platform,
          schedule: s,
        });
      }
    }
    if (effectiveScope !== LOCAL_SCHEDULE_DEVICE) {
      const targetDevices = selectAggregatedRemoteDevices(remoteDevices, effectiveScope);
      for (const device of targetDevices) {
        const bucket = buckets[device.deviceId];
        if (!bucket) continue;
        for (const s of bucket.schedules) {
          out.push({
            key: scheduleItemKey(device.deviceId, s.id),
            deviceId: device.deviceId,
            deviceName: device.name,
            deviceOnline: device.online,
            devicePlatform: device.platform,
            schedule: s,
            summaryOnly: isSummarySchedule(s),
          });
        }
      }
    }
    return out;
  }, [buckets, effectiveScope, local.schedules, remoteDevices, selfDevice.platform]);

  const runtimeSnapshotsByDevice = useMemo(() => {
    const map = new Map<string, SchedulerRuntimeSnapshot>();
    if (local.runtimeSnapshot) {
      map.set(LOCAL_SCHEDULE_DEVICE, local.runtimeSnapshot);
    }
    for (const [deviceId, bucket] of Object.entries(buckets)) {
      if (bucket.runtimeSnapshot && availableRemoteIds.has(deviceId)) {
        map.set(deviceId, bucket.runtimeSnapshot);
      }
    }
    return map;
  }, [availableRemoteIds, buckets, local.runtimeSnapshot]);

  const refreshDevice = useCallback(
    async (deviceId: string | null) => {
      if (!deviceId) {
        await local.refresh();
        return;
      }
      await fetchRemoteDevice(deviceId);
    },
    [fetchRemoteDevice, local],
  );

  const refreshScope = useCallback(async () => {
    const tasks: Promise<void>[] = [];
    if (effectiveScope === LOCAL_SCHEDULE_DEVICE || effectiveScope === ALL_SCHEDULE_DEVICES) {
      tasks.push(local.refresh());
    }
    for (const id of activeRemoteDeviceIds) {
      tasks.push(fetchRemoteDevice(id));
    }
    await Promise.allSettled(tasks);
  }, [activeRemoteDeviceIds, effectiveScope, fetchRemoteDevice, local]);

  const getCachedFullSchedule = useCallback(
    (deviceId: string | null, schedule: Schedule): Schedule | null =>
      resolveCachedRemoteFullSchedule(fullCacheRef.current, deviceId, schedule),
    [],
  );

  const hydrateSchedule = useCallback(
    async (deviceId: string | null, schedule: Schedule): Promise<Schedule> => {
      const cached = resolveCachedRemoteFullSchedule(fullCacheRef.current, deviceId, schedule);
      if (cached) return cached;
      if (!deviceId) return schedule;
      const full = await getScheduleOnDevice(deviceId, schedule.id);
      if (full) {
        if (!revokedDevicesStore.getSnapshot().has(deviceId)) {
          let deviceCache = fullCacheRef.current.get(deviceId);
          if (!deviceCache) {
            deviceCache = new Map<string, Schedule>();
            fullCacheRef.current.set(deviceId, deviceCache);
          }
          deviceCache.set(schedule.id, full);
        }
        return full;
      }
      return schedule;
    },
    [],
  );

  return {
    effectiveScope,
    items,
    localSchedules: local.schedules,
    localLoading: local.loading,
    localError: local.error,
    localRuntimeSnapshot: local.runtimeSnapshot,
    localDevice: selfDevice,
    remoteDevices,
    devicesLoaded,
    runtimeSnapshotsByDevice,
    refreshDevice,
    refreshScope,
    getCachedFullSchedule,
    hydrateSchedule,
  };
}
