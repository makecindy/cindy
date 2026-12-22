import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  formatDbstatDiagnosticSummary,
  inspectDatabaseFragmentation,
} from '../dbFragmentationDiagnostics';

describe('inspectDatabaseFragmentation', () => {
  let tmpDir: string;
  let dbFilePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-frag-'));
    dbFilePath = path.join(tmpDir, 'synthetic.db');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports direct dbstat in-page unused bytes even when freelist_count is zero', () => {
    const db = new Database(dbFilePath);
    try {
      db.pragma('journal_mode = WAL');
      db.exec(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          content TEXT NOT NULL
        );
      `);
      const insert = db.prepare('INSERT INTO messages (id, session_id, content) VALUES (?, ?, ?)');
      const seed = db.transaction(() => {
        for (let i = 0; i < 200; i += 1) {
          insert.run(`m-${i}`, 's-1', 'x'.repeat(1500));
        }
      });
      seed();
      db.prepare(
        `UPDATE messages SET content = '{"type":"tool_result_compacted","version":1}'`,
      ).run();
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }

    const report = inspectDatabaseFragmentation(dbFilePath, { topLimit: 5 });
    expect(report.mainBytes).toBeGreaterThan(200 * 1024);
    expect(report.walBytes).toBe(0);
    expect(report.freelistCount).toBe(0);
    expect(report.dbstatUnusedBytes).toBeGreaterThan(150 * 1024);
    expect(report.topObjects[0]?.name).toBe('messages');
    expect(report.topObjects[0]?.unusedBytes).toBeGreaterThan(150 * 1024);
  });

  it('retains base measurements when SQLite has no dbstat table', () => {
    const db = new Database(dbFilePath);
    try {
      db.exec('CREATE TABLE messages (content TEXT NOT NULL)');
    } finally {
      db.close();
    }

    const prepare = Database.prototype.prepare;
    const missingDbstat = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql) {
      if (/FROM dbstat\b/.test(sql)) throw new Database.SqliteError('no such table: dbstat', 'SQLITE_ERROR');
      return prepare.call(this, sql);
    });
    try {
      const report = inspectDatabaseFragmentation(dbFilePath);
      expect(report.pageCount).toBeGreaterThan(0);
      expect(report.dbstatUnusedBytes).toBeNull();
      expect(report.topObjects).toEqual([]);
      expect(report.trackedTables).toEqual([]);
    } finally {
      missingDbstat.mockRestore();
    }
  });

  it('aggregates tracked table families including FTS5 shadow tables and strips file paths from diagnostic summaries', () => {
    const db = new Database(dbFilePath);
    try {
      db.exec(`
        CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT NOT NULL);
        CREATE VIRTUAL TABLE messages_fts USING fts5(content);
        CREATE TABLE chat_cache_messages (namespace TEXT, room_id TEXT, message_id TEXT, payload TEXT);
        CREATE TABLE subagent_transcript_entries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, entry TEXT);
        CREATE TABLE chat_messages_vec_v1_chunks (id INTEGER PRIMARY KEY, blob BLOB);
      `);
      for (let i = 0; i < 40; i += 1) {
        db.prepare('INSERT INTO messages VALUES (?, ?)').run(`m-${i}`, 'msg '.repeat(120));
        db.prepare('INSERT INTO messages_fts (content) VALUES (?)').run(`searchable token ${i} `.repeat(30));
        db.prepare('INSERT INTO chat_cache_messages VALUES (?, ?, ?, ?)').run('ns', 'r1', `cm-${i}`, 'p'.repeat(500));
        db.prepare('INSERT INTO subagent_transcript_entries (run_id, entry) VALUES (?, ?)').run('run-1', 'e'.repeat(400));
        db.prepare('INSERT INTO chat_messages_vec_v1_chunks VALUES (?, ?)').run(i + 1, Buffer.alloc(512, 1));
      }
    } finally {
      db.close();
    }

    const report = inspectDatabaseFragmentation(dbFilePath, { topLimit: 5 });
    const trackedNames = report.trackedTables.map(row => row.name);
    expect(trackedNames).toEqual(expect.arrayContaining([
      'messages',
      'messages_fts',
      'chat_cache_messages',
      'subagent_transcript_entries',
      'chat_messages_vec_v1',
    ]));
    for (const row of report.trackedTables) {
      expect(row.pages).toBeGreaterThan(0);
      expect(row.totalBytes).toBeGreaterThan(0);
    }

    const summary = formatDbstatDiagnosticSummary(report);
    expect('dbFilePath' in summary).toBe(false);
    expect(JSON.stringify(summary)).not.toContain(tmpDir);
    expect(summary.trackedTables).toEqual(report.trackedTables);
  });

  it('reads safely alongside an active WAL writer without writing application data or triggering a checkpoint', () => {
    const writer = new Database(dbFilePath);
    try {
      writer.pragma('journal_mode = WAL');
      writer.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, content TEXT NOT NULL)');
      writer.prepare('INSERT INTO messages VALUES (?, ?)').run('m-1', 'committed-in-wal');
      const walBefore = fs.statSync(`${dbFilePath}-wal`).size;
      expect(walBefore).toBeGreaterThan(0);

      writer.exec('BEGIN IMMEDIATE');
      writer.prepare('INSERT INTO messages VALUES (?, ?)').run('m-2', 'in-flight-write');

      const report = inspectDatabaseFragmentation(dbFilePath, { topLimit: 3 });
      expect(report.walBytes).toBeGreaterThanOrEqual(walBefore);

      writer.exec('COMMIT');
      expect(writer.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 2 });
    } finally {
      writer.close();
    }
  });

  it('throws when the target database file does not exist instead of creating an empty file', () => {
    const missingPath = path.join(tmpDir, 'does-not-exist.db');
    expect(() => inspectDatabaseFragmentation(missingPath)).toThrow();
    expect(fs.existsSync(missingPath)).toBe(false);
  });
});
