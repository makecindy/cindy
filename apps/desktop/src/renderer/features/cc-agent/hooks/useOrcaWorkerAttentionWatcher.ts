import { useEffect, useMemo, useRef } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import type { OrcaWorkerStatus } from '../../../../shared/orca-worker-status';
import {
  getWorkerProjectionSnapshot,
  useWorkerProjectionOwners,
  useWorkerProjectionVersion,
} from './workerProjectionStore';
import {
  clearWorkerAttentionMany,
  markWorkerAttention,
} from '../lib/workerAttentionStore';

export interface WorkerAttentionRecord {
  workerId: string;
  leadSessionId: string;
  status: OrcaWorkerStatus;
  focused: boolean;
  /** 最新结构化回报的六态;dropped 表示 Lead 已收下、无需回复;null = 本轮无结构化回报。 */
  reportState: string | null;
}

export interface WorkerAttentionState {
  /** dropped 仍在压制本工作回合的 done（类 B 守卫：显式标记取代顺序推导）。 */
  droppedActive?: boolean;
  status: OrcaWorkerStatus;
  reportState: string | null;
}

export interface WorkerAttentionUpdates {
  toMark: string[];
  toClear: string[];
  toPrune: string[];
  nextStateByWorkerId: Map<string, WorkerAttentionState>;
}

export function computeWorkerAttentionUpdates(
  prevStateByWorkerId: ReadonlyMap<string, WorkerAttentionState>,
  currentWorkers: readonly WorkerAttentionRecord[],
  activeSessionId: string | undefined,
): WorkerAttentionUpdates {
  const currentWorkerIds = new Set<string>();
  const nextStateByWorkerId = new Map<string, WorkerAttentionState>();
  const toMark: string[] = [];
  const toClear: string[] = [];
  const toPrune: string[] = [];

  for (const worker of currentWorkers) {
    currentWorkerIds.add(worker.workerId);
    const prev = prevStateByWorkerId.get(worker.workerId);
    // 类 B 守卫（greptile 7ASlgg/7ASo5D 2026-12-07）：dropped 的压制窗口用显式
    // 轮次内标记维护，不再从上一次快照的 status 推导——到达顺序无关：
    // - dropped 到达置位；done 消费压制（标记保留，防同回合多帧 done 反复触发）；
    // - done 后重新开工（running）= 重启，清除——下次 done 正常点亮未读；
    // - 新结构化回报取代 dropped，清除。
    const restartAfterDropped =
      prev?.droppedActive === true && prev?.status === 'done' && worker.status === 'running';
    const supersededByNewReport =
      prev?.droppedActive === true
        && worker.reportState !== null
        && worker.reportState !== 'dropped';
    const droppedActive =
      ((prev?.reportState !== 'dropped' && worker.reportState === 'dropped')
        || prev?.droppedActive === true)
        && !restartAfterDropped
        && !supersededByNewReport;

    nextStateByWorkerId.set(worker.workerId, {
      status: worker.status,
      reportState: worker.reportState,
      droppedActive,
    });

    // `done` persists until the result is viewed and acknowledged, so an initial
    // snapshot can safely restore unread attention after a late mount or reload.
    // dropped 回报(Lead 已收下、无需回复)到达即撤销未读标记:先到的 done 标记也要清,
    // 不依赖回报与投影的到达顺序。
    const isDropped = worker.reportState === 'dropped';
    const justDropped = isDropped && prev?.reportState !== 'dropped';
    if (justDropped) toClear.push(worker.workerId);
    const enteredDone = prev?.status !== 'done' && worker.status === 'done';
    // dropped 压制同一次工作回合的 done（到达顺序无关）；重启后的 done 由已清除的
    // droppedActive 放行，未读标记正常点亮。
    const droppedCoversThisDone = isDropped && droppedActive;
    const isViewed = worker.focused && worker.leadSessionId === activeSessionId;
    // 同一轮里后到的可行动结论取代 dropped:未读要重新点亮,否则最新结论得不到提示。
    // droppedActive 跨 null 投影携带历史:队列编辑使 dropped 报告失效时 reportState
    // 先清成 null、行的 done 不动,随后接替的 ready/blocked 若只认 prev.reportState
    // === 'dropped' 就永远点不亮。历史沿 droppedActive 走过 null,下一个非 progress
    // 报告到达时在此 re-arm。
    const supersededDropped = !isDropped
      // 双源：真实序列的帧带 droppedActive（跨 null 失效后仍保持历史）；
      // 跨快照恢复的投影只有 reportState。取代判定多源安全：仍要求当前帧是
      // 非 progress 非 null 的新报告，不会误亮。
      && (prev?.droppedActive === true || prev?.reportState === 'dropped')
      && worker.reportState !== null
      && worker.reportState !== 'progress';
    if (!isViewed && (supersededDropped || (enteredDone && !droppedCoversThisDone))) {
      toMark.push(worker.workerId);
    }
  }

  for (const workerId of prevStateByWorkerId.keys()) {
    if (!currentWorkerIds.has(workerId)) toPrune.push(workerId);
  }

  return { toMark, toClear, toPrune, nextStateByWorkerId };
}

export function useOrcaWorkerAttentionByLeadIds(
  rawLeadSessionIds: readonly string[],
  activeSessionId: string | undefined,
): void {
  const leadSessionKey = [...new Set(rawLeadSessionIds)].join('\0');
  const leadSessionIds = useMemo(
    () => (leadSessionKey ? leadSessionKey.split('\0') : []),
    [leadSessionKey],
  );
  useWorkerProjectionOwners(leadSessionIds);
  const projectionVersion = useWorkerProjectionVersion();
  const prevStateByWorkerIdRef = useRef<Map<string, WorkerAttentionState>>(new Map());

  useEffect(() => {
    if (leadSessionIds.length === 0) {
      clearWorkerAttentionMany(prevStateByWorkerIdRef.current.keys());
      prevStateByWorkerIdRef.current = new Map();
      return;
    }

    const currentWorkers = leadSessionIds
      .flatMap((leadSessionId) =>
        getWorkerProjectionSnapshot(leadSessionId).workers.map((worker): WorkerAttentionRecord => ({
          workerId: worker.workerId,
          leadSessionId,
          status: worker.status,
          focused: worker.focused,
          reportState: worker.reportState,
        })),
      );
    const updates = computeWorkerAttentionUpdates(
      prevStateByWorkerIdRef.current,
      currentWorkers,
      activeSessionId,
    );
    for (const workerId of updates.toMark) markWorkerAttention(workerId);
    clearWorkerAttentionMany([...updates.toClear, ...updates.toPrune]);
    prevStateByWorkerIdRef.current = updates.nextStateByWorkerId;
  }, [activeSessionId, leadSessionKey, projectionVersion]);
}

export function useOrcaWorkerAttentionWatcher(
  sessions: readonly Session[],
  activeSessionId: string | undefined,
): void {
  const leadSessionIds = useMemo(
    () => sessions.filter(isOrcaLeadSession).map((session) => session.id),
    [sessions],
  );
  useOrcaWorkerAttentionByLeadIds(leadSessionIds, activeSessionId);
}
