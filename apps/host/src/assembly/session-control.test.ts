import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LIBRARY_GRANT_REVOCATIONS_FILE,
  LIBRARY_GRANT_REVOCATIONS_VERSION,
  readPhysicalDirectoryId,
} from '../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { libraryExtraDirSlot } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { createHostSessionDirectories, createLegacyHostExtraDirs } from './session-control.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';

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

test('setExtraDirs filters effective pending library revocations instead of resurrecting stale slots', async context => {
  const t = lifoCleanup(context);
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'directory-revoked-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const ownerId = 'directory-owner';
  const ownerBase = ownerScopedPath(profile, ownerId);
  const userDirA = path.join(profile, 'user-a');
  const userDirB = path.join(profile, 'user-b');
  const workspaceDir = path.join(profile, 'workspace');
  const revokedLibrary = path.join(profile, 'revoked-vault');
  const activeLibrary = path.join(profile, 'active-vault');
  await mkdir(ownerBase, { recursive: true });
  await mkdir(userDirA, { recursive: true });
  await mkdir(userDirB, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(revokedLibrary, { recursive: true });
  await mkdir(activeLibrary, { recursive: true });

  await writeFile(
    path.join(ownerBase, 'libraries-binding.json'),
    JSON.stringify({ version: 1, bindings: {} }),
  );
  await writeFile(
    path.join(ownerBase, LIBRARY_GRANT_REVOCATIONS_FILE),
    JSON.stringify({
      version: LIBRARY_GRANT_REVOCATIONS_VERSION,
      entries: [{
        id: 'rev-1',
        ghostId: '_ns__local__sample',
        ownerId,
        root: revokedLibrary,
        recordedAt: Date.now(),
        expectedBefore: {
          bindingGeneration: 1,
          bindingRealPath: revokedLibrary,
          rootPhysicalId: 'stale-phys',
        },
        committed: true,
      }],
    }),
  );

  const db = new Database(path.join(ownerBase, 'sessions.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, extra_dirs TEXT, writable_dirs TEXT)');
  db.prepare("INSERT INTO sessions VALUES ('task', NULL, ?, '[]')").run(
    JSON.stringify([userDirA, libraryExtraDirSlot(revokedLibrary)]),
  );
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));

  const lease = { profile, assertCurrent() {} };
  const applied: Array<{ dirs: string[]; library: string | null }> = [];
  const session = {
    workDir: workspaceDir,
    capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(dirs: string[], library: string | null, _remote: unknown, options: { assertCurrent(): void }) {
      options.assertCurrent();
      applied.push({ dirs, library });
    },
  };
  const { setExtraDirs } = createHostSessionDirectories({
    admission: { profile, current: () => lease },
    getMaker: () => ({ getSession: () => session, closeSessionIfCurrent: async () => {} }) as unknown as import('@cindy/maker-core').Maker,
    profileHoldReason: () => null,
    profileHoldGeneration: () => 0,
    persistSessionFields: (id, patch, beforeDirectoryCommit) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
      broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }),
  });

  const next = await setExtraDirs('task', [userDirA, userDirB]);
  assert.deepEqual(next, [userDirA, userDirB]);
  assert.deepEqual(applied, [{ dirs: [userDirA, userDirB], library: null }]);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT extra_dirs FROM sessions WHERE id='task'").pluck().get() as string),
    [userDirA, userDirB],
  );

  db.prepare("INSERT INTO sessions VALUES ('same-user', NULL, ?, '[]')").run(
    JSON.stringify([userDirA, libraryExtraDirSlot(revokedLibrary)]),
  );
  const unchangedUser = await setExtraDirs('same-user', [userDirA]);
  assert.deepEqual(unchangedUser, [userDirA]);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT extra_dirs FROM sessions WHERE id='same-user'").pluck().get() as string),
    [userDirA],
  );

  db.prepare("INSERT INTO sessions VALUES ('other-plugin', NULL, ?, '[]')").run(
    JSON.stringify([userDirA, libraryExtraDirSlot(activeLibrary)]),
  );
  const keptActive = await setExtraDirs('other-plugin', [userDirA, userDirB]);
  assert.deepEqual(keptActive, [userDirA, userDirB, libraryExtraDirSlot(activeLibrary)]);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT extra_dirs FROM sessions WHERE id='other-plugin'").pluck().get() as string),
    [userDirA, userDirB, libraryExtraDirSlot(activeLibrary)],
  );

  db.prepare("INSERT INTO sessions VALUES ('legacy-task', NULL, ?, '[]')").run(
    JSON.stringify([userDirA, libraryExtraDirSlot(revokedLibrary)]),
  );
  const legacySetExtraDirs = createLegacyHostExtraDirs({
    getMaker: () => ({ getSession: () => session, closeSessionIfCurrent: async () => {} }) as unknown as import('@cindy/maker-core').Maker,
    profileHoldReason: () => null,
    profileHoldGeneration: () => 0,
    persistSessionFields: (id, patch, beforeDirectoryCommit) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
      broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }),
  });
  const legacyAppliedBefore = applied.length;
  const legacyNext = await legacySetExtraDirs('legacy-task', [userDirA]);
  assert.deepEqual(legacyNext, [userDirA]);
  assert.deepEqual(applied[legacyAppliedBefore], { dirs: [userDirA], library: null });
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT extra_dirs FROM sessions WHERE id='legacy-task'").pluck().get() as string),
    [userDirA],
  );
});

