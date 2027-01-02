import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { extractPayloadToolResultMedia } from '@cindy/maker-shared/payload-summary';
import { readTurnImageUrls } from '../../companion-cloud/turnImages';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import * as schema from '../schema';
import {
  discardCancelledDbSlimmingMaintenance,
  estimateDbFilesBytes,
  runDbSlimmingMaintenance,
} from '../dbSlimmingMaintenance';
import { runPendingDbSlimmingAtStartup } from '../dbSlimmingStartup';
import { readDbSlimmingAuxSummary, readDbSlimmingScan } from '../dbSlimmingScan';
import {
  DbSlimmingCancelledError,
  DbSlimmingWorkerPreReplacementError,
  DbSlimmingWorkerStartupError,
} from '../dbSlimmingWorkerClient';
import { IM_SESSION_CHANNEL_SQL } from '../sessionQueries';
import {
  adoptDbSlimmingBackup,
  dbSlimmingRequestPath,
  InvalidDbSlimmingRequestMarkerError,
  readDbSlimmingRequest,
  readDbSlimmingResult,
  type DbSlimmingRequestRecord,
  writeDbSlimmingRequest,
  writeDbSlimmingResult,
} from '../maintenanceStore';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const { backupIndexWarn } = vi.hoisted(() => ({ backupIndexWarn: vi.fn() }));
vi.mock('../../logger.js', async (importOriginal) => {
  const logger = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...logger, createLogger: (scope: string) => scope === 'localDb:maintenance-store'
      ? { ...logger.createLogger(scope), warn: backupIndexWarn }
      : logger.createLogger(scope),
  };
});

const { sessions } = schema;
const REQUEST_ID = '9c5c7e99-6a6a-4d21-9152-4034a4959490';

let tmpDir: string;
let dbFilePath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-slimming-'));
  dbFilePath = path.join(tmpDir, 'cindy-owner.db');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function request(overrides: Partial<DbSlimmingRequestRecord> = {}): DbSlimmingRequestRecord {
  return {
    version: 1,
    id: REQUEST_ID,
    ownerId: 'owner-1',
    createdAt: 2_000,
    scannedAt: 2_000,
    archivedBeforeMs: 1_000,
    archiveAgeMonths: 3,
    deletedTaskCount: 0,
    archivedTaskCount: 0,
    messageCount: 0,
    beforeBytes: fs.existsSync(dbFilePath) ? estimateDbFilesBytes(dbFilePath) : 0,
    backupEnabled: false,
    phase: 'scheduled',
    ...overrides,
  };
}

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function createCleanupFixture(): void {
  const db = createBetterSqliteDatabase(dbFilePath);
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      sdk_session_id TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      summary TEXT,
      codex_plan_json TEXT,
      codex_history_has_product_prompt INTEGER,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      content TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      message_id UNINDEXED,
      session_id UNINDEXED,
      role UNINDEXED,
      content
    );
    CREATE TABLE messages_fts_rows (
      fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      message_id TEXT NOT NULL
    );
    CREATE UNIQUE INDEX messages_fts_rows_message_id_idx ON messages_fts_rows(message_id);
    CREATE TABLE messages_fts_delete_audit (message_id TEXT NOT NULL);
    CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts_delete_audit (message_id) VALUES (old.id);
      DELETE FROM messages_fts
        WHERE rowid = (
          SELECT fts_rowid FROM messages_fts_rows WHERE message_id = old.id
        );
      DELETE FROM messages_fts_rows WHERE message_id = old.id;
    END;
    CREATE TABLE subagent_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE subagent_run_aliases (
      run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
      alias TEXT NOT NULL,
      PRIMARY KEY (run_id, alias)
    );
    CREATE TABLE session_pr_refs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
    CREATE TABLE session_goals (session_id TEXT PRIMARY KEY);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE ghost_cards (call_id TEXT PRIMARY KEY, session_id TEXT, html TEXT NOT NULL);
    CREATE TABLE skill_usage_sources (
      raw_file_path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
    CREATE TABLE skill_usage_exposures (
      id TEXT PRIMARY KEY,
      raw_file_path TEXT NOT NULL REFERENCES skill_usage_sources(raw_file_path) ON DELETE CASCADE
    );
    CREATE TABLE media_refs (id TEXT PRIMARY KEY, origin_session_id TEXT, label TEXT);
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (
      id, title, status, updated_at, total_token_usage, total_cost_usd,
      sdk_session_id, list_preview, list_preview_role, list_message_count,
      context_tokens, context_window, summary, codex_plan_json,
      codex_history_has_product_prompt, active_turn_started_at, last_turn_ended_at
    ) VALUES (
      ?, ?, ?, ?, 7, 1.5, 'native-id', 'stale preview', 'assistant', 1,
      100, 200, 'summary', '{}', 1, 10, 20
    )
  `);
  for (const [id, status, updatedAt] of [
    ['deleted-old', 'deleted', 500],
    ['deleted-recent', 'deleted', 1_500],
    ['deleted-new', 'deleted', 2_500],
    ['archived-boundary', 'archived', 1_000],
    ['archived-new', 'archived', 1_001],
    ['active-old', 'active', 100],
    ['active-recent', 'active', 1_500],
    ['active-updated-after-scan', 'active', 100],
  ] as const) {
    insertSession.run(id, `title-${id}`, status, updatedAt);
    db.prepare('INSERT INTO messages (id, session_id, content) VALUES (?, ?, ?)').run(
      `message-${id}`,
      id,
      'x'.repeat(32 * 1024),
    );
    const ftsRowid = Number(
      db
        .prepare('INSERT INTO messages_fts_rows (message_id) VALUES (?)')
        .run(`message-${id}`).lastInsertRowid,
    );
    db.prepare(
      'INSERT INTO messages_fts (rowid, message_id, session_id, role, content) VALUES (?, ?, ?, ?, ?)',
    ).run(
      ftsRowid,
      `message-${id}`,
      id,
      'user',
      `content-${id}`,
    );
  }
  db.prepare("UPDATE sessions SET cleared_at = 50 WHERE id = 'active-old'").run();
  insertSession.run('archived-empty', 'title-archived-empty', 'archived', 500);
  for (const sessionId of ['deleted-old', 'archived-boundary']) {
    db.prepare('INSERT INTO subagent_runs (id, session_id) VALUES (?, ?)').run(
      `run-${sessionId}`,
      sessionId,
    );
    db.prepare('INSERT INTO subagent_run_aliases (run_id, alias) VALUES (?, ?)').run(
      `run-${sessionId}`,
      'alias',
    );
    db.prepare('INSERT INTO session_pr_refs (id, session_id) VALUES (?, ?)').run(
      `pr-${sessionId}`,
      sessionId,
    );
    db.prepare('INSERT INTO session_goals (session_id) VALUES (?)').run(sessionId);
    db.prepare('INSERT INTO agent_input_queue_snapshots (session_id, payload) VALUES (?, ?)').run(
      sessionId,
      '[]',
    );
    db.prepare('INSERT INTO ghost_cards (call_id, session_id, html) VALUES (?, ?, ?)').run(
      `card-${sessionId}`,
      sessionId,
      '<p>history</p>',
    );
    db.prepare('INSERT INTO skill_usage_sources (raw_file_path, session_id) VALUES (?, ?)').run(
      `source-${sessionId}`,
      sessionId,
    );
    db.prepare('INSERT INTO skill_usage_exposures (id, raw_file_path) VALUES (?, ?)').run(
      `exposure-${sessionId}`,
      `source-${sessionId}`,
    );
    db.prepare('INSERT INTO media_refs (id, origin_session_id, label) VALUES (?, ?, ?)').run(
      `media-${sessionId}`,
      sessionId,
      'keep the external-file ownership ledger intact',
    );
  }
  for (const sessionId of ['active-old', 'active-recent', 'active-updated-after-scan']) {
    db.prepare('INSERT INTO session_pr_refs (id, session_id) VALUES (?, ?)').run(
      `pr-${sessionId}`,
      sessionId,
    );
    db.prepare('INSERT INTO session_goals (session_id) VALUES (?)').run(sessionId);
  }
  db.pragma('journal_mode = WAL');
  db.close();
}

function createLegacyCleanupFixture(): void {
  const db = createBetterSqliteDatabase(dbFilePath);
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      content TEXT NOT NULL
    );
    INSERT INTO sessions (id, status, updated_at) VALUES ('archived-old', 'archived', 500);
    INSERT INTO messages (id, session_id, content) VALUES ('message-old', 'archived-old', 'old');
  `);
  db.close();
}

function createMarkerDatabase(filePath: string, marker: string): void {
  const db = createBetterSqliteDatabase(filePath);
  try {
    db.exec('CREATE TABLE marker (value TEXT NOT NULL)');
    db.prepare('INSERT INTO marker (value) VALUES (?)').run(marker);
  } finally {
    db.close();
  }
}

function readMarker(filePath: string): string {
  const db = createBetterSqliteDatabase(filePath, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT value FROM marker').get() as { value: string }).value;
  } finally {
    db.close();
  }
}

async function expectDiskFailure(pending: DbSlimmingRequestRecord, reason: string, restored: boolean, ready = true) {
  const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
  expect(outcome.originalDatabaseReady).toBe(ready);
  expect(outcome.result).toMatchObject({ status: 'failed', reason, originalDatabaseRestored: restored });
  expect(readDbSlimmingResult(tmpDir)).toEqual(outcome.result);
}

