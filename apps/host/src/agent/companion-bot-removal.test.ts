import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import {
  addBotImConnectionRecord, claimIMessageGroup, listBotImConnections, listBotImConnectionsForBot, readBotImConnection, secretKeyPrefixFor, updateBotImConnectionRecord,
} from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { readWechatChannelSettings, writeWechatCompanionBinding, writeWechatSyncDesktopReplies, writeWechatWorkingDir } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { officialAccountFingerprint } from '../../../desktop/src/main/hook-control/accountFingerprint.js';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.js';
import { connectPluginImBinding, listPluginImBindings } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createHostCompanionRemoval } from './companion-removal.js';
import { createHostTeammateRuntime } from './im-teammate-runtime.js';
import {
  confirmCompanionDeleted, createCompanionImCleanup, hasOfficialCompanionAssignmentInState,
  hasOfficialCompanionAssignmentOnDisk, hasResidualCompanionIm, withBoundedTimeout,
} from './companionImCleanupCore.js';
import { assembleHostCompanionImCleanup } from '../assembly/companion-im-cleanup.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { serializeTeammateChange } from './im-teammate-sources.js';
import { captureCompanionOfficialAssignments } from './m8/companionOfficialAssignmentsCore.js';
import type { HostRegion } from '../auth/region-policy.js';
import { resolveHostOfficialAccount } from '../official-account-identity.js';
import { OFFICIAL_SETTINGS_FILE } from '../official-settings-file.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT = { timeout: 30_000 };

type FakeTransportStats = {
  initCalls: number;
  disconnectCalls: number;
  clearCredentialsCalls: number;
  disposeAllCalls: number;
  disposeCalls: number;
};

type TransportHook = {
  onDisconnect?: (check?: () => void) => Promise<void>;
  onClearCredentials?: (check?: () => void) => Promise<void>;
  onDispose?: () => Promise<void>;
  onDisposeOneSession?: (sessionId: string) => Promise<void>;
  onDisposeAllSessions?: () => Promise<void>;
};

function makeFakeTransport(
  record: { id: string; channel: string },
  stats: Map<string, FakeTransportStats>,
  hooks?: Map<string, TransportHook>,
) {
  let entry = stats.get(record.id);
  if (!entry) {
    entry = { initCalls: 0, disconnectCalls: 0, clearCredentialsCalls: 0, disposeAllCalls: 0, disposeCalls: 0 };
    stats.set(record.id, entry);
  }
  const current = entry;
  return {
    kind: record.channel,
    im: {
      async init() { current.initCalls += 1; },
      async disconnect(check?: () => void) {
        current.disconnectCalls += 1;
        await hooks?.get(record.id)?.onDisconnect?.(check);
        return { status: { kind: 'idle' } };
      },
      async clearCredentials(check?: () => void) {
        current.clearCredentialsCalls += 1;
        await hooks?.get(record.id)?.onClearCredentials?.(check);
      },
      async dispose() {
        current.disposeCalls += 1;
        await hooks?.get(record.id)?.onDispose?.();
      },
      async stop() {},
      getStatus: () => ({ kind: 'connected' }),
      getOwnerUserId: () => 'owner-1',
      getOwnerOpenId: () => 'ou_owner',
      getBotAppId: () => 'cli_fake',
      onStatusChange: () => () => {},
    },
    orchestrator: {
      adapter: { connectedChatForLane: () => null },
      turnRunner: {
        async disposeOneSession(sessionId: string) {
          await hooks?.get(record.id)?.onDisposeOneSession?.(sessionId);
        },
      },
      async disposeAllSessions() {
        current.disposeAllCalls += 1;
        await hooks?.get(record.id)?.onDisposeAllSessions?.();
      },
      unregister() {},
    },
  };
}

