import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Schedule,
  SchedulerEvent,
  SchedulerRuntimeSnapshot,
} from '@cindy/maker-scheduler';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';

import {
  schedulesStore,
  useSchedulesSnapshot,
  useSchedulesError,
} from '../lib/schedulesStore';

export interface UseSchedulesResult {
  schedules: Schedule[];
  runningById: Record<string, string | undefined>;
  runtimeSnapshot: SchedulerRuntimeSnapshot | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useSchedules(): UseSchedulesResult {
  const snapshot = useSchedulesSnapshot();
  const error = useSchedulesError();
  const [runningById, setRunningById] = useState<Record<string, string | undefined>>({});
  const [runtimeSnapshot, setRuntimeSnapshot] = useState<SchedulerRuntimeSnapshot | null>(null);
  const runtimeRevisionRef = useRef(0);

  const refresh = useCallback(async () => {
    await schedulesStore.forceRefresh().catch(() => {
    });
  }, []);

  useEffect(() => {
    const scheduleApi = window.electronAPI?.maker?.schedule;
    if (!scheduleApi) return;
    void schedulesStore.ensure().catch(() => {
    });
    const refreshRuntimeState = (): void => {
      const getRuntimeState = scheduleApi.getRuntimeState;
      if (!getRuntimeState) return;
      const revision = runtimeRevisionRef.current;
      void getRuntimeState()
        .then((snapshot) => {
          if (runtimeRevisionRef.current === revision) {
            setRuntimeSnapshot(snapshot as SchedulerRuntimeSnapshot);
          }
        })
        .catch(() => {
        });
    };
    const off = scheduleApi.onEvent?.((raw, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      const ev = raw as SchedulerEvent;
      if (ev.type === 'runtime-state') {
        runtimeRevisionRef.current += 1;
        setRuntimeSnapshot(ev.snapshot);
      } else if (ev.type === 'ready') {
        refreshRuntimeState();
      } else if (ev.type === 'fired') {
        setRunningById((m) => ({ ...m, [ev.scheduleId]: ev.runId }));
      } else if (
        ev.type === 'completed' ||
        ev.type === 'failed' ||
        ev.type === 'deferred' ||
        ev.type === 'skipped'
      ) {
        setRunningById((m) => {
          if (m[ev.scheduleId] !== ev.runId) return m;
          const next = { ...m };
          delete next[ev.scheduleId];
          return next;
        });
      }
    });
    refreshRuntimeState();
    return off;
  }, []);

  return {
    schedules: snapshot ?? [],
    runningById,
    runtimeSnapshot,
    loading: snapshot === null && error === null,
    error,
    refresh,
  };
}
