/**
 * 持续运行执行体的状态读取与手动重启。
 *
 * 数据只来自主进程的公开查询；读不到就是 unknown，不根据自动化状态猜测。
 * 自动化处于启用态时每 5 秒刷新一次，停用或进入终态后停止轮询。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ResidentExecutorState,
  ResidentExecutorStatus,
} from '@cindy/maker-shared/resident-executor';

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
    void refresh();
    if (!enabled) return;
    const timer = setInterval(() => {
      // 进入终态后停掉轮询；手动重启把状态拉回启动中时会继续。
      if (!terminalRef.current) void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [resident, enabled, refresh]);

  const restart = useCallback(async () => {
    const api = residentApi();
    if (!api?.restartResident) throw new Error('resident restart is unavailable');
    const next = await api.restartResident(scheduleId);
    if (aliveRef.current) setStatus(next);
    return next;
  }, [scheduleId]);

  return { status, refresh, restart };
}

/** 列表用：批量读取持续运行自动化的执行体状态。 */
export function useResidentStates(
  schedules: ReadonlyArray<{ id: string; lifecycle?: 'oneshot' | 'resident'; status: string }>,
): Map<string, ResidentExecutorState> {
  const ids = useMemo(
    () =>
      schedules
        .filter((s) => s.lifecycle === 'resident' && s.status === 'active')
        .map((s) => s.id)
        .sort(),
    [schedules],
  );
  const [states, setStates] = useState<Map<string, ResidentExecutorState>>(() => new Map());

  useEffect(() => {
    if (ids.length === 0) {
      setStates(new Map());
      return;
    }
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
        if (alive) setStates(new Map(entries));
      });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [ids]);

  return states;
}
