import { PluginCallRecords } from '../../cindy-brain/pluginCallRecordsCore.js';
import type { DbClient } from '../client/DbClient.js';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { runPluginCallTransaction } from '../worker/opHandlers/pluginCallTx.js';

it('serializes competing decisions and never replays on recovery', () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      "CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT DEFAULT 'active',remote_host_id TEXT); INSERT INTO sessions(id) VALUES ('task')",
    );
    db.exec(readFileSync('drizzle/0187_plugin_call_records.sql', 'utf8'));
    const run = (callId: string, action: string, extra = {}) =>
      runPluginCallTransaction(db, {
        sessionId: 'task',
        boot: 'first',
        ghostId: 'instance',
        logicalGhostId: 'plugin',
        pluginName: 'Test',
        toolName: 'run',
        callId,
        action,
        ...extra,
      });
    for (const id of ['a', 'b', 'c', 'd']) run(id, 'register');
    expect(run('a', 'stop', { sessionId: 'wrong' }).changed).toBe(false);
    expect(run('a', 'stop').changed).toBe(true);
    expect(run('a', 'dispatch').changed).toBe(false);
    expect(run('b', 'dispatch').changed).toBe(true);
    expect(run('b', 'stop').changed).toBe(false);
    run('c', 'dispatch');
    run('c', 'accepted', { executionId: 'job-1' });
    run('c', 'sent');
    run('c', 'accepted', { executionId: 'job-2' });
    for (const boot of ['second', 'third']) {
      run('', 'recover', { boot });
      expect(
        db.prepare('SELECT status, execution_id FROM plugin_call_records ORDER BY call_id').raw().all(),
      ).toEqual([
        ['delivery_stopped', null],
        ['sent_receipt_unknown', null],
        ['accepted', 'job-1'],
        ['delivery_failed', null],
      ]);
    }
  } finally {
    db.close();
  }
});

it('checks the original writer again just before a delayed transaction reaches SQLite', async () => {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT DEFAULT 'active',remote_host_id TEXT); INSERT INTO sessions(id) VALUES ('task')");
    db.exec(readFileSync('drizzle/0187_plugin_call_records.sql', 'utf8'));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let generation = 1;
    const client = {
      tx: async (_name: string, raw: unknown, _transfer: unknown, preSend?: () => void) => {
        if ((raw as { action: string }).action === 'dispatch') {
          entered.resolve();
          await release.promise;
        }
        preSend?.();
        return runPluginCallTransaction(db, raw);
      },
      query: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
    } as Pick<DbClient, 'tx' | 'query'>;
    const store = new PluginCallRecords(client, () => {});
    const delivery = await store.register({
      callId: 'old', sessionId: 'task', ghostId: 'art', logicalGhostId: 'art', pluginName: 'Art', toolName: 'draw',
    }, () => {
      if (generation !== 1) throw new Error('writer expired');
    });
    const dispatch = delivery.update('dispatch');
    await entered.promise;
    generation++;
    release.resolve();
    await expect(dispatch).rejects.toThrow('writer expired');
    await expect(delivery.update('delivery_failed')).rejects.toThrow('writer expired');
    expect((await store.list('task', 0)).records[0].status).toBe('waiting_delivery');
    expect((await store.stop({ sessionId: 'task', callId: 'old' })).changed).toBe(true);
  } finally {
    db.close();
  }
});

it('shares a fresh recovery attempt after a startup lock without reissuing failed calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-call-recovery-'));
  const file = join(dir, 'test.db');
  const db = new Database(file, { timeout: 0 });
  const lock = new Database(file);
  try {
    db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT DEFAULT 'active',remote_host_id TEXT); INSERT INTO sessions(id) VALUES ('task')");
    db.exec(readFileSync('drizzle/0187_plugin_call_records.sql', 'utf8'));
    let attempts = 0;
    const client = {
      tx: async (_name: string, body: unknown, _transfer: unknown, preSend?: () => void) => {
        preSend?.();
        if ((body as { action: string }).action === 'recover') attempts++;
        return runPluginCallTransaction(db, body);
      },
      query: async (sql: string, params: unknown[]) => db.prepare(sql).all(...params),
    } as Pick<DbClient, 'tx' | 'query'>;
    const task = { sessionId: 'task', ghostId: 'art', logicalGhostId: 'art', pluginName: 'Art', toolName: 'draw' };
    runPluginCallTransaction(db, { ...task, action: 'register', boot: 'previous', callId: 'old' });
    lock.exec('BEGIN IMMEDIATE');
    const store = new PluginCallRecords(client, () => {});
    await expect(store.register({ ...task, callId: 'blocked' })).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    lock.exec('ROLLBACK');
    const previous = attempts;
    const calls = await Promise.all(['a', 'b'].map(callId => store.register({ ...task, callId })));
    expect(attempts).toBe(previous + 1);
    expect((await store.list('task', 0)).records.map(row => row.callId).sort()).toEqual(['a', 'b', 'old']);
    expect((await store.list('task', 0)).records.find(row => row.callId === 'old')?.errorCode).toBe('HOST_RESTARTED');
    expect((await store.stop({ sessionId: 'task', callId: 'a' })).changed).toBe(true);
    calls.forEach(call => call.release());
  } finally {
    lock.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
