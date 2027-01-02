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
import { shellQuotePath, stabilizeHookCommand } from '../../../desktop/src/main/scheduler-host/hookCommandCore.js';
import { executePreRunHook } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { withTeammateHomeGuard } from '../../../desktop/src/main/scheduler-host/teammateHomeGuard.js';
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

for (const kind of ['copied', 'excluded', 'partners omitted', 'target collision', 'compound command', 'external alias'] as const) {
  test(`guest adoption handles a retained workspace pre-run hook: ${kind}`, async (t) => {
    const profileDir = makeTempDir(t, 'cindy-host-adoption-hook-');
    const { localDbPath } = seedLocalProfileData(profileDir);
    const ownerId = 'cloud-owner-hook';
    const workspace = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots', 'bot-local-1', 'workspace');
    const copied = ownerScopedPath(profileDir, ownerId, 'bots', 'bot-local-1', 'workspace');
    const relative = path.join(kind === 'excluded' ? 'checks.tmp' : 'check scripts', 'fixture.cjs');
    const guestScript = path.join(workspace, relative);
    fs.mkdirSync(path.dirname(guestScript), { recursive: true });
    fs.writeFileSync(guestScript, "process.stdout.write('guest fixture')");
    const savedCommand = stabilizeHookCommand(`node ${shellQuotePath(relative)}`, workspace);
    assert.equal(savedCommand, `node ${shellQuotePath(guestScript)}`);
    let command = kind === 'compound command' ? `${savedCommand} && echo fixture` : savedCommand;
    if (kind === 'external alias') {
      const alias = path.join(profileDir, 'workspace-alias');
      fs.symlinkSync(workspace, alias, 'junction');
      command = `node ${shellQuotePath(path.join(alias, relative))}`;
    }
    const targetScript = path.join(copied, relative);
    if (kind === 'target collision') {
      fs.mkdirSync(path.dirname(targetScript), { recursive: true });
      fs.writeFileSync(targetScript, 'pre-existing content');
    }
    const source = createBetterSqliteDatabase(localDbPath);
    source.exec(`
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY);
      INSERT INTO bot_profiles VALUES ('bot-local-1');
      CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT, working_dir TEXT, pre_run_hook_command TEXT, remote_host_id TEXT);
    `);
    source.prepare("INSERT INTO schedules VALUES ('routine', 'user', ?, ?, NULL)").run(workspace, command);
    source.close();
    const sourceBytes = fs.readFileSync(localDbPath);
    const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
    const existing = createBetterSqliteDatabase(targetDb);
    existing.exec("CREATE TABLE fixture_only (marker TEXT); INSERT INTO fixture_only VALUES ('empty target')");
    existing.close();
    const targetBytes = fs.readFileSync(targetDb);
    const { coordinator, setState } = makeCoordinator(profileDir, ownerId);
    setState('awaiting');
    const selection = { ...ALL_TRUE_SELECTION, partners: kind !== 'partners omitted' };
    const result = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection });
    if (kind === 'copied') {
      assert.equal(result.ready, true);
      fs.writeFileSync(targetScript, "process.stdout.write('account fixture')");
      const target = createBetterSqliteDatabase(targetDb, { readonly: true });
      const row = target.prepare('SELECT working_dir, pre_run_hook_command FROM schedules').get() as {
        working_dir: string; pre_run_hook_command: string;
      };
      target.close();
      assert.equal(row.working_dir, copied);
      assert.ok([savedCommand, `node ${shellQuotePath(targetScript)}`].includes(row.pre_run_hook_command));
      const run = await executePreRunHook({
        command: row.pre_run_hook_command, cwd: row.working_dir, timeoutMs: 5_000,
        env: {
          PATH: path.dirname(process.execPath), HOME: profileDir, USERPROFILE: profileDir,
          XDG_CONFIG_HOME: profileDir, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
        },
        stdinPayload: {
          event: 'schedule-pre-run', scheduleId: 'routine', scheduleName: 'Fixture routine',
          runId: 'fixture-run', firedAt: 1, workingDir: row.working_dir,
        },
      });
      assert.equal(run.stdout, 'account fixture');
      assert.equal(row.pre_run_hook_command, `node ${shellQuotePath(targetScript)}`);
    } else {
      assert.ok(!result.ready && 'guestAdoption' in result);
      assert.ok(result.guestAdoption.reselection);
      assert.deepEqual(fs.readFileSync(targetDb), targetBytes);
      assert.equal(fs.existsSync(localMarkerPath(profileDir)), false);
      const retry = await coordinator.ensureReadyForClient(ownerId, {
        accept: true, selection: { ...selection, schedules: false },
      });
      assert.equal(retry.ready, true);
      const target = createBetterSqliteDatabase(targetDb, { readonly: true });
      assert.deepEqual(target.prepare('SELECT id FROM schedules').all(), []);
      target.close();
      if (kind === 'target collision') assert.equal(fs.readFileSync(targetScript, 'utf8'), 'pre-existing content');
    }
    assert.equal(fs.readFileSync(guestScript, 'utf8'), "process.stdout.write('guest fixture')");
    assert.deepEqual(fs.readFileSync(localDbPath), sourceBytes);
  });
}

