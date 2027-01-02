import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { normalizeRecentWorkdirPath, removeRecentWorkdir } from '../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { projectAliases, recentWorkdirs, sessions } from '../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { imChatProjectDefaults } from '../../desktop/src/main/im/shared/chatOverrides.js';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { listProjectsForControl } from '../../desktop/src/main/im/shared/controlProjects.js';
import { getImProjectPorts, liveImProjectDir, syncImProjectWorkspaces } from '../../desktop/src/main/im/shared/imProjectPorts.js';
import { bindImRuntimePorts } from '../../desktop/src/main/im/shared/runtimePorts.js';
import { readOfficialGroupImage } from '../../desktop/src/main/hook-control/groupImageBridge.js';
import { getSharedProjectPref, setSharedProjectPref } from '../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import { IM_DEFAULT_SETTINGS } from '../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE } from './official-settings-file.js';
import { createHostOfficialTelegramRuntime } from './official-telegram-runtime.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';

type RuntimePorts = Parameters<typeof createHostOfficialTelegramRuntime>[0];

async function createProjectSyncFixture(
  t: TestContext,
  ownerId: string,
  options: { initialAliases?: readonly string[]; alias?: string | null; projectDirName?: string; parentDirName?: string; admission?: RuntimePorts['admission'] },
) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'official-project-ports-sync-')));
  let closeRuntime: (() => Promise<void>) | undefined;
  let restorePorts: (() => void) | undefined;
  let closeDatabase: (() => void) | undefined;
  const restorePermissions: Array<() => void> = [];
  t.after(async () => {
    for (const restore of restorePermissions.reverse()) restore();
    try {
      await closeRuntime?.();
    } finally {
      restorePorts?.();
      closeDatabase?.();
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  closeDatabase = () => {
    clearCurrentDbClient(client);
    opened.db.close();
  };
  const ownerRoot = ownerScopedUserDataPath();
  const projectParent = options.parentDirName ? path.join(profile, options.parentDirName) : profile;
  const projectDir = normalizeRecentWorkdirPath(path.join(projectParent, options.projectDirName ?? 'project-alpha'));
  assert.ok(projectDir);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(ownerRoot, { recursive: true });
  const now = Date.now();
  await client.drizzle.insert(recentWorkdirs).values({ path: projectDir, lastUsedAt: now });
  if (options.alias !== null && options.alias !== undefined) {
    await client.drizzle.insert(projectAliases).values({ projectKey: `local:${projectDir}`, alias: options.alias, updatedAt: now });
  }
  const workspaces = Object.fromEntries((options.initialAliases ?? []).map(alias => [alias, projectDir]));
  fs.writeFileSync(path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), JSON.stringify({
    version: 2, urlOverride: null, workspaces, accounts: {},
  }));
  restorePorts = bindImRuntimePorts({ readDefaults: () => structuredClone(IM_DEFAULT_SETTINGS) } as never);
  const stamp = getActiveDataOwnerPushStamp();
  const hiddenProjects: string[] = [];
  const events: Record<string, unknown>[] = [];
  const runtime = createHostOfficialTelegramRuntime({
    owner: { client }, ownerRoot, isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === stamp.ownerGeneration,
    assertWritable() {}, accountFingerprint: 'fixture-account', agents: [], deviceInfo: {},
    getAuthToken: async () => null, refreshAuthToken: async () => null, getTelegramUrl: () => '',
    createTransport: () => ({ send: () => false, close() {}, connect() {} }),
    input: { profileHoldGeneration: () => 0 }, readHiddenProjects: () => hiddenProjects, listProviders: async () => [],
    admission: options.admission, settingsFile: options.admission ? path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE) : undefined,
    publish(event: Record<string, unknown>) { events.push(event); }, isBusyForArchive: () => false,
  } as unknown as RuntimePorts);
  closeRuntime = () => runtime.close();
  runtime.start();
  await runtime.preparation();
  const installed = getImProjectPorts();
  assert.ok(installed);
  return { events, stamp, profile, client, projectParent, projectDir, runtime, installed, hiddenProjects, restorePermissions };
}

