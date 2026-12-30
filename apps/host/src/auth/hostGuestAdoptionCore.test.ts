import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_GUEST_ADOPTION_CAPABILITY, HOST_STARTUP_RESUME_CAPABILITY } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { requestHostLocalDbEnsureReady, type HostGuestAdoptionProgress } from '../../../desktop/src/main/hostGuestAdoptionClientCore.js';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import {
  createProductionLocalProfileDataMigrationDeps,
  LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX,
  localProfileDatabasePath,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { GUEST_ADOPTION_FAILED, GUEST_ADOPTION_OBSERVE, type GuestAdoptionRequest, type GuestAdoptionSelection } from '../../../desktop/src/shared/guestAdoption.js';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { createOwnerBoundaryStop, runOwnerBoundary } from '../agent/owner-boundary.ts';
import { assembleHostGuestAdoption } from '../assembly/guest-adoption.ts';
import { createHostServer } from '../server.mjs';
import {
  createHostGuestAdoptionCoordinator,
  createHostGuestAdoptionDeps,
  runHostEmptyCloudAdoptionBoundary,
  shouldReopenAfterHostEmptyCloudAdoption,
} from './hostGuestAdoptionCore.ts';

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedLocalProfile(profileDir: string) {
  const localDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, LOCAL_PROFILE_DATA_OWNER_ID);
  const db = createBetterSqliteDatabase(localDbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT, status TEXT DEFAULT 'active', hidden_at INTEGER);
      INSERT INTO sessions (id, title, source) VALUES ('sess-1', 'Local Task', 'desktop');
      CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER);
      INSERT INTO recent_workdirs (path, last_used_at) VALUES ('/tmp/local-project', 1000);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO schedules (id, name) VALUES ('sched-1', 'Morning Check');
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, status TEXT DEFAULT 'active', hidden_at INTEGER);
      INSERT INTO bot_profiles (id, display_name) VALUES ('bot-1', 'Local Partner');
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
  fs.mkdirSync(path.join(localOwnerDir, 'bots', 'bot-1'), { recursive: true });
  fs.writeFileSync(path.join(localOwnerDir, 'memory-settings.json'), JSON.stringify({ maker: true }), 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'user-memory', 'pref.md'), '# Pref\n', 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'sidebar-settings.json'), JSON.stringify({ collapsed: true }), 'utf8');
  fs.writeFileSync(path.join(localOwnerDir, 'bots', 'bot-1', 'config.json'), JSON.stringify({ name: 'Local Partner' }), 'utf8');

  const safeDir = path.join(profileDir, 'safe-storage');
  fs.mkdirSync(safeDir, { recursive: true });
  fs.writeFileSync(
    path.join(safeDir, `owner_${dataOwnerStorageKey(LOCAL_PROFILE_DATA_OWNER_ID)}_${customProviderSecretStorageKey('custom-openai', 'pi')}.enc`),
    Buffer.from('synthetic-local-key'),
  );
  return { localDbPath };
}

function readTableIds(dbFile: string, table: string): string[] {
  const db = createBetterSqliteDatabase(dbFile, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as Array<{ id: string }>).map(row => row.id);
  } finally {
    db.close();
  }
}

function createEmptyCloudDb(profileDir: string, ownerId: string): string {
  const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  const db = createBetterSqliteDatabase(targetDb);
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT, status TEXT DEFAULT 'active', hidden_at INTEGER);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, status TEXT DEFAULT 'active', hidden_at INTEGER);
    `);
  } finally {
    db.close();
  }
  return targetDb;
}

function markerPath(profileDir: string): string {
  return path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`);
}

const ALL_FALSE_SELECTION: GuestAdoptionSelection = {
  tasks: false,
  projects: false,
  schedules: false,
  memory: false,
  partners: false,
  customProviders: false,
  nativeSubscriptions: false,
};

test('fresh cloud login asks first without touching or claiming local data and asks again after restart', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-ask-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-fresh-1';
  const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  let state: 'uninitialized' | 'awaiting' | 'ready' = 'uninitialized';

  const makeCoordinator = () => createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });

  const first = makeCoordinator();
  assert.deepEqual(await first.prepareCloudOwner(ownerId, () => {}), { kind: 'decision-required' });
  state = 'awaiting';
  assert.equal(fs.existsSync(targetDb), false);
  assert.equal(fs.existsSync(markerPath(profileDir)), false);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json')), false);

  const offerReply = await first.ensureReadyForClient(ownerId, undefined);
  assert.equal(offerReply.ready, false);
  assert.ok('guestAdoption' in offerReply);
  assert.equal(offerReply.guestAdoption.counts.tasks, 1);
  assert.equal(offerReply.guestAdoption.counts.memory, 1);
  assert.equal(offerReply.guestAdoption.counts.partners, 1);
  assert.equal(offerReply.guestAdoption.counts.customProviders, 1);
  assert.equal(offerReply.guestAdoption.counts.nativeSubscriptions, 1);
  assert.equal(fs.existsSync(markerPath(profileDir)), false);

  const observed = await first.ensureReadyForClient(ownerId, GUEST_ADOPTION_OBSERVE);
  assert.equal(observed.ready, false);
  assert.ok('guestAdoption' in observed);
  assert.equal(fs.existsSync(markerPath(profileDir)), false);

  state = 'uninitialized';
  const restarted = makeCoordinator();
  assert.deepEqual(await restarted.prepareCloudOwner(ownerId, () => {}), { kind: 'decision-required' });
  state = 'awaiting';
  const reopenedOffer = await restarted.ensureReadyForClient(ownerId, undefined);
  assert.equal(reopenedOffer.ready, false);
  assert.ok('guestAdoption' in reopenedOffer);
});

