import { describe, expect, it } from 'vitest';
import type { HistoryMessageSource, HistoryViewSnapshot, HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { earlierHistoryAfter } from '@cindy/maker-shared/message-window';
import { historyAfter } from '../historyAfter';

describe('fork history display boundary', () => {
  const row = (id: string, time: number): HistoryMessageSource => ({ id, clientId: id, role: 'assistant', content: id, createdAt: new Date(time).toISOString() });
  const old = row('parent-answer', 99);
  const current = row('follow-up-answer', 100);
  const summary: HistoryWorkSummary = { key: 'parent-work', firstMessageId: old.id, lastMessageId: old.id, startedAtMs: 50, endedAtMs: 99, isStreaming: false, messageCount: 1, toolCount: 1, revision: '1' };
  const source: HistoryViewSnapshot<HistoryMessageSource> = {
    items: [{ type: 'work', key: summary.key, summary }, { type: 'messages', key: 'answers', messages: [old, current] }],
    details: new Map([[summary.key, { messages: [old], revision: '1', lastMessageId: old.id, loading: false, complete: true, error: null }]]),
    expanded: new Set(), hasMore: true, nextCursor: 'older', ready: true, loading: false, error: null,
  };

  it('shows only the child answer and stops paging at inherited history without changing stored context', () => {
    const visible = historyAfter(source, 100)!;
    expect(visible.items).toEqual([{ type: 'messages', key: 'answers', messages: [current] }]);
    expect(visible.details.get(summary.key)?.messages).toEqual([]);
    expect(visible.hasMore).toBe(false);
    expect(visible.nextCursor).toBeNull();
    expect(source.items).toHaveLength(2);
    expect(source.details.get(summary.key)?.messages).toEqual([old]);
  });

  it('applies the same boundary to earlier windows kept above missing pages', () => {
    const latest = { ...source, items: [{ type: 'messages' as const, key: 'later', messages: [row('newest', 200)] }] };
    const window = (messages: HistoryMessageSource[]) =>
      ({ items: [{ type: 'messages' as const, key: 'earlier', messages }], hasMore: true, nextCursor: 'before' });
    const partly = historyAfter({ ...latest, earlier: { windows: [window([old, current])], loading: true } }, 100)!;
    expect(partly.earlier?.windows).toEqual([
      { items: [{ type: 'messages', key: 'earlier', messages: [current] }], hasMore: false, nextCursor: null },
    ]);
    expect(partly).toMatchObject({ hasMore: true, nextCursor: 'older' });
    const inherited = historyAfter({ ...latest, earlier: { windows: [window([old])], loading: true } }, 100)!;
    expect(inherited.earlier).toBeUndefined();

    const cleared = { ...latest, earlier: { windows: [window([old]), window([current])], loading: false } };
    expect(earlierHistoryAfter(cleared, 100).earlier?.windows).toEqual([cleared.earlier.windows[1]]);
    expect(earlierHistoryAfter(cleared, 101)).toMatchObject({ items: latest.items, earlier: undefined });
    expect(earlierHistoryAfter(cleared, null)).toBe(cleared);
  });

  it('keeps pagination when all loaded messages belong to the child, and leaves ordinary tasks unchanged', () => {
    const later = { ...source, items: [{ type: 'messages' as const, key: 'later', messages: [current] }] };
    expect(historyAfter(later, 100)).toMatchObject({ hasMore: true, nextCursor: 'older' });
    expect(historyAfter(source, undefined)).toBe(source);
  });
});
