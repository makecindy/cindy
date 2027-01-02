// @vitest-environment jsdom
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ownerKey, unreadSnapshot } from '@/lib/unreadSnapshot';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, useEffect, type PropsWithChildren } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SchedulerEvent } from '@cindy/maker-scheduler';

import {
  reconcileAutomationScheduleSessionIndex,
  resetAutomationScheduleOptimisticUnreadForTests,
  resetAutomationSchedulePublishedIndexForTests,
  useAutomationScheduleSessionIndex,
  usePublishedAutomationScheduleSessionIndex,
} from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { ScheduleSessionIndexOwner } from '@/features/scheduler/components/ScheduleSessionIndexOwner';
import { markScheduleRunsReadAndSync } from '@/features/scheduler/lib/scheduleRunReadSync';
import {
  addSessionAttention,
  clearSessionAttentionMany,
  hasSessionAttention,
} from '@/lib/sessionAttentionStore';
import {
  isSessionTerminalNotificationOwnedByScheduler,
  isSessionDoneSilenced,
  MARKER_TERMINAL_LINGER_MS,
  markNextSessionDoneSilenced,
  markNextSessionTerminalNotificationOwnedByScheduler,
  resetSilencedSessionDoneStoreForTests,
} from '@/lib/silencedSessionDoneStore';

let scheduleEventListener: ((event: SchedulerEvent) => void) | null = null;

beforeEach(() => {
  scheduleEventListener = null;
  resetSilencedSessionDoneStoreForTests();
  resetAutomationScheduleOptimisticUnreadForTests();
  vi.stubGlobal('electronAPI', {
    maker: {
      schedule: {
        listSidebarIndexRuns: vi.fn().mockReturnValue(new Promise(() => undefined)),
        onEvent: vi.fn((listener: (event: SchedulerEvent) => void) => {
          scheduleEventListener = listener;
          return () => {
            scheduleEventListener = null;
          };
        }),
      },
    },
    notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
    notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  clearSessionAttentionMany(['session-1']);
  resetSilencedSessionDoneStoreForTests();
  resetAutomationScheduleOptimisticUnreadForTests();
  vi.unstubAllGlobals();
});

describe('useAutomationScheduleSessionIndex silence events', () => {
  it('reads the committed skipped timing and ignores an earlier index response', async () => {
    const previous = {
      runId: 'r-old', scheduleId: 'schedule-1', scheduleName: 'PR check',
      scheduleStatus: 'active', sessionId: 'session-1', status: 'success',
      firedAt: 100, nextFireAt: 200,
    };
    const olderRead = Promise.withResolvers<{ runs: Array<typeof previous> }>();
    const listSidebarIndexRuns = vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns);
    listSidebarIndexRuns
      .mockResolvedValueOnce({ runs: [previous] })
      .mockReturnValueOnce(olderRead.promise)
      .mockResolvedValueOnce({ runs: [{ ...previous, nextFireAt: 400 }] });
    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => expect(result.current.get('session-1')?.nextFireAt).toBe(200));

    act(() => scheduleEventListener?.({ type: 'changed', scheduleId: 'schedule-1' }));
    await act(async () => {
      scheduleEventListener?.({
        type: 'skipped', scheduleId: 'schedule-1', runId: 'r-skip', sessionId: '',
        lastFiredAt: 200, lastFinishedAt: 210, nextFireAt: 400,
      });
    });
    expect(result.current.get('session-1')?.nextFireAt).toBe(400);
    await act(async () => olderRead.resolve({ runs: [previous] }));
    expect(result.current.get('session-1')?.nextFireAt).toBe(400);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(3);
  });

  it('marks a bound scheduler session as owning its terminal notification', () => {
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
    });

    expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
  });

  it('registers silenced runs without clearing older session attention', () => {
    addSessionAttention('session-1');
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
        silenced: true,
      });
    });

    expect(hasSessionAttention('session-1')).toBe(true);
    expect(isSessionDoneSilenced('session-1')).toBe(true);
  });

  it('clears silenced done suppression when the run requests notification', () => {
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'notified',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
    });

    expect(isSessionDoneSilenced('session-1')).toBe(false);
    expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
  });

  it('clears only attention that could have been created by the silenced run fallback', () => {
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'silenced',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      addSessionAttention('session-1');
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
        silenced: true,
      });
    });

    expect(hasSessionAttention('session-1')).toBe(false);
  });

  it('uses completed sessionId when explicit runId silence had no early silenced event', () => {
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
        silenced: true,
      });
    });

    expect(isSessionDoneSilenced('session-1')).toBe(true);
  });

  it('does not clear older attention when completed supplies the first silenced sessionId', () => {
    addSessionAttention('session-1');
    renderHook(() => useAutomationScheduleSessionIndex());

    act(() => {
      scheduleEventListener?.({
        type: 'session-bound',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
      });
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-1',
        sessionId: 'session-1',
        silenced: true,
      });
    });

    expect(hasSessionAttention('session-1')).toBe(true);
    expect(isSessionDoneSilenced('session-1')).toBe(true);
  });
});