test('setExtraDirs and setWritableDirs refuse writes when revocation proof is unverifiable and preserve active grants', async context => {
  const t = lifoCleanup(context);
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'directory-unverified-')));
  t.after(() => rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const ownerId = 'directory-owner';
  const ownerBase = ownerScopedPath(profile, ownerId);
  const userDirA = path.join(profile, 'user-a');
  const userDirB = path.join(profile, 'user-b');
  const workspaceDir = path.join(profile, 'workspace');
  const activeLibrary = path.join(profile, 'active-vault');
  const revokedLibrary = path.join(profile, 'revoked-vault');
  for (const dir of [ownerBase, userDirA, userDirB, workspaceDir, activeLibrary, revokedLibrary]) {
    await mkdir(dir, { recursive: true });
  }

  const db = new Database(path.join(ownerBase, 'sessions.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, extra_dirs TEXT, writable_dirs TEXT)');
  const activeStored = JSON.stringify([userDirA, libraryExtraDirSlot(activeLibrary)]);
  db.prepare("INSERT INTO sessions VALUES ('active', NULL, ?, '[]')").run(activeStored);
  db.prepare("INSERT INTO sessions VALUES ('revoked', NULL, ?, '[]')").run(
    JSON.stringify([userDirA, libraryExtraDirSlot(revokedLibrary)]),
  );
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));

  let extraCalls = 0;
  let writableCalls = 0;
  const lease = { profile, assertCurrent() {} };
  const session = {
    workDir: workspaceDir,
    capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(_dirs: string[], _library: string | null, _remote: unknown, options: { assertCurrent(): void }) {
      options.assertCurrent();
      extraCalls++;
    },
  };
  const controls = createHostSessionDirectories({
    admission: { profile, current: () => lease },
    getMaker: () => ({ getSession: () => session, closeSessionIfCurrent: async () => {} }) as unknown as import('@cindy/maker-core').Maker,
    profileHoldReason: () => null,
    profileHoldGeneration: () => 0,
    persistSessionFields: (id, patch, beforeDirectoryCommit) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
      broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
    }, id, patch, { beforeDirectoryCommit }),
    captureWritableGrant: id => ({
      workingDir: workspaceDir,
      assertCurrent() {},
      assertDirectories() {},
      async apply(_dirs, check) { check(); writableCalls++; },
      async persist(dirs, check) {
        await persistSessionFieldsWith({
          captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
          broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
        }, id, { writableDirs: dirs }, { beforeDirectoryCommit: check });
        writableCalls++;
      },
      async terminate() {},
    }),
  });
  assert.ok(controls.setWritableDirs);

  const revFile = path.join(ownerBase, LIBRARY_GRANT_REVOCATIONS_FILE);
  const bindFile = path.join(ownerBase, 'libraries-binding.json');

  await writeFile(revFile, '{not-json');
  await assert.rejects(controls.setExtraDirs('active', [userDirB]), /Library revocation state cannot be verified/);
  await assert.rejects(controls.setWritableDirs('active', [userDirB]), /Library revocation state cannot be verified/);
  assert.equal(extraCalls, 0);
  assert.equal(writableCalls, 0);
  assert.equal(db.prepare("SELECT extra_dirs FROM sessions WHERE id='active'").pluck().get(), activeStored);
  assert.equal(db.prepare("SELECT writable_dirs FROM sessions WHERE id='active'").pluck().get(), '[]');

  await writeFile(revFile, JSON.stringify({
    version: LIBRARY_GRANT_REVOCATIONS_VERSION,
    entries: [{
      id: 'wrong-owner',
      ghostId: '_ns__local__sample',
      ownerId: 'different-owner',
      root: revokedLibrary,
      recordedAt: Date.now(),
      expectedBefore: { bindingGeneration: 1, bindingRealPath: revokedLibrary, rootPhysicalId: 'stale' },
      committed: true,
    }],
  }));
  await assert.rejects(controls.setExtraDirs('active', [userDirB]), /Library revocation state cannot be verified/);
  await assert.rejects(controls.setWritableDirs('active', [userDirB]), /Library revocation state cannot be verified/);

  const activePhys = readPhysicalDirectoryId(activeLibrary);
  await writeFile(revFile, JSON.stringify({
    version: LIBRARY_GRANT_REVOCATIONS_VERSION,
    entries: [{
      id: 'uncommitted',
      ghostId: '_ns__local__sample',
      ownerId,
      root: activeLibrary,
      recordedAt: Date.now(),
      expectedBefore: { bindingGeneration: 1, bindingRealPath: activeLibrary, rootPhysicalId: activePhys },
    }],
  }));
  await writeFile(bindFile, '{broken-bindings');
  await assert.rejects(controls.setExtraDirs('active', [userDirB]), /Library revocation state cannot be verified/);
  await assert.rejects(controls.setWritableDirs('active', [userDirB]), /Library revocation state cannot be verified/);

  await writeFile(bindFile, JSON.stringify({
    version: 1,
    bindings: { _ns__local__sample: { generation: 1, realPathAtGrant: activeLibrary } },
  }));
  const keptUncommitted = await controls.setExtraDirs('active', [userDirA, userDirB]);
  assert.deepEqual(keptUncommitted, [userDirA, userDirB, libraryExtraDirSlot(activeLibrary)]);
  const blockedByActive = await controls.setWritableDirs('active', [activeLibrary]);
  assert.deepEqual(blockedByActive.dirs, []);

  await writeFile(revFile, JSON.stringify({
    version: LIBRARY_GRANT_REVOCATIONS_VERSION,
    entries: [{
      id: 'rev-committed',
      ghostId: '_ns__local__sample',
      ownerId,
      root: revokedLibrary,
      recordedAt: Date.now(),
      expectedBefore: { bindingGeneration: 1, bindingRealPath: revokedLibrary, rootPhysicalId: 'stale' },
      committed: true,
    }],
  }));
  const unblockedAfterRevocation = await controls.setWritableDirs('revoked', [revokedLibrary]);
  assert.deepEqual(unblockedAfterRevocation.dirs, [revokedLibrary]);

  const escapedOwner = 'escaped-owner';
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'directory-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const escapedBase = ownerScopedPath(profile, escapedOwner);
  await mkdir(path.dirname(escapedBase), { recursive: true });
  await symlink(outside, escapedBase, 'dir');
  setCurrentDbClient(client, escapedOwner);
  await assert.rejects(controls.setExtraDirs('active', [userDirB]), /Library revocation state cannot be verified/);
  await assert.rejects(controls.setWritableDirs('active', [userDirB]), /Library revocation state cannot be verified/);
});

