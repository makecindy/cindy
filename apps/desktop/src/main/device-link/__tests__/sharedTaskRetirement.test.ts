import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createSqliteExclusiveFileLock, DeviceLinkOwnershipArbiter } from '../ownership.js';
import { createSharedTaskRetirement } from '../sharedTaskClientHandoff.js';
import { captureSharedTaskRuntimeHandoff, startSharedTaskRuntime, stopSharedTaskRuntime, tryGetSharedTaskHost } from '../sharedTaskRuntime.js';

const state = vi.hoisted(() => ({
  db: { client: { query: vi.fn(), exec: vi.fn() }, clientEpoch: 1 }, logout: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.db }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'alice:1', isAppSessionBoundaryPending: () => false,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'alice', generation: 1 }),
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: true }), getCurrentUserId: () => 'alice',
  getDeviceId: () => 'desktop', getActiveAuthRealm: () => 'global',
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../sharedTaskApi.js', () => ({
  sharedTaskApi: { list: async () => [] }, captureSharedTaskBoundaryClose: state.logout, forgetSharedTaskList: vi.fn(),
}));

const cleanup: Array<() => void> = [];
afterEach(async () => {
  await stopSharedTaskRuntime();
  while (cleanup.length) cleanup.pop()!();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function canAcquire(file: string) {
  const result = execFileSync(process.execPath, ['-e', `
    const db = new (require('better-sqlite3'))(process.argv[1], { timeout: 0 });
    try {
      db.exec('BEGIN EXCLUSIVE');
      process.stdout.write('acquired');
    } catch (error) {
      if (error.code !== 'SQLITE_BUSY') throw error;
      process.stdout.write('busy');
    } finally { db.close(); }
  `, file], { encoding: 'utf8' });
  return result === 'acquired';
}

function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'task-retire-'));
  const file = join(profile, 'device-link-ownership-alice.lock.db');
  const identity = { owner: 'alice', deviceId: 'desktop', realm: 'global' as const, profile, ownerGeneration: 1, dbEpoch: 1 };
  const writer = createSqliteExclusiveFileLock(file, path => new Database(path, { timeout: 0 }));
  const events: string[] = [];
  const getLock = vi.fn(() => writer);
  const arbiter = new DeviceLinkOwnershipArbiter({ getLock,
    onAcquire: () => events.push('owner'), onDemote: () => events.push('demote') });
  arbiter.start();
  cleanup.push(() => {
    if (arbiter.isOwner()) void arbiter.stop();
    writer.release();
    rmSync(profile, { recursive: true, force: true });
  });
  let stopped = false;
  const runtime = {
    async stopAndDrain() { events.push('stop'); stopped = true; },
    assertStopped() { if (!stopped) throw Error('runtime active'); },
  };
  let disconnected = false;
  const ports = {
    identity: () => identity,
    assertCurrent() { if (!writer.isHeld()) throw Error('writer lost'); },
    captureRuntime: () => runtime,
    async disconnect(check: () => void) { check(); events.push('disconnect'); disconnected = true; },
    disconnected: () => disconnected,
  };
  const guard = () => { if (identity.profile !== profile) throw Error('profile changed'); };
  const preflight = async () => { guard(); ports.assertCurrent(); events.push('preflight'); };
  const client = createSharedTaskRetirement(arbiter, ports);
  const retire = () => client.retire(guard, preflight);
  return { file, identity, events, getLock, arbiter, writer, runtime, ports, guard, preflight, client, retire };
}

it('retains the physical writer through runtime, admitted commands and transport confirmation', async () => {
  const f = fixture();
  const db = new Database(join(f.identity.profile, 'owner.sqlite'));
  cleanup.push(() => db.close());
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, status TEXT, source TEXT)");
  db.exec(readFileSync('drizzle/0114_shared_task_events.sql', 'utf8'));
  const entered = Promise.withResolvers<void>(), refresh = Promise.withResolvers<void>();
  state.db.client.query.mockImplementation(async (query, params = []) => {
    entered.resolve();
    await refresh.promise;
    return db.prepare(query).all(...params);
  });
  const client = { crossAccountConnection: () => ({
    hasServerCapability: () => true, getStatus: () => 'online', getConnectionEpoch: () => 1,
  }) };
  startSharedTaskRuntime({ client: client as never, changed: vi.fn(), revoke: vi.fn() });
  await entered.promise;
  f.ports.captureRuntime = captureSharedTaskRuntimeHandoff;
  const retiring = createSharedTaskRetirement(f.arbiter, f.ports);
  const command = Promise.withResolvers<void>(), close = Promise.withResolvers<void>();
  const disconnect = f.ports.disconnect;
  f.ports.disconnect = async check => { f.events.push('closing'); await close.promise; await disconnect(check); };
  const admitted = f.client.run(async check => { check(); await command.promise; f.events.push('done'); });
  const transfer = retiring.retire(f.guard, f.preflight);
  await expect(retiring.retire(f.guard, f.preflight)).rejects.toThrow('progress');
  await new Promise(resolve => setImmediate(resolve));
  const quit = f.arbiter.stop();
  f.arbiter.start();
  f.arbiter.tick();
  const draining = [!!tryGetSharedTaskHost(), f.arbiter.isOwner(), canAcquire(f.file), ...f.events];
  refresh.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const waiting = [...f.events];
  command.resolve();
  await admitted;
  await new Promise(resolve => setImmediate(resolve));
  const closing = [canAcquire(f.file), ...f.events];
  close.resolve();
  const proof = await transfer;
  await quit;
  expect(draining).toEqual([false, false, false, 'owner', 'preflight']);
  expect(waiting).toEqual(['owner', 'preflight']);
  expect(closing).toEqual([false, 'owner', 'preflight', 'done', 'preflight', 'closing']);
  expect(f.events.at(-1)).toBe('disconnect');
  expect(proof).toMatchObject({ original: f.identity, drained: true, disconnected: true, writerReleased: true });
  proof.assertSurrendered();
  f.arbiter.start();
  f.arbiter.tick();
  expect(canAcquire(f.file)).toBe(true);
  expect(state.logout).not.toHaveBeenCalled();
  f.identity.dbEpoch++;
  expect(proof.assertSurrendered).toThrow('identity');
});

