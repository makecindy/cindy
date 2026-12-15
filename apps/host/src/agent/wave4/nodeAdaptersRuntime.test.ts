import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Session, type AgentSessionHandle, type Capabilities, type Logger, type Maker } from '@cindy/maker-core';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { GhostLibrarySlot } from '../../../../desktop/src/main/cindy-brain/librarySlot.js';
import { LibraryVault } from '../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { LibrarySqlService } from '../../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { getModelAccessCredentialsStore } from '../../../../desktop/src/main/model-access/credentialsStore.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../../desktop/src/main/maker-host/model-disable-store.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { libraryPaths } from '../../plugins/presweep/libraryRecovery.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostAuxiliaryModels, hostOneshotCredentials } from '../auxiliary-models.js';
import {
  bindProviderAndPreferenceSources, createDeviceSetupSummary, createNodeHookGenerator,
  createNodeLibraryOverview, createNodeRewindCommit,
} from './nodeAdaptersRuntime.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const owner = 'fixture-owner';

async function fixture(t: TestContext, legacy = false) {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'node-adapters-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'retired');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const state = { owner, epoch: 1, held: false, hold: 4, authorized: true, document: 'original', cutover: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const active = occupancy.admission;
  assert.ok(active);
  const lease = legacy ? { profile, assertCurrent: active.assertCurrent } : active;
  const controller = new AbortController();
  const replies: (() => boolean)[] = [];
  const origin = {
    admission: () => lease, holdGeneration: () => state.hold, isDocumentCurrent: (id: string) => state.document === id,
    readOwner: () => ({ dataOwnerId: state.owner, ownerGeneration: state.epoch }),
  };
  const caller = { owner: origin.readOwner(), callerDocument: state.document, caller: 'local' as const,
    signal: controller.signal, assertCallerAuthorized() { assert.ok(state.authorized); },
    registerReplyCheck(check: () => boolean) { replies.push(check); } };
  return { root, profile, state, origin, caller, controller, lease, release: occupancy.release,
    base: ownerScopedPath(profile, owner), hold() { state.held = true; state.hold++; },
    reply: () => replies.length > 0 && replies.every(check => check()) };
}

test('setup sources project only desktop facts and withhold a late directory after a document change', async t => {
  const f = await fixture(lifoCleanup(t));
  const authorization = {}, document = {};
  const device = { name: 'desktop', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true,
    lastSeenAt: null, platform: 'win32' };
  let original = document;
  let changed = false;
  const setup = createDeviceSetupSummary({
    current: () => ({ owner, profile: f.profile, device: 'self', authorization, document: original, lease: f.lease,
      boundaryPending: false, ownerGeneration: 1, profileHoldGeneration: f.state.hold }),
    async listCompanionDevices() {
      if (changed) original = {};
      return [{ ...device, deviceId: 'offline', online: false }, { ...device, deviceId: 'self' },
        { ...device, deviceId: 'mobile', platform: 'ios' }, { ...device, deviceId: 'ready' }];
    },
    checklistItemDone: () => assert.fail(),
  });
  const caller = { ...f.caller, senderId: 7, document };
  const sources = await setup.sources(caller);
  assert.deepEqual(sources.map(d => [d.deviceId, d.unavailable]), [['ready', undefined], ['offline', 'offline']]);
  assert.equal('controlEnabled' in sources[0], false);
  changed = true;
  await assert.rejects(setup.sources(caller));
  assert.equal(f.reply(), false);
  assert.ok(!fs.existsSync(path.join(f.base, 'setup-migration-state.json')));
});

