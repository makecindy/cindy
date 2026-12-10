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
});
