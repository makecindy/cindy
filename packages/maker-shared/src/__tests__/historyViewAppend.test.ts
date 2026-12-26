import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController } from '../historyViewController.js';
import type { HistoryMessageSource, HistoryViewItem, HistoryViewPage, HistoryWorkSummary } from '../historyView.js';

const message = (id: string): HistoryViewItem<HistoryMessageSource> => ({
  type: 'messages', key: id, messages: [{ id, clientId: id, role: 'user', content: id, createdAt: new Date(1).toISOString() }],
});

const work = (patch: Partial<HistoryWorkSummary> = {}): HistoryViewItem<HistoryMessageSource> => ({
  type: 'work', key: 'work-a', summary: {
    key: 'work-a', anchorClientId: 'a', firstMessageId: 't1', lastMessageId: 't2',
    startedAtMs: 1, endedAtMs: 2, isStreaming: false, messageCount: 2, toolCount: 1, revision: 't2:2:hash:epoch:1', ...patch,
  },
});

const page = (items: HistoryViewItem<HistoryMessageSource>[]): HistoryViewPage<HistoryMessageSource> => ({
  version: 1, items, hasMore: false, nextCursor: null,
});

async function section(first: HistoryViewItem<HistoryMessageSource>[]) {
  const read = vi.fn(async () => page(first));
  const details = vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }));
  const view = new HistoryViewController<HistoryMessageSource>({ page: read, details, expanded: vi.fn(async () => undefined) });
  await view.refresh();
  return { view, read, details };
}

describe('appending a following history page', () => {
  it('accepts an overlap whose work revision only changed because the session was written to', async () => {
    const { view, read } = await section([message('q1'), work(), message('a1')]);
    const next = work({ revision: 't2:2:hash:epoch:2' });
    read.mockResolvedValueOnce(page([message('q1'), next, message('a1'), message('q2')]));
    expect(await view.appendFollowingPage('q3', () => true)).toBe(true);
    expect(view.getSnapshot().items.map(item => item.key)).toEqual(['q1', 'work-a', 'a1', 'q2']);
    expect(view.getSnapshot().items[1]).toBe(next);
  });

  it.each([
    ['first message', { firstMessageId: 't0' }],
    ['last message', { lastMessageId: 't3' }],
    ['message count', { messageCount: 3 }],
    ['tool count', { toolCount: 2 }],
  ] as const)('still rejects an overlap whose work %s changed', async (_label, patch) => {
    const { view, read } = await section([message('q1'), work(), message('a1')]);
    const before = view.getSnapshot();
    read.mockResolvedValueOnce(page([message('q1'), work({ ...patch, revision: 'changed' }), message('a1'), message('q2')]));
    expect(await view.appendFollowingPage('q3', () => true)).toBe(false);
    expect(view.getSnapshot()).toBe(before);
  });

  it('reloads the details of an expanded work group when its overlapping revision changes', async () => {
    const { view, read, details } = await section([message('q1'), work(), message('a1')]);
    view.setExpanded('work-a', true);
    await vi.waitFor(() => expect(view.getSnapshot().details.get('work-a')?.complete).toBe(true));
    read.mockResolvedValueOnce(page([message('q1'), work({ revision: 't2:2:hash:epoch:2' }), message('a1'), message('q2')]));
    expect(await view.appendFollowingPage('q3', () => true)).toBe(true);
    await vi.waitFor(() => expect(view.getSnapshot().details.get('work-a'))
      .toMatchObject({ complete: true, revision: 't2:2:hash:epoch:2' }));
    expect(details).toHaveBeenCalledTimes(2);
  });
});
