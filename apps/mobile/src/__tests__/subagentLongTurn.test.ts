import { describe, expect, it } from 'vitest';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import { MAX_SUBAGENT_NEST_DEPTH } from '@/session/subagentGrouping';
import type { RemoteMessage } from '@/session/types';

const ROW_COUNT = 150_000;

function message(id: string, patch: Pick<RemoteMessage, 'role' | 'content'> & Partial<RemoteMessage>): RemoteMessage {
  return {
    id,
    clientId: id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function agent(id: string, parentUuid?: string): RemoteMessage {
  return message(id, {
    role: 'tool_use',
    toolUseId: id,
    content: { toolUseId: id, toolName: 'Agent', input: { description: id } },
    agentMeta: parentUuid ? { parentUuid } : null,
  });
}

function rows(create: (index: number) => RemoteMessage): RemoteMessage[] {
  return Array.from({ length: ROW_COUNT }, (_, index) => create(index));
}

function build(messages: readonly RemoteMessage[], isSessionStreaming: boolean): MobileMessageRenderItem[] {
  return buildMobileMessageRenderItems(messages, {
    isSessionStreaming,
    preserveSourceOrder: true,
    retainSyntheticTriggers: true,
  });
}

function messageIds(items: readonly MobileMessageRenderItem[]): string[] {
  return items.flatMap((item) => {
    if (item.type === 'work_group') return messageIds(item.children);
    return item.type === 'message' ? [item.message.source.id] : [];
  });
}

describe('a conversation with a subagent and more rows than a call can take as arguments', () => {
  it('keeps every row of a running turn that follows the subagent', () => {
    const replies = rows((index) => message(`reply-${index}`, { role: 'assistant', content: 'ok' }));
    const items = build([agent('agent'), ...replies], true);
    expect(items[0].type).toBe('subagent_group');
    expect(messageIds(items)).toEqual(replies.map((row) => row.id));
  });

  it('keeps every row before a subagent whose turn continues, and the continuation once', () => {
    const turns = rows((index) => message(`row-${index}`, { role: index % 2 ? 'assistant' : 'user', content: 'ok' }));
    const continuation = message('continue', { role: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
    const items = build([...turns, agent('agent'), continuation], false);
    expect(messageIds(items)).toEqual([...turns.map((row) => row.id), 'continue']);
  });

  it('keeps every row of a subagent nested too deep to group', () => {
    const agents = Array.from({ length: MAX_SUBAGENT_NEST_DEPTH + 1 }, (_, depth) =>
      agent(`agent-${depth}`, depth > 0 ? `agent-${depth - 1}` : undefined));
    const agentMeta = { parentUuid: agents.at(-1)!.id };
    const replies = rows((index) => message(`reply-${index}`, { role: 'assistant', content: 'ok', agentMeta }));
    const items = build([...agents, ...replies], true);
    expect(items[0].type).toBe('subagent_group');
    expect(messageIds(items)).toEqual(replies.map((row) => row.id));
  });
});