test('the official runtime syncs owner projects into the ports with no official channel enabled', async t => {
  const { projectDir, installed } = await createProjectSyncFixture(t, 'project-ports-sync-owner', { alias: 'alpha' });
  assert.deepEqual(installed.projectWorkspaces(), {});

  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });

  const bot = 'cli_project_ports';
  writeImChatSettings('feishu', bot, 'oc_bound', { projectDir }, 'Bound');
  const defaults = imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir);
  assert.ok(defaults);
  assert.equal(defaults.permissionMode, 'bypassPermissions');
});

test('past official Telegram images are read through the running connection until it closes', async t => {
  const { runtime, profile } = await createProjectSyncFixture(t, 'official-image-owner', {});
  const read = () => readOfficialGroupImage({ provider: 'telegram:1', chatId: '-1001', threadId: '' }, 'fixture-image');
  assert.equal(await read(), null);
  configureHostOwner({ userDataDir: profile, ownerId: 'someone-else' });
  await assert.rejects(read());
  await runtime.close();
  assert.equal(await read(), null);
});

test('renaming a project with no official channel enabled moves its shared preferences to the new alias', async t => {
  const { projectDir, installed } = await createProjectSyncFixture(t, 'project-rename-prefs-owner', {
    initialAliases: ['alpha'], alias: 'beta',
  });
  setSharedProjectPref('alpha', { permissionMode: 'plan' });
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });

  await syncImProjectWorkspaces();

  assert.deepEqual(installed.projectWorkspaces(), { beta: projectDir });
  assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
  assert.equal(getSharedProjectPref('alpha').permissionMode, null);
});

test('removing a project with no official channel enabled clears its shared preferences', async t => {
  const { client, projectDir, runtime, installed } = await createProjectSyncFixture(t, 'project-remove-prefs-owner', {
    alias: 'alpha',
  });
  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });
  setSharedProjectPref('alpha', { permissionMode: 'plan' });
  assert.equal(getSharedProjectPref('alpha').permissionMode, 'plan');

  await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), {});

  runtime.officialSettings().store.setProviderEnabled('telegram', true);
  await syncImProjectWorkspaces();
  assert.equal(getSharedProjectPref('alpha').permissionMode, null);
});

test('the first personal IM sync respects an explicit registration removal', async t => {
  const { client, projectDir, installed, events } = await createProjectSyncFixture(t, 'project-remove-before-sync', {
    initialAliases: ['alpha'], alias: 'alpha',
  });
  assert.equal((await removeRecentWorkdir(projectDir, process.platform, undefined, client)).deleted, true);

  await syncImProjectWorkspaces();

  assert.deepEqual(await client.drizzle.select().from(recentWorkdirs), []);
  assert.deepEqual(installed.projectWorkspaces(), {});
  assert.deepEqual(events, []);
});

test('a revoked writer cannot register a legacy workspace', async t => {
  let admitted = true;
  const { client, events } = await createProjectSyncFixture(t, 'project-revoked-owner', {
    initialAliases: ['alpha'],
    admission: { assertCurrent() { if (!admitted) throw new Error('Writer revoked'); } },
  });
  await client.drizzle.delete(recentWorkdirs);
  admitted = false;
  await syncImProjectWorkspaces();
  assert.deepEqual(await client.drizzle.select().from(recentWorkdirs), []);
  assert.deepEqual(events, []);
});

