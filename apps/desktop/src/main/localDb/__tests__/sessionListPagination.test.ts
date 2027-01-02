import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import * as groupStore from '../../scheduler-host/cindyGroupDeliveryStore';
import * as current from '../client/current';
import { createReadMessagesList } from '../ipc/localHistoryViewReader';
import { expect, it, vi } from 'vitest';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests, schedules, scheduleRuns, scheduleSessionLatestRuns } from '../schema';
import { selectSessionListRows, selectOrdinarySessionListRows, selectSessionsByIds, flattenSessionReadRow, projectSessionReadResult } from '../sessionQueries';
import { queryVisibleTaskInboxRows } from '../taskInboxViewCore';
import type { DbClient } from '../client/DbClient';

it.each([
  { stored: null, storedRole: null, role: 'assistant', content: JSON.stringify('last real reply'), preview: 'last real reply' },
  { stored: '', storedRole: 'assistant', role: 'user', content: JSON.stringify({ text: 'last question' }), preview: 'last question' },
])('previews the last real message of an imported task (stored=$stored)', async ({ stored, storedRole, role, content, preview }) => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.prepare("INSERT INTO sessions (id,status,updated_at,created_at,list_preview,list_preview_role,list_message_count) VALUES ('imported','active',1,1,?,?,3)")
      .run(stored, storedRole);
    const insert = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,'imported',?,?,?,?)");
    const marker = (phase: string) => JSON.stringify({ sessionImport: { phase } });
    insert.run('start', 'start', 'assistant', '""', marker('start'), 1);
    insert.run('real', 'real', role, content, null, 2);
    insert.run('end', 'end', 'assistant', '""', marker('end'), 3);
    const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
    const [row] = await selectSessionListRows(db, eq(sessions.status, 'active'), 1);
    expect(row.latestMessageRole).toBe(role);
    expect(projectSessionReadResult(flattenSessionReadRow(row)).preview).toBe(preview);
  } finally { sqlite.close(); }
});

it('projects the latest user message origin for inbox classification', async () => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec("INSERT INTO sessions (id,status,source,updated_at,created_at) VALUES ('scheduler','active','scheduler',2,1), ('scheduler-bg','active','scheduler',2,1)");
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('input', 'input', 'scheduler', 'user', 'continue', JSON.stringify({ origin: { kind: 'orca' } }), 2);
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('auto-resume', 'auto-resume', 'scheduler', 'user', 'continue', JSON.stringify({ autoResume: true }), 3);
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('sched-input', 'sched-input', 'scheduler-bg', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 2);
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('bg-wake', 'remote-exec-bg:job-1', 'scheduler-bg', 'user', '[UI_ACTION_TRIGGER]Background command exited', null, 3);
    sqlite.exec("INSERT INTO sessions (id,status,source,project_dir,updated_at,created_at) VALUES ('single-read','archived','scheduler','/Users/me/Library/Application Support/Cindy/owners/o1/bots/bot_mia/workspace',4,1), ('malformed','archived','desktop',NULL,4,1)");
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('single-message', 'single-message', 'single-read', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 4);
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('single-bg-wake', 'remote-exec-bg:job-2', 'single-read', 'user', '[UI_ACTION_TRIGGER]Background command exited', null, 5);
    sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('malformed-message', 'malformed-message', 'malformed', 'user', 'continue', '{', 4);
    const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
    const activeRows = await selectOrdinarySessionListRows(db, { cap: 10, statusFilter: 'active' });
    const activeOrigins = new Map(activeRows.map(row => {
      const projected = projectSessionReadResult(flattenSessionReadRow(row));
      return [projected.id, projected.lastUserMessageOrigin];
    }));
    expect(activeOrigins.get('scheduler')).toBe('orca');
    expect(activeOrigins.get('scheduler-bg')).toBe('scheduler');
    const taskRows = await queryVisibleTaskInboxRows(db, {
      status: 'archived',
      includeContent: false,
      sessionIds: ['single-read', 'malformed'],
    });
    expect(taskRows.map(task => [task.id, task.lastUserMessageOrigin])).toEqual([
      ['single-read', 'desktop'],
      ['malformed', ''],
    ]);
  } finally { sqlite.close(); }
});

