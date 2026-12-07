import { describe, expect, it, vi } from 'vitest';
import { createChatHistory, type ChatHistoryBatch, type ChatHistoryState, type ChatHistoryStore } from '../chatHistory.js';

// Unit tier: UI history previously refetched pages and lost edits outside the latest page.
// Exercise the actual cache entry points with restart, durable failure and ordered wire events.
function fixture() {
  const disk = new Map<string, ChatHistoryState>();
  const store: ChatHistoryStore = {
    read: async room => structuredClone(disk.get(room)),
    write: vi.fn(async (room, state) => { if (state) disk.set(room, structuredClone(state)); else disk.delete(room); }),
  };
  const message = (id: string, revision = 1, deleted = false) => ({ id, seq: id, revision, deleted, text: deleted ? '' : `v${revision}`, threadRootId: null });
  let batch: ChatHistoryBatch = { cursor: '10', changes: [] };
  let live = true;
  let generation = 0;
  const api = vi.fn(async (route: string): Promise<unknown> => {
    if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [message('9')], cursor: '10' };
    if (route.startsWith('/changes?')) return batch;
    return [message('2'), message('1')];
  });
  const open = (readerId?: string) => createChatHistory({ api: api as <T>(route: string) => Promise<T>, store, current: () => live, newGeneration: () => String(++generation), readerId });
  const page = new URLSearchParams('limit=100&before=5');
  return { disk, store, api, open, message, page, setBatch: (value: ChatHistoryBatch) => { batch = value; }, leave: () => { live = false; } };
}

// Unit: an unrelated join used to discard the opened topic and its older pages.
it('retains an open topic across a verified peer join and drops it on a reader membership change', async () => {
  const f = fixture();
  const cache = f.open('self');
  const reader = { id: 'self', state: 'joined', accessRevision: 1 };
  const snapshot = { room: { id: 'room' }, messages: [], members: [reader], cursor: '10' };
  f.api.mockResolvedValueOnce(snapshot);
  const initial = await cache.snapshot('room');
  const page = new URLSearchParams('threadRootId=root&before=5');
  const replies = await cache.page('room', page);
  const members = [reader, { id: 'peer', state: 'joined' }];
  f.api.mockResolvedValueOnce({ ...snapshot, members, cursor: '11' });
  await cache.receive('room', { cursor: '11', changes: [{ type: 'membership.changed', entityId: 'peer' }] }, '10');
  expect(cache.committedSnapshot('room')).toMatchObject({ members, cacheGeneration: initial.cacheGeneration });
  f.api.mockClear();
  expect(await cache.page('room', page)).toEqual(replies);
  expect(f.api).not.toHaveBeenCalled();
  await cache.receive('room', { cursor: '12', changes: [{ type: 'membership.changed', entityId: 'self' }] }, '11');
  expect(cache.committedSnapshot('room')).toBeUndefined();
});

// Unit: rejecting receive() interrupts the shared push connection on a single room's HTTP failure.
it('invalidates only the unverified room when its join snapshot is throttled', async () => {
  const f = fixture();
  const cache = f.open('self');
  for (const id of ['room', 'other']) {
    f.api.mockResolvedValueOnce({ room: { id }, cursor: '10', messages: [], members: [{ id: 'self', state: 'joined' }] });
    await cache.snapshot(id);
  }
  f.api.mockRejectedValueOnce(new Error('RATE_LIMITED'));
  await expect(cache.receive('room', { cursor: '11', changes: [{ type: 'membership.changed', entityId: 'peer' }] }, '10'))
    .resolves.toBeUndefined();
  expect(f.disk.has('room')).toBe(false);
  expect(await cache.receive('other', { cursor: '11', changes: [] }, '10')).toBe('11');
});

