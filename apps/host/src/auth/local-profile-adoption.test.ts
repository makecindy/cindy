import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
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
import { readPublishedProviderKeyBatch } from '../../../desktop/src/main/localDb/modelVisibilityAdoption.js';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import { createHostAccountSwitcher } from './account-switch.ts';
import { persistHostSessionMode } from './local-mode.ts';
import { adoptHostLocalProfileForCloudOwner } from './local-profile-adoption.ts';

const execFileAsync = promisify(execFile);
const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const slowFsLoader = path.resolve(hostDir, 'src/loaders/test-slow-fs.ts');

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
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO sessions (id, title) VALUES ('sess-local-1', 'Local Task Before Sign In');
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

test('adopts local DB, owner files, and custom provider keys without loss or duplication and isolates other owners', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-adopt-');
  const { localDbPath } = seedLocalProfileData(profileDir);
  const legacy = createBetterSqliteDatabase(localDbPath);
  try {
    legacy.exec("CREATE TABLE bot_groups (id TEXT PRIMARY KEY); INSERT INTO bot_groups VALUES ('legacy-group')");
  } finally {
    legacy.close();
  }

  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-a',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'adopted');

  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-a');
  assert.equal(fs.existsSync(localDbPath), true);
  assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
  const adopted = createBetterSqliteDatabase(cloudDbPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(adopted.prepare('SELECT id FROM bot_groups').all(), [{ id: 'legacy-group' }]);
  } finally {
    adopted.close();
  }
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, 'cloud-owner-a', 'memory-settings.json'), 'utf8')),
    { maker: true, codex: true },
  );
  assert.equal(
    fs.readFileSync(ownerScopedPath(profileDir, 'cloud-owner-a', 'user-memory', 'pref.md'), 'utf8'),
    '# Local Preference\nKeep me\n',
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, 'cloud-owner-a', 'sidebar-settings.json'), 'utf8')),
    { collapsed: true },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, 'cloud-owner-a', 'bots', 'bot-local-1', 'config.json'), 'utf8')),
    { name: 'LocalBuddy' },
  );

  const adoptedProviderKey = path.join(
    profileDir,
    'safe-storage',
    `owner_${dataOwnerStorageKey('cloud-owner-a')}_${customProviderSecretStorageKey('custom-openai', 'pi')}.enc`,
  );
  assert.equal(fs.readFileSync(adoptedProviderKey, 'utf8'), 'synthetic-encrypted-local-provider-key');
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, 'cloud-owner-a', 'guest-adoption-copied-files.jsonl')), false);

  const second = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-a',
    assertWritable: () => {},
  });
  assert.equal(second.status, 'target-exists');
  assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);

  const other = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-b',
    assertWritable: () => {},
  });
  assert.equal(other.status, 'claimed-by-other-owner');
  assert.equal(
    fs.existsSync(localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-b')),
    false,
  );
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, 'cloud-owner-b', 'memory-settings.json')), false);
});

test('full Host adoption remaps group project directories only where buddy files were copied', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-group-adopt-');
  const { localDbPath } = seedLocalProfileData(profileDir);
  const sourceBot = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots', 'bot-local-1');
  const targetBot = ownerScopedPath(profileDir, 'cloud-owner-a', 'bots', 'bot-local-1');
  const external = path.join(profileDir, 'external');
  const link = path.join(sourceBot, 'linked');
  const skipped = path.join(sourceBot, 'cache.tmp');
  fs.mkdirSync(external);
  fs.mkdirSync(skipped);
  fs.mkdirSync(path.join(sourceBot, 'linked-sibling'));
  fs.symlinkSync(external, link, 'junction');
  const rows = [
    { id: 'copied', project_dir: sourceBot },
    { id: 'excluded', project_dir: path.join(link, 'nested') },
    { id: 'external', project_dir: external },
    { id: 'sibling', project_dir: path.join(sourceBot, 'linked-sibling') },
    { id: 'skipped', project_dir: skipped },
    { id: 'similar-root', project_dir: `${sourceBot}-other` },
  ];
  const source = createBetterSqliteDatabase(localDbPath);
  try {
    source.exec('CREATE TABLE bot_groups (id TEXT PRIMARY KEY, project_dir TEXT)');
    const insert = source.prepare('INSERT INTO bot_groups (id, project_dir) VALUES (?, ?)');
    for (const { id, project_dir } of rows) insert.run(id, project_dir);
  } finally {
    source.close();
  }

  const result = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-a',
    assertWritable: () => {},
  });
  assert.equal(result.status, 'adopted');
  const target = createBetterSqliteDatabase(localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-a'), { readonly: true, fileMustExist: true });
  try {
    const adopted = target.prepare('SELECT id, project_dir FROM bot_groups ORDER BY id').all();
    const expected = rows.map((row) => {
      if (row.id === 'copied') return { ...row, project_dir: targetBot };
      if (row.id === 'sibling') return { ...row, project_dir: path.join(targetBot, 'linked-sibling') };
      return row;
    });
    assert.deepEqual(adopted, expected.toSorted((a, b) => a.id.localeCompare(b.id)));
    assert.equal(fs.existsSync(path.join(targetBot, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(targetBot, 'linked-sibling')), true);
    assert.equal(fs.existsSync(path.join(targetBot, 'linked')), false);
    assert.equal(fs.existsSync(path.join(targetBot, 'cache.tmp')), false);
  } finally {
    target.close();
  }
});

