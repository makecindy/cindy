import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Schedule } from '@cindy/maker-scheduler';
import type { RemoteSchedule } from '@cindy/maker-shared';
import type {
  ResidentExecutorState,
  ResidentExecutorStatus,
} from '@cindy/maker-shared/resident-executor';

import { useWindowShown } from '@/hooks/useWindowVisible';

import { getScheduleOnDevice } from '../lib/schedulerTransport';

const POLL_MS = 5000;
const TERMINAL_STATES = new Set<ResidentExecutorState>(['ended', 'stopped']);

function residentApi() {
  return window.electronAPI?.maker?.schedule;
}

export function useResidentExecutor(scheduleId: string, resident: boolean, enabled: boolean): {
  status: ResidentExecutorStatus | null;
  refresh: () => Promise<void>;
  restart: () => Promise<ResidentExecutorStatus>;
} {
  const [status, setStatus] = useState<ResidentExecutorStatus | null>(null);
  const windowShown = useWindowShown();
  const aliveRef = useRef(true);
  const terminalRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const api = residentApi();
    if (!resident || !api?.residentStatus) return;
    try {
      const next = await api.residentStatus(scheduleId);
      if (aliveRef.current) setStatus(next);
    } catch {
      if (aliveRef.current) setStatus(null);
    }
  }, [resident, scheduleId]);

  useEffect(() => {
    terminalRef.current = status ? TERMINAL_STATES.has(status.state) : false;
  }, [status]);

  useEffect(() => {
    if (!resident) {
      setStatus(null);
      return;
    }
    if (!windowShown) return;
    void refresh();
    if (!enabled) return;
    const timer = setInterval(() => {
      if (!terminalRef.current) void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [resident, enabled, refresh, windowShown]);

  const restart = useCallback(async () => {
    const api = residentApi();
    if (!api?.restartResident) throw new Error('resident restart is unavailable');
    const next = await api.restartResident(scheduleId);
    if (aliveRef.current) setStatus(next);
    return next;
  }, [scheduleId]);

  return { status, refresh, restart };
}

function sameStates(
  previous: Map<string, ResidentExecutorState>,
  entries: ReadonlyArray<readonly [string, ResidentExecutorState]>,
): boolean {
  if (previous.size !== entries.length) return false;
  return entries.every(([id, state]) => previous.get(id) === state);
}

export function useResidentStates(
  schedules: ReadonlyArray<{ id: string; lifecycle?: 'oneshot' | 'resident'; status: string }>,
): Map<string, ResidentExecutorState> {
  const idsKey = useMemo(
    () =>
      schedules
        .filter((s) => s.lifecycle === 'resident' && s.status === 'active')
        .map((s) => s.id)
        .sort()
        .join('\n'),
    [schedules],
  );
  const [states, setStates] = useState<Map<string, ResidentExecutorState>>(() => new Map());
  const windowShown = useWindowShown();

  useEffect(() => {
    const ids = idsKey ? idsKey.split('\n') : [];
    if (ids.length === 0) {
      setStates((previous) => (previous.size === 0 ? previous : new Map()));
      return;
    }
    if (!windowShown) return;
    let alive = true;
    const load = () => {
      const api = residentApi();
      if (!api?.residentStatus) return;
      void Promise.all(
        ids.map((id) =>
          api.residentStatus(id).then(
            (s) => [id, s.state] as const,
            () => [id, 'unknown'] as const,
          ),
        ),
      ).then((entries) => {
        if (!alive) return;
        setStates((previous) => (sameStates(previous, entries) ? previous : new Map(entries)));
      });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [idsKey, windowShown]);

  return states;
}

function sameStatus(
  previous: ResidentExecutorStatus | null,
  next: ResidentExecutorStatus | null,
): boolean {
  if (previous === null || next === null) return previous === next;
  return previous.state === next.state && previous.startedAt === next.startedAt &&
    previous.restartCount === next.restartCount && previous.lastError === next.lastError;
}

export interface RemoteResidentSnapshot {
  live: boolean;
  status: ResidentExecutorStatus | null;
}

export function useRemoteResidentExecutor(
  deviceId: string | null | undefined,
  scheduleId: string,
  enabled: boolean,
): RemoteResidentSnapshot {
  const [snapshot, setSnapshot] = useState<{ key: string; status: ResidentExecutorStatus | null } | null>(null);
  const windowShown = useWindowShown();
  const key = `${deviceId ?? ''}\n${scheduleId}`;

  useEffect(() => {
    if (!deviceId || !windowShown) {
      setSnapshot(null);
      return;
    }
    const currentKey = `${deviceId}\n${scheduleId}`;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const arm = () => {
      if (!alive || !enabled) return;
      timer = setTimeout(load, POLL_MS);
    };

    function load() {
      timer = null;
      void getScheduleOnDevice(deviceId, scheduleId).then(
        (full) => {
          if (!alive) return;
          const next = full ? remoteResidentStatus(full) : null;
          setSnapshot((previous) => (
            previous && previous.key === currentKey && sameStatus(previous.status, next)
              ? previous
              : { key: currentKey, status: next }
          ));
          arm();
        },
        arm,
      );
    }

    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [deviceId, scheduleId, enabled, windowShown]);

  if (!snapshot || snapshot.key !== key) return { live: false, status: null };
  return { live: true, status: snapshot.status };
}

export function remoteResidentStatus(schedule: Schedule): ResidentExecutorStatus | null {
  const snapshot = (schedule as Schedule & { residentExecutor?: RemoteSchedule['residentExecutor'] })
    .residentExecutor;
  if (!snapshot || typeof snapshot.state !== 'string') return null;
  return {
    state: snapshot.state,
    startedAt: typeof snapshot.startedAt === 'number' ? snapshot.startedAt : null,
    restartCount: typeof snapshot.restartCount === 'number' ? snapshot.restartCount : 0,
    memoryMb: null,
    lastError: null,
    pid: null,
  };
}
