import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createFileCallerCapture } from '../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import {
  answerHostLibraryPickWindow,
  installHostLibraryPickWindow,
  invokeHostLibraryPickWindow,
} from '../../../desktop/src/main/host-window-adapters/hostLibraryPickWindowCore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { libraryExtraDirSlot } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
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
import { createPlatformClientBridge } from '../platform/client-bridge.js';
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
    assertWritable: authority.assertWritable, bindings: { ...bound, [overview]: async (args, request) => {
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

const libraryChannels = {
  pick: 'ghosts:library-pick-location',
  relocate: 'ghosts:library-relocate',
  revert: 'ghosts:library-revert-default',
  unbind: 'ghosts:library-unbind',
  delete: 'ghosts:library-delete',
  reattach: 'ghosts:library-reattach-legacy',
} as const;

function plantVault(dir: string, ghostId: string, marker = ghostId) {
  mkdirSync(path.join(dir, '.cindy-library'), { recursive: true });
  writeFileSync(path.join(dir, '.cindy-library', 'meta.json'), JSON.stringify({ version: 1, ghostId, createdAt: 1 }));
  writeFileSync(path.join(dir, '.cindy-library', 'usage.json'), JSON.stringify({ bytes: 32, files: 2 }));
  writeFileSync(path.join(dir, 'asset.txt'), marker);
  const sqlite = new DatabaseSync(path.join(dir, 'index.sqlite'));
  try { sqlite.exec(`CREATE TABLE items (label TEXT); INSERT INTO items VALUES ('${marker.replace(/'/g, "''")}')`); }
  finally { sqlite.close(); }
}

function assertVault(dir: string, marker: string) {
  assert.equal(readFileSync(path.join(dir, 'asset.txt'), 'utf8'), marker);
  const sqlite = new DatabaseSync(path.join(dir, 'index.sqlite'), { readOnly: true });
  try { assert.equal(sqlite.prepare('SELECT label FROM items').get()?.label, marker); }
  finally { sqlite.close(); }
}

async function productionLibraryFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-library-prod-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global');
  const importSource = path.join(root, 'source');
  const desktopIsolated = path.join(root, 'CindyClient', 'global-isolated');
  const destA = path.join(root, 'external-a');
  const destB = path.join(root, 'external-b');
  for (const dir of [profile, importSource, desktopIsolated, destA, destB]) await mkdir(dir, { recursive: true });
  const state = {
    held: false,
    generation: 0,
    leaseCurrent: true,
    acceptConfirm: true,
    nextPick: destA as string | null,
    onConfirm: undefined as (() => void | Promise<void>) | undefined,
    onPickRpc: undefined as (() => void | Promise<void>) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(p) {
      return { profile: p, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const originalConfirmations = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(originalConfirmations.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = 'library-prod-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(originalConfirmations);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'fixture', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());
  const pkg = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip', version: '1.0.0',
    library: true, entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  });
  const installed = await manager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const instance = installedGhostStoragePart(installed.ghost);
  const paths = libraryPaths(profile, 'fixture');
  plantVault(paths.defaultRoot(instance), instance, 'initial-vault');

  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId: 'fixture', manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => assert.fail(),
    invalidateFileConfirmations() {}, publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());

  const userDir = path.join(root, 'user-extra');
  await mkdir(userDir, { recursive: true });
  const now = Date.now();
  db.db.prepare(
    `INSERT INTO sessions (id, title, agent_kind, status, source, extra_dirs, writable_dirs, created_at, updated_at)
     VALUES (?, ?, 'claude-code', 'active', 'desktop', ?, '[]', ?, ?)`,
  ).run('live-session', 'Live', JSON.stringify([userDir, libraryExtraDirSlot(paths.defaultRoot(instance))]), now, now);
  db.db.prepare(
    `INSERT INTO sessions (id, title, agent_kind, status, source, extra_dirs, writable_dirs, created_at, updated_at)
     VALUES (?, ?, 'claude-code', 'active', 'desktop', ?, '[]', ?, ?)`,
  ).run('offline-session', 'Offline', JSON.stringify([userDir, libraryExtraDirSlot(paths.defaultRoot(instance))]), now, now);
  const readExtraDirs = (id: string) =>
    JSON.parse(db.db.prepare('SELECT extra_dirs FROM sessions WHERE id = ?').pluck().get(id) as string) as string[];

  const liveExtraUpdates: Array<string | null> = [];
  const liveSession = {
    id: 'live-session',
    capabilities: { extraDirs: { supported: true } },
    async setExtraDirs(dirs: string[], libRoot: string | null, _remote: undefined, options: { assertCurrent(): void }) {
      options.assertCurrent();
      assert.deepEqual(dirs, libRoot ? [userDir, libRoot] : [userDir]);
      liveExtraUpdates.push(libRoot);
    },
  };
  const eventHub = createEventHub();
  const publishedEvents: Array<Record<string, unknown>> = [];
  const unsubscribe = eventHub.subscribe((ev: unknown) => { publishedEvents.push(ev as Record<string, unknown>); });
  t.after(unsubscribe);

  const bridge = createPlatformClientBridge({
    ownerId: 'fixture',
    assertCurrent() { if (!state.leaseCurrent) throw Error('Host retired'); },
  });
  t.after(() => bridge.close());

  const services = {
    plugins: runtime,
    profileDir: profile,
    captureWave4: owners.capture,
    admission: occupancy.admission,
    taskWriteAdmission: authority,
    readSessionOwnerStamp: readOwner,
    hostWriteRefusal: () => state.held ? 'held' : null,
    targetedConfirmations: confirmations,
    eventHub,
    currentGateway: () => null,
    agentGraph: {
      maker: {
        getSession: (id: string) => id === liveSession.id ? liveSession : undefined,
        listActiveSessions: () => [liveSession],
        closeSessionIfCurrent: async () => {},
      },
    },
    generatedImages: {},
    hostAutoTitle: {},
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} },
    inputQueue: {},
    profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker: {},
  };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  start({
    ...source, rotate: async () => assert.fail(), im: { official: () => null },
    second: batchTwoSources(services as never, source as never),
  });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginInteraction.bind(assembly);
  const route = createHostIpcRoute({
    entries, instanceId, readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable, bindings: bound,
  });
  const token = randomUUID();
  const promptAnswers = new Map<string, (requestId: string) => boolean>();
  const promptsReceived: Array<{ document: string; danger: boolean; title: string; body: string }> = [];
  let platformAttached = true;
  const server = createHostServer({
    token, instanceId, ipcRoute: route, events: eventHub, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    platformClient: () => platformAttached ? bridge : null,
    connectController(caller: string, send: Parameters<typeof confirmations.connect>[1]) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: typeof send) => {
          const handle = register(id, owner, deliver);
          if (handle) promptAnswers.set(id, requestId => handle.resolve('confirm', requestId, state.acceptConfirm));
          return handle;
        },
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  const ws = new WebSocket(url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId },
  });
  const rpc = createHostPlatformRpc(ws, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const req = op as Record<string, unknown>;
      if (req.method === 'identity') return { pid: process.pid, id: 'library-window', protocol: 1 };
      if (req.method === 'ready') return true;
      assert.equal(req.method, 'library.pick');
      await state.onPickRpc?.();
      return answerHostLibraryPickWindow(req, signal);
    },
  });
  t.after(() => rpc.close());
  await bridge.call({ method: 'ready' });

  installHostLibraryPickWindow({
    capture: createFileCallerCapture(() => getActiveDataOwnerPushStamp().dataOwnerId, () => {}),
    managedRoots: () => [profile, desktopIsolated],
    async pickDirectory() {
      return state.nextPick;
    },
  });
  t.after(() => installHostLibraryPickWindow(undefined));

  async function openWindow() {
    const doc = randomUUID();
    const connection = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const post = (channel: string, body: object, signal?: AbortSignal) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST',
      headers: {
        ...headers,
        'x-cindy-ipc-document': doc,
        'accept-language': 'en',
        'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]),
      },
      body: JSON.stringify({ ...body, owner }),
      signal,
    });
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject,
      onEvent(ev) {
        if (ev.channel !== 'ghosts:confirm-request') return;
        const p = ev.payload as { requestId: string; danger?: boolean; title: string; body: string };
        promptsReceived.push({ document: doc, danger: Boolean(p.danger), title: p.title, body: p.body });
        void Promise.resolve(state.onConfirm?.()).then(() => promptAnswers.get(doc)?.(p.requestId));
      },
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result as string;
    const frame = { parent: null, detached: false, isDestroyed: () => false };
    const sender = Object.assign(new EventEmitter(), { id: Math.floor(Math.random() * 10_000) + 1, mainFrame: frame, isDestroyed: () => false });
    const event = { sender, senderFrame: frame } as unknown as Parameters<typeof invokeHostLibraryPickWindow>[0];
    const docAbort = new AbortController();
    const invoke = async (channel: string, args: unknown[] = [instance]) => {
      const response = await post(channel, { args, documentTicket: ticket });
      return { status: response.status, body: await response.json() };
    };
    const pick = () => invokeHostLibraryPickWindow(
      event,
      { id: doc, signal: docAbort.signal },
      [instance],
      () => true,
      async (ghostId, pickTicket) => {
        const res = await invoke(libraryChannels.pick, [ghostId, { ticket: pickTicket }]);
        if (res.status !== 200) throw new Error('Pick failed: ' + JSON.stringify(res.body));
        return res.body.result;
      },
    );
    return { doc, ticket, invoke, pick, retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }

  return {
    root, profile, desktopIsolated, destA, destB, paths, instance, state, runtime, db: db.db,
    openWindow, readExtraDirs, liveExtraUpdates, publishedEvents, promptsReceived, userDir,
    setPlatformAttached(v: boolean) { platformAttached = v; },
    release: occupancy.release,
  };
}

