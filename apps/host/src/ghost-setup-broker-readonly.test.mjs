/*
 * 测试价值
 * - 生产入口与可观察结果：真实 createHostPluginRuntime + 生产 GhostManager 安装的合成 OAuth 插件，经生产
 *   ghosts IPC 绑定与回环 HTTP 调用 ghosts:setup-status；观察返回值、profile 逐文件（集合、字节、mtime）
 *   与凭据库。
 * - Bug／规则依据：4B-5 收敛复验 P1-1／P1-2（batch4b5/cross-check-fix/review.md）。复用账号的来源声明
 *   tokenBroker 时，资格判定走 identity.brokerAuthorized：Host 缓存答不上时经 manager.list() 重建缺失的
 *   plugin-instances.v2.json、把损坏文件改名 .corrupt-<UUID>；无论缓存是否命中，市场账本的读取都会把
 *   只剩的 .bak 改回主账本、重放 pending journal 写出三份账本并删除 journal。插件基座红线：资格结论与
 *   改前一致，已装、已批准、已启用的插件照旧可用。
 * - 现有覆盖缺口：ghost-mirrors-readonly.test.mjs 的复用来源不声明 tokenBroker，走不到资格判定。
 * - 最小失败输入：hold 中，由另一个 manager（桌面写入方）装入的 broker 来源被目标复用，调一次
 *   setup-status；分别令登记表缺失／损坏（Host 缓存未命中），或账本只剩 .bak／留有有效 pending（缓存命中）。
 * - tier：进程内联调（真实 Host 插件装配 + 临时 profile；无 Electron 窗口、无 Chromium、无网络）。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID,
} from '../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { configureGhostSnapshotProcess } from '../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { installedGhostStoragePart } from '../../desktop/src/shared/pluginIdentity.ts';
import { createHostGhostManager } from './plugins-installed.ts';
import { createSnapshotProcess } from './snapshot-process.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createHostGhostsIpcService } from './plugins/ghosts-ipc-service.ts';
import { createHostPluginRuntime } from './plugins/runtime.ts';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from './ipc-route.mjs';
import { ghostsIpcBindings } from './ipc-bindings/ghosts.ts';
import { createHostServer } from './server.mjs';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');
const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture profile in use';
const ORG = 'acme';
const user = {
  id: 'synthetic-user', name: 'Synthetic', avatar: null, email: null, defaultModel: '', defaultEffort: '',
  membershipKind: 'org', membershipRole: 'member', orgId: 'synthetic-org', orgName: 'Synthetic Org', orgSlug: ORG,
  orgLogoUrl: null,
};
const oauth = { authorizeUrl: 'https://api.example.test/auth', tokenUrl: 'https://api.example.test/token',
  scopes: ['read'], clientId: 'fixture-client', redirectPort: 43_117 };
const READY = { status: 200, body: { ok: true, result: { ready: true, missingGroups: [], reauth: [] } } };

function log() {
  return { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
}

/** Every entry under root: kind, bytes and mtime. */
async function stamps(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = await fs.lstat(full);
      if (entry.isDirectory()) { out.push(`dir:${rel}`); await walk(full, rel); }
      else out.push(`file:${rel}:${stat.mtimeMs}:${createHash('sha256').update(await fs.readFile(full)).digest('hex')}`);
    }
  };
  await walk(root, '');
  return out;
}

async function archive(root, id, decl) {
  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js',
    settingsHtml: 'settings.html',
    network: { hosts: ['api.example.test'], secrets: [{ key: 'login', label: 'Login', source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] }, oauth: decl }] },
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
  }));
  zip.file('settings.html', '<p>Example</p>'); zip.file('main.js', 'export {};');
  const file = path.join(root, `${id}.cindy`);
  await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  return file;
}

/**
 * A Host runtime that started with only the target installed; a second manager on the same
 * profile (the desktop) then installs the broker source as an organization Forge self-test, so
 * the Host's registry cache cannot answer for it.
 */
