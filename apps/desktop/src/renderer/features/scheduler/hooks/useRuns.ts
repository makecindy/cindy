import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduleRun, SchedulerEvent } from '@cindy/maker-scheduler';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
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

const scheduleRunsCache = createOwnerScopedLruCache<string, ScheduleRun[]>(64);

export function useRuns(
  scheduleId: string | null,
  limit = 50,
  deviceId: string | null = null,
): UseRunsResult {
  const targetKey = scheduleId ? scheduleItemKey(deviceId, scheduleId) : null;
  const cacheKey = targetKey ? `${targetKey}:${limit}` : null;
  const cachedRuns = cacheKey ? scheduleRunsCache.get(cacheKey) : undefined;
  const [runs, setRuns] = useState<ScheduleRun[]>(() => cachedRuns ?? []);
  const [runsScheduleId, setRunsScheduleId] = useState<string | null>(() => (cachedRuns ? scheduleId : null));
  const [runsDeviceId, setRunsDeviceId] = useState<string | null>(() => (cachedRuns ? deviceId : null));
  const [runsItemKey, setRunsItemKey] = useState<string | null>(() => (cachedRuns ? targetKey : null));
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(() => cachedRuns !== undefined);
  const [error, setError] = useState<string | null>(null);

  const latestFetchIdRef = useRef(0);
  const errorCacheKeyRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    const fetchId = latestFetchIdRef.current + 1;
    latestFetchIdRef.current = fetchId;
    if (!scheduleId || !targetKey || !cacheKey) {
      setRuns([]);
      setRunsScheduleId(null);
      setRunsDeviceId(null);
      setRunsItemKey(null);
      setLoading(false);
      errorCacheKeyRef.current = null;
      setError(null);
      setHasLoaded(false);
      return;
    }
    const warm = scheduleRunsCache.get(cacheKey, owner);
    if (warm !== undefined) {
      setRuns(warm);
      setRunsScheduleId(scheduleId);
      setRunsDeviceId(deviceId);
      setRunsItemKey(targetKey);
      setHasLoaded(true);
      setLoading(false);
      if (errorCacheKeyRef.current !== cacheKey) {
        errorCacheKeyRef.current = null;
        setError(null);
      }
    } else {
      setLoading(true);
    }
    try {
      const list = await listScheduleRunsOnDevice(deviceId, scheduleId, limit);
      if (latestFetchIdRef.current !== fetchId || !isDataOwnerGenerationCurrent(owner)) return;
      scheduleRunsCache.set(cacheKey, list, owner);
      setRuns(list);
      setRunsScheduleId(scheduleId);
      setRunsDeviceId(deviceId);
      setRunsItemKey(targetKey);
      errorCacheKeyRef.current = null;
      setError(null);
    } catch (e) {
      if (latestFetchIdRef.current !== fetchId || !isDataOwnerGenerationCurrent(owner)) return;
      setRuns(scheduleRunsCache.get(cacheKey, owner) ?? []);
      errorCacheKeyRef.current = cacheKey;
      setError(e instanceof Error ? e.message : String(e));
      setRunsScheduleId(scheduleId);
      setRunsDeviceId(deviceId);
      setRunsItemKey(targetKey);
    } finally {
      if (latestFetchIdRef.current === fetchId && isDataOwnerGenerationCurrent(owner)) {
        setLoading(false);
        setHasLoaded(true);
      }
    }
  }, [deviceId, scheduleId, limit, targetKey, cacheKey]);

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
