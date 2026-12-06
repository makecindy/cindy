import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { botSessionLinks, sessions, sessionTaskTags, taskTags } from '../schema';
import type { DbClient } from '../client/DbClient';

const mockState = vi.hoisted(() => ({
  dbClient: null as DbClient | null,
}));

vi.mock('../client/current', () => ({
  getDbClient: () => {
    if (!mockState.dbClient) throw new Error('DB not initialized');
    return mockState.dbClient;
  },
}));

vi.mock('../client/current.js', () => ({
  getDbClient: () => {
    if (!mockState.dbClient) throw new Error('DB not initialized');
    return mockState.dbClient;
  },
}));

import { autoRenameSessionTitleInDrizzle } from '../autoRenameSessionTitle';
import { sessionCreateToRow } from '../mapper';
import { getSessionFsSnapshot } from '../sessionFsSnapshot';

// 测试价值：验证宿主级自动改名守门（autoRenameSessionTitleInDrizzle）的原子 SQL 行为与
// 统一只读任务快照（getSessionFsSnapshot）的真实 SQLite 读出，依据 docs/host-capabilities-plan.md Phase 1；
// 既有测试未覆盖 title_source/标签/非活跃联合守门；tier: unit，内存 SQLite，零真实库访问。
describe('autoRenameSessionTitleInDrizzle and unified getSessionFsSnapshot', () => {
  let sqlite: Database.Database;
  let drizzleDb: DbClient['drizzle'];

  beforeEach(() => {
    sqlite = new Database(':memory:');
    for (const table of [sessions, taskTags, sessionTaskTags, botSessionLinks]) {
      sqlite.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }
    drizzleDb = drizzle(sqlite) as unknown as DbClient['drizzle'];
    mockState.dbClient = { drizzle: drizzleDb } as unknown as DbClient;
  });

  afterEach(() => {
    mockState.dbClient = null;
    sqlite.close();
  });

  function insertSession(overrides: Partial<{
    id: string;
    title: string;
    title_source: string | null;
    working_dir: string | null;
    workspace_kind: string;
    permission_mode: string;
    plan_mode_enabled: number;
    remote_host_id: string | null;
    status: string;
    source: string;
    orca_role: string | null;
    pinned_at: number | null;
    hidden_at: number | null;
    worktree_path: string | null;
  }> = {}) {
    const row = {
      id: 'sess-1',
      title: 'Original Title',
      title_source: null,
      working_dir: '/repo',
      workspace_kind: 'project',
      permission_mode: 'auto',
      plan_mode_enabled: 0,
      remote_host_id: null,
      status: 'active',
      source: 'desktop',
      orca_role: null,
      pinned_at: null,
      hidden_at: null,
      worktree_path: null,
      ...overrides,
    };
    sqlite.prepare(
      `INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, permission_mode, plan_mode_enabled, remote_host_id, status, source, orca_role, pinned_at, hidden_at, worktree_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
    ).run(
      row.id,
      row.title,
      row.title_source,
      row.working_dir,
      row.workspace_kind,
      row.permission_mode,
      row.plan_mode_enabled,
      row.remote_host_id,
      row.status,
      row.source,
      row.orca_role,
      row.pinned_at,
      row.hidden_at,
      row.worktree_path,
    );
  }

  it('renames an active, untagged, non-user-customized session and persists title_source=auto', async () => {
    await drizzleDb.insert(sessions).values(sessionCreateToRow('s-ok', { title: 'Draft Title' }, 1));
    expect(sqlite.prepare('SELECT title_source FROM sessions WHERE id = ?').get('s-ok')).toEqual({ title_source: 'default' });
    const res = await autoRenameSessionTitleInDrizzle(drizzleDb, 's-ok', '  PR #42   Fix   Bug  ');
    expect(res).toMatchObject({
      ok: true,
      sessionId: 's-ok',
      title: 'PR #42 Fix Bug',
      skipped: false,
    });
    const row = sqlite.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get('s-ok') as {
      title: string;
      title_source: string | null;
    };
    expect(row).toEqual({ title: 'PR #42 Fix Bug', title_source: 'auto' });
    expect(await autoRenameSessionTitleInDrizzle(drizzleDb, 's-ok', 'PR #42 Updated')).toMatchObject({
      title: 'PR #42 Updated',
      skipped: false,
    });
  });

  it('preserves a manually renamed title that predates title_source', async () => {
    sqlite.exec('ALTER TABLE sessions DROP COLUMN title_source');
    sqlite.prepare("INSERT INTO sessions (id, title, status) VALUES ('s-legacy', 'Original Title', 'active')").run();
    sqlite.prepare("UPDATE sessions SET title = 'Legacy Custom Title' WHERE id = 's-legacy'").run();
    sqlite.exec(readFileSync(new URL('../../../../drizzle/0171_session_title_source.sql', import.meta.url), 'utf8'));

    expect(await autoRenameSessionTitleInDrizzle(drizzleDb, 's-legacy', 'PR #42 Fix Bug')).toEqual({
      ok: true,
      sessionId: 's-legacy',
      title: 'Legacy Custom Title',
      skipped: true,
      skipReason: 'user_customized',
    });
    expect(sqlite.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get('s-legacy')).toEqual({
      title: 'Legacy Custom Title',
      title_source: null,
    });
  });

  it('skips auto-rename when the session has an active tag without overwriting the title', async () => {
    insertSession({ id: 's-tagged', title: 'Keep My Title', title_source: 'auto' });
    sqlite.prepare("INSERT INTO task_tags (id, name, name_customized, color, sort_order, revision) VALUES ('tag-1', 'Urgent', 0, 'red', 0, 1)").run();
    sqlite.prepare("INSERT INTO session_task_tags (session_id, tag_id) VALUES ('s-tagged', 'tag-1')").run();

    const res = await autoRenameSessionTitleInDrizzle(drizzleDb, 's-tagged', 'PR #99 New');
    expect(res).toEqual({
      ok: true,
      sessionId: 's-tagged',
      title: 'Keep My Title',
      skipped: true,
      skipReason: 'tagged',
    });
    const row = sqlite.prepare('SELECT title FROM sessions WHERE id = ?').get('s-tagged') as { title: string };
    expect(row.title).toBe('Keep My Title');
  });

  it('skips auto-rename when title_source is user or status is not active', async () => {
    insertSession({ id: 's-user', title: 'Handcrafted', title_source: 'user' });
    expect(await autoRenameSessionTitleInDrizzle(drizzleDb, 's-user', 'PR #1')).toEqual({
      ok: true,
      sessionId: 's-user',
      title: 'Handcrafted',
      skipped: true,
      skipReason: 'user_customized',
    });

    insertSession({ id: 's-arch', title: 'Archived', status: 'archived' });
    expect(await autoRenameSessionTitleInDrizzle(drizzleDb, 's-arch', 'PR #2')).toEqual({
      ok: true,
      sessionId: 's-arch',
      title: 'Archived',
      skipped: true,
      skipReason: 'not_active',
    });

    expect(await autoRenameSessionTitleInDrizzle(drizzleDb, 's-missing', 'PR #3')).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });
  });

  it('reads unified read-only session metadata including tags and companion link in getSessionFsSnapshot', async () => {
    insertSession({
      id: 's-full',
      title: 'Full',
      title_source: 'user',
      working_dir: '/repo',
      workspace_kind: 'project',
      status: 'active',
      source: 'desktop',
      pinned_at: 1000,
      hidden_at: null,
      worktree_path: '/repo/.wt',
    });
    sqlite.prepare("INSERT INTO task_tags (id, name, name_customized, color, sort_order, revision) VALUES ('tag-1', 'Focus', 0, 'blue', 0, 1)").run();
    sqlite.prepare("INSERT INTO session_task_tags (session_id, tag_id) VALUES ('s-full', 'tag-1')").run();
    sqlite.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('link-1', 'bot-1', 's-full', 1, 'canonical', 1, NULL)").run();

    const snap = await getSessionFsSnapshot('s-full');
    expect(snap).toMatchObject({
      workingDir: '/repo',
      permissionMode: 'auto',
      planModeEnabled: false,
      remoteHostId: null,
      workspaceKind: 'project',
      status: 'active',
      source: 'desktop',
      orcaRole: null,
      titleSource: 'user',
      pinnedAt: 1000,
      hiddenAt: null,
      worktreePath: '/repo/.wt',
      hasTags: true,
      isCompanion: true,
    });
  });
});