async function setupFixture(t: test.TestContext, ownerId = 'owner-removal', region: HostRegion = 'global') {
  const priorRegion = process.env.CINDY_HOST_REGION;
  process.env.CINDY_HOST_REGION = region;
  t.after(() => {
    if (priorRegion === undefined) delete process.env.CINDY_HOST_REGION;
    else process.env.CINDY_HOST_REGION = priorRegion;
  });
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-host-bot-removal-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });

  const profile = path.join(root, 'CindyHost', region);
  await mkdir(profile, { recursive: true });
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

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
  await mkdir(ownerRoot, { recursive: true });

  const diskCreds = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  let secretsAvailable = true;
  const secretStore = createOwnerScopedImSecretStore({
    userDataDir: () => profile,
    ownerStorageKey: () => dataOwnerStorageKey(ownerId),
    isAvailable: () => secretsAvailable,
    encrypt: value => diskCreds.encrypt(value),
    decrypt: value => diskCreds.decrypt(value),
  });

  const officialStore = createSlackHookStore({
    filePath: path.join(ownerRoot, OFFICIAL_SETTINGS_FILE),
    defaultUrl: () => '',
    getAccountFingerprint: () => resolveHostOfficialAccount(ownerId, true)!.accountFingerprint,
    log: createLogger('test:official'),
  });

  const stats = new Map<string, FakeTransportStats>();
  const hooks = new Map<string, TransportHook>();
  const switchCalls: string[] = [];
  const wechatRemoveCalls: number[] = [];

  const insertBot = (botId: string, status = 'active', name = botId) => {
    const sessId = `sess-${botId}`;
    opened.db.prepare(`
      INSERT INTO sessions(id, status, source, title, agent_kind, model, working_dir, created_at, updated_at)
      VALUES (?, 'active', 'bot', ?, 'claude_code', 'claude-sonnet-4-6', ?, 1, 1)
    `).run(sessId, name, path.join(ownerRoot, 'bots', botId, 'workspace'));
    opened.db.prepare(`
      INSERT INTO bot_profiles(id, status, created_at, updated_at, display_name, current_version, canonical_session_id)
      VALUES (?, ?, 1, 1, ?, 1, ?)
    `).run(botId, status, name, sessId);
    opened.db.prepare(`
      INSERT INTO bot_session_links(id, bot_id, role, session_id, created_at)
      VALUES (?, ?, 'canonical', ?, 1)
    `).run(`link-${botId}`, botId, sessId);
  };

  const readProfileStatus = async (id: string) => {
    const row = opened.db.prepare('SELECT status FROM bot_profiles WHERE id = ? LIMIT 1').get(id) as { status?: string } | undefined;
    return row?.status ?? null;
  };

  const makeRuntime = () => createHostTeammateRuntime({
    activeOwnerScopeKey,
    isAppSessionBoundaryPending,
    captureWriter: () => () => {},
    assertWritable: () => {},
    credentials: secretStore.secrets,
    readBotProfileStatus: readProfileStatus,
    archiveLanes: async () => [],
    directDeliveryDirectory: id => path.join(ownerRoot, 'imessage-direct', id),
    clearDirectDeliveries: () => {},
    readWechatChannelSettings: () => readWechatChannelSettings(ownerRoot),
    writeWechatBinding: (id, check) => writeWechatCompanionBinding(id, ownerRoot, check),
    onConnectionsChanged: () => {},
    onWechatSettingsChanged: () => {},
    updateRoutingIdentity: async () => null,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  }, {
    create: record => makeFakeTransport(record, stats, hooks) as never,
    settingsIdentity: () => ({
      telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null,
    }),
    listKnownGroups: async () => [],
    removeWechatCompanionBinding: async update => { wechatRemoveCalls.push(1); update(); },
  }, {
    postForm: async () => { throw new Error('unused'); },
    getJson: async () => { throw new Error('unused'); },
    feishuStatus: () => {},
    wecomStatus: () => {},
  });

  const makeCleanup = (options: {
    liveRuntime?: () => ReturnType<typeof makeRuntime> | null;
    disconnectTimeoutMs?: number;
    purgeSecrets?: Parameters<typeof createCompanionImCleanup>[0]['purgeSecrets'];
    archiveLanes?: Parameters<typeof createCompanionImCleanup>[0]['archiveLanes'];
    isHeld?: () => boolean;
  } = {}) => {
    const officialAdmission = { assertCurrent: () => { if (options.isHeld?.()) throw new Error('PROFILE_HELD'); } };
    const officialManager = { snapshot: () => ({}) as never };
    const officialSettings = { store: officialStore, manager: officialManager, assertCurrent: () => {} };
    return createCompanionImCleanup({
    profileDir: profile,
    ownerId: () => ownerId,
    ownerRoot: () => ownerRoot,
    credentials: {
      isAvailable: () => secretsAvailable,
      encrypt: value => diskCreds.encrypt(value),
      decrypt: value => diskCreds.decrypt(value),
    },
    archiveLanes: options.archiveLanes ?? (async (routeKeyPrefix, assertCurrent) => {
      assertCurrent();
      const res = await client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes',
        { routeKey: null, routeKeyPrefix, now: Date.now() }, undefined, assertCurrent);
      assertCurrent();
      return res.archivedSessionIds;
    }),
    liveTeammate: () => {
      const rt = options.liveRuntime?.();
      if (!rt) return null;
      return {
        live: id => rt.live(id),
        release: (id, transport, bestEffort) => rt.release(id, transport, bestEffort),
        broadcast: () => rt.broadcast(),
        removeWechatCompanionBinding: (u, c) => rt.removeWechatCompanionBinding(u, c),
        switchPersonalReplyTarget: async (channel, commit) => { switchCalls.push(channel); commit(); },
      };
    },
    captureOfficialAssignments: () => captureCompanionOfficialAssignments({
      admission: () => officialAdmission,
      settings: () => officialSettings,
      broadcast: () => {},
    }, { warn: () => {} }),
    hasOfficialAssignment: botId => hasOfficialCompanionAssignmentInState(officialStore.get().companionBotIds, botId),
    ...(options.purgeSecrets ? { purgeSecrets: options.purgeSecrets } : {}),
    ...(options.disconnectTimeoutMs !== undefined ? { disconnectTimeoutMs: options.disconnectTimeoutMs } : {}),
    log: { info: () => {}, warn: () => {} },
  });
  };

  return {
    root, profile, ownerId, ownerRoot, opened, client, diskCreds, secretStore, officialStore,
    stats, hooks, switchCalls, wechatRemoveCalls, insertBot, readProfileStatus, makeRuntime, makeCleanup,
    setSecretsAvailable(next: boolean) { secretsAvailable = next; },
  };
}

