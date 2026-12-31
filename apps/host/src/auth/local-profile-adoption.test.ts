import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  createProductionLocalProfileDataMigrationDeps,
  LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX,
  localProfileDatabasePath,
  reserveLocalProfileDataOwnerDetailed,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import {
  readModelVisibilityAdoption,
  readPublishedProviderKeyBatch,
} from '../../../desktop/src/main/localDb/modelVisibilityAdoption.js';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import type { GuestAdoptionSelection } from '../../../desktop/src/shared/guestAdoption.js';
import { createHostAccountSwitcher } from './account-switch.ts';
import { persistHostSessionMode } from './local-mode.ts';
import {
  createHostGuestAdoptionCoordinator,
  createHostGuestAdoptionDeps,
  type HostGuestAdoptionDepsOptions,
} from './hostGuestAdoptionCore.ts';

const execFileAsync = promisify(execFile);
const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const slowFsLoader = path.resolve(hostDir, 'src/loaders/test-slow-fs.ts');

const ALL_TRUE_SELECTION: GuestAdoptionSelection = {
  tasks: true,
  projects: true,
  schedules: true,
  memory: true,
  partners: true,
  customProviders: true,
  nativeSubscriptions: true,
};

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedLocalProfileData(profileDir: string): { localDbPath: string; providerKeyPath: string } {
  const localDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, LOCAL_PROFILE_DATA_OWNER_ID);
  const db = createBetterSqliteDatabase(localDbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT, status TEXT DEFAULT 'active', hidden_at INTEGER);
      INSERT INTO sessions (id, title, source) VALUES ('sess-local-1', 'Local Task Before Sign In', 'desktop');
      CREATE TABLE custom_providers (
        id TEXT PRIMARY KEY,
        runtimes TEXT NOT NULL,
        auth TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO custom_providers (id, runtimes, auth, created_at, updated_at)
      VALUES ('custom-openai', '{"pi":{"baseUrl":"https://custom.example.test/v1"}}', '{"method":"apiKey"}', 1000, 1000);
    `);
  } finally {
    db.close();
  }

  const localOwnerDir = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID);
  fs.mkdirSync(path.join(localOwnerDir, 'user-memory'), { recursive: true });
  fs.mkdirSync(path.join(localOwnerDir, 'bots', 'bot-local-1'), { recursive: true });
  fs.writeFileSync(path.join(localOwnerDir, 'memory-settings.json'), JSON.stringify({ maker: true, codex: true }), 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'user-memory', 'pref.md'), '# Local Preference\nKeep me\n', 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'sidebar-settings.json'), JSON.stringify({ collapsed: true }), 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'model-groups.json'), JSON.stringify([{ id: 'g1' }]), 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'bots', 'bot-local-1', 'config.json'), JSON.stringify({ name: 'LocalBuddy' }), 'utf8');

  const safeDir = path.join(profileDir, 'safe-storage');
  fs.mkdirSync(safeDir, { recursive: true });
  const providerKeyFile = `owner_${dataOwnerStorageKey(LOCAL_PROFILE_DATA_OWNER_ID)}_${customProviderSecretStorageKey(
    'custom-openai',
    'pi',
  )}.enc`;
  const providerKeyPath = path.join(safeDir, providerKeyFile);
  fs.writeFileSync(providerKeyPath, Buffer.from('synthetic-encrypted-local-provider-key'));
  return { localDbPath, providerKeyPath };
}

function readSessions(dbFile: string): Array<{ id: string; title: string }> {
  const db = createBetterSqliteDatabase(dbFile, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT id, title FROM sessions ORDER BY id').all() as Array<{ id: string; title: string }>;
  } finally {
    db.close();
  }
}

function makeCoordinator(
  profileDir: string,
  ownerId: string,
  options: {
    assertWritable?: () => void;
    migrationFs?: HostGuestAdoptionDepsOptions['migrationFs'];
  } = {},
) {
  let state: 'uninitialized' | 'awaiting' | 'ready' = 'uninitialized';
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    hasNativeClient: () => true,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => (options.assertWritable ?? (() => {}))(),
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      ...(options.migrationFs ? { migrationFs: options.migrationFs } : {}),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  return {
    coordinator,
    setState: (next: 'uninitialized' | 'awaiting' | 'ready') => { state = next; },
    getState: () => state,
  };
}

function localMarkerPath(profileDir: string): string {
  return path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`);
}

