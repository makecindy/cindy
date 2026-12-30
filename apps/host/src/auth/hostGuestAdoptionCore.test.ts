import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_GUEST_ADOPTION_CAPABILITY, HOST_STARTUP_RESUME_CAPABILITY } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { requestHostLocalDbEnsureReady, type HostGuestAdoptionProgress } from '../../../desktop/src/main/hostGuestAdoptionClientCore.js';
import { createHash } from 'node:crypto';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { readPublishedProviderKeyBatch } from '../../../desktop/src/main/localDb/modelVisibilityAdoption.js';
import {
  createProductionLocalProfileDataMigrationDeps,
  LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX,
  localProfileDatabasePath,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { GUEST_ADOPTION_FAILED, GUEST_ADOPTION_OBSERVE, type GuestAdoptionRequest, type GuestAdoptionSelection } from '../../../desktop/src/shared/guestAdoption.js';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { createHostServer } from '../server.mjs';
import { adoptHostLocalProfileForCloudOwner } from './local-profile-adoption.ts';
import {
  createHostGuestAdoptionCoordinator,
  createHostGuestAdoptionDeps,
  runHostEmptyCloudAdoptionBoundary,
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

test('late adoption whose publication recovery fails keeps the runtime closed and retryable instead of reopening it', async () => {
  const calls: string[] = [];
  const result = await runHostEmptyCloudAdoptionBoundary({
    ownerId: 'cloud-keep-closed',
    beginHandoff: async () => () => { calls.push('release'); },
    freezeOwnerRequests: () => { calls.push('freeze'); },
    resumeOwnerRequests: () => { calls.push('resume'); },
    runBoundary: async (steps) => {
      await steps.beforeDispose();
      await steps.dispose();
      return { result: await steps.afterDispose(), errors: [] };
    },
    beforeDispose: async () => {},
    disposeRuntime: async () => { calls.push('dispose'); },
    restoreAuth: () => {},
    markAwaitingOnError: () => { calls.push('awaiting'); },
    runAdoption: async () => ({ kind: 'publication-recovery-failed', code: 'AMBIGUOUS_PUBLICATION' } as const),
    keepClosed: (value) => value.kind === 'publication-recovery-failed',
    reopenRuntime: async () => { calls.push('reopen'); },
    onReopened: () => { calls.push('onReopened'); },
  });
  assert.equal(result.kind, 'publication-recovery-failed');
  assert.deepEqual(calls, ['freeze', 'dispose', 'awaiting', 'resume', 'release', 'onReopened']);
});

test('a failed deferred runtime activation stays retryable for the next client request', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-activation-retry-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-activation-retry';
  let state: 'awaiting' | 'ready' = 'awaiting';
  let activations = 0;
  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    isOwnerRuntimeReady: (id) => state === 'ready' && id === ownerId,
    isAwaitingOwner: (id) => state === 'awaiting' && id === ownerId,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {
      activations += 1;
      if (activations === 1) throw new Error('open failed');
      state = 'ready';
    },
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
  const decline: GuestAdoptionRequest = { accept: false };
  const first = await coordinator.ensureReadyForClient(ownerId, decline);
  assert.equal(first.ready, false);
  assert.ok('error' in first);
  assert.equal(first.error.code, 'DB_INIT_FAILED');
  assert.deepEqual(await coordinator.ensureReadyForClient(ownerId, decline), { ready: true });
  assert.equal(activations, 2);
});

test('startup resumes provider-key publication left staged by a previously adopted profile', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-ga-staged-keys-');
  seedLocalProfile(profileDir);
  const ownerId = 'cloud-staged-keys';
  const adopted = await adoptHostLocalProfileForCloudOwner({ userDataDir: profileDir, ownerId, assertWritable: () => {} });
  assert.equal(adopted.status, 'adopted');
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
    const row = db.prepare('SELECT id, runtimes, auth, created_at, updated_at FROM custom_providers WHERE id = ?').get('custom-openai');
    fingerprint = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  } finally {
    db.close();
  }
  fs.rmSync(destination);
  const group = path.join(safeDir, `.provider-key-adoption-${dataOwnerStorageKey(ownerId)}-${batch}`, fingerprint);
  fs.mkdirSync(group, { recursive: true });
  fs.writeFileSync(path.join(group, storageKey), bytes);

  const coordinator = createHostGuestAdoptionCoordinator({
    getUserDataDir: () => profileDir,
    dbFilePrefix: 'cindy',
    isOwnerRuntimeReady: () => false,
    isAwaitingOwner: () => false,
    isOwnerDbOpen: () => false,
    assertWritableForClient: () => {},
    activateDeferredCloudRuntime: async () => {},
  });
  t.after(() => coordinator.dispose());
  assert.deepEqual(await coordinator.prepareCloudOwner(ownerId, () => {}), { kind: 'proceed' });
  assert.deepEqual(fs.readFileSync(destination), bytes);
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
    reopenRuntime: async () => { calls.push('reopen'); },
    onReopened: () => { calls.push('onReopened'); },
  });
  assert.deepEqual(calls, ['freeze', 'release', 'reopen', 'resume', 'onReopened']);
});
