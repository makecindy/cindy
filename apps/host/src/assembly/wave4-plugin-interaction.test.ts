import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { libraryPaths } from '../plugins/presweep/libraryRecovery.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginInteraction } from './wave4-plugin-interaction.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-plugin-interaction'];
const overview = 'ghosts:library-overview';
const lifetime = 'internal:document-lifetime';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-overview-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, leaseCurrent: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'fixture', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  const pkg = await writeTestCindyPackage(path.join(root, 'sample.cindy'), { schemaVersion: 3,
    minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip', version: '1.0.0', library: true,
    entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
  const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const instance = installedGhostStoragePart(installed.ghost);
  const paths = libraryPaths(profile, 'fixture');
  await mkdir(paths.defaultRoot('sample'), { recursive: true });
  await writeFile(path.join(paths.defaultRoot('sample'), 'data'), 'legacy');
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const runtime = await createHostPluginRuntime({ profileDir: profile, ownerId: 'fixture', manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {}, modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());
  const services = { plugins: runtime, profileDir: profile, captureWave4: owners.capture, admission: occupancy.admission,
    taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: {}, profileHolds: {}, hostLog: { warn: (message: string) => context.diagnostic(message) }, ownerBoundary: {}, interactionBroker: {} };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    second: batchTwoSources(services as never, source as never) });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginInteraction.bind(assembly);
  let afterRead: (() => void | Promise<void>) | undefined;
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable, bindings: { [overview]: async (args, request) => {
      const value = await bound[overview](args, request);
      await afterRead?.();
      return value;
    } } });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const doc = randomUUID(), connection = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object, signal?: AbortSignal, document = doc) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': document, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }), signal,
    });
    assert.equal((await post(overview, { args: [instance] })).status, 403);
    assert.equal((await route.handle({ channel: overview, caller: 'device', headers, body: { args: [instance], owner } })).status, 403);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, read: (signal?: AbortSignal) => post(overview, { args: [instance], documentTicket: ticket }, signal),
      retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }
  return { state, window, root, profile, paths, runtime, instance, release: occupancy.release,
    afterRead(fn?: () => void | Promise<void>) { afterRead = fn; } };
}

async function inventory(root: string) {
  const output = new Map<string, string>();
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const file = path.join(root, name);
    const stat = await lstat(file, { bigint: true });
    const content = stat.isFile() ? createHash('sha256').update(await readFile(file)).digest('hex')
      : stat.isSymbolicLink() ? await readlink(file) : 'directory';
    output.set(name, [stat.dev, stat.ino, stat.mtimeNs, content].join(':'));
  }
  return output;
}

test('a disabled plugin stays cold and pending recovery stays untouched at the document route', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.runtime.setEnabled(f.instance, false);
  assert.equal(f.runtime.getGhostReadOnly(f.instance)?.enabled, false);
  const before = await inventory(f.paths.base);
  const response = await a.read();
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual((await response.json()).result, { state: 'ready', legacyLibrary: { usedBytes: 6 } });
  assert.deepEqual(await inventory(f.paths.base), before);
  await writeFile(f.paths.reattachFile, JSON.stringify({ version: 2, fromId: 'sample', toId: f.instance,
    oldLocation: 'default', newLibrary: null, newStaging: null, trashName: 'sample-1765800000000-replaced' }));
  const pending = await inventory(f.paths.base);
  const blocked = await a.read();
  assert.equal(blocked.status, 200);
  assert.partialDeepStrictEqual((await blocked.json()).result, {
    state: 'unavailable', reason: 'recovery-required', legacyLibrary: null,
  });
  assert.deepEqual(await inventory(f.paths.base), pending);
  f.afterRead(async () => { await f.runtime.setEnabled(f.instance, true); });
  assert.notEqual((await a.read()).status, 200);
  assert.equal(f.runtime.getGhostReadOnly(f.instance)?.enabled, true);
});

test('two native windows read the installed library without changing the cold vault or its binding', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const before = await inventory(f.profile);
  assert.equal((await b.post(overview, { args: [f.instance], documentTicket: a.ticket })).status, 403);
  f.state.held = true;
  assert.notEqual((await a.read()).status, 200);
  f.state.held = false;
  const first = await a.read();
  assert.equal(first.status, 200);
  assert.partialDeepStrictEqual((await first.json()).result,
    { supported: true, location: 'default', legacyLibrary: { usedBytes: 6, fileCount: 1 } });
  assert.deepEqual(await inventory(f.profile), before);

  const target = path.join(f.root, 'archive');
  await mkdir(target);
  assert.ok((await f.runtime.archiveServices.bindingStore.setBinding(f.instance, target)).ok);
  const bound = await inventory(f.root);
  f.afterRead(() => { f.state.held = true; f.state.generation++; });
  const response = await b.read();
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual((await response.json()).result, { location: 'custom', customCandidate: target });
  assert.deepEqual(await inventory(f.root), bound);
  f.state.held = false;
  f.afterRead(f.release);
  assert.notEqual((await b.read()).status, 200);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

test('finished library reads cannot deliver to an aborted request, a retired page or a successor owner', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const cancel = new AbortController();
  f.afterRead(() => cancel.abort());
  await assert.rejects(a.read(cancel.signal), { name: 'AbortError' });
  f.afterRead(async () => { assert.equal((await a.retire()).status, 200); });
  assert.notEqual((await a.read()).status, 200);
  f.afterRead();
  assert.notEqual((await a.read()).status, 200);
  const newDocument = randomUUID();
  const reopened = await a.post(lifetime, { operation: 'open', born: Date.now() }, undefined, newDocument);
  assert.equal(reopened.status, 200);
  const next = (await reopened.json()).result;
  assert.notDeepEqual(next, a.ticket);
  assert.equal((await a.post(overview, { args: [f.instance], documentTicket: next }, undefined, newDocument)).status, 200);
  assert.notEqual((await a.read()).status, 200);
  assert.equal((await b.read()).status, 200);
  f.afterRead(() => { commitVolatileAppSession('cloud', 'successor', true); });
  assert.notEqual((await b.read()).status, 200);
  commitVolatileAppSession('cloud', 'fixture', true);
  assert.notEqual((await b.read()).status, 200);
});
