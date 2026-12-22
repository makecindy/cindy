import { describe, expect, it, vi } from 'vitest';
import { throwIpcError } from '../../../utils/ipcValidate';
import { createHistoryViewReader, MAX_HISTORY_SCAN_ROWS } from '../historyViewReader';
import { withHistoryArtifacts } from '../historyViewOutline';
import { historyViewLeaves, projectHistoryView, type HistoryMessageSource, type HistoryViewItem } from '@cindy/maker-shared/message-window';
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
    expect(base.list).toHaveBeenCalledTimes(1);
    expect(page.items.length).toBeGreaterThan(1);
    expect(page.items.length).toBeLessThan(20);
    expect(page.hasMore).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });

  it.each(['progress', 'subagent'])('does not split work at a %s completion seal', async (kind) => {
    const source = Array.from({ length: 2500 }, (_, n) => n % 50 === 0
      ? { ...row(n, 'assistant'), content: kind === 'progress' ? 'Continuing' : '# Child report',
          agentMeta: { turnCompleted: true, ...(kind === 'subagent' ? { parentUuid: 'child' } : {}) } }
      : row(n));
    await expect(reader(source).api.page('s')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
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
    await expect(api.page('s', page.nextCursor!)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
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
    expect(base.list).toHaveBeenCalledTimes(12);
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
  it('releases the oldest work group once a page reaches the start of history', async () => {
    const source = Array.from({ length: 999 }, (_, index) => row(index));
    source.push({ ...row(999, 'assistant'), content: '# Report\nDelivered', agentMeta: { turnCompleted: true } });
    const base = reader(source);
    const api = createHistoryViewReader({ list: base.list, outline: base.list,
      hydrate: async (_sid, ids) => source.filter((r) => ids.includes(r.id)),
      anchor: async (_sid, id) => source.find((r) => r.id === id)!, running: () => false });
    const page = await api.page('s', undefined, true);
    expect(base.list).toHaveBeenCalledTimes(2);
    expect(page.items[0]).toMatchObject({ type: 'work', summary: { firstMessageId: '0', lastMessageId: '998' } });
    expect(page.items.at(-1)).toMatchObject({ type: 'messages', messages: [{ id: '999' }] });
    expect(page.hasMore).toBe(false);
  });

  it('stops a boundary-free history before a twenty-first query without returning partial groups', async () => {
    const { api, list } = reader(Array.from({ length: 2500 }, (_, i) => row(i)));
    await expect(api.page('s')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(list).toHaveBeenCalledTimes(20);
  });
  it('stops retained bytes before projecting a large result batch', async () => {
    const { api, list } = reader(Array.from({ length: 150 }, (_, i) => ({ ...row(i), content: 'x'.repeat(100000) })));
    await expect(api.page('s')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(list).toHaveBeenCalledTimes(1);
  });
  it('applies the same budget to in-flight content', async () => {
    const base = reader([row(0, 'user')]);
    const api = createHistoryViewReader({ list: base.list, running: () => true,
      live: () => [{ ...row(1), content: 'x'.repeat(8 * 1024 * 1024) }], anchor: async () => row(0, 'user') });
    await expect(api.page('s')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(base.list).toHaveBeenCalledTimes(1);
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
    if (large) {
      let before: string | undefined;
      if (newerTail) {
        const page = await api.page('s', undefined, lazy);
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ type: 'messages', messages: [source.at(-1)] });
        expect(page.hasMore).toBe(true);
        before = page.nextCursor!;
      }
      await expect(api.page('s', before, lazy)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      return;
    }
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await api.page('s', before, lazy);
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
    expect(seen.sort()).toEqual([...source, ...live].map((message) => message.id).sort());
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
    expect(outline).toHaveBeenCalledTimes(4);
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

describe('forward persisted history', () => {
  const question = (n: number) => ({ ...row(n, 'user'), content: 'question' });
  const answer = (n: number) => ({ ...row(n, 'assistant'), content: 'answer', agentMeta: { turnCompleted: true } });
  const ids = (items: HistoryViewItem<HistoryMessageSource>[]) => historyViewLeaves(items)
    .flatMap((item) => item.type === 'messages' ? item.messages.map(({ id }) => id) : []);
  const turns = (offset: number, count: number) => Array.from({ length: count }, (_, index) =>
    [question(offset + index * 2), answer(offset + index * 2 + 1)]).flat();

  it('opens the first and middle turns with their complete answers and pages by persisted row ID', async () => {
    const work = { ...row(1), content: 'thinking' };
    const source = [question(0), work, answer(2), ...turns(3, 60)].map((message) => ({ ...message, createdAt: work.createdAt }));
    const { api } = reader(source);
    const first = await api.pageAfter('s', { anchorId: '0', inclusive: true });
    expect(first).toMatchObject({ hasMoreOlder: false, hasMoreNewer: true, prevCursor: null, reachedStoredEnd: false });
    expect(first.items.slice(0, 3)).toMatchObject([
      { type: 'messages', messages: [{ id: '0' }] },
      { type: 'work', summary: { firstMessageId: '1', lastMessageId: '1' } },
      { type: 'messages', messages: [{ id: '2' }] },
    ]);
    const middle = await api.pageAfter('s', { anchorId: '31', inclusive: true });
    expect(middle).toMatchObject({ hasMoreOlder: true, hasMoreNewer: true, prevCursor: '31', nextNewerCursor: '50' });
    expect(ids(middle.items)).toEqual(source.slice(31, 51).map(({ id }) => id));
    const following = await api.pageAfter('s', { anchorId: middle.nextNewerCursor });
    expect(ids(following.items)).toEqual(source.slice(51, 71).map(({ id }) => id));
  });

  it.each(['assistant', 'ask_user', 'system'])('aligns a %s anchor back to a clean user and retains its target', async (role) => {
    const source = [question(0), { ...question(1), agentMeta: { delivery: 'steer' } },
      { ...row(2, 'system'), content: 'checkpoint' }, { ...row(3, role), content: 'target' }, answer(4), ...turns(5, 15)];
    const { list } = reader(source);
    const api = createHistoryViewReader({ list, running: () => false,
      anchor: async (_sid, id) => source.find((message) => message.id === id)!,
      anchorByClientId: async (_sid, clientId) => source.find((message) => message.clientId === clientId)!,
    });
    const page = await api.pageAfter('s', { anchorId: 'c3', anchorKind: 'clientId', inclusive: true });
    expect(ids(page.items)[0]).toBe('0');
    expect(ids(page.items)).toContain('3');
    expect(page.hasMoreOlder).toBe(false);
    expect(page.hasMoreNewer).toBe(true);
  });

  it('carries a pending tool and nested subagent across read batches and system boundaries', async () => {
    const tool = { ...row(1, 'tool_use'), toolUseId: 'agent', content: { toolName: 'Agent', toolUseId: 'agent' } };
    const child = { ...row(2, 'tool_use'), toolUseId: 'nested', agentMeta: { parentUuid: 'agent' },
      content: { toolName: 'Agent', toolUseId: 'nested' } };
    const notices = Array.from({ length: 102 }, (_, index) => ({ ...row(index + 3, 'system'), content: 'checkpoint' }));
    const source = [question(0), tool, child, ...notices, { ...row(105), agentMeta: { parentUuid: 'nested' } },
      { ...row(106, 'tool_result'), toolUseId: 'nested', agentMeta: { parentUuid: 'agent' } },
      { ...row(107, 'tool_result'), toolUseId: 'agent' }, answer(108), ...turns(109, 12)];
    const { api, list } = reader(source);
    const page = await api.pageAfter('s', { anchorId: '0', inclusive: true, lazyDetails: true });
    expect(list.mock.calls.map(([, opts]) => opts.after ?? opts.before)).toEqual(['0', '0', '100']);
    expect(page.nextNewerCursor).toBe('108');
    expect(ids(page.items)).toContain('108');
    expect(page.items.length).toBeGreaterThan(20);
  });

  it('pages after a completed turn whose parallel tool results are stored under only the primary ID', async () => {
    const source = [question(0),
      { ...row(1, 'tool_use'), toolUseId: 'read-1', content: { toolName: 'Read' } },
      { ...row(2, 'tool_use'), toolUseId: 'read-2', content: { toolName: 'Read' } },
      { ...row(3, 'tool_result'), toolUseId: 'read-1', content: 'two files read' },
      { ...answer(4), content: 'a'.repeat(530_000) }, question(5),
      { ...answer(6), content: 'b'.repeat(550_000) }, question(7),
      { ...answer(8), content: 'c'.repeat(550_000) }];
    const { list } = reader(source);
    const api = createHistoryViewReader({ list, outline: list,
      hydrate: async (_sid, ids) => source.filter((message) => ids.includes(message.id)),
      anchor: async (_sid, id) => source[Number(id)], running: () => false });
    const first = await api.pageAfter('s', { anchorId: '0', inclusive: true, lazyDetails: true });
    expect(first).toMatchObject({ hasMoreNewer: true, nextNewerCursor: '4', reachedStoredEnd: false });
    expect(ids(first.items).at(-1)).toBe('4');
    const next = await api.pageAfter('s', { anchorId: first.nextNewerCursor, lazyDetails: true });
    expect(ids(next.items)).toEqual(['5', '6']);
    expect(next.nextNewerCursor).toBe('6');
    const last = await api.pageAfter('s', { anchorId: next.nextNewerCursor, lazyDetails: true });
    expect(ids(last.items)).toEqual(['7', '8']);
    expect(last.reachedStoredEnd).toBe(true);
  });

  it.each(['content', 'metadata'])('closes all explicitly grouped tool IDs from the result %s', async (field) => {
    const grouped = { toolUseIds: ['agent-1', 'agent-2'] };
    const source = [question(0),
      { ...row(1, 'tool_use'), toolUseId: 'agent-1', content: { toolName: 'Agent' } },
      { ...row(2, 'tool_use'), toolUseId: 'agent-2', content: { toolName: 'Agent' } },
      { ...row(3, 'tool_result'), toolUseId: 'agent-1', content: field === 'content' ? grouped : 'done',
        agentMeta: field === 'metadata' ? grouped : null },
      ...turns(4, 30)];
    const { api } = reader(source);
    const page = await api.pageAfter('s', { anchorId: '0', inclusive: true });
    expect(page.hasMoreNewer).toBe(true);
    const next = await api.pageAfter('s', { anchorId: page.nextNewerCursor });
    expect(ids(next.items)[0]).toBe(String(Number(page.nextNewerCursor) + 1));
  });

  it('advances through raw rows hidden inside a folded range and ignores live rows', async () => {
    const source = [...turns(0, 9), question(18),
      { ...row(19, 'tool_use'), toolUseId: 'agent', content: { toolName: 'Agent', toolUseId: 'agent' } },
      { ...row(20), agentMeta: { parentUuid: 'agent' } },
      { ...row(21, 'tool_result'), toolUseId: 'agent', agentMeta: { parentUuid: 'agent' } },
      ...turns(22, 10)];
    const { list } = reader(source);
    const live = vi.fn(() => [{ ...answer(100), id: 'history-live:latest' }]);
    const validate = vi.fn();
    const api = createHistoryViewReader({ list, live, validate,
      running: () => true, anchor: async (_sid, id) => source.find((message) => message.id === id)! });
    const page = await api.pageAfter('s', { anchorId: '0', inclusive: true, lazyDetails: true });
    expect(page.nextNewerCursor).toBe('21');
    expect(ids(page.items)).not.toContain('21');
    expect(validate).toHaveBeenCalledExactlyOnceWith('s', ['0', '21'], true);
    expect((await api.pageAfter('s', { anchorId: '21' })).items[0]).toMatchObject({ messages: [{ id: '22' }] });
    await expect(api.pageAfter('s', { anchorId: 'history-live:latest' })).rejects.toThrow('[NOT_FOUND]');
    expect(live).not.toHaveBeenCalled();
  });

  it('uses a closed sub-boundary when hydrating an oversized turn and refuses to trim away its inclusive target', async () => {
    const source = [question(0), { ...row(1, 'system'), content: 'checkpoint' }, answer(2), ...turns(3, 12)];
    const { list } = reader(source);
    const api = createHistoryViewReader({ list, outline: list, running: () => false,
      anchor: async (_sid, id) => source.find((message) => message.id === id)!,
      hydrate: async (_sid, ids) => source.filter((message) => ids.includes(message.id))
        .map((message) => message.id === '2' ? { ...message, content: '大'.repeat(360_000) } : message),
    });
    const page = await api.pageAfter('s', { anchorId: '0', inclusive: true, lazyDetails: true });
    expect(ids(page.items)).toEqual(['0', '1']);
    expect(page.nextNewerCursor).toBe('1');
    expect(page.reachedStoredEnd).toBe(false);
    await expect(api.pageAfter('s', { anchorId: '2', inclusive: true, lazyDetails: true })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
  });

  it('rejects non-monotonic reads and does not publish a page after its stored range changes', async () => {
    const source = turns(0, 5);
    const { list } = reader(source);
    const validate = vi.fn().mockRejectedValue(new Error('[NOT_FOUND] History range changed'));
    const api = createHistoryViewReader({ list, validate, running: () => false,
      anchor: async (_sid, id) => source.find((message) => message.id === id)! });
    list.mockResolvedValueOnce([source[1], source[2]]);
    await expect(api.pageAfter('s', { anchorId: '0' })).rejects.toThrow('[INTERNAL]');
    expect(validate).not.toHaveBeenCalled();
    await expect(api.pageAfter('s', { anchorId: '0', inclusive: true })).rejects.toThrow('[NOT_FOUND]');
    expect(validate).toHaveBeenCalledExactlyOnceWith('s', ['0', '9'], true);
  });
});

it('projects the latest outline after hitting the scan cap without a complete turn boundary', async () => {
  const first = { ...row(0, 'user'), content: 'question' };
  const system = Array.from({ length: 12_001 }, (_, index) => ({ ...row(index + 1, 'system'), content: 'checkpoint' }));
  const source = [first, ...system];
  const { list } = reader(source);
  const api = createHistoryViewReader({
    list, outline: list, running: () => false,
    anchor: async (_sid, id) => source.find((message) => message.id === id)!,
    hydrate: async (_sid, ids) => {
      const selected = new Set(ids);
      return source.filter((message) => selected.has(message.id));
    },
  });
  const page = await api.pageAfter('s', { anchorId: first.id, inclusive: true, lazyDetails: true });
  expect(page.items[0]).toMatchObject({ messages: [{ id: first.id }] });
  expect(page.items.length).toBeGreaterThan(20);
  expect(page.nextNewerCursor).not.toBeNull();
  expect(page.reachedStoredEnd).toBe(false);
});

it('rejects a scan-capped window when no boundary can close a pending tool', async () => {
  const source = [
    { ...row(0, 'user'), content: 'question' },
    { ...row(1, 'tool_use'), toolUseId: 'pending', content: { toolName: 'Bash', toolUseId: 'pending' } },
    ...Array.from({ length: MAX_HISTORY_SCAN_ROWS }, (_, index) => ({ ...row(index + 2, 'system'), content: 'checkpoint' })),
  ];
  const { api } = reader(source);
  await expect(api.pageAfter('s', { anchorId: '1', inclusive: true })).rejects.toThrow('[UNSUPPORTED_CAPABILITY]');
});

it('returns an empty page only at stored end when an inclusive anchor is hidden', async () => {
  const hidden = { ...row(0, 'assistant'), historyViewHidden: true };
  const { api } = reader([hidden]);
  expect(await api.pageAfter('s', { anchorId: hidden.id, inclusive: true })).toEqual({
    version: 1, items: [], hasMoreOlder: false, prevCursor: null,
    hasMoreNewer: false, nextNewerCursor: null, reachedStoredEnd: true,
  });
});

it('scans the second outline batch before paging past a user after an unsettled tool call', async () => {
  const source: HistoryMessageSource[] = Array.from({ length: 1030 }, (_, n) => ({ ...row(n, n <= 18 || n === 20 || n > 1003 ? 'user' : 'thinking'), content: 'turn' }));
  source[19] = { ...row(19, 'tool_use'), toolUseId: 'agent', content: { toolName: 'Agent', toolUseId: 'agent' } };
  source[21] = { ...row(21, 'assistant'), agentMeta: { turnCompleted: true }, content: 'top-level answer while the agent is active' };
  source[1001] = { ...row(1001), agentMeta: { parentUuid: 'agent' }, content: 'child reply' };
  source[1002] = { ...row(1002, 'tool_result'), toolUseId: 'agent', content: 'done' };
  source[1003] = { ...row(1003, 'assistant'), agentMeta: { turnCompleted: true }, content: 'answer' };
  const { list } = reader(source);
  const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => {
    const selected = new Set(ids);
    return source.filter((entry) => selected.has(entry.id));
  }, anchor: async (_sid, id) => source[Number(id)], running: () => false });
  const page = await api.pageAfter('s', { anchorId: '0', inclusive: true, lazyDetails: true });
  expect(list.mock.calls.map(([, opts]) => opts.after ?? opts.before)).toEqual(['0', '0', '1000']);
  expect(page.nextNewerCursor).toBe('1003');
  expect(page.items.at(-1)).toMatchObject({ messages: [{ id: '1003' }] });
});

it('does not advertise older history when the first user sits exactly a full batch before the target', async () => {
  const source = [row(0, 'user'), ...Array.from({ length: 99 }, (_, i) => row(i + 1)), row(100, 'assistant')];
  const { list, api } = reader(source);
  const page = await api.pageAfter('s', { anchorId: '100', inclusive: true });
  expect(page.hasMoreOlder).toBe(false);
  expect(page.prevCursor).toBeNull();
  expect(list.mock.calls.map(([, opts]) => [opts.before, opts.after, opts.limit])).toEqual([
    ['100', undefined, 100], ['0', undefined, 1], [undefined, '100', 100],
  ]);
});