test('profile hold stops writes immediately before or mid-adoption and allows clean retry once released', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-hold-');
  seedLocalProfileData(profileDir);
  const ownerId = 'cloud-owner-hold';
  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);

  const heldBefore = makeCoordinator(profileDir, ownerId);
  await assert.rejects(
    heldBefore.coordinator.prepareCloudOwner(ownerId, () => {
      throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
    }),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(fs.existsSync(localMarkerPath(profileDir)), false);
  assert.equal(fs.existsSync(cloudDbPath), false);

  let held = false;
  let postHoldWrites = 0;
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  const assertWritable = () => {
    if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
  };
  const mid = makeCoordinator(profileDir, ownerId, {
    assertWritable,
    migrationFs: {
      ...realFs,
      backupDatabase: async (source, target, onProgress) => {
        await realFs.backupDatabase(source, target, onProgress);
        held = true;
      },
      link: async (source, target) => {
        if (held) postHoldWrites += 1;
        await realFs.link(source, target);
      },
      removeIfExists: async (file) => {
        if (held) postHoldWrites += 1;
        await realFs.removeIfExists(file);
      },
    },
  });
  mid.setState('awaiting');
  const midHold = await mid.coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: ALL_TRUE_SELECTION,
  });
  assert.equal(midHold.ready, false);
  assert.equal(postHoldWrites, 0);
  assert.equal(fs.existsSync(cloudDbPath), false);

  held = false;
  const retried = makeCoordinator(profileDir, ownerId, { assertWritable });
  assert.deepEqual(await retried.coordinator.prepareCloudOwner(ownerId, assertWritable), { kind: 'proceed' });
  assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
});

test('persistHostSessionMode updates app-session.json from local to cloud and accountSwitcher calls it on login', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-session-mode-');
  const sessionPath = path.join(profileDir, 'app-session.json');
  fs.writeFileSync(sessionPath, JSON.stringify({ activeMode: 'local', preserved: 42 }), 'utf8');

  assert.throws(
    () => persistHostSessionMode(profileDir, null, 'cloud', () => { throw new Error('HELD'); }),
    /HELD/,
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionPath, 'utf8')), { activeMode: 'local', preserved: 42 });

  const kv = new Map<string, string>();
  const switcher = createHostAccountSwitcher({
    userDataDir: profileDir,
    packageRegion: 'global',
    getDeviceId: () => 'dev-1',
    openStore: async () => ({
      read: (k) => kv.get(k) ?? null,
      write: (k, v) => { kv.set(k, v); },
      remove: (k) => { kv.delete(k); },
    }),
    withVaultLock: (task) => task(),
    createAuthClient: () => { throw new Error('unexpected auth client'); },
    isProfileHeld: () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => true,
    hasRunningTurns: () => false,
    getCurrentAccount: () => null,
    readProjectionBoundaryState: () => null,
    runBoundary: async (steps) => {
      await steps.beforeDispose?.();
      await steps.dispose();
      const result = await steps.afterDispose();
      return { result, errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    activateRuntime: async () => {},
    reopenPreviousRuntime: async () => {},
    commitVolatileCloud: () => {},
    persistCloudSessionMode: () => persistHostSessionMode(profileDir, null, 'cloud', () => {}),
    enterErrorState: () => {},
    clearUnavailable: () => {},
    clearEvents: () => {},
    publishAuthChanged: () => {},
    commitOwner: async (fn) => fn(async (options) => options.commit()),
    reconcileOwner: async () => ({ reconciled: true }),
  });

  await switcher.adoptCompletedLogin({
    realm: 'global',
    outcome: {
      status: 'ok',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      membership: {
        id: 'cloud-owner-1',
        kind: 'personal',
        role: 'owner',
        displayName: 'Cloud User',
        email: 'cloud@example.test',
        avatarUrl: null,
        orgId: null,
        orgName: null,
        orgLogoUrl: null,
      },
    },
  });

  assert.deepEqual(JSON.parse(fs.readFileSync(sessionPath, 'utf8')), { activeMode: 'cloud', preserved: 42 });
});