test('Host companion removal disconnects chat bots, purges secrets, unbinds channels, and prevents reconnect on restart', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t);
  const botId = 'bot-mia';
  const otherBotId = 'bot-other';
  f.insertBot(botId, 'active', 'Mia');
  f.insertBot(otherBotId, 'active', 'Other');

  const feishuConn = await addBotImConnectionRecord({ botId, channel: 'feishu', service: 'feishu' });
  const tgConn = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  const otherImsgConn = await addBotImConnectionRecord({ botId: otherBotId, channel: 'imessage' });
  const imsgAuth = 'a'.repeat(64);
  await claimIMessageGroup(
    otherImsgConn.id, 'iMessage;+;chat-group-1', botId,
    `${imsgAuth}.${otherImsgConn.id}.mention`, 'always', imsgAuth, () => {}, () => {},
  );

  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_id', 'cli_test_app_id'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret', 'test_feishu_secret'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token', '123456:TEST_TG_TOKEN'), true);
  writePersonalChannelChoice('feishu', { companionBotId: botId, projectDir: f.ownerRoot }, f.ownerRoot);
  writeWechatCompanionBinding(botId, f.ownerRoot);
  f.officialStore.setCompanionBotId('feishu', botId);
  await connectPluginImBinding({
    channel: 'plugin', pluginId: 'plugin.fake.im', botId, ownerRouteKey: 'dm:owner', ownerSenderId: 'owner-1',
  }, 'Mia');

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();
  assert.ok(liveRuntime.live(feishuConn.id));
  assert.ok(liveRuntime.live(tgConn.id));

  const cleanup = f.makeCleanup({ liveRuntime: () => liveRuntime });
  const importSteps: string[] = [];
  const removeRetired = createHostCompanionRemoval({
    captureOwner: () => ({ client: f.client, userDataDir: f.ownerRoot, assertCurrent: () => {} }),
    deleteProjectSchedules: async (_dir, cleanup) => { await cleanup?.finish(); return 0; },
    stopTask: async () => {},
    closeTask: async () => {},
    withTaskInputSuspended: async (_ids, work) => work(),
    tasksChanged: () => {},
    onProjectChanged: () => {},
    closeMemory: () => {},
    cleanupIm: (id, check) => cleanup.cleanupForBot(id, check),
    imports: {
      prepare: async id => { importSteps.push(`prepare:${id}`); },
      finish: async (_root, id) => { importSteps.push(`finish:${id}`); },
    },
  });

  await removeRetired(botId, 'purge', () => {});

  assert.equal(f.opened.db.prepare('SELECT id FROM bot_profiles WHERE id = ? LIMIT 1').all(botId).length, 0);
  assert.equal(liveRuntime.live(feishuConn.id), undefined);
  assert.equal(liveRuntime.live(tgConn.id), undefined);
  assert.equal(f.stats.get(feishuConn.id)?.clearCredentialsCalls, 1);
  assert.equal(f.stats.get(tgConn.id)?.disconnectCalls, 1);
  assert.equal(listBotImConnectionsForBot(botId).length, 0);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret'), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), null);
  assert.equal(readBotImConnection(otherImsgConn.id)?.iMessageGroupRoutes?.['iMessage;+;chat-group-1'], undefined);
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, null);
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId ?? null, null);
  assert.equal(f.officialStore.get().companionBotIds?.feishu ?? null, null);
  assert.equal(listPluginImBindings().some(entry => entry.botId === botId && entry.active), false);
  assert.deepEqual(importSteps, [`prepare:${botId}`, `finish:${botId}`]);
  assert.equal(hasResidualCompanionIm(botId, f.ownerRoot, id => hasOfficialCompanionAssignmentInState(f.officialStore.get().companionBotIds, id)), false);

  await liveRuntime.stopBotImConnections();
  const restartedRuntime = f.makeRuntime();
  t.after(async () => { await restartedRuntime.stopBotImConnections().catch(() => {}); });
  await restartedRuntime.startBotImConnections();
  assert.equal(restartedRuntime.live(feishuConn.id), undefined);
  assert.equal(restartedRuntime.live(tgConn.id), undefined);
  assert.equal(listBotImConnections().length, 1);
  assert.equal(f.stats.get(feishuConn.id)?.initCalls, 1);
  assert.equal(f.stats.get(tgConn.id)?.initCalls, 1);
});

test('Requirement 2: failed credential purge keeps companion profile and connection record for idempotent retry and power-loss resume', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-req2');
  const botId = 'bot-retry';
  f.insertBot(botId, 'active', 'RetryBot');

  const conn1 = await addBotImConnectionRecord({ botId, channel: 'feishu', service: 'feishu' });
  const conn2 = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(conn1.id) + 'feishu_bot_app_secret', 'sec1'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(conn2.id) + 'telegram-bot-token', 'tok2'), true);

  let failConn2Purge = true;
  const cleanup = f.makeCleanup({
    purgeSecrets(record, assertCurrent) {
      assertCurrent();
      if (record.id === conn2.id && failConn2Purge) throw new Error('IM_SECRET_PURGE_FAILED');
      const prefix = secretKeyPrefixFor(record.id);
      if (record.channel === 'feishu') {
        assert.equal(f.secretStore.secrets.removeConfirmed!(prefix + 'feishu_bot_app_secret'), true);
      } else {
        assert.equal(f.secretStore.secrets.removeConfirmed!(prefix + 'telegram-bot-token'), true);
      }
    },
  });

  const removeRetired = createHostCompanionRemoval({
    captureOwner: () => ({ client: f.client, userDataDir: f.ownerRoot, assertCurrent: () => {} }),
    deleteProjectSchedules: async (_dir, cleanup) => { await cleanup?.finish(); return 0; },
    stopTask: async () => {},
    closeTask: async () => {},
    withTaskInputSuspended: async (_ids, work) => work(),
    tasksChanged: () => {},
    onProjectChanged: () => {},
    closeMemory: () => {},
    cleanupIm: (id, check) => cleanup.cleanupForBot(id, check),
    imports: { prepare: async () => {}, finish: async () => {} },
  });

  await assert.rejects(() => removeRetired(botId, 'purge', () => {}), /IM_SECRET_PURGE_FAILED/);

  assert.equal(await f.readProfileStatus(botId), 'archived');
  assert.equal(readBotImConnection(conn1.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(conn1.id) + 'feishu_bot_app_secret'), null);
  assert.ok(readBotImConnection(conn2.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(conn2.id) + 'telegram-bot-token'), 'tok2');

  f.setSecretsAvailable(false);
  const strictCleanup = f.makeCleanup();
  await assert.rejects(() => strictCleanup.cleanupForBot(botId, () => {}), /IM_SECRET_STORE_UNAVAILABLE/);
  assert.ok(readBotImConnection(conn2.id));

  f.setSecretsAvailable(true);
  failConn2Purge = false;
  await removeRetired(botId, 'purge', () => {});

  assert.equal(await f.readProfileStatus(botId), null);
  assert.equal(readBotImConnection(conn2.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(conn2.id) + 'telegram-bot-token'), null);

  await removeRetired(botId, 'purge', () => {});
});

test('Requirement 3: hung or failing networked disconnect does not block local teardown, secret purge, or record removal', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-req3');
  const botId = 'bot-net';
  f.insertBot(botId, 'active', 'NetBot');

  const tgConn = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  const feishuConn = await addBotImConnectionRecord({ botId, channel: 'feishu', service: 'feishu' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token', 'tok-hung'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret', 'sec-err'), true);

  f.hooks.set(tgConn.id, { onDisconnect: () => new Promise<void>(() => {}) });
  f.hooks.set(feishuConn.id, { onClearCredentials: async () => { throw new Error('NETWORK_UNREACHABLE'); } });

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();

  const cleanup = f.makeCleanup({ liveRuntime: () => liveRuntime, disconnectTimeoutMs: 40 });
  await cleanup.cleanupForBot(botId, () => {});

  assert.equal(liveRuntime.live(tgConn.id), undefined);
  assert.equal(liveRuntime.live(feishuConn.id), undefined);
  assert.ok((f.stats.get(tgConn.id)?.disposeCalls ?? 0) >= 1);
  assert.ok((f.stats.get(feishuConn.id)?.disposeCalls ?? 0) >= 1);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret'), null);
  assert.equal(listBotImConnectionsForBot(botId).length, 0);
});

