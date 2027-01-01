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
import type { DbClient } from '../DbClient.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';
import { createWorkerDatabase } from '../../worker/runtime.js';

import { memberFenceVersion, memberWriter } from '../../../device-link/memberWriteFence.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../current.js';
import { cancelPendingAsyncAskUserByRequestId } from '../../staleAsyncAskUserReconcile.js';
import { writeMessageContentRow } from '../../messageMutations.js';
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

it.each(['file', 'inline', 'handle'])('lowercases Unicode project paths in the %s database', async mode => {
  const query = 'SELECT cindy_unicode_lower(?) AS path';
  const db = mode === 'file'
    ? createWorkerDatabase(Database, {}, { postLog: vi.fn(), postVecStatus: vi.fn() })
    : mode === 'handle' ? new Database(':memory:') : undefined;
  const client = mode === 'inline' ? await createDbClient({ useInlineWorker: true })
    : mode === 'handle' && db ? createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }) : undefined;
  try {
    const row = client ? await client.queryOne(query, ['C:/École']) : db!.prepare(query).get('C:/École');
    expect(row).toEqual({ path: 'c:/école' });
  } finally {
    await client?.dispose();
    db?.close();
  }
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

describe('async question restart', () => {
  it.each(['missing', 'live', 'committed', 'answered', 'rewound', 'switched', 'disposed', 'reinstalled'])('reconciles only the cancelled request after %s', async scenario => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-restart-'));
    const dbPath = path.join(dir, 'owner.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    const db = new Database(dbPath);
    const client = await createDbClient({ dbPath, drizzleDir, useInlineWorker: true, userId: 'owner' });
    const other = await createDbClient({ useInlineWorker: true, userId: 'other' });
    setCurrentDbClient(client, 'owner');
    const post = Worker.prototype.postMessage;
    const spy = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      await client.query('SELECT 1');
      const schemaSql = `CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT,
        content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER)`;
      db.exec(schemaSql);
      db.exec(`CREATE TABLE edits(id TEXT);
        CREATE TRIGGER record_edit AFTER UPDATE ON messages BEGIN INSERT INTO edits VALUES (NEW.id); END`);
      await other.exec(schemaSql);
      if (scenario === 'reinstalled') {
        const view = client.drizzleWithPreSend!;
        client.drizzleWithPreSend = check => view(() => {
          setCurrentDbClient(other, 'other');
          setCurrentDbClient(client, 'owner');
          check();
        });
      }
      const insert = "INSERT INTO messages (id,client_id,session_id,role,content) VALUES (?,?,?,'ask_user',?)";
      for (const id of ['A', 'B', 'C', 'D']) {
        const content = JSON.stringify({ requestId: id === 'D' ? 'A' : id, delivery: id === 'C' ? 'blocking' : 'async', status: 'pending' });
        db.prepare(insert).run(id, id, id === 'D' ? 's2' : 's1', content);
        if (id === 'A') await other.exec(insert, [id, id, 's1', content]);
      }
      let sent = 0;
      let closing: Promise<void> | undefined;
      spy.mockImplementation(function (this: Worker, msg, transfer) {
        if (/^update "messages"/i.test(msg.args?.sql) && ++sent === 1) {
          if (scenario === 'committed') db.prepare(msg.args.sql).all(...msg.args.params);
          if (scenario === 'answered') db.exec(`UPDATE messages SET content=json_set(content,'$.status','answered','$.answers.q','yes') WHERE id='A'`);
          if (scenario === 'rewound') db.exec("UPDATE messages SET rewind_at=1 WHERE id='A'");
          this.once('exit', () => {
            if (scenario === 'switched') setCurrentDbClient(other, 'other');
            if (scenario === 'disposed') closing = client.dispose();
          });
          void this.terminate();
          return;
        }
        post.call(this, msg, transfer);
      });
      const write = scenario === 'live'
        ? writeMessageContentRow(client, 's1', 'A', { requestId: 'A', delivery: 'async', status: 'cancelled', withdrawalReason: 'done' },
          { text: '', acceptedAt: 123 })
        : cancelPendingAsyncAskUserByRequestId(client, 's1', 'A', 123);
      const stopped = scenario === 'switched' || scenario === 'disposed' || scenario === 'reinstalled';
      if (stopped) await expect(write).rejects.toThrow();
      else await write;
      await closing;
      expect(sent).toBe(stopped ? 1 : 2);
      expect(db.prepare('SELECT id FROM edits').pluck().all()).toEqual(stopped ? [] : ['A']);
      const read = (id: string) => JSON.parse(db.prepare('SELECT content FROM messages WHERE id=?').pluck().get(id) as string);
      expect(read('A').status).toBe(stopped || scenario === 'rewound' ? 'pending' : scenario === 'answered' ? 'answered' : 'cancelled');
      if (scenario === 'answered') expect(read('A').answers.q).toBe('yes');
      if (scenario === 'live') expect(read('A').withdrawalReason).toBe('done');
      expect(['B', 'C', 'D'].map(id => read(id).status)).toEqual(['pending', 'pending', 'pending']);
      expect(await other.queryOne("SELECT json_extract(content,'$.status') AS status FROM messages")).toEqual({ status: 'pending' });
      if (!stopped) {
        await client.exec("UPDATE messages SET content=json_set(content,'$.status','answered') WHERE id IN ('B','C')");
        expect(['B', 'C'].map(id => read(id).status)).toEqual(['answered', 'answered']);
      }
    } finally {
      spy.mockRestore();
      clearCurrentDbClient();
      await Promise.all([client.dispose(), other.dispose()]);
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('requests after the database worker exits for good', () => {
  const settled = async (request: PromiseLike<unknown>) => Promise.race([
    Promise.resolve(request).then(() => 'resolved', (error: unknown) => error),
    new Promise((resolve) => { setImmediate(() => setImmediate(resolve, 'still waiting')); }),
  ]);
  const notSent = expect.objectContaining({ code: 'DB_TRANSPORT_NOT_SENT', message: 'db worker has exited' });

  it('keeps drizzle working after the automatic restart, then refuses reads, writes and shutdown messages at once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-exited-'));
    const dbPath = path.join(dir, 'owner.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    const db = new Database(dbPath);
    const spy = vi.spyOn(Worker.prototype, 'postMessage');
    const client = await createDbClient({ dbPath, drizzleDir, useInlineWorker: true, userId: 'owner' });
    const read = () => client.drizzle.select({ id: schema.sessions.id }).from(schema.sessions);
    const write = () => client.drizzle.update(schema.sessions).set({ title: 'changed' });
    const exitWorker = async () => {
      await client.query('SELECT 1');
      const worker = spy.mock.contexts.at(-1) as Worker;
      const exited = new Promise((resolve) => { worker.once('exit', resolve); });
      await worker.terminate();
      await exited;
      return worker;
    };
    try {
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at INTEGER); INSERT INTO sessions VALUES ('s1', 'original', 1)");
      const first = await exitWorker();
      await expect(read()).resolves.toEqual([{ id: 's1' }]);
      expect(await exitWorker()).not.toBe(first);

      const posted = spy.mock.calls.length;
      expect(await settled(read())).toEqual(notSent);
      expect(await settled(write())).toEqual(notSent);
      await expect(client.query('SELECT 1')).rejects.toThrow('auto-restart is exhausted');
      await client.dispose();
      expect(spy.mock.calls).toHaveLength(posted);
      expect(db.prepare('SELECT title FROM sessions').pluck().get()).toBe('original');
    } finally {
      spy.mockRestore();
      await client.dispose();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['exit', 'error'])('keeps a delivered write unconfirmed and refuses only later requests (%s)', async (ending) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-delivered-'));
    const workerScriptPath = path.join(dir, 'worker.cjs');
    fs.writeFileSync(workerScriptPath, `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (req) => {
  if (req.op !== 'run') return;
  if (${ending === 'exit'}) process.exit(1);
  throw new Error('worker crashed');
});`);
    const client = await createDbClient({ workerScriptPath });
    const write = () => client.drizzle.update(schema.sessions).set({ title: 'changed' });
    try {
      for (let generation = 0; generation < 2; generation += 1) {
        await expect(write()).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
      }
      expect(await settled(write())).toEqual(notSent);
    } finally {
      await client.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
