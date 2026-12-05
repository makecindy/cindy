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
    nextStateByWorkerId.set(worker.workerId, {
      status: worker.status,
      reportState: worker.reportState,
    });

    const prev = prevStateByWorkerId.get(worker.workerId);
    // `done` persists until the result is viewed and acknowledged, so an initial
    // snapshot can safely restore unread attention after a late mount or reload.
    // dropped 回报(Lead 已收下、无需回复)到达即撤销未读标记:先到的 done 标记也要清,
    // 不依赖回报与投影的到达顺序。
    const isDropped = worker.reportState === 'dropped';
    const justDropped = isDropped && prev?.reportState !== 'dropped';
    if (justDropped) toClear.push(worker.workerId);
    const enteredDone = prev?.status !== 'done' && worker.status === 'done';
    // dropped 只压制与它同期的那次 done;它不是永久静音——Worker 重新开工后再次
    // done(本轮没有新的结构化回报)时,残留的 dropped 不能继续吞掉未读标记。
    const droppedCoversThisDone = isDropped && (justDropped || prev?.status === 'done');
    const isViewed = worker.focused && worker.leadSessionId === activeSessionId;
    // 同一轮里后到的可行动结论取代 dropped:未读要重新点亮,否则最新结论得不到提示。
    const supersededDropped = !isDropped
      && prev?.reportState === 'dropped'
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
