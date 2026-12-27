import { admitHostProfile } from './handover-admission.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { makeBindState, makeProviderBindState, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR,
  HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW } from '@cindy/slack-hook-protocol';
import { createOfficialHookSettingsAdapter } from './official-hook-settings.js';
import { createProjectWorkspaceSync } from '../../../desktop/src/main/hook-control/projectWorkspaceSync.js';
import { readImProjectCatalog } from '../../../desktop/src/main/hook-control/projectCatalogCore.js';
import { loadSidebarSettingsSnapshot } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.js';
import { createHookControlManager } from '../../../desktop/src/main/hook-control/manager.js';
import type { HookTransportOpts } from '../../../desktop/src/main/hook-control/transport.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { HOOK_CONTROL_INVOKE as keys } from '../../../desktop/src/shared/hookControlIpc.js';
import { normalizeRecentWorkdirPath, upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { normalizeProjectKey } from '../../../desktop/src/shared/projectKeys.js';
import { IM_OFFICIAL_CHANNELS } from '../assembly/im-official.js';

async function fixture(t: TestContext, productionLease = false) {
  const appData = await fsp.mkdtemp(path.join(os.tmpdir(), 'm1b-official-'));
  const profileDir = path.join(appData, 'CindyHost', resolveHostRegion());
  const importSource = path.join(appData, 'legacy-source');
  await fsp.mkdir(profileDir, { recursive: true });
  await fsp.mkdir(importSource);
  const profile = fs.realpathSync(profileDir);
  const cleanup: Array<() => void> = [];
  if (productionLease && process.platform === 'linux') {
    const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = appData;
    cleanup.push(() => {
      if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    });
  }
  t.after(async () => {
    try { for (const close of cleanup.reverse()) close(); } finally { await fsp.rm(appData, { recursive: true, force: true }); }
  });
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'fixture-owner', true);
  const owner = getActiveDataOwnerPushStamp();
  const raw = new Database(path.join(profile, 'fixture.db'));
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, 'fixture-owner');
  cleanup.push(() => { clearCurrentDbClient(client); raw.close(); });
  raw.exec("CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL); CREATE TABLE project_aliases(project_key TEXT PRIMARY KEY, alias TEXT, updated_at INTEGER); CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, status TEXT); INSERT INTO bot_profiles VALUES ('bot','active')");
  const flags = { generation: 0, authorized: true, admitted: true, held: false };
  const file = path.join(profile, 'slack-hook.json');
  const log = { info() {}, warn() {} };
  const assertRetained = () => { if (!flags.admitted) throw Error('lease retired'); };
  const occupancy = productionLease && await admitHostProfile(profile, hostRuntimeLayout().drizzleDir, {
    target: profile, ...(process.platform === 'linux' ? { importSource } : {}), assertCurrent: assertRetained,
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => flags.held);
  if (occupancy) cleanup.push(occupancy.release);
  const lease = occupancy ? occupancy.admission! : { profile, assertCurrent: assertRetained };
  const store = createSlackHookStore({ filePath: file, defaultUrl: () => 'wss://slack.invalid', getAccountFingerprint: () => 'fixture-owner', log, assertWritable: lease.assertCurrent });
  const transports = new Map<string, HookTransportOpts>();
  const sent: string[] = [];
  const toolRequest = Promise.withResolvers<void>();
  const notifications: string[] = [];
  const manager = createHookControlManager({ store, getAuthToken: async () => null, refreshAuthToken: async () => false,
    resolveTelegramDispatcher: async () => undefined,
    getTelegramUrl: () => 'wss://telegram.invalid', getXUrl: () => '', getFeishuUrl: () => '', getDiscordUrl: () => '',
    deviceInfo: () => ({ deviceId: 'fixture', deviceName: 'fixture' }), agents: [], log,
    createTransport(opts) { transports.set(opts.url, opts); return { dispose() {}, send(msg) { sent.push(msg.type); if (msg.type === 'tool.request') toolRequest.resolve(); return true; } }; },
    notifyStatus() { notifications.push('status'); } });
  cleanup.push(() => manager.dispose());
  const projectSync = createProjectWorkspaceSync({
    getStore: () => store, loadCatalog: () => readImProjectCatalog(() => loadSidebarSettingsSnapshot().hiddenProjectKeys),
    async registerDirectory(directory) { await upsertRecentWorkdir(directory, Date.now(), process.platform, client); }, onSynced() { notifications.push('project'); }, log,
  });
  const conn = { officialSettings() { return { store, manager, assertCurrent: lease.assertCurrent }; },
    projectsChanged() { notifications.push('project'); },
    setProjectRemoved: (...change: Parameters<typeof projectSync.setProjectRemoved>) => projectSync.setProjectRemoved(...change) };
  const routes = createOfficialHookSettingsAdapter({ profileDir: profile, connection: () => conn, admission: () => lease,
    isCompanionShadowed: () => false, profileHoldGeneration: () => flags.generation, publish() { notifications.push('companion'); } });
  const checks: Array<() => boolean> = [];
  const ctx = { owner, caller: 'local' as const, signal: new AbortController().signal, registerReplyCheck(check: () => boolean) { checks.push(check); },
    assertCallerAuthorized() { if (!flags.authorized) throw Error('authority retired'); } };
  const call = async (key: keyof typeof routes, payload?: unknown) => await routes[key](payload === undefined ? [] : [payload], ctx);
  const team = () => {
    const slack = transports.get('wss://slack.invalid')!;
    slack.onWelcome?.({ serverName: 'fixture', features: ['multi-team'] });
    slack.onStatus('connected', null);
    slack.onMessage(makeBindState({ bindings: [{ teamId: 'T1', teamName: 'team', slackUserId: 'U1', slackUserName: 'user' }] }), () => true);
  };
  return { profile, notifications, store, manager, raw, flags, file, call, routes, sent, team, transports, checks, toolRequest };
}