test('interrupted mid-claim adoption cleans up and succeeds on retry with zero loss and zero duplication', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-retry-');
  seedLocalProfileData(profileDir);
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;

  const failed = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-retry',
    assertWritable: () => {},
    migrationFs: {
      ...realFs,
      backupDatabase: async () => {
        throw new Error('ENOSPC: injected backup interruption');
      },
    },
  });
  assert.equal(failed.status, 'failed');
  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-retry');
  assert.equal(fs.existsSync(cloudDbPath), false);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, 'cloud-owner-retry', 'user-memory', 'pref.md')), false);

  const retried = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-retry',
    assertWritable: () => {},
  });
  assert.equal(retried.status, 'adopted');
  assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
  assert.equal(
    fs.readFileSync(ownerScopedPath(profileDir, 'cloud-owner-retry', 'user-memory', 'pref.md'), 'utf8'),
    '# Local Preference\nKeep me\n',
  );
});

test('recovers incomplete copy-pending publication on retry and finalizes leftover copy journal after publish', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-recover-');
  seedLocalProfileData(profileDir);
  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-rec');
  fs.writeFileSync(cloudDbPath, 'corrupted-partial-copy');
  fs.writeFileSync(
    `${cloudDbPath}.local-profile-copy-pending`,
    JSON.stringify({ version: 1, attemptId: 'crash-1', phase: 'copying' }),
  );

  const recovered = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-rec',
    assertWritable: () => {},
  });
  assert.equal(recovered.status, 'adopted');
  assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
  assert.equal(fs.existsSync(`${cloudDbPath}.local-profile-copy-pending`), false);
});

