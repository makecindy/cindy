import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../desktop/src/main/localDb/schema.js';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createMigratedDb } from './test-support/plugin-target-queue-fixture.js';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { imChatProjectDefaults } from '../../desktop/src/main/im/shared/chatOverrides.js';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { getImProjectPorts } from '../../desktop/src/main/im/shared/imProjectPorts.js';
import { bindImRuntimePorts } from '../../desktop/src/main/im/shared/runtimePorts.js';
import { IM_DEFAULT_SETTINGS } from '../../desktop/src/shared/imDefaultSettings.js';
import { createHostImProjectPorts, installHostImProjectPorts } from './agent/imProjectPortsCore.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE } from './official-settings-file.js';
import { createHostOfficialTelegramRuntime } from './official-telegram-runtime.js';

type RuntimePorts = Parameters<typeof createHostOfficialTelegramRuntime>[0];

function fixture(t: import('node:test').TestContext, ownerId: string) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-im-project-ports-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId });
  const ownerRoot = ownerScopedUserDataPath();
  const projectDir = path.join(profile, 'project-alpha');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(ownerRoot, { recursive: true });
  fs.writeFileSync(path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), JSON.stringify({
    version: 2, urlOverride: null, workspaces: { alpha: projectDir }, accounts: {},
  }));
  t.after(bindImRuntimePorts({ readDefaults: () => structuredClone(IM_DEFAULT_SETTINGS) } as never));
  return { profile, ownerRoot, projectDir };
}

function createRuntime(ownerRoot: string, isCurrent: () => boolean) {
  return createHostOfficialTelegramRuntime({
    owner: { client: {} }, ownerRoot, isCurrent, assertWritable() {},
    accountFingerprint: 'fixture-account', agents: [], deviceInfo: {},
    getAuthToken: async () => null, refreshAuthToken: async () => null, getTelegramUrl: () => '',
    createTransport: () => ({ send: () => false, close() {}, connect() {} }),
    input: { profileHoldGeneration: () => 0 },
    readHiddenProjects: () => [], listProviders: async () => [],
    publish() {}, isBusyForArchive: () => false,
  } as unknown as RuntimePorts);
}

test('the official runtime installs owner project ports while running and withdraws only its own', async context => {
  const t = lifoCleanup(context);
  const { ownerRoot, projectDir } = fixture(t, 'project-ports-owner');
  const stamp = getActiveDataOwnerPushStamp();
  let current = true;
  const first = createRuntime(ownerRoot, () => current && getActiveDataOwnerPushStamp().ownerGeneration === stamp.ownerGeneration);
  t.after(() => first.close());
  assert.equal(getImProjectPorts(), null);
  const bot = 'cli_project_ports';
  writeImChatSettings('feishu', bot, 'oc_bound', { projectDir }, 'Bound');
  assert.equal(imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir), null);

  first.start();
  const installed = getImProjectPorts();
  assert.ok(installed);
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });
  const defaults = imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir);
  assert.ok(defaults, 'a Host-run transport sees the project bound to the chat');
  assert.match(defaults.fingerprint, /^feishu-group-project:/);
  assert.equal(defaults.permissionMode, 'bypassPermissions');
  assert.equal(imChatProjectDefaults('feishu', bot, 'g/oc_other', projectDir), null);

  current = false;
  assert.deepEqual(installed.projectWorkspaces(), {});
  await assert.rejects(installed.listProviders(), /Account changed/);
  assert.throws(() => installed.projectPermissionMode('alpha'), /Account changed/);
  current = true;

  await first.pause();
  assert.equal(getImProjectPorts(), null);
  first.start();
  assert.equal(getImProjectPorts(), installed);

  const next = createRuntime(ownerRoot, () => true);
  t.after(() => next.close());
  next.start();
  const replacement = getImProjectPorts();
  assert.ok(replacement && replacement !== installed);
  await first.close();
  assert.equal(getImProjectPorts(), replacement, 'closing the retired runtime keeps the newer ports');
  await next.close();
  assert.equal(getImProjectPorts(), null);
  assert.equal(imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir), null);
});

test('an explicit project sync refreshes the shared list even while every official channel is off', async context => {
  const t = lifoCleanup(context);
  const { profile, ownerRoot, projectDir } = fixture(t, 'project-sync-owner');
  const stamp = getActiveDataOwnerPushStamp();
  const db = await createMigratedDb(path.join(profile, 'projects.db'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'project-sync-owner');
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  const added = path.join(profile, 'project-beta');
  fs.mkdirSync(added);
  const remember = db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)');
  remember.run(projectDir, 1000);
  const runtime = createRuntime(ownerRoot, () => getActiveDataOwnerPushStamp().ownerGeneration === stamp.ownerGeneration);
  t.after(() => runtime.close());
  runtime.start();
  const ports = getImProjectPorts();
  assert.ok(ports);
  await ports.syncProjectWorkspaces();
  assert.deepEqual(Object.values(ports.projectWorkspaces()), [projectDir]);
  remember.run(added, 2000);
  await ports.syncProjectWorkspaces();
  assert.deepEqual(Object.values(ports.projectWorkspaces()).sort(), [projectDir, added].sort());
  await runtime.pause();
  await assert.rejects(ports.syncProjectWorkspaces(), /paused/);
});

test('installed project ports are released by reference', () => {
  const deps = {
    workspaces: () => ({}), removedProjects: () => ({}), syncWorkspaces: async () => {}, loadCatalog: async () => null, routePorts: {} as never,
    listProviders: async () => [], isCurrent: () => true, assertCurrent() {}, log: { warn() {} },
  };
  const older = createHostImProjectPorts(deps);
  const newer = createHostImProjectPorts(deps);
  const releaseOlder = installHostImProjectPorts(older);
  const releaseNewer = installHostImProjectPorts(newer);
  releaseOlder();
  assert.equal(getImProjectPorts(), newer);
  releaseNewer();
  assert.equal(getImProjectPorts(), null);
});
