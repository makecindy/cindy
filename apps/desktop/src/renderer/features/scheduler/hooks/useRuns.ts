import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduleRun, SchedulerEvent } from '@cindy/maker-scheduler';

import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { subscribeDeviceScheduleRunReadSync } from '../lib/scheduleRunReadSync';
import { listScheduleRunsOnDevice, scheduleItemKey } from '../lib/schedulerTransport';

export interface UseRunsResult {
  runs: ScheduleRun[];
  loading: boolean;
  runsScheduleId: string | null;
  runsDeviceId: string | null;
  runsItemKey: string | null;
  hasLoaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useRuns(
  scheduleId: string | null,
  limit = 50,
  deviceId: string | null = null,
): UseRunsResult {
  const [runs, setRuns] = useState<ScheduleRun[]>([]);
  const [runsScheduleId, setRunsScheduleId] = useState<string | null>(null);
  const [runsDeviceId, setRunsDeviceId] = useState<string | null>(null);
  const [runsItemKey, setRunsItemKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latestFetchIdRef = useRef(0);

  const refresh = useCallback(async () => {
    const fetchId = latestFetchIdRef.current + 1;
    latestFetchIdRef.current = fetchId;
    if (!scheduleId) {
      setRuns([]);
      setRunsScheduleId(null);
      setRunsDeviceId(null);
      setRunsItemKey(null);
      setLoading(false);
      setError(null);
      setHasLoaded(false);
      return;
    }
    const targetKey = scheduleItemKey(deviceId, scheduleId);
    setLoading(true);
    try {
      const list = await listScheduleRunsOnDevice(deviceId, scheduleId, limit);
      if (latestFetchIdRef.current !== fetchId) return;
      setRuns(list);
      setRunsScheduleId(scheduleId);
      setRunsDeviceId(deviceId);
      setRunsItemKey(targetKey);
      setError(null);
    } catch (e) {
      if (latestFetchIdRef.current !== fetchId) return;
      setError(e instanceof Error ? e.message : String(e));
      setRunsScheduleId(scheduleId);
      setRunsDeviceId(deviceId);
      setRunsItemKey(targetKey);
    } finally {
      if (latestFetchIdRef.current === fetchId) {
        setLoading(false);
        setHasLoaded(true);
      }
    }
  }, [deviceId, scheduleId, limit]);

  useEffect(() => {
    if (!scheduleId) {
      void refresh();
      return;
    }
    void refresh();
    const shouldRefreshForEvent = (ev: SchedulerEvent): boolean => {
      if (ev.type === 'all-read') return true;
      if (ev.type === 'ready' || ev.type === 'runtime-state') return false;
      if (ev.scheduleId !== scheduleId) return false;
      return (
        ev.type === 'fired' ||
        ev.type === 'completed' ||
        ev.type === 'failed' ||
        ev.type === 'skipped' ||
        ev.type === 'deferred' ||
        ev.type === 'session-bound' ||
        ev.type === 'changed' ||
        ev.type === 'read'
      );
    };
    const offEvent = deviceId
      ? window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
          if (push.deviceId !== deviceId || push.channel !== 'maker:schedule:event') return;
          if (!isDeviceLinkRemotePushCurrent(push, stamp)) return;
          const ev = push.payload as SchedulerEvent | undefined;
          if (ev && shouldRefreshForEvent(ev)) {
            void refresh();
          }
        })
      : window.electronAPI.maker.schedule.onEvent((raw, ownerStamp) => {
          if (!isDataOwnerPushCurrent(ownerStamp)) return;
          const ev = raw as SchedulerEvent;
          if (shouldRefreshForEvent(ev)) {
            void refresh();
          }
        });
    const offReadSync = subscribeDeviceScheduleRunReadSync((readDeviceId) => {
      if (readDeviceId === (deviceId ?? null)) {
        void refresh();
      }
    });
    const offTurnCost = !deviceId
      ? window.electronAPI.onUsageMessageTurnCost?.((_payload, ownerStamp) => {
          if (!isDataOwnerPushCurrent(ownerStamp)) return;
          void refresh();
        })
      : undefined;
    return () => {
      offEvent?.();
      offReadSync();
      offTurnCost?.();
    };
  }, [deviceId, scheduleId, refresh]);

  return { runs, loading, runsScheduleId, runsDeviceId, runsItemKey, hasLoaded, error, refresh };
}