test('profile hold stops writes immediately before or mid-adoption and allows clean retry once released', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-hold-');
  seedLocalProfileData(profileDir);
  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-owner-hold');
  const markerPath = path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`);

  await assert.rejects(
    adoptHostLocalProfileForCloudOwner({
      userDataDir: profileDir,
      ownerId: 'cloud-owner-hold',
      assertWritable: () => {
        throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
      },
    }),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.existsSync(cloudDbPath), false);

  let held = false;
  let postHoldWrites = 0;
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  const assertWritable = () => {
    if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP');
  };
  const midHold = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-hold',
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
  assert.equal(midHold.status, 'failed');
  assert.equal(postHoldWrites, 0);
  assert.equal(fs.existsSync(cloudDbPath), false);

  held = false;
  const retried = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-owner-hold',
    assertWritable,
  });
  assert.equal(retried.status, 'adopted');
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
    import { adoptHostLocalProfileForCloudOwner } from './src/auth/local-profile-adoption.ts';
    import { createProductionLocalProfileDataMigrationDeps, localProfileDatabasePath } from '../desktop/src/main/localProfileDataMigration.ts';
    const profileDir = process.env.TEST_PROFILE_DIR;
    let held = false;
    let postHoldWrites = 0;
    const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
    const assertWritable = () => { if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); };
    const failed = await adoptHostLocalProfileForCloudOwner({
      userDataDir: profileDir,
      ownerId: 'cloud-slow-1',
      assertWritable,
      migrationFs: {
        ...realFs,
        backupDatabase: async (s, d, p) => { await realFs.backupDatabase(s, d, p); held = true; },
        link: async (s, d) => { if (held) postHoldWrites++; await realFs.link(s, d); },
        removeIfExists: async (f) => { if (held) postHoldWrites++; await realFs.removeIfExists(f); },
      },
    });
    assert.equal(failed.status, 'failed');
    assert.equal(postHoldWrites, 0);
    held = false;
    const adopted = await adoptHostLocalProfileForCloudOwner({
      userDataDir: profileDir,
      ownerId: 'cloud-slow-1',
      assertWritable,
    });
    assert.equal(adopted.status, 'adopted');
    assert.equal(fs.existsSync(localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-slow-1')), true);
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
  t.diagnostic(`slow-fs local-profile-adoption seed=${trace.seed} ops=${trace.first.length}`);
});

test('existing non-empty cloud DB skips adoption without claiming local-v1 for other accounts', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-no-claim-');
  const existingTarget = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-existing');
  const db = createBetterSqliteDatabase(existingTarget);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL); INSERT INTO sessions (id, title) VALUES ('cloud-1', 'Existing Cloud');`);
  } finally {
    db.close();
  }

  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-existing',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'no-local-db');

  seedLocalProfileData(profileDir);
  const second = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-existing',
    assertWritable: () => {},
  });
  assert.equal(second.status, 'target-exists');

  const markerPath = `${localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, LOCAL_PROFILE_DATA_OWNER_ID)}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`;
  assert.equal(fs.existsSync(markerPath), false);

  const other = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-new-owner',
    assertWritable: () => {},
  });
  assert.equal(other.status, 'adopted');
  const newDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-new-owner');
  assert.deepEqual(readSessions(newDb), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
});

test('an existing schema-only cloud DB is never replaced or refilled from the local profile', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-empty-target-');
  seedLocalProfileData(profileDir);
  const emptyTarget = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-empty');
  const db = createBetterSqliteDatabase(emptyTarget);
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
  } finally {
    db.close();
  }

  const result = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-empty',
    assertWritable: () => {},
  });
  assert.equal(result.status, 'target-exists');
  assert.deepEqual(readSessions(emptyTarget), []);
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, 'cloud-empty', 'guest-adoption.json')), false);
  assert.equal(fs.existsSync(localMarkerPath(profileDir)), false);
});

