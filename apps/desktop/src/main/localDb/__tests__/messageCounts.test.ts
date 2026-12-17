import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it } from 'vitest';
import { fetchMessageCounts } from '../messageCounts.js';
import * as schema from '../schema.js';

it.each([false, true])('counts active messages using the session index (analyzed: %s)', async (analyzed) => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY NOT NULL, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
        role TEXT NOT NULL, created_at INTEGER NOT NULL, rewind_at INTEGER);
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
      CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
      CREATE INDEX idx_messages_created_at ON messages(created_at, id);
      CREATE INDEX idx_messages_rewind_at ON messages(rewind_at);
      CREATE INDEX idx_messages_active_error_tail ON messages(session_id, created_at) WHERE role = 'error' AND rewind_at IS NULL;
      INSERT INTO messages VALUES ('a','1','first','user',1,NULL), ('b','2','first','tool_result',2,NULL),
        ('c','3','first','assistant',3,0), ('d','4','second','error',4,NULL), ('e','5','rewound','user',5,1);
      WITH RECURSIVE seq(value) AS (VALUES(1) UNION ALL SELECT value+1 FROM seq WHERE value<256)
        INSERT INTO messages SELECT 'id-'||value, 'extra', 'other-'||value, 'assistant', value, NULL FROM seq;
    `);
    if (analyzed) sqlite.exec('ANALYZE');
    const plans: string[] = [];
    const db = drizzle(sqlite, { schema, logger: { logQuery(query, params) {
      plans.push(sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
        .all(...params).map(row => row.detail).join('\n'));
    } } });
    expect(await fetchMessageCounts(db, [])).toEqual(new Map());
    expect(plans).toHaveLength(0);
    expect(await fetchMessageCounts(db, ['second', 'first', 'empty', 'rewound', 'first']))
      .toEqual(new Map([['first', 2], ['second', 1]]));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatch(/SEARCH messages USING INDEX (idx_messages_session_created|uniq_messages_session_client) \(session_id=\?\)/);
    expect(plans[0]).not.toMatch(/idx_messages_rewind_at|TEMP B-TREE/);
    for (const offset of [0, 128]) {
      const ids = Array.from({ length: 128 }, (_, index) => `other-${offset + index + 1}`);
      expect(await fetchMessageCounts(db, ids)).toEqual(new Map(ids.map(id => [id, 1])));
    }
  } finally {
    sqlite.close();
  }
});
