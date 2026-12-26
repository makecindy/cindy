// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyAgentIslandEvent,
  applyAgentIslandUserPrompt,
  buildAllSessionActivitySnapshots,
  createAgentIslandState,
} from '../../../main/agent-island/state';
import { toSessionActivity } from '../../../main/agent-island/sessionActivitySnapshot';
import { SessionActivityRelay } from '../../../main/agent-island/sessionActivityRelay';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteRunningActivityAtByRow,
} from '../../features/device-link/remoteSessionActivityStore';
import { buildMainListEntries, sortSessionsForMainList } from '../../features/cc-agent/lib/mainListModel';
import type { ProjectNode } from '../../features/cc-agent/lib/projectGrouping';
import type { Session } from '@/lib/ccAgent.types';
import { buildRunningActivityAtByRow } from '../../features/cc-agent/lib/sidebarPriorityContext';

type ActivityListener = (list: AgentIslandSessionActivity[]) => void;

let pushActivity: ActivityListener | null = null;

function activity(
  sessionId: string,
  phase: AgentIslandSessionActivity['phase'],
): AgentIslandSessionActivity {
  return { sessionId, phase, attention: false } as AgentIslandSessionActivity;
}

describe('isSessionCompletionHeldByAgentIsland', () => {
  beforeEach(() => {
    vi.resetModules();
    pushActivity = null;
    Object.assign(window, {
      electronAPI: {
        agentIsland: {
          onSessionActivity: (cb: ActivityListener) => {
            pushActivity = cb;
            return () => undefined;
          },
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('follows the phase Main keeps for a session after its turn ended', async () => {
    const store = await import('../agentIslandActivity');
    store.ensureAgentIslandActivitySubscribed();

    pushActivity?.([activity('lead', 'running'), activity('done', 'completed')]);

    expect(store.isSessionCompletionHeldByAgentIsland('lead', false)).toBe(true);
    expect(store.isSessionCompletionHeldByAgentIsland('done', false)).toBe(false);
    expect(store.isSessionCompletionHeldByAgentIsland('unknown', false)).toBe(false);
  });

  it('does not hold a session whose own paused queue keeps the island running', async () => {
    const store = await import('../agentIslandActivity');
    store.ensureAgentIslandActivitySubscribed();

    pushActivity?.([activity('paused', 'running')]);

    expect(store.isSessionCompletionHeldByAgentIsland('paused', true)).toBe(false);
  });

  it('isolates attention and completed-session consumers from streaming detail updates', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const store = await import('../agentIslandActivity');
    const pages = ['a', 'b'].map(id => ({ id, source: 'plugin-page' as const }));
    let renders = 0;
    const sidebar = renderHook(() => {
      renders++;
      return [store.useUnreadPluginPageIds(pages), store.useAgentIslandActivity('a', 'completed')] as const;
    });
    const detail = renderHook(() => store.useAgentIslandActivity('a'));
    const initial = renders;
    act(() => pushActivity?.([activity('a', 'running')]));
    act(() => pushActivity?.([{ ...activity('a', 'running'), compactDetail: 'progress' }]));
    expect(detail.result.current?.compactDetail).toBe('progress');
    expect(renders).toBe(initial);
    const done = { ...activity('a', 'completed'), attention: true, completionToken: 'first' };
    act(() => pushActivity?.([done]));
    const ids = sidebar.result.current[0];
    expect([...ids]).toEqual(['a']);
    expect(sidebar.result.current[1]?.completionToken).toBe('first');
    act(() => pushActivity?.([{ ...done, completionToken: 'second', lastActivityAtMs: 2 }]));
    expect(sidebar.result.current[0]).toBe(ids);
    expect(sidebar.result.current[1]?.completionToken).toBe('second');
    act(() => pushActivity?.([{ ...activity('b', 'needs-interaction'), attention: true }]));
    expect([...sidebar.result.current[0]]).toEqual(['b']);
    expect(sidebar.result.current[1]).toBeNull();
    act(() => pushActivity?.([]));
    expect(sidebar.result.current[0]).toHaveLength(0);
  });

  it('retains unread plugin pages through row replacements and follows changes to source, order and membership', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const store = await import('../agentIslandActivity');
    const a = { id: 'a', source: 'plugin-page' as const };
    const b = { id: 'b', source: 'plugin-page' as const };
    const { result, rerender } = renderHook(
      (rows: Array<{ id: string; source?: 'plugin-page' }>) => store.useUnreadPluginPageIds(rows),
      { initialProps: [a, { id: 'b' }] },
    );
    act(() => pushActivity?.(['a', 'b'].map(id => ({ ...activity(id, 'completed'), attention: true }))));
    const first = result.current;
    expect(first).toEqual(['a']);
    rerender([{ ...a }, { id: 'b' }]);
    expect(result.current).toBe(first);
    rerender([a, b]);
    expect(result.current).toEqual(['a', 'b']);
    rerender([b, a]);
    expect(result.current).toEqual(['b', 'a']);
    rerender([b]);
    expect(result.current).toEqual(['b']);
    act(() => pushActivity?.([activity('b', 'completed')]));
    expect(result.current).toEqual([]);
  });

  it('rerenders a scoped activity consumer only when its own sessions change', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const store = await import('../agentIslandActivity');
    let renders = 0;
    const { result, rerender } = renderHook(
      (ids: readonly string[]) => {
        renders++;
        return store.useAgentIslandActivitiesFor(ids);
      },
      { initialProps: ['mine', 'lane'] as readonly string[] },
    );
    const empty = result.current;
    expect(empty.size).toBe(0);

    act(() => pushActivity?.([activity('other', 'running')]));
    act(() => pushActivity?.([{ ...activity('other', 'running'), compactDetail: 'next step' }]));
    expect(renders).toBe(1);
    expect(result.current).toBe(empty);

    act(() => pushActivity?.([activity('other', 'running'), activity('mine', 'running')]));
    expect(renders).toBe(2);
    const running = result.current;
    expect([...running.keys()]).toEqual(['mine']);

    act(() => pushActivity?.([{ ...activity('other', 'running'), compactDetail: 'later' }, activity('mine', 'running')]));
    expect(renders).toBe(2);
    expect(result.current).toBe(running);

    rerender(['mine', 'lane']);
    expect(result.current).toBe(running);

    act(() => pushActivity?.([activity('mine', 'running'), activity('lane', 'needs-interaction')]));
    expect([...result.current.keys()].sort()).toEqual(['lane', 'mine']);
    expect(result.current.get('mine')).toBe(running.get('mine'));

    rerender(['lane']);
    expect([...result.current.keys()]).toEqual(['lane']);
  });

  it('bounds rerenders while many running tasks stream progress and still delivers the latest progress', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const { renderHook, act } = await import('@testing-library/react');
      const store = await import('../agentIslandActivity');
      let renders = 0;
      const { result } = renderHook(() => {
        renders++;
        return store.useAgentIslandActivityMap();
      });
      const workers = Array.from({ length: 12 }, (_, index) => `worker-${index}`);
      const push = (step: number) => pushActivity?.(workers.map((id, index) => ({
        ...activity(id, 'running'),
        workingPhase: (step + index) % 2 === 0 ? 'thinking' as const : 'replying' as const,
        currentActionSummary: `step ${index === step % workers.length ? step : 0}`,
        lastActivityAtMs: 1_000_000 + step,
      })));
      act(() => push(0));
      const baseline = renders;

      for (let step = 1; step <= 100; step += 1) {
        act(() => {
          push(step);
          vi.advanceTimersByTime(20);
        });
      }
      act(() => vi.advanceTimersByTime(store.ACTIVITY_PROGRESS_NOTIFY_INTERVAL_MS));

      expect(renders - baseline).toBeLessThanOrEqual(2_000 / store.ACTIVITY_PROGRESS_NOTIFY_INTERVAL_MS + 1);
      expect(renders - baseline).toBeGreaterThan(0);
      expect(result.current.get('worker-0')?.lastActivityAtMs).toBe(1_000_100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers a state change immediately even while progress is waiting to be delivered', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const { renderHook, act } = await import('@testing-library/react');
      const store = await import('../agentIslandActivity');
      let renders = 0;
      const { result } = renderHook(() => {
        renders++;
        return store.useAgentIslandActivityMap();
      });
      act(() => pushActivity?.([activity('worker', 'running'), activity('other', 'running')]));
      act(() => pushActivity?.([{ ...activity('worker', 'running'), compactDetail: 'first' }, activity('other', 'running')]));
      act(() => pushActivity?.([{ ...activity('worker', 'running'), compactDetail: 'progress' }, activity('other', 'running')]));
      const beforeQuestion = renders;

      act(() => pushActivity?.([{ ...activity('worker', 'running'), compactDetail: 'progress' }, activity('other', 'needs-interaction')]));
      expect(renders).toBe(beforeQuestion + 1);
      expect(result.current.get('other')?.phase).toBe('needs-interaction');
      expect(result.current.get('worker')?.compactDetail).toBe('progress');

      act(() => vi.advanceTimersByTime(store.ACTIVITY_PROGRESS_NOTIFY_INTERVAL_MS * 2));
      expect(renders).toBe(beforeQuestion + 1);

      const finished = { ...activity('worker', 'completed'), attention: true, completionToken: 'first', lastActivityAtMs: 1 };
      act(() => pushActivity?.([finished]));
      act(() => pushActivity?.([{ ...finished, completionToken: 'second', lastActivityAtMs: 2 }]));
      expect(result.current.get('worker')?.completionToken).toBe('second');
      expect(renders).toBe(beforeQuestion + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps actionable waiting/error activity map stable across running updates and updates on waiting/error transitions', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const store = await import('../agentIslandActivity');
    const { result } = renderHook(() => store.useActionableAgentIslandActivities());

    expect(result.current.size).toBe(0);
    const initial = result.current;

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, currentActionSummary: 'Step 1' } as AgentIslandSessionActivity,
        { sessionId: 'stale-err', phase: 'error', attention: false } as AgentIslandSessionActivity,
      ]);
    });
    expect(result.current).toBe(initial);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, currentActionSummary: 'Step 2' } as AgentIslandSessionActivity,
        { sessionId: 'wait-1', phase: 'needs-interaction', attention: true } as AgentIslandSessionActivity,
        { sessionId: 'err-1', phase: 'error', attention: true } as AgentIslandSessionActivity,
      ]);
    });
    const withActionable = result.current;
    expect([...withActionable.keys()].sort()).toEqual(['err-1', 'wait-1']);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, currentActionSummary: 'Step 3' } as AgentIslandSessionActivity,
        { sessionId: 'wait-1', phase: 'needs-interaction', attention: true } as AgentIslandSessionActivity,
        { sessionId: 'err-1', phase: 'error', attention: true } as AgentIslandSessionActivity,
      ]);
    });
    expect(result.current).toBe(withActionable);

    act(() => {
      pushActivity?.([
        { sessionId: 'wait-1', phase: 'completed', attention: true } as AgentIslandSessionActivity,
        { sessionId: 'err-1', phase: 'error', attention: false } as AgentIslandSessionActivity,
      ]);
    });
    expect(result.current.size).toBe(0);
  });

  it('tracks throttled running lastActivityAtMs for running sessions and clears on terminal or stalled transitions', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const store = await import('../agentIslandActivity');
    const enabled = renderHook(() => store.useLocalRunningActivityAtMap(true));
    const disabled = renderHook(() => store.useLocalRunningActivityAtMap(false));

    expect(enabled.result.current.size).toBe(0);
    expect(disabled.result.current.size).toBe(0);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, lastActivityAtMs: 10_000 } as AgentIslandSessionActivity,
        { sessionId: 'done-1', phase: 'completed', attention: true, lastActivityAtMs: 20_000 } as AgentIslandSessionActivity,
      ]);
    });
    const first = enabled.result.current;
    expect(first.get('run-1')).toBe(10_000);
    expect(first.has('done-1')).toBe(false);
    expect(disabled.result.current.size).toBe(0);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, lastActivityAtMs: 10_400, compactDetail: 'tick' } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current).toBe(first);
    expect(enabled.result.current.get('run-1')).toBe(10_000);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, lastActivityAtMs: 11_200, compactDetail: 'step 2' } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current.get('run-1')).toBe(11_200);

    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'needs-interaction', attention: true, lastActivityAtMs: 12_000 } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current.size).toBe(0);
  });

  it('raises resumed tasks once and keeps rows and projects stable as local and remote progress alternates', async () => {
    const { act, renderHook } = await import('@testing-library/react');
    const { useSidebarRunningActivity } = await import('../../features/cc-agent/lib/sidebarPriorityContext');
    const remote = await import('../../features/device-link/remoteSessionActivityStore');
    const store = await import('../agentIslandActivity');
    const { result, rerender, unmount } = renderHook((enabled) => useSidebarRunningActivity(enabled), { initialProps: true });
    const localRun = (lastActivityAtMs: number, startedAtMs = 3_000) =>
      pushActivity?.([{ ...activity('same', 'running'), startedAtMs, lastActivityAtMs }]);
    const remoteRun = (lastActivityAtMs: number) =>
      remote.applyRemoteSessionActivity('dev', { sessionId: 'same', phase: 'running', lastActivityAtMs });
    const local = { id: 'same', updatedAt: new Date(1_000).toISOString() } as Session;
    const peer = { ...local, deviceLinkDeviceId: 'dev' };
    const idle = { id: 'idle', updatedAt: new Date(2_000).toISOString() } as Session;
    const sessions = [idle, local, peer];
    const projects = sessions.map(session => ({
      projectKey: session.deviceLinkDeviceId ?? session.id, sessions: [session],
    } as ProjectNode));
    const checkOrder = () => {
      const priorityContext = {
        runningSessionIds: new Set(['same']),
        remoteRunningRows: new Set(['dev:same']),
        attentionSessionIds: new Set<string>(),
        runningActivityAtByRow: result.current,
      };
      for (const sortBy of ['recency', 'priority'] as const) {
        expect(sortSessionsForMainList(sessions, sortBy, priorityContext)).toEqual([peer, local, idle]);
        const groups = buildMainListEntries({
          projects, dialogues: [], groupBy: 'project', groupDialogue: false, sortBy, manualProjectOrder: [], priorityContext,
        });
        expect(groups.map(entry => entry.kind === 'project' && entry.project.projectKey)).toEqual(['dev', 'same', 'idle']);
      }
    };
    act(() => {
      localRun(3_000);
      remoteRun(4_000);
    });
    const initial = result.current;
    checkOrder();
    for (const time of [5_000, 7_000, 9_000]) {
      act(() => localRun(time));
      checkOrder();
      act(() => remoteRun(time + 1_000));
      checkOrder();
    }
    expect(store.getLocalRunningActivityAtMap().get('same')).toBe(9_000);
    expect(remote.getRemoteRunningActivityAtByRow().get('dev:same')).toBe(10_000);
    expect(result.current).toBe(initial);
    rerender(false);
    expect(result.current).toBeUndefined();
    rerender(true);
    checkOrder();
    act(() => localRun(9_100, 9_100));
    expect(result.current?.get(':same')).toBe(9_100);
    act(() => {
      pushActivity?.([activity('same', 'needs-interaction')]);
      remote.removeRemoteSessionActivityForDevice('dev');
    });
    expect(result.current).toBeUndefined();
    act(() => {
      localRun(12_000);
      remoteRun(10_000);
    });
    expect(result.current?.get(':same')).toBe(12_000);
    expect(result.current?.get('dev:same')).toBe(10_000);
    unmount();
    remote.clearRemoteSessionActivity();
  });

  it('propagates contentful thinking progress from main producer through local and remote pipelines into recency sort', async () => {
    const store = await import('../agentIslandActivity');

    store.ensureAgentIslandActivitySubscribed();
    clearRemoteSessionActivity();
    const state = createAgentIslandState();
    const meta = { sessionId: 'think-run', agentKind: 'pi' as const };
    const startMs = Date.parse('2026-12-01T00:00:00.000Z');
    const idleMs = Date.parse('2026-12-02T00:00:00.000Z');
    const reasoningMs = Date.parse('2026-12-03T00:00:00.000Z');
    const relay = new SessionActivityRelay(
      (payload) => applyRemoteSessionActivity('dev-1', payload),
      { minIntervalMs: 0, now: () => reasoningMs },
    );

    try {
      applyAgentIslandUserPrompt(state, meta, 'Reason deeply', startMs);
      const initialActivities = buildAllSessionActivitySnapshots(state).map(toSessionActivity);
      pushActivity?.(initialActivities);
      relay.publish(initialActivities);

      expect(
        applyAgentIslandEvent(
          state,
          meta,
          { type: 'thinking', data: { stage: 'delta', text: 'evaluating tradeoffs' } },
          reasoningMs,
        ),
      ).toBe(true);
      const updatedActivities = buildAllSessionActivitySnapshots(state).map(toSessionActivity);
      pushActivity?.(updatedActivities);
      relay.publish(updatedActivities);

      const runningActivityAtByRow = buildRunningActivityAtByRow(
        store.getLocalRunningActivityAtMap(),
        getRemoteRunningActivityAtByRow(),
      );
      expect(runningActivityAtByRow?.get(':think-run')).toBe(reasoningMs);
      expect(runningActivityAtByRow?.get('dev-1:think-run')).toBe(reasoningMs);

      const localReasoning = {
        id: 'think-run',
        updatedAt: new Date(startMs).toISOString(),
        userSendAt: new Date(startMs).toISOString(),
      } as Parameters<typeof sortSessionsForMainList>[0][number];
      const localIdle = {
        id: 'newer-idle',
        updatedAt: new Date(idleMs).toISOString(),
        userSendAt: new Date(idleMs).toISOString(),
      } as Parameters<typeof sortSessionsForMainList>[0][number];
      expect(
        sortSessionsForMainList([localIdle, localReasoning], 'recency', {
          runningSessionIds: new Set(['think-run']),
          attentionSessionIds: new Set(),
          runningActivityAtByRow,
        }).map((s) => s.id),
      ).toEqual(['think-run', 'newer-idle']);

      const remoteReasoning = {
        id: 'think-run',
        deviceLinkDeviceId: 'dev-1',
        updatedAt: new Date(startMs).toISOString(),
        userSendAt: new Date(startMs).toISOString(),
      } as Parameters<typeof sortSessionsForMainList>[0][number];
      const remoteIdle = {
        id: 'remote-idle',
        deviceLinkDeviceId: 'dev-1',
        updatedAt: new Date(idleMs).toISOString(),
        userSendAt: new Date(idleMs).toISOString(),
      } as Parameters<typeof sortSessionsForMainList>[0][number];
      expect(
        sortSessionsForMainList([remoteIdle, remoteReasoning], 'recency', {
          runningSessionIds: new Set(),
          remoteRunningRows: new Set(['dev-1:think-run']),
          attentionSessionIds: new Set(),
          runningActivityAtByRow,
        }).map((s) => s.id),
      ).toEqual(['think-run', 'remote-idle']);
    } finally {
      relay.dispose();
      clearRemoteSessionActivity();
    }
  });
});
