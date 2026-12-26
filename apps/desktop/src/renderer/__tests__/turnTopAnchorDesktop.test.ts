import { describe, it, expect } from 'vitest';
import {
  computePinnedScrollTop,
  shouldAnchorTurnToQuestion,
  shouldResetTurnTopOverride,
  DEFAULT_TURN_TOP_PADDING_PX,
} from '@cindy/maker-shared/turn-top-anchor';
import {
  selectLatestTurnReplyKeyFromRenderItems,
  selectLatestTurnReplySpanFromRenderItems,
} from '../components/chat/turnTopAnchorDesktop';
import {
  groupWorkRuns,
  type AgentTaskRenderItem,
  type RenderItem,
} from '../components/chat/messageWorkGroups';
import type { ChatMessage } from '@/lib/makerChatStore';

function createMessageItem(
  key: string,
  message: Partial<ChatMessage> & { role: 'user' | 'assistant' | 'ask_user'; content: string },
): RenderItem {
  return {
    type: 'message',
    key,
    message: {
      id: `id-${key}`,
      clientId: `cid-${key}`,
      createdAt: '2026-03-30T00:00:00Z',
      ...message,
    },
  };
}

function createToolSegmentItem(key: string): RenderItem {
  return {
    type: 'tool_segment',
    key,
    toolCalls: [
      {
        id: `tool-${key}`,
        clientId: `tcid-${key}`,
        toolName: 'read_file',
        toolInput: { path: 'test.ts' },
        createdAt: '2026-03-30T00:00:00Z',
        role: 'tool_use',
        content: '',
      },
    ],
    resultMap: new Map(),
    settledIds: new Set(),
    resultTsMap: new Map(),
  };
}