test('production library path handles native pick, relocate, revert, unbind, reattach, delete and grant revocation', async t => {
  const f = await productionLibraryFixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  assert.notEqual((await a.invoke(libraryChannels.relocate, [f.instance, f.destA])).status, 200);

  const picked = await a.pick();
  assert.deepEqual(picked, { ok: true, candidate: f.destA, warnings: [] });

  assert.notEqual((await b.invoke(libraryChannels.relocate, [f.instance, f.destA])).status, 200);

  const relocated = await a.invoke(libraryChannels.relocate, [f.instance, f.destA]);
  assert.equal(relocated.status, 200, JSON.stringify(relocated.body));
  assert.deepEqual(relocated.body.result, { ok: true });
  assertVault(path.join(f.destA, f.instance), 'initial-vault');
  assert.deepEqual(f.readExtraDirs('live-session'), [f.userDir]);
  assert.deepEqual(f.readExtraDirs('offline-session'), [f.userDir]);
  assert.deepEqual(f.liveExtraUpdates, [null]);
  assert.ok(f.publishedEvents.some(e => e.type === 'session_changed' && e.sessionId === 'live-session'));
  assert.ok(f.publishedEvents.some(e => e.type === 'session_changed' && e.sessionId === 'offline-session'));

  assert.notEqual((await a.invoke(libraryChannels.relocate, [f.instance, f.destA])).status, 200);

  const reverted = await a.invoke(libraryChannels.revert);
  assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
  assert.deepEqual(reverted.body.result, { ok: true });
  assertVault(f.paths.defaultRoot(f.instance), 'initial-vault');

  f.state.nextPick = f.destB;
  assert.equal((await a.pick()).ok, true);
  assert.equal((await a.invoke(libraryChannels.relocate, [f.instance, f.destB])).status, 200);
  const unbound = await a.invoke(libraryChannels.unbind);
  assert.equal(unbound.status, 200, JSON.stringify(unbound.body));
  assert.deepEqual(unbound.body.result, { ok: true });
  assertVault(path.join(f.destB, f.instance), 'initial-vault');

  await rm(f.paths.defaultRoot(f.instance), { recursive: true, force: true });
  plantVault(f.paths.defaultRoot(f.instance), f.instance, 'fresh-managed');
  plantVault(f.paths.defaultRoot('sample'), 'sample', 'legacy-recovered');
  f.state.acceptConfirm = false;
  const cancelledReattach = await a.invoke(libraryChannels.reattach);
  assert.equal(cancelledReattach.status, 200);
  assert.deepEqual(cancelledReattach.body.result, { ok: false, cancelled: true });
  assertVault(f.paths.defaultRoot(f.instance), 'fresh-managed');

  f.state.acceptConfirm = true;
  const reattached = await a.invoke(libraryChannels.reattach);
  assert.equal(reattached.status, 200, JSON.stringify(reattached.body));
  assert.deepEqual(reattached.body.result, { ok: true });
  assertVault(f.paths.defaultRoot(f.instance), 'legacy-recovered');

  f.state.acceptConfirm = false;
  const cancelledDelete = await a.invoke(libraryChannels.delete);
  assert.equal(cancelledDelete.status, 200);
  assert.deepEqual(cancelledDelete.body.result, { ok: false, cancelled: true });
  assertVault(f.paths.defaultRoot(f.instance), 'legacy-recovered');

  f.state.acceptConfirm = true;
  const deleted = await a.invoke(libraryChannels.delete);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body.result, { ok: true });
  assert.equal(await lstat(f.paths.defaultRoot(f.instance)).then(() => true, () => false), false);
  const trashed = await readdir(f.paths.trashRoot);
  assert.equal(trashed.length, 2);
  assert.ok(trashed.some(entry => entry.startsWith(f.instance + '-')));
  assert.deepEqual(
    f.promptsReceived.map(p => [p.document, p.danger]),
    [[a.doc, false], [a.doc, false], [a.doc, true], [a.doc, true]],
  );
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('library prod positive fs delay ms=' + Math.max(...trace.first));
  }
});