test('Requirement 4: personal channels, WeChat, Official IM, Plugin IM, and delegated iMessage only unbind deleted companion and keep user accounts intact', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-req4');
  const botId = 'bot-del';
  const otherBotId = 'bot-keep';
  f.insertBot(botId, 'active', 'DelBot');
  f.insertBot(otherBotId, 'active', 'KeepBot');

  const keepDir = path.join(f.ownerRoot, 'user-project');
  await mkdir(keepDir, { recursive: true });

  assert.equal(f.secretStore.secrets.write('feishu_bot_app_id', 'personal_app_id'), true);
  assert.equal(f.secretStore.secrets.write('feishu_bot_app_secret', 'personal_app_secret'), true);
  writePersonalChannelChoice('feishu', { companionBotId: botId, projectDir: keepDir }, f.ownerRoot);
  writePersonalChannelChoice('telegram', { companionBotId: otherBotId, projectDir: keepDir }, f.ownerRoot);

  writeWechatWorkingDir(keepDir, f.ownerRoot);
  writeWechatSyncDesktopReplies(true, f.ownerRoot);
  writeWechatCompanionBinding(botId, f.ownerRoot);

  f.officialStore.setProviderEnabled('feishu', true);
  f.officialStore.setCompanionBotId('feishu', botId);
  f.officialStore.setCompanionBotId('telegram', otherBotId);

  await connectPluginImBinding({
    channel: 'plugin', pluginId: 'plugin.shared', botId, ownerRouteKey: 'dm:del', ownerSenderId: 'owner-1',
  }, 'DelBot');
  await connectPluginImBinding({
    channel: 'plugin', pluginId: 'plugin.shared', botId: otherBotId, ownerRouteKey: 'dm:keep', ownerSenderId: 'owner-1',
  }, 'KeepBot');

  const keepImsgConn = await addBotImConnectionRecord({ botId: otherBotId, channel: 'imessage' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(keepImsgConn.id) + 'bluebubbles-password', 'bb-pass'), true);
  const auth = 'b'.repeat(64);
  await claimIMessageGroup(keepImsgConn.id, 'iMessage;+;group-del', botId, `${auth}.${keepImsgConn.id}.mention`, 'always', auth, () => {}, () => {});
  await claimIMessageGroup(keepImsgConn.id, 'iMessage;+;group-keep', otherBotId, `${auth}.${keepImsgConn.id}.mention`, 'always', auth, () => {}, () => {});

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();

  const cleanup = f.makeCleanup({ liveRuntime: () => liveRuntime });
  await cleanup.cleanupForBot(botId, () => {});

  const expectedKeepDir = normalizeWorkingDirForStorage(keepDir);
  assert.equal(f.secretStore.secrets.read('feishu_bot_app_id'), 'personal_app_id');
  assert.equal(f.secretStore.secrets.read('feishu_bot_app_secret'), 'personal_app_secret');
  assert.deepEqual(readPersonalChannelChoice('feishu', f.ownerRoot), { projectDir: expectedKeepDir, companionBotId: null });
  assert.deepEqual(readPersonalChannelChoice('telegram', f.ownerRoot), { projectDir: expectedKeepDir, companionBotId: otherBotId });
  assert.deepEqual(f.switchCalls, ['feishu']);

  const wechatAfter = readWechatChannelSettings(f.ownerRoot);
  assert.equal(wechatAfter.companionBotId ?? null, null);
  assert.equal(wechatAfter.workingDir, normalizeWorkingDirForStorage(fs.realpathSync.native(keepDir)));
  assert.equal(wechatAfter.syncDesktopReplies, true);
  assert.equal(f.wechatRemoveCalls.length, 1);

  assert.equal(f.officialStore.get().feishuEnabled, true);
  assert.equal(f.officialStore.get().companionBotIds?.feishu ?? null, null);
  assert.equal(f.officialStore.get().companionBotIds?.telegram, otherBotId);

  const pluginBindings = listPluginImBindings();
  assert.equal(pluginBindings.find(entry => entry.botId === botId)?.active, false);
  assert.equal(pluginBindings.find(entry => entry.botId === otherBotId)?.active, true);

  assert.ok(liveRuntime.live(keepImsgConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(keepImsgConn.id) + 'bluebubbles-password'), 'bb-pass');
  const keepRoutes = readBotImConnection(keepImsgConn.id)?.iMessageGroupRoutes ?? {};
  assert.equal(keepRoutes['iMessage;+;group-del'], undefined);
  assert.equal(keepRoutes['iMessage;+;group-keep']?.botId, otherBotId);
});

