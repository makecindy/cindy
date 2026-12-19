import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { installDeletedTaskVectorCleanup } from '../../localDb/deletedTaskVectors.js';
import { runMigrationReplay } from '../../localDb/migrationRunner.js';
import { buildDbWorkerBundle, createMigratedSmokeDb } from '../../localDb/__tests__/dbWorkerTestUtils.js';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils.js';
import {
  runPruneCompanionHotWindow,
  type PruneCompanionHotWindowArgs,
} from '../../localDb/worker/opHandlers/companionHotWindowPruneTx.js';
import {
  COMPANION_HOT_WINDOW_KEEP_MS,
  pruneCompanionHotWindowTick,
} from '../hotWindowPrune.js';
import { createCompanionHomeRegistry } from '../homes.js';
import { MIRROR_ATTACHMENT_MAX_BYTES } from '../mirror.js';
import { startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../runtime.js';
import { createCompanionCloudState } from '../state.js';

const DRIZZLE_DIR = path.resolve(__dirname, '../../../../drizzle');
const DAY_MS = 24 * 60 * 60_000;

function createPruneSchemaDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'active',
      list_preview TEXT,
      list_message_count INTEGER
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
    CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
    CREATE VIRTUAL TABLE messages_fts USING fts5(content);
    CREATE TABLE messages_fts_map (msg_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL);
    CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (content) VALUES (NEW.content);
      INSERT INTO messages_fts_map (msg_id, fts_rowid) VALUES (NEW.id, last_insert_rowid());
    END;
    CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = (SELECT fts_rowid FROM messages_fts_map WHERE msg_id = OLD.id);
      DELETE FROM messages_fts_map WHERE msg_id = OLD.id;
    END;
    CREATE TABLE embedding_jobs (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      source_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 0,
      model_id TEXT NOT NULL DEFAULT 'm1',
      vec_table TEXT NOT NULL DEFAULT 'chat_messages_vec_v1',
      status TEXT NOT NULL DEFAULT 'done',
      attempts INTEGER NOT NULL DEFAULT 0,
      scheduled_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE chat_messages_vec_v1 (rowid INTEGER PRIMARY KEY, embedding BLOB);
    CREATE TABLE deleted_chat_vector_rows (rowid INTEGER PRIMARY KEY);
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  installDeletedTaskVectorCleanup(db);
  return db;
}

function seedMessage(
  db: Database.Database,
  row: {
    id: string;
    clientId?: string;
    sessionId: string;
    role: string;
    content: string;
    agentMeta?: string | null;
    createdAt: number;
    rewindAt?: number | null;
  },
) {
  db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.clientId ?? `cid:${row.id}`,
    row.sessionId,
    row.role,
    row.content,
    row.agentMeta ?? null,
    row.createdAt,
    row.rewindAt ?? null,
  );
}

function createMemoryState() {
  let raw: string | null = null;
  return createCompanionCloudState({
    filePath: 'mem://companion-state.json',
    io: {
      read: () => raw,
      write: (_filePath, contents) => { raw = contents; },
    },
  });
}