test('native pick blocks host and isolated desktop managed roots, swapped destinations, and detached client', async t => {
  const f = await productionLibraryFixture(t);
  const a = await f.openWindow();

  const insideDesktopClient = path.join(f.desktopIsolated, 'nested');
  await mkdir(insideDesktopClient, { recursive: true });
  f.state.nextPick = insideDesktopClient;
  const rejectedDesktop = await a.pick();
  assert.equal(rejectedDesktop.ok, false);
  assert.equal(rejectedDesktop.cancelled, false);
  assert.notEqual((await a.invoke(libraryChannels.relocate, [f.instance, insideDesktopClient])).status, 200);

  const insideProfile = path.join(f.profile, 'nested');
  await mkdir(insideProfile, { recursive: true });
  f.state.nextPick = insideProfile;
  const rejectedProfile = await a.pick();
  assert.equal(rejectedProfile.ok, false);
  assert.equal(rejectedProfile.cancelled, false);

  const aliasParent = path.join(f.root, 'alias-link');
  symlinkSync(f.destA, aliasParent, 'dir');
  const sub = path.join(f.destA, 'sub');
  await mkdir(sub, { recursive: true });
  f.state.nextPick = path.join(aliasParent, 'sub');
  const canonicalPick = await a.pick();
  assert.deepEqual(canonicalPick, { ok: true, candidate: sub, warnings: [] });

  renameSync(sub, sub + '-moved');
  await mkdir(sub, { recursive: true });
  assert.notEqual((await a.invoke(libraryChannels.relocate, [f.instance, sub])).status, 200);
  assertVault(f.paths.defaultRoot(f.instance), 'initial-vault');

  f.setPlatformAttached(false);
  const directMissingBridge = await a.invoke(libraryChannels.pick, [f.instance, { ticket: randomUUID() }]);
  assert.notEqual(directMissingBridge.status, 200);
});

