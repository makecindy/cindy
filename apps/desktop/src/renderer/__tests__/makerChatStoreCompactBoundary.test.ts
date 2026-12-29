import { describe, expect, it } from 'vitest';

import { EMPTY_SESSION_STATE, handleStatusUpdate, handleStreamEvent, type ChatMessage } from '@/lib/makerChatStore';

const SESSION_ID = 'compact-boundary-session';

function compactEvent(boundaryId: string) {
  return {
    sessionId: SESSION_ID,
    type: 'compact_boundary' as const,
    data: {
      boundaryId,
      trigger: 'auto' as const,
      preTokens: 100,
      postTokens: 20,
      durationMs: 50,
    },
  };
}

describe('handleStreamEvent compact boundary identity', () => {
  it('ignores a repeated boundary before it can finish newer streaming work', () => {
    const afterBoundary = handleStreamEvent(EMPTY_SESSION_STATE, compactEvent('boundary-1'));
    const streamingMessage: ChatMessage = {
      clientId: 'thinking-after-compact',
      role: 'thinking',
      content: '继续处理',
      isStreaming: true,
    };
    const withNewWork = {
      ...afterBoundary,
      messages: [...afterBoundary.messages, streamingMessage],
      streamingClientId: streamingMessage.clientId,
      isStreaming: true,
    };

    const replayed = handleStreamEvent(withNewWork, compactEvent('boundary-1'));

    expect(replayed).toBe(withNewWork);
    expect(
      replayed.messages.filter((message) => message.systemCardType === 'compact'),
    ).toHaveLength(1);
    expect(replayed.messages.at(-1)).toMatchObject({
      clientId: 'thinking-after-compact',
      isStreaming: true,
    });
    expect(replayed.streamingClientId).toBe('thinking-after-compact');
  });

  it('keeps distinct compact boundaries and finishes work before the new one', () => {
    const afterFirst = handleStreamEvent(EMPTY_SESSION_STATE, compactEvent('boundary-1'));
    const withNewWork = {
      ...afterFirst,
      messages: [
        ...afterFirst.messages,
        {
          clientId: 'thinking-before-second-compact',
          role: 'thinking' as const,
          content: '继续处理',
          isStreaming: true,
        },
      ],
      streamingClientId: 'thinking-before-second-compact',
      isStreaming: true,
    };

    const afterSecond = handleStreamEvent(withNewWork, compactEvent('boundary-2'));

    expect(
      afterSecond.messages.filter((message) => message.systemCardType === 'compact'),
    ).toHaveLength(2);
    expect(
      afterSecond.messages.find((message) => message.clientId === 'thinking-before-second-compact'),
    ).toMatchObject({ isStreaming: false });
    expect(afterSecond.streamingClientId).toBeNull();
    expect(afterSecond.messages.at(-1)?.clientId).toBe('compact:boundary-2');
  });

  it('does not finish a live turn when a background compact_boundary arrives', () => {
    const streaming = {
      ...EMPTY_SESSION_STATE,
      messages: [
        {
          clientId: 'live-after-idle-compact',
          role: 'assistant' as const,
          content: '正在回答',
          isStreaming: true,
        },
      ],
      streamingClientId: 'live-after-idle-compact',
      isStreaming: true,
    };
    const afterBackground = handleStreamEvent(streaming, {
      ...compactEvent('idle-compact'),
      turnScope: 'background',
    });

    expect(afterBackground.streamingClientId).toBe('live-after-idle-compact');
    expect(afterBackground.isStreaming).toBe(true);
    expect(
      afterBackground.messages.find((message) => message.clientId === 'live-after-idle-compact'),
    ).toMatchObject({ isStreaming: true });
    expect(afterBackground.messages.at(-1)?.systemCardType).toBe('compact');
  });

  it('deduplicates repeated compact_boundary events without boundaryId only within the same compaction cycle', () => {
    const payload = {
      sessionId: SESSION_ID,
      type: 'compact_boundary' as const,
      data: {
        trigger: 'auto' as const,
        preTokens: 320_000,
        postTokens: 90_000,
        durationMs: 120,
      },
    };
    const first = handleStreamEvent(EMPTY_SESSION_STATE, payload);
    const replayedSameCycle = handleStreamEvent(first, payload);
    expect(replayedSameCycle.messages.filter((m) => m.systemCardType === 'compact')).toHaveLength(1);

    const nextTurnStreaming = {
      ...replayedSameCycle,
      messages: [
        ...replayedSameCycle.messages,
        {
          clientId: 'next-turn-stream',
          role: 'assistant' as const,
          content: '继续回答',
          isStreaming: true,
        },
      ],
      streamingClientId: 'next-turn-stream',
      isStreaming: true,
    };
    const secondCycle = handleStreamEvent(nextTurnStreaming, payload);
    const replayedSecondCycle = handleStreamEvent(secondCycle, payload);

    const dividers = replayedSecondCycle.messages.filter((m) => m.systemCardType === 'compact');
    expect(dividers).toHaveLength(2);
    expect(dividers[0]?.clientId).not.toBe(dividers[1]?.clientId);
    expect(
      replayedSecondCycle.messages.find((m) => m.clientId === 'next-turn-stream'),
    ).toMatchObject({ isStreaming: false });
    expect(replayedSecondCycle.streamingClientId).toBeNull();

    const afterTrimmingFirstDivider = {
      ...replayedSecondCycle,
      messages: [
        ...replayedSecondCycle.messages.slice(1),
        {
          clientId: 'third-turn-msg',
          role: 'assistant' as const,
          content: '下一轮',
          isStreaming: false,
        },
      ],
    };
    const thirdCycle = handleStreamEvent(afterTrimmingFirstDivider, payload);
    const retainedDividers = thirdCycle.messages.filter((m) => m.systemCardType === 'compact');
    expect(retainedDividers).toHaveLength(2);
    expect(new Set(retainedDividers.map((m) => m.clientId)).size).toBe(2);
  });

  it('clears stuck Compacting status on compact_boundary and foreground output events', () => {
    const compactingRunning = {
      ...EMPTY_SESSION_STATE,
      isStreaming: true,
      agentStatus: {
        ...EMPTY_SESSION_STATE.agentStatus,
        status: 'Compacting...',
        isRunning: true,
        manualCompact: true,
      },
    };
    const afterBoundary = handleStreamEvent(compactingRunning, compactEvent('clear-1'));
    expect(afterBoundary.agentStatus.status).toBe('Thinking...');
    expect(afterBoundary.agentStatus.manualCompact).toBeUndefined();

    const compactingIdle = {
      ...EMPTY_SESSION_STATE,
      agentStatus: {
        ...EMPTY_SESSION_STATE.agentStatus,
        status: 'Compacting context…',
        isRunning: false,
      },
    };
    const afterIdleBoundary = handleStreamEvent(compactingIdle, {
      ...compactEvent('clear-idle'),
      turnScope: 'background',
    });
    expect(afterIdleBoundary.agentStatus.status).toBe('Done');

    const afterText = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'text',
      data: { text: 'hello', isFinal: false },
    });
    expect(afterText.agentStatus.status).toBe('Generating...');
    expect(afterText.agentStatus.manualCompact).toBeUndefined();

    const afterThinking = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'start', blockId: 'think-1', startedAt: Date.now() },
    });
    expect(afterThinking.agentStatus.status).toBe('Thinking...');

    const afterTool = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'tool_use',
      data: { toolUseId: 'tool-1', toolName: 'Read', input: { file_path: 'README.md' } },
    });
    expect(afterTool.agentStatus.status).toBe('Working...');

    const afterSubagentText = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'text',
      data: { text: 'subagent output', isFinal: false },
      agentMeta: { parentUuid: 'toolu_parent_1' },
    });
    expect(afterSubagentText.agentStatus.status).toBe('Compacting...');
    expect(afterSubagentText.agentStatus.manualCompact).toBe(true);

    const afterSubagentThinking = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'start', blockId: 'subagent-think-1', startedAt: Date.now() },
      agentMeta: { parentUuid: 'toolu_parent_1' },
    });
    expect(afterSubagentThinking.agentStatus.status).toBe('Compacting...');
    expect(afterSubagentThinking.agentStatus.manualCompact).toBe(true);

    const afterSubagentTool = handleStreamEvent(compactingRunning, {
      sessionId: SESSION_ID,
      type: 'tool_use',
      data: { toolUseId: 'subagent-tool-1', toolName: 'Read', input: { file_path: 'README.md' } },
      agentMeta: { parentUuid: 'toolu_parent_1' },
    });
    expect(afterSubagentTool.agentStatus.status).toBe('Compacting...');
    expect(afterSubagentTool.agentStatus.manualCompact).toBe(true);
  });

  it('keeps Compacting status when text, thinking, or tool_use events are rejected or ignored as replays', () => {
    const compactingWithHistory = {
      ...EMPTY_SESSION_STATE,
      isStreaming: true,
      agentStatus: {
        ...EMPTY_SESSION_STATE.agentStatus,
        status: 'Compacting...',
        isRunning: true,
        manualCompact: true,
      },
      messages: [
        {
          clientId: 'existing-think',
          role: 'thinking' as const,
          content: 'done thinking',
          isStreaming: false,
        },
        {
          clientId: 'plan-row',
          role: 'tool_use' as const,
          toolUseId: 'plan-1',
          toolName: 'update_plan',
          content: 'plan',
          terminalPlanSnapshot: true,
          isStreaming: false,
        },
        {
          clientId: 'completed-assistant',
          role: 'assistant' as const,
          content: 'already done',
          isStreaming: false,
        },
      ],
    };

    const afterCompletedSnapshot = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'text',
      persistId: 'completed-assistant',
      data: { text: 'already done', isFinal: false, isFullText: true },
    });
    expect(afterCompletedSnapshot.agentStatus.status).toBe('Compacting...');
    expect(afterCompletedSnapshot.agentStatus.manualCompact).toBe(true);

    const afterTruncatedSnapshot = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'text',
      persistId: 'truncated-assistant',
      data: { text: 'partial', isFinal: false, isFullText: true, __deviceLinkTruncated: true },
    });
    expect(afterTruncatedSnapshot.agentStatus.status).toBe('Compacting...');
    expect(afterTruncatedSnapshot.agentStatus.manualCompact).toBe(true);

    const afterDuplicateFinal = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'text',
      persistId: 'completed-assistant',
      data: { text: 'already done', isFinal: true },
    });
    expect(afterDuplicateFinal.agentStatus.status).toBe('Compacting...');
    expect(afterDuplicateFinal.agentStatus.manualCompact).toBe(true);

    const afterDuplicateThinkStart = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'start', blockId: 'existing-think', startedAt: Date.now() },
    });
    expect(afterDuplicateThinkStart.agentStatus.status).toBe('Compacting...');

    const afterOrphanThinkDelta = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'delta', blockId: 'missing-think', text: 'chunk' },
    });
    expect(afterOrphanThinkDelta.agentStatus.status).toBe('Compacting...');

    const afterOmittedThink = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'final', blockId: 'omitted-think', text: '', durationMs: 0 },
    });
    expect(afterOmittedThink.agentStatus.status).toBe('Compacting...');

    const afterIgnoredPlanSnapshot = handleStreamEvent(compactingWithHistory, {
      sessionId: SESSION_ID,
      type: 'tool_use',
      data: { toolUseId: 'plan-1', toolName: 'update_plan', input: { plan: [] }, runtimeActivity: 'snapshot' },
    });
    expect(afterIgnoredPlanSnapshot.agentStatus.status).toBe('Compacting...');
    expect(afterIgnoredPlanSnapshot.agentStatus.manualCompact).toBe(true);

    const compactingWithPriorBoundary = {
      ...compactingWithHistory,
      messages: [
        {
          clientId: 'compact:old-boundary-1',
          role: 'assistant' as const,
          content: '',
          isStreaming: false,
          systemCardType: 'compact' as const,
          isLocalSystemCard: true,
        },
        ...compactingWithHistory.messages,
      ],
    };
    const afterReplayedBoundary = handleStreamEvent(compactingWithPriorBoundary, {
      ...compactEvent('old-boundary-1'),
      turnScope: 'background',
    });
    expect(afterReplayedBoundary).toBe(compactingWithPriorBoundary);
    expect(afterReplayedBoundary.agentStatus.status).toBe('Compacting...');
    expect(afterReplayedBoundary.agentStatus.manualCompact).toBe(true);
  });

  it('records observed auto-compaction threshold for the active window and clears it when the window changes', () => {
    const withWindow = handleStatusUpdate(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      status: 'running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 526_900,
      contextWindow: 1_048_576,
    });
    const afterAuto = handleStreamEvent(withWindow, {
      sessionId: SESSION_ID,
      type: 'compact_boundary',
      data: {
        boundaryId: 'auto-1',
        trigger: 'auto',
        preTokens: 526_900,
        postTokens: 70_900,
        durationMs: 0,
      },
    });
    expect(afterAuto.agentStatus.observedAutoCompactThreshold).toEqual({
      tokens: 526_900,
      contextWindow: 1_048_576,
    });

    const afterManual = handleStreamEvent(afterAuto, {
      sessionId: SESSION_ID,
      type: 'compact_boundary',
      data: {
        boundaryId: 'manual-1',
        trigger: 'manual',
        preTokens: 200_000,
        postTokens: 40_000,
        durationMs: 0,
      },
    });
    expect(afterManual.agentStatus.observedAutoCompactThreshold).toEqual({
      tokens: 526_900,
      contextWindow: 1_048_576,
    });

    const afterSameWindowStatus = handleStatusUpdate(afterManual, {
      sessionId: SESSION_ID,
      status: 'running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 100_000,
      contextWindow: 1_048_576,
      autoCompactThreshold: 524_288,
    });
    expect(afterSameWindowStatus.agentStatus.autoCompactThreshold).toBe(524_288);
    expect(afterSameWindowStatus.agentStatus.observedAutoCompactThreshold).toEqual({
      tokens: 526_900,
      contextWindow: 1_048_576,
    });

    const afterWindowSwitch = handleStatusUpdate(afterSameWindowStatus, {
      sessionId: SESSION_ID,
      status: 'running',
      isRunning: true,
      tokenUsage: 0,
      contextTokens: 50_000,
      contextWindow: 200_000,
    });
    expect(afterWindowSwitch.agentStatus.autoCompactThreshold).toBeUndefined();
    expect(afterWindowSwitch.agentStatus.observedAutoCompactThreshold).toBeUndefined();
  });
});
