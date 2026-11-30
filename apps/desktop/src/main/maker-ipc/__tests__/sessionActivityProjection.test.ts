import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectSessionActivity } from '@cindy/maker-shared/session-activity';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import {
  createCanonicalSessionActivityBatchReader,
  createSessionActivityReader,
  type PersistedSessionActivityFacts,
} from '../sessionActivityProjection.js';

const islandMocks = vi.hoisted(() => ({
  snapshots: [] as ReturnType<typeof projectSessionActivity>[],
}));
vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({
    getSessionActivitySnapshots: () => islandMocks.snapshots,
    getSessionActivitySnapshot: (id: string) =>
      islandMocks.snapshots.find((item) => item.sessionId === id) ?? null,
  }),
}));

function facts(
  patch: Partial<PersistedSessionActivityFacts> = {},
): PersistedSessionActivityFacts {
  return {
    status: 'active',
    title: '任务',
    startedAt: null,
    endedAt: null,
    clearedAt: null,
    ...patch,
  };
}

function setup(opts?: {
  live?: ReturnType<typeof projectSessionActivity> | null;
  persisted?: PersistedSessionActivityFacts | null;
  terminal?: { status: 'error'; createdAt?: number };
}) {
  const deps = {
    getLiveSnapshot: vi.fn(() => opts?.live ?? null),
    getPersistedFacts: vi.fn(async () =>
      opts && 'persisted' in opts ? (opts.persisted ?? null) : facts(),
    ),
    getLatestTerminal: vi.fn(async () => opts?.terminal),
  };
  return { deps, read: createSessionActivityReader(deps) };
}

describe('canonical session activity reader', () => {
  it('uses the live Agent Island snapshot without consulting cold storage', async () => {
    const live = projectSessionActivity({
      sessionId: 'live',
      recordStatus: 'active',
      source: 'live',
      livePhase: 'needs-interaction',
      startedAtMs: 10,
      lastActivityAtMs: 20,
      currentActionSummary: '等待用户确认',
      attention: true,
    });
    const { deps, read } = setup({ live });

    await expect(read('live')).resolves.toBe(live);
    expect(deps.getPersistedFacts).not.toHaveBeenCalled();
    expect(deps.getLatestTerminal).not.toHaveBeenCalled();
  });

  it('projects a durable normal completion, record lifecycle and title workflow', async () => {
    const { read } = setup({
      persisted: facts({
        status: 'archived',
        title: '🚧#2804 会话控制面 · 待bot',
        startedAt: 100,
        endedAt: 200,
      }),
    });

    await expect(read('completed')).resolves.toMatchObject({
      sessionId: 'completed',
      recordStatus: 'archived',
      phase: 'completed',
      source: 'persisted',
      startedAtMs: 100,
      lastActivityAtMs: 200,
      currentActionSummary: '上次运行已正常结束',
      attention: false,
      workflow: {
        key: 'awaiting-bot',
        label: '待bot',
        waitingOn: 'automation',
      },
    });
  });

  it('projects an error terminal without exposing its persisted body', async () => {
    const { deps, read } = setup({
      persisted: facts({ startedAt: 100, endedAt: 150, clearedAt: 80 }),
      terminal: { status: 'error', createdAt: 175 },
    });

    await expect(read('failed')).resolves.toMatchObject({
      phase: 'error',
      lastActivityAtMs: 175,
      currentActionSummary: '上次运行出错',
      attention: true,
    });
    expect(deps.getLatestTerminal).toHaveBeenCalledWith('failed', 80);
  });

  it('marks a started turn beyond every durable close boundary as interrupted', async () => {
    const { read } = setup({
      persisted: facts({ startedAt: 300, endedAt: 200, clearedAt: 250 }),
    });

    await expect(read('interrupted')).resolves.toMatchObject({
      phase: 'error',
      startedAtMs: 300,
      lastActivityAtMs: 300,
      currentActionSummary: '上次运行未正常结束',
      attention: true,
    });
  });

  it('keeps a deleted task idle even with an unmatched persisted start', async () => {
    const { read } = setup({
      persisted: facts({ status: 'deleted', startedAt: 301, endedAt: 300 }),
    });

    await expect(read('deleted')).resolves.toMatchObject({
      recordStatus: 'deleted',
      phase: 'idle',
      currentTurnActive: false,
      attention: false,
      currentActionSummary: null,
    });
  });

  it('does not resurrect terminal state from before the clear boundary', async () => {
    const { deps, read } = setup({
      persisted: facts({
        status: 'deleted',
        title: '任务 · 等待外部系统',
        startedAt: 100,
        endedAt: 150,
        clearedAt: 200,
      }),
    });

    await expect(read('cleared')).resolves.toMatchObject({
      recordStatus: 'deleted',
      phase: 'idle',
      attention: false,
      currentActionSummary: null,
      workflow: { key: 'title:等待外部系统' },
    });
    expect(deps.getLatestTerminal).toHaveBeenCalledWith('cleared', 200);
  });

  it('fails closed to an idle fallback when the session row disappears', async () => {
    const { read } = setup({ persisted: null });
    await expect(read('missing')).resolves.toMatchObject({
      sessionId: 'missing',
      phase: 'idle',
      source: 'fallback',
    });
  });
});