test('partial selection transfers only chosen items with progress and claims provider keys only when selected', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-partial-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-partial-1';
  const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  let state: 'awaiting' | 'ready' = 'awaiting';
  let keptNative = 0;
  let transferredNative = 0;

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => { transferredNative += 1; return true; },
      keepNativeSubscriptionsWithGuest: () => { keptNative += 1; },
    }),
  });

  const progressEvents: HostGuestAdoptionProgress[] = [];
  const reply = await coordinator.ensureReadyForClient(
    ownerId,
    { accept: true, selection: { ...ALL_FALSE_SELECTION, tasks: true, memory: true } },
    (p) => progressEvents.push(p),
  );
  assert.deepEqual(reply, { ready: true });
  assert.equal(state, 'ready');
  assert.ok(progressEvents.some(p => p.phase === 'files'));
  assert.ok(progressEvents.some(p => p.phase === 'finishing' && p.fraction === 1));
  assert.deepEqual(readTableIds(targetDb, 'sessions'), ['sess-1']);
  assert.deepEqual(readTableIds(targetDb, 'bot_profiles'), []);
  assert.deepEqual(readTableIds(targetDb, 'custom_providers'), []);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'user-memory', 'pref.md')), true);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'bots', 'bot-1', 'config.json')), false);
  const copiedKey = path.join(
    profileDir,
    'safe-storage',
    `owner_${dataOwnerStorageKey(ownerId)}_${customProviderSecretStorageKey('custom-openai', 'pi')}.enc`,
  );
  assert.equal(fs.existsSync(copiedKey), false);
  assert.equal(keptNative, 1);
  assert.equal(transferredNative, 0);
  const record = JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), 'utf8'));
  assert.equal(record.status, 'adopted');

  const profileDirFull = makeTempDir(t, 'cindy-host-ga-keys-');
  seedLocalProfile(profileDirFull);
  const ownerFull = 'cloud-full-keys';
  let fullState: 'awaiting' | 'ready' = 'awaiting';
  let fullNativeTransferred = 0;
  const fullCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDirFull,
    isOwnerRuntimeReady: (id) => fullState === 'ready' && id === ownerFull,
    isAwaitingOwner: (id) => fullState === 'awaiting' && id === ownerFull,
    isOwnerDbOpen: (id) => fullState === 'ready' && id === ownerFull,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { fullState = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDirFull,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => fullState === 'ready' && id === ownerFull),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => { fullNativeTransferred += 1; return true; },
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  const fullReply = await fullCoordinator.ensureReadyForClient(ownerFull, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true, customProviders: true, nativeSubscriptions: true },
  });
  assert.deepEqual(fullReply, { ready: true });
  const transferredKey = path.join(
    profileDirFull,
    'safe-storage',
    `owner_${dataOwnerStorageKey(ownerFull)}_${customProviderSecretStorageKey('custom-openai', 'pi')}.enc`,
  );
  assert.equal(fs.readFileSync(transferredKey, 'utf8'), 'synthetic-local-key');
  assert.equal(fullNativeTransferred, 1);
});

test('declining adoption persists choice, leaves local data unclaimed, and never prompts on restart', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-skip-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-skip-1';
  let state: 'awaiting' | 'ready' = 'awaiting';
  let keptNative = 0;

  const makeCoordinator = () => createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => { keptNative += 1; },
    }),
  });

  const first = makeCoordinator();
  assert.deepEqual(await first.ensureReadyForClient(ownerId, { accept: false }), { ready: true });
  assert.equal(state, 'ready');
  assert.equal(keptNative, 1);
  assert.equal(fs.existsSync(markerPath(profileDir)), false);
  assert.equal(fs.existsSync(localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId)), false);
  const record = JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), 'utf8'));
  assert.equal(record.status, 'declined');

  state = 'awaiting';
  const restarted = makeCoordinator();
  assert.deepEqual(await restarted.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  state = 'ready';
  assert.deepEqual(await restarted.ensureReadyForClient(ownerId, undefined), { ready: true });
});

test('pre-existing desktop guest-adoption records are honored without re-prompting', async (t) => {
  for (const status of ['declined', 'skipped'] as const) {
    const profileDir = makeTempDir(t, `cindy-host-ga-desktop-${status}-`);
    seedLocalProfile(profileDir);
    const ownerId = `cloud-desktop-${status}`;
    const ownerDir = ownerScopedPath(profileDir, ownerId);
    fs.mkdirSync(ownerDir, { recursive: true });
    fs.writeFileSync(path.join(ownerDir, 'guest-adoption.json'), JSON.stringify({ status, decidedAt: 1000 }), 'utf8');

    const coordinator = createHostGuestAdoptionCoordinator({
      getUserDataDir: () => profileDir,
      isOwnerRuntimeReady: () => true,
      isAwaitingOwner: () => false,
      isOwnerDbOpen: () => false,
      assertWritableForClient: () => {},
      activateDeferredCloudRuntime: async () => {},
      createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
        userDataDir: profileDir,
        assertWritable,
        isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
        inspectNativeSubscriptions: () => 0,
        transferNativeSubscriptions: () => true,
        keepNativeSubscriptionsWithGuest: () => {},
      }),
    });
    assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
    assert.equal(fs.existsSync(markerPath(profileDir)), false);
  }
});

test('first Mac with existing cloud tasks and old local profile proceeds directly without prompt or mutation', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-first-mac-');
  const { localDbPath } = seedLocalProfile(profileDir);
  const ownerId = 'cloud-existing-mac';
  const cloudDb = createEmptyCloudDb(profileDir, ownerId);
  const db = createBetterSqliteDatabase(cloudDb);
  try {
    db.exec(`INSERT INTO sessions (id, title) VALUES ('cloud-task-1', 'Existing Cloud Task');`);
  } finally {
    db.close();
  }

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => id === ownerId,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: (id) => id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => id === ownerId),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });

  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  assert.deepEqual(await coordinator.ensureReadyForClient(ownerId, undefined), { ready: true });
  assert.deepEqual(readTableIds(cloudDb, 'sessions'), ['cloud-task-1']);
  assert.deepEqual(readTableIds(localDbPath, 'sessions'), ['sess-1']);
  assert.equal(fs.existsSync(markerPath(profileDir)), false);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json')), false);
});

test('existing empty cloud DB prompts and replaces cleanly, while an already-adopted emptied DB is not refilled', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-empty-db-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-empty-db';
  const emptyDb = createEmptyCloudDb(profileDir, ownerId);
  let state: 'awaiting' | 'ready' = 'awaiting';

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });

  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'decision-required' });
  const adopted = await coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.deepEqual(adopted, { ready: true });
  assert.deepEqual(readTableIds(emptyDb, 'sessions'), ['sess-1']);

  const db = createBetterSqliteDatabase(emptyDb);
  try { db.exec('DELETE FROM sessions;'); } finally { db.close(); }
  fs.rmSync(ownerScopedPath(profileDir, ownerId, 'guest-adoption.json'), { force: true });
  state = 'awaiting';
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  assert.deepEqual(readTableIds(emptyDb, 'sessions'), []);
});