test('dismiss rechecks at publication and recomputes outstanding checklist items after commit under hold', async t => {
  const f = await fixture(lifoCleanup(t));
  const authorization = {}, document = {};
  const file = path.join(f.base, 'setup-migration-state.json');
  fs.mkdirSync(f.base, { recursive: true });
  const initial = JSON.stringify({ lastRun: { sourceDeviceId: 'hidden', sourceName: 'A', finishedAt: 1,
    checklist: ['skip', 'detect'].map(id => ({ id, label: id, kind: 'provider' })) } });
  fs.writeFileSync(file, initial);
  const observed: string[] = [];
  const setup = createDeviceSetupSummary({
    current: () => ({ owner: f.state.owner, profile: f.profile, device: 'self', authorization, document, lease: f.lease,
      boundaryPending: false, ownerGeneration: 1, profileHoldGeneration: f.state.hold }),
    async listCompanionDevices() { return assert.fail(); },
    checklistItemDone(item) { observed.push(item.id); return true; },
  });
  const dismiss = () => setup.dismiss({ ...f.caller, senderId: 8, document }, { kind: 'checklist-item', id: 'skip' });
  const rename = fs.renameSync;
  let committed = 0;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === file) { committed++; f.hold(); }
  });
  for (const change of [() => f.hold(), () => { f.state.owner = 'other'; }, () => { f.state.authorized = false; }]) {
    const pending = dismiss();
    change();
    await assert.rejects(pending);
    assert.equal(fs.readFileSync(file, 'utf8'), initial);
    Object.assign(f.state, { owner, held: false, authorized: true });
  }
  assert.equal(committed, 0);
  const result = await dismiss();
  assert.equal(committed, 1);
  assert.deepEqual(observed, ['detect']);
  assert.deepEqual(result.lastRun?.checklist.map(x => x.done), [true, true]);
  assert.equal('sourceDeviceId' in result.lastRun!, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).lastRun.checklist.map((x: { done?: boolean }) => x.done), [true, undefined]);
  f.release();
  assert.equal(f.reply(), false);
});

function listing(f: Awaited<ReturnType<typeof fixture>>, cut: (phase: string) => void) {
  return bindProviderAndPreferenceSources(() => ({
    ...f.origin, sessionControl: { profile: f.profile, current: f.origin.admission },
    async outbound(_url, init, dispatch) {
      assert.ok(init?.signal);
      cut('route');
      dispatch();
      cut('sent');
      const siblings = [1, 2].map(i => ({ rfilename: 'model-0000' + i + '-of-00002.gguf',
        lfs: { size: 50 * i, sha256: String(i).repeat(64) } }));
      return Response.json({ sha: 'f'.repeat(40), siblings });
    },
  }))['maker:llamacpp:files'](['owner/model'], f.caller);
}

test('llama holds before transport forbid sending and completed shards survive a hold only', async t => {
  const f = await fixture(lifoCleanup(t));
  const events: string[] = [];
  await assert.rejects(listing(f, phase => { events.push(phase); f.state.hold++; }));
  assert.deepEqual(events, ['route']);
  assert.deepEqual(await listing(f, phase => { if (phase === 'sent') f.hold(); }),
    [{ name: 'model-00001-of-00002.gguf', size: 150 }]);
  assert.ok(f.reply());
  f.state.cutover = false;
  assert.equal(f.reply(), false);
});

test('llama withholds a completed response after loss of authority and honors the legacy lease', async t => {
  const f = await fixture(lifoCleanup(t), true);
  for (const change of [() => f.hold(), () => { f.state.epoch++; }, () => { f.state.authorized = false; },
    () => f.controller.abort()]) {
    await assert.rejects(listing(f, phase => { if (phase === 'sent') change(); }));
    assert.equal(f.reply(), false);
    Object.assign(f.state, { held: false, epoch: 1, authorized: true });
  }
});

