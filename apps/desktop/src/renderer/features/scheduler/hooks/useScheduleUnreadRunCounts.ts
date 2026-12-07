import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Schedule, SchedulerEvent } from '@cindy/maker-scheduler';

import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { createLogger } from '@/lib/logger';
import { activeScheduleFailures, isUnreadScheduleRun } from '@cindy/maker-shared/schedule-model';
import { loadScheduleSidebarIndexRuns } from '../lib/scheduleSidebarIndexRuns';
import {
  markScheduleRunsReadAndSync,
  subscribeScheduleRunReadSync,
} from '../lib/scheduleRunReadSync';
import {
  listScheduleSidebarIndexRunsOnDevice,
  scheduleItemKey,
  type ScopedSchedule,
} from '../lib/schedulerTransport';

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
 * 的未读运行数，单台设备查询失败不影响其余设备。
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
  const refreshSeqRef = useRef(0);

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

  const refresh = useCallback(async () => {
    const entries = [...itemsByDeviceRef.current.entries()];
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    if (entries.length === 0) {
      setCounts(new Map());
      return;
    }

    const next = new Map<string, number>();
    await Promise.allSettled(
      entries.map(async ([deviceId, visibleIds]) => {
        try {
          const runs = await listScheduleSidebarIndexRunsOnDevice(deviceId);
          const activeFailures = activeScheduleFailures(
            runs.map((run) => ({ ...run, id: run.runId })),
          );
          for (const run of runs) {
            if (!visibleIds.has(run.scheduleId)) continue;
            if (!isUnreadScheduleRun(run)) continue;
            if (run.status !== 'success' && !activeFailures.has(run.runId)) continue;
            const key = scheduleItemKey(deviceId, run.scheduleId);
            next.set(key, (next.get(key) ?? 0) + 1);
          }
        } catch (error) {
          log.warn('failed to refresh device schedule unread run counts', {
            deviceId: deviceId ?? 'local',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
    if (refreshSeqRef.current !== seq) return;
    setCounts(next);
  }, [scopeKey]);

  useEffect(() => {
    void refresh();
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
        void refresh();
      }
    });
    const offRemote = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
      if (push.channel !== 'maker:schedule:event') return;
      if (!itemsByDeviceRef.current.has(push.deviceId)) return;
      if (!isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const event = push.payload as SchedulerEvent | undefined;
      if (event && shouldRefreshForEvent(event, push.deviceId)) {
        void refresh();
      }
    });
    const offReadSync = subscribeScheduleRunReadSync(() => void refresh());
    return () => {
      offLocal();
      offRemote?.();
      offReadSync();
    };
  }, [refresh]);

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
  await Promise.allSettled(
    [...byDevice.entries()].map(async ([deviceId, scheduleIds]) => {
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
  return { processed, failed };
}