for (const legacy of ['unregistered', 'missing', 'missing-telegram', 'file', 'hidden'] as const) {
  test(`a ${legacy} legacy workspace preserves plan preferences and does not block other project updates`, async t => {
    const { events, stamp, profile, client, projectDir, runtime, installed, hiddenProjects } = await createProjectSyncFixture(t, 'project-legacy-owner', {
      initialAliases: ['alpha'], alias: 'beta',
    });
    if (legacy === 'hidden') hiddenProjects.push(`local:${projectDir}`);
    else await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
    if (legacy === 'missing' || legacy === 'missing-telegram' || legacy === 'file') fs.rmdirSync(projectDir);
    if (legacy === 'file') fs.writeFileSync(projectDir, '');
    const next = path.join(profile, 'newproj');
    fs.mkdirSync(next);
    await client.drizzle.insert(recentWorkdirs).values({ path: next, lastUsedAt: Date.now() });
    setSharedProjectPref('alpha', { permissionMode: 'plan' });
    writeImChatSettings('feishu', 'cli_legacy', 'oc_bound', { projectDir }, 'Bound');
    if (legacy === 'missing-telegram' || legacy === 'file' || legacy === 'hidden') {
      runtime.officialSettings().store.setProviderEnabled('telegram', true);
    }

    await syncImProjectWorkspaces();
    await syncImProjectWorkspaces();
    assert.deepEqual(events, legacy === 'hidden' || legacy === 'file' ? [] : [{
      type: 'plugin_push', channel: 'local-db:recent-workdirs:changed', ownerStamp: stamp, payload: {},
    }]);
    assert.equal(installed.projectWorkspaces().newproj, next);
    assert.equal(runtime.officialSettings().store.get().projectCatalogMigrated, true);
    if (legacy === 'unregistered' || legacy === 'missing' || legacy === 'missing-telegram') {
      assert.deepEqual(installed.projectWorkspaces(), { beta: normalizeRecentWorkdirPath(projectDir), newproj: next });
      assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
      assert.equal(imChatProjectDefaults('feishu', 'cli_legacy', 'g/oc_bound', projectDir)?.permissionMode, 'plan');
    } else {
      assert.deepEqual(installed.projectWorkspaces(), { newproj: next });
    }
    assert.equal(getSharedProjectPref('alpha').permissionMode, null);
    if (legacy === 'missing' || legacy === 'missing-telegram') {
      fs.mkdirSync(projectDir, { recursive: true });
      await syncImProjectWorkspaces();
      assert.deepEqual(installed.projectWorkspaces(), { beta: normalizeRecentWorkdirPath(projectDir), newproj: next });
      assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
      assert.equal(imChatProjectDefaults('feishu', 'cli_legacy', 'g/oc_bound', projectDir)?.permissionMode, 'plan');
    }
    await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, next));
    await syncImProjectWorkspaces();
    assert.equal(installed.projectWorkspaces().newproj, undefined);
  });
}

test('a missing legacy workspace without a project alias keeps its plan preference under the basename', async t => {
  const { profile, client, projectDir, runtime, installed } = await createProjectSyncFixture(t, 'project-missing-no-alias-owner', {
    initialAliases: ['alpha'], alias: null, projectDirName: 'project-alpha',
  });
  await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
  fs.rmdirSync(projectDir);
  const next = path.join(profile, 'newproj');
  fs.mkdirSync(next);
  await client.drizzle.insert(recentWorkdirs).values({ path: next, lastUsedAt: Date.now() });
  setSharedProjectPref('alpha', { permissionMode: 'plan' });
  writeImChatSettings('feishu', 'cli_legacy', 'oc_bound', { projectDir }, 'Bound');

  await syncImProjectWorkspaces();
  await syncImProjectWorkspaces();

  assert.equal(runtime.officialSettings().store.get().projectCatalogMigrated, true);
  assert.deepEqual(installed.projectWorkspaces(), { 'project-alpha': normalizeRecentWorkdirPath(projectDir), newproj: next });
  assert.equal(getSharedProjectPref('project-alpha').permissionMode, 'plan');
  assert.equal(imChatProjectDefaults('feishu', 'cli_legacy', 'g/oc_bound', projectDir)?.permissionMode, 'plan');
});