// Unit tier, phone group-open latency: a store that rewrites the whole room per commit was
// asked to commit after every step of one read (delta, metadata, page, each root lookup).
describe('one commit per room operation (coalesceWrites)', () => {
  const coalesced = (f: ReturnType<typeof fixture>) => createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store,
    current: () => true, newGeneration: () => 'generation', coalesceWrites: true });
  it('commits a delta and its metadata refresh together, and nothing for an unchanged room', async () => {
    const f = fixture(); const cache = coalesced(f);
    await cache.snapshot('room');
    expect(f.store.write).toHaveBeenCalledTimes(1);
    // The same cursor comes back: there is nothing to make durable.
    cache.invalidate('room'); await cache.snapshot('room');
    expect(f.store.write).toHaveBeenCalledTimes(1);
    f.setBatch({ cursor: '11', changes: [{ type: 'message.updated', data: { message: f.message('9', 2) } }, { type: 'conversation.updated' }] });
    cache.invalidate('room'); await cache.snapshot('room');
    expect(f.api.mock.calls.filter(([route]) => route.endsWith('/snapshot'))).toHaveLength(2);
    expect(f.store.write).toHaveBeenCalledTimes(2);
    expect(f.disk.get('room')).toMatchObject({ cursor: '11', metadataDirty: false, messages: { 9: { revision: 2 } } });
  });
  it('keeps a metadata invalidation until the refresh that answers it is durable', async () => {
    const f = fixture(); const cache = coalesced(f);
    await cache.snapshot('room');
    const write = f.store.write as ReturnType<typeof vi.fn>;
    write.mockRejectedValueOnce(new Error('disk full'));
    cache.invalidate('room', true);
    await expect(cache.snapshot('room')).rejects.toThrow('disk full');
    const before = f.api.mock.calls.filter(([route]) => route.endsWith('/snapshot')).length;
    // The failed commit consumed nothing: the next read refreshes the metadata again.
    await cache.snapshot('room');
    expect(f.api.mock.calls.filter(([route]) => route.endsWith('/snapshot')).length).toBe(before + 1);
    await cache.snapshot('room');
    expect(f.api.mock.calls.filter(([route]) => route.endsWith('/snapshot')).length).toBe(before + 1);
  });
  it('reads several roots in one operation, keeps a missing one to itself and still rejects a lost room', async () => {
    const f = fixture(); const cache = coalesced(f);
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [f.message('9')], cursor: '10' };
      if (route.startsWith('/changes?')) return { cursor: '10', changes: [] };
      const id = route.split('/').at(-1)!;
      if (id === 'gone') throw Object.assign(new Error('gone'), { status: 404, code: 'MESSAGE_NOT_FOUND' });
      if (id === 'denied') throw Object.assign(new Error('left'), { status: 403, code: 'NOT_MEMBER' });
      return f.message(id);
    });
    await cache.snapshot('room');
    const found = await cache.lookup('room', ['3', '4', 'gone', '3']);
    expect([...found.keys()]).toEqual(['3', '4', 'gone']);
    expect(found.get('3')).toMatchObject({ message: { id: '3' } });
    expect(found.get('gone')).toMatchObject({ error: { code: 'MESSAGE_NOT_FOUND' } });
    // Bootstrap, then the whole batch: two commits, and the room's verified state survives the miss.
    expect(f.store.write).toHaveBeenCalledTimes(2);
    expect(cache.hasFreshMessages('room')).toBe(true);
    const calls = f.api.mock.calls.length;
    expect((await cache.lookup('room', ['3', '4'])).get('4')).toMatchObject({ message: { id: '4' } });
    expect(f.api.mock.calls.length).toBe(calls);
    await expect(cache.lookup('room', ['5', 'denied'])).rejects.toMatchObject({ code: 'NOT_MEMBER' });
    expect(f.disk.has('room')).toBe(false);
  });
  // Review finding: one history per account kept every room it had ever read in memory.
  it('lets go of idle rooms over the memory budget and restores them from the store unchanged', async () => {
    const f = fixture();
    const read = vi.spyOn(f.store, 'read');
    f.api.mockImplementation(async route => {
      const room = /conversations\/([^/]+)/.exec(route)?.[1] ?? '';
      if (route.endsWith('/snapshot')) return { room: { id: room, kind: 'group' }, messages: [f.message('9')], cursor: '10' };
      if (route.startsWith('/changes?')) return { cursor: '10', changes: [] };
      return [f.message('2'), f.message('1')];
    });
    const cache = createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store, current: () => true,
      newGeneration: () => 'generation', coalesceWrites: true, maxIdleMessages: 4 });
    const page = new URLSearchParams('limit=100');
    for (const room of ['a', 'b']) { await cache.snapshot(room); await cache.page(room, page); }
    // Three messages each: the room used last stays, the older one is only on disk now.
    expect(cache.cursor('a')).toBeUndefined();
    expect(cache.cursor('b')).toBe('10');
    const requests = f.api.mock.calls.length, restores = read.mock.calls.length;
    expect((await cache.page('a', page)).map(message => message.id)).toEqual(['2', '1']);
    expect(read.mock.calls.length).toBe(restores + 1);
    // Still within its verified window: restoring it asks the server nothing.
    expect(f.api.mock.calls.length).toBe(requests);
    expect(cache.cursor('b')).toBeUndefined();
  });
});

