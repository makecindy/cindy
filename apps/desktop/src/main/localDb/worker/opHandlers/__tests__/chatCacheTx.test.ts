import Database from 'better-sqlite3';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tx } from '../tx.js';
import type { ChatCacheTransaction } from '../chatCacheTx.js';
import { createDbClient, type DbClient } from '../../../client/DbClient.js';
import { createMigratedSmokeDb } from '../../../__tests__/dbWorkerTestUtils.js';
import {
  createSqliteChatHistoryStore,
  pruneSqliteChatHistoryCache,
} from '../../../../maker-ipc/chatHistoryStore.js';
import {
  createChatHistory,
  type ChatHistoryMessage,
  type ChatHistoryState,
  type ChatHistoryStore,
} from '@cindy/maker-shared/chat-history';

let db: Database.Database;
let client: DbClient;
let txCalls: ChatCacheTransaction[];
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync(new URL('../../../../../../drizzle/0133_chat_history_cache.sql', import.meta.url), 'utf8'));
  txCalls = [];
  client = {
    tx: async (name: string, args: unknown) => {
      if (name === 'chatCache.execute') txCalls.push(args as ChatCacheTransaction);
      return tx(db, { name, args });
    },
  } as DbClient;
});
afterEach(() => db.close());

const state = (cursor = '10', deleted = false): ChatHistoryState => ({
  generation: 'one',
  cursor,
  metadataDirty: false,
  snapshot: { room: { id: 'room' }, cursor, messages: [] },
  pages: { 'limit=100': ['m'] },
  messages: { m: { id: 'm', seq: '1', revision: deleted ? 2 : 1, deleted } },
});

const store = (
  endpoint = 'https://chat.example',
  human = 'human',
  reader = human,
  current = () => true,
  now?: () => number,
) => createSqliteChatHistoryStore(client, endpoint, human, reader, current, now);

const coldHistory = (cache: ChatHistoryStore) => createChatHistory({
  store: cache, current: () => true, newGeneration: () => 'unused', api: async () => { throw new Error('unexpected network read'); },
});

it('clears a cold room by version without loading messages or writing to an empty cache', async () => {
  await store().write('room', state());
  db.prepare('UPDATE chat_cache_messages SET payload=?').run('invalid JSON');
  txCalls.length = 0;
  const cold = coldHistory(store());
  await cold.clear('room', () => true);
  await cold.clear('room', () => true);
  expect(txCalls).toEqual([
    expect.objectContaining({ action: 'readVersion' }),
    expect.objectContaining({ action: 'write', version: 1, generation: 'one', state: null }),
    expect.objectContaining({ action: 'readVersion' }),
  ]);
  expect(await store().read('room')).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS n FROM chat_cache_messages').get()).toEqual({ n: 0 });
});