test('slow-fs: mid-adoption hold stops writes and retry completes cleanly under delayed fs ops', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-slowfs-');
  seedLocalProfileData(profileDir);
  const traceFile = path.join(profileDir, 'slow-fs-trace.json');
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { createHostGuestAdoptionCoordinator, createHostGuestAdoptionDeps } from './src/auth/hostGuestAdoptionCore.ts';
    import { createProductionLocalProfileDataMigrationDeps, localProfileDatabasePath } from '../desktop/src/main/localProfileDataMigration.ts';
    const profileDir = process.env.TEST_PROFILE_DIR;
    const ownerId = 'cloud-slow-1';
    let held = false;
    let postHoldWrites = 0;
    let state = 'awaiting';
    const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
    const assertWritable = () => { if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); };
    const first = createHostGuestAdoptionCoordinator({
      getUserDataDir: () => profileDir,
      hasNativeClient: () => true,
      isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
      isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
      isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
      assertWritableForClient: assertWritable,
      activateDeferredCloudRuntime: async () => { state = 'ready'; },
      createDeps: (check, isOpen) => createHostGuestAdoptionDeps({
        userDataDir: profileDir,
        assertWritable: check,
        isOwnerDbOpen: isOpen ?? (() => false),
        migrationFs: {
          ...realFs,
          backupDatabase: async (s, d, p) => { await realFs.backupDatabase(s, d, p); held = true; },
          link: async (s, d) => { if (held) postHoldWrites++; await realFs.link(s, d); },
          removeIfExists: async (f) => { if (held) postHoldWrites++; await realFs.removeIfExists(f); },
        },
        inspectNativeSubscriptions: () => 0,
        transferNativeSubscriptions: () => true,
        keepNativeSubscriptionsWithGuest: () => {},
      }),
    });
    const failed = await first.ensureReadyForClient(ownerId, {
      accept: true,
      selection: { tasks: true, projects: true, schedules: true, memory: true, partners: true, customProviders: true, nativeSubscriptions: true },
    });
    assert.equal(failed.ready, false);
    assert.equal(postHoldWrites, 0);
    held = false;
    const second = createHostGuestAdoptionCoordinator({
      getUserDataDir: () => profileDir,
      hasNativeClient: () => true,
      isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
      isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
      isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
      assertWritableForClient: assertWritable,
      activateDeferredCloudRuntime: async () => { state = 'ready'; },
      createDeps: (check, isOpen) => createHostGuestAdoptionDeps({
        userDataDir: profileDir,
        assertWritable: check,
        isOwnerDbOpen: isOpen ?? (() => false),
        inspectNativeSubscriptions: () => 0,
        transferNativeSubscriptions: () => true,
        keepNativeSubscriptionsWithGuest: () => {},
      }),
    });
    const prepared = await second.prepareCloudOwner(ownerId, assertWritable);
    assert.deepEqual(prepared, { kind: 'proceed' });
    assert.equal(fs.existsSync(localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId)), true);
    fs.writeFileSync(process.env.CINDY_TEST_SLOW_FS_TRACE, JSON.stringify(globalThis[Symbol.for('cindy.testSlowFs')]));
  `;
  const { stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--import', pathToFileURL(slowFsLoader).href, '--input-type=module', '-e', script],
    {
      cwd: hostDir,
      env: {
        ...process.env,
        CINDY_TEST_SLOW_FS: '1',
        CINDY_TEST_SLOW_FS_TRACE: traceFile,
        TEST_PROFILE_DIR: profileDir,
      },
      timeout: 60_000,
    },
  );
  assert.equal(stderr.includes('AssertionError'), false, stderr);
  const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as { first?: number[]; seed?: number };
  assert.ok(Array.isArray(trace.first) && trace.first.some((ms) => ms > 0), 'expected positive slow-fs delay');
  t.diagnostic(`slow-fs hostGuestAdoption seed=${trace.seed} ops=${trace.first.length}`);
});

test('failed cloud activation from signed-out/local state does not overwrite app-session.json to cloud', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-rollback-mode-');
  const sessionPath = path.join(profileDir, 'app-session.json');
  fs.writeFileSync(sessionPath, JSON.stringify({ activeMode: 'local' }), 'utf8');
  const records = new Map<string, string>();
  let activateCalls = 0;
  let persistCloudCalls = 0;
  const switcher = createHostAccountSwitcher({
    userDataDir: profileDir,
    packageRegion: 'global',
    getDeviceId: () => 'dev-1',
    openStore: async () => ({
      read: (key) => records.get(key) ?? null,
      write: (key, value) => { records.set(key, value); },
      remove: (key) => { records.delete(key); },
    }),
    withVaultLock: (task) => task(),
    createAuthClient: () => { throw new Error('unexpected auth client'); },
    isProfileHeld: () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => false,
    hasRunningTurns: () => false,
    getCurrentAccount: () => null,
    readProjectionBoundaryState: () => null,
    runBoundary: async (steps) => {
      await steps.beforeDispose?.();
      await steps.dispose();
      const result = await steps.afterDispose();
      return { result, errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    activateRuntime: async () => {
      activateCalls += 1;
      throw new Error('OPEN_CLOUD_DB_FAILED');
    },
    reopenPreviousRuntime: async () => {},
    commitVolatileCloud: () => {},
    persistCloudSessionMode: () => {
      persistCloudCalls += 1;
      persistHostSessionMode(profileDir, null, 'cloud', () => {});
    },
    enterErrorState: () => {},
    clearUnavailable: () => {},
    clearEvents: () => {},
    publishAuthChanged: () => {},
    commitOwner: async (fn) => fn(async (options) => options.commit()),
    reconcileOwner: async () => ({ reconciled: true }),
  });

  await assert.rejects(() => switcher.adoptCompletedLogin({
    realm: 'global',
    accountRefreshToken: 'refresh-1',
    outcome: {
      status: 'ok',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      membership: {
        id: 'cloud-owner-fail',
        kind: 'personal',
        role: 'owner',
        displayName: 'Cloud User',
        email: 'cloud@example.test',
        avatarUrl: null,
        orgId: null,
        orgName: null,
        orgLogoUrl: null,
      },
    },
  }));

  assert.equal(activateCalls, 1);
  assert.equal(persistCloudCalls, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionPath, 'utf8')), { activeMode: 'local' });
});

test('an unreadable local owner marker does not block an already-open cloud database', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-bad-marker-');
  seedLocalProfileData(profileDir);
  fs.writeFileSync(localMarkerPath(profileDir), '{not json', 'utf8');
  const existingTarget = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-existing');
  const db = createBetterSqliteDatabase(existingTarget);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL); INSERT INTO sessions (id, title) VALUES ('cloud-1', 'Existing Cloud');`);
  } finally {
    db.close();
  }

  const existing = makeCoordinator(profileDir, 'cloud-existing');
  assert.deepEqual(await existing.coordinator.prepareCloudOwner('cloud-existing', () => {}), { kind: 'proceed' });
  assert.deepEqual(readSessions(existingTarget), [{ id: 'cloud-1', title: 'Existing Cloud' }]);

  const fresh = makeCoordinator(profileDir, 'cloud-fresh');
  const freshPrepared = await fresh.coordinator.prepareCloudOwner('cloud-fresh', () => {});
  assert.equal(freshPrepared.kind, 'failed');
});

