import { describe, it, expect } from 'vitest';

import {
  handleStreamEvent,
  EMPTY_SESSION_STATE,
  isOmittedThinkingPlaceholder,
  makerChatStore,
} from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';

const SESSION_ID = 's1';

function thinkingRow(
  clientId: string,
  content: Record<string, unknown>,
  agentKind: Message['agentKind'] = null,
): Message {
  return {
    id: `row-${clientId}`,
    clientId,
    sessionId: SESSION_ID,
    role: 'thinking',
    content,
    agentKind,
    createdAt: '2026-07-02T00:00:00.000Z',
  } as unknown as Message;
}

describe('isOmittedThinkingPlaceholder', () => {
  it('hits only on empty text AND zero duration', () => {
    expect(isOmittedThinkingPlaceholder('', 0)).toBe(true);
    expect(isOmittedThinkingPlaceholder('reasoning…', 0)).toBe(false);
    expect(isOmittedThinkingPlaceholder('', 500)).toBe(false);
    expect(isOmittedThinkingPlaceholder('reasoning…', 500)).toBe(false);
  });
});

describe('isNonAnchorHistoryRow — 历史初始页 backfill 判定', () => {
  const isNonAnchor = makerChatStore.__isNonAnchorHistoryRowForTest;

  it('被隐藏的 thinking 行算无锚点(否则整页被过滤后不会触发补页)', () => {
    expect(isNonAnchor(thinkingRow('t-red', { kind: 'thinking', text: '', durationMs: 0, isRedacted: true }))).toBe(true);
    expect(isNonAnchor(thinkingRow('t-pi-legacy', {
      kind: 'thinking',
      text: '[Reasoning redacted]',
      durationMs: 1,
      isRedacted: false,
    }, 'pi'))).toBe(true);
    expect(isNonAnchor(thinkingRow('t-empty', { kind: 'thinking', text: '', durationMs: 0, isRedacted: false }))).toBe(true);
  });

  it('有明文或有时长的 thinking 行是可见锚点,不触发补页', () => {
    expect(isNonAnchor(thinkingRow('t-text', { kind: 'thinking', text: 'real reasoning', durationMs: 0, isRedacted: false }))).toBe(false);
    expect(isNonAnchor(thinkingRow('t-dur', { kind: 'thinking', text: '', durationMs: 900, isRedacted: false }))).toBe(false);
    expect(isNonAnchor(thinkingRow('t-non-pi-marker', {
      kind: 'thinking',
      text: '[Reasoning redacted]',
      durationMs: 1,
      isRedacted: false,
    }, 'codex'))).toBe(false);
  });

  it('tool_result 仍算无锚点(orphan 会被丢弃),普通消息不算', () => {
    const row = (role: string): Message =>
      ({ id: 'r', clientId: 'c', sessionId: SESSION_ID, role, content: 'hi', createdAt: '2026-07-02T00:00:00.000Z' } as unknown as Message);
    expect(isNonAnchor(row('tool_result'))).toBe(true);
    expect(isNonAnchor(row('assistant'))).toBe(false);
    expect(isNonAnchor(row('user'))).toBe(false);
  });

  it('合成指令行算无锚点(渲染 null),否则混进一条就会提前停止回填', () => {
    const synthetic = (content: unknown): Message =>
      ({ id: 'r', clientId: 'c', sessionId: SESSION_ID, role: 'user', content, createdAt: '2026-07-02T00:00:00.000Z' } as unknown as Message);
    expect(isNonAnchor(synthetic('[UI_ACTION_TRIGGER] retry'))).toBe(true);
    expect(isNonAnchor(synthetic({ text: '[UI_ACTION_TRIGGER] retry' }))).toBe(true);
    expect(isNonAnchor(synthetic('帮我查一下'))).toBe(false);
    expect(isNonAnchor(synthetic({ text: '帮我查一下' }))).toBe(false);
  });

  it('已在提问卡上展示的回答行算无锚点,普通回答行仍是锚点', () => {
    const reply = (clientId: string): Message =>
      ({ id: 'r', clientId, sessionId: SESSION_ID, role: 'user', content: '> Q?\n\nA', createdAt: '2026-07-02T00:00:00.000Z' } as unknown as Message);
    expect(isNonAnchor(reply('question-reply:answered:q1:digest'))).toBe(true);
    expect(isNonAnchor(reply('question-reply:q1:digest'))).toBe(false);
  });

  it('子代理内部行算无锚点(buildRenderItems 整体剔除,漏登记会渲染 0 项)', () => {
    const subagentRow = (parentUuid: string, role = 'assistant'): Message =>
      ({
        id: 'r',
        clientId: 'c',
        sessionId: SESSION_ID,
        role,
        content: '子代理正文',
        agentMeta: { parentUuid },
        createdAt: '2026-07-02T00:00:00.000Z',
      } as unknown as Message);

    expect(isNonAnchor(subagentRow('toolu_01KzTJBHuSyQfTXT74MKLjgp'))).toBe(true);
    expect(isNonAnchor(subagentRow('call_abc123'))).toBe(true);
    expect(isNonAnchor(subagentRow('Task_1'))).toBe(true);
    expect(isNonAnchor(subagentRow('toolu_ABC', 'thinking'))).toBe(true);
  });

  it('legacy transcript 链边不算子代理,仍是可见锚点', () => {
    const legacyRow = (parentUuid: string): Message =>
      ({
        id: 'r',
        clientId: 'c',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: '父会话正文',
        agentMeta: { parentUuid },
        createdAt: '2026-07-02T00:00:00.000Z',
      } as unknown as Message);

    expect(isNonAnchor(legacyRow('preceding-user-uuid'))).toBe(false);
    expect(isNonAnchor(legacyRow('3d2ac20f-509c-4aff-ac12-842c75f56c6f'))).toBe(false);
  });
});