test('interrupted mid-copy adoption resumes on restart and disk-full failure recovers cleanly on retry or skip', async (t) => {
  const resumeDir = makeTempDir(t, 'cindy-host-ga-resume-');
  const { localDbPath: resumeLocal } = seedLocalProfile(resumeDir);
  const resumeOwner = 'cloud-resume-1';
  const resumeCloudDb = localProfileDatabasePath({ userDataDir: resumeDir, dbFilePrefix: 'cindy' }, resumeOwner);
  fs.mkdirSync(ownerScopedPath(resumeDir, resumeOwner), { recursive: true });
  fs.writeFileSync(
    ownerScopedPath(resumeDir, resumeOwner, 'guest-adoption.json'),
    JSON.stringify({ status: 'adopting', decidedAt: 1000, selection: { ...ALL_FALSE_SELECTION, tasks: true, memory: true } }),
    'utf8',
  );
  fs.writeFileSync(resumeCloudDb, 'truncated-half-copy');
  fs.writeFileSync(
    `${resumeCloudDb}.local-profile-copy-pending`,
    JSON.stringify({ version: 1, attemptId: 'crash-1', phase: 'copying' }),
  );

  const resumeCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => resumeDir,
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: resumeDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  assert.deepEqual(await resumeCoordinator.prepareCloudOwner(resumeOwner, () => {}), { kind: 'proceed' });
  assert.deepEqual(readTableIds(resumeCloudDb, 'sessions'), ['sess-1']);
  assert.deepEqual(readTableIds(resumeLocal, 'sessions'), ['sess-1']);
  assert.equal(fs.existsSync(`${resumeCloudDb}.local-profile-copy-pending`), false);
  assert.equal(fs.existsSync(ownerScopedPath(resumeDir, resumeOwner, 'user-memory', 'pref.md')), true);
  assert.equal(
    JSON.parse(fs.readFileSync(ownerScopedPath(resumeDir, resumeOwner, 'guest-adoption.json'), 'utf8')).status,
    'adopted',
  );

  const enospcDir = makeTempDir(t, 'cindy-host-ga-enospc-');
  const { localDbPath: enospcLocal } = seedLocalProfile(enospcDir);
  const enospcOwner = 'cloud-enospc-1';
  const enospcCloudDb = localProfileDatabasePath({ userDataDir: enospcDir, dbFilePrefix: 'cindy' }, enospcOwner);
  let diskFull = true;
  let state: 'awaiting' | 'ready' = 'awaiting';
  const realFs = createProductionLocalProfileDataMigrationDeps(enospcDir, 'cindy').fs;

  const makeEnospcCoordinator = () => createHostGuestAdoptionCoordinator({
    getUserDataDir: () => enospcDir,
    startupFallbackDelayMs: 5,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === enospcOwner,
    isAwaitingOwner: (id) => state === 'awaiting' && id === enospcOwner,
    isOwnerDbOpen: (id) => state === 'ready' && id === enospcOwner,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: enospcDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === enospcOwner),
      migrationFs: {
        ...realFs,
        backupDatabase: async (src, dst, onProgress) => {
          if (diskFull) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          await realFs.backupDatabase(src, dst, onProgress);
        },
      },
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });

  const first = makeEnospcCoordinator();
  const failed = await first.ensureReadyForClient(enospcOwner, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true, memory: true },
  });
  assert.equal(failed.ready, false);
  assert.ok('error' in failed && failed.error.code === GUEST_ADOPTION_FAILED);
  assert.equal(fs.existsSync(enospcCloudDb), false);
  assert.equal(fs.existsSync(ownerScopedPath(enospcDir, enospcOwner, 'user-memory', 'pref.md')), false);
  assert.deepEqual(readTableIds(enospcLocal, 'sessions'), ['sess-1']);

  const restartedStillFull = makeEnospcCoordinator();
  assert.deepEqual(await restartedStillFull.prepareCloudOwner(enospcOwner, () => {}, { startup: true }), { kind: 'decision-required' });
  restartedStillFull.onClientAttachment(false);
  assert.equal(state, 'awaiting');

  const skippedAfterFail = await restartedStillFull.ensureReadyForClient(enospcOwner, { accept: false });
  assert.deepEqual(skippedAfterFail, { ready: true });
  assert.equal(state, 'ready');
  assert.equal(fs.existsSync(enospcCloudDb), false);
  assert.equal(fs.existsSync(ownerScopedPath(enospcDir, enospcOwner, 'user-memory', 'pref.md')), false);
  assert.deepEqual(readTableIds(enospcLocal, 'sessions'), ['sess-1']);
  assert.equal(
    JSON.parse(fs.readFileSync(ownerScopedPath(enospcDir, enospcOwner, 'guest-adoption.json'), 'utf8')).status,
    'declined',
  );

  diskFull = false;
  fs.rmSync(ownerScopedPath(enospcDir, enospcOwner, 'guest-adoption.json'), { force: true });
  fs.writeFileSync(
    ownerScopedPath(enospcDir, enospcOwner, 'guest-adoption.json'),
    JSON.stringify({ status: 'adopting', decidedAt: 1000, selection: { ...ALL_FALSE_SELECTION, tasks: true } }),
    'utf8',
  );
  state = 'awaiting';
  const retried = await makeEnospcCoordinator().ensureReadyForClient(enospcOwner, undefined);
  assert.deepEqual(retried, { ready: true });
  assert.deepEqual(readTableIds(enospcCloudDb, 'sessions'), ['sess-1']);
});