it('retains manual delivery provenance across silent turns and uses the authority partial index', async () => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec(`
      CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
      CREATE INDEX idx_messages_session_authority ON messages (session_id, created_at)
        WHERE "messages"."role" IN ('user', 'ask_user', 'plan_review') AND "messages"."rewind_at" IS NULL;
    `);
    sqlite.exec(`
      INSERT INTO sessions (id,status,source,user_send_at,last_activity_at,last_turn_inbox_policy,updated_at,created_at) VALUES
        ('manual-then-silent','active','scheduler',1000,2000,'silent',4000,100),
        ('manual-then-silent-reopened','active','scheduler',1000,2000,NULL,4000,100),
        ('manual-then-silent-input','active','scheduler',1000,2000,NULL,4000,100),
        ('manual-null-meta','active','scheduler',3000,3500,'silent',4000,100),
        ('auto-then-silent','active','scheduler',2000,2000,'silent',4000,100),
        ('manual-then-loud','active','scheduler',4000,4000,NULL,4000,100),
        ('manual-then-long-silent-tail','active','scheduler',1000,2000,'silent',9000,100),
        ('manual-after-long-silent-tail-then-more-silent','active','scheduler',4000,4500,'silent',9000,100),
        ('undelivered-after-cutoff','active','scheduler',1000,2000,'silent',9000,100),
        ('ordinary-desktop','active','desktop',1000,2000,NULL,4000,100);
    `);
    const insert = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)");
    insert.run('m1', 'm1', 'manual-then-silent', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    for (let i = 0; i < 200; i++) {
      insert.run(`t${i}`, `t${i}`, 'manual-then-silent', 'tool_use', '{}', null, 2001 + i);
    }
    insert.run('s1', 's1', 'manual-then-silent', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000);
    insert.run('r1', 'r1', 'manual-then-silent-reopened', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    insert.run('r2', 'r2', 'manual-then-silent-reopened', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000);
    insert.run('si1', 'si1', 'manual-then-silent-input', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    insert.run('si2', 'si2', 'manual-then-silent-input', 'user', 'quiet dispatch', JSON.stringify({ origin: { kind: 'session' }, silentInput: true }), 3000);
    insert.run('mn1', 'mn1', 'manual-null-meta', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 1000);
    insert.run('mn2', 'mn2', 'manual-null-meta', 'user', 'manual follow up', null, 3000);
    insert.run('mn3', 'mn3', 'manual-null-meta', 'user', 'silent tick', JSON.stringify({ origin: { kind: 'scheduler' } }), 4000);
    insert.run('a1', 'a1', 'auto-then-silent', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 1000);
    insert.run('a2', 'a2', 'auto-then-silent', 'user', 'silent check', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000);
    insert.run('l1', 'l1', 'manual-then-loud', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    insert.run('l2', 'l2', 'manual-then-loud', 'user', 'scheduled report', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000);
    insert.run('lt0', 'lt0', 'manual-then-long-silent-tail', 'user', 'continue', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    insert.run('at0', 'at0', 'manual-after-long-silent-tail-then-more-silent', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 1000);
    insert.run('uc0', 'uc0', 'undelivered-after-cutoff', 'user', 'scheduled check', JSON.stringify({ origin: { kind: 'scheduler' } }), 1000);
    for (let i = 0; i < 64; i++) {
      insert.run(`lt-s${i}`, `lt-s${i}`, 'manual-then-long-silent-tail', 'user', 'silent tick', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000 + i);
      insert.run(`at-s${i}`, `at-s${i}`, 'manual-after-long-silent-tail-then-more-silent', 'user', 'silent tick', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000 + i);
      insert.run(`uc-s${i}`, `uc-s${i}`, 'undelivered-after-cutoff', 'user', 'silent tick', JSON.stringify({ origin: { kind: 'scheduler' } }), 3000 + i);
    }
    insert.run('at-m1', 'at-m1', 'manual-after-long-silent-tail-then-more-silent', 'user', 'manual tip', JSON.stringify({ origin: { kind: 'desktop' } }), 4000);
    for (let i = 0; i < 64; i++) {
      insert.run(`at-tail${i}`, `at-tail${i}`, 'manual-after-long-silent-tail-then-more-silent', 'user', 'silent tick', JSON.stringify({ origin: { kind: 'scheduler' } }), 5000 + i);
    }
    insert.run('uc-m1', 'uc-m1', 'undelivered-after-cutoff', 'user', 'undelivered manual', JSON.stringify({ origin: { kind: 'desktop' } }), 4000);
    insert.run('od1', 'od1', 'ordinary-desktop', 'user', 'hello', JSON.stringify({ origin: { kind: 'desktop' } }), 1000);
    sqlite.exec('ANALYZE');
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, 'prepare').mockImplementation(((query: string) => {
      const stmt = prepare(query);
      const wrap = <T extends (...args: unknown[]) => unknown>(fn: T) =>
        ((...args: unknown[]) => {
          captured.push({ sql: query, params: args });
          return fn.apply(stmt, args);
        }) as T;
      stmt.all = wrap(stmt.all);
      stmt.get = wrap(stmt.get);
      return stmt;
    }) as typeof sqlite.prepare);
    const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
    const rows = await selectOrdinarySessionListRows(db, { cap: 20, statusFilter: 'active' });
    const origins = new Map(rows.map(row => {
      const projected = projectSessionReadResult(flattenSessionReadRow(row));
      return [projected.id, projected.lastUserMessageOrigin];
    }));
    expect(origins.get('manual-then-silent')).toBe('desktop');
    expect(origins.get('manual-then-silent-reopened')).toBe('desktop');
    expect(origins.get('manual-then-silent-input')).toBe('desktop');
    expect(origins.get('manual-null-meta')).toBe('');
    expect(origins.get('auto-then-silent')).toBe('scheduler');
    expect(origins.get('manual-then-loud')).toBe('scheduler');
    expect(origins.get('manual-then-long-silent-tail')).toBe('desktop');
    expect(origins.get('manual-after-long-silent-tail-then-more-silent')).toBe('desktop');
    expect(origins.get('undelivered-after-cutoff')).toBe('scheduler');
    expect(origins.get('ordinary-desktop')).toBeUndefined();
    const originQuery = captured.find(entry => entry.sql.includes('last_user_message_origin'));
    expect(originQuery).toBeDefined();
    const plan = (prepare(`EXPLAIN QUERY PLAN ${originQuery!.sql}`).all(...originQuery!.params) as Array<{ detail: string }>)
      .map(entry => entry.detail)
      .join('\n');
    expect(plan).toContain('SEARCH tail USING INDEX idx_messages_session_authority (session_id=? AND created_at<?)');
    expect(plan).not.toContain('SEARCH tail USING INDEX idx_messages_session_authority (session_id=?)');
    expect(plan).not.toContain('created_at>?');
    expect(plan).not.toMatch(/tail USING INDEX idx_messages_session_created/);
  } finally { sqlite.close(); }
});

it('pages the actual list query across tied timestamps without skipping or repeating rows', async () => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }
    const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
    const insert = sqlite.prepare(
      "INSERT INTO sessions (id,status,updated_at,list_preview,list_message_count,source) VALUES (?,?,?, ?,0,'desktop')",
    );
    for (let n = 0; n < 507; n++)
      insert.run(`s${String(n).padStart(4, '0')}`, 'archived', Math.floor(n / 3), 'cached preview');
    insert.run('active', 'active', 200, 'active');
    insert.run('deleted', 'deleted', 200, 'deleted');
    sqlite.prepare('UPDATE sessions SET last_activity_at=? WHERE id=?').run(900, 's0506');
    sqlite.exec(`UPDATE sessions SET orca_role='worker' WHERE id='active';
      INSERT INTO orca_teams(id,lead_session_id,status) VALUES ('team','lead','active');
      INSERT INTO orca_workers(session_id,team_id) VALUES ('active','team');`);
    for (const table of [schedules, scheduleRuns, scheduleSessionLatestRuns]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec(`UPDATE sessions SET source='scheduler' WHERE id IN ('s0506','s0505');
      INSERT INTO schedules(id,name,source) VALUES ('weekly','Weekly','user'),('private','Weekly','bot');
      INSERT INTO schedule_runs(id,schedule_id,session_id) VALUES ('latest','weekly','s0506'),('hidden','private','s0505');
      INSERT INTO schedule_session_latest_runs(session_id,run_id) VALUES ('s0506','latest'),('s0505','hidden');`);
    const page = await selectOrdinarySessionListRows(db, { cap: 2, statusFilter: 'archived' });
    expect(page.map(row => projectSessionReadResult(flattenSessionReadRow(row)))).toMatchObject([
      { id: 's0506', archivedSchedule: { id: 'weekly', name: 'Weekly' } },
      { id: 's0505', archivedSchedule: null },
    ]);
    const [workerRow] = await selectOrdinarySessionListRows(db, { cap: 1, statusFilter: 'active' });
    expect(projectSessionReadResult(flattenSessionReadRow(workerRow)).orcaLeadSessionId).toBe('lead');
    const first = await selectSessionListRows(db, eq(sessions.status, 'archived'), 1);
    expect(first[0].session.lastActivityAt).toBe(900);
    const ids: string[] = [];
    let before: { id: string; updatedAt: number } | undefined;
    for (;;) {
      const rows = await selectOrdinarySessionListRows(db, { cap: 200, statusFilter: 'archived', before });
      ids.push(...rows.map((row) => row.session.id));
      const tail = rows.at(-1)?.session;
      if (rows.length < 200 || !tail) break;
      before = { id: tail.id, updatedAt: tail.updatedAt };
    }
    expect(ids).toHaveLength(507);
    expect(new Set(ids).size).toBe(507);
    expect(ids).toEqual(
      Array.from({ length: 507 }, (_, n) => `s${String(506 - n).padStart(4, '0')}`),
    );
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').get('s0000')).toEqual({
      status: 'archived',
    });
  } finally {
    sqlite.close();
  }
});