test('Requirement 5: startup sweep cleans only explicitly confirmed deletions, never deletes on read error/missing/paused/hold/switch, and never reconnects deferred orphans', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-req5');
  f.insertBot('bot-archived', 'archived', 'Archived');
  f.insertBot('bot-paused', 'paused', 'Paused');
  f.insertBot('bot-active', 'active', 'Active');
  f.insertBot('bot-archived-fail-secret', 'archived', 'FailSecret');

  const archivedConn = await addBotImConnectionRecord({ botId: 'bot-archived', channel: 'telegram' });
  const cloudDeletedConn = await addBotImConnectionRecord({ botId: 'bot-cloud-deleted', channel: 'feishu', service: 'feishu' });
  const missingNoRecordConn = await addBotImConnectionRecord({ botId: 'bot-missing-no-record', channel: 'discord' });
  const dbErrorConn = await addBotImConnectionRecord({ botId: 'bot-db-error', channel: 'wecom' });
  const pausedConn = await addBotImConnectionRecord({ botId: 'bot-paused', channel: 'dingtalk' });
  const activeConn = await addBotImConnectionRecord({ botId: 'bot-active', channel: 'telegram' });
  const deferredConn = await addBotImConnectionRecord({ botId: 'bot-archived-fail-secret', channel: 'telegram' });

  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(archivedConn.id) + 'telegram-bot-token', 'tok-arch'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(cloudDeletedConn.id) + 'feishu_bot_app_secret', 'sec-cloud'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(missingNoRecordConn.id) + 'discord-bot-token', 'tok-miss'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(dbErrorConn.id) + 'wecom-bot-secret', 'sec-err'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(pausedConn.id) + 'dingtalk-bot-app-secret', 'sec-paused'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(activeConn.id) + 'telegram-bot-token', 'tok-active'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(deferredConn.id) + 'telegram-bot-token', 'tok-deferred'), true);

  const confirm = (botId: string, check: () => void) => confirmCompanionDeleted(botId, {
    readProfileStatus: async id => {
      if (id === 'bot-db-error') throw new Error('SQLITE_BUSY');
      return f.readProfileStatus(id);
    },
    isCloudConfirmedDeleted: async id => id === 'bot-cloud-deleted',
  }, check);

  const holdCleanup = f.makeCleanup();
  await assert.rejects(() => holdCleanup.sweepConfirmedDeleted(confirm, () => { throw new Error('PROFILE_HELD'); }), /PROFILE_HELD/);
  assert.equal(listBotImConnections().length, 7);

  await assert.rejects(() => holdCleanup.sweepConfirmedDeleted(confirm, () => { throw new Error('OWNER_CHANGED'); }), /OWNER_CHANGED/);
  assert.equal(listBotImConnections().length, 7);

  const cleanup = f.makeCleanup({
    purgeSecrets(record, assertCurrent) {
      assertCurrent();
      if (record.id === deferredConn.id) throw new Error('IM_SECRET_PURGE_FAILED');
      const prefix = secretKeyPrefixFor(record.id);
      if (record.channel === 'telegram') assert.equal(f.secretStore.secrets.removeConfirmed!(prefix + 'telegram-bot-token'), true);
      if (record.channel === 'feishu') assert.equal(f.secretStore.secrets.removeConfirmed!(prefix + 'feishu_bot_app_secret'), true);
    },
  });

  const skipped = await cleanup.sweepConfirmedDeleted(confirm, () => {});
  assert.equal(skipped.has(archivedConn.id), true);
  assert.equal(skipped.has(cloudDeletedConn.id), true);
  assert.equal(skipped.has(deferredConn.id), true);
  assert.equal(skipped.has(missingNoRecordConn.id), false);
  assert.equal(skipped.has(dbErrorConn.id), false);
  assert.equal(skipped.has(pausedConn.id), false);
  assert.equal(skipped.has(activeConn.id), false);

  assert.equal(readBotImConnection(archivedConn.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(archivedConn.id) + 'telegram-bot-token'), null);
  assert.equal(readBotImConnection(cloudDeletedConn.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(cloudDeletedConn.id) + 'feishu_bot_app_secret'), null);

  assert.ok(readBotImConnection(deferredConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(deferredConn.id) + 'telegram-bot-token'), 'tok-deferred');

  assert.ok(readBotImConnection(missingNoRecordConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(missingNoRecordConn.id) + 'discord-bot-token'), 'tok-miss');
  assert.ok(readBotImConnection(dbErrorConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(dbErrorConn.id) + 'wecom-bot-secret'), 'sec-err');
  assert.ok(readBotImConnection(pausedConn.id));
  assert.ok(readBotImConnection(activeConn.id));

  const runtime = f.makeRuntime();
  t.after(async () => { await runtime.stopBotImConnections().catch(() => {}); });
  await runtime.startBotImConnections(skipped);

  assert.equal(runtime.live(archivedConn.id), undefined);
  assert.equal(runtime.live(cloudDeletedConn.id), undefined);
  assert.equal(runtime.live(deferredConn.id), undefined);
  assert.equal(f.stats.get(deferredConn.id)?.initCalls ?? 0, 0);
  assert.ok(runtime.live(missingNoRecordConn.id));
  assert.ok(runtime.live(dbErrorConn.id));
  assert.ok(runtime.live(pausedConn.id));
  assert.ok(runtime.live(activeConn.id));
});

test('Requirement 6: Desktop write hold blocks cleanup before and mid-flight without mutating, and resumes cleanly after handover', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-req6');
  const botId = 'bot-hold';
  f.insertBot(botId, 'active', 'HoldBot');

  const tgConn = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token', 'tok-hold'), true);
  writePersonalChannelChoice('feishu', { companionBotId: botId }, f.ownerRoot);
  writeWechatCompanionBinding(botId, f.ownerRoot);
  f.officialStore.setCompanionBotId('feishu', botId);

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();

  let held = true;
  const assertWritable = () => { if (held) throw new Error('PROFILE_HELD'); };
  const cleanup = f.makeCleanup({ liveRuntime: () => liveRuntime, isHeld: () => held });
  const removeRetired = createHostCompanionRemoval({
    captureOwner: () => ({ client: f.client, userDataDir: f.ownerRoot, assertCurrent: assertWritable }),
    deleteProjectSchedules: async (_dir, cleanup) => { await cleanup?.finish(); return 0; },
    stopTask: async () => {},
    closeTask: async () => {},
    withTaskInputSuspended: async (_ids, work) => work(),
    tasksChanged: () => {},
    onProjectChanged: () => {},
    closeMemory: () => {},
    cleanupIm: (id, check) => cleanup.cleanupForBot(id, check),
    imports: { prepare: async () => {}, finish: async () => {} },
  });

  await assert.rejects(() => removeRetired(botId, 'purge', assertWritable), /PROFILE_HELD/);
  assert.equal(await f.readProfileStatus(botId), 'active');
  assert.ok(liveRuntime.live(tgConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), 'tok-hold');
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, botId);
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId, botId);
  assert.equal(f.officialStore.get().companionBotIds?.feishu, botId);

  held = false;
  let triggerMidFlightHold = true;
  f.hooks.set(tgConn.id, {
    onDisconnect: async () => {
      if (triggerMidFlightHold) {
        triggerMidFlightHold = false;
        held = true;
      }
    },
  });
  await assert.rejects(() => removeRetired(botId, 'purge', assertWritable), /PROFILE_HELD/);
  assert.equal(await f.readProfileStatus(botId), 'archived');
  assert.ok(readBotImConnection(tgConn.id));
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), 'tok-hold');
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, botId);
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId, botId);
  assert.equal(f.officialStore.get().companionBotIds?.feishu, botId);

  held = false;
  await removeRetired(botId, 'purge', assertWritable);
  assert.equal(await f.readProfileStatus(botId), null);
  assert.equal(readBotImConnection(tgConn.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), null);
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, null);
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId ?? null, null);
  assert.equal(f.officialStore.get().companionBotIds?.feishu ?? null, null);
});

