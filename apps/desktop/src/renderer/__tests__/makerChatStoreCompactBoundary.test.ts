import { nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { describe, expect, it, vi } from 'vitest';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  EMPTY_SESSION_STATE,
  handleStreamEvent,
  makerChatStore,
  mapServerMessages,
  type ChatMessage,
} from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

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

  it('aligns remote compact_boundary createdAt with host timestamps despite local clock skew', () => {
    const remoteSessionId = 'remote-compact-clock-skew';
    const hostMs = Date.parse('2026-09-08T00:00:05.000Z');
    const viewerAheadMs = Date.parse('2026-09-08T00:02:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(viewerAheadMs);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:05.000Z',
    } as never]);
    try {
      const state = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-user-1',
            clientId: 'user-1',
            role: 'user' as const,
            content: 'Continue long task',
            createdAt: '2026-09-08T00:00:01.000Z',
          },
          {
            clientId: 'think-1',
            role: 'thinking' as const,
            content: 'Inspecting workspace',
            isStreaming: false,
            thinkingStartedAt: hostMs - 1000,
            thinkingDurationMs: 1000,
            createdAt: '2026-09-08T00:00:04.000Z',
          },
        ],
      };
      const afterCompact = handleStreamEvent(state, {
        ...compactEvent('remote-boundary-1'),
        sessionId: remoteSessionId,
      });
      const divider = afterCompact.messages.at(-1)!;
      expect(divider.systemCardType).toBe('compact');
      expect(Date.parse(divider.createdAt ?? '')).toBe(hostMs + 1);
      expect(Date.parse(divider.createdAt ?? '')).toBeLessThan(Date.parse('2026-09-08T00:00:06.000Z'));

      const localAfterCompact = handleStreamEvent(state, compactEvent('local-boundary-1'));
      expect(Date.parse(localAfterCompact.messages.at(-1)!.createdAt ?? '')).toBe(viewerAheadMs);
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('preserves compact_boundary ordering after trailing unpersisted remote tool steps', () => {
    const remoteSessionId = 'remote-compact-after-unpersisted-tools';
    const compactAtMs = Date.parse('2026-09-08T00:00:04.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(compactAtMs);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:01.000Z',
    } as never]);
    try {
      const state = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-user-1',
            clientId: 'user-1',
            role: 'user' as const,
            content: 'Run tools then compact',
            createdAt: '2026-09-08T00:00:01.000Z',
          },
          {
            clientId: 'tool-use-1',
            role: 'tool_use' as const,
            toolUseId: 'call-1',
            toolName: 'Read',
            content: 'Read a.ts',
            remoteToolReceipt: nextHistoryCacheReceipt(),
            createdAt: '2026-09-08T00:00:02.000Z',
          },
          {
            clientId: 'tool-result-1',
            role: 'tool_result' as const,
            toolUseId: 'call-1',
            content: 'contents',
            createdAt: '2026-09-08T00:00:03.000Z',
          },
        ],
      };
      const afterCompact = handleStreamEvent(state, {
        ...compactEvent('remote-boundary-after-tools'),
        sessionId: remoteSessionId,
      });
      const divider = afterCompact.messages.at(-1)!;
      expect(divider.systemCardType).toBe('compact');
      expect(Date.parse(divider.createdAt ?? '')).toBe(compactAtMs);
      expect(Date.parse(divider.createdAt ?? '')).toBeGreaterThan(Date.parse('2026-09-08T00:00:03.000Z'));

      const deferredOnlyState = {
        ...state,
        messages: state.messages.slice(0, 2),
      };
      const afterDeferredTool = handleStreamEvent(deferredOnlyState, {
        ...compactEvent('remote-boundary-after-deferred-tool'),
        sessionId: remoteSessionId,
      });
      expect(Date.parse(afterDeferredTool.messages.at(-1)!.createdAt ?? '')).toBe(compactAtMs);
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('keeps compact_boundary ordered after a trailing optimistic user row before host hydration', () => {
    const remoteSessionId = 'remote-compact-after-pending-user';
    const compactAtMs = Date.parse('2026-09-08T00:00:11.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(compactAtMs);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:05.000Z',
    } as never]);
    try {
      const state = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-answer-1',
            clientId: 'answer-1',
            role: 'assistant' as const,
            content: 'Previous answer',
            createdAt: '2026-09-08T00:00:05.000Z',
          },
          {
            clientId: 'pending-user-1',
            role: 'user' as const,
            content: 'Next question',
            isPendingPersist: true,
            createdAt: '2026-09-08T00:00:10.000Z',
          },
        ],
      };
      const afterCompact = handleStreamEvent(state, {
        ...compactEvent('remote-boundary-after-pending-user'),
        sessionId: remoteSessionId,
      });
      const divider = afterCompact.messages.at(-1)!;
      expect(divider.systemCardType).toBe('compact');
      expect(Date.parse(divider.createdAt ?? '')).toBe(compactAtMs);
      expect(Date.parse(divider.createdAt ?? '')).toBeGreaterThan(Date.parse('2026-09-08T00:00:10.000Z'));
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('keeps post-compaction live work and follow-up rows ordered after the divider when controller clock trails host', () => {
    const remoteSessionId = 'remote-compact-controller-trails-host';
    const hostThinkStartMs = Date.parse('2026-09-08T00:00:05.000Z');
    const hostThinkEndMs = Date.parse('2026-09-08T00:00:15.000Z');
    const controllerCompactMs = Date.parse('2026-09-08T00:00:10.000Z');
    const controllerAfterCompactMs = Date.parse('2026-09-08T00:00:11.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(controllerCompactMs);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:15.000Z',
    } as never]);
    try {
      const initial = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-user-1',
            clientId: 'user-1',
            role: 'user' as const,
            content: 'Continue after compaction',
            createdAt: '2026-09-08T00:00:01.000Z',
          },
          {
            clientId: 'think-1',
            role: 'thinking' as const,
            content: 'Pre-compaction thinking',
            isStreaming: false,
            thinkingStartedAt: hostThinkStartMs,
            thinkingDurationMs: hostThinkEndMs - hostThinkStartMs,
            createdAt: '2026-09-08T00:00:05.000Z',
          },
        ],
      };

      const afterCompact = handleStreamEvent(initial, {
        ...compactEvent('remote-boundary-trailing-clock'),
        sessionId: remoteSessionId,
      });
      const divider = afterCompact.messages.at(-1)!;
      expect(Date.parse(divider.createdAt ?? '')).toBe(hostThinkEndMs + 1);

      vi.setSystemTime(controllerAfterCompactMs);
      const afterToolUse = handleStreamEvent(afterCompact, {
        sessionId: remoteSessionId,
        persistId: 'tool-after-compact',
        type: 'tool_use',
        data: { toolUseId: 'call-after', toolName: 'Read', input: { file_path: 'a.ts' } },
      });
      const toolRow = afterToolUse.messages.at(-1)!;
      expect(toolRow.clientId).toBe('tool-after-compact');
      expect(Date.parse(toolRow.createdAt ?? '')).toBe(hostThinkEndMs + 2);

      const chronologicallySortedAfterTool = [...afterToolUse.messages].sort(
        (a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''),
      );
      expect(chronologicallySortedAfterTool.at(-1)?.clientId).toBe('tool-after-compact');

      const afterToolResult = handleStreamEvent(afterToolUse, {
        sessionId: remoteSessionId,
        persistId: 'tool-result-after-compact',
        type: 'tool_result',
        resolvedContent: 'file contents',
        data: { toolUseIds: ['call-after'] },
      });
      const resultRow = afterToolResult.messages.at(-1)!;
      expect(Date.parse(resultRow.createdAt ?? '')).toBe(hostThinkEndMs + 3);

      const afterUnstartedThinking = handleStreamEvent(afterToolResult, {
        sessionId: remoteSessionId,
        type: 'thinking',
        data: { stage: 'final', blockId: 'think-after-compact', text: 'Post-compaction thought', durationMs: 250 },
      });
      const thinkRow = afterUnstartedThinking.messages.at(-1)!;
      expect(Date.parse(thinkRow.createdAt ?? '')).toBe(hostThinkEndMs + 4);
      expect(thinkRow.thinkingStartedAt).toBe(hostThinkEndMs + 4 - 250);

      const afterText = handleStreamEvent(afterUnstartedThinking, {
        sessionId: remoteSessionId,
        persistId: 'assistant-after-compact',
        type: 'text',
        data: { text: 'Continuing work', isFinal: false },
      });
      const textRow = afterText.messages.at(-1)!;
      expect(Date.parse(textRow.createdAt ?? '')).toBe(hostThinkEndMs + 5);

      const afterAskUser = handleStreamEvent(afterText, {
        sessionId: remoteSessionId,
        persistId: 'ask-after-compact',
        type: 'ask_user_question',
        data: {
          requestId: 'req-after-compact',
          questions: [{ question: 'Proceed?', header: 'Confirm', options: [{ label: 'Yes', description: 'Continue' }] }],
        },
      });
      const askRow = afterAskUser.messages.at(-1)!;
      expect(Date.parse(askRow.createdAt ?? '')).toBe(hostThinkEndMs + 6);

      const afterPlanReview = handleStreamEvent(afterAskUser, {
        sessionId: remoteSessionId,
        persistId: 'plan-after-compact',
        type: 'plan_review',
        data: {
          requestId: 'plan-req-after-compact',
          plan: '1. Finish verification',
          planFilePath: '/work/plan.md',
        },
      });
      const planRow = afterPlanReview.messages.at(-1)!;
      expect(Date.parse(planRow.createdAt ?? '')).toBe(hostThinkEndMs + 7);

      const localAfterTool = handleStreamEvent(afterCompact, {
        sessionId: SESSION_ID,
        persistId: 'local-tool-after-compact',
        type: 'tool_use',
        data: { toolUseId: 'call-local', toolName: 'Read', input: { file_path: 'a.ts' } },
      });
      expect(Date.parse(localAfterTool.messages.at(-1)!.createdAt ?? '')).toBe(controllerAfterCompactMs);
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('preserves compaction divider order across host hydration when controller clock is ahead', () => {
    const remoteSessionId = 'remote-compact-order-across-hydration';
    const controllerCompact1Ms = Date.parse('2026-09-08T00:05:02.000Z');
    const controllerCompact2Ms = Date.parse('2026-09-08T00:05:05.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(controllerCompact1Ms);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:03.000Z',
    } as never]);
    try {
      const initial = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-user-1',
            clientId: 'user-1',
            role: 'user' as const,
            content: 'First question',
            createdAt: '2026-09-08T00:00:01.000Z',
          },
          {
            clientId: 'user-2',
            role: 'user' as const,
            content: 'Second question',
            isPendingPersist: true,
            createdAt: '2026-09-08T00:05:01.000Z',
          },
        ],
      };

      const afterFirstCompact = handleStreamEvent(initial, {
        ...compactEvent('remote-boundary-first'),
        sessionId: remoteSessionId,
      });
      const firstDivider = afterFirstCompact.messages.at(-1)!;
      expect(Date.parse(firstDivider.createdAt ?? '')).toBe(controllerCompact1Ms);

      const hydratedState = {
        ...afterFirstCompact,
        messages: [
          initial.messages[0],
          {
            id: 'srv-user-2',
            clientId: 'user-2',
            role: 'user' as const,
            content: 'Second question',
            createdAt: '2026-09-08T00:00:02.000Z',
          },
          firstDivider,
          {
            id: 'srv-think-2',
            clientId: 'think-2',
            role: 'thinking' as const,
            content: 'Hydrated host work',
            isStreaming: false,
            thinkingStartedAt: Date.parse('2026-09-08T00:00:02.500Z'),
            thinkingDurationMs: 500,
            createdAt: '2026-09-08T00:00:03.000Z',
          },
        ],
      };

      vi.setSystemTime(controllerCompact2Ms);
      const afterSecondCompact = handleStreamEvent(hydratedState, {
        ...compactEvent('remote-boundary-second'),
        sessionId: remoteSessionId,
      });
      const secondDivider = afterSecondCompact.messages.at(-1)!;
      expect(Date.parse(secondDivider.createdAt ?? '')).toBeGreaterThan(Date.parse(firstDivider.createdAt ?? ''));

      const sortedCompactIds = [...afterSecondCompact.messages]
        .sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''))
        .filter((message) => message.systemCardType === 'compact')
        .map((message) => message.clientId);
      expect(sortedCompactIds).toEqual([firstDivider.clientId, secondDivider.clientId]);
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('keeps compact_boundary ordered after earlier unpersisted local-clock rows when a later host-stamped thinking row exists', () => {
    const remoteSessionId = 'remote-compact-earlier-unpersisted-tool';
    const controllerToolMs = Date.parse('2026-09-08T00:05:02.000Z');
    const controllerCompactMs = Date.parse('2026-09-08T00:05:04.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(controllerCompactMs);
    remoteProjectsStore.setDeviceSessions('remote-host', 'Host', [{
      id: remoteSessionId,
      title: 'Remote ACP',
      workingDir: '/work',
      agentKind: 'acp',
      createdAt: '2026-09-08T00:00:00.000Z',
      updatedAt: '2026-09-08T00:00:04.000Z',
    } as never]);
    try {
      const state = {
        ...EMPTY_SESSION_STATE,
        isStreaming: true,
        messages: [
          {
            id: 'srv-user-1',
            clientId: 'user-1',
            role: 'user' as const,
            content: 'Inspect and compact',
            createdAt: '2026-09-08T00:00:01.000Z',
          },
          {
            clientId: 'tool-before-thinking',
            role: 'tool_use' as const,
            toolUseId: 'call-before-thinking',
            toolName: 'Read',
            content: 'Read a.ts',
            remoteToolReceipt: nextHistoryCacheReceipt(),
            createdAt: new Date(controllerToolMs).toISOString(),
          },
          {
            clientId: 'think-host-stamped',
            role: 'thinking' as const,
            content: 'Analyzing file',
            isStreaming: false,
            thinkingStartedAt: Date.parse('2026-09-08T00:00:03.000Z'),
            thinkingDurationMs: 1000,
            createdAt: '2026-09-08T00:00:03.000Z',
          },
        ],
      };

      const afterCompact = handleStreamEvent(state, {
        ...compactEvent('remote-boundary-after-earlier-tool'),
        sessionId: remoteSessionId,
      });
      const divider = afterCompact.messages.at(-1)!;
      expect(Date.parse(divider.createdAt ?? '')).toBe(controllerCompactMs);
      expect(Date.parse(divider.createdAt ?? '')).toBeGreaterThan(controllerToolMs);

      const sortedIds = [...afterCompact.messages]
        .sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''))
        .map((message) => message.clientId);
      expect(sortedIds.indexOf('tool-before-thinking')).toBeLessThan(sortedIds.indexOf(divider.clientId));

      const localCardState = {
        ...state,
        messages: [
          state.messages[0],
          {
            clientId: 'context-card-1',
            role: 'assistant' as const,
            content: '',
            isStreaming: false,
            systemCardType: 'context' as const,
            isLocalSystemCard: true,
            createdAt: new Date(controllerToolMs).toISOString(),
          },
          state.messages[2],
        ],
      };
      const afterLocalCardCompact = handleStreamEvent(localCardState, {
        ...compactEvent('remote-boundary-after-context-card'),
        sessionId: remoteSessionId,
      });
      const cardDivider = afterLocalCardCompact.messages.at(-1)!;
      expect(Date.parse(cardDivider.createdAt ?? '')).toBe(controllerToolMs + 1);
    } finally {
      vi.useRealTimers();
      remoteProjectsStore.removeDevice('remote-host');
    }
  });

  it('deduplicates live compact_boundary with persisted DB rows in both orders and uses host createdAt', () => {
    const persistId = 'compact:acp-auto-1';
    const liveEvent = {
      sessionId: SESSION_ID,
      type: 'compact_boundary' as const,
      persistId,
      data: { trigger: 'auto' as const, preTokens: 524080, postTokens: 58565 },
    };
    const dbRow: Message = {
      id: 'db-compact-1',
      clientId: persistId,
      sessionId: SESSION_ID,
      role: 'assistant',
      content: '',
      toolUseId: null,
      agentMeta: {
        compactBoundary: { trigger: 'auto', preTokens: 524080, postTokens: 58565 },
      },
      createdAt: '2026-12-28T06:33:23.000Z',
    };

    const afterLive = handleStreamEvent(EMPTY_SESSION_STATE, liveEvent);
    expect(afterLive.messages).toHaveLength(1);
    expect(afterLive.messages[0]).toMatchObject({
      clientId: persistId,
      systemCardType: 'compact',
      systemCardData: { trigger: 'auto', preTokens: 524080, postTokens: 58565 },
    });
    expect(afterLive.messages[0].isLocalSystemCard).toBeUndefined();

    const mappedDb = mapServerMessages([dbRow]);
    expect(mappedDb).toHaveLength(1);
    expect(mappedDb[0]).toMatchObject({
      id: 'db-compact-1',
      clientId: persistId,
      systemCardType: 'compact',
      systemCardData: { trigger: 'auto', preTokens: 524080, postTokens: 58565 },
      createdAt: '2026-12-28T06:33:23.000Z',
    });

    const mergedAfterLive = makerChatStore.__mergeMessagesForTest(mappedDb, afterLive.messages);
    expect(mergedAfterLive).toHaveLength(1);
    expect(mergedAfterLive[0]).toMatchObject({
      id: 'db-compact-1',
      clientId: persistId,
      createdAt: '2026-12-28T06:33:23.000Z',
      systemCardType: 'compact',
    });

    const dbFirstState = { ...EMPTY_SESSION_STATE, messages: mappedDb };
    const afterLateLive = handleStreamEvent(dbFirstState, liveEvent);
    expect(afterLateLive).toBe(dbFirstState);
    expect(afterLateLive.messages).toHaveLength(1);
    expect(afterLateLive.messages[0].createdAt).toBe('2026-12-28T06:33:23.000Z');
  });

  it('marks unpersisted legacy-host compact_boundary as local card and clears the flag if persisted later', () => {
    const afterLegacyLive = handleStreamEvent(EMPTY_SESSION_STATE, compactEvent('legacy-1'));
    expect(afterLegacyLive.messages[0].isLocalSystemCard).toBe(true);

    const mappedDb = mapServerMessages([{
      id: 'db-legacy-1',
      clientId: 'compact:legacy-1',
      sessionId: SESSION_ID,
      role: 'assistant',
      content: '',
      toolUseId: null,
      agentMeta: {
        compactBoundary: { boundaryId: 'legacy-1', trigger: 'auto', preTokens: 100, postTokens: 20 },
      },
      createdAt: '2026-12-28T06:33:23.000Z',
    }]);
    const merged = makerChatStore.__mergeMessagesForTest(mappedDb, afterLegacyLive.messages);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('db-legacy-1');
    expect(merged[0].isLocalSystemCard).toBeUndefined();
  });
});
