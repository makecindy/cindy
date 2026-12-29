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
  raw.exec(`CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT)`);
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

it('strips trailing goal_status verdict blocks from assistant last_line while keeping user text intact', async () => {
  seed();
  raw!.prepare('UPDATE sessions SET list_preview = ?, list_preview_role = ? WHERE id = ?').run(
    '样式已修复并推送\n\n```json\n{"goal_status":"complete","reason":"done"}\n```',
    'assistant',
    'fix-style',
  );
  raw!.prepare('UPDATE sessions SET list_preview = ?, list_preview_role = ? WHERE id = ?').run(
    '请看 {"goal_status":"complete"}',
    'user',
    'ci',
  );
  const result = await reader()({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: null });
  expect(result.rows.find((row) => row.session_id === 'fix-style')?.last_line).toEqual({
    role: 'assistant',
    text: '样式已修复并推送',
  });
  expect(result.rows.find((row) => row.session_id === 'ci')?.last_line).toEqual({
    role: 'user',
    text: '请看 {"goal_status":"complete"}',
  });

  raw!.prepare('UPDATE sessions SET list_preview = ?, list_preview_role = ? WHERE id = ?').run(
    '```json\n{"goal_status":"complete","reason":"done"}\n```',
    'assistant',
    'fix-style',
  );
  const onlyVerdict = await reader()({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: null });
  expect(onlyVerdict.rows.find((row) => row.session_id === 'fix-style')?.last_line).toBeNull();

  const long = 'Done.\n' + JSON.stringify({ goal_status: 'complete', reason: 'x'.repeat(520) });
  const stored = raw!.prepare("UPDATE sessions SET list_preview = ? WHERE id = 'fix-style'");
  const lastLine = async () => (await reader()({ callerSessionId: 'lead', includeArchived: false, activeWithinMinutes: null }))
    .rows.find(row => row.session_id === 'fix-style')?.last_line?.text;
  const example = 'Example: {"field":"goal_status"}';
  stored.run(example);
  expect(await lastLine()).toBe(example);
  stored.run(long.slice(0, 512));
  expect(await lastLine()).toBe(long.slice(0, 512));
  raw!.prepare("INSERT INTO messages (session_id, role, content, created_at) VALUES ('fix-style', 'assistant', ?, ?)").run(JSON.stringify(long), NOW);
  expect(await lastLine()).toBe('Done.');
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
  expect(empty).toEqual({ ok: true, rows: [], total: 0, remaining: 0 });
});

it('paginates deterministically past 30 tasks with tied activity timestamps and preserves scope before cursor', async () => {
  seed();
  const insert = raw!.prepare(`INSERT INTO sessions (id, title, status, source, hidden_at, orca_role, last_activity_at, updated_at, created_by_session)
    VALUES (?, ?, 'active', 'desktop', NULL, NULL, ?, ?, ?)`);
  const byLead = JSON.stringify({ kind: 'session', sessionId: 'lead' });
  const tiedAt = NOW + 50_000;
  for (let i = 0; i < 34; i++) {
    const id = `task-${String(i).padStart(2, '0')}`;
    const at = i >= 28 && i <= 31 ? tiedAt : NOW + (i + 1) * 1_000;
    insert.run(id, `任务 ${i}`, at, at, byLead);
  }

  const page1 = await reader()({
    callerSessionId: 'lead',
    includeArchived: false,
    activeWithinMinutes: null,
  });
  expect(page1.total).toBe(37);
  expect(page1.remaining).toBe(37);
  expect(page1.rows).toHaveLength(31);
  const page1Returned = page1.rows.slice(0, 30);
  const anchor = page1Returned[page1Returned.length - 1]!;

  const page2 = await reader()({
    callerSessionId: 'lead',
    includeArchived: false,
    activeWithinMinutes: null,
    cursor: { createdAt: anchor.activity_at_ms!, id: anchor.session_id },
  });
  expect(page2.total).toBe(37);
  expect(page2.remaining).toBe(7);
  expect(page2.rows).toHaveLength(7);

  const combined = [...page1Returned, ...page2.rows].map((item) => item.session_id);
  expect(new Set(combined).size).toBe(37);
  expect(combined.slice(0, 4)).toEqual(['task-31', 'task-30', 'task-29', 'task-28']);
  expect(combined.slice(-3)).toEqual(['shared', 'ci', 'fix-style']);

  const scopedIds = ['task-31', 'task-29', 'fix-style'];
  const scopedPage1 = await reader()({
    callerSessionId: 'lead',
    sessionIds: scopedIds,
    includeArchived: false,
    activeWithinMinutes: null,
  });
  expect(scopedPage1.total).toBe(3);
  expect(scopedPage1.remaining).toBe(3);
  expect(scopedPage1.rows.map((item) => item.session_id)).toEqual(['task-31', 'task-29', 'fix-style']);

  const scopedPage2 = await reader()({
    callerSessionId: 'lead',
    sessionIds: scopedIds,
    includeArchived: false,
    activeWithinMinutes: null,
    cursor: { createdAt: scopedPage1.rows[0]!.activity_at_ms!, id: scopedPage1.rows[0]!.session_id },
  });
  expect(scopedPage2.total).toBe(3);
  expect(scopedPage2.remaining).toBe(2);
  expect(scopedPage2.rows.map((item) => item.session_id)).toEqual(['task-29', 'fix-style']);
});
