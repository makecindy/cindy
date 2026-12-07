/**
 * 读取若干后台命令的输出尾部(状态栏浮层 / 后台任务面板共用)。
 *
 * - 只在调用方可见(enabled)且窗口对用户可见时读取;关闭、隐藏、卸载即停,不在后台空转。
 * - 每一轮按顺序逐条读取,同一时刻至多一条在飞(远程会话走隧道,不并发打满通道)。
 * - intervalMs 缺省 = 只读一次(已结束的命令输出不再变化)。
 * - 路径由主进程按 (会话, 任务) 从任务登记解析,这里只传 id。
 */

import { useEffect, useMemo, useState } from 'react';

import type { BackgroundTaskOutputTailResult } from '../../shared/backgroundTaskOutput';
import { readBackgroundTaskOutputTailFor } from '@/lib/makerTransport';

import { useWindowShown } from './useWindowVisible';

export interface BackgroundCommandOutputSnapshot {
  result: BackgroundTaskOutputTailResult;
  /** 本机收到该结果的时间;与结果里读取端算出的 ageMs 相加得到当前距最后写入的时长。 */
  receivedAtMs: number;
}

const EMPTY: ReadonlyMap<string, BackgroundCommandOutputSnapshot> = new Map();

export function useBackgroundCommandOutputTails(
  sessionId: string | null | undefined,
  taskIds: readonly string[],
  options: { enabled: boolean; intervalMs?: number },
): ReadonlyMap<string, BackgroundCommandOutputSnapshot> {
  const { enabled, intervalMs } = options;
  const shown = useWindowShown();
  const idsKey = taskIds.join('\n');
  const [state, setState] = useState<{
    sessionId: string | null | undefined;
    snapshots: ReadonlyMap<string, BackgroundCommandOutputSnapshot>;
  }>({ sessionId, snapshots: EMPTY });

  useEffect(() => {
    if (!enabled || !shown || !sessionId || !idsKey) return;
    const ids = idsKey.split('\n');
    let disposed = false;
    let inFlight = false;
    const readAll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        for (const id of ids) {
          if (disposed) return;
          const result = await readBackgroundTaskOutputTailFor(sessionId, id).catch(
            () => ({ ok: false, reason: 'read_failed' }) as const,
          );
          if (disposed) return;
          const snapshot = { result, receivedAtMs: Date.now() };
          setState((prev) => {
            const base = prev.sessionId === sessionId ? prev.snapshots : EMPTY;
            const next = new Map(base);
            next.set(id, snapshot);
            return { sessionId, snapshots: next };
          });
        }
      } finally {
        inFlight = false;
      }
    };
    void readAll();
    const timer = intervalMs ? setInterval(() => void readAll(), intervalMs) : undefined;
    return () => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [enabled, shown, sessionId, idsKey, intervalMs]);

  // 只返回当前会话、当前任务集合的结果:切会话或任务结束后旧条目不再露出。
  return useMemo(() => {
    if (state.sessionId !== sessionId || state.snapshots.size === 0) return EMPTY;
    const wanted = new Set(idsKey ? idsKey.split('\n') : []);
    let allWanted = true;
    for (const id of state.snapshots.keys()) {
      if (!wanted.has(id)) {
        allWanted = false;
        break;
      }
    }
    if (allWanted) return state.snapshots;
    const filtered = new Map<string, BackgroundCommandOutputSnapshot>();
    for (const [id, snapshot] of state.snapshots) {
      if (wanted.has(id)) filtered.set(id, snapshot);
    }
    return filtered;
  }, [state, sessionId, idsKey]);
}