it('does not retry a detached clear against a newly created generation with the same version', async () => {
  const writer = store();
  await writer.write('room', state());
  const cache = store();
  const replacement = { ...state('30'), generation: 'rebuilt' };
  const cold = coldHistory({
    ...cache,
    prepareClear: async room => {
      const exists = await cache.prepareClear!(room);
      await writer.write(room, null);
      await writer.write(room, replacement);
      return exists;
    },
  });
  await expect(cold.clear('room', () => true)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toEqual(replacement);
});

it('rolls back cursor, page coverage and tombstone together, then survives a new store instance', async () => {
  const cache = store(); await cache.read('room'); await cache.write('room', state());
  db.exec("CREATE TRIGGER fail_chat_write BEFORE UPDATE ON chat_cache_messages BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  await expect(cache.write('room', state('11', true))).rejects.toThrow('disk full');
  expect(await store().read('room')).toEqual(state());
  db.exec('DROP TRIGGER fail_chat_write');
  await cache.write('room', state('11', true));
  expect(await store().read('room')).toEqual(state('11', true));
});

it('partitions server, verified owner and acting reader, and refuses late owner writes', async () => {
  const cache = store(); await cache.read('room'); await cache.write('room', state());
  for (const other of [store('https://other.example'), store(undefined, 'other-human'), store(undefined, undefined, 'bot')])
    expect(await other.read('room')).toBeUndefined();
  let current = true; const captured = store(undefined, undefined, undefined, () => current);
  await captured.read('room'); current = false;
  await expect(captured.write('room', state('20'))).rejects.toThrow('OWNER_CHANGED');
  expect(await cache.read('room')).toEqual(state());
});

it('refuses to overwrite another instance’s newer cursor and evicts revoked data', async () => {
  const first = store(), second = store();
  await first.read('room'); await second.read('room');
  await first.write('room', state('20', true));
  await expect(second.write('room', null)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  await expect(second.write('room', state())).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await second.read('room')).toEqual(state('20', true));
  await second.write('room', null);
  await second.write('room', { ...state('30', true), generation: 'rebuilt' });
  await expect(first.write('room', null)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  await expect(first.write('room', state('21'))).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await second.read('room')).toMatchObject({ cursor: '30', generation: 'rebuilt' });
  await second.write('room', null);
  expect(await first.read('room')).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS n FROM chat_cache_messages').get()).toEqual({ n: 0 });
});

it('persists single-message and read-receipt updates via writeDelta without sending or reading unchanged room rows', async () => {
  const seededMessages: Record<string, ChatHistoryMessage> = {};
  const seededPages: Record<string, string[]> = {};
  for (let p = 0; p < 20; p += 1) {
    const ids: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const seq = p * 100 + i + 1;
      const id = `msg-${seq}`;
      seededMessages[id] = { id, seq: String(seq), revision: 1 };
      ids.unshift(id);
    }
    const maxSeq = (p + 1) * 100;
    seededPages[p === 19 ? 'limit=100' : `limit=100&before=${maxSeq + 1}`] = ids;
  }
  const initial: ChatHistoryState = {
    generation: 'gen-seed',
    cursor: '2000',
    metadataDirty: false,
    mainPageVersion: 1,
    staleAggregates: [],
    snapshot: {
      room: { id: 'room', kind: 'group' },
      cursor: '2000',
      messages: [seededMessages['msg-2000']!],
      reads: [{ thread_key: 'main', read_seq: '1999' }],
    },
    pages: seededPages,
    messages: seededMessages,
  };
  const seedStore = store();
  await seedStore.read('room');
  await seedStore.write('room', initial);

  txCalls.length = 0;
  const api = vi.fn(async () => ({ cursor: '2000', changes: [] }));
  const history = createChatHistory({
    api: api as <T>(route: string) => Promise<T>,
    store: store(),
    current: () => true,
    newGeneration: () => 'gen-next',
    coalesceWrites: true,
    maxPages: 20,
  });

  await history.receive('room', {
    cursor: '2001',
    changes: [{ type: 'message.created', data: { message: { id: 'msg-2001', seq: '2001', revision: 1 } } }],
  }, '2000');

  const deltaWrite = txCalls.find(call => call.action === 'writeDelta');
  expect(deltaWrite).toBeDefined();
  if (deltaWrite?.action === 'writeDelta') {
    expect(deltaWrite.upserted.map(entry => entry.id)).toEqual(['msg-2001']);
    expect(deltaWrite.removed).toHaveLength(100);
    expect(deltaWrite.removed).toContain('msg-1');
    expect(deltaWrite.removed).toContain('msg-100');
  }

  txCalls.length = 0;
  await history.receive('room', {
    cursor: '2002',
    changes: [{ type: 'message.created', data: { message: { id: 'msg-2002', seq: '2002', revision: 1 } } }],
  }, '2001');
  const secondDeltaWrite = txCalls.find(call => call.action === 'writeDelta');
  expect(secondDeltaWrite).toBeDefined();
  if (secondDeltaWrite?.action === 'writeDelta') {
    expect(secondDeltaWrite.upserted.map(entry => entry.id)).toEqual(['msg-2002']);
    expect(secondDeltaWrite.removed).toHaveLength(100);
  }

  txCalls.length = 0;
  await history.readState('room', {
    threadRootId: null,
    readSeq: '2002',
    following: false,
    muted: false,
    notificationScope: null,
  }, true);
  const readReceiptWrite = txCalls.find(call => call.action === 'writeDelta');
  expect(readReceiptWrite).toBeDefined();
  if (readReceiptWrite?.action === 'writeDelta') {
    expect(readReceiptWrite.upserted).toEqual([]);
    expect(readReceiptWrite.removed).toEqual([]);
  }

  const restored = await store().read('room');
  expect(restored?.cursor).toBe('2002');
  expect(restored?.messages['msg-2002']).toEqual({ id: 'msg-2002', seq: '2002', revision: 1 });
  expect(restored?.messages['msg-1']).toBeUndefined();
  expect(Object.keys(restored?.pages ?? {})).toHaveLength(20);
  expect('_cachedAt' in (restored as unknown as Record<string, unknown>)).toBe(false);
});

it('rolls back writeDelta atomically on SQLite failure and detects concurrent CAS conflicts', async () => {
  const first = store();
  const second = store();
  await first.read('room');
  await first.write('room', state('10', false));
  await second.read('room');

  db.exec("CREATE TRIGGER fail_delta_update BEFORE UPDATE ON chat_cache_messages BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  await expect(first.write('room', state('11', true), {
    fullReplace: false,
    upsertedIds: ['m'],
    removedIds: [],
  })).rejects.toThrow('disk full');
  expect(await store().read('room')).toEqual(state('10', false));
  db.exec('DROP TRIGGER fail_delta_update');

  await first.write('room', state('11', true), {
    fullReplace: false,
    upsertedIds: ['m'],
    removedIds: [],
  });
  await expect(second.write('room', state('12', false), {
    fullReplace: false,
    upsertedIds: ['m'],
    removedIds: [],
  })).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toEqual(state('11', true));
});