it('lists existing group lanes in their companion project including private digests without moving execution', async () => {
  const sqlite = new Database(':memory:');
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec("INSERT INTO bot_profiles(id,status) VALUES ('owner','active'),('removed','deleting');");
    const insert = sqlite.prepare("INSERT INTO sessions(id,source,status,updated_at,list_preview,list_message_count) VALUES (?, ?, ?,1,'',0)");
    const link = sqlite.prepare('INSERT INTO bot_session_links(bot_id,session_id,role,route_key) VALUES (?,?,?,?)');
    for (const role of ['routine', 'channel', 'canonical', 'group', 'thread']) {
      insert.run(role, 'bot', role === 'routine' ? 'archived' : 'active');
      link.run('owner', role, role, role === 'channel' ? 'im:feishu:chat'
        : role === 'routine' ? 'routine:daily-1:3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b' : null);
    }
    sqlite.exec("UPDATE sessions SET working_dir='/buddy/workspace', workspace_kind='project' WHERE id='canonical'; UPDATE sessions SET working_dir='/group/repository', project_dir='/group/repository', workspace_kind='project' WHERE id='group'");
    for (const [id, route] of [['group-thread', 'group:g:thread:root'], ['group-plan', 'group:g:plan:p'], ['group-digest', 'group:g:personal-digest']]) {
      insert.run(id, 'bot', id === 'group-plan' ? 'archived' : 'active');
      link.run('owner', id, 'group', route);
    }
    sqlite.exec("UPDATE sessions SET working_dir='/temporary/plan', workspace_kind='dialogue' WHERE id='group-plan'");
    insert.run('routine-persistent', 'bot', 'active');
    link.run('owner', 'routine-persistent', 'routine', 'routine:daily-1');
    for (const id of ['unlinked', 'removed', 'hidden']) insert.run(id, 'bot', 'active');
    link.run('removed', 'removed', 'routine', null);
    link.run('owner', 'hidden', 'channel', null);
    sqlite.exec("UPDATE sessions SET hidden_at=1 WHERE id='hidden'");
    insert.run('ordinary', 'desktop', 'active');
    const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
    const rows = await selectOrdinarySessionListRows(db, { cap: 100, statusFilter: null });
    expect(rows.map(row => row.session.id).sort()).toEqual(['channel', 'group', 'group-digest', 'group-plan', 'group-thread', 'ordinary', 'routine', 'routine-persistent']);
    expect(flattenSessionReadRow(rows.find(row => row.session.id === 'channel')!).companion)
      .toEqual({ id: 'owner', role: 'channel', channel: 'feishu' });
    expect(flattenSessionReadRow(rows.find(row => row.session.id === 'group-plan')!).companion?.taskProjectDir).toBeUndefined();
    const group = flattenSessionReadRow(rows.find(row => row.session.id === 'group')!);
    expect(group.companion).toMatchObject({ id: 'owner', role: 'group', taskProjectDir: '/group/repository' });
    expect(group.workingDir).toBe('/group/repository');
    expect(group.projectDir).toBe('/group/repository');
    for (const id of ['routine', 'routine-persistent']) {
      expect(flattenSessionReadRow(rows.find(row => row.session.id === id)!).companion)
        .toEqual({ id: 'owner', role: 'routine', routineId: 'daily-1' });
    }
  } finally { sqlite.close(); }
});

