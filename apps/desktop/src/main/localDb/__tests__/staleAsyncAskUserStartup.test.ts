import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  info: vi.fn(),
  acquireLease: vi.fn(),
  runPolicy: vi.fn(async () => ({ ready: true, compatibility: null })),
  loadVec: vi.fn(() => ({ loaded: false, error: 'disabled' })),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: h.info, warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: h.info, warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../schemaMigrationLease', () => ({
  acquireSchemaStartupLease: h.acquireLease,
}));
vi.mock('../schemaStartupPolicy', () => ({
  runSchemaStartupPolicy: h.runPolicy,
}));
vi.mock('../sqliteVecLoader', () => ({
  configureSqliteVecExtPath: vi.fn(),
  loadSqliteVec: h.loadVec,
  resetSqliteVecState: vi.fn(),
}));
vi.mock('../modelDefaultsProfile', () => ({
  ownerDatabasePath: (userDataDir: string, ownerId: string) => path.join(userDataDir, `${ownerId}.db`),
  prepareModelDefaultsProfile: vi.fn(),
}));
vi.mock('../registerCjkSeg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registerCjkSeg')>()),
  ensureCjkFtsTempTriggersInstalled: vi.fn(),
}));
vi.mock('../../workspace-migration/service.js', () => ({
  recoverWorkspaceMovesAtStartup: vi.fn(async () => undefined),
}));
vi.mock('../../session-import/titleRepair.js', () => ({
  repairImportedSessionTitlesAtStartup: vi.fn(),
}));

import { openOwnerDatabase } from '../startupCore';
import * as schema from '../schema';
import {
  cancelPendingAsyncAskUserByRequestId,
  reconcileStaleAsyncAskUserRows,
  reconcileStaleAsyncAskUserRowsAtStartup,
} from '../staleAsyncAskUserReconcile';

