import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { expect, it } from 'vitest';
import { createBetterSqliteDatabase } from '../betterSqliteFactory.js';
import { ensureDmThread, listDmThreads } from '../botDmThreadOperationsCore.js';
import { createDbClientForHandle } from '../client/createDbClientForHandle.js';
import * as schema from '../schema.js';

function fixture() {
  const raw = createBetterSqliteDatabase(':memory:');
  const store = drizzle(raw, { schema });
  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks, schema.botProfiles]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  for (const id of ['original', 'unrelated']) {
    store.insert(schema.sessions).values({
      id, title: id, source: 'bot', status: 'active', createdAt: 1, updatedAt: 1, clearedAt: 10,
    }).run();
    store.insert(schema.botSessionLinks).values({
      id, botId: 'bot', sessionId: id, role: 'thread', createdAt: 1, routeKey: `dm-thread:${id}:root:msg`,
    }).run();
  }
  store.insert(schema.messages).values({ id: 'root-message', clientId: 'root:msg', sessionId: 'original',
    createdAt: 11, role: 'user', content: JSON.stringify({ text: '' }) }).run();
  const client = createDbClientForHandle({ db: raw, drizzle: store });
  return {
    client, store,
    async close() { await client.dispose(); raw.close(); },
  };
}

it('counts only visible private replies after clear and flushes only the original root', async () => {
  const f = fixture();
  try {
    const add = (createdAt: number, agentMeta: object | null, sessionId = 'original') =>
      f.store.insert(schema.messages).values({
        id: String(createdAt), clientId: String(createdAt), createdAt, sessionId, role: 'assistant',
        content: '"answer"', agentMeta: agentMeta && JSON.stringify(agentMeta),
      }).run();
    add(10, { turnCompleted: true });
    add(11, { turnCompleted: true });
    add(12, { autoResume: true, turnCompleted: true });
    add(13, { samplingAttemptPending: { runtimeId: 'open' } });
    add(14, { failedSamplingAttempt: true });
    add(15, { assistantPhase: 'commentary' });
    add(16, null);
    add(17, { turnCompleted: true }, 'unrelated');
    const flushed: string[] = [];
    const list = (running: boolean) => listDmThreads({
      client: f.client, assertCurrent() {}, assertDeliveryCurrent() {},
      async flushAssistantSamplingMetadata(id, guard) {
        expect(guard).toBeUndefined();
        flushed.push(id);
        return true;
      },
      isTurnRunning: () => running,
    }, 'bot', 'original');
    const base = { sessionId: 'original', rootSessionId: 'original', rootClientId: 'root:msg', createdAt: 1 };
    expect(await list(true)).toEqual([{ ...base, replyCount: 1, lastReplyAt: 11, lastAssistantAt: 11 }]);
    expect(await list(false)).toEqual([{ ...base, replyCount: 2, lastReplyAt: 16, lastAssistantAt: 16 }]);
    expect(flushed).toEqual(['original', 'original']);
  } finally { await f.close(); }
});

it('reopens the original lane without preparing a model, workspace or second creation notification', async () => {
  const f = fixture();
  try {
    const repaired: string[] = [];
    const unexpected = () => { throw new Error('unexpected creation'); };
    const ensure = (rootClientId: string) => ensureDmThread({
      client: f.client, userDataDir: '', assertCurrent() {}, assertDeliveryCurrent() {},
      readPrimaryRoute: unexpected, syncBotLinkedLanePermissions: unexpected, onCreated: unexpected,
      async syncBotLanePermission(id) { repaired.push(id); },
    }, { botId: 'bot', rootSessionId: 'original', rootClientId });
    expect(await ensure('root:msg')).toEqual({ ok: true, sessionId: 'original', created: false });
    expect(await ensure('missing')).toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    expect(repaired).toEqual(['original']);
  } finally { await f.close(); }
});