it('omits only confirmed silent group finals in previews and fills history pages across tied timestamps', async () => {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
  const client = vi.spyOn(current, 'getDbClient').mockReturnValue({ drizzle: db } as DbClient);
  const delivery = vi.spyOn(groupStore, 'readGroupRunDeliveries').mockReturnValue(id =>
    id === 'quiet' ? { text: 'SILENT' } : undefined);
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec("INSERT INTO sessions (id,status,updated_at,created_at,list_preview,list_preview_role) VALUES ('task','active',1,1,'NO_REPLY','assistant')");
    const insert = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,'task',?,?,?,1)");
    const meta = (runId: string) => JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'automation', runId }, turnCompleted: true });
    insert.run('input', 'input', 'user', '"NO_REPLY"', meta('quiet'));
    insert.run('code', 'code', 'assistant', '"`NO_REPLY`"', meta('quiet'));
    insert.run('normal', 'normal', 'assistant', '"NO_REPLY"', meta('ordinary'));
    insert.run('progress', 'progress', 'assistant', '"CI passed"', null);
    insert.run('final', 'final', 'assistant', ' NO_REPLY ', meta('quiet'));
    sqlite.exec(`
      INSERT INTO sessions (id,source,status,updated_at,created_at,list_preview,list_preview_role,pinned_at) VALUES
        ('uncached','desktop','active',5,1,NULL,NULL,NULL),
        ('no-role','desktop','active',4,1,'NO_REPLY',NULL,NULL),
        ('ordinary','desktop','active',3,1,'NO_REPLY','assistant',NULL),
        ('user-text','desktop','active',2,1,'NO_REPLY','user',NULL),
        ('progress','desktop','active',1,1,'CI passed','assistant',NULL);
      UPDATE sessions SET pinned_at=1, updated_at=0, source='desktop' WHERE id='task';
    `);
    const insertPreview = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,1)");
    for (const [id, role, run] of [
      ['uncached', 'assistant', 'quiet'], ['no-role', 'assistant', 'quiet'],
      ['ordinary', 'assistant', 'ordinary'], ['user-text', 'user', 'quiet'], ['progress', 'assistant', 'quiet'],
    ]) {
      insertPreview.run(id, id, id, role, id === 'progress' ? '"CI passed"' : '"NO_REPLY"', meta(run));
    }
    const ids = ['uncached', 'no-role', 'ordinary', 'user-text', 'progress', 'task'];
    const rows = await selectOrdinarySessionListRows(db, { cap: 5, statusFilter: 'active', includePinned: true });
    expect(rows.map(row => [row.session.id, projectSessionReadResult(flattenSessionReadRow(row)).preview]))
      .toEqual(ids.map((id, index) => [id, [null, null, 'NO_REPLY', 'NO_REPLY', 'CI passed', null][index]]));
    expect(rows[0].latestMessageExtract).toBeNull();
    expect(delivery).toHaveBeenCalledTimes(1);
    const details = await selectSessionsByIds(db, ids);
    expect(details.map(row => projectSessionReadResult(row).preview)).toEqual([null, null, 'NO_REPLY', 'NO_REPLY', 'CI passed', null]);
    expect(delivery).toHaveBeenCalledTimes(2);
    const read = createReadMessagesList({});
    const page = await read('task', { limit: 2, beforeTs: 2 });
    expect(page.map(m => m.id)).toEqual(['progress', 'normal']);
    expect((await read('task', { before: 'normal' })).map(m => m.id)).toEqual(['code', 'input']);
    expect((await read('task', { after: 'normal' })).map(m => m.id)).toEqual(['progress']);
    expect(sqlite.prepare('SELECT count(*) AS n FROM messages WHERE session_id = ?').get('task')).toEqual({ n: 5 });
  } finally {
    delivery.mockRestore();
    client.mockRestore();
    sqlite.close();
  }
});