test('an already-adopted legacy database without guest-adoption.json resumes staged provider-key publication on startup', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-staged-keys-');
  seedLocalProfileData(profileDir);
  const ownerId = 'cloud-keys';

  const initial = makeCoordinator(profileDir, ownerId);
  initial.setState('awaiting');
  assert.deepEqual(
    await initial.coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION }),
    { ready: true },
  );

  fs.rmSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), { force: true });
  const copyJournal = ownerScopedPath(profileDir, ownerId, 'guest-adoption-copied-files.jsonl');
  fs.writeFileSync(copyJournal, '{"path":"user-memory/pref.md"}\n', 'utf8');

  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  const batch = readPublishedProviderKeyBatch(target);
  assert.ok(batch, 'adoption publishes a provider-key batch');
  const storageKey = customProviderSecretStorageKey('custom-openai', 'pi');
  const safeDir = path.join(profileDir, 'safe-storage');
  const destination = path.join(safeDir, `owner_${dataOwnerStorageKey(ownerId)}_${storageKey}.enc`);
  const bytes = fs.readFileSync(destination);

  const db = createBetterSqliteDatabase(target, { readonly: true, fileMustExist: true });
  let fingerprint: string;
  try {
    const row = db
      .prepare('SELECT id, runtimes, auth, created_at, updated_at FROM custom_providers WHERE id = ?')
      .get('custom-openai');
    fingerprint = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  } finally {
    db.close();
  }
  fs.rmSync(destination);
  const group = path.join(safeDir, `.provider-key-adoption-${dataOwnerStorageKey(ownerId)}-${batch}`, fingerprint);
  fs.mkdirSync(group, { recursive: true });
  fs.writeFileSync(path.join(group, storageKey), bytes);

  const upgraded = makeCoordinator(profileDir, ownerId);
  assert.deepEqual(await upgraded.coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  assert.deepEqual(fs.readFileSync(destination), bytes);
  assert.equal(fs.existsSync(copyJournal), false);
});