test('official actions update the live manager, account file and project database', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.routes).sort(), [...IM_OFFICIAL_CHANNELS].sort());
  await f.call(keys.GET);
  await f.call(keys.SET_ENABLED, { enabled: true });
  assert.equal(f.store.get().enabled, true);
  f.team();
  await f.call(keys.ADD_BINDING);
  await f.call(keys.REBIND_TEAM, { teamId: 'T1' });
  await f.call(keys.REVOKE_TEAM, { teamId: 'T1' });
  assert.deepEqual(f.store.get().bindingsCache, []);
  assert.ok(f.sent.includes('bind.start') && f.sent.includes('bind.revoke'));
  await f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true });
  assert.equal(f.store.get().telegramEnabled, true);
  const telegram = f.transports.get('wss://telegram.invalid')!;
  telegram.onWelcome?.({ serverName: 'fixture', features: [HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_BEHAVIOR,
    HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SESSION_NEW] });
  telegram.onStatus('connected', null);
  telegram.onMessage(makeProviderBindState({ provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null,
    bindingId: 'binding', principalId: 'user', principalName: 'User', scopeId: 'bot', scopeName: 'testbot',
    connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'] }), () => true);
  await f.call(keys.PROVIDER_BIND_REVOKE, { provider: 'telegram', bindingId: 'binding' });
  assert.ok(f.sent.includes('provider.bind.revoke'));
  await f.call(keys.SET_PROVIDER_COMPANION, { provider: 'telegram', botId: 'bot', expectedBotId: null });
  assert.equal(f.store.get().companionBotIds?.telegram, 'bot');
  const project = path.join(f.profile, 'project');
  const normalizedProject = normalizeRecentWorkdirPath(project)!;
  await fsp.mkdir(project);
  await f.call(keys.ADD_PROJECT, { directory: project });
  assert.equal(f.raw.prepare('SELECT path FROM recent_workdirs').pluck().get(), normalizedProject);
  assert.equal(f.store.get().workspaces.project, normalizedProject);
  await f.call(keys.SET_PROVIDER_DEFAULT_WORKSPACE, { provider: 'telegram', alias: 'project' });
  assert.equal(f.store.get().telegramDefaultWorkspace, 'project');
  await f.call(keys.REMOVE_PROJECT, { directory: project });
  assert.deepEqual(f.store.get().workspaces, {});
  assert.deepEqual(f.store.get().removedProjects, { project: normalizedProject });
  assert.equal(f.store.get().telegramDefaultWorkspace, null);
  assert.equal(f.raw.prepare('SELECT path FROM recent_workdirs').pluck().get(), normalizedProject);
  assert.deepEqual(loadSidebarSettingsSnapshot().hiddenProjectKeys, []);
  await f.call(keys.ADD_PROJECT, { directory: project });
  assert.equal(f.store.get().workspaces.project, normalizedProject);
  assert.deepEqual(f.store.get().removedProjects, {});
  assert.ok(f.notifications.includes('project') && f.notifications.includes('companion'));
  assert.equal(f.checks.length, 12);
  assert.ok(f.checks.every(check => check()));
  f.flags.generation++;
  assert.ok(f.checks.every(check => check()));
  f.flags.authorized = false;
  assert.ok(f.checks.every(check => !check()));
});

test('removing one project from an unmigrated profile keeps the other legacy workspace', async t => {
  const f = await fixture(t);
  const [kept, removed] = ['kept', 'removed'].map(name => normalizeRecentWorkdirPath(path.join(f.profile, name))!);
  await Promise.all([kept, removed].map(directory => fsp.mkdir(directory)));
  f.raw.prepare('INSERT INTO recent_workdirs VALUES (?, ?)').run(removed, 1);
  f.store.setWorkspaces({ kept, removed });
  await f.call(keys.REMOVE_PROJECT, { directory: removed });
  assert.deepEqual(f.store.get().workspaces, { kept });
  assert.deepEqual(f.store.get().removedProjects, { removed });
  assert.equal(f.store.get().projectCatalogMigrated, true);
});

test('queued work retains the original owner, hold, writer lease and caller permission', async t => {
  const f = await fixture(t);
  for (const boundary of ['hold', 'permission', 'lease', 'owner']) {
    const pending = Object.keys(f.routes).map(name => f.call(name as keyof typeof f.routes, { enabled: true }));
    if (boundary === 'hold') f.flags.generation++;
    if (boundary === 'permission') f.flags.authorized = false;
    if (boundary === 'lease') f.flags.admitted = false;
    if (boundary === 'owner') commitVolatileAppSession('cloud', 'other', true);
    const results = await Promise.allSettled(pending);
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.notifications, []);
    f.flags.admitted = f.flags.authorized = true;
  }
});