it('refills both history directions in batches across many hidden finals', async () => {
  const sqlite = new Database(':memory:');
  const sqlReads: string[] = [];
  const db = drizzle(sqlite, { logger: { logQuery: query => sqlReads.push(query) } }) as unknown as DbClient['drizzle'];
  const client = vi.spyOn(current, 'getDbClient').mockReturnValue({ drizzle: db } as DbClient);
  const delivery = vi.spyOn(groupStore, 'readGroupRunDeliveries').mockReturnValue(id =>
    id === 'quiet' ? { text: 'SILENT' } : undefined);
  try {
    for (const table of [sessions, messages]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec("INSERT INTO sessions (id,status,updated_at,created_at) VALUES ('task','active',1,1)");
    const insert = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,agent_meta,created_at) VALUES (?,?,'task',?,?,?,1)");
    const user = (id: string) => insert.run(id, id, 'user', JSON.stringify(id), null);
    user('start');
    user('left');
    const meta = JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'check', runId: 'quiet' } });
    for (let i = 0; i < 126; i++) {
      const id = `silent-${i}`;
      insert.run(id, id, 'assistant', 'NO_REPLY', meta);
    }
    user('right');
    user('end');
    const read = createReadMessagesList({});
    for (const opts of [{ before: 'end' }, { after: 'start' }]) {
      sqlReads.length = 0;
      expect((await read('task', { limit: 2, ...opts })).map(row => row.id)).toEqual(['right', 'left']);
      expect(sqlReads.filter(query => query.includes('order by')).length).toBe(4);
    }
  } finally {
    delivery.mockRestore();
    client.mockRestore();
    sqlite.close();
  }
});