describe('handleStreamEvent — omitted thinking placeholder (live)', () => {
  it('drops a final-only empty thinking block (no start, durationMs=0)', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'final', blockId: 'tb-empty', text: '', durationMs: 0 },
    });
    expect(next.messages.find((m) => m.role === 'thinking')).toBeUndefined();
  });

  it('keeps a final-only thinking block that has content', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'final', blockId: 'tb-text', text: 'reasoning…', durationMs: 0 },
    });
    const msg = next.messages.find((m) => m.role === 'thinking');
    expect(msg?.content).toBe('reasoning…');
  });

  it('keeps an empty-text block whose duration is real (deltas streamed)', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'final', blockId: 'tb-dur', text: '', durationMs: 1200 },
    });
    const msg = next.messages.find((m) => m.role === 'thinking');
    expect(msg?.thinkingDurationMs).toBe(1200);
  });

  it('still finalizes a started (streamed) block normally', () => {
    let s = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'start', blockId: 'tb-live', startedAt: 1000 },
    });
    s = handleStreamEvent(s, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'delta', blockId: 'tb-live', text: 'partial ' },
    });
    s = handleStreamEvent(s, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'final', blockId: 'tb-live', text: 'partial reasoning', durationMs: 800 },
    });
    const msg = s.messages.find((m) => m.role === 'thinking');
    expect(msg?.content).toBe('partial reasoning');
    expect(msg?.isStreaming).toBe(false);
  });

  it('drops redacted thinking (加密推理无明文可读,不进渲染列表)', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'redacted', blockId: 'tb-red' },
    });
    expect(next.messages.find((m) => m.role === 'thinking')).toBeUndefined();
    expect(next.messages).toEqual(EMPTY_SESSION_STATE.messages);
  });

  it('removes an in-flight thinking placeholder when pi resolves it as redacted', () => {
    const started = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'start', blockId: 'pi-redacted', startedAt: 123 },
    });
    expect(started.messages).toEqual([
      expect.objectContaining({
        clientId: 'pi-redacted',
        role: 'thinking',
        isStreaming: true,
      }),
    ]);

    const redacted = handleStreamEvent(started, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'redacted', blockId: 'pi-redacted' },
    });
    expect(redacted.messages).toEqual([]);
  });

  it('redacted 事件带 agentMeta 时仍刷新 lastAgentMeta(不展示 ≠ 丢事件)', () => {
    const next = handleStreamEvent(EMPTY_SESSION_STATE, {
      sessionId: SESSION_ID,
      type: 'thinking',
      data: { stage: 'redacted', blockId: 'tb-red-meta' },
      agentMeta: { model: 'xai/grok-4.5', parentUuid: 'parent-1' },
    });
    expect(next.messages).toEqual(EMPTY_SESSION_STATE.messages);
    expect(next.lastAgentMeta).toEqual({ model: 'xai/grok-4.5', parentUuid: 'parent-1' });
  });
});