test('rewind requires a workspace restorer, checks the queued writer and delivers the committed SQLite result during hold', async t => {
  const cleanup = lifoCleanup(t);
  const f = await fixture(cleanup);
  const db = openForkDatabase(f.profile);
  cleanup.after(() => db.close());
  const effects: string[] = [];
  const handle = {
    id: 'source-native', finalDispatchGuard: true, setInteractionResolver() {}, async close() {},
    async commitRewindFiles(_user: string, _prior: string, _opts: unknown, beforeDispatch: () => void) {
      beforeDispatch();
      effects.push('native');
    },
  } as unknown as AgentSessionHandle;
  const session = new Session({ id: 'source', agentKind: 'pi', workDir: f.profile, handle,
    capabilities: { rewind: { supported: true } } as Capabilities, logger, turnStallMs: 0 });
  cleanup.after(() => session.close());
  const maker = { getSession: (id: string) => id === 'source' ? session : undefined };
  const rows = () => db.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get();
  let restored = false, revoke = false;
  const engine = {
    getMaker: () => maker, assertWritable: (s: Session) => assert.equal(s, session),
    async drain() { effects.push('drain'); if (revoke) f.state.held = true; },
    async restoreWorkspace(_s: Session, client: string, before: () => void) {
      before();
      assert.equal(client, 'q');
      fs.writeFileSync(path.join(f.profile, 'restored'), client);
      effects.push('restore');
    },
    async publish(_s: Session, ids: string[], check: () => void) {
      check();
      assert.deepEqual(ids, ['q', 'reply']);
      effects.push('publish');
    },
  };
  const missing = { ...engine, restoreWorkspace: undefined };
  const run = createNodeRewindCommit({
    ...f.origin, engine: () => restored ? engine : missing,
    readOwner() {
      if (!db.raw.inTransaction && rows() && !f.state.held) f.hold();
      return f.origin.readOwner();
    },
  });
  const commit = () => run(['source', 'q', { allowFileRestore: true }], f.caller);
  await assert.rejects(commit(), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(effects, []);
  restored = revoke = true;
  await assert.rejects(commit());
  assert.deepEqual(effects, ['drain']);
  assert.equal(rows(), 0);
  f.state.held = revoke = false;
  assert.deepEqual(await commit(), ['q', 'reply']);
  assert.deepEqual(effects, ['drain', 'drain', 'restore', 'native', 'publish']);
  assert.equal(rows(), 2);
  assert.ok(f.state.held && f.reply());
  f.state.owner = 'other';
  assert.equal(f.reply(), false);
});

async function libraryFixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const f = await fixture(cleanup);
  configureHostOwner({ userDataDir: f.profile, ownerId: owner });
  cleanup.after(() => configureHostOwner({ userDataDir: f.profile, ownerId: null }));
  configureAppDataDir(f.root);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: f.profile, ownerId: owner });
  cleanup.after(() => manager.disposeNotificationIndex());
  const source = await writeTestCindyPackage(path.join(f.root, 'sample.cindy'), { schemaVersion: 3,
    minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip', version: '1.0.0', library: true,
    entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
  const installed = await manager.install(source, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const id = installedGhostStoragePart(installed.ghost);
  assert.notEqual(id, 'sample');
  const paths = libraryPaths(f.profile, owner);
  const bindingStore = new LibraryBindingStore({ getFile: () => paths.bindingFile, getManagedRoots: () => [f.profile],
    getDefaultRoot: paths.defaultRoot });
  const getGhostReadOnly = (key: string) => manager.listReadOnly().find(item => installedGhostStoragePart(item) === key) ?? null;
  const library = new GhostLibrarySlot({
    captureOwnerScope: () => owner, getGhost: getGhostReadOnly, bindingStore,
    getDefaultRoot: paths.defaultRoot, getStagingRoot: paths.stagingRoot,
    createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    workerScriptPath: () => assert.fail(), betterSqliteModulePath: () => assert.fail(),
  });
  cleanup.after(() => library.disposeAll());
  const runtime = { library, manager, getGhostReadOnly, dispatcher: {}, archiveServices: { bindingStore },
    profileDir: f.profile, ownerId: owner, assertCurrent() { assert.equal(f.state.owner, owner); } };
  const read = createNodeLibraryOverview({ ...f.origin, plugins: () => runtime });
  return { f, paths, manager, id, read, runtime, bindingStore, getGhostReadOnly, relId: installedGhostPhysicalRelId(installed.ghost) };
}

test('only a persisted disable allows a disabled overview and stale approvals cannot deliver it', async t => {
  const { f, manager, id, read, runtime, getGhostReadOnly, relId } = await libraryFixture(t);
  const active = getGhostReadOnly(id)!;
  runtime.getGhostReadOnly = () => ({ ...active, enabled: false });
  await assert.rejects(read(id, f.caller));
  runtime.getGhostReadOnly = getGhostReadOnly;
  assert.deepEqual(await manager.setEnabled(relId, false), { ok: true });
  const disabled = getGhostReadOnly(id)!;
  assert.equal(disabled.enabled, false);
  assert.equal(manager.isReadOnlyRosterTargetCurrent(disabled), false);
  assert.equal((await read(id, f.caller)).state, 'ready');
  assert.ok(f.reply());
  const receipt = path.join(manager.approvalStateRoot(), relId + '.json');
  const original = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  fs.writeFileSync(receipt, JSON.stringify({ ...original, revision: 'changed' }));
  assert.equal(f.reply(), false);
  fs.unlinkSync(receipt);
  await assert.rejects(read(id, f.caller));
});

test('only invalid legacy metadata is optional when reading current library usage', async t => {
  const { f, paths, id, read } = await libraryFixture(t);
  const current = path.join(paths.defaultRoot(id), '.cindy-library');
  const previous = path.join(paths.defaultRoot('sample'), '.cindy-library');
  const meta = path.join(previous, 'meta.json');
  const record = (ghostId: string) => JSON.stringify({ version: 1, ghostId, createdAt: 1 });
  fs.mkdirSync(current, { recursive: true });
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(path.join(current, 'meta.json'), record(id));
  fs.writeFileSync(path.join(current, 'usage.json'), JSON.stringify({ bytes: 42, files: 2 }));
  for (const value of [undefined, '{', '{}', record('other')]) {
    if (value) fs.writeFileSync(meta, value);
    assert.partialDeepStrictEqual(await read(id, f.caller), {
      state: 'ready', usedBytes: 42, fileCount: 2, legacyLibrary: null, legacyLibraryInUse: false,
    });
  }
  fs.writeFileSync(meta, record('sample'));
  assert.equal((await read(id, f.caller)).legacyLibrary?.provenance, 'uninstalled');
  const open = fs.promises.open;
  const fault = Object.assign(new Error('access denied'), { code: 'EACCES' });
  const denied = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
    if (args[0] === meta) throw fault;
    return open(...args);
  });
  await assert.rejects(read(id, f.caller), error => error === fault);
  denied.mock.restore();
  fs.unlinkSync(meta);
  fs.mkdirSync(meta);
  await assert.rejects(read(id, f.caller));
  fs.renameSync(previous, previous + '-moved');
  fs.symlinkSync(previous + '-moved', previous, 'junction');
  await assert.rejects(read(id, f.caller), /PRECONDITION_FAILED/);
  assert.equal(fs.existsSync(paths.bindingFile), false);
});

