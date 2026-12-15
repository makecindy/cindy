import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tx } from '../tx.js';
import type { DbClient } from '../../../client/DbClient.js';
import { createSqliteChatHistoryStore } from '../../../../maker-ipc/chatHistoryStore.js';
import { createChatHistory, type ChatHistoryState, type ChatHistoryStore } from '@cindy/maker-shared/chat-history';

let db: Database.Database;
let client: DbClient;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync(new URL('../../../../../../drizzle/0133_chat_history_cache.sql', import.meta.url), 'utf8'));
  client = { tx: async (name: string, args: unknown) => tx(db, { name, args }) } as DbClient;
});
afterEach(() => db.close());
const state = (cursor = '10', deleted = false): ChatHistoryState => ({ generation: 'one', cursor, metadataDirty: false,
  snapshot: { room: { id: 'room' }, cursor, messages: [] }, pages: { 'limit=100': ['m'] },
  messages: { m: { id: 'm', seq: '1', revision: deleted ? 2 : 1, deleted } } });
const store = (endpoint = 'https://chat.example', human = 'human', reader = human, current = () => true) =>
  createSqliteChatHistoryStore(client, endpoint, human, reader, current);
const history = (cache: ChatHistoryStore) => createChatHistory({
  store: cache, current: () => true, newGeneration: () => 'unused', api: async () => { throw new Error('unexpected network read'); },
});

it('clears a cold room by version without loading messages or writing to an empty cache', async () => {
  await store().write('room', state());
  db.prepare('UPDATE chat_cache_messages SET payload=?').run('invalid JSON');
  const calls = vi.spyOn(client, 'tx');
  const cold = history(store());
  await cold.clear('room', () => true);
  await cold.clear('room', () => true);
  expect(calls.mock.calls.map(([, args]) => args)).toEqual([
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
  const cold = history({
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