describe('mapServerMessages — omitted thinking placeholder (restore)', () => {
  it('filters empty/redacted/legacy-pi rows, keeps content / duration rows', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      thinkingRow('t-empty', { kind: 'thinking', text: '', durationMs: 0, isRedacted: false }),
      thinkingRow('t-text', { kind: 'thinking', text: 'real reasoning', durationMs: 0, isRedacted: false }),
      thinkingRow('t-dur', { kind: 'thinking', text: '', durationMs: 900, isRedacted: false }),
      thinkingRow('t-red', { kind: 'thinking', text: '', durationMs: 0, isRedacted: true }),
      thinkingRow('t-pi-legacy', {
        kind: 'thinking',
        text: '[Reasoning redacted]',
        durationMs: 1,
        isRedacted: false,
      }, 'pi'),
      thinkingRow('t-non-pi-marker', {
        kind: 'thinking',
        text: '[Reasoning redacted]',
        durationMs: 1,
        isRedacted: false,
      }, 'codex'),
    ]);
    const ids = mapped.map((m) => m.clientId);
    expect(ids).not.toContain('t-empty');
    expect(ids).toContain('t-text');
    expect(ids).toContain('t-dur');
    expect(ids).not.toContain('t-red');
    expect(ids).not.toContain('t-pi-legacy');
    expect(ids).toContain('t-non-pi-marker');
  });

  it('legacy rows without text/durationMs fields are treated as placeholders', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      thinkingRow('t-legacy', { kind: 'thinking' }),
    ]);
    expect(mapped.map((m) => m.clientId)).not.toContain('t-legacy');
  });
});

describe('mapServerMessages — 隐藏 thinking 仍是活动边界', () => {
  const mapServer = makerChatStore.__mapServerMessagesForTest;
  const row = (clientId: string, role: Message['role'], content: unknown, createdAt: string): Message => ({
    id: `row-${clientId}`, clientId, sessionId: SESSION_ID, role, content, createdAt,
  } as unknown as Message);
  const hiddenThinking = (clientId: string, createdAt: string) => row(
    clientId, 'thinking', { kind: 'thinking', text: '', durationMs: 0 }, createdAt,
  );

  it('marks the following visible row when a thinking placeholder is dropped', () => {
    const mapped = mapServer([
      row('u', 'user', 'Check the inbox', '2026-11-05T00:00:00.000Z'),
      row('wake', 'assistant', 'Woke up: inbox empty', '2026-11-05T00:01:00.000Z'),
      row('prose', 'assistant', 'Opening the second mailbox', '2026-11-05T00:02:00.000Z'),
      hiddenThinking('t-empty', '2026-11-05T00:03:00.000Z'),
      row('error', 'error', { message: 'Usage limit reached' }, '2026-11-05T00:04:00.000Z'),
    ]);
    expect(mapped.find((m) => m.clientId === 't-empty')).toBeUndefined();
    expect(mapped.find((m) => m.clientId === 'error')).toMatchObject({ hiddenThinkingBefore: true });
    expect(mapped.find((m) => m.clientId === 'prose')?.hiddenThinkingBefore).toBeUndefined();
  });

  it('marks the previous visible row when the placeholder is last', () => {
    const mapped = mapServer([
      row('u', 'user', 'Check the inbox', '2026-11-05T00:00:00.000Z'),
      row('prose', 'assistant', 'Opening the second mailbox', '2026-11-05T00:02:00.000Z'),
      hiddenThinking('t-trailing', '2026-11-05T00:03:00.000Z'),
    ]);
    expect(mapped.find((m) => m.clientId === 'prose')).toMatchObject({ hiddenThinkingAfter: true });
  });
});

describe('mapServerMessages — 未确认采样透传', () => {
  const mapServer = makerChatStore.__mapServerMessagesForTest;
  const assistantRow = (clientId: string, agentMeta: Record<string, unknown>): Message => ({
    id: `row-${clientId}`, clientId, sessionId: SESSION_ID, role: 'assistant',
    content: 'Opening the second mailbox', agentMeta, createdAt: '2026-11-05T00:02:00.000Z',
  } as unknown as Message);

  it('passes a pending sampling attempt through to the ChatMessage', () => {
    const mapped = mapServer([assistantRow('pending', { samplingAttemptPending: { runtimeId: 'rt-1' } })]);
    expect(mapped[0]).toMatchObject({ samplingAttemptPending: true });
  });

  it('maps a settled sampling attempt as an explicit false', () => {
    const mapped = mapServer([assistantRow('settled', { samplingAttemptPending: false })]);
    expect(mapped[0]).toMatchObject({ samplingAttemptPending: false });
    expect(Object.hasOwn(mapped[0] as object, 'samplingAttemptPending')).toBe(true);
  });

  it('clears a stale pending flag when the accepted snapshot is merged', () => {
    const merge = makerChatStore.__mergeMessagesForTest;
    const accepted = mapServer([assistantRow('reply', { samplingAttemptPending: false })]);
    const inMemory = mapServer([assistantRow('reply', { samplingAttemptPending: { runtimeId: 'rt-1' } })]);
    expect(inMemory[0]?.samplingAttemptPending).toBe(true);
    const merged = merge(accepted, inMemory);
    expect(merged.find((m) => m.clientId === 'reply')?.samplingAttemptPending).toBe(false);
  });
});
