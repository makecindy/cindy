/*
 * 测试价值
 * - 生产入口：真实 createProviderCatalog + createHostProviderConfig + 临时密钥 createCredentialStore +
 *   临时 SQLite，经真实 loopback HTTP 路由调用 maker:im-default-settings:get 与
 *   local-db:bots:model-chain-settings-get。
 * - 规则：桌面接管期间两条设置 GET 只能读；custom provider 的旧明文 headers 不得被迁移成 .enc，
 *   SQLite 也不得被 scrub/推进 updated_at。释放后再读一次才完成迁移。
 * - 覆盖缺口：round-1 的 hold 用例只覆盖了定价缓存；这里覆盖供应商 header 迁移的真实写盘。
 * - 最小失败输入：SQLite 里含旧明文 headers 的 custom provider + hold=true 时两条 GET。
 *   tier：进程内联调，临时资料/密钥/数据库，无真实 Electron/钥匙串/用户资料。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createProviderCatalog } from '../agent/providers.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { customProviderHeaderStorageKey, customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';

// This fixture owns its temporary profile; never inherit a formal shared profile from the shell.
delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

const TEST_TIMEOUT_MS = 180_000;
const TOKEN = 'batch5b-hold-provider-token';
const OWNER = 'owner-batch5b-hold-provider';
const SYNTHETIC_HEADER = 'Bearer synthetic-legacy-header';

test('both settings GETs under a desktop hold leave custom-provider headers unmigrated, then migrate after release', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-hold-provider-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  });
  let held = false;
  let holdGeneration = 0;
  const config = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => held,
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  const runtime = {
    baseUrl: 'https://provider.invalid/v1', wireProtocol: 'openai-responses',
    models: [{ id: 'fixture-model', name: 'Fixture model', contextWindow: 8192, maxOutput: 1024 }],
  };
  await createCustomProvider({
    id: 'header-fixture', name: 'Header fixture', auth: { method: 'apiKey' },
    runtimes: { pi: runtime },
  });
  // An installation written before encrypted headers still holds them in plaintext in SQLite.
  opened.db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(
    JSON.stringify({ pi: { ...runtime, headers: { Authorization: SYNTHETIC_HEADER } } }),
    'header-fixture',
  );

  const catalog = createProviderCatalog({
    readProviders: connected => config.publicViews(connected),
    fetchModels: async () => [],
    applyModels: () => {},
    readModels: () => [],
    readOwner: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return { dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration, pending: false };
    },
    isProfileHeld: () => held,
  });
  const readProviders = async () => (await catalog({ gateway: null, ownerId: OWNER })).providers;
  const modelChain = createBotModelChainStore({
    legacyUserDataDir: () => profileDir,
    readProviders,
    availableAgents: () => new Set(['cc', 'codex', 'pi']),
    modelVisibilityOverride: () => undefined,
    log: { info() {}, warn() {} },
  });
  const deps = {
    getBotModelChain: () => modelChain,
    getImProjectionPorts: async () => ({ providers: await readProviders(), visibilityOverride: () => undefined }),
    prepareImDefaultSettingsChange: async () => {},
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => { if (held) throw holdError('desktop-handover'); },
    profileHoldGeneration: () => holdGeneration,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
  };
  const route = createHostIpcRoute({
    instanceId: 'host-batch5b-hold-provider',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable: deps.assertWritable,
    bindings: createHostIpcBindings(deps, testAssemblyContext({ profileDir, assertWritable: deps.assertWritable })),
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch5b-hold-provider',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    token: TOKEN,
    instanceId: 'host-batch5b-hold-provider',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });
  const invoke = (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args);

  const ownerKey = logical => 'owner_' + dataOwnerStorageKey(OWNER) + '_' + logical;
  const headerFile = path.join(profileDir, 'safe-storage', ownerKey(customProviderHeaderStorageKey('header-fixture', 'pi')) + '.enc');
  const apiKeyFile = path.join(profileDir, 'safe-storage', ownerKey(customProviderSecretStorageKey('header-fixture', 'pi')) + '.enc');
  const safeStorageFiles = () => (fs.existsSync(path.dirname(headerFile)) ? fs.readdirSync(path.dirname(headerFile)) : []);
  const rowSnapshot = () => JSON.stringify(opened.db.prepare(
    'SELECT id, runtimes, updated_at FROM custom_providers ORDER BY id',
  ).all());

  const before = rowSnapshot();
  assert.equal(fs.existsSync(apiKeyFile), false);

  held = true;
  holdGeneration += 1;
  assert.equal((await invoke('maker:im-default-settings:get')).agentKind, 'claude-code');
  assert.deepEqual(await invoke('local-db:bots:model-chain-settings-get'), { modelChain: [], isCustomized: false });
  assert.equal(fs.existsSync(headerFile), false, 'no header .enc was written during the hold');
  assert.deepEqual(safeStorageFiles(), [], 'the hold wrote no credential file at all');
  assert.equal(rowSnapshot(), before, 'SQLite runtimes/updated_at stayed byte-identical');

  held = false;
  holdGeneration += 1;
  await invoke('maker:im-default-settings:get');
  assert.equal(fs.existsSync(headerFile), true, 'the next read after release migrates the header');
  assert.equal(
    JSON.parse(credentials.read(ownerKey(customProviderHeaderStorageKey('header-fixture', 'pi')))).Authorization,
    SYNTHETIC_HEADER,
  );
  const migrated = opened.db.prepare('SELECT runtimes FROM custom_providers WHERE id = ?').get('header-fixture');
  assert.equal(migrated.runtimes.includes(SYNTHETIC_HEADER), false, 'the plaintext header left SQLite');
});

/**
 * Shared setup for the mid-migration guards: the same real Host provider config, temporary
 * SQLite and temp keyring as the hold test above, with a mutable hold state the test flips.
 */
