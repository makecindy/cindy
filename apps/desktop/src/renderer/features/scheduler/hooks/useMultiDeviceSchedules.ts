import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Schedule, SchedulerEvent, SchedulerRuntimeSnapshot } from '@cindy/maker-scheduler';
import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListRequestState,
} from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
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

const remoteDeviceBucketCache = createOwnerScopedLruCache<string, RemoteDeviceBucket>(64);
const remoteFullScheduleByDeviceCache = createOwnerScopedLruCache<string, Map<string, Map<string, Schedule>>>(4);

function getOwnerFullScheduleCache(owner = getDataOwnerGeneration()): Map<string, Map<string, Schedule>> {
  const existing = remoteFullScheduleByDeviceCache.get('__all__', owner);
  if (existing) return existing;
  const fresh = new Map<string, Map<string, Schedule>>();
  remoteFullScheduleByDeviceCache.set('__all__', fresh, owner);
  return fresh;
}

function isEligibleSchedulerPeer(d: DeviceLinkDeviceView): boolean {
  if (d.isSelf || !d.controlEnabled || !isCindyApp(d.app) || isMobilePlatform(d.platform)) {
    return false;
  }
  return d.online ? d.remoteControlEnabled : true;
}

function isSummarySchedule(schedule: Schedule): boolean {
  return (schedule as Schedule & { summaryOnly?: boolean }).summaryOnly === true;
}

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

export function selectAggregatedRemoteDevices<
  T extends Pick<SchedulerRemoteDeviceInfo, 'deviceId' | 'revoked'>,
>(remoteDevices: readonly T[], effectiveScope: SchedulerDeviceScope): T[] {
  if (effectiveScope === LOCAL_SCHEDULE_DEVICE) return [];
  return remoteDevices.filter(
    (d) =>
      !d.revoked && (effectiveScope === ALL_SCHEDULE_DEVICES || d.deviceId === effectiveScope),
  );
}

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
  effectiveScope: SchedulerDeviceScope;
  items: ScopedSchedule[];
  localSchedules: Schedule[];
  localLoading: boolean;
  localError: string | null;
  localRuntimeSnapshot: SchedulerRuntimeSnapshot | null;
  localDevice: { deviceId: string | null; name: string | null; platform: string | null };
  remoteDevices: SchedulerRemoteDeviceInfo[];
  devicesLoaded: boolean;
  runtimeSnapshotsByDevice: ReadonlyMap<string, SchedulerRuntimeSnapshot>;
  refreshDevice: (deviceId: string | null) => Promise<void>;
  refreshScope: () => Promise<void>;
  getCachedFullSchedule: (deviceId: string | null, schedule: Schedule) => Schedule | null;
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

  const [buckets, setBuckets] = useState<Record<string, RemoteDeviceBucket>>(() => {
    const owner = getDataOwnerGeneration();
    const initial: Record<string, RemoteDeviceBucket> = {};
    for (const peer of peerDescriptors) {
      if (peer.revoked) continue;
      const cached = remoteDeviceBucketCache.get(peer.deviceId, owner);
      if (cached) initial[peer.deviceId] = cached;
    }
    return initial;
  });
  const seqByDeviceRef = useRef<Map<string, number>>(new Map());
  const fullCacheRef = useRef<Map<string, Map<string, Schedule>>>(getOwnerFullScheduleCache());
  const mountedRef = useRef(true);

  const devicesLoaded =
    deviceListStatus === 'ready' || deviceListStatus === 'error' || deviceList !== null;

  const availableRemoteIds = useMemo(
    () => new Set(peerDescriptors.filter((d) => !d.revoked).map((d) => d.deviceId)),
    [peerDescriptors],
  );

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    fullCacheRef.current = getOwnerFullScheduleCache(owner);
    const isAllowed = (id: string) =>
      !revokedSet.has(id) && (deviceList === null || availableRemoteIds.has(id));
    pruneDisallowedRemoteRefs(fullCacheRef.current, seqByDeviceRef.current, isAllowed);
    remoteDeviceBucketCache.deleteWhere((id) => !isAllowed(id), owner);
    setBuckets((prev) => {
      const pruned = pruneDisallowedRemoteBuckets(prev, isAllowed);
      let next: Record<string, RemoteDeviceBucket> | null = null;
      for (const peer of peerDescriptors) {
        if (peer.revoked || pruned[peer.deviceId]) continue;
        const cached = remoteDeviceBucketCache.get(peer.deviceId, owner);
        if (cached) {
          if (!next) next = { ...pruned };
          next[peer.deviceId] = cached;
        }
      }
      return next ?? pruned;
    });
  }, [availableRemoteIds, deviceList, peerDescriptors, revokedSet]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchRemoteDevice = useCallback(async (deviceId: string, opts?: { silent?: boolean }) => {
    if (revokedDevicesStore.getSnapshot().has(deviceId)) return;
    const owner = getDataOwnerGeneration();
    const nextSeq = (seqByDeviceRef.current.get(deviceId) ?? 0) + 1;
    seqByDeviceRef.current.set(deviceId, nextSeq);

    if (!opts?.silent) {
      setBuckets((prev) => {
        const current = prev[deviceId] ?? remoteDeviceBucketCache.get(deviceId, owner) ?? EMPTY_BUCKET;
        return {
          ...prev,
          [deviceId]: {
            ...current,
            loading: !current.loadedOnce,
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
        !isDataOwnerGenerationCurrent(owner) ||
        seqByDeviceRef.current.get(deviceId) !== nextSeq ||
        revokedDevicesStore.getSnapshot().has(deviceId)
      ) {
        return;
      }
      const filtered = rawList.filter((item) => item && item.source !== 'bot');
      const summaryOnly = filtered.some(isSummarySchedule);
      reconcileRemoteFullScheduleCache(fullCacheRef.current, deviceId, filtered);
      setBuckets((prev) => {
        const nextBucket: RemoteDeviceBucket = {
          schedules: filtered,
          summaryOnly,
          runtimeSnapshot: runtimeSnapshot ?? prev[deviceId]?.runtimeSnapshot ?? null,
          loading: false,
          loadedOnce: true,
          error: null,
        };
        remoteDeviceBucketCache.set(deviceId, nextBucket, owner);
        return {
          ...prev,
          [deviceId]: nextBucket,
        };
      });
    } catch (err) {
      if (
        !mountedRef.current ||
        !isDataOwnerGenerationCurrent(owner) ||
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

  const effectiveScope = useMemo(
    () => resolveEffectiveDeviceScope(scope, availableRemoteIds, devicesLoaded),
    [availableRemoteIds, devicesLoaded, scope],
  );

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
        const owner = getDataOwnerGeneration();
        setBuckets((prev) => {
          const current = prev[push.deviceId] ?? remoteDeviceBucketCache.get(push.deviceId, owner) ?? EMPTY_BUCKET;
          const nextBucket: RemoteDeviceBucket = { ...current, runtimeSnapshot: ev.snapshot };
          if (current.loadedOnce) {
            remoteDeviceBucketCache.set(push.deviceId, nextBucket, owner);
          }
          return {
            ...prev,
            [push.deviceId]: nextBucket,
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
