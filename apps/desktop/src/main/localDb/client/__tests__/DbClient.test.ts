import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { sql } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../schema.js';
import { createDbClientForHandle } from '../createDbClientForHandle.js';
import { WorkerThreadTransport } from '../WorkerThreadTransport.js';
import { withReplanRpcLimit } from '../rpcAdmission.js';
import type { DbClient } from '../DbClient.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';

import { memberFenceVersion, memberWriter } from '../../../device-link/memberWriteFence.js';
import { createDbClient } from '../DbClient.js';

describe('DbClient', () => {
  it('runs query/exec and disposes idempotently with the inline worker contract', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await client.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
      const inserted = await client.exec('INSERT INTO t (name) VALUES (?)', ['alice']);
      expect(inserted.changes).toBe(1);

      const rows = await client.query<{ id: number; name: string }>(
        'SELECT id, name FROM t WHERE name = ?',
        ['alice'],
      );
      expect(rows).toEqual([{ id: 1, name: 'alice' }]);

      const row = await client.queryOne<{ id: number; name: string }>(
        'SELECT id, name FROM t WHERE id = ?',
        [1],
      );
      expect(row).toEqual({ id: 1, name: 'alice' });
    } finally {
      await client.dispose();
      await client.dispose();
    }
  });

  it('falls back to worker-thread when utility-process is requested', async () => {
    const client = await createDbClient({ transport: 'utility-process', useInlineWorker: true });
    try {
      await client.exec('CREATE TABLE fallback_test (id INTEGER PRIMARY KEY)');
      const rows = await client.query<{ id: number }>('SELECT id FROM fallback_test');
      expect(rows).toEqual([]);
    } finally {
      await client.dispose();
    }
  });

  it('falls back to worker-thread when XDT_DB_TRANSPORT=utility-process', async () => {
    const previous = process.env.XDT_DB_TRANSPORT;
    process.env.XDT_DB_TRANSPORT = 'utility-process';
    try {
      const client = await createDbClient({ useInlineWorker: true });
      try {
        await client.exec('CREATE TABLE env_fallback_test (id INTEGER PRIMARY KEY)');
        const rows = await client.query<{ id: number }>('SELECT id FROM env_fallback_test');
        expect(rows).toEqual([]);
      } finally {
        await client.dispose();
      }
    } finally {
      if (previous === undefined) {
        delete process.env.XDT_DB_TRANSPORT;
      } else {
        process.env.XDT_DB_TRANSPORT = previous;
      }
    }
  });
});