describe('runDbSlimmingMaintenance', () => {
  it.each(['unavailable', 'malformed', 'available'])(
    'requires a Linux free-space measurement before slimming (%s)',
    async (measurement) => {
      createCleanupFixture();
      const original = fs.readFileSync(dbFilePath);
      const beforeReplacement = vi.fn();
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'linux' });
      try {
        const execFileText: (
          file: string, args: readonly string[], options: childProcess.ExecFileSyncOptionsWithStringEncoding,
        ) => string = childProcess.execFileSync;
        const stat = vi.mocked(execFileText).mockImplementationOnce(() => {
          if (measurement === 'unavailable') throw new Error('stat failed');
          return measurement === 'malformed' ? 'unexpected output' : '4096 1000000';
        });

        const outcome = await runDbSlimmingMaintenance({
          userDataDir: tmpDir, dbFilePath, request: request(), log, beforeReplacement,
        });

        expect(stat).toHaveBeenCalledWith('/usr/bin/stat', ['-f', '-c', '%S %a', '--', tmpDir], expect.anything());
        if (measurement === 'available') {
          expect(outcome.result.status).toBe('completed');
          expect(beforeReplacement).toHaveBeenCalledOnce();
        } else {
          expect(outcome).toMatchObject({
            originalDatabaseReady: true,
            result: { status: 'failed', reason: 'cleanup-failed' },
          });
          expect(beforeReplacement).not.toHaveBeenCalled();
          expect(fs.readFileSync(dbFilePath).equals(original)).toBe(true);
        }
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
      }
    },
  );

  it.each(['unchanged', 'replaced', 'redirected'])('binds a selected backup directory through restart (%s)', async mode => {
    createCleanupFixture();
    const directory = path.join(tmpDir, 'selected');
    const other = path.join(tmpDir, 'another');
    fs.mkdirSync(directory);
    fs.mkdirSync(other);
    const stat = fs.statSync(directory, { bigint: true });
    const pending = request({ backupEnabled: true, backupDirectory: directory, backupDirectoryIdentity: stat.dev + ':' + stat.ino });
    if (mode !== 'unchanged') {
      fs.renameSync(directory, directory + '-original');
      if (mode === 'redirected') fs.symlinkSync(other, directory, 'junction');
      else fs.mkdirSync(directory);
    }
    const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
    expect(outcome.result.status).toBe(mode === 'unchanged' ? 'completed' : 'failed');
    expect(fs.readdirSync(other)).toEqual([]);
    if (mode === 'replaced') expect(fs.readdirSync(directory)).toEqual([]);
    if (mode === 'unchanged') expect(fs.existsSync(path.join(directory, path.basename(dbFilePath) + '.slimming-backup'))).toBe(true);
  });

  it('keeps the only visible turn images across repeated slimming and counts only compactable results', async () => {
    const url = (id: string) => `cindy-media://blobs/${id.repeat(64)}.png`;
    const padding = '图'.repeat(2800);
    const directUrl = url('a').replace('.png', '.heic');
    const direct = JSON.stringify({ xdt_image_url: directUrl, padding });
    const nested = JSON.stringify({ ok: true, result: { xdt_media_produced: [url('b')], padding } });
    const encoded = JSON.stringify(JSON.stringify({ xdt_image_urls: [url('c')], padding })
      .replace('image', 'im\\u0061ge').replaceAll('/', '\\/'));
    const hidden = JSON.stringify({ ok: true, result: { _xdt_render_image: false, xdt_image_urls: [url('d')], padding } });
    const external = JSON.stringify({ xdt_image_url: 'https://example.com/image.png', padding });
    const standalone = JSON.stringify({ ok: true, output: url('e'), padding });
    const ordinary = JSON.stringify({ ok: true, output: padding }).replace('output', 'outp\\u0075t');
    const inline = JSON.stringify({ ok: true, result: { xdt_media_inline: true, xdt_image_url: url('f') }, padding });
    const imageCount = JSON.stringify({ xdt_image_url_count: 0, padding }).replace('image', 'im\\u0061ge');
    const nestedCount = JSON.stringify(JSON.stringify({ ok: true, result: { previous_xdt_card_id: 3, padding } })
      .replace('card', 'c\\u0061rd'));
    const audio = JSON.stringify({ ok: true, result: { xdt_audio_urls: ['https://example.com/track.ogg'], padding } })
      .replace('audio', 'a\\u0075dio');
    const video = JSON.stringify({ xdt_video_url: 'https://example.com/clip.mp4', padding }).replace('video', 'v\\u0069deo');
    const compactable = { direct, nested, hidden, external, ordinary, imageCount, nestedCount };
    const bytes = Object.values(compactable).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, updated_at INTEGER);
        CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER);
        INSERT INTO sessions VALUES ('bot', 'active', 'bot', 9000);
      `);
      const add = db.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'bot', ?, ?, ?)");
      add.run('user', 'u', 'user', '"draw"', 100);
      const results = { ...compactable, encoded, standalone, inline, audio, video };
      Object.entries(results).forEach(([key, content], index) => add.run(key, key, 'tool_result', content, 200 + index));
      add.run('reply', 'r', 'assistant', '"done"', 300);
      add.run('boundary', 'b', 'context_rebuild', '{}', 400);
      add.run('new', 'n', 'tool_result', ordinary, 401);
    } finally {
      db.close();
    }

    for (const [id, count] of [[REQUEST_ID, 7], ['35bcc848-5cb1-4728-8690-cce4c98aad55', 0]] as const) {
      const summary = readDbSlimmingAuxSummary(dbFilePath);
      const req = request({ id, scannedAt: Date.now() });
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      writeDbSlimmingRequest(tmpDir, req);
      const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: req, log });
      expect(outcome.result.status).toBe('completed');
      const verify = new Database(dbFilePath, { readonly: true });
      try {
        const orm = drizzle(verify, { schema });
        expect(await readTurnImageUrls(orm, 'bot', { id: 'reply', createdAt: 300 })).toEqual([directUrl, url('b'), url('c')]);
        const read = (key: string) => verify.prepare('SELECT content FROM messages WHERE id = ?').pluck().get(key) as string;
        expect(extractPayloadToolResultMedia(read('nested'))).toMatchObject([{ kind: 'image', url: url('b') }]);
        expect(read('encoded')).toBe(encoded);
        expect(read('audio')).toBe(audio);
        expect(read('video')).toBe(video);
        expect(read('standalone')).toBe(standalone);
        expect(read('inline')).toBe(inline);
        expect(JSON.parse(read('hidden'))).toMatchObject({ _xdt_render_image: false, truncated: true });
        expect(JSON.parse(read('external'))).toMatchObject({ truncated: true });
        expect(JSON.parse(read('ordinary'))).toMatchObject({ type: 'tool_result_compacted' });
        expect(JSON.parse(read('imageCount'))).toMatchObject({ type: 'tool_result_compacted' });
        expect(JSON.parse(read('nestedCount'))).toMatchObject({ type: 'tool_result_compacted' });
        expect(read('new')).toBe(ordinary);
        const stored = Object.keys(compactable).reduce((sum, key) => sum + Buffer.byteLength(read(key)), 0);
        expect(summary).toMatchObject({ compactableToolResultCount: count, compactableToolResultBytes: count ? bytes - stored : 0 });
      } finally {
        verify.close();
      }
      expect(log.info).toHaveBeenCalledWith('database slimming storage diagnostics', expect.objectContaining({
        compactedToolResultRows: summary.compactableToolResultCount,
        compactedToolResultOriginalBytes: count ? bytes : 0,
      }));
    }
  });

  it('cleans only messages and their derived indexes in the frozen inactive-task scope', async () => {
    createCleanupFixture();
    const beforeBytes = estimateDbFilesBytes(dbFilePath);
    const onProgress = vi.fn();
    const beforeReplacement = vi.fn(async () => {});

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({ beforeBytes }),
      now: () => 3_000,
      log,
      onProgress,
      beforeReplacement,
    });

    expect(outcome.originalDatabaseReady).toBe(true);
    expect(outcome.result).toMatchObject({
      status: 'completed',
      activeTaskCount: 0,
      deletedTaskCount: 1,
      archivedTaskCount: 1,
      messageCount: 2,
      backupCreated: false,
    });
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'copying', cancellable: true }),
    );
    expect(onProgress).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'backing-up' }),
    );
    expect(onProgress).toHaveBeenCalledWith({
      phase: 'finalizing',
      progress: 96,
      cancellable: false,
    });
    expect(beforeReplacement).toHaveBeenCalledTimes(1);
    const db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
    try {
      expect(
        db.prepare('SELECT id FROM messages ORDER BY id').all().map((row) => (row as { id: string }).id),
      ).toEqual([
        'message-active-old',
        'message-active-recent',
        'message-active-updated-after-scan',
        'message-archived-new',
        'message-deleted-new',
        'message-deleted-recent',
      ]);
      expect(db.prepare('SELECT count(*) AS count FROM messages_fts').get()).toEqual({ count: 6 });
      expect(
        db.prepare('SELECT message_id FROM messages_fts_rows ORDER BY message_id').all(),
      ).toEqual([
        { message_id: 'message-active-old' },
        { message_id: 'message-active-recent' },
        { message_id: 'message-active-updated-after-scan' },
        { message_id: 'message-archived-new' },
        { message_id: 'message-deleted-new' },
        { message_id: 'message-deleted-recent' },
      ]);
      expect(db.prepare('SELECT count(*) AS count FROM messages_fts_delete_audit').get()).toEqual({
        count: 0,
      });
      db.prepare("DELETE FROM messages WHERE id = 'message-active-old'").run();
      expect(db.prepare('SELECT message_id FROM messages_fts_delete_audit').all()).toEqual([
        { message_id: 'message-active-old' },
      ]);
      expect(
        db.prepare('SELECT message_id FROM messages_fts_rows ORDER BY message_id').all(),
      ).toEqual([
        { message_id: 'message-active-recent' },
        { message_id: 'message-active-updated-after-scan' },
        { message_id: 'message-archived-new' },
        { message_id: 'message-deleted-new' },
        { message_id: 'message-deleted-recent' },
      ]);
      expect(db.prepare('SELECT count(*) AS count FROM subagent_runs').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM subagent_run_aliases').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM session_pr_refs').get()).toEqual({ count: 5 });
      expect(db.prepare('SELECT count(*) AS count FROM session_goals').get()).toEqual({ count: 5 });
      expect(db.prepare('SELECT count(*) AS count FROM agent_input_queue_snapshots').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM ghost_cards').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM skill_usage_sources').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM skill_usage_exposures').get()).toEqual({ count: 2 });
      expect(db.prepare('SELECT count(*) AS count FROM media_refs').get()).toEqual({ count: 2 });
      expect(
        db.prepare(`
          SELECT title, status, updated_at, total_token_usage, total_cost_usd,
                 sdk_session_id, list_preview, list_preview_role, list_message_count,
                 context_tokens, context_window, cleared_at,
                 summary, codex_plan_json, codex_history_has_product_prompt,
                 active_turn_started_at, last_turn_ended_at
            FROM sessions WHERE id = 'archived-boundary'
        `).get(),
      ).toEqual({
        title: 'title-archived-boundary',
        status: 'archived',
        updated_at: 1_000,
        total_token_usage: 7,
        total_cost_usd: 1.5,
        sdk_session_id: 'native-id',
        list_preview: null,
        list_preview_role: null,
        list_message_count: null,
        context_tokens: 100,
        context_window: 200,
        cleared_at: 2_000,
        summary: 'summary',
        codex_plan_json: '{}',
        codex_history_has_product_prompt: 1,
        active_turn_started_at: 10,
        last_turn_ended_at: 20,
      });
      expect(
        db.prepare(`
          SELECT sdk_session_id, list_preview, list_preview_role, list_message_count,
                 cleared_at, codex_plan_json
            FROM sessions WHERE id = 'active-old'
        `).get(),
      ).toEqual({
        sdk_session_id: 'native-id',
        list_preview: 'stale preview',
        list_preview_role: 'assistant',
        list_message_count: 1,
        cleared_at: 50,
        codex_plan_json: '{}',
      });
    } finally {
      db.close();
    }
  });

  it('stamps cleared_at on archived tasks whose history was purged (#3709)', async () => {
    createCleanupFixture();

    await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({ beforeBytes: estimateDbFilesBytes(dbFilePath) }),
      now: () => 3_000,
      log,
    });

    const db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
    try {
      expect(
        db.prepare("SELECT status, cleared_at FROM sessions WHERE id = 'archived-boundary'").get(),
      ).toEqual({ status: 'archived', cleared_at: 2_000 });
      expect(
        db
          .prepare("SELECT count(*) AS count FROM messages WHERE session_id = 'archived-boundary'")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db.prepare("SELECT cleared_at FROM sessions WHERE id = 'archived-new'").get(),
      ).toEqual({ cleared_at: null });
      expect(db.prepare("SELECT cleared_at FROM sessions WHERE id = 'active-old'").get()).toEqual({
        cleared_at: 50,
      });
    } finally {
      db.close();
    }
  });

  it('removes cleaned active tasks from lists and keeps every recent status intact', async () => {
    createCleanupFixture();
    const cleanedTurnChangeSetDir = path.join(tmpDir, 'turn-change-sets', 'active-old');
    const retainedTurnChangeSetDir = path.join(
      tmpDir,
      'turn-change-sets',
      'active-updated-after-scan',
    );
    for (const directory of [cleanedTurnChangeSetDir, retainedTurnChangeSetDir]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.json'), '{}');
    }
    const dbBeforeScanExecution = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
    try {
      dbBeforeScanExecution
        .prepare("UPDATE sessions SET updated_at = 2500 WHERE id = 'active-updated-after-scan'")
        .run();
    } finally {
      dbBeforeScanExecution.close();
    }
    const beforeBytes = estimateDbFilesBytes(dbFilePath);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({
        beforeBytes,
        includeActiveTasks: true,
        activeTaskCount: 2,
      }),
      now: () => 3_000,
      log,
    });

    expect(outcome.result).toMatchObject({
      status: 'completed',
      activeTaskCount: 1,
      deletedTaskCount: 1,
      archivedTaskCount: 1,
      messageCount: 3,
    });
    expect(fs.existsSync(cleanedTurnChangeSetDir)).toBe(false);
    expect(fs.existsSync(retainedTurnChangeSetDir)).toBe(true);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    const db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
    try {
      expect(
        db.prepare('SELECT id FROM messages ORDER BY id').all().map((row) => (row as { id: string }).id),
      ).toEqual([
        'message-active-recent',
        'message-active-updated-after-scan',
        'message-archived-new',
        'message-deleted-new',
        'message-deleted-recent',
      ]);
      expect(db.prepare('SELECT count(*) AS count FROM messages_fts').get()).toEqual({ count: 5 });
      expect(
        db.prepare('SELECT message_id FROM messages_fts_rows ORDER BY message_id').all(),
      ).toEqual([
        { message_id: 'message-active-recent' },
        { message_id: 'message-active-updated-after-scan' },
        { message_id: 'message-archived-new' },
        { message_id: 'message-deleted-new' },
        { message_id: 'message-deleted-recent' },
      ]);
      expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 9 });
      expect(
        db.prepare('SELECT session_id FROM session_pr_refs ORDER BY session_id').all(),
      ).toEqual([
        { session_id: 'active-recent' },
        { session_id: 'active-updated-after-scan' },
        { session_id: 'archived-boundary' },
        { session_id: 'deleted-old' },
      ]);
      expect(
        db.prepare('SELECT session_id FROM session_goals ORDER BY session_id').all(),
      ).toEqual([
        { session_id: 'active-recent' },
        { session_id: 'active-updated-after-scan' },
        { session_id: 'archived-boundary' },
        { session_id: 'deleted-old' },
      ]);
      expect(
        db.prepare(`
          SELECT status, updated_at, sdk_session_id, list_preview, list_preview_role,
                 list_message_count, cleared_at, codex_plan_json, summary
            FROM sessions WHERE id = 'active-old'
        `).get(),
      ).toEqual({
        status: 'deleted',
        updated_at: 2_000,
        sdk_session_id: null,
        list_preview: null,
        list_preview_role: null,
        list_message_count: null,
        cleared_at: 2_000,
        codex_plan_json: null,
        summary: null,
      });
      expect(
        db.prepare("SELECT id FROM sessions WHERE status = 'active' ORDER BY id").all(),
      ).toEqual([{ id: 'active-recent' }, { id: 'active-updated-after-scan' }]);
      expect(
        db.prepare("SELECT id FROM sessions WHERE status != 'deleted' AND id = 'active-old'").all(),
      ).toEqual([]);
      expect(
        db.prepare(`
          SELECT updated_at, sdk_session_id, list_preview, list_preview_role,
                 list_message_count, cleared_at, codex_plan_json, summary
            FROM sessions WHERE id = 'active-updated-after-scan'
        `).get(),
      ).toEqual({
        updated_at: 2_500,
        sdk_session_id: 'native-id',
        list_preview: 'stale preview',
        list_preview_role: 'assistant',
        list_message_count: 1,
        cleared_at: null,
        codex_plan_json: '{}',
        summary: 'summary',
      });
      expect(
        db.prepare(`
          SELECT updated_at, sdk_session_id, list_preview, list_message_count, summary
            FROM sessions WHERE id = 'active-recent'
        `).get(),
      ).toEqual({
        updated_at: 1_500,
        sdk_session_id: 'native-id',
        list_preview: 'stale preview',
        list_message_count: 1,
        summary: 'summary',
      });
      expect(
        db.prepare(`
          SELECT status, updated_at, list_preview, list_message_count
            FROM sessions WHERE id = 'deleted-recent'
        `).get(),
      ).toEqual({
        status: 'deleted',
        updated_at: 1_500,
        list_preview: 'stale preview',
        list_message_count: 1,
      });
    } finally {
      db.close();
    }
  });

  it('cleans a pre-0097 database before list projection columns are migrated', async () => {
    createLegacyCleanupFixture();
    const beforeBytes = estimateDbFilesBytes(dbFilePath);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({ beforeBytes }),
      now: () => 3_000,
      log,
    });

    expect(outcome.result).toMatchObject({
      status: 'completed',
      archivedTaskCount: 1,
      messageCount: 1,
    });
    const db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
    try {
      expect(db.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 0 });
      expect(
        (db.prepare("PRAGMA table_info('sessions')").all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      ).not.toContain('list_preview');
    } finally {
      db.close();
    }
  });

  it.each(
    [null, 0, 1].flatMap((existingCloseTerminal) =>
      [false, true].map((rollback) => ({ existingCloseTerminal, rollback })),
    ),
  )(
    'closes sharing and queued input atomically while preserving Bot timelines (existingCloseTerminal=$existingCloseTerminal, rollback=$rollback)',
    async ({ existingCloseTerminal, rollback }) => {
      createCleanupFixture();
      const setup = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
      try {
        setup.exec(`
          ALTER TABLE sessions ADD COLUMN source TEXT;
          UPDATE sessions SET source = 'bot' WHERE id = 'active-old';
          CREATE TABLE shared_task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            shared_task_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            kind TEXT NOT NULL,
            terminal INTEGER NOT NULL,
            snapshot TEXT,
            recorded_at INTEGER NOT NULL,
            UNIQUE (shared_task_id, kind, revision)
          );
        `);
        for (const id of ['active-old', 'active-recent', 'active-updated-after-scan']) {
          setup
            .prepare(
              `
            INSERT INTO shared_task_events
              (shared_task_id, session_id, revision, kind, terminal, recorded_at)
            VALUES (?, ?, 1, 'authority', 0, 100)
          `,
            )
            .run(`shared-${id}`, id);
          if (existingCloseTerminal !== null) {
            setup
              .prepare(
                `INSERT INTO shared_task_events
                  (shared_task_id, session_id, revision, kind, terminal, recorded_at)
                 VALUES (?, ?, 0, 'local-close', ?, 100)`,
              )
              .run(`shared-${id}`, id, existingCloseTerminal);
          }
          setup.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?)').run(id, '[]');
        }
      } finally {
        setup.close();
      }

      const outcome = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: request({ includeActiveTasks: true }),
        now: () => 3_000,
        log,
        beforeReplacement: rollback
          ? async () => {
              throw new Error('replacement cancelled');
            }
          : undefined,
      });
      expect(outcome.result.status).toBe(rollback ? 'failed' : 'completed');
      const db = createBetterSqliteDatabase(dbFilePath, { fileMustExist: true });
      try {
        expect(
          db.prepare("SELECT id, status FROM sessions WHERE id LIKE 'active-%' ORDER BY id").all(),
        ).toEqual([
          { id: 'active-old', status: 'active' },
          { id: 'active-recent', status: 'active' },
          { id: 'active-updated-after-scan', status: rollback ? 'active' : 'deleted' },
        ]);
        expect(
          db
            .prepare(
              "SELECT session_id, terminal, recorded_at FROM shared_task_events WHERE kind = 'local-close' ORDER BY session_id",
            )
            .all(),
        ).toEqual(
          existingCloseTerminal === null
            ? rollback
              ? []
              : [{ session_id: 'active-updated-after-scan', terminal: 1, recorded_at: 2_000 }]
            : [
                { session_id: 'active-old', terminal: existingCloseTerminal, recorded_at: 100 },
                { session_id: 'active-recent', terminal: existingCloseTerminal, recorded_at: 100 },
                {
                  session_id: 'active-updated-after-scan',
                  terminal: rollback ? existingCloseTerminal : 1,
                  recorded_at: 100,
                },
              ],
        );
        expect(
          db
            .prepare(
              "SELECT session_id FROM agent_input_queue_snapshots WHERE session_id LIKE 'active-%' ORDER BY session_id",
            )
            .all(),
        ).toEqual([
          { session_id: 'active-old' },
          { session_id: 'active-recent' },
          ...(rollback ? [{ session_id: 'active-updated-after-scan' }] : []),
        ]);
      } finally {
        db.close();
      }
    },
  );

  it('keeps the untouched original as the latest default-directory slimming backup', async () => {
    createCleanupFixture();
    const beforeBytes = estimateDbFilesBytes(dbFilePath);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({ beforeBytes, backupEnabled: true, includeActiveTasks: true }),
      now: () => 3_000,
      log,
    });

    expect(outcome.result).toMatchObject({
      status: 'completed',
      backupCreated: true,
      backupLocation: 'database-directory',
    });
    const backupPath = `${dbFilePath}.slimming-backup`;
    const backup = createBetterSqliteDatabase(backupPath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(backup.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 8 });
      expect(backup.prepare("SELECT status FROM sessions WHERE id = 'active-old'").get()).toEqual({
        status: 'active',
      });
    } finally {
      backup.close();
    }
    expect(fs.existsSync(`${backupPath}.${REQUEST_ID}.previous`)).toBe(false);
  });

  it('rolls back a failed installed replacement exactly once', async () => {
    const backupPath = `${dbFilePath}.slimming-backup`;
    const previousPath = `${backupPath}.${REQUEST_ID}.previous`;
    createMarkerDatabase(backupPath, 'original');
    createMarkerDatabase(previousPath, 'older-slimming-backup');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({
        phase: 'replacement-installed',
        backupEnabled: true,
        beforeBytes: fs.statSync(dbFilePath).size,
      }),
      now: () => 3_000,
      log,
    });

    expect(outcome.result).toMatchObject({
      status: 'failed',
      reason: 'integrity-check-failed',
      originalDatabaseRestored: true,
    });
    expect(readMarker(dbFilePath)).toBe('original');
    expect(readMarker(backupPath)).toBe('older-slimming-backup');
  });

  it.each([false, true])('retries rollback after one checkpoint write failure (default backup=%s)', async (backupEnabled) => {
    const source = backupEnabled ? `${dbFilePath}.slimming-backup` : `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    const previous = `${source}.${REQUEST_ID}.previous`;
    const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
    createMarkerDatabase(source, 'original');
    if (backupEnabled) createMarkerDatabase(previous, 'older backup');
    const replacement = 'not a sqlite database';
    fs.writeFileSync(dbFilePath, replacement);
    const pending = request({ phase: 'replacement-installed', backupEnabled });
    writeDbSlimmingRequest(tmpDir, pending);

    const write = fs.writeFileSync.bind(fs);
    let injected = false;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (!injected && typeof file === 'number' && String(data).includes('"displacedRollbackVerified":true')) {
        injected = true;
        throw Object.assign(new Error('rollback checkpoint is unavailable'), { code: 'EACCES' });
      }
      return write(file, data, options);
    });

    const first = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
    writeSpy.mockRestore();
    expect(injected).toBe(true);
    expect(first.originalDatabaseReady).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(fs.readFileSync(dbFilePath).equals(Buffer.from(replacement))).toBe(true);
    expect(readMarker(source)).toBe('original');
    if (backupEnabled) expect(readMarker(previous)).toBe('older backup');
    expect(fs.existsSync(displaced)).toBe(false);

    const retry = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: readDbSlimmingRequest(tmpDir)!, log });
    expect(retry).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'integrity-check-failed', originalDatabaseRestored: true },
    });
    expect(readMarker(dbFilePath)).toBe('original');
    if (backupEnabled) expect(readMarker(source)).toBe('older backup');
    else expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(previous)).toBe(false);
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it('does not reapply an older backup after rollback completes but marker cleanup fails', async () => {
    const backupPath = `${dbFilePath}.slimming-backup`;
    const previousPath = `${backupPath}.${REQUEST_ID}.previous`;
    createMarkerDatabase(backupPath, 'original');
    createMarkerDatabase(previousPath, 'older-slimming-backup');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');
    const pending = request({
      phase: 'replacement-installed',
      backupEnabled: true,
      beforeBytes: fs.statSync(dbFilePath).size,
    });
    writeDbSlimmingRequest(tmpDir, pending);

    const requestPath = dbSlimmingRequestPath(tmpDir);
    const originalRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if ([requestPath, `${requestPath}.bak`].includes(String(candidate))) {
        throw Object.assign(new Error('request marker is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(firstOutcome.result).toMatchObject({
      status: 'failed',
      reason: 'integrity-check-failed',
      originalDatabaseRestored: true,
    });
    const persisted = readDbSlimmingRequest(tmpDir);
    expect(persisted).toMatchObject({
      phase: 'rollback-completed',
      rollbackFailureReason: 'integrity-check-failed',
    });
    expect(readMarker(dbFilePath)).toBe('original');
    expect(readMarker(backupPath)).toBe('older-slimming-backup');

    rmSpy.mockRestore();
    const secondOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: persisted!,
      now: () => 4_000,
      log,
    });

    expect(secondOutcome.result).toMatchObject({
      status: 'failed',
      reason: 'integrity-check-failed',
      originalDatabaseRestored: true,
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readMarker(dbFilePath)).toBe('original');
    expect(readMarker(backupPath)).toBe('older-slimming-backup');
  });

  it('fails closed until a completed physical rollback can be persisted', async () => {
    const rollbackPath = `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    const workPath = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    createMarkerDatabase(rollbackPath, 'original');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');
    const pending = request({
      phase: 'replacement-installed',
      beforeBytes: fs.statSync(dbFilePath).size,
    });
    writeDbSlimmingRequest(tmpDir, pending);

    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((candidate, data, options) => {
      if (
        typeof candidate === 'number' &&
        String(data).includes('"phase":"rollback-completed"')
      ) {
        throw Object.assign(new Error('rollback marker is unavailable'), { code: 'EACCES' });
      }
      return originalWriteFileSync(candidate, data, options);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(firstOutcome).toMatchObject({
      originalDatabaseReady: false,
      result: {
        status: 'failed',
        reason: 'integrity-check-failed',
        originalDatabaseRestored: true,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ phase: 'replacement-installed' });
    expect(readMarker(dbFilePath)).toBe('original');
    expect(fs.existsSync(workPath)).toBe(true);

    writeSpy.mockRestore();
    const persisted = readDbSlimmingRequest(tmpDir)!;
    const secondOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: persisted,
      now: () => 4_000,
      log,
    });

    expect(secondOutcome).toMatchObject({
      originalDatabaseReady: true,
      result: {
        status: 'failed',
        reason: 'cleanup-failed',
        originalDatabaseRestored: true,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readMarker(dbFilePath)).toBe('original');
    expect(fs.existsSync(workPath)).toBe(false);
  });

  it('keeps the rollback marker until occupied maintenance artifacts are removed', async () => {
    const rollbackPath = `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    const workPath = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    createMarkerDatabase(rollbackPath, 'original');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');
    const pending = request({
      phase: 'replacement-installed',
      beforeBytes: fs.statSync(dbFilePath).size,
    });
    writeDbSlimmingRequest(tmpDir, pending);

    const originalRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === workPath) {
        throw Object.assign(new Error('rollback artifact is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(firstOutcome.result).toMatchObject({
      status: 'failed',
      reason: 'integrity-check-failed',
      originalDatabaseRestored: true,
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({
      phase: 'rollback-completed',
      rollbackFailureReason: 'integrity-check-failed',
    });
    expect(fs.existsSync(workPath)).toBe(true);
    expect(readMarker(dbFilePath)).toBe('original');

    rmSpy.mockRestore();
    const persisted = readDbSlimmingRequest(tmpDir)!;
    const secondOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: persisted,
      now: () => 4_000,
      log,
    });

    expect(secondOutcome.result).toMatchObject({
      status: 'failed',
      reason: 'integrity-check-failed',
      originalDatabaseRestored: true,
    });
    expect(fs.existsSync(workPath)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readMarker(dbFilePath)).toBe('original');
  });

  it('keeps a pre-replacement request until occupied working artifacts are removed', async () => {
    createLegacyCleanupFixture();
    const pending = request({ beforeBytes: estimateDbFilesBytes(dbFilePath) });
    writeDbSlimmingRequest(tmpDir, pending);
    const workPath = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    const originalRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === workPath) {
        throw Object.assign(new Error('working artifact is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
      beforeReplacement: vi.fn(async () => {
        throw new Error('stop before replacement');
      }),
    });

    expect(firstOutcome.result).toMatchObject({
      status: 'failed',
      reason: 'cleanup-failed',
      originalDatabaseRestored: false,
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
    expect(fs.existsSync(workPath)).toBe(true);

    rmSpy.mockRestore();
    const persisted = readDbSlimmingRequest(tmpDir)!;
    const secondOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: persisted,
      now: () => 4_000,
      log,
    });

    expect(secondOutcome.result.status).toBe('completed');
    expect(fs.existsSync(workPath)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each(['current', 'legacy'])('requires explicit restoration evidence for an untouched original on retry (%s)', async format => {
    createCleanupFixture();
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const bytes = fs.readFileSync(dbFilePath);
    const prefix = dbFilePath + '.slimming-' + pending.id;
    const first = await runDbSlimmingMaintenance({
      userDataDir: tmpDir, dbFilePath, request: pending, log,
      beforeReplacement: async () => {
        fs.mkdirSync(prefix + '.rollback');
        fs.mkdirSync(prefix + '.work.vacuum');
      },
    });
    expect(first).toMatchObject({ originalDatabaseReady: true, result: { reason: 'replacement-failed', originalDatabaseRestored: false } });
    const retry = readDbSlimmingRequest(tmpDir)!;
    expect(retry.phase).toBe('rollback-completed');
    for (const suffix of ['.rollback', '.work.vacuum']) fs.rmdirSync(prefix + suffix);
    if (format === 'legacy') writeDbSlimmingRequest(tmpDir, request({ phase: retry.phase, rollbackFailureReason: 'replacement-failed' }));
    await expectDiskFailure(readDbSlimmingRequest(tmpDir)!, 'replacement-failed', false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.readFileSync(dbFilePath).equals(bytes)).toBe(true);
  });

  it('fails closed when the scheduled source database is missing', async () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: {
        status: 'failed',
        reason: 'recovery-failed',
        originalDatabaseRestored: false,
      },
    });
    expect(fs.existsSync(dbFilePath)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('fails closed when an installed replacement has lost its original backup', async () => {
    createMarkerDatabase(dbFilePath, 'compacted-replacement');

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({
        phase: 'replacement-installed',
        backupEnabled: true,
        beforeBytes: fs.statSync(dbFilePath).size,
      }),
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: {
        status: 'failed',
        reason: 'recovery-failed',
        originalDatabaseRestored: false,
      },
    });
    expect(readMarker(dbFilePath)).toBe('compacted-replacement');
  });

  it.each(['offline', 'legacy'] as const)('recovers a committed database with an unavailable custom backup (%s)', async mode => {
    createMarkerDatabase(dbFilePath, 'kept');
    const directory = path.join(tmpDir, 'backup');
    fs.mkdirSync(directory);
    const { dev, ino } = fs.statSync(directory, { bigint: true });
    const pending = request({
      phase: 'committed',
      backupEnabled: true,
      backupDirectory: directory,
      backupDirectoryIdentity: mode === 'legacy' ? undefined : dev + ':' + ino,
    });
    if (mode === 'offline') fs.rmdirSync(directory);
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    createMarkerDatabase(rollback, 'old');
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir, dbFilePath, request: readDbSlimmingRequest(tmpDir)!, log,
    });

    expect(outcome).toMatchObject({ originalDatabaseReady: true, result: { reason: 'backup-failed' } });
    expect(outcome.result).toMatchObject({ originalDatabaseRestored: false });
    expect(readDbSlimmingResult(tmpDir)).toEqual(outcome.result);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readMarker(dbFilePath)).toBe('kept');
    expect(fs.existsSync(rollback)).toBe(false);
    if (mode === 'legacy') expect(fs.readdirSync(directory)).toEqual([]);
    else expect(fs.existsSync(directory)).toBe(false);
  });

  it('rolls back an installed replacement locally when the backup volume is offline', async () => {
    createMarkerDatabase(dbFilePath, 'replacement');
    const pending = request({
      phase: 'replacement-installed', backupEnabled: true,
      backupDirectory: path.join(tmpDir, 'offline'), backupDirectoryIdentity: '1:1',
    });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    createMarkerDatabase(rollback, 'original');
    writeDbSlimmingRequest(tmpDir, pending);
    const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
    expect(outcome).toMatchObject({ originalDatabaseReady: true, result: { reason: 'backup-failed' } });
    expect(outcome.result).toMatchObject({ originalDatabaseRestored: true });
    expect(readDbSlimmingResult(tmpDir)).toEqual(outcome.result);
    expect(readMarker(dbFilePath)).toBe('original');
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each(['swap-prepared', 'replacement-installed'] as const)(
    'recovers a legacy database-directory backup from %s without authorizing custom writes',
    async (phase) => {
      const pending = request({ phase, backupEnabled: true, backupDirectory: tmpDir });
      const backup = dbFilePath + '.slimming-backup';
      const previous = backup + '.' + pending.id + '.previous';
      const work = dbFilePath + '.slimming-' + pending.id + '.work';
      createMarkerDatabase(backup, 'original');
      createMarkerDatabase(previous, 'previous-backup');
      createMarkerDatabase(phase === 'swap-prepared' ? work : dbFilePath, 'replacement');
      writeDbSlimmingRequest(tmpDir, pending);
      const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
      expect(outcome).toMatchObject({ originalDatabaseReady: true, result: { reason: 'backup-failed' } });
      expect(readMarker(dbFilePath)).toBe('original');
      expect(readMarker(backup)).toBe('previous-backup');
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    },
  );

  it('reports a committed replacement accurately when its retained backup fails validation', async () => {
    createMarkerDatabase(dbFilePath, 'committed-replacement');
    const pending = request({ phase: 'committed', backupEnabled: true });
    fs.writeFileSync(dbFilePath + '.slimming-backup', 'damaged backup');
    await expectDiskFailure(pending, 'backup-failed', false);
    expect(readMarker(dbFilePath)).toBe('committed-replacement');
  });

  it('does not report restoration when the original fails verification before or after move back', async () => {
    createMarkerDatabase(dbFilePath, 'replacement');
    const pending = request({
      phase: 'replacement-installed', backupEnabled: true,
      backupDirectory: path.join(tmpDir, 'offline'), backupDirectoryIdentity: '1:1',
    });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    fs.writeFileSync(rollback, 'damaged original');
    writeDbSlimmingRequest(tmpDir, pending);

    await expectDiskFailure(pending, 'recovery-failed', false, false);
    expect(readMarker(dbFilePath)).toBe('replacement');
    expect(fs.readFileSync(rollback, 'utf8')).toBe('damaged original');
    expect(fs.existsSync(work)).toBe(false);

    fs.renameSync(dbFilePath, work);
    fs.renameSync(rollback, dbFilePath);
    writeDbSlimmingResult(tmpDir, {
      id: pending.id, ownerId: pending.ownerId, archiveAgeMonths: pending.archiveAgeMonths,
      finishedAt: 3_000, status: 'failed', reason: 'replacement-failed', originalDatabaseRestored: true,
    });
    await expectDiskFailure(readDbSlimmingRequest(tmpDir)!, 'recovery-failed', false, false);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ phase: 'rollback-completed' });
    expect(fs.readFileSync(dbFilePath, 'utf8')).toBe('damaged original');
    expect(readMarker(work)).toBe('replacement');
  });

  it.each([['swap-prepared', false], ['swap-prepared', true], ['scheduled', false], ['scheduled', true]] as const)('preserves the sole rollback database when a %s worker exits and restores it on retry (live=%s)', async (phase, live) => {
    const pending = request({ phase });
    writeDbSlimmingRequest(tmpDir, pending);
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    if (live) createMarkerDatabase(dbFilePath, 'uncommitted replacement');
    createMarkerDatabase(rollback, 'only original');
    createMarkerDatabase(work, 'replacement');
    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir, dbFilePath, ownerId: pending.ownerId, leaseKind: 'writer', log, loadVectorExtension: () => false,
      runMaintenance: async () => { throw new DbSlimmingWorkerPreReplacementError('worker exited'); },
    });
    expect([rollback, work].map(file => fs.existsSync(file))).toEqual([true, true]);
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    expect(outcome).toMatchObject({ originalDatabaseReady: false, result: { reason: 'recovery-failed', originalDatabaseRestored: false } });
    expect(fs.existsSync(dbFilePath)).toBe(live);
    expect([readMarker(rollback), readMarker(work)]).toEqual(['only original', 'replacement']);

    const retry = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: readDbSlimmingRequest(tmpDir)!,
      now: () => 4_000,
      log,
    });
    expect(retry).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
    });
    expect(readMarker(dbFilePath)).toBe('only original');
    expect([rollback, work].map(file => fs.existsSync(file))).toEqual([false, false]);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it('recovers a scheduled request from rollback and completes slimming on a real database', async () => {
    createCleanupFixture();
    const pending = request({ phase: 'scheduled', beforeBytes: estimateDbFilesBytes(dbFilePath) });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    fs.renameSync(dbFilePath, rollback);
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 4_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'completed' },
    });
    expect([rollback, work].map(file => fs.existsSync(file))).toEqual([false, false]);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.existsSync(dbFilePath)).toBe(true);
  });

  it('keeps swap-prepared instead of downgrading to scheduled when rollback remains unresolved', async () => {
    createCleanupFixture();
    const pending = request({ phase: 'swap-prepared', beforeBytes: estimateDbFilesBytes(dbFilePath) });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    fs.mkdirSync(rollback);
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const blocked = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(blocked).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'swap-prepared' });
    expect(fs.existsSync(rollback)).toBe(true);

    fs.rmdirSync(rollback);
    const recovered = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: readDbSlimmingRequest(tmpDir)!,
      now: () => 4_000,
      log,
    });

    expect(recovered).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'completed' },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.existsSync(work)).toBe(false);
  });

  it('fails closed and preserves work when scheduled live database and rollback are both missing', async () => {
    const pending = request({ phase: 'scheduled' });
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
    expect(readMarker(work)).toBe('replacement');
  });

  it.each(['scheduled', 'swap-prepared'] as const)('rejects a symlink rollback without modifying external target, live, or work (%s)', async (phase) => {
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-slimming-external-'));
    try {
      const externalDb = path.join(externalDir, 'external.db');
      createMarkerDatabase(externalDb, 'external');
      fs.chmodSync(externalDb, 0o644);
      createMarkerDatabase(dbFilePath, 'live');
      const pending = request({ phase, beforeBytes: fs.statSync(dbFilePath).size });
      const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
      const work = dbFilePath + '.slimming-' + pending.id + '.work';
      createMarkerDatabase(work, 'replacement');
      fs.symlinkSync(externalDb, rollback);
      writeDbSlimmingRequest(tmpDir, pending);

      const outcome = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });

      expect(outcome).toMatchObject({
        originalDatabaseReady: false,
        result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
      });
      expect(fs.lstatSync(dbFilePath, { bigint: true }).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(rollback, { bigint: true }).isSymbolicLink()).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.lstatSync(externalDb, { bigint: true }).mode & 0o777n).toBe(0o644n);
      }
      expect(readMarker(dbFilePath)).toBe('live');
      expect(readMarker(work)).toBe('replacement');
      expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase });
    } finally {
      fs.rmSync(externalDir, { recursive: true, force: true });
    }
  });

  it.each(['scheduled', 'swap-prepared'] as const)('rejects a zero-byte rollback and preserves live, work, and request (%s)', async (phase) => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request({ phase, beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    fs.writeFileSync(rollback, '');
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readMarker(dbFilePath)).toBe('live');
    expect(readMarker(work)).toBe('replacement');
    expect(fs.lstatSync(rollback, { bigint: true }).size).toBe(0n);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase });
  });

  it('preserves work and rollback when the initial rename fails with EPERM during recovery', async () => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(rollback, 'only original');
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const originalRenameSync = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === dbFilePath) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalRenameSync(from, to);
    });

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readMarker(dbFilePath)).toBe('live');
    expect(readMarker(rollback)).toBe('only original');
    expect(readMarker(work)).toBe('replacement');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('rejects a rollback database with foreign-key violations in place across restarts', async () => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(work, 'replacement');
    const badRollback = createBetterSqliteDatabase(rollback);
    try {
      badRollback.pragma('foreign_keys = OFF');
      badRollback.exec(`
        CREATE TABLE parents (id INTEGER PRIMARY KEY);
        CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id));
        INSERT INTO children (id, parent_id) VALUES (1, 999);
      `);
    } finally {
      badRollback.close();
    }
    writeDbSlimmingRequest(tmpDir, pending);

    for (const nowMs of [3_000, 4_000]) {
      const outcome = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: readDbSlimmingRequest(tmpDir)!,
        now: () => nowMs,
        log,
      });

      expect(outcome).toMatchObject({
        originalDatabaseReady: false,
        result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
      });
      expect(readMarker(dbFilePath)).toBe('live');
      expect(readMarker(work)).toBe('replacement');
      expect(fs.existsSync(rollback)).toBe(true);
      expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
    }
  });

  function createUncheckpointedWalMarkerDatabase(targetPath: string, preCommit: string, committedWal: string): void {
    const staging = `${targetPath}.wal-stage`;
    const db = createBetterSqliteDatabase(staging);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      db.exec('CREATE TABLE marker (value TEXT NOT NULL)');
      db.prepare('INSERT INTO marker (value) VALUES (?)').run(preCommit);
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.prepare('UPDATE marker SET value = ?').run(committedWal);
      fs.copyFileSync(staging, targetPath);
      fs.copyFileSync(`${staging}-wal`, `${targetPath}-wal`);
    } finally {
      db.close();
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${staging}${suffix}`, { force: true });
    }
  }

  it('fails closed without running slimming when lstatSync on rollback throws EIO', async () => {
    createCleanupFixture();
    const pending = request({ phase: 'scheduled', beforeBytes: estimateDbFilesBytes(dbFilePath) });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(rollback, 'only original');
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const originalLstatSync = fs.lstatSync.bind(fs);
    let injected = 0;
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((candidate: fs.PathLike, options?: fs.StatOptions) => {
      if (String(candidate) === rollback && injected < 2) {
        injected += 1;
        throw Object.assign(new Error('input/output error'), { code: 'EIO' });
      }
      return originalLstatSync(candidate, options as never);
    }) as typeof fs.lstatSync);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });
    lstatSpy.mockRestore();

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readMarker(rollback)).toBe('only original');
    expect(readMarker(work)).toBe('replacement');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('fails closed when rollback has an uncheckpointed WAL with committed rows', async () => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(work, 'replacement');
    createUncheckpointedWalMarkerDatabase(rollback, 'pre-commit', 'committed-in-wal');
    expect(fs.lstatSync(`${rollback}-wal`, { bigint: true }).size).toBeGreaterThanOrEqual(4096n);
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readMarker(dbFilePath)).toBe('live');
    expect(readMarker(work)).toBe('replacement');
    expect(fs.lstatSync(`${rollback}-wal`, { bigint: true }).size).toBeGreaterThanOrEqual(4096n);
    expect(readMarker(rollback)).toBe('committed-in-wal');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('opens the intact live database after a restart with a duplicate displaced file', async () => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request();
    const displaced = `${dbFilePath}.slimming-${pending.id}.work.displaced`;
    fs.copyFileSync(dbFilePath, displaced);
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      runMaintenance: runDbSlimmingMaintenance,
      log,
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed' },
    });
    expect(readMarker(dbFilePath)).toBe('live');
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each([false, true])('resumes an interrupted rollback with a duplicate of the original source (default backup=%s)', async (backupEnabled) => {
    const pending = request({ phase: 'swap-prepared', backupEnabled });
    const source = backupEnabled ? `${dbFilePath}.slimming-backup` : `${dbFilePath}.slimming-${pending.id}.rollback`;
    const displaced = `${dbFilePath}.slimming-${pending.id}.work.displaced`;
    createMarkerDatabase(source, 'original');
    fs.copyFileSync(source, displaced);
    if (backupEnabled) createMarkerDatabase(`${source}.${pending.id}.previous`, 'previous backup');
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });

    expect(outcome).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
    });
    expect(readMarker(dbFilePath)).toBe('original');
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    if (backupEnabled) expect(readMarker(source)).toBe('previous backup');
    else expect(fs.existsSync(source)).toBe(false);
  });

  function sha256File(filePath: string): string {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  }

  function readMessageIds(filePath: string): string[] {
    const db = createBetterSqliteDatabase(filePath, { readonly: true, fileMustExist: true });
    try {
      return (db.prepare('SELECT id FROM messages ORDER BY id').all() as Array<{ id: string }>).map(
        (row) => row.id,
      );
    } finally {
      db.close();
    }
  }

  it.each([false, true])(
    'resumes an interrupted rollback before checkpointDisplacedRollback when displaced matches recorded replacementDigest (default backup=%s)',
    async (backupEnabled) => {
      createCleanupFixture();
      const expectedOriginalMessages = readMessageIds(dbFilePath);
      const source = backupEnabled
        ? `${dbFilePath}.slimming-backup`
        : `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
      const previous = `${source}.${REQUEST_ID}.previous`;
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      if (backupEnabled) createMarkerDatabase(source, 'older backup');

      const pending = request({ backupEnabled, beforeBytes: estimateDbFilesBytes(dbFilePath) });
      writeDbSlimmingRequest(tmpDir, pending);

      const resultPathPrefix = `${path.join(tmpDir, 'db-slimming-result.json')}.`;
      const originalOpenSync = fs.openSync.bind(fs);
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((candidate, flags, mode) => {
        if (String(candidate).startsWith(resultPathPrefix)) {
          throw Object.assign(new Error('result marker unavailable'), { code: 'EACCES' });
        }
        return originalOpenSync(candidate, flags, mode);
      });

      await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });
      openSpy.mockRestore();

      const durable = readDbSlimmingRequest(tmpDir)!;
      expect(durable.phase).toBe('replacement-installed');
      expect(durable.displacedRollbackVerified).toBeUndefined();
      expect(durable.replacementDigest).toBe(sha256File(dbFilePath));
      expect(durable.replacementDigest).not.toBe(sha256File(source));
      if (backupEnabled) expect(readMarker(previous)).toBe('older backup');

      fs.renameSync(dbFilePath, displaced);
      fs.renameSync(source, dbFilePath);

      const resumed = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        runMaintenance: runDbSlimmingMaintenance,
        now: () => 4_000,
        log,
      });

      expect(resumed).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
      expect(readMessageIds(dbFilePath)).toEqual(expectedOriginalMessages);
      expect(fs.existsSync(displaced)).toBe(false);
      expect(fs.existsSync(previous)).toBe(false);
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
      if (backupEnabled) expect(readMarker(source)).toBe('older backup');
      else expect(fs.existsSync(source)).toBe(false);
    },
  );

  it.each([false, true])(
    'resumes an interrupted rollback after moving compacted replacement to displaced before restoring original source (default backup=%s)',
    async (backupEnabled) => {
      createCleanupFixture();
      const expectedOriginalMessages = readMessageIds(dbFilePath);
      const source = backupEnabled
        ? `${dbFilePath}.slimming-backup`
        : `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
      const previous = `${source}.${REQUEST_ID}.previous`;
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      if (backupEnabled) createMarkerDatabase(source, 'older backup');

      const pending = request({ backupEnabled, beforeBytes: estimateDbFilesBytes(dbFilePath) });
      writeDbSlimmingRequest(tmpDir, pending);

      const resultPathPrefix = `${path.join(tmpDir, 'db-slimming-result.json')}.`;
      const originalOpenSync = fs.openSync.bind(fs);
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((candidate, flags, mode) => {
        if (String(candidate).startsWith(resultPathPrefix)) {
          throw Object.assign(new Error('result marker unavailable'), { code: 'EACCES' });
        }
        return originalOpenSync(candidate, flags, mode);
      });

      await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });
      openSpy.mockRestore();

      const durable = readDbSlimmingRequest(tmpDir)!;
      expect(durable.replacementDigest).toBe(sha256File(dbFilePath));
      fs.renameSync(dbFilePath, displaced);

      const resumed = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: durable,
        now: () => 4_000,
        log,
      });

      expect(resumed).toMatchObject({
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
      expect(readMessageIds(dbFilePath)).toEqual(expectedOriginalMessages);
      expect(fs.existsSync(displaced)).toBe(false);
      expect(fs.existsSync(previous)).toBe(false);
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
      if (backupEnabled) expect(readMarker(source)).toBe('older backup');
      else expect(fs.existsSync(source)).toBe(false);
    },
  );

  it.each(['swap-prepared', 'replacement-installed'] as const)(
    'checkpoints verified rollback before restoring previous backup when live database is already restored (%s)',
    async (phase) => {
      createMarkerDatabase(dbFilePath, 'original live');
      const backupFinal = `${dbFilePath}.slimming-backup`;
      const previous = `${backupFinal}.${REQUEST_ID}.previous`;
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      createMarkerDatabase(previous, 'older backup');
      createMarkerDatabase(displaced, 'compacted replacement');

      const pending = request({
        phase,
        backupEnabled: true,
        beforeBytes: estimateDbFilesBytes(dbFilePath),
        replacementDigest: sha256File(displaced),
      });
      writeDbSlimmingRequest(tmpDir, pending);

      const originalWriteFileSync = fs.writeFileSync.bind(fs);
      let injected = false;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (!injected && typeof file === 'number' && String(data).includes('"displacedRollbackVerified":true')) {
          injected = true;
          throw Object.assign(new Error('rollback checkpoint unavailable'), { code: 'EACCES' });
        }
        return originalWriteFileSync(file, data, options);
      });

      const first = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });
      writeSpy.mockRestore();

      expect(injected).toBe(true);
      expect(first.originalDatabaseReady).toBe(false);
      expect(fs.existsSync(backupFinal)).toBe(false);
      expect(readMarker(previous)).toBe('older backup');
      expect(readMarker(dbFilePath)).toBe('original live');
      expect(readMarker(displaced)).toBe('compacted replacement');
      expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);

      const retry = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        runMaintenance: runDbSlimmingMaintenance,
        now: () => 4_000,
        log,
      });

      expect(retry).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
      expect(readMarker(dbFilePath)).toBe('original live');
      expect(readMarker(backupFinal)).toBe('older backup');
      expect(fs.existsSync(previous)).toBe(false);
      expect(fs.existsSync(displaced)).toBe(false);
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    },
  );

  it.each(['swap-prepared', 'replacement-installed'] as const)(
    'checkpoints verified rollback before restoring previous backup in missing-live recovery (%s)',
    async (phase) => {
      const backupFinal = `${dbFilePath}.slimming-backup`;
      const previous = `${backupFinal}.${REQUEST_ID}.previous`;
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      createMarkerDatabase(backupFinal, 'original live');
      createMarkerDatabase(previous, 'older backup');
      createMarkerDatabase(displaced, 'compacted replacement');

      const pending = request({
        phase,
        backupEnabled: true,
        beforeBytes: estimateDbFilesBytes(backupFinal),
        replacementDigest: sha256File(displaced),
      });
      writeDbSlimmingRequest(tmpDir, pending);

      const originalWriteFileSync = fs.writeFileSync.bind(fs);
      let injected = false;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (!injected && typeof file === 'number' && String(data).includes('"displacedRollbackVerified":true')) {
          injected = true;
          throw Object.assign(new Error('rollback checkpoint unavailable'), { code: 'EACCES' });
        }
        return originalWriteFileSync(file, data, options);
      });

      const first = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });
      writeSpy.mockRestore();

      expect(injected).toBe(true);
      expect(first.originalDatabaseReady).toBe(false);
      expect(fs.existsSync(dbFilePath)).toBe(false);
      expect(readMarker(backupFinal)).toBe('original live');
      expect(readMarker(previous)).toBe('older backup');
      expect(readMarker(displaced)).toBe('compacted replacement');
      expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);

      const retry = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        runMaintenance: runDbSlimmingMaintenance,
        now: () => 4_000,
        log,
      });

      expect(retry).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
      expect(readMarker(dbFilePath)).toBe('original live');
      expect(readMarker(backupFinal)).toBe('older backup');
      expect(fs.existsSync(previous)).toBe(false);
      expect(fs.existsSync(displaced)).toBe(false);
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    },
  );

  it.each([true, false] as const)(
    'resumes cleanly after crash immediately following previous-backup rename (liveExists=%s)',
    async (liveExists) => {
      const backupFinal = `${dbFilePath}.slimming-backup`;
      const previous = `${backupFinal}.${REQUEST_ID}.previous`;
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      if (liveExists) createMarkerDatabase(dbFilePath, 'original live');
      else createMarkerDatabase(backupFinal, 'original live');
      createMarkerDatabase(previous, 'older backup');
      createMarkerDatabase(displaced, 'compacted replacement');

      const pending = request({
        phase: 'replacement-installed',
        backupEnabled: true,
        beforeBytes: estimateDbFilesBytes(liveExists ? dbFilePath : backupFinal),
        replacementDigest: sha256File(displaced),
      });
      writeDbSlimmingRequest(tmpDir, pending);

      const originalRenameSync = fs.renameSync.bind(fs);
      let checkpointAtRename: DbSlimmingRequestRecord | null = null;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === previous && String(to) === backupFinal) {
          checkpointAtRename = readDbSlimmingRequest(tmpDir);
          originalRenameSync(from, to);
          throw Object.assign(new Error('crash right after previous backup restore'), { code: 'EIO' });
        }
        return originalRenameSync(from, to);
      });

      const crashed = await runDbSlimmingMaintenance({
        userDataDir: tmpDir,
        dbFilePath,
        request: pending,
        now: () => 3_000,
        log,
      });
      renameSpy.mockRestore();

      expect(crashed.originalDatabaseReady).toBe(false);
      expect(checkpointAtRename).toMatchObject({
        phase: 'rollback-completed',
        displacedRollbackVerified: true,
      });
      expect(readMarker(dbFilePath)).toBe('original live');
      expect(readMarker(backupFinal)).toBe('older backup');
      expect(fs.existsSync(previous)).toBe(false);
      expect(readMarker(displaced)).toBe('compacted replacement');

      const resumed = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        runMaintenance: runDbSlimmingMaintenance,
        now: () => 4_000,
        log,
      });

      expect(resumed).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
      expect(readMarker(dbFilePath)).toBe('original live');
      expect(readMarker(backupFinal)).toBe('older backup');
      expect(fs.existsSync(displaced)).toBe(false);
      expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    },
  );

  it('fails closed without persisting displacedRollbackVerified when previous backup is corrupt', async () => {
    createMarkerDatabase(dbFilePath, 'original live');
    const backupFinal = `${dbFilePath}.slimming-backup`;
    const previous = `${backupFinal}.${REQUEST_ID}.previous`;
    const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
    fs.writeFileSync(previous, 'not a sqlite database');
    createMarkerDatabase(displaced, 'compacted replacement');

    const pending = request({
      phase: 'replacement-installed',
      backupEnabled: true,
      beforeBytes: estimateDbFilesBytes(dbFilePath),
      replacementDigest: sha256File(displaced),
    });
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.existsSync(backupFinal)).toBe(false);
    expect(fs.existsSync(previous)).toBe(true);
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
  });

  it('recovers a replacement-installed request with distinct compacted work.displaced matching replacementDigest (case-insensitive)', async () => {
    createMarkerDatabase(dbFilePath, 'original live database');
    const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
    createMarkerDatabase(displaced, 'compacted replacement database');
    expect(sha256File(displaced)).not.toBe(sha256File(dbFilePath));

    const pending = request({
      phase: 'replacement-installed',
      beforeBytes: estimateDbFilesBytes(dbFilePath),
      replacementDigest: sha256File(displaced).toUpperCase(),
    });
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      runMaintenance: runDbSlimmingMaintenance,
      now: () => 4_000,
      log,
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
    });
    expect(readMarker(dbFilePath)).toBe('original live database');
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each(['missing-digest', 'mismatched-digest', 'scheduled-phase'] as const)(
    'fails closed for distinct work.displaced without valid post-swap replacementDigest match (%s)',
    async (scenario) => {
      createMarkerDatabase(dbFilePath, 'original live database');
      const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;
      createMarkerDatabase(displaced, 'unknown displaced database');
      const displacedDigest = sha256File(displaced);
      const otherDigest = createHash('sha256').update('some-other-replacement').digest('hex');

      const pending = request({
        phase: scenario === 'scheduled-phase' ? 'scheduled' : 'replacement-installed',
        beforeBytes: estimateDbFilesBytes(dbFilePath),
        ...(scenario === 'mismatched-digest' ? { replacementDigest: otherDigest } : {}),
        ...(scenario === 'scheduled-phase' ? { replacementDigest: displacedDigest } : {}),
      });
      writeDbSlimmingRequest(tmpDir, pending);

      const outcome = await runPendingDbSlimmingAtStartup({
        userDataDir: tmpDir,
        dbFilePath,
        ownerId: pending.ownerId,
        leaseKind: 'writer',
        loadVectorExtension: () => false,
        runMaintenance: runDbSlimmingMaintenance,
        now: () => 4_000,
        log,
      });

      expect(outcome).toMatchObject({
        handled: true,
        originalDatabaseReady: false,
        result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
      });
      expect(readMarker(dbFilePath)).toBe('original live database');
      expect(readMarker(displaced)).toBe('unknown displaced database');
      expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    },
  );

  it('fails closed when displaced matches replacementDigest but has uncheckpointed WAL or corrupt live DB or competing default backup', async () => {
    const displaced = `${dbFilePath}.slimming-${REQUEST_ID}.work.displaced`;

    createMarkerDatabase(dbFilePath, 'original live');
    createUncheckpointedWalMarkerDatabase(displaced, 'before', 'committed-in-wal');
    const walPending = request({
      phase: 'replacement-installed',
      replacementDigest: sha256File(displaced),
    });
    writeDbSlimmingRequest(tmpDir, walPending);
    const walOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: walPending,
      log,
    });
    expect(walOutcome.originalDatabaseReady).toBe(false);
    expect(fs.existsSync(`${displaced}-wal`)).toBe(true);
    expect(readMarker(displaced)).toBe('committed-in-wal');

    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${displaced}${suffix}`, { force: true });
    createMarkerDatabase(displaced, 'compacted replacement');
    fs.writeFileSync(dbFilePath, 'corrupt live database');
    const corruptPending = request({
      phase: 'replacement-installed',
      replacementDigest: sha256File(displaced),
    });
    writeDbSlimmingRequest(tmpDir, corruptPending);
    const corruptOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: corruptPending,
      log,
    });
    expect(corruptOutcome.originalDatabaseReady).toBe(false);
    expect(readMarker(displaced)).toBe('compacted replacement');

    fs.rmSync(dbFilePath, { force: true });
    createMarkerDatabase(dbFilePath, 'still replacement');
    const defaultBackup = `${dbFilePath}.slimming-backup`;
    createMarkerDatabase(defaultBackup, 'unrestored original');
    const competingPending = request({
      phase: 'replacement-installed',
      backupEnabled: true,
      replacementDigest: sha256File(displaced),
    });
    writeDbSlimmingRequest(tmpDir, competingPending);
    const competingOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: competingPending,
      log,
    });
    expect(competingOutcome.originalDatabaseReady).toBe(false);
    expect(readMarker(defaultBackup)).toBe('unrestored original');
    expect(readMarker(displaced)).toBe('compacted replacement');
  });

  it('rejects malformed replacementDigest values in request markers while accepting legacy requests without it', () => {
    const legacy = request({ phase: 'replacement-installed' });
    writeDbSlimmingRequest(tmpDir, legacy);
    expect(readDbSlimmingRequest(tmpDir)).toEqual(legacy);

    for (const badDigest of ['', 'abc', 'g'.repeat(64), 123, null]) {
      fs.writeFileSync(
        dbSlimmingRequestPath(tmpDir),
        JSON.stringify({ ...legacy, replacementDigest: badDigest }),
        'utf8',
      );
      expect(() => readDbSlimmingRequest(tmpDir)).toThrow(InvalidDbSlimmingRequestMarkerError);
      expect(() =>
        writeDbSlimmingRequest(tmpDir, {
          ...legacy,
          replacementDigest: badDigest as unknown as string,
        }),
      ).toThrow(InvalidDbSlimmingRequestMarkerError);
    }
  });

  it('clears stale replacementDigest when swap-prepared recovers back to scheduled', async () => {
    const rollback = `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    const work = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    createMarkerDatabase(rollback, 'original');
    createMarkerDatabase(work, 'compacted');
    const pending = request({
      phase: 'swap-prepared',
      backupEnabled: true,
      backupDirectory: path.join(tmpDir, 'offline-backup-dir'),
      replacementDigest: sha256File(work),
    });
    fs.mkdirSync(`${work}.vacuum`);
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'backup-failed', originalDatabaseRestored: true },
    });
    const durable = readDbSlimmingRequest(tmpDir)!;
    expect(durable.phase).toBe('scheduled');
    expect(durable.replacementDigest).toBeUndefined();
    expect(readMarker(dbFilePath)).toBe('original');
  });

  it('keeps the verified rollback marker until displaced cleanup can finish', async () => {
    createMarkerDatabase(dbFilePath, 'replacement');
    const pending = request();
    const work = `${dbFilePath}.slimming-${pending.id}.work`;
    const displaced = `${work}.displaced`;
    createMarkerDatabase(`${dbFilePath}.slimming-${pending.id}.rollback`, 'original');
    createMarkerDatabase(work, 'work');
    writeDbSlimmingRequest(tmpDir, pending);
    const remove = fs.rmSync.bind(fs);
    const removeSpy = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === displaced) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return remove(file, options);
    });

    const first = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
    removeSpy.mockRestore();

    expect(first.originalDatabaseReady).toBe(false);
    expect(readMarker(dbFilePath)).toBe('original');
    expect(readMarker(displaced)).toBe('replacement');
    const durable = readDbSlimmingRequest(tmpDir)!;
    expect(durable.displacedRollbackVerified).toBe(true);
    const second = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: durable, log });
    expect(second.originalDatabaseReady).toBe(true);
    expect(readMarker(dbFilePath)).toBe('original');
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each([false, true])('resumes a verified rollback when the displaced corrupt replacement is empty (default backup=%s)', async (backupEnabled) => {
    const source = backupEnabled ? `${dbFilePath}.slimming-backup` : `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    const previous = `${source}.${REQUEST_ID}.previous`;
    const work = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    const displaced = `${work}.displaced`;
    createMarkerDatabase(source, 'original');
    if (backupEnabled) createMarkerDatabase(previous, 'older backup');
    fs.writeFileSync(dbFilePath, '');
    const pending = request({ phase: 'replacement-installed', backupEnabled });
    writeDbSlimmingRequest(tmpDir, pending);

    const rename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === displaced && String(to) === work) {
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      return rename(from, to);
    });

    const first = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      runMaintenance: runDbSlimmingMaintenance,
      log,
    });
    renameSpy.mockRestore();

    expect(first.originalDatabaseReady).toBe(false);
    expect(readMarker(dbFilePath)).toBe('original');
    expect(fs.lstatSync(displaced, { bigint: true }).size).toBe(0n);
    const durable = readDbSlimmingRequest(tmpDir)!;
    expect(durable.displacedRollbackVerified).toBe(true);

    const second = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      loadVectorExtension: () => false,
      runMaintenance: runDbSlimmingMaintenance,
      log,
    });

    expect(second).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
    });
    expect(readMarker(dbFilePath)).toBe('original');
    if (backupEnabled) expect(readMarker(source)).toBe('older backup');
    else expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(previous)).toBe(false);
    expect(fs.existsSync(displaced)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });

  it.each([true, false])('retains a different checkpointed database after rollback rename fails (source installed=%s)', async (sourceInstalled) => {
    createMarkerDatabase(dbFilePath, 'unique checkpointed data');
    const pending = request();
    const rollback = `${dbFilePath}.slimming-${pending.id}.rollback`;
    const displaced = `${dbFilePath}.slimming-${pending.id}.work.displaced`;
    createMarkerDatabase(rollback, 'different original snapshot');
    writeDbSlimmingRequest(tmpDir, pending);
    const rename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if ((sourceInstalled && from === dbFilePath && to === rollback) ||
          (!sourceInstalled && to === dbFilePath && (from === rollback || from === displaced))) {
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    const prepare = Database.prototype.prepare;
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sourceInstalled && this.name === dbFilePath && sql === 'PRAGMA foreign_key_check') {
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      }
      return prepare.call(this, sql);
    });

    const first = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });
    renameSpy.mockRestore();
    prepareSpy.mockRestore();
    expect(first.originalDatabaseReady).toBe(false);

    const retry = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: readDbSlimmingRequest(tmpDir)!, log });
    expect(retry.originalDatabaseReady).toBe(false);
    expect(readMarker(displaced)).toBe('unique checkpointed data');
    expect(readMarker(sourceInstalled ? dbFilePath : rollback)).toBe('different original snapshot');
    expect(fs.existsSync(dbFilePath)).toBe(sourceInstalled);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('preserves a committed WAL split between the work and displaced names', async () => {
    createMarkerDatabase(dbFilePath, 'live');
    const pending = request();
    const work = `${dbFilePath}.slimming-${pending.id}.work`;
    const displaced = `${work}.displaced`;
    createUncheckpointedWalMarkerDatabase(displaced, 'before commit', 'committed');
    fs.renameSync(displaced, work);
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runDbSlimmingMaintenance({ userDataDir: tmpDir, dbFilePath, request: pending, log });

    expect(outcome.originalDatabaseReady).toBe(false);
    expect(readMarker(dbFilePath)).toBe('live');
    expect(fs.existsSync(`${displaced}-wal`)).toBe(true);
    expect(fs.existsSync(`${work}-wal`)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toEqual(pending);
    fs.renameSync(work, displaced);
    expect(readMarker(displaced)).toBe('committed');
  });

  it('preserves live and its committed WAL when rollback rename fails with EPERM', async () => {
    createUncheckpointedWalMarkerDatabase(dbFilePath, 'pre-commit', 'committed');
    expect(fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size).toBeGreaterThanOrEqual(4096n);
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    createMarkerDatabase(rollback, 'only original');
    createMarkerDatabase(work, 'replacement');
    writeDbSlimmingRequest(tmpDir, pending);

    const originalRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === rollback) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalRenameSync(from, to);
    });

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });
    renameSpy.mockRestore();

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size).toBeGreaterThanOrEqual(4096n);
    expect(readMarker(dbFilePath)).toBe('committed');
    expect(readMarker(rollback)).toBe('only original');
    expect(readMarker(work)).toBe('replacement');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it.each([true, false] as const)('restores live WAL cleanly after post-swap WAL-mode foreign_key_check SQLITE_IOERR (hasWork=%s)', async (hasWork) => {
    createUncheckpointedWalMarkerDatabase(dbFilePath, 'pre-commit', 'committed');
    const originalWalSize = fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size;
    expect(originalWalSize).toBeGreaterThanOrEqual(4096n);
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    if (hasWork) createMarkerDatabase(work, 'replacement');
    const walRollback = createBetterSqliteDatabase(rollback);
    try {
      walRollback.pragma('journal_mode = WAL');
      walRollback.exec('CREATE TABLE marker (value TEXT NOT NULL)');
      walRollback.prepare('INSERT INTO marker (value) VALUES (?)').run('wal-original');
      walRollback.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      walRollback.close();
    }
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${rollback}${suffix}`, { force: true });
    writeDbSlimmingRequest(tmpDir, pending);

    const originalPrepare = Database.prototype.prepare;
    let injectedIoErr = false;
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (!injectedIoErr && this.name === dbFilePath && sql === 'PRAGMA foreign_key_check') {
        injectedIoErr = true;
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      }
      return originalPrepare.call(this, sql);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });
    prepareSpy.mockRestore();

    expect(injectedIoErr).toBe(true);
    expect(firstOutcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size).toBe(originalWalSize);
    expect(fs.existsSync(`${work}.displaced`)).toBe(false);
    expect(fs.existsSync(`${work}.displaced-wal`)).toBe(false);
    if (!hasWork) {
      expect(fs.existsSync(work)).toBe(false);
      expect(fs.existsSync(`${work}-wal`)).toBe(false);
    } else {
      expect(readMarker(work)).toBe('replacement');
    }
    expect(readMarker(dbFilePath)).toBe('committed');
    expect(readMarker(rollback)).toBe('wal-original');

    const originalRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === rollback) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalRenameSync(from, to);
    });

    const retryOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: readDbSlimmingRequest(tmpDir)!,
      now: () => 4_000,
      log,
    });
    renameSpy.mockRestore();

    expect(retryOutcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size).toBe(originalWalSize);
    expect(readMarker(dbFilePath)).toBe('committed');
    expect(readMarker(rollback)).toBe('wal-original');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it.each([true, false] as const)('keeps displaced WAL unmixed and fails closed on retry when rollback move-back throws EPERM (hasWork=%s)', async (hasWork) => {
    createUncheckpointedWalMarkerDatabase(dbFilePath, 'pre-commit', 'committed');
    const originalWalSize = fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size;
    expect(originalWalSize).toBeGreaterThanOrEqual(4096n);
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    const displaced = `${work}.displaced`;
    if (hasWork) createMarkerDatabase(work, 'replacement');
    const walRollback = createBetterSqliteDatabase(rollback);
    try {
      walRollback.pragma('journal_mode = WAL');
      walRollback.exec('CREATE TABLE marker (value TEXT NOT NULL)');
      walRollback.prepare('INSERT INTO marker (value) VALUES (?)').run('only-original');
      walRollback.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      walRollback.close();
    }
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${rollback}${suffix}`, { force: true });
    writeDbSlimmingRequest(tmpDir, pending);

    const originalPrepare = Database.prototype.prepare;
    let injectedIoErr = false;
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (!injectedIoErr && this.name === dbFilePath && sql === 'PRAGMA foreign_key_check') {
        injectedIoErr = true;
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      }
      return originalPrepare.call(this, sql);
    });
    const originalRenameSync = fs.renameSync.bind(fs);
    let injectedMoveBackEperm = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === dbFilePath && String(to) === rollback) {
        injectedMoveBackEperm = true;
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalRenameSync(from, to);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });
    prepareSpy.mockRestore();
    renameSpy.mockRestore();

    expect(injectedIoErr).toBe(true);
    expect(injectedMoveBackEperm).toBe(true);
    expect(firstOutcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${displaced}-wal`, { bigint: true }).size).toBe(originalWalSize);
    expect(readMarker(displaced)).toBe('committed');
    expect(readMarker(dbFilePath)).toBe('only-original');
    expect(fs.existsSync(rollback)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });

    const cleanRetryOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: readDbSlimmingRequest(tmpDir)!,
      now: () => 4_000,
      log,
    });

    expect(cleanRetryOutcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${displaced}-wal`, { bigint: true }).size).toBe(originalWalSize);
    expect(readMarker(displaced)).toBe('committed');
    expect(readMarker(dbFilePath)).toBe('only-original');
    if (hasWork) expect(readMarker(work)).toBe('replacement');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('preserves displaced database and its WAL when parking displaced onto work fails with EPERM', async () => {
    createUncheckpointedWalMarkerDatabase(dbFilePath, 'pre-commit', 'committed');
    const originalWalSize = fs.lstatSync(`${dbFilePath}-wal`, { bigint: true }).size;
    expect(originalWalSize).toBeGreaterThanOrEqual(4096n);
    const pending = request({ phase: 'scheduled', beforeBytes: fs.statSync(dbFilePath).size });
    const rollback = dbFilePath + '.slimming-' + pending.id + '.rollback';
    const work = dbFilePath + '.slimming-' + pending.id + '.work';
    const displaced = `${work}.displaced`;
    createMarkerDatabase(rollback, 'only-original');
    writeDbSlimmingRequest(tmpDir, pending);

    const originalRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === displaced && String(to) === work) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalRenameSync(from, to);
    });

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });
    renameSpy.mockRestore();

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(fs.lstatSync(`${displaced}-wal`, { bigint: true }).size).toBe(originalWalSize);
    expect(readMarker(displaced)).toBe('committed');
    expect(fs.existsSync(work)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it.each([
    ['pre-replacement', () => new DbSlimmingWorkerPreReplacementError('worker exited')],
    ['startup', () => new DbSlimmingWorkerStartupError('worker unavailable')],
  ] as const)('completes a valid committed database when the worker fails (%s)', async (_kind, createError) => {
    createMarkerDatabase(dbFilePath, 'committed-replacement');
    const rollback = dbFilePath + '.slimming-' + REQUEST_ID + '.rollback';
    const work = dbFilePath + '.slimming-' + REQUEST_ID + '.work';
    createMarkerDatabase(rollback, 'original');
    createMarkerDatabase(work, 'work');
    const pending = request({ phase: 'committed', beforeBytes: fs.statSync(dbFilePath).size });
    writeDbSlimmingRequest(tmpDir, pending);
    const existingResult = {
      id: pending.id,
      ownerId: pending.ownerId,
      status: 'completed' as const,
      finishedAt: 2_500,
      archiveAgeMonths: pending.archiveAgeMonths,
      deletedTaskCount: 1,
      archivedTaskCount: 1,
      messageCount: 1,
      beforeBytes: pending.beforeBytes,
      afterBytes: pending.beforeBytes,
      reclaimedBytes: 0,
      backupCreated: false,
    };
    writeDbSlimmingResult(tmpDir, existingResult);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      now: () => 3_000,
      log,
      loadVectorExtension: () => false,
      runMaintenance: async () => {
        throw createError();
      },
    });

    expect(outcome).toEqual({
      handled: true,
      originalDatabaseReady: true,
      result: existingResult,
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readDbSlimmingResult(tmpDir)).toEqual(existingResult);
    expect([rollback, work].map((file) => fs.existsSync(file))).toEqual([false, false]);
    expect(readMarker(dbFilePath)).toBe('committed-replacement');
  });

  it('fails closed when a committed database is invalid and the worker exits', async () => {
    const rollback = dbFilePath + '.slimming-' + REQUEST_ID + '.rollback';
    createMarkerDatabase(rollback, 'original');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');
    const pending = request({ phase: 'committed', beforeBytes: fs.statSync(dbFilePath).size });
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      now: () => 3_000,
      log,
      loadVectorExtension: () => false,
      runMaintenance: async () => {
        throw new DbSlimmingWorkerPreReplacementError('worker exited');
      },
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: false,
      result: { status: 'failed', reason: 'recovery-failed', originalDatabaseRestored: false },
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ phase: 'committed' });
    expect(readMarker(rollback)).toBe('original');
  });

  it('completes a committed database when the worker exits after advancing from replacement-installed', async () => {
    createMarkerDatabase(dbFilePath, 'committed-replacement');
    const rollback = dbFilePath + '.slimming-' + REQUEST_ID + '.rollback';
    createMarkerDatabase(rollback, 'original');
    const pending = request({ phase: 'replacement-installed', beforeBytes: fs.statSync(dbFilePath).size });
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      now: () => 3_000,
      log,
      loadVectorExtension: () => false,
      runMaintenance: async () => {
        writeDbSlimmingRequest(tmpDir, { ...pending, phase: 'committed' });
        throw new DbSlimmingWorkerPreReplacementError('worker exited after commit');
      },
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'completed', backupCreated: false },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.existsSync(rollback)).toBe(false);
    expect(readMarker(dbFilePath)).toBe('committed-replacement');
  });

  it('finishes rollback-completed when the worker exits with a verified original database', async () => {
    createMarkerDatabase(dbFilePath, 'original');
    const work = dbFilePath + '.slimming-' + REQUEST_ID + '.work';
    createMarkerDatabase(work, 'replacement');
    const pending = {
      ...request({ phase: 'rollback-completed', rollbackFailureReason: 'integrity-check-failed' }),
      originalDatabaseRestored: true,
    };
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      now: () => 3_000,
      log,
      loadVectorExtension: () => false,
      runMaintenance: async () => {
        throw new DbSlimmingWorkerPreReplacementError('worker exited');
      },
    });

    expect(outcome).toMatchObject({
      handled: true,
      originalDatabaseReady: true,
      result: { status: 'failed', reason: 'integrity-check-failed', originalDatabaseRestored: true },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.existsSync(work)).toBe(false);
    expect(readMarker(dbFilePath)).toBe('original');
  });

  it.each(['exit', 'cancel'] as const)('follows durable phase after worker advances past swap-prepared (%s)', async (mode) => {
    const rollback = dbFilePath + '.slimming-' + REQUEST_ID + '.rollback';
    const work = dbFilePath + '.slimming-' + REQUEST_ID + '.work';
    createMarkerDatabase(rollback, 'original');
    createMarkerDatabase(work, 'replacement');
    const pending = request({ phase: 'swap-prepared' });
    writeDbSlimmingRequest(tmpDir, pending);

    const outcome = await runPendingDbSlimmingAtStartup({
      userDataDir: tmpDir,
      dbFilePath,
      ownerId: pending.ownerId,
      leaseKind: 'writer',
      now: () => 3_000,
      log,
      loadVectorExtension: () => false,
      runMaintenance: async () => {
        fs.renameSync(rollback, dbFilePath);
        writeDbSlimmingRequest(tmpDir, {
          ...pending,
          phase: 'scheduled',
          originalDatabaseRestored: true,
        } as DbSlimmingRequestRecord);
        throw mode === 'cancel'
          ? new DbSlimmingCancelledError()
          : new DbSlimmingWorkerPreReplacementError('worker exited');
      },
    });

    if (mode === 'cancel') {
      expect(outcome).toEqual({ handled: false, originalDatabaseReady: true });
    } else {
      expect(outcome).toMatchObject({
        handled: true,
        originalDatabaseReady: true,
        result: { status: 'failed', reason: 'cleanup-failed', originalDatabaseRestored: true },
      });
    }
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(fs.existsSync(work)).toBe(false);
    expect(readMarker(dbFilePath)).toBe('original');
  });

  it('retains verified restoration across a rescheduled recovery', async () => {
    const pending = request({ phase: 'swap-prepared', backupEnabled: true, backupDirectory: path.join(tmpDir, 'offline') });
    const prefix = dbFilePath + '.slimming-' + pending.id;
    createMarkerDatabase(prefix + '.rollback', 'original');
    createMarkerDatabase(prefix + '.work', 'replacement');
    fs.mkdirSync(prefix + '.work.vacuum');
    writeDbSlimmingRequest(tmpDir, pending);
    for (const phase of ['swap-prepared', 'scheduled']) {
      const recovered = readDbSlimmingRequest(tmpDir)!;
      expect(recovered.phase).toBe(phase);
      await expectDiskFailure(recovered, 'backup-failed', true);
      expect(readMarker(dbFilePath)).toBe('original');
    }
  });

  it('rebuilds a missing result after the commit marker is durable', async () => {
    createMarkerDatabase(dbFilePath, 'committed-replacement');

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: request({
        phase: 'committed',
        beforeBytes: fs.statSync(dbFilePath).size,
      }),
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: true,
      result: {
        status: 'completed',
        finishedAt: 3_000,
        backupCreated: false,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
    expect(readMarker(dbFilePath)).toBe('committed-replacement');
  });

  it('keeps the rollback when a committed database is invalid despite a completed result', async () => {
    const rollbackPath = `${dbFilePath}.slimming-${REQUEST_ID}.rollback`;
    createMarkerDatabase(rollbackPath, 'original');
    fs.writeFileSync(dbFilePath, 'not a sqlite database');
    const pending = request({
      phase: 'committed',
      beforeBytes: fs.statSync(dbFilePath).size,
    });
    writeDbSlimmingRequest(tmpDir, pending);
    writeDbSlimmingResult(tmpDir, {
      id: pending.id,
      ownerId: pending.ownerId,
      status: 'completed',
      finishedAt: 2_500,
      archiveAgeMonths: pending.archiveAgeMonths,
      deletedTaskCount: 1,
      archivedTaskCount: 1,
      messageCount: 1,
      beforeBytes: pending.beforeBytes,
      afterBytes: pending.beforeBytes,
      reclaimedBytes: 0,
      backupCreated: false,
    });

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(outcome).toMatchObject({
      originalDatabaseReady: false,
      result: {
        status: 'failed',
        reason: 'recovery-failed',
        originalDatabaseRestored: false,
      },
    });
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ phase: 'committed' });
    expect(readMarker(rollbackPath)).toBe('original');
  });

  it('keeps the committed marker until occupied maintenance artifacts are removed', async () => {
    createMarkerDatabase(dbFilePath, 'committed-replacement');
    const pending = request({
      phase: 'committed',
      beforeBytes: fs.statSync(dbFilePath).size,
    });
    writeDbSlimmingRequest(tmpDir, pending);
    const workPath = `${dbFilePath}.slimming-${REQUEST_ID}.work`;
    fs.writeFileSync(workPath, 'occupied maintenance artifact');

    const originalRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === workPath) {
        throw Object.assign(new Error('maintenance artifact is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    const firstOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: pending,
      now: () => 3_000,
      log,
    });

    expect(firstOutcome.result.status).toBe('completed');
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ phase: 'committed' });
    expect(fs.existsSync(workPath)).toBe(true);

    rmSpy.mockRestore();
    const persisted = readDbSlimmingRequest(tmpDir)!;
    const secondOutcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: persisted,
      now: () => 4_000,
      log,
    });

    expect(secondOutcome.result.status).toBe('completed');
    expect(fs.existsSync(workPath)).toBe(false);
    expect(readDbSlimmingRequest(tmpDir)).toBeNull();
  });
});

