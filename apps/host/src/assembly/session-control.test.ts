import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { strict as assert } from 'node:assert';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostSessionDirectories } from './session-control.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';

test('a queued withdrawal cannot consume a new directory grant or a new writer', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'writable-control-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeLease = () => ({ profile: 'test', assertCurrent() {} });
  let lease = makeLease();
  let revision = 1;
  let writes = 0;
  let writableDirs: string[] = [];
  const ports = {
    readCommitted: async () => ({ extraDirs: [], writableDirs }),
    getMaker: () => null, profileHoldReason: () => null, profileHoldGeneration: () => 0,
    persistSessionFields: async () => {},
    admission: { profile: 'test', current: () => lease },
  };
  assert.equal(createHostSessionDirectories(ports).setWritableDirs, undefined);
  const { setWritableDirs: control } = createHostSessionDirectories({
    ...ports,
    captureWritableGrant() {
      const original = revision;
      return {
        workingDir: undefined,
        assertCurrent() { assert.equal(revision, original, 'grant changed'); },
        assertDirectories(dirs) { assert.ok(dirs.every(dir => dir === root), 'unconfirmed directory'); },
        async apply(_dirs, check) { check(); writes++; },
        async persist(dirs, check) { check(); writableDirs = dirs; writes++; },
        async terminate() { assert.fail('no live worker'); },
      };
    },
  });
  assert.ok(control);
  await control('task', [root]);
  assert.deepEqual(writableDirs, [root]);
  for (const replaceWriter of [false, true]) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocking = withSendToSessionLock('task', async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const pending = assert.rejects(control('task', []), replaceWriter ? /admission changed/ : /grant changed/);
    if (replaceWriter) lease = makeLease();
    else revision++;
    release.resolve();
    await Promise.all([blocking, pending]);
    assert.deepEqual(writableDirs, [root]);
    assert.equal(writes, 2);
  }
  await control('task', []);
  assert.deepEqual(writableDirs, []);
  assert.equal(writes, 4);
});

test('a damaged directory row refuses both axes before applying or committing a grant', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'directory-profile-'));
  configureUserDataDir(profile);
  t.after(() => rm(profile, { recursive: true, force: true }));
  const db = new Database(':memory:');
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, extra_dirs TEXT, writable_dirs TEXT)");
  db.prepare("INSERT INTO sessions VALUES ('task', NULL, '[]', '[]')").run();
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'directory-owner');
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  let leaseValid = true;
  const lease = { profile, assertCurrent() { assert.ok(leaseValid, 'original writer retired'); } };
  const controls = createHostSessionDirectories({
    admission: { profile, current: () => lease },
    getMaker: () => null, profileHoldReason: () => null, profileHoldGeneration: () => 0,
    persistSessionFields: (id, patch, beforeDirectoryCommit) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
      broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }),
    captureWritableGrant: () => ({
      workingDir: undefined, assertCurrent() {}, assertDirectories() {},
      async apply() { assert.fail('damaged grants cannot be applied'); },
      async persist() { assert.fail('damaged grants cannot be persisted'); },
      async terminate() { assert.fail('no live worker'); },
    }),
  });
  assert.ok(controls.setWritableDirs);
  for (const [extra, writable] of [['{', '[]'], ['[]', '{}']]) {
    db.prepare("UPDATE sessions SET extra_dirs = ?, writable_dirs = ?").run(extra, writable);
    await assert.rejects(controls.setExtraDirs('task', []), /Committed directory grants are unavailable/);
    await assert.rejects(controls.setWritableDirs('task', []), /Committed directory grants are unavailable/);
    assert.deepEqual(db.prepare('SELECT extra_dirs, writable_dirs FROM sessions').get(), {
      extra_dirs: extra, writable_dirs: writable,
    });
  }
  db.prepare("UPDATE sessions SET extra_dirs = '[]', writable_dirs = '[]'").run();
  const exec = client.exec.bind(client);
  t.mock.method(client, 'exec', (...args: Parameters<typeof exec>) => { leaseValid = false; return exec(...args); });
  await assert.rejects(controls.setExtraDirs('task', [profile]), /rollback failed/);
  assert.equal(db.prepare('SELECT extra_dirs FROM sessions').pluck().get(), '[]');
});

test('session writer admission is required before an extra directory operation accesses the runtime', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'directory-no-lease-'));
  configureUserDataDir(profile);
  t.after(() => rm(profile, { recursive: true, force: true }));
  let reads = 0;
  const directories = createHostSessionDirectories({
    getMaker: () => { reads++; throw Error('unexpected runtime access'); },
    captureWritableGrant: () => { reads++; throw Error('unexpected grant access'); },
    profileHoldReason: () => null, profileHoldGeneration: () => 0, persistSessionFields: async () => {},
  });
  await assert.rejects(directories.setExtraDirs('task', []), /admission/);
  assert.ok(directories.setWritableDirs);
  await assert.rejects(directories.setWritableDirs('task', []), /admission/);
  assert.equal(reads, 0);
});

test('session writer rollback cannot restore extra directories to a live worker after revocation', async t => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'directory-rollback-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const db = new Database(':memory:');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'directory-owner');
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  const lease = { profile, assertCurrent() {} };
  let current: typeof lease | null = lease;
  const applied: string[][] = [];
  const closed: unknown[] = [];
  const session = { workDir: profile, capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(dirs: string[], _library: unknown, _remote: unknown, options: { assertCurrent(): void }) {
      options.assertCurrent();
      applied.push(dirs);
    } };
  const directories = createHostSessionDirectories({
    admission: { profile, current: () => current },
    getMaker: () => ({ getSession: () => session, closeSessionIfCurrent: async (target: unknown) => { closed.push(target); } }) as unknown as import('@cindy/maker-core').Maker,
    profileHoldReason: () => null, profileHoldGeneration: () => 0,
    readCommitted: async () => ({ extraDirs: [profile], writableDirs: [] }),
    persistSessionFields: async (_id, _patch, check) => { current = null; check!(); },
  });
  await assert.rejects(directories.setExtraDirs('task', []), /rollback failed/);
  assert.deepEqual(applied, [[]]);
  assert.deepEqual(closed, [session]);
});
