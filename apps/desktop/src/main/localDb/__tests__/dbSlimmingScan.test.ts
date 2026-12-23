import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';

import { createMigratedSmokeDb } from './dbWorkerTestUtils.js';
import { createDbClient } from '../client/DbClient.js';
import { createDbMaintenanceCommands } from '../ipc/maintenance.js';

import type { ScanAggregateRow } from '../dbSlimmingProcessProtocol.js';
import {
  DB_SLIMMING_SCAN_SQL,
  readDbSlimmingAuxSummary,
  readDbSlimmingScan,
} from '../dbSlimmingScan.js';

describe('read-only database preview', () => {
  function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-scan-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return { dir, dbFilePath: path.join(dir, 'owner.db') };
  }

  it('admits a normal query and transaction while the isolated scan is pending', async () => {
    const { dir, dbFilePath } = fixture();
    const drizzleDir = path.join(dir, 'drizzle');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    createMigratedSmokeDb(dbFilePath);
    const client = await createDbClient({
      dbPath: dbFilePath, drizzleDir, useInlineWorker: true,
      betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    try {
      await client.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, working_dir TEXT, updated_at INTEGER, status TEXT)');
      await client.exec("INSERT INTO sessions VALUES ('s','old','user','dir',1,'deleted')");
      await client.exec('CREATE TABLE messages (id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, session_id TEXT)');
      await client.exec("INSERT INTO messages VALUES ('i','c','user','abc',NULL,NULL,NULL,'s')");
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const entered = Promise.withResolvers<void>();
      const reader = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        const { gate, sqlite, sql, dbFilePath } = workerData;
        const db = new (require(sqlite))(dbFilePath, { readonly: true, fileMustExist: true });
        db.function('hold_snapshot', content => {
          parentPort.postMessage('reading');
          if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('writer stalled');
          return content;
        });
        db.exec('CREATE TEMP VIEW messages AS SELECT id,client_id,role,hold_snapshot(content) AS content,tool_use_id,agent_meta,agent_kind,session_id FROM main.messages');
        parentPort.once('message', ({ archivedBeforeMs: cutoff }) => {
          try {
            parentPort.postMessage(db.prepare(sql).get(cutoff, cutoff, 0, cutoff));
          } finally {
            db.close();
          }
        });
      `, { eval: true, workerData: { gate, dbFilePath, sql: DB_SLIMMING_SCAN_SQL, sqlite: require.resolve('better-sqlite3') } });
      const result = Promise.withResolvers<ScanAggregateRow>();
      reader.on('message', message => {
        if (message === 'reading') entered.resolve();
        else result.resolve(message);
      });
      reader.on('error', error => result.reject(error));
      const commands = createDbMaintenanceCommands({
        captureOwner: () => ({ ownerId: 'owner', scopeKey: 'scope' }),
        isOwnerCurrent: () => true,
        getDbClientOwnerId: () => 'owner',
        getDbClient: () => client,
        getCurrentDbPath: () => dbFilePath,
        getUserDataDir: () => dir,
        scanDatabase: async input => {
          reader.postMessage(input);
          return result.promise;
        },
        canSchedule: () => false,
        selectBackupDirectory: async () => null,
        confirmActiveTaskCleanup: async () => false,
        confirmWithoutBackup: async () => false,
        revealFile: async () => false,
        relaunch: () => {},
      });
      const pending = commands.scan({ archiveAgeMonths: 1 });
      try {
        await Promise.race([entered.promise, pending.then(() => { throw new Error('scan finished before reading'); })]);
        await expect(client.query('SELECT title FROM sessions')).resolves.toEqual([{ title: 'old' }]);
        await client.tx('sessions.renameTitles', { changes: [{ sessionId: 's', title: 'new' }] });
        await expect(client.query('SELECT title FROM sessions')).resolves.toEqual([{ title: 'new' }]);
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        try {
          await expect(pending).resolves.toMatchObject({ messageCount: 1, estimatedMessageBytes: 9 });
        } finally {
          await reader.terminate();
        }
      }
      expect(readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 100, includeActiveTasks: false }).messageCount).toBe(0);
      const corrupt = Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' });
      await expect(client.withMaintenanceRead!(async () => { throw corrupt; })).rejects.toBe(corrupt);
      await expect(commands.scan({ archiveAgeMonths: 1 })).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
    } finally {
      await client.dispose();
    }
  });

  it('sees committed WAL data and counts only eligible nonempty tasks and UTF-8 bytes', () => {
    const { dbFilePath } = fixture();
    const input = { dbFilePath, archivedBeforeMs: 100, includeActiveTasks: false };
    expect(() => readDbSlimmingScan(input)).toThrow();
    expect(fs.existsSync(dbFilePath)).toBe(false);
    const db = new Database(dbFilePath);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER);
        CREATE TABLE messages (id TEXT, client_id TEXT, role TEXT, content TEXT,
          tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, session_id TEXT);
        INSERT INTO sessions VALUES ('d','deleted',100), ('a','archived',99), ('b','active',100),
          ('empty','deleted',1), ('recent','deleted',101), ('recentA','archived',101), ('recentB','active',101);
        INSERT INTO messages SELECT id,'c','user','中',NULL,NULL,NULL,id FROM sessions WHERE id != 'empty';
        INSERT INTO messages VALUES ('x','c','user','🎉','tool','{}','dev','d');
        BEGIN;
        INSERT INTO messages VALUES ('z','c','user','uncommitted',NULL,NULL,NULL,'a');
      `);
      expect(readDbSlimmingScan(input)).toEqual({
        activeTaskCount: 0, archivedTaskCount: 1, deletedTaskCount: 1, messageCount: 3, estimatedMessageBytes: 37,
      });
      expect(readDbSlimmingScan({ ...input, includeActiveTasks: true })).toEqual({
        activeTaskCount: 1, archivedTaskCount: 1, deletedTaskCount: 1, messageCount: 4, estimatedMessageBytes: 46,
      });
    } finally {
      db.close();
    }
  });

  it('summarizes chat_cache_messages, pre-boundary oversized tool_result rows, and finished subagent transcripts', () => {
    const { dbFilePath } = fixture();
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, updated_at INTEGER);
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
        CREATE TABLE chat_cache_messages (namespace TEXT, room_id TEXT, message_id TEXT, payload TEXT);
        CREATE TABLE subagent_runs (id TEXT PRIMARY KEY, session_id TEXT, status TEXT, ended_at INTEGER, updated_at INTEGER);
        CREATE TABLE subagent_transcript_entries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, entry TEXT);
      `);
      const bigPayload = 'x'.repeat(10 * 1024);
      const compactedPayload = JSON.stringify({ type: 'tool_result_compacted', version: 1, originalBytes: 10240, compactedAt: 500 });
      db.exec(`
        INSERT INTO sessions VALUES ('bot-1', 'active', 'bot', 900), ('desk-1', 'active', 'desktop', 900);
        INSERT INTO chat_cache_messages VALUES ('ns', 'r1', 'm1', 'hello'), ('ns', 'r1', 'm2', 'world!');
      `);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('t-old-big', 'bot-1', 'tool_result', bigPayload, 100);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('t-old-small', 'bot-1', 'tool_result', 'small', 110);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('t-old-compacted', 'bot-1', 'tool_result', compactedPayload, 120);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('ctx', 'bot-1', 'context_rebuild', 'rebuild', 500);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('t-active-big', 'bot-1', 'tool_result', bigPayload, 600);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('desk-ctx', 'desk-1', 'context_rebuild', 'rebuild', 500);
      db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('desk-big', 'desk-1', 'tool_result', bigPayload, 100);
      db.exec(`
        INSERT INTO subagent_runs VALUES ('r-done-old', 'bot-1', 'completed', 200, 200), ('r-run-old', 'bot-1', 'running', NULL, 200), ('r-done-new', 'bot-1', 'completed', 700, 700);
        INSERT INTO subagent_transcript_entries (run_id, entry) VALUES ('r-done-old', 'abcdefghij'), ('r-run-old', 'keep-running'), ('r-done-new', 'keep-recent');
      `);
    } finally {
      db.close();
    }

    const summary = readDbSlimmingAuxSummary(dbFilePath);
    expect(summary).toMatchObject({
      chatCacheMessageCount: 2,
      chatCacheBytes: 11,
      compactableToolResultCount: 1,
      pruneableSubagentTranscriptCount: 1,
      pruneableSubagentTranscriptBytes: 10,
    });

    expect(summary.compactableToolResultBytes).toBeGreaterThan(0);
    expect(summary.compactableToolResultBytes).toBeLessThan(10 * 1024);

    const dbWithAllCols = new Database(dbFilePath);
    try {
      dbWithAllCols.exec('ALTER TABLE messages ADD COLUMN client_id TEXT; ALTER TABLE messages ADD COLUMN tool_use_id TEXT; ALTER TABLE messages ADD COLUMN agent_meta TEXT; ALTER TABLE messages ADD COLUMN agent_kind TEXT;');
      dbWithAllCols.exec("UPDATE messages SET client_id = id");
    } finally {
      dbWithAllCols.close();
    }

    expect(readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 500, includeActiveTasks: false })).toEqual({
      activeTaskCount: 0,
      archivedTaskCount: 0,
      deletedTaskCount: 0,
      messageCount: 0,
      estimatedMessageBytes: 0,
      auxReclaimableCount: 4,
      auxReclaimableBytes: summary.compactableToolResultBytes + 21,
    });

    const activeIncluded = readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 950, includeActiveTasks: true });
    expect(activeIncluded.activeTaskCount).toBe(2);
    expect(activeIncluded.auxReclaimableCount).toBe(3);
    expect(activeIncluded.auxReclaimableBytes).toBe(21);
  });

  it('excludes process media, file links, standalone media refs, and wake cards from aux compaction estimates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-scan-rich-'));
    const dbFilePath = path.join(dir, 'owner.db');
    const pad = 'x'.repeat(10 * 1024);
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    try {
      const db = new Database(dbFilePath);
      try {
        db.exec(`
          CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL);
          CREATE TABLE messages (
            id TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            tool_use_id TEXT,
            agent_meta TEXT,
            agent_kind TEXT,
            created_at INTEGER NOT NULL
          );
          INSERT INTO sessions (id, status, source, updated_at) VALUES ('bot-1', 'active', 'bot', 5000);
          INSERT INTO messages (id, client_id, session_id, role, content, created_at)
          VALUES ('ctx-1', 'ctx-1', 'bot-1', 'context_rebuild', '{}', 4000);
        `);
        const insert = db.prepare(
          "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'bot-1', 'tool_result', ?, ?)",
        );
        insert.run('tr-process-media', 'tr-process-media', JSON.stringify({
          ok: true,
          cindy_process_media: [{ kind: 'image', url: `cindy-media://blobs/${hashA}.png` }],
          log: pad,
        }), 1000);
        insert.run('tr-file-url', 'tr-file-url', JSON.stringify({
          ok: true,
          text: `created xdt-file:///tmp/report.pdf ${pad}`,
        }), 1100);
        insert.run('tr-standalone-media', 'tr-standalone-media', JSON.stringify({
          ok: true,
          artifactUrl: `cindy-media://blobs/${hashB}.glb`,
          log: pad,
        }), 1200);
        insert.run('tr-wake-card', 'tr-wake-card', JSON.stringify({
          ok: true,
          target_session_id: 'sess-target',
          wake_kind: 'notify',
          log: pad,
        }), 1300);
        insert.run('tr-mixed-unprojected-media', 'tr-mixed-unprojected-media', JSON.stringify({
          ok: true,
          xdt_image_url: `cindy-media://blobs/${hashA}.png`,
          extra: `cindy-media://blobs/${hashB}.png ${pad}`,
        }), 1400);
        insert.run('tr-projectable-image', 'tr-projectable-image', JSON.stringify({
          ok: true,
          xdt_image_url: `cindy-media://blobs/${hashA}.png`,
          log: pad,
        }), 1500);
      } finally {
        db.close();
      }

      const summary = readDbSlimmingAuxSummary(dbFilePath);
      expect(summary.compactableToolResultCount).toBe(1);
      expect(summary.compactableToolResultBytes).toBeGreaterThan(8 * 1024);
      expect(summary.compactableToolResultBytes).toBeLessThan(11 * 1024);

      const scan = readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 500, includeActiveTasks: false });
      expect(scan.auxReclaimableCount).toBe(1);
      expect(scan.auxReclaimableBytes).toBe(summary.compactableToolResultBytes);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