test('headless unattended host never blocks, and boot auto-start without desktop opens clean cloud DB while still prompting desktop later', async (t) => {
  const unattendedDir = makeTempDir(t, 'cindy-host-ga-unattended-');
  seedLocalProfile(unattendedDir);
  const unattendedOwner = 'cloud-unattended-1';
  const unattendedCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => unattendedDir,
    isUnattended: () => true,
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: unattendedDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  assert.deepEqual(await unattendedCoordinator.prepareCloudOwner(unattendedOwner, () => {}, { startup: true }), { kind: 'proceed' });
  assert.equal(fs.existsSync(markerPath(unattendedDir)), false);
  assert.equal(fs.existsSync(ownerScopedPath(unattendedDir, unattendedOwner, 'guest-adoption.json')), false);

  const bootDir = makeTempDir(t, 'cindy-host-ga-boot-phone-');
  seedLocalProfile(bootDir);
  const bootOwner = 'cloud-boot-1';
  let state: 'awaiting' | 'ready' = 'awaiting';
  let cloudDbPath = '';
  let resolveFallbackActivated!: () => void;
  const fallbackActivated = new Promise<void>(resolve => { resolveFallbackActivated = resolve; });
  let triggerFallbackTimer: (() => void) | null = null;

  const bootCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => bootDir,
    startupFallbackDelayMs: 15_000,
    scheduleTimer: (fn) => {
      triggerFallbackTimer = fn;
      return () => { if (triggerFallbackTimer === fn) triggerFallbackTimer = null; };
    },
    isOwnerRuntimeReady: (id) => state === 'ready' && id === bootOwner,
    isAwaitingOwner: (id) => state === 'awaiting' && id === bootOwner,
    isOwnerDbOpen: (id) => state === 'ready' && id === bootOwner,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async (ownerId) => {
      cloudDbPath = createEmptyCloudDb(bootDir, ownerId);
      state = 'ready';
      resolveFallbackActivated();
    },
    adoptIntoEmptyOpenCloudRuntime: (ownerId, runAdoption) => runHostEmptyCloudAdoptionBoundary({
      ownerId,
      beginHandoff: async () => () => {},
      freezeOwnerRequests: () => {},
      resumeOwnerRequests: () => {},
      runBoundary: async (steps) => {
        await steps.beforeDispose();
        await steps.dispose();
        return { result: await steps.afterDispose(), errors: [] };
      },
      beforeDispose: async () => {},
      disposeRuntime: async () => { state = 'awaiting'; },
      restoreAuth: () => {},
      markAwaitingOnError: () => { state = 'awaiting'; },
      runAdoption: () => runAdoption(() => {}),
      reopenRuntime: async () => { state = 'ready'; },
    }),
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: bootDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === bootOwner),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => bootCoordinator.dispose());

  assert.deepEqual(await bootCoordinator.prepareCloudOwner(bootOwner, () => {}, { startup: true }), { kind: 'decision-required' });
  const fireFallback = triggerFallbackTimer as (() => void) | null;
  assert.ok(fireFallback);
  fireFallback();
  await fallbackActivated;
  assert.equal(state, 'ready');
  assert.equal(bootCoordinator.shouldDeferDefaultBot(bootOwner), true);
  assert.equal(fs.existsSync(markerPath(bootDir)), false);

  const lateDesktopOffer = await bootCoordinator.ensureReadyForClient(bootOwner, undefined);
  assert.equal(lateDesktopOffer.ready, false);
  assert.ok('guestAdoption' in lateDesktopOffer);

  const lateDesktopAdopt = await bootCoordinator.ensureReadyForClient(bootOwner, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.deepEqual(lateDesktopAdopt, { ready: true });
  assert.equal(state, 'ready');
  assert.deepEqual(readTableIds(cloudDbPath, 'sessions'), ['sess-1']);

  const phoneBusyDir = makeTempDir(t, 'cindy-host-ga-phone-wrote-');
  seedLocalProfile(phoneBusyDir);
  const phoneOwner = 'cloud-phone-wrote';
  const phoneDb = createEmptyCloudDb(phoneBusyDir, phoneOwner);
  const pdb = createBetterSqliteDatabase(phoneDb);
  try { pdb.exec(`INSERT INTO sessions (id, title) VALUES ('phone-task-1', 'Started From Phone');`); } finally { pdb.close(); }
  const phoneCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => phoneBusyDir,
    isOwnerRuntimeReady: (id) => id === phoneOwner,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: (id) => id === phoneOwner,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: phoneBusyDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => id === phoneOwner),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  assert.deepEqual(await phoneCoordinator.ensureReadyForClient(phoneOwner, undefined), { ready: true });
  assert.deepEqual(readTableIds(phoneDb, 'sessions'), ['phone-task-1']);
  assert.equal(fs.existsSync(markerPath(phoneBusyDir)), false);
});

test('version compatibility: old desktop unblocks new host on attach, new desktop streams NDJSON from new host and tolerates 404 from old host', async (t) => {
  const token = 'test-host-token';
  const instanceId = 'inst-compat-1';
  const profileDir = makeTempDir(t, 'cindy-host-ga-http-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-http-1';
  let state: 'awaiting' | 'ready' = 'awaiting';
  let resolveLegacyActivated!: () => void;
  const legacyActivated = new Promise<void>(resolve => { resolveLegacyActivated = resolve; });

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    startupFallbackDelayMs: 60_000,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {
      state = 'ready';
      resolveLegacyActivated();
    },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => coordinator.dispose());
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}, { startup: true }), { kind: 'decision-required' });

  const hostServer = createHostServer({
    token,
    instanceId,
    probe: () => ({ pid: process.pid, runtime: { state: state === 'ready' ? 'ready' : 'awaiting-guest-adoption' }, remote: { status: 'online' } }),
    isOwnerReady: () => state === 'ready',
    onClientAttachment: (supports: boolean) => coordinator.onClientAttachment(supports),
    ensureLocalDbReady: (
      input: { ownerId: string; guestAdoption?: GuestAdoptionRequest },
      onProgress?: (progress: HostGuestAdoptionProgress) => void,
    ) => coordinator.ensureReadyForClient(input.ownerId, input.guestAdoption, onProgress),
  });
  await new Promise<void>(resolve => hostServer.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => hostServer.close(() => resolve())));
  const addr = hostServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const oldAttach = await fetch(`${baseUrl}/control/attachment`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: [HOST_STARTUP_RESUME_CAPABILITY] }),
  });
  assert.equal(oldAttach.status, 200);
  const oldAttachBody = await oldAttach.json() as { capabilities: string[] };
  assert.ok(oldAttachBody.capabilities.includes(HOST_GUEST_ADOPTION_CAPABILITY));
  await legacyActivated;
  assert.equal(state, 'ready');
  assert.equal(fs.existsSync(markerPath(profileDir)), false);

  const newAttach = await fetch(`${baseUrl}/control/attachment`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: [HOST_STARTUP_RESUME_CAPABILITY, HOST_GUEST_ADOPTION_CAPABILITY] }),
  });
  assert.equal(newAttach.status, 200);
  state = 'awaiting';
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}, { startup: true }), { kind: 'decision-required' });
  assert.equal(state, 'awaiting');

  const untrusted = await fetch(`${baseUrl}/api/local-db/ensure-ready`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ userId: ownerId }),
  });
  assert.equal(untrusted.status, 409);

  const offer = await requestHostLocalDbEnsureReady({ baseUrl, token, instanceId }, { userId: ownerId });
  assert.equal(offer.ready, false);
  assert.ok('guestAdoption' in offer);
  assert.equal(offer.guestAdoption.counts.tasks, 1);

  const streamed: HostGuestAdoptionProgress[] = [];
  const accepted = await requestHostLocalDbEnsureReady(
    { baseUrl, token, instanceId },
    { userId: ownerId, guestAdoption: { accept: true, selection: { ...ALL_FALSE_SELECTION, tasks: true } } },
    (progress) => streamed.push(progress),
  );
  assert.deepEqual(accepted, { ready: true });
  assert.ok(streamed.length > 0);
  assert.ok(streamed.some(p => p.phase === 'finishing' && p.fraction === 1));
  assert.equal(state, 'ready');

  const oldHost = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>(resolve => oldHost.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => oldHost.close(() => resolve())));
  const oldAddr = oldHost.address();
  assert.ok(oldAddr && typeof oldAddr !== 'string');
  const compatReply = await requestHostLocalDbEnsureReady(
    { baseUrl: `http://127.0.0.1:${oldAddr.port}`, token, instanceId },
    { userId: ownerId },
  );
  assert.deepEqual(compatReply, { ready: true });
});