for (const scope of ['copied', 'legacy', 'existing target', 'retained row', 'pruned row'] as const) {
  test(`guest adoption preserves project hook approval boundaries: ${scope}`, async (t) => {
    const profileDir = makeTempDir(t, 'cindy-host-adoption-project-hook-');
    const { localDbPath } = seedLocalProfileData(profileDir);
    const ownerId = 'cloud-owner-project-hook';
    const parts = ['bots', 'bot-local-1', 'workspace'];
    const guest = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, ...parts);
    const owner = ownerScopedPath(profileDir, ownerId, ...parts);
    const script = path.join(guest, 'check.cjs');
    fs.mkdirSync(guest, { recursive: true });
    fs.writeFileSync(script, 'source script fixture');
    const command = `node ${shellQuotePath(script)}`;
    const config = JSON.stringify({ version: 1, schedules: [{
      id: 'project-hook', name: 'Fixture', prompt: 'Fixture', cronExpr: '0 9 * * *', preRunHook: { command },
    }] });
    const configPath = path.join(guest, scope === 'legacy' ? '.xdmaker' : '.cindy', 'automations', 'schedules.json');
    const existingPath = path.join(owner, '.cindy', 'automations', 'schedules.json');
    if (!scope.endsWith('row')) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, config);
    }
    if (scope === 'existing target') {
      fs.mkdirSync(path.dirname(existingPath), { recursive: true });
      fs.writeFileSync(existingPath, '{"version":1,"schedules":[]}');
    }
    const source = createBetterSqliteDatabase(localDbPath);
    source.exec(`
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY);
      INSERT INTO bot_profiles VALUES ('bot-local-1');
      CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT, working_dir TEXT, pre_run_hook_command TEXT);
    `);
    if (scope.endsWith('row')) source.prepare("INSERT INTO schedules VALUES ('project-hook', 'project', ?, ?)").run(guest, command);
    source.close();
    const original = fs.readFileSync(localDbPath);
    const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
    const empty = createBetterSqliteDatabase(targetDb);
    empty.exec("CREATE TABLE fixture_only (marker TEXT); INSERT INTO fixture_only VALUES ('empty target')");
    empty.close();
    const saved = fs.readFileSync(targetDb);
    const { coordinator, setState } = makeCoordinator(profileDir, ownerId);
    setState('awaiting');
    const selection = { ...ALL_TRUE_SELECTION, schedules: scope === 'retained row' };
    const result = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection });
    if (scope === 'existing target' || scope === 'pruned row') {
      assert.equal(result.ready, true);
      if (scope === 'existing target') assert.equal(fs.readFileSync(existingPath, 'utf8'), '{"version":1,"schedules":[]}');
    } else {
      assert.ok(!result.ready && 'guestAdoption' in result && result.guestAdoption.reselection);
      assert.deepEqual(fs.readFileSync(targetDb), saved);
      assert.equal(fs.existsSync(localMarkerPath(profileDir)), false);
      assert.equal(fs.existsSync(owner), false);
      const retry = await coordinator.ensureReadyForClient(ownerId, {
        accept: true, selection: { ...selection, schedules: false, partners: false },
      });
      assert.equal(retry.ready, true);
      assert.deepEqual(readSessions(targetDb), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
      assert.equal(fs.existsSync(owner), false);
    }
    assert.equal(fs.readFileSync(script, 'utf8'), 'source script fixture');
    if (!scope.endsWith('row')) assert.equal(fs.readFileSync(configPath, 'utf8'), config);
    assert.deepEqual(fs.readFileSync(localDbPath), original);
  });
}

