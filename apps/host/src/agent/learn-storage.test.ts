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
  await assert.rejects(scope.list(), { code: 'PERMISSION_DENIED' });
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
  const refused = assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  await reachedClaim.promise;
  f.hold();
  releaseClaim.resolve();
  await refused;
  await assert.rejects(consume(request, 'instance'), { code: 'PRECONDITION_FAILED' });
  assert.equal(totals.get(), before);
  f.release();
  f.switchOwner('B');
  await assert.rejects(consume(request, 'instance'), { code: 'OWNER_CHANGED' });
  f.switchOwner('A', scope.database);
  const next = f.open();
  const current = bindLearnInvocationGrantConsumer(next.database.client, next.assertWrite);
  assert.equal((await current(request, 'old-instance')).ok, false);
  assert.deepEqual(await current(request, 'instance'), { ok: true });
  assert.equal((await current(request, 'instance')).ok, false);
  assert.equal(totals.get(), Number(before) + 1);
});

test('a cold Learn writer merges the latest Desktop history before every put', async t => {
  const f = fixture(t);
  const runtime = createHostLearnStorage(f.deps);
  const owner = f.deps.readOwnerStamp();
  const original = runtime.writer(owner);
  await original.store.put(storedRun);
  f.hold();
  const disk = path.join(original.root, 'runs.json');
  const desktop = { ...storedRun, runId: 'desktop-new' };
  fs.writeFileSync(disk, JSON.stringify({ schemaVersion: 1, runs: [storedRun, desktop] }));
  f.release();
  const fresh = runtime.writer(owner);
  const host = { ...storedRun, runId: 'host-new' };
  await fresh.store.put(host);
  assert.deepEqual((await runtime.list(owner)).runs.map(run => run.runId).sort(),
    [storedRun.runId, desktop.runId, host.runId].sort());
  const intervening = { ...storedRun, runId: 'intervening' };
  fs.writeFileSync(disk, JSON.stringify({ schemaVersion: 1, runs: [intervening, desktop, host] }));
  await fresh.store.put({ ...host, status: 'distilling' });
  assert.deepEqual(JSON.parse(fs.readFileSync(disk, 'utf8')).runs.map((run: LearnRunPublic) => run.runId).sort(),
    [intervening.runId, desktop.runId, host.runId].sort());
});

test('Learn refuses a failed history read and recovers on the next load or commit', async t => {
  const f = fixture(t);
  const original = f.open();
  await original.store.put(storedRun);
  const fresh = f.open();
  const disk = path.join(fresh.root, 'runs.json');
  const bytes = fs.readFileSync(disk);
  const asyncOpen = fs.promises.open;
  const open = fs.openSync;
  const failure = Object.assign(new Error('fixture read failure'), { code: 'EIO' });
  let rejectRead = true;
  let rejectSync = false;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
    if (rejectRead && args[0] === disk) { rejectRead = false; throw failure; }
    return asyncOpen(...args);
  });
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (rejectSync && args[0] === disk) { rejectSync = false; throw failure; }
    return open(...args);
  });
  await assert.rejects(fresh.store.load());
  assert.deepEqual(fs.readFileSync(disk), bytes);
  await fresh.store.load();
  assert.deepEqual(fresh.store.list(), [storedRun]);
  const updated = { ...storedRun, runId: 'later' };
  rejectSync = true;
  await assert.rejects(fresh.store.put(updated));
  assert.deepEqual(fs.readFileSync(disk), bytes);
  await fresh.store.put(updated);
  assert.deepEqual(fresh.store.list(), [storedRun, updated]);
});