it('leaves the original client running only when the first preflight fails', async () => {
  const f = fixture();
  await expect(f.client.retire(f.guard, async () => { throw Error('vault'); })).rejects.toThrow('vault');
  expect(await f.client.run(async check => { check(); return f.arbiter.isOwner(); })).toBe(true);
  expect(f.events).toEqual(['owner']);
  await f.retire();
  await expect(f.client.run(async check => check())).rejects.toThrow();
});

it.each(['drain', 'preflight', 'binding', 'connection', 'writer', 'generation', 'release'])(
  'never releases early or resumes after irreversible %s failure', async fault => {
    const f = fixture();
    const disconnect = f.ports.disconnect;
    if (fault === 'drain') {
      const stop = f.runtime.stopAndDrain;
      f.runtime.stopAndDrain = async () => { await stop(); throw Error('drain'); };
    }
    f.ports.disconnect = async check => {
      if (fault === 'connection') return;
      await disconnect(check);
      if (fault === 'binding') f.runtime.assertStopped = () => { throw Error('binding'); };
      if (fault === 'generation') f.identity.ownerGeneration++;
      if (fault === 'writer') f.getLock.mockReturnValue(createSqliteExclusiveFileLock(f.file));
      if (fault === 'release') vi.spyOn(f.writer, 'release').mockImplementationOnce(() => f.events.push('blocked'));
    };
    let checks = 0;
    await expect(f.client.retire(f.guard, async () => {
      await f.preflight();
      if (++checks === 2 && fault === 'preflight') throw Error('changed');
    })).rejects.toThrow();
    expect(f.writer.isHeld()).toBe(true);
    expect(f.arbiter.isOwner()).toBe(false);
    f.arbiter.start();
    f.arbiter.tick();
    expect(f.arbiter.isOwner()).toBe(false);
    await expect(f.arbiter.stop()).rejects.toThrow();
    expect(f.writer.isHeld()).toBe(true);
    expect(f.events).not.toContain('demote');
    if (fault === 'drain' || fault === 'preflight') expect(f.events).not.toContain('disconnect');
    await expect(f.retire()).rejects.toThrow();
    await expect(f.client.run(async check => check())).rejects.toThrow();
  },
);

it('cannot certify a failed pending command or release under a replacement acquisition', async () => {
  const f = fixture();
  const command = Promise.withResolvers<void>();
  const pending = f.client.run(async check => { check(); await command.promise; throw Error('unsettled'); });
  const closing = f.retire();
  await new Promise(resolve => setImmediate(resolve));
  command.resolve();
  await expect(pending).rejects.toThrow('unsettled');
  await expect(closing).rejects.toThrow('unsettled');
  expect(f.writer.isHeld()).toBe(true);
  const other = fixture();
  await other.arbiter.stop();
  other.arbiter.start();
  await expect(other.retire()).rejects.toThrow();
  expect(other.events).toEqual(['owner', 'demote', 'owner']);
  expect(other.writer.isHeld()).toBe(true);
});

it('waits for runtime drain and fences another handle captured in the same tenure', async () => {
  const f = fixture();
  const other = createSharedTaskRetirement(f.arbiter, f.ports);
  const runtime = Promise.withResolvers<void>();
  const stop = f.runtime.stopAndDrain;
  f.runtime.stopAndDrain = async () => { await stop(); await runtime.promise; };
  const retired = f.retire();
  await new Promise(resolve => setImmediate(resolve));
  const before = [...f.events];
  const stale = other.run(async check => { check(); return 'unexpected'; });
  runtime.resolve();
  await expect(stale).rejects.toThrow();
  expect(before).toEqual(['owner', 'preflight', 'stop']);
  const proof = await retired;
  expect(Object.isFrozen(proof.original)).toBe(true);
  expect(Object.isFrozen(proof)).toBe(true);
});

it('refuses a stale binding when assembling proof after release', async () => {
  const f = fixture();
  const release = f.writer.release;
  vi.spyOn(f.writer, 'release').mockImplementationOnce(() => {
    release();
    f.runtime.assertStopped = () => { throw Error('replacement'); };
  });
  await expect(f.retire()).rejects.toThrow('replacement');
  expect(f.writer.isHeld()).toBe(false);
  f.arbiter.start();
  expect(f.arbiter.isOwner()).toBe(false);
});