describe('runPruneCompanionHotWindow', () => {
  const openDbs: Database.Database[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) db.close();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces Gate 4 (no context_rebuild boundary) and Gate 5 (below hot window visible count)', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    const now = 200 * DAY_MS;
    db.prepare("INSERT INTO sessions (id, status, list_preview, list_message_count) VALUES ('s1', 'active', 'latest', 20)").run();
    for (let i = 0; i < 20; i += 1) {
      seedMessage(db, {
        id: `m-${String(i).padStart(3, '0')}`,
        sessionId: 's1',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `hello ${i}`,
        createdAt: (10 + i) * DAY_MS,
      });
    }

    const noBoundary = runPruneCompanionHotWindow(db, {
      sessionId: 's1',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs: now - COMPANION_HOT_WINDOW_KEEP_MS,
      keepVisibleMessages: 5,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(noBoundary.deletedCount).toBe(0);
    expect(noBoundary.skipReason).toBe('no_boundary');

    seedMessage(db, {
      id: 'ctx-1',
      sessionId: 's1',
      role: 'context_rebuild',
      content: 'rebuild',
      createdAt: 150 * DAY_MS,
    });

    const belowWindow = runPruneCompanionHotWindow(db, {
      sessionId: 's1',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs: now - COMPANION_HOT_WINDOW_KEEP_MS,
      keepVisibleMessages: 25,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(belowWindow.deletedCount).toBe(0);
    expect(belowWindow.skipReason).toBe('below_hot_window');
  });

  it('enforces Gates 2, 3, 4, 5, 6 and cleans FTS, vectors, embedding_jobs, media_refs, and list_message_count', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    const now = 200 * DAY_MS;
    const keepAfterMs = now - COMPANION_HOT_WINDOW_KEEP_MS;
    const since = 40 * DAY_MS;
    const boundaryAt = 120 * DAY_MS;
    const mirrorAt = 100 * DAY_MS;

    db.prepare("INSERT INTO sessions (id, status, list_preview, list_message_count) VALUES ('s1', 'active', 'recent preview', 99)").run();

    seedMessage(db, { id: 'pre-since', sessionId: 's1', role: 'user', content: 'before cloud sync', createdAt: 30 * DAY_MS });
    seedMessage(db, { id: 'del-user', clientId: 'cid-del-user', sessionId: 's1', role: 'user', content: 'old mirrored message alpha', createdAt: 50 * DAY_MS });
    seedMessage(db, { id: 'del-tool', sessionId: 's1', role: 'tool_result', content: 'old huge tool result', createdAt: 51 * DAY_MS });
    seedMessage(db, {
      id: 'keep-private',
      sessionId: 's1',
      role: 'assistant',
      content: 'private bot reply',
      agentMeta: JSON.stringify({ botPrivateReply: true }),
      createdAt: 52 * DAY_MS,
    });
    seedMessage(db, {
      id: 'keep-pending',
      sessionId: 's1',
      role: 'assistant',
      content: 'pending sampling reply',
      agentMeta: JSON.stringify({ samplingAttemptPending: { runtimeId: 'rt-1' } }),
      createdAt: 53 * DAY_MS,
    });
    seedMessage(db, {
      id: 'keep-oversized',
      sessionId: 's1',
      role: 'user',
      content: JSON.stringify({ text: 'huge file', files: [{ name: 'big.zip', size: MIRROR_ATTACHMENT_MAX_BYTES + 1 }] }),
      createdAt: 54 * DAY_MS,
    });
    seedMessage(db, {
      id: 'keep-rewound',
      sessionId: 's1',
      role: 'user',
      content: 'rewound visible msg',
      createdAt: 55 * DAY_MS,
      rewindAt: 56 * DAY_MS,
    });
    seedMessage(db, { id: 'keep-tombstone', sessionId: 's1', role: 'message_tombstone', content: '', createdAt: 56 * DAY_MS });
    seedMessage(db, { id: 'keep-tool-use', sessionId: 's1', role: 'tool_use', content: JSON.stringify({ name: 'bash', input: { command: 'echo old' } }), createdAt: 57 * DAY_MS });
    seedMessage(db, { id: 'keep-tool-result', sessionId: 's1', role: 'tool_result', content: JSON.stringify({ content: 'old output' }), createdAt: 58 * DAY_MS });
    seedMessage(db, { id: 'keep-ask-user', sessionId: 's1', role: 'ask_user', content: JSON.stringify({ question: 'continue?', answers: { q1: 'yes' } }), createdAt: 59 * DAY_MS });
    seedMessage(db, { id: 'keep-plan-review', sessionId: 's1', role: 'plan_review', content: JSON.stringify({ plan: 'old plan' }), createdAt: 60 * DAY_MS });
    seedMessage(db, {
      id: 'keep-commentary',
      sessionId: 's1',
      role: 'assistant',
      content: 'old commentary',
      agentMeta: JSON.stringify({ assistantPhase: 'commentary' }),
      createdAt: 61 * DAY_MS,
    });
    seedMessage(db, {
      id: 'keep-subagent',
      sessionId: 's1',
      role: 'assistant',
      content: 'old subagent reply',
      agentMeta: JSON.stringify({ parentToolUseId: 'toolu_abc' }),
      createdAt: 62 * DAY_MS,
    });
    seedMessage(db, { id: 'keep-direct', clientId: 'chat-direct:x', sessionId: 's1', role: 'assistant', content: 'direct cloud row', createdAt: 63 * DAY_MS });
    seedMessage(db, { id: 'keep-history', clientId: 'cloud-history:x', sessionId: 's1', role: 'user', content: 'imported cloud history', createdAt: 64 * DAY_MS });
    seedMessage(db, { id: 'keep-synthetic', sessionId: 's1', role: 'user', content: '[UI_ACTION_TRIGGER] The previous turn errored', createdAt: 65 * DAY_MS });
    seedMessage(db, {
      id: 'keep-hidden-input',
      sessionId: 's1',
      role: 'user',
      content: 'auto resume input',
      agentMeta: JSON.stringify({ autoResume: true }),
      createdAt: 66 * DAY_MS,
    });
    seedMessage(db, {
      id: 'keep-failed-sampling',
      sessionId: 's1',
      role: 'assistant',
      content: 'failed attempt',
      agentMeta: JSON.stringify({ failedSamplingAttempt: { at: 1 } }),
      createdAt: 67 * DAY_MS,
    });
    seedMessage(db, { id: 'keep-empty', sessionId: 's1', role: 'assistant', content: '', createdAt: 68 * DAY_MS });
    seedMessage(db, { id: 'del-at-mirror-a', sessionId: 's1', role: 'assistant', content: 'at mirror cursor a', createdAt: mirrorAt });
    seedMessage(db, { id: 'keep-at-mirror-z', sessionId: 's1', role: 'assistant', content: 'past mirror cursor z', createdAt: mirrorAt });
    seedMessage(db, { id: 'keep-post-mirror', sessionId: 's1', role: 'user', content: 'after mirror cursor', createdAt: 110 * DAY_MS });
    seedMessage(db, { id: 'ctx-rebuild', sessionId: 's1', role: 'context_rebuild', content: 'rebuild marker', createdAt: boundaryAt });
    for (let i = 0; i < 4; i += 1) {
      seedMessage(db, {
        id: `hot-${i}`,
        sessionId: 's1',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `hot message ${i}`,
        createdAt: keepAfterMs + (i + 1) * DAY_MS,
      });
    }

    const jobInfo = db.prepare("INSERT INTO embedding_jobs (source, source_id) VALUES ('chat', 'del-user')").run();
    db.prepare("INSERT INTO chat_messages_vec_v1 (rowid, embedding) VALUES (?, X'01')").run(Number(jobInfo.lastInsertRowid));
    const keepJobInfo = db.prepare("INSERT INTO embedding_jobs (source, source_id) VALUES ('chat', 'pre-since')").run();
    db.prepare("INSERT INTO chat_messages_vec_v1 (rowid, embedding) VALUES (?, X'02')").run(Number(keepJobInfo.lastInsertRowid));

    db.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('mr-1', 'h1', 'message', 'del-user', 1)").run();
    db.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('mr-2', 'h2', 'message', 'cid-del-user', 1)").run();
    db.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('mr-keep', 'h3', 'bot-avatar', 'del-user', 1)").run();

    const batches: Array<ReturnType<typeof runPruneCompanionHotWindow>> = [];
    let afterCursor: ReturnType<typeof runPruneCompanionHotWindow>['nextCursor'] = null;
    for (let i = 0; i < 10; i += 1) {
      const result = runPruneCompanionHotWindow(db, {
        sessionId: 's1',
        mirrorCreatedAt: mirrorAt,
        mirrorId: 'del-at-mirror-a',
        minCreatedAt: since,
        keepAfterMs,
        keepVisibleMessages: 3,
        maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
        batchSize: 3,
        ...(afterCursor ? { afterCursor } : {}),
      });
      batches.push(result);
      afterCursor = result.nextCursor;
      if (!result.hasMore) break;
    }
    expect(batches.map(result => [result.deletedCount, result.skippedGate6Count, result.hasMore])).toEqual([
      [1, 2, true],
      [0, 3, true],
      [0, 3, true],
      [0, 3, true],
      [1, 0, false],
    ]);
    expect(batches.reduce((sum, result) => sum + result.deletedCount, 0)).toBe(2);
    expect(batches.at(-1)?.maxDeletedCreatedAt).toBe(mirrorAt);

    const remainingIds = (db.prepare('SELECT id FROM messages ORDER BY created_at ASC, id ASC').all() as Array<{ id: string }>).map(r => r.id);
    expect(remainingIds).toEqual([
      'pre-since',
      'del-tool',
      'keep-private',
      'keep-pending',
      'keep-oversized',
      'keep-rewound',
      'keep-tombstone',
      'keep-tool-use',
      'keep-tool-result',
      'keep-ask-user',
      'keep-plan-review',
      'keep-commentary',
      'keep-subagent',
      'keep-direct',
      'keep-history',
      'keep-synthetic',
      'keep-hidden-input',
      'keep-failed-sampling',
      'keep-empty',
      'keep-at-mirror-z',
      'keep-post-mirror',
      'ctx-rebuild',
      'hot-0',
      'hot-1',
      'hot-2',
      'hot-3',
    ]);

    expect(db.prepare("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'alpha'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT source_id FROM embedding_jobs WHERE source = 'chat'").all()).toEqual([{ source_id: 'pre-since' }]);
    expect(db.prepare('SELECT rowid FROM chat_messages_vec_v1').all()).toEqual([{ rowid: Number(keepJobInfo.lastInsertRowid) }]);
    expect(db.prepare('SELECT count(*) FROM deleted_chat_vector_rows').pluck().get()).toBe(0);
    expect(db.prepare('SELECT id FROM media_refs').all()).toEqual([{ id: 'mr-keep' }]);
    expect(db.prepare("SELECT list_preview, list_message_count FROM sessions WHERE id = 's1'").get()).toEqual({
      list_preview: 'recent preview',
      list_message_count: null,
    });
  });

  it('completes a 100-row prune batch on a 50,000-row session under 200ms', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    db.exec('DROP TRIGGER messages_fts_insert; DROP TRIGGER messages_fts_delete;');
    const now = 500 * DAY_MS;
    const base = 10 * DAY_MS;
    db.prepare("INSERT INTO sessions (id, status, list_message_count) VALUES ('big', 'active', 50000)").run();

    const insert = db.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    db.transaction(() => {
      for (let i = 0; i < 49_500; i += 1) {
        const id = `old-${String(i).padStart(6, '0')}`;
        insert.run(id, `c-${id}`, 'big', i % 3 === 0 ? 'tool_result' : (i % 2 === 0 ? 'user' : 'assistant'), 'payload', base + i * 1000);
      }
      insert.run('ctx-latest', 'c-ctx', 'big', 'context_rebuild', 'rebuild', now - 10 * DAY_MS);
      for (let i = 0; i < 499; i += 1) {
        const id = `hot-${String(i).padStart(4, '0')}`;
        insert.run(id, `c-${id}`, 'big', i % 2 === 0 ? 'user' : 'assistant', 'hot', now - 5 * DAY_MS + i * 1000);
      }
    })();

    const startedAt = performance.now();
    const result = runPruneCompanionHotWindow(db, {
      sessionId: 'big',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs: now - COMPANION_HOT_WINDOW_KEEP_MS,
      keepVisibleMessages: 300,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(result.deletedCount).toBe(100);
    expect(result.hasMore).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('executes messages.pruneCompanionHotWindow cleanly in both bundled worker and inline worker', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hot-window-prune-'));
    tempDirs.push(rootDir);
    const workerScriptPath = await buildDbWorkerBundle(path.join(rootDir, 'worker-build'));
    const now = 200 * DAY_MS;

    const fallbackDrizzleDir = path.join(rootDir, 'smoke-drizzle');
    if (!supportsBundledSqliteVec) {
      await fs.mkdir(fallbackDrizzleDir, { recursive: true });
      await fs.writeFile(
        path.join(fallbackDrizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
      );
    }

    for (const mode of ['bundled', 'inline'] as const) {
      const dbPath = path.join(rootDir, `${mode}.db`);
      if (!supportsBundledSqliteVec) createMigratedSmokeDb(dbPath);
      const seedDb = new Database(dbPath);
      try {
        if (supportsBundledSqliteVec) {
          loadSqliteVec(seedDb);
          runMigrationReplay(seedDb, { drizzleDir: DRIZZLE_DIR });
          seedDb.prepare(
            `INSERT INTO sessions (id, title, model, effort, permission_mode, status, agent_kind, workspace_kind, created_at, updated_at, list_message_count)
             VALUES ('s-worker', 'Cindy', 'm', 'medium', 'default', 'active', 'cc', 'dialogue', 1, 1, 10)`,
          ).run();
        } else {
          seedDb.exec(`
            CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', list_message_count INTEGER);
            CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);
            INSERT INTO sessions (id, status, list_message_count) VALUES ('s-worker', 'active', 10);
          `);
        }
        for (let i = 0; i < 4; i += 1) {
          seedDb.prepare(
            `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, 's-worker', ?, ?, ?)`,
          ).run(`old-${i}`, `cid-old-${i}`, i % 2 === 0 ? 'user' : 'assistant', `old text ${i}`, (10 + i) * DAY_MS);
        }
        seedDb.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('old-tool-use', 'cid-old-tool-use', 's-worker', 'tool_use', ?, ?)`,
        ).run(JSON.stringify({ name: 'bash', input: { command: 'echo old' } }), 14 * DAY_MS);
        seedDb.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('old-ask-user', 'cid-old-ask-user', 's-worker', 'ask_user', ?, ?)`,
        ).run(JSON.stringify({ question: 'continue?', answers: { q1: 'yes' } }), 15 * DAY_MS);
        seedDb.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('ctx-w', 'cid-ctx-w', 's-worker', 'context_rebuild', 'rebuild', ?)`,
        ).run(150 * DAY_MS);
        for (let i = 0; i < 4; i += 1) {
          seedDb.prepare(
            `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, 's-worker', ?, ?, ?)`,
          ).run(`hot-${i}`, `cid-hot-${i}`, i % 2 === 0 ? 'user' : 'assistant', `hot text ${i}`, (180 + i) * DAY_MS);
        }
      } finally {
        seedDb.close();
      }

      const client = await createDbClient({
        dbPath,
        drizzleDir: supportsBundledSqliteVec ? DRIZZLE_DIR : fallbackDrizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        ...(mode === 'inline' ? { useInlineWorker: true } : { workerScriptPath }),
      });
      try {
        const result = await client.tx('messages.pruneCompanionHotWindow', {
          sessionId: 's-worker',
          mirrorCreatedAt: now,
          mirrorId: 'zzz',
          keepAfterMs: now - COMPANION_HOT_WINDOW_KEEP_MS,
          keepVisibleMessages: 3,
          maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
          batchSize: 100,
        });
        expect(result.deletedCount).toBe(4);
        expect(result.maxDeletedCreatedAt).toBe(13 * DAY_MS);
      } finally {
        await client.dispose();
      }

      const verifyDb = new Database(dbPath, { readonly: true });
      try {
        const ids = (verifyDb.prepare('SELECT id FROM messages ORDER BY created_at ASC').all() as Array<{ id: string }>).map(r => r.id);
        expect(ids).toEqual(['old-tool-use', 'old-ask-user', 'ctx-w', 'hot-0', 'hot-1', 'hot-2', 'hot-3']);
        expect(verifyDb.prepare("SELECT list_message_count FROM sessions WHERE id = 's-worker'").pluck().get()).toBeNull();
      } finally {
        verifyDb.close();
      }
    }
  }, 60_000);

  it('clamps pruning before the earliest active dm-thread anchor turn and resumes after the thread is archived', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    db.exec(`
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        role TEXT NOT NULL,
        route_key TEXT,
        archived_at INTEGER
      );
    `);
    const now = 200 * DAY_MS;
    const keepAfterMs = now - COMPANION_HOT_WINDOW_KEEP_MS;
    db.prepare("INSERT INTO sessions (id, status, list_message_count) VALUES ('s1', 'active', 20)").run();
    db.prepare("INSERT INTO sessions (id, status) VALUES ('t-active', 'active'), ('t-archived-session', 'archived'), ('t-archived-link', 'active')").run();
    db.prepare(
      `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, archived_at)
       VALUES
         ('l-canon', 's1', 'bot-1', 'canonical', NULL, NULL),
         ('l-active', 't-active', 'bot-1', 'thread', 'dm-thread:s1:cid-anchor-active', NULL),
         ('l-arch-sess', 't-archived-session', 'bot-1', 'thread', 'dm-thread:s1:cid-anchor-archived-session', NULL),
         ('l-arch-link', 't-archived-link', 'bot-1', 'thread', 'dm-thread:s1:cid-anchor-archived-link', 100)`,
    ).run();

    seedMessage(db, { id: 'pre-anchor-1', clientId: 'cid-pre-1', sessionId: 's1', role: 'user', content: 'old prompt before active thread', createdAt: 40 * DAY_MS });
    seedMessage(db, { id: 'pre-anchor-archived-sess', clientId: 'cid-anchor-archived-session', sessionId: 's1', role: 'assistant', content: 'archived session thread anchor', createdAt: 41 * DAY_MS });
    seedMessage(db, { id: 'pre-anchor-archived-link', clientId: 'cid-anchor-archived-link', sessionId: 's1', role: 'assistant', content: 'archived link thread anchor', createdAt: 42 * DAY_MS });
    seedMessage(db, { id: 'anchor-turn-user', clientId: 'cid-anchor-turn-user', sessionId: 's1', role: 'user', content: 'prompt owning active thread', createdAt: 50 * DAY_MS });
    seedMessage(db, { id: 'anchor-turn-steer', clientId: 'cid-anchor-turn-steer', sessionId: 's1', role: 'user', content: 'steer note', agentMeta: JSON.stringify({ delivery: 'steer' }), createdAt: 51 * DAY_MS });
    seedMessage(db, { id: 'anchor-turn-tool', clientId: 'cid-anchor-turn-tool', sessionId: 's1', role: 'tool_result', content: 'cindy-media://chart.png', createdAt: 52 * DAY_MS });
    seedMessage(db, { id: 'anchor-active', clientId: 'cid-anchor-active', sessionId: 's1', role: 'assistant', content: 'active thread anchor', createdAt: 53 * DAY_MS });
    seedMessage(db, { id: 'post-anchor-plain', clientId: 'cid-post-plain', sessionId: 's1', role: 'assistant', content: 'kept contiguously after active anchor', createdAt: 54 * DAY_MS });
    seedMessage(db, { id: 'ctx', sessionId: 's1', role: 'context_rebuild', content: '', createdAt: 100 * DAY_MS });
    seedMessage(db, { id: 'hot-1', sessionId: 's1', role: 'user', content: 'hot 1', createdAt: keepAfterMs + DAY_MS });
    seedMessage(db, { id: 'hot-2', sessionId: 's1', role: 'assistant', content: 'hot 2', createdAt: keepAfterMs + 2 * DAY_MS });

    const beforeArchive = runPruneCompanionHotWindow(db, {
      sessionId: 's1',
      mirrorCreatedAt: now,
      mirrorId: 'hot-2',
      keepAfterMs,
      keepVisibleMessages: 2,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(beforeArchive.deletedCount).toBe(3);
    expect(beforeArchive.maxDeletedCreatedAt).toBe(42 * DAY_MS);
    expect((db.prepare("SELECT id FROM messages WHERE session_id = 's1' ORDER BY created_at ASC").all() as Array<{ id: string }>).map(r => r.id))
      .toEqual(['anchor-turn-user', 'anchor-turn-steer', 'anchor-turn-tool', 'anchor-active', 'post-anchor-plain', 'ctx', 'hot-1', 'hot-2']);

    db.prepare("UPDATE bot_session_links SET archived_at = 200 WHERE id = 'l-active'").run();
    const afterArchive = runPruneCompanionHotWindow(db, {
      sessionId: 's1',
      mirrorCreatedAt: now,
      mirrorId: 'hot-2',
      keepAfterMs,
      keepVisibleMessages: 2,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(afterArchive.deletedCount).toBe(5);
    expect((db.prepare("SELECT id FROM messages WHERE session_id = 's1' ORDER BY created_at ASC").all() as Array<{ id: string }>).map(r => r.id))
      .toEqual(['ctx', 'hot-1', 'hot-2']);
  });

  it('handles JSON-string triggers, >32 continuation rows, same-ms rowid order, and unavailable tombstone or rewound anchors', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    db.exec(`
      ALTER TABLE sessions ADD COLUMN cleared_at INTEGER;
      CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        role TEXT NOT NULL,
        route_key TEXT,
        archived_at INTEGER
      );
    `);
    const now = 200 * DAY_MS;
    const keepAfterMs = now - COMPANION_HOT_WINDOW_KEEP_MS;
    db.prepare("INSERT INTO sessions (id, status, list_message_count, cleared_at) VALUES ('s-edge', 'active', 60, ?)").run(25 * DAY_MS);
    db.prepare("INSERT INTO sessions (id, status) VALUES ('t-tomb', 'active'), ('t-rewind', 'active'), ('t-cleared', 'active'), ('t-live', 'active')").run();
    db.prepare(
      `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, archived_at)
       VALUES
         ('le-canon', 's-edge', 'bot-e', 'canonical', NULL, NULL),
         ('le-cleared', 't-cleared', 'bot-e', 'thread', 'dm-thread:s-edge:cid-cleared-anchor', NULL),
         ('le-tomb', 't-tomb', 'bot-e', 'thread', 'dm-thread:s-edge:cid-tomb-anchor', NULL),
         ('le-rewind', 't-rewind', 'bot-e', 'thread', 'dm-thread:s-edge:cid-rewind-anchor', NULL),
         ('le-live', 't-live', 'bot-e', 'thread', 'dm-thread:s-edge:cid-live-anchor', NULL)`,
    ).run();

    seedMessage(db, { id: 'm-cleared', clientId: 'cid-cleared-anchor', sessionId: 's-edge', role: 'assistant', content: 'before clear', createdAt: 20 * DAY_MS });
    seedMessage(db, { id: 'm-tomb', clientId: 'cid-tomb-anchor', sessionId: 's-edge', role: 'message_tombstone', content: '', createdAt: 30 * DAY_MS });
    seedMessage(db, { id: 'm-rewind', clientId: 'cid-rewind-anchor', sessionId: 's-edge', role: 'assistant', content: 'rewound', createdAt: 31 * DAY_MS, rewindAt: 32 * DAY_MS });
    seedMessage(db, { id: 'm-old-deletable', clientId: 'cid-old-del', sessionId: 's-edge', role: 'user', content: 'deletable before real turn', createdAt: 35 * DAY_MS });
    seedMessage(db, { id: 'm-owner', clientId: 'cid-owner', sessionId: 's-edge', role: 'user', content: 'real owning prompt', createdAt: 40 * DAY_MS });
    for (let i = 0; i < 33; i += 1) {
      seedMessage(db, {
        id: `m-auto-${i}`,
        clientId: `cid-auto-${i}`,
        sessionId: 's-edge',
        role: 'user',
        content: `resume ${i}`,
        agentMeta: JSON.stringify({ autoResume: true }),
        createdAt: 40 * DAY_MS + i + 1,
      });
    }
    seedMessage(db, { id: 'm-json-trigger', clientId: 'cid-json-trigger', sessionId: 's-edge', role: 'user', content: JSON.stringify('[UI_ACTION_TRIGGER] continue'), createdAt: 45 * DAY_MS });
    seedMessage(db, { id: 'm-live-anchor', clientId: 'cid-live-anchor', sessionId: 's-edge', role: 'assistant', content: 'live anchor', createdAt: 50 * DAY_MS });
    seedMessage(db, { id: 'm-same-ms-later-user', clientId: 'cid-same-ms-user', sessionId: 's-edge', role: 'user', content: 'later user in same ms', createdAt: 50 * DAY_MS });
    seedMessage(db, { id: 'ctx', sessionId: 's-edge', role: 'context_rebuild', content: '', createdAt: 100 * DAY_MS });
    seedMessage(db, { id: 'hot-1', sessionId: 's-edge', role: 'user', content: 'hot 1', createdAt: keepAfterMs + DAY_MS });
    seedMessage(db, { id: 'hot-2', sessionId: 's-edge', role: 'assistant', content: 'hot 2', createdAt: keepAfterMs + 2 * DAY_MS });

    const res = runPruneCompanionHotWindow(db, {
      sessionId: 's-edge',
      mirrorCreatedAt: now,
      mirrorId: 'hot-2',
      keepAfterMs,
      keepVisibleMessages: 2,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(res.deletedCount).toBe(2);
    expect(res.maxDeletedCreatedAt).toBe(35 * DAY_MS);
    const remainingIds = (db.prepare("SELECT id FROM messages WHERE session_id = 's-edge' ORDER BY created_at ASC, rowid ASC").all() as Array<{ id: string }>).map(r => r.id);
    expect(remainingIds).not.toContain('m-cleared');
    expect(remainingIds).not.toContain('m-old-deletable');
    expect(remainingIds).toContain('m-owner');
    expect(remainingIds).toContain('m-live-anchor');
  });

  it('clamps active dm-thread anchors identically in both bundled worker and inline worker', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hot-window-thread-anchor-'));
    tempDirs.push(rootDir);
    const workerScriptPath = await buildDbWorkerBundle(path.join(rootDir, 'worker-build'));
    const now = 200 * DAY_MS;

    const fallbackDrizzleDir = path.join(rootDir, 'smoke-drizzle');
    if (!supportsBundledSqliteVec) {
      await fs.mkdir(fallbackDrizzleDir, { recursive: true });
      await fs.writeFile(
        path.join(fallbackDrizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
      );
    }

    for (const mode of ['bundled', 'inline'] as const) {
      const dbPath = path.join(rootDir, `${mode}-anchor.db`);
      if (!supportsBundledSqliteVec) createMigratedSmokeDb(dbPath);
      const seedDb = new Database(dbPath);
      try {
        if (supportsBundledSqliteVec) {
          loadSqliteVec(seedDb);
          runMigrationReplay(seedDb, { drizzleDir: DRIZZLE_DIR });
          seedDb.prepare(
            `INSERT INTO sessions (id, title, model, effort, permission_mode, status, agent_kind, workspace_kind, created_at, updated_at, list_message_count)
             VALUES
               ('s-worker-anchor', 'Cindy', 'm', 'medium', 'default', 'active', 'cc', 'dialogue', 1, 1, 10),
               ('t-worker-active', 'Thread', 'm', 'medium', 'default', 'active', 'cc', 'dialogue', 1, 1, 1)`,
          ).run();
          seedDb.prepare(
            `INSERT INTO bot_profiles (id, display_name, current_version, created_at, updated_at)
             VALUES ('bot-w', 'Worker Bot', 1, 1, 1)`,
          ).run();
          seedDb.prepare(
            `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, archived_at, created_at)
             VALUES
               ('lw-canon', 's-worker-anchor', 'bot-w', 'canonical', NULL, NULL, 1),
               ('lw-thread', 't-worker-active', 'bot-w', 'thread', 'dm-thread:s-worker-anchor:cid-anchor', NULL, 1)`,
          ).run();
        } else {
          seedDb.exec(`
            CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', list_message_count INTEGER);
            CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);
            CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, bot_id TEXT NOT NULL, role TEXT NOT NULL, route_key TEXT, archived_at INTEGER);
            INSERT INTO sessions (id, status, list_message_count) VALUES ('s-worker-anchor', 'active', 10), ('t-worker-active', 'active', 1);
            INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, archived_at)
            VALUES
              ('lw-canon', 's-worker-anchor', 'bot-w', 'canonical', NULL, NULL),
              ('lw-thread', 't-worker-active', 'bot-w', 'thread', 'dm-thread:s-worker-anchor:cid-anchor', NULL);
          `);
        }
        seedDb.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('old-plain', 'cid-old', 's-worker-anchor', 'user', 'old plain', ?),
             ('anchor-user', 'cid-anchor-user', 's-worker-anchor', 'user', 'anchor owner', ?),
             ('anchor-msg', 'cid-anchor', 's-worker-anchor', 'assistant', 'active anchor', ?),
             ('ctx-w', 'cid-ctx-w', 's-worker-anchor', 'context_rebuild', 'rebuild', ?),
             ('hot-0', 'cid-hot-0', 's-worker-anchor', 'user', 'hot 0', ?),
             ('hot-1', 'cid-hot-1', 's-worker-anchor', 'assistant', 'hot 1', ?),
             ('hot-2', 'cid-hot-2', 's-worker-anchor', 'user', 'hot 2', ?)`,
        ).run(10 * DAY_MS, 20 * DAY_MS, 21 * DAY_MS, 150 * DAY_MS, 180 * DAY_MS, 181 * DAY_MS, 182 * DAY_MS);
      } finally {
        seedDb.close();
      }

      const client = await createDbClient({
        dbPath,
        drizzleDir: supportsBundledSqliteVec ? DRIZZLE_DIR : fallbackDrizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        ...(mode === 'inline' ? { useInlineWorker: true } : { workerScriptPath }),
      });
      try {
        const result = await client.tx('messages.pruneCompanionHotWindow', {
          sessionId: 's-worker-anchor',
          mirrorCreatedAt: now,
          mirrorId: 'zzz',
          keepAfterMs: now - COMPANION_HOT_WINDOW_KEEP_MS,
          keepVisibleMessages: 3,
          maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
          batchSize: 100,
        });
        expect(result.deletedCount).toBe(1);
        expect(result.maxDeletedCreatedAt).toBe(10 * DAY_MS);
      } finally {
        await client.dispose();
      }

      const verifyDb = new Database(dbPath, { readonly: true });
      try {
        const ids = (verifyDb.prepare("SELECT id FROM messages WHERE session_id = 's-worker-anchor' ORDER BY created_at ASC").all() as Array<{ id: string }>).map(r => r.id);
        expect(ids).toEqual(['anchor-user', 'anchor-msg', 'ctx-w', 'hot-0', 'hot-1', 'hot-2']);
      } finally {
        verifyDb.close();
      }
    }
  }, 60_000);
});

