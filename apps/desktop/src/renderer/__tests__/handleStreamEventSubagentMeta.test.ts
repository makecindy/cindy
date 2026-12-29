import { describe, it, expect } from 'vitest';

import { handleStreamEvent, EMPTY_SESSION_STATE, makerChatStore } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { buildRenderItems, buildSubagentModelMap, selectVisibleMessages } from '../components/chat/MessageStream';

const SUBAGENT_META = { parentUuid: 'toolu_AGENT', model: 'claude-haiku-4-5-20251001' };

describe('ACP tool calls in the message stream', () => {
  it.each(['Task', 'Agent'])('keeps an unannounced ACP %s and its result in the tool segment', (toolName) => {
    const sessionId = 's1';
    const toolUseId = 'call-1';
    const data = { toolUseId, toolName, acpKind: 'think', input: { description: 'Check files' } };
    const result = '<tool_use_error>example output</tool_use_error>';
    const live = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId, type: 'tool_use', persistId: 'call', data,
    });
    const settled = handleStreamEvent(live, {
      sessionId, type: 'tool_result_full', persistId: 'result', data: { toolUseId }, resolvedContent: result,
    });
    const row = { sessionId, toolUseId, createdAt: '2026-12-01T00:00:00.000Z', agentMeta: null };
    const history = makerChatStore.__mapServerMessagesForTest([
      { ...row, id: 'call', clientId: 'call', role: 'tool_use', content: data },
      { ...row, id: 'result', clientId: 'result', role: 'tool_result', content: result },
    ]);
    for (const messages of [live.messages, settled.messages, history]) {
      const { items } = buildRenderItems(messages);
      expect(items).toMatchObject([{ type: 'tool_segment', toolCalls: [{ toolName, toolInput: data.input }] }]);
      const segment = items[0];
      if (segment.type !== 'tool_segment') throw new Error('Missing tool segment');
      expect(segment.resultMap.get('call')).toBe(messages === live.messages ? undefined : result);
    }
  });
});

