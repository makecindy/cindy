import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  commitVolatileAppSession,
  LOCAL_DATA_OWNER_ID,
  ownerScopedUserDataPath,
} from '../../desktop/src/main/appSessionState.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { configureGhostSnapshotProcess } from '../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { createGhostKvStore } from '../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import { installedGhostStoragePart } from '../../desktop/src/shared/pluginIdentity.ts';
import { handoffDirectory } from '../../desktop/src/main/cindy-brain/handoffFolder.ts';
import { createHostIpcProxy } from '../../desktop/src/main/host-ipc-proxy.ts';
import { createHostGhostManager } from './plugins-installed.ts';
import { createSnapshotProcess } from './snapshot-process.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createHostGhostsIpcService } from './plugins/ghosts-ipc-service.ts';
import { createHostPluginRuntime } from './plugins/runtime.ts';
import {
  HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.ts';
import { createHostIpcRoute } from './ipc-route.mjs';
import { ghostsIpcBindings } from './ipc-bindings/ghosts.ts';
import { createHostServer } from './server.mjs';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');
const holdMessage = 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture profile in use';

async function tree(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { out.push(`dir:${rel}`); await walk(full, rel); }
      else if (entry.isFile()) {
        out.push(`file:${rel}:${createHash('sha256').update(await fs.readFile(full)).digest('hex')}`);
      } else out.push(`other:${rel}`);
    }
  };
  await walk(root, '');
  return out;
}

