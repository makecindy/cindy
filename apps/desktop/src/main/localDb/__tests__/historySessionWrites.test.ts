import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock('../client/current', () => ({
  getCurrentDbClientSnapshot: () => ({
    clientEpoch: 7,
    client: { query: async (sql: string, params: unknown[] = []) => h.db!.prepare(sql).all(...params) },
  }),
  getDbClient: () => { throw new Error('not used'); },
}));

import { installHistorySessionWriteCounters } from '../historySessionWrites';
import { historyHiddenEditRevision, readHistorySessionRevision } from '../ipc/localHistoryViewReader';

beforeEach(() => {
  const db = new Database(':memory:');
  db.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, updated_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content TEXT NOT NULL);
    INSERT INTO sessions VALUES ('a', NULL, 0), ('b', NULL, 0);
    INSERT INTO messages VALUES ('a1', 'a', 'kept');
  `);
  h.db = db;
});
afterEach(() => { h.db?.close(); h.db = null; });

it('moves a task revision only for writes to that task, and falls back without the counters', async () => {
  const db = h.db!;
  const fallback = await readHistorySessionRevision('a');
  db.exec("INSERT INTO messages VALUES ('b1', 'b', 'other task')");
  expect(await readHistorySessionRevision('a')).not.toBe(fallback);

  installHistorySessionWriteCounters(db);
  const before = await readHistorySessionRevision('a');
  db.exec(`
    INSERT INTO messages VALUES ('b2', 'b', 'other task');
    UPDATE messages SET content = 'edited' WHERE id = 'b1';
    UPDATE sessions SET cleared_at = 1 WHERE id = 'b';
    UPDATE sessions SET updated_at = 5 WHERE id = 'a';
  `);
  expect(await readHistorySessionRevision('a')).toBe(before);

  const changes = [
    "UPDATE messages SET content = 'kept!' WHERE id = 'a1'",
    "INSERT INTO messages VALUES ('a2', 'a', 'new')",
    "DELETE FROM messages WHERE id = 'a2'",
    "UPDATE sessions SET cleared_at = 2 WHERE id = 'a'",
    "UPDATE messages SET session_id = 'b' WHERE id = 'a1'",
  ];
  let previous = before;
  for (const sql of changes) {
    db.exec(sql);
    const next = await readHistorySessionRevision('a');
    expect(next, sql).not.toBe(previous);
    previous = next;
  }

  db.exec('PRAGMA temp_store = FILE');
  const dropped = await readHistorySessionRevision('a');
  db.exec("INSERT INTO messages VALUES ('b3', 'b', 'other task')");
  expect(await readHistorySessionRevision('a')).not.toBe(dropped);
});

it('separates edits the outline cannot see from ordinary writes in the same task', async () => {
  const db = h.db!;
  const hidden = async () => historyHiddenEditRevision(await readHistorySessionRevision('a'));
  expect(await hidden()).toBeUndefined();
  installHistorySessionWriteCounters(db);
  const tail = 'x'.repeat(96);
  db.prepare("INSERT INTO messages VALUES ('long', 'a', ?)").run(`old ${tail}`);
  const initial = await hidden();
  expect(initial).toBeDefined();
  const edit = (id: string, content: string) => db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, id);
  edit('long', `old ${tail}`);
  edit('long', `older ${tail}`);
  edit('a1', 'KEPT');
  db.exec("INSERT INTO messages VALUES ('a2', 'a', 'new'); DELETE FROM messages WHERE id = 'a2'");
  expect(await hidden()).toBe(initial);
  edit('long', `newer ${tail}`);
  const edited = await hidden();
  expect(edited).not.toBe(initial);
  edit('long', `改过的内容。${tail}`);
  expect(await hidden()).not.toBe(edited);
});
