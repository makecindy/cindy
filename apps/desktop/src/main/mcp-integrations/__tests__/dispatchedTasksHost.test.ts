import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { createDispatchedTasksReader } from '../dispatchedTasksHost.js';

let client: DbClient | null = null;
let raw: Database.Database | null = null;

afterEach(() => {
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
});

const NOW = 1_800_000_000_000;

function seed() {
  raw = new Database(':memory:');
  raw.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL DEFAULT 'desktop',
    hidden_at INTEGER, orca_role TEXT,
    active_turn_started_at INTEGER, last_turn_ended_at INTEGER, cleared_at INTEGER,
    last_activity_at INTEGER, user_send_at INTEGER, updated_at INTEGER NOT NULL,
    created_by_session TEXT, list_preview TEXT, list_preview_role TEXT)`);
  const insert = raw.prepare(`INSERT INTO sessions (id, title, status, source, hidden_at, orca_role, last_activity_at, updated_at, created_by_session, list_preview, list_preview_role)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const by = (sessionId: string) => JSON.stringify({ kind: 'session', sessionId });
  insert.run('fix-style', '修复登录页样式', 'active', 'desktop', null, null, NOW - 120 * 60_000, NOW - 120 * 60_000, by('lead'), '样式已修复并推送', 'assistant');
  insert.run('ci', '排查 CI 失败', 'active', 'desktop', null, 'lead', NOW - 12 * 60_000, NOW - 12 * 60_000, by('lead'), '请排查 Windows 超时', 'user');
  insert.run('old', '旧任务', 'archived', 'desktop', null, null, NOW - 5 * 60_000, NOW - 5 * 60_000, by('lead'), null, null);
  insert.run('shared', '共享任务', 'active', 'shared', null, null, NOW - 60_000, NOW - 60_000, by('lead'), '访客的话', 'user');
  insert.run('other', '别人的', 'active', 'desktop', null, null, NOW, NOW, by('someone-else'), 'x', 'user');
  insert.run('broken', '损坏', 'active', 'desktop', null, null, NOW, NOW, '{oops', 'x', 'user');
  insert.run('wrong-kind', '非会话来源', 'active', 'desktop', null, null, NOW, NOW, JSON.stringify({ kind: 'other', sessionId: 'lead' }), 'x', 'user');
  insert.run('remote-origin', '远端发起', 'active', 'desktop', null, null, NOW, NOW, JSON.stringify({ kind: 'session', sessionId: 'lead', deviceId: 'mac-2' }), 'x', 'user');
  insert.run('hidden-task', '隐藏任务', 'active', 'desktop', NOW - 10_000, null, NOW, NOW, by('lead'), 'x', 'user');
  insert.run('orca-worker', '协同 Worker', 'active', 'desktop', null, 'worker', NOW, NOW, by('lead'), 'x', 'user');
  const db = drizzle(raw, { schema });
  client = { drizzle: db, userId: 'u' } as unknown as DbClient;
  setCurrentDbClient(client, 'u');
}

function reader() {
  return createDispatchedTasksReader({
    now: () => NOW,
    createActivityReader: () => async (sessionId) => sessionId === 'ci'
      ? { phase: 'error', lastActivityAtMs: NOW - 12 * 60_000 }
      : { phase: 'completed', lastActivityAtMs: null },
    readCachedPrs: async (sessionId) => sessionId === 'fix-style'
      ? [{ ref: { repo: 'cindy', prNumber: 1234 } }]
      : [],
  });
}

it('lists only the caller’s unarchived dispatched tasks, newest activity first', async () => {
  seed();
  const result = await reader()({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: null });
  expect(result.total).toBe(3);
  expect(result.rows.map((row) => row.session_id)).toEqual(['shared', 'ci', 'fix-style']);
  expect(result.rows[1]).toMatchObject({ phase: 'errored', idle_minutes: 12, last_line: { role: 'user', text: '请排查 Windows 超时' } });
  expect(result.rows[2]).toMatchObject({ phase: 'finished', idle_minutes: 120, pr: 'PR cindy#1234', last_line: { role: 'assistant' } });
  expect(result.rows[0]).toMatchObject({ shared: true });
});

it('includes archived tasks on request and filters by recent activity', async () => {
  seed();
  const all = await reader()({ callerSessionId: 'lead', includeArchived: true, activeWithinMinutes: null });
  expect(all.rows.find((row) => row.session_id === 'old')).toMatchObject({ archived: true, last_line: null });
  const recent = await reader()({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: 30 });
  expect(recent.rows.map((row) => row.session_id)).toEqual(['shared', 'ci']);
  expect(recent.total).toBe(2);
});

it('reports running when a new turn is active despite a stale error phase', async () => {
  seed();
  const activeReader = createDispatchedTasksReader({
    now: () => NOW,
    createActivityReader: () => async (sessionId) => sessionId === 'ci'
      ? { phase: 'error', currentTurnActive: true, lastActivityAtMs: NOW - 60_000 }
      : { phase: 'completed', lastActivityAtMs: null },
    readCachedPrs: async () => [],
  });
  const result = await activeReader({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: null });
  expect(result.rows.find((row) => row.session_id === 'ci')?.phase).toBe('running');
});

it('pushes restricted sessionIds scope into SQL before LIMIT and count', async () => {
  seed();
  const insert = raw!.prepare(`INSERT INTO sessions (id, title, status, source, hidden_at, orca_role, last_activity_at, updated_at, created_by_session)
    VALUES (?, ?, 'active', 'desktop', NULL, NULL, ?, ?, ?)`);
  const byLead = JSON.stringify({ kind: 'session', sessionId: 'lead' });
  for (let i = 0; i < 35; i++) {
    insert.run(`newer-${i}`, `较新任务 ${i}`, NOW + (i + 1) * 1_000, NOW + (i + 1) * 1_000, byLead);
  }
  const scoped = await reader()({
    callerSessionId: 'lead',
    sessionIds: ['fix-style', 'other'],
    includeArchived: false,
    activeWithinMinutes: null,
  });
  expect(scoped.total).toBe(1);
  expect(scoped.rows.map((row) => row.session_id)).toEqual(['fix-style']);

  const empty = await reader()({
    callerSessionId: 'lead',
    sessionIds: [],
    includeArchived: false,
    activeWithinMinutes: null,
  });
  expect(empty).toEqual({ ok: true, rows: [], total: 0 });
});