for (const scope of ['guest-private', 'shared', 'shared-missing'] as const) {
  test(`guest adoption checks the effective path of a relative pre-run script in ${scope}`, async (t) => {
    const profileDir = makeTempDir(t, 'cindy-host-adoption-relative-hook-');
    const { localDbPath } = seedLocalProfileData(profileDir);
    const ownerId = 'cloud-owner-relative-hook';
    const parts = ['bots', 'bot-local-1', 'workspace'];
    const workspace = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, ...parts);
    const copied = ownerScopedPath(profileDir, ownerId, ...parts);
    const relative = scope === 'guest-private' ? '../../../hooks/check.sh' : '../../../../shared-hooks/check.sh';
    const script = path.resolve(workspace, relative);
    const otherScript = path.resolve(copied, relative);
    fs.mkdirSync(workspace, { recursive: true });
    if (scope !== 'shared-missing') {
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, '# source fixture');
    }
    if (scope === 'guest-private') {
      fs.mkdirSync(path.dirname(otherScript), { recursive: true });
      fs.writeFileSync(otherScript, '# unrelated account fixture');
    }
    const raw = `bash ${relative} arg`;
    const command = stabilizeHookCommand(raw, workspace);
    assert.equal(command, raw);
    const guest = createBetterSqliteDatabase(localDbPath);
    guest.exec(`
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY);
      INSERT INTO bot_profiles VALUES ('bot-local-1');
      CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT, working_dir TEXT, pre_run_hook_command TEXT);
    `);
    guest.prepare("INSERT INTO schedules VALUES ('relative-hook', 'user', ?, ?)").run(workspace, command);
    guest.close();
    const sourceBytes = fs.readFileSync(localDbPath);
    const targetDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
    const empty = createBetterSqliteDatabase(targetDb);
    empty.exec("CREATE TABLE fixture_only (marker TEXT); INSERT INTO fixture_only VALUES ('empty target')");
    empty.close();
    const targetBytes = fs.readFileSync(targetDb);
    const { coordinator, setState } = makeCoordinator(profileDir, ownerId);
    setState('awaiting');
    const result = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION });
    if (result.ready) {
      const adopted = createBetterSqliteDatabase(targetDb, { readonly: true });
      const row = adopted.prepare('SELECT working_dir, pre_run_hook_command FROM schedules').get() as {
        working_dir: string; pre_run_hook_command: string;
      };
      adopted.close();
      assert.deepEqual(row, { working_dir: copied, pre_run_hook_command: raw });
      assert.equal(fs.readFileSync(path.resolve(row.working_dir, relative), 'utf8'), '# source fixture');
    }
    if (scope !== 'shared') {
      assert.ok(!result.ready && 'guestAdoption' in result);
      assert.ok(result.guestAdoption.reselection);
      assert.deepEqual(fs.readFileSync(targetDb), targetBytes);
      assert.equal(fs.existsSync(localMarkerPath(profileDir)), false);
      const retry = await coordinator.ensureReadyForClient(ownerId, {
        accept: true, selection: { ...ALL_TRUE_SELECTION, schedules: false },
      });
      assert.equal(retry.ready, true);
      const adopted = createBetterSqliteDatabase(targetDb, { readonly: true });
      assert.deepEqual(adopted.prepare('SELECT id FROM schedules').all(), []);
      adopted.close();
      if (scope === 'guest-private') assert.equal(fs.readFileSync(otherScript, 'utf8'), '# unrelated account fixture');
      else assert.equal(fs.existsSync(otherScript), false);
    } else {
      assert.equal(result.ready, true);
    }
    if (scope === 'shared-missing') assert.equal(fs.existsSync(script), false);
    else assert.equal(fs.readFileSync(script, 'utf8'), '# source fixture');
    assert.deepEqual(fs.readFileSync(localDbPath), sourceBytes);
  });
}