test('library overview uses the installed instance, detects bare occupancy and reads a custom binding without granting access', async t => {
  const { f, paths, id, read, runtime, bindingStore } = await libraryFixture(t);
  const bare = paths.defaultRoot('sample');
  fs.mkdirSync(bare, { recursive: true });
  fs.writeFileSync(path.join(bare, 'data'), 'abc');
  const status = await read(id, f.caller);
  assert.equal(status.legacyLibrary?.usedBytes, 3);
  assert.ok(f.reply());
  const content = path.join(f.base, 'cindy-brain', 'sample');
  fs.mkdirSync(content);
  assert.equal(f.reply(), false);
  const busy = await read(id, f.caller);
  assert.equal(busy.legacyLibraryInUse, true);
  assert.equal(busy.legacyLibrary, null);
  assert.equal(fs.existsSync(paths.bindingFile), false);
  const destination = path.join(f.root, 'archive');
  fs.mkdirSync(destination);
  assert.equal((await bindingStore.setBinding(id, destination)).ok, true);
  const before = fs.readFileSync(paths.bindingFile);
  const checks: (() => boolean)[] = [];
  const custom = await read(id, { ...f.caller, registerReplyCheck(check) { checks.push(check); } });
  assert.equal(custom.location, 'custom');
  assert.equal(custom.legacyLibraryInUse, false);
  assert.deepEqual(fs.readFileSync(paths.bindingFile), before);
  f.hold();
  assert.ok(checks.length && checks.every(check => check()));
  f.state.held = false;
  fs.writeFileSync(paths.bindingFile, Buffer.concat([before, Buffer.from(' ')]));
  assert.ok(checks.some(check => !check()));
  const pending = read(id, f.caller);
  runtime.dispatcher = {};
  await assert.rejects(pending);
});

