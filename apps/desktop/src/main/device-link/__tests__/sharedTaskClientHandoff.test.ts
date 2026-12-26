import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { captureSharedTaskRuntimeHandoff, requireSharedTaskHost, startSharedTaskRuntime, stopSharedTaskRuntime, tryGetSharedTaskHost } from '../sharedTaskRuntime.js';
import { createSharedTaskClientHandoff } from '../sharedTaskClientHandoff.js';

const state = vi.hoisted(() => ({
  generation: 1, db: { client: { query: vi.fn(), exec: vi.fn() }, clientEpoch: 1 },
  list: vi.fn(), get: vi.fn(), logout: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.db }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'alice:' + state.generation, isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'alice', generation: state.generation }),
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: true }), getCurrentUserId: () => 'alice',
  getDeviceId: () => 'desktop', getActiveAuthRealm: () => 'global',
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));
vi.mock('../sharedTaskApi.js', () => ({
  sharedTaskApi: { list: state.list, get: state.get }, captureSharedTaskBoundaryClose: state.logout, forgetSharedTaskList: vi.fn(),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}
function start() {
  const client = { crossAccountConnection: () => ({
    hasServerCapability: () => true, getStatus: () => 'online', getConnectionEpoch: () => 1,
  }) };
  startSharedTaskRuntime({ client: client as never, changed: vi.fn(), revoke: vi.fn() });
}
afterEach(async () => {
  vi.useRealTimers();
  await stopSharedTaskRuntime();
  state.generation = 1;
  vi.resetAllMocks();
});

it.each(['dispose', 'handoff after two rebinds'])('%s waits for a real authority INSERT already admitted by refresh', async mode => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sharing-client-'));
  const sql = new Database(path.join(profile, 'owner.sqlite'));
  const writer = createSqliteExclusiveFileLock(path.join(profile, 'device-link-ownership-alice.lock.db'),
    name => new Database(name, { timeout: 0 }));
  const events: string[] = [];
  const permit = deferred(), entered = deferred();
  try {
    expect(writer.tryAcquire()).toBe(true);
    sql.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, status TEXT, source TEXT); INSERT INTO sessions VALUES('task','Task','active',NULL)");
    sql.exec(fs.readFileSync('drizzle/0114_shared_task_events.sql', 'utf8'));
    const detail = { sharedTaskId: 'share', ownerAccountId: 'alice', hostDeviceId: 'desktop',
      sessionId: 'task', title: 'Task', status: 'active', revision: 1, guests: [] };
    state.list.mockResolvedValueOnce([detail]).mockResolvedValue([]);
    state.get.mockResolvedValue(detail);
    state.db.client.query.mockImplementation(async (query, params = []) => sql.prepare(query).all(...params));
    state.db.client.exec.mockImplementation(async (query, params = []) => {
      entered.resolve();
      await permit.promise;
      const result = sql.prepare(query).run(...params);
      events.push('insert');
      return result;
    });
    start();
    await entered.promise;
    const retire = async () => {
      if (mode === 'dispose') return requireSharedTaskHost().dispose();
      for (let i = 0; i < 2; i++) {
        const previous = requireSharedTaskHost();
        state.generation++;
        expect(requireSharedTaskHost()).not.toBe(previous);
      }
      const client = createSharedTaskClientHandoff({
        captureRuntime: captureSharedTaskRuntimeHandoff,
        identity: () => ({ profile, owner: 'alice', realm: 'global', deviceId: 'desktop', ownerGeneration: state.generation, dbEpoch: 1 }),
        assertCurrent: () => expect(writer.isHeld()).toBe(true), holdsWriter: () => writer.isHeld(),
        async disconnect(check) { check(); events.push('disconnect'); },
        disconnected: () => events.includes('disconnect'),
        releaseWriter(check) { check(); writer.release(); events.push('release'); },
        async resume() { throw Error('unexpected rollback'); },
      });
      await client.transfer(() => {}, async () => {}, async check => { check(); events.push('take'); });
    };
    const closing = retire().then(() => { events.push('done'); });
    await new Promise<void>(resolve => setImmediate(resolve));
    const before = { writer: writer.isHeld(), events: [...events] };
    permit.resolve();
    await closing;
    expect({ before, events }).toEqual({
      before: { writer: true, events: [] },
      events: mode === 'dispose' ? ['insert', 'done'] : ['insert', 'disconnect', 'release', 'take', 'done'],
    });
    expect(sql.prepare('SELECT kind FROM shared_task_events').all()).toEqual([{ kind: 'authority' }]);
    await stopSharedTaskRuntime();
    expect(state.db.client.exec).toHaveBeenCalledTimes(1);
  } finally {
    permit.resolve();
    await stopSharedTaskRuntime();
    writer.release();
    sql.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

it.each(['startup', 'timer'])('waits for %s refresh and admitted work before releasing the connection', async stage => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const permit = deferred(), entered = deferred(), command = deferred(), issued = deferred();
  const events: string[] = [];
  state.db.client.query.mockResolvedValue([]);
  if (stage === 'timer') state.db.client.query.mockResolvedValueOnce([]);
  state.db.client.query.mockImplementationOnce(async () => { entered.resolve(); await permit.promise; return []; });
  state.list.mockResolvedValue([]);
  start();
  if (stage === 'timer') await vi.advanceTimersByTimeAsync(5000);
  await entered.promise;
  let writer = true, disconnected = false;
  const client = createSharedTaskClientHandoff({
    captureRuntime: captureSharedTaskRuntimeHandoff,
    identity: () => ({ profile: 'profile', owner: 'alice', realm: 'global', deviceId: 'desktop', ownerGeneration: 1, dbEpoch: 1 }),
    assertCurrent: () => expect(writer).toBe(true), holdsWriter: () => writer,
    async disconnect(check) { check(); events.push('disconnect'); disconnected = true; },
    disconnected: () => disconnected,
    releaseWriter(check) { check(); events.push('release'); writer = false; },
    async resume() { throw Error('unexpected rollback'); },
  });
  const pending = client.run(async check => { issued.resolve(); await command.promise; check(); });
  await issued.promise;
  const handoff = client.transfer(() => {}, async () => {}, async check => { check(); events.push('lease'); });
  await vi.advanceTimersByTimeAsync(10000);
  expect(tryGetSharedTaskHost()).toBeNull();
  expect(events).toEqual([]);
  command.resolve();
  await expect(pending).rejects.toThrow('stopped');
  await vi.advanceTimersByTimeAsync(5000);
  expect(events).toEqual([]);
  permit.resolve();
  await handoff;
  expect(events).toEqual(['disconnect', 'release', 'lease']);
  expect(state.logout).not.toHaveBeenCalled();
  expect(state.db.client.exec).not.toHaveBeenCalled();
  expect(state.db.client.query).toHaveBeenCalledTimes(stage === 'timer' ? 2 : 1);
});

it('cannot stop the replacement runtime using a previous binding', async () => {
  state.db.client.query.mockResolvedValue([]);
  state.list.mockResolvedValue([]);
  start();
  const previous = captureSharedTaskRuntimeHandoff();
  start();
  const next = requireSharedTaskHost();
  await expect(previous.stopAndDrain()).rejects.toThrow('replaced');
  expect(requireSharedTaskHost()).toBe(next);
});

it('reacquires the restored runtime on a second attempt after lease acquisition failed', async () => {
  state.db.client.query.mockResolvedValue([]);
  state.list.mockResolvedValue([]);
  start();
  const old = requireSharedTaskHost();
  let writer = true, disconnected = false;
  const client = createSharedTaskClientHandoff({
    captureRuntime: captureSharedTaskRuntimeHandoff,
    identity: () => ({ profile: 'profile', owner: 'alice', realm: 'global', deviceId: 'desktop', ownerGeneration: 1, dbEpoch: 1 }),
    assertCurrent: () => expect(writer).toBe(true), holdsWriter: () => writer,
    async disconnect(check) { check(); disconnected = true; },
    disconnected: () => disconnected,
    releaseWriter(check) { check(); writer = false; },
    async resume(check) { check(); writer = true; disconnected = false; start(); },
  });
  const transfer = (available: boolean) => client.transfer(() => {}, async () => {}, async check => {
    check();
    if (!available) throw Error('lease busy');
    return 'ready';
  });
  await expect(transfer(false)).rejects.toThrow('lease busy');
  expect(requireSharedTaskHost()).not.toBe(old);
  await expect(transfer(true)).resolves.toBe('ready');
  expect(tryGetSharedTaskHost()).toBeNull();
  await expect(old.closeLocallyForBoundary()).rejects.toThrow('surrendered');
  expect(state.logout).not.toHaveBeenCalled();
});