test('revoked publication leaves no settings file or staging artifact', async t => {
  const f = await fixture(t);
  const original = fs.closeSync;
  t.mock.method(fs, 'closeSync', (fd: number) => {
    original(fd);
    if (fs.readdirSync(f.profile).some(name => name.endsWith('.tmp'))) f.flags.generation++;
  });
  await assert.rejects(f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true }));
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(fs.readdirSync(f.profile).some(name => name.endsWith('.tmp')), false);
  assert.deepEqual(f.notifications, []);
});

test('team publication failure after dispatch preserves the ledger and suppresses replay and notification', async t => {
  const f = await fixture(t);
  await f.call(keys.SET_ENABLED, { enabled: true });
  f.team();
  const before = fs.readFileSync(f.file);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (a: string, b: string) => {
    if (b === f.file) throw Error('fixture EIO');
    rename(a, b);
  });
  f.sent.length = f.notifications.length = 0;
  for (let i = 0; i < 2; i++)
    await assert.rejects(f.call(keys.REVOKE_TEAM, { teamId: 'T1' }), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(f.sent, ['bind.revoke']);
  assert.deepEqual(f.notifications, []);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(f.manager.snapshot().bindings.map(b => b.teamId), ['T1']);
  assert.equal(fs.readdirSync(f.profile).some(name => name.endsWith('.tmp')), false);
});