test('hook generation fails closed without the Node model or when admission expires at final network dispatch', async t => {
  const cleanup = lifoCleanup(t);
  const f = await fixture(cleanup);
  configureHostOwner({ userDataDir: f.profile, ownerId: owner });
  cleanup.after(() => configureHostOwner({ userDataDir: f.profile, ownerId: null }));
  const project = path.join(f.root, 'project');
  fs.mkdirSync(project);
  const files = path.join(project, 'scripts', 'schedule-checks');
  let requests = 0;
  let revoke = false;
  const server = http.createServer((req, res) => {
    req.resume();
    requests++;
    if (revoke) f.state.authorized = false;
    const content = '```js\nconsole.log("node-adapter");\n```';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = 'http://127.0.0.1:' + address.port;
  getModelAccessCredentialsStore().setServerCredentials(endpoint);
  fs.mkdirSync(f.base, { recursive: true });
  fs.writeFileSync(path.join(f.base, 'auxiliary-model-settings.json'), JSON.stringify({ models: ['litellm-deepseek-v4-flash'] }));
  const auxiliary = createHostAuxiliaryModels({
    userDataDir: f.profile, getCatalog: getActiveCatalog, readModelDisableOverrides, readProviderOrder: () => [],
    expandRouteRef: () => [], refreshModelGroups: () => undefined, isCindyAiPaymentRequired: () => false,
    cindyAiProviderName: () => 'Cindy AI', publish() {}, log: logger, agent: () => null,
    credentials: hostOneshotCredentials({ profileDir: f.profile, providerConfig: () => null,
      hasCindyAiGateway: () => true, isHeld: () => f.state.held }),
    owner: { scopeKey: () => owner, pushStamp: f.origin.readOwner, boundaryPending: () => false },
    hold: { generation: f.origin.holdGeneration, reason: () => null },
  });
  const maker = { listAvailableAgents: () => [] } as unknown as Maker;
  type Model = NonNullable<ReturnType<Parameters<typeof createNodeHookGenerator>[0]['model']>>;
  const model = { userDataDir: f.profile, getMaker: () => maker, auxiliary, logger, gateway: { endpoint, credential: 'synthetic' },
    providerConfig: { readKey: () => null, publicViews: () => [] } as unknown as Model['providerConfig'] };
  let enabled = false;
  const generate = createNodeHookGenerator({
    ...f.origin, model: () => enabled ? model : null, fallbackDir: () => project, resolveSessionWorkDir: async () => project,
    getSessionProvider: () => null, listProviders: async () => [], pluginSkillProjection: () => undefined,
  });
  const invoke = () => generate({ description: 'check the build', workingDir: project }, f.caller);
  await assert.rejects(invoke(), { code: 'UNSUPPORTED_CAPABILITY' });
  enabled = true;
  let checks = 0;
  auxiliary.assertDispatchAllowed = () => { if (++checks === 2) f.hold(); };
  await assert.rejects(invoke());
  assert.ok(checks >= 2);
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(files), false);
  f.state.held = false;
  revoke = true;
  await assert.rejects(invoke());
  assert.equal(requests, 1);
  assert.equal(fs.existsSync(files), false);
  f.state.authorized = true;
  revoke = false;
  const result = await invoke();
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(requests, 2);
  assert.equal(path.dirname(result.filePath), files);
  assert.match(fs.readFileSync(result.filePath, 'utf8'), /node-adapter/);
  assert.equal(result.test.status, 'passed');
  f.hold();
  assert.ok(f.reply());
  f.controller.abort();
  assert.equal(f.reply(), false);
});

test('completed listing checks the production delivery lease, caller, owner and signal at each reply', async t => {
  const f = await fixture(lifoCleanup(t));
  const checks = [() => { f.state.owner = 'replacement'; }, () => { f.state.authorized = false; },
    () => { f.state.cutover = false; }, () => f.release()];
  for (const change of checks) {
    await assert.rejects(listing(f, phase => { if (phase === 'sent') change(); }));
    assert.equal(f.reply(), false);
    Object.assign(f.state, { owner, authorized: true, cutover: true });
  }
});