it.each(['file', 'inline', 'handle'])('checks the captured member generation inside the %s transaction', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-tx-'));
  const dbPath = path.join(dir, 'members.db');
  const drizzleDir = path.join(dir, 'migrations');
  fs.mkdirSync(drizzleDir);
  const observer = new Database(dbPath);
  let client: DbClient | undefined;
  try {
    const workerScriptPath = mode === 'file' ? await buildDbWorkerBundle(path.join(dir, 'build')) : undefined;
    client = mode === 'handle' ? createDbClientForHandle({ db: observer, drizzle: drizzle(observer, { schema }) })
      : await createDbClient({ dbPath, drizzleDir, workerScriptPath, useInlineWorker: mode === 'inline',
        betterSqliteModulePath: require.resolve('better-sqlite3') });
    await client.query('SELECT 1');
    observer.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, orca_role TEXT);
      CREATE TABLE orca_teams (id TEXT, status TEXT, lead_session_id TEXT);
      INSERT INTO sessions VALUES ('lead','active','desktop',NULL);
      INSERT INTO orca_teams VALUES ('team','active','lead');`);
    const peerKey = 'orca-member:controller:fixture';
    const version = () => memberFenceVersion(observer, peerKey);
    const captured = version();
    observer.prepare('INSERT INTO migration_meta VALUES (?,?)').run(peerKey, 'allow:restored');
    const write = (version: string) => memberWriter.run({ peerKey, version }, () =>
      client!.tx('orca.markMemberRole', { sessionId: 'lead', role: 'lead' }, [], () => {}));
    await expect(write(captured)).rejects.toThrow('Member authority changed');
    expect(observer.prepare('SELECT orca_role FROM sessions').pluck().get()).toBeNull();
    await expect(write(version())).resolves.toMatchObject({ changed: true });
  } finally {
    await client?.dispose();
    observer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['file', 'inline', 'handle'])('rolls back side-chat promotion on lease loss at commit in %s mode', async mode => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-promotion-tx-'));
  const dbPath = path.join(dir, 'promotion.db');
  const drizzleDir = path.join(dir, 'migrations');
  fs.mkdirSync(drizzleDir);
  const observer = new Database(dbPath);
  let client: DbClient | undefined;
  try {
    const workerScriptPath = mode === 'file' ? await buildDbWorkerBundle(path.join(dir, 'build')) : undefined;
    client = mode === 'handle' ? createDbClientForHandle({ db: observer, drizzle: drizzle(observer, { schema }) })
      : await createDbClient({ dbPath, drizzleDir, workerScriptPath, useInlineWorker: mode === 'inline',
        betterSqliteModulePath: require.resolve('better-sqlite3') });
    await client.query('SELECT 1');
    observer.exec(`CREATE TABLE sessions (id TEXT, source TEXT, status TEXT, side_chat_promoted INTEGER, parent_session_id TEXT);
      CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT);
      CREATE TABLE orca_workers (id TEXT, team_id TEXT);
      INSERT INTO sessions VALUES ('lead', 'side-chat', 'active', 0, 'parent');
      INSERT INTO orca_teams VALUES ('team', 'lead');
      INSERT INTO orca_workers VALUES ('worker', 'team');`);
    const args = { sessionId: 'lead', teamId: 'team', workerId: 'worker' };
    const assertCommit = vi.fn(() => undefined);
    assertCommit.mockImplementationOnce(() => undefined);
    if (mode !== 'handle') assertCommit.mockImplementationOnce(() => undefined);
    assertCommit.mockImplementationOnce(() => { throw new Error('Lease expired'); });
    await expect(client.tx('orca.promoteSideChatLead', args, [], assertCommit)).rejects.toThrow(/expired/i);
    expect(observer.prepare('SELECT side_chat_promoted FROM sessions').pluck().get()).toBe(0);
    await expect(client.tx('orca.promoteSideChatLead', args, [], assertCommit)).resolves.toEqual({ parentSessionId: 'parent' });
    expect(observer.prepare('SELECT side_chat_promoted FROM sessions').pluck().get()).toBe(1);
  } finally {
    await client?.dispose();
    observer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtime SQLite corruption containment', () => {
  it.each(['inline', 'file'])('stops posted and queued writes after a separate reader reports damage (%s)', async mode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-scan-corrupt-'));
    const dbPath = path.join(dir, 'synthetic.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    const observer = new Database(dbPath);
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    let client: DbClient | undefined;
    try {
      const notify = vi.fn();
      client = await createDbClient({
        useInlineWorker: mode === 'inline', dbPath, drizzleDir, onCorruption: notify,
        workerScriptPath: mode === 'file' ? await buildDbWorkerBundle(path.join(dir, 'bundle')) : undefined,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      await client.exec('CREATE TABLE committed_log(id INTEGER)');
      const reader = client.maintenanceReader!();
      expect(reader.dbPath).toBe(dbPath);
      observer.exec('BEGIN IMMEDIATE');
      const current = withReplanRpcLimit('first', 1, () => client!.exec('INSERT INTO committed_log VALUES (1)'));
      const start = post.mock.calls.at(-1)?.[0].startState as Int32Array;
      await vi.waitFor(() => expect(Atomics.load(start, 0)).toBe(1));
      const later = Promise.allSettled(Array.from({ length: 128 }, () => client!.exec('INSERT INTO committed_log VALUES (2)')));
      reader.reportCorruption({ code: 'SQLITE_CORRUPT_INDEX', message: 'damaged index' });
      observer.exec('COMMIT');
      await expect(current).resolves.toMatchObject({ changes: 1 });
      for (const result of await later) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'DB_TRANSPORT_NOT_SENT' } });
      }
      expect(observer.prepare('SELECT * FROM committed_log').all()).toEqual([{ id: 1 }]);
      expect(notify).toHaveBeenCalledOnce();
      expect(client.corruptionError).toMatchObject({ code: 'SQLITE_CORRUPT_INDEX' });
      await expect(client.exec('INSERT INTO committed_log VALUES (3)')).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      await client.dispose();
      expect(reader.signal.aborted).toBe(true);
    } finally {
      post.mockRestore();
      observer.close();
      await client?.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('stops the in-process fallback client on damage from the scan process', async () => {
    const db = new Database(':memory:');
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    try {
      const reader = client.maintenanceReader!();
      reader.reportCorruption({ code: 'SQLITE_CORRUPT', message: 'damaged table' });
      await expect(client.exec('CREATE TABLE invalid(id INTEGER)')).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      await client.dispose();
      expect(reader.signal.aborted).toBe(true);
    } finally {
      db.close();
    }
  });

  it.each(['inline', 'file', 'handle'])('isolates a damaged instance and preserves other databases (%s)', async (mode) => {
    const useInlineWorker = mode === 'inline';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-corrupt-'));
    const dbPath = path.join(dir, 'synthetic.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    let client: Awaited<ReturnType<typeof createDbClient>> | undefined;
    let healthy: Awaited<ReturnType<typeof createDbClient>> | undefined;
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      const workerScriptPath = mode === 'file' ? await buildDbWorkerBundle(path.join(dir, 'bundle')) : undefined;
      const notify = vi.fn();
      const handle = mode === 'handle' ? new Database(dbPath) : null;
      client = handle ? createDbClientForHandle({ db: handle, drizzle: drizzle(handle, { schema }),
        dispose: async () => { handle.close(); }, onCorruption: notify }) : await createDbClient({ useInlineWorker, workerScriptPath, dbPath, drizzleDir, onCorruption: notify,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        sqliteVecExtPath: path.join(dir, 'no-vector') });
      await client.exec('CREATE TABLE sessions(id TEXT, status TEXT, working_dir TEXT)');
      const catalogPath = path.join(dir, 'cindy-current.db');
      const otherPath = path.join(dir, 'cindy-other.db');
      const other = new Database(otherPath);
      other.exec('CREATE TABLE sessions(id TEXT, status TEXT, working_dir TEXT)');
      other.close();
      const bytes = fs.readFileSync(otherPath);
      bytes[100] = 0;
      fs.writeFileSync(otherPath, bytes);
      const catalogHandle = mode === 'handle' ? new Database(catalogPath) : null;
      const catalog = catalogHandle ? createDbClientForHandle({ db: catalogHandle, drizzle: drizzle(catalogHandle, { schema }),
        dispose: async () => { catalogHandle.close(); } }) : await createDbClient({ useInlineWorker, workerScriptPath,
        dbPath: catalogPath, drizzleDir, betterSqliteModulePath: require.resolve('better-sqlite3') });
      try {
        await catalog.exec('CREATE TABLE sessions(id TEXT, status TEXT, working_dir TEXT)');
        await expect(catalog.readLocalWorktreeReferences!()).rejects.toMatchObject({ code: 'DB_REFERENCE_SOURCE_CORRUPT' });
        expect(await catalog.queryOne('SELECT 9 AS n')).toEqual({ n: 9 });
        expect(catalog.corruptionError).toBeNull();
      } finally {
        await catalog.dispose();
        fs.rmSync(otherPath, { force: true });
      }
      await damageFixture(client, dbPath);
      if (mode === 'handle') {
        let nativeFailure: unknown;
        expect(() => client!.drizzle.transaction((tx) => {
          try { tx.get(sql`SELECT count(*) AS n FROM damaged`); } catch (error) { nativeFailure = error; }
          return 'must not commit';
        }, { behavior: 'immediate' })).toThrow(expect.objectContaining({ code: 'DB_TRANSPORT_NOT_SENT' }));
        expect(nativeFailure).toMatchObject({ code: 'SQLITE_CORRUPT' });
      } else if (mode === 'file') {
        await expect(client.drizzle.select({ n: sql<number>`count(*)` }).from(sql`damaged`)).rejects.toMatchObject({ code: 'SQLITE_CORRUPT' });
      } else {
        await expect(client.queryOne('SELECT count(*) AS n FROM damaged')).rejects.toMatchObject({ code: 'SQLITE_CORRUPT' });
      }
      const sent = post.mock.calls.length;
      await expect(client.queryOne('SELECT 1 AS n')).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      const drizzleFailure = client.drizzle.select({ n: sql<number>`1` }).from(sql`damaged`);
      await expect(drizzleFailure).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      expect(notify).toHaveBeenCalledOnce();
      await expect(client.exec('CREATE TABLE must_not_exist(id INTEGER)')).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      await expect(client.tx('unsupported', {})).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
      expect(post.mock.calls).toHaveLength(sent);
      healthy = await createDbClient({ useInlineWorker: true });
      expect(await healthy.queryOne('SELECT 42 AS n')).toEqual({ n: 42 });
      await client.dispose();
      await client.dispose();
      expect(await healthy.queryOne('SELECT 43 AS n')).toEqual({ n: 43 });
    } finally {
      post.mockRestore();
      await client?.dispose();
      await healthy?.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

async function damageFixture(client: Pick<DbClient, 'query' | 'queryOne' | 'exec'>, dbPath: string): Promise<void> {
  await client.query('PRAGMA journal_mode = WAL');
  await client.exec('CREATE TABLE damaged(id INTEGER PRIMARY KEY, payload TEXT)');
  await client.exec("WITH RECURSIVE n(x) AS(VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) INSERT INTO damaged SELECT x, printf('%0500d',x) FROM n");
  expect(await client.queryOne('SELECT count(*) AS n FROM damaged')).toEqual({ n: 1000 });
  await expect(client.query('malformed SQL')).rejects.toMatchObject({ code: 'SQLITE_ERROR' });
  expect(await client.queryOne('SELECT 7 AS n')).toEqual({ n: 7 });
  const root = await client.queryOne<{ rootpage: number }>("SELECT rootpage FROM sqlite_master WHERE name='damaged'");
  const page = await client.queryOne<{ page_size: number }>('PRAGMA page_size');
  await client.query('PRAGMA wal_checkpoint(TRUNCATE)');
  await client.exec('PRAGMA shrink_memory');
  const fd = fs.openSync(dbPath, 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0]), 0, 1, (root!.rootpage - 1) * page!.page_size);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}


it.each([1, 128])('does not execute queued/posted writes after corruption (capacity=%s)', async (maxInFlightRpcs) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-corrupt-queue-'));
  const dbPath = path.join(dir, 'synthetic.db');
  const drizzleDir = path.join(dir, 'migrations');
  fs.mkdirSync(drizzleDir);
  const transport = new WorkerThreadTransport({ useInlineWorker: true, dbPath, drizzleDir, maxInFlightRpcs });
  const adapter = {
    query: <T>(sql: string) => transport.send<T[]>('query', { sql }),
    queryOne: <T>(sql: string) => transport.send<T | undefined>('queryOne', { sql }),
    exec: (sql: string) => transport.send<{ changes: number; lastInsertRowid: number }>('exec', { sql }),
  };
  try {
    await adapter.exec('CREATE TABLE committed_log(id INTEGER)');
    await damageFixture(adapter, dbPath);
    const results = await Promise.allSettled([
      adapter.exec('INSERT INTO committed_log VALUES (1)'),
      adapter.queryOne('SELECT count(*) FROM damaged'),
      adapter.exec('CREATE TABLE must_not_exist(id INTEGER)'),
    ]);
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { changes: 1 } });
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'SQLITE_CORRUPT' } });
    expect(results[2]).toMatchObject({ status: 'rejected', reason: { code: 'DB_TRANSPORT_NOT_SENT' } });
    await expect(transport.send('query', { sql: 'SELECT 1' })).rejects.toMatchObject({ code: 'DB_TRANSPORT_NOT_SENT' });
  } finally {
    await transport.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
