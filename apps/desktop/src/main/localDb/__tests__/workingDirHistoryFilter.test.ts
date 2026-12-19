import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/xdt-test-user-data'),
  },
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  ownerScopedUserDataPath: (...parts: string[]) => ['/tmp/xdt-test-user-data', ...parts].join('/'),
}));

import {
  normalizeHistoryWorkingDir,
  resolveStoredWorkingDirCandidates,
} from '../workingDirHistoryFilter';
import { listSessionsForHistory, listWorkdirsForHistory } from '../chatHistoryReader';
import { readTeammateDirectory } from '../teammateDirectory';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import type { DbClient } from '../client/DbClient';
import * as schema from '../schema';

function createLocalDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      scheduled_model_baseline TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      orca_role TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      user_send_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      parent_session_id TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER,
      hidden_at INTEGER,
      snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER,
      summary TEXT,
      provider_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      codex_history_has_product_prompt INTEGER,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, route_key TEXT);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
  `);
  return db;
}

function makeTestDbClient(db: Database.Database): DbClient {
  return {
    query: async <T = unknown>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...params) as T[],
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).get(...params) as T | undefined,
    exec: async (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not supported in this test');
    },
    drizzle: drizzle(db, { schema }),
    vecAvailable: false,
    dispose: async () => undefined,
  };
}

function insertSession(
  db: Database.Database,
  id: string,
  workingDir: string | null,
  createdAt: number,
): void {
  db.prepare(
    `INSERT INTO sessions (id, working_dir, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(id, workingDir, createdAt, createdAt);
}

let openDb: Database.Database | null = null;

function useDb(): Database.Database {
  const db = createLocalDb();
  openDb = db;
  setCurrentDbClient(makeTestDbClient(db), 'test-user');
  return db;
}

afterEach(() => {
  clearCurrentDbClient();
  openDb?.close();
  openDb = null;
});

describe('normalizeHistoryWorkingDir', () => {
  it('normalizes legacy Windows drive and UNC spellings', () => {
    expect(normalizeHistoryWorkingDir('D:\\repo\\project')).toBe('D:/repo/project');
    expect(normalizeHistoryWorkingDir('\\\\?\\UNC\\server\\share\\repo')).toBe(
      '//server/share/repo',
    );
  });
});

it('enumerates hidden dialogue tasks with their visibility metadata', async () => {
  const db = useDb();
  insertSession(db, 'hidden-dialogue', '/tmp/dialogue', 1000);
  db.prepare("UPDATE sessions SET hidden_at=2000, workspace_kind='dialogue' WHERE id='hidden-dialogue'").run();
  const result = await listSessionsForHistory({ workdir: null, fromMs: null, toMs: null, agentKind: null,
    includeDeleted: false, limit: 10, cursor: null, order: 'desc' });
  expect(result.items).toEqual([expect.objectContaining({ id: 'hidden-dialogue', hiddenAt: 2000, workspaceKind: 'dialogue' })]);
});

it('pages hidden teammates and their persisted relationships without activating them', async () => {
  const db = useDb();
  db.exec(`CREATE TABLE bot_profiles (id TEXT, display_name TEXT, status TEXT, hidden_at INTEGER, updated_at INTEGER);
    ALTER TABLE bot_session_links ADD COLUMN archived_at INTEGER;
    ALTER TABLE bot_session_links ADD COLUMN created_at INTEGER DEFAULT 0;
    CREATE UNIQUE INDEX teammate_id ON bot_profiles(id);
    CREATE INDEX teammate_roles ON bot_session_links(bot_id, role);
    INSERT INTO bot_profiles VALUES ('paused','Paused','paused',1,2), ('archived','Archived','archived',NULL,2);
    INSERT INTO bot_session_links(session_id, bot_id, role, route_key) VALUES
      ('main','paused','canonical',NULL), ('channel','paused','route','telegram:1'), ('history','paused','history',NULL);`);
  const first = await readTeammateDirectory({ limit: 1, cursor: null });
  expect(first).toMatchObject({ items: [{ id: 'archived' }], hasMore: true });
  const second = await readTeammateDirectory({ limit: 1, cursor: first.nextCursor });
  expect(second).toMatchObject({ items: [{ id: 'paused', status: 'paused', hiddenAt: 1 }], hasMore: false, nextCursor: null });
  const firstLinks = await readTeammateDirectory({ teammateId: 'paused', limit: 2, cursor: null });
  expect(firstLinks).toMatchObject({ items: [{ sessionId: 'main' }, { sessionId: 'history' }], hasMore: true });
  const lastLinks = await readTeammateDirectory({ teammateId: 'paused', limit: 2, cursor: firstLinks.nextCursor });
  expect(lastLinks).toMatchObject({ items: [{ sessionId: 'channel', routeKey: 'telegram:1' }], hasMore: false, nextCursor: null });
});

