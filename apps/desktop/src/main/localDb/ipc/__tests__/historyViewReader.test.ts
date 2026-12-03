import { describe, expect, it, vi } from 'vitest';
import { throwIpcError } from '../../../utils/ipcValidate';
import { createHistoryViewReader } from '../historyViewReader';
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
  // Unit: page sealing used two full anchor reads although the production
  // reader already supports bounded ID validation. Reject invalidated history
  // through that same validator, without loading endpoint bodies again.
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

  // Unit performance regression: concurrent closed-history pages duplicated DB
  // scans/projection. Existing pagination tests never overlapped requests.
  // Two identical in-flight reads must share work, and the settled page stays
  // cached until a DB write bumps the revision (task switch P1-2).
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
    // Settled page: a repeat read hits the cache and replays the shape.
    const replayedShape = vi.fn();
    await api.page('s', undefined, true, { onShape: replayedShape });
    expect(list).toHaveBeenCalledTimes(1);
    expect(replayedShape).toHaveBeenCalledWith(firstShape.mock.calls[0][0]);
    // A DB write bumps the revision: the page rereads.
    revision = 'owner-a:2';
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2);
    // A device-link caller reads with different import side effects: never joined.
    const local = api.page('s', undefined, true);
    scope = 'device-link';
    await Promise.all([local, api.page('s', undefined, true)]);
    expect(list).toHaveBeenCalledTimes(3);
  });
  // Unit: the existing TTL test only reread an expired key. Idle archived pages
  // kept their bodies until that reread or LRU eviction. Exercise the production
  // reader's expiry lifecycle without DB polling; GC reachability is checked in
  // a separate resource probe, not through a test-only cache export.
  it('expires idle pages on one unref timer without refreshing or extending cache hits', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const source = [row(0, 'user'), row(1, 'assistant')];
      const base = reader(source);
      const api = createHistoryViewReader({ list: base.list, outline: base.list,
        hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
        revision: async () => 'owner:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
      const first = await api.page('s', undefined, true);
      expect(vi.getTimerCount()).toBe(1);
      expect(timers.mock.results.at(-1)!.value.hasRef()).toBe(false);
      vi.advanceTimersByTime(29_999);
      expect(await api.page('s', undefined, true)).toBe(first);
      expect(base.list).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(base.list).toHaveBeenCalledTimes(1); // cleanup does not read
      expect(await api.page('s', undefined, true)).not.toBe(first);
      expect(base.list).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(30_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  });
  it('expires superseded revisions independently of LRU hits and wall-clock changes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const source = [row(0, 'user'), row(1, 'assistant')];
      const base = reader(source);
      let revision = 'owner:1';
      const api = createHistoryViewReader({ list: base.list, outline: base.list,
        hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
        revision: async () => revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false });
      await api.page('s', undefined, true);
      vi.advanceTimersByTime(10_000);
      revision = 'owner:2';
      const second = await api.page('s', undefined, true);
      vi.setSystemTime(Date.now() - 86_400_000);
      vi.advanceTimersByTime(20_000);
      expect(base.list).toHaveBeenCalledTimes(2);
      expect(await api.page('s', undefined, true)).toBe(second);
      expect(vi.getTimerCount()).toBe(1); // revision 1 expired; revision 2 still valid
      vi.setSystemTime(Date.now() + 172_800_000);
      expect(await api.page('s', undefined, true)).toBe(second);
      vi.advanceTimersByTime(10_000);
      expect(vi.getTimerCount()).toBe(0); // old keys cannot leave a timer behind
      expect(base.list).toHaveBeenCalledTimes(2);
      expect(await api.page('s', undefined, true)).not.toBe(second);
      expect(base.list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps LRU capacity and cancels only the reader whose live invalidation empties its cache', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const source = [row(0, 'user'), row(1, 'assistant')];
      const base = reader(source);
      let live: HistoryMessageSource[] = [];
      const makeReader = () => createHistoryViewReader({ list: base.list, outline: base.list,
        hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
        revision: async () => 'owner:1', anchor: async (_sid, id) => source.find(r => r.id === id)!,
        running: () => false, live: () => live });
      const a = makeReader(), b = makeReader();
      for (let i = 0; i < 9; i++) await a.page(`s${i}`, undefined, true);
      expect(vi.getTimerCount()).toBe(1);
      await a.page('s8', undefined, true);
      expect(base.list).toHaveBeenCalledTimes(9);
      await a.page('s0', undefined, true); // oldest of nine was evicted
      expect(base.list).toHaveBeenCalledTimes(10);
      await b.page('s0', undefined, true);
      expect(vi.getTimerCount()).toBe(2);
      live = [{ ...row(2, 'assistant'), id: 'history-live:a' }];
      await b.page('s0', undefined, true);
      expect(base.list).toHaveBeenCalledTimes(12);
      expect(vi.getTimerCount()).toBe(1); // b no longer has a settled page
      vi.advanceTimersByTime(30_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(base.list).toHaveBeenCalledTimes(12);
      live = [];
      await a.page('s8', undefined, true);
      expect(base.list).toHaveBeenCalledTimes(13);
      expect(vi.getTimerCount()).toBe(1); // expiry permits a new bounded cache
    } finally {
      vi.useRealTimers();
    }
  });
  // A folded live row hides its id inside the work summary, not in `messages`.
  // Such a page must not be cached either: the run can be cancelled and the
  // projected row lost without any DB write to invalidate the key.
  // Unit: a run that starts during the read projects the page in streaming mode
  // and may carry live rows. Neither may be cached: the run can end without a DB
  // write, so the revision stays put while the page stops being true.
  it('never caches a page projected while the session was running', async () => {
    const source = [row(0, 'user'), row(1), { ...row(2, 'tool_result'), toolUseId: 't9', content: 'ok' }];
    const base = reader(source);
    const list = vi.fn(base.list);
    let runningCalls = 0;
    // The wrapper checks `running` twice before the read; the projection asks
    // again, so the third call is the one that turns the page into a live view.
    const running = vi.fn(() => ++runningCalls === 3);
    const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
      revision: async () => 'owner-a:1', anchor: async (_sid, id) => source.find(r => r.id === id)!, running });
    const first = await api.page('s', undefined, true);
    expect(first.items.some((item) => item.type === 'work' && item.summary.isStreaming)).toBe(true);
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2); // streaming page not cached
  });
  // Unit: live rows come from the run in memory, not the DB. A cancelled run
  // releases them without a write, so a page holding one must not be cached.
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
    expect(list).toHaveBeenCalledTimes(2); // live row not cached
  });
  // Unit: a settled page is only valid while the session stays idle with an
  // empty live source. A run that ends leaves its final row in the live source
  // until the write lands, and the revision only moves once the write succeeds,
  // so a hit taken then would hide the newest message until the TTL expires.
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
    expect(list).toHaveBeenCalledTimes(1); // settled page served
    live = [{ ...row(2, 'assistant'), id: 'live-1' }];
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(2); // live row pending: re-read instead of serving the settled page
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
    expect(list).toHaveBeenCalledTimes(2); // folded live row: never cached
  });
  // Settling guards (review round 1): a page is only kept when it is still a
  // settled read — live-projected rows must not come back after their run was
  // cancelled, a mid-read DB write invalidates the key anyway, and a page older
  // than the TTL rereads so transient degradation (e.g. image restore failures)
  // self-heals instead of being pinned forever.
  it('never caches pages with live-projected rows or a moved revision, and expires settled pages by TTL', async () => {
    // Install the elapsed clock before insertion so all deadlines share it.
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const source = [row(0, 'user'), row(1, 'assistant')];
      const base = reader(source);
      const list = vi.fn(base.list);
      let revision = 'owner-a:1';
      const api = createHistoryViewReader({ list, outline: list, hydrate: async (_sid, ids) => source.filter(r => ids.includes(r.id)),
        revision: async () => revision, anchor: async (_sid, id) => source.find(r => r.id === id)!, running: () => false,
        isVolatileItemId: id => id.startsWith('history-live:') });
      // Live row projected into the page: settle it, then reread — never cached.
      const liveBase = reader([...source, { ...row(2, 'user'), id: 'history-live:x' }]);
      list.mockImplementationOnce((...args: Parameters<typeof base.list>) => liveBase.list(...args)).mockImplementationOnce(base.list);
      await api.page('s', undefined, true);
      await api.page('s', undefined, true);
      expect(list).toHaveBeenCalledTimes(2); // volatile page not cached
      // Revision moves while the read is in flight: the settled key is dead on arrival.
      revision = 'owner-a:3';
      list.mockImplementationOnce(async (...args: Parameters<typeof base.list>) => {
        const result = await base.list(...args);
        revision = 'owner-a:4';
        return result;
      });
      await api.page('s', undefined, true);
      await api.page('s', undefined, true);
      expect(list).toHaveBeenCalledTimes(4); // stale key not cached
      // A clean page caches, but only for the TTL window.
      await api.page('s', undefined, true);
      expect(list).toHaveBeenCalledTimes(4); // clean page from the segment above still cached
      vi.advanceTimersByTime(31_000);
      await api.page('s', undefined, true);
      expect(list).toHaveBeenCalledTimes(5); // TTL expiry rereads
    } finally {
      vi.useRealTimers();
    }
  });
  // Unit: the cache must not serve a running task (live rows change without
  // writes) and must not pin a failed read.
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
    expect(list).toHaveBeenCalledTimes(2); // running bypasses the settled cache
    running = false;
    revision = 'rev-2';
    list.mockRejectedValueOnce(new Error('read failed'));
    await expect(api.page('s', undefined, true)).rejects.toThrow('read failed');
    await api.page('s', undefined, true);
    expect(list).toHaveBeenCalledTimes(4); // the failed read was not cached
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
  // 2026-10-25: ordinary simulator plugin calls cost one page item each although
  // Mobile folds them. Exercise real paging and details, not just the classifier.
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
    // One fold for the whole run before the steer, instead of a page of progress lines.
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
    // Only the right-hand context disappears; both scanned endpoints survive.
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
    // An odd number of visible items makes a page start on the sealed answer,
    // rather than always on its preceding group. The older page needs its seal.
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
  // Unit regression: the outlined page used to scan up to a hundred read
  // batches, so opening a tool-heavy session blocked on a multi-second scan.
  // A page must stop at the row budget and continue from its cursor.
  it('cuts an outlined page at the row budget and continues from its cursor', async () => {
    let n = 0;
    const source = [row(n++, 'user')];
    // Subagent rows hide behind one card, so a page must read thousands of rows
    // before twenty visible items exist.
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
  // Tier: behavior. Greptile #11190: an empty read is the only signal that the
  // window starts at history, which moves project()'s cut to row 0. Without a
  // rebuild the withheld oldest work group never becomes reachable again.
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

  // Phone regression (2026-10-22): the 20-item cut separated an Agent header from
  // its children and disabled folded history. Unit coverage now requires paging
  // every source row exactly once, including deferred results and live children.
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
    // readMessagesList clamps raw reads to 100 even when more rows are requested.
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
          // The extra header outside the usual 20 items must also be hydrated.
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
    // Payload pages reuse one three-batch scope scan, not a scan per page.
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