function initSchemaWithAuthorityIndex(db: Database.Database): void {
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cleared_at INTEGER
    );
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
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    CREATE INDEX idx_messages_session_visible ON messages(session_id, created_at)
      WHERE "messages"."role" IN ('user', 'assistant') AND "messages"."rewind_at" IS NULL;
    CREATE INDEX idx_messages_session_authority ON messages(session_id, created_at)
      WHERE "messages"."role" IN ('user', 'ask_user', 'plan_review') AND "messages"."rewind_at" IS NULL;
    INSERT INTO sessions (id) VALUES ('s1');
  `);
}

function insertAsyncPending(db: Database.Database, id: string, requestId: string, createdAt = 1000): void {
  db.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    id,
    's1',
    'ask_user',
    JSON.stringify({
      requestId,
      delivery: 'async',
      questions: [{ question: 'Still open?' }],
      status: 'pending',
      answers: null,
    }),
    createdAt,
  );
}

function readStatus(db: Database.Database, id: string): string {
  const row = db.prepare('SELECT content FROM messages WHERE id = ?').get(id) as { content: string };
  return (JSON.parse(row.content) as { status: string }).status;
}

describe('stale async ask_user startup lease ordering and query plan', () => {
  let tmpDir: string;
  let drizzleDir: string;
  let dbPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-stale-async-startup-'));
    drizzleDir = path.join(tmpDir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    dbPath = path.join(tmpDir, 'owner-1.db');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('startupCore reconciles stale async ask_user rows while still holding the writer lease', async () => {
    const seed = new Database(dbPath);
    initSchemaWithAuthorityIndex(seed);
    insertAsyncPending(seed, 'stale-before-open', 'async-stale-1', 1000);
    seed.close();

    let releaseCount = 0;
    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'writer',
      newlyAcquired: true,
      lease: {
        kind: 'writer',
        release: () => {
          releaseCount += 1;
          const peer = new Database(dbPath);
          try {
            insertAsyncPending(peer, 'live-after-release', 'async-live-1', 2000);
          } finally {
            peer.close();
          }
        },
      },
    });

    const opened = await openOwnerDatabase({
      userDataDir: tmpDir,
      ownerId: 'owner-1',
      isPackaged: false,
      drizzleDir,
    });
    try {
      expect(releaseCount).toBe(1);
      expect(readStatus(opened.db, 'stale-before-open')).toBe('cancelled');
      expect(readStatus(opened.db, 'live-after-release')).toBe('pending');
    } finally {
      opened.db.close();
    }
  });

  it('startupCore does not reconcile stale async ask_user rows under a reader lease', async () => {
    const seed = new Database(dbPath);
    initSchemaWithAuthorityIndex(seed);
    insertAsyncPending(seed, 'stale-reader', 'async-reader-1', 1000);
    seed.close();

    h.acquireLease.mockResolvedValueOnce({
      acquired: true,
      kind: 'reader',
      newlyAcquired: true,
      lease: { kind: 'reader', release: vi.fn() },
    });

    const opened = await openOwnerDatabase({
      userDataDir: tmpDir,
      ownerId: 'owner-1',
      isPackaged: true,
      drizzleDir,
    });
    try {
      expect(readStatus(opened.db, 'stale-reader')).toBe('pending');
    } finally {
      opened.db.close();
    }
  });

  it('uses idx_messages_session_authority for startup and per-request async ask_user reconciliation', async () => {
    const db = new Database(':memory:');
    try {
      initSchemaWithAuthorityIndex(db);
      const ins = db.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      db.transaction(() => {
        for (let i = 0; i < 1000; i += 1) {
          const role = i % 20 === 0 ? 'user' : 'tool_result';
          ins.run(`m-${i}`, `m-${i}`, i % 2 === 0 ? 's1' : 's2', role, '{}', i);
        }
        ins.run(
          'ask-1',
          'ask-1',
          's1',
          'ask_user',
          JSON.stringify({ requestId: 'async-plan-1', delivery: 'async', status: 'pending', answers: null }),
          2000,
        );
      })();
      db.exec('ANALYZE');

      const plans: Array<{ sql: string; detail: string }> = [];
      const rawPrepare = db.prepare.bind(db);
      db.prepare = ((sqlText: string) => {
        const stmt = rawPrepare(sqlText);
        if (/^\s*UPDATE\s+"?messages"?\b/i.test(sqlText)) {
          const origRun = stmt.run.bind(stmt);
          const origAll = stmt.all.bind(stmt);
          const capture = (args: unknown[]) => {
            const rows = rawPrepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...args) as Array<{ detail: string }>;
            plans.push({ sql: sqlText, detail: rows.map((r) => r.detail).join('\n') });
          };
          stmt.run = (...args: unknown[]) => {
            capture(args);
            return origRun(...args);
          };
          stmt.all = (...args: unknown[]) => {
            capture(args);
            return origAll(...args);
          };
        }
        return stmt;
      }) as Database.Database['prepare'];

      expect(reconcileStaleAsyncAskUserRows(db, 1234)).toBe(1);
      expect(plans).toHaveLength(1);
      expect(plans[0]!.detail).toContain('idx_messages_session_authority');
      expect(plans[0]!.detail).not.toMatch(/^SCAN messages$/m);

      insertAsyncPending(db, 'ask-2', 'async-plan-2', 3000);
      plans.length = 0;
      const client = { drizzle: drizzle(db, { schema }) } as never;
      const updated = await cancelPendingAsyncAskUserByRequestId(client, 's1', 'async-plan-2', 5678);
      expect(updated).toHaveLength(1);
      expect(plans).toHaveLength(1);
      expect(plans[0]!.detail).toContain('idx_messages_session_authority');
      expect(plans[0]!.detail).not.toContain('idx_messages_session_created');
    } finally {
      db.close();
    }
  });

  const indexes = ['idx_messages_session_authority', 'idx_messages_session_visible'];

  function seedEveryCardKind(db: Database.Database): string[] {
    const insert = db.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const expected: string[] = [];
    const add = (id: string, role: string, content: unknown, rewindAt: number | null = null, createdAt = 1000) => {
      for (const session of ['s1', 's2']) {
        insert.run(`${session}-${id}`, id, session, role, typeof content === 'string' ? content : JSON.stringify(content), null, createdAt, rewindAt);
      }
    };
    const stale = (id: string, content: Record<string, unknown>, createdAt?: number) => {
      add(id, 'ask_user', { status: 'pending', answers: null, ...content }, null, createdAt);
      expected.push(`s1-${id}`, `s2-${id}`);
    };
    db.transaction(() => {
      for (let i = 0; i < 40; i += 1) {
        add(`user-${i}`, 'user', { text: 'hi', status: 'pending', delivery: 'async' });
        add(`assistant-${i}`, 'assistant', { text: 'ok', status: 'pending', delivery: 'async' });
        if (i % 8 === 0) stale(`same-time-${i}`, { requestId: `r-${i}`, delivery: 'async' });
      }
      stale('by-prefix', { requestId: 'async-question:1' }, 1);
      stale('by-codex', { requestId: 'codex:conn:async:turn:item' }, 9_000_000_000_000);
      add('blocking', 'ask_user', { requestId: 'sync-1', status: 'pending' });
      add('answered', 'ask_user', { requestId: 'r-a', delivery: 'async', status: 'answered', answers: { q: 'yes' } });
      add('cancelled', 'ask_user', { requestId: 'r-c', delivery: 'async', status: 'cancelled', answers: {} });
      add('rewound', 'ask_user', { requestId: 'r-w', delivery: 'async', status: 'pending' }, 2000);
      add('bad-json', 'ask_user', '{not-json');
      add('plan', 'plan_review', { requestId: 'r-p', delivery: 'async', status: 'pending' });
      add('tool', 'tool_result', { requestId: 'r-t', delivery: 'async', status: 'pending' });
    })();
    return expected.sort();
  }

  it.each([
    ['both indexes', [], false],
    ['both indexes and fresh statistics', [], true],
    ['no authority index', [indexes[0]!], false],
    ['no visible index', [indexes[1]!], false],
    ['neither index', indexes, false],
  ])('cancels exactly the cards the full predicate selects with %s', (_name, missing, analyzed) => {
    const db = new Database(':memory:');
    try {
      initSchemaWithAuthorityIndex(db);
      for (const name of missing) db.exec(`DROP INDEX ${name}`);
      const expected = seedEveryCardKind(db);
      if (analyzed) db.exec('ANALYZE');
      const selectStale = db.prepare(`
        SELECT id FROM messages NOT INDEXED
        WHERE role = 'ask_user' AND rewind_at IS NULL AND json_valid(content)
          AND json_extract(content, '$.status') = 'pending'
          AND (json_extract(content, '$.delivery') = 'async'
            OR json_extract(content, '$.requestId') GLOB 'async-question:*'
            OR json_extract(content, '$.requestId') GLOB 'codex:*:async:*')
        ORDER BY id`).pluck();
      expect(selectStale.all()).toEqual(expected);
      const rows = () => (db.prepare('SELECT * FROM messages ORDER BY id').all() as Array<{ id: string; content: string; agent_meta: string | null }>)
        .map((row) => ({ ...row, agent_meta: row.agent_meta && JSON.parse(row.agent_meta) as unknown }));
      const before = rows();

      expect(reconcileStaleAsyncAskUserRows(db, 1234)).toBe(expected.length);
      expect(rows()).toEqual(before.map((row) => expected.includes(row.id) ? {
        ...row,
        content: JSON.stringify({ ...JSON.parse(row.content), status: 'cancelled', answers: {} }),
        agent_meta: { autoReviewUserText: { acceptedAt: 1234, text: '' } },
      } : row));
      expect(reconcileStaleAsyncAskUserRows(db, 5678)).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each([true, false])('never loads user messages from the table to find stale cards (analyzed: %s)', (analyzed) => {
    const db = new Database(':memory:');
    try {
      initSchemaWithAuthorityIndex(db);
      const insert = db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, '{}', ?)",
      );
      db.transaction(() => {
        for (let i = 0; i < 20_000; i += 1) {
          const role = i % 50 === 0 ? 'user' : i % 50 === 1 ? 'assistant' : 'tool_result';
          insert.run(`m-${i}`, `m-${i}`, `s${i % 50}`, role, i);
        }
      })();
      insertAsyncPending(db, 'ask-1', 'async-1', 30_000);
      if (analyzed) db.exec('ANALYZE');
      const statements: string[] = [];
      const prepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        statements.push(sql);
        return prepare(sql);
      }) as Database.Database['prepare'];
      expect(reconcileStaleAsyncAskUserRows(db, 1234)).toBe(1);
      const update = statements.find((sql) => /^\s*UPDATE\b/.test(sql))!;

      const plan = (prepare(`EXPLAIN QUERY PLAN ${update}`).all(1234) as Array<{ detail: string }>).map(({ detail }) => detail);
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH messages USING INTEGER PRIMARY KEY/));
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH visible USING INDEX idx_messages_session_visible \(session_id=\? AND created_at=\? AND rowid=\?\)/));
      const { rootpage } = prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get() as { rootpage: number };
      const program = prepare(`EXPLAIN ${update}`).all(1234) as Array<{ opcode: string; p1: number; p2: number }>;
      const cursorsOn = (...opcodes: string[]) => program.filter(({ opcode, p2 }) => opcodes.includes(opcode) && p2 === rootpage).map(({ p1 }) => p1);
      const columnReads = new Set(program.filter(({ opcode }) => opcode === 'Column').map(({ p1 }) => p1));
      const updated = cursorsOn('OpenWrite');
      expect(updated).toHaveLength(1);
      expect(new Set(cursorsOn('OpenRead')).size).toBe(3);
      expect(cursorsOn('OpenRead').filter((cursor) => columnReads.has(cursor))).toEqual(updated);
    } finally {
      db.close();
    }
  });

  it.each([['finds cards', 1], ['finds nothing', 0]])('logs how long startup reconciliation took when it %s', (_name, cards) => {
    const db = new Database(':memory:');
    try {
      initSchemaWithAuthorityIndex(db);
      if (cards) insertAsyncPending(db, 'ask-1', 'async-1');
      reconcileStaleAsyncAskUserRowsAtStartup(db);
      expect(h.info.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
        { event: 'localDb.reconcile.staleAsyncAskUser.cleared', cleared: cards, elapsedMs: expect.any(Number) },
      ]);
    } finally {
      db.close();
    }
  });
});