for (const telegramEnabled of [false, true] as const) {
  test(`an unreadable legacy workspace (telegram=${telegramEnabled}) preserves plan preferences and does not block other project updates`, async t => {
    const { profile, client, projectParent, projectDir, runtime, installed, restorePermissions } = await createProjectSyncFixture(
      t, `project-eacces-${telegramEnabled}-owner`, { initialAliases: ['alpha'], alias: 'beta', parentDirName: 'locked', projectDirName: 'alpha' },
    );
    await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
    const next = path.join(profile, 'newproj');
    fs.mkdirSync(next);
    await client.drizzle.insert(recentWorkdirs).values({ path: next, lastUsedAt: Date.now() });
    setSharedProjectPref('alpha', { permissionMode: 'plan' });
    writeImChatSettings('feishu', 'cli_legacy', 'oc_bound', { projectDir }, 'Bound');
    if (telegramEnabled) runtime.officialSettings().store.setProviderEnabled('telegram', true);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      restorePermissions.push(() => fs.chmodSync(projectParent, 0o700));
      fs.chmodSync(projectParent, 0o000);
      assert.throws(() => fs.statSync(projectDir), { code: 'EACCES' });
    }

    await syncImProjectWorkspaces();
    await syncImProjectWorkspaces();

    assert.equal(runtime.officialSettings().store.get().projectCatalogMigrated, true);
    assert.deepEqual(installed.projectWorkspaces(), { beta: normalizeRecentWorkdirPath(projectDir), newproj: next });
    assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
    assert.equal(getSharedProjectPref('alpha').permissionMode, null);
    assert.equal(imChatProjectDefaults('feishu', 'cli_legacy', 'g/oc_bound', projectDir)?.permissionMode, 'plan');
  });
}

test('removing a project before migration keeps the other legacy workspace and its preferences', async t => {
  const { profile, client, projectDir, runtime, installed } = await createProjectSyncFixture(t, 'project-remove-unmigrated', { alias: 'alpha' });
  const legacy = normalizeRecentWorkdirPath(path.join(profile, 'legacy'))!;
  fs.mkdirSync(legacy);
  const { store } = runtime.officialSettings();
  store.setWorkspaces({ alpha: projectDir, legacy });
  setSharedProjectPref('legacy', { permissionMode: 'plan' });

  await runtime.setProjectRemoved(projectDir, true);

  assert.equal(store.get().projectCatalogMigrated, true);
  assert.deepEqual(installed.projectWorkspaces(), { legacy });
  assert.deepEqual(store.get().removedProjects, { alpha: projectDir });
  assert.equal(getSharedProjectPref('legacy').permissionMode, 'plan');
  assert.equal((await client.drizzle.select().from(recentWorkdirs)).length, 2);
});

test('removing an unmigrated project with two aliases keeps the settings saved on either one', async t => {
  const { projectDir, runtime, installed } = await createProjectSyncFixture(t, 'project-remove-two-aliases', {
    initialAliases: ['first', 'restricted'], alias: 'alpha',
  });
  setSharedProjectPref('restricted', { permissionMode: 'plan' });

  await runtime.setProjectRemoved(projectDir, true);
  assert.deepEqual(installed.projectWorkspaces(), {});
  await runtime.setProjectRemoved(projectDir, false);

  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });
  assert.equal(getSharedProjectPref('alpha').permissionMode, 'plan');
});

test('personal bots on the Host skip a project removed from IM until it is added back', async t => {
  const { client, projectDir, runtime } = await createProjectSyncFixture(t, 'project-removed-personal', { alias: 'alpha' });
  const now = Date.now();
  await client.drizzle.insert(sessions).values({
    id: 'task-in-project', title: 'Task', source: 'desktop', status: 'active', workingDir: projectDir, projectDir, createdAt: now, updatedAt: now,
  } as typeof sessions.$inferInsert);
  const listed = async () => (await listProjectsForControl({ projectsOnly: true, all: true })).map(project => project.displayName);
  await syncImProjectWorkspaces();
  assert.deepEqual(await listed(), ['alpha']);
  assert.equal(await liveImProjectDir(projectDir, 'fixture'), projectDir);

  await runtime.setProjectRemoved(projectDir, true);
  assert.deepEqual(await listed(), []);
  assert.equal(await liveImProjectDir(projectDir, 'fixture'), null);

  await runtime.setProjectRemoved(projectDir, false);
  assert.deepEqual(await listed(), ['alpha']);
});
