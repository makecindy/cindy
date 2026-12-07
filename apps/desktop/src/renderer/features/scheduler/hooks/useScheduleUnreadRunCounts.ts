import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Schedule, SchedulerEvent } from '@cindy/maker-scheduler';

import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { createLogger } from '@/lib/logger';
import { activeScheduleFailures, isUnreadScheduleRun } from '@cindy/maker-shared/schedule-model';
import { loadScheduleSidebarIndexRuns } from '../lib/scheduleSidebarIndexRuns';
import {
  markScheduleRunsReadAndSync,
  subscribeDeviceScheduleRunReadSync,
  subscribeScheduleRunReadSync,
} from '../lib/scheduleRunReadSync';
import {
  LOCAL_SCHEDULE_DEVICE,
  listScheduleSidebarIndexRunsOnDevice,
  scheduleItemKey,
  type ScopedSchedule,
} from '../lib/schedulerTransport';

const REMOTE_UNREAD_REFRESH_DEBOUNCE_MS = 800;

const log = createLogger('ScheduleUnreadRunCounts');

export function useScheduleUnreadRunCounts(
  schedules: readonly Schedule[],
): ReadonlyMap<string, number> {
  const scheduleIdsKey = useMemo(
    () => schedules.map((schedule) => schedule.id).join('\u0000'),
    [schedules],
  );
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const countsRef = useRef(counts);
  countsRef.current = counts;
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const scheduleIds = scheduleIdsKey ? scheduleIdsKey.split('\u0000') : [];
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    if (scheduleIds.length === 0) {
      setCounts(new Map());
      return;
    }

    try {
      const visibleScheduleIds = new Set(scheduleIds);
      const runs = await loadScheduleSidebarIndexRuns();
      if (refreshSeqRef.current !== seq) return;

      const activeFailures = activeScheduleFailures(runs.map((run) => ({ ...run, id: run.runId })));
      const next = new Map<string, number>();
      for (const run of runs) {
        if (!visibleScheduleIds.has(run.scheduleId)) continue;
        if (!isUnreadScheduleRun(run)) continue;
        // Recovered failures remain unread in history, but no longer light task indicators.
        if (run.status !== 'success' && !activeFailures.has(run.runId)) continue;
        next.set(run.scheduleId, (next.get(run.scheduleId) ?? 0) + 1);
      }
      setCounts(next);
    } catch (error) {
      log.warn('failed to refresh schedule unread run counts', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [scheduleIdsKey]);

  useEffect(() => {
    void refresh();
    const off = window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const event = raw as SchedulerEvent;
      if (
        event.type === 'completed' ||
        (event.type === 'failed' && !event.silenced) ||
        event.type === 'session-bound' ||
        event.type === 'changed' ||
        event.type === 'read' ||
        event.type === 'all-read' ||
        (event.type === 'skipped' &&
          event.preRunCheckSucceeded === true &&
          countsRef.current.has(event.scheduleId))
      ) {
        void refresh();
      }
    });
    // 本地标记已读动作后的无条件刷新:main 对"DB 已是已读"的标记是 no-op 且不
    // 广播,跨实例过期的未读快照等不到上面的事件,必须靠这条本地通道自愈
    // (见 scheduleRunReadSync 模块注释)。
    const offReadSync = subscribeScheduleRunReadSync(() => void refresh());
    return () => {
      off();
      offReadSync();
    };
  }, [refresh]);

  return counts;
}

/**
 * 跨设备未读运行计数：按 `scheduleItemKey(deviceId, scheduleId)` 汇总本机与在线远程设备
 * 的未读运行数。按设备分桶缓存与单机刷新，远程推送按设备防抖，避免单机事件触发全量查询。
 */