test('a failing staged provider-key recovery never stops an adopted account from starting', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-key-recovery-fail-');
  seedLocalProfileData(profileDir);
  const ownerId = 'cloud-keys-fail';

  const initial = makeCoordinator(profileDir, ownerId);
  initial.setState('awaiting');
  assert.deepEqual(
    await initial.coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION }),
    { ready: true },
  );
  fs.rmSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), { force: true });

  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  const batch = readPublishedProviderKeyBatch(target);
  assert.ok(batch);
  fs.mkdirSync(
    path.join(profileDir, 'safe-storage', `.provider-key-adoption-${dataOwnerStorageKey(ownerId)}-${batch}`),
    { recursive: true },
  );
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  const second = makeCoordinator(profileDir, ownerId, {
    migrationFs: {
      ...realFs,
      pathExists: async (file) => {
        if (file === `${target}-wal`) throw new Error('EIO: recovery probe failed');
        return realFs.pathExists(file);
      },
    },
  });
  assert.deepEqual(await second.coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
});

test('losing the profile while settling an existing legacy adopted database is surfaced, not swallowed', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-settle-hold-');
  seedLocalProfileData(profileDir);
  const ownerId = 'cloud-hold';

  const initial = makeCoordinator(profileDir, ownerId);
  initial.setState('awaiting');
  assert.deepEqual(
    await initial.coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION }),
    { ready: true },
  );
  fs.rmSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), { force: true });

  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  const batch = readPublishedProviderKeyBatch(target);
  assert.ok(batch);
  fs.mkdirSync(
    path.join(profileDir, 'safe-storage', `.provider-key-adoption-${dataOwnerStorageKey(ownerId)}-${batch}`),
    { recursive: true },
  );

  let held = false;
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  const assertWritable = () => { if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); };
  const second = makeCoordinator(profileDir, ownerId, {
    assertWritable,
    migrationFs: {
      ...realFs,
      pathExists: async (file) => {
        const exists = await realFs.pathExists(file);
        if (file.endsWith(`${ownerId}.db`)) held = true;
        return exists;
      },
    },
  });
  await assert.rejects(
    second.coordinator.prepareCloudOwner(ownerId, assertWritable),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
});

