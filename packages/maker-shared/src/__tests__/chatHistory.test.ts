import { describe, expect, it, vi } from 'vitest';
import {
  createChatHistory,
  DEFAULT_CHAT_HISTORY_MAX_PAGES,
  type ChatHistoryBatch,
  type ChatHistoryState,
  type ChatHistoryStore,
  type ChatHistoryWriteDelta,
} from '../chatHistory.js';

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

it('inserts message.system.created into cached main pages on a peer join while retaining open topics', async () => {
  const f = fixture();
  const cache = f.open('self');
  const reader = { id: 'self', state: 'joined', accessRevision: 1 };
  const initialMain = f.message('9');
  const joinedMessage = { id: '11', seq: '11', revision: 1, deleted: false, origin: 'system', threadRootId: null };
  const snapshot = { room: { id: 'room' }, messages: [initialMain], members: [reader], cursor: '10' };
  const mainPage = new URLSearchParams('limit=100');
  const topicPage = new URLSearchParams('threadRootId=root&before=5');
  f.api.mockImplementation(async route => {
    if (route.endsWith('/snapshot')) return snapshot;
    if (route.includes('threadRootId=root')) return [f.message('2'), f.message('1')];
    return [initialMain];
  });
  const initial = await cache.snapshot('room');
  expect(await cache.page('room', mainPage)).toEqual([initialMain]);
  const replies = await cache.page('room', topicPage);
  const members = [reader, { id: 'peer', state: 'joined' }];
  f.api.mockResolvedValueOnce({ ...snapshot, members, messages: [joinedMessage, initialMain], cursor: '11' });
  await cache.receive('room', {
    cursor: '11',
    changes: [
      { type: 'membership.changed', entityId: 'peer' },
      { type: 'message.system.created', entityId: joinedMessage.id, data: { message: joinedMessage, threadRootId: null } },
    ],
  }, '10');
  expect(cache.committedSnapshot('room')).toMatchObject({ members, cacheGeneration: initial.cacheGeneration });
  f.api.mockClear();
  expect((await cache.page('room', mainPage)).map(message => message.id)).toEqual([joinedMessage.id, initialMain.id]);
  expect(await cache.page('room', topicPage)).toEqual(replies);
  expect(f.api).not.toHaveBeenCalled();
});

it('appends a standalone message.system.created batch to both snapshot and cached pages', async () => {
  const f = fixture();
  const cache = f.open('self');
  const initialMain = f.message('9');
  const joinedMessage = { id: '11', seq: '11', revision: 1, deleted: false, origin: 'system', threadRootId: null };
  const mainPage = new URLSearchParams('limit=100');
  f.api.mockImplementation(async route => {
    if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [initialMain], cursor: '10' };
    return [initialMain];
  });
  await cache.snapshot('room');
  await cache.page('room', mainPage);
  await cache.receive('room', {
    cursor: '11',
    changes: [{ type: 'message.system.created', entityId: joinedMessage.id, data: { message: joinedMessage, threadRootId: null } }],
  }, '10');
  expect(cache.committedSnapshot('room')?.messages.map(message => message.id)).toEqual([joinedMessage.id, initialMain.id]);
  f.api.mockClear();
  expect((await cache.page('room', mainPage)).map(message => message.id)).toEqual([joinedMessage.id, initialMain.id]);
  expect(f.api).not.toHaveBeenCalled();
});

it('refreshes a legacy main page outside the snapshot once and retains the cached topic page', async () => {
  const f = fixture();
  const initialMain = f.message('9');
  const joinedMessage = { id: '11', seq: '11', revision: 1, deleted: false, origin: 'system', threadRootId: null };
  const topic = { ...f.message('10'), threadRootId: initialMain.id };
  const recent = Array.from({ length: 100 }, (_, i) => f.message(String(111 - i)));
  const mainQuery = new URLSearchParams('limit=100&before=12');
  const topicQuery = new URLSearchParams('limit=100&threadRootId=9');
  f.disk.set('room', {
    generation: 'gen-1',
    cursor: '111',
    snapshot: { room: { id: 'room', kind: 'group' }, cursor: '111', messages: recent },
    messages: Object.fromEntries([...recent, initialMain, topic].map(message => [message.id, message])),
    pages: { [mainQuery.toString()]: [initialMain.id], [topicQuery.toString()]: [topic.id] },
    metadataDirty: false,
  });
  f.api.mockImplementation(async route => {
    if (route.startsWith('/changes?')) return { cursor: '111', changes: [] };
    if (route.endsWith(`/messages?${mainQuery}`)) return [joinedMessage, initialMain];
    throw new Error(`Unexpected route: ${route}`);
  });
  const cache = f.open('self');
  expect(await cache.page('room', mainQuery)).toEqual([joinedMessage, initialMain]);
  expect(await cache.page('room', topicQuery)).toEqual([topic]);
  const reopened = f.open('self');
  expect(await reopened.page('room', mainQuery)).toEqual([joinedMessage, initialMain]);
  expect(await reopened.page('room', topicQuery)).toEqual([topic]);
  expect(f.api.mock.calls.filter(([route]) => route.includes('/messages?'))).toEqual([
    [`/conversations/room/messages?${mainQuery}`],
  ]);
});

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