describe('resolveStoredWorkingDirCandidates', () => {
  it('delivers only indexed candidates for a POSIX project in a large history', async () => {
    const db = useDb();
    db.exec('CREATE INDEX idx_sessions_workdir_created ON sessions(working_dir, created_at, id)');
    const target = '/team/[alpha]%_项目';
    const extended = '\\\\?\\';
    const aliases = [target, target + '///', extended + target, extended + target.replaceAll('/', '\\')];
    db.transaction(() => {
      for (let i = 0; i < 12_000; i++) insertSession(db, 'cold-' + i, '/archive/' + i, i);
      for (const [i, stored] of aliases.entries()) insertSession(db, 'alias-' + i, stored, i);
      insertSession(db, 'child', target + '/child', 1);
      insertSession(db, 'sibling', target + '0', 1);
    })();

    const client = makeTestDbClient(db);
    const query = vi.spyOn(client, 'query');
    const result = await resolveStoredWorkingDirCandidates(target + '/', () => client);
    expect(result.sort()).toEqual(aliases.sort());
    expect(query).toHaveBeenCalledTimes(1);
    expect(await query.mock.results[0].value).toHaveLength(4);
  });

  it('keeps the exhaustive lookup for a legacy path with an embedded NUL', async () => {
    const db = useDb();
    const target = '/historical/a\0b';
    insertSession(db, 'exact', target, 1);
    insertSession(db, 'trailing', target + '/', 2);
    const client = makeTestDbClient(db);
    const query = vi.spyOn(client, 'query');
    expect((await resolveStoredWorkingDirCandidates(target, () => client)).sort()).toEqual([target, target + '/']);
    expect(query.mock.calls[0]?.[0]).not.toContain('rtrim');
  });

  it('preserves path equivalence for literal paths, roots and legacy Windows spellings', async () => {
    const db = useDb();
    db.exec('CREATE INDEX idx_sessions_workdir_created ON sessions(working_dir, created_at, id)');
    const extended = '\\\\?\\';
    const spellings = [
      '/', '//', '////', '\\\\', '/repo', '/repo///', '/repo.', '/repo0',
      '/repo/./a', '/repo/../a', '/repo/a', '/repo//a', '/Repo/a', '/repo/a ',
      '/repo/é', '/repo/e\u0301', '/repo/a\\b', '/repo/a/b',
      extended + '/repo/a', extended + '\\repo\\a\\',
      extended + 'UNC\\server\\share', extended + 'C:\\Users\\Work\\',
      'C:/', 'C://', 'C:\\Users\\Work', 'C:/Users/Work/', 'c:/Users/Work',
      '//server/share', '\\\\server\\share', 'relative', 'relative///',
    ];
    for (const [i, stored] of spellings.entries()) insertSession(db, 'alias-check-' + i, stored, i);

    for (const raw of spellings) {
      const target = normalizeHistoryWorkingDir(raw);
      const expected = spellings.filter(stored => normalizeHistoryWorkingDir(stored) === target).sort();
      expect((await resolveStoredWorkingDirCandidates(raw)).sort(), raw).toEqual(expected);
    }
  });

  it('keeps whitespace-distinct project identities separate', async () => {
    const db = useDb();
    insertSession(db, 'plain', '/repo/project', 1_000);
    insertSession(db, 'space', '/repo/project ', 2_000);
    expect(await resolveStoredWorkingDirCandidates('/repo/project ')).toEqual(['/repo/project ']);
    expect(await resolveStoredWorkingDirCandidates('/repo/project')).toEqual(['/repo/project']);
  });
  it('returns every stored spelling of the same physical directory, including trailing slashes', async () => {
    const db = useDb();
    insertSession(db, 's1', 'D:/Project-001', 1_000);
    insertSession(db, 's2', 'D:\\Project-001', 2_000);
    insertSession(db, 's3', 'D:\\Project-001\\', 3_000);
    insertSession(db, 's4', '\\\\?\\D:\\Project-001', 4_000);
    insertSession(db, 's5', 'D:/Project-002', 5_000);

    const candidates = await resolveStoredWorkingDirCandidates('D:\\Project-001');

    expect(candidates.sort()).toEqual(
      ['D:/Project-001', 'D:\\Project-001', 'D:\\Project-001\\', '\\\\?\\D:\\Project-001'].sort(),
    );
  });

  it('returns empty for blank input or directories absent from the DB', async () => {
    const db = useDb();
    insertSession(db, 's1', 'D:/Project-001', 1_000);

    expect(await resolveStoredWorkingDirCandidates('   ')).toEqual([]);
    expect(await resolveStoredWorkingDirCandidates(null)).toEqual([]);
    expect(await resolveStoredWorkingDirCandidates('E:/absent')).toEqual([]);
  });

  it('resolves managed dialogue cwds via the equality fast path', async () => {
    const db = useDb();
    const dialogueDir = '/tmp/xdt-test-user-data/dialogues/2026-07-04/d1';
    insertSession(db, 'd1', dialogueDir, 1_000);
    insertSession(db, 'p1', '/repo/project', 2_000);

    expect(await resolveStoredWorkingDirCandidates(dialogueDir)).toEqual([dialogueDir]);
    expect(
      await resolveStoredWorkingDirCandidates(
        '/tmp/xdt-test-user-data/dialogues/2026-07-04/absent',
      ),
    ).toEqual([]);
  });

  it('still resolves project dirs when the DB is dominated by managed dialogue rows', async () => {
    const db = useDb();
    for (let i = 0; i < 50; i += 1) {
      insertSession(db, `d${i}`, `/tmp/xdt-test-user-data/dialogues/2026-07-04/d${i}`, i);
    }
    insertSession(db, 'p1', 'D:/Project-001', 60);
    insertSession(db, 'p2', 'D:\\Project-001\\', 61);

    expect((await resolveStoredWorkingDirCandidates('D:/Project-001')).sort()).toEqual(
      ['D:/Project-001', 'D:\\Project-001\\'].sort(),
    );
  });
});