describe('pruneCompanionHotWindowTick & runtime wiring', () => {
  const runtimes: CompanionCloudRuntime[] = [];

  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose();
  });

  it('enforces Gate 1 & Gate 2, prunes at most 1 companion per tick, updates localPrunedBefore monotonically, and stops on assertCurrent abort', async () => {
    const state = createMemoryState();
    state.update('bot-incomplete', 'actor-inc', entry => {
      entry.roomId = 'room-inc';
      entry.mirror = { sessionId: 'sess-inc', createdAt: 1000, id: 'm1' };
      entry.backfill = { sessionId: 'sess-inc', createdAt: 1000, id: 'm1', done: false };
    });
    state.update('bot-a', 'actor-a', entry => {
      entry.roomId = 'room-a';
      entry.mirror = { sessionId: 'sess-a', createdAt: 5000, id: 'm-a' };
      entry.backfill = { sessionId: 'sess-a', createdAt: 5000, id: 'm-a', done: true };
    });
    state.update('bot-b', 'actor-b', entry => {
      entry.roomId = 'room-b';
      entry.mirror = { sessionId: 'sess-b', createdAt: 6000, id: 'm-b' };
      entry.backfill = { sessionId: 'sess-b', createdAt: 6000, id: 'm-b', done: true };
    });

    const calledSessions: string[] = [];
    const publish = vi.fn();
    const lastPrunedAt = new Map<string, number>();
    let batchCall = 0;

    const tick1 = await pruneCompanionHotWindowTick({
      live: () => true,
      assertCurrent: () => undefined,
      candidates: () => [
        { botId: 'bot-incomplete', actorId: 'actor-inc' },
        { botId: 'bot-a', actorId: 'actor-a' },
        { botId: 'bot-b', actorId: 'actor-b' },
      ],
      state,
      isEligible: () => true,
      isBotBusy: async () => false,
      canonicalSession: async botId => `sess-${botId.replace('bot-', '')}`,
      syncSince: () => undefined,
      pruneBatch: async (args: PruneCompanionHotWindowArgs) => {
        calledSessions.push(args.sessionId);
        batchCall += 1;
        return {
          deletedCount: 100,
          scannedCount: 100,
          skippedGate6Count: 0,
          maxDeletedCreatedAt: batchCall * 1000,
          nextCursor: { createdAt: batchCall * 1000, id: `id-${batchCall}` },
          hasMore: true,
        };
      },
      publish,
      lastPrunedAt,
      now: () => 10_000,
      yieldBetweenBatches: async () => undefined,
      maxBatchesPerTick: 2,
    });

    expect(tick1).toEqual({ botId: 'bot-a', deletedCount: 200, batches: 2, skippedGate6Count: 0 });
    expect(calledSessions).toEqual(['sess-a', 'sess-a']);
    expect(state.bot('bot-a')?.localPrunedBefore).toBe(2001);
    expect(state.bot('bot-b')?.localPrunedBefore).toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(2);

    const tick2 = await pruneCompanionHotWindowTick({
      live: () => true,
      assertCurrent: () => undefined,
      candidates: () => [
        { botId: 'bot-a', actorId: 'actor-a' },
        { botId: 'bot-b', actorId: 'actor-b' },
      ],
      state,
      isEligible: () => true,
      isBotBusy: async botId => botId === 'bot-b',
      canonicalSession: async botId => `sess-${botId.replace('bot-', '')}`,
      syncSince: () => undefined,
      pruneBatch: async () => ({
        deletedCount: 5,
        scannedCount: 5,
        skippedGate6Count: 0,
        maxDeletedCreatedAt: 1500,
        nextCursor: { createdAt: 1500, id: 'id-small' },
        hasMore: false,
      }),
      publish,
      lastPrunedAt,
      now: () => 20_000,
      yieldBetweenBatches: async () => undefined,
      maxBatchesPerTick: 2,
    });
    expect(tick2.botId).toBe('bot-a');
    expect(state.bot('bot-a')?.localPrunedBefore).toBe(2001);

    let alive = true;
    await expect(pruneCompanionHotWindowTick({
      live: () => alive,
      assertCurrent: () => { if (!alive) throw new Error('OWNER_CHANGED'); },
      candidates: () => [{ botId: 'bot-b', actorId: 'actor-b' }],
      state,
      isEligible: () => true,
      canonicalSession: async () => 'sess-b',
      syncSince: () => undefined,
      pruneBatch: async () => {
        alive = false;
        return {
          deletedCount: 10,
          scannedCount: 10,
          skippedGate6Count: 0,
          maxDeletedCreatedAt: 4000,
          nextCursor: { createdAt: 4000, id: 'id-b' },
          hasMore: true,
        };
      },
      publish,
      lastPrunedAt: new Map(),
      yieldBetweenBatches: async () => undefined,
      maxBatchesPerTick: 5,
    })).rejects.toThrow('OWNER_CHANGED');
    expect(state.bot('bot-b')?.localPrunedBefore).toBeUndefined();
  });

  it('wires pruneHotWindowNow in startCompanionCloud and skips cloud-off or non-home companions', async () => {
    const state = createMemoryState();
    state.update('bot-cloud', 'actor-cloud', entry => {
      entry.roomId = 'room-cloud';
      entry.mirror = { sessionId: 'sess-cloud', createdAt: 9000, id: 'm-9' };
      entry.backfill = { sessionId: 'sess-cloud', createdAt: 9000, id: 'm-9', done: true };
    });
    state.update('bot-local', 'actor-local', entry => {
      entry.roomId = 'room-local';
      entry.mirror = { sessionId: 'sess-local', createdAt: 9000, id: 'm-9' };
      entry.backfill = { sessionId: 'sess-local', createdAt: 9000, id: 'm-9', done: true };
    });
    state.update('bot-remote', 'actor-remote', entry => {
      entry.roomId = 'room-remote';
      entry.mirror = { sessionId: 'sess-remote', createdAt: 9000, id: 'm-9' };
      entry.backfill = { sessionId: 'sess-remote', createdAt: 9000, id: 'm-9', done: true };
    });

    const pruneCalls: PruneCompanionHotWindowArgs[] = [];
    const host: CompanionCloudHost = {
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      readValues: async () => [],
      canonicalSession: async botId => `sess-${botId.replace('bot-', '')}`,
      rowsAfter: async () => [],
      latestRows: async () => [],
      deliverToCanonical: async () => ({ ok: true }),
      pruneHotWindowBatch: async args => {
        pruneCalls.push(args);
        return {
          deletedCount: 12,
          scannedCount: 12,
          skippedGate6Count: 0,
          maxDeletedCreatedAt: 7000,
          nextCursor: { createdAt: 7000, id: 'm-7' },
          hasMore: false,
        };
      },
    };
    const actors: CompanionRuntimeActor[] = [
      { id: 'actor-local', kind: 'bot', externalId: 'bot-local', name: 'Local', homeDeviceId: 'desk-1' },
      { id: 'actor-remote', kind: 'bot', externalId: 'bot-remote', name: 'Remote', homeDeviceId: 'desk-other' },
      { id: 'actor-cloud', kind: 'bot', externalId: 'bot-cloud', name: 'Cloud', homeDeviceId: 'desk-1' },
    ];
    const syncMap = new Map<string, { off: boolean; since?: number }>([
      ['bot-local', { off: true }],
      ['bot-cloud', { off: false, since: 1234 }],
      ['bot-remote', { off: false }],
    ]);

    const runtime = startCompanionCloud({
      api: async () => ([] as never),
      host,
      endpoint: 'https://chat.test',
      humanActorId: 'human-1',
      selfDeviceId: 'desk-1',
      current: () => true,
      bots: () => [
        { botId: 'bot-local', actorId: 'actor-local', name: 'Local' },
        { botId: 'bot-remote', actorId: 'actor-remote', name: 'Remote' },
        { botId: 'bot-cloud', actorId: 'actor-cloud', name: 'Cloud' },
      ],
      actors: () => actors,
      cloudSync: {
        read: botId => syncMap.get(botId) ?? { off: false },
        set: (botId, setting) => { syncMap.set(botId, setting); },
        offIds: () => ['bot-local'],
      },
      initialKick: false,
      hotWindowPruneIntervalMs: 0,
    });
    runtimes.push(runtime);

    const tick = await runtime.pruneHotWindowNow();
    expect(tick).toEqual({ botId: 'bot-cloud', deletedCount: 12, batches: 1, skippedGate6Count: 0 });
    expect(pruneCalls).toHaveLength(1);
    expect(pruneCalls[0]?.sessionId).toBe('sess-cloud');
    expect(pruneCalls[0]?.minCreatedAt).toBe(1234);
    expect(state.bot('bot-cloud')?.localPrunedBefore).toBe(7001);
    expect(state.bot('bot-local')?.localPrunedBefore).toBeUndefined();
    expect(state.bot('bot-remote')?.localPrunedBefore).toBeUndefined();
  });
});
