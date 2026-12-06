import { describe, expect, it, vi } from 'vitest';
import type { OrcaWorkerStatus } from '../../../../../shared/orca-worker-status';

vi.mock('../workerProjectionStore', () => ({
  getWorkerProjectionSnapshot: () => ({ workers: [] }),
  useWorkerProjectionOwners: () => undefined,
  useWorkerProjectionVersion: () => 0,
}));

import {
  computeWorkerAttentionUpdates,
  type WorkerAttentionRecord,
  type WorkerAttentionState,
} from '../useOrcaWorkerAttentionWatcher';

const LEAD_ID = 'lead-1';
const WORKER_ID = 'worker-1';
const OTHER_WORKER_ID = 'worker-2';

function worker(
  workerId: string,
  status: OrcaWorkerStatus,
  opts: { focused?: boolean; reportState?: string | null } = {},
): WorkerAttentionRecord {
  return {
    workerId,
    leadSessionId: LEAD_ID,
    status,
    focused: opts.focused ?? false,
    reportState: opts.reportState ?? null,
  };
}

function states(
  ...entries: Array<
    [workerId: string, status: OrcaWorkerStatus, reportState?: string | null]
  >
): Map<string, WorkerAttentionState> {
  return new Map(
    entries.map(([workerId, status, reportState]) => [
      workerId,
      { status, reportState: reportState ?? null },
    ]),
  );
}

