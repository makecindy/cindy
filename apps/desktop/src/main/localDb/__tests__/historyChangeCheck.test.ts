import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import type { DbClient } from '../client/DbClient';
import {
  hasConversationChanges,
  readTaskArchiveHumanRevision,
  readTaskArchiveHumanState,
} from '../historyChangeCheck';

let db: Database.Database;
afterEach(() => {
  clearCurrentDbClient();
  db?.close();
});
function openHistory() {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, pinned_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
    CREATE INDEX message_time ON messages(created_at);
    CREATE INDEX session_time ON messages(session_id, created_at);
    INSERT INTO sessions VALUES ('s', 'active', NULL);`);
  setCurrentDbClient(
    {
      queryOne: async (sql: string, params: unknown[]) => db.prepare(sql).get(...params),
    } as DbClient,
    'test-owner',
  );
}
it('ignores scheduled turns while retaining human replies, malformed origins and time boundaries', async () => {
  openHistory();
  const add = (id: string, role: string, at: number, meta: string | null = null) =>
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, NULL, ?)').run(id, 's', role, at, meta);
  expect(await hasConversationChanges(0, 100)).toBe(false);
  add(
    'automatic',
    'user',
    10,
    JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'test' } }),
  );
  add('automatic-answer', 'assistant', 11);
  expect(await hasConversationChanges(0, 100)).toBe(false);
  add('human', 'user', 20);
  add('human-answer', 'assistant', 21);
  expect(await hasConversationChanges(20, 21)).toBe(true);
  expect(await hasConversationChanges(21, 22)).toBe(true);
  expect(await hasConversationChanges(22, 100)).toBe(false);
  add('malformed', 'user', 30, '{');
  expect(await hasConversationChanges(30, 31)).toBe(true);
  db.exec("UPDATE messages SET rewind_at = 40 WHERE id = 'malformed'");
  expect(await hasConversationChanges(30, 31)).toBe(false);
  db.exec("UPDATE sessions SET status = 'deleted'");
  expect(await hasConversationChanges(20, 22)).toBe(false);
});

it('changes the archive revision for human messages including official IM hooks', async () => {
  openHistory();
  const add = (id: string, session: string, at: number, meta: object | null) =>
    db.prepare("INSERT INTO messages VALUES (?, ?, 'user', ?, NULL, ?)").run(id, session, at, JSON.stringify(meta));
  const empty = await readTaskArchiveHumanRevision('s');
  add('human', 's', 1, null);
  const human = await readTaskArchiveHumanRevision('s');
  expect(human).not.toBe(empty);
  add('other-task', 'other', 2, null);
  add('schedule', 's', 3, { origin: { kind: 'scheduler', scheduleId: 'follow' } });
  add('plugin', 's', 4, { sourcePlugin: { pluginId: 'test' } });
  add('tool', 's', 5, { parentToolUseId: 'parent' });
  add('resume', 's', 6, { autoResume: true });
  expect(await readTaskArchiveHumanRevision('s')).toBe(human);
  add('hook', 's', 7, { origin: { kind: 'scheduler', scheduleId: 'hook:slack:team' } });
  expect(await readTaskArchiveHumanRevision('s')).not.toBe(human);
});

it('stops issuing an archive revision once the task is archived or pinned', async () => {
  openHistory();
  expect(await readTaskArchiveHumanRevision('s')).toBe('empty');
  expect(await readTaskArchiveHumanState('s')).toEqual({ revision: 'empty', lastHumanAt: null });
  db.prepare("INSERT INTO messages VALUES ('m1', 's', 'user', 4200, NULL, NULL)").run();
  const state = await readTaskArchiveHumanState('s');
  expect(state?.lastHumanAt).toBe(4200);
  db.exec("UPDATE sessions SET pinned_at = 5000 WHERE id = 's'");
  expect(await readTaskArchiveHumanState('s')).toBeUndefined();
  db.exec("UPDATE sessions SET pinned_at = NULL, status = 'archived' WHERE id = 's'");
  expect(await readTaskArchiveHumanRevision('s')).toBeUndefined();
});