for (const binding of ['session', 'directory Git config', 'schedule alias', 'deleted without reference', 'deleted schedule target', 'pruned schedule target']) {
  test(`guest adoption checkout publication: ${binding}`, async (t) => {
    const profileDir = makeTempDir(t, 'cindy-host-adoption-worktree-');
    const { localDbPath } = seedLocalProfileData(profileDir);
    const ownerId = 'cloud-owner-worktree';
    const location = binding === 'directory Git config' ? ['workspace'] : ['.cindy-worktrees', 'task'];
    const checkout = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots', 'bot-local-1', ...location);
    fs.mkdirSync(checkout, { recursive: true });
    fs.writeFileSync(path.join(checkout, 'ordinary-file'), 'guest only');
    const config = `[core]\n\tworktree = "${checkout.split(path.sep).join('/')}"\n`;
    if (binding === 'directory Git config') {
      fs.mkdirSync(path.join(checkout, '.git'));
      fs.writeFileSync(path.join(checkout, '.git', 'config'), config);
    }
    const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
    const emptyTarget = createBetterSqliteDatabase(cloudDbPath);
    emptyTarget.exec("CREATE TABLE fixture_only (marker TEXT); INSERT INTO fixture_only VALUES ('empty target')");
    emptyTarget.close();
    const savedTarget = fs.readFileSync(cloudDbPath);
    const alias = path.join(profileDir, 'checkout-alias');
    fs.symlinkSync(checkout, alias, 'junction');
    const db = createBetterSqliteDatabase(localDbPath);
    try {
      db.exec("CREATE TABLE bot_profiles (id TEXT PRIMARY KEY); INSERT INTO bot_profiles VALUES ('bot-local-1')");
      if (binding === 'schedule alias') {
        db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT, working_dir TEXT)");
        db.prepare("INSERT INTO schedules VALUES ('schedule', 'user', ?)").run(alias);
        const runner = withTeammateHomeGuard({
          fire: async ({ workingDir }) => {
            assert.equal(fs.realpathSync(workingDir ?? ''), fs.realpathSync(checkout));
            return { sessionId: 'fixture-dispatch' };
          },
        }, () => [], async () => null, async () => null);
        const result = await runner.fire({ source: 'user', workingDir: alias } as Parameters<typeof runner.fire>[0], {
          runId: 'fixture-run', firedAt: 1, signal: new AbortController().signal,
        });
        assert.equal(result.sessionId, 'fixture-dispatch');
      } else {
        db.exec('ALTER TABLE sessions ADD COLUMN working_dir TEXT; ALTER TABLE sessions ADD COLUMN worktree_path TEXT');
        db.prepare('UPDATE sessions SET status = ?, working_dir = ?, worktree_path = ?')
          .run(binding === 'session' || binding === 'directory Git config' ? 'active' : 'deleted', path.join(checkout, 'sub'), checkout);
        db.exec("INSERT INTO sessions (id, title, source) VALUES ('live-unbound', 'Live', 'desktop')");
        if (binding.endsWith('schedule target')) {
          db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT, target_session_id TEXT)");
          db.exec("INSERT INTO schedules VALUES ('schedule', 'project', 'sess-local-1')");
        }
      }
    } finally {
      db.close();
    }
    const { coordinator, setState } = makeCoordinator(profileDir, ownerId);
    setState('awaiting');
    const shouldAdopt = binding === 'deleted without reference' || binding === 'pruned schedule target';
    const selection = { ...ALL_TRUE_SELECTION, schedules: binding !== 'pruned schedule target' };
    const result = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection });
    assert.equal(result.ready, shouldAdopt, binding);
    if (!shouldAdopt) {
      assert.ok(!result.ready && 'guestAdoption' in result);
      assert.equal(result.guestAdoption.reselection?.reason, 'unmigrated-checkout');
      assert.deepEqual(fs.readFileSync(cloudDbPath), savedTarget, binding);
      assert.equal(fs.existsSync(localMarkerPath(profileDir)), false, binding);
      if (binding === 'directory Git config') {
        const edited = await coordinator.ensureReadyForClient(ownerId, {
          accept: true, selection: { ...selection, tasks: false },
        });
        assert.equal(edited.ready, true, 'reselecting content without the bound task');
        const adopted = createBetterSqliteDatabase(cloudDbPath, { readonly: true, fileMustExist: true });
        try {
          assert.deepEqual(adopted.prepare('SELECT id FROM sessions').all(), []);
        } finally {
          adopted.close();
        }
        assert.equal(fs.readFileSync(path.join(checkout, '.git', 'config'), 'utf8'), config);
      } else if (binding === 'schedule alias') {
        const edited = await coordinator.ensureReadyForClient(ownerId, {
          accept: true, selection: { ...selection, schedules: false },
        });
        assert.equal(edited.ready, true, 'reselecting a safe subset');
        assert.deepEqual(readSessions(cloudDbPath), [{ id: 'sess-local-1', title: 'Local Task Before Sign In' }]);
        const adopted = createBetterSqliteDatabase(cloudDbPath, { readonly: true, fileMustExist: true });
        try {
          assert.deepEqual(adopted.prepare('SELECT id FROM schedules').all(), []);
        } finally {
          adopted.close();
        }
      } else {
        const declined = await coordinator.ensureReadyForClient(ownerId, { accept: false });
        assert.equal(declined.ready, true, 'declining after a rejected selection');
        assert.deepEqual(fs.readFileSync(cloudDbPath), savedTarget, binding);
      }
    }
    assert.equal(fs.readFileSync(path.join(checkout, 'ordinary-file'), 'utf8'), 'guest only');
    assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'bots', 'bot-local-1', ...location)), false);
    assert.equal(fs.existsSync(ownerScopedPath(profileDir, ownerId, 'bots', 'bot-local-1', '.cindy-worktrees')), false);
  });
}

