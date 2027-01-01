import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { recordBuiltinTombstone, readBuiltinTombstones } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { pluginLifecycleEnvironment } from './wiring/plugins.js';

const owner = 'plugins-mount-user';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
const manifest = (id: string) => ({ schemaVersion: 3, minCindyVersion: '0.1.61', id, name: 'Mount test',
  kind: 'chip', version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });

async function fixture(t: TestContext, options: { withHandoverLease?: boolean } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugins-mount-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const occupancy = options.withHandoverLease === false
    ? null
    : await acquireHostAdmission(profile, { async verifyRetirement(root) { assert.equal(root, profile); }, async fenceDatabases() {} }, true);
  if (occupancy) cleanup.after(occupancy.release);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  commitVolatileAppSession('cloud', owner, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const layout = { ...hostRuntimeLayout(), builtinGhostsDir: path.join(profile, 'seeds') };
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: owner, trustedSeedRoots: [path.join(layout.builtinGhostsDir, 'official')] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: owner, manager, log,
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: { read: () => null, write() {}, remove: () => true }, getLoginEmail: () => null, getUser: () => null,
    getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  cleanup.after(() => runtime.close());
  const state = { hold: 0, runtime: runtime as typeof runtime | null };
  const admission = { readOwnerStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => state.hold,
    isOwnerBoundaryPending: () => false, assertWritable() {} };
  const ctx = testAssemblyContext({ profileDir: profile, admission: occupancy?.admission ?? null, localDbAdmission: admission,
    pluginLifecycleEnvironment: pluginLifecycleEnvironment({ get plugins() { return state.runtime; }, layout,
      hostLog: log, account: { authenticated: false, realm: null }, accountUser: null }),
  });
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'plugins-mount')!;
  const bindings = assembleHostFamilies([family], ctx)['plugins-mount']!;
  const entries = HOST_IPC_FAMILIES['plugins-mount'];
  const mismatches: unknown[] = [];
  const route = createHostIpcRoute({ instanceId: 'm4', entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: admission.assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event); },
  });
  cleanup.after(() => assert.deepEqual(mismatches, []));
  const call = (channel: string, args: unknown[], overrides = {}) => route.handle({
    caller: 'local-api:m4', trustedNativeClient: true, channel, body: { args, owner: getActiveDataOwnerPushStamp() },
    headers: { 'x-cindy-host-instance': 'm4', 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel)!) }, ...overrides,
  });
  const file = runtime.root('plugin-market', 'sources.v1.json');
  const store = new MarketSourceStore(file);
  const seedSource = () => store.add({ name: 'fixture', source: { type: 'local', path: profile },
    addedAt: '2026-01-01', lastRevision: null, lastSyncedAt: null });
  return { call, route, manager, runtime, state, layout, profile, file, store, seedSource, occupancy, cleanup };
}

test('the nine native routes resolve through the production family and preserve the recovery wire shape', async t => {
  const f = await fixture(t);
  assert.equal(f.route.manifest().entries.length, 9);
  assert.equal((await f.call('ghosts:legacy-recovery-status', [], { trustedNativeClient: false })).status, 403);
  for (const key of ['ghosts:legacy-recovery-status', 'ghosts:retry-legacy-recovery']) {
    assert.deepEqual((await f.call(key, [])).body, { ok: true, result: { state: 'none', legacyPluginCount: 0, canRetry: false } });
  }
  const id = 'sample-builtin';
  const seed = path.join(f.layout.builtinGhostsDir, 'official', id);
  await fs.mkdir(seed, { recursive: true });
  await fs.writeFile(path.join(seed, 'ghost.json'), JSON.stringify(manifest(id)));
  await fs.writeFile(path.join(seed, 'main.js'), '');
  await fs.mkdir(f.runtime.root('cindy-brain'), { recursive: true });
  recordBuiltinTombstone(f.runtime.root('cindy-brain'), id);
  assert.equal((await f.call('ghosts:restore-builtin', [id])).status, 200);
  assert.deepEqual(readBuiltinTombstones(f.runtime.root('cindy-brain')), []);
  assert.equal(f.manager.listReadOnly().find(g => g.manifest.id === id)?.approval.state, 'approved');
});

