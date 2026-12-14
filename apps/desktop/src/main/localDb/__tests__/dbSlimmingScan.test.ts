import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readDbSlimmingScan } from '../dbSlimmingScan';

describe('database cleanup preview', () => {
  let dir: string;
  let db: Database.Database;
  let dbFilePath: string;
  const scan = (includeActiveTasks = false) =>
    readDbSlimmingScan({ dbFilePath, archivedBeforeMs: 10, includeActiveTasks }, Database);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-preview-'));
    dbFilePath = path.join(dir, 'fixture.db');
    db = new Database(dbFilePath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER);
      CREATE TABLE messages(id TEXT, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
                            tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT);
      INSERT INTO sessions VALUES ('a','deleted',10),('b','archived',9),('c','active',10),
                                  ('empty','deleted',9),('recent','archived',11);
    `);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('counts eligible sessions and byte lengths without reading uncommitted WAL changes', () => {
    const content = '文\0🍎'.repeat(8192);
    const add = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?)');
    add.run('1', '2', 'a', 'user', content, null, null, null);
    add.run('3', '4', 'a', 'assistant', '', '工具', '📝', 'pi');
    add.run('5', '6', 'b', 'user', 'ok', null, null, null);
    add.run('7', '8', 'recent', 'user', 'excluded', null, null, null);
    add.run('9', '0', 'c', 'user', 'active', null, null, null);
    const expected = Buffer.byteLength('12user' + content + '34assistant工具📝pi56userok');
    db.exec('BEGIN IMMEDIATE');
    db.exec("UPDATE sessions SET status = 'active' WHERE id = 'a'");
    expect(scan()).toEqual({
      activeTaskCount: 0, deletedTaskCount: 1, archivedTaskCount: 1,
      messageCount: 3, estimatedMessageBytes: expected,
    });
    expect(scan(true)).toEqual({
      activeTaskCount: 1, deletedTaskCount: 1, archivedTaskCount: 1,
      messageCount: 4, estimatedMessageBytes: expected + Buffer.byteLength('90useractive'),
    });
    db.exec('COMMIT');
    expect(scan()).toMatchObject({ deletedTaskCount: 0, messageCount: 1 });
  });

  it('does not create a database, change journal modes or keep the reader open', () => {
    expect(scan()).toEqual({
      activeTaskCount: 0, deletedTaskCount: 0, archivedTaskCount: 0,
      messageCount: 0, estimatedMessageBytes: 0,
    });
    db.pragma('journal_mode = DELETE');
    expect(scan).toThrow('requires WAL');
    expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
    dbFilePath = path.join(dir, 'missing.db');
    expect(scan).toThrow();
    expect(fs.existsSync(dbFilePath)).toBe(false);
  });
});