describe('one commit per room operation (coalesceWrites)', () => {
  const coalesced = (f: ReturnType<typeof fixture>) => createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store,
    current: () => true, newGeneration: () => 'generation', coalesceWrites: true });
  it('commits a delta and its metadata refresh together, and nothing for an unchanged room', async () => {
    const f = fixture(); const cache = coalesced(f);
    await cache.snapshot('room');
    expect(f.store.write).toHaveBeenCalledTimes(1);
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
    expect(f.store.write).toHaveBeenCalledTimes(2);
    expect(cache.hasFreshMessages('room')).toBe(true);
    const calls = f.api.mock.calls.length;
    expect((await cache.lookup('room', ['3', '4'])).get('4')).toMatchObject({ message: { id: '4' } });
    expect(f.api.mock.calls.length).toBe(calls);
    await expect(cache.lookup('room', ['5', 'denied'])).rejects.toMatchObject({ code: 'NOT_MEMBER' });
    expect(f.disk.has('room')).toBe(false);
  });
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
    expect(cache.cursor('a')).toBeUndefined();
    expect(cache.cursor('b')).toBe('10');
    const requests = f.api.mock.calls.length, restores = read.mock.calls.length;
    expect((await cache.page('a', page)).map(message => message.id)).toEqual(['2', '1']);
    expect(read.mock.calls.length).toBe(restores + 1);
    expect(f.api.mock.calls.length).toBe(requests);
    expect(cache.cursor('b')).toBeUndefined();
  });
});