test('resuming an interrupted adopting record honors its recorded partial selection', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-partial-resume-');
  seedLocalProfileData(profileDir);
  const cloudOwnerDir = ownerScopedPath(profileDir, 'cloud-partial');
  fs.mkdirSync(cloudOwnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(cloudOwnerDir, 'guest-adoption.json'),
    JSON.stringify({
      status: 'adopting',
      decidedAt: Date.now(),
      selection: {
        tasks: true,
        projects: false,
        schedules: false,
        memory: false,
        partners: false,
        customProviders: false,
        nativeSubscriptions: false,
      },
    }),
    'utf8',
  );

  const result = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-partial',
    assertWritable: () => {},
  });
  assert.equal(result.status, 'adopted');
  const cloudDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-partial');
  assert.deepEqual(readSessions(cloudDb), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
  const db = createBetterSqliteDatabase(cloudDb, { readonly: true, fileMustExist: true });
  try {
    const providerRows = db.prepare('SELECT id FROM custom_providers').all();
    assert.deepEqual(providerRows, []);
  } finally {
    db.close();
  }
  assert.equal(fs.existsSync(path.join(cloudOwnerDir, 'user-memory', 'pref.md')), false);
  assert.equal(fs.existsSync(path.join(cloudOwnerDir, 'bots', 'bot-local-1', 'config.json')), false);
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

function localMarkerPath(profileDir: string): string {
  return path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`);
}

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

  const existing = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-existing',
    assertWritable: () => {},
  });
  assert.equal(existing.status, 'target-exists');
  assert.deepEqual(readSessions(existingTarget), [{ id: 'cloud-1', title: 'Existing Cloud' }]);

  const fresh = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-fresh',
    assertWritable: () => {},
  });
  assert.equal(fresh.status, 'failed');
});

test('an adopted cloud database that was later emptied is not refilled from the retained local snapshot', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-emptied-');
  seedLocalProfileData(profileDir);
  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-emptied',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'adopted');

  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-emptied');
  const db = createBetterSqliteDatabase(target);
  try {
    db.exec('DELETE FROM sessions;');
  } finally {
    db.close();
  }

  const second = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-emptied',
    assertWritable: () => {},
  });
  assert.equal(second.status, 'target-exists');
  assert.deepEqual(readSessions(target), []);
});

test('an already-adopted database resumes provider-key publication that was left staged', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-staged-keys-');
  seedLocalProfileData(profileDir);
  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-keys',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'adopted');

  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-keys');
  const batch = readPublishedProviderKeyBatch(target);
  assert.ok(batch, 'adoption publishes a provider-key batch');
  const storageKey = customProviderSecretStorageKey('custom-openai', 'pi');
  const safeDir = path.join(profileDir, 'safe-storage');
  const destination = path.join(safeDir, `owner_${dataOwnerStorageKey('cloud-keys')}_${storageKey}.enc`);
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
  const group = path.join(safeDir, `.provider-key-adoption-${dataOwnerStorageKey('cloud-keys')}-${batch}`, fingerprint);
  fs.mkdirSync(group, { recursive: true });
  fs.writeFileSync(path.join(group, storageKey), bytes);

  const second = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-keys',
    assertWritable: () => {},
  });
  assert.equal(second.status, 'target-exists');
  assert.deepEqual(fs.readFileSync(destination), bytes);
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

test('a failing staged provider-key recovery never stops an adopted account from starting', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-key-recovery-fail-');
  seedLocalProfileData(profileDir);
  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-keys-fail',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'adopted');
  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-keys-fail');
  const batch = readPublishedProviderKeyBatch(target);
  assert.ok(batch);
  fs.mkdirSync(
    path.join(profileDir, 'safe-storage', `.provider-key-adoption-${dataOwnerStorageKey('cloud-keys-fail')}-${batch}`),
    { recursive: true },
  );
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  const second = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-keys-fail',
    assertWritable: () => {},
    migrationFs: {
      ...realFs,
      pathExists: async (file) => {
        if (file === `${target}-wal`) throw new Error('EIO: recovery probe failed');
        return realFs.pathExists(file);
      },
    },
  });
  assert.equal(second.status, 'target-exists');
});

test('an adoption interrupted before the database was published resumes under the already-claimed marker', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-resume-claimed-');
  seedLocalProfileData(profileDir);
  assert.equal(
    reserveLocalProfileDataOwnerDetailed('cloud-resume', profileDir, 'cindy', true).status,
    'claimed',
  );
  const result = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-resume',
    assertWritable: () => {},
  });
  assert.equal(result.status, 'adopted');
  const target = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, 'cloud-resume');
  assert.deepEqual(readSessions(target), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
});

test('Host never writes a guest-adoption record, so Desktop keeps owning that decision', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-no-record-');
  seedLocalProfileData(profileDir);
  const result = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-no-record',
    assertWritable: () => {},
  });
  assert.equal(result.status, 'adopted');
  assert.equal(fs.existsSync(ownerScopedPath(profileDir, 'cloud-no-record', 'guest-adoption.json')), false);
});

test('losing the profile while settling an existing database is surfaced, not swallowed', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-local-settle-hold-');
  seedLocalProfileData(profileDir);
  const first = await adoptHostLocalProfileForCloudOwner({
    userDataDir: profileDir,
    ownerId: 'cloud-hold',
    assertWritable: () => {},
  });
  assert.equal(first.status, 'adopted');

  let held = false;
  const realFs = createProductionLocalProfileDataMigrationDeps(profileDir, 'cindy').fs;
  await assert.rejects(
    adoptHostLocalProfileForCloudOwner({
      userDataDir: profileDir,
      ownerId: 'cloud-hold',
      assertWritable: () => { if (held) throw new Error('HOST_PROFILE_IN_USE_BY_DESKTOP'); },
      migrationFs: {
        ...realFs,
        pathExists: async (file) => {
          const exists = await realFs.pathExists(file);
          if (file.endsWith('cloud-hold.db')) held = true;
          return exists;
        },
      },
    }),
    /HOST_PROFILE_IN_USE_BY_DESKTOP/,
  );
});