describe('computeWorkerAttentionUpdates', () => {
  it('marks attention on running to done transition', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running']),
      [worker(WORKER_ID, 'done')],
      LEAD_ID,
    );

    expect(result.toMark).toEqual([WORKER_ID]);
  });

  // 类 B 守卫（greptile 7ASlgg/7ASo5D 2026-12-07）：dropped 的压制窗口是显式
  // 轮次内标记，与到达顺序无关——同回合的 done 被压制，重启后的 done 正常点亮。
  it('suppresses the same-round done after running→dropped regardless of arrival order', () => {
    const first = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running']),
      [worker(WORKER_ID, 'running', { reportState: 'dropped' })],
      LEAD_ID,
    );
    const second = computeWorkerAttentionUpdates(
      first.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      LEAD_ID,
    );

    expect(second.toMark).toEqual([]);
    expect(second.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBe(true);
  });

  it('marks a done after a restart following a dropped round', () => {
    const dropped = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running']),
      [worker(WORKER_ID, 'running', { reportState: 'dropped' })],
      LEAD_ID,
    );
    const settled = computeWorkerAttentionUpdates(
      dropped.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      LEAD_ID,
    );
    const restarted = computeWorkerAttentionUpdates(
      settled.nextStateByWorkerId,
      [worker(WORKER_ID, 'running')],
      LEAD_ID,
    );
    const doneAgain = computeWorkerAttentionUpdates(
      restarted.nextStateByWorkerId,
      [worker(WORKER_ID, 'done')],
      LEAD_ID,
    );

    expect(doneAgain.toMark).toEqual([WORKER_ID]);
    expect(doneAgain.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBeFalsy();
  });

  it('marks attention for first observed done status so remount can restore unread state', () => {
    const result = computeWorkerAttentionUpdates(
      new Map(),
      [worker(WORKER_ID, 'done')],
      LEAD_ID,
    );

    expect(result.toMark).toEqual([WORKER_ID]);
  });

  it('marks multiple first-observed done workers independently', () => {
    const result = computeWorkerAttentionUpdates(
      new Map(),
      [
        worker(WORKER_ID, 'done'),
        worker(OTHER_WORKER_ID, 'done'),
        worker('worker-3', 'idle'),
      ],
      LEAD_ID,
    );

    expect(result.toMark).toEqual([WORKER_ID, OTHER_WORKER_ID]);
  });

  it('marks again when a read worker runs new work and finishes again', () => {
    const running = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done']),
      [worker(WORKER_ID, 'running')],
      LEAD_ID,
    );
    const doneAgain = computeWorkerAttentionUpdates(
      running.nextStateByWorkerId,
      [worker(WORKER_ID, 'done')],
      LEAD_ID,
    );

    expect(doneAgain.toMark).toEqual([WORKER_ID]);
  });

  it('keeps unread completion attention when the worker starts new work', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done']),
      [worker(WORKER_ID, 'idle')],
      undefined,
    );

    expect(result.toPrune).not.toContain(WORKER_ID);
  });

  it('does not mark when the focused worker finishes in the active lead', () => {
    const result = computeWorkerAttentionUpdates(
      new Map(),
      [worker(WORKER_ID, 'done', { focused: true })],
      LEAD_ID,
    );

    expect(result.toMark).toEqual([]);
  });

  it('does not re-mark when switching away and back without a status change', () => {
    const prev = states([WORKER_ID, 'done']);

    const away = computeWorkerAttentionUpdates(prev, [worker(WORKER_ID, 'done')], undefined);
    const back = computeWorkerAttentionUpdates(
      away.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { focused: true })],
      LEAD_ID,
    );

    expect(away.toMark).toEqual([]);
    expect(back.toMark).toEqual([]);
  });

  it('prunes workers that no longer exist', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done'], [OTHER_WORKER_ID, 'idle']),
      [worker(OTHER_WORKER_ID, 'idle')],
      LEAD_ID,
    );

    expect(result.toPrune).toEqual([WORKER_ID]);
    expect(result.nextStateByWorkerId.has(WORKER_ID)).toBe(false);
  });

  it('clears the unread mark once a dropped conclusion arrives', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done']),
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );

    expect(result.toMark).toEqual([]);
    expect(result.toClear).toEqual([WORKER_ID]);
  });

  it('keeps a dropped conclusion quiet across recomputations', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done', 'dropped']),
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );

    expect(result.toMark).toEqual([]);
    expect(result.toClear).toEqual([]);
  });

  it('does not mark attention when dropped and done arrive in the same projection', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running']),
      [
        worker(WORKER_ID, 'done', { reportState: 'dropped' }),
        worker(OTHER_WORKER_ID, 'done'),
      ],
      undefined,
    );

    expect(result.toMark).toEqual([OTHER_WORKER_ID]);
    expect(result.toClear).toEqual([WORKER_ID]);
  });

  it('does not let a stale dropped report swallow the next round of done', () => {
    // dropped 已经清过一次标记,Worker 重新开工,本轮没有新的结构化回报:
    // 投影里仍然是上一轮的 dropped,但这次 done 属于新一轮,必须重新标未读。
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running', 'dropped']),
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );

    expect(result.toMark).toEqual([WORKER_ID]);
    expect(result.toClear).toEqual([]);
  });

  it('re-lights attention when a later actionable report supersedes dropped', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done', 'dropped']),
      [worker(WORKER_ID, 'done', { reportState: 'ready' })],
      undefined,
    );

    expect(result.toMark).toEqual([WORKER_ID]);
    expect(result.toClear).toEqual([]);
  });

  it('stays quiet when progress telemetry supersedes dropped', () => {
    const result = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done', 'dropped']),
      [worker(WORKER_ID, 'done', { reportState: 'progress' })],
      undefined,
    );

    expect(result.toMark).toEqual([]);
  });

  // 类级守卫（codex 4817055234 2026-12-07）：dropped 生命周期全边矩阵——
  // 出现/被取代/失效为 null（队列编辑）/重启，每条边后的下一个非 progress
  // 结论必须可预期地点亮或保持压制，防止下一条边再漏。
  it('re-arms attention across a null projection after a dropped report is invalidated', () => {
    const dropped = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done']),
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );
    expect(dropped.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBe(true);

    // 失效清掉 latest_report 但行的 done 不动；droppedActive 历史必须跨过 null。
    const invalidated = computeWorkerAttentionUpdates(
      dropped.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: null })],
      undefined,
    );
    expect(invalidated.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBe(true);
    expect(invalidated.toMark).toEqual([]);

    const replacement = computeWorkerAttentionUpdates(
      invalidated.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'ready' })],
      undefined,
    );

    expect(replacement.toMark).toEqual([WORKER_ID]);
    expect(replacement.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBeFalsy();
  });

  it('keeps the invalidation quiet for progress and re-dropped replacements', () => {
    const dropped = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'done']),
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );
    const invalidated = computeWorkerAttentionUpdates(
      dropped.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: null })],
      undefined,
    );

    const progress = computeWorkerAttentionUpdates(
      invalidated.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'progress' })],
      undefined,
    );
    expect(progress.toMark).toEqual([]);

    const reDropped = computeWorkerAttentionUpdates(
      invalidated.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'dropped' })],
      undefined,
    );
    expect(reDropped.toMark).toEqual([]);
    expect(reDropped.toClear).toEqual([WORKER_ID]);
    expect(reDropped.nextStateByWorkerId.get(WORKER_ID)?.droppedActive).toBe(true);
  });

  it('marks the replacement after a stale-terminal running row restart (turn-start clear)', () => {
    // 服务端 4817055231：终态被拒后行仍 running，新轮启动清屏 → null 投影 →
    // 新轮 ready 结论必须点亮（端到端序列）。
    const dropped = computeWorkerAttentionUpdates(
      states([WORKER_ID, 'running']),
      [worker(WORKER_ID, 'running', { reportState: 'dropped' })],
      undefined,
    );
    const cleared = computeWorkerAttentionUpdates(
      dropped.nextStateByWorkerId,
      [worker(WORKER_ID, 'running', { reportState: null })],
      undefined,
    );
    const nextRound = computeWorkerAttentionUpdates(
      cleared.nextStateByWorkerId,
      [worker(WORKER_ID, 'done', { reportState: 'ready' })],
      undefined,
    );

    expect(nextRound.toMark).toEqual([WORKER_ID]);
  });
});
