import { describe, expect, it } from 'vitest';

import { handleStreamEvent, EMPTY_SESSION_STATE, makerChatStore } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { projectWorkActivities } from '@/lib/agent-actions/workActivityProjection';
import { projectWorkTimeline } from '@cindy/maker-shared/work-activity-projection';
import { buildRenderItems } from '../components/chat/MessageStream';

const LITERAL = 'prose containing <tool_use_error>example</tool_use_error>';

function toolSegmentState(messages: Parameters<typeof buildRenderItems>[0], clientId: string) {
  const { items } = buildRenderItems(messages);
  const segment = items.find((item) => item.type === 'tool_segment');
  if (!segment || segment.type !== 'tool_segment') throw new Error('missing tool segment');
  const projection = projectWorkActivities([{
    kind: 'tools',
    key: segment.key,
    toolCalls: segment.toolCalls,
    resultMap: segment.resultMap,
    resultIsErrorMap: segment.resultIsErrorMap,
    settledIds: segment.settledIds,
  }], false);
  return {
    resultIsError: segment.resultIsErrorMap?.get(clientId),
    state: projectWorkTimeline(projection.activities, false).get(clientId)?.state,
  };
}

describe('ACP ordinary tool result explicit status', () => {
  it.each([false, true] as const)(
    'keeps live state and body for an explicit %s result containing a literal error tag',
    (isError) => {
      const sessionId = 's1';
      const toolUseId = 'call-1';
      const live = handleStreamEvent(EMPTY_SESSION_STATE, {
        sessionId,
        type: 'tool_use',
        persistId: 'call',
        data: { toolUseId, toolName: 'Inspect', acpKind: 'other', input: {} },
      });
      const settled = handleStreamEvent(live, {
        sessionId,
        type: 'tool_result_full',
        persistId: 'result',
        data: { toolUseId, fullText: LITERAL, isError },
        resolvedContent: LITERAL,
      });
      const result = settled.messages.find((message) => message.role === 'tool_result');
      expect(result).toMatchObject({ content: LITERAL, toolResultIsError: isError });
      expect(toolSegmentState(settled.messages, 'call')).toEqual({
        resultIsError: isError,
        state: isError ? 'error' : 'completed',
      });
    },
  );

  it.each([false, true] as const)(
    'keeps reopened state and body for an explicit %s result containing a literal error tag',
    (isError) => {
      const row = {
        sessionId: 's1',
        toolUseId: 'call-1',
        createdAt: '2026-12-01T00:00:00.000Z',
      };
      const history = makerChatStore.__mapServerMessagesForTest([
        {
          ...row,
          id: 'call',
          clientId: 'call',
          role: 'tool_use',
          content: { toolName: 'Inspect', toolUseId: 'call-1', acpKind: 'other', input: {} },
          agentMeta: null,
        },
        {
          ...row,
          id: 'result',
          clientId: 'result',
          role: 'tool_result',
          content: LITERAL,
          agentMeta: { toolResultIsError: isError },
        },
      ] as Message[]);
      expect(history.find((message) => message.role === 'tool_result'))
        .toMatchObject({ content: LITERAL, toolResultIsError: isError });
      expect(toolSegmentState(history, 'call')).toEqual({
        resultIsError: isError,
        state: isError ? 'error' : 'completed',
      });
    },
  );
});