test('Headless and already-deleted-profile residual IM cleanup removes orphaned connections, secrets, and bindings', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-headless');
  const botId = 'bot-orphan-headless';

  const tgConn = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token', 'tok-headless'), true);
  writePersonalChannelChoice('feishu', { companionBotId: botId }, f.ownerRoot);
  writeWechatCompanionBinding(botId, f.ownerRoot);
  f.officialStore.setCompanionBotId('telegram', botId);
  await connectPluginImBinding({
    channel: 'plugin', pluginId: 'plugin.headless', botId, ownerRouteKey: 'dm:headless', ownerSenderId: 'owner-1',
  }, 'HeadlessBot');

  assert.equal(hasResidualCompanionIm(botId, f.ownerRoot, id => hasOfficialCompanionAssignmentInState(f.officialStore.get().companionBotIds, id)), true);

  const cleanup = f.makeCleanup({ liveRuntime: () => null });
  const removeRetired = createHostCompanionRemoval({
    captureOwner: () => ({ client: f.client, userDataDir: f.ownerRoot, assertCurrent: () => {} }),
    deleteProjectSchedules: async (_dir, cleanup) => { await cleanup?.finish(); return 0; },
    stopTask: async () => {},
    closeTask: async () => {},
    withTaskInputSuspended: async (_ids, work) => work(),
    tasksChanged: () => {},
    onProjectChanged: () => {},
    closeMemory: () => {},
    cleanupIm: (id, check) => cleanup.cleanupForBot(id, check),
    imports: { prepare: async () => {}, finish: async () => {} },
  });

  await removeRetired(botId, 'purge', () => {});

  assert.equal(readBotImConnection(tgConn.id), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), null);
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, null);
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId ?? null, null);
  assert.equal(f.officialStore.get().companionBotIds?.telegram ?? null, null);
  assert.equal(listPluginImBindings().some(entry => entry.botId === botId && entry.active), false);
  assert.equal(hasResidualCompanionIm(botId, f.ownerRoot, id => hasOfficialCompanionAssignmentInState(f.officialStore.get().companionBotIds, id)), false);
});

for (const region of ['cn', 'global'] as const) {
  test(`the ${region} Host finds and clears the official channels Desktop gave a companion before it was removed`, TEST_TIMEOUT, async context => {
    const t = lifoCleanup(context);
    const f = await setupFixture(t, `owner-desktop-official-${region}`, region);
    const desktop = createSlackHookStore({
      filePath: path.join(f.ownerRoot, OFFICIAL_SETTINGS_FILE), defaultUrl: () => '',
      getAccountFingerprint: () => officialAccountFingerprint(region, f.ownerId), log: createLogger('test:desktop-official'),
    });
    f.insertBot('bot-removed', 'archived');
    f.insertBot('bot-kept');
    for (const provider of ['feishu', 'telegram', 'slack', 'x'] as const) {
      desktop.setProviderEnabled(provider, true);
      desktop.setCompanionBotId(provider, provider === 'x' ? 'bot-kept' : 'bot-removed');
    }
    const assignedOnDisk = (botId: string) => hasOfficialCompanionAssignmentOnDisk(f.ownerRoot, f.ownerId, botId);
    assert.deepEqual(['bot-removed', 'bot-kept'].map(assignedOnDisk), [true, true]);

    await f.makeCleanup().sweepConfirmedDeleted(
      (id, check) => confirmCompanionDeleted(id, { readProfileStatus: f.readProfileStatus }, check), () => {});

    const { companionBotIds, enabled, telegramEnabled } = desktop.get();
    assert.deepEqual(['feishu', 'telegram', 'slack', 'x'].map(provider => companionBotIds?.[provider as 'x'] ?? null),
      [null, null, null, 'bot-kept']);
    assert.deepEqual({ enabled, telegramEnabled }, { enabled: true, telegramEnabled: true });
    assert.deepEqual(['bot-removed', 'bot-kept'].map(assignedOnDisk), [false, true]);
  });
}