test('teardown failure in beforeDispose or disposeRuntime aborts late adoption without touching DB, logs failed step, and lets user retry', async (t) => {
  for (const failingStep of ['beforeDispose', 'dispose'] as const) {
    const profileDir = makeTempDir(t, `cindy-host-ga-teardown-${failingStep}-`);
    seedLocalProfile(profileDir);
    const ownerId = `cloud-teardown-${failingStep}`;
    const cloudDbPath = createEmptyCloudDb(profileDir, ownerId);
    const dbBytesBefore = fs.readFileSync(cloudDbPath);
    let state: 'awaiting' | 'ready' = 'ready';
    let injectFailure = true;
    let adoptionRuns = 0;
    let reopenRuns = 0;
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const boundaryStop = createOwnerBoundaryStop({ beginStop: () => {} });

    const coordinator = createHostGuestAdoptionCoordinator({
      getUserDataDir: () => profileDir,
      hasNativeClient: () => true,
      isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
      isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
      isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
      assertWritableForClient: () => {},
      activateDeferredCloudRuntime: async () => { state = 'ready'; },
      adoptIntoEmptyOpenCloudRuntime: (id, runAdoption) => runHostEmptyCloudAdoptionBoundary({
        ownerId: id,
        beginHandoff: async () => () => {},
        freezeOwnerRequests: () => {},
        resumeOwnerRequests: () => {},
        runBoundary: (steps) => runOwnerBoundary(boundaryStop, steps),
        beforeDispose: async () => {
          if (injectFailure && failingStep === 'beforeDispose') {
            throw new Error('retireRemoteDaemon failed before dispose');
          }
        },
        disposeRuntime: async () => {
          if (injectFailure && failingStep === 'dispose') {
            throw new Error('closeStorage failed: handle still locked');
          }
          state = 'awaiting';
        },
        restoreAuth: () => {},
        markAwaitingOnError: () => { state = 'awaiting'; },
        runAdoption: () => {
          adoptionRuns += 1;
          return runAdoption(() => {});
        },
        shouldReopen: shouldReopenAfterHostEmptyCloudAdoption,
        reopenRuntime: async () => {
          reopenRuns += 1;
          state = 'ready';
        },
        log: { warn: (message, fields) => warnings.push({ message, fields }) },
      }),
      createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
        userDataDir: profileDir,
        assertWritable,
        isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
        inspectNativeSubscriptions: () => 0,
        transferNativeSubscriptions: () => true,
        keepNativeSubscriptionsWithGuest: () => {},
      }),
      log: { warn: (message, fields) => warnings.push({ message, fields }) },
    });

    const failed = await coordinator.ensureReadyForClient(ownerId, {
      accept: true,
      selection: { ...ALL_FALSE_SELECTION, tasks: true },
    });
    assert.equal(failed.ready, false);
    assert.ok('error' in failed && failed.error.code === GUEST_ADOPTION_FAILED);
    assert.equal(adoptionRuns, 0, `adoption must not run when ${failingStep} failed`);
    assert.equal(reopenRuns, 0, `runtime must not reopen when ${failingStep} failed`);
    assert.equal(state, 'awaiting');
    assert.deepEqual(fs.readFileSync(cloudDbPath), dbBytesBefore);
    assert.deepEqual(readTableIds(cloudDbPath, 'sessions'), []);
    assert.ok(
      warnings.some(w => Array.isArray(w.fields?.failedSteps) && (w.fields.failedSteps as string[]).includes(failingStep)),
      `expected failedSteps to record ${failingStep}`,
    );

    injectFailure = false;
    const retried = await coordinator.ensureReadyForClient(ownerId, {
      accept: true,
      selection: { ...ALL_FALSE_SELECTION, tasks: true },
    });
    assert.deepEqual(retried, { ready: true });
    assert.equal(state, 'ready');
    assert.deepEqual(readTableIds(cloudDbPath, 'sessions'), ['sess-1']);
  }
});

test('publication-recovery-failed during late adoption does not reopen or report ready on retry', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-pub-fail-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-pub-fail';
  createEmptyCloudDb(profileDir, ownerId);
  let state: 'awaiting' | 'ready' = 'ready';
  let reopenRuns = 0;
  let onReopenedRuns = 0;
  let failPublicationRecovery = true;
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    hasNativeClient: () => true,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { state = 'ready'; },
    adoptIntoEmptyOpenCloudRuntime: (id, runAdoption) => runHostEmptyCloudAdoptionBoundary({
      ownerId: id,
      beginHandoff: async () => () => {},
      freezeOwnerRequests: () => {},
      resumeOwnerRequests: () => {},
      runBoundary: async (steps) => {
        await steps.beforeDispose();
        await steps.dispose();
        return { result: await steps.afterDispose(), errors: [] };
      },
      beforeDispose: async () => {},
      disposeRuntime: async () => { state = 'awaiting'; },
      restoreAuth: () => {},
      markAwaitingOnError: () => { state = 'awaiting'; },
      runAdoption: () => runAdoption(() => {}),
      shouldReopen: shouldReopenAfterHostEmptyCloudAdoption,
      reopenRuntime: async () => {
        reopenRuns += 1;
        state = 'ready';
      },
      onReopened: () => { onReopenedRuns += 1; },
    }),
    createDeps: (assertWritable, isOwnerDbOpen) => {
      const base = createHostGuestAdoptionDeps({
        userDataDir: profileDir,
        assertWritable,
        isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
        migrationFs: {
          ...realFs,
          backupDatabase: async (src, dst, onProgress) => {
            if (failPublicationRecovery) throw new Error('EIO: interrupted publish');
            await realFs.backupDatabase(src, dst, onProgress);
          },
        },
        inspectNativeSubscriptions: () => 0,
        transferNativeSubscriptions: () => true,
        keepNativeSubscriptionsWithGuest: () => {},
      });
      return {
        ...base,
        recoverDatabasePublication: async (id) => {
          if (failPublicationRecovery) return false;
          return base.recoverDatabasePublication(id);
        },
      };
    },
  });

  const first = await coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.equal(first.ready, false);
  assert.ok('error' in first && first.error.code === 'DB_INIT_FAILED');
  assert.equal(state, 'awaiting');
  assert.equal(reopenRuns, 0);
  assert.equal(onReopenedRuns, 0);

  const secondWhileStillBroken = await coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.equal(secondWhileStillBroken.ready, false);
  assert.ok('error' in secondWhileStillBroken && secondWhileStillBroken.error.code === 'DB_INIT_FAILED');
  assert.equal(state, 'awaiting');

  failPublicationRecovery = false;
  const recovered = await coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.deepEqual(recovered, { ready: true });
  assert.equal(state, 'ready');
});

