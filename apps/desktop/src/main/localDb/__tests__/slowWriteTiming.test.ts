import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RpcRequest, RpcResponse, WorkerMessage } from '../client/DbTransport.js';
import { tx } from '../worker/opHandlers/tx.js';
import { finishWriteTiming, SLOW_WRITE_MS, startWriteTiming, type WriteProbe } from '../worker/slowWriteTiming.js';
import { buildDbWorkerBundle, createMigratedSmokeDb } from './dbWorkerTestUtils.js';

const SECRET = 'private message body';
const TABLES = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT DEFAULT 'active', sdk_session_id TEXT, cleared_at INTEGER,
    list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
  CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
    tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
  INSERT INTO sessions (id, list_message_count) VALUES ('s', 0);
`;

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
    db.exec(TABLES);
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
  let probe: WriteProbe;
  const start = () => { probe = startWriteTiming(); };
  const finish = (slowMs = 0) => finishWriteTiming(probe, db, probeError, slowMs);

  it('attributes a wait for another connection to the write lock and still fails the same way', () => {
    other.exec('BEGIN IMMEDIATE');
    start();
    expect(() => insert('blocked')).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
    other.exec('ROLLBACK');
    const blocked = finish()!;
    expect(blocked.contentChars).toBe(SECRET.length);
    expect(blocked.lockMs).toBeGreaterThanOrEqual(50);
    expect(blocked).not.toHaveProperty('statementsMs');
    expect(blocked).not.toHaveProperty('commitMs');

    start();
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
    start();
    expect(write()).toEqual({ changes: 1 });
    const timing = finish()!;
    expect(timing.contentChars).toBe(SECRET.length);
    for (const phase of ['lockMs', 'statementsMs', 'commitMs']) expect(timing).not.toHaveProperty(phase);
  });

  it('shows whether the commit also moved the write-ahead log into the main file', () => {
    start();
    insert('plain');
    const plain = finish()!;
    expect(plain.walPages).toBeGreaterThan(0);
    expect(plain.walCheckpointedPages).toBe(0);

    db.pragma('wal_autocheckpoint = 1');
    start();
    insert('checkpointing');
    const checkpointing = finish()!;
    expect(checkpointing.walPages).toBeGreaterThan(plain.walPages!);
    expect(checkpointing.walCheckpointedPages).toBe(checkpointing.walPages);
  });

  it('hands a failed log probe to its owner without losing the other numbers', () => {
    const failure = Object.assign(new Error('probe failed'), { code: 'SQLITE_IOERR' });
    start();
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
      start();
      expect(insert('stored')).toEqual({ changes: 1 });
      const timing = finish()!;
      expect(timing.cpuMs).toBe(cpuMs);
      expect(timing.commitMs).toEqual(expect.any(Number));
    } finally {
      if (original) Object.defineProperty(process, 'threadCpuUsage', original);
      else Reflect.deleteProperty(process, 'threadCpuUsage');
    }
  });

  it('reports numbers only, and only once a write reaches the slow limit', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      start();
      insert('timed');
      now.mockReturnValue(SLOW_WRITE_MS - 1);
      expect(finishWriteTiming(probe, db, probeError)).toBeUndefined();
      now.mockReturnValue(SLOW_WRITE_MS);
      expect(Object.values(finishWriteTiming(probe, db, probeError)!).every(Number.isFinite)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['first', 'last'])('hands a failed %s CPU reading to its owner once and keeps the other numbers', (reading) => {
    const failure = new Error('cpu failed');
    const original = Object.getOwnPropertyDescriptor(process, 'threadCpuUsage');
    Object.defineProperty(process, 'threadCpuUsage', { configurable: true, writable: true,
      value: (since?: NodeJS.CpuUsage) => {
        if ((reading === 'first') === (since === undefined)) throw failure;
        return { user: 0, system: 0 };
      } });
    try {
      start();
      insert('measured');
      const timing = finish()!;
      expect(probeError).toHaveBeenCalledExactlyOnceWith(failure);
      expect(timing).toMatchObject({ commitMs: expect.any(Number), walPages: expect.any(Number) });
      expect(timing).not.toHaveProperty('cpuMs');
    } finally {
      if (original) Object.defineProperty(process, 'threadCpuUsage', original);
      else Reflect.deleteProperty(process, 'threadCpuUsage');
    }
  });

  it('keeps one write\'s numbers when another request finishes first', () => {
    const earlier = startWriteTiming();
    start();
    expect(finishWriteTiming(earlier, db, probeError, 0)).not.toHaveProperty('contentChars');
    insert('later');
    expect(finish()).toMatchObject({ contentChars: SECRET.length, commitMs: expect.any(Number) });
  });
});

describe('slow write timing on the real database thread', () => {
  const CASE_TIMEOUT_MS = 30_000;
  let root: string;
  let bundle: string;
  let worker: Worker | undefined;
  let holder: Database.Database | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-write-worker-'));
    bundle = await buildDbWorkerBundle(path.join(root, 'build'));
  }, 60_000);

  afterEach(async () => {
    await worker?.terminate();
    worker = undefined;
    holder?.close();
    holder = undefined;
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  async function open(fault?: string) {
    const dir = fs.mkdtempSync(path.join(root, 'case-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'worker.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    createMigratedSmokeDb(dbPath);
    holder = new Database(dbPath);
    holder.exec(TABLES);
    let betterSqliteModulePath = require.resolve('better-sqlite3');
    if (fault !== undefined) {
      const faulty = path.join(dir, 'faulty.cjs');
      fs.writeFileSync(faulty, `
        const Database = require(${JSON.stringify(betterSqliteModulePath)});
        const now = performance.now.bind(performance);
        let skew = 0;
        performance.now = () => now() + (skew += ${SLOW_WRITE_MS});
        ${fault}
        module.exports = Database;
      `);
      betterSqliteModulePath = faulty;
    }
    const thread = new Worker(bundle, { workerData: { userId: 'u', dbPath, drizzleDir, betterSqliteModulePath } });
    worker = thread;
    const request = (req: RpcRequest) => new Promise<RpcResponse>((resolve, reject) => {
      thread.once('error', reject);
      thread.on('message', (message: WorkerMessage) => {
        if ('id' in message && message.id === req.id) resolve(message);
      });
      thread.postMessage(req);
    });
    const insert = (id: number, extra: object = {}, startState?: Int32Array) => request({
      id, op: 'tx', startState,
      args: { name: 'message.insert', args: {
        id: `m${id}`, clientId: `m${id}`, sessionId: 's', role: 'user', content: SECRET, createdAt: 1, ...extra,
      } },
    });
    await request({ id: 1, op: 'query', args: { sql: 'SELECT 1' } });
    return { holder, insert };
  }

  it('returns the lock wait', async () => {
    const { holder: blocker, insert } = await open();
    blocker.exec('BEGIN IMMEDIATE');
    const startState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const write = insert(2, {}, startState);
    await vi.waitFor(() => expect(Atomics.load(startState, 0)).toBe(1), { timeout: 10_000, interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, SLOW_WRITE_MS + 50));
    blocker.exec('ROLLBACK');
    const reply = await write;
    expect(reply).toMatchObject({ ok: true, result: { changes: 1 } });
    expect(reply.timing?.slowWrite).toMatchObject({
      contentChars: SECRET.length, commitMs: expect.any(Number), walPages: expect.any(Number),
    });
    expect(reply.timing!.slowWrite!.lockMs).toBeGreaterThan(SLOW_WRITE_MS / 2);
  }, CASE_TIMEOUT_MS);

  const CPU = 'process.threadCpuUsage = (since) => {';
  const FAULTS = [
    { fault: 'nothing', code: `${CPU} return { user: 1000, system: 0 }; };`, lost: [] as string[] },
    { fault: 'the first CPU reading', code: `${CPU} if (!since) throw new Error('cpu'); return since; };`, lost: ['cpuMs'] },
    { fault: 'the last CPU reading', code: `${CPU} if (since) throw new Error('cpu'); return { user: 0, system: 0 }; };`, lost: ['cpuMs'] },
    {
      fault: 'reporting a failed log probe',
      code: `${CPU} return { user: 1000, system: 0 }; };
        const pragma = Database.prototype.pragma;
        Database.prototype.pragma = function (sql, ...rest) {
          if (/NOOP/.test(sql)) throw new Error('probe');
          return pragma.call(this, sql, ...rest);
        };
        const { parentPort } = require('node:worker_threads');
        const post = parentPort.postMessage.bind(parentPort);
        parentPort.postMessage = (message, ...rest) => {
          if (message.payload?.payload?.event === 'dbWorker.slowWriteProbe.failed') throw new Error('report');
          return post(message, ...rest);
        };`,
      lost: ['walPages', 'walCheckpointedPages'],
    },
  ];
  const MEASURED = ['cpuMs', 'walPages', 'walCheckpointedPages'];

  it.each(FAULTS)('answers a saved write normally when $fault fails', async ({ code, lost }) => {
    const { holder: reader, insert } = await open(code);
    const { timing, ...reply } = await insert(2);
    expect(reply).toEqual({ id: 2, ok: true, result: { changes: 1 } });
    expect(reader.prepare('SELECT id FROM messages').pluck().all()).toEqual(['m2']);
    expect(timing).toMatchObject({
      startedAt: expect.any(Number), finishedAt: expect.any(Number),
      slowWrite: {
        contentChars: SECRET.length,
        lockMs: expect.any(Number), statementsMs: expect.any(Number), commitMs: expect.any(Number),
      },
    });
    expect(MEASURED.filter(field => !(field in timing!.slowWrite!))).toEqual(lost);
  }, CASE_TIMEOUT_MS);

  it.each(FAULTS)('answers a rejected write with its own error when $fault fails', async ({ code, lost }) => {
    const { holder: reader, insert } = await open(code);
    reader.exec("INSERT INTO messages (id, session_id, role) VALUES ('spoken', 's', 'user')");
    const { timing, ...reply } = await insert(2, { requireNoUserMessage: true });
    expect(reply).toMatchObject({ id: 2, ok: false, error: { code: 'MESSAGE_USER_ALREADY_SPOKE' } });
    expect(reader.prepare('SELECT id FROM messages').pluck().all()).toEqual(['spoken']);
    expect(timing).toMatchObject({
      startedAt: expect.any(Number), finishedAt: expect.any(Number), slowWrite: { contentChars: SECRET.length },
    });
    expect(MEASURED.filter(field => !(field in timing!.slowWrite!))).toEqual(lost);
  }, CASE_TIMEOUT_MS);
});
