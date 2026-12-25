import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { projectAliases, recentWorkdirs } from '../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { imChatProjectDefaults } from '../../desktop/src/main/im/shared/chatOverrides.js';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { getImProjectPorts, syncImProjectWorkspaces } from '../../desktop/src/main/im/shared/imProjectPorts.js';
import { bindImRuntimePorts } from '../../desktop/src/main/im/shared/runtimePorts.js';
import { IM_DEFAULT_SETTINGS } from '../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE } from './official-settings-file.js';
import { createHostOfficialTelegramRuntime } from './official-telegram-runtime.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';

type RuntimePorts = Parameters<typeof createHostOfficialTelegramRuntime>[0];

test('the official runtime syncs owner projects into the ports with no official channel enabled', async t => {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'official-project-ports-sync-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const ownerId = 'project-ports-sync-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
  });
  const ownerRoot = ownerScopedUserDataPath();
  const projectDir = path.join(profile, 'project-alpha');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(ownerRoot, { recursive: true });
  const now = Date.now();
  await client.drizzle.insert(recentWorkdirs).values({ path: projectDir, lastUsedAt: now });
  await client.drizzle.insert(projectAliases).values({ projectKey: `local:${projectDir}`, alias: 'alpha', updatedAt: now });
  fs.writeFileSync(path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), JSON.stringify({
    version: 2, urlOverride: null, workspaces: {}, accounts: {},
  }));
  t.after(bindImRuntimePorts({ readDefaults: () => structuredClone(IM_DEFAULT_SETTINGS) } as never));

  const stamp = getActiveDataOwnerPushStamp();
  const runtime = createHostOfficialTelegramRuntime({
    owner: {}, ownerRoot, isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === stamp.ownerGeneration,
    assertWritable() {}, accountFingerprint: 'fixture-account', agents: [], deviceInfo: {},
    getAuthToken: async () => null, refreshAuthToken: async () => null, getTelegramUrl: () => '',
    createTransport: () => ({ send: () => false, close() {}, connect() {} }),
    input: { profileHoldGeneration: () => 0 }, readHiddenProjects: () => [], listProviders: async () => [],
    publish() {}, isBusyForArchive: () => false,
  } as unknown as RuntimePorts);
  t.after(() => runtime.close());

  runtime.start();
  const installed = getImProjectPorts();
  assert.ok(installed);
  assert.deepEqual(installed.projectWorkspaces(), {});

  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });

  const bot = 'cli_project_ports';
  writeImChatSettings('feishu', bot, 'oc_bound', { projectDir }, 'Bound');
  const defaults = imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir);
  assert.ok(defaults);
  assert.equal(defaults.permissionMode, 'bypassPermissions');
});
