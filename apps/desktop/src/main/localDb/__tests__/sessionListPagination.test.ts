import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { sessions, messages, taskTags, sessionTaskTags, orcaWorkers, orcaTeams, botSessionLinks, botProfiles, pluginTaskRequests, schedules, scheduleRuns, scheduleSessionLatestRuns } from '../schema';
import { selectSessionListRows, selectOrdinarySessionListRows, flattenSessionReadRow, projectSessionReadResult } from '../sessionQueries';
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
