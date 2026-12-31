import { describe, expect, it } from 'vitest';
import {
  isPatchableSkippedScheduleEvent,
  normalizeSchedulerEvent,
  projectScheduleEvent,
  shouldRefreshRunsForSchedule,
} from '../scheduleEvents.js';

describe('shared scheduler event projection', () => {
  it('normalizes desktop scheduler events and rejects malformed payloads', () => {
    expect(normalizeSchedulerEvent({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: 'chat-1' })).toEqual({
      type: 'completed',
      scheduleId: 's1',
      runId: 'r1',
      sessionId: 'chat-1',
    });
    expect(normalizeSchedulerEvent({ type: 'completed', scheduleId: 's1', runId: 'r1' })).toEqual({
      type: 'unknown',
      rawType: 'completed',
    });
    expect(normalizeSchedulerEvent({ type: 'session-bound', scheduleId: 's1', runId: 'r1', sessionId: '' })).toEqual({
      type: 'unknown',
      rawType: 'session-bound',
    });
    expect(normalizeSchedulerEvent({ type: 'future-event', scheduleId: 's1' })).toEqual({
      type: 'unknown',
      rawType: 'future-event',
    });
  });

  it('keeps manual fire timing and refreshes the schedule list when a start is reverted', () => {
    expect(projectScheduleEvent({
      type: 'fired', scheduleId: 's1', runId: 'r1', lastFiredAt: 20,
    })).toMatchObject({
      event: { type: 'fired', scheduleId: 's1', runId: 'r1', lastFiredAt: 20 },
      refresh: { scheduleList: true },
    });
    expect(normalizeSchedulerEvent({
      type: 'fired', scheduleId: 's1', runId: 'r1', lastFiredAt: Number.NaN,
    })).toEqual({ type: 'fired', scheduleId: 's1', runId: 'r1' });
    expect(projectScheduleEvent({
      type: 'deferred', scheduleId: 's1', runId: 'r1', revertedFire: { firedAt: 20, lastFiredAt: 10 },
    })).toMatchObject({
      event: { type: 'deferred', scheduleId: 's1', runId: 'r1', revertedFire: { firedAt: 20, lastFiredAt: 10 } },
      refresh: { scheduleList: true },
    });
    expect(projectScheduleEvent({
      type: 'deferred', scheduleId: 's1', runId: 'r1', revertedFire: { firedAt: 20 },
    })).toMatchObject({
      event: { type: 'deferred', scheduleId: 's1', runId: 'r1', revertedFire: { firedAt: 20 } },
      refresh: { scheduleList: true },
    });
    expect(normalizeSchedulerEvent({
      type: 'deferred', scheduleId: 's1', runId: 'r1', revertedFire: { firedAt: 20, lastFiredAt: Number.NaN },
    })).toEqual({ type: 'deferred', scheduleId: 's1', runId: 'r1' });
  });

  it('routes changed and ready events to schedule-list refreshes', () => {
    expect(projectScheduleEvent({ type: 'ready' }).refresh).toEqual({
      runRefresh: { mode: 'none' },
      scheduleList: true,
      sessionIndex: true,
      unreadSummary: false,
    });
    expect(projectScheduleEvent({ type: 'changed', scheduleId: 'sched-1' })).toMatchObject({
      event: { type: 'changed', scheduleId: 'sched-1' },
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: true,
        sessionIndex: true,
        unreadSummary: true,
      },
      unreadImpact: 'none',
    });
    expect(projectScheduleEvent({
      type: 'changed',
      scheduleId: 'sched-1',
      skippedRunId: 'run-compat-1',
    })).toMatchObject({
      event: { type: 'changed', scheduleId: 'sched-1', skippedRunId: 'run-compat-1' },
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: true,
        sessionIndex: true,
        unreadSummary: true,
      },
      unreadImpact: 'none',
    });
  });

  it('routes run lifecycle events to selected runs and session badges like desktop hooks', () => {
    expect(projectScheduleEvent({ type: 'fired', scheduleId: 'sched-1', runId: 'run-1' })).toMatchObject({
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: false,
      },
      runPatch: { scheduleId: 'sched-1', runId: 'run-1', sessionId: null, status: 'running' },
    });
    expect(projectScheduleEvent({
      type: 'completed',
      scheduleId: 'sched-1',
      runId: 'run-1',
      sessionId: 'chat-1',
    })).toMatchObject({
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      },
      runPatch: { sessionId: 'chat-1', status: 'terminal' },
      unreadImpact: 'may-increase',
    });
    expect(projectScheduleEvent({ type: 'deferred', scheduleId: 'sched-1', runId: 'run-1' }).runPatch.status).toBe('deferred');
  });

  it('projects optional failed sessionId without requiring it', () => {
    expect(normalizeSchedulerEvent({
      type: 'failed',
      scheduleId: 's1',
      runId: 'r1',
      error: 'boom',
    })).toEqual({
      type: 'failed',
      scheduleId: 's1',
      runId: 'r1',
      error: 'boom',
    });
    expect(normalizeSchedulerEvent({
      type: 'failed',
      scheduleId: 's1',
      runId: 'r1',
      error: 'boom',
      sessionId: 'chat-1',
    })).toEqual({
      type: 'failed',
      scheduleId: 's1',
      runId: 'r1',
      error: 'boom',
      sessionId: 'chat-1',
    });
    expect(projectScheduleEvent({
      type: 'failed',
      scheduleId: 'sched-1',
      runId: 'run-1',
      error: 'boom',
      sessionId: 'chat-1',
    }).runPatch.sessionId).toBe('chat-1');
    expect(projectScheduleEvent({
      type: 'failed',
      scheduleId: 'sched-1',
      runId: 'run-1',
      error: 'boom',
    }).runPatch.sessionId).toBeNull();
    expect(projectScheduleEvent({
      type: 'failed',
      scheduleId: 'sched-1',
      runId: 'run-quiet',
      error: 'pre-run hook failed: rate limit',
      sessionId: 'chat-1',
      silenced: true,
    })).toMatchObject({
      event: {
        type: 'failed',
        scheduleId: 'sched-1',
        runId: 'run-quiet',
        sessionId: 'chat-1',
        silenced: true,
      },
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: false,
      },
      unreadImpact: 'none',
    });
  });

  it('recognises the completion of a script-only run that has no session', () => {
    const projected = projectScheduleEvent({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: '' });
    expect(projected.event).toEqual({ type: 'completed', scheduleId: 's1', runId: 'r1', sessionId: '' });
    expect(projected.refresh).toMatchObject({ scheduleList: false, sessionIndex: true });
    expect(projected.runPatch).toEqual({ scheduleId: 's1', runId: 'r1', sessionId: null, status: 'terminal' });
  });

  it('routes skipped (pre-run hook) events without touching unread badges', () => {
    expect(normalizeSchedulerEvent({ type: 'skipped', scheduleId: 's1', runId: 'r1', sessionId: 'trace-1' })).toEqual({
      type: 'skipped',
      scheduleId: 's1',
      runId: 'r1',
      sessionId: 'trace-1',
    });
    expect(normalizeSchedulerEvent({ type: 'skipped', scheduleId: 's1', runId: 'r1', sessionId: '' })).toEqual({
      type: 'skipped',
      scheduleId: 's1',
      runId: 'r1',
      sessionId: '',
    });
    expect(projectScheduleEvent({
      type: 'skipped',
      scheduleId: 'sched-1',
      runId: 'run-1',
      sessionId: 'trace-1',
    })).toMatchObject({
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: false,
      },
      runPatch: { scheduleId: 'sched-1', runId: 'run-1', sessionId: 'trace-1', status: 'terminal' },
      unreadImpact: 'none',
    });
    expect(projectScheduleEvent({
      type: 'skipped',
      scheduleId: 'sched-1',
      runId: 'run-1',
      sessionId: '',
    })).toMatchObject({
      event: {
        type: 'skipped',
        scheduleId: 'sched-1',
        runId: 'run-1',
        sessionId: '',
      },
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: false,
      },
      runPatch: { scheduleId: 'sched-1', runId: 'run-1', sessionId: null, status: 'terminal' },
      unreadImpact: 'none',
    });
    const newHostSkipped = projectScheduleEvent({
      type: 'skipped',
      scheduleId: 'sched-1',
      runId: 'run-2',
      sessionId: '',
      lastFiredAt: 1000,
      lastFinishedAt: 1050,
      nextFireAt: 301050,
      preRunCheckSucceeded: true,
    });
    expect(isPatchableSkippedScheduleEvent(newHostSkipped.event)).toBe(true);
    expect(newHostSkipped).toMatchObject({
      event: {
        type: 'skipped',
        scheduleId: 'sched-1',
        runId: 'run-2',
        sessionId: '',
        lastFiredAt: 1000,
        lastFinishedAt: 1050,
        nextFireAt: 301050,
        preRunCheckSucceeded: true,
      },
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: false,
        unreadSummary: false,
      },
      runPatch: { scheduleId: 'sched-1', runId: 'run-2', sessionId: null, status: 'terminal' },
      unreadImpact: 'none',
    });
  });

  it('routes read events and unknown future events conservatively', () => {
    expect(projectScheduleEvent({ type: 'read', scheduleId: 'sched-1' })).toMatchObject({
      refresh: {
        runRefresh: { mode: 'schedule', scheduleId: 'sched-1' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      },
      unreadImpact: 'may-clear-schedule',
    });
    expect(projectScheduleEvent({ type: 'all-read' })).toMatchObject({
      refresh: {
        runRefresh: { mode: 'all' },
        scheduleList: false,
        sessionIndex: true,
        unreadSummary: true,
      },
      unreadImpact: 'clear-all',
    });
    expect(projectScheduleEvent({ type: 'future-event' }).refresh).toEqual({
      runRefresh: { mode: 'all' },
      scheduleList: true,
      sessionIndex: true,
      unreadSummary: true,
    });
  });

  it('treats desktop runtime-state diagnostics as a no-refresh event instead of unknown', () => {
    const payload = {
      type: 'runtime-state',
      snapshot: {
        schedulerInstanceId: 'sched-instance',
        inFlight: 1,
        slotsInUse: 1,
        maxConcurrentRuns: 8,
        inFlightRuns: [],
        waitingSchedules: [],
      },
    };
    expect(normalizeSchedulerEvent(payload)).toEqual({ type: 'runtime-state' });
    expect(normalizeSchedulerEvent({ type: 'runtime-state' })).toEqual({ type: 'runtime-state' });
    expect(projectScheduleEvent(payload)).toEqual({
      event: { type: 'runtime-state' },
      refresh: {
        runRefresh: { mode: 'none' },
        scheduleList: false,
        sessionIndex: false,
        unreadSummary: false,
      },
      runPatch: { scheduleId: null, runId: null, sessionId: null, status: 'unknown' },
      unreadImpact: 'none',
    });
  });

  it('treats silenced / notified reminder toggles as no-refresh events instead of unknown', () => {
    for (const type of ['silenced', 'notified'] as const) {
      const payload = { type, scheduleId: 'sched-1', runId: 'run-1', sessionId: 'chat-1' };
      expect(normalizeSchedulerEvent(payload)).toEqual({ type, scheduleId: 'sched-1', runId: 'run-1' });
      expect(projectScheduleEvent(payload).refresh).toEqual({
        runRefresh: { mode: 'none' },
        scheduleList: false,
        sessionIndex: false,
        unreadSummary: false,
      });
      expect(projectScheduleEvent(payload).unreadImpact).toBe('none');
    }
  });

  it('decides whether a selected schedule should refresh its run list', () => {
    expect(shouldRefreshRunsForSchedule({ mode: 'none' }, 'sched-1')).toBe(false);
    expect(shouldRefreshRunsForSchedule({ mode: 'all' }, 'sched-1')).toBe(true);
    expect(shouldRefreshRunsForSchedule({ mode: 'schedule', scheduleId: 'sched-1' }, 'sched-1')).toBe(true);
    expect(shouldRefreshRunsForSchedule({ mode: 'schedule', scheduleId: 'sched-2' }, 'sched-1')).toBe(false);
  });
});
