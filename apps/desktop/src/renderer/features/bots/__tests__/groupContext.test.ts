import { describe, expect, it } from 'vitest';
import { BOT_GROUP_MESSAGE_MAX_CHARS, type BotGroupSummary } from '@cindy/maker-shared/botGroupChat';
import type { MessageRenderItem } from '@/components/chat/messageWorkGroups';
import { canForwardToGroup, groupContextText } from '../groupContext';

function message(clientId: string, content: string, fields: Partial<MessageRenderItem['message']> = {}): MessageRenderItem {
  return { type: 'message', key: clientId, message: { clientId, role: 'user', content, ...fields } };
}

describe('group context snapshot', () => {
  it('keeps only selected messages in conversation order, without duplicates or implicit fallback to all', () => {
    const items = [message('a', 'one'), message('b', 'unselected'), message('c', 'two', { role: 'assistant' }), message('c', 'repeat')];
    expect(groupContextText(items, ['c', 'a'], '用户')).toEqual({ text: '[用户]\none\n\n[AI]\ntwo', incomplete: false });
    expect(groupContextText(items, [], '用户').text).toBe('');
    expect(groupContextText(items, ['gone', 'a'], '用户')).toEqual({ text: '[用户]\none', incomplete: true });
  });

  it('excludes internal, unfinished, private and tool messages even for a full task', () => {
    const items = [
      message('1', 'hidden', { botPrivateReply: true }),
      message('2', 'partial', { role: 'assistant', isStreaming: true }),
      message('3', 'tool', { role: 'tool_result' }),
      message('4', 'synthetic', { isSyntheticTrigger: true }),
      message('5', 'subagent', { role: 'assistant', parentToolUseId: 'call_123' }),
      message('6', 'diagnostic', { diagnosticOnly: true }),
      { ...message('7', 'queued'), pending: true as const },
      message('8', 'password=example'),
    ];
    expect(groupContextText(items, undefined, 'User').text).toBe('[User]\npassword=[REDACTED]');
    expect(groupContextText(items, ['1', '3'], 'User')).toEqual({ text: '', incomplete: true });
  });

  it('offers a complete recent suffix only for oversized whole tasks', () => {
    const items = [message('a', 'x'.repeat(BOT_GROUP_MESSAGE_MAX_CHARS)), message('b', 'latest')];
    const snapshot = groupContextText(items, undefined, 'User');
    expect(snapshot.recent).toBe('[User]\nlatest');
    expect(snapshot.text.length).toBeGreaterThan(BOT_GROUP_MESSAGE_MAX_CHARS);
    expect(groupContextText(items, ['a', 'b'], 'User').recent).toBeUndefined();
    expect(groupContextText(items.reverse(), undefined, 'User').recent).toBe('');
  });

  it('limits destinations to writable groups and respects manager-only topics', () => {
    const group = { id: 'g', serverBacked: true, members: [{ isSelf: true, role: 'member', status: 'active' }] } as BotGroupSummary;
    expect(canForwardToGroup(group)).toBe(true);
    for (const change of [{ serverBacked: false }, { archived: true }, { dissolvedAt: 'today' }, { migrationPending: true },
      { conversationKind: 'direct' }, { chatMode: 'topic', topicPostPermission: 'managers' }] as const) {
      expect(canForwardToGroup({ ...group, ...change })).toBe(false);
    }
  });
});
