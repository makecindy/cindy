import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DeviceLinkError } from '@cindy/device-link';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createHostService } from '../service.mjs';
import { readMessagesAroundClientId } from './history.ts';

function historyFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-host-around-'));
  const filename = join(dir, 'history.db');
  const reader = new Database(filename);
  reader.pragma('journal_mode = WAL');
  const writer = new Database(filename);
  const client = createDbClientForHandle({ db: reader, drizzle: drizzle(reader) });
  t.after(() => {
    clearCurrentDbClient(client);
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  });

  reader.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
      tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    INSERT INTO sessions VALUES ('visible', NULL), ('other-session', NULL);
  `);
  const insert = reader.prepare(`
    INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, ?, ?, ?, 1000, ?)
  `);
  insert.run('z-before', 'c-before', 'visible', 'user', '"before"', null, null);
  insert.run('a-anchor', 'c-anchor', 'visible', 'assistant', '"anchor"', '{"turnCostUsd":1}', null);
  insert.run('m-other', 'c-anchor', 'other-session', 'assistant', '"other"', null, null);
  insert.run('b-rewound', 'c-rewound', 'visible', 'assistant', '"rewound"', null, 2000);
  insert.run('d-after', 'c-after', 'visible', 'assistant', '"after"', null, null);

  setCurrentDbClient(client, 'around-fixture');
  const invoke = createHostService({ messagesAroundClientId: readMessagesAroundClientId });
  return { reader, writer, around: (sessionId = 'visible', clientId = 'c-anchor', opts = { radius: 1 }) =>
    invoke('/api/messages/around-client-id', { sessionId, clientId, opts }) };
}

for (const change of ['clear', 'edit']) {
  test(`Host around-client-id remains a single snapshot during ${change}`, async t => {
    const { reader, writer, around } = historyFixture(t);
    let committed = false;
    let historyReads = 0;
    const prepare = reader.prepare.bind(reader);
    const commit = () => {
      committed = true;
      if (change === 'clear') writer.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(1000, 'visible');
      else writer.prepare('UPDATE messages SET content = ? WHERE session_id = ?').run(JSON.stringify('edited'), 'visible');
    };
    reader.prepare = sql => {
      if (/\bfrom\s+"?(?:messages|sessions)\b/i.test(sql)) historyReads += 1;
      if (committed || !/\bfrom\s+"?messages\b/i.test(sql)) return prepare(sql);
      if (change === 'clear') {
        commit();
        return prepare(sql);
      }
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = all(...args);
        commit();
        return rows;
      };
      return statement;
    };

    if (change === 'clear') {
      await assert.rejects(around(), error => error instanceof DeviceLinkError &&
        error.code === 'NOT_FOUND' && error.message === '[NOT_FOUND] Message 不存在');
    } else {
      const result = await around();
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.map(row => row.content), ['before', 'anchor', 'after']);
    }
    assert.equal(committed, true);
    assert.equal(historyReads, change === 'clear' ? 2 : 1);
  });
}

test('Host around-client-id preserves scoped selection, row order, raw costs and excerpt limits', async t => {
  const { around } = historyFixture(t);
  const result = await around();
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map(row => row.id), ['z-before', 'a-anchor', 'd-after']);
  assert.deepEqual(result.body.map(row => row.rowid), [1, 2, 5]);
  assert.deepEqual(result.body[1].agentMeta, { turnCostUsd: 1 });

  const excerpt = await around('visible', 'c-anchor', { radius: 0, contentCharLimit: 4 });
  assert.equal(excerpt.body.length, 1);
  assert.equal(excerpt.body[0].content, '…hor');
  assert.equal(excerpt.body[0].agentMeta.remoteContentTruncated, true);
  await assert.rejects(around('missing', 'c-anchor'), /\[NOT_FOUND\] Session 不存在/);
  await assert.rejects(around('visible', 'c-rewound'), error => error instanceof DeviceLinkError && error.code === 'NOT_FOUND');
  await assert.rejects(around('visible', 'c-anchor', { contentCharLimit: 0 }), /\[INVALID_PARAMS\]/);
});
