import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';
import { findLatestUserMessageForRebuild } from '../../localDb/contextRebuildQueries.js';
import { advanceHistoryBoundary, confirmedHistoryClear, readHistoryBoundary } from '../historyBoundaryCore.js';

let sqlite: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: db }) }));

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT DEFAULT 'active', cleared_at INTEGER, updated_at INTEGER,
      sdk_session_id TEXT DEFAULT 'old', codex_plan_json TEXT, list_preview TEXT DEFAULT 'preview', list_preview_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT DEFAULT 'user', created_at INTEGER,
      content TEXT, client_id TEXT, agent_meta TEXT, tool_use_id TEXT, rewind_at INTEGER);
    INSERT INTO bot_profiles VALUES ('a'), ('b');
    INSERT INTO bot_session_links VALUES ('a','main','canonical',NULL), ('a','topic','thread',NULL),
      ('a','old','history',100), ('b','other','canonical',NULL);
    INSERT INTO sessions (id,cleared_at,updated_at) VALUES ('main',NULL,300), ('topic',400,400), ('old',500,500), ('other',150,150);
    INSERT INTO messages (id,session_id,created_at,content) VALUES ('m','main',100,'old text'), ('t','topic',300,'topic'),
      ('o','old',400,'archived'), ('b','other',151,'after local cleanup');
  `);
  db = drizzle(sqlite, { schema });
});

afterEach(() => sqlite.close());

it('publishes only the current main conversation clear, excluding topics, archives and local storage cleanup', async () => {
  const snapshot = () => db.select({ id: schema.botProfiles.id, clearedAt: confirmedHistoryClear(db) })
    .from(schema.botProfiles).orderBy(schema.botProfiles.id).all();
  expect(await snapshot()).toEqual([{ id: 'a', clearedAt: null }, { id: 'b', clearedAt: null }]);
  sqlite.exec("UPDATE sessions SET cleared_at = 100 WHERE id = 'main'");
  expect(await snapshot()).toEqual([{ id: 'a', clearedAt: 100 }, { id: 'b', clearedAt: null }]);
});

it('keeps local rows but excludes them from model recovery and never regresses a concurrent clear', async () => {
  expect(await findLatestUserMessageForRebuild('main')).toMatchObject({ content: 'old text' });
  expect(await advanceHistoryBoundary(db, 'a', 'main', 100)).toBe(100);
  expect(await findLatestUserMessageForRebuild('main')).toBeNull();
  expect(sqlite.prepare("SELECT sdk_session_id, list_preview, updated_at FROM sessions WHERE id = 'main'").get())
    .toEqual({ sdk_session_id: null, list_preview: null, updated_at: 300 });
  sqlite.exec("INSERT INTO messages (id,session_id,created_at,content) VALUES ('new','main',101,'new text')");
  expect(await findLatestUserMessageForRebuild('main')).toMatchObject({ content: 'new text' });
  sqlite.exec("UPDATE sessions SET cleared_at = 200, sdk_session_id = 'new' WHERE id = 'main'");
  expect(await advanceHistoryBoundary(db, 'a', 'main', 150)).toBe(200);
  expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'main'").pluck().get()).toBe('new');
  expect(sqlite.prepare("SELECT count(*) FROM messages WHERE session_id = 'main'").pluck().get()).toBe(2);
});

it.each(['other', 'topic', 'old'])('refuses to advance a different conversation (%s)', async id => {
  await expect(advanceHistoryBoundary(db, 'a', id, 900)).rejects.toThrow('COMPANION_TASK_UNAVAILABLE');
  expect(await readHistoryBoundary(db, 'b', 'other')).toBe(150);
  expect(sqlite.prepare('SELECT max(cleared_at) FROM sessions').pluck().get()).toBe(500);
});
