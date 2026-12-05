/*
 * 测试价值
 * - 生产入口与可观察结果：真实 createHostPluginRuntime + 已批准合成 .cindy，desktopEntered/pauseForDesktop
 *   后删除 plugin-instances.v2.json，再经生产 ghosts-ipc-service 跑 /api/ghosts/mirrors 与
 *   composer-list 的两条投影。
 * - Bug／规则依据：4B-4 复审 P1——两个 hold 可读入口经 availableGhosts() 触发 GhostManager.list()，
 *   会 sync 并重写实例登记表（pluginInstanceRegistryService.sync → store.write）。
 * - 现有覆盖缺口：ghost-mirrors-routes.test.mjs 用空数组替身，覆盖不到该写点。
 * - 最小失败输入：hold 中登记表缺失时各读一次两个入口；空投影替身会让登记表重新出现。
 * - tier：进程内联调（真实 Host 插件装配 + 临时 profile；无 Electron 窗口、无 Chromium）。
 */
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
import { installedGhostStoragePart } from '../../desktop/src/shared/pluginIdentity.ts';
import { createHostGhostManager } from './plugins-installed.ts';
import { createSnapshotProcess } from './snapshot-process.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createHostGhostsIpcService } from './plugins/ghosts-ipc-service.ts';
import { createHostPluginRuntime } from './plugins/runtime.ts';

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
    tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
  }));
  zip.file('main.js', 'export {};');
  const archive = path.join(profile, 'mirror.cindy');
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archive, { namespace: null });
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
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    onPluginStopped: () => {},
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  held = true;
  runtime.pauseForDesktop(holdMessage);

  // A built-in seed plus its uninstall tombstone makes `restorable` non-empty; that
  // branch used to go through the repairing availability lookup.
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
  });

  // The registry file exists after installation; remove it while the desktop holds the
  // profile, exactly as the reviewer's reproduction did.
  const registryFile = path.join(manager.approvalStateRoot(), 'plugin-instances.v2.json');
  await fs.rm(registryFile, { force: true });
  await assert.rejects(fs.access(registryFile));
  const before = await tree(profile);

  const mirrors = service.readMirrorsSnapshot();
  const composer = service.listComposerGhosts();

  // Both projections still describe the installed plugin...
  assert.deepEqual(mirrors.recommendations.sources.map(source => source.ghostId), [instanceKey]);
  assert.deepEqual(composer.map(entry => entry.manifest.id), ['mirror-fixture']);
  assert.deepEqual(
    service.listComposerGhosts().map(entry => entry.instanceKey),
    [instanceKey],
  );
  assert.deepEqual(mirrors.builtinStatus.restorable.map(ghost => ghost.id), ['mirror-seed'],
    'an uninstalled built-in stays restorable through the read-only roster');
  // ...and neither read repaired the registry or wrote anything else.
  await assert.rejects(fs.access(registryFile), 'the mirror reads must not rebuild plugin-instances.v2.json');
  assert.deepEqual(await tree(profile), before, 'held reads leave the profile byte-identical');

  // A corrupt registry must not be quarantined or rebuilt by a held read either.
  await fs.writeFile(registryFile, '{ not json', 'utf8');
  const beforeCorrupt = await tree(profile);
  const corruptMirrors = service.readMirrorsSnapshot();
  assert.deepEqual(corruptMirrors.builtinStatus.restorable.map(ghost => ghost.id), ['mirror-seed']);
  assert.deepEqual(await tree(profile), beforeCorrupt, 'a corrupt registry is left byte-identical');

  // P1: a preference file that exists but cannot be read is not "nothing saved".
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

  // Either source failing keeps the whole slice non-authoritative, the legacy file too.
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