test('concurrent revocation published before runtime apply or SQLite commit blocks resurrection and closes live session', async context => {
  for (const racePoint of ['before-runtime', 'before-commit'] as const) {
    await context.test(racePoint, async sub => {
      const t = lifoCleanup(sub);
      const profile = await realpath(await mkdtemp(path.join(tmpdir(), `directory-race-${racePoint}-`)));
      t.after(() => rm(profile, { recursive: true, force: true }));
      configureUserDataDir(profile);
      const ownerId = `race-owner-${racePoint}`;
      const ownerBase = ownerScopedPath(profile, ownerId);
      const userDirA = path.join(profile, 'user-a');
      const userDirB = path.join(profile, 'user-b');
      const workspaceDir = path.join(profile, 'workspace');
      const vault = path.join(profile, 'vault');
      for (const dir of [ownerBase, userDirA, userDirB, workspaceDir, vault]) {
        await mkdir(dir, { recursive: true });
      }

      const db = new Database(path.join(ownerBase, 'sessions.sqlite'));
      t.after(() => db.close());
      db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, working_dir TEXT, extra_dirs TEXT, writable_dirs TEXT)');
      const initialStored = JSON.stringify([userDirA, libraryExtraDirSlot(vault)]);
      db.prepare("INSERT INTO sessions VALUES ('task', NULL, ?, '[]')").run(initialStored);
      const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
      setCurrentDbClient(client, ownerId);
      t.after(() => clearCurrentDbClient(client));

      const publishRevocation = async () => {
        await writeFile(path.join(ownerBase, 'libraries-binding.json'), JSON.stringify({ version: 1, bindings: {} }));
        await writeFile(
          path.join(ownerBase, LIBRARY_GRANT_REVOCATIONS_FILE),
          JSON.stringify({
            version: LIBRARY_GRANT_REVOCATIONS_VERSION,
            entries: [{
              id: `rev-${racePoint}`,
              ghostId: '_ns__local__sample',
              ownerId,
              root: vault,
              recordedAt: Date.now(),
              expectedBefore: { bindingGeneration: 1, bindingRealPath: vault, rootPhysicalId: 'stale' },
              committed: true,
            }],
          }),
        );
      };

      const lease = { profile, assertCurrent() {} };
      const applied: Array<{ dirs: string[]; library: string | null }> = [];
      const closed: unknown[] = [];
      const session = {
        workDir: workspaceDir,
        capabilities: { extraDirs: { supported: true } },
        async setExtraDirs(dirs: string[], library: string | null, _remote: unknown, options: { assertCurrent(): void }) {
          if (racePoint === 'before-runtime') await publishRevocation();
          options.assertCurrent();
          applied.push({ dirs, library });
        },
      };
      const { setExtraDirs } = createHostSessionDirectories({
        admission: { profile, current: () => lease },
        getMaker: () => ({
          getSession: () => session,
          closeSessionIfCurrent: async (target: unknown) => { closed.push(target); },
        }) as unknown as import('@cindy/maker-core').Maker,
        profileHoldReason: () => null,
        profileHoldGeneration: () => 0,
        persistSessionFields: async (id, patch, beforeDirectoryCommit) => {
          if (racePoint === 'before-commit') await publishRevocation();
          await persistSessionFieldsWith({
            captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
            broadcastSessionPatched: () => {}, applyContextWindowBudget: () => undefined,
          }, id, patch, { beforeDirectoryCommit });
        },
      });

      await assert.rejects(
        setExtraDirs('task', [userDirA, userDirB]),
        racePoint === 'before-runtime'
          ? /runtime apply and rollback both failed; live session terminated/
          : /persistence rollback failed; live session terminated/,
      );
      if (racePoint === 'before-runtime') {
        assert.deepEqual(applied, []);
      } else {
        assert.equal(applied.length, 1);
      }
      assert.deepEqual(closed, [session]);
      assert.equal(db.prepare("SELECT extra_dirs FROM sessions WHERE id='task'").pluck().get(), initialStored);
    });
  }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    context.diagnostic('session-control revocation slow-fs max delay ms=' + Math.max(...trace.first));
  }
});