export function useMultiDeviceScheduleUnreadRunCounts(
  items: readonly ScopedSchedule[],
): ReadonlyMap<string, number> {
  const scopeKey = useMemo(
    () =>
      items
        .filter((item) => item.deviceOnline)
        .map((item) => item.key)
        .join('\u0000'),
    [items],
  );
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const countsRef = useRef(counts);
  countsRef.current = counts;
  const countsByDeviceRef = useRef<Map<string, Map<string, number>>>(new Map());
  const seqByDeviceRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const itemsByDevice = useMemo(() => {
    const map = new Map<string | null, Set<string>>();
    for (const item of items) {
      if (!item.deviceOnline) continue;
      let set = map.get(item.deviceId);
      if (!set) {
        set = new Set<string>();
        map.set(item.deviceId, set);
      }
      set.add(item.schedule.id);
    }
    return map;
  }, [items]);
  const itemsByDeviceRef = useRef(itemsByDevice);
  itemsByDeviceRef.current = itemsByDevice;

  const publishMergedCounts = useCallback(() => {
    const merged = new Map<string, number>();
    for (const [deviceId, visibleIds] of itemsByDeviceRef.current.entries()) {
      const bucketKey = deviceId ?? LOCAL_SCHEDULE_DEVICE;
      const bucket = countsByDeviceRef.current.get(bucketKey);
      if (!bucket) continue;
      for (const [itemKey, count] of bucket.entries()) {
        // 仅输出当前仍可见的条目，避免旧桶残留已删除任务。
        const sepIdx = itemKey.indexOf(':');
        const schedId = sepIdx >= 0 ? itemKey.slice(sepIdx + 1) : itemKey;
        if (visibleIds.has(schedId)) {
          merged.set(itemKey, count);
        }
      }
    }
    setCounts(merged);
  }, []);

  const refreshDeviceCounts = useCallback(
    async (deviceId: string | null) => {
      const bucketKey = deviceId ?? LOCAL_SCHEDULE_DEVICE;
      const visibleIds = itemsByDeviceRef.current.get(deviceId);
      const nextSeq = (seqByDeviceRef.current.get(bucketKey) ?? 0) + 1;
      seqByDeviceRef.current.set(bucketKey, nextSeq);

      if (!visibleIds || visibleIds.size === 0) {
        countsByDeviceRef.current.delete(bucketKey);
        if (mountedRef.current) publishMergedCounts();
        return;
      }

      try {
        const runs = await listScheduleSidebarIndexRunsOnDevice(deviceId);
        if (!mountedRef.current || seqByDeviceRef.current.get(bucketKey) !== nextSeq) return;
        const latestVisibleIds = itemsByDeviceRef.current.get(deviceId);
        if (!latestVisibleIds || latestVisibleIds.size === 0) {
          countsByDeviceRef.current.delete(bucketKey);
          publishMergedCounts();
          return;
        }
        const activeFailures = activeScheduleFailures(
          runs.map((run) => ({ ...run, id: run.runId })),
        );
        const deviceBucket = new Map<string, number>();
        for (const run of runs) {
          if (!latestVisibleIds.has(run.scheduleId)) continue;
          if (!isUnreadScheduleRun(run)) continue;
          if (run.status !== 'success' && !activeFailures.has(run.runId)) continue;
          const key = scheduleItemKey(deviceId, run.scheduleId);
          deviceBucket.set(key, (deviceBucket.get(key) ?? 0) + 1);
        }
        countsByDeviceRef.current.set(bucketKey, deviceBucket);
        publishMergedCounts();
      } catch (error) {
        if (!mountedRef.current || seqByDeviceRef.current.get(bucketKey) !== nextSeq) return;
        log.warn('failed to refresh device schedule unread run counts', {
          deviceId: bucketKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [publishMergedCounts],
  );

  // 可见范围变化时：清理已离席/离线设备的旧计数桶，并并行刷新当前范围内所有在线设备。
  useEffect(() => {
    const activeKeys = new Set<string>();
    const activeDevices: Array<string | null> = [];
    for (const deviceId of itemsByDeviceRef.current.keys()) {
      activeKeys.add(deviceId ?? LOCAL_SCHEDULE_DEVICE);
      activeDevices.push(deviceId);
    }
    for (const existingKey of [...countsByDeviceRef.current.keys()]) {
      if (!activeKeys.has(existingKey)) {
        countsByDeviceRef.current.delete(existingKey);
      }
    }
    if (activeDevices.length === 0) {
      setCounts(new Map());
      return;
    }
    publishMergedCounts();
    for (const deviceId of activeDevices) {
      void refreshDeviceCounts(deviceId);
    }
  }, [publishMergedCounts, refreshDeviceCounts, scopeKey]);

  // 订阅事件与本地已读同步：严格按事件归属设备单机刷新，远程推送按设备防抖。
  useEffect(() => {
    const remoteTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const scheduleRemoteRefresh = (deviceId: string) => {
      if (remoteTimers.has(deviceId)) return;
      const timer = setTimeout(() => {
        remoteTimers.delete(deviceId);
        if (mountedRef.current && itemsByDeviceRef.current.has(deviceId)) {
          void refreshDeviceCounts(deviceId);
        }
      }, REMOTE_UNREAD_REFRESH_DEBOUNCE_MS);
      remoteTimers.set(deviceId, timer);
    };

    const shouldRefreshForEvent = (event: SchedulerEvent, deviceId: string | null) =>
      event.type === 'completed' ||
      (event.type === 'failed' && !event.silenced) ||
      event.type === 'session-bound' ||
      event.type === 'changed' ||
      event.type === 'read' ||
      event.type === 'all-read' ||
      (event.type === 'skipped' &&
        event.preRunCheckSucceeded === true &&
        countsRef.current.has(scheduleItemKey(deviceId, event.scheduleId)));

    const offLocal = window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (!itemsByDeviceRef.current.has(null)) return;
      if (shouldRefreshForEvent(raw as SchedulerEvent, null)) {
        void refreshDeviceCounts(null);
      }
    });
    const offRemote = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
      if (push.channel !== 'maker:schedule:event') return;
      if (!itemsByDeviceRef.current.has(push.deviceId)) return;
      if (!isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const event = push.payload as SchedulerEvent | undefined;
      if (event && shouldRefreshForEvent(event, push.deviceId)) {
        scheduleRemoteRefresh(push.deviceId);
      }
    });
    const offReadSync = subscribeDeviceScheduleRunReadSync((readDeviceId) => {
      if (!itemsByDeviceRef.current.has(readDeviceId)) return;
      if (readDeviceId) {
        const pending = remoteTimers.get(readDeviceId);
        if (pending) {
          clearTimeout(pending);
          remoteTimers.delete(readDeviceId);
        }
      }
      void refreshDeviceCounts(readDeviceId);
    });
    return () => {
      offLocal();
      offRemote?.();
      offReadSync();
      for (const timer of remoteTimers.values()) clearTimeout(timer);
      remoteTimers.clear();
    };
  }, [refreshDeviceCounts]);

  return counts;
}

/**
 * 将当前可见列表中带未读结果的自动化批量标为已读（跨设备逐端聚合后并行落库）。
 */
export async function markScopedSchedulesRead(
  items: readonly ScopedSchedule[],
  unreadRunCounts: ReadonlyMap<string, number>,
): Promise<{ processed: number; failed: number }> {
  const byDevice = new Map<string | null, Set<string>>();
  for (const item of items) {
    if (!item.deviceOnline) continue;
    if ((unreadRunCounts.get(item.key) ?? 0) <= 0) continue;
    let set = byDevice.get(item.deviceId);
    if (!set) {
      set = new Set<string>();
      byDevice.set(item.deviceId, set);
    }
    set.add(item.schedule.id);
  }
  if (byDevice.size === 0) return { processed: 0, failed: 0 };

  let processed = 0;
  let failed = 0;
  const entries = [...byDevice.entries()];
  const settled = await Promise.allSettled(
    entries.map(async ([deviceId, scheduleIds]) => {
      const runs = await listScheduleSidebarIndexRunsOnDevice(deviceId);
      const activeFailures = activeScheduleFailures(runs.map((r) => ({ ...r, id: r.runId })));
      const unreadIds = runs
        .filter((r) => {
          if (!scheduleIds.has(r.scheduleId)) return false;
          if (!isUnreadScheduleRun(r)) return false;
          if (r.status !== 'success' && !activeFailures.has(r.runId)) return false;
          return true;
        })
        .map((r) => r.runId);
      if (unreadIds.length === 0) return;
      const result = await markScheduleRunsReadAndSync(unreadIds, deviceId ?? undefined);
      processed += result.processed.length;
      failed += result.failed.length;
    }),
  );
  settled.forEach((outcome, index) => {
    if (outcome.status !== 'rejected') return;
    const [deviceId, scheduleIds] = entries[index]!;
    failed += Math.max(1, scheduleIds.size);
    log.warn('failed to mark device schedules read', {
      deviceId: deviceId ?? LOCAL_SCHEDULE_DEVICE,
      error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    });
  });
  return { processed, failed };
}