test('a lost communications.remove receipt waits for an authoritative snapshot before allowing another dispatch', async t => {
  const f = await fixture(t);
  await f.call(keys.SET_ENABLED, { enabled: true });
  const slack = f.transports.get('wss://slack.invalid')!;
  slack.onWelcome?.({ serverName: 'fixture', features: ['multi-team', 'slack-tools', 'slack-communications'] });
  slack.onStatus('connected', null);
  const state = makeBindState({ bindings: [], communications: [{ teamId: 'T1', teamName: 'test',
    slackUserId: 'U1', slackUserName: 'user', enabled: true }] });
  slack.onMessage(state, () => true);
  const before = fs.readFileSync(f.file);
  const pending = f.call(keys.REVOKE_TEAM, { teamId: 'T1' });
  await f.toolRequest.promise;
  slack.onStatus('standby', null);
  await assert.rejects(pending, { code: 'RESULT_UNKNOWN' });
  slack.onStatus('connected', null);
  await assert.rejects(f.call(keys.REVOKE_TEAM, { teamId: 'T1' }), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.sent.filter(type => type === 'tool.request').length, 1);
  assert.deepEqual(fs.readFileSync(f.file), before);
});

for (const hidden of [false, true]) {
  test(`failed official project publication restores the ${hidden ? 'hidden' : 'new'} project and emits nothing`, async t => {
    const f = await fixture(t);
    const { setProjectHidden, loadSidebarSettingsSnapshot } = await import('../../../desktop/src/main/sidebarSettingsStoreCore.js');
    const { readAtResourceRootIdentities } = await import('../../../desktop/src/main/projectDirectoryStore.js');
    const { onProjectCatalogChanged } = await import('../../../desktop/src/main/projectCatalogEvents.js');
    const project = path.join(f.profile, 'work');
    const normalizedProject = normalizeRecentWorkdirPath(project)!;
    const projectKey = normalizeProjectKey(normalizedProject)!;
    await fsp.mkdir(project);
    if (hidden) {
      f.raw.prepare('INSERT INTO recent_workdirs VALUES (?, ?)').run(normalizedProject, 31);
      await setProjectHidden({ ...getActiveDataOwnerPushStamp(), projectKey, hidden: true });
    }
    const rows = () => f.raw.prepare('SELECT path,last_used_at FROM recent_workdirs').all();
    const before = { rows: rows(), hidden: loadSidebarSettingsSnapshot().hiddenProjectKeys, roots: readAtResourceRootIdentities([project]) };
    let events = 0;
    t.after(onProjectCatalogChanged(() => { events++; }));
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (to === f.file) throw Error('fixture EIO publishing official settings');
      rename(from, to);
    });
    await assert.rejects(f.call(keys.ADD_PROJECT, { directory: project }));
    assert.deepEqual(rows(), before.rows);
    assert.deepEqual(loadSidebarSettingsSnapshot().hiddenProjectKeys, before.hidden);
    assert.deepEqual(readAtResourceRootIdentities([project]), before.roots);
    assert.equal(events, 0);
    assert.deepEqual(f.notifications, []);
    assert.equal(fs.existsSync(f.file), false);
    mock.mock.restore();
    await f.call(keys.ADD_PROJECT, { directory: project });
    assert.equal(f.store.get().workspaces.work, normalizedProject);
    assert.equal(f.store.get().projectCatalogMigrated, true);
    assert.equal(loadSidebarSettingsSnapshot().hiddenProjectKeys.includes(projectKey), false);
    assert.equal(rows().length, 1);
  });
}

test('SQLite commit failure restores the previous official settings inode and workspace map', async t => {
  const f = await fixture(t);
  await f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true });
  const { readAtResourceRootIdentities } = await import('../../../desktop/src/main/projectDirectoryStore.js');
  const prior = path.join(f.profile, 'prior');
  const normalizedPrior = normalizeRecentWorkdirPath(prior)!;
  await fsp.mkdir(prior);
  await f.call(keys.ADD_PROJECT, { directory: prior });
  const roots = readAtResourceRootIdentities([prior]);
  assert.equal(roots.length, 1);
  const before = fs.readFileSync(f.file);
  const identity = fs.lstatSync(f.file, { bigint: true });
  const project = path.join(f.profile, 'rejected');
  await fsp.mkdir(project);
  f.raw.exec('PRAGMA foreign_keys=ON; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE deferred_ref(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fail_commit AFTER INSERT ON recent_workdirs BEGIN INSERT INTO deferred_ref VALUES(1); END');
  f.notifications.length = 0;
  await assert.rejects(f.call(keys.ADD_PROJECT, { directory: project }));
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(fs.lstatSync(f.file, { bigint: true }).ino, identity.ino);
  assert.deepEqual(f.raw.prepare('SELECT path FROM recent_workdirs').all(), [{ path: normalizedPrior }]);
  assert.deepEqual(readAtResourceRootIdentities([prior, project]), roots);
  assert.deepEqual(f.notifications, []);
  assert.equal(fs.readdirSync(f.profile).some(s => s.endsWith('.previous')), false);
});