describe('turnTopAnchorDesktop', () => {
  describe('selectLatestTurnReplyKeyFromRenderItems', () => {
    it('picks the first assistant reply in a turn with user + work_group / tool_segment + assistant', () => {
      const items: RenderItem[] = [
        createMessageItem('user-msg-1', { role: 'user', content: 'Can you fix this bug?' }),
        createToolSegmentItem('tool-seg-1'),
        createMessageItem('assistant-msg-1', {
          role: 'assistant',
          content: 'I examined the file and found the issue.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-msg-1');
    });

    it('skips progress assistant before tool_segment and picks final assistant', () => {
      const items: RenderItem[] = [
        createMessageItem('user-msg-1', { role: 'user', content: 'Can you fix this bug?' }),
        createMessageItem('assistant-progress', {
          role: 'assistant',
          content: 'Let me inspect the files first...',
        }),
        createToolSegmentItem('tool-seg-1'),
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'I fixed the bug in turnTopAnchor.ts.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('returns null when tool_segment is still running after progress assistant', () => {
      const items: RenderItem[] = [
        createMessageItem('user-msg-1', { role: 'user', content: 'Can you fix this bug?' }),
        createMessageItem('assistant-progress', {
          role: 'assistant',
          content: 'Let me inspect the files first...',
        }),
        createToolSegmentItem('tool-seg-1'),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBeNull();
    });

    it('picks final assistant and ignores trailing metadata items', () => {
      const items: RenderItem[] = [
        createMessageItem('user-msg-1', { role: 'user', content: 'Can you fix this bug?' }),
        createToolSegmentItem('tool-seg-1'),
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'Here is the fix.',
        }),
        {
          type: 'turn_changes',
          key: 'turn-changes-1',
          changeSet: { fileCount: 1, additions: 10, deletions: 2 } as any,
        },
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('returns null for tool-only turns without an assistant reply', () => {
      const items: RenderItem[] = [
        createMessageItem('user-msg-1', { role: 'user', content: 'Run test suite' }),
        createToolSegmentItem('tool-seg-1'),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBeNull();
    });

    it('picks only the latest turn\'s first assistant answer in multi-turn history', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Turn 1 prompt' }),
        createMessageItem('assistant-1', { role: 'assistant', content: 'Turn 1 answer' }),
        createMessageItem('user-2', { role: 'user', content: 'Turn 2 prompt' }),
        createToolSegmentItem('tool-seg-2'),
        createMessageItem('assistant-2a', { role: 'assistant', content: 'Turn 2 answer first paragraph' }),
        createMessageItem('assistant-2b', { role: 'assistant', content: 'Turn 2 answer second paragraph' }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-2a');
    });

    it('ignores empty, whitespace-only, and systemCard assistant messages', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Do something' }),
        createMessageItem('empty-assistant', { role: 'assistant', content: '   ' }),
        createMessageItem('system-card-assistant', {
          role: 'assistant',
          content: 'Context rebuild',
          systemCardType: 'context-rebuild',
        }),
        createMessageItem('failed-attempt', {
          role: 'assistant',
          content: 'Failed attempt text',
          failedSamplingAttempt: true,
        }),
        createMessageItem('valid-assistant', { role: 'assistant', content: 'Here is the real response.' }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('valid-assistant');
    });

    it('treats answered interaction rows as reply boundaries', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Do you want to proceed?' }),
        createMessageItem('assistant-preamble', {
          role: 'assistant',
          content: 'Let me ask you a question first.',
        }),
        createMessageItem('interaction-ask', {
          role: 'ask_user',
          content: '{"question":"Confirm?"}',
        }),
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'Thank you for confirming, here is the full plan and long explanation.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('picks assistant reply across turn-end presentation cards', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Create a PR' }),
        createToolSegmentItem('tool-seg-1'),
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'I created the pull request for you.',
        }),
        {
          type: 'ghost_card',
          key: 'ghostcard-pr-card',
          callId: 'call-1',
          ghostId: 'github-ghost',
          tool: 'create_pr',
          toolCall: {
            id: 'tc-1',
            clientId: 'cid-tc-1',
            role: 'assistant',
            content: '<div data-ghost-placement="turn-end">PR details</div>',
            createdAt: '2026-03-30T00:00:00Z',
          },
          settled: true,
        },
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('classifies agent_plan as work boundary and skips prior progress assistant', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Implement new feature' }),
        createMessageItem('assistant-progress', {
          role: 'assistant',
          content: 'Planning next steps...',
        }),
        {
          type: 'agent_plan',
          key: 'plan-1',
          sourceClientIds: ['cid-plan-1'],
          todos: [{ id: 's1', content: 'Step 1', completed: true }] as any,
          createdAt: '2026-03-30T00:00:00Z',
        },
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'Here is the completed implementation.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('picks final answer across intervening inline plugin card after assistant preamble', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Search and summarize' }),
        createMessageItem('assistant-preamble', {
          role: 'assistant',
          content: 'I will look that up for you.',
        }),
        {
          type: 'ghost_card',
          key: 'ghostcard-search',
          callId: 'call-search',
          ghostId: 'search-ghost',
          tool: 'search',
          toolCall: {
            id: 'tc-search',
            clientId: 'cid-tc-search',
            role: 'assistant',
            content: 'Searching docs...',
            createdAt: '2026-03-30T00:00:00Z',
          },
          settled: true,
          placement: 'inline',
        },
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'Here is the summary of the search results.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('excludes commentary assistant message from answer candidates and treats it as work', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'What is this bug?' }),
        createMessageItem('assistant-commentary', {
          role: 'assistant',
          content: 'Let me look into the code.',
          assistantPhase: 'commentary',
        }),
        createToolSegmentItem('tool-seg-1'),
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'The bug was caused by an invalid state transition.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-final');
    });

    it('returns null when turn only contains commentary assistant without final answer', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'What is this bug?' }),
        createMessageItem('assistant-commentary', {
          role: 'assistant',
          content: 'Analyzing...',
          assistantPhase: 'commentary',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBeNull();
    });

    it('returns null when turn only contains empty or systemCard assistant messages', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Start compact' }),
        createMessageItem('compact-card', {
          role: 'assistant',
          content: 'Compacted',
          systemCardType: 'compact',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBeNull();
    });

    it('selects latest background assistant delivery when previous assistant completed without intervening user row', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Run task' }),
        createMessageItem('assistant-completed', {
          role: 'assistant',
          content: 'Task completed.',
          turnCompleted: true,
        }),
        createMessageItem('assistant-bg-delivery', {
          role: 'assistant',
          content: 'Background result arrived.',
        }),
      ];

      const key = selectLatestTurnReplyKeyFromRenderItems(items);
      expect(key).toBe('assistant-bg-delivery');
    });
  });

  describe('selectLatestTurnReplySpanFromRenderItems', () => {
    it('returns null when there are no assistant replies', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'hello' }),
        createToolSegmentItem('tool-1'),
      ];
      expect(selectLatestTurnReplySpanFromRenderItems(items)).toBeNull();
    });

    it('starts reply span at final answer when intervening inline plugin card follows preamble', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Search and summarize' }),
        createMessageItem('assistant-preamble', {
          role: 'assistant',
          content: 'I will look that up for you.',
        }),
        {
          type: 'ghost_card',
          key: 'ghostcard-search',
          callId: 'call-search',
          ghostId: 'search-ghost',
          tool: 'search',
          toolCall: {
            id: 'tc-search',
            clientId: 'cid-tc-search',
            role: 'assistant',
            content: 'Searching docs...',
            createdAt: '2026-03-30T00:00:00Z',
          },
          settled: true,
        },
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'Here is the summary of the search results.',
        }),
      ];
      expect(selectLatestTurnReplySpanFromRenderItems(items)).toEqual({
        startKey: 'assistant-final',
        endKey: 'assistant-final',
        questionKey: 'user-1',
      });
    });

    it('starts reply span at final answer after a batched subagent_batch follows a standalone delivery message', () => {
      const tasks: AgentTaskRenderItem[] = [1, 2, 3, 4].map((index) => ({
        type: 'agent_task',
        key: `task-sub-${index}`,
        toolCall: {
          id: `id-sub-${index}`,
          clientId: `cid-sub-${index}`,
          role: 'tool_use',
          content: '',
          toolUseId: `tu-sub-${index}`,
          toolName: 'acp:subagent',
          createdAt: `2026-03-30T00:00:0${index}Z`,
        },
        update: {
          provider: 'acp',
          taskId: `acp-sub-${index}`,
          parentToolUseId: `acp-sub-${index}`,
          status: 'completed',
          title: `Worker ${index}`,
        },
        result: `Done ${index}`,
      }));
      const rawItems: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Run parallel checks' }),
        createMessageItem('assistant-delivery', {
          role: 'assistant',
          content: 'Dispatching parallel workers now.',
        }),
        ...tasks,
        createMessageItem('assistant-final', {
          role: 'assistant',
          content: 'All four workers finished cleanly.',
        }),
      ];
      const grouped = groupWorkRuns(rawItems, false);
      expect(grouped.some((item) => item.type === 'subagent_batch')).toBe(true);
      expect(selectLatestTurnReplyKeyFromRenderItems(grouped)).toBe('assistant-final');
      expect(selectLatestTurnReplySpanFromRenderItems(grouped)).toEqual({
        startKey: 'assistant-final',
        endKey: 'assistant-final',
        questionKey: 'user-1',
      });
    });

    it('returns span covering consecutive assistant items and stops before non-assistant items', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'hello' }),
        createMessageItem('a1', { role: 'assistant', content: 'first paragraph' }),
        createMessageItem('a2', { role: 'assistant', content: 'second paragraph' }),
        {
          type: 'turn_changes',
          key: 'turn-changes-1',
          changeSet: { fileCount: 1, additions: 10, deletions: 2 } as any,
        },
      ];
      expect(selectLatestTurnReplySpanFromRenderItems(items)).toEqual({
        startKey: 'a1',
        endKey: 'a2',
        questionKey: 'user-1',
      });
    });

    it('does not merge across completed assistant turn boundary into background assistant delivery', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'Run task' }),
        createMessageItem('assistant-completed', {
          role: 'assistant',
          content: 'Task completed.',
          turnCompleted: true,
        }),
        createMessageItem('assistant-bg-delivery', {
          role: 'assistant',
          content: 'Background result arrived.',
        }),
      ];
      expect(selectLatestTurnReplySpanFromRenderItems(items)).toEqual({
        startKey: 'assistant-bg-delivery',
        endKey: 'assistant-bg-delivery',
        questionKey: null,
      });
    });

    it('omits questionKey when latest user item is an invisible synthetic trigger', () => {
      const items: RenderItem[] = [
        createMessageItem('user-synth', {
          role: 'user',
          content: 'trigger',
          isSyntheticTrigger: true,
        }),
        createMessageItem('a-synth-reply', {
          role: 'assistant',
          content: 'Automated result body.',
        }),
      ];
      expect(selectLatestTurnReplySpanFromRenderItems(items)).toEqual({
        startKey: 'a-synth-reply',
        endKey: 'a-synth-reply',
        questionKey: null,
      });
    });

    it('verifies combined 800px span (400 + 400) top-anchors in a 600px viewport', () => {
      const items: RenderItem[] = [
        createMessageItem('user-1', { role: 'user', content: 'hello' }),
        createMessageItem('a1', { role: 'assistant', content: 'first paragraph' }),
        createMessageItem('a2', { role: 'assistant', content: 'second paragraph' }),
      ];
      const span = selectLatestTurnReplySpanFromRenderItems(items);
      expect(span).toEqual({ startKey: 'a1', endKey: 'a2', questionKey: 'user-1' });

      const firstHeight = 400;
      const secondHeight = 400;
      const combinedSpanHeight = firstHeight + secondHeight;
      const anchorTopInContent = 500;

      const singleItemPin = computePinnedScrollTop({
        scrollHeight: 3000,
        clientHeight: 600,
        anchorTopInContent,
        replyHeightPx: firstHeight,
        allowTopAnchor: true,
      });
      expect(singleItemPin.anchoredAtTop).toBe(false);

      const combinedSpanPin = computePinnedScrollTop({
        scrollHeight: 3000,
        clientHeight: 600,
        anchorTopInContent,
        replyHeightPx: combinedSpanHeight,
        allowTopAnchor: true,
      });
      expect(combinedSpanPin.anchoredAtTop).toBe(true);
      expect(combinedSpanPin.scrollTop).toBe(anchorTopInContent - DEFAULT_TURN_TOP_PADDING_PX);
    });
  });

  describe('clamping math integration with computePinnedScrollTop', () => {
    it('short reply stays at bottom', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 600,
        clientHeight: 500,
        anchorTopInContent: 450,
        allowTopAnchor: true,
      });

      expect(result.anchoredAtTop).toBe(false);
      expect(result.scrollTop).toBe(100);
    });

    it('short reply with tall footer/queue stays at bottom when replyHeightPx is measured', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2500,
        clientHeight: 600,
        anchorTopInContent: 400,
        replyHeightPx: 50,
        allowTopAnchor: true,
      });

      expect(result.anchoredAtTop).toBe(false);
      expect(result.scrollTop).toBe(1900);
    });

    it('long reply exceeding viewport clamps at line 1 with 16px top padding', () => {
      const result = computePinnedScrollTop({
        scrollHeight: 2500,
        clientHeight: 600,
        anchorTopInContent: 400,
        allowTopAnchor: true,
      });

      expect(result.anchoredAtTop).toBe(true);
      expect(result.scrollTop).toBe(400 - DEFAULT_TURN_TOP_PADDING_PX);
    });

    it('explicit override allows reaching bottom for the same reply', () => {
      const replyKey = 'assistant-long-reply';
      let explicitBottomOverrideKey: string | null = null;

      const initialPin = computePinnedScrollTop({
        scrollHeight: 2500,
        clientHeight: 600,
        anchorTopInContent: 400,
        allowTopAnchor: explicitBottomOverrideKey !== replyKey,
      });
      expect(initialPin.anchoredAtTop).toBe(true);
      expect(initialPin.scrollTop).toBe(384);

      explicitBottomOverrideKey = replyKey;
      const overridenPin = computePinnedScrollTop({
        scrollHeight: 2500,
        clientHeight: 600,
        anchorTopInContent: 400,
        allowTopAnchor: explicitBottomOverrideKey !== replyKey,
      });
      expect(overridenPin.anchoredAtTop).toBe(false);
      expect(overridenPin.scrollTop).toBe(1900);
    });

    it('new user send / turn transition resets override', () => {
      const prevReplyKey = 'assistant-turn-1';
      let explicitBottomOverrideKey: string | null = prevReplyKey;

      const nextReplyKey = 'assistant-turn-2';
      if (shouldResetTurnTopOverride(prevReplyKey, nextReplyKey)) {
        explicitBottomOverrideKey = null;
      }

      expect(explicitBottomOverrideKey).toBeNull();

      const nextPin = computePinnedScrollTop({
        scrollHeight: 3000,
        clientHeight: 600,
        anchorTopInContent: 1200,
        allowTopAnchor: explicitBottomOverrideKey !== nextReplyKey,
      });
      expect(nextPin.anchoredAtTop).toBe(true);
      expect(nextPin.scrollTop).toBe(1200 - DEFAULT_TURN_TOP_PADDING_PX);
    });

    it('anchors to question top when question plus lead work leaves room for reply opening', () => {
      const questionTop = 400;
      const replyTop = 500;
      const replyBottom = 1400;
      const readableViewportHeight = 700;
      const useQuestion = shouldAnchorTurnToQuestion({
        leadHeightPx: replyTop - questionTop,
        readableViewportHeightPx: readableViewportHeight,
      });
      expect(useQuestion).toBe(true);

      const anchorTop = useQuestion ? questionTop : replyTop;
      const spanHeight = replyBottom - anchorTop;
      const result = computePinnedScrollTop({
        scrollHeight: 2000,
        clientHeight: readableViewportHeight,
        anchorTopInContent: anchorTop,
        replyHeightPx: spanHeight,
        allowTopAnchor: true,
      });
      expect(result).toEqual({
        scrollTop: questionTop - DEFAULT_TURN_TOP_PADDING_PX,
        anchoredAtTop: true,
      });
    });

    it('falls back to reply top when an oversized question would push reply opening out of view', () => {
      const questionTop = 400;
      const replyTop = 1050;
      const replyBottom = 1950;
      const readableViewportHeight = 700;
      const useQuestion = shouldAnchorTurnToQuestion({
        leadHeightPx: replyTop - questionTop,
        readableViewportHeightPx: readableViewportHeight,
      });
      expect(useQuestion).toBe(false);

      const anchorTop = useQuestion ? questionTop : replyTop;
      const spanHeight = replyBottom - anchorTop;
      const result = computePinnedScrollTop({
        scrollHeight: 2400,
        clientHeight: readableViewportHeight,
        anchorTopInContent: anchorTop,
        replyHeightPx: spanHeight,
        allowTopAnchor: true,
      });
      expect(result).toEqual({
        scrollTop: replyTop - DEFAULT_TURN_TOP_PADDING_PX,
        anchoredAtTop: true,
      });
    });
  });
});