for (const loss of ['hold', 'lease', 'caller', 'owner', 'runtime'] as const) {
  test('queued source removal preserves original bytes after loss of ' + loss, async t => {
    const f = await fixture(t);
    f.seedSource();
    const bytes = await fs.readFile(f.file);
    const gate = Promise.withResolvers<void>();
    const held = withGhostInstallLock('plugin-market:sources:' + f.runtime.root('plugin-market'), () => gate.promise);
    let valid = true;
    const pending = f.call('plugin-market:remove-source', ['fixture'], { assertCallerAuthorized() { assert.ok(valid); } });
    if (loss === 'hold') f.state.hold++;
    if (loss === 'lease') f.occupancy!.release();
    if (loss === 'caller') valid = false;
    if (loss === 'owner') { commitVolatileAppSession('cloud', 'second', true); commitVolatileAppSession('cloud', owner, true); }
    if (loss === 'runtime') f.state.runtime = null;
    gate.resolve();
    await held;
    assert.deepEqual(await fs.readFile(f.file), bytes);
    const reply = await pending;
    assert.equal(reply.body.ok, false);
    if (loss === 'lease') {
      assert.equal(reply.status, 409);
      assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
      assert.match(reply.body.error.message, /HANDOVER_UNVERIFIED/);
      const postRelease = await f.call('ghosts:legacy-recovery-status', []);
      assert.equal(postRelease.status, 409);
      assert.equal(postRelease.body.ok, false);
      assert.equal(postRelease.body.error.code, 'PRECONDITION_FAILED');
      assert.match(postRelease.body.error.message, /HANDOVER_UNVERIFIED/);
    }
    assert.deepEqual(await fs.readFile(f.file), bytes, 'original source must survive dequeue');
  });
}

test('a committed removal with a lost reply produces RESULT_UNKNOWN and is never posted twice', async t => {
  const f = await fixture(t);
  f.seedSource();
  const entry = findHostIpcEntry('plugin-market:remove-source')!;
  let posts = 0;
  const proxy = createHostIpcProxy({ baseUrl: 'http://localhost.invalid', instanceId: 'm4', token: 'fixture',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {},
    fetch: async (url, init) => {
      if (String(url).endsWith('/control/ipc-manifest')) return Response.json(f.route.manifest());
      posts++;
      const res = await f.call(entry.channel, [], { body: JSON.parse(String(init?.body)), headers: init?.headers });
      assert.deepEqual(res.body, { ok: true, result: { ok: true } });
      throw new Error('connection lost after persistence');
    },
  });
  await assert.rejects(proxy.invoke(entry, ['fixture']), /RESULT_UNKNOWN/);
  assert.equal(posts, 1);
  assert.equal(f.store.get('fixture', { repair: false }), null);
});

test('add and refresh return the checked out source and remove it under the same owner', async t => {
  const f = await fixture(t);
  const repo = path.join(f.profile, 'repo');
  await fs.mkdir(path.join(repo, '.claude-plugin'), { recursive: true });
  await fs.writeFile(path.join(repo, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'sample-market', plugins: [] }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'source fixture');
  const url = 'https://fixture.invalid/team/source.git';
  const config = path.join(f.profile, 'gitconfig');
  git('config', '--file', config, 'url.' + repo + '.insteadOf', url);
  const previous = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL };
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  assert.equal((await f.call('plugin-market:add-source', [{ source: repo }])).body.ok, false);
  const added = await f.call('plugin-market:add-source', [{ source: url }]);
  assert.equal(added.body.ok, true, JSON.stringify(added.body));
  const name = 'sample-market';
  assert.equal(f.store.get(name)?.lastRevision, git('rev-parse', 'HEAD').toString().trim());
  const refreshed = await f.call('plugin-market:refresh-source', [name]);
  assert.equal(refreshed.body.ok, true, JSON.stringify(refreshed.body));
  assert.equal((await f.call('plugin-market:remove-source', [name])).status, 200);
  assert.equal(f.store.get(name), null);
});

