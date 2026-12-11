import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearCompletedSchedulerOwnedRunForNewActivity,
  clearSchedulerOwnedRun,
  clearCompletedSilencedRunForNewActivity,
  clearSilencedRun,
  clearSilentTurnArchivePending,
  getInflightSilencedSessionIdsSnapshot,
  getScheduleRunSessionAttentionBaseline,
  getSilencedRunSessionIdForAttentionFallback,
  isSessionTerminalNotificationOwnedByScheduler,
  isSessionDoneSilenced,
  markNextSessionTerminalNotificationOwnedByScheduler,
  markNextSessionDoneSilenced,
  markSilentTurnArchivePending,
  MARKER_TERMINAL_LINGER_MS,
  reconcileRunMarkers,
  rememberScheduleRunSessionAttentionBaseline,
  resetSilencedSessionDoneStoreForTests,
  restoreInflightRunMarkers,
  restoreRecentlyReadSilentMarkers,
  scheduleClearSchedulerOwnedRun,
  scheduleClearSilencedRun,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';

describe('silencedSessionDoneStore', () => {
  beforeEach(() => {
    resetSilencedSessionDoneStoreForTests();
  });

  it('suppresses every done transition while the run is still in flight', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');

    expect(isSessionDoneSilenced('session-1')).toBe(true);
    clearSilencedRun('run-1');
    expect(isSessionDoneSilenced('session-1')).toBe(false);
  });

  it('clears a silenced run after failure/defer without suppressing a later done', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');

    expect(clearSilencedRun('run-1')).toBe('session-1');
    expect(isSessionDoneSilenced('session-1')).toBe(false);
  });

  it('replaces older pending silence for the same session', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');
    markNextSessionDoneSilenced('run-2', 'session-1');

    expect(clearSilencedRun('run-1')).toBeUndefined();
    expect(getSilencedRunSessionIdForAttentionFallback('run-1')).toBeUndefined();
    expect(isSessionDoneSilenced('session-1')).toBe(true);
    expect(clearSilencedRun('run-2')).toBe('session-1');
  });

  it('lets multiple hook instances observe the same silenced done before cleanup', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');

    expect(isSessionDoneSilenced('session-1')).toBe(true);
    expect(isSessionDoneSilenced('session-1')).toBe(true);
    clearSilencedRun('run-1');
    expect(isSessionDoneSilenced('session-1')).toBe(false);
  });

  it('allows attention fallback only when the session had no prior attention', () => {
    markNextSessionDoneSilenced('run-1', 'session-1', false);
    markNextSessionDoneSilenced('run-2', 'session-2', true);

    expect(getSilencedRunSessionIdForAttentionFallback('run-1')).toBe('session-1');
    expect(getSilencedRunSessionIdForAttentionFallback('run-2')).toBeUndefined();
  });

  it('clears completed silenced markers when later activity starts', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');
    scheduleClearSilencedRun('run-1', 2000);

    clearCompletedSilencedRunForNewActivity('session-1');

    expect(isSessionDoneSilenced('session-1')).toBe(false);
  });

  it('does not clear an in-flight silenced run before completed linger starts', () => {
    markNextSessionDoneSilenced('run-1', 'session-1');

    clearCompletedSilencedRunForNewActivity('session-1');

    expect(isSessionDoneSilenced('session-1')).toBe(true);
  });

  it('tracks and clears run attention baselines', () => {
    rememberScheduleRunSessionAttentionBaseline('run-1', 'session-1', true);

    expect(getScheduleRunSessionAttentionBaseline('run-1')).toEqual({
      sessionId: 'session-1',
      hadSessionAttention: true,
    });
    expect(clearSilencedRun('run-1')).toBeUndefined();
    expect(getScheduleRunSessionAttentionBaseline('run-1')).toBeUndefined();
  });

  it('tracks scheduler notification ownership separately from full silence', () => {
    markNextSessionTerminalNotificationOwnedByScheduler('run-owned', 'session-owned');

    expect(isSessionDoneSilenced('session-owned')).toBe(false);
    expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(true);
    expect(clearSchedulerOwnedRun('run-owned')).toBe('session-owned');
    expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
  });

  it('clears completed scheduler ownership before a later ordinary turn', () => {
    markNextSessionTerminalNotificationOwnedByScheduler('run-owned', 'session-owned');
    scheduleClearSchedulerOwnedRun('run-owned', 2000);

    clearCompletedSchedulerOwnedRunForNewActivity('session-owned');

    expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
  });

  it('clears the attention baseline of a run replaced by a newer one', () => {
    rememberScheduleRunSessionAttentionBaseline('run-1', 'session-1', true);
    markNextSessionDoneSilenced('run-1', 'session-1', true);

    markNextSessionDoneSilenced('run-2', 'session-1', false);

    expect(getScheduleRunSessionAttentionBaseline('run-1')).toBeUndefined();
  });

  describe('multi-turn run (regression: silenced automation leaked a system push)', () => {
    it('keeps suppressing after an intermediate done and a resumed turn', () => {
      markNextSessionDoneSilenced('run-1', 'session-1');

      expect(isSessionDoneSilenced('session-1')).toBe(true);
      clearCompletedSilencedRunForNewActivity('session-1');
      expect(isSessionDoneSilenced('session-1')).toBe(true);
    });

    it('keeps scheduler notification ownership across the same multi-turn shape', () => {
      markNextSessionTerminalNotificationOwnedByScheduler('run-1', 'session-1');

      expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
      clearCompletedSchedulerOwnedRunForNewActivity('session-1');
      expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
    });
  });

  describe('reconciliation against authoritative run status', () => {
    it('lets terminal markers linger so a pending done transition still sees them', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-s', 'session-silenced');
        markNextSessionTerminalNotificationOwnedByScheduler('run-o', 'session-owned');

        reconcileRunMarkers(
          new Map([
            ['run-s', 'terminal' as const],
            ['run-o', 'terminal' as const],
          ]),
          new Set(),
        );

        expect(isSessionDoneSilenced('session-silenced')).toBe(true);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(true);

        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);

        expect(isSessionDoneSilenced('session-silenced')).toBe(false);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps markers whose run is still in flight, however long it runs', () => {
      markNextSessionDoneSilenced('run-s', 'session-silenced');
      markNextSessionTerminalNotificationOwnedByScheduler('run-o', 'session-owned');

      reconcileRunMarkers(
        new Map([
          ['run-s', 'running' as const],
          ['run-o', 'running' as const],
        ]),
        new Set(['run-s', 'run-o']),
      );

      expect(isSessionDoneSilenced('session-silenced')).toBe(true);
      expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(true);
    });

    it('keeps a marker for a self-deleting run that is gone from the DB but still in flight', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-self-delete', 'session-1');

        reconcileRunMarkers(new Map(), new Set(['run-self-delete']));
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS * 3);

        expect(isSessionDoneSilenced('session-1')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports needsRecheck when the DB says running but the engine does not', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-racing', 'session-1');

        const result = reconcileRunMarkers(
          new Map([['run-racing', 'running' as const]]),
          new Set(),
        );

        expect(result.needsRecheck).toBe(true);
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS * 3);
        expect(isSessionDoneSilenced('session-1')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not report needsRecheck when both reads agree', () => {
      markNextSessionDoneSilenced('run-live', 'session-1');
      markNextSessionTerminalNotificationOwnedByScheduler('run-done', 'session-2');

      const result = reconcileRunMarkers(
        new Map([
          ['run-live', 'running' as const],
          ['run-done', 'terminal' as const],
        ]),
        new Set(['run-live']),
      );

      expect(result.needsRecheck).toBe(false);
    });

    it('clears markers whose run no longer exists in the snapshot', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-deleted', 'session-silenced');
        markNextSessionTerminalNotificationOwnedByScheduler('run-gone', 'session-owned');

        reconcileRunMarkers(
          new Map([['some-live-run', 'running' as const]]),
          new Set(['some-live-run']),
        );
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);

        expect(isSessionDoneSilenced('session-silenced')).toBe(false);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reconciles absent runs even when the snapshot is legitimately empty', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-deleted', 'session-silenced');
        markNextSessionTerminalNotificationOwnedByScheduler('run-gone', 'session-owned');

        reconcileRunMarkers(new Map(), new Set());
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);

        expect(isSessionDoneSilenced('session-silenced')).toBe(false);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('defers to a pending completed linger instead of clearing early', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-s', 'session-silenced');
        markNextSessionTerminalNotificationOwnedByScheduler('run-o', 'session-owned');
        scheduleClearSilencedRun('run-s', 2000);
        scheduleClearSchedulerOwnedRun('run-o', 2000);

        reconcileRunMarkers(
          new Map([
            ['run-s', 'terminal' as const],
            ['run-o', 'terminal' as const],
          ]),
          new Set(),
        );
        expect(isSessionDoneSilenced('session-silenced')).toBe(true);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(true);

        vi.advanceTimersByTime(2001);
        expect(isSessionDoneSilenced('session-silenced')).toBe(false);
        expect(isSessionTerminalNotificationOwnedByScheduler('session-owned')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not reset an existing linger countdown', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-1', 'session-1');
        scheduleClearSilencedRun('run-1', 2000);
        vi.advanceTimersByTime(1500);
        scheduleClearSilencedRun('run-1', 2000);
        vi.advanceTimersByTime(501);
        expect(isSessionDoneSilenced('session-1')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores never-built silenced markers from inflight policies', () => {
      restoreInflightRunMarkers(
        [{ runId: 'run-live', sessionId: 'session-1', silenced: true }],
        () => false,
      );

      expect(isSessionDoneSilenced('session-1')).toBe(true);
      expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
    });

    it('drops a stale silenced marker when inflight policy says the run is no longer silent', () => {
      markNextSessionDoneSilenced('run-1', 'session-1');
      markNextSessionTerminalNotificationOwnedByScheduler('run-1', 'session-1');

      restoreInflightRunMarkers(
        [{ runId: 'run-1', sessionId: 'session-1', silenced: false }],
        () => false,
      );

      expect(isSessionDoneSilenced('session-1')).toBe(false);
      expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
    });

    it('cancels a mis-scheduled linger when the run is still in flight', () => {
      vi.useFakeTimers();
      try {
        markNextSessionDoneSilenced('run-1', 'session-1');
        scheduleClearSilencedRun('run-1', 2000);
        restoreInflightRunMarkers(
          [{ runId: 'run-1', sessionId: 'session-1', silenced: true }],
          () => false,
        );
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);
        expect(isSessionDoneSilenced('session-1')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores recently-read silent success only inside the linger window', () => {
      vi.useFakeTimers();
      try {
        const now = 10_000;
        restoreRecentlyReadSilentMarkers(
          [
            { runId: 'run-fresh', sessionId: 'session-fresh', status: 'success', readAt: now - 500 },
            { runId: 'run-old', sessionId: 'session-old', status: 'success', readAt: 1 },
          ],
          now,
          () => false,
        );

        expect(isSessionDoneSilenced('session-fresh')).toBe(true);
        expect(isSessionDoneSilenced('session-old')).toBe(false);

        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);
        expect(isSessionDoneSilenced('session-fresh')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves an unrelated session untouched', () => {
      markNextSessionDoneSilenced('run-a', 'session-a');
      markNextSessionDoneSilenced('run-b', 'session-b');

      vi.useFakeTimers();
      try {
        reconcileRunMarkers(
          new Map([
            ['run-a', 'terminal' as const],
            ['run-b', 'running' as const],
          ]),
          new Set(['run-b']),
        );
        vi.advanceTimersByTime(MARKER_TERMINAL_LINGER_MS + 1);

        expect(isSessionDoneSilenced('session-a')).toBe(false);
        expect(isSessionDoneSilenced('session-b')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('in-flight silenced session subscription', () => {
    it('tracks active silenced runs and drops them as soon as terminal linger starts without notifying for already-completed restorations', () => {
      vi.useFakeTimers();
      const listener = vi.fn();
      const unsubscribe = subscribeInflightSilencedSessionIds(listener);
      try {
        expect(getInflightSilencedSessionIdsSnapshot().size).toBe(0);

        markNextSessionDoneSilenced('run-1', 'session-1');
        expect(getInflightSilencedSessionIdsSnapshot().has('session-1')).toBe(true);
        expect(listener).toHaveBeenCalledTimes(1);

        scheduleClearSilencedRun('run-1', MARKER_TERMINAL_LINGER_MS);
        expect(getInflightSilencedSessionIdsSnapshot().has('session-1')).toBe(false);
        expect(isSessionDoneSilenced('session-1')).toBe(true);
        expect(listener).toHaveBeenCalledTimes(2);

        listener.mockClear();
        restoreRecentlyReadSilentMarkers(
          [{ runId: 'run-done', sessionId: 'session-done', status: 'success', readAt: 9_800 }],
          10_000,
          () => false,
        );
        expect(getInflightSilencedSessionIdsSnapshot().has('session-done')).toBe(false);
        expect(listener).not.toHaveBeenCalled();

        markNextSessionDoneSilenced('run-2', 'session-2');
        expect(getInflightSilencedSessionIdsSnapshot().has('session-2')).toBe(true);
        clearSilencedRun('run-2');
        expect(getInflightSilencedSessionIdsSnapshot().has('session-2')).toBe(false);

        markSilentTurnArchivePending('silent-turn-1', 5_000);
        expect(getInflightSilencedSessionIdsSnapshot().has('silent-turn-1')).toBe(true);
        clearCompletedSilencedRunForNewActivity('silent-turn-1');
        expect(getInflightSilencedSessionIdsSnapshot().has('silent-turn-1')).toBe(false);

        markSilentTurnArchivePending('silent-turn-2', 5_000);
        expect(getInflightSilencedSessionIdsSnapshot().has('silent-turn-2')).toBe(true);
        vi.advanceTimersByTime(5_000);
        expect(getInflightSilencedSessionIdsSnapshot().has('silent-turn-2')).toBe(false);
        clearSilentTurnArchivePending('silent-turn-2');
      } finally {
        unsubscribe();
        vi.useRealTimers();
      }
    });
  });
});
