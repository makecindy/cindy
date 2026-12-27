import { describe, expect, it } from 'vitest';
import { buildSideChatTabs, sideChatSplit, sideChatTabState, visibleParentMessages } from '../session/sideChatSplit';
import type { RemoteMessage, RemoteSession } from '../session/types';

const chat = { source: 'side-chat', id: 'child', parentSessionId: 'main' } as const;

describe('iPhone side chat split', () => {
  it('allocates 60% of the safe width to the parent on wide phones', () => {
    expect(sideChatSplit(true, chat, 820, 430, null)).toMatchObject({ mainWidth: 492, chatWidth: 328 });
  });

  it('keeps the right history readable on smaller phones', () => {
    expect(sideChatSplit(true, chat, 734, 393, null)).toMatchObject({ mainWidth: 414, chatWidth: 320 });
    expect(sideChatSplit(true, chat, 599, 320, null)).toBeNull();
  });

  it('clamps drag bounds and restores the requested width after rotation', () => {
    expect(sideChatSplit(true, chat, 800, 390, 20)?.mainWidth).toBe(280);
    expect(sideChatSplit(true, chat, 800, 390, 780)?.chatWidth).toBe(320);
    expect(sideChatSplit(true, chat, 390, 800, 360)).toBeNull();
    expect(sideChatSplit(true, chat, 800, 390, 360)?.mainWidth).toBe(360);
  });

  it('rejects unsupported windows, regular tasks and malformed parent links', () => {
    expect(sideChatSplit(false, chat, 800, 390, null)).toBeNull();
    expect(sideChatSplit(true, { id: 'main' }, 800, 390, null)).toBeNull();
    expect(sideChatSplit(true, { ...chat, parentSessionId: chat.id }, 800, 390, null)).toBeNull();
    expect(sideChatSplit(true, { ...chat, parentSessionId: null }, 800, 390, null)).toBeNull();
  });

  it('excludes cleared messages and messages from other sessions', () => {
    const row = (sessionId: string, time: number) => ({ sessionId, createdAt: new Date(time).toISOString() } as RemoteMessage);
    const latest = row('main', 3);
    expect(visibleParentMessages([row('main', 1), row('child', 3), latest], 'main', new Date(2).toISOString()))
      .toEqual([latest]);
  });

  it('keeps the history boundary when the inactive pane displays a child', () => {
    const row = (time: number) => ({ sessionId: chat.id, createdAt: new Date(time).toISOString() } as RemoteMessage);
    expect(visibleParentMessages([row(1), row(2), row(3)], chat.id, null, new Date(2).toISOString()))
      .toEqual([row(2), row(3)]);
    expect(visibleParentMessages([row(1), row(2), row(3)], chat.id, new Date(2).toISOString(), new Date(1).toISOString()))
      .toEqual([row(3)]);
  });

  it('numbers by creation time and keeps the number when pinning or renaming', () => {
    const row = (id: string, time: number) =>
      ({ ...chat, id, status: 'active', createdAt: new Date(time).toISOString() } as RemoteSession);
    const a = row('a', 1), b = row('b', 2);
    const tabs = buildSideChatTabs('main', [b, a, b, { ...row('c', 3), status: 'deleted' },
      { ...row('d', 4), parentSessionId: 'other' }, { ...a, id: 'main' }], { ...a, title: 'latest' },
      { pinned: new Set(['b']), labels: new Map([['b', 'Review']]) }, index => 'Follow-up ' + index);
    expect(tabs.map(tab => [tab.row.id, tab.label, tab.number, tab.pinned])).toEqual([
      ['b', 'Review', 2, true], ['a', 'Follow-up 1', 1, false],
    ]);
    expect(tabs[1].row.title).toBe('latest');
  });

  it('prioritizes waiting and running, and only marks inactive tabs unread', () => {
    expect(sideChatTabState('needs-interaction', true, true, false)).toBe('waiting');
    expect(sideChatTabState('running', false, true, false)).toBe('running');
    expect(sideChatTabState(undefined, true, false, true)).toBe('running');
    expect(sideChatTabState('completed', false, true, false)).toBe('unread');
    expect(sideChatTabState('completed', false, true, true)).toBe('idle');
  });
});
