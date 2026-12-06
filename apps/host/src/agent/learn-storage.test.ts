/*
 * Host storage ports, with the shared run store and the native SQLite client.
 * Tier: Host regression. Boundaries are crossed explicitly while fs or SQL is
 * suspended on a promise, including an A → B → A account-generation change.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { bindLearnInvocationGrantConsumer } from '../../../desktop/src/main/learn-host/invocationGrant.js';
import type { LearnRunPublic } from '../../../desktop/src/shared/learnTypes.js';
import { captureHostLearnStorage, createHostLearnStorage } from './learn-storage.js';
import { holdError } from './profile-hold.js';

const storedRun: LearnRunPublic = {
  runId: 'e1a899ec-159c-4b3c-a2ec-ae13a306f987',
  status: 'collecting', sourceKind: 'freetext', dataOwnerId: 'A', input: 'Release workflow',
  usedSessionEvidence: false, createdAt: 1, updatedAt: 1,
};

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-learn-'));
  const raw = new Database(':memory:');
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw) });
  t.after(async () => {
    await client.dispose();
    raw.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let generation = 0;
  let held = false;
  let stamp = { dataOwnerId: 'A', ownerGeneration: 0 };
  let database = { client, userId: stamp.dataOwnerId, clientEpoch: 0 };
  const deps = {
    getDatabase: () => database,
    readOwnerStamp: () => stamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => generation,
    assertWritable: () => { if (held) throw holdError('Desktop has the write lease'); },
    profileDir: root,
    log: { info() {}, warn() {} },
    maskPath: (value: string) => value,
  };
  return {
    root, raw, deps,
    open: () => {
      const scope = captureHostLearnStorage(deps, stamp);
      assert.ok(scope);
      return scope;
    },
    hold() { held = true; generation++; },
    release() { held = false; },
    switchOwner(dataOwnerId: string, restore?: typeof database) {
      stamp = { dataOwnerId, ownerGeneration: stamp.ownerGeneration + 1 };
      database = restore ?? { ...database, userId: dataOwnerId, clientEpoch: database.clientEpoch + 1 };
    },
    replaceDb() { database = { ...database, clientEpoch: database.clientEpoch + 1 }; },
  };
}

test('Learn shares a single writer view until hold and reloads the Desktop snapshot before writing again', async t => {
  const f = fixture(t);
  const runtime = createHostLearnStorage(f.deps);
  const owner = f.deps.readOwnerStamp();
  const writer = runtime.writer(owner);
  await writer.store.load();
  await writer.store.put(storedRun);
  assert.equal(runtime.writer(owner), writer);
  assert.deepEqual(await runtime.list(owner), { runs: [storedRun], ready: true });
  f.hold();
  const changed = { ...storedRun, status: 'failed' as const };
  fs.writeFileSync(path.join(writer.root, 'runs.json'), JSON.stringify({ schemaVersion: 1, runs: [changed] }));
  assert.deepEqual(await runtime.list(owner), { runs: [changed], ready: true });
  assert.throws(() => runtime.writer(owner), { code: 'PRECONDITION_FAILED' });
  f.release();
  const fresh = runtime.writer(owner);
  assert.notEqual(fresh, writer);
  assert.deepEqual(await runtime.list(owner), { runs: [changed], ready: true });
  runtime.retire();
  await assert.rejects(fresh.store.put(storedRun), { code: 'PRECONDITION_FAILED' });
});

test('held Learn storage reads a missing history without creating it and cannot later become a writer', async t => {
  const f = fixture(t);
  f.hold();
  const readOnly = f.open();
  assert.deepEqual(await readOnly.list(), []);
  await assert.rejects(readOnly.store.put(storedRun), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(readOnly.staging.createStagingDir(storedRun.runId), { code: 'PRECONDITION_FAILED' });
  f.release();
  await assert.rejects(readOnly.store.put(storedRun), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await readOnly.list(), []);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('a Learn write admitted before hold cannot commit after release or pollute the durable view', async t => {
  const f = fixture(t);
  const writer = f.open();
  await writer.list();
  await writer.store.put(storedRun);
  const file = path.join(writer.root, 'runs.json');
  const bytes = fs.readFileSync(file);
  f.hold();
  f.release();
  const unpublished = { ...storedRun, status: 'failed' as const };
  await assert.rejects(writer.store.put(unpublished), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(writer.staging.createStagingDir(storedRun.runId), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await writer.list(), [storedRun]);
  assert.deepEqual(fs.readdirSync(writer.root), ['runs.json']);
  assert.deepEqual(fs.readFileSync(file), bytes);
  const current = f.open();
  assert.deepEqual(await current.list(), [storedRun]);
  await current.store.put(unpublished);
  assert.deepEqual(await f.open().list(), [unpublished]);
});

test('a Learn read started by A is refused after A → B → A, and a DB replacement revokes writes', async t => {
  const f = fixture(t);
  const a = f.open();
  await a.store.put(storedRun);
  const startedRead = assert.rejects(a.list(), { code: 'OWNER_CHANGED' });
  f.switchOwner('B');
  assert.deepEqual(await f.open().list(), []);
  f.switchOwner('A', a.database);
  await startedRead;
  await assert.rejects(a.store.put({ ...storedRun, status: 'failed' }), { code: 'OWNER_CHANGED' });
  const replaced = f.open();
  f.replaceDb();
  await assert.rejects(replaced.staging.createStagingDir(storedRun.runId), { code: 'OWNER_CHANGED' });
  assert.deepEqual(await f.open().list(), [storedRun]);
});

test('Learn run files and staging must stay inside the captured owner directory', async t => {
  const f = fixture(t);
  const scope = f.open();
  const otherOwnerDirectory = path.join(f.root, 'other-owner');
  fs.mkdirSync(otherOwnerDirectory);
  fs.writeFileSync(path.join(otherOwnerDirectory, 'runs.json'), JSON.stringify({ schemaVersion: 1, runs: [storedRun] }));
  fs.mkdirSync(path.dirname(scope.root), { recursive: true });
  fs.symlinkSync(otherOwnerDirectory, scope.root, 'junction');
  assert.deepEqual(await scope.list(), []);
  await assert.rejects(scope.store.put(storedRun), { code: 'PERMISSION_DENIED' });
  await assert.rejects(scope.staging.createStagingDir(storedRun.runId), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(fs.readdirSync(otherOwnerDirectory), ['runs.json']);
  const safe = f.open();
  fs.unlinkSync(safe.root);
  await assert.rejects(safe.staging.createStagingDir('../escape'), { code: 'INVALID_PARAMS' });
  await assert.rejects(safe.staging.scanStaging('../escape'), { code: 'INVALID_PARAMS' });
  await assert.rejects(safe.staging.scanStaging('nested/run'), { code: 'INVALID_PARAMS' });
  const staging = safe.staging.stagingRoot();
  fs.mkdirSync(staging, { recursive: true });
  fs.symlinkSync(otherOwnerDirectory, path.join(staging, storedRun.runId), 'junction');
  await assert.rejects(safe.staging.scanStaging(storedRun.runId), { code: 'PERMISSION_DENIED' });
});

test('the persisted Learn grant is consumed once and the guarded SQL commit refuses a hold', async t => {
  const f = fixture(t);
  const scope = f.open();
  f.raw.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER
    );
    INSERT INTO sessions VALUES ('source', NULL);
  `);
  const metadata = JSON.stringify({
    cindyLearnInvocation: { version: 1, sessionInstanceId: 'instance', resolvedSkillPath: '/fixture/learn/SKILL.md' },
  });
  f.raw.prepare("INSERT INTO messages VALUES ('invocation', 'source', 'user', ?, ?, 1, NULL)")
    .run(JSON.stringify({ text: '/learn release workflow' }), metadata);
  const request = { callerSessionId: 'source', input: 'release workflow', sourceKind: 'freetext' as const };
  const reachedClaim = Promise.withResolvers<void>();
  const releaseClaim = Promise.withResolvers<void>();
  const db = scope.database.client;
  const consume = bindLearnInvocationGrantConsumer({
    ...db,
    async exec(sql, args, beforeCommit) {
      reachedClaim.resolve();
      await releaseClaim.promise;
      return db.exec(sql, args, beforeCommit);
    },
  }, scope.assertWrite);
  const totals = f.raw.prepare('SELECT total_changes()').pluck();
  const before = totals.get();
  const pending = consume(request, 'instance');
  await reachedClaim.promise;
  f.hold();
  releaseClaim.resolve();
  assert.equal((await pending).ok, false);
  assert.equal(totals.get(), before);
  f.release();
  const next = f.open();
  const current = bindLearnInvocationGrantConsumer(next.database.client, next.assertWrite);
  assert.equal((await current(request, 'old-instance')).ok, false);
  assert.deepEqual(await current(request, 'instance'), { ok: true });
  assert.equal((await current(request, 'instance')).ok, false);
  assert.equal(totals.get(), Number(before) + 1);
});