it('prunes stale namespaces, LRU overflow rooms, and huge legacy rooms in bounded chunks while respecting protected rooms and owner fencing', async () => {
  const endpoint = 'https://chat.example';
  const makeRoomState = (roomId: string, count: number): ChatHistoryState => {
    const messages: Record<string, ChatHistoryMessage> = {};
    const ids: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      const id = `${roomId}-m-${i}`;
      messages[id] = { id, seq: String(i), revision: 1 };
      ids.push(id);
    }
    return {
      generation: `g-${roomId}`,
      cursor: String(count),
      metadataDirty: false,
      snapshot: { room: { id: roomId }, cursor: String(count), messages: [] },
      pages: { 'limit=100': ids },
      messages,
    };
  };

  let clock = 1_000;
  const staleStore = store('https://old.example', 'human', 'human', () => true, () => clock);
  await staleStore.read('orphan-room');
  await staleStore.write('orphan-room', makeRoomState('orphan-room', 5));

  clock = 25_000;
  const freshOtherStore = store('https://recent-other.example', 'human', 'human', () => true, () => clock);
  await freshOtherStore.read('fresh-other');
  await freshOtherStore.write('fresh-other', makeRoomState('fresh-other', 3));

  clock = 10_000;
  const activeStore = store(endpoint, 'human', 'human', () => true, () => clock);
  await activeStore.read('protected-oldest');
  await activeStore.write('protected-oldest', makeRoomState('protected-oldest', 4));

  clock = 20_000;
  await activeStore.read('huge-legacy');
  await activeStore.write('huge-legacy', makeRoomState('huge-legacy', 2_600));

  clock = 30_000;
  await activeStore.read('newest-active');
  await activeStore.write('newest-active', makeRoomState('newest-active', 10));

  const outcome = await pruneSqliteChatHistoryCache(client, {
    endpoint,
    humanActorId: 'human',
    activeReaderIds: ['human'],
    protectedRooms: [{ readerActorId: 'human', roomId: 'protected-oldest' }],
    current: () => true,
    now: () => 100_000,
    staleNamespaceTtlMs: 98_500,
    maxRooms: 3,
    maxMessages: 100,
    maxDeleteRowsPerBatch: 500,
  });

  expect(outcome.completed).toBe(true);
  expect(outcome.evictedRooms).toBe(2);
  expect(outcome.deletedMessages).toBe(2_605);
  expect(outcome.batches).toBeGreaterThanOrEqual(6);

  expect(await staleStore.read('orphan-room')).toBeUndefined();
  expect(await activeStore.read('huge-legacy')).toBeUndefined();
  expect(await freshOtherStore.read('fresh-other')).toBeDefined();
  expect(await activeStore.read('protected-oldest')).toBeDefined();
  expect(await activeStore.read('newest-active')).toBeDefined();
  expect(db.prepare('SELECT count(*) AS n FROM chat_cache_messages').get()).toEqual({ n: 17 });

  let stillCurrent = true;
  await activeStore.read('abort-target');
  await activeStore.write('abort-target', makeRoomState('abort-target', 1_200));
  const abortedClient = {
    tx: async (name: string, args: unknown) => {
      const res = tx(db, { name, args });
      stillCurrent = false;
      return res;
    },
  } as DbClient;
  const partial = await pruneSqliteChatHistoryCache(abortedClient, {
    endpoint,
    humanActorId: 'human',
    activeReaderIds: ['human'],
    protectedRooms: [
      { readerActorId: 'human', roomId: 'protected-oldest' },
      { readerActorId: 'human', roomId: 'newest-active' },
    ],
    current: () => stillCurrent,
    maxRooms: 2,
    maxMessages: 100,
    maxDeleteRowsPerBatch: 500,
  });
  expect(partial.completed).toBe(false);
  expect(partial.batches).toBe(1);
  expect(await store(endpoint, 'human', 'human').read('abort-target')).toBeUndefined();

  const reopened = store(endpoint, 'human', 'human');
  await reopened.read('abort-target');
  await reopened.write('abort-target', makeRoomState('abort-target', 2));
  const restored = await store(endpoint, 'human', 'human').read('abort-target');
  expect(Object.keys(restored?.messages ?? {})).toHaveLength(2);

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT r.namespace,
           r.room_id,
           (SELECT COUNT(*) FROM chat_cache_messages m WHERE m.namespace = r.namespace AND m.room_id = r.room_id) AS n
      FROM chat_cache_rooms r
  `).all() as Array<{ detail: string }>;
  expect(plan.some(row => /COVERING INDEX.*chat_cache_messages/i.test(row.detail))).toBe(true);

  const orphanPlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT m.rowid
      FROM chat_cache_messages m
      LEFT JOIN chat_cache_rooms r
        ON r.namespace = m.namespace AND r.room_id = m.room_id
     WHERE r.room_id IS NULL
     LIMIT 500
  `).all() as Array<{ detail: string }>;
  expect(orphanPlan.some(row => /COVERING INDEX.*chat_cache_messages/i.test(row.detail))).toBe(true);
  expect(orphanPlan.some(row => /COVERING INDEX.*chat_cache_rooms/i.test(row.detail))).toBe(true);
});