test('a folder picked in the window becomes a local source, and a replaced or untrusted folder is refused', async t => {
  const f = await fixture(t);
  const folder = path.join(f.profile, 'picked');
  await fs.mkdir(path.join(folder, '.claude-plugin'), { recursive: true });
  await fs.writeFile(path.join(folder, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'picked-market', plugins: [] }));
  const { dev, ino } = await fs.stat(folder, { bigint: true });
  const picked = { path: folder, dev: String(dev), ino: String(ino) };
  const channel = 'plugin-market:pick-local-source';
  assert.equal((await f.call(channel, [picked], { trustedNativeClient: false })).status, 403);
  await fs.rename(folder, folder + '-moved');
  await fs.cp(folder + '-moved', folder, { recursive: true });
  const replaced = await f.call(channel, [picked]);
  assert.equal(replaced.body.error?.code, 'PRECONDITION_FAILED', JSON.stringify(replaced.body));
  assert.equal(f.store.get('picked-market', { repair: false }), null);
  await fs.rm(folder, { recursive: true });
  await fs.rename(folder + '-moved', folder);
  const added = await f.call(channel, [picked]);
  assert.equal(added.body.ok, true, JSON.stringify(added.body));
  assert.deepEqual([added.body.result.name, f.store.get('picked-market')?.source], ['picked-market', { type: 'local', path: folder }]);
});

for (const channel of ['ghosts:uninstall', 'plugin-market:uninstall']) {
  test(channel + ' binds the approved package and commits its market removal once', async t => {
    const f = await fixture(t);
    const db = await openOwnerDatabase({ userDataDir: f.profile, ownerId: owner, isPackaged: false,
      drizzleDir: f.layout.drizzleDir, sqliteVecExtPath: f.layout.sqliteVecPath });
    const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle });
    setCurrentDbClient(client, owner);
    f.cleanup.after(() => { clearCurrentDbClient(client); db.db.close(); });
    const file = await writeTestCindyPackage(path.join(f.profile, 'fixture.cindy'), manifest('mount-chip'), { 'main.js': '' });
    const installed = await f.manager.install(file, { namespace: null, uiCapabilityApproved: true });
    assert.ok('ghost' in installed);
    const g = installed.ghost;
    const storage = installedGhostStoragePart(g);
    const sha256 = f.manager.approvedInstallEvidence(storage)?.packageSha256;
    assert.ok(sha256);
    const pluginId = 'c' + 'f'.repeat(24);
    const ledgerPath = f.runtime.root('plugin-market', 'ledger.v1.json');
    const ledger = new PluginMarketLedger(ledgerPath);
    const id = g.manifest.id;
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    await fs.writeFile(ledgerPath, JSON.stringify({ schemaVersion: 1, installations: { [id]: { ghostId: id,
      pluginId, releaseId: 'original', sha256, version: g.manifest.version, source: 'market', scope: 'public',
      organizationId: null, installed: true, updatedAt: '2026-01-01T00:00:00Z' } }, defaultInstallOptOuts: {} }));
    const target = { owner: getActiveDataOwnerPushStamp(), physicalId: installedGhostPhysicalRelId(g),
      approval: ghostInstallApprovalToken(g.approval), version: g.manifest.version };
    const key = channel === 'ghosts:uninstall' ? storage : pluginId;
    const bytes = await fs.readFile(ledgerPath);
    assert.equal((await f.call(channel, [key, { ...target, approval: 'legacy-unapproved' }])).body.ok, false);
    assert.deepEqual(await fs.readFile(ledgerPath), bytes);
    assert.ok((await fs.stat(g.dir)).isDirectory());
    const reply = await f.call(channel, [key, target]);
    assert.deepEqual(reply.body, { ok: true, result: { ok: true } });
    assert.equal(ledger.installationForGhost(id)?.installed, false);
    await assert.rejects(fs.stat(g.dir), { code: 'ENOENT' });
  });
}

test('dev client mode without a handover lease serves plugins-mount routes while enforcing hold guards', async t => {
  const f = await fixture(t, { withHandoverLease: false });
  const status = await f.call('ghosts:legacy-recovery-status', []);
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.deepEqual(status.body, { ok: true, result: { state: 'none', legacyPluginCount: 0, canRetry: false } });

  f.seedSource();
  const removed = await f.call('plugin-market:remove-source', ['fixture']);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(f.store.get('fixture', { repair: false }), null);

  f.seedSource();
  const bytes = await fs.readFile(f.file);
  const gate = Promise.withResolvers<void>();
  const held = withGhostInstallLock('plugin-market:sources:' + f.runtime.root('plugin-market'), () => gate.promise);
  const pending = f.call('plugin-market:remove-source', ['fixture']);
  f.state.hold++;
  gate.resolve();
  await held;
  const reply = await pending;
  assert.equal(reply.status, 409);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
  assert.deepEqual(await fs.readFile(f.file), bytes);
});