test('Review P1 regressions: hung/throwing dispose does not block purge, disconnect receives guard, disk official assignment fails closed, and startup sweep serializes on bot lock', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-p1');
  const botId = 'bot-p1';
  f.insertBot(botId, 'active', 'P1Bot');

  const tgConn = await addBotImConnectionRecord({ botId, channel: 'telegram' });
  const feishuConn = await addBotImConnectionRecord({ botId, channel: 'feishu', service: 'feishu' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token', 'tok-dispose-hang'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret', 'sec-dispose-throw'), true);

  let receivedGuard = false;
  f.hooks.set(tgConn.id, {
    onDisconnect: async check => {
      receivedGuard = typeof check === 'function';
      check?.();
    },
    onDispose: () => new Promise<void>(() => {}),
  });
  f.hooks.set(feishuConn.id, {
    onDispose: async () => { throw new Error('DISPOSE_SOCKET_BROKEN'); },
  });

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();

  const cleanup = f.makeCleanup({ liveRuntime: () => liveRuntime, disconnectTimeoutMs: 40 });
  await cleanup.cleanupForBot(botId, () => {});
  assert.equal(receivedGuard, true);
  assert.equal(liveRuntime.live(tgConn.id), undefined);
  assert.equal(liveRuntime.live(feishuConn.id), undefined);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(tgConn.id) + 'telegram-bot-token'), null);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(feishuConn.id) + 'feishu_bot_app_secret'), null);
  assert.equal(listBotImConnectionsForBot(botId).length, 0);

  f.officialStore.setCompanionBotId('feishu', botId);
  assert.equal(hasOfficialCompanionAssignmentOnDisk(f.ownerRoot, f.ownerId, botId), true);
  const noLiveOfficial = createCompanionImCleanup({
    profileDir: f.profile,
    ownerId: () => f.ownerId,
    ownerRoot: () => f.ownerRoot,
    credentials: { encrypt: v => f.diskCreds.encrypt(v), decrypt: v => f.diskCreds.decrypt(v) },
    archiveLanes: async () => [],
    captureOfficialAssignments: () => null,
    hasOfficialAssignment: id => hasOfficialCompanionAssignmentOnDisk(f.ownerRoot, f.ownerId, id),
    log: { info: () => {}, warn: () => {} },
  });
  await assert.rejects(() => noLiveOfficial.cleanupForBot(botId, () => {}), /OFFICIAL_IM_CLEANUP_UNAVAILABLE/);
  assert.equal(await f.readProfileStatus(botId), 'active');

  const lockedBot = 'bot-locked-sweep';
  f.insertBot(lockedBot, 'archived', 'LockedSweep');
  const lockedConn = await addBotImConnectionRecord({ botId: lockedBot, channel: 'telegram' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(lockedConn.id) + 'telegram-bot-token', 'tok-locked'), true);
  const order: string[] = [];
  let enteredLock!: () => void;
  const lockEntered = new Promise<void>(resolve => { enteredLock = resolve; });
  let releaseLock!: () => void;
  const gate = new Promise<void>(resolve => { releaseLock = resolve; });
  const holding = withBotProfileLocks([lockedBot], async () => {
    order.push('lock-acquired');
    enteredLock();
    await gate;
    order.push('lock-releasing');
  });
  let sweeping: Promise<ReadonlySet<string>> | undefined;
  let skipped: ReadonlySet<string>;
  try {
    await lockEntered;
    sweeping = f.makeCleanup().sweepConfirmedDeleted(async (id, check) => {
      order.push(`sweep-check:${id}`);
      return confirmCompanionDeleted(id, { readProfileStatus: f.readProfileStatus }, check);
    }, () => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(order, ['lock-acquired']);
  } finally {
    releaseLock();
  }
  await holding;
  skipped = await sweeping!;
  assert.equal(skipped.has(lockedConn.id), true);
  assert.deepEqual(order, ['lock-acquired', 'lock-releasing', `sweep-check:${lockedBot}`, `sweep-check:${botId}`]);
  assert.equal(readBotImConnection(lockedConn.id), null);
});