for (const boundary of ['hold', 'switch', 'root-switch']) {
  test(`project publication interrupted by ${boundary} leaves no new root in either account`, async t => {
    const f = await fixture(t);
    const { readAtResourceRootIdentities } = await import('../../../desktop/src/main/projectDirectoryStore.js');
    const { onProjectCatalogChanged } = await import('../../../desktop/src/main/projectCatalogEvents.js');
    const project = path.join(f.profile, 'document');
    await fsp.mkdir(project);
    let events = 0;
    t.after(onProjectCatalogChanged(() => { events++; }));
    const close = fs.closeSync;
    let interrupted = false;
    t.mock.method(fs, 'closeSync', (fd: number) => {
      close(fd);
      const publishing = boundary === 'root-switch' ? fs.existsSync(f.file)
        : fs.readdirSync(f.profile).some(x => x.startsWith('slack-hook.json.') && x.endsWith('.tmp'));
      if (!interrupted && publishing) {
        interrupted = true;
        if (boundary !== 'hold') commitVolatileAppSession('cloud', 'other', true);
        else f.flags.generation++;
      }
    });
    await assert.rejects(f.call(keys.ADD_PROJECT, { directory: project }));
    assert.ok(interrupted);
    if (boundary !== 'hold') {
      assert.deepEqual(readAtResourceRootIdentities([project]), []);
      commitVolatileAppSession('cloud', 'fixture-owner', true);
    }
    assert.deepEqual(readAtResourceRootIdentities([project]), []);
    assert.deepEqual(f.raw.prepare('SELECT path FROM recent_workdirs').all(), []);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(events, 0);
    assert.deepEqual(f.notifications, []);
  });
}

for (const key of [keys.REVOKE_TEAM, keys.ADD_PROJECT]) {
  test(`official read EIO preserves enabled providers during ${key}`, async t => {
    const f = await fixture(t);
    await f.call(keys.SET_ENABLED, { enabled: true });
    await f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true });
    f.team();
    const before = fs.readFileSync(f.file);
    const project = path.join(f.profile, 'read-failure');
    await fsp.mkdir(project);
    f.sent.length = f.notifications.length = 0;
    const read = fs.readFileSync;
    const target = key === keys.REVOKE_TEAM ? 1 : 3;
    let reads = 0;
    const mock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      if (args[0] === f.file && ++reads === target) throw Object.assign(Error('read failed'), { code: 'EIO' });
      return read(...args);
    });
    const [result] = await Promise.allSettled([f.call(key, { teamId: 'T1', directory: project })]);
    mock.mock.restore();
    assert.ok(reads >= target);
    assert.equal(result!.status, 'rejected');
    if (key === keys.REVOKE_TEAM) {
      assert.deepEqual(f.sent, ['bind.revoke']);
      assert.equal(result!.status === 'rejected' && result.reason.code, 'RESULT_UNKNOWN');
      assert.deepEqual(f.manager.snapshot().bindings.map(b => b.teamId), ['T1']);
    }
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(f.raw.prepare('SELECT path FROM recent_workdirs').all(), []);
    assert.deepEqual(f.notifications, []);
  });

  test(`committed ${key} delivers its receipt and notifications across hold`, async t => {
    const f = await fixture(t, true);
    const { onProjectCatalogChanged } = await import('../../../desktop/src/main/projectCatalogEvents.js');
    const { setProjectHidden, loadSidebarSettingsSnapshot } = await import('../../../desktop/src/main/sidebarSettingsStoreCore.js');
    const { readAtResourceRootIdentities } = await import('../../../desktop/src/main/projectDirectoryStore.js');
    const project = path.join(f.profile, 'committed');
    const normalizedProject = normalizeRecentWorkdirPath(project)!;
    const projectKey = normalizeProjectKey(normalizedProject)!;
    if (key === keys.REVOKE_TEAM) {
      await f.call(keys.SET_ENABLED, { enabled: true });
      f.team();
    } else {
      await fsp.mkdir(project);
      await setProjectHidden({ ...getActiveDataOwnerPushStamp(), projectKey, hidden: true });
    }
    f.sent.length = f.notifications.length = 0;
    let events = 0;
    t.after(onProjectCatalogChanged(() => { events++; }));
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      rename(from, to);
      if (to === f.file) queueMicrotask(() => { f.flags.generation++; f.flags.held = true; });
    });
    const receipt = await f.call(key, { teamId: 'T1', directory: project });
    assert.ok(receipt && typeof receipt === 'object' && 'hook' in receipt && receipt.hook);
    assert.equal(f.flags.generation, 1);
    assert.ok(f.checks.at(-1)!());
    if (key === keys.REVOKE_TEAM) {
      assert.deepEqual(f.sent, ['bind.revoke']);
      assert.deepEqual(f.manager.snapshot().bindings, []);
      assert.deepEqual(f.store.get().bindingsCache, []);
      assert.ok(f.notifications.includes('status'));
    } else {
      assert.equal(f.store.get().workspaces.committed, normalizedProject);
      assert.equal(f.raw.prepare('SELECT path FROM recent_workdirs').pluck().get(), normalizedProject);
      assert.equal(readAtResourceRootIdentities([project]).length, 1);
      assert.equal(loadSidebarSettingsSnapshot().hiddenProjectKeys.includes(projectKey), false);
      assert.ok(events > 0);
      assert.deepEqual(f.notifications, ['project']);
    }
    f.flags.admitted = false;
    assert.equal(f.checks.at(-1)!(), false);
  });
}

