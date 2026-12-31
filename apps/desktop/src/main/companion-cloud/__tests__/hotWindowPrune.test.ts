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
import { materializeCompanion } from '../materialize.js';
import { createCompanionMirror, MIRROR_ATTACHMENT_MAX_BYTES, type CompanionMirrorRow } from '../mirror.js';
import { startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../runtime.js';
import { createCompanionCloudState } from '../state.js';
import { fakeApi, fakeLocal } from './fakes.js';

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
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      role TEXT NOT NULL,
      route_key TEXT,
      archived_at INTEGER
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
    seedMessage(db, { id: 'keep-media-ref', clientId: 'cid-keep-media-ref', sessionId: 's1', role: 'user', content: 'message with media ref', createdAt: 69 * DAY_MS });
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

    db.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('mr-1', 'h1', 'message', 'keep-media-ref', 1)").run();
    db.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES ('mr-2', 'h2', 'message', 'cid-keep-media-ref', 1)").run();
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
      [1, 1, false],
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
      'keep-media-ref',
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
    expect(db.prepare('SELECT id FROM media_refs ORDER BY id ASC').all()).toEqual([
      { id: 'mr-1' },
      { id: 'mr-2' },
      { id: 'mr-keep' },
    ]);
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
             VALUES
               ('s-worker', 'Cindy', 'm', 'medium', 'default', 'active', 'cc', 'dialogue', 1, 1, 10),
               ('s-other', 'Other', 'm', 'medium', 'default', 'active', 'cc', 'dialogue', 1, 1, 10)`,
          ).run();
          for (let i = 0; i < 6; i += 1) {
            seedDb.prepare(
              `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
               VALUES (?, ?, 's-other', ?, ?, ?)`,
            ).run(`other-${i}`, `cid-other-${i}`, i % 2 === 0 ? 'user' : 'assistant', `other text ${i}`, (10 + i) * DAY_MS);
          }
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
        const ids = (verifyDb.prepare("SELECT id FROM messages WHERE session_id = 's-worker' ORDER BY created_at ASC").all() as Array<{ id: string }>).map(r => r.id);
        expect(ids).toEqual(['old-tool-use', 'old-ask-user', 'ctx-w', 'hot-0', 'hot-1', 'hot-2', 'hot-3']);
        expect(verifyDb.prepare("SELECT list_message_count FROM sessions WHERE id = 's-worker'").pluck().get()).toBeNull();
        if (supportsBundledSqliteVec && mode === 'bundled') {
          const boundaryPlan = (verifyDb.prepare(
            `EXPLAIN QUERY PLAN SELECT created_at AS createdAt FROM messages
              WHERE session_id = ? AND role IN ('context_rebuild', 'agent_switch') AND role = 'context_rebuild'
              ORDER BY created_at DESC LIMIT 1`,
          ).all('s-worker') as Array<{ detail: string }>).map(r => r.detail).join('\n');
          const visiblePlan = (verifyDb.prepare(
            `EXPLAIN QUERY PLAN SELECT id, role, content, agent_meta, created_at FROM messages
              WHERE session_id = ? AND role IN ('user', 'assistant') AND rewind_at IS NULL
              ORDER BY created_at DESC, +id DESC LIMIT 128`,
          ).all('s-worker') as Array<{ detail: string }>).map(r => r.detail).join('\n');
          const scanPlan = (verifyDb.prepare(
            `EXPLAIN QUERY PLAN SELECT id, client_id, role, content, agent_meta, created_at FROM messages
              WHERE session_id = ? AND created_at < ? AND created_at <= ?
                AND role IN ('user', 'assistant') AND rewind_at IS NULL
              ORDER BY created_at ASC, +id ASC LIMIT 100`,
          ).all('s-worker', 150 * DAY_MS, now) as Array<{ detail: string }>).map(r => r.detail).join('\n');
          expect(boundaryPlan).toMatch(/idx_messages_session_boundary/i);
          expect(visiblePlan).toMatch(/idx_messages_session_visible/i);
          expect(scanPlan).toMatch(/idx_messages_session_visible/i);
        }
      } finally {
        verifyDb.close();
      }
    }
  }, 60_000);

  it('rejects agent_switch as Gate 1 boundary, ignores hidden rows in Gate 2, and preserves active DM thread anchors and local media attachments', () => {
    const db = createPruneSchemaDb();
    openDbs.push(db);
    const now = 200 * DAY_MS;
    const keepAfterMs = now - COMPANION_HOT_WINDOW_KEEP_MS;
    db.prepare("INSERT INTO sessions (id, status, list_preview, list_message_count) VALUES ('s-safe', 'active', 'ok', 20)").run();

    seedMessage(db, { id: 'old-plain', clientId: 'cid-old-plain', sessionId: 's-safe', role: 'user', content: 'plain mirrored text', createdAt: 10 * DAY_MS });
    seedMessage(db, { id: 'old-dm-anchor', clientId: 'cid-dm-anchor', sessionId: 's-safe', role: 'assistant', content: 'anchored dm reply', createdAt: 11 * DAY_MS });
    seedMessage(db, { id: 'old-archived-anchor', clientId: 'cid-archived-anchor', sessionId: 's-safe', role: 'assistant', content: 'archived thread anchor', createdAt: 12 * DAY_MS });
    seedMessage(db, { id: 'old-small-img', sessionId: 's-safe', role: 'user', content: JSON.stringify({ text: 'photo', images: [{ url: 'cindy-media://blobs/h1' }] }), createdAt: 13 * DAY_MS });
    seedMessage(db, { id: 'old-reply-blob', sessionId: 's-safe', role: 'assistant', content: 'Rendered ![img](cindy-media://blobs/h2)', createdAt: 14 * DAY_MS });
    seedMessage(db, { id: 'old-reply-xdt-file', sessionId: 's-safe', role: 'assistant', content: 'Saved xdt-file://session/report.pdf', createdAt: 15 * DAY_MS });
    seedMessage(db, { id: 'old-block-img', sessionId: 's-safe', role: 'user', content: JSON.stringify([{ type: 'text', text: 'check' }, { type: 'image', source: {} }]), createdAt: 16 * DAY_MS });
    seedMessage(db, { id: 'switch-only', sessionId: 's-safe', role: 'agent_switch', content: JSON.stringify({ modelOnly: true }), createdAt: 100 * DAY_MS });

    db.prepare(
      `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, archived_at)
       VALUES
         ('link-active-thread', 'thread-1', 'bot-1', 'thread', 'dm-thread:s-safe:cid-dm-anchor', NULL),
         ('link-archived-thread', 'thread-2', 'bot-1', 'thread', 'dm-thread:s-safe:cid-archived-anchor', 999)`,
    ).run();

    for (let i = 0; i < 4; i += 1) {
      seedMessage(db, {
        id: `hidden-recent-${i}`,
        sessionId: 's-safe',
        role: 'assistant',
        content: `hidden commentary ${i}`,
        agentMeta: JSON.stringify({ assistantPhase: 'commentary' }),
        createdAt: (185 + i) * DAY_MS,
      });
    }
    seedMessage(db, { id: 'hot-visible-1', sessionId: 's-safe', role: 'user', content: 'recent 1', createdAt: 190 * DAY_MS });
    seedMessage(db, { id: 'hot-visible-2', sessionId: 's-safe', role: 'assistant', content: 'recent 2', createdAt: 191 * DAY_MS });

    const onlySwitch = runPruneCompanionHotWindow(db, {
      sessionId: 's-safe',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs,
      keepVisibleMessages: 2,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(onlySwitch.deletedCount).toBe(0);
    expect(onlySwitch.skipReason).toBe('no_boundary');

    seedMessage(db, { id: 'ctx-real', sessionId: 's-safe', role: 'context_rebuild', content: '{}', createdAt: 150 * DAY_MS });

    const belowTrueVisible = runPruneCompanionHotWindow(db, {
      sessionId: 's-safe',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs,
      keepVisibleMessages: 10,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(belowTrueVisible.deletedCount).toBe(0);
    expect(belowTrueVisible.skipReason).toBe('below_hot_window');

    const pruned = runPruneCompanionHotWindow(db, {
      sessionId: 's-safe',
      mirrorCreatedAt: now,
      mirrorId: 'zzz',
      keepAfterMs,
      keepVisibleMessages: 2,
      maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      batchSize: 100,
    });
    expect(pruned.deletedCount).toBe(2);

    const remainingIds = (db.prepare('SELECT id FROM messages ORDER BY created_at ASC').all() as Array<{ id: string }>).map(r => r.id);
    expect(remainingIds).not.toContain('old-plain');
    expect(remainingIds).not.toContain('old-archived-anchor');
    expect(remainingIds).toContain('old-dm-anchor');
    expect(remainingIds).toContain('old-small-img');
    expect(remainingIds).toContain('old-reply-blob');
    expect(remainingIds).toContain('old-reply-xdt-file');
    expect(remainingIds).toContain('old-block-img');
  });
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

  it('never deletes a message written here while another computer was home before it is uploaded', async () => {
    const db = createPruneSchemaDb();
    try {
      const now = 1_800_000_000_000;
      const session = 'session-1';
      const actor = { id: 'actor-1', externalId: 'bot-a', name: 'Mia', avatar: null };
      const uploaded = new Set<string>(['sent']);
      const { api } = fakeApi((route, method, data) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' }, revision: 1 }];
        if (route.includes('/messages?')) return [];
        if (route.endsWith('/import')) {
          for (const message of (data as { messages: Array<{ sourceId: string }> }).messages) uploaded.add(message.sourceId.split(':').at(-1)!);
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      });
      const add = (id: string, daysAgo: number, role = 'user') =>
        seedMessage(db, { id, sessionId: session, role, content: id, createdAt: now - daysAgo * DAY_MS });
      const columns = "SELECT id, client_id AS clientId, role, content, agent_meta AS agentMeta, created_at AS createdAt FROM messages WHERE role IN ('user', 'assistant')";
      const latest = (limit: number) => db.prepare(`${columns} ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit) as CompanionMirrorRow[];
      const remaining = () => (db.prepare("SELECT id FROM messages WHERE role = 'user' ORDER BY created_at").all() as Array<{ id: string }>).map(row => row.id);
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run(session);
      add('sent', 60); add('offline-1', 50); add('offline-2', 45); add('offline-3', 40);

      const state = createMemoryState();
      state.update(actor.externalId, actor.id, entry => {
        entry.roomId = 'room-a';
        entry.demoted = true;
        entry.mirror = { sessionId: session, createdAt: now - 60 * DAY_MS, id: 'sent', recent: ['sent'] };
        entry.backfill = { sessionId: session, createdAt: now - 60 * DAY_MS, id: 'sent', done: true };
      });
      const local = fakeLocal({ latestRows: vi.fn(async (_session: string, limit: number) => latest(limit)) });
      local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
      await materializeCompanion({ api, state, host: local.host, actor, roomId: async () => 'room-a' });
      add('rebuild', 39, 'context_rebuild'); add('recent-1', 2); add('recent-2', 1);

      const prune = () => pruneCompanionHotWindowTick({
        live: () => true, assertCurrent: () => undefined, candidates: () => [{ botId: actor.externalId, actorId: actor.id }],
        state, isEligible: () => true, canonicalSession: async () => session, syncSince: () => undefined,
        pruneBatch: async args => runPruneCompanionHotWindow(db, args), publish: () => undefined, lastPrunedAt: new Map(),
        now: () => now, keepVisibleMessages: 2, yieldBetweenBatches: async () => undefined,
      });
      await prune();
      expect(remaining()).toEqual(expect.arrayContaining(['offline-1', 'offline-2', 'offline-3']));

      const mirror = createCompanionMirror({ api, state, humanActorId: () => 'human', canonicalSession: async () => session,
        rowsAfter: async (_session, cursor, limit) => db.prepare(`${columns} AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?`)
          .all(cursor.createdAt, cursor.id, limit) as CompanionMirrorRow[],
        latestRows: async (_session, limit) => latest(limit) });
      await mirror.syncBot(actor.externalId, actor.id, 'Mia');
      await prune();
      expect(remaining()).toEqual(['recent-1', 'recent-2']);
      expect([...uploaded]).toEqual(['sent', 'offline-1', 'offline-2', 'offline-3', 'recent-1', 'recent-2']);
    } finally {
      db.close();
    }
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

  it('preserves local-only media schemes, question-reply markers, and structured local cards in Gate 6', () => {
    const db = createPruneSchemaDb();
    try {
      db.prepare("INSERT INTO sessions (id, status, list_preview, list_message_count) VALUES ('s-cards', 'active', 'latest', 20)").run();

      const boundaryAt = 120 * DAY_MS;
      const mirrorAt = 100 * DAY_MS;
      const keepAfterMs = 150 * DAY_MS;

      seedMessage(db, { id: 'del-plain', sessionId: 's-cards', role: 'assistant', content: 'plain mirrored text', createdAt: 10 * DAY_MS });
      seedMessage(db, { id: 'keep-xdt-img', sessionId: 's-cards', role: 'assistant', content: 'preview ![p](xdt-image://local/1.png)', createdAt: 11 * DAY_MS });
      seedMessage(db, { id: 'keep-xdt-vid', sessionId: 's-cards', role: 'assistant', content: 'clip xdt-video://local/1.mp4', createdAt: 12 * DAY_MS });
      seedMessage(db, { id: 'keep-xdt-aud', sessionId: 's-cards', role: 'assistant', content: 'clip xdt-audio://local/1.mp3', createdAt: 13 * DAY_MS });
      seedMessage(db, { id: 'keep-cindy-media', sessionId: 's-cards', role: 'assistant', content: 'asset cindy-media://attachments/1.png', createdAt: 14 * DAY_MS });
      seedMessage(db, { id: 'keep-question-reply', clientId: 'question-reply:req-1:1', sessionId: 's-cards', role: 'user', content: 'Option A', createdAt: 15 * DAY_MS });
      seedMessage(db, { id: 'keep-voice-call', sessionId: 's-cards', role: 'assistant', content: 'Call ended', agentMeta: JSON.stringify({ voiceCall: { id: 'vc-1' } }), createdAt: 16 * DAY_MS });
      seedMessage(db, { id: 'keep-mcp-app', sessionId: 's-cards', role: 'assistant', content: 'Interactive widget', agentMeta: JSON.stringify({ mcpApp: true }), createdAt: 17 * DAY_MS });
      seedMessage(db, { id: 'keep-bot-auth', sessionId: 's-cards', role: 'assistant', content: 'Grant request', agentMeta: JSON.stringify({ botAuthorization: { id: 'auth-1' } }), createdAt: 18 * DAY_MS });
      seedMessage(db, { id: 'keep-bot-collab', sessionId: 's-cards', role: 'assistant', content: 'Delegation summary', agentMeta: JSON.stringify({ botCollaboration: { delegationId: 'd-1' } }), createdAt: 19 * DAY_MS });
      seedMessage(db, { id: 'keep-bot-dm', sessionId: 's-cards', role: 'assistant', content: 'Direct card', agentMeta: JSON.stringify({ botDirectMessage: { botId: 'b2' } }), createdAt: 20 * DAY_MS });
      seedMessage(db, { id: 'keep-make-card', sessionId: 's-cards', role: 'assistant', content: 'Build ready', agentMeta: JSON.stringify({ cindyMakeCompletion: { status: 'done' } }), createdAt: 21 * DAY_MS });
      seedMessage(db, { id: 'keep-review-run', sessionId: 's-cards', role: 'assistant', content: 'Review run', agentMeta: JSON.stringify({ reviewRun: { runId: 'r-1' } }), createdAt: 22 * DAY_MS });
      seedMessage(db, { id: 'ctx', sessionId: 's-cards', role: 'context_rebuild', content: '{}', createdAt: boundaryAt });
      for (let i = 0; i < 4; i += 1) {
        seedMessage(db, { id: `hot-${i}`, sessionId: 's-cards', role: i % 2 === 0 ? 'user' : 'assistant', content: `hot ${i}`, createdAt: keepAfterMs + i * DAY_MS });
      }

      const result = runPruneCompanionHotWindow(db, {
        sessionId: 's-cards',
        mirrorCreatedAt: mirrorAt,
        mirrorId: 'z',
        keepAfterMs,
        keepVisibleMessages: 3,
        maxAttachmentBytes: MIRROR_ATTACHMENT_MAX_BYTES,
        batchSize: 50,
      });
      expect(result.deletedCount).toBe(1);
      expect(result.skippedGate6Count).toBe(12);
      const remainingIds = (db.prepare("SELECT id FROM messages WHERE session_id = 's-cards' ORDER BY created_at ASC").all() as Array<{ id: string }>).map(row => row.id);
      expect(remainingIds).not.toContain('del-plain');
      expect(remainingIds).toEqual(expect.arrayContaining([
        'keep-xdt-img',
        'keep-xdt-vid',
        'keep-xdt-aud',
        'keep-cindy-media',
        'keep-question-reply',
        'keep-voice-call',
        'keep-mcp-app',
        'keep-bot-auth',
        'keep-bot-collab',
        'keep-bot-dm',
        'keep-make-card',
        'keep-review-run',
      ]));
    } finally {
      db.close();
    }
  });
});