test('PR #27695 review regressions: hung disposeOneSession/disposeAllSessions are bounded and startup sweep cleans binding-only residuals', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-pr-review');
  const botHangOne = 'bot-hang-one';
  const botHangAll = 'bot-hang-all';
  const botOther = 'bot-other-alive';
  f.insertBot(botHangOne, 'active', 'HangOne');
  f.insertBot(botHangAll, 'active', 'HangAll');
  f.insertBot(botOther, 'active', 'OtherAlive');

  const connOne = await addBotImConnectionRecord({ botId: botHangOne, channel: 'feishu', service: 'feishu' });
  await updateBotImConnectionRecord(connOne.id, { botContextId: 'ctx-hang-one' });
  const connAll = await addBotImConnectionRecord({ botId: botHangAll, channel: 'telegram' });
  const connOther = await addBotImConnectionRecord({ botId: botOther, channel: 'imessage' });
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(connOne.id) + 'feishu_bot_app_secret', 'sec-hang-one'), true);
  assert.equal(f.secretStore.secrets.write(secretKeyPrefixFor(connAll.id) + 'telegram-bot-token', 'tok-hang-all'), true);

  let oneCalled = 0;
  let allCalled = 0;
  f.hooks.set(connOne.id, {
    onDisposeOneSession: () => { oneCalled += 1; return new Promise<void>(() => {}); },
  });
  f.hooks.set(connAll.id, {
    onDisposeAllSessions: () => { allCalled += 1; return new Promise<void>(() => {}); },
  });

  const liveRuntime = f.makeRuntime();
  t.after(async () => { f.hooks.clear(); await liveRuntime.stopBotImConnections().catch(() => {}); });
  await liveRuntime.startBotImConnections();

  const raceBounded = async (label: string, work: Promise<void>) => {
    try {
      await withBoundedTimeout(() => work, 10_000);
    } catch (error) {
      throw new Error(String(error).includes('IM_DISCONNECT_TIMEOUT') ? `${label}_HUNG` : String(error));
    }
  };

  const cleanup = f.makeCleanup({
    liveRuntime: () => liveRuntime,
    disconnectTimeoutMs: 40,
    archiveLanes: async () => ['lane-hung-session'],
  });
  await raceBounded('disposeOneSession', withBotProfileLocks([botHangOne], () => cleanup.cleanupForBot(botHangOne, () => {})));
  assert.equal(oneCalled, 1);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(connOne.id) + 'feishu_bot_app_secret'), null);
  assert.equal(readBotImConnection(connOne.id), null);

  await raceBounded('disposeAllSessions', withBotProfileLocks([botHangAll], () => cleanup.cleanupForBot(botHangAll, () => {})));
  assert.equal(allCalled, 1);
  assert.equal(f.secretStore.secrets.read(secretKeyPrefixFor(connAll.id) + 'telegram-bot-token'), null);
  assert.equal(readBotImConnection(connAll.id), null);

  const auth = 'c'.repeat(64);
  let otherSettingsUpdated = false;
  await raceBounded('otherBotSettings', withBotProfileLocks([botOther], () => serializeTeammateChange(async () => {
    await claimIMessageGroup(connOther.id, 'iMessage;+;chat-alive', botOther, `${auth}.${connOther.id}.mention`, 'always', auth, () => {}, () => {});
    otherSettingsUpdated = readBotImConnection(connOther.id)?.iMessageGroupRoutes?.['iMessage;+;chat-alive']?.botId === botOther;
  })));
  assert.equal(otherSettingsUpdated, true);

  const botBindingOnly = 'bot-binding-only';
  f.insertBot(botBindingOnly, 'deleting', 'BindingOnly');
  const personalKeepDir = path.join(f.ownerRoot, 'personal-keep');
  const wechatKeepDir = path.join(f.ownerRoot, 'wechat-keep');
  const activeKeepDir = path.join(f.ownerRoot, 'active-keep');
  await mkdir(personalKeepDir, { recursive: true });
  await mkdir(wechatKeepDir, { recursive: true });
  await mkdir(activeKeepDir, { recursive: true });
  await claimIMessageGroup(connOther.id, 'iMessage;+;chat-orphan', botBindingOnly, `${auth}.${connOther.id}.mention`, 'always', auth, () => {}, () => {});
  writePersonalChannelChoice('feishu', { projectDir: personalKeepDir, companionBotId: botBindingOnly }, f.ownerRoot);
  writeWechatWorkingDir(wechatKeepDir, f.ownerRoot);
  writeWechatCompanionBinding(botBindingOnly, f.ownerRoot);
  f.officialStore.setCompanionBotId('feishu', botBindingOnly);
  await connectPluginImBinding({
    channel: 'plugin', pluginId: 'plugin.orphan', botId: botBindingOnly, ownerRouteKey: 'dm:orphan', ownerSenderId: 'owner-1',
  }, 'OrphanPlugin');

  const botActiveBound = 'bot-active-bound';
  f.insertBot(botActiveBound, 'active', 'ActiveBound');
  writePersonalChannelChoice('telegram', { projectDir: activeKeepDir, companionBotId: botActiveBound }, f.ownerRoot);

  const skipped = await f.makeCleanup().sweepConfirmedDeleted((id, check) => confirmCompanionDeleted(id, {
    readProfileStatus: f.readProfileStatus,
  }, check), () => {});
  assert.equal(skipped.size, 0);
  assert.equal(readBotImConnection(connOther.id)?.iMessageGroupRoutes?.['iMessage;+;chat-orphan'], undefined);
  assert.equal(readBotImConnection(connOther.id)?.iMessageGroupRoutes?.['iMessage;+;chat-alive']?.botId, botOther);
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).companionBotId, null);
  assert.equal(readPersonalChannelChoice('feishu', f.ownerRoot).projectDir, normalizeWorkingDirForStorage(personalKeepDir));
  assert.equal(readWechatChannelSettings(f.ownerRoot).companionBotId ?? null, null);
  assert.equal(f.officialStore.get().companionBotIds?.feishu ?? null, null);
  assert.equal(listPluginImBindings().some(entry => entry.active && entry.botId === botBindingOnly), false);
  assert.equal(readPersonalChannelChoice('telegram', f.ownerRoot).companionBotId, botActiveBound);
});

test('PR #27695 review 5071241509: assembly broadcasts imPersonalChannel:changed once on live switch and direct fallback', TEST_TIMEOUT, async context => {
  const t = lifoCleanup(context);
  const f = await setupFixture(t, 'owner-pr-personal-push');
  const botLive = 'bot-personal-live';
  const botFallback = 'bot-personal-fallback';
  f.insertBot(botLive, 'active', 'LivePersonal');
  f.insertBot(botFallback, 'active', 'FallbackPersonal');

  const liveDir = path.join(f.ownerRoot, 'personal-live-dir');
  const fallbackDir = path.join(f.ownerRoot, 'personal-fallback-dir');
  await mkdir(liveDir, { recursive: true });
  await mkdir(fallbackDir, { recursive: true });
  writePersonalChannelChoice('feishu', { projectDir: liveDir, companionBotId: botLive }, f.ownerRoot);
  writePersonalChannelChoice('telegram', { projectDir: fallbackDir, companionBotId: botFallback }, f.ownerRoot);

  const pushed: Array<{ channel: string; payload: unknown }> = [];
  let switchCalls = 0;
  let useLive = true;
  const assembled = assembleHostCompanionImCleanup({
    credentials: () => f.diskCreds,
    officialSettingsFile: () => undefined,
    officialAdmission: () => null,
    officialSettings: () => null,
    liveTeammate: () => useLive ? {
      live: () => undefined,
      release: async () => {},
      broadcast: () => {},
      switchPersonalReplyTarget: async (_channel, commit) => { switchCalls += 1; commit(); },
    } : {
      live: () => undefined,
      release: async () => {},
      broadcast: () => {},
      switchPersonalReplyTarget: async () => { throw new Error('SWITCH_UNAVAILABLE'); },
    },
    isCloudConfirmedDeleted: async () => false,
    publishPluginPush: (channel, payload) => { pushed.push({ channel, payload }); },
    log: { info: () => {}, warn: () => {} },
  });

  await assembled.cleanupForBot(botLive, () => {});
  assert.equal(switchCalls, 1);
  const liveEvents = pushed.filter(entry => entry.channel === 'imPersonalChannel:changed');
  assert.equal(liveEvents.length, 1);
  assert.deepEqual(liveEvents[0].payload, {
    channel: 'feishu',
    projectDir: normalizeWorkingDirForStorage(liveDir),
    companionBotId: null,
    projects: [],
    projectModel: null,
  });

  pushed.length = 0;
  useLive = false;
  await assembled.cleanupForBot(botFallback, () => {});
  const fallbackEvents = pushed.filter(entry => entry.channel === 'imPersonalChannel:changed');
  assert.equal(fallbackEvents.length, 1);
  assert.deepEqual(fallbackEvents[0].payload, {
    channel: 'telegram',
    projectDir: normalizeWorkingDirForStorage(fallbackDir),
    companionBotId: null,
    projects: [],
    projectModel: null,
  });
});