it('keeps writeDelta O(delta) latency under budget on a 5,000-message room', async () => {
  const bigMessages: Record<string, ChatHistoryMessage> = {};
  const pages: Record<string, string[]> = {};
  for (let p = 0; p < 50; p += 1) {
    const ids: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const seq = p * 100 + i + 1;
      const id = `m-${seq}`;
      bigMessages[id] = { id, seq: String(seq), revision: 1 };
      ids.unshift(id);
    }
    pages[p === 49 ? 'limit=100' : `limit=100&before=${(p + 1) * 100 + 1}`] = ids;
  }
  const initial: ChatHistoryState = {
    generation: 'gen-5k',
    cursor: '5000',
    metadataDirty: false,
    mainPageVersion: 1,
    snapshot: { room: { id: 'big-room' }, cursor: '5000', messages: [bigMessages['m-5000']!] },
    pages,
    messages: bigMessages,
  };
  const cache = store();
  await cache.read('big-room');
  await cache.write('big-room', initial);

  const updatedState: ChatHistoryState = {
    ...initial,
    cursor: '5001',
    messages: { ...initial.messages, 'm-5001': { id: 'm-5001', seq: '5001', revision: 1 } },
  };
  const started = performance.now();
  await cache.write('big-room', updatedState, {
    fullReplace: false,
    upsertedIds: ['m-5001'],
    removedIds: [],
  });
  const elapsedMs = performance.now() - started;
  expect(elapsedMs).toBeLessThan(100);
  expect(db.prepare('SELECT count(*) AS n FROM chat_cache_messages WHERE room_id = ?').get('big-room')).toEqual({ n: 5001 });
});

it('executes chatCache.execute write, writeDelta, read, and prune in inline DB worker mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-chat-cache-inline-'));
  const drizzleDir = path.join(dir, 'drizzle');
  fs.mkdirSync(drizzleDir);
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const dbPath = path.join(dir, 'inline.db');
  createMigratedSmokeDb(dbPath);
  const seed = new Database(dbPath);
  try {
    seed.exec(readFileSync(new URL('../../../../../../drizzle/0133_chat_history_cache.sql', import.meta.url), 'utf8'));
  } finally {
    seed.close();
  }

  const inlineClient = await createDbClient({
    dbPath,
    drizzleDir,
    useInlineWorker: true,
    betterSqliteModulePath: require.resolve('better-sqlite3'),
  });
  try {
    const inlineStore = createSqliteChatHistoryStore(inlineClient, 'https://chat.example', 'human', 'human', () => true, () => 1_000);
    await inlineStore.read('room-inline');
    await inlineStore.write('room-inline', state('10', false));
    await inlineStore.write('room-inline', state('11', true), {
      fullReplace: false,
      upsertedIds: ['m'],
      removedIds: [],
    });
    expect(await inlineStore.read('room-inline')).toEqual(state('11', true));

    const pruned = await pruneSqliteChatHistoryCache(inlineClient, {
      endpoint: 'https://chat.example',
      humanActorId: 'human',
      activeReaderIds: ['human'],
      protectedRooms: [],
      current: () => true,
      now: () => 2_000,
      maxRooms: 0,
      maxMessages: 0,
    });
    expect(pruned.completed).toBe(true);
    expect(pruned.evictedRooms).toBe(1);
    expect(await inlineStore.read('room-inline')).toBeUndefined();
  } finally {
    await inlineClient.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