describe('discardCancelledDbSlimmingMaintenance', () => {
  it('does not complete cancellation while the request marker is occupied', () => {
    const pending = request();
    writeDbSlimmingRequest(tmpDir, pending);
    const requestPath = dbSlimmingRequestPath(tmpDir);
    const originalRmSync = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((candidate, options) => {
      if (String(candidate) === requestPath) {
        throw Object.assign(new Error('request marker is busy'), { code: 'EBUSY' });
      }
      return originalRmSync(candidate, options);
    });

    expect(() => discardCancelledDbSlimmingMaintenance(tmpDir, dbFilePath, pending)).toThrow(
      'database slimming request marker could not be cleared',
    );
    expect(readDbSlimmingRequest(tmpDir)).toMatchObject({ id: pending.id, phase: 'scheduled' });
  });

  it('preserves IM channel classification for official Slack and IM plugin tasks after DB slimming purges messages', async () => {
    const db = createBetterSqliteDatabase(dbFilePath);
    try {
      db.pragma('foreign_keys = ON');
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'desktop',
          im_channel TEXT,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          total_token_usage INTEGER NOT NULL DEFAULT 0,
          total_cost_usd REAL NOT NULL DEFAULT 0,
          sdk_session_id TEXT,
          list_preview TEXT,
          list_preview_role TEXT,
          list_message_count INTEGER,
          context_tokens INTEGER NOT NULL DEFAULT 0,
          context_window INTEGER NOT NULL DEFAULT 0,
          cleared_at INTEGER,
          summary TEXT,
          codex_plan_json TEXT,
          codex_history_has_product_prompt INTEGER,
          active_turn_started_at INTEGER,
          last_turn_ended_at INTEGER
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          agent_meta TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE plugin_task_requests (
          id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);

      const insertSession = db.prepare(
        'INSERT INTO sessions (id, title, source, im_channel, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertMessage = db.prepare(
        'INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertReceipt = db.prepare(
        'INSERT INTO plugin_task_requests (id, operation, payload) VALUES (?, ?, ?)',
      );

      insertSession.run('slack-persisted', 'Slack Persisted', 'desktop', 'slack', 'archived', 100);
      insertMessage.run('m-slack-1', 'slack-persisted', 'user', '"check ci"', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      insertSession.run('slack-unfilled', 'Slack Legacy', 'desktop', null, 'archived', 100);
      insertMessage.run('m-slack-2', 'slack-unfilled', 'user', '"deploy"', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      insertSession.run('plugin-wechat', 'WeChat Group', 'plugin', null, 'archived', 100);
      insertMessage.run(
        'm-wechat-1',
        'plugin-wechat',
        'user',
        '"hello"',
        JSON.stringify({ sourcePlugin: { pluginId: 'cindy-wechat-groups', relay: { platform: 'wechat' } } }),
        10,
      );

      insertSession.run('plugin-improject', 'IM Project Only', 'plugin', null, 'archived', 100);
      insertReceipt.run('plugin-improject', 'create', JSON.stringify({ imProject: 'chat' }));
      insertMessage.run('m-improject-1', 'plugin-improject', 'user', '"ping"', null, 10);

      insertSession.run('desktop-takeover', 'Desktop Takeover', 'desktop', null, 'archived', 100);
      insertMessage.run('m-takeover-1', 'desktop-takeover', 'user', '"start on desktop"', null, 10);
      insertMessage.run('m-takeover-2', 'desktop-takeover', 'user', '"reply from slack"', JSON.stringify({ hookSource: { im: 'slack' } }), 20);

      insertSession.run('desktop-verified', 'Verified Desktop', 'desktop', '', 'archived', 100);
      insertMessage.run('m-verified-1', 'desktop-verified', 'user', '"plain desktop task"', null, 10);

      const queryChannels = (conn: ReturnType<typeof createBetterSqliteDatabase>) => {
        const rows = drizzle(conn)
          .select({ id: sessions.id, imChannel: IM_SESSION_CHANNEL_SQL })
          .from(sessions)
          .all();
        return Object.fromEntries(rows.map((r) => [r.id, r.imChannel]));
      };

      expect(queryChannels(db)).toEqual({
        'slack-persisted': 'slack',
        'slack-unfilled': 'slack',
        'plugin-wechat': 'wechat',
        'plugin-improject': 'im',
        'desktop-takeover': null,
        'desktop-verified': null,
      });
    } finally {
      db.close();
    }

    const req = request({
      archivedTaskCount: 6,
      messageCount: 7,
      archivedBeforeMs: 1_000,
      beforeBytes: estimateDbFilesBytes(dbFilePath),
    });
    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: req,
      now: () => 3_000,
      log,
    });
    expect(outcome.result.status).toBe('completed');

    const afterDb = createBetterSqliteDatabase(dbFilePath);
    try {
      expect(afterDb.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(0);
      const storedRows = afterDb
        .prepare('SELECT id, im_channel FROM sessions ORDER BY id')
        .all() as Array<{ id: string; im_channel: string | null }>;
      expect(Object.fromEntries(storedRows.map((r) => [r.id, r.im_channel]))).toEqual({
        'desktop-takeover': null,
        'desktop-verified': '',
        'plugin-improject': 'im',
        'plugin-wechat': 'wechat',
        'slack-persisted': 'slack',
        'slack-unfilled': 'slack',
      });
      const projectedRows = drizzle(afterDb)
        .select({ id: sessions.id, imChannel: IM_SESSION_CHANNEL_SQL })
        .from(sessions)
        .all();
      expect(Object.fromEntries(projectedRows.map((r) => [r.id, r.imChannel]))).toEqual({
        'desktop-takeover': null,
        'desktop-verified': null,
        'plugin-improject': 'im',
        'plugin-wechat': 'wechat',
        'slack-persisted': 'slack',
        'slack-unfilled': 'slack',
      });
    } finally {
      afterDb.close();
    }
  });
});

describe('adoptDbSlimmingBackup', () => {
  it('keeps only the latest slimming backup even when the user changes folders', () => {
    const firstDir = path.join(tmpDir, 'first');
    const secondDir = path.join(tmpDir, 'second');
    fs.mkdirSync(firstDir);
    fs.mkdirSync(secondDir);
    const first = path.join(firstDir, 'cindy-owner.db.slimming-backup');
    const second = path.join(secondDir, 'cindy-owner.db.slimming-backup');
    const migrationBackup = path.join(firstDir, 'cindy-owner.db.bak.2026-08-26T00-00-00-000Z');
    fs.writeFileSync(first, 'first');
    fs.writeFileSync(second, 'second');
    fs.writeFileSync(migrationBackup, 'migration');

    adoptDbSlimmingBackup(tmpDir, 'owner-1', first);
    adoptDbSlimmingBackup(tmpDir, 'owner-1', second);

    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(second, 'utf8')).toBe('second');
    expect(fs.readFileSync(migrationBackup, 'utf8')).toBe('migration');
  });

  it('logs failure to persist backup cleanup and keeps the adopted backup', () => {
    backupIndexWarn.mockClear();
    const first = path.join(tmpDir, 'first.db.slimming-backup');
    const second = path.join(tmpDir, 'second.db.slimming-backup');
    fs.writeFileSync(first, 'first');
    fs.writeFileSync(second, 'second');
    adoptDbSlimmingBackup(tmpDir, 'owner-1', first);

    const indexFile = path.join(tmpDir, 'db-slimming-backups.json');
    const rename = fs.renameSync;
    const errno = [...getSystemErrorMap()].find(([, [code]]) => code === 'EIO')?.[0];
    let indexWrites = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (destination === indexFile && ++indexWrites === 2) {
        throw Object.assign(new Error(`private write details for ${indexFile}`), { errno });
      }
      rename(source, destination);
    });

    adoptDbSlimmingBackup(tmpDir, 'owner-1', second);

    expect(backupIndexWarn).toHaveBeenCalledExactlyOnceWith('database slimming backup index cleanup write failed: EIO');
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(second, 'utf8')).toBe('second');
    expect(JSON.parse(fs.readFileSync(indexFile, 'utf8')).owners['owner-1'].currentPath).toBe(second);
  });

  it('clears chat cache, compacts pre-boundary bot tool_results, prunes old finished subagent transcripts, and logs zero-PII dbstat diagnostics', async () => {
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'desktop', updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE chat_cache_rooms (namespace TEXT NOT NULL, room_id TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE chat_cache_messages (namespace TEXT NOT NULL, room_id TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE subagent_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, ended_at INTEGER, updated_at INTEGER NOT NULL);
        CREATE TABLE subagent_transcript_entries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, entry TEXT NOT NULL);
      `);
      const bigOutput = JSON.stringify({ exitCode: 0, stdout: 'L'.repeat(12 * 1024) });
      db.exec(`
        INSERT INTO sessions VALUES ('old-del', 'deleted', 'desktop', 500), ('bot-active', 'active', 'bot', 9000);
        INSERT INTO messages VALUES ('m-del', 'c-del', 'old-del', 'user', 'delete me', 400);
        INSERT INTO chat_cache_rooms VALUES ('ns-1', 'room-1', '{"_cachedAt":1}', 1);
        INSERT INTO chat_cache_messages VALUES ('ns-1', 'room-1', 'cm-1', '${'C'.repeat(4096)}');
      `);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('m-bot-user', 'c-u', 'bot-active', 'user', 'keep visible history', 100);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('m-bot-tool-old', 'c-to', 'bot-active', 'tool_result', bigOutput, 200);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('m-bot-ctx', 'c-ctx', 'bot-active', 'context_rebuild', 'rebuild', 500);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run('m-bot-tool-new', 'c-tn', 'bot-active', 'tool_result', bigOutput, 700);
      db.exec(`
        INSERT INTO subagent_runs VALUES ('run-old', 'bot-active', 'completed', 300, 300), ('run-new', 'bot-active', 'completed', 800, 800);
        INSERT INTO subagent_transcript_entries (run_id, entry) VALUES ('run-old', 'old-transcript'), ('run-new', 'new-transcript');
      `);
    } finally {
      db.close();
    }

    const diagLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const req = request({ archivedBeforeMs: 1_000, scannedAt: 10_000 });
    writeDbSlimmingRequest(tmpDir, req);

    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: req,
      log: diagLog,
    });
    expect(outcome.result.status).toBe('completed');

    const verify = new Database(dbFilePath, { readonly: true });
    try {
      expect(verify.prepare('SELECT count(*) FROM chat_cache_messages').pluck().get()).toBe(0);
      expect(verify.prepare('SELECT count(*) FROM chat_cache_rooms').pluck().get()).toBe(0);
      const oldTool = verify.prepare("SELECT content FROM messages WHERE id = 'm-bot-tool-old'").pluck().get() as string;
      expect(JSON.parse(oldTool)).toMatchObject({ type: 'tool_result_compacted', version: 1, compactedAt: 10_000 });
      const newTool = verify.prepare("SELECT content FROM messages WHERE id = 'm-bot-tool-new'").pluck().get() as string;
      expect(newTool.length).toBeGreaterThan(12 * 1024);
      expect(verify.prepare("SELECT content FROM messages WHERE id = 'm-bot-user'").pluck().get()).toBe('keep visible history');
      expect(verify.prepare('SELECT run_id FROM subagent_transcript_entries').all()).toEqual([{ run_id: 'run-new' }]);
    } finally {
      verify.close();
    }

    const diagCall = diagLog.info.mock.calls.find(([message]) => message === 'database slimming storage diagnostics');
    expect(diagCall).toBeDefined();
    const meta = diagCall?.[1] as Record<string, unknown>;
    expect(meta).toMatchObject({
      requestId: req.id,
      clearedChatCacheRows: 1,
      compactedToolResultRows: 1,
      prunedSubagentTranscriptRows: 1,
    });
    expect(JSON.stringify(meta)).not.toContain(tmpDir);
    expect(JSON.stringify(meta)).not.toContain('keep visible history');
  });

  it('preserves rich media/card tool_result rows and stream-compacts large pre-boundary batches during offline slimming', async () => {
    const db = new Database(dbFilePath);
    const richCard = JSON.stringify({
      ok: true,
      xdt_image_url: 'cindy-media://blobs/offline-img',
      xdt_card_id: 'offline-card-1',
      verbosePayload: 'V'.repeat(14 * 1024),
    });
    const richRaw = `xdt_video_url: cindy-media://blobs/vid ${'W'.repeat(12 * 1024)}`;
    const images = Array.from({ length: 65 }, (_, index) => `cindy-media://blobs/image-${index}`);
    const rich64 = JSON.stringify({ xdt_image_urls: images.slice(0, 63), xdt_audio_urls: ['cindy-media://blobs/audio'],
      verbosePayload: 'V'.repeat(9 * 1024) });
    const rich65 = JSON.stringify({ xdt_image_urls: images, verbosePayload: 'V'.repeat(9 * 1024) });
    const overBudget = JSON.stringify({ xdt_image_urls: Array.from({ length: 10 }, (_, index) =>
      `https://example.com/${'a'.repeat(1000)}/${index}.png`) });
    const oversizeField = JSON.stringify({ xdt_image_url: `https://example.com/${'a'.repeat(9 * 1024)}.png` });
    const plainBig = JSON.stringify({ stdout: 'P'.repeat(12 * 1024) });
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'desktop', updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
        INSERT INTO sessions VALUES ('bot-rich', 'active', 'bot', 9000);
      `);
      const insertMsg = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)');
      for (let i = 0; i < 65; i += 1) {
        insertMsg.run(`plain-${i}`, `c-plain-${i}`, 'bot-rich', 'tool_result', plainBig, 100 + i);
      }
      insertMsg.run('rich-card', 'c-rich-card', 'bot-rich', 'tool_result', richCard, 300);
      insertMsg.run('rich-raw', 'c-rich-raw', 'bot-rich', 'tool_result', richRaw, 301);
      insertMsg.run('rich-64', 'c-rich-64', 'bot-rich', 'tool_result', rich64, 302);
      insertMsg.run('rich-65', 'c-rich-65', 'bot-rich', 'tool_result', rich65, 303);
      insertMsg.run('rich-budget', 'c-rich-budget', 'bot-rich', 'tool_result', overBudget, 304);
      insertMsg.run('long-field', 'c-long-field', 'bot-rich', 'tool_result', oversizeField, 305);
      insertMsg.run('ctx-1', 'c-ctx-1', 'bot-rich', 'context_rebuild', '{}', 500);
    } finally {
      db.close();
    }

    const preview = readDbSlimmingAuxSummary(dbFilePath);
    expect(preview.compactableToolResultCount).toBe(67);

    const req = request({ archivedBeforeMs: 1_000, scannedAt: Date.now(), messageCount: 0, deletedTaskCount: 0, archivedTaskCount: 0 });
    writeDbSlimmingRequest(tmpDir, req);
    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: req,
      log,
    });
    expect(outcome.result.status).toBe('completed');

    const verify = new Database(dbFilePath, { readonly: true });
    try {
      for (let i = 0; i < 65; i += 1) {
        const content = verify.prepare('SELECT content FROM messages WHERE id = ?').pluck().get(`plain-${i}`) as string;
        expect(JSON.parse(content)).toMatchObject({ type: 'tool_result_compacted', version: 1 });
      }
      const projectedCardRaw = verify.prepare("SELECT content FROM messages WHERE id = 'rich-card'").pluck().get() as string;
      const projectedCard = JSON.parse(projectedCardRaw) as Record<string, unknown>;
      expect(projectedCard.xdt_image_url).toBe('cindy-media://blobs/offline-img');
      expect(projectedCard.xdt_card_id).toBe('offline-card-1');
      expect(Buffer.byteLength(projectedCardRaw, 'utf8')).toBeLessThan(Buffer.byteLength(richCard, 'utf8'));
      const savedContent = verify.prepare('SELECT content FROM messages WHERE id = ?').pluck();
      expect(JSON.parse(savedContent.get('rich-64') as string)).toMatchObject({
        xdt_image_urls: images.slice(0, 63), xdt_audio_urls: ['cindy-media://blobs/audio'],
      });
      expect(savedContent.get('rich-raw')).toBe(richRaw);
      expect(savedContent.get('rich-65')).toBe(rich65);
      expect(savedContent.get('rich-budget')).toBe(overBudget);
      expect(savedContent.get('long-field')).toBe(oversizeField);
      const storedBytes = (verify.prepare('SELECT content FROM messages WHERE id = ?').pluck().get('plain-0') as string).length;
      expect(preview.compactableToolResultBytes).toBe(
        65 * (plainBig.length - storedBytes)
          + richCard.length - projectedCardRaw.length
          + rich64.length - (savedContent.get('rich-64') as string).length,
      );
    } finally {
      verify.close();
    }
    expect(readDbSlimmingAuxSummary(dbFilePath)).toMatchObject({
      compactableToolResultCount: 0, compactableToolResultBytes: 0,
    });
  });

  it.each([
    { archived: 0, includeActiveTasks: false, messages: 0, auxiliary: 3 },
    { archived: 1, includeActiveTasks: false, messages: 1, auxiliary: 3 },
    { archived: 1, includeActiveTasks: true, messages: 3, auxiliary: 2 },
  ])('reports auxiliary cleanup with archived=$archived and includeActiveTasks=$includeActiveTasks', async ({
    archived, includeActiveTasks, messages, auxiliary,
  }) => {
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'desktop', updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, role TEXT NOT NULL, content TEXT NOT NULL, session_id TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE chat_cache_rooms (namespace TEXT NOT NULL, room_id TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE chat_cache_messages (namespace TEXT NOT NULL, room_id TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE subagent_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, ended_at INTEGER, updated_at INTEGER NOT NULL);
        CREATE TABLE subagent_transcript_entries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, entry TEXT NOT NULL);
      `);
      const bigOutput = JSON.stringify({ exitCode: 0, stdout: 'L'.repeat(12 * 1024) });
      db.exec(`
        INSERT INTO sessions (id, status, source, updated_at) VALUES ('bot-active', 'active', 'bot', 9000);
        INSERT INTO chat_cache_rooms VALUES ('ns-1', 'room-1', '{"_cachedAt":1}', 1);
        INSERT INTO chat_cache_messages VALUES ('ns-1', 'room-1', 'cm-1', '${'C'.repeat(4096)}');
        INSERT INTO subagent_runs VALUES ('run-old', 'bot-active', 'completed', 300, 300);
        INSERT INTO subagent_transcript_entries (run_id, entry) VALUES ('run-old', 'old-transcript');
      `);
      const insertMessage = db.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertMessage.run('m-bot-tool-old', 'c-to', 'bot-active', 'tool_result', bigOutput, 200);
      insertMessage.run('m-bot-ctx', 'c-ctx', 'bot-active', 'context_rebuild', 'rebuild', 500);
      if (archived) {
        db.exec(`
          INSERT INTO sessions VALUES ('archive', 'archived', 'desktop', 400);
          INSERT INTO subagent_runs VALUES ('run-archive', 'archive', 'completed', 300, 300);
          INSERT INTO subagent_transcript_entries (run_id, entry) VALUES ('run-archive', 'target-transcript');
        `);
        insertMessage.run('m-archive', 'c-archive', 'archive', 'user', 'hello', 200);
      }
      if (includeActiveTasks) db.exec("UPDATE sessions SET updated_at = 900 WHERE id = 'bot-active'");
    } finally {
      db.close();
    }

    const scan = readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 1_000, includeActiveTasks });
    expect(scan.messageCount).toBe(messages);
    expect(scan.auxReclaimableCount).toBe(auxiliary);
    const req = request({
      archivedBeforeMs: 1_000,
      includeActiveTasks,
      scannedAt: Date.now(),
      messageCount: scan.messageCount,
      estimatedMessageBytes: scan.estimatedMessageBytes,
    });
    writeDbSlimmingRequest(tmpDir, req);
    const outcome = await runDbSlimmingMaintenance({
      userDataDir: tmpDir,
      dbFilePath,
      request: req,
      log,
    });
    expect(outcome.result).toMatchObject({
      status: 'completed',
      activeTaskCount: includeActiveTasks ? 1 : 0,
      deletedTaskCount: 0,
      archivedTaskCount: archived,
      messageCount: scan.messageCount + (scan.auxReclaimableCount ?? 0),
    });
  });
});