describe('durable chat history', () => {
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
    legacy.staleAggregates = []; legacy.stalePages = Object.keys(legacy.pages); replies = 2;
    const reopened = f.open(); f.setBatch({ cursor: '13', changes: [] });
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.startsWith('/changes?') ? { cursor: '13', changes: [] } : original(route));
    expect((await reopened.projection('room', ['1'])).messages[0]).toMatchObject({ replyCount: 2 });
    expect(f.api.mock.calls.some(([route]) => route.includes('limit=100'))).toBe(true);
    await reopened.receive('room', { cursor: '14', changes: [{ type: 'reaction.changed', data: { message: root() } }] }, '13');
    f.api.mockImplementation(async route => route.endsWith('/snapshot')
      ? { room: { id: 'room' }, cursor: '14', messages: [] } : []);
    expect((await reopened.projection('room', ['1'])).messages).toEqual([]);
  });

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
    expect(f.api).toHaveBeenCalledTimes(1);
  });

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

  it('keeps a newest-first forward page in cursor order and retains a late insert', async () => {
    const f = fixture();
    const cache = f.open();
    const query = new URLSearchParams('limit=3&after=200');
    await cache.snapshot('room');
    f.api.mockResolvedValueOnce(['204', '203', '201'].map(id => f.message(id)));
    expect((await cache.page('room', query)).map(m => m.id)).toEqual(['201', '203', '204']);
    f.api.mockClear();
    for (const [i, id] of ['205', '202'].entries()) {
      await cache.receive('room', { cursor: String(11 + i), changes: [
        { type: 'message.created', data: { message: f.message(id) } },
      ] }, String(10 + i));
    }
    expect((await cache.page('room', query)).map(m => m.id)).toEqual(['201', '202', '203']);
    expect(f.api).not.toHaveBeenCalled();
  });

  it('orders a persisted newest-first forward page before applying a late insert', async () => {
    const f = fixture();
    const cache = f.open();
    const query = new URLSearchParams('limit=3&after=200');
    await cache.snapshot('room');
    f.api.mockResolvedValueOnce(['204', '203', '201'].map(id => f.message(id)));
    await cache.page('room', query);
    f.disk.get('room')!.pages[query.toString()] = ['204', '203', '201'];
    const reopened = f.open();
    await reopened.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('202') } }] }, '10');
    expect((await reopened.page('room', query)).map(m => m.id)).toEqual(['201', '202', '203']);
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
    expect((await fresh.projection('room', ['2'])).messages).toEqual([f.message('2', 2, true)]);
  });

  it('retains the next cached pages during a full scan at capacity after a new message', async () => {
    const f = fixture();
    await f.open().snapshot('room');
    const state = f.disk.get('room')!;
    const cap = DEFAULT_CHAT_HISTORY_MAX_PAGES;
    for (let seq = cap; seq >= 1; seq--) {
      state.messages[String(seq)] = f.message(String(seq));
      state.pages[seq === cap ? 'limit=1' : `limit=1&before=${seq + 1}`] = [String(seq)];
    }
    f.disk.set('room', state);
    const cache = f.open();
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message(String(cap + 1)) } }] }, '10');
    f.api.mockImplementation(async route => {
      const before = new URL(`https://fixture${route}`).searchParams.get('before');
      return [f.message(before ? String(Number(before) - 1) : String(cap + 1))];
    });
    const messagesApi = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => route.startsWith('/changes?')
      ? { cursor: '11', changes: [] } : messagesApi(route));
    for (let seq = cap + 1; seq >= 2; seq--) {
      const query = new URLSearchParams(seq === cap + 1 ? 'limit=1' : `limit=1&before=${seq + 1}`);
      expect((await cache.page('room', query)).map(message => message.id)).toEqual([String(seq)]);
    }
    expect(f.api.mock.calls.filter(([route]) => route.includes('/messages?'))).toHaveLength(0);
    expect(Object.keys(f.disk.get('room')!.pages)).toHaveLength(cap);
    expect(await cache.page('room', new URLSearchParams('limit=1&before=2'))).toEqual([f.message('1')]);
    expect(Object.keys(f.disk.get('room')!.pages)).toHaveLength(cap);
  });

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
    const restarted = f.open(); readSeq = '10'; restarted.reconnect();
    expect(await restarted.snapshot('room')).toMatchObject({ reads: [{ read_seq: '10' }] });
  });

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

  it('refreshes snapshot-only reaction aggregates on the next snapshot read', async () => {
    const f = fixture(); let reactions: unknown[] = [];
    const original = f.api.getMockImplementation()!;
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room' }, cursor: '10', messages: [{ ...f.message('9'), reactions }] };
      return route.endsWith('/messages?limit=1&before=10') ? [{ ...f.message('9'), reactions }] : original(route);
    });
    const cache = f.open(); await cache.snapshot('room');
    await cache.receive('room', { cursor: '11', changes: [{ type: 'reaction.changed', entityId: '9', data: { message: f.message('9') } }] }, '10');
    reactions = [{ emoji: 'like', count: 2 }]; f.api.mockClear();
    expect(await cache.snapshot('room')).toMatchObject({ messages: [{ id: '9', reactions }] });
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/conversations/room/messages?limit=1&before=10']);
    f.api.mockClear();
    expect(await cache.snapshot('room')).toMatchObject({ messages: [{ id: '9', reactions }] });
    expect(f.api).not.toHaveBeenCalled();
  });

  function reactionFixture(ids: string[]) {
    const f = fixture();
    const counts = new Map<string, number>();
    const row = (id: string) => ({ ...f.message(id), reactions: counts.has(id) ? [{ emoji: 'like', count: counts.get(id)!, me: false }] : [] });
    let cursor = 20;
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, cursor: String(cursor), messages: ids.map(row) };
      if (route.startsWith('/changes?')) return { cursor: String(cursor), changes: [] };
      const query = new URLSearchParams(route.split('?')[1]);
      const before = Number(query.get('before') ?? Number.MAX_SAFE_INTEGER);
      return ids.filter(id => Number(id) < before).slice(0, Number(query.get('limit'))).map(row);
    });
    const react = async (cache: ReturnType<typeof f.open>, id: string) => {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      const after = String(cursor); cursor += 1;
      await cache.receive('room', { cursor: String(cursor), changes: [{ type: 'reaction.changed', entityId: id, data: { message: f.message(id) } }] }, after);
      f.api.mockClear();
    };
    return { ...f, react, routes: () => f.api.mock.calls.map(([route]) => route) };
  }

  it('keeps metadata reads free of requests after a reaction and still refreshes the badge for the next display read', async () => {
    const f = reactionFixture(['9', '8']); const cache = f.open();
    await cache.snapshot('room');
    await f.react(cache, '9');
    expect((await cache.metadataSnapshot('room')).messages.map(m => m.id)).toEqual(['9', '8']);
    expect(f.routes()).toEqual([]);
    f.api.mockRejectedValueOnce(new Error('REQUEST_TIMEOUT'));
    await expect(cache.snapshot('room')).rejects.toThrow('REQUEST_TIMEOUT');
    const shown = await cache.snapshot('room');
    expect(shown.messages[0]?.reactions).toEqual([{ emoji: 'like', count: 1, me: false }]);
    expect(f.routes().some(route => route.endsWith('/snapshot'))).toBe(false);
  });

  it('reads one full snapshot instead of many single messages when reactions pile up', async () => {
    const ids = ['9', '8', '7']; const f = reactionFixture(ids); const cache = f.open();
    await cache.snapshot('room');
    for (const id of ids) await f.react(cache, id);
    const shown = await cache.snapshot('room');
    expect(shown.messages.map(m => m.reactions?.[0]?.count)).toEqual([1, 1, 1]);
    expect(f.routes()).toEqual(['/conversations/room/snapshot']);
  });

  it('keeps a message that arrives on the server while piled up reactions are refreshed', async () => {
    const ids = ['9', '8', '7']; const f = reactionFixture(ids); const cache = f.open();
    await cache.snapshot('room');
    for (const id of ids) await f.react(cache, id);
    const behind = cache.cursor('room')!;
    const respond = f.api.getMockImplementation()!;
    const ahead = String(Number(behind) + 1);
    ids.unshift('10');
    f.api.mockImplementation(async route => {
      if (route === `/changes?scope=conversation:room&after=${behind}&limit=100`)
        return { cursor: ahead, changes: [{ type: 'message.created', entityId: '10', data: { message: f.message('10') } }] };
      const reply = await respond(route);
      return route.endsWith('/snapshot') ? { ...reply as object, cursor: ahead } : reply;
    });
    const shown = await cache.snapshot('room');
    expect(shown.messages.map(m => m.id)).toEqual(['10', '9', '8', '7']);
    expect(shown.messages.slice(1).map(m => m.reactions?.[0]?.count)).toEqual([1, 1, 1]);
    expect(shown.cursor).toBe(ahead);
    expect((await cache.page('room', new URLSearchParams('limit=100'))).map(m => m.id)).toEqual(['10', '9', '8', '7']);
  });

  it('refreshes a pending reaction after the room is released and restored with stale pages', async () => {
    const f = reactionFixture(['9', '8']); const cache = f.open();
    await cache.page('room', new URLSearchParams('limit=100'));
    await f.react(cache, '9');
    cache.releaseIdle();
    expect((await cache.snapshot('room')).messages[0]?.reactions).toEqual([{ emoji: 'like', count: 1, me: false }]);
  });

  it('skips /changes for an idle room only when the listed head equals the cached cursor and nothing is marked stale', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const f = reactionFixture(['9']); const cache = f.open();
    await cache.snapshot('room');
    clock.mockReturnValue(1_070_000); f.api.mockClear();
    await cache.metadataSnapshot('room', '20');
    expect(f.routes()).toEqual([]);
    await cache.metadataSnapshot('room', '19');
    expect(f.routes()).toEqual(['/changes?scope=conversation:room&after=20&limit=100']);
    f.api.mockClear(); cache.invalidate('room');
    await cache.metadataSnapshot('room', '20');
    expect(f.routes()).toEqual(['/changes?scope=conversation:room&after=20&limit=100']);
    f.api.mockClear(); cache.invalidate('room', true);
    await cache.metadataSnapshot('room', '20');
    expect(f.routes()).toEqual(['/conversations/room/snapshot']);
    clock.mockRestore();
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

  it('tracks out-of-window edits and deleted roots while ignoring in-window streaming edits', async () => {
    const f = fixture(); const cache = f.open();
    const initial = await cache.snapshot('room');
    expect(initial.historicalMutationCursor).toBeUndefined();
    expect(initial.deletedRootIds).toBeUndefined();

    const inWindowId = initial.messages[0]!.id;
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.updated', data: { message: f.message(inWindowId, 2) } }] }, '10');
    expect(cache.committedSnapshot('room')?.historicalMutationCursor).toBeUndefined();

    await cache.receive('room', { cursor: '12', changes: [{ type: 'message.updated', data: { message: { id: 'hist-root', seq: '1', revision: 2, threadRootId: null } } }] }, '11');
    expect(cache.committedSnapshot('room')?.historicalMutationCursor).toBe('12');

    await cache.receive('room', { cursor: '13', changes: [{ type: 'message.deleted', data: { message: { id: 'hist-root', seq: '1', revision: 3, deleted: true, threadRootId: null } } }] }, '12');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '13',
      deletedRootIds: ['hist-root'],
    });

    await cache.receive('room', { cursor: '14', changes: [{ type: 'message.deleted', data: { message: { id: 'hist-reply', seq: '2', revision: 2, deleted: true, threadRootId: 'root-older' } } }] }, '13');
    expect(cache.committedSnapshot('room')).toMatchObject({
      historicalMutationCursor: '14',
      historicalTailCursor: '14',
      deletedRootIds: ['hist-root'],
    });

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

  it('merges a single edited message in place without moving cursor or regressing revision', async () => {
    const f = fixture(); const cache = f.open();
    await cache.page('room', f.page);
    const cursorBefore = cache.cursor('room');
    await cache.mergeMessage('room', { ...f.message('1', 2), content: [{ type: 'text', text: 'edited' }] } as never);
    expect(cache.cursor('room')).toBe(cursorBefore);
    expect((await cache.page('room', f.page)).find(m => m.id === '1')).toMatchObject({ id: '1', revision: 2, content: [{ type: 'text', text: 'edited' }] });
    await cache.mergeMessage('room', { ...f.message('1', 1), content: [{ type: 'text', text: 'stale' }] } as never);
    expect((await cache.page('room', f.page)).find(m => m.id === '1')).toMatchObject({ id: '1', revision: 2, content: [{ type: 'text', text: 'edited' }] });
    await cache.mergeMessage('room', { ...f.message('1', 2), reactions: [{ emoji: '👍', count: 1, me: false }] } as never);
    await cache.mergeMessage('room', { id: '1', seq: '1', revision: 3, content: [{ type: 'text', text: 'edited again' }] } as never);
    expect((await cache.page('room', f.page)).find(m => m.id === '1')).toMatchObject({
      id: '1',
      revision: 3,
      content: [{ type: 'text', text: 'edited again' }],
      reactions: [{ emoji: '👍', count: 1, me: false }],
    });
    await cache.mergeMessage('room', { id: '1', seq: '1', revision: 3, deleted: true });
    await cache.mergeMessage('room', { id: '1', seq: '1', revision: 4, content: [{ type: 'text', text: 'late edit' }] } as never);
    expect((await cache.page('room', f.page)).find(m => m.id === '1')).toMatchObject({ id: '1', revision: 3, deleted: true });
  });

  it('serves snapshot-covered threads and exhausted preview pages without extra network or disk writes', async () => {
    const f = fixture();
    const cache = createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store, current: () => true, newGeneration: () => 'gen', coalesceWrites: true });
    const root = { ...f.message('8'), replyCount: 2 };
    const r1 = { ...f.message('9'), threadRootId: root.id };
    const r2 = { ...f.message('10'), threadRootId: root.id };
    const olderRoot = { ...f.message('1'), replyCount: 1 };
    const olderReply = { ...f.message('2'), threadRootId: olderRoot.id };
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [r2, r1, root], cursor: '10' };
      if (route.includes(`threadRootId=${olderRoot.id}&limit=6`)) return [olderReply];
      if (route.endsWith(`/messages/${olderRoot.id}`)) return olderRoot;
      throw new Error(`Unexpected route: ${route}`);
    });
    await cache.snapshot('room');
    f.api.mockClear();
    (f.store.write as ReturnType<typeof vi.fn>).mockClear();

    const loaded = await cache.thread('room', root.id, new URLSearchParams(`threadRootId=${root.id}&limit=50`));
    expect(loaded.root.id).toBe(root.id);
    expect(loaded.page.map(m => m.id)).toEqual([r2.id, r1.id]);
    expect(f.api).not.toHaveBeenCalled();
    expect(f.store.write).not.toHaveBeenCalled();

    await cache.page('room', new URLSearchParams(`threadRootId=${olderRoot.id}&limit=6`));
    await cache.message('room', olderRoot.id);
    f.api.mockClear();
    (f.store.write as ReturnType<typeof vi.fn>).mockClear();
    const fromPreview = await cache.thread('room', olderRoot.id, new URLSearchParams(`threadRootId=${olderRoot.id}&limit=50`));
    expect(fromPreview.page.map(m => m.id)).toEqual([olderReply.id]);
    expect(f.api).not.toHaveBeenCalled();
    expect(f.store.write).not.toHaveBeenCalled();
  });

  it('refreshes a stale aggregate root once without a second /messages/:id read and fetches cold thread root + page concurrently', async () => {
    const f = fixture();
    const cache = createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store, current: () => true, newGeneration: () => 'gen', coalesceWrites: true });
    const root = { ...f.message('5'), replyCount: 0 };
    const reply = { ...f.message('6'), threadRootId: root.id };
    const coldRoot = { ...f.message('1'), replyCount: 1 };
    const coldReply = { ...f.message('2'), threadRootId: coldRoot.id };
    let releaseRoot!: () => void;
    let releasePage!: () => void;
    const rootGate = new Promise<void>(resolve => { releaseRoot = resolve; });
    const pageGate = new Promise<void>(resolve => { releasePage = resolve; });
    const started: string[] = [];
    f.api.mockImplementation(async route => {
      started.push(route);
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [root], cursor: '5' };
      if (route.includes('limit=1&before=6')) return [{ ...root, replyCount: 1 }];
      if (route.endsWith(`/messages/${coldRoot.id}`)) { await rootGate; return coldRoot; }
      if (route.includes(`threadRootId=${coldRoot.id}&limit=50`)) { await pageGate; return [coldReply]; }
      throw new Error(`Unexpected route: ${route}`);
    });
    await cache.snapshot('room');
    await cache.receive('room', { cursor: '6', changes: [{ type: 'message.created', data: { message: reply } }] }, '5');
    started.length = 0;
    const refreshed = await cache.thread('room', root.id, new URLSearchParams(`threadRootId=${root.id}&limit=50`));
    expect(refreshed.root.replyCount).toBe(1);
    expect(started).toEqual(['/conversations/room/messages?limit=1&before=6']);

    started.length = 0;
    (f.store.write as ReturnType<typeof vi.fn>).mockClear();
    const pendingCold = cache.thread('room', coldRoot.id, new URLSearchParams(`threadRootId=${coldRoot.id}&limit=50`));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started).toEqual([
      `/conversations/room/messages/${coldRoot.id}`,
      `/conversations/room/messages?threadRootId=${coldRoot.id}&limit=50`,
    ]);
    releaseRoot();
    releasePage();
    const cold = await pendingCold;
    expect(cold.root.id).toBe(coldRoot.id);
    expect(cold.page.map(m => m.id)).toEqual([coldReply.id]);
    expect(f.store.write).toHaveBeenCalledTimes(1);

    const agedRoot = { ...f.message('3'), replyCount: 1 };
    const agedReply = { ...f.message('7'), threadRootId: agedRoot.id };
    f.api.mockResolvedValueOnce(agedRoot);
    await cache.message('room', agedRoot.id);
    await cache.receive('room', { cursor: '7', changes: [{ type: 'message.created', data: { message: agedReply } }] }, '6');
    let releaseAggregate!: () => void;
    let releaseAgedPage!: () => void;
    const aggregateGate = new Promise<void>(resolve => { releaseAggregate = resolve; });
    const agedPageGate = new Promise<void>(resolve => { releaseAgedPage = resolve; });
    started.length = 0;
    (f.store.write as ReturnType<typeof vi.fn>).mockClear();
    f.api.mockImplementation(async route => {
      started.push(route);
      if (route.includes('limit=1&before=4')) { await aggregateGate; return [{ ...agedRoot, replyCount: 2 }]; }
      if (route.includes(`threadRootId=${agedRoot.id}&limit=50`)) { await agedPageGate; return [agedReply]; }
      throw new Error(`Unexpected route: ${route}`);
    });
    const pendingAged = cache.thread('room', agedRoot.id, new URLSearchParams(`threadRootId=${agedRoot.id}&limit=50`));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    expect(started.sort()).toEqual([
      '/conversations/room/messages?limit=1&before=4',
      `/conversations/room/messages?threadRootId=${agedRoot.id}&limit=50`,
    ]);
    releaseAggregate();
    releaseAgedPage();
    const aged = await pendingAged;
    expect(aged.root.replyCount).toBe(2);
    expect(aged.page.map(m => m.id)).toEqual([agedReply.id]);
    expect(f.store.write).toHaveBeenCalledTimes(1);
  });

  it('refreshes open thread root replyCount and reactions via list query instead of single-message lookup', async () => {
    const f = fixture();
    const cache = createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store, current: () => true, newGeneration: () => 'gen', coalesceWrites: true });
    const initialRoot = f.message('10');
    const reply = { ...f.message('11'), threadRootId: initialRoot.id };
    const updatedReactions = [{ emoji: '🔥', count: 1, me: true }];
    let currentReplyCount = 0;
    const routes: string[] = [];
    f.api.mockImplementation(async route => {
      routes.push(route);
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [], cursor: '9' };
      if (route.endsWith('/messages?limit=100')) return [{ ...initialRoot, replyCount: currentReplyCount, reactions: [] }];
      if (route.includes('limit=1&before=11')) return [{ ...initialRoot, replyCount: currentReplyCount, reactions: [] }];
      if (route.includes(`threadRootId=${initialRoot.id}&limit=50`)) return currentReplyCount > 0 ? [reply] : [];
      if (route.endsWith(`/messages/${initialRoot.id}`)) return { ...initialRoot };
      throw new Error(`Unexpected route: ${route}`);
    });
    await cache.snapshot('room');
    await cache.receive('room', { cursor: '10', changes: [{ type: 'message.created', data: { message: initialRoot } }] }, '9');
    await cache.page('room', new URLSearchParams('limit=100'));
    await cache.thread('room', initialRoot.id, new URLSearchParams(`threadRootId=${initialRoot.id}&limit=50`));

    currentReplyCount = 1;
    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: reply } }] }, '10');
    routes.length = 0;
    const afterReply = await cache.thread('room', initialRoot.id, new URLSearchParams(`threadRootId=${initialRoot.id}&limit=50`));
    expect(afterReply.root.replyCount).toBe(1);
    expect(afterReply.page.map(m => m.id)).toEqual([reply.id]);
    expect(routes).toEqual(['/conversations/room/messages?limit=1&before=11']);
    const mainPageAfterReply = await cache.page('room', new URLSearchParams('limit=100'));
    expect(mainPageAfterReply.find(m => m.id === initialRoot.id)?.replyCount).toBe(1);
    expect(cache.committedSnapshot('room')?.messages.find(m => m.id === initialRoot.id)?.replyCount).toBe(1);

    const olderRoot = { ...f.message('2'), replyCount: 1 };
    const olderReply = { ...f.message('3'), threadRootId: olderRoot.id };
    let olderReactions: Array<{ emoji: string; count: number; me: boolean }> = [];
    f.api.mockImplementation(async route => {
      routes.push(route);
      if (route.endsWith('/messages?limit=100&before=10')) return [{ ...olderRoot, reactions: olderReactions }];
      if (route.includes('limit=1&before=3')) return [{ ...olderRoot, reactions: olderReactions }];
      if (route.includes(`threadRootId=${olderRoot.id}&limit=50`)) return [olderReply];
      if (route.endsWith(`/messages/${olderRoot.id}`)) return { ...olderRoot };
      throw new Error(`Unexpected route: ${route}`);
    });
    await cache.page('room', new URLSearchParams('limit=100&before=10'));
    await cache.thread('room', olderRoot.id, new URLSearchParams(`threadRootId=${olderRoot.id}&limit=50`));

    olderReactions = updatedReactions;
    await cache.receive('room', { cursor: '12', changes: [{ type: 'reaction.changed', data: { message: olderRoot } }] }, '11');
    routes.length = 0;
    const afterReaction = await cache.thread('room', olderRoot.id, new URLSearchParams(`threadRootId=${olderRoot.id}&limit=50`));
    expect(afterReaction.root.reactions).toEqual(updatedReactions);
    expect(routes).toEqual(['/conversations/room/messages?limit=1&before=3']);
    const olderPageAfterReaction = await cache.page('room', new URLSearchParams('limit=100&before=10'));
    expect(olderPageAfterReaction.find(m => m.id === olderRoot.id)?.reactions).toEqual(updatedReactions);

    const freshSnapshotMessage = f.message('13');
    await cache.receive('room', { cursor: '13', changes: [{ type: 'reaction.changed', data: { message: olderRoot } }] }, '12');
    routes.length = 0;
    f.api.mockImplementation(async route => {
      routes.push(route);
      if (route.includes('limit=1&before=3')) return [f.message('1')];
      if (route.endsWith('/snapshot')) return { room: { id: 'room', kind: 'group' }, messages: [freshSnapshotMessage], cursor: '13' };
      if (route.endsWith(`/messages/${olderRoot.id}`)) return { ...olderRoot };
      if (route.includes(`threadRootId=${olderRoot.id}&limit=50`)) return [olderReply];
      throw new Error(`Unexpected route: ${route}`);
    });
    const recovered = await cache.thread('room', olderRoot.id, new URLSearchParams(`threadRootId=${olderRoot.id}&limit=50`));
    expect(recovered.root.id).toBe(olderRoot.id);
    expect(recovered.page.map(m => m.id)).toEqual([olderReply.id]);
    expect(routes).toEqual([
      '/conversations/room/messages?limit=1&before=3',
      '/conversations/room/snapshot',
      `/conversations/room/messages/${olderRoot.id}`,
      `/conversations/room/messages?threadRootId=${olderRoot.id}&limit=50`,
    ]);
  });

  it('retains cached topic pages when an existing peer leaves or changes role while reader membership stays unchanged', async () => {
    const f = fixture();
    const cache = f.open('self');
    const reader = { id: 'self', state: 'joined', accessRevision: 1 };
    const peer = { id: 'peer', state: 'joined' };
    const snapshot = { room: { id: 'room', kind: 'group' }, messages: [], members: [reader, peer], cursor: '10' };
    f.api.mockResolvedValueOnce(snapshot);
    const initial = await cache.snapshot('room');
    const topicPage = new URLSearchParams('threadRootId=root&limit=50');
    const replies = await cache.page('room', topicPage);
    const afterLeave = [reader, { id: 'peer', state: 'left' }];
    f.api.mockResolvedValueOnce({ ...snapshot, members: afterLeave, cursor: '11' });
    await cache.receive('room', { cursor: '11', changes: [{ type: 'membership.changed', entityId: 'peer' }] }, '10');
    expect(cache.committedSnapshot('room')).toMatchObject({ members: afterLeave, cacheGeneration: initial.cacheGeneration });
    f.api.mockClear();
    expect(await cache.page('room', topicPage)).toEqual(replies);
    expect(f.api).not.toHaveBeenCalled();

    f.api.mockResolvedValueOnce({ ...snapshot, members: [{ ...reader, accessRevision: 2 }, { id: 'peer', state: 'left' }], cursor: '12' });
    await cache.receive('room', { cursor: '12', changes: [{ type: 'membership.changed', entityId: 'peer' }] }, '11');
    expect(cache.committedSnapshot('room')).toBeUndefined();
  });

  it('serves cachedThread synchronously from snapshot-covered or paged state without API or disk calls', async () => {
    const f = fixture();
    const cache = createChatHistory({ api: f.api as <T>(route: string) => Promise<T>, store: f.store, current: () => true, newGeneration: () => 'gen', coalesceWrites: true });
    const root = { ...f.message('10'), replyCount: 1 };
    const reply = { ...f.message('11'), threadRootId: root.id };
    const missingQuery = new URLSearchParams('threadRootId=missing&limit=50');
    expect(cache.cachedThread('room', 'missing', missingQuery)).toBeUndefined();
    f.api.mockResolvedValueOnce({ room: { id: 'room', kind: 'group' }, messages: [reply, root], cursor: '11' });
    await cache.snapshot('room');
    f.api.mockClear();
    const readSpy = vi.spyOn(f.store, 'read');
    (f.store.write as ReturnType<typeof vi.fn>).mockClear();
    const hit = cache.cachedThread('room', root.id, new URLSearchParams(`threadRootId=${root.id}&limit=50`));
    expect(hit?.root.id).toBe(root.id);
    expect(hit?.page.map(m => m.id)).toEqual([reply.id]);
    expect(cache.cachedThread('room', 'missing', missingQuery)).toBeUndefined();
    expect(f.api).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
    expect(f.store.write).not.toHaveBeenCalled();
  });

  it('emits incremental write deltas for bootstrap, new messages, read receipts, unchanged metadata refreshes, and legacy page trimming', async () => {
    const f = fixture();
    const deltas: Array<ChatHistoryWriteDelta | undefined> = [];
    const store: ChatHistoryStore = {
      read: room => f.store.read(room),
      write: async (room, state, delta) => {
        deltas.push(delta ? structuredClone(delta) : undefined);
        await f.store.write(room, state, delta);
      },
    };
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store,
      current: () => true,
      newGeneration: () => 'gen-1',
      coalesceWrites: true,
      maxPages: 3,
      maxIdleMessages: 4,
    });
    f.api.mockResolvedValueOnce({ room: { id: 'room', kind: 'group' }, messages: [f.message('9')], reads: [], cursor: '10' });
    await cache.snapshot('room');
    expect(deltas.at(-1)).toEqual({ fullReplace: true, upsertedIds: [], removedIds: [] });
    expect(cache.cachedRooms()).toEqual(['room']);

    await cache.receive('room', { cursor: '11', changes: [{ type: 'message.created', data: { message: f.message('11') } }] }, '10');
    expect(deltas.at(-1)).toEqual({ fullReplace: false, upsertedIds: ['11'], removedIds: [] });

    await cache.readState('room', { threadRootId: null, readSeq: '11', following: false, muted: false, notificationScope: null });
    expect(deltas.at(-1)).toEqual({ fullReplace: false, upsertedIds: [], removedIds: [] });

    cache.invalidate('room', true);
    f.setBatch({ cursor: '11', changes: [] });
    f.api.mockImplementationOnce(async () => ({ cursor: '11', changes: [] }));
    f.api.mockImplementationOnce(async () => ({
      room: { id: 'room', kind: 'group' },
      messages: [f.message('11'), f.message('9')],
      reads: [{ thread_key: 'main', read_seq: '11' }],
      cursor: '11',
    }));
    await cache.snapshot('room');
    expect(deltas.at(-1)).toEqual({ fullReplace: false, upsertedIds: [], removedIds: [] });

    const oversized = f.disk.get('room')!;
    for (let seq = 1; seq <= 6; seq += 1) {
      oversized.messages[`old-${seq}`] = { ...f.message(String(seq)), id: `old-${seq}` };
      oversized.pages[`limit=1&before=${seq + 1}`] = [`old-${seq}`];
    }
    f.disk.set('room', oversized);
    const restarted = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store,
      current: () => true,
      newGeneration: () => 'gen-2',
      coalesceWrites: true,
      maxPages: 3,
    });
    deltas.length = 0;
    f.setBatch({ cursor: '11', changes: [] });
    await restarted.snapshot('room');
    expect(Object.keys(f.disk.get('room')!.pages)).toHaveLength(3);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.fullReplace).toBe(false);
    expect(deltas[0]?.upsertedIds).toEqual([]);
    expect(deltas[0]?.removedIds.sort()).toEqual(['old-1', 'old-2', 'old-3']);
  });

  it('releaseIdle evicts idle rooms while keeping retained and in-flight rooms and reloads evicted rooms from disk', async () => {
    const f = fixture();
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => 'gen-idle',
      coalesceWrites: true,
      maxIdleMessages: 4000,
    });
    f.api.mockResolvedValueOnce({ room: { id: 'room-active', kind: 'group' }, messages: [f.message('1')], reads: [], cursor: '1' });
    f.api.mockResolvedValueOnce({ room: { id: 'room-idle', kind: 'group' }, messages: [f.message('2')], reads: [], cursor: '2' });
    f.api.mockResolvedValueOnce({ room: { id: 'room-busy', kind: 'group' }, messages: [f.message('3')], reads: [], cursor: '3' });
    await cache.snapshot('room-active');
    await cache.snapshot('room-idle');
    await cache.snapshot('room-busy');
    expect(cache.cachedRooms().sort()).toEqual(['room-active', 'room-busy', 'room-idle']);

    let releasePending!: (value: unknown) => void;
    let markApiEntered!: () => void;
    const apiEntered = new Promise<void>(resolve => { markApiEntered = resolve; });
    f.api.mockImplementationOnce(() => new Promise(resolve => {
      releasePending = resolve;
      markApiEntered();
    }));
    const inFlight = cache.page('room-busy', new URLSearchParams('limit=20&before=3'));
    await apiEntered;

    expect(cache.releaseIdle(new Set(['room-active']))).toBe(1);
    expect(cache.cachedRooms().sort()).toEqual(['room-active', 'room-busy']);
    expect(cache.committedSnapshot('room-idle')).toBeUndefined();

    releasePending([f.message('1')]);
    await inFlight;
    expect(cache.cachedRooms().sort()).toEqual(['room-active', 'room-busy']);

    f.setBatch({ cursor: '2', changes: [] });
    const restored = await cache.snapshot('room-idle');
    expect(restored.messages.map(message => message.id)).toEqual(['2']);
  });

  it('hydrates top-level snapshot reactions onto snapshot-covered thread replies and clears removed reactions on refresh', async () => {
    const f = fixture();
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => 'gen-reactions',
      coalesceWrites: true,
    });
    const root = { ...f.message('8'), threadRootId: null };
    const reply = { ...f.message('9'), threadRootId: root.id };
    let snapshotReactions = [{ message_id: reply.id, emoji: '👍', count: 2, me: false }];
    let snapshotCursor = '10';
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) {
        return {
          room: { id: 'room', kind: 'group' },
          messages: [reply, root],
          reactions: snapshotReactions,
          cursor: snapshotCursor,
        };
      }
      if (route === '/conversations/room/messages?limit=100') {
        return [{ ...root, replyCount: 1, reactions: [] }];
      }
      if (route === `/conversations/room/messages?limit=1&before=10&threadRootId=${root.id}`) {
        return [{ ...reply, reactions: snapshotReactions }];
      }
      if (route.startsWith('/changes?')) {
        return { cursor: snapshotCursor, changes: [] };
      }
      throw new Error(`Unexpected route: ${route}`);
    });

    await cache.snapshot('room');
    await cache.page('room', new URLSearchParams('limit=100'));
    f.api.mockClear();

    const mobileReplies = await cache.page('room', new URLSearchParams(`limit=100&threadRootId=${root.id}`));
    expect(mobileReplies).toEqual([{ ...reply, reactions: [{ emoji: '👍', count: 2, me: false }] }]);
    expect(f.api).not.toHaveBeenCalled();

    const desktopThread = await cache.thread('room', root.id, new URLSearchParams(`threadRootId=${root.id}&limit=50`));
    expect(desktopThread.page).toEqual([{ ...reply, reactions: [{ emoji: '👍', count: 2, me: false }] }]);
    expect(f.api).not.toHaveBeenCalled();

    const cached = cache.cachedThread('room', root.id, new URLSearchParams(`threadRootId=${root.id}&limit=50`));
    expect(cached?.page).toEqual([{ ...reply, reactions: [{ emoji: '👍', count: 2, me: false }] }]);

    await cache.receive('room', { cursor: '11', changes: [{ type: 'reaction.changed', entityId: reply.id, data: { message: reply } }] }, '10');
    snapshotCursor = '11';
    snapshotReactions = [];
    f.api.mockClear();
    const refreshed = await cache.snapshot('room');
    expect(f.api.mock.calls.map(([route]) => route)).toEqual([`/conversations/room/messages?limit=1&before=10&threadRootId=${root.id}`]);
    expect(refreshed.messages.find(message => message.id === reply.id)?.reactions).toEqual([]);
  });

  it('hydrates top-level snapshot reactions on membership refresh and persisted restore without overwriting existing reactions', async () => {
    const f = fixture();
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => 'gen-join',
      readerId: 'self',
      coalesceWrites: true,
    });
    const root = { ...f.message('8'), threadRootId: null };
    const reply = { ...f.message('9'), threadRootId: root.id };
    const members = [{ id: 'self', state: 'joined' }, { id: 'other', state: 'joined' }];
    let snapshotCalls = 0;
    f.api.mockImplementation(async route => {
      if (route.endsWith('/snapshot')) {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return { room: { id: 'room', kind: 'group' }, members, messages: [reply, root], reactions: [], cursor: '10' };
        }
        return {
          room: { id: 'room', kind: 'group' },
          members: [...members, { id: 'newcomer', state: 'joined' }],
          messages: [reply, root],
          reactions: [{ message_id: reply.id, emoji: '🎉', count: 1, me: false }],
          cursor: '11',
        };
      }
      if (route.startsWith('/changes?')) return { cursor: '11', changes: [] };
      throw new Error(`Unexpected route: ${route}`);
    });

    await cache.snapshot('room');
    await cache.receive('room', { cursor: '11', changes: [{ type: 'membership.changed', entityId: 'newcomer' }] }, '10');
    expect(cache.committedSnapshot('room')?.messages.find(message => message.id === reply.id)?.reactions)
      .toEqual([{ emoji: '🎉', count: 1, me: false }]);

    const secondReply = { ...f.message('10'), threadRootId: root.id };
    const legacyState = structuredClone(f.disk.get('room')!);
    legacyState.snapshot.messages = [secondReply, reply, root];
    legacyState.snapshot.reactions = [
      { message_id: reply.id, emoji: '👀', count: 1, me: false },
      { message_id: secondReply.id, emoji: '👍', count: 1, me: false },
    ];
    delete legacyState.messages[reply.id]!.reactions;
    legacyState.messages[secondReply.id] = { ...secondReply, reactions: [{ emoji: '🔥', count: 3, me: true }] };
    f.disk.set('room', legacyState);

    const restarted = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => 'gen-restore',
      readerId: 'self',
      coalesceWrites: true,
    });
    const restored = await restarted.snapshot('room');
    expect(restored.messages.find(message => message.id === reply.id)?.reactions)
      .toEqual([{ emoji: '👀', count: 1, me: false }]);
    expect(restored.messages.find(message => message.id === secondReply.id)?.reactions)
      .toEqual([{ emoji: '🔥', count: 3, me: true }]);
  });

  it('skips catch-up /changes when metadataDirty and knownHead is not ahead of cached cursor, hydrates reactions, and falls back if snapshot advanced', async () => {
    const f = fixture();
    const cache = createChatHistory({
      api: f.api as <T>(route: string) => Promise<T>,
      store: f.store,
      current: () => true,
      newGeneration: () => 'gen-known-head',
      coalesceWrites: true,
    });
    await cache.snapshot('room');
    f.api.mockClear();

    cache.invalidate('room', true);
    f.api.mockResolvedValueOnce({
      room: { id: 'room', kind: 'group', name: 'Renamed' },
      messages: [f.message('10')],
      reactions: [{ message_id: '10', emoji: '👍', count: 1, me: true }],
      reads: [{ thread_key: 'main', read_seq: '10' }],
      cursor: '10',
    });
    const refreshed = await cache.snapshot('room', '10');
    expect(refreshed.room).toMatchObject({ id: 'room', name: 'Renamed' });
    expect(refreshed.messages[0]?.reactions).toEqual([{ emoji: '👍', count: 1, me: true }]);
    expect(f.api.mock.calls.map(([route]) => route)).toEqual(['/conversations/room/snapshot']);

    f.api.mockClear();
    cache.invalidate('room', true);
    f.api.mockImplementation(async (route: string) => {
      if (route === '/conversations/room/snapshot') {
        return {
          room: { id: 'room', kind: 'group', name: 'Advanced' },
          messages: [f.message('11'), f.message('10')],
          reads: [{ thread_key: 'main', read_seq: '10' }],
          cursor: '11',
        };
      }
      if (route.startsWith('/changes?')) {
        return {
          cursor: '11',
          head: '11',
          changes: [{ cursor: '11', type: 'message.created', data: { message: f.message('11') } }],
          hasMore: false,
        };
      }
      throw new Error(`unexpected ${route}`);
    });
    const caughtUp = await cache.snapshot('room', '10');
    expect(caughtUp.cursor).toBe('11');
    expect(f.api.mock.calls.some(([route]) => String(route).startsWith('/changes?scope=conversation:room'))).toBe(true);
  });
});
