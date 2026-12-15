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
  dbSlimmingScanQuery,
  isDbSlimmingScanAggregateRow,
  parseDbSlimmingScanRow,
  readDbSlimmingScan,
} from '../dbSlimmingScan.js';
import { dbSlimmingTargetFilter, type DbSlimmingTargetCriteria } from '../dbSlimmingTargets.js';

const ALL_TASKS: Omit<DbSlimmingTargetCriteria, 'archivedBeforeMs'> = {
  includeActiveTasks: false,
  scope: 'all',
  includeCompanionTasks: false,
  workingDirs: [],
};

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
      await client.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, working_dir TEXT, updated_at INTEGER, status TEXT, source TEXT NOT NULL DEFAULT 'desktop')");
      await client.exec("INSERT INTO sessions (id, title, title_source, working_dir, updated_at, status) VALUES ('s','old','user','dir',1,'deleted')");
      await client.exec('CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL)');
      await client.exec('CREATE TABLE messages (id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, session_id TEXT)');
      await client.exec("INSERT INTO messages VALUES ('i','c','user','abc',NULL,NULL,NULL,'s')");
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const entered = Promise.withResolvers<void>();
      const reader = new Worker(`
        const { workerData, parentPort } = require('node:worker_threads');
        const { gate, sqlite, dbFilePath } = workerData;
        const db = new (require(sqlite))(dbFilePath, { readonly: true, fileMustExist: true });
        db.function('hold_snapshot', content => {
          parentPort.postMessage('reading');
          if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('writer stalled');
          return content;
        });
        db.exec('CREATE TEMP VIEW messages AS SELECT id,client_id,role,hold_snapshot(content) AS content,tool_use_id,agent_meta,agent_kind,session_id FROM main.messages');
        parentPort.once('message', ({ sql, params }) => {
          try {
            parentPort.postMessage(db.prepare(sql).get(params));
          } finally {
            db.close();
          }
        });
      `, { eval: true, workerData: { gate, dbFilePath, sqlite: require.resolve('better-sqlite3') } });
      const result = Promise.withResolvers<ScanAggregateRow>();
      reader.on('message', message => {
        if (message === 'reading') entered.resolve();
        else {
          const row = parseDbSlimmingScanRow(message);
          if (row) result.resolve(row);
          else result.reject(new Error('invalid scan row'));
        }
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
          reader.postMessage(dbSlimmingScanQuery(input));
          return result.promise;
        },
        canSchedule: () => false,
        selectBackupDirectory: async () => null,
        confirmActiveTaskCleanup: async () => false,
        confirmShortRetentionCleanup: async () => false,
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
      expect(readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 100, ...ALL_TASKS }).messageCount).toBe(0);
      const corrupt = Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' });
      await expect(client.withMaintenanceRead!(async () => { throw corrupt; })).rejects.toBe(corrupt);
      await expect(commands.scan({ archiveAgeMonths: 1 })).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
    } finally {
      await client.dispose();
    }
  });

  it('sees committed WAL data and counts only eligible nonempty tasks and UTF-8 bytes', () => {
    const { dbFilePath } = fixture();
    const input = { dbFilePath, archivedBeforeMs: 100, ...ALL_TASKS };
    expect(() => readDbSlimmingScan(input)).toThrow();
    expect(fs.existsSync(dbFilePath)).toBe(false);
    const db = new Database(dbFilePath);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', status TEXT, updated_at INTEGER,
          source TEXT NOT NULL DEFAULT 'desktop', working_dir TEXT);
        CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL,
          role TEXT NOT NULL);
        CREATE TABLE messages (id TEXT, client_id TEXT, role TEXT, content TEXT,
          tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, session_id TEXT);
        INSERT INTO sessions (id, status, updated_at) VALUES ('d','deleted',100), ('a','archived',99), ('b','active',100),
          ('empty','deleted',1), ('recent','deleted',101), ('recentA','archived',101), ('recentB','active',101);
        INSERT INTO messages SELECT id,'c','user','中',NULL,NULL,NULL,id FROM sessions WHERE id != 'empty';
        INSERT INTO messages VALUES ('x','c','user','🎉','tool','{}','dev','d');
        BEGIN;
        INSERT INTO messages VALUES ('z','c','user','uncommitted',NULL,NULL,NULL,'a');
      `);
      expect(readDbSlimmingScan(input)).toEqual({
        activeTaskCount: 0, archivedTaskCount: 1, deletedTaskCount: 1, automationTaskCount: 0,
        protectedCompanionTaskCount: 0, messageCount: 3, estimatedMessageBytes: 37, projects: [],
      });
      expect(readDbSlimmingScan({ ...input, includeActiveTasks: true })).toEqual({
        activeTaskCount: 1, archivedTaskCount: 1, deletedTaskCount: 1, automationTaskCount: 0,
        protectedCompanionTaskCount: 0, messageCount: 4, estimatedMessageBytes: 46, projects: [],
      });
    } finally {
      db.close();
    }
  });

  it('previews automation leftovers, skipped companions and raw project totals from the shared target filter', () => {
    const { dbFilePath } = fixture();
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
          updated_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'desktop', working_dir TEXT);
        CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT NOT NULL,
          role TEXT NOT NULL);
        CREATE TABLE messages (id TEXT, client_id TEXT, role TEXT, content TEXT,
          tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, session_id TEXT);
      `);
      const insertSession = db.prepare(
        'INSERT INTO sessions (id, title, status, updated_at, source, working_dir) VALUES (?, ?, ?, 50, ?, ?)',
      );
      const insertLink = db.prepare('INSERT INTO bot_session_links VALUES (?, ?, ?, ?)');
      const insertMessage = db.prepare("INSERT INTO messages VALUES (?, 'c', 'user', 'x', NULL, NULL, NULL, ?)");
      for (const [id, title, status, source, workingDir, link, messages] of [
        ['plain', 'Notes', 'archived', 'desktop', '/work/alpha', null, 2],
        ['scheduled', 'Digest', 'deleted', 'scheduler', '/work/beta', null, 1],
        ['titled', '[Schedule] Weekly', 'archived', 'desktop', '/work/beta', null, 1],
        ['lowercase', '[schedule] manual', 'archived', 'desktop', '/work/beta', null, 1],
        ['routine', 'Routine', 'archived', 'bot', '/work/alpha', 'routine', 3],
        ['companion', 'Companion', 'archived', 'bot', '/work/alpha', 'canonical', 4],
        ['orphan-bot', 'Orphan', 'deleted', 'bot', null, null, 1],
        ['delegated', 'Delegated', 'archived', 'desktop', '/work/beta', 'delegation', 1],
        ['no-dir', 'Loose', 'archived', 'desktop', null, null, 1],
        ['blank-dir', 'Blank', 'archived', 'desktop', '', null, 1],
      ] as const) {
        insertSession.run(id, title, status, source, workingDir);
        if (link) insertLink.run(`link-${id}`, `bot-${id}`, id, link);
        for (let index = 0; index < messages; index += 1) insertMessage.run(`${id}-${index}`, id);
      }
      const scan = (criteria: Partial<DbSlimmingTargetCriteria>) =>
        readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 100, ...ALL_TASKS, ...criteria });

      expect(scan({})).toMatchObject({
        deletedTaskCount: 1,
        archivedTaskCount: 6,
        automationTaskCount: 3,
        protectedCompanionTaskCount: 3,
        messageCount: 10,
        projects: [
          { workingDir: '/work/alpha', taskCount: 2, messageCount: 5 },
          { workingDir: '/work/beta', taskCount: 3, messageCount: 3 },
        ],
      });
      expect(scan({ scope: 'automation', includeCompanionTasks: true })).toMatchObject({
        deletedTaskCount: 1,
        archivedTaskCount: 2,
        automationTaskCount: 3,
        protectedCompanionTaskCount: 0,
        messageCount: 5,
        projects: [
          { workingDir: '/work/alpha', taskCount: 1, messageCount: 3 },
          { workingDir: '/work/beta', taskCount: 2, messageCount: 2 },
        ],
      });
      expect(scan({ workingDirs: ['/work/beta'] })).toMatchObject({
        deletedTaskCount: 1,
        archivedTaskCount: 2,
        automationTaskCount: 2,
        protectedCompanionTaskCount: 1,
        messageCount: 3,
        projects: [
          { workingDir: '/work/alpha', taskCount: 2, messageCount: 5 },
          { workingDir: '/work/beta', taskCount: 3, messageCount: 3 },
        ],
      });
      expect(scan({ workingDirs: ['/WORK/BETA', '/work/beta/'] })).toMatchObject({
        deletedTaskCount: 0,
        archivedTaskCount: 0,
        messageCount: 0,
      });
    } finally {
      db.close();
    }
  });

  it.each([
    { scope: 'all', includeCompanionTasks: false, includeActiveTasks: false, workingDirs: [] },
    { scope: 'all', includeCompanionTasks: true, includeActiveTasks: true, workingDirs: [] },
    { scope: 'automation', includeCompanionTasks: false, includeActiveTasks: true, workingDirs: ['/a'] },
    { scope: 'automation', includeCompanionTasks: true, includeActiveTasks: false, workingDirs: ['/a', '/b'] },
  ] as const)('embeds the exact cleanup target filter in the preview query (%o)', (criteria) => {
    const input = { ...criteria, workingDirs: [...criteria.workingDirs], archivedBeforeMs: 100 };
    const preview = dbSlimmingScanQuery(input);
    const target = dbSlimmingTargetFilter(input);
    expect(preview.sql).toContain(target.sql);
    expect(preview.params).toMatchObject(target.params);
  });

  it.each([
    { scope: 'everything' },
    { scope: undefined },
    { includeCompanionTasks: 'false' },
    { includeActiveTasks: 1 },
    { workingDirs: '/work/alpha' },
    { workingDirs: [''] },
    { workingDirs: ['/work/alpha', '/work/alpha'] },
    { workingDirs: [42] },
    { workingDirs: Array.from({ length: 51 }, (_, index) => `/work/${index}`) },
    { archivedBeforeMs: Number.NaN },
  ])('rejects malformed target criteria before touching a database (%o)', (override) => {
    expect(() => dbSlimmingScanQuery({ archivedBeforeMs: 100, ...ALL_TASKS, ...override })).toThrow(
      'invalid database slimming target criteria',
    );
    expect(() => dbSlimmingTargetFilter({ archivedBeforeMs: 100, ...ALL_TASKS, ...override })).toThrow(
      'invalid database slimming target criteria',
    );
  });

  it('validates preview rows and orders projects deterministically', () => {
    const counts = {
      activeTaskCount: 0, deletedTaskCount: 1, archivedTaskCount: 2, automationTaskCount: 1,
      protectedCompanionTaskCount: 0, messageCount: 9, estimatedMessageBytes: 90,
    };
    expect(parseDbSlimmingScanRow({
      ...counts,
      projectsJson: JSON.stringify([
        { workingDir: '/b', taskCount: 1, messageCount: 4 },
        { workingDir: '/a', taskCount: 1, messageCount: 4 },
        { workingDir: '/c', taskCount: 2, messageCount: 4 },
        { workingDir: 'x'.repeat(40_000), taskCount: 1, messageCount: 9 },
        { workingDir: '/d', taskCount: 1, messageCount: 5 },
      ]),
    })).toEqual({
      ...counts,
      projects: [
        { workingDir: '/d', taskCount: 1, messageCount: 5 },
        { workingDir: '/c', taskCount: 2, messageCount: 4 },
        { workingDir: '/a', taskCount: 1, messageCount: 4 },
        { workingDir: '/b', taskCount: 1, messageCount: 4 },
      ],
    });
    expect(parseDbSlimmingScanRow({ ...counts, projectsJson: '{' })).toBeNull();
    expect(parseDbSlimmingScanRow({ ...counts, messageCount: -1, projectsJson: '[]' })).toBeNull();
    expect(parseDbSlimmingScanRow({ ...counts, projectsJson: '[{"workingDir":"","taskCount":1,"messageCount":1}]' }))
      .toBeNull();
    expect(isDbSlimmingScanAggregateRow({ ...counts, projects: [] })).toBe(true);
    expect(isDbSlimmingScanAggregateRow({ ...counts })).toBe(false);
    expect(isDbSlimmingScanAggregateRow({ ...counts, automationTaskCount: 1.5, projects: [] })).toBe(false);
  });
});
