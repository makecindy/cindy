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
});
