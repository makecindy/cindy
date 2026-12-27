import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { saveGroupRunDelivery } from '../../../desktop/src/main/scheduler-host/cindyGroupDeliveryStore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { readMessagesAroundClientId, readMessagesList } from './history.js';

const ROWS = 6_000;
type Cursor = { rowid: number; created_at: number };

test('history cursors read only the requested window of a long task', { timeout: 60_000 }, async t => {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-history-cursor-')));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(path.join(profileDir, 'app'));
  const layout = hostRuntimeLayout();
  const { db, drizzle: opened } = await openOwnerDatabase({ userDataDir: profileDir, ownerId: 'cursor-owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const statements: Array<{ query: string; params: unknown[] }> = [];
  const logged = drizzle(db, { logger: { logQuery: (query, params) => { statements.push({ query, params }); } } });
  const client: DbClient = Object.create(createDbClientForHandle({ db, drizzle: opened }), { drizzle: { value: logged } });
  setCurrentDbClient(client, 'cursor-owner');
  cleanup.after(() => {
    clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
    db.close();
  });
  const addSession = db.prepare("INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at, cleared_at) VALUES (?, 'task', 'active', 'desktop', 'cc', 1, 1, ?)");
  const addMessage = db.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, '\"text\"', ?, ?)");
  db.transaction(() => {
    for (const [task, clearedAt] of [['task', null], ['cleared', 1_100]] as const) {
      addSession.run(task, clearedAt);
      for (let index = 0; index < ROWS; index++) {
        addMessage.run(`${task}-${index}`, `${task}-c-${index}`, task, index % 30 ? 'tool_result' : 'user',
          1_000 + Math.floor(index / 7), index % 97 === 5 ? 1 : null);
      }
    }
  })();
  let visits = 0;
  db.function('count_visit', { deterministic: false }, () => { visits++; return 1; });
  const reference = (task: string, op: '<' | '>', cursor: Cursor, limit: number) => (db.prepare(
    `SELECT m.id FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.session_id = ? AND m.rewind_at IS NULL AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
       AND (m.created_at ${op} ? OR (m.created_at = ? AND m.rowid ${op} ?))
     ORDER BY m.created_at ${op === '<' ? 'DESC' : 'ASC'}, m.rowid ${op === '<' ? 'DESC' : 'ASC'} LIMIT ?`,
  ).all(task, cursor.created_at, cursor.created_at, cursor.rowid, limit) as Array<{ id: string }>).map(row => row.id);

  const assertBounded = (count: number) => {
    const reads = statements.filter(({ query }) => query.includes('from "messages"') && query.includes('order by'));
    assert.equal(reads.length, count);
    for (const { query, params } of reads) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{ detail: string }>)
        .map(({ detail }) => detail).join('\n');
      assert.doesNotMatch(plan, /MULTI-INDEX OR|TEMP B-TREE|SCAN messages/);
      assert.match(plan, /session_id=\? AND \(?created_at(,rowid\))?[<>]/);
      visits = 0;
      db.prepare(query.replace(' where ', ' where count_visit() and ')).all(...params);
      assert.ok(visits < 100, `${visits} rows visited: ${plan}`);
    }
  };

  for (const collected of [false, true]) {
    db.pragma('analysis_limit = 1000');
    if (collected) db.exec('ANALYZE');
    for (const index of [0, 350, 700, 706]) {
      const cursor = db.prepare('SELECT rowid, created_at FROM messages WHERE id = ?').get(`cleared-${index}`) as Cursor;
      statements.length = 0;
      assert.deepEqual((await readMessagesList('cleared', { limit: 9, after: `cleared-${index}` })).map(row => row.id),
        reference('cleared', '>', cursor, 9).reverse());
      assertBounded(1);
    }
    for (const task of ['task', 'cleared']) {
      for (const index of [3_000, 3_003, 3_006, 3_007, 720, ROWS - 1]) {
        const id = `${task}-${index}`;
        const cursor = db.prepare('SELECT rowid, created_at FROM messages WHERE id = ?').get(id) as Cursor;
        statements.length = 0;
        const older = reference(task, '<', cursor, 9);
        const newer = reference(task, '>', cursor, 9).reverse();
        assert.deepEqual((await readMessagesList(task, { limit: 9, before: id })).map(row => row.id), older);
        assert.deepEqual((await readMessagesList(task, { limit: 9, after: id })).map(row => row.id), newer);
        assert.deepEqual((await readMessagesAroundClientId(task, `${task}-c-${index}`, { radius: 9 })).map(row => row.id),
          [...older].reverse().concat(id, [...newer].reverse()));
        assertBounded(4);
      }
    }
  }
});

test('readMessagesList omits only confirmed silent group finals and refills both directions', { timeout: 60_000 }, async t => {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-history-silent-')));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(path.join(profileDir, 'app'));
  const layout = hostRuntimeLayout();
  const { db, drizzle: opened } = await openOwnerDatabase({ userDataDir: profileDir, ownerId: 'silent-owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db, drizzle: opened });
  setCurrentDbClient(client, 'silent-owner');
  cleanup.after(() => {
    clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
    db.close();
  });
  await saveGroupRunDelivery('quiet', { text: 'SILENT' }, () => {});

  db.prepare("INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at) VALUES ('task', 'task', 'active', 'desktop', 'cc', 1, 1)").run();
  const insert = db.prepare("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, 'task', ?, ?, ?, 1)");
  const meta = (runId: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'automation', runId }, ...extra });

  insert.run('input', 'input', 'user', '"NO_REPLY"', meta('quiet'));
  insert.run('code', 'code', 'assistant', '"`NO_REPLY`"', meta('quiet'));
  insert.run('ordinary', 'ordinary', 'assistant', '"NO_REPLY"', meta('ordinary'));
  insert.run('commentary', 'commentary', 'assistant', '"NO_REPLY"', meta('quiet', { assistantPhase: 'commentary' }));
  insert.run('failed-attempt', 'failed-attempt', 'assistant', '"NO_REPLY"', meta('quiet', { failedSamplingAttempt: true }));
  insert.run('subagent', 'subagent', 'assistant', '"NO_REPLY"', meta('quiet', { parentUuid: 'tool-1' }));
  for (let i = 0; i < 60; i++) {
    insert.run(`silent-${i}`, `silent-${i}`, 'assistant', ' NO_REPLY ', meta('quiet'));
  }
  insert.run('progress', 'progress', 'assistant', '"CI passed"', null);
  insert.run('final', 'final', 'assistant', '"NO_REPLY"', meta('quiet'));

  assert.deepEqual((await readMessagesList('task', { limit: 2 })).map(row => row.id), ['progress', 'subagent']);
  assert.deepEqual((await readMessagesList('task', { limit: 3, before: 'progress' })).map(row => row.id),
    ['subagent', 'failed-attempt', 'commentary']);
  assert.deepEqual((await readMessagesList('task', { limit: 2, after: 'subagent' })).map(row => row.id), ['progress']);
});