test('Host guest adoption maps retained projects to the workspace copy and excludes groups', async (t) => {
  const profileDir = makeTempDir(t, 'cindy-host-guest-workspace-');
  const { localDbPath } = seedLocalProfileData(profileDir);
  const ownerId = 'cloud-owner-workspace';
  const sourceDir = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID, 'bots', 'bot-local-1');
  const targetDir = ownerScopedPath(profileDir, ownerId, 'bots', 'bot-local-1');
  const source = createBetterSqliteDatabase(localDbPath);
  try {
    source.exec(`
      ALTER TABLE sessions ADD COLUMN project_dir TEXT;
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY);
      INSERT INTO bot_profiles VALUES ('bot-local-1');
      CREATE TABLE bot_groups (id TEXT PRIMARY KEY, project_dir TEXT);
    `);
    source.prepare('UPDATE sessions SET project_dir = ?').run(sourceDir);
    source.prepare('INSERT INTO bot_groups (id, project_dir) VALUES (?, ?)').run('group-local', sourceDir);
  } finally {
    source.close();
  }

  const { coordinator, setState } = makeCoordinator(profileDir, ownerId);
  setState('awaiting');
  const result = await coordinator.ensureReadyForClient(ownerId, { accept: true, selection: ALL_TRUE_SELECTION });
  assert.equal(result.ready, true);

  const cloudDb = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, ownerId);
  const adopted = createBetterSqliteDatabase(cloudDb, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(adopted.prepare('SELECT project_dir FROM sessions').all(), [{ project_dir: targetDir }]);
    assert.deepEqual(adopted.prepare('SELECT project_dir FROM bot_groups').all(), []);
    assert.equal(fs.existsSync(path.join(targetDir, 'config.json')), true);
  } finally {
    adopted.close();
  }

  const original = createBetterSqliteDatabase(localDbPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(original.prepare('SELECT project_dir FROM bot_groups').all(), [{ project_dir: sourceDir }]);
  } finally {
    original.close();
  }
});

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