it('uses the visible message index for every cold preview lookup past tool output and rewound replies', async () => {
  const sqlite = new Database(':memory:');
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(sqlite, {
    logger: { logQuery: (query, params) => queries.push({ sql: query, params }) },
  }) as unknown as DbClient['drizzle'];
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    sqlite.exec(`
      CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
      CREATE INDEX idx_messages_session_visible ON messages(session_id, created_at)
        WHERE role IN ('user', 'assistant') AND rewind_at IS NULL;
      CREATE INDEX idx_messages_rewind_at ON messages(rewind_at) WHERE rewind_at IS NOT NULL;
      INSERT INTO sessions(id, source, status, updated_at, list_message_count, im_channel)
        VALUES ('s', 'desktop', 'active', 2, 503, '');
      INSERT INTO messages(session_id, role, content, created_at, rewind_at) VALUES
        ('s', 'assistant', '"previous"', 1, NULL), ('s', 'user', '"latest"', 1, NULL),
        ('s', 'assistant', '"withdrawn"', 2, 3);
      WITH RECURSIVE tail(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM tail WHERE n < 500)
        INSERT INTO messages(session_id, role, content, created_at) SELECT 's', 'tool_result', '"output"', n+2 FROM tail;
      ANALYZE;
    `);
    const rows = await selectOrdinarySessionListRows(db, { cap: 10, statusFilter: 'active' });
    expect(rows).toMatchObject([{ latestMessageExtract: 'latest', latestMessageRole: 'user' }]);
    const plans = queries.flatMap(({ sql, params }) =>
      sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]);
    expect(plans.filter(row => row.detail.includes('idx_messages_session_visible'))).toHaveLength(3);
    expect(plans.some(row => row.detail.includes('idx_messages_rewind_at'))).toBe(false);
  } finally { sqlite.close(); }
});

it('evaluates the ordinary task bot visibility filter only once inside the picked CTE', async () => {
  const sqlite = new Database(':memory:');
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(sqlite, {
    logger: { logQuery: (query, params) => queries.push({ sql: query, params }) },
  }) as unknown as DbClient['drizzle'];
  try {
    for (const table of [sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests]) {
      sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map((column) => `"${column.name}" ${column.getSQLType()}`)
        .join(',')})`);
    }
    sqlite.exec('CREATE INDEX idx_sessions_updated_at ON sessions (updated_at)');
    sqlite.exec('CREATE UNIQUE INDEX uniq_bot_session_links_session ON bot_session_links (session_id)');
    sqlite.exec("INSERT INTO bot_profiles(id,status) VALUES ('bot-1','active')");
    sqlite.exec("INSERT INTO sessions(id,source,status,updated_at,created_at,list_preview,list_message_count) VALUES ('s1','desktop','active',2,1,'hi',1),('b1','bot','active',1,1,'hi',1)");
    sqlite.exec("INSERT INTO bot_session_links(bot_id,session_id,role) VALUES ('bot-1','b1','routine')");

    const rows = await selectOrdinarySessionListRows(db, { cap: 20, statusFilter: 'active' });
    expect(rows.map((row) => row.session.id)).toEqual(['s1', 'b1']);
    const listSql = queries.find((entry) => /with\s+["`]?picked["`]?\s+as/i.test(entry.sql));
    expect(listSql).toBeDefined();
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${listSql!.sql}`)
      .all(...listSql!.params) as Array<{ detail: string }>;
    const botProfileScans = plan.filter((step) => /\btask_bot\b|\bbot_profiles\b/.test(step.detail));
    expect(botProfileScans).toHaveLength(1);
  } finally {
    sqlite.close();
  }
});
