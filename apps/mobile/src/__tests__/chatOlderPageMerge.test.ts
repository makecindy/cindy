import { describe, expect, it } from 'vitest';
import { mergeConcurrentOlderChatPage, type ChatMessage, type ChatPage } from '@/chat/chatServerClient';

const row = (id: string, seq: number, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id, seq: String(seq), revision: 1, authorId: 'member', author: { kind: 'human', name: 'Member' },
  createdAt: '2026-10-09', deleted: false, threadRootId: null, content: [], ...fields,
});
const page = (messages: ChatMessage[], before: string | null = '100'): ChatPage => ({
  snapshot: {
    room: { id: 'room', name: 'Room', kind: 'group', archived: false, created_at: '2026-10-09',
      updated_at: '2026-10-09', revision: 1, response_mode: 'all', speaking_mode: 'auto' },
    cursor: '101', messages: [], members: [],
  },
  messages, before, historyRevision: 'generation',
});

describe('merging an older chat page after an in-flight live update', () => {
  const previous = page([row('first', 100)]);
  const loaded = page([row('first', 100), row('older', 99), row('deleted', 98), row('deleted-root', 97)], null);
  const current: ChatPage = {
    ...page([row('latest', 102), row('first', 100, { revision: 3, title: 'Live edit' })]),
    snapshot: { ...previous.snapshot, cursor: '103', deletedRootIds: ['deleted-root'] },
    messageUpdates: [row('deleted', 98, { revision: 2, deleted: true })],
  };

  it('keeps current content and cursor while inserting only older, not-already-present rows', () => {
    const withDuplicate = { ...loaded, messages: [...loaded.messages, row('older', 99)] };
    const result = mergeConcurrentOlderChatPage(previous, current, withDuplicate);
    expect(result?.before).toBeNull();
    expect(result?.snapshot).toBe(current.snapshot);
    expect(result?.messages.map(message => [message.id, message.revision, message.deleted])).toEqual([
      ['latest', 1, false], ['first', 3, false], ['older', 1, false], ['deleted', 2, true], ['deleted-root', 1, true],
    ]);
    expect(result?.messages[1]).toBe(current.messages[1]);
  });

  it('rejects a different predecessor, generation, room or topic and a nonadvancing cursor', () => {
    expect(mergeConcurrentOlderChatPage(previous, { ...current, before: '80' }, loaded)).toBeNull();
    expect(mergeConcurrentOlderChatPage(previous, { ...current, historyRevision: 'reset' }, loaded)).toBeNull();
    expect(mergeConcurrentOlderChatPage(previous, current, { ...loaded, historyRevision: 'reset' })).toBeNull();
    expect(mergeConcurrentOlderChatPage(previous, { ...current, threadRootId: 'other-thread' }, loaded)).toBeNull();
    expect(mergeConcurrentOlderChatPage(previous, current, { ...loaded, before: '100' })).toBeNull();
    expect(mergeConcurrentOlderChatPage(previous, { ...current, snapshot: {
      ...current.snapshot, room: { ...current.snapshot.room, id: 'other' },
    } }, loaded)).toBeNull();
  });
});