test('an adoption interrupted before the database was published still prompts and completes under the already-claimed marker', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-resume-claimed-');
  seedLocalProfileData(profileDir);
  const ownerId = 'cloud-resume';
  assert.equal(
    reserveLocalProfileDataOwnerDetailed(ownerId, profileDir, 'cindy', true).status,
    'claimed',
  );
  const resumed = makeCoordinator(profileDir, ownerId);
  assert.deepEqual(await resumed.coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'decision-required' });
  resumed.setState('awaiting');
  assert.deepEqual(
    await resumed.coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION }),
    { ready: true },
  );
  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  assert.deepEqual(readSessions(target), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
});

test('a failed cloud-mode write after activation unwinds the login and keeps app-session.json local', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-persist-fail-');
  const sessionPath = path.join(profileDir, 'app-session.json');
  fs.writeFileSync(sessionPath, JSON.stringify({ activeMode: 'local' }), 'utf8');
  const records = new Map<string, string>();
  let disposeCalls = 0;
  let errorState: string | null = null;
  const switcher = createHostAccountSwitcher({
    userDataDir: profileDir,
    packageRegion: 'global',
    getDeviceId: () => 'dev-1',
    openStore: async () => ({
      read: (key) => records.get(key) ?? null,
      write: (key, value) => { records.set(key, value); },
      remove: (key) => { records.delete(key); },
    }),
    withVaultLock: (task) => task(),
    createAuthClient: () => { throw new Error('unexpected auth client'); },
    isProfileHeld: () => false,
    isLogoutInFlight: () => false,
    isLoginCommitSealed: () => false,
    hasActiveRuntime: () => false,
    hasRunningTurns: () => false,
    getCurrentAccount: () => null,
    readProjectionBoundaryState: () => null,
    runBoundary: async (steps) => {
      await steps.beforeDispose?.();
      await steps.dispose();
      const result = await steps.afterDispose();
      return { result, errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => { disposeCalls += 1; },
    activateRuntime: async () => {},
    reopenPreviousRuntime: async () => {},
    commitVolatileCloud: () => {},
    persistCloudSessionMode: () => { throw new Error('PROFILE_HELD'); },
    enterErrorState: (reason) => { errorState = reason; },
    clearUnavailable: () => {},
    clearEvents: () => {},
    publishAuthChanged: () => {},
    commitOwner: async (fn) => fn(async (options) => options.commit()),
    reconcileOwner: async () => ({ reconciled: true }),
  });

  await assert.rejects(() => switcher.adoptCompletedLogin({
    realm: 'global',
    accountRefreshToken: 'refresh-1',
    outcome: {
      status: 'ok',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      membership: {
        id: 'cloud-owner-persist-fail',
        kind: 'personal',
        role: 'owner',
        displayName: 'Cloud User',
        email: 'cloud@example.test',
        avatarUrl: null,
        orgId: null,
        orgName: null,
        orgLogoUrl: null,
      },
    },
  }));

  assert.ok(disposeCalls >= 1, 'the activated runtime is disposed');
  assert.ok(errorState, 'the Host enters its error state instead of staying half-committed');
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionPath, 'utf8')), { activeMode: 'local' });
});