test('activateDeferredCloudRuntime failure leaves awaiting state intact so retries succeed', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-activate-retry-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-activate-retry';
  const runtime = { state: 'awaiting-guest-adoption', owner: ownerId as string | null, storage: 'unopened' };
  let activeOwner: string | null = null;
  let authClosed = false;
  let authenticated = true;
  let accountUserId: string | null = ownerId;
  let failOpen = true;
  let openAttempts = 0;
  let ownerGeneration = 1;

  const coordinator = assembleHostGuestAdoption({
    getUserDataDir: () => profileDir,
    isUnattended: () => false,
    server: () => ({
      hasNativeClient: () => true,
      freezeOwnerRequests: () => {},
      pauseOwnerRequests: async () => {},
      resumeOwnerRequests: () => {},
    }),
    waitForStartup: async () => {},
    isShuttingDown: () => false,
    isAuthClosed: () => authClosed,
    setAuthClosed: (closed) => { authClosed = closed; },
    isBoundaryPending: () => false,
    isAuthenticated: () => authenticated,
    getAccountUserId: () => accountUserId,
    getActiveOwner: () => activeOwner,
    runtime,
    isSessionStorageOpen: () => activeOwner !== null,
    isHeldForDesktop: () => false,
    getProfileAdmission: () => null,
    getOwnerGeneration: () => ownerGeneration,
    getHoldGeneration: () => 0,
    captureAuth: () => ({ user: { id: accountUserId }, token: 'tok', deviceId: 'dev', realm: 'global' }),
    restoreAuth: (saved) => {
      accountUserId = (saved.user as { id: string | null } | null)?.id ?? null;
      authenticated = true;
      authClosed = false;
    },
    ensureRuntimeForAdoption: async (id) => {
      openAttempts += 1;
      ownerGeneration += 1;
      if (failOpen) throw new Error('TRANSIENT_OPEN_FAILURE');
      activeOwner = id;
      runtime.state = 'ready';
      runtime.owner = id;
      runtime.storage = 'ready';
    },
    startDeviceLink: () => {},
    attachRemoteDaemon: () => {},
    hasRemoteDaemon: () => false,
    startRemoteWorkers: async () => {},
    scheduleAuthRefresh: () => {},
    startLinuxCloudGuestCommands: () => {},
    stopCloudGuestCommands: () => {},
    endAuthRefreshes: () => {},
    retireRemoteDaemon: async () => {},
    signOutSshAccess: async () => {},
    cleanupPendingConfirmations: () => {},
    waitAuthRefreshFlight: async () => {},
    recoverSkills: () => {},
    beginHandoff: async () => () => {},
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    disposeRuntime: async () => {
      activeOwner = null;
      authenticated = false;
      accountUserId = null;
      runtime.state = 'uninitialized';
      runtime.owner = null;
      runtime.storage = 'unopened';
    },
    prepareDefaultBot: () => {},
  });

  const firstAttempt = await coordinator.ensureReadyForClient(ownerId, { accept: false });
  assert.equal(firstAttempt.ready, false);
  assert.ok('error' in firstAttempt && firstAttempt.error.code === 'DB_INIT_FAILED');
  assert.equal(runtime.state, 'awaiting-guest-adoption');
  assert.equal(runtime.owner, ownerId);
  assert.equal(authenticated, true);

  failOpen = false;
  const secondAttempt = await coordinator.ensureReadyForClient(ownerId, { accept: false });
  assert.deepEqual(secondAttempt, { ready: true });
  assert.equal(openAttempts, 2);
  assert.equal(runtime.state, 'ready');
  assert.equal(activeOwner, ownerId);
});

test('late adoption reattaches remote daemon after releasing the adoption boundary', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-daemon-reattach-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-daemon-reattach';
  createEmptyCloudDb(profileDir, ownerId);
  const runtime = { state: 'ready', owner: ownerId as string | null, storage: 'ready' };
  let activeOwner: string | null = ownerId;
  let authClosed = false;
  let authenticated = true;
  let accountUserId: string | null = ownerId;
  let boundaryPending = false;
  let remoteDaemonAttached = true;
  const attachCallsWhileBoundary: boolean[] = [];

  const coordinator = assembleHostGuestAdoption({
    getUserDataDir: () => profileDir,
    isUnattended: () => false,
    server: () => ({
      hasNativeClient: () => true,
      freezeOwnerRequests: () => {},
      pauseOwnerRequests: async () => {},
      resumeOwnerRequests: () => {},
    }),
    waitForStartup: async () => {},
    isShuttingDown: () => false,
    isAuthClosed: () => authClosed,
    setAuthClosed: (closed) => { authClosed = closed; },
    isBoundaryPending: () => boundaryPending,
    isAuthenticated: () => authenticated,
    getAccountUserId: () => accountUserId,
    getActiveOwner: () => activeOwner,
    runtime,
    isSessionStorageOpen: () => activeOwner !== null,
    isHeldForDesktop: () => false,
    getProfileAdmission: () => null,
    getOwnerGeneration: () => 1,
    getHoldGeneration: () => 0,
    captureAuth: () => ({ user: { id: accountUserId }, token: 'tok', deviceId: 'dev', realm: 'global' }),
    restoreAuth: (saved) => {
      accountUserId = (saved.user as { id: string | null } | null)?.id ?? null;
      authenticated = true;
      authClosed = false;
    },
    ensureRuntimeForAdoption: async (id) => {
      activeOwner = id;
      runtime.state = 'ready';
      runtime.owner = id;
      runtime.storage = 'ready';
    },
    startDeviceLink: () => {},
    attachRemoteDaemon: () => {
      attachCallsWhileBoundary.push(boundaryPending);
      if (!boundaryPending) remoteDaemonAttached = true;
    },
    hasRemoteDaemon: () => remoteDaemonAttached,
    startRemoteWorkers: async () => {},
    scheduleAuthRefresh: () => {},
    startLinuxCloudGuestCommands: () => {},
    stopCloudGuestCommands: () => {},
    endAuthRefreshes: () => {},
    retireRemoteDaemon: async () => { remoteDaemonAttached = false; },
    signOutSshAccess: async () => {},
    cleanupPendingConfirmations: () => {},
    waitAuthRefreshFlight: async () => {},
    recoverSkills: () => {},
    beginHandoff: async () => {
      boundaryPending = true;
      return () => { boundaryPending = false; };
    },
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    disposeRuntime: async () => {
      activeOwner = null;
      runtime.state = 'uninitialized';
      runtime.owner = null;
      runtime.storage = 'unopened';
    },
    prepareDefaultBot: () => {},
  });

  const result = await coordinator.ensureReadyForClient(ownerId, {
    accept: true,
    selection: { ...ALL_FALSE_SELECTION, tasks: true },
  });
  assert.deepEqual(result, { ready: true });
  assert.equal(boundaryPending, false);
  assert.equal(remoteDaemonAttached, true);
  assert.deepEqual(attachCallsWhileBoundary, [false]);
});