describe('durable chat history', () => {
  // Unit, topic latency reproduction: each new head kept an overlapping page;
  // one reply then re-downloaded every copy of the root before either UI could refresh.
  // Exercise receive/page/projection with two windows and one changed reply count.
  it('refreshes a changed root once across overlapping head windows', async () => {
    const f = fixture(); const cache = f.open(); let head = 4, replies = 0;
    const root = () => ({ ...f.message('1'), replyCount: replies });
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room' }, messages: [], cursor: '10' };
      const q = new URL(`https://fixture${route}`).searchParams;
      if (q.get('limit') === '1') return [root()];
      const before = Number(q.get('before') ?? head + 1);
      return Array.from({ length: before - 1 }, (_, n) => before - 1 - n).map(n => n === 1 ? root() : f.message(String(n)));
    });
    const main = new URLSearchParams('limit=100');
    await cache.page('room', main);
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('5') } }] }, '10');
    head = 5; await cache.page('room', main);
    replies = 1;
    await cache.receive('room', { cursor: '12', changes: [{ type: 'message.created', data: { message: { ...f.message('6'), threadRootId: '1' } } }] }, '10');
    f.api.mockClear();
    const shown = await cache.projection('room', ['1', '2', '3', '4', '5']);
    expect(shown.messages.find(m => m.id === '1')).toMatchObject({ replyCount: 1 });
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/conversations/room/messages?limit=1&before=2']);
    f.api.mockClear();
    expect((await cache.page('room', main)).map(m => m.id)).toEqual(['5', '4', '3', '2', '1']);
    expect(f.api).not.toHaveBeenCalled();
    await cache.receive('room', { cursor: '13', changes: ['1', '2'].map(id => ({ type: 'reaction.changed', data: { message: f.message(id) } })) }, '12');
    f.api.mockClear();
    expect((await cache.projection('room', ['1', '2'])).messages).toHaveLength(2);
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/conversations/room/messages?limit=100']);
    const legacy = f.disk.get('room')!;
    // A rolled-back old writer preserves the unknown empty target list while setting stale pages.
    legacy.staleAggregates = []; legacy.stalePages = Object.keys(legacy.pages); replies = 2;
    const reopened = f.open(); f.setBatch({ cursor: '13', changes: [] });
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.startsWith('/changes?') ? { cursor: '13', changes: [] } : original(route));
    expect((await reopened.projection('room', ['1'])).messages[0]).toMatchObject({ replyCount: 2 });
    expect(f.api.mock.calls.some(([route]) => route.includes('limit=100'))).toBe(true);
    await reopened.receive('room', { cursor: '14', changes: [{ type: 'reaction.changed', data: { message: root() } }] }, '13');
    // The exact row disappearing is a visibility boundary, never permission to keep stale content.
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '14', messages: [] } : []);
    expect((await reopened.projection('room', ['1'])).messages).toEqual([]);
  });

  // Unit: unrelated room activity must not evict another topic's downloaded head page.
  it('updates only the latest pages whose filter includes a new message', async () => {
    const f = fixture(); const cache = f.open();
    const topic = new URLSearchParams('threadRootId=root&limit=50');
    const main = new URLSearchParams('limit=100');
    await cache.page('room', topic); await cache.page('room', main);
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('11') } }] }, '10');
    f.api.mockClear();
    await cache.page('room', topic);
    expect(f.api).not.toHaveBeenCalled();
    expect((await cache.page('room', main)).map(m => m.id)).toEqual(['11', '2', '1']);
    expect(f.api).not.toHaveBeenCalled();
  });

  // Unit: old topic roots need durable single-message coverage and aggregate refreshes,
  // while edits/tombstones must share the room cursor and survive a process restart.
  it('retains topic roots across restarts and repairs them from the room change stream', async () => {
    const f = fixture(); let replies = 0;
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.endsWith('/messages/1')
      ? f.message('1') : route.includes('/messages?limit=1&before=2')
        ? [{ ...f.message('1'), replyCount: replies }] : original(route));
    const cache = f.open();
    await cache.message('room', '1');
    const restarted = f.open(); f.api.mockClear();
    expect(await restarted.message('room', '1')).toMatchObject({ id: '1' });
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/changes?scope=conversation:room&after=10&limit=100']);
    replies = 1;
    await restarted.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: { ...f.message('11'), threadRootId: '1' } } }] }, '10');
    expect(await restarted.message('room', '1')).toMatchObject({ replyCount: 1 });
    await restarted.receive('room', { cursor: '12', changes: [{ type: 'message.deleted', data: { message: f.message('1', 2, true) } }] }, '10');
    f.setBatch({ cursor: '12', changes: [] });
    expect(await f.open().message('room', '1')).toMatchObject({ deleted: true, revision: 2 });
    restarted.invalidate('room');
    f.api.mockImplementationOnce(async () => { throw new Error('NOT_MEMBER'); });
    await expect(restarted.message('room', '1')).rejects.toThrow('NOT_MEMBER');
    expect(f.disk.has('room')).toBe(false);
  });

  it('retries a concurrent writer conflict without overwriting its newer historical edit', async () => {
    const f = fixture(); const cache = f.open(); await cache.page('room', f.page);
    vi.mocked(f.store.write).mockImplementationOnce(async () => {
      const newer = f.disk.get('room')!;
      newer.cursor = '11'; newer.messages['1'] = f.message('1', 2);
      throw new Error('CHAT_CACHE_CONFLICT');
    });
    await cache.receive('room', { cursor: '12', changes: [{ type: 'message.deleted', data: { message: f.message('2', 2, true) } }] }, '10');
    expect(f.disk.get('room')?.cursor).toBe('12');
    expect((await cache.projection('room', ['1', '2'])).messages).toEqual([f.message('1', 2), f.message('2', 2, true)]);
  });

  // Unit: another mounted cache can win between actor-read invalidation and save.
  // A retry must still refresh personal metadata before callers acknowledge that event.
  it('retains personal metadata invalidation across a concurrent writer conflict', async () => {
    const f = fixture(); let readSeq = '0';
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '10', messages: [], reads: [{ thread_key: 'main', read_seq: readSeq }] }
      : original(route));
    const cache = f.open(); await cache.snapshot('room');
    readSeq = '9'; cache.invalidate('room', true);
    vi.mocked(f.store.write).mockRejectedValueOnce(new Error('CHAT_CACHE_CONFLICT'));
    expect(await cache.snapshot('room')).toMatchObject({ reads: [{ read_seq: '9' }] });
    expect(f.disk.get('room')?.snapshot).toMatchObject({ reads: [{ read_seq: '9' }] });
    // A second notice arriving during the metadata read must outlive the first
    // refresh's successful commit as well, rather than being cleared with it.
    const responding = f.api.getMockImplementation()!;
    let finish!: () => void;
    f.api.mockImplementation(async route => {
      const value = await responding(route);
      if (route.endsWith('/snapshot')) await new Promise<void>(resolve => { finish = resolve; });
      return value;
    });
    cache.invalidate('room', true); const pending = cache.snapshot('room');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1 });
    readSeq = '10'; cache.invalidate('room', true); finish(); await pending;
    f.api.mockImplementation(responding);
    expect(await cache.snapshot('room')).toMatchObject({ reads: [{ read_seq: '10' }] });
  });

  // Unit, #13325: in-order pushes exercise shifted cursors but miss a late row inside saved coverage.
  it('retains late messages in exact and stitched history pages across restart', async () => {
    const f = fixture();
    const cache = f.open();
    const latest = new URLSearchParams('limit=3');
    f.api.mockResolvedValueOnce({ room: { id: 'room' }, messages: [], cursor: '10' })
      .mockResolvedValueOnce(['20', '18', '16'].map(id => f.message(id)));
    await cache.page('room', latest);
    for (const [index, id] of ['22', '24', '19', '26'].entries()) {
      await cache.receive('room', { cursor: String(11 + index), changes: [
        { type: 'message.created', data: { message: f.message(id) } },
      ] }, String(10 + index));
    }
    const reopened = f.open();
    f.api.mockReset().mockResolvedValueOnce({ cursor: '14', changes: [] });
    const read = async (query: string) => (await reopened.page('room', new URLSearchParams(query))).map(m => m.id);
    expect(await read('limit=3')).toEqual(['26', '24', '22']);
    expect(await read('limit=3&before=22')).toEqual(['20', '19', '18']);
    expect(await read('limit=3&before=21')).toEqual(['20', '19', '18']);
    expect(f.api).toHaveBeenCalledTimes(1); // Only the restart cursor check.
  });

  // Unit: newer pushes must leave a full unread page reusable in server (ascending) order.
  it('reopens the unread page from cache after a new tail message and a late insert', async () => {
    const f = fixture();
    const cache = f.open();
    const query = new URLSearchParams('limit=3&after=200');
    await cache.snapshot('room');
    f.api.mockResolvedValueOnce(['201', '203', '204'].map(id => f.message(id)));
    await cache.page('room', query);
    f.api.mockClear();
    for (const [i, id] of ['1200', '202'].entries()) {
      await cache.receive('room', { cursor: String(11 + i), changes: [
        { type: 'message.created', data: { message: f.message(id) } },
      ] }, String(10 + i));
    }
    expect((await cache.page('room', query)).map(m => m.id)).toEqual(['201', '202', '203']);
    expect(f.api).not.toHaveBeenCalled();
  });

  it('inserts late replies only into matching bounded windows', async () => {
    const f = fixture();
    const cache = f.open();
    await cache.snapshot('room');
    const windows = [
      ['before=20', []],
      ['before=20&threadRootId=other', []],
      ['before=19&all=true', []],
      ['before=20&all=true&after=19', []],
      ['before=20&threadRootId=topic', ['19']],
      ['before=20&all=true', ['19']],
    ] as const;
    for (const [key] of windows) {
      f.api.mockResolvedValueOnce([]);
      await cache.page('room', new URLSearchParams(key));
    }
    f.api.mockClear();
    for (const cursor of ['11', '12']) {
      await cache.receive('room', { cursor, changes: [{ type: 'message.created',
        data: { message: { ...f.message('19'), threadRootId: 'topic' } } }] }, String(Number(cursor) - 1));
    }
    for (const [key, expected] of windows) {
      expect((await cache.page('room', new URLSearchParams(key))).map(m => m.id)).toEqual(expected);
    }
    expect(f.api).not.toHaveBeenCalled();
  });

  it('stitches known ranges when a new message shifts all older pagination boundaries', async () => {
    const f = fixture(); const cache = f.open();
    let newest = 6;
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room' }, messages: [], cursor: '10' };
      const query = new URL(`https://fixture${route}`).searchParams;
      const before = Number(query.get('before') ?? newest + 1);
      return Array.from({ length: Math.min(3, before - 1) }, (_, n) => f.message(String(before - 1 - n)));
    });
    await cache.page('room', new URLSearchParams('limit=3'));
    await cache.page('room', new URLSearchParams('limit=3&before=4'));
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('7') } }] }, '10');
    newest = 7; f.api.mockClear();
    expect((await cache.page('room', new URLSearchParams('limit=3'))).map(m => m.id)).toEqual(['7', '6', '5']);
    expect((await cache.page('room', new URLSearchParams('limit=3&before=5'))).map(m => m.id)).toEqual(['4', '3', '2']);
    expect(f.api).not.toHaveBeenCalled();
  });
  it('reuses covered pages after restart and applies edits and tombstones outside the latest window', async () => {
    const f = fixture();
    await f.open().page('room', f.page);
    f.api.mockClear();
    f.setBatch({ cursor: '12', changes: [
      { type: 'message.updated', entityId: '1', data: { message: f.message('1', 2) } },
      { type: 'message.deleted', entityId: '2', data: { message: f.message('2', 2, true) } },
    ] });
    const fresh = f.open();
    expect(await fresh.page('room', f.page)).toEqual([f.message('2', 2, true), f.message('1', 2)]);
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/changes?scope=conversation:room&after=10&limit=100']);
    expect(f.disk.get('room')?.cursor).toBe('12');
    await fresh.page('room', new URLSearchParams('limit=100&before=8'));
    expect(f.api.mock.calls.at(-1)?.[0]).toBe('/conversations/room/messages?limit=100&before=8');
    // A late page carrying revision 1 never resurrects revision 2.
    expect((await fresh.projection('room', ['2'])).messages).toEqual([f.message('2', 2, true)]);
  });

  // PR #7242, unit: one new head at the 500-page limit used to evict each next
  // page during a forward scan. Existing shifted-boundary coverage never filled the cache.
  it('retains the next cached pages during a full scan at capacity after a new message', async () => {
    const f = fixture();
    const state: ChatHistoryState = { generation: 'saved', snapshot: { room: { id: 'room' }, messages: [], cursor: '10' },
      cursor: '10', messages: {}, pages: {}, metadataDirty: false };
    // One message per page keeps the capacity/eviction regression small while using
    // the same production page, persistence and coverage-stitching entry points.
    for (let seq = 500; seq >= 1; seq--) {
      state.messages[String(seq)] = f.message(String(seq));
      state.pages[seq === 500 ? 'limit=1' : `limit=1&before=${seq + 1}`] = [String(seq)];
    }
    f.disk.set('room', state);
    const cache = f.open();
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('501') } }] }, '10');
    f.api.mockImplementation(async route => {
      const before = new URL(`https://fixture${route}`).searchParams.get('before');
      return [f.message(before ? String(Number(before) - 1) : '501')];
    });
    // receive() does not mark the restored cache checked; retain its real empty delta read.
    const messagesApi = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.startsWith('/changes?')
      ? { cursor: '11', changes: [] } : messagesApi(route));
    for (let seq = 501; seq >= 2; seq--) {
      const query = new URLSearchParams(seq === 501 ? 'limit=1' : `limit=1&before=${seq + 1}`);
      expect((await cache.page('room', query)).map(message => message.id)).toEqual([String(seq)]);
    }
    expect(f.api.mock.calls.filter(([route]) => route.includes('/messages?'))).toHaveLength(0);
    expect(Object.keys(f.disk.get('room')!.pages)).toHaveLength(500);
    // Evicting old coverage must not prune the very page the caller is receiving.
    expect(await cache.page('room', new URLSearchParams('limit=1&before=2'))).toEqual([f.message('1')]);
    expect(Object.keys(f.disk.get('room')!.pages)).toHaveLength(500);
  });

  // Personal read positions have an actor cursor, separate from room message changes.
  it('reauthorizes personal snapshot metadata after reconnect even when room changes are empty', async () => {
    const f = fixture(); let readSeq = '0';
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '10', messages: [], reads: [{ thread_key: 'main', read_seq: readSeq }] }
      : original(route));
    const cache = f.open(); await cache.snapshot('room');
    readSeq = '9'; cache.reconnect();
    expect(await cache.snapshot('room')).toMatchObject({ reads: [{ read_seq: '9' }] });
    f.api.mockClear(); cache.invalidate('room'); await cache.snapshot('room');
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/changes?scope=conversation:room&after=10&limit=100']);
    // A room loaded from disk after the connection is restored needs the same calibration.
    const restarted = f.open(); readSeq = '10'; restarted.reconnect();
    expect(await restarted.snapshot('room')).toMatchObject({ reads: [{ read_seq: '10' }] });
  });

  // Unit: each ordinary read previously invalidated the full room snapshot, blocking
  // message deltas behind a 100-message download. Use real receipt/event cache entry points.
  it('applies read receipts without a snapshot and keeps a newer preference event over a late HTTP receipt', async () => {
    const f = fixture(); const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '10', messages: [], reads: [] } : original(route));
    const cache = f.open(); await cache.snapshot('room'); f.api.mockClear();
    expect(await cache.readState('room', { threadRootId: null, readSeq: '5', following: false, muted: false, notificationScope: null }, true)).toBe(true);
    const writes = vi.mocked(f.store.write).mock.calls.length;
    expect(await cache.readState('room', [
      { threadRootId: null, readSeq: '6', following: false, muted: true, notificationScope: 'all' },
      { threadRootId: null, readSeq: '7', following: true, muted: true, notificationScope: 'mentions' },
    ])).toBe(true);
    expect(vi.mocked(f.store.write).mock.calls.length - writes).toBe(1);
    expect(await cache.readState('room', { threadRootId: null, readSeq: '6', following: false, muted: false, notificationScope: null }, true)).toBe(true);
    expect(await cache.snapshot('room')).toMatchObject({ reads: [{ thread_key: 'main', read_seq: '7', following: true, muted: true, notification_scope: 'mentions' }] });
    expect(f.api).not.toHaveBeenCalled();
    expect(await cache.readState('room', { threadRootId: 'root', readSeq: 'not-a-sequence' })).toBe(false);
    f.api.mockClear(); f.setBatch({ cursor: '10', changes: [] });
    expect(await f.open().snapshot('room')).toMatchObject({ reads: [{ read_seq: '7', following: true, notification_scope: 'mentions' }] });
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/changes?scope=conversation:room&after=10&limit=100']);
  });

  it('drops every older range on RESET_REQUIRED and changes the renderer generation', async () => {
    const f = fixture(); const cache = f.open();
    await cache.page('room', f.page);
    const previous = (await cache.projection('room', ['1'])).generation;
    f.api.mockImplementationOnce(async () => { throw new Error('RESET_REQUIRED'); });
    cache.reconnect();
    expect((await cache.projection('room', ['1'])).messages).toEqual([]);
    expect((await cache.projection('room', [])).generation).not.toBe(previous);
    expect(f.disk.get('room')?.pages).toEqual({});
    await cache.page('room', f.page);
    expect(f.api.mock.calls.at(-1)?.[0]).toContain('/messages?');
  });

  it('refreshes reaction aggregates on an old visible page instead of silently retaining old badges', async () => {
    const f = fixture(); const cache = f.open(); await cache.page('room', f.page);
    await cache.receive('room', { cursor: '11', changes: [{ type: 'reaction.changed', entityId: '1', data: { message: f.message('1') } }] }, '10');
    f.api.mockClear();
    f.api.mockResolvedValueOnce([{ ...f.message('1'), reactions: [{ emoji: 'like', count: 2 }] }]);
    expect((await cache.projection('room', ['1'])).messages).toEqual([{ ...f.message('1'), reactions: [{ emoji: 'like', count: 2 }] }]);
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/conversations/room/messages?limit=1&before=2']);
  });

  // Unit: snapshot() must expose refreshed reactions after reaction.changed; the wire body has no aggregates.
  // Message 9 has no page coverage, so the page regression above misses the stale second snapshot and absent refetch.
  it('refreshes snapshot-only reaction aggregates on the next snapshot read', async () => {
    const f = fixture(); let reactions: unknown[] = [];
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '10', messages: [{ ...f.message('9'), reactions }] }
      : original(route));
    const cache = f.open(); await cache.snapshot('room');
    await cache.receive('room', { cursor: '11', changes: [{ type: 'reaction.changed', entityId: '9', data: { message: f.message('9') } }] }, '10');
    reactions = [{ emoji: 'like', count: 2 }]; f.api.mockClear();
    expect(await cache.snapshot('room')).toMatchObject({ messages: [{ id: '9', reactions }] });
    expect(f.api.mock.calls.map(([route]) => route)).toEqual([
      '/changes?scope=conversation:room&after=11&limit=100',
      '/conversations/room/snapshot',
    ]);
  });

  it('does not advance a durable cursor when saving an event fails, and replays it on restart', async () => {
    const f = fixture(); const cache = f.open();
    await cache.page('room', f.page);
    const batch = { cursor: '11', changes: [{ type: 'message.deleted', data: { message: f.message('1', 2, true) } }] };
    vi.mocked(f.store.write).mockRejectedValueOnce(new Error('disk full'));
    await expect(cache.receive('room', batch, '10')).rejects.toThrow('disk full');
    expect(f.disk.get('room')?.cursor).toBe('10');
    f.setBatch(batch);
    expect((await f.open().page('room', f.page))[1]).toEqual(f.message('1', 2, true));
  });

  it('serializes a delayed page with the next edit and verifies a subscription gap through changes', async () => {
    const f = fixture(); const cache = f.open(); await cache.snapshot('room');
    let finish!: (value: unknown) => void;
    f.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const page = cache.page('room', f.page);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1 });
    const receive = cache.receive('room', { cursor: '11', changes: [{ type: 'message.updated', data: { message: f.message('1', 2) } }] }, '10');
    finish([f.message('1')]); await page; await receive;
    expect((await cache.page('room', f.page))[0]).toEqual(f.message('1', 2));
    f.api.mockClear();
    f.setBatch({ cursor: '20', changes: [{ type: 'message.deleted', data: { message: f.message('1', 3, true) } }] });
    await cache.receive('room', { cursor: '20', changes: [] }, '19');
    expect(f.api.mock.calls[0]?.[0]).toContain('after=11');
    expect((await cache.page('room', f.page))[0]).toEqual(f.message('1', 3, true));
  });

  // PR #7242, unit: a stale deletion conflict must not hide the permission error
  // that makes the caller clear its UI; the next read still has to reauthorize.
  it('preserves a revocation error when another mount wins the cleanup CAS', async () => {
    const f = fixture(); const cache = f.open(); await cache.page('room', f.page);
    vi.mocked(f.store.write).mockImplementationOnce(async () => {
      f.disk.get('room')!.generation = 'newer';
      throw new Error('CHAT_CACHE_CONFLICT');
    });
    f.api.mockRejectedValueOnce(new Error('FORBIDDEN')); cache.reconnect();
    await expect(cache.snapshot('room')).rejects.toThrow('FORBIDDEN');
    expect(f.disk.get('room')?.generation).toBe('newer');
    f.api.mockRejectedValueOnce(new Error('FORBIDDEN'));
    await expect(cache.snapshot('room')).rejects.toThrow('FORBIDDEN');
    expect(f.disk.has('room')).toBe(false);
  });

  it('clears revoked history and never persists a response after an owner switch', async () => {
    const f = fixture(); const cache = f.open(); await cache.page('room', f.page);
    f.api.mockRejectedValueOnce(new Error('CONVERSATION_NOT_FOUND')); cache.reconnect();
    await expect(cache.snapshot('room')).rejects.toThrow('CONVERSATION_NOT_FOUND');
    expect(f.disk.has('room')).toBe(false);
    f.api.mockImplementationOnce(async () => { f.leave(); return { room: { id: 'room' }, messages: [], cursor: '20' }; });
    await expect(cache.snapshot('room')).rejects.toThrow('OWNER_CHANGED');
    expect(f.disk.has('room')).toBe(false);
  });

  // Unit, PR #15099 Codex P2 (track historical edits and deleted roots without firing on in-window top-level edits):
  // Existing ChatHistory tests did not verify historicalMutationCursor / deletedRootIds after save() drops out-of-window bodies.
  // Minimal input: in-window edit (no cursor bump) -> out-of-window edit (cursor advances) -> out-of-window root delete (deletedRootIds + cursor).
  it('tracks out-of-window edits and deleted roots while ignoring in-window streaming edits', async () => {
    const f = fixture(); const cache = f.open();
    const initial = await cache.snapshot('room');
    expect(initial.historicalMutationCursor).toBeUndefined();
    expect(initial.deletedRootIds).toBeUndefined();

    // In-window message.updated (e.g. bot streaming process card in snapshot) must NOT bump historicalMutationCursor.
    const inWindowId = initial.messages[0]!.id;
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.updated', data: { message: f.message(inWindowId, 2) } }] }, '10');
    expect(cache.committedSnapshot('room')?.historicalMutationCursor).toBeUndefined();

    // Out-of-window message.updated advances historicalMutationCursor even though save() drops its body.
    await cache.receive('room', { cursor: '12', changes: [{ type: 'message.updated', data: { message: { id: 'hist-root', seq: '1', revision: 2, threadRootId: null } } }] }, '11');
    expect(cache.committedSnapshot('room')?.historicalMutationCursor).toBe('12');

    // Out-of-window root deletion records deletedRootIds and advances historicalMutationCursor.
    await cache.receive('room', { cursor: '13', changes: [{ type: 'message.deleted', data: { message: { id: 'hist-root', seq: '1', revision: 3, deleted: true, threadRootId: null } } }] }, '12');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '13',
      deletedRootIds: ['hist-root'],
    });

    // Reply deletion advances historicalTailCursor (revalidating retained older pages) without adding to deletedRootIds.
    await cache.receive('room', { cursor: '14', changes: [{ type: 'message.deleted', data: { message: { id: 'hist-reply', seq: '2', revision: 2, deleted: true, threadRootId: 'root-older' } } }] }, '13');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '14',
      historicalTailCursor: '14',
      deletedRootIds: ['hist-root'],
    });

    // A thread reply creation followed by 100 main-chat messages evicts the reply from snapshot, yet historicalMutationCursor survives.
    const burst = [
      { type: 'message.created', data: { message: { id: 'evicted-reply', seq: '15', threadRootId: 'root-older' } } },
      ...Array.from({ length: 100 }, (_, i) => ({
        type: 'message.created',
        data: { message: { id: `main-${i}`, seq: String(16 + i), threadRootId: null } },
      })),
    ];
    await cache.receive('room', { cursor: '115', changes: burst }, '14');
    const afterBurst = cache.committedSnapshot('room');
    expect(afterBurst?.messages.some(m => m.id === 'evicted-reply')).toBe(false);
    expect(afterBurst?.historicalMutationCursor).toBe('115');
    expect(afterBurst?.historicalTailCursor).toBe('14');

    // A reply may still be in the live window even when its topic is on a retained server page.
    const reply = { id: 'recent-reply', seq: '116', threadRootId: 'root-older', revision: 1 };
    await cache.receive('room', { cursor: '116', changes: [{ type: 'message.created', data: { message: reply } }] }, '115');
    expect(cache.committedSnapshot('room')?.messages).toContainEqual(reply);
    await cache.receive('room', {
      cursor: '117', changes: [{ type: 'message.updated', data: { message: { ...reply, revision: 2 } } }],
    }, '116');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '117',
      historicalTailCursor: '117',
    });
  });

  // Unit, PR #15099 Codex P2: a root and its reply are in the snapshot without reply-count aggregates.
  // Editing the root must invalidate retained thread pages even if its latest reply is unchanged.
  it('invalidates retained thread pages after editing a root with a live reply in the snapshot', async () => {
    const f = fixture();
    const cache = f.open();
    const root = f.message('8');
    const reply = { ...f.message('9'), threadRootId: root.id };
    f.api.mockResolvedValueOnce({ room: { id: 'room', kind: 'group' }, messages: [reply, root], cursor: '10' });
    await cache.snapshot('room');

    await cache.receive('room', {
      cursor: '11', changes: [{ type: 'message.updated', data: { message: f.message(root.id, 2) } }],
    }, '10');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '11',
      historicalTailCursor: '11',
    });
  });

  it('bounds /changes catch-up to maxCatchUpPages before falling back to a fresh snapshot bootstrap', async () => {
    const f = fixture();
    let gen = 0;
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => String(++gen),
      maxCatchUpPages: 4,
    });
    await cache.snapshot('room');
    f.api.mockClear();
    let cursor = 10;
    f.api.mockImplementation(async (route: string) => {
      if (route.startsWith('/changes?')) {
        cursor += 1;
        return { cursor: String(cursor), changes: [], hasMore: true };
      }
      if (route.endsWith('/snapshot')) {
        return { room: { id: 'room', kind: 'group' }, messages: [f.message('999')], cursor: '999' };
      }
      return [];
    });
    cache.reconnect();
    const snap = await cache.snapshot('room');
    expect(f.api.mock.calls.filter(([route]) => route.startsWith('/changes?'))).toHaveLength(4);
    expect(f.api.mock.calls.filter(([route]) => route.endsWith('/snapshot'))).toHaveLength(1);
    expect(snap.cursor).toBe('999');
  });
});
