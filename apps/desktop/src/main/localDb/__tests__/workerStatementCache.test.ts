import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createDbClient } from '../client/DbClient.js';
import { exec } from '../worker/opHandlers/exec.js';
import { query, queryOne } from '../worker/opHandlers/query.js';
import { rawAll } from '../worker/opHandlers/rawAll.js';
import { rawGet } from '../worker/opHandlers/rawGet.js';
import { run } from '../worker/opHandlers/run.js';
import {
  clearStatementCache,
  getStatementCacheStats,
  isSchemaChangingSql,
  isUncacheableSql,
  MAX_CACHEABLE_SQL_LENGTH,
  setStatementCacheCapacity,
} from '../worker/statementCache.js';
import { buildDbWorkerBundle } from './dbWorkerTestUtils.js';

describe('worker dual LRU statement cache', () => {
  it('isolates raw and non-raw statements on identical SQL without cross-talk', () => {
    const db = new Database(':memory:');
    try {
      exec(db, { sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)' });
      run(db, { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [1, 'alice'] });
      run(db, { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [2, 'bob'] });

      const prepareSpy = vi.spyOn(db, 'prepare');
      const sql = 'SELECT id, name FROM items WHERE id = ?';

      expect(query(db, { sql, params: [1] })).toEqual([{ id: 1, name: 'alice' }]);
      expect(queryOne(db, { sql, params: [2] })).toEqual({ id: 2, name: 'bob' });
      expect(rawAll(db, { sql, params: [1] })).toEqual([[1, 'alice']]);
      expect(rawGet(db, { sql, params: [2] })).toEqual([2, 'bob']);
      expect(query(db, { sql, params: [2] })).toEqual([{ id: 2, name: 'bob' }]);
      expect(rawGet(db, { sql, params: [1] })).toEqual([1, 'alice']);

      expect(prepareSpy).toHaveBeenCalledTimes(2);
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 2, rawStmtCount: 1 });
    } finally {
      clearStatementCache(db);
      db.close();
    }
  });

  it('evicts least recently used entries independently per cache bucket', () => {
    const db = new Database(':memory:');
    try {
      exec(db, { sql: 'CREATE TABLE nums (v INTEGER PRIMARY KEY)' });
      run(db, { sql: 'INSERT INTO nums (v) VALUES (?), (?), (?)', params: [1, 2, 3] });
      clearStatementCache(db);
      setStatementCacheCapacity(db, 2);

      const prepareSpy = vi.spyOn(db, 'prepare');
      const q1 = 'SELECT v FROM nums WHERE v = ? AND 1 = 1';
      const q2 = 'SELECT v FROM nums WHERE v = ? AND 2 = 2';
      const q3 = 'SELECT v FROM nums WHERE v = ? AND 3 = 3';

      expect(queryOne(db, { sql: q1, params: [1] })).toEqual({ v: 1 });
      expect(queryOne(db, { sql: q2, params: [2] })).toEqual({ v: 2 });
      expect(queryOne(db, { sql: q1, params: [1] })).toEqual({ v: 1 });
      expect(queryOne(db, { sql: q3, params: [3] })).toEqual({ v: 3 });
      expect(prepareSpy).toHaveBeenCalledTimes(3);

      expect(queryOne(db, { sql: q1, params: [1] })).toEqual({ v: 1 });
      expect(queryOne(db, { sql: q3, params: [3] })).toEqual({ v: 3 });
      expect(prepareSpy).toHaveBeenCalledTimes(3);

      expect(queryOne(db, { sql: q2, params: [2] })).toEqual({ v: 2 });
      expect(prepareSpy).toHaveBeenCalledTimes(4);

      expect(rawGet(db, { sql: q1, params: [1] })).toEqual([1]);
      expect(rawGet(db, { sql: q2, params: [2] })).toEqual([2]);
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 2, rawStmtCount: 2 });
    } finally {
      clearStatementCache(db);
      db.close();
    }
  });

  it('keeps cached statements reusable after constraint errors, bind errors, and rollbacks', () => {
    const db = new Database(':memory:');
    try {
      exec(db, { sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL)' });
      const insertSql = 'INSERT INTO users (id, email) VALUES (?, ?)';
      const selectSql = 'SELECT id, email FROM users WHERE id = ?';

      expect(run(db, { sql: insertSql, params: [1, 'a@example.com'] })).toMatchObject({ changes: 1 });

      expect(() => run(db, { sql: insertSql, params: [1, 'dup@example.com'] })).toThrow(/UNIQUE|PRIMARY/i);
      expect(run(db, { sql: insertSql, params: [2, 'b@example.com'] })).toMatchObject({ changes: 1 });

      const rolledBack = db.transaction(() => {
        run(db, { sql: insertSql, params: [3, 'c@example.com'] });
        throw new Error('forced rollback');
      });
      expect(() => rolledBack()).toThrow('forced rollback');
      expect(queryOne(db, { sql: selectSql, params: [3] })).toBeUndefined();
      expect(run(db, { sql: insertSql, params: [3, 'c@example.com'] })).toMatchObject({ changes: 1 });
      expect(queryOne(db, { sql: selectSql, params: [3] })).toEqual({ id: 3, email: 'c@example.com' });

      expect(() => queryOne(db, { sql: selectSql, params: [3, 'extra'] })).toThrow(RangeError);
      expect(queryOne(db, { sql: selectSql, params: [3] })).toEqual({ id: 3, email: 'c@example.com' });

      expect(() => rawAll(db, { sql: insertSql, params: [4, 'd@example.com'] })).toThrow(/raw\(\)/i);
      expect(getStatementCacheStats(db).rawStmtCount).toBe(0);

      const returningSql = 'INSERT INTO users (id, email) VALUES (?, ?) RETURNING id, email';
      expect(rawAll(db, { sql: returningSql, params: [4, 'd@example.com'] })).toEqual([
        [4, 'd@example.com'],
      ]);
      expect(rawGet(db, { sql: returningSql, params: [5, 'e@example.com'] })).toEqual([
        5,
        'e@example.com',
      ]);
      expect(getStatementCacheStats(db).rawStmtCount).toBe(1);
    } finally {
      clearStatementCache(db);
      db.close();
    }
  });

  it('clears both caches on DDL and skips caching uncacheable or oversized SQL', () => {
    const db = new Database(':memory:');
    try {
      exec(db, { sql: 'CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT)' });
      run(db, { sql: 'INSERT INTO docs (id, title) VALUES (?, ?)', params: [1, 'first'] });
      const selectAll = 'SELECT * FROM docs WHERE id = ?';

      expect(queryOne(db, { sql: selectAll, params: [1] })).toEqual({ id: 1, title: 'first' });
      expect(rawGet(db, { sql: selectAll, params: [1] })).toEqual([1, 'first']);
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 2, rawStmtCount: 1 });

      exec(db, { sql: "/* ddl */ ALTER TABLE docs ADD COLUMN tag TEXT DEFAULT 'v1'" });
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 0, rawStmtCount: 0 });
      expect(queryOne(db, { sql: selectAll, params: [1] })).toEqual({
        id: 1,
        title: 'first',
        tag: 'v1',
      });
      expect(rawGet(db, { sql: selectAll, params: [1] })).toEqual([1, 'first', 'v1']);

      exec(db, { sql: '-- index\nCREATE INDEX idx_docs_title ON docs(title)' });
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 0, rawStmtCount: 0 });

      expect(query(db, { sql: "PRAGMA table_info('docs')" }).length).toBe(3);
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 0, rawStmtCount: 0 });

      const oversizedSql = `SELECT id FROM docs WHERE id = ? AND '${'x'.repeat(MAX_CACHEABLE_SQL_LENGTH)}' IS NOT NULL`;
      expect(isUncacheableSql(oversizedSql)).toBe(true);
      expect(queryOne(db, { sql: oversizedSql, params: [1] })).toEqual({ id: 1 });
      expect(getStatementCacheStats(db)).toEqual({ stmtCount: 0, rawStmtCount: 0 });

      expect(isSchemaChangingSql('  -- comment\n  DROP TABLE docs')).toBe(true);
      expect(isSchemaChangingSql('/* c */ PRAGMA optimize')).toBe(true);
      expect(isSchemaChangingSql('SELECT 1')).toBe(false);
    } finally {
      clearStatementCache(db);
      db.close();
    }
  });
});

describe('dbWorker bundled statement cache lifecycle', () => {
  let bundleDir: string;
  let workerScriptPath: string;

  beforeAll(async () => {
    bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-worker-stmt-cache-'));
    workerScriptPath = await buildDbWorkerBundle(path.join(bundleDir, 'build'));
  });

  afterAll(() => {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  it('serves cached reads/writes and invalidates across DDL in a real worker', async () => {
    const client = await createDbClient({
      workerScriptPath,
      betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    try {
      await client.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
      await client.exec('INSERT INTO notes (id, body) VALUES (?, ?)', [1, 'hello']);
      await client.exec('INSERT INTO notes (id, body) VALUES (?, ?)', [2, 'world']);

      expect(await client.query('SELECT id, body FROM notes WHERE id = ?', [1])).toEqual([
        { id: 1, body: 'hello' },
      ]);
      expect(await client.query('SELECT id, body FROM notes WHERE id = ?', [2])).toEqual([
        { id: 2, body: 'world' },
      ]);

      await client.exec("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
      expect(await client.query('SELECT * FROM notes WHERE id = ?', [1])).toEqual([
        { id: 1, body: 'hello', pinned: 0 },
      ]);
    } finally {
      await client.dispose();
    }
  });
});
