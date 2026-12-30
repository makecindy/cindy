import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { messages, sessions } from '../../localDb/schema.js';
import { refreshMediaUserTurnCost } from '../mediaTurnCost.js';

function createDb(): { sqlite: Database.Database; client: DbClient } {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages] as SQLiteTable[]) {
    const config = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map((column) =>
      `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
    ).join(', ')})`);
  }
  const client = {
    drizzle: drizzle(sqlite),
    query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params),
    exec: async (sql: string, params: unknown[] = [], preSend?: () => void) => {
      preSend?.();
      return sqlite.prepare(sql).run(...params);
    },
  } as unknown as DbClient;
  return { sqlite, client };
}

describe('refreshMediaUserTurnCost', () => {
  let sqlite: Database.Database | null = null;
  afterEach(() => {
    sqlite?.close();
    sqlite = null;
  });

  it('anchors asynchronous media settlements to the real reply rather than a trailing compactBoundary marker', async () => {
    const setup = createDb();
    sqlite = setup.sqlite;
    sqlite.prepare(
      `INSERT INTO sessions (id, title, agent_kind, source, status, created_at, updated_at)
       VALUES ('s1', 'Media task', 'cc', 'desktop', 'active', 1000, 1000)`,
    ).run();
    const insert = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
       VALUES (?, ?, 's1', ?, ?, ?, ?)`,
    );
    insert.run(
      'm-user',
      'u1',
      'user',
      JSON.stringify('Generate a clip'),
      JSON.stringify({
        mediaCosts: [{ amount: 3.5, currency: 'CNY', approximate: false, kind: 'actual-cost' }],
      }),
      1010,
    );
    insert.run(
      'm-reply',
      'reply-1',
      'assistant',
      JSON.stringify('Here is the generated video.'),
      JSON.stringify({
        turnCost: { amount: 0.5, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnCompleted: true,
      }),
      1020,
    );
    insert.run(
      'm-compact',
      'compact:b-1',
      'assistant',
      JSON.stringify(''),
      JSON.stringify({
        compactBoundary: { trigger: 'auto', preTokens: 524080, postTokens: 58565 },
      }),
      1030,
    );

    const payload = await refreshMediaUserTurnCost(setup.client, 's1', 'u1');
    expect(payload).toMatchObject({
      sessionId: 's1',
      clientId: 'reply-1',
      userTurnMoney: { amount: 4, currency: 'CNY' },
    });

    const replyRow = sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id = ?').get('reply-1') as { agent_meta: string };
    const compactRow = sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id = ?').get('compact:b-1') as { agent_meta: string };
    expect(JSON.parse(replyRow.agent_meta)).toMatchObject({
      userTurnCost: { amount: 4, currency: 'CNY' },
    });
    expect(JSON.parse(compactRow.agent_meta)).toEqual({
      compactBoundary: { trigger: 'auto', preTokens: 524080, postTokens: 58565 },
    });
  });
});