test('accidental deletion guards block wrong owner metadata, directory swap during confirmation, and profile hold', async t => {
  const f = await productionLibraryFixture(t);
  const a = await f.openWindow();
  const rootDir = f.paths.defaultRoot(f.instance);

  writeFileSync(path.join(rootDir, '.cindy-library', 'meta.json'), JSON.stringify({ version: 1, ghostId: '_ns__other__plugin', createdAt: 1 }));
  assert.notEqual((await a.invoke(libraryChannels.delete)).status, 200);
  assertVault(rootDir, 'initial-vault');

  writeFileSync(path.join(rootDir, '.cindy-library', 'meta.json'), JSON.stringify({ version: 1, ghostId: f.instance, createdAt: 1 }));
  const swappedTarget = path.join(f.root, 'user-important-folder');
  await mkdir(swappedTarget, { recursive: true });
  writeFileSync(path.join(swappedTarget, 'keep.txt'), 'precious');
  f.state.onConfirm = () => {
    renameSync(rootDir, rootDir + '-original');
    renameSync(swappedTarget, rootDir);
  };
  assert.notEqual((await a.invoke(libraryChannels.delete)).status, 200);
  assert.equal(readFileSync(path.join(rootDir, 'keep.txt'), 'utf8'), 'precious');

  f.state.onConfirm = undefined;
  renameSync(rootDir, swappedTarget);
  renameSync(rootDir + '-original', rootDir);

  f.state.onConfirm = () => { f.state.held = true; };
  assert.notEqual((await a.invoke(libraryChannels.delete)).status, 200);
  assertVault(rootDir, 'initial-vault');
});