test('late adoption releases the session boundary before reopening the runtime and keeps owner requests frozen until then', async () => {
  const calls: string[] = [];
  await runHostEmptyCloudAdoptionBoundary({
    ownerId: 'cloud-release-first',
    beginHandoff: async () => () => { calls.push('release'); },
    freezeOwnerRequests: () => { calls.push('freeze'); },
    resumeOwnerRequests: () => { calls.push('resume'); },
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    restoreAuth: () => {},
    markAwaitingOnError: () => {},
    runAdoption: async () => ({ kind: 'adopted' } as const),
    shouldReopen: shouldReopenAfterHostEmptyCloudAdoption,
    reopenRuntime: async () => { calls.push('reopen'); },
    onReopened: () => { calls.push('onReopened'); },
  });
  assert.deepEqual(calls, ['freeze', 'release', 'reopen', 'resume', 'onReopened']);
});

test('cloud login without desktop and desktop quit during unanswered prompt both fall back cleanly, except during half-adoption recovery', async (t) => {
  const loginDir = makeTempDir(t, 'cindy-host-ga-login-headless-');
  seedLocalProfile(loginDir);
  const loginOwner = 'cloud-login-headless';
  let loginState: 'awaiting' | 'ready' = 'awaiting';
  let pendingTimer: (() => void) | null = null;
  let resolveLoginOpen!: () => void;
  const loginOpened = new Promise<void>(resolve => { resolveLoginOpen = resolve; });

  const loginCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => loginDir,
    hasNativeClient: () => false,
    startupFallbackDelayMs: 15_000,
    scheduleTimer: (fn) => {
      pendingTimer = fn;
      return () => { if (pendingTimer === fn) pendingTimer = null; };
    },
    isOwnerRuntimeReady: (id) => loginState === 'ready' && id === loginOwner,
    isAwaitingOwner: (id) => loginState === 'awaiting' && id === loginOwner,
    isOwnerDbOpen: (id) => loginState === 'ready' && id === loginOwner,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { loginState = 'ready'; resolveLoginOpen(); },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: loginDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => loginState === 'ready' && id === loginOwner),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => loginCoordinator.dispose());
  loginCoordinator.onClientAttachment(true);
  assert.deepEqual(await loginCoordinator.prepareCloudOwner(loginOwner, () => {}), { kind: 'decision-required' });
  const fireLoginFallback = pendingTimer as (() => void) | null;
  assert.ok(fireLoginFallback, 'login without desktop must schedule fallback timer');
  fireLoginFallback();
  await loginOpened;
  assert.equal(loginState, 'ready');

  const quitDir = makeTempDir(t, 'cindy-host-ga-desktop-quit-');
  seedLocalProfile(quitDir);
  const quitOwner = 'cloud-desktop-quit';
  let quitState: 'awaiting' | 'ready' = 'awaiting';
  let desktopConnected = true;
  let quitTimer: (() => void) | null = null;
  let resolveQuitOpen!: () => void;
  const quitOpened = new Promise<void>(resolve => { resolveQuitOpen = resolve; });

  const quitCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => quitDir,
    hasNativeClient: () => desktopConnected,
    startupFallbackDelayMs: 15_000,
    scheduleTimer: (fn) => {
      quitTimer = fn;
      return () => { if (quitTimer === fn) quitTimer = null; };
    },
    isOwnerRuntimeReady: (id) => quitState === 'ready' && id === quitOwner,
    isAwaitingOwner: (id) => quitState === 'awaiting' && id === quitOwner,
    isOwnerDbOpen: (id) => quitState === 'ready' && id === quitOwner,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { quitState = 'ready'; resolveQuitOpen(); },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: quitDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => quitState === 'ready' && id === quitOwner),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => quitCoordinator.dispose());
  quitCoordinator.onClientAttachment(true);
  assert.deepEqual(await quitCoordinator.prepareCloudOwner(quitOwner, () => {}), { kind: 'decision-required' });
  assert.equal(quitTimer, null, 'timer stays off while supported desktop is connected');
  const offer = await quitCoordinator.ensureReadyForClient(quitOwner, undefined);
  assert.equal(offer.ready, false);
  assert.ok('guestAdoption' in offer);
  assert.equal(quitTimer, null);

  desktopConnected = false;
  quitCoordinator.onNativeClientChanged(false);
  const fireQuitFallback = quitTimer as (() => void) | null;
  assert.ok(fireQuitFallback, 'disconnecting desktop must arm fallback timer');
  fireQuitFallback();
  await quitOpened;
  assert.equal(quitState, 'ready');

  const recDir = makeTempDir(t, 'cindy-host-ga-recovery-no-fallback-');
  seedLocalProfile(recDir);
  const recOwner = 'cloud-recovery-pending';
  fs.mkdirSync(ownerScopedPath(recDir, recOwner), { recursive: true });
  fs.writeFileSync(
    ownerScopedPath(recDir, recOwner, 'guest-adoption.json'),
    JSON.stringify({ status: 'adopting', decidedAt: 1000, selection: { ...ALL_FALSE_SELECTION, tasks: true } }),
    'utf8',
  );
  let recTimer: (() => void) | null = null;
  const realFs = createProductionLocalProfileDataMigrationDeps(recDir, 'cindy').fs;
  const recCoordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => recDir,
    hasNativeClient: () => false,
    startupFallbackDelayMs: 15_000,
    scheduleTimer: (fn) => {
      recTimer = fn;
      return () => { if (recTimer === fn) recTimer = null; };
    },
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: (id) => id === recOwner,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { assert.fail('must not activate clean DB during recovery'); },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: recDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
      migrationFs: {
        ...realFs,
        backupDatabase: async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); },
      },
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => recCoordinator.dispose());
  assert.deepEqual(await recCoordinator.prepareCloudOwner(recOwner, () => {}), { kind: 'decision-required' });
  recCoordinator.onNativeClientChanged(false);
  assert.equal(recTimer, null, 'recovery-pending state must never schedule clean fallback');

  const transitions: boolean[] = [];
  let resolveDisconnect!: () => void;
  const disconnected = new Promise<void>(resolve => { resolveDisconnect = resolve; });
  const srv = createHostServer({
    token: 'tok-native-watch',
    instanceId: 'inst-native-watch',
    probe: () => ({ pid: process.pid, runtime: { state: 'awaiting-guest-adoption' } }),
    events: { subscribe: () => () => {}, replay: () => ({ events: [], seq: 0, runtime: 'r1' }) },
    onNativeClientChanged: (connected: boolean) => {
      transitions.push(connected);
      if (!connected) resolveDisconnect();
    },
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => srv.close(() => resolve())));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${addr.port}/events`, {
    headers: { authorization: 'Bearer tok-native-watch', 'x-cindy-host-instance': 'inst-native-watch' },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body?.getReader();
  assert.ok(reader);
  await reader.read();
  assert.deepEqual(transitions, [true]);
  ac.abort();
  await reader.cancel().catch(() => undefined);
  await disconnected;
  assert.deepEqual(transitions, [true, false]);
});

test('late adoption settles pending native subscription transfer after the boundary is released and before the runtime reopens', async () => {
  const calls: string[] = [];
  await runHostEmptyCloudAdoptionBoundary({
    ownerId: 'cloud-native-transfer',
    beginHandoff: async () => () => { calls.push('release'); },
    freezeOwnerRequests: () => {},
    resumeOwnerRequests: () => {},
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    restoreAuth: () => {},
    markAwaitingOnError: () => {},
    runAdoption: async () => ({ kind: 'adopted' } as const),
    afterRelease: async () => { calls.push('settle'); },
    reopenRuntime: async () => { calls.push('reopen'); },
  });
  assert.deepEqual(calls, ['release', 'settle', 'reopen']);
});

test('an unanswered prompt keeps the clean-open fallback off even when a supported desktop re-attaches without an event stream', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-prompt-no-rearm-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-prompt-no-rearm';
  let timer: (() => void) | null = null;
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    hasNativeClient: () => false,
    startupFallbackDelayMs: 15_000,
    scheduleTimer: (fn) => {
      timer = fn;
      return () => { if (timer === fn) timer = null; };
    },
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: (id) => id === ownerId,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { assert.fail('must not open a clean database while the prompt is unanswered'); },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => coordinator.dispose());
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'decision-required' });
  assert.ok(timer, 'no desktop has attached yet, so the fallback is armed');
  const offer = await coordinator.ensureReadyForClient(ownerId, undefined);
  assert.equal(offer.ready, false);
  assert.ok('guestAdoption' in offer);
  assert.equal(timer, null);
  coordinator.onClientAttachment(true);
  assert.equal(timer, null);
});

test('guest adoption on the client path uses one writable guard captured when the request starts', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-captured-guard-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-captured-guard';
  let captures = 0;
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: (id) => id === ownerId,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => { assert.fail('the captured guard must replace the per-call check'); },
    captureWritableGuard: () => {
      captures += 1;
      return () => { throw new Error('profile hold changed during local profile adoption'); };
    },
    activateDeferredCloudRuntime: async () => { assert.fail('adoption must not continue after the profile hold changed'); },
  });
  t.after(() => coordinator.dispose());
  const reply = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection: { ...ALL_FALSE_SELECTION, tasks: true } });
  assert.equal(reply.ready, false);
  assert.ok('error' in reply);
  assert.equal(reply.error.code, 'DB_INIT_FAILED');
  assert.equal(captures, 1);
});

test('late adoption stays closed and retryable when the post-boundary native transfer fails', async () => {
  const calls: string[] = [];
  await assert.rejects(runHostEmptyCloudAdoptionBoundary({
    ownerId: 'cloud-native-transfer-fail',
    beginHandoff: async () => () => {},
    freezeOwnerRequests: () => {},
    resumeOwnerRequests: () => {},
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => {},
    restoreAuth: () => {},
    markAwaitingOnError: () => { calls.push('awaiting'); },
    runAdoption: async () => ({ kind: 'adopted' } as const),
    afterRelease: async () => { throw new Error('native subscription transfer is still pending'); },
    reopenRuntime: async () => { calls.push('reopen'); },
  }), /still pending/);
  assert.deepEqual(calls, ['awaiting']);
});

test('clean opens that no desktop prompt can settle do not keep the default partner deferred', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-unattended-defer-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-unattended-defer';
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isUnattended: () => true,
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? (() => false),
      inspectNativeSubscriptions: () => 0,
      transferNativeSubscriptions: () => true,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => coordinator.dispose());
  assert.equal(coordinator.shouldDeferDefaultBot(ownerId), true);
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  assert.equal(coordinator.shouldDeferDefaultBot(ownerId), false);
});

test('a pending native transfer after accepting keeps the runtime closed and retryable', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-native-pending-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-native-pending';
  let state: 'awaiting' | 'ready' = 'awaiting';
  let transferOk = false;
  let activations = 0;
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: (id) => state === 'ready' && id === ownerId,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => { activations += 1; state = 'ready'; },
    createDeps: (assertWritable, isOwnerDbOpen) => createHostGuestAdoptionDeps({
      userDataDir: profileDir,
      assertWritable,
      isOwnerDbOpen: isOwnerDbOpen ?? ((id) => state === 'ready' && id === ownerId),
      inspectNativeSubscriptions: () => 1,
      transferNativeSubscriptions: () => transferOk,
      keepNativeSubscriptionsWithGuest: () => {},
    }),
  });
  t.after(() => coordinator.dispose());
  await coordinator.ensureReadyForClient(ownerId, undefined);
  const request = { accept: true, selection: { ...ALL_FALSE_SELECTION, tasks: true, nativeSubscriptions: true } } as const;
  const first = await coordinator.ensureReadyForClient(ownerId, request);
  assert.equal(first.ready, false);
  assert.equal(activations, 0);
  transferOk = true;
  const retry = await coordinator.ensureReadyForClient(ownerId, undefined);
  assert.equal(retry.ready, true);
  assert.equal(activations, 1);
});