function log() {
  return { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
}

test('held mirror and composer reads never rebuild the plugin instance registry', { timeout: 60_000 }, async (t) => {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ghost-mirror-readonly-')));
  cleanup.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const ownerId = LOCAL_DATA_OWNER_ID;

  let runtime;
  const manager = createHostGhostManager({
    userDataDir: profile,
    ownerId,
    onUninstallSourceState: async () => true,
  });
  cleanup.after(() => manager.disposeNotificationIndex());

  const zip = new JSZip();
  zip.file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'mirror-fixture',
    name: 'Mirror fixture', kind: 'chip', version: '1.0.0', entry: 'main.js',
    locales: { en: 'locales/en.json', 'zh-CN': 'locales/zh-CN.json', 'zh-TW': 'locales/zh-TW.json' },
    settingsHtml: 'settings.html',
    setup: { requires: [{ anyOf: [{ kv: 'instance', label: 'GitLab instance' }] }] },
    subscribe: { hooks: ['will-start-task'] },
    models: { types: ['route'] },
    routineEvents: { events: [{ type: 'issue.created', name: 'Issue Created', fields: ['id'] }] },
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
    mcpApps: { ui: {
      resources: [{ uri: 'ui://mirror-fixture/main', file: 'ui.html' }],
      tools: { echo: { resourceUri: 'ui://mirror-fixture/main' } },
    } },
  }));
  zip.file('main.js', 'export {};');
  zip.file('ui.html', '<!doctype html><title>Fixture</title>');
  zip.file('settings.html', '<p>Fixture settings</p>');
  zip.file('locales/en.json', JSON.stringify({ name: 'Mirror fixture' }));
  zip.file('locales/zh-CN.json', JSON.stringify({ name: '插件名称', setup: { kv: { instance: { label: 'GitLab 实例' } } } }));
  zip.file('locales/zh-TW.json', JSON.stringify({ name: '外掛名稱' }));
  const archive = path.join(profile, 'mirror.cindy');
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archive, { namespace: null, approvedControlPoints: ['will-start-task'] });
  assert.ok(installed.ghost, JSON.stringify(installed));
  const instanceKey = installedGhostStoragePart(installed.ghost);

  let held = false;
  const secrets = new Map();
  runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log: log(), isProfileHeld: () => held,
    credentials: { read: key => secrets.get(key) ?? null, write: (key, value) => secrets.set(key, value),
      remove: key => secrets.delete(key) },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    onPluginStopped: () => {},
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  createGhostKvStore({ getRootDir: () => runtime.root('ghost-published-models'), log: log() }).write(instanceKey, {
    models: [{
      id: 'fixture-model',
      name: 'Fixture model',
      description: 'Fixture description',
      locales: {
        'zh-CN': { name: '合成模型', description: '合成模型描述' },
        'zh-TW': { name: '合成模型（繁體）', description: '合成模型說明' },
      },
      target: { type: 'route' },
    }],
  });
  held = true;
  runtime.pauseForDesktop(holdMessage);

  const seedDir = path.join(profile, 'builtin-ghosts', 'official', 'mirror-seed');
  await fs.mkdir(seedDir, { recursive: true });
  await fs.writeFile(path.join(seedDir, 'ghost.json'), JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'mirror-seed', name: 'Mirror seed',
    kind: 'chip', version: '1.0.0', entry: 'main.js',
  }));
  const provisioningDir = runtime.root('cindy-brain');
  await fs.mkdir(provisioningDir, { recursive: true });
  await fs.writeFile(path.join(provisioningDir, '.builtin-provisioning.json'),
    JSON.stringify({ removed: ['mirror-seed'], seeded: [] }));

  const service = createHostGhostsIpcService({
    getPlugins: () => runtime,
    getOwnerId: () => ownerId,
    getProvisionIdentity: () => null,
    getBuiltinGhostsDir: () => path.join(profile, 'builtin-ghosts'),
    getAuxiliaryModelLabel: () => null,
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: owner => owner.dataOwnerId === ownerId && owner.ownerGeneration === getActiveDataOwnerPushStamp().ownerGeneration,
  });

  const registryFile = path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json');
  const ipcRoute = createHostIpcRoute({
    instanceId: 'held-ghosts',
    entries: HOST_IPC_FAMILIES.ghosts,
    bindings: ghostsIpcBindings({ getGhostsIpcService: () => service }),
    unsupported: ['ghosts:task-archive-status'],
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => assert.fail('read crossed the write gate'),
  });
  const channel = 'ghosts:handoff-folder';
  const folder = path.join(runtime.handoff.currentRoot(), instanceKey);
  await fs.mkdir(folder, { recursive: true });
  const folderIdentity = handoffDirectory(runtime.handoff.currentRoot(), instanceKey).identity;
  const locate = (identity, trustedNativeClient = true, document = 'detail') => ipcRoute.handle({
    caller: 'local-api:window', trustedNativeClient, channel,
    headers: { 'x-cindy-host-instance': 'held-ghosts', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)),
      ...(document ? { 'x-cindy-ipc-document': document } : {}) },
    body: { args: [instanceKey, instanceKey, identity], owner: getActiveDataOwnerPushStamp() },
  });
  const beforeFolder = await tree(profile);
  assert.deepEqual((await locate(folderIdentity)).body, { ok: true, result: folder });
  assert.deepEqual((await locate('foreign-root')).body, { ok: true, result: null });
  assert.deepEqual((await locate(folderIdentity, true, '')).body, { ok: true, result: null });
  assert.equal((await locate(folderIdentity, false)).status, 403);
  assert.deepEqual(await tree(profile), beforeFolder);

  const server = createHostServer({ token: 'test-local', instanceId: 'held-ghosts',
    probe: () => ({}), ipcRoute, isOwnerReady: () => true, profileHold: () => holdMessage });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = async (channel, args, extraHeaders) => fetch(
    `${baseUrl}${hostIpcPath(channel)}`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer test-local', 'content-type': 'application/json',
        'x-cindy-host-instance': 'held-ghosts', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)), ...extraHeaders },
      body: JSON.stringify({ args, owner: getActiveDataOwnerPushStamp() }),
    },
  );
  let uiLocale = 'zh-CN';
  const proxy = createHostIpcProxy({
    baseUrl, token: 'test-local', instanceId: 'held-ghosts',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    readUiLocale: () => uiLocale,
    applyAuthState: () => assert.fail('unexpected auth refresh'),
  });
  const validRegistry = await fs.readFile(registryFile);
  const scan = t.mock.method(manager, 'listReadOnly');
  const reads = [
    ['ghosts:models:list', [], 200],
    ['ghosts:event-sources', [], 200],
    ['ghosts:control-points:candidates', ['will-start-task'], 200],
    ['ghosts:control-points:get', [instanceKey], 200],
    ['ghosts:ui-prompts', [], 200],
    ['ghosts:readme', [instanceKey], 200],
    ['ghosts:setup-status', [instanceKey], 200],
    ['ghosts:file-opener:get', [instanceKey], 200],
    ['ghosts:file-opener:get:v2', [instanceKey], 200],
    ['ghosts:readme', ['unknown-plugin'], 200],
    ['ghosts:setup-status', ['unknown-plugin'], 404],
    ['ghosts:file-opener:get', ['unknown-plugin'], 200],
  ];
  for (const [state, contents] of [['valid', validRegistry], ['missing', null], ['corrupt', '{ not json']]) {
    uiLocale = 'zh-CN';
    if (contents === null) await fs.rm(registryFile);
    else await fs.writeFile(registryFile, contents);
    const bytes = await tree(profile);
    assert.deepEqual(await proxy.invoke(findHostIpcEntry('ghosts:file-opener:get:v2'), ['unknown-plugin']),
      { declared: false, enabled: false, automatic: false });
    for (const [channel, args, status] of reads) {
      scan.mock.resetCalls();
      const response = await call(channel, args);
      const body = await response.json();
      assert.equal(response.status, status, `${state} ${channel} ${JSON.stringify(body)}`);
      if (channel === 'ghosts:control-points:get') assert.equal(scan.mock.callCount(), 1);
      assert.deepEqual(await tree(profile), bytes, `${state} ${channel} changed held profile`);
    }
    for (const [channel, args] of [
      ['ghosts:ui-prompts', []],
      ['ghosts:control-points:candidates', ['will-start-task']],
      ['ghosts:event-sources', []],
    ]) {
      scan.mock.resetCalls();
      const localized = await proxy.invoke(findHostIpcEntry(channel), args);
      assert.deepEqual(localized.map(entry => entry.name), ['插件名称'], channel);
      assert.equal(scan.mock.callCount(), 1);
      for (const headers of [
        {},
        { 'accept-language': 'zh-CN, en;q=0.8' },
        { 'accept-language': 'zh-CN', origin: baseUrl },
      ]) {
        const response = await call(channel, args, headers);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(body.result, localized.map(entry => ({ ...entry, name: 'Mirror fixture' })));
      }
      assert.deepEqual(await tree(profile), bytes, `${state} ${channel} localization changed held profile`);
    }
    const setupEntry = findHostIpcEntry('ghosts:setup-status');
    const setupResult = (label) => ({
      ready: false, missingGroups: [[{ ref: 'kv:instance', kind: 'kv', label }]], reauth: [],
    });
    assert.deepEqual(await proxy.invoke(setupEntry, [instanceKey]), setupResult('GitLab 实例'));
    for (const headers of [{}, { 'accept-language': 'zh-CN', origin: baseUrl }]) {
      const response = await call(setupEntry.channel, [instanceKey], headers);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).result, setupResult('GitLab instance'));
    }
    assert.deepEqual(await tree(profile), bytes, `${state} setup label localization changed held profile`);
    const modelEntry = findHostIpcEntry('ghosts:models:list');
    for (const [preference, pluginName, name, description] of [
      ['zh-CN', '插件名称', '合成模型', '合成模型描述'],
      ['zh-TW', '外掛名稱', '合成模型（繁體）', '合成模型說明'],
      ['zh-Hans-x-lzh', '插件名称', '合成模型', '合成模型描述'],
      ['zh-Hant-x-lzh', '外掛名稱', '合成模型（繁體）', '合成模型說明'],
    ]) {
      uiLocale = preference;
      scan.mock.resetCalls();
      assert.deepEqual(await proxy.invoke(modelEntry, []), [{
        pluginId: instanceKey, pluginName, id: 'fixture-model', name, description,
      }], preference);
      assert.equal(scan.mock.callCount(), 1);
    }
    for (const headers of [{}, { 'accept-language': 'zh-CN', origin: baseUrl }]) {
      const response = await call(modelEntry.channel, [], headers);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).result, [{
        pluginId: instanceKey, pluginName: 'Mirror fixture', id: 'fixture-model',
        name: 'Fixture model', description: 'Fixture description',
      }]);
    }
    assert.deepEqual(await tree(profile), bytes);
  }

  await fs.rm(registryFile, { force: true });
  await assert.rejects(fs.access(registryFile));
  const before = await tree(profile);

  const mirrors = service.readMirrorsSnapshot();
  const composer = service.listComposerGhosts();

  assert.deepEqual(mirrors.recommendations.sources.map(source => source.ghostId), [instanceKey]);
  assert.deepEqual(composer.map(entry => entry.manifest.id), ['mirror-fixture']);
  assert.deepEqual(
    service.listComposerGhosts().map(entry => entry.instanceKey),
    [instanceKey],
  );
  assert.deepEqual(mirrors.builtinStatus.restorable.map(ghost => ghost.id), ['mirror-seed'],
    'an uninstalled built-in stays restorable through the read-only roster');
  await assert.rejects(fs.access(registryFile), 'the mirror reads must not rebuild plugin-instances.v2.json');
  assert.deepEqual(await tree(profile), before, 'held reads leave the profile byte-identical');

  await fs.writeFile(registryFile, '{ not json', 'utf8');
  const beforeCorrupt = await tree(profile);
  const corruptMirrors = service.readMirrorsSnapshot();
  assert.deepEqual(corruptMirrors.builtinStatus.restorable.map(ghost => ghost.id), ['mirror-seed']);
  assert.deepEqual(await tree(profile), beforeCorrupt, 'a corrupt registry is left byte-identical');

  const errandFile = ownerScopedUserDataPath('ghost-errand-prefs.json');
  const legacyFile = ownerScopedUserDataPath('ghost-cindy-prefs.json');
  const savedErrand = JSON.stringify({
    errand: { 'mirror-fixture': { providerId: 'openai', model: 'kept-model', permissionMode: 'auto' } },
    sessions: {},
  });
  await fs.writeFile(errandFile, savedErrand);
  const healthy = service.readMirrorsSnapshot();
  assert.equal(healthy.errandPrefs.ready, true);
  assert.deepEqual(healthy.errandPrefs.byGhostId['mirror-fixture'],
    { providerId: 'openai', model: 'kept-model', permissionMode: 'auto' });

  await fs.rm(errandFile);
  await fs.mkdir(errandFile);
  const unreadableBefore = await tree(profile);
  const unreadable = service.readMirrorsSnapshot();
  assert.equal(unreadable.errandPrefs.ready, false, 'an unreadable source is not an empty configuration');
  assert.deepEqual(unreadable.errandPrefs.byGhostId, {});
  assert.deepEqual(await tree(profile), unreadableBefore, 'a failed preference read writes nothing');

  await fs.rm(errandFile, { recursive: true, force: true });
  await fs.writeFile(errandFile, savedErrand);
  const recovered = service.readMirrorsSnapshot();
  assert.equal(recovered.errandPrefs.ready, true);
  assert.equal(recovered.errandPrefs.byGhostId['mirror-fixture'].model, 'kept-model');

  await fs.writeFile(legacyFile, JSON.stringify({ inflightLimits: {}, overrides: {} }));
  assert.equal(service.readMirrorsSnapshot().errandPrefs.ready, true);
  await fs.rm(legacyFile);
  await fs.mkdir(legacyFile);
  const legacyBefore = await tree(profile);
  const legacyUnreadable = service.readMirrorsSnapshot();
  assert.equal(legacyUnreadable.errandPrefs.ready, false);
  assert.deepEqual(legacyUnreadable.errandPrefs.byGhostId, {});
  assert.deepEqual(await tree(profile), legacyBefore, 'a failed legacy read writes nothing');
  await fs.rm(legacyFile, { recursive: true, force: true });
  assert.equal(service.readMirrorsSnapshot().errandPrefs.ready, true);
});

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