// makecindy/cindy#11188 & #6513: createCanonicalSessionActivityBatchReader resolves all non-live
// sessions' terminal errors in one indexed SQLite query instead of N per-session message queries.
// Gap: single-session cases above inject a fake getLatestTerminal. Minimal failing input: 6 cold
// sessions with mixed tail states plus 1 live session. tier: unit (:memory: SQLite).
describe('createCanonicalSessionActivityBatchReader batched terminal query', () => {
  let sqlite: Database.Database | undefined;

  afterEach(() => {
    islandMocks.snapshots = [];
    clearCurrentDbClient();
    sqlite?.close();
    sqlite = undefined;
  });

  it('batches cold session tail-error lookups into a single indexed query and skips live sessions', async () => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New Maker',
        status TEXT NOT NULL DEFAULT 'active',
        cleared_at INTEGER,
        updated_at INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
      CREATE INDEX idx_messages_rewind_at ON messages (rewind_at);
    `);

    const insertSession = sqlite.prepare(
      'INSERT INTO sessions (id, cleared_at) VALUES (?, ?)',
    );
    const insertMessage = sqlite.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );

    insertSession.run('live-err', null);
    insertMessage.run('m-live', 'c-live', 'live-err', 'error', '{"code":"X"}', 50, null);

    insertSession.run('active-err', null);
    insertMessage.run('m-a1', 'c-a1', 'active-err', 'user', '"hi"', 10, null);
    insertMessage.run('m-a2', 'c-a2', 'active-err', 'error', '{"message":"boom"}', 20, null);

    insertSession.run('dismissed-err', null);
    insertMessage.run('m-d1', 'c-d1', 'dismissed-err', 'error', '{"dismissed":true}', 30, null);

    insertSession.run('cleared-err', 100);
    insertMessage.run('m-c1', 'c-c1', 'cleared-err', 'error', '{"message":"old"}', 90, null);

    insertSession.run('rewound-err', null);
    insertMessage.run('m-r1', 'c-r1', 'rewound-err', 'error', '{"message":"kept"}', 40, null);
    insertMessage.run('m-r2', 'c-r2', 'rewound-err', 'assistant', '"undone"', 50, 60);

    insertSession.run('recovered', null);
    insertMessage.run('m-ok1', 'c-ok1', 'recovered', 'error', '{"message":"earlier"}', 70, null);
    insertMessage.run('m-ok2', 'c-ok2', 'recovered', 'assistant', '"fixed"', 80, null);

    insertSession.run('legacy-err', null);
    insertMessage.run('m-l1', 'c-l1', 'legacy-err', 'error', 'plain text failure', 95, null);

    const live = projectSessionActivity({
      sessionId: 'live-err',
      recordStatus: 'active',
      source: 'live',
      livePhase: 'running',
      startedAtMs: 55,
      lastActivityAtMs: 60,
      attention: false,
    });
    islandMocks.snapshots = [live];

    const messageSelects: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, 'prepare').mockImplementation(((sqlText: string) => {
      if (/\bmessages\b/i.test(sqlText) && /^\s*select\b/i.test(sqlText)) {
        messageSelects.push(sqlText);
      }
      return origPrepare(sqlText);
    }) as typeof sqlite.prepare);

    const client = { drizzle: drizzle(sqlite, { schema }) } as unknown as DbClient;
    setCurrentDbClient(client, 'owner-1');

    const persisted = new Map<string, PersistedSessionActivityFacts>([
      ['live-err', facts({ startedAt: 55 })],
      ['active-err', facts({ startedAt: 10, endedAt: 20 })],
      ['dismissed-err', facts({ startedAt: 25, endedAt: 30 })],
      ['cleared-err', facts({ startedAt: 80, endedAt: 90, clearedAt: 100 })],
      ['rewound-err', facts({ startedAt: 35, endedAt: 40 })],
      ['recovered', facts({ startedAt: 65, endedAt: 80 })],
      ['legacy-err', facts({ startedAt: 90, endedAt: 95 })],
    ]);

    const read = createCanonicalSessionActivityBatchReader(persisted);
    const results = new Map(
      await Promise.all([...persisted.keys()].map(async (id) => [id, await read(id)] as const)),
    );

    expect(messageSelects).toHaveLength(1);
    const plan = origPrepare(`EXPLAIN QUERY PLAN ${messageSelects[0]!}`)
      .all(
        'active-err',
        'dismissed-err',
        'cleared-err',
        'rewound-err',
        'recovered',
        'legacy-err',
        'error',
      )
      .map((row) => JSON.stringify(row))
      .join('\n');
    expect(plan).toContain('idx_messages_session_created');
    expect(plan).not.toContain('idx_messages_rewind_at');

    expect(results.get('live-err')).toBe(live);
    expect(results.get('active-err')).toMatchObject({ phase: 'error', lastActivityAtMs: 20 });
    expect(results.get('dismissed-err')).toMatchObject({ phase: 'completed', attention: false });
    expect(results.get('cleared-err')).toMatchObject({ phase: 'idle', attention: false });
    expect(results.get('rewound-err')).toMatchObject({ phase: 'error', lastActivityAtMs: 40 });
    expect(results.get('recovered')).toMatchObject({ phase: 'completed', attention: false });
    expect(results.get('legacy-err')).toMatchObject({ phase: 'error', lastActivityAtMs: 95 });
  });
});