describe('handleStreamEvent — subagent model/parentToolUseId projection', () => {
  it('keeps the main stream live across child updates, a child tool and a late snapshot', () => {
    let state = EMPTY_SESSION_STATE;
    const emit = (persistId: string, text: string, isFinal = false, isFullText = false) => {
      state = handleStreamEvent(state, {
        sessionId: 's1', type: 'text', persistId, data: { text, isFinal, isFullText },
        agentMeta: persistId === 'child' ? SUBAGENT_META : undefined,
      });
      expect(state.streamingClientId).toBe('main');
      expect(selectVisibleMessages(state.messages).map(row => row.content)).toEqual([state.streamingText]);
    };
    emit('main', 'A');
    emit('child', 'B');
    emit('child', 'B2', false, true);
    emit('main', '1');
    expect(state.streamingText).toBe('A1');
    emit('child', 'B2', true);
    state = handleStreamEvent(state, {
      sessionId: 's1', type: 'tool_use', persistId: 'tool', agentMeta: SUBAGENT_META,
      data: { toolUseId: 'toolu_read', toolName: 'Read', input: {} },
    });
    emit('child', 'corrected', true, true);
    emit('main', '2');
    expect(state.streamingText).toBe('A12');
    expect(state.messages.find(row => row.clientId === 'child')).toMatchObject({
      content: 'corrected', parentToolUseId: SUBAGENT_META.parentUuid, isStreaming: false,
    });
  });

  it.each(['live', 'history'] as const)(
    'hides HY4 child progress while preserving parent and legacy prose (%s)', (mode) => {
      const parentUuid = 'chatcmpl-tool-a1b2c3d4e5f60718';
      const rows = [
        { clientId: 'main', text: 'Main answer', agentMeta: { model: 'tencent/hy4' } },
        { clientId: 'child', text: 'Let me check the remaining details.', agentMeta: { parentUuid, model: 'tencent/hy4' } },
        { clientId: 'legacy', text: 'Legacy answer', agentMeta: { parentUuid: 'preceding-user-uuid' } },
      ];
      const messages = mode === 'history'
        ? makerChatStore.__mapServerMessagesForTest(rows.map(({ clientId, text, agentMeta }) => ({
            id: clientId, clientId, sessionId: 's1', role: 'assistant', content: text,
            createdAt: '2026-11-05T00:00:00.000Z', agentMeta,
          } as Message)))
        : rows.reduce((state, { clientId, text, agentMeta }) => handleStreamEvent(state, {
            sessionId: 's1', type: 'text', persistId: clientId, agentMeta,
            data: { text, isFinal: true },
          }), EMPTY_SESSION_STATE).messages;

      expect(messages.find(message => message.clientId === 'child')?.parentToolUseId).toBe(parentUuid);
      expect(selectVisibleMessages(messages).map(message => message.clientId)).toEqual(['main', 'legacy']);
      expect(buildRenderItems(messages).items.flatMap(item =>
        item.type === 'message' ? [item.message.content] : [],
      )).toEqual(['Main answer', 'Legacy answer']);
      expect(buildSubagentModelMap(messages).get(parentUuid)).toBe('tencent/hy4');
    },
  );

  it('projects onto a live (final) assistant text message → map hits it', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'text',
      data: { text: 'text-only subagent answer', isFinal: true },
      persistId: 'c1',
      agentMeta: SUBAGENT_META,
    });
    const msg = next.messages.find((m) => m.role === 'assistant');
    expect(msg?.model).toBe('claude-haiku-4-5-20251001');
    expect(msg?.parentToolUseId).toBe('toolu_AGENT');
    expect(buildSubagentModelMap(next.messages).get('toolu_AGENT')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('projects onto a live streaming-start assistant text message', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'text',
      data: { text: 'partial', isFinal: false },
      persistId: 'c2',
      agentMeta: SUBAGENT_META,
    });
    const msg = next.messages.find((m) => m.role === 'assistant');
    expect(msg?.model).toBe('claude-haiku-4-5-20251001');
    expect(msg?.parentToolUseId).toBe('toolu_AGENT');
  });

  it('projects onto a live thinking-start message', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'thinking',
      data: { stage: 'start', blockId: 'tb1', startedAt: 1000 },
      agentMeta: SUBAGENT_META,
    });
    const msg = next.messages.find((m) => m.role === 'thinking');
    expect(msg?.model).toBe('claude-haiku-4-5-20251001');
    expect(msg?.parentToolUseId).toBe('toolu_AGENT');
  });

  it('patches the in-flight streaming message when subagent meta only arrives at isFinal', () => {
    let s = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'text',
      data: { text: 'streaming...', isFinal: false },
      persistId: 'c9',
    });
    expect(s.messages.find((m) => m.role === 'assistant')?.parentToolUseId).toBeUndefined();
    s = handleStreamEvent(s, {
      sessionId: 's1',
      type: 'text',
      data: { text: 'streaming...', isFinal: true },
      persistId: 'c9',
      agentMeta: SUBAGENT_META,
    });
    const msg = s.messages.find((m) => m.role === 'assistant');
    expect(msg?.model).toBe('claude-haiku-4-5-20251001');
    expect(msg?.parentToolUseId).toBe('toolu_AGENT');
    expect(buildSubagentModelMap(s.messages).get('toolu_AGENT')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('patches the thinking message when subagent meta only arrives at thinking final', () => {
    let s = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'thinking',
      data: { stage: 'start', blockId: 'tb9', startedAt: 1000 },
    });
    expect(s.messages.find((m) => m.role === 'thinking')?.parentToolUseId).toBeUndefined();
    s = handleStreamEvent(s, {
      sessionId: 's1',
      type: 'thinking',
      data: { stage: 'final', blockId: 'tb9', text: 'reasoning…', durationMs: 500 },
      agentMeta: SUBAGENT_META,
    });
    const msg = s.messages.find((m) => m.role === 'thinking');
    expect(msg?.model).toBe('claude-haiku-4-5-20251001');
    expect(msg?.parentToolUseId).toBe('toolu_AGENT');
    expect(buildSubagentModelMap(s.messages).get('toolu_AGENT')).toBe(
      'claude-haiku-4-5-20251001',
    );
  });

  it('main-thread assistant gets model but no parentToolUseId (stays out of the map)', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: 's1',
      type: 'text',
      data: { text: 'main answer', isFinal: true },
      persistId: 'c3',
      agentMeta: { model: 'claude-opus-4-8' },
    });
    const msg = next.messages.find((m) => m.role === 'assistant');
    expect(msg?.model).toBe('claude-opus-4-8');
    expect(msg?.parentToolUseId).toBeUndefined();
    expect(buildSubagentModelMap(next.messages).size).toBe(0);
  });
});