describe('listSessionsForHistory workdir filter', () => {
  it('matches trailing-slash legacy rows so counts agree with the workdir listing', async () => {
    const db = useDb();
    insertSession(db, 's1', 'D:/Project-001', 1_000);
    insertSession(db, 's2', 'D:\\Project-001\\', 2_000);

    const page = await listSessionsForHistory({
      workdir: 'D:/Project-001',
      fromMs: null,
      toMs: null,
      agentKind: null,
      includeDeleted: false,
      limit: 10,
      cursor: null,
      order: 'desc',
    });

    expect(page.items.map((s) => s.id).sort()).toEqual(['s1', 's2']);
  });
});

describe('listWorkdirsForHistory managed dialogue exclusion', () => {
  it('excludes app-managed dialogue workdirs from materialization but keeps explicit dirs', async () => {
    const db = useDb();
    insertSession(db, 'p1', '/repo/project', 1_000);
    insertSession(db, 'd1', '/tmp/xdt-test-user-data/dialogues/2026-07-04/d1', 2_000);
    insertSession(db, 'd2', '/tmp/xdt-test-user-data/dialogues/2026-07-04/d2', 3_000);
    insertSession(db, 'd3', '/repo/dialogue-target', 4_000);
    insertSession(db, 'p2', '/tmp/xdt-test-user-data/dialogues-project', 5_000);

    const page = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });

    expect(page.items.map((w) => w.workingDir).sort()).toEqual(
      [
        '/repo/dialogue-target',
        '/repo/project',
        '/tmp/xdt-test-user-data/dialogues-project',
      ].sort(),
    );
  });
});

describe('listWorkdirsForHistory cursor pagination', () => {
  it('pages without gaps or duplicates when lastSessionAt ties across mixed-case dirs', async () => {
    const db = useDb();
    const now = 5_000;
    insertSession(db, 's1', '/repo/a', now);
    insertSession(db, 's2', '/repo/B', now);
    insertSession(db, 's3', '/repo/C', now);

    for (const order of ['asc', 'desc'] as const) {
      const seen: string[] = [];
      let cursor = null as { createdAt: number; id: string } | null;
      for (let i = 0; i < 5; i += 1) {
        const page = await listWorkdirsForHistory({ limit: 1, cursor, order });
        seen.push(...page.items.map((w) => w.workingDir));
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(seen.sort()).toEqual(['/repo/B', '/repo/C', '/repo/a'].sort());
      expect(new Set(seen).size).toBe(3);
    }
  });
});
