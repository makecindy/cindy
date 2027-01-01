import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RpcRequest, RpcResponse, WorkerMessage } from '../client/DbTransport.js';
import { tx } from '../worker/opHandlers/tx.js';
import { finishWriteTiming, SLOW_WRITE_MS, startWriteTiming } from '../worker/slowWriteTiming.js';
import { buildDbWorkerBundle, createMigratedSmokeDb } from './dbWorkerTestUtils.js';

const SECRET = 'private message body';

describe('slow write timing', () => {
  let dir: string;
  let db: Database.Database;
  let other: Database.Database;
  const probeError = vi.fn();

  beforeEach(() => {
    probeError.mockReset();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-write-'));
    const file = path.join(dir, 'app.db');
    db = new Database(file, { timeout: 60 });
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT DEFAULT 'active', sdk_session_id TEXT, cleared_at INTEGER,
        list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
      INSERT INTO sessions (id, list_message_count) VALUES ('s', 0);
    `);
    db.pragma('wal_checkpoint(TRUNCATE)');
    other = new Database(file, { timeout: 0 });
  });

  afterEach(() => {
    other.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const insert = (id: string, extra: object = {}) => tx(db, {
    name: 'message.insert',
    args: { id, clientId: id, sessionId: 's', role: 'user', content: SECRET, createdAt: 1, ...extra },
  });
  const finish = (slowMs = 0) => finishWriteTiming(db, probeError, slowMs);

  it('attributes a wait for another connection to the write lock and still fails the same way', () => {
    other.exec('BEGIN IMMEDIATE');
    startWriteTiming();
    expect(() => insert('blocked')).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
    other.exec('ROLLBACK');
    const blocked = finish()!;
    expect(blocked.contentChars).toBe(SECRET.length);
    expect(blocked.lockMs).toBeGreaterThanOrEqual(50);
    expect(blocked).not.toHaveProperty('statementsMs');
    expect(blocked).not.toHaveProperty('commitMs');

    startWriteTiming();
    insert('free');
    expect(finish()).toMatchObject({
      lockMs: expect.any(Number),
      statementsMs: expect.any(Number),
      commitMs: expect.any(Number),
    });
  });

  it('keeps answering rejected inserts while another connection holds the write lock', () => {
    insert('spoken');
    insert('staged', { publication: 'stage' });
    other.exec('BEGIN IMMEDIATE');
    try {
      expect(() => insert('opening', { requireNoUserMessage: true }))
        .toThrow(expect.objectContaining({ code: 'MESSAGE_USER_ALREADY_SPOKE' }));
      expect(insert('staged', {
        publication: 'publish', publicationGuard: { sdkSessionId: 'replaced', clearedAt: null },
      })).toEqual({ changes: 0 });
    } finally {
      other.exec('ROLLBACK');
    }
  });

  it.each([
    { route: 'inside another transaction', write: () => db.transaction(() => insert('nested'))() },
    { route: 'as an opening message', write: () => insert('opening', { requireNoUserMessage: true }) },
    { route: 'when publishing a staged message', write: () => insert('staged', { publication: 'publish' }), staged: true },
  ])('keeps the message length but claims no phases $route', ({ write, staged }) => {
    if (staged) insert('staged', { publication: 'stage' });
    startWriteTiming();
    expect(write()).toEqual({ changes: 1 });
    const timing = finish()!;
    expect(timing.contentChars).toBe(SECRET.length);
    for (const phase of ['lockMs', 'statementsMs', 'commitMs']) expect(timing).not.toHaveProperty(phase);
  });

  it('shows whether the commit also moved the write-ahead log into the main file', () => {
    startWriteTiming();
    insert('plain');
    const plain = finish()!;
    expect(plain.walPages).toBeGreaterThan(0);
    expect(plain.walCheckpointedPages).toBe(0);

    db.pragma('wal_autocheckpoint = 1');
    startWriteTiming();
    insert('checkpointing');
    const checkpointing = finish()!;
    expect(checkpointing.walPages).toBeGreaterThan(plain.walPages!);
    expect(checkpointing.walCheckpointedPages).toBe(checkpointing.walPages);
  });

  it('hands a failed log probe to its owner without losing the other numbers', () => {
    const failure = Object.assign(new Error('probe failed'), { code: 'SQLITE_IOERR' });
    startWriteTiming();
    insert('probed');
    const pragma = vi.spyOn(db, 'pragma').mockImplementation(() => { throw failure; });
    const timing = finish()!;
    pragma.mockRestore();
    expect(probeError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(timing).toMatchObject({ commitMs: expect.any(Number) });
    expect(timing).not.toHaveProperty('walPages');
  });

  it.each([
    { runtime: 'measures one thread', read: () => ({ user: 4_000, system: 1_400 }), cpuMs: 5 },
    { runtime: 'cannot measure one thread', read: undefined, cpuMs: undefined },
  ])('stores the message and reports CPU time only when the runtime $runtime', ({ read, cpuMs }) => {
    const original = Object.getOwnPropertyDescriptor(process, 'threadCpuUsage');
    Object.defineProperty(process, 'threadCpuUsage', { configurable: true, writable: true, value: read });
    try {
      startWriteTiming();
      expect(insert('stored')).toEqual({ changes: 1 });
      const timing = finish()!;
      expect(timing.cpuMs).toBe(cpuMs);
      expect(timing.commitMs).toEqual(expect.any(Number));
    } finally {
      if (original) Object.defineProperty(process, 'threadCpuUsage', original);
      else Reflect.deleteProperty(process, 'threadCpuUsage');
    }
  });

  it('reports numbers only, and nothing for writes that are not slow', () => {
    startWriteTiming();
    insert('fast');
    expect(finish(SLOW_WRITE_MS)).toBeUndefined();
    expect(finish()).toBeUndefined();

    startWriteTiming();
    insert('numbers');
    expect(Object.values(finish()!).every(Number.isFinite)).toBe(true);
  });

  it('returns the lock wait from the real database thread', async () => {
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'worker.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    createMigratedSmokeDb(dbPath);
    const holder = new Database(dbPath);
    holder.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
    `);
    const worker = new Worker(await buildDbWorkerBundle(path.join(dir, 'build')), {
      workerData: { userId: 'u', dbPath, drizzleDir, betterSqliteModulePath: require.resolve('better-sqlite3') },
    });
    const request = (req: RpcRequest) => new Promise<RpcResponse>((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (message: WorkerMessage) => {
        if ('id' in message && message.id === req.id) resolve(message);
      });
      worker.postMessage(req);
    });
    try {
      await request({ id: 1, op: 'query', args: { sql: 'SELECT 1' } });
      holder.exec('BEGIN IMMEDIATE');
      const startState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const write = request({
        id: 2, op: 'tx', startState,
        args: { name: 'message.insert', args: { id: 'm', clientId: 'm', sessionId: 's', role: 'user', content: SECRET, createdAt: 1 } },
      });
      await vi.waitFor(() => expect(Atomics.load(startState, 0)).toBe(1), { timeout: 10_000, interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, SLOW_WRITE_MS + 50));
      holder.exec('ROLLBACK');
      const reply = await write;
      expect(reply).toMatchObject({ ok: true, result: { changes: 1 } });
      expect(reply.timing?.slowWrite).toMatchObject({
        contentChars: SECRET.length, commitMs: expect.any(Number), walPages: expect.any(Number),
      });
      expect(reply.timing!.slowWrite!.lockMs).toBeGreaterThan(SLOW_WRITE_MS / 2);
    } finally {
      await worker.terminate();
      holder.close();
    }
  });
});
