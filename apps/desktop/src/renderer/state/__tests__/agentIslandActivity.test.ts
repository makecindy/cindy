// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';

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

    // Sub-second streaming ticks do not churn the recency map reference.
    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, lastActivityAtMs: 10_400, compactDetail: 'tick' } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current).toBe(first);
    expect(enabled.result.current.get('run-1')).toBe(10_000);

    // Progress >= 1s advances the timestamp.
    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'running', attention: false, lastActivityAtMs: 11_200, compactDetail: 'step 2' } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current.get('run-1')).toBe(11_200);

    // Transitioning out of running clears the ephemeral timestamp.
    act(() => {
      pushActivity?.([
        { sessionId: 'run-1', phase: 'needs-interaction', attention: true, lastActivityAtMs: 12_000 } as AgentIslandSessionActivity,
      ]);
    });
    expect(enabled.result.current.size).toBe(0);
  });
});