test('Learn rejects multiple names for run history and does not truncate a reference hard link', async t => {
  const f = fixture(t);
  const scope = f.open();
  await scope.store.put(storedRun);
  const runs = path.join(scope.root, 'runs.json');
  const alias = path.join(f.root, 'other-runs.json');
  fs.linkSync(runs, alias);
  const before = fs.readFileSync(alias);
  await assert.rejects(f.open().list(), { code: 'PERMISSION_DENIED' });
  await assert.rejects(scope.store.put({ ...storedRun, status: 'failed' }), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(fs.readFileSync(alias), before);
  const staging = await scope.staging.createStagingDir(storedRun.runId);
  const references = path.join(staging, '_reference', 'release');
  fs.mkdirSync(references, { recursive: true });
  const outside = path.join(f.root, 'decoy');
  const target = path.join(references, 'note.md');
  fs.writeFileSync(outside, 'original fixture');
  fs.linkSync(outside, target);
  await assert.rejects(scope.staging.writeReferenceFiles(storedRun.runId, 'release', [
    { path: 'note.md', content: 'changed' },
  ]), { code: 'PERMISSION_DENIED' });
  assert.equal(fs.readFileSync(outside, 'utf8'), 'original fixture');
  fs.unlinkSync(target);
  fs.writeFileSync(target, 'previous file');
  const inode = fs.statSync(target, { bigint: true }).ino;
  await scope.staging.writeReferenceFiles(storedRun.runId, 'release', [{ path: 'note.md', content: 'updated' }]);
  assert.equal(fs.readFileSync(target, 'utf8'), 'updated');
  assert.notEqual(fs.statSync(target, { bigint: true }).ino, inode);
});

test('Learn returns detached cache objects and checks the owner of direct store and staging reads', async t => {
  const f = fixture(t);
  const scope = f.open();
  const run = { ...storedRun, proposalFiles: ['SKILL.md'] };
  await scope.store.load();
  await scope.store.put(run);
  run.proposalFiles.push('mutated-input');
  const cache = (await scope.list())[0];
  cache.status = 'failed';
  cache.proposalFiles?.push('mutated-read');
  scope.store.get(run.runId)?.proposalFiles?.push('mutated-get');
  assert.equal(scope.store.get(run.runId)?.status, 'collecting');
  assert.deepEqual(scope.store.get(run.runId)?.proposalFiles, ['SKILL.md']);
  await assert.rejects(scope.staging.collectProposalFiles(f.root), { code: 'INVALID_PARAMS' });
  f.switchOwner('B');
  assert.throws(() => scope.store.get(run.runId), { code: 'OWNER_CHANGED' });
  assert.throws(() => scope.store.list(), { code: 'OWNER_CHANGED' });
  await assert.rejects(Promise.resolve().then(() => scope.store.load()), { code: 'OWNER_CHANGED' });
  await assert.rejects(scope.staging.collectProposalFiles(scope.root), { code: 'OWNER_CHANGED' });
});

test('a Learn put on the same store waits for an in-flight history read', async t => {
  const f = fixture(t);
  const writer = f.open();
  await writer.store.put(storedRun);
  const file = path.join(writer.root, 'runs.json');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === file) { entered.resolve(); await release.promise; }
    return open(...args);
  });
  const listing = writer.list();
  await Promise.race([entered.promise, listing]);
  const updated = { ...storedRun, status: 'failed' as const };
  const saving = writer.store.put(updated);
  const beforeRelease = fs.readFileSync(file, 'utf8');
  release.resolve();
  await Promise.all([listing, saving]);
  assert.deepEqual(JSON.parse(beforeRelease).runs, [storedRun]);
  assert.deepEqual(await writer.list(), [updated]);
});

test('a read paused before open refuses a different inode even at the same history name', async t => {
  const f = fixture(t);
  const writer = f.open();
  await writer.store.put(storedRun);
  const file = path.join(writer.root, 'runs.json');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof original>) => {
    if (args[0] === file) { entered.resolve(); await release.promise; }
    return original(...args);
  });
  const reader = f.open();
  const pending = reader.list();
  const refused = assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  await Promise.race([entered.promise, pending]);
  const replacement = { ...storedRun, runId: 'new-inode' };
  fs.writeFileSync(file + '.new', JSON.stringify({ schemaVersion: 1, runs: [replacement] }));
  fs.renameSync(file + '.new', file);
  release.resolve();
  await refused;
  assert.deepEqual(await reader.list(), [replacement]);
});
