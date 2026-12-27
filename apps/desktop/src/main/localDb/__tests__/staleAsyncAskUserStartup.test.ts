import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  acquireLease: vi.fn(),
  runPolicy: vi.fn(async () => ({ ready: true, compatibility: null })),
  loadVec: vi.fn(() => ({ loaded: false, error: 'disabled' })),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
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
});
