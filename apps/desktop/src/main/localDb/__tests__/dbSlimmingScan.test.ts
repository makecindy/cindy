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
import { DB_SLIMMING_SCAN_SQL, readDbSlimmingScan } from '../dbSlimmingScan.js';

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
});
