import { describe, expect, it, vi } from 'vitest';
import { throwIpcError } from '../../../utils/ipcValidate';
import { createHistoryViewReader } from '../historyViewReader';
import { withHistoryArtifacts } from '../historyViewOutline';
import { displayedHistorySnapshot, HistoryViewController, historyLoadedItems, historyViewLeaves, historyWorkSummaries, projectHistoryView, type HistoryMessageSource, type HistoryViewItem } from '@cindy/maker-shared/message-window';
function row(n: number, role = 'thinking'): HistoryMessageSource {
  return { id: String(n), clientId: `c${n}`, rowid: n, role, content: 'body '.repeat(200), createdAt: new Date(1700000000000 + n).toISOString() };
}
function reader(source: HistoryMessageSource[]) {
  const list = vi.fn(async (_sid: string, opts: { before?: string; after?: string; limit: number }) => {
    const start = opts.after ? source.findIndex((r) => r.id === opts.after) + 1 : 0;
    const end = opts.before ? source.findIndex((r) => r.id === opts.before) : source.length;
    const selected = source.slice(start, end);
    return (opts.after ? selected.slice(0, opts.limit) : selected.slice(-opts.limit)).reverse();
  });
  const anchor = async (_sid: string, id: string) => {
    const found = source.find((r) => r.id === id);
    if (!found) throwIpcError('NOT_FOUND', 'History range changed');
    return found;
  };
  return { list, api: createHistoryViewReader({ list, anchor, running: () => false }) };
}
function coveredIds(source: HistoryMessageSource[], items: readonly HistoryViewItem<HistoryMessageSource>[]): string[] {
  return historyViewLeaves(items).flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id)
    : source.slice(Number(item.summary.firstMessageId), Number(item.summary.lastMessageId) + 1).map((message) => message.id));
}
async function walkHistory(
  api: ReturnType<typeof createHistoryViewReader<HistoryMessageSource>>, source: HistoryMessageSource[], lazy: boolean,
) {
  const received: HistoryViewItem<HistoryMessageSource>[] = [];
  const cursors: string[] = [];
  let before: string | undefined;
  do {
    const page = await api.page('s', before, lazy);
    expect(page.items.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
    received.unshift(...page.items);
    if (page.nextCursor) {
      expect(Number(page.nextCursor)).toBeLessThan(Number(before ?? source.length));
      cursors.push(page.nextCursor);
    }
    expect(page.hasMore).toBe(page.nextCursor !== null);
    before = page.nextCursor ?? undefined;
    expect(cursors.length).toBeLessThan(80);
  } while (before);
  return { received, cursors };
}
describe('host history view', () => {
  it('batch-validates page endpoints and rejects invalidated history before publishing', async () => {
    const source = [row(0, 'user'), row(1, 'assistant')];
    const base = reader(source);
    const anchor = vi.fn(async (_sid: string, id: string) => source.find(r => r.id === id)!);
    const validate = vi.fn(async (_sid: string, _ids: string[]) => {});
    const api = createHistoryViewReader({ list: base.list, anchor, validate, running: () => false });
    expect((await api.page('s')).items.length).toBeGreaterThan(0);
    expect(validate).toHaveBeenCalledExactlyOnceWith('s', ['0', '1']);
    expect(anchor).not.toHaveBeenCalled();
    validate.mockRejectedValueOnce(new Error('History range changed'));
    await expect(api.page('s')).rejects.toThrow('History range changed');
  });

  it('replaces an abandoned older read without letting its late completion replace the cached retry', async () => {
    const old = Promise.withResolvers<HistoryMessageSource[]>();
    const next = Promise.withResolvers<HistoryMessageSource[]>();
    const source = [row(0, 'user'), row(1, 'user'), row(2, 'user')];
    const list = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const api = createHistoryViewReader<HistoryMessageSource>({
      list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'stable', anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
    });
    const pending = api.page('s', '2', true);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const retry = api.page('s', '2', true, { retryPending: true });
    const joined = api.page('s', '2', true);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    next.resolve([source[1]]);
    const fresh = await retry;
    expect(await joined).toEqual(fresh);
    old.resolve([source[0]]);
    expect(await pending).not.toEqual(fresh);
    expect(await api.page('s', '2', true)).toEqual(fresh);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('shares in-flight closed pages, fans out shape callbacks and caches the settled page until the revision moves', async () => {
    const source = [row(0, 'user'), row(1), row(2, 'assistant')];
    const base = reader(source);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const list = vi.fn(async (...args: Parameters<typeof base.list>) => { await gate; return base.list(...args); });
    let scope = 'local';
    let revision = 'owner-a:1';
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
      shareScope: () => scope });
    const firstShape = vi.fn(), secondShape = vi.fn();
    const a = api.page('s', undefined, true, { onShape: firstShape });
    const b = api.page('s', undefined, true, { onShape: secondShape });
    release();
    const [first, second] = await Promise.all([a, b]);
    expect(first).toEqual(second);
    expect(first.items.map(item => item.type)).toEqual(['messages', 'work', 'messages']);
    expect(firstShape).toHaveBeenCalledTimes(1);
    expect(secondShape).toHaveBeenCalledWith(firstShape.mock.calls[0][0]);
    expect(list).toHaveBeenCalledTimes(1);
    const replayedShape = vi.fn();
    await api.page('s', undefined, true, { onShape: replayedShape });
    expect(list).toHaveBeenCalledTimes(1);
    expect(replayedShape).toHaveBeenCalledWith(firstShape.mock.calls[0][0]);
    revision = 'owner-a:2';
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
    const local = api.page('s', undefined, true);
    scope = 'device-link';
    await Promise.all([local, api.page('s', undefined, true)]);
    expect(list).toHaveBeenCalledTimes(3);
  });
  it('never caches a page projected while the session was running', async () => {
    const source = [row(0, 'user'), row(1), { ...row(2, 'tool_result'), toolUseId: 't9', content: 'ok' }];
    const base = reader(source);
    const list = vi.fn(base.list);
    let runningCalls = 0;
    const running = vi.fn(() => ++runningCalls === 3);
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'owner-a:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running });
    const first = await api.page('s', undefined, true);
    expect(first.items.some((item) => item.type === 'work' && item.summary.isStreaming)).toBe(true);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('never caches a page that carries a row owned by the live source', async () => {
    const source = [row(0, 'user'), row(1, 'assistant')];
    const base = reader(source);
    const list = vi.fn(base.list);
    let live: HistoryMessageSource[] = [{ ...row(2, 'assistant'), id: 'live-1' }];
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'owner-a:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
      live: () => live });
    await api.page('s', undefined, true);
    live = [];
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('does not serve a settled page while the live source still holds rows', async () => {
    const source = [row(0, 'user'), row(1, 'assistant')];
    const base = reader(source);
    const list = vi.fn(base.list);
    let live: HistoryMessageSource[] = [];
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'owner-a:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
      live: () => live });
    await api.page('s', undefined, true);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(1);
    live = [{ ...row(2, 'assistant'), id: 'live-1' }];
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('never caches a page whose work summary keeps a live row id', async () => {
    const liveThinking = { ...row(1, 'thinking'), id: 'history-live:c1' };
    const source: HistoryMessageSource[] = [
      row(0, 'user'), liveThinking, { ...row(2, 'tool_result'), toolUseId: 't9', content: 'ok' },
    ];
    const base = reader(source);
    const list = vi.fn(base.list);
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'owner-a:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
      isVolatileItemId: id => id.startsWith('history-live:') });
    const page = await api.page('s', undefined, true);
    const work = page.items.find((item) => item.type === 'work');
    if (!work || work.type !== 'work') throw new Error('missing work');
    expect(work.summary.liveMessageIds).toEqual(['history-live:c1']);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('never reuses pages with live-projected rows or a moved revision', async () => {
    const source = [row(0, 'user'), row(1, 'assistant')];
    const base = reader(source);
    const list = vi.fn(base.list);
    let revision = 'owner-a:1';
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
      isVolatileItemId: id => id.startsWith('history-live:') });
    const liveBase = reader([...source, { ...row(2, 'user'), id: 'history-live:x' }]);
    list.mockImplementationOnce((...args: Parameters<typeof base.list>) => liveBase.list(...args)).mockImplementationOnce(base.list);
    await api.page('s', undefined, true);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
    revision = 'owner-a:3';
    list.mockImplementationOnce(async (...args: Parameters<typeof base.list>) => {
      const result = await base.list(...args);
      revision = 'owner-a:4';
      return result;
    });
    await api.page('s', undefined, true);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('expires idle revisions independently without reading history or extending TTL on hits', async () => {
    vi.useFakeTimers();
    try {
      const source = [row(0, 'user'), row(1, 'assistant')];
      const list = vi.fn(reader(source).list);
      let version = 'one';
      const revision = vi.fn(async () => version);
      const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
        revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
      expect(vi.getTimerCount()).toBe(0);
      await api.page('s', undefined, true);
      vi.advanceTimersByTime(5_000);
      version = 'two';
      const second = await api.page('s', undefined, true);
      vi.setSystemTime(Date.now() + 86_400_000);
      expect(await api.page('s', undefined, true)).toBe(second);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(25_000);
      expect(await api.page('s', undefined, true)).toBe(second);
      vi.advanceTimersByTime(5_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(list).toHaveBeenCalledTimes(2);
      expect(revision).toHaveBeenCalledTimes(4);
      await api.page('s', undefined, true);
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps running-task pages uncached and drops failed pages instead of caching them', async () => {
    const source = [row(0, 'user'), row(1, 'assistant')];
    const base = reader(source);
    const list = vi.fn(base.list);
    let running = false;
    let revision = 'rev-1';
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => running });
    await api.page('s', undefined, true);
    running = true;
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
    running = false;
    revision = 'rev-2';
    list.mockRejectedValueOnce(new Error('read failed'));
    await expect(api.page('s', undefined, true)).rejects.toThrow('read failed');
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(4);
  });
  it('reaches a long run through compact outlines and keeps SDK metadata in hydrated details', async () => {
    const source = [row(0, 'user'), ...Array.from({ length: 1100 }, (_, i) => ({
      ...row(i + 1), content: 'thinking', agentMeta: { uuid: `sdk-${i}`, usage: { details: 'x'.repeat(9000) } },
    })), { ...row(1101, 'assistant'), agentMeta: { turnCompleted: true } }];
    const base = reader(source);
    const outlined = reader(source.map(withHistoryArtifacts));
    const api = createHistoryViewReader({ list: base.list, outline: outlined.list,
      hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      anchor: async (_sid, id, outline) => {
        const found = source.find(r => r.id === id)!;
        return outline ? withHistoryArtifacts(found) : found;
      }, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(page.hasMore).toBe(false);
    expect(page.items.map(item => item.type)).toEqual(['messages', 'work', 'messages']);
    const work = page.items[1];
    if (work.type !== 'work') throw new Error('missing work');
    const details = await api.details('s', work.summary);
    expect(details.messages[0].agentMeta).toEqual(source[1].agentMeta);
    expect(details.hasMore).toBe(true);
  });
  it('returns the same latest page from the first outlined chunk when a steer message sits inside an earlier turn', async () => {
    let n = 0;
    const source: HistoryMessageSource[] = [row(n++, 'user')];
    for (let i = 0; i < 300; i++) source.push(row(n++));
    source.push({ ...row(n++, 'user'), agentMeta: { delivery: 'steer' } });
    for (let i = 0; i < 5; i++) source.push(row(n++));
    for (let i = 0; i < 6; i++) {
      source.push(row(n++, 'user'), row(n++), { ...row(n++, 'assistant'), agentMeta: { turnCompleted: true } });
    }
    const outlined = reader(source.map(withHistoryArtifacts));
    const lazy = createHistoryViewReader({ list: reader(source).list, outline: outlined.list,
      hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
    const shape = (page: Awaited<ReturnType<typeof lazy.page>>) => ({ hasMore: page.hasMore, cursor: page.nextCursor,
      items: page.items.map(item => item.type === 'work' ? `work:${item.summary.firstMessageId}-${item.summary.lastMessageId}`
        : `messages:${item.messages.map(message => message.id).join(',')}`) });
    expect(shape(await lazy.page('s', undefined, true))).toEqual(shape(await reader(source).api.page('s')));
  });
  it('pages settled plugin work by visible groups and retains every call in details', async () => {
    const source: HistoryMessageSource[] = [row(0, 'user')];
    for (let n = 1; n <= 80; n++) {
      source.push({ ...row(n * 2 - 1, 'tool_use'), content: {
        toolName: 'mcp:cindy:ghost_call', toolUseId: `t${n}`, input: { ghost_id: 'simulator', tool: 'tap' },
      } }, { ...row(n * 2, 'tool_result'), toolUseId: `t${n}`, content: 'ok' });
    }
    source.push({ ...row(161, 'assistant'), content: 'Done', agentMeta: { turnCompleted: true } });
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, outline: base.list,
      hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(page.items.map(item => item.type)).toEqual(['messages', 'work', 'messages']);
    expect(page.hasMore).toBe(false);
    const work = page.items[1];
    if (work.type !== 'work') throw new Error('missing work');
    expect((await api.details('s', work.summary)).messages.map(r => r.id))
      .toEqual(source.slice(1, -1).map(r => r.id));
  });
  it('paginates visible items across a long hidden run without splitting or sending its bodies', async () => {
    const source = [row(0, 'user'), ...Array.from({ length: 600 }, (_, i) => row(i + 1)), row(601, 'assistant')];
    const { api, list } = reader(source);
    const page = await api.page('s');
    expect(page.items.map((item) => item.type)).toEqual(['messages', 'work', 'messages']);
    expect(page.hasMore).toBe(false);
    expect(list).toHaveBeenCalledTimes(7);
    expect(JSON.stringify(page).length).toBeLessThan(JSON.stringify(source).length / 100);
    const work = page.items[1];
    if (work.type !== 'work') throw new Error('missing summary');
    const received: string[] = [];
    let after: string | undefined;
    do {
      const details = await api.details('s', work.summary, after);
      received.push(...details.messages.map((item) => item.id));
      after = details.nextCursor ?? undefined;
    } while (after);
    expect(received).toEqual(source.slice(1, -1).map((item) => item.id));
  });
  it('walks multiple visible pages without losing or duplicating source ranges', async () => {
    const source = Array.from({ length: 45 }, (_, turn) => [row(turn * 3, 'user'), row(turn * 3 + 1), row(turn * 3 + 2, 'assistant')]).flat();
    const { api } = reader(source);
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await api.page('s', before);
      expect(page.items.length).toBeLessThanOrEqual(20);
      for (const item of page.items) {
        if (item.type === 'messages') seen.push(...item.messages.map((message) => message.id));
        else seen.push(...(await api.details('s', item.summary)).messages.map((message) => message.id));
      }
      before = page.nextCursor ?? undefined;
    } while (before);
    expect(seen.sort((a, b) => Number(a) - Number(b))).toEqual(source.map((message) => message.id));
  });

  it('keeps an interrupted turn folded when its cost-stamped answer starts the newer page', async () => {
    let n = 0;
    const say = (content: string, agentMeta?: object) => ({ ...row(n++, 'assistant'), content, ...(agentMeta ? { agentMeta } : {}) });
    const source: HistoryMessageSource[] = [row(n++, 'user')];
    for (let i = 0; i < 30; i++) source.push(say(`Still building ${i}`), row(n++));
    source.push({ ...row(n++, 'user'), agentMeta: { delivery: 'steer' } }, row(n++));
    const answer = say('Checking CI', { turnCompleted: false, turnCost: { amount: 5, currency: 'USD' } });
    source.push(answer, row(n++));
    for (let i = 0; i < 9; i++) source.push(row(n++, 'user'), say('Done', { turnCompleted: true }));
    const { api } = reader(source);
    const latest = await api.page('s');
    expect(latest.items).toHaveLength(20);
    expect(latest.nextCursor).toBe(answer.id);
    const older = await api.page('s', latest.nextCursor!);
    expect(older.items.map((item) => item.type === 'work' ? 'work' : item.messages[0].role))
      .toEqual(['user', 'work', 'user', 'work']);
    expect(older.hasMore).toBe(false);
  });

  it('recovers every in-flight block and automatically continues across their byte boundary', async () => {
    const stored = [row(0, 'user')];
    const live = [1, 2].map((n) => ({ ...row(n), id: `history-live:c${n}`, content: 'x'.repeat(200000) }));
    const base = reader(stored);
    const api = createHistoryViewReader({ list: base.list, running: () => true, live: () => live,
      anchor: async (_sid: string, id: string) => {
        const found = [...stored, ...live].find((message) => message.id === id);
        if (!found) throw new Error('not found');
        return found;
      },
    });
    const page = await api.page('s');
    const work = page.items.find((item) => item.type === 'work');
    if (work?.type !== 'work') throw new Error('missing work');
    const first = await api.details('s', work.summary);
    expect(first.messages.map((message) => message.clientId)).toEqual(['c1']);
    expect(first.hasMore).toBe(true);
    const second = await api.details('s', work.summary, first.nextCursor!);
    expect(second.messages.map((message) => message.clientId)).toEqual(['c2']);
    expect(second.hasMore).toBe(false);
  });

  it('bounds live anchor reads to each delivered page after persistence, preserving reference cursors', async () => {
    const source = Array.from({ length: 2000 }, (_, n) => ({ ...row(n), content: 'x'.repeat(4000) }));
    const ids = source.map((message) => `history-live:${message.clientId}`);
    const anchor = vi.fn(async (_sid: string, id: string) => {
      const index = id.startsWith('history-live:c') ? Number(id.slice('history-live:c'.length)) : Number(id);
      return source[index];
    });
    const api = createHistoryViewReader({ list: vi.fn(), anchor, running: () => true });
    const ref = { key: 'w', firstMessageId: ids[0], lastMessageId: ids.at(-1)!, liveMessageIds: ids };
    const received: string[] = [];
    let after: string | undefined;
    do {
      anchor.mockClear();
      const page = await api.details('s', ref, after);
      received.push(...page.messages.map((message) => message.id));
      expect(anchor.mock.calls.length).toBeLessThanOrEqual(page.messages.length * 2 + 3);
      if (page.hasMore) expect(page.nextCursor).toBe(`history-live:${page.messages.at(-1)!.clientId}`);
      after = page.nextCursor ?? undefined;
    } while (after);
    expect(received).toEqual(source.map((message) => message.id));
  });

  it('does not read future live bodies while the stored range still has another page', async () => {
    const source = [row(1), row(2), row(3)].map((message) => ({ ...message, content: 'x'.repeat(200000) }));
    const ids = ['history-live:c4', 'history-live:c5', 'history-live:c6'];
    const base = reader(source);
    const anchor = vi.fn(async (_sid: string, id: string) => source.find((message) => message.id === id) ?? { ...row(6), id });
    const api = createHistoryViewReader({ list: base.list, anchor, running: () => true });
    const page = await api.details('s', { key: 'w', firstMessageId: '1', lastMessageId: ids[2],
      firstStoredMessageId: '1', lastStoredMessageId: '3', liveMessageIds: ids });
    expect(page.messages.map((message) => message.id)).toEqual(['1']);
    expect(page.nextCursor).toBe('1');
    expect(anchor.mock.calls.map((call) => call[1]).filter((id) => ids.includes(id))).toEqual([ids[2]]);
  });

  it.each(['clear', 'rewind', 'middle'])('rejects a live page invalidated after collection: %s', async (change) => {
    const source = new Map([1, 2, 3, 4].map((n) => [`history-live:c${n}`, { ...row(n), id: `history-live:c${n}`, content: 'x'.repeat(80000) }]));
    const ids = [...source.keys()];
    const api = createHistoryViewReader({ list: vi.fn(), running: () => true,
      anchor: async (_sid: string, id: string) => {
        const message = source.get(id);
        if (!message) throwIpcError('NOT_FOUND', 'History range changed');
        if (id === ids[3]) {
          if (change === 'clear') source.clear();
          else source.delete(change === 'middle' ? ids[1] : ids[3]);
        }
        return message;
      },
    });
    await expect(api.details('s', { key: 'w', firstMessageId: ids[0], lastMessageId: ids[3], liveMessageIds: ids }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects same-millisecond backwards ranges and detail cursors beyond the upper rowid', async () => {
    const source = [row(1), row(2), row(3)].map((r) => ({ ...r, createdAt: row(0).createdAt }));
    const { api } = reader(source);
    await expect(api.details('s', { key: 'w', firstMessageId: '2', lastMessageId: '1' })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] Invalid history range' });
    await expect(api.details('s', { key: 'w', firstMessageId: '1', lastMessageId: '2' }, '3')).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] Invalid detail cursor' });
    expect((await api.details('s', { key: 'w', firstMessageId: '1', lastMessageId: '2' })).messages.map((r) => r.id)).toEqual(['1', '2']);
  });
  it('does not publish a snapshot when clear invalidates rows during scanning', async () => {
    const source = [row(0, 'user'), row(1), row(2, 'assistant')];
    const { api, list } = reader(source);
    const implementation = list.getMockImplementation()!;
    list.mockImplementationOnce(async (...args) => { const result = await implementation(...args); source.length = 0; return result; });
    await expect(api.page('s')).rejects.toMatchObject({ code: 'NOT_FOUND', message: '[NOT_FOUND] History range changed' });
  });
  it.each(['raw scan', 'outline scan', 'hydrate'])('rejects a cursor answer rewound during %s', async (phase) => {
    const source = [row(0, 'user'), row(1),
      { ...row(2, 'assistant'), content: 'Continuing', agentMeta: { turnCompleted: true } }, row(3),
      { ...row(4, 'assistant'), content: '# Result\nDelivered', agentMeta: { turnCompleted: true } }];
    const base = reader(source);
    const read = vi.fn(async (sid: string, opts: { before?: string; limit: number }) => {
      const rows = await base.list(sid, opts);
      if (phase !== 'hydrate') source.pop();
      return rows;
    });
    const api = createHistoryViewReader({ list: read, outline: read,
      hydrate: async (_sid, ids) => {
        const rows = source.filter((message) => ids.includes(message.id));
        if (phase === 'hydrate') source.pop();
        return rows;
      },
      anchor: async (_sid, id) => {
        const found = source.find((message) => message.id === id);
        if (!found) throwIpcError('NOT_FOUND', 'History range changed');
        return found;
      }, running: () => false });
    await expect(api.page('s', '4', phase !== 'raw scan'))
      .rejects.toMatchObject({ code: 'NOT_FOUND', message: '[NOT_FOUND] History range changed' });
    expect(source.map((message) => message.id)).toEqual(['0', '1', '2', '3']);
  });
  it.each([1000, 200000])('rejects details cleared or rewound during a batch before returning (%i bytes)', async (size) => {
    for (const keep of [0, 1]) {
      const source = [row(1), row(2), row(3)].map((message) => ({ ...message, content: 'x'.repeat(size) }));
      const { api, list } = reader(source);
      const implementation = list.getMockImplementation()!;
      list.mockImplementationOnce(async (...args) => {
        const result = await implementation(...args);
        source.splice(keep);
        return result;
      });
      await expect(api.details('s', { key: 'w', firstMessageId: '1', lastMessageId: '3' }))
        .rejects.toMatchObject({ code: 'NOT_FOUND', message: '[NOT_FOUND] History range changed' });
    }
  });
  it.each(['page', 'detail', 'empty', 'overshoot'])('preserves stable IPC codes when a scan cannot complete: %s', async (kind) => {
    const { api, list } = reader([row(1), row(2)]);
    list.mockResolvedValue(kind === 'empty' ? [] : [row(kind === 'overshoot' ? 3 : 1)]);
    const request = kind === 'page' ? api.page('s', '1')
      : api.details('s', { key: 'w', firstMessageId: '1', lastMessageId: '2' });
    const code = kind === 'page' || kind === 'detail' ? 'INTERNAL' : 'NOT_FOUND';
    await expect(request).rejects.toMatchObject({ code, message: expect.stringContaining(`[${code}]`) });
  });

});

describe('history scan budget', () => {
  it.each([
    { outlined: false, streaming: false },
    { outlined: true, streaming: false },
    { outlined: true, streaming: true },
  ])('pages completed deliveries without rescanning the entire automatic run ($outlined/$streaming)', async ({ outlined, streaming }) => {
    let n = 0;
    const source = [row(n++, 'user')];
    for (let turn = 0; turn < 90; turn++) {
      for (let step = 0; step < 50; step++) source.push({ ...row(n++), content: 'detail '.repeat(300) });
      source.push({ ...row(n++, 'assistant'), content: 'Continuing', agentMeta: { turnCompleted: true } });
      source.push(row(n++));
      source.push({ ...row(n++, 'assistant'), content: '# Result\nDelivered', agentMeta: { turnCompleted: true } });
    }
    source.push(row(n++, 'user'));
    if (streaming) source.push(row(n++));
    expect(Buffer.byteLength(JSON.stringify(source))).toBeGreaterThan(8 * 1024 * 1024);
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list,
      ...(outlined ? { outline: base.list, hydrate: async (_sid: string, ids: string[]) => source.filter((r) => ids.includes(r.id)) } : {}),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => streaming });
    const received: HistoryViewItem<HistoryMessageSource>[] = [];
    let before: string | undefined;
    let pages = 0;
    do {
      base.list.mockClear();
      const page = await api.page('s', before, outlined);
      expect(page.items.length).toBeGreaterThan(0);
      expect(base.list.mock.calls.length).toBeLessThanOrEqual(outlined ? 2 : 10);
      received.unshift(...page.items);
      expect(page.nextCursor).not.toBe(before);
      before = page.nextCursor ?? undefined;
      expect(++pages).toBeLessThan(20);
    } while (before);
    const withoutRevision = (items: unknown) => JSON.parse(JSON.stringify(items, (key, value) => key === 'revision' ? undefined : value));
    expect(withoutRevision(received)).toEqual(withoutRevision(projectHistoryView(source, streaming, outlined)));
    expect(received.flatMap((item) => item.type === 'messages' ? item.messages : [])
      .some((message) => message.content === 'Continuing')).toBe(false);
  });

  it('stops when delivered bytes fill a page even with fewer than twenty visible items', async () => {
    let n = 0;
    const source = [row(n++, 'user')];
    for (let turn = 0; turn < 40; turn++) {
      for (let step = 0; step < 99; step++) source.push(row(n++));
      source.push({ ...row(n++, 'assistant'), content: '# Report\n' + 'x'.repeat(200000), agentMeta: { turnCompleted: true } });
    }
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, outline: base.list,
      hydrate: async (_sid, ids) => source.filter((r) => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(base.list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800]);
    expect(page.items.length).toBeGreaterThan(1);
    expect(page.items.length).toBeLessThan(20);
    expect(page.hasMore).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });

  it.each(['progress', 'subagent'])('pages work that only has %s completion seals without gaps', async (kind) => {
    const source = Array.from({ length: 2500 }, (_, n) => n % 50 === 0
      ? { ...row(n, 'assistant'), content: kind === 'progress' ? 'Continuing' : '# Child report',
          agentMeta: { turnCompleted: true, ...(kind === 'subagent' ? { parentUuid: 'child' } : {}) } }
      : row(n));
    const { received } = await walkHistory(reader(source).api, source, false);
    expect(coveredIds(source, received)).toEqual(source.map((message) => message.id));
  });

  it.each([
    { kind: 'progress', content: 'Continuing', agentMeta: { turnCompleted: true } },
    { kind: 'subagent', content: '# Child report', agentMeta: { turnCompleted: true, parentUuid: 'toolu_child' } },
  ])('does not start a page at a $kind completion seal', async ({ content, agentMeta }) => {
    const source = Array.from({ length: 2500 }, (_, n) => n === 2100
      ? { ...row(n, 'assistant'), content, agentMeta } : { ...row(n), content: 'x' });
    const page = await reader(source).api.page('s');
    expect(Number(page.nextCursor)).toBeLessThan(1500);
  });

  it('returns a full visible page before scanning an older oversized work group', async () => {
    const older = Array.from({ length: 2500 }, (_, i) => row(i));
    const latest = Array.from({ length: 20 }, (_, i) => row(2500 + i, 'user'));
    const { api, list } = reader([...older, ...latest]);
    const page = await api.page('s');
    expect(page.items.flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []))
      .toEqual(latest.map((message) => message.id));
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('2500');
    expect(list).toHaveBeenCalledTimes(1);
    const { received } = await walkHistory(api, [...older, ...latest], false);
    expect(coveredIds([...older, ...latest], received)).toEqual([...older, ...latest].map((message) => message.id));
  });
  it('cuts an outlined page at the row budget and continues from its cursor', async () => {
    let n = 0;
    const source = [row(n++, 'user')];
    for (let turn = 0; turn < 12; turn++) {
      source.push({ ...row(n++, 'tool_use'), toolUseId: `turn-${turn}`,
        content: { toolName: 'Agent', input: { description: `Turn ${turn}` } } });
      for (let step = 0; step < 1998; step++) source.push({ ...row(n++), content: 'x', agentMeta: { parentUuid: `turn-${turn}` } });
      source.push({ ...row(n++, 'assistant'), content: '# Report\nDelivered', agentMeta: { turnCompleted: true } });
    }
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, outline: base.list,
      hydrate: async (_sid, ids) => source.filter((r) => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(base.list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800, ...Array(11).fill(1000)]);
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThan(20);
    expect(page.hasMore).toBe(true);
    const ids = (items: typeof page.items) => items.flatMap((item) => item.type === 'work'
      ? [item.summary.firstMessageId, item.summary.lastMessageId]
      : item.messages.map((message) => message.id));
    const everything = ids(projectHistoryView(source, false, true));
    expect(ids(page.items)).toEqual(everything.slice(everything.length - ids(page.items).length));
    const received = [...page.items];
    let before = page.nextCursor ?? undefined;
    let pages = 1;
    while (before) {
      const older = await api.page('s', before, true);
      received.unshift(...older.items);
      before = older.nextCursor ?? undefined;
      expect(++pages).toBeLessThan(20);
    }
    expect(ids(received)).toEqual(everything);
  });
  it('finishes a page on the first complete turn across the initial outline chunk without importing twice', async () => {
    const source = Array.from({ length: 2400 }, (_, n) => row(n));
    for (let n = 2181; n < 2200; n += 2) source[n] = row(n, 'user');
    source[2399] = { ...row(2399, 'assistant'), content: '# Report\nDelivered', agentMeta: { turnCompleted: true } };
    const base = reader(source);
    const outline = vi.fn(async (sid: string, opts: { limit: number; before?: string }, _skipImport: boolean) =>
      base.list(sid, opts));
    const api = createHistoryViewReader({ list: base.list, outline,
      hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(outline.mock.calls).toEqual([
      ['s', { limit: 200 }, false],
      ['s', { limit: 800, before: '2200' }, true],
    ]);
    expect(page.items).toHaveLength(20);
    expect(page.items.at(-2)).toMatchObject({ type: 'work', summary: { firstMessageId: '2200', lastMessageId: '2398' } });
    expect(page.items.at(-1)).toMatchObject({ type: 'messages', messages: [{ id: '2399' }] });
    expect(page.nextCursor).toBe('2182');
  });
  it('releases the oldest work group once a page reaches the start of history', async () => {
    const source = Array.from({ length: 999 }, (_, index) => row(index));
    source.push({ ...row(999, 'assistant'), content: '# Report\nDelivered', agentMeta: { turnCompleted: true } });
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, outline: base.list,
      hydrate: async (_sid, ids) => source.filter((r) => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(base.list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800, 1000]);
    expect(page.items[0]).toMatchObject({ type: 'work', summary: { firstMessageId: '0', lastMessageId: '998' } });
    expect(page.items.at(-1)).toMatchObject({ type: 'messages', messages: [{ id: '999' }] });
    expect(page.hasMore).toBe(false);
  });

  it('stops a boundary-free history before a twenty-first query and serves what it read', async () => {
    const source = Array.from({ length: 2500 }, (_, i) => row(i));
    const { api, list } = reader(source);
    const page = await api.page('s');
    expect(list).toHaveBeenCalledTimes(20);
    expect(page.hasMore).toBe(true);
    const ids = coveredIds(source, page.items);
    expect(ids).toEqual(source.slice(Number(page.nextCursor)).map((message) => message.id));
  });
  it('keeps the latest complete turn when a full-message batch exceeds the byte budget', async () => {
    const older = Array.from({ length: 100 }, (_, i) => ({ ...row(i), content: 'x'.repeat(100_000) }));
    const latest = [row(100, 'user'), row(101, 'assistant')];
    const { api, list } = reader([...older, ...latest]);
    const page = await api.page('s');
    expect(page.items).toEqual(projectHistoryView(latest, false, false));
    expect(page.nextCursor).toBe('100');
    expect(list).toHaveBeenCalledTimes(1);
    const { received } = await walkHistory(api, [...older, ...latest], false);
    expect(coveredIds([...older, ...latest], received)).toEqual([...older, ...latest].map((message) => message.id));
  });
  it('stops retained bytes before projecting a large result batch', async () => {
    const source = Array.from({ length: 150 }, (_, i) => ({ ...row(i), content: 'x'.repeat(100000) }));
    const { api, list } = reader(source);
    const page = await api.page('s');
    expect(list).toHaveBeenCalledTimes(1);
    expect(Number(page.nextCursor)).toBeGreaterThan(150 - 84);
    expect(coveredIds(source, page.items)).toEqual(source.slice(Number(page.nextCursor)).map((message) => message.id));
  });
  it('keeps loaded history readable when the in-flight content outgrows the budget', async () => {
    const source = [row(0, 'user'), row(1), row(2, 'user')];
    let live: HistoryMessageSource[] = [];
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, running: () => true, live: () => live,
      anchor: async (_sid, id) => source.find((r) => r.id === id)! });
    const view = new HistoryViewController<HistoryMessageSource>({
      retainOnFallback: true,
      page: (before) => api.page('s', before),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const loaded = view.getSnapshot();
    expect(loaded.items.length).toBeGreaterThan(0);
    live = [{ ...row(3), content: 'x'.repeat(8 * 1024 * 1024) }];
    await view.refresh();
    expect(view.getSnapshot().error).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(displayedHistorySnapshot(view.getSnapshot())).toMatchObject({ ready: true, stale: true, error: null });
    expect(displayedHistorySnapshot(view.getSnapshot()).items).toBe(loaded.items);
    view.setActive(false);
  });
  it('applies the same budget to in-flight content', async () => {
    const base = reader([row(0, 'user')]);
    const api = createHistoryViewReader({ list: base.list, running: () => true,
      live: () => [{ ...row(1), content: 'x'.repeat(8 * 1024 * 1024) }], anchor: async () => row(0, 'user') });
    await expect(api.page('s')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(base.list).toHaveBeenCalledTimes(1);
  });
});


describe('a single turn that outgrows the scan budget', () => {
  const steps = (count: number, commentaryEvery: number, shape: Partial<HistoryMessageSource> = {}) => {
    const source: HistoryMessageSource[] = [{ ...row(0, 'user'), content: 'Question' }];
    for (let step = 0; step < count; step++) {
      const toolUseId = `call-${step}`;
      source.push({ ...row(source.length, 'tool_use'), toolUseId, content: { toolName: 'Bash', toolUseId, input: { command: 'ls' } }, ...shape });
      source.push({ ...row(source.length, 'tool_result'), toolUseId, content: '', ...shape });
      if (commentaryEvery && step % commentaryEvery === commentaryEvery - 1) source.push({ ...row(source.length, 'assistant'), content: `Checked ${step}` });
    }
    return source;
  };
  const delivered = (source: HistoryMessageSource[]) => [...source,
    { ...row(source.length, 'assistant'), content: '# Result\nDelivered', agentMeta: { turnCompleted: true } }];
  const open = (source: HistoryMessageSource[], running: boolean, outlined = true) => {
    const base = reader(source);
    const byId = new Map(source.map((message) => [message.id, message]));
    let read = 0;
    const list = vi.fn(async (sid: string, opts: { before?: string; after?: string; limit: number }) => {
      const rows = await base.list(sid, opts);
      read += rows.length;
      return rows;
    });
    const api = createHistoryViewReader<HistoryMessageSource>({ list,
      ...(outlined ? { outline: list, hydrate: async (_sid: string, ids: string[]) => ids.map((id) => byId.get(id)!) } : {}),
      anchor: async (_sid, id) => byId.get(id)!, running: () => running });
    return { api, list, rowsRead: () => read };
  };
  const walk = (source: HistoryMessageSource[], running: boolean, outlined = true) =>
    walkHistory(open(source, running, outlined).api, source, outlined);

  it.each([
    { budget: 'rows', source: () => steps(6500, 10) },
    { budget: 'bytes', source: () => steps(4500, 10, { agentMeta: { padding: 'x'.repeat(1000) } }) },
    { budget: 'rows without commentary', source: () => steps(6500, 0) },
  ])('opens the latest page while the turn is still running ($budget)', async ({ source: build }) => {
    const source = build();
    const { api } = open(source, true);
    const page = await api.page('s', undefined, true);
    expect(coveredIds(source, page.items).at(-1)).toBe(source.at(-1)!.id);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(coveredIds(source, page.items)[0]);
  });

  it.each([
    { name: 'running with commentary', running: true, source: () => steps(6500, 10) },
    { name: 'running without commentary', running: true, source: () => steps(6500, 0) },
    { name: 'delivered, over the row budget', running: false, source: () => delivered(steps(13000, 10)) },
    { name: 'delivered, over the byte budget', running: false, source: () => delivered(steps(6000, 10, { agentMeta: { padding: 'x'.repeat(1000) } })) },
    { name: 'delivered without commentary', running: false, source: () => delivered(steps(6500, 0)) },
  ])('walks back to the question without gaps or repeats ($name)', async ({ running, source: build }) => {
    const source = build();
    const { received, cursors } = await walk(source, running);
    expect(coveredIds(source, received)).toEqual(source.map((message) => message.id));
    expect(new Set(cursors).size).toBe(cursors.length);
    const keys = received.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps every call on the same page as its result', async () => {
    const source = delivered(steps(6500, 0));
    const { cursors } = await walk(source, false);
    for (const cursor of cursors) expect(source[Number(cursor)].role).not.toBe('tool_result');
  });

  it.each([
    { name: 'commentary', commentaryEvery: 10, pages: 5 },
    { name: 'tool calls only', commentaryEvery: 0, pages: 5 },
  ])('needs about one page per scan window for a turn with $name', async ({ commentaryEvery, pages }) => {
    const source = steps(13000, commentaryEvery);
    expect((await walk(source, true)).cursors.length).toBeLessThanOrEqual(pages);
  });

  it('stops reading a running turn once the latest page is full', async () => {
    const source = steps(6500, 10);
    const { api, rowsRead } = open(source, true);
    const page = await api.page('s', undefined, true);
    expect(rowsRead()).toBe(2000);
    expect(page.items.length).toBeGreaterThanOrEqual(19);
  });

  it('loads the rest of a running turn within the budget in one older page', async () => {
    const source = steps(3000, 40);
    const { api, rowsRead } = open(source, true);
    const latest = await api.page('s', undefined, true);
    expect(rowsRead()).toBe(2000);
    const older = await api.page('s', latest.nextCursor!, true);
    expect(older.hasMore).toBe(false);
    expect(coveredIds(source, [...older.items, ...latest.items])).toEqual(source.map((message) => message.id));
  });

  it('brings new steps on every page of a running turn with subagents past the scan budget', async () => {
    const source: HistoryMessageSource[] = [{ ...row(0, 'user'), content: 'Question' }];
    const add = (role: string, fields: Partial<HistoryMessageSource>) => source.push({ ...row(source.length, role), ...fields });
    const agents: string[] = [];
    for (let step = 0; source.length < 24_000; step++) {
      const agent = step % 100 === 50 ? `toolu_${step}` : undefined;
      const id = agent ?? `call-${step}`;
      add('tool_use', { toolUseId: id, content: { toolName: agent ? 'Agent' : 'Bash', toolUseId: id, input: {} } });
      if (agent) {
        agents.push(agent);
        for (let index = 0; index < 150; index++) add('thinking', { content: 'x', agentMeta: { parentUuid: agent } });
      }
      add('tool_result', { toolUseId: id, content: '{"ok":true}' });
      if (step % 5 === 4) add('assistant', { content: `Checked ${step}` });
    }
    const { api, rowsRead } = open(source, true);
    const received: HistoryViewItem<HistoryMessageSource>[] = [];
    const main = source.filter((message) => !(message.agentMeta as { parentUuid?: string } | null | undefined)?.parentUuid);
    let before: string | undefined;
    let pages = 0;
    do {
      const page = await api.page('s', before, true);
      if (!pages) expect(rowsRead()).toBe(2000);
      if (page.nextCursor) expect(Number(page.nextCursor)).toBeLessThan(Number(before ?? source.length) - 1000);
      received.unshift(...page.items);
      before = page.nextCursor ?? undefined;
      pages++;
    } while (before && pages < 20);
    expect(pages).toBeLessThanOrEqual(12);
    expect(coveredIds(source, received)).toEqual(main.map((message) => message.id));
    const cards = historyViewLeaves(received).flatMap((item) => item.type === 'messages' && item.deferred ? [item.deferred] : []);
    expect(cards.map((card) => [card.parentToolUseId, card.messageCount])).toEqual(agents.map((agent) => [agent, 150]));
  });

  it('keeps the latest page near its fold limit when an earlier call returns last', async () => {
    const source = steps(3000, 2);
    const late = source.find((message, index) => index > source.length - 3900 && message.role === 'tool_use')!.toolUseId;
    const result = source.findIndex((message) => message.role === 'tool_result' && message.toolUseId === late);
    source[result] = { ...row(result), content: 'x' };
    source.push({ ...row(source.length, 'tool_result'), toolUseId: late, content: '' });
    source.push({ ...row(source.length, 'assistant'), content: 'Continuing' });
    const { api, rowsRead } = open(source, true);
    const page = await api.page('s', undefined, true);
    expect(rowsRead()).toBe(4000);
    const bytes = Buffer.byteLength(JSON.stringify(page));
    expect(bytes).toBeGreaterThan(120 * 1024);
    expect(bytes).toBeLessThan(140 * 1024);
  });

  it('fills an older page with folded steps when the rest of the scan is hidden subagent work', async () => {
    const agent = 'toolu_agent';
    const source = [{ ...row(0, 'user'), content: 'Question' },
      { ...row(1, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } }];
    while (source.length < 11_000) source.push(source.length % 2 === 0
      ? { ...row(source.length, 'assistant'), content: `Checked ${source.length}` } : { ...row(source.length), content: 'x' });
    source.push({ ...row(11_000, 'assistant'), content: 'x'.repeat(600_000) }, { ...row(11_001), content: 'x' });
    while (source.length < 16_000) source.push({ ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    source.push({ ...row(16_000, 'assistant'), content: 'Continuing' });
    const page = await open(source, true).api.page('s', '16000', true);
    expect(coveredIds(source, page.items)).toContain('11000');
    expect(page.items.length).toBeGreaterThan(20);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });

  it('reads on to the question when a running turn fits the budget but shows few items', async () => {
    const source = steps(2000, 0);
    const page = await open(source, true).api.page('s', undefined, true);
    expect(page.hasMore).toBe(false);
    expect(coveredIds(source, page.items)).toEqual(source.map((message) => message.id));
  });

  it('keeps the page start while new steps arrive', async () => {
    const source = steps(6500, 0);
    const starts = new Set<string>();
    for (let round = 0; round < 40; round++) {
      starts.add((await open(source, true).api.page('s', undefined, true)).nextCursor!);
      const toolUseId = `late-${round}`;
      source.push({ ...row(source.length, 'tool_use'), toolUseId, content: { toolName: 'Bash', toolUseId, input: {} } },
        { ...row(source.length + 1, 'tool_result'), toolUseId, content: '' });
    }
    expect(starts.size).toBeLessThanOrEqual(2);
  });

  it('keeps a subagent whole when it fits beside the rest of the turn', async () => {
    const source = steps(6000, 10);
    const agent = 'toolu_agent';
    source.push({ ...row(source.length, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } });
    for (let step = 0; step < 300; step++) source.push({ ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    source.push(...steps(5900, 10).slice(1).map((message, index) => ({ ...message, id: String(source.length + index),
      clientId: `c${source.length + index}`, rowid: source.length + index,
      createdAt: new Date(1700000000000 + source.length + index).toISOString(),
      ...(message.toolUseId ? { toolUseId: `late-${message.toolUseId}` } : {}),
      ...(message.role === 'tool_use' ? { content: { ...message.content as object, toolUseId: `late-${message.toolUseId}` } } : {}) })));
    const { received } = await walk(source, false);
    const cards = historyViewLeaves(received).filter((item) => item.type === 'messages' && item.deferred?.parentToolUseId === agent);
    expect(cards.map((item) => item.type === 'messages' && item.deferred?.messageCount)).toEqual([300]);
    const ids = coveredIds(source, received);
    expect(ids).toEqual(source.filter((message) =>
      (message.agentMeta as { parentUuid?: string } | null | undefined)?.parentUuid !== agent).map((message) => message.id));
  });

  it('reads back to the call of a subagent that is still within the scan', async () => {
    const agent = 'toolu_agent';
    const source = [row(0, 'user'),
      { ...row(1, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } }];
    while (source.length < 5000) source.push(source.length % 50 === 0
      ? { ...row(source.length, 'assistant'), content: `Checked ${source.length}` }
      : { ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    const { received } = await walk(source, true);
    const cards = historyViewLeaves(received).flatMap((item) => item.type === 'messages' && item.deferred ? [item.deferred] : []);
    expect(cards.map((card) => card.messageCount)).toEqual([source.filter((message) => message.role === 'thinking').length]);
  });

  it('shows the main conversation when a subagent started beyond the scan', async () => {
    const agent = 'toolu_agent';
    const source = [row(0, 'user'),
      { ...row(1, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } }];
    while (source.length < 13000) source.push(source.length % 100 === 0
      ? { ...row(source.length, 'assistant'), content: `Checked ${source.length}` }
      : { ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    const { received } = await walk(source, true);
    const shown = historyViewLeaves(received).flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []);
    expect(shown).toEqual(source.filter((message) => message.role !== 'thinking').map((message) => message.id));
  });

  const crowded = (count: number, orphan: 'toolu_agent' | 'background') => {
    const source: HistoryMessageSource[] = [{ ...row(0, 'user'), content: 'Question' }];
    const call = (toolUseId: string, toolName: string) => source.push({ ...row(source.length, 'tool_use'), toolUseId, content: { toolName, toolUseId, input: {} } });
    const result = (toolUseId: string) => source.push({ ...row(source.length, 'tool_result'), toolUseId, content: 'done' });
    call(orphan, orphan === 'background' ? 'Bash' : 'Agent');
    while (source.length < count) source.push({ ...row(source.length), content: 'x' });
    for (let round = 0; round < 4; round++) {
      call(`toolu_sub-${round}`, 'Agent');
      for (let step = 0; step < 50; step++) {
        source.push({ ...row(source.length), content: 'x', agentMeta: { parentUuid: `toolu_sub-${round}` } });
        if (step % 2 === 0) continue;
        call(`ask-${round}-${step}`, 'AskUserQuestion');
        source.push({ ...row(source.length), content: 'x' });
        result(`ask-${round}-${step}`);
      }
      result(`toolu_sub-${round}`);
      source.push({ ...row(source.length, 'assistant'), content: `Checked ${round}` });
    }
    result(orphan);
    for (let tail = 0; tail < 3; tail++) source.push({ ...row(source.length), content: 'x' });
    return source;
  };

  describe.each(['toolu_agent', 'background'] as const)('when the result of a call beyond the scan arrives last (%s)', (orphan) => {
    it('keeps every step of the subagents within the scan', async () => {
      const source = crowded(13000, orphan);
      const { received } = await walk(source, true);
      const counts = new Map<string, number>();
      for (const item of historyViewLeaves(received)) {
        if (item.type === 'messages' && item.deferred?.parentToolUseId) counts.set(item.deferred.parentToolUseId, item.deferred.messageCount);
      }
      const subagents = source.filter((message) => message.role === 'tool_use' && message.toolUseId?.startsWith('toolu_sub-')).map((message) => message.toolUseId!);
      expect(Object.fromEntries(counts)).toEqual(Object.fromEntries(subagents.map((id) => [id, 50])));
    });

    it('keeps calls within the scan on the same page as their results', async () => {
      const source = crowded(13000, orphan);
      const { cursors } = await walk(source, true);
      const indexes = new Map<string, number[]>();
      source.forEach((message, index) => {
        if (message.toolUseId && message.toolUseId !== orphan) indexes.set(message.toolUseId, [...indexes.get(message.toolUseId) ?? [], index]);
      });
      const split = cursors.filter((cursor) => [...indexes.values()].some(([call, result]) => call < Number(cursor) && Number(cursor) <= result));
      expect(split).toEqual([]);
    });

    it('keeps the page start while a subagent keeps working', async () => {
      const source = steps(6500, 0);
      source.splice(1, 1, { ...source[1], toolUseId: orphan, content: { toolName: 'Agent', toolUseId: orphan, input: {} } });
      const live = 'toolu_live';
      source.push({ ...row(source.length, 'tool_use'), toolUseId: live, content: { toolName: 'Agent', toolUseId: live, input: {} } },
        { ...row(source.length + 1, 'tool_result'), toolUseId: orphan, content: 'done' });
      const starts = new Set<string>();
      for (let round = 0; round < 40; round++) {
        source.push({ ...row(source.length), content: 'x', agentMeta: { parentUuid: live } });
        starts.add((await open(source, true).api.page('s', undefined, true)).nextCursor!);
      }
      expect(starts.size).toBeLessThanOrEqual(2);
    });
  });

  it.each([
    { name: 'small', text: '' },
    { name: 'large', text: 'x'.repeat(350) },
  ])('keeps a delivered turn within the budget on one page ($name progress notes)', async ({ text }) => {
    const source = delivered(steps(1600, 2)).map((message) => message.role === 'assistant' && !message.agentMeta
      ? { ...message, content: `${message.content}${text}` } : message);
    const { api, rowsRead } = open(source, false);
    const latest = await api.page('s', undefined, true);
    const older = await api.page('s', source.at(-1)!.id, true);
    for (const page of [latest, older]) {
      expect(page).toMatchObject({ hasMore: false, nextCursor: null });
      expect(page.items.filter((item) => item.type === 'work')).toHaveLength(1);
    }
    expect(coveredIds(source, latest.items)).toEqual(source.map((message) => message.id));
    expect(coveredIds(source, older.items)).toEqual(source.slice(0, -1).map((message) => message.id));
    expect(rowsRead()).toBe(2 * source.length - 1);
  });

  it('reads an older page of a running task as far back as before', async () => {
    const source = delivered(steps(1600, 2)).map((message) => message.role === 'assistant' && !message.agentMeta
      ? { ...message, content: `${message.content}${'x'.repeat(350)}` } : message);
    source.push({ ...row(source.length, 'user'), content: 'Next' }, row(source.length + 1));
    const page = await open(source, true).api.page('s', String(source.length - 2), true);
    expect(page).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('cuts again when the folded steps past the scan budget would not fit in one page', async () => {
    const source = steps(6500, 2).map((message) => message.role === 'assistant'
      ? { ...message, content: `Checked ${'x'.repeat(350)}` } : message);
    const { api } = open(source, false);
    for (let end = source.length; end > 12_000;) {
      const page = await api.page('s', end === source.length ? undefined : String(end), true);
      const start = Number(page.nextCursor);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
      expect(coveredIds(source, page.items)).toEqual(source.slice(start, end).map((message) => message.id));
      expect(end - start).toBeGreaterThan(2000);
      end = start;
    }
  });

  const stored = (source: HistoryMessageSource[], running = false) => {
    const byId = new Map(source.map((message) => [message.id, message]));
    const brief = source.map((message) => ({ ...message, ...(message.role === 'tool_result' ? { content: '' } : {}),
      agentMeta: message.agentMeta ? { ...message.agentMeta as object, usage: undefined } : message.agentMeta }));
    const { list } = reader(brief);
    const hydrate = vi.fn(async (_sid: string, ids: string[]) => ids.map((id) => byId.get(id)!));
    const api = createHistoryViewReader<HistoryMessageSource>({ list, outline: list, hydrate,
      anchor: async (_sid, id) => byId.get(id)!, running: () => running });
    const page = async (before?: string) => {
      hydrate.mockClear();
      const result = await api.page('s', before, true);
      const ids = hydrate.mock.calls.flatMap(([, requested]) => requested);
      return { ...result, reads: hydrate.mock.calls.length, rows: ids.length, distinct: new Set(ids).size };
    };
    return { api, page };
  };
  const withUsage = (source: HistoryMessageSource[], bytes: number) => source.map((message) => message.role === 'assistant'
    && !(message.agentMeta as { turnCompleted?: boolean } | null | undefined)?.turnCompleted
    ? { ...message, agentMeta: { ...message.agentMeta as object | null, usage: 'x'.repeat(bytes) } } : message);
  const agentTurn = (count: number) => {
    const agent = 'toolu_agent';
    const source = [{ ...row(0, 'user'), content: 'Question' },
      { ...row(1, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } }];
    while (source.length < count) source.push(source.length % 11 === 0
      ? { ...row(source.length, 'assistant'), content: `Checked ${source.length}` }
      : { ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    return withUsage(delivered(source), 3000);
  };

  it('reads bodies once per page for a turn within the scan budget', async () => {
    const source = agentTurn(6602);
    const { page } = stored(source);
    let before: string | undefined;
    for (let turn = 0; turn < 4; turn++) {
      const current = await page(before);
      expect(current.reads).toBeLessThanOrEqual(Math.ceil(current.rows / 64));
      expect(current.rows).toBe(current.distinct);
      before = current.nextCursor!;
    }
  });

  it.each([
    { name: 'a subagent spanning the turn', source: () => agentTurn(13_753) },
    { name: 'progress notes with usage details', source: () => withUsage(delivered(steps(6500, 10)), 3000) },
    { name: 'a note too large to split', source: () => withUsage(steps(6240, 0), 0).concat(
      { ...row(12_481, 'assistant'), content: 'Large', agentMeta: { usage: 'x'.repeat(1_100_000) } }) },
    { name: 'a large note among folded steps', source: () => delivered(steps(6500, 10).map((message, index) => index === 13_649
      ? { ...message, agentMeta: { usage: 'x'.repeat(1_100_000) } } : message)) },
  ])('reads each body at most once per page past the scan budget ($name)', async ({ source: build }) => {
    const { page } = stored(build());
    let before: string | undefined;
    for (let turn = 0; turn < 6; turn++) {
      const current = await page(before);
      expect(current.items.length).toBeGreaterThan(0);
      expect(current.rows).toBe(current.distinct);
      if (!current.nextCursor) break;
      expect(Number(current.nextCursor)).toBeLessThan(Number(before ?? Infinity));
      before = current.nextCursor;
    }
  });

  it('narrows a large folded page before reading its bodies past the scan budget', async () => {
    const source = withUsage(delivered(steps(9600, 2).map((message) => message.role === 'assistant'
      ? { ...message, content: `${message.content} ${'x'.repeat(300)}` } : message)), 1500);
    const { page } = stored(source);
    let before = (await page()).nextCursor!;
    for (let turn = 0; turn < 4; turn++) {
      const current = await page(before);
      expect(current.rows).toBeGreaterThan(0);
      expect(current.rows).toBeLessThan(1000);
      before = current.nextCursor!;
    }
  });

  const lateResultTurn = (call: number, agentEnd: number, notesFrom: number, every: number) => {
    const agent = 'toolu_agent';
    const source: HistoryMessageSource[] = [{ ...row(0, 'user'), content: 'Question' }];
    while (source.length < 13_998) {
      const index = source.length;
      const use = index === 3000 ? { id: agent, name: 'Agent' } : index === call ? { id: 'late', name: 'Bash' } : undefined;
      source.push(use ? { ...row(index, 'tool_use'), toolUseId: use.id, content: { toolName: use.name, toolUseId: use.id, input: {} } }
        : index >= notesFrom && index % every === 0
          ? { ...row(index, 'assistant'), content: `Checked ${index}`, agentMeta: { usage: 'x'.repeat(3300) } }
          : { ...row(index), content: 'x', ...(index > 3000 && index <= agentEnd ? { agentMeta: { parentUuid: agent } } : {}) });
    }
    source.push({ ...row(13_998, 'tool_result'), toolUseId: 'late', content: '' });
    return delivered(source);
  };
  const ofNote = (message: HistoryMessageSource) => message.role === 'assistant' && Number(message.id) < 13_999;
  const ofAgent = (message: HistoryMessageSource) =>
    !!(message.agentMeta as { parentUuid?: string } | null | undefined)?.parentUuid;

  it.each([
    { name: 'notes after the subagent', source: () => lateResultTurn(4000, 9500, 11_000, 2) },
    { name: 'notes beside the subagent', source: () => lateResultTurn(3100, 12_000, 3200, 6) },
    { name: 'subagent ending near the last result', source: () => lateResultTurn(5000, 13_000, 11_000, 2) },
    { name: 'subagent working until the last result', source: () => lateResultTurn(4000, 13_997, 11_000, 2) },
  ])('keeps splitting when a late result and a subagent hold the turn together ($name)', async ({ source: build }) => {
    const source = build();
    const { api, page } = stored(source);
    const { received } = await walkHistory(api, source, true);
    expect(coveredIds(source, received).filter((id) => !ofAgent(source[Number(id)])))
      .toEqual(source.filter((message) => !ofAgent(message)).map((message) => message.id));
    const split = await page(source.at(-1)!.id);
    expect(split.rows).toBe(split.distinct);
  });

  it('keeps every step on the subagent card when splitting past it', async () => {
    const source = lateResultTurn(4000, 9500, 11_000, 2);
    const { received } = await walkHistory(stored(source).api, source, true);
    const cards = historyViewLeaves(received).flatMap((item) => item.type === 'messages' && item.deferred ? [item.deferred] : []);
    expect(cards.map((card) => [card.parentToolUseId, card.messageCount])).toEqual([['toolu_agent', source.filter(ofAgent).length]]);
  });

  it('keeps a short call beside its result when it straddles the middle of the remaining turn', async () => {
    const source = lateResultTurn(4000, 9500, 9600, 2).map((message, index) => index > 11_238 && ofNote(message)
      ? { ...row(index), content: 'x' } : message);
    source[11_250] = { ...row(11_250, 'assistant'), content: 'Checked 11250' };
    source[11_249] = { ...row(11_249, 'tool_use'), toolUseId: 'short', content: { toolName: 'Bash', toolUseId: 'short', input: {} } };
    source[11_270] = { ...row(11_270, 'tool_result'), toolUseId: 'short', content: '' };
    const start = Number((await stored(source).page(source.at(-1)!.id)).nextCursor);
    expect(start).toBeGreaterThan(9500);
    expect(start > 11_249 && start <= 11_270).toBe(false);
  });

  it('leaves a turn held together by a late result whole when its page fits the byte limit', async () => {
    const source = lateResultTurn(4000, 9500, 11_000, 2).map((message, index) => ofNote(message)
      ? { ...row(index, 'assistant'), content: `Checked ${index}` } : message);
    const page = await stored(source).page(source.at(-1)!.id);
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeGreaterThan(512 * 1024);
    expect(Number(page.nextCursor)).toBeLessThanOrEqual(4000);
  });

  it('keeps other calls beside their results when splitting a turn held together by a late result', async () => {
    const source = lateResultTurn(4000, 9500, 11_000, 2);
    const pairs: [number, number][] = [];
    for (let index = 11_001; index + 16 < 13_998; index += 20) {
      const toolUseId = `pair-${index}`;
      source[index] = { ...row(index, 'tool_use'), toolUseId, content: { toolName: 'Bash', toolUseId, input: {} } };
      source[index + 16] = { ...row(index + 16, 'tool_result'), toolUseId, content: '' };
      pairs.push([index, index + 16]);
    }
    const split = await stored(source).page(source.at(-1)!.id);
    const start = Number(split.nextCursor);
    expect(start).toBeGreaterThan(9500);
    expect(pairs.filter(([call, result]) => call < start && start <= result)).toEqual([]);
  });

  it('ends at a large first call without an empty page', async () => {
    const agent = 'toolu_agent';
    const source = [{ ...row(0, 'tool_use'), toolUseId: agent, agentMeta: { usage: 'x'.repeat(1_100_000) },
      content: { toolName: 'Agent', toolUseId: agent, input: {} } },
    ...Array.from({ length: 100 }, (_, step) => ({ ...row(step + 1), content: 'x', agentMeta: { parentUuid: agent } })),
    { ...row(101, 'assistant'), content: 'Continuing' }];
    expect(await stored(source).page('101')).toMatchObject({ hasMore: false, nextCursor: null, reads: 1 });
  });

  it('keeps a visible call beside its result inside a subagent that started beyond the scan', async () => {
    const agent = 'toolu_agent';
    const source = [{ ...row(0, 'user'), content: 'Question' },
      { ...row(1, 'tool_use'), toolUseId: agent, content: { toolName: 'Agent', toolUseId: agent, input: {} } }];
    while (source.length < 13_100) source.push(source.length % 100 === 0
      ? { ...row(source.length, 'assistant'), content: `Started ${source.length}` }
      : { ...row(source.length), content: 'x', agentMeta: { parentUuid: agent } });
    for (let step = 0; step < 60; step++) source.push(step === 25
      ? { ...row(source.length, 'tool_use'), toolUseId: 'card', agentMeta: { parentUuid: agent }, content: { toolName: 'Bash', toolUseId: 'card', input: {} } }
      : step === 55 ? { ...row(source.length, 'tool_result'), toolUseId: 'card', agentMeta: { parentUuid: agent }, content: '{"xdt_card_id":"card"}' }
        : { ...row(source.length, 'assistant'), content: `Checked ${step}` });
    source.push({ ...row(source.length), content: 'x' });
    const { cursors } = await walk(source, false);
    expect(cursors.filter((cursor) => 13_125 < Number(cursor) && Number(cursor) <= 13_155)).toEqual([]);
  });

  it.each([
    { name: 'usage details, ending in a note', source: () => withUsage(delivered(steps(6500, 10)), 3000) },
    { name: 'usage details, ending in a tool result', source: () => withUsage(delivered(steps(6503, 10)), 3000) },
    { name: 'results apart from their calls', source: () => {
      const source = steps(6000, 0);
      for (let step = 0; step < 30; step++) {
        const toolUseId = `apart-${step}`;
        source.push({ ...row(source.length, 'tool_use'), toolUseId, content: { toolName: 'Bash', toolUseId, input: {} } });
        source.push({ ...row(source.length, 'assistant'), content: `Waiting ${step}` });
        source.push({ ...row(source.length, 'tool_result'), toolUseId, content: 'x'.repeat(60_000) });
        for (let note = 0; note < 7; note++) source.push({ ...row(source.length), content: 'x' });
      }
      return delivered(source);
    } },
  ])('keeps pages within the byte limit once bodies are restored ($name)', async ({ source: build }) => {
    const source = build();
    const { received } = await walkHistory(stored(source).api, source, true);
    expect(coveredIds(source, received)).toEqual(source.map((message) => message.id));
  });

  it('stops a running turn early only on its latest page', async () => {
    const source = steps(6500, 10).map((message) => message.role === 'assistant'
      ? { ...message, content: `# Finding\n${'x'.repeat(3000)}` } : message);
    const { api, rowsRead } = open(source, true);
    const latest = await api.page('s', undefined, true);
    expect(rowsRead()).toBe(2000);
    await api.page('s', latest.nextCursor!, true);
    expect(rowsRead()).toBe(2000 + 12000);
  });

  it('lets a mounted client follow a turn past the budget and page back to its question', async () => {
    const source = steps(20, 10);
    const full = steps(6500, 10);
    const { api } = open(full, true);
    const base = open(source, true);
    let current = base.api;
    const view = new HistoryViewController<HistoryMessageSource>({
      page: (before) => current.page('s', before, true),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    current = api;
    await view.refresh();
    expect(view.getSnapshot().error).toBeNull();
    for (let turn = 0; turn < 20 && view.getSnapshot().hasMore; turn++) await view.refresh(true);
    const items = historyLoadedItems(view.getSnapshot());
    expect(view.getSnapshot()).toMatchObject({ error: null, ready: true, hasMore: false });
    expect(coveredIds(full, items)).toEqual(full.map((message) => message.id));
    view.setActive(false);
  });

  it('walks full-message pages for clients that do not defer details', async () => {
    const source = delivered(steps(1500, 10));
    const { received } = await walk(source, false, false);
    expect(coveredIds(source, received)).toEqual(source.map((message) => message.id));
  });
});


describe('paging a running turn by the rows it shows', () => {
  function runningTurn(steps: number, extra: (step: number) => HistoryMessageSource[] = () => []) {
    let n = 0;
    const next = (role: string, fields: Partial<HistoryMessageSource> = {}): HistoryMessageSource => ({ ...row(n++, role), ...fields });
    const call = (toolName: string, id: string, input: object = {}) => [
      next('tool_use', { content: { toolName, toolUseId: id, input } }),
      next('tool_result', { toolUseId: id, content: '{"ok":true}' }),
    ];
    const earlier = Array.from({ length: 30 }, (_, turn) => [
      next('user', { content: `Question ${turn}` }),
      next('assistant', { content: `Answer ${turn}`, agentMeta: { turnCompleted: true } }),
    ]).flat();
    const prompt = next('user', { content: 'Long task' });
    const work = Array.from({ length: steps }, (_, step) => [
      next('assistant', { content: `Progress ${step}` }), ...call('Bash', `bash-${step}`, { command: `echo ${step}` }), ...extra(step),
    ]).flat();
    return { prompt, call, next, source: [...earlier, prompt, ...work] };
  }
  function runningReader(source: HistoryMessageSource[], running = true) {
    const base = reader(source);
    const hydrate = vi.fn(async (_sid: string, ids: string[]) => source.filter((r) => ids.includes(r.id)));
    return { list: base.list, hydrate, api: createHistoryViewReader({ list: base.list, outline: base.list, hydrate,
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => running }) };
  }
  const ids = (items: readonly HistoryViewItem<HistoryMessageSource>[]) => historyViewLeaves(items).flatMap((item) =>
    item.type === 'work' ? [item.summary.firstMessageId, item.summary.lastMessageId] : item.messages.map((message) => message.id));

  it('reaches the prompt in the first page instead of spending it on folded steps', async () => {
    const { source, prompt } = runningTurn(160);
    const page = await runningReader(source).api.page('s', undefined, true);
    expect(ids(page.items)).toContain(prompt.id);
    expect(page.items.length).toBeGreaterThan(300);
    expect(page.items.every((item) => item.type === 'messages' || !item.children)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });

  it('keeps every item and its order across pages', async () => {
    const { source } = runningTurn(160);
    const { api } = runningReader(source);
    const received: HistoryViewItem<HistoryMessageSource>[] = [];
    let before: string | undefined;
    do {
      const page = await api.page('s', before, true);
      received.unshift(...page.items);
      before = page.nextCursor ?? undefined;
    } while (before);
    expect(ids(received)).toEqual(ids(projectHistoryView(source, true, true)));
  });

  it('reads no more of the database than the running turn needs', async () => {
    const { source } = runningTurn(160);
    const { api, list } = runningReader(source);
    await api.page('s', undefined, true);
    expect(list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800]);
  });

  it('counts settled subagent and coordination calls as part of the folded run', async () => {
    const turn = runningTurn(0);
    const work = Array.from({ length: 40 }, (_, step) => [
      turn.next('assistant', { content: `Progress ${step}` }),
      ...turn.call('Bash', `bash-${step}`, { command: 'ls' }),
      ...turn.call('Agent', `agent-${step}`, { description: 'Check' }),
      ...turn.call('mcp:cindy_orca:send_to_worker', `worker-${step}`, { message: 'Go' }),
    ]).flat();
    const page = await runningReader([...turn.source, ...work]).api.page('s', undefined, true);
    expect(ids(page.items)).toContain(turn.prompt.id);
  });

  it('still limits a page to twenty rows when the turn shows its results', async () => {
    const turn = runningTurn(0);
    const reports = Array.from({ length: 40 }, (_, step) => [
      ...turn.call('Bash', `bash-${step}`, { command: 'ls' }), turn.next('assistant', { content: `# Report ${step}\nReady` }),
    ]).flat();
    const page = await runningReader([...turn.source, ...reports]).api.page('s', undefined, true);
    expect(page.items).toHaveLength(20);
    expect(page.hasMore).toBe(true);
  });

  it('opens a very long turn with a small page and brings the rest in one older page', async () => {
    const { source, prompt } = runningTurn(1000);
    const { api, hydrate } = runningReader(source);
    const latest = await api.page('s', undefined, true);
    const delivered = latest.items.flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []);
    const bodiesRead = hydrate.mock.calls.flatMap(([, requested]) => requested);
    expect(bodiesRead).toEqual(expect.arrayContaining(delivered));
    expect(bodiesRead.length).toBeLessThan(delivered.length * 1.2);
    expect(latest.items.length).toBeGreaterThan(20);
    expect(Buffer.byteLength(JSON.stringify(latest))).toBeLessThan(140 * 1024);
    expect(ids(latest.items)).not.toContain(prompt.id);
    const older = await api.page('s', latest.nextCursor!, true);
    expect(ids(older.items)).toContain(prompt.id);
    expect(ids(older.items).at(-1)).toBe(source[source.findIndex((r) => r.id === latest.nextCursor) - 1].id);
  });

  it('reads folded bodies only up to the page byte budget, on the latest and on older pages', async () => {
    const { source, prompt, call, next } = runningTurn(0);
    for (let step = 0; step < 600; step++) {
      source.push(next('assistant', { content: `Progress ${step}` }), ...call('Bash', `bash-${step}`, { command: 'ls' }),
        ...call('Agent', `agent-${step}`, { description: 'Check' }));
    }
    for (const message of source) if (message.role === 'tool_result') message.content = `{"ok":true}${' '.repeat(40_000)}`;
    const base = reader(source);
    const outline = async (sid: string, opts: { limit: number; before?: string }) =>
      (await base.list(sid, opts)).map((message) => message.role === 'tool_result' ? { ...message, content: '{"ok":true}' } : message);
    const hydrate = vi.fn(async (_sid: string, requested: string[]) => source.filter((message) => requested.includes(message.id)));
    const api = createHistoryViewReader({ list: base.list, outline, hydrate,
      anchor: async (_sid, id) => source.find((message) => message.id === id)!, running: () => true });
    const bytesRead = () => hydrate.mock.calls.flatMap(([, requested]) => requested)
      .reduce((total, id) => total + Buffer.byteLength(JSON.stringify(source.find((message) => message.id === id)), 'utf8'), 0);
    const budget = 1024 * 1024 + 64 * 41_000;
    const latest = await api.page('s', undefined, true);
    expect(bytesRead()).toBeLessThan(budget);
    expect(Buffer.byteLength(JSON.stringify(latest))).toBeLessThan(1024 * 1024);
    expect(latest.hasMore).toBe(true);
    hydrate.mockClear();
    let cursor = latest.nextCursor;
    const reached: string[] = [];
    for (let pages = 0; cursor && pages < 40 && !reached.includes(prompt.id); pages++) {
      const older = await api.page('s', cursor, true);
      expect(bytesRead()).toBeLessThan(budget);
      expect(Buffer.byteLength(JSON.stringify(older))).toBeLessThan(1024 * 1024);
      reached.push(...ids(older.items));
      cursor = older.nextCursor;
      hydrate.mockClear();
    }
    expect(reached).toContain(prompt.id);
  });

  it('never exceeds the page byte limit inside an oversized folded run', async () => {
    const { source, next } = runningTurn(0);
    for (let step = 0; step < 2500; step++) {
      source.push(next('assistant', { content: `Progress ${step} ${'x'.repeat(500)}` }),
        next('thinking', { content: 'Thinking' }));
    }
    const { api } = runningReader(source);
    const older = await api.page('s', source.at(-2)!.id, true);
    expect(older.hasMore).toBe(true);
    expect(older.items.length).toBeGreaterThan(20);
    expect(Buffer.byteLength(JSON.stringify(older))).toBeLessThan(1024 * 1024);
  });
});

describe('outline history reads', () => {
  it('allows an ordinary main-task result to paginate separately from its call', async () => {
    const source = [row(0, 'user'),
      { ...row(1, 'tool_use'), toolUseId: 'main-call', content: { toolName: 'Bash', input: {} } },
      ...Array.from({ length: 30 }, (_, i) => row(i + 2, 'user')),
      { ...row(32, 'tool_result'), toolUseId: 'main-call' }];
    const page = await reader(source).api.page('s', undefined, true);
    expect(page.hasMore).toBe(true);
    expect(page.items.at(-1)).toMatchObject({ type: 'work', summary: { lastMessageId: '32' } });
  });

  it.each([false, true])('keeps an Agent spanning deliveries intact (outlined=%s)', async (outlined) => {
    let n = 0;
    const source = [row(n++, 'user'),
      { ...row(n++, 'tool_use'), toolUseId: 'a', content: { toolName: 'Agent', input: {} } },
      { ...row(n++, 'tool_use'), toolUseId: 'b', content: { toolName: 'Agent', input: {} }, agentMeta: { parentUuid: 'a' } }];
    for (let i = 0; i < 1200; i++) {
      if (i % 300 === 0) source.push({ ...row(n++, 'assistant'), content: '# Result\nDelivered', agentMeta: { turnCompleted: true } });
      source.push({ ...row(n++), agentMeta: { parentUuid: i % 2 ? 'a' : 'b' } });
    }
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list,
      ...(outlined ? { outline: base.list, hydrate: async (_sid: string, ids: string[]) => source.filter((r) => ids.includes(r.id)) } : {}),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    const withoutRevision = (items: unknown) => JSON.parse(JSON.stringify(items, (key, value) => key === 'revision' ? undefined : value));
    expect(withoutRevision(page.items)).toEqual(withoutRevision(projectHistoryView(source, false, true)));
    expect(page.hasMore).toBe(false);
    const card = page.items.find((item) => item.type === 'messages' && item.deferred?.parentToolUseId === 'a');
    expect(card?.type === 'messages' && card.deferred?.messageCount).toBe(1201);
  });

  describe('a user message sent while a subagent is still working', () => {
    type Parts = Array<[count: number, shape: Partial<HistoryMessageSource>]>;
    const agent = 'toolu_background';
    const build = (parts: Parts) => {
      const source: HistoryMessageSource[] = [];
      for (const [count, shape] of parts) {
        for (let i = 0; i < count; i++) source.push({ ...row(source.length), content: 'x', ...shape });
      }
      return source;
    };
    const user = { role: 'user', content: 'Question' };
    const delivered = { role: 'assistant', content: '# Result\nDelivered', agentMeta: { turnCompleted: true } };
    const call = (toolUseId = agent, toolName = 'Agent', parentUuid?: string) => ({ role: 'tool_use', toolUseId,
      content: { toolName, input: {} }, ...(parentUuid ? { agentMeta: { parentUuid } } : {}) });
    const result = (toolUseId: string, content = 'ok') => ({ role: 'tool_result', toolUseId, content });
    const child = (parentUuid = agent) => ({ agentMeta: { parentUuid } });
    const turns = (count: number): Parts => Array.from({ length: count }, (): Parts => [[1, user], [40, {}], [1, delivered]]).flat();
    const outlined = (source: HistoryMessageSource[]) => {
      const { list } = reader(source);
      return { list, api: createHistoryViewReader({ list, outline: list,
        hydrate: async (_sid, ids) => source.filter((r) => ids.includes(r.id)),
        anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false }) };
    };
    const readAll = async (source: HistoryMessageSource[]) => {
      const { api } = outlined(source);
      const received: HistoryViewItem<HistoryMessageSource>[] = [];
      let before: string | undefined;
      do {
        const page = await api.page('s', before, true);
        expect(page.items.length).toBeGreaterThanOrEqual(page.hasMore ? 20 : 1);
        expect(page.nextCursor).not.toBe(before);
        received.unshift(...page.items);
        before = page.nextCursor ?? undefined;
      } while (before);
      return received;
    };
    const withoutRevision = (items: unknown) => JSON.parse(JSON.stringify(items, (key, value) => key === 'revision' ? undefined : value));
    const shown = (items: HistoryViewItem<HistoryMessageSource>[]) =>
      historyViewLeaves(items).flatMap((item) => item.type === 'messages' ? item.messages : []);

    it.each<{ name: string; parts: Parts }>([
      { name: 'the call is older than the first batch', parts: [[1, call()], [900, child()], [1, user], [900, child()]] },
      { name: 'the call is in the first batch but older than the message', parts: [[1500, {}], [1, call()], [40, child()], [1, user], [40, child()]] },
      { name: 'only a tool result of the subagent follows the messages', parts: [[1500, {}], [1, call()], [1, call('toolu_step', 'Bash', agent)],
        [25, user], [1, result('toolu_step')], [40, {}]] },
      { name: 'another subagent works inside it', parts: [[1500, {}], [1, call()], [25, user], [1, call('toolu_nested', 'Agent', agent)],
        [40, child('toolu_nested')], [1, user], [40, child('toolu_nested')]] },
      { name: 'messages keep arriving', parts: [[1, call()], ...Array.from({ length: 60 }, (): Parts => [[40, child()], [1, user]]).flat()] },
    ])('keeps the subagent in one card when $name', async ({ parts }) => {
      const source = build([...turns(60), [1, user], ...parts, [1, delivered]]);
      const received = await readAll(source);
      expect(withoutRevision(received)).toEqual(withoutRevision(projectHistoryView(source, false, true)));
      expect(received.filter((item) => item.type === 'messages' && item.deferred?.parentToolUseId === agent)).toHaveLength(1);
      expect(shown(received).filter((message) => (message.agentMeta as { parentUuid?: string } | null | undefined)?.parentUuid)).toEqual([]);
    });

    it('does not start a page at an answer that comes between an ordinary call and its result', async () => {
      const source = build([...turns(60), [1500, {}], [1, call('toolu_main', 'Bash')], [1, delivered], [1, result('toolu_main')], [18, user]]);
      expect(withoutRevision(await readAll(source))).toEqual(withoutRevision(projectHistoryView(source, false, true)));
    });

    it.each<{ name: string; parts: Parts; reads: number[] }>([
      { name: 'an ordinary tool call spans the messages', parts: [[1, call('toolu_main', 'Bash')], [25, user], [1, result('toolu_main')]], reads: [200, 800] },
      { name: 'imported rows link to their previous message', parts: [[25, user], [30, child('4f1c9a7e-3b2d-4c8a-9e5f-1a2b3c4d5e6f')]], reads: [200, 800] },
      { name: 'the subagent ends before a full page', parts: [[1, call()], [1500, child()], [1, user], [40, child()], [25, user]], reads: [200] },
      { name: 'the whole subagent is in it', parts: [[25, user], [1, call()], [40, child()], [5, user], [40, child()], [1, user]], reads: [200] },
    ])('checks the first outline chunk for a safe page boundary when $name', async ({ parts, reads }) => {
      const { api, list } = outlined(build([[1, user], [2000, {}], ...parts]));
      const page = await api.page('s', undefined, true);
      expect(page.items.length).toBeGreaterThanOrEqual(20);
      expect(list.mock.calls.map(([, opts]) => opts.limit)).toEqual(reads);
    });

    it('serves twenty items at a time while the subagent does not fit in one page', async () => {
      const answer = { ...delivered, content: `# Result\n${'x'.repeat(30000)}` };
      const source = build([[1, user], [1, call()], ...Array.from({ length: 60 }, (): Parts => [[1, child()], [1, answer]]).flat(), [1, child()]]);
      const { api } = outlined(source);
      const latest = await api.page('s', undefined, true);
      expect(shown(latest.items).map((message) => message.id)).toEqual(source.filter((message) => message.role === 'assistant').slice(-20).map((message) => message.id));
      const received = await readAll(source);
      expect(shown(received).map((message) => message.id)).toEqual(source.filter((message) => message.role !== 'thinking').map((message) => message.id));
    });

    it.each<{ name: string; parts: Parts; steps: number }>([
      { name: 'the call', parts: [[1000, {}], [1, call()], [50, child()], [1, user], [11500, child()]], steps: 11550 },
      { name: 'the outer call of a nested subagent', parts: [[1000, {}], [1, call()], [1, call('toolu_nested', 'Agent', agent)],
        [50, child('toolu_nested')], [1, user], [11500, child('toolu_nested')]], steps: 11551 },
    ])('keeps the steps when the page is cut after $name was read', async ({ parts, steps }) => {
      const { api, list } = outlined(build(parts));
      const page = await api.page('s', undefined, true);
      expect(list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800, ...Array(11).fill(1000)]);
      const cards = page.items.filter((item) => item.type === 'messages' && item.deferred?.parentToolUseId === agent);
      expect(cards).toHaveLength(1);
      expect(cards[0].type === 'messages' && cards[0].deferred?.messageCount).toBe(steps);
    });

    it.each(['toolu_agent1', 'functions.Agent:0'])('keeps a subagent in one card when its call %s is older than the first chunk', async (id) => {
      const said = { ...child(id), role: 'assistant', content: 'Working' };
      const source = build([...Array.from({ length: 20 }, (): Parts => [[1, user], [1, delivered]]).flat(),
        [1, user], [1, call(id)], [160, said], [1, user], [100, said], [1, delivered]]);
      const { api, list } = outlined(source);
      const page = await api.page('s', undefined, true);
      expect(list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800]);
      expect(withoutRevision(page.items)).toEqual(withoutRevision(projectHistoryView(source, false, true).slice(-20)));
      expect(shown(page.items).filter((message) => (message.agentMeta as { parentUuid?: string } | null | undefined)?.parentUuid)).toEqual([]);
    });

    it('leaves out only the steps when the call is out of reach', async () => {
      const { api, list } = outlined(build([[1, user], [1, call()], [12500, child()], [1, user], [300, child()],
        [1, call('toolu_card', 'mcp__cindy__card', agent)], [1, result('toolu_card', '{"xdt_card_id":"card"}')], [20, child()]]));
      const page = await api.page('s', undefined, true);
      expect(list.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800, ...Array(11).fill(1000)]);
      expect(shown(page.items).map((message) => message.id)).toEqual(['12502', '12803', '12804']);
      expect(page.hasMore).toBe(true);
    });
  });

  it.each([
    { lazy: false, outlined: false, large: false },
    { lazy: true, outlined: false, large: false },
    { lazy: true, outlined: true, large: false },
    { lazy: true, outlined: true, large: true },
    { lazy: true, outlined: true, large: true, newerTail: true },
    { lazy: true, outlined: true, large: false, resultOnly: true },
    { lazy: true, outlined: true, large: false, liveTail: true },
  ])('pages an intact Agent across the item target, retaining the byte limit ($lazy/$outlined/$large/$resultOnly/$liveTail/$newerTail)', async ({ lazy, outlined, large, resultOnly = false, liveTail = false, newerTail = false }) => {
    let n = 0;
    const source = [row(n++, 'user'),
      { ...row(n++, 'tool_use'), toolUseId: 'a', content: { toolName: 'Agent', input: { description: 'Full agent description' } } }];
    if (resultOnly) source.push({ ...row(n++, 'tool_use'), toolUseId: 'child-call', content: { toolName: 'Bash', input: {} }, agentMeta: { parentUuid: 'a' } });
    for (let i = 0; i < (large ? 6 : 75); i++) {
      source.push(resultOnly || liveTail ? row(n++) : { ...row(n++), agentMeta: { parentUuid: 'a' } });
      source.push({ ...row(n++, 'assistant'), content: '# Result\n' + 'x'.repeat(large ? 200000 : 10), agentMeta: { turnCompleted: true } });
    }
    const tail = resultOnly ? { ...row(n++, 'tool_result'), toolUseId: 'child-call' }
      : { ...row(n++), agentMeta: { parentUuid: 'a' } };
    const live = liveTail ? [{ ...tail, id: `history-live:${tail.clientId}` }] : [];
    if (!liveTail) source.push(tail);
    if (newerTail) source.push(row(n++, 'user'));
    const base = reader(source);
    const api = createHistoryViewReader({ list: (sid, opts) => base.list(sid, { ...opts, limit: Math.min(opts.limit, 100) }),
      ...(outlined ? {
        outline: async (sid: string, opts: { before?: string; after?: string; limit: number }) =>
          (await base.list(sid, opts)).map((message) => message.role === 'tool_use'
            ? { ...message, content: { ...message.content as object, input: {} } }
            : message.role === 'assistant' ? { ...message, content: '# Result\nOutline' } : message),
        hydrate: async (_sid: string, ids: string[]) => source.filter((r) => ids.includes(r.id)),
      } : {}),
      anchor: async (_sid, id) => [...source, ...live].find((r) => r.id === id)!, running: () => liveTail, live: () => live });
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await api.page('s', before, lazy);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
      if (newerTail && !before) {
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ type: 'messages', messages: [source.at(-1)] });
        expect(page.hasMore).toBe(true);
      }
      for (const item of historyViewLeaves(page.items)) {
        if (item.type === 'messages') {
          seen.push(...item.messages.map((message) => message.id));
          for (const message of item.messages) expect(message.content).toEqual(source.find((r) => r.id === message.id)?.content);
        }
        const ref = item.type === 'work' ? item.summary : item.deferred;
        if (ref) {
          let after: string | undefined;
          do {
            const detail = await api.details('s', ref, after);
            seen.push(...detail.messages.map((message) => message.id));
            after = detail.nextCursor ?? undefined;
          } while (after);
        }
      }
      expect(page.nextCursor).not.toBe(before);
      before = page.nextCursor ?? undefined;
    } while (before);
    const stepsAfterPageCut = large ? ['6', '8', '10', '12', '14'] : [];
    expect(seen.sort()).toEqual([...source, ...live].map((message) => message.id).filter((id) => !stepsAfterPageCut.includes(id)).sort());
  });

  it('reads visible bodies first across thousands of interleaved subagent rows, then pages only the expanded agent', async () => {
    const source = [row(0, 'user'),
      { ...row(1, 'tool_use'), toolUseId: 'a', content: { toolName: 'Agent', input: { description: 'A' } } },
      { ...row(2, 'tool_use'), toolUseId: 'b', content: { toolName: 'Agent', input: { description: 'B' } } },
      ...Array.from({ length: 3000 }, (_, i) => ({ ...row(i + 3), agentMeta: { parentUuid: i % 2 ? 'b' : 'a' } })),
      row(3003, 'assistant')];
    const base = reader(source);
    const outline = vi.fn(async (sid: string, opts: { before?: string; after?: string; limit: number }) =>
      (await base.list(sid, opts)).map((item) => item.role === 'thinking' ? { ...item, content: { isRedacted: true } } : item));
    const hydrate = vi.fn(async (_sid: string, ids: string[]) => source.filter((item) => ids.includes(item.id)));
    const api = createHistoryViewReader({ list: base.list, outline, hydrate, running: () => true,
      revision: async () => 'stable', anchor: async (_sid, id) => source.find((item) => item.id === id)! });
    const page = await api.page('s', undefined, true);
    expect(page.hasMore).toBe(false);
    expect(page.items.filter((item) => item.type === 'messages').flatMap((item) => item.messages.map((message) => message.id)))
      .toEqual(['0', '1', '2', '3003']);
    expect(hydrate.mock.calls.flatMap(([, ids]) => ids)).toEqual(['0', '1', '2', '3003']);
    expect(outline.mock.calls.map(([, opts]) => opts.limit)).toEqual([200, 800, 1000, 1000, 1000]);
    const card = page.items.find((item) => item.type === 'messages' && item.deferred?.parentToolUseId === 'a');
    if (card?.type !== 'messages' || !card.deferred) throw new Error('Missing lazy subagent');
    hydrate.mockClear(); outline.mockClear();
    const received: string[] = [];
    let after: string | undefined;
    do {
      const detail = await api.details('s', card.deferred, after);
      received.push(...detail.messages.map((item) => item.id));
      after = detail.nextCursor ?? undefined;
    } while (after);
    const expected = source.filter((item) => (item.agentMeta as { parentUuid?: string })?.parentUuid === 'a').map((item) => item.id);
    expect(received).toEqual(expected);
    expect(outline).toHaveBeenCalledTimes(3);
    expect(hydrate.mock.calls.flatMap(([, ids]) => ids).every((id) => expected.includes(id))).toBe(true);
  });
});

it('uses database revisions for stable snapshots and invalidates same-size hidden edits', async () => {
  const source = [row(0, 'user'), row(1), row(2, 'assistant')];
  const base = reader(source);
  let revision = 'first';
  const api = createHistoryViewReader({ list: base.list, outline: base.list,
    hydrate: async (_sid, ids) => source.filter((message) => ids.includes(message.id)),
    anchor: async (_sid, id) => source.find((message) => message.id === id)!,
    revision: async () => revision, running: () => false });
  const initial = await api.page('s', undefined, true);
  expect(await api.page('s', undefined, true)).toEqual(initial);
  revision = 'edited';
  source[1] = { ...source[1], content: 'changed' };
  expect(await api.page('s', undefined, true)).not.toEqual(initial);
});

it('rereads an expanded finished group only when its own rows change', async () => {
  const source = [row(0, 'user'), row(1), row(2), { ...row(3, 'assistant'), agentMeta: { turnCompleted: true } },
    row(4, 'user'), row(5)];
  const base = reader(source);
  let writes = 0, hiddenEdits = 0;
  const api = createHistoryViewReader({ list: base.list,
    outline: async (sid, opts) => (await base.list(sid, opts)).map((item) => ({ ...item,
      ...(item.role === 'thinking' ? { content: { isRedacted: true } } : {}),
      historyContentStamp: `${String(item.content).length}:${String(item.content).slice(-24)}` })),
    hydrate: async (_sid, ids) => source.filter((item) => ids.includes(item.id)),
    anchor: async (_sid, id) => source.find((item) => item.id === id)!,
    revision: async () => `db:s${writes}:h${hiddenEdits}`,
    hiddenEditRevision: (revision) => revision.replace(/s\d+:/, ''), running: () => true });
  const details = vi.fn(api.details.bind(api, 's'));
  const view = new HistoryViewController<HistoryMessageSource>({
    page: (before) => api.page('s', before, true), details, expanded: async () => undefined });
  const refresh = async () => { writes += 1; details.mockClear(); await view.refresh();
    await vi.waitFor(() => expect(view.getSnapshot().details.get('work-c1')).toMatchObject({ complete: true, loading: false })); };
  await view.refresh();
  view.setExpanded('work-c1', true);
  await refresh();
  const running = () => historyWorkSummaries(view.getSnapshot().items).find((summary) => summary.key === 'work-c5')!;
  const before = running();
  expect(before.contentRevision).toBeUndefined();

  source.push(row(6));
  await refresh();
  expect(running().revision).not.toBe(before.revision);
  expect(details).not.toHaveBeenCalled();

  source[1] = { ...source[1], content: 'edited' };
  await refresh();
  expect(details).toHaveBeenCalledTimes(1);

  source[2] = { ...source[2], content: `other${String(source[2].content).slice(5)}` };
  hiddenEdits += 1;
  await refresh();
  expect(details).toHaveBeenCalledTimes(1);
  expect(view.getSnapshot().details.get('work-c1')?.messages.map((item) => item.content)).toEqual([source[1].content, source[2].content]);
  view.setActive(false);
});

it('tracks background subagent rows inside a finished group without mixing their ranges', async () => {
  const agent = { ...row(1, 'tool_use'), toolUseId: 'a', content: { toolName: 'Agent', toolUseId: 'a', input: { description: 'A' } } };
  const nested = { ...row(3), agentMeta: { parentUuid: 'a' } };
  const source = [row(0, 'user'), agent, row(2), nested, row(4), row(5, 'assistant')];
  const base = reader(source);
  let writes = 0;
  const api = createHistoryViewReader({ list: base.list, outline: base.list,
    hydrate: async (_sid, ids) => source.filter((item) => ids.includes(item.id)),
    anchor: async (_sid, id) => source.find((item) => item.id === id)!,
    revision: async () => `db:s${++writes}`, hiddenEditRevision: () => 'db', running: () => false });
  const read = async () => new Map(historyWorkSummaries((await api.page('s', undefined, true)).items)
    .map((summary) => [summary.key, summary.contentRevision]));
  const initial = await read();
  expect([...initial.keys()]).toEqual(['subagent-work-c1', 'work-c2']);
  expect(await read()).toEqual(initial);
  source[3] = { ...nested, content: 'edited' };
  const edited = await read();
  expect(edited.get('work-c2')).not.toBe(initial.get('work-c2'));
  expect(edited.get('subagent-work-c1')).not.toBe(initial.get('subagent-work-c1'));
  source[2] = { ...source[2], content: 'edited' };
  const main = await read();
  expect(main.get('work-c2')).not.toBe(edited.get('work-c2'));
  expect(main.get('subagent-work-c1')).toBe(edited.get('subagent-work-c1'));
});

it('invalidates cached subagent membership on a database revision and still rejects cleared anchors', async () => {
  const source = [1, 2, 3, 4].map((n) => ({ ...row(n), content: 'x'.repeat(200000), agentMeta: { parentUuid: 'a' } }));
  const base = reader(source);
  let revision = 'one';
  const outline = vi.fn(async (sid: string, opts: { after?: string; limit: number }) =>
    (await base.list(sid, opts)).map((item) => ({ ...item, content: { isRedacted: true } })));
  const api = createHistoryViewReader({ list: base.list, outline,
    hydrate: async (_sid, ids) => source.filter((message) => ids.includes(message.id)),
    anchor: async (_sid, id) => {
      const found = source.find((message) => message.id === id);
      if (!found) throwIpcError('NOT_FOUND', 'History range changed');
      return { ...found, content: { isRedacted: true } };
    }, revision: async () => revision, running: () => false });
  const ref = { key: 'a', firstMessageId: '1', lastMessageId: '4', parentToolUseId: 'a' };
  expect((await api.details('s', ref)).nextCursor).toBe('1');
  expect((await api.details('s', ref, '1')).messages.map((item) => item.id)).toEqual(['2']);
  expect(outline).toHaveBeenCalledTimes(1);
  source[1].agentMeta.parentUuid = 'b'; revision = 'two';
  expect((await api.details('s', ref, '1')).messages.map((item) => item.id)).toEqual(['3']);
  expect(outline).toHaveBeenCalledTimes(2);
  source.length = 0;
  await expect(api.details('s', ref, '3')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('populates running tool workLines for active-turn folded work before an idle-flushed answer and respects late tool_result', async () => {
  const doneCall = { ...row(1, 'tool_use'), toolUseId: 't-done', content: { toolUseId: 't-done', toolName: 'Read', input: { file_path: '/repo/a.ts' } } };
  const doneRes = { ...row(2, 'tool_result'), toolUseId: 't-done', content: 'ok' };
  const bg1 = { ...row(3, 'tool_use'), toolUseId: 't-bg-1', content: { toolUseId: 't-bg-1', toolName: 'Bash', input: { command: 'grep -rn alpha .' } } };
  const bg2 = { ...row(4, 'tool_use'), toolUseId: 't-bg-2', content: { toolUseId: 't-bg-2', toolName: 'Bash', input: { command: 'grep -rn beta .' } } };
  const answer = { ...row(5, 'assistant'), content: '先汇报阶段结果。' };
  const source = [row(0, 'user'), doneCall, doneRes, bg1, bg2, answer];
  const base = reader(source);
  const api = createHistoryViewReader({
    list: base.list,
    outline: async (sid, opts) => (await base.list(sid, opts)).map((message) =>
      message.role === 'tool_use' ? { ...message, content: { ...(message.content as object), input: {} } } : message),
    hydrate: async (_sid, ids) => source.filter((message) => ids.includes(message.id)),
    anchor: async (_sid, id) => source.find((message) => message.id === id)!,
    running: () => true,
  });

  const initial = await api.page('s', undefined, true, { workLines: true });
  const initialWork = initial.items[1];
  expect(initialWork?.type).toBe('work');
  if (initialWork?.type !== 'work') throw new Error('Expected work summary');
  expect(initialWork.summary.isStreaming).toBe(false);
  expect(initialWork.summary.hasRunningTools).toBe(true);
  expect(initialWork.summary.lines).toHaveLength(2);
  expect(initialWork.summary.lines?.map((line) => line.kind === 'tool' ? [line.key, line.status] : [line.key])).toEqual([
    ['c3', 'running'],
    ['c4', 'running'],
  ]);

  source.push({ ...row(6, 'tool_result'), toolUseId: 't-bg-1', content: 'finished' });
  const partial = await api.page('s', undefined, true, { workLines: true });
  const partialWork = partial.items[1];
  expect(partialWork?.type).toBe('work');
  if (partialWork?.type === 'work') {
    expect(partialWork.summary.hasRunningTools).toBe(true);
    expect(partialWork.summary.lines?.map((line) => line.key)).toEqual(['c4']);
    expect(partialWork.summary.revision).not.toBe(initialWork.summary.revision);
  }

  source.push({ ...row(7, 'tool_result'), toolUseId: 't-bg-2', content: 'finished' });
  const done = await api.page('s', undefined, true, { workLines: true });
  const doneWork = done.items[1];
  expect(doneWork?.type).toBe('work');
  if (doneWork?.type === 'work') {
    expect(doneWork.summary.hasRunningTools).toBeUndefined();
    expect(doneWork.summary.lines).toBeUndefined();
  }

  const failingSource = [row(0, 'user'), bg1, answer];
  const failingBase = reader(failingSource);
  const failingApi = createHistoryViewReader({
    list: failingBase.list,
    outline: async (sid, opts) => (await failingBase.list(sid, opts)).map((message) =>
      message.role === 'tool_use' ? { ...message, content: { ...(message.content as object), input: {} } } : message),
    hydrate: async (_sid, ids) => {
      if (ids.includes(bg1.id)) throw new Error('transient hydrate error');
      return failingSource.filter((message) => ids.includes(message.id));
    },
    anchor: async (_sid, id) => failingSource.find((message) => message.id === id)!,
    running: () => true,
  });
  const failedPage = await failingApi.page('s', undefined, true, { workLines: true });
  const failedWork = failedPage.items[1];
  expect(failedWork?.type).toBe('work');
  if (failedWork?.type === 'work') {
    expect(failedWork.summary.hasRunningTools).toBe(true);
    expect(failedWork.summary.lines).toBeUndefined();
    expect(failedWork.summary.preview?.key).toBe(`running-preview-${failedWork.summary.key}`);
  }
});