test('protected settings reject malformed or inaccessible documents without replacing them', async t => {
  const f = await fixture(t);
  for (const raw of ['{', '[]', '{"version":2,"accounts":null}']) {
    fs.writeFileSync(f.file, raw);
    await assert.rejects(f.call(keys.GET));
    await assert.rejects(f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true }));
    assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
  }
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof original>) => {
    if (args[0] === f.file) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return original(...args);
  });
  fs.writeFileSync(f.file, '{"version":2,"accounts":{}}');
  await assert.rejects(f.call(keys.SET_PROVIDER_ENABLED, { provider: 'telegram', enabled: true }));
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{"version":2,"accounts":{}}');
  assert.deepEqual(f.notifications, []);
});

test('unmigrated legacy workspace paths are normalized during official project registration', async t => {
  const f = await fixture(t);
  const { setProjectHidden, loadSidebarSettingsSnapshot } = await import('../../../desktop/src/main/sidebarSettingsStoreCore.js');
  const legacy = path.join(f.profile, 'legacy');
  const added = path.join(f.profile, 'added');
  await fsp.mkdir(legacy);
  await fsp.mkdir(added);
  const normalizedLegacy = normalizeRecentWorkdirPath(legacy)!;
  const normalizedAdded = normalizeRecentWorkdirPath(added)!;
  const legacyKey = normalizeProjectKey(normalizedLegacy)!;
  await setProjectHidden({ ...getActiveDataOwnerPushStamp(), projectKey: legacyKey, hidden: true });
  fs.writeFileSync(f.file, JSON.stringify({
    version: 2,
    urlOverride: null,
    workspaces: { legacy: `${legacy}${path.sep}` },
    accounts: {},
  }));
  await f.call(keys.ADD_PROJECT, { directory: added });
  assert.equal(f.store.get().projectCatalogMigrated, true);
  assert.equal(f.store.get().workspaces.legacy, normalizedLegacy);
  assert.equal(f.store.get().workspaces.added, normalizedAdded);
  assert.deepEqual(
    f.raw.prepare('SELECT path FROM recent_workdirs ORDER BY path').pluck().all(),
    [normalizedAdded, normalizedLegacy].sort(),
  );
  assert.equal(loadSidebarSettingsSnapshot().hiddenProjectKeys.includes(legacyKey), false);
});