async function createHeaderFixture(t) {
  t = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-hold-provider-mid-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  });
  const state = { held: false, holdGeneration: 0 };
  const config = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.holdGeneration,
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  const runtime = {
    baseUrl: 'https://provider.invalid/v1', wireProtocol: 'openai-responses',
    models: [{ id: 'fixture-model', name: 'Fixture model', contextWindow: 8192, maxOutput: 1024 }],
  };
  await createCustomProvider({
    id: 'header-fixture', name: 'Header fixture', auth: { method: 'apiKey' },
    runtimes: { pi: runtime },
  });
  opened.db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(
    JSON.stringify({ pi: { ...runtime, headers: { Authorization: SYNTHETIC_HEADER } } }),
    'header-fixture',
  );

  const catalog = createProviderCatalog({
    readProviders: connected => config.publicViews(connected),
    fetchModels: async () => [],
    applyModels: () => {},
    readModels: () => [],
    readOwner: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return { dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration, pending: false };
    },
    isProfileHeld: () => state.held,
  });
  const readProviders = async () => (await catalog({ gateway: null, ownerId: OWNER })).providers;
  const modelChain = createBotModelChainStore({
    legacyUserDataDir: () => profileDir,
    readProviders,
    availableAgents: () => new Set(['cc', 'codex', 'pi']),
    modelVisibilityOverride: () => undefined,
    log: { info() {}, warn() {} },
  });
  const deps = {
    getBotModelChain: () => modelChain,
    getImProjectionPorts: async () => ({ providers: await readProviders(), visibilityOverride: () => undefined }),
    prepareImDefaultSettingsChange: async () => null,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => { if (state.held) throw holdError('desktop-handover'); },
    profileHoldGeneration: () => state.holdGeneration,
    capturePushStamp: () => getActiveDataOwnerPushStamp(),
    broadcastBotReadStateChanged: () => {},
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
  };
  const route = createHostIpcRoute({
    instanceId: 'host-batch5b-hold-provider-mid',
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false,
    assertWritable: deps.assertWritable,
    bindings: createHostIpcBindings(deps, testAssemblyContext({ profileDir, assertWritable: deps.assertWritable })),
  });
  const server = createHostServer({
    token: TOKEN,
    instanceId: 'host-batch5b-hold-provider-mid',
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    token: TOKEN,
    instanceId: 'host-batch5b-hold-provider-mid',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });
  return {
    opened,
    state,
    config,
    credentials,
    invoke: (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args),
    rowSnapshot: () => JSON.stringify(opened.db.prepare(
      'SELECT id, runtimes, updated_at FROM custom_providers ORDER BY id',
    ).all()),
    customProviderRow: () => opened.db.prepare(
      'SELECT name, runtimes, updated_at FROM custom_providers WHERE id = ?',
    ).get('header-fixture'),
  };
}

/** Run `prepare` in place of the SQLite prepare that the scrub is about to issue. */
function hookCustomProviderSelect(opened, onInnerSelect) {
  const originalPrepare = opened.db.prepare.bind(opened.db);
  let fired = false;
  opened.db.prepare = (sql) => {
    const statement = originalPrepare(sql);
    if (!fired && /^\s*select/i.test(sql) && sql.includes('"custom_providers"') && /where/i.test(sql)) {
      fired = true;
      onInnerSelect(originalPrepare);
    }
    return statement;
  };
  return { restored: () => { opened.db.prepare = originalPrepare; }, fired: () => fired };
}

test('a hold that starts inside the scrub SELECT stops the UPDATE entirely', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fx = await createHeaderFixture(t);
  fx.opened.db.exec('CREATE TABLE header_update_log (id TEXT)');
  fx.opened.db.exec(
    'CREATE TRIGGER log_header_update AFTER UPDATE ON custom_providers ' +
    'BEGIN INSERT INTO header_update_log(id) VALUES (NEW.id); END',
  );
  const before = fx.rowSnapshot();
  const hook = hookCustomProviderSelect(fx.opened, () => {
    // The desktop takes the profile right after the scrub's row read.
    fx.state.held = true;
    fx.state.holdGeneration += 1;
  });
  t.after(() => hook.restored());

  const wire = await fx.invoke('maker:im-default-settings:get');
  assert.equal(typeof wire.agentKind, 'string', 'the GET still answers from the in-memory view');
  assert.equal(hook.fired(), true, 'the migration reached the scrub SELECT');
  const updates = fx.opened.db.prepare('SELECT COUNT(*) AS n FROM header_update_log').get().n;
  assert.equal(updates, 0, 'no UPDATE ran once the hold began');
  assert.equal(fx.rowSnapshot(), before, 'runtimes and updated_at stayed byte-identical');
});

