import { describe, expect, it } from 'vitest';
import { shouldShowFailedScheduleNotice } from '@cindy/maker-shared/schedule-model';
import { projectScheduleSidebarIndex } from '@/features/scheduler/lib/projectScheduleSidebarIndex';
import type { ScheduleSidebarIndexRun } from '@/features/scheduler/lib/scheduleSidebarIndexRuns';
import { projectSidebarSessionActivity, resolveSidebarRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';

const failure: ScheduleSidebarIndexRun = {
  runId: 'failure', scheduleId: 'schedule', scheduleName: 'Check',
  scheduleStatus: 'active', sessionId: 'task', status: 'failed', firedAt: 1,
};
const success: ScheduleSidebarIndexRun = { ...failure, runId: 'success', status: 'success', firedAt: 2 };

function status(runs: ScheduleSidebarIndexRun[], liveError = false) {
  const info = projectScheduleSidebarIndex(runs).get('task')!;
  return {
    info,
    dot: resolveSidebarRightStatus(projectSidebarSessionActivity({
      sessionId: 'task', attentionKind: undefined,
      liveActivity: liveError ? { phase: 'error', attention: true } : undefined,
      isUrgentFromContext: info.hasUnreadFailedRun,
      hasAttentionNotification: info.hasUnreadRun,
      isRunning: false,
    })),
  };
}

describe('task status after schedule recovery', () => {
  it('keeps unread IDs in encounter order and array ownership local to the projected snapshot', () => {
    const rows = Object.freeze([
      Object.freeze({ ...success, runId: 'first', firedAt: 3 }),
      Object.freeze({ ...failure, runId: 'same-time-after-success', firedAt: 3 }),
      Object.freeze({ ...success, runId: 'other', sessionId: 'other-task' }),
      Object.freeze({ ...success, runId: 'last-unread', scheduleId: 'separate', firedAt: 2 }),
      Object.freeze({ ...success, runId: 'already-read', scheduleId: 'separate', readAt: 100 }),
    ]);
    const a = projectScheduleSidebarIndex(rows);
    const b = projectScheduleSidebarIndex(rows);
    expect(a).toEqual(b);
    expect(a.get('task')?.unreadRunIds).toEqual(['first', 'same-time-after-success', 'last-unread']);
    expect(a.get('task')?.unreadFailedRunIds).toEqual(['same-time-after-success']);
    a.get('task')?.unreadRunIds.push('caller mutation');
    a.get('task')?.unreadFailedRunIds.pop();
    expect(b.get('task')?.unreadRunIds).toEqual(['first', 'same-time-after-success', 'last-unread']);
    expect(b.get('task')?.unreadFailedRunIds).toEqual(['same-time-after-success']);
    expect(a.get('other-task')?.unreadRunIds).toEqual(['other']);
  });

  it.each([false, true])('retires an old failure after success, independent of arrival order (reversed=%s)', (reversed) => {
    const rows = [failure, success];
    const { info, dot } = status(reversed ? rows.reverse() : rows);
    expect(info.latestFailedRun).toBeUndefined();
    expect(dot).toBe('done');
    expect(info.unreadRunIds).toEqual(['success']);
    expect(info.unreadFailedRunIds).toEqual([]);
    expect(info.latestUnreadFailedRunId).toBeUndefined();
  });

  it('does not turn recovered unread history into a new completion badge after the success was read', () => {
    const { info, dot } = status([failure, { ...success, readAt: 3 }]);
    expect(info.hasUnreadRun).toBe(false);
    expect(dot).toBe('time');
  });

  it('omits a quiet precheck from the task banner and retains an earlier execution failure', () => {
    const quiet: ScheduleSidebarIndexRun = {
      ...failure, runId: 'quiet', firedAt: 2, readAt: 3, preRunBlocked: true, preRunTransientQuiet: true,
    };
    expect(status([quiet]).info.hasFailedRun).toBe(false);
    expect(status([quiet]).info.latestFailedRun).toBeUndefined();
    expect(status([failure, quiet]).info.latestFailedRun?.runId).toBe(failure.runId);
  });

  it('honors host recovery even when the successful run is absent from the lightweight snapshot', () => {
    expect(status([{ ...failure, failureRecovered: true }]).dot).toBe('time');
  });

  it('keeps real failures red: no recovery, another schedule success, and a new failure after success', () => {
    for (const rows of [[failure], [failure, { ...success, scheduleId: 'other' }],
      [failure, success, { ...failure, runId: 'new-failure', firedAt: 3 }]]) {
      expect(status(rows).dot).toBe('error');
    }
  });

  it('does not clear the actual task error when its background schedule recovers', () => {
    expect(status([failure, success], true).dot).toBe('error');
  });

  it('propagates expired scheduleStatus onto latestFailedRun so newer clean turns retire the notice', () => {
    const expiredRun: ScheduleSidebarIndexRun = {
      ...failure,
      scheduleStatus: 'expired',
      firedAt: 100,
      finishedAt: 200,
      readAt: 201,
      errorMsg: 'schedule route unavailable: Antigravity 当前没有开放这个模型。请重新选择模型。',
    };
    const { info } = status([expiredRun]);
    expect(info.latestFailedRun?.scheduleStatus).toBe('expired');
    const baseNotice = {
      latestFailedRun: info.latestFailedRun,
      readOnly: false, tailError: false, interrupted: false, continuationPending: false,
      error: false, credentialWait: false, streaming: false, running: false,
    };
    expect(shouldShowFailedScheduleNotice({ ...baseNotice, activeTurnStartedAt: 50, lastTurnEndedAt: 90 })).toBe(true);
    expect(shouldShowFailedScheduleNotice({ ...baseNotice, activeTurnStartedAt: 205, lastTurnEndedAt: 290 })).toBe(false);
  });
});
