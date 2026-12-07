/**
 * 读取若干后台命令的输出尾部(状态栏浮层 / 后台任务面板共用)。
 *
 * - 只在调用方可见(enabled)且窗口对用户可见时读取;关闭、隐藏、卸载即停,不在后台空转。
 * - 每一轮按顺序逐条读取,同一时刻至多一条在飞(远程会话走隧道,不并发打满通道)。
 * - intervalMs 缺省 = 只读一次(已结束的命令输出不再变化)。
 * - 路径由主进程按 (会话, 任务) 从任务登记解析,这里只传 id。
 * - 结果只保留当前会话、当前任务集合:任务离开集合(结束、换会话)即释放它的输出文本,
 *   状态大小以调用方传入的任务数为界。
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

/** 只留 wanted 里的任务;没有可删的项时原样返回(引用不变,不触发重渲)。 */
function keepOnly(
  snapshots: ReadonlyMap<string, BackgroundCommandOutputSnapshot>,
  wanted: ReadonlySet<string>,
): ReadonlyMap<string, BackgroundCommandOutputSnapshot> {
  let stale = false;
  for (const id of snapshots.keys()) {
    if (!wanted.has(id)) {
      stale = true;
      break;
    }
  }
  if (!stale) return snapshots;
  if (wanted.size === 0) return EMPTY;
  const kept = new Map<string, BackgroundCommandOutputSnapshot>();
  for (const [id, snapshot] of snapshots) {
    if (wanted.has(id)) kept.set(id, snapshot);
  }
  return kept;
}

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

  // 任务集合变化(命令结束离开列表、换会话)时立即释放不再需要的输出文本。
  useEffect(() => {
    const wanted = new Set(idsKey ? idsKey.split('\n') : []);
    setState((prev) => {
      if (prev.sessionId !== sessionId) return { sessionId, snapshots: EMPTY };
      const snapshots = keepOnly(prev.snapshots, wanted);
      return snapshots === prev.snapshots ? prev : { sessionId, snapshots };
    });
  }, [sessionId, idsKey]);

  useEffect(() => {
    if (!enabled || !shown || !sessionId || !idsKey) return;
    const ids = idsKey.split('\n');
    const wanted = new Set(ids);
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
            const base = prev.sessionId === sessionId ? keepOnly(prev.snapshots, wanted) : EMPTY;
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

  // 只返回当前会话、当前任务集合的结果(释放副作用落地前的那一帧也不露出旧条目)。
  return useMemo(() => {
    if (state.sessionId !== sessionId) return EMPTY;
    return keepOnly(state.snapshots, new Set(idsKey ? idsKey.split('\n') : []));
  }, [state, sessionId, idsKey]);
}
