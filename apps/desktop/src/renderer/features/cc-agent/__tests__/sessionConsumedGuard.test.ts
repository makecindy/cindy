// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as pendingHandoff from '@/state/pendingFirstMessage';
import { useSessionConsumedGuard } from '../CCAgentSessionView';

const goal = {
  objective: 'ship it',
  limits: { maxTurns: null, budgetTokens: null, noProgressLimit: null },
};

type GuardedConsumerProps = { sessionId: string; historyLoaded: boolean };

function renderGuardedConsumer(initialProps: GuardedConsumerProps) {
  const consumed: string[] = [];
  const view = renderHook(
    (props: GuardedConsumerProps) => {
      const consumedRef = useSessionConsumedGuard(props.sessionId);
      useEffect(() => {
        if (!props.historyLoaded || consumedRef.current) return;
        if (!pendingHandoff.consumePendingGoal(props.sessionId)) return;
        consumedRef.current = true;
        consumed.push(props.sessionId);
      }, [props.historyLoaded, props.sessionId]);
    },
    { initialProps },
  );
  return { ...view, consumed };
}

describe('useSessionConsumedGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pendingHandoff.__clearAllForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    pendingHandoff.__clearAllForTest();
  });

  it('切到历史已加载的会话时,上一会话的已消费标记不挡新会话的 pending goal', () => {
    pendingHandoff.setPendingGoal('a', goal);
    const { rerender, consumed } = renderGuardedConsumer({ sessionId: 'a', historyLoaded: false });
    expect(consumed).toEqual([]);

    rerender({ sessionId: 'a', historyLoaded: true });
    expect(consumed).toEqual(['a']);

    pendingHandoff.setPendingGoal('b', goal);
    rerender({ sessionId: 'b', historyLoaded: true });
    expect(consumed).toEqual(['a', 'b']);
  });

  it('同一会话只消费一次,离开再回来守卫才重新放行', () => {
    pendingHandoff.setPendingGoal('a', goal);
    const { rerender, consumed } = renderGuardedConsumer({ sessionId: 'a', historyLoaded: true });
    expect(consumed).toEqual(['a']);

    pendingHandoff.setPendingGoal('a', goal);
    rerender({ sessionId: 'a', historyLoaded: false });
    rerender({ sessionId: 'a', historyLoaded: true });
    expect(consumed).toEqual(['a']);

    rerender({ sessionId: 'b', historyLoaded: true });
    rerender({ sessionId: 'a', historyLoaded: true });
    expect(consumed).toEqual(['a', 'a']);
  });
});