describe('useAutomationScheduleSessionIndex marker reconciliation', () => {
  function stubApiWithRuns(
    runs: unknown[],
    inflightRunIds: string[] = [],
    inflightPolicies: unknown[] = [],
  ): void {
    vi.stubGlobal('electronAPI', {
      maker: {
        schedule: {
          listSidebarIndexRuns: vi.fn().mockResolvedValue({
            runs,
            inflightRunIds,
            inflightPolicies,
          }),
          onEvent: vi.fn((listener: (event: SchedulerEvent) => void) => {
            scheduleEventListener = listener;
            return () => {
              scheduleEventListener = null;
            };
          }),
        },
      },
      notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
      notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
    });
  }

  function indexRun(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      runId: 'run-x',
      scheduleId: 'schedule-1',
      scheduleName: '定时任务',
      scheduleStatus: 'active',
      sessionId: 'session-1',
      status: 'running',
      readAt: 1,
      ...overrides,
    };
  }

  it('keeps old unread ids while the latest row wins session ownership', async () => {
    stubApiWithRuns([
      indexRun({
        runId: 'run-old-unread',
        scheduleId: 'schedule-old',
        scheduleName: '旧自动化',
        status: 'failed',
        readAt: undefined,
        firedAt: 10,
      }),
      indexRun({
        runId: 'run-latest',
        scheduleId: 'schedule-latest',
        scheduleName: '最新自动化',
        status: 'success',
        readAt: 20,
        firedAt: 20,
      }),
    ]);

    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(result.current.get('session-1')).toMatchObject({
        scheduleId: 'schedule-latest',
        scheduleName: '最新自动化',
        unreadRunIds: ['run-old-unread'],
        unreadFailedRunIds: ['run-old-unread'],
        latestUnreadFailedRunId: 'run-old-unread',
        hasFailedRun: true,
      });
    });
  });

  it('publishes failure history without mounting a sidebar in a task window', async () => {
    stubApiWithRuns([indexRun({ runId: 'aux-failure', status: 'failed', readAt: undefined })]);
    const { result } = renderHook(() => usePublishedAutomationScheduleSessionIndex(), {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(
          MemoryRouter,
          { initialEntries: ['/cc-agent/session-1'] },
          createElement(ScheduleSessionIndexOwner),
          children,
        ),
    });
    await waitFor(() =>
      expect(result.current.get('session-1')).toMatchObject({
        hasFailedRun: true,
        unreadFailedRunIds: ['aux-failure'],
      }),
    );
    expect(window.electronAPI.maker.schedule.listSidebarIndexRuns).toHaveBeenCalledTimes(1);
  });

  it('clears recovered failure urgency on completion without opening or marking the task read', async () => {
    const runs = [indexRun({ runId: 'failure', status: 'failed', readAt: undefined, firedAt: 10 })];
    stubApiWithRuns(runs);
    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => expect(result.current.get('session-1')?.hasUnreadFailedRun).toBe(true));

    runs.push(indexRun({ runId: 'success', status: 'success', readAt: undefined, firedAt: 20 }));
    await act(async () => {
      scheduleEventListener?.({ type: 'completed', scheduleId: 'schedule-1', runId: 'success', sessionId: 'session-1' });
    });
    await waitFor(() => expect(result.current.get('session-1')).toMatchObject({
      hasUnreadFailedRun: false, hasFailedRun: false, hasUnreadRun: true,
      unreadRunIds: ['success'], unreadFailedRunIds: [],
    }));
    expect(runs[0].readAt).toBeUndefined();
  });

  it('keeps a recovered warning cleared after reopening the task', async () => {
    stubApiWithRuns([
      indexRun({ runId: 'read-failure', status: 'failed', readAt: 30, firedAt: 10 }),
      indexRun({ runId: 'latest-success', status: 'success', readAt: 30, firedAt: 20 }),
    ]);
    const view = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(view.result.current.get('session-1')).toMatchObject({
        hasFailedRun: false,
        latestFailedRun: undefined,
        hasUnreadFailedRun: false,
        hasUnreadRun: false,
        unreadRunIds: [],
        unreadFailedRunIds: [],
      });
    });
    view.unmount();
    const reopened = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(reopened.result.current.get('session-1')).toMatchObject({
        hasFailedRun: false,
        hasUnreadFailedRun: false,
      });
    });
  });

  it('selects the latest failure independently of read state and snapshot row order', async () => {
    stubApiWithRuns([
      indexRun({ runId: 'read-z', status: 'interrupted', readAt: 30, firedAt: 20 }),
      indexRun({ runId: 'read-a', status: 'failed', readAt: 30, firedAt: 20 }),
      indexRun({ runId: 'older-unread', status: 'failed', readAt: undefined, firedAt: 10 }),
      indexRun({ runId: 'success', scheduleId: 'other-schedule', status: 'success', readAt: 30, firedAt: 25 }),
    ]);
    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() =>
      expect(result.current.get('session-1')).toMatchObject({
        latestFailedRun: { runId: 'read-z', firedAt: 20 },
        latestUnreadFailedRunId: 'older-unread',
      }),
    );
  });

  it('clears markers whose run already reached a terminal status', async () => {
    vi.useFakeTimers();
    try {
      stubApiWithRuns([indexRun({ runId: 'run-lost', status: 'success' })]);
      markNextSessionDoneSilenced('run-lost', 'session-1');
      markNextSessionTerminalNotificationOwnedByScheduler('run-lost', 'session-1');
      expect(isSessionDoneSilenced('session-1')).toBe(true);

      renderHook(() => useAutomationScheduleSessionIndex());
      await act(async () => {
        await Promise.resolve();
      });
      expect(isSessionDoneSilenced('session-1')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKER_TERMINAL_LINGER_MS + 1);
      });

      expect(isSessionDoneSilenced('session-1')).toBe(false);
      expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries the reconciliation after a failed refresh', async () => {
    vi.useFakeTimers();
    try {
      const listSidebarIndexRuns = vi
        .fn()
        .mockRejectedValueOnce(new Error('scheduler not ready'))
        .mockResolvedValue({
          runs: [indexRun({ runId: 'run-lost', status: 'success' })],
          inflightRunIds: [],
        });
      vi.stubGlobal('electronAPI', {
        maker: { schedule: { listSidebarIndexRuns, onEvent: vi.fn(() => () => undefined) } },
        notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
        notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
      });
      markNextSessionDoneSilenced('run-lost', 'session-1');

      renderHook(() => useAutomationScheduleSessionIndex());
      await act(async () => {
        await Promise.resolve();
      });
      expect(isSessionDoneSilenced('session-1')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKER_TERMINAL_LINGER_MS + 1);
      });

      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
      expect(isSessionDoneSilenced('session-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying past the backoff table while markers still await reconciliation', async () => {
    vi.useFakeTimers();
    try {
      const listSidebarIndexRuns = vi
        .fn()
        .mockRejectedValueOnce(new Error('e1'))
        .mockRejectedValueOnce(new Error('e2'))
        .mockRejectedValueOnce(new Error('e3'))
        .mockRejectedValueOnce(new Error('e4'))
        .mockResolvedValue({
          runs: [indexRun({ runId: 'run-lost', status: 'success' })],
          inflightRunIds: [],
        });
      vi.stubGlobal('electronAPI', {
        maker: { schedule: { listSidebarIndexRuns, onEvent: vi.fn(() => () => undefined) } },
        notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
        notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
      });
      markNextSessionDoneSilenced('run-lost', 'session-1');

      renderHook(() => useAutomationScheduleSessionIndex());
      await act(async () => {
        await Promise.resolve();
      });

      for (const delay of [2_000, 8_000, 30_000, 30_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }

      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKER_TERMINAL_LINGER_MS + 1);
      });

      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(5);
      expect(isSessionDoneSilenced('session-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps markers for a self-deleting run reported in-flight though absent from runs', async () => {
    vi.useFakeTimers();
    try {
      stubApiWithRuns([], ['run-self-delete']);
      markNextSessionDoneSilenced('run-self-delete', 'session-1');

      renderHook(() => useAutomationScheduleSessionIndex());
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKER_TERMINAL_LINGER_MS * 3);
      });

      expect(isSessionDoneSilenced('session-1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks by itself when the two reads disagree, then clears on the next round', async () => {
    vi.useFakeTimers();
    try {
      const listSidebarIndexRuns = vi
        .fn()
        .mockResolvedValueOnce({
          runs: [indexRun({ runId: 'run-racing', status: 'running' })],
          inflightRunIds: [],
        })
        .mockResolvedValue({
          runs: [indexRun({ runId: 'run-racing', status: 'success' })],
          inflightRunIds: [],
        });
      vi.stubGlobal('electronAPI', {
        maker: { schedule: { listSidebarIndexRuns, onEvent: vi.fn(() => () => undefined) } },
        notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
        notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
      });
      markNextSessionDoneSilenced('run-racing', 'session-1');

      renderHook(() => useAutomationScheduleSessionIndex());
      await act(async () => {
        await Promise.resolve();
      });
      expect(isSessionDoneSilenced('session-1')).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MARKER_TERMINAL_LINGER_MS + 1);
      });

      expect(listSidebarIndexRuns.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(isSessionDoneSilenced('session-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule any retry after the hook unmounts', async () => {
    vi.useFakeTimers();
    try {
      let rejectPending!: (err: Error) => void;
      const listSidebarIndexRuns = vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectPending = reject;
          }),
      );
      vi.stubGlobal('electronAPI', {
        maker: { schedule: { listSidebarIndexRuns, onEvent: vi.fn(() => () => undefined) } },
        notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
        notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
      });
      markNextSessionDoneSilenced('run-x', 'session-1');

      const { unmount } = renderHook(() => useAutomationScheduleSessionIndex());
      unmount();

      await act(async () => {
        rejectPending(new Error('scheduler not ready'));
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });

      expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps markers whose run is still in flight', async () => {
    stubApiWithRuns([indexRun({ runId: 'run-live', status: 'running' })], ['run-live']);
    markNextSessionDoneSilenced('run-live', 'session-1');

    renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(isSessionDoneSilenced('session-1')).toBe(true);
  });

  it('rebuilds never-built silenced markers from inflight policies', async () => {
    stubApiWithRuns(
      [],
      ['run-live'],
      [{ runId: 'run-live', sessionId: 'session-1', silenced: true }],
    );

    renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(isSessionDoneSilenced('session-1')).toBe(true);
    });
    expect(isSessionTerminalNotificationOwnedByScheduler('session-1')).toBe(true);
  });

  it('restores recently-read silent success from the sidebar snapshot', async () => {
    stubApiWithRuns([
      indexRun({
        runId: 'run-fresh',
        status: 'success',
        readAt: Date.now() - 500,
      }),
    ]);

    renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(isSessionDoneSilenced('session-1')).toBe(true);
    });
  });

  it('overlays optimistic unread and points done attention on a visible success', async () => {
    const oldRun = indexRun({
      runId: 'run-old',
      status: 'success',
      readAt: 20,
    });
    stubApiWithRuns([oldRun], [], []);
    vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)
      .mockResolvedValueOnce({
        runs: [oldRun],
        inflightRunIds: [],
        inflightPolicies: [],
      })
      .mockResolvedValue({
        runs: [
          oldRun,
          indexRun({
            runId: 'run-new',
            status: 'success',
            readAt: undefined,
            firedAt: 30,
          }),
        ],
        inflightRunIds: [],
        inflightPolicies: [],
      });

    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(result.current.get('session-1')).toBeTruthy();
    });

    act(() => {
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-new',
        sessionId: 'session-1',
      });
    });

    await waitFor(() => {
      expect(result.current.get('session-1')?.unreadRunIds).toContain('run-new');
    });
    expect(hasSessionAttention('session-1')).toBe(true);
  });

  it('drops optimistic unread when the snapshot no longer has that run and it is not in-flight', async () => {
    stubApiWithRuns([
      indexRun({
        runId: 'run-old',
        status: 'success',
        readAt: 20,
      }),
    ]);

    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(result.current.get('session-1')).toBeTruthy();
    });

    act(() => {
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-gone',
        sessionId: 'session-1',
      });
    });

    await waitFor(() => {
      expect(result.current.get('session-1')?.unreadRunIds ?? []).not.toContain('run-gone');
    });
  });

  it('does not point done attention for the session currently being viewed', async () => {
    stubApiWithRuns([
      indexRun({
        runId: 'run-old',
        status: 'success',
        readAt: 20,
      }),
    ]);

    const { result } = renderHook(() => useAutomationScheduleSessionIndex('session-1'));
    await waitFor(() => {
      expect(result.current.get('session-1')).toBeTruthy();
    });

    act(() => {
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-1',
        runId: 'run-new',
        sessionId: 'session-1',
      });
    });

    expect(hasSessionAttention('session-1')).toBe(false);
  });

  it('overlays failed unread without pointing done, and ignores aborted', async () => {
    const oldRun = indexRun({
      runId: 'run-old',
      status: 'success',
      readAt: 20,
    });
    const failedRun = indexRun({
      runId: 'run-failed',
      status: 'failed',
      readAt: undefined,
      firedAt: 40,
    });
    stubApiWithRuns([oldRun]);
    vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)
      .mockResolvedValueOnce({
        runs: [oldRun],
        inflightRunIds: [],
        inflightPolicies: [],
      })
      .mockResolvedValueOnce({
        runs: [oldRun],
        inflightRunIds: [],
        inflightPolicies: [],
      })
      .mockResolvedValue({
        runs: [oldRun, failedRun],
        inflightRunIds: [],
        inflightPolicies: [],
      });

    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => {
      expect(result.current.get('session-1')).toBeTruthy();
    });

    act(() => {
      scheduleEventListener?.({
        type: 'failed',
        scheduleId: 'schedule-1',
        runId: 'run-aborted',
        sessionId: 'session-1',
        error: 'aborted',
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.get('session-1')?.unreadFailedRunIds ?? []).not.toContain('run-aborted');
    expect(hasSessionAttention('session-1')).toBe(false);

    act(() => {
      scheduleEventListener?.({
        type: 'failed',
        scheduleId: 'schedule-1',
        runId: 'run-failed',
        sessionId: 'session-1',
        error: 'boom',
      });
    });

    await waitFor(() => {
      expect(result.current.get('session-1')?.unreadFailedRunIds).toContain('run-failed');
    });
    expect(hasSessionAttention('session-1')).toBe(false);
  });

  it('keeps silenced transient failed events out of unread/urgent state while showing latestFailedRun', async () => {
    const oldRun = indexRun({ runId: 'run-old', status: 'success', readAt: 100, firedAt: 100 });
    const quietFailedRun = indexRun({
      runId: 'run-rate-limit',
      status: 'failed',
      readAt: 200,
      firedAt: 200,
      failureKind: 'rate-limit',
      prCheckDiagnosis: { kind: 'rate-limit', device: 'Dash的Mac Studio', failures: 1, retryAt: 300 },
    });
    stubApiWithRuns([oldRun]);
    vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)
      .mockResolvedValueOnce({ runs: [oldRun], inflightRunIds: [], inflightPolicies: [] })
      .mockResolvedValue({ runs: [oldRun, quietFailedRun], inflightRunIds: [], inflightPolicies: [] });

    const { result } = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => expect(result.current.get('session-1')).toBeTruthy());

    act(() => {
      scheduleEventListener?.({
        type: 'failed',
        scheduleId: 'schedule-1',
        runId: 'run-rate-limit',
        sessionId: 'session-1',
        error: 'pre-run hook failed: rate limit',
        silenced: true,
      });
    });

    await waitFor(() => {
      expect(result.current.get('session-1')).toMatchObject({
        hasFailedRun: true,
        hasUnreadFailedRun: false,
        hasUnreadRun: false,
        unreadFailedRunIds: [],
        unreadRunIds: [],
        latestFailedRun: {
          runId: 'run-rate-limit',
          failureKind: 'rate-limit',
          prCheckDiagnosis: { kind: 'rate-limit', device: 'Dash的Mac Studio', failures: 1, retryAt: 300 },
        },
      });
    });
  });

  it('reuses unchanged entry and Map references across identical or partial refreshes', async () => {
    resetAutomationSchedulePublishedIndexForTests();
    const runA = indexRun({
      runId: 'run-a',
      scheduleId: 'schedule-a',
      sessionId: 'session-a',
      status: 'success',
      readAt: 100,
      firedAt: 100,
      nextFireAt: 1_000,
    });
    const runB = indexRun({
      runId: 'run-b',
      scheduleId: 'schedule-b',
      sessionId: 'session-b',
      status: 'failed',
      readAt: undefined,
      firedAt: 200,
      nextFireAt: 2_000,
      failureKind: 'rate-limit',
      prCheckDiagnosis: { kind: 'rate-limit', device: 'Studio', failures: 1, retryAt: 300 },
    });

    let currentRuns = [runA, runB];
    let currentInflightRunIds: string[] = [];
    const listSidebarIndexRuns = vi.fn(async () => ({
      runs: currentRuns.map((item) => structuredClone(item)),
      inflightRunIds: currentInflightRunIds,
      inflightPolicies: [],
    }));
    vi.stubGlobal('electronAPI', {
      maker: {
        schedule: {
          listSidebarIndexRuns,
          onEvent: vi.fn((listener: (event: SchedulerEvent) => void) => {
            scheduleEventListener = listener;
            return () => {
              scheduleEventListener = null;
            };
          }),
        },
      },
      notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
      notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
    });

    let publishedRenderCount = 0;
    const ownerHook = renderHook(() => useAutomationScheduleSessionIndex());
    const publishedHook = renderHook(() => {
      publishedRenderCount += 1;
      return usePublishedAutomationScheduleSessionIndex();
    });

    await waitFor(() => expect(ownerHook.result.current.size).toBe(2));
    const initialMap = ownerHook.result.current;
    const initialA = initialMap.get('session-a');
    const initialB = initialMap.get('session-b');
    expect(publishedHook.result.current).toBe(initialMap);
    const rendersAfterLoad = publishedRenderCount;

    await act(async () => {
      scheduleEventListener?.({ type: 'changed', scheduleId: 'schedule-a' });
    });
    await waitFor(() => expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2));
    expect(ownerHook.result.current).toBe(initialMap);
    expect(ownerHook.result.current.get('session-a')).toBe(initialA);
    expect(ownerHook.result.current.get('session-b')).toBe(initialB);
    expect(publishedRenderCount).toBe(rendersAfterLoad);

    currentRuns = [
      runA,
      {
        ...runB,
        prCheckDiagnosis: { kind: 'rate-limit', device: 'Studio', failures: 2, retryAt: 500 },
      },
    ];
    await act(async () => {
      scheduleEventListener?.({ type: 'changed', scheduleId: 'schedule-b' });
    });
    await waitFor(() =>
      expect(ownerHook.result.current.get('session-b')?.latestFailedRun?.prCheckDiagnosis?.retryAt).toBe(500),
    );
    expect(ownerHook.result.current).not.toBe(initialMap);
    expect(ownerHook.result.current.get('session-a')).toBe(initialA);
    expect(ownerHook.result.current.get('session-b')).not.toBe(initialB);
    expect(publishedHook.result.current).toBe(ownerHook.result.current);

    const prevMap = ownerHook.result.current;
    const reordered = new Map([
      ['session-b', structuredClone(prevMap.get('session-b')!)],
      ['session-a', structuredClone(prevMap.get('session-a')!)],
    ]);
    const reconciledReordered = reconcileAutomationScheduleSessionIndex(prevMap, reordered);
    expect(reconciledReordered).not.toBe(prevMap);
    expect(reconciledReordered.get('session-a')).toBe(initialA);
    expect(reconciledReordered.get('session-b')).toBe(prevMap.get('session-b'));

    const deletedOne = new Map([['session-a', structuredClone(prevMap.get('session-a')!)]]);
    const reconciledDeleted = reconcileAutomationScheduleSessionIndex(prevMap, deletedOne);
    expect(reconciledDeleted).not.toBe(prevMap);
    expect(reconciledDeleted.size).toBe(1);
    expect(reconciledDeleted.get('session-a')).toBe(initialA);

    const emptyPrev = new Map();
    expect(reconcileAutomationScheduleSessionIndex(emptyPrev, new Map())).toBe(emptyPrev);

    currentRuns = [runA];
    currentInflightRunIds = ['run-optimistic'];
    await act(async () => {
      scheduleEventListener?.({
        type: 'completed',
        scheduleId: 'schedule-a',
        runId: 'run-optimistic',
        sessionId: 'session-a',
      });
    });
    await waitFor(() =>
      expect(ownerHook.result.current.get('session-a')?.unreadRunIds).toContain('run-optimistic'),
    );
    const overlaidMap = ownerHook.result.current;
    const overlaidEntry = overlaidMap.get('session-a');
    await act(async () => {
      scheduleEventListener?.({ type: 'changed', scheduleId: 'schedule-a' });
    });
    await waitFor(() => expect(listSidebarIndexRuns).toHaveBeenCalledTimes(5));
    expect(ownerHook.result.current).toBe(overlaidMap);
    expect(ownerHook.result.current.get('session-a')).toBe(overlaidEntry);
  });

  it('does not spin a mark-read retry loop when markRunRead keeps failing', async () => {
    resetAutomationSchedulePublishedIndexForTests();
    const unreadRun = indexRun({
      runId: 'run-unread',
      scheduleId: 'schedule-1',
      sessionId: 'session-1',
      status: 'success',
      readAt: undefined,
      firedAt: 100,
    });
    const listSidebarIndexRuns = vi.fn(async () => ({
      runs: [structuredClone(unreadRun)],
      inflightRunIds: [],
      inflightPolicies: [],
    }));
    const markRunRead = vi.fn().mockRejectedValue(new Error('db busy'));
    vi.stubGlobal('electronAPI', {
      maker: {
        schedule: {
          listSidebarIndexRuns,
          markRunRead,
          onEvent: vi.fn((listener: (event: SchedulerEvent) => void) => {
            scheduleEventListener = listener;
            return () => {
              scheduleEventListener = null;
            };
          }),
        },
      },
      notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
      notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
    });

    renderHook(() => {
      const index = useAutomationScheduleSessionIndex('session-1');
      useEffect(() => {
        const ids = index.get('session-1')?.unreadRunIds ?? [];
        if (ids.length > 0) {
          void markScheduleRunsReadAndSync(ids);
        }
      }, [index]);
      return index;
    });

    await waitFor(() => expect(markRunRead).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2));
    await act(async () => {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
    });
    expect(markRunRead).toHaveBeenCalledTimes(1);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
  });

  it('skips setIndex dispatch completely on repeated unchanged refreshes', async () => {
    resetAutomationSchedulePublishedIndexForTests();
    const run = indexRun({
      runId: 'run-stable',
      scheduleId: 'schedule-stable',
      sessionId: 'session-1',
      status: 'success',
      readAt: 100,
      firedAt: 100,
    });
    const listSidebarIndexRuns = vi.fn(async () => ({
      runs: [structuredClone(run)],
      inflightRunIds: [],
      inflightPolicies: [],
    }));
    vi.stubGlobal('electronAPI', {
      maker: {
        schedule: {
          listSidebarIndexRuns,
          onEvent: vi.fn((listener: (event: SchedulerEvent) => void) => {
            scheduleEventListener = listener;
            return () => {
              scheduleEventListener = null;
            };
          }),
        },
      },
      notificationMarkSessionAttention: vi.fn().mockResolvedValue(undefined),
      notificationClearSessionAttention: vi.fn().mockResolvedValue(undefined),
    });

    let ownerRenders = 0;
    const { result } = renderHook(() => {
      ownerRenders += 1;
      return useAutomationScheduleSessionIndex();
    });
    await waitFor(() => expect(result.current.size).toBe(1));
    const rendersAfterInitial = ownerRenders;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let i = 0; i < 10; i += 1) {
        scheduleEventListener?.({ type: 'changed', scheduleId: 'schedule-stable' });
        await waitFor(() => expect(listSidebarIndexRuns).toHaveBeenCalledTimes(i + 2));
      }
      expect(ownerRenders).toBe(rendersAfterInitial);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

it('discards an old schedule response first observed after changing accounts', async () => {
  const prior = getDataOwnerGeneration();
  setDataOwnerGeneration('old');
  const oldRun = { runId: 'old', scheduleId: 'job', scheduleName: 'task',
    sessionId: 'session-1', status: 'success', firedAt: 100 };
  const pending = Promise.withResolvers<{ runs: Array<typeof oldRun> }>();
  vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ runs: [] });
  const hook = renderHook(() => useAutomationScheduleSessionIndex());
  try {
    await act(async () => { setDataOwnerGeneration('new'); });
    await act(async () => { pending.resolve({ runs: [oldRun] }); });
    expect(hook.result.current.size).toBe(0);
  } finally {
    hook.unmount();
    setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
  }
});

it('never reuses an identical published run across owner generations while unmounted', async () => {
  const prior = getDataOwnerGeneration();
  const run = { runId: 'shared', scheduleId: 'job', scheduleName: 'task',
    sessionId: 'session-1', status: 'success' as const, firedAt: 100 };
  vi.mocked(window.electronAPI.maker.schedule.listSidebarIndexRuns)
    .mockResolvedValue({ runs: [run] });
  try {
    setDataOwnerGeneration('old');
    const first = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => expect(first.result.current.has('session-1')).toBe(true));
    const old = first.result.current;
    first.unmount();
    setDataOwnerGeneration('new');
    const second = renderHook(() => useAutomationScheduleSessionIndex());
    await waitFor(() => expect(second.result.current.has('session-1')).toBe(true));
    expect(second.result.current).toEqual(old);
    expect(second.result.current).not.toBe(old);
    expect(unreadSnapshot(second.result.current).owner).toBe(ownerKey());
    second.unmount();
  } finally {
    resetAutomationSchedulePublishedIndexForTests();
    setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
  }
});
