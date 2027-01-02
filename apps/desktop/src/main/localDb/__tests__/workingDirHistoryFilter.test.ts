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
  windowsWorkingDirIo,
} from '../workingDirHistoryFilter';
import { getMessagesForHistory, listSessionsForHistory, listWorkdirsForHistory } from '../chatHistoryReader';
import { searchChatHistoryHybrid } from '../chatHistorySearch';
import { readTeammateDirectory } from '../teammateDirectory';
import * as dialogueWorkspaceSettings from '../../dialogue-workspace-settings';
import { XdtHelperToolRegistry, registerListWorkdirsTool } from '@cindy/mcps';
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
      last_activity_at INTEGER,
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
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE INDEX idx_messages_rewind_at ON messages(rewind_at) WHERE rewind_at IS NOT NULL;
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
  agentKind: 'cc' | 'codex' | 'pi' | 'acp' = 'cc',
): void {
  db.prepare(
    `INSERT INTO sessions (id, working_dir, agent_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, workingDir, agentKind, createdAt, createdAt);
}

let openDb: Database.Database | null = null;

function useDb(): Database.Database {
  const db = createLocalDb();
  openDb = db;
  setCurrentDbClient(makeTestDbClient(db), 'test-user');
  return db;
}

afterEach(() => {
  vi.restoreAllMocks();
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

describe('list_workdirs activity time', () => {
  it('reports latest session activity and orders projects by it', async () => {
    const db = useDb();
    insertSession(db, 'active-old', '/repo/active-old', 1_000);
    db.prepare("UPDATE sessions SET last_activity_at = 9_000, user_send_at = 9_000, updated_at = 9_000 WHERE id = 'active-old'").run();
    insertSession(db, 'created-recently', '/repo/created-recently', 5_000);
    db.prepare("UPDATE sessions SET last_activity_at = 5_000 WHERE id = 'created-recently'").run();
    insertSession(db, 'updated-old', '/repo/updated-old', 2_000);
    db.prepare("UPDATE sessions SET updated_at = 8_000 WHERE id = 'updated-old'").run();

    const registry = new XdtHelperToolRegistry();
    registerListWorkdirsTool(registry, { history: {
      listWorkdirs: async (args: Parameters<typeof listWorkdirsForHistory>[0]) => ({
        ok: true as const,
        page: await listWorkdirsForHistory(args),
      }),
    } as never });
    const result = await registry.call('list_workdirs', { order: 'desc', limit: 10 });
    const block = result.content[0];
    if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('text expected');
    const payload = JSON.parse(block.text) as { workdirs: Array<Record<string, unknown>> };

    expect(payload.workdirs.map((item) => [item.workingDir, item.firstSessionAt, item.lastSessionAt])).toEqual([
      ['/repo/active-old', '1970-01-01T00:00:01.000Z', '1970-01-01T00:00:09.000Z'],
      ['/repo/updated-old', '1970-01-01T00:00:02.000Z', '1970-01-01T00:00:08.000Z'],
      ['/repo/created-recently', '1970-01-01T00:00:05.000Z', '1970-01-01T00:00:05.000Z'],
    ]);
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

describe('Windows drive-letter case-insensitive history matching', () => {
  it('paginates colliding names without splitting ordinary case and separator aliases', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    insertSession(db, 'old', '\\\\?\\d:\\CAFÉ\\k\\', 1_000);
    insertSession(db, 'new', 'D:/Café/K', 2_000);
    insertSession(db, 'other', 'D:/Café/\u212A', 2_000);

    for (const order of ['asc', 'desc'] as const) {
      const first = await listWorkdirsForHistory({ limit: 1, cursor: null, order });
      expect(first.hasMore).toBe(true);
      const second = await listWorkdirsForHistory({ limit: 1, cursor: first.nextCursor, order });
      expect(second.hasMore).toBe(false);
      const expected = [
        { workingDir: 'D:/Café/K', sessionCount: 2 },
        { workingDir: 'D:/Café/\u212A', sessionCount: 1 },
      ];
      expect([...first.items, ...second.items]).toMatchObject(order === 'asc' ? expected : expected.reverse());
    }
    expect((await resolveStoredWorkingDirCandidates('d:/café/K')).sort()).toEqual(
      ['D:/Café/K', '\\\\?\\d:\\CAFÉ\\k\\'].sort(),
    );
  });

  it.each([
    ['K', '\u212A'],
    ['\u0130', 'i\u0307'],
    ['Straße', 'STRASSE'],
  ])('keeps distinct Windows projects %s and %s separate across history queries', async (left, right) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    db.exec('CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content)');
    const projects = [left, right].map((name, i) => ({ id: String(i), workdir: 'D:/Projects/' + name }));
    for (const { id, workdir } of projects) {
      insertSession(db, id, workdir, 1_000);
      db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, id, id, 'user', JSON.stringify('needle'), 1_000);
      db.prepare('INSERT INTO messages_fts VALUES (?, ?, ?, ?)').run(id, id, 'user', 'needle');
    }

    const page = { cursor: null, limit: 10, order: 'asc' } as const;
    const workdirs = await listWorkdirsForHistory(page);
    expect(workdirs.items.map(item => [item.workingDir, item.sessionCount])).toEqual(
      projects.map(p => p.workdir).sort().map(dir => [dir, 1]),
    );
    for (const { id, workdir } of projects) {
      const filter = { workdir, sessionIds: null, fromMs: null, toMs: null, agentKind: null };
      const sessions = await listSessionsForHistory({ ...filter, ...page, includeDeleted: false });
      expect(sessions.items.map(item => item.id)).toEqual([id]);
      const messages = await getMessagesForHistory({ ...filter, ...page, roles: null, includeRewound: false });
      expect(messages.items.map(item => item.sessionId)).toEqual([id]);
      const search = await searchChatHistoryHybrid({
        ...filter, query: 'needle', roles: null, contextRadius: 0, skipVector: true, limit: 10, offset: 0,
      });
      expect(search.hits.map(hit => hit.sessionId)).toEqual([id]);
    }
  });

  it('keeps existing case-sensitive sibling directories separate across history queries', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const existing = new Map<string, string>([
      ['D:/Projects/Foo', 'D:\\Projects\\Foo'],
      ['D:/Projects/foo', 'D:\\Projects\\foo'],
    ]);
    vi.spyOn(windowsWorkingDirIo, 'realpath').mockImplementation(async (candidate) => {
      const hit = existing.get(candidate);
      if (hit) return hit;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const db = useDb();
    db.exec('CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content)');
    const projects = [
      { id: 'upper', workdir: 'D:/Projects/Foo' },
      { id: 'lower', workdir: 'D:/Projects/foo' },
    ];
    for (const [index, { id, workdir }] of projects.entries()) {
      insertSession(db, id, workdir, 1_000 + index);
      db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, id, id, 'user', JSON.stringify('needle'), 1_000 + index);
      db.prepare('INSERT INTO messages_fts VALUES (?, ?)').run(id, 'needle');
    }

    const page = { cursor: null, limit: 10, order: 'desc' } as const;
    const workdirs = await listWorkdirsForHistory(page);
    expect(workdirs.items.map(item => [item.workingDir, item.sessionCount])).toEqual([
      ['D:/Projects/foo', 1],
      ['D:/Projects/Foo', 1],
    ]);
    expect(await resolveStoredWorkingDirCandidates('D:/Projects/Foo')).toEqual(['D:/Projects/Foo']);
    expect(await resolveStoredWorkingDirCandidates('D:/Projects/foo')).toEqual(['D:/Projects/foo']);
    for (const { id, workdir } of projects) {
      const filter = { workdir, sessionIds: null, fromMs: null, toMs: null, agentKind: null };
      const sessions = await listSessionsForHistory({ ...filter, ...page, includeDeleted: false });
      expect(sessions.items.map(item => item.id)).toEqual([id]);
      const messages = await getMessagesForHistory({ ...filter, ...page, roles: null, includeRewound: false });
      expect(messages.items.map(item => item.sessionId)).toEqual([id]);
      const search = await searchChatHistoryHybrid({
        ...filter, query: 'needle', roles: null, contextRadius: 0, skipVector: true, limit: 10, offset: 0,
      });
      expect(search.hits.map(hit => hit.sessionId)).toEqual([id]);
    }
  });

  it('still merges case aliases of an existing case-insensitive directory', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(windowsWorkingDirIo, 'realpath').mockImplementation(async (candidate) => {
      if (candidate.toLowerCase() === 'd:/projects/project') return 'D:\\Projects\\Project';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const db = useDb();
    insertSession(db, 'a', 'D:/Projects/Project', 1_000);
    insertSession(db, 'b', 'd:/projects/project', 2_000);

    const workdirs = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });
    expect(workdirs.items).toMatchObject([{ workingDir: 'd:/projects/project', sessionCount: 2 }]);
    expect((await resolveStoredWorkingDirCandidates('D:/Projects/Project')).sort()).toEqual([
      'D:/Projects/Project', 'd:/projects/project',
    ]);
    expect((await resolveStoredWorkingDirCandidates('D:\\Projects\\Project')).sort()).toEqual([
      'D:/Projects/Project', 'd:/projects/project',
    ]);
  });

  it('matches drive-letter case, intermediate folder case, and mixed slashes on win32', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    insertSession(db, 's1', 'D:/Users/Alice/Project-001', 1_000, 'cc');
    insertSession(db, 's2', 'd:\\Users\\Alice\\Project-001', 2_000, 'codex');
    insertSession(db, 's3', 'D:\\users\\alice\\project-001\\', 3_000, 'pi');
    insertSession(db, 's4', '\\\\?\\d:\\USERS\\ALICE\\PROJECT-001', 4_000, 'cc');
    insertSession(db, 'other', 'D:/Users/Alice/Project-002', 5_000, 'cc');

    const expectedStored = [
      'D:/Users/Alice/Project-001',
      'd:\\Users\\Alice\\Project-001',
      'D:\\users\\alice\\project-001\\',
      '\\\\?\\d:\\USERS\\ALICE\\PROJECT-001',
    ].sort();

    expect((await resolveStoredWorkingDirCandidates('D:/Users/Alice/Project-001')).sort()).toEqual(
      expectedStored,
    );
    expect((await resolveStoredWorkingDirCandidates('d:\\users\\alice\\project-001')).sort()).toEqual(
      expectedStored,
    );

    const sessionsPage = await listSessionsForHistory({
      workdir: 'D:\\Users\\Alice\\Project-001',
      fromMs: null,
      toMs: null,
      agentKind: null,
      includeDeleted: false,
      limit: 10,
      cursor: null,
      order: 'desc',
    });
    expect(sessionsPage.items.map((s) => s.id).sort()).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('merges drive-letter case variants in listWorkdirsForHistory using the most recently used spelling regardless of sort order', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    insertSession(db, 's1', 'd:/users/alice/project-001', 1_000, 'cc');
    insertSession(db, 's2', 'D:\\Users\\Alice\\Project-001', 3_000, 'codex');
    insertSession(db, 's3', 'D:/users/Alice/project-001/', 2_000, 'pi');

    for (const order of ['desc', 'asc'] as const) {
      const page = await listWorkdirsForHistory({ limit: 10, cursor: null, order });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toEqual({
        workingDir: 'D:/Users/Alice/Project-001',
        sessionCount: 3,
        firstSessionAt: 1_000,
        lastSessionAt: 3_000,
        agentKinds: expect.arrayContaining(['cc', 'codex', 'pi']),
      });
      expect(page.items[0]!.agentKinds).toHaveLength(3);
    }
  });

  it('uses deterministic tie-breaking when merged drive-letter variants share the same lastSessionAt', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    insertSession(db, 's1', 'd:/Users/Alice/Repo', 5_000);
    insertSession(db, 's2', 'D:/Users/Alice/Repo', 5_000);

    const descPage = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });
    const ascPage = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'asc' });
    expect(descPage.items).toHaveLength(1);
    expect(ascPage.items).toHaveLength(1);
    expect(descPage.items[0]!.workingDir).toBe('D:/Users/Alice/Repo');
    expect(ascPage.items[0]!.workingDir).toBe('D:/Users/Alice/Repo');
  });

  it('keeps managed Windows dialogues out of project groups and resolves only the exact child', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(dialogueWorkspaceSettings, 'dialogueWorkspaceRoots').mockReturnValue(['D:\\Dialogues']);
    const db = useDb();
    insertSession(db, 'first', 'd:/dialogues/K', 1_000);
    insertSession(db, 'second', 'd:/dialogues/k', 2_000);

    expect((await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'asc' })).items).toEqual([]);
    expect(await resolveStoredWorkingDirCandidates('d:/dialogues/K')).toEqual(['d:/dialogues/K']);
  });

  it('does not treat a project under a lowercase collision as a managed dialogue', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(dialogueWorkspaceSettings, 'dialogueWorkspaceRoots').mockReturnValue(['D:/K']);
    const db = useDb();
    insertSession(db, 'managed', 'D:/K/Repo', 1_000);
    insertSession(db, 'old', 'd:/\u212A/repo', 2_000);
    insertSession(db, 'new', 'D:/\u212A/Repo', 3_000);

    const groups = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });
    expect(groups.items).toMatchObject([{ workingDir: 'D:/\u212A/Repo', sessionCount: 2 }]);
    expect((await resolveStoredWorkingDirCandidates('D:/\u212A/Repo')).sort()).toEqual([
      'D:/\u212A/Repo', 'd:/\u212A/repo',
    ]);
    expect(await resolveStoredWorkingDirCandidates('D:/K/Repo')).toEqual(['D:/K/Repo']);
  });

  it('finds every spelling when the project is the dialogue root itself on win32', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(dialogueWorkspaceSettings, 'dialogueWorkspaceRoots').mockReturnValue(['D:\\Work']);
    const db = useDb();
    insertSession(db, 'upper', 'D:/Work', 1000);
    insertSession(db, 'lower', 'd:/work', 2000);

    const workdirs = await listWorkdirsForHistory({ limit: 50, cursor: null, order: 'desc' });
    expect(workdirs.items).toMatchObject([{ workingDir: 'd:/work', sessionCount: 2 }]);
    expect((await resolveStoredWorkingDirCandidates('d:/work')).sort()).toEqual(['D:/Work', 'd:/work']);
  });

  it('keeps WSL paths and regular UNC shares case-sensitive on win32', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const db = useDb();
    insertSession(db, 'wsl1', '\\\\wsl$\\Ubuntu\\home\\Alice\\Repo', 1_000);
    insertSession(db, 'wsl2', '\\\\wsl$\\Ubuntu\\home\\alice\\repo', 2_000);
    insertSession(db, 'wsll1', '\\\\wsl.localhost\\Ubuntu\\home\\Alice\\Repo', 3_000);
    insertSession(db, 'wsll2', '\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo', 4_000);
    insertSession(db, 'unc1', '\\\\server\\share\\Repo', 5_000);
    insertSession(db, 'unc2', '\\\\server\\share\\repo', 6_000);

    expect(await resolveStoredWorkingDirCandidates('\\\\wsl$\\Ubuntu\\home\\Alice\\Repo')).toEqual([
      '\\\\wsl$\\Ubuntu\\home\\Alice\\Repo',
    ]);
    expect(await resolveStoredWorkingDirCandidates('\\\\wsl.localhost\\Ubuntu\\home\\Alice\\Repo')).toEqual([
      '\\\\wsl.localhost\\Ubuntu\\home\\Alice\\Repo',
    ]);
    expect(await resolveStoredWorkingDirCandidates('\\\\server\\share\\Repo')).toEqual([
      '\\\\server\\share\\Repo',
    ]);

    const page = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });
    expect(page.items.map((w) => w.workingDir).sort()).toEqual([
      '//server/share/Repo',
      '//server/share/repo',
      '//wsl$/Ubuntu/home/Alice/Repo',
      '//wsl$/Ubuntu/home/alice/repo',
      '//wsl.localhost/Ubuntu/home/Alice/Repo',
      '//wsl.localhost/Ubuntu/home/alice/repo',
    ]);
  });

  it.each(['darwin', 'linux'] as const)('preserves exact case-sensitive matching on %s', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const db = useDb();
    insertSession(db, 'p1', '/repo/Foo', 1_000);
    insertSession(db, 'p2', '/repo/foo', 2_000);
    insertSession(db, 'w1', 'D:/Project-001', 3_000);
    insertSession(db, 'w2', 'd:/project-001', 4_000);

    expect(await resolveStoredWorkingDirCandidates('/repo/Foo')).toEqual(['/repo/Foo']);
    expect(await resolveStoredWorkingDirCandidates('D:/Project-001')).toEqual(['D:/Project-001']);

    const page = await listWorkdirsForHistory({ limit: 10, cursor: null, order: 'desc' });
    expect(page.items.map((w) => w.workingDir).sort()).toEqual([
      '/repo/Foo',
      '/repo/foo',
      'D:/Project-001',
      'd:/project-001',
    ]);
  });
});