async function fixture(t) {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ghost-broker-readonly-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const ownerId = LOCAL_DATA_OWNER_ID;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, onUninstallSourceState: async () => true });
  cleanup.after(() => manager.disposeNotificationIndex());
  const installed = await manager.install(await archive(root, 'broker-target', oauth), { namespace: null });
  assert.ok(installed.ghost, JSON.stringify(installed));
  const targetKey = installedGhostStoragePart(installed.ghost);

  let held = false;
  const secrets = new Map();
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log: log(), isProfileHeld: () => held, getUser: () => user,
    credentials: { read: key => secrets.get(key) ?? null, write: (key, value) => secrets.set(key, value),
      remove: key => secrets.delete(key) },
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    onPluginStopped: () => {},
    publish: () => {},
  });
  cleanup.after(() => runtime.close());

  const desktop = createHostGhostManager({ userDataDir: profile, ownerId, onUninstallSourceState: async () => true });
  cleanup.after(() => desktop.disposeNotificationIndex());
  const source = await desktop.install(await archive(root, 'broker-source', { ...oauth, tokenBroker: 'example' }),
    { namespace: ORG, installOrigin: 'agent-forge' });
  assert.ok(source.ghost, JSON.stringify(source));
  const sourceKey = installedGhostStoragePart(source.ghost);
  assert.equal(manager.findInstalledInstance(sourceKey), undefined, 'fixture: the Host cache cannot answer for the source');

  runtime.secret.storeGhostSecret(sourceKey, 'login-accounts', JSON.stringify({
    defaultAccountId: 'source', accounts: [{ id: 'source', label: 'Fixture', status: 'connected' }] }));
  runtime.secret.storeGhostSecret(targetKey, 'login-accounts', JSON.stringify({ defaultAccountId: 'reused', accounts: [
    { id: 'reused', reused: { instanceKey: sourceKey, secretKey: 'login', accountId: 'source' } },
  ] }));

  const service = createHostGhostsIpcService({
    getPlugins: () => runtime, getOwnerId: () => ownerId, getProvisionIdentity: () => null,
    getBuiltinGhostsDir: () => path.join(profile, 'builtin-ghosts'), getAuxiliaryModelLabel: () => null,
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'held-broker', entries: HOST_IPC_FAMILIES.ghosts,
    bindings: ghostsIpcBindings({ getGhostsIpcService: () => service }),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => assert.fail('read crossed the write gate'),
  });
  const server = createHostServer({ token: 'test-local', instanceId: 'held-broker',
    probe: () => ({}), ipcRoute, isOwnerReady: () => true, profileHold: () => (held ? holdMessage : null) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => new Promise(resolve => server.close(resolve)));
  const setupStatus = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${hostIpcPath('ghosts:setup-status')}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-local', 'content-type': 'application/json', 'x-cindy-host-instance': 'held-broker',
        'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry('ghosts:setup-status')) },
      body: JSON.stringify({ args: [targetKey], owner: getActiveDataOwnerPushStamp() }),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    profile, runtime, manager, secrets, targetKey, sourceKey, setupStatus,
    registryFile: path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json'),
    ledgerDir: ownerScopedPath(profile, ownerId, 'plugin-market'),
    hold: () => { held = true; runtime.pauseForDesktop(holdMessage); },
  };
}

/** One held setup-status: the answer, and nothing under the profile or in the vault changed. */
async function heldRead(f, label) {
  const files = await stamps(f.profile);
  const vault = JSON.stringify([...f.secrets]);
  const response = await f.setupStatus();
  const after = await stamps(f.profile);
  const changed = { added: after.filter(x => !files.includes(x)), removed: files.filter(x => !after.includes(x)) };
  console.log('held broker setup-status', label, JSON.stringify(response), JSON.stringify(changed));
  assert.deepEqual(changed, { added: [], removed: [] }, `${label}: file set, bytes and mtimes are unchanged`);
  assert.equal(JSON.stringify([...f.secrets]), vault, `${label}: the credential vault is unchanged`);
  return response;
}

const ledger = (installations = {}, extra = {}) =>
  JSON.stringify({ schemaVersion: 1, installations, ...extra }, null, 2) + '\n';