test('concurrent migrations from two windows serialize cleanly so only one commits without corruption', async t => {
  const f = await productionLibraryFixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  f.state.nextPick = f.destA;
  assert.deepEqual(await a.pick(), { ok: true, candidate: f.destA, warnings: [] });
  f.state.nextPick = f.destB;
  assert.deepEqual(await b.pick(), { ok: true, candidate: f.destB, warnings: [] });

  const [resA, resB] = await Promise.all([
    a.invoke(libraryChannels.relocate, [f.instance, f.destA]),
    b.invoke(libraryChannels.relocate, [f.instance, f.destB]),
  ]);
  const succeeded = [resA, resB].filter(r => r.status === 200 && r.body.result?.ok === true);
  const rejected = [resA, resB].filter(r => r.status !== 200 || r.body.result?.ok !== true);
  assert.equal(succeeded.length, 1, JSON.stringify({ resA, resB }));
  assert.equal(rejected.length, 1, JSON.stringify({ resA, resB }));

  const winnerRoot = resA.status === 200 && resA.body.result?.ok === true
    ? path.join(f.destA, f.instance)
    : path.join(f.destB, f.instance);
  assertVault(winnerRoot, 'initial-vault');
  const snapshot = await f.runtime.archiveServices.bindingStore.readSnapshot();
  assert.equal(snapshot.bindings[f.instance]?.root, path.dirname(winnerRoot));
  assert.deepEqual((await readdir(f.paths.base)).filter(name => name.endsWith('.tmp')), []);
});

test('concurrent relocate vs delete and cross-process binding contention prevent dual-write corruption', async t => {
  const f = await productionLibraryFixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();

  f.state.nextPick = f.destA;
  assert.deepEqual(await a.pick(), { ok: true, candidate: f.destA, warnings: [] });

  const [relocateRes, deleteRes] = await Promise.all([
    a.invoke(libraryChannels.relocate, [f.instance, f.destA]),
    b.invoke(libraryChannels.delete),
  ]);
  const wins = [relocateRes, deleteRes].filter(r => r.status === 200 && r.body.result?.ok === true);
  assert.equal(wins.length, 1, JSON.stringify({ relocateRes, deleteRes }));
  if (relocateRes.status === 200 && relocateRes.body.result?.ok === true) {
    assertVault(path.join(f.destA, f.instance), 'initial-vault');
  } else {
    assert.equal((await readdir(f.paths.trashRoot)).length, 1);
  }

  const f2 = await productionLibraryFixture(t);
  const w = await f2.openWindow();
  f2.state.nextPick = f2.destA;
  assert.deepEqual(await w.pick(), { ok: true, candidate: f2.destA, warnings: [] });
  const gate = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const enteringBinding = Promise.withResolvers<void>();
  const lockPath = `${f2.paths.bindingFile}.lock`;
  const externalHolder = withCrossProcessLock(lockPath, { label: 'test-standalone-writer', waitMs: 5_000 }, async lock => {
    assert.equal(lock.held, true);
    locked.resolve();
    await gate.promise;
  });
  await locked.promise;
  const originalSetBinding = f2.runtime.archiveServices.bindingStore.setBinding.bind(f2.runtime.archiveServices.bindingStore);
  t.mock.method(
    f2.runtime.archiveServices.bindingStore,
    'setBinding',
    (...args: Parameters<typeof originalSetBinding>) => {
      enteringBinding.resolve();
      return originalSetBinding(...args);
    },
  );
  const pendingRelocate = w.invoke(libraryChannels.relocate, [f2.instance, f2.destA]);
  await enteringBinding.promise;
  f2.state.held = true;
  f2.state.generation += 1;
  gate.resolve();
  await externalHolder;
  const blocked = await pendingRelocate;
  assert.notEqual(blocked.status, 200);
  assertVault(f2.paths.defaultRoot(f2.instance), 'initial-vault');
  assert.deepEqual((await f2.runtime.archiveServices.bindingStore.readSnapshot()).bindings, {});
  assert.deepEqual((await readdir(f2.paths.base)).filter(name => name.endsWith('.tmp')), []);
});