test('held setup-status resolves reused OAuth accounts without repairing the instance registry', { timeout: 60_000 }, async (t) => {
  const cleanup = lifoCleanup(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ghost-setup-readonly-')));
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

  const oauth = { authorizeUrl: 'https://api.example.test/auth', tokenUrl: 'https://api.example.test/token',
    scopes: ['read'], clientId: 'fixture-client' };
  const install = async (id) => {
    const zip = new JSZip();
    zip.file('ghost.json', JSON.stringify({
      schemaVersion: 3, minCindyVersion: '0.1.61', id, name: id, kind: 'chip', version: '1.0.0', entry: 'main.js',
      settingsHtml: 'settings.html',
      network: { hosts: ['api.example.test'], secrets: [{ key: 'login', label: 'Login', source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] }, oauth }] },
      tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
    }));
    zip.file('settings.html', '<p>Example</p>'); zip.file('main.js', 'export {};');
    const archive = path.join(root, `${id}.cindy`);
    await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
    const installed = await manager.install(archive, { namespace: null });
    assert.ok(installed.ghost, JSON.stringify(installed));
    return installedGhostStoragePart(installed.ghost);
  };
  const sourceKey = await install('oauth-source');
  const targetKey = await install('oauth-target');

  let held = false;
  const secrets = new Map();
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    log: log(), isProfileHeld: () => held,
    credentials: { read: key => secrets.get(key) ?? null, write: (key, value) => secrets.set(key, value),
      remove: key => secrets.delete(key) },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    onPluginStopped: () => {},
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  runtime.secret.storeGhostSecret(sourceKey, 'login-accounts', JSON.stringify({
    defaultAccountId: 'source', accounts: [{ id: 'source', label: 'Fixture', status: 'connected' }] }));
  runtime.secret.storeGhostSecret(targetKey, 'login-accounts', JSON.stringify({ defaultAccountId: 'reused', accounts: [
    { id: 'gone', reused: { instanceKey: 'missing-source', secretKey: 'login', accountId: 'source' } },
    { id: 'reused', reused: { instanceKey: sourceKey, secretKey: 'login', accountId: 'source' } },
  ] }));

  const service = createHostGhostsIpcService({
    getPlugins: () => runtime, getOwnerId: () => ownerId, getProvisionIdentity: () => null,
    getBuiltinGhostsDir: () => path.join(profile, 'builtin-ghosts'), getAuxiliaryModelLabel: () => null,
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'held-setup', entries: HOST_IPC_FAMILIES.ghosts,
    bindings: ghostsIpcBindings({ getGhostsIpcService: () => service }),
    unsupported: ['ghosts:task-archive-status'],
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => assert.fail('read crossed the write gate'),
  });
  const server = createHostServer({ token: 'test-local', instanceId: 'held-setup',
    probe: () => ({}), ipcRoute, isOwnerReady: () => true, profileHold: () => (held ? holdMessage : null) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => new Promise(resolve => server.close(resolve)));
  const setupStatus = async (id) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${hostIpcPath('ghosts:setup-status')}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-local', 'content-type': 'application/json', 'x-cindy-host-instance': 'held-setup',
        'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry('ghosts:setup-status')) },
      body: JSON.stringify({ args: [id], owner: getActiveDataOwnerPushStamp() }),
    });
    return { status: response.status, body: await response.json() };
  };

  const expected = { status: 200, body: { ok: true, result: { ready: true, missingGroups: [], reauth: [] } } };
  assert.deepEqual(await setupStatus(targetKey), expected, 'normal profile');
  const decl = { ...oauth };
  assert.deepEqual(runtime.authorization.oauth.listAccounts(targetKey, 'login', decl).map(a => [a.id, a.status]),
    [['gone', 'expired'], ['reused', 'connected']], 'fixture: one live reused account and one whose source is gone');
  const view = runtime.authorization.oauthReadOnly(runtime.readOnlyRoster());
  for (const id of [targetKey, sourceKey]) {
    for (const withDecl of [undefined, decl]) {
      assert.deepEqual(view.listAccounts(id, 'login', withDecl), runtime.authorization.oauth.listAccounts(id, 'login', withDecl));
      assert.equal(view.clientConfigured(id, 'login', withDecl), runtime.authorization.oauth.clientConfigured(id, 'login', withDecl));
    }
  }

  held = true;
  runtime.pauseForDesktop(holdMessage);
  const registryFile = path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json');
  for (const [state, contents] of [['missing', null], ['corrupt', '{ not json']]) {
    await t.test(`registry ${state}`, async () => {
      if (contents === null) await fs.rm(registryFile, { force: true });
      else await fs.writeFile(registryFile, contents);
      const files = await stamps(profile);
      const vault = JSON.stringify([...secrets]);
      const response = await setupStatus(targetKey);
      const after = await stamps(profile);
      console.log('held setup-status', state, JSON.stringify(response),
        JSON.stringify({ added: after.filter(x => !files.includes(x)), removed: files.filter(x => !after.includes(x)) }));
      assert.deepEqual(response, expected, `${state}: held result matches the normal profile`);
      assert.deepEqual(after, files, `${state}: file set, bytes and mtimes are unchanged`);
      assert.equal(JSON.stringify([...secrets]), vault, `${state}: the credential vault is unchanged`);
    });
  }
});