test(
  'staged provider-key adoption and empty-database adopting recovery survive reboot st_dev drift while rejecting replaced databases',
  { skip: process.platform === 'win32' },
  async (t) => {
    const profileDir = makeTempDir(t, 'cindy-host-local-stdev-drift-');
    seedLocalProfileData(profileDir);
    const ownerId = 'cloud-stdev-keys';

    const initial = makeCoordinator(profileDir, ownerId);
    initial.setState('awaiting');
    assert.deepEqual(
      await initial.coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION }),
      { ready: true },
    );

    const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
    const batch = readPublishedProviderKeyBatch(target);
    assert.ok(batch);
    const storageKey = customProviderSecretStorageKey('custom-openai', 'pi');
    const safeDir = path.join(profileDir, 'safe-storage');
    const destination = path.join(safeDir, `owner_${dataOwnerStorageKey(ownerId)}_${storageKey}.enc`);
    const bytes = fs.readFileSync(destination);

    const db = createBetterSqliteDatabase(target, { readonly: true, fileMustExist: true });
    let fingerprint: string;
    try {
      const row = db
        .prepare('SELECT id, runtimes, auth, created_at, updated_at FROM custom_providers WHERE id = ?')
        .get('custom-openai');
      fingerprint = createHash('sha256').update(JSON.stringify(row)).digest('hex');
    } finally {
      db.close();
    }
    fs.rmSync(destination);
    const stageDir = path.join(safeDir, `.provider-key-adoption-${dataOwnerStorageKey(ownerId)}-${batch}`);
    const group = path.join(stageDir, fingerprint);
    fs.mkdirSync(group, { recursive: true });
    fs.writeFileSync(path.join(group, storageKey), bytes);
    fs.rmSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), { force: true });

    const realDev = fs.statSync(target, { bigint: true }).dev;
    let shift = 0n;
    const origStatSync = fs.statSync;
    fs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
      const result = origStatSync.apply(fs, args);
      if (shift !== 0n && result && typeof result === 'object' && 'dev' in result) {
        const entry = result as { dev: bigint | number };
        if (BigInt(entry.dev) === realDev) {
          entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
        }
      }
      return result;
    }) as typeof fs.statSync;
    syncBuiltinESMExports();
    t.after(() => {
      fs.statSync = origStatSync;
      syncBuiltinESMExports();
    });

    shift = 5n;
    assert.equal(readModelVisibilityAdoption(target), 'adopted');
    assert.equal(readPublishedProviderKeyBatch(target), batch);

    const afterReboot = makeCoordinator(profileDir, ownerId);
    assert.deepEqual(await afterReboot.coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
    assert.deepEqual(fs.readFileSync(destination), bytes);
    assert.equal(fs.existsSync(stageDir), false);

    const emptyDb = createBetterSqliteDatabase(target, { fileMustExist: true });
    try {
      emptyDb.exec('DELETE FROM sessions;');
    } finally {
      emptyDb.close();
    }
    const adoptionRecordPath = ownerScopedPath(profileDir, ownerId, 'guest-adoption.json');
    fs.mkdirSync(path.dirname(adoptionRecordPath), { recursive: true });
    fs.writeFileSync(
      adoptionRecordPath,
      JSON.stringify({ status: 'adopting', selection: ALL_TRUE_SELECTION, decidedAt: Date.now() }),
    );
    const resumedAfterReboot = makeCoordinator(profileDir, ownerId);
    resumedAfterReboot.setState('awaiting');
    assert.deepEqual(
      await resumedAfterReboot.coordinator.ensureReadyForClient(ownerId, { accept: false }),
      { ready: true },
    );
    assert.equal(JSON.parse(fs.readFileSync(adoptionRecordPath, 'utf8')).status, 'adopted');

    const backupBytes = fs.readFileSync(target);
    fs.unlinkSync(target);
    fs.writeFileSync(target, backupBytes);
    assert.equal(readModelVisibilityAdoption(target), 'absent');
    assert.equal(readPublishedProviderKeyBatch(target), null);
  },
);