test('a desktop rename during the scrub keeps the newer name', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fx = await createHeaderFixture(t);
  const hook = hookCustomProviderSelect(fx.opened, originalPrepare => {
    // The desktop edits the same provider after this load and before the scrub's CAS.
    originalPrepare('UPDATE custom_providers SET name = ? WHERE id = ?').run('desktop-selected', 'header-fixture');
  });
  t.after(() => hook.restored());

  await fx.invoke('maker:im-default-settings:get');
  const row = fx.customProviderRow();
  assert.equal(row.name, 'desktop-selected', 'the stale scrub did not write the old name back');
  assert.equal(row.runtimes.includes(SYNTHETIC_HEADER), true, 'the deferred scrub left the plaintext for the next read');
});

test('two concurrent migrations of one provider keep a recoverable copy and converge', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fx = await createHeaderFixture(t);
  // A transient SQLite failure rejects exactly the first scrub UPDATE, as the review's repro.
  const originalPrepare = fx.opened.db.prepare.bind(fx.opened.db);
  let failedOnce = false;
  fx.opened.db.prepare = sql => {
    const statement = originalPrepare(sql);
    if (!failedOnce && /^\s*update\s+"?custom_providers"?/i.test(sql)) {
      failedOnce = true;
      return new Proxy(statement, {
        get(target, prop) {
          if (prop === 'run') {
            return () => { throw new Error('transient scrub failure'); };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return statement;
  };

  const results = await Promise.allSettled([fx.config.publicViews(), fx.config.publicViews()]);

  const rejected = results.filter(result => result.status === 'rejected');
  const fulfilled = results.filter(result => result.status === 'fulfilled');
  assert.equal(rejected.length, 1, 'the transient SQL failure failed one load');
  assert.equal(fulfilled.length, 1, 'the other load migrated the provider');
  assert.match(String(rejected[0].reason), /transient scrub failure/);

  // The failed attempt's rollback must not delete the peer's freshly encrypted copy.
  const headerKey = 'owner_' + dataOwnerStorageKey(OWNER) + '_' + customProviderHeaderStorageKey('header-fixture', 'pi');
  const encrypted = JSON.parse(fx.credentials.read(headerKey));
  assert.equal(encrypted.Authorization, SYNTHETIC_HEADER, 'the ciphertext survived the failed attempt');
  const row = fx.customProviderRow();
  assert.equal(row.runtimes.includes(SYNTHETIC_HEADER), false, 'the successful load scrubbed the plaintext');

  // A later stable read still answers with the encrypted header and leaves the row scrubbed.
  const providers = await fx.config.publicViews();
  const provider = providers.find(entry => entry.id === 'header-fixture');
  assert.ok(provider, 'the provider is still visible after the migration');
  assert.equal(
    JSON.parse(fx.credentials.read(headerKey)).Authorization,
    SYNTHETIC_HEADER,
    'a later stable read leaves the ciphertext intact',
  );
  assert.equal(fx.customProviderRow().runtimes.includes(SYNTHETIC_HEADER), false, 'plaintext stays scrubbed');
});

test('a provider deleted while the migration waits is not republished or re-encrypted', { timeout: TEST_TIMEOUT_MS }, async t => {
  const fx = await createHeaderFixture(t);
  const headerKey = 'owner_' + dataOwnerStorageKey(OWNER) + '_' + customProviderHeaderStorageKey('header-fixture', 'pi');
  const originalPrepare = fx.opened.db.prepare.bind(fx.opened.db);
  let providerSelects = 0;
  let deleted = false;
  fx.opened.db.prepare = sql => {
    const statement = originalPrepare(sql);
    if (!deleted && /^\s*select/i.test(sql) && sql.includes('"custom_providers"')) {
      providerSelects += 1;
      // The second enumeration is the in-critical-section re-read: the row is gone by then.
      if (providerSelects === 2) {
        deleted = true;
        originalPrepare('DELETE FROM custom_providers WHERE id = ?').run('header-fixture');
      }
    }
    return statement;
  };

  const providers = await fx.config.publicViews();
  assert.equal(deleted, true, 'the critical-section re-read ran');
  assert.equal(
    providers.some(entry => entry.id === 'header-fixture'), false,
    'the deleted provider was not republished into this catalog answer',
  );
  assert.equal(fx.credentials.read(headerKey), null, 'no ciphertext was written for the deleted provider');
  assert.equal(
    fx.opened.db.prepare('SELECT COUNT(*) AS n FROM custom_providers WHERE id = ?').get('header-fixture').n,
    0,
    'the row stayed deleted',
  );
});