for (const [state, contents] of [['missing', null], ['corrupt', '{ not json']]) {
  test(`held setup-status: a broker source the Host cache misses, registry ${state}`, { timeout: 60_000 }, async t => {
    const f = await fixture(t);
    // No unheld read first: it would list through the repairing path and fill the Host cache.
    f.hold();
    if (contents === null) await fs.rm(f.registryFile, { force: true });
    else await fs.writeFile(f.registryFile, contents);
    assert.equal(f.manager.findInstalledInstance(f.sourceKey), undefined, 'the Host cache still misses the source');
    const response = await heldRead(f, `registry ${state}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    // The same conclusion as the repairing path after its rebuild (the ledger cases check it unheld).
    assert.deepEqual(response, READY, `registry ${state}: the eligible broker source still counts`);
  });
}

test('held setup-status: a cached broker source with only the ledger backup left', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.setupStatus(), READY, 'normal profile');
  // The Host now knows the source (one repairing read while not held).
  await f.manager.list();
  assert.ok(f.manager.findInstalledInstance(f.sourceKey), 'fixture: the Host cache answers for the source');
  await fs.mkdir(f.ledgerDir, { recursive: true });
  await fs.rm(path.join(f.ledgerDir, 'ledger.v1.json'), { force: true });
  await fs.writeFile(path.join(f.ledgerDir, 'ledger.v1.json.bak'), ledger({}, { defaultInstallOptOuts: {} }));
  f.hold();
  assert.deepEqual(await heldRead(f, 'ledger .bak only'), READY);
});

test('held setup-status: a cached broker source with a pending ledger journal', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.setupStatus(), READY, 'normal profile');
  await f.manager.list();
  assert.ok(f.manager.findInstalledInstance(f.sourceKey), 'fixture: the Host cache answers for the source');
  await fs.mkdir(f.ledgerDir, { recursive: true });
  await fs.writeFile(path.join(f.ledgerDir, 'ledger.v1.pending.json'), JSON.stringify({ schemaVersion: 1, targets: {
    namespaced: ledger(), custom: ledger(), main: ledger({}, { defaultInstallOptOuts: {} }),
  } }, null, 2) + '\n');
  f.hold();
  assert.deepEqual(await heldRead(f, 'pending journal'), READY);

  // A journal that cannot be read is no market evidence. An explicit Forge self-test does not
  // depend on the ledger (ghostFirstPartyFacts.ts), so the repairing read concludes the same; the
  // point here is that nothing is replayed, renamed or removed.
  await fs.writeFile(path.join(f.ledgerDir, 'ledger.v1.pending.json'), '{ not json');
  assert.deepEqual(await heldRead(f, 'pending journal unreadable'), READY);
});

test('read-only broker view answers as the repairing view on a healthy profile, enabled and disabled', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const decl = { ...oauth };
  const compare = (label) => {
    const view = f.runtime.authorization.oauthReadOnly(f.runtime.readOnlyRoster());
    for (const id of [f.targetKey, f.sourceKey]) {
      for (const withDecl of [undefined, decl, { ...oauth, tokenBroker: 'example' }]) {
        assert.deepEqual(view.listAccounts(id, 'login', withDecl), f.runtime.authorization.oauth.listAccounts(id, 'login', withDecl),
          `${label}: accounts of ${id}`);
        assert.equal(view.clientConfigured(id, 'login', withDecl), f.runtime.authorization.oauth.clientConfigured(id, 'login', withDecl),
          `${label}: clientConfigured of ${id}`);
      }
    }
  };
  compare('enabled');
  assert.deepEqual(f.runtime.authorization.oauth.listAccounts(f.targetKey, 'login', decl).map(a => [a.id, a.status]),
    [['reused', 'connected']], 'fixture: the reused broker account resolves');
  assert.deepEqual(await f.setupStatus(), READY);
  await f.runtime.setEnabled(f.sourceKey, false);
  assert.equal(f.runtime.getGhost(f.sourceKey)?.enabled, false, 'fixture: the source is disabled');
  compare('source disabled');
  const disabled = await f.setupStatus();
  assert.equal(disabled.body.result.ready, false, 'a disabled source no longer lends its account');
  f.hold();
  assert.deepEqual(await heldRead(f, 'source disabled'), disabled, 'held: the same answer as unheld');
});

/*
 * The scope that runs the registry readers over the roster's projection. A manager whose registry
 * cache is cold reconciles (writes) the registry on its first registry read; inside readFacts the
 * same readers answer from the projection and write nothing.
 */
test('the read-only roster scope answers registry readers without reconciling the registry', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await fs.rm(f.registryFile, { force: true });
  const cold = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID,
    onUninstallSourceState: async () => true });
  t.after(() => cold.disposeNotificationIndex());
  const facts = (manager) => [manager.readNamespaceState(f.sourceKey), manager.readDeliveryNamespace(f.sourceKey),
    manager.readEffectiveInstallOrigin(f.sourceKey), manager.isPendingLegacyNamespace(f.sourceKey),
    manager.approvedInstallEvidence(f.sourceKey)?.packageSha256 ?? null];
  const before = await stamps(f.profile);
  const roster = cold.readOnlyRoster();
  const scoped = roster.readFacts(() => facts(cold));
  assert.deepEqual(await stamps(f.profile), before, 'inside the scope nothing is written');
  assert.equal(scoped[1], ORG, 'the projection carries the source namespace');
  // Control: the same readers outside the scope reconcile the registry, and agree with the scope.
  assert.deepEqual(facts(cold), scoped);
  await fs.access(f.registryFile);
});
