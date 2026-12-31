import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_FAMILIES,
  checkHostIpcArgs,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { createGhostInstallReceipt, GhostInstallReceiptStore } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { handoffDirectory } from '../../../desktop/src/main/cindy-brain/handoffFolder.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken, validateGhostManifest } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { ghostsIpcBindings } from '../ipc-bindings/ghosts.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostMediaIngest } from '../media-store.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHostGhostsIpcService } from '../plugins/ghosts-ipc-service.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginLifecycle } from './wave4-plugin-lifecycle.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources } from './wiring/services.js';

const INSPECT = 'ghosts:inspect';
const ACQUIRE = 'ghosts:acquire-panel-slot';
const RELEASE = 'ghosts:release-panel-slot';
const RESOLVE_MEDIA = 'ghosts:resolve-panel-media';
const HANDOFF_LIST = 'ghosts:handoff-list';
const HANDOFF_FOLDER = 'ghosts:handoff-folder';
const OPEN_RETIREMENT = 'ghosts:open-retirement';
const lifetime = 'internal:document-lifetime';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p5z0AAAAASUVORK5CYII=',
  'base64',
);

const MP4_HEADER = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'wave4-plugin-panels-'));
  const root = fs.realpathSync.native(rawRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'retired');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });
  const layout = hostRuntimeLayout();
  const state = { held: false, generation: 1, leaseCurrent: true };
  let afterCall: (() => void | Promise<void>) | undefined;
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(dir) {
      return {
        profile: dir,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'fixture',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = 'panels-host';
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId,
    admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'fixture', trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());

  async function install(id: string, options: { namespace?: string | null; version?: string; extraManifest?: Record<string, unknown> } = {}) {
    const version = options.version ?? '1.0.0';
    const pkg = await writeTestCindyPackage(path.join(root, `${id}-${version}-${randomUUID().slice(0, 8)}.cindy`), {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id,
      name: id,
      kind: 'chip',
      version,
      entry: 'main.js',
      panel: { html: 'panel.html', title: id },
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
      ...(options.extraManifest ?? {}),
    }, { 'main.js': 'export default 1;', 'panel.html': '<main></main>' });
    const installed = await manager.install(pkg, {
      namespace: options.namespace === undefined ? 'local' : options.namespace,
      uiCapabilityApproved: true,
    });
    assert.ok(!('rejection' in installed), JSON.stringify(installed));
    return { pkg, ghost: installed.ghost, key: installedGhostStoragePart(installed.ghost) };
  }

  const primary = await install('panel-alpha');
  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId: 'fixture',
    manager,
    credentials,
    isProfileHeld: () => state.held,
    assertWritable: authority.assertWritable,
    getLoginEmail: () => null,
    getSession: () => undefined,
    requestFileConfirmation: async () => assert.fail('unexpected file confirmation'),
    invalidateFileConfirmations() {},
    publish() {},
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());

  const services = {
    plugins: runtime,
    profileDir: profile,
    captureWave4: owners.capture,
    admission: occupancy.admission,
    taskWriteAdmission: authority,
    generatedImages: {},
    hostAutoTitle: {},
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration },
    runtime: { owner: owner.dataOwnerId },
    layout,
    account: { realm: 'global', authenticated: true },
    eventHub: createEventHub(),
    hostWriteRefusal: () => state.held ? 'held' : null,
    profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker: {},
  };
  const source = { plugins: () => services.plugins, current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  start({
    ...source,
    rotate: async () => assert.fail('unexpected rotate'),
    im: { official: () => null },
    batch: batchOneSources(services as never, source as never),
  });
  t.after(owners.retire);

  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginLifecycle.bind(assembly);
  const ghostsService = createHostGhostsIpcService({
    getPlugins: () => runtime,
    getOwnerId: () => 'fixture',
    getMaker: () => assert.fail('unexpected maker'),
    assertWritable: authority.assertWritable,
    isOwnerCurrent: stamp => stamp.dataOwnerId === readOwner().dataOwnerId && stamp.ownerGeneration === readOwner().ownerGeneration,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    publishPush() {},
    validateTaskConfig: async () => assert.fail('unexpected task config'),
    getProvisionIdentity: () => null,
    getAuxiliaryModelLabel: () => null,
    getBuiltinGhostsDir: () => path.join(root, 'builtin'),
  });
  const ghostsBound = ghostsIpcBindings(testAssemblyContext({ getGhostsIpcService: () => ghostsService }));
  const handoffFolderEntry = findHostIpcEntry(HANDOFF_FOLDER)!;
  const entries = [...HOST_IPC_FAMILIES['wave4-plugin-lifecycle'], handoffFolderEntry];

  const route = createHostIpcRoute({
    entries,
    instanceId,
    readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable,
    bindings: Object.fromEntries(entries.map(({ channel }) => [
      channel,
      async (args: readonly unknown[], request: Parameters<typeof bound[string]>[1]) => {
        const handler = channel === HANDOFF_FOLDER ? ghostsBound[channel] : bound[channel];
        const value = await handler!(args, request);
        await afterCall?.();
        return value;
      },
    ])),
  });

  const serverToken = randomUUID();
  const server = createHostServer({
    token: serverToken,
    instanceId,
    ipcRoute: route,
    events: createEventHub(),
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function openWindow() {
    const doc = randomUUID();
    const connection = randomUUID();
    const headers = {
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const postRaw = (
      channel: string,
      body: object,
      opts: { signal?: AbortSignal; document?: string; ownerStamp?: unknown } = {},
    ) => {
      const entry = entries.find(e => e.channel === channel) ?? entries[0]!;
      return fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST',
        headers: {
          ...headers,
          'x-cindy-ipc-document': opts.document ?? doc,
          'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(entry),
        },
        body: JSON.stringify({ ...body, owner: opts.ownerStamp ?? readOwner() }),
        signal: opts.signal,
      });
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await postRaw(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = ((await opened.json()) as { result: string }).result;
    const post = (
      channel: string,
      args: readonly unknown[],
      opts: { signal?: AbortSignal; document?: string; ownerStamp?: unknown } = {},
    ) => postRaw(channel, { args, documentTicket: ticket }, opts);
    return {
      doc,
      ticket,
      headers,
      post,
      stop: () => stream.stop(),
      retire: () => postRaw(lifetime, { operation: 'retire', ticket, retiredAt: Date.now() }),
    };
  }

  return {
    root,
    profile,
    owner,
    state,
    manager,
    runtime,
    route,
    entries,
    primary,
    install,
    openWindow,
    setAfterCall: (fn: typeof afterCall) => { afterCall = fn; },
  };
}

test('contract schemas and result fields match all 6 new D3 panel/process channels', () => {
  for (const ch of [INSPECT, ACQUIRE, RELEASE, RESOLVE_MEDIA, HANDOFF_LIST, OPEN_RETIREMENT]) {
    const entry = findHostIpcEntry(ch);
    assert.ok(entry, ch);
    assert.equal(entry.nativeOnly, true, ch);
    assert.equal(entry.documentScope, 'connection', ch);
    assert.ok(wave4PluginLifecycle.resultFields[ch as keyof typeof wave4PluginLifecycle.resultFields], ch);
  }
  const inspectEntry = findHostIpcEntry(INSPECT)!;
  assert.equal(checkHostIpcArgs(inspectEntry, ['/tmp/a.cindy']), null);
  assert.notEqual(checkHostIpcArgs(inspectEntry, ['   ']), null);
  const acquireEntry = findHostIpcEntry(ACQUIRE)!;
  assert.equal(checkHostIpcArgs(acquireEntry, ['panel-alpha', null, 'view:panel']), null);
  assert.equal(checkHostIpcArgs(acquireEntry, ['panel-alpha', 'req-1', 'view:panel']), null);
  const mediaEntry = findHostIpcEntry(RESOLVE_MEDIA)!;
  assert.equal(checkHostIpcArgs(mediaEntry, ['cindy-ghost://a/preview/' + 'a'.repeat(64) + '.png', null, 'a']), null);
  assert.notEqual(checkHostIpcArgs(mediaEntry, ['cindy-ghost://a/preview/' + 'a'.repeat(64) + '.png', 'attach', 'a', 'leaked-token']), null);
  assert.equal(checkHostIpcValue(mediaEntry.result, { url: 'cindy-media://blobs/x.png', kind: 'image' }), null);
  assert.equal(checkHostIpcValue(mediaEntry.result, {
    url: 'cindy-media://blobs/x.mp4', kind: 'video', absPath: '/x.mp4', size: 12, name: 'x.mp4', ext: '.mp4', mimeType: 'video/mp4',
  }), null);
  const handoffEntry = findHostIpcEntry(HANDOFF_LIST)!;
  assert.equal(checkHostIpcValue(handoffEntry.result, []), null);
  assert.equal(checkHostIpcValue(handoffEntry.result, { files: [], source: null }), null);
  assert.equal(checkHostIpcValue(handoffEntry.result, undefined), null);
});

test('ghosts:inspect validates real packages, update targets, broker/reserved guards, and profile hold reads', async t => {
  const f = await fixture(t);
  const win = await f.openWindow();

  const remoteAttempt = await f.route.handle({
    channel: INSPECT,
    caller: 'device',
    headers: win.headers,
    body: { args: [f.primary.pkg], owner: f.owner },
  });
  assert.equal(remoteAttempt.status, 403);

  const okReply = await win.post(INSPECT, [f.primary.pkg]);
  assert.equal(okReply.status, 200);
  const okBody = (await okReply.json()) as { ok: true; result: { manifest: { id: string }; packageSha256: string; trust: { level: string }; unsupportedSlots: string[] } };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.result.manifest.id, 'panel-alpha');
  assert.match(okBody.result.packageSha256, /^[a-f0-9]{64}$/);
  assert.equal(okBody.result.trust.level, 'unverified');
  assert.deepEqual(okBody.result.unsupportedSlots, []);

  const approval = ghostInstallApprovalToken(f.primary.ghost.approval);
  const updateReply = await win.post(INSPECT, [f.primary.pkg, {
    expectedInstalledInstanceId: f.primary.key,
    expectedInstalledApproval: approval,
  }]);
  assert.equal(updateReply.status, 200);

  const staleReply = await win.post(INSPECT, [f.primary.pkg, {
    expectedInstalledInstanceId: f.primary.key,
    expectedInstalledApproval: 'approved:' + randomUUID(),
  }]);
  assert.equal(staleReply.status, 409);

  const brokerPkg = await writeTestCindyPackage(path.join(f.root, 'broker.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'broker-local',
    name: 'Broker Local',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    settingsHtml: 'settings.html',
    network: {
      hosts: ['api.example.invalid'],
      secrets: [{
        key: 'oauth',
        source: 'oauth',
        label: 'OAuth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: {
          authorizeUrl: 'https://api.example.invalid/auth',
          tokenUrl: 'https://api.example.invalid/token',
          clientId: 'broker-client',
          tokenBroker: 'feishu',
          redirectPort: 17872,
        },
      }],
    },
  }, { 'main.js': 'export default 1;', 'settings.html': '<main></main>' });
  const brokerReply = await win.post(INSPECT, [brokerPkg]);
  assert.equal(brokerReply.status, 500);
  const brokerBody = (await brokerReply.json()) as { ok?: boolean; error?: { code?: string } };
  assert.equal(brokerBody.ok, false);
  assert.equal(brokerBody.error?.code, 'GHOST_BROKER_MANUAL_INSTALL_NOT_AUTHORIZED');

  const noPortBrokerPkg = await writeTestCindyPackage(path.join(f.root, 'broker-noport.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'broker-noport',
    name: 'Broker NoPort',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    settingsHtml: 'settings.html',
    network: {
      hosts: ['api.example.invalid'],
      secrets: [{
        key: 'oauth',
        source: 'oauth',
        label: 'OAuth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: {
          authorizeUrl: 'https://api.example.invalid/auth',
          tokenUrl: 'https://api.example.invalid/token',
          clientId: 'broker-client',
          tokenBroker: 'feishu',
        },
      }],
    },
  }, { 'main.js': 'export default 1;', 'settings.html': '<main></main>' });
  const noPortReply = await win.post(INSPECT, [noPortBrokerPkg]);
  const noPortBody = (await noPortReply.json()) as { ok?: boolean; error?: { code?: string } };
  assert.equal(noPortBody.ok, false);
  assert.equal(noPortBody.error?.code, 'GHOST_BROKER_REDIRECT_PORT_REQUIRED');

  const reservedPkg = await writeTestCindyPackage(path.join(f.root, 'reserved.cindy'), {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'xd-publisher',
    name: 'Reserved',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
  }, { 'main.js': 'export default 1;' });
  const reservedReply = await win.post(INSPECT, [reservedPkg]);
  const reservedBody = (await reservedReply.json()) as { ok?: boolean; error?: { code?: string } };
  assert.equal(reservedBody.ok, false);
  assert.equal(reservedBody.error?.code, 'GHOST_ID_RESERVED');

  f.state.held = true;
  const heldReply = await win.post(INSPECT, [f.primary.pkg]);
  assert.equal(heldReply.status, 200);
  f.state.held = false;
});

test('ghosts:acquire-panel-slot and release-panel-slot enforce original-window isolation, queueing, requestId race, disconnect cleanup, and hold delivery', async t => {
  const f = await fixture(t);
  const win1 = await f.openWindow();
  const win2 = await f.openWindow();
  const key = f.primary.key;

  assert.equal(f.runtime.isPluginBusy(key), false);
  const firstReply = await win1.post(ACQUIRE, [key, 'req-1', 'scope-a']);
  assert.equal(firstReply.status, 200);
  const first = ((await firstReply.json()) as { result: { acquired: boolean; token: string | null } }).result;
  assert.equal(first.acquired, true);
  assert.ok(first.token);
  assert.equal(f.runtime.isPluginBusy(key), true);
  assert.equal(f.runtime.isPluginBusy('unrelated'), false);

  const parallelScopeReply = await win2.post(ACQUIRE, [key, 'req-b', 'scope-b']);
  assert.equal(parallelScopeReply.status, 200);
  const parallel = ((await parallelScopeReply.json()) as { result: { acquired: boolean; token: string | null } }).result;
  assert.equal(parallel.acquired, true);
  assert.ok(parallel.token);

  const foreignReleaseReply = await win2.post(RELEASE, [key, first.token!, 'scope-a']);
  assert.equal(foreignReleaseReply.status, 200);
  assert.deepEqual(((await foreignReleaseReply.json()) as { result: unknown }).result, { released: false });

  const queuedPromise = win2.post(ACQUIRE, [key, 'req-2', 'scope-a']);
  const cancelPromise = win1.post(ACQUIRE, [key, 'req-cancel', 'scope-a']);
  const cancelledReply = await win1.post(RELEASE, [key, 'req-cancel', 'scope-a']);
  assert.equal(cancelledReply.status, 200);
  assert.deepEqual(((await cancelledReply.json()) as { result: unknown }).result, { released: true });
  const cancelAcquireBody = (await (await cancelPromise).json()) as { result: { acquired: boolean; token: string | null } };
  assert.deepEqual(cancelAcquireBody.result, { acquired: false, token: null });

  f.state.held = true;
  const rel1Reply = await win1.post(RELEASE, [key, first.token!, 'scope-a']);
  assert.equal(rel1Reply.status, 200);
  assert.deepEqual(((await rel1Reply.json()) as { result: unknown }).result, { released: true });

  const promotedReply = await queuedPromise;
  assert.equal(promotedReply.status, 200);
  const promoted = ((await promotedReply.json()) as { result: { acquired: boolean; token: string | null } }).result;
  assert.equal(promoted.acquired, true);
  assert.ok(promoted.token && promoted.token !== first.token);
  f.state.held = false;

  const relByReqIdReply = await win2.post(RELEASE, [key, 'req-2', 'scope-a']);
  assert.equal(relByReqIdReply.status, 200);
  assert.deepEqual(((await relByReqIdReply.json()) as { result: unknown }).result, { released: true });

  const win1Again = ((await (await win1.post(ACQUIRE, [key, 'req-3', 'scope-a'])).json()) as { result: { acquired: boolean; token: string | null } }).result;
  assert.equal(win1Again.acquired, true);
  const waitOnRetire = win2.post(ACQUIRE, [key, 'req-4', 'scope-a']);
  const retired = await win1.retire();
  assert.equal(retired.status, 200);
  const afterRetire = ((await (await waitOnRetire).json()) as { result: { acquired: boolean; token: string | null } }).result;
  assert.equal(afterRetire.acquired, true);
  assert.ok(afterRetire.token);

  const relParallel = await win2.post(RELEASE, [key, parallel.token!, 'scope-b']);
  assert.equal(relParallel.status, 200);
  const relAfter = await win2.post(RELEASE, [key, afterRetire.token!, 'scope-a']);
  assert.equal(relAfter.status, 200);
  assert.equal(f.runtime.isPluginBusy(key), false);
});

test('ghosts:resolve-panel-media resolves real image & video blobs and rejects unauthorized or drifted targets', async t => {
  const f = await fixture(t);
  const win = await f.openWindow();
  const key = f.primary.key;

  const img = await hostMediaIngest.ingestMedia({
    buffer: PNG_1X1,
    mimeType: 'image/png',
    isCache: false,
    refs: [{ refKind: 'ghost-gallery', refId: key, originKind: 'ghost', originId: key }],
  });
  const vid = await hostMediaIngest.ingestMedia({
    buffer: MP4_HEADER,
    mimeType: 'video/mp4',
    isCache: false,
    refs: [{ refKind: 'ghost-gallery', refId: key, originKind: 'ghost', originId: key }],
  });
  const foreignImg = await hostMediaIngest.ingestMedia({
    buffer: Buffer.concat([PNG_1X1, Buffer.from('other')]),
    mimeType: 'image/png',
    isCache: false,
    refs: [{ refKind: 'ghost-gallery', refId: 'other-plugin', originKind: 'ghost', originId: 'other-plugin' }],
  });

  const imgUri = `cindy-ghost://panel-alpha/preview/${img.hash}.png`;
  const vidUri = `cindy-ghost://panel-alpha/media/${vid.hash}.mp4`;
  const foreignUri = `cindy-ghost://panel-alpha/preview/${foreignImg.hash}.png`;

  const imgReply = await win.post(RESOLVE_MEDIA, [imgUri, 'attach', key]);
  assert.equal(imgReply.status, 200);
  const imgBody = (await imgReply.json()) as { result: { kind: string; url: string } };
  assert.equal(imgBody.result.kind, 'image');
  assert.equal(imgBody.result.url, img.url);

  const vidReply = await win.post(RESOLVE_MEDIA, [vidUri, 'menu', key]);
  assert.equal(vidReply.status, 200);
  const vidBody = (await vidReply.json()) as { result: { kind: string; url: string; size: number; mimeType: string; absPath: string } };
  assert.equal(vidBody.result.kind, 'video');
  assert.equal(vidBody.result.url, vid.url);
  assert.equal(vidBody.result.size, MP4_HEADER.length);
  assert.equal(vidBody.result.mimeType, 'video/mp4');
  assert.equal(fs.existsSync(vidBody.result.absPath), true);

  const legacyReply = await win.post(RESOLVE_MEDIA, [imgUri]);
  assert.equal(legacyReply.status, 200);

  const foreignReply = await win.post(RESOLVE_MEDIA, [foreignUri, 'attach', key]);
  assert.equal(foreignReply.status, 404);

  const canRead = await ledger.ghostCanRead(img.hash, key);
  assert.equal(canRead, true);
});

test('ghosts:handoff-list returns real files, sourced receipts coordinated with ghosts:handoff-folder, revoke, and write admission', async t => {
  const f = await fixture(t);
  const win = await f.openWindow();
  const key = f.primary.key;

  const [imported] = await f.runtime.handoff.import(key, [{ name: 'notes.txt', bytes: Buffer.from('hello handoff') }], () => {});
  assert.ok(imported);

  const plainReply = await win.post(HANDOFF_LIST, [key]);
  assert.equal(plainReply.status, 200);
  const plainFiles = ((await plainReply.json()) as { result: Array<{ ref: string; name: string }> }).result;
  assert.equal(plainFiles.length, 1);
  assert.equal(plainFiles[0]?.name, 'notes.txt');

  const sourcedReply = await win.post(HANDOFF_LIST, [key, true]);
  assert.equal(sourcedReply.status, 200);
  const sourced = ((await sourcedReply.json()) as { result: { files: Array<{ ref: string }>; source: string | null } }).result;
  assert.equal(sourced.files.length, 1);
  assert.ok(sourced.source);

  const slash = sourced.source!.indexOf('/');
  const identity = sourced.source!.slice(slash + 1);
  const expectedDir = handoffDirectory(f.runtime.handoff.currentRoot(), key);
  assert.ok(expectedDir);
  assert.equal(identity, expectedDir.identity);

  const folderReply = await win.post(HANDOFF_FOLDER, [key, key, identity]);
  assert.equal(folderReply.status, 200);
  assert.equal(((await folderReply.json()) as { result: string | null }).result, expectedDir.dir);

  const revokeReply = await win.post(HANDOFF_LIST, [key, sourced.source!]);
  assert.equal(revokeReply.status, 200);
  const revokeBody = (await revokeReply.json()) as { ok: true; result?: unknown };
  assert.equal(revokeBody.ok, true);
  assert.equal(revokeBody.result, undefined);

  f.state.held = true;
  const heldWriteReply = await win.post(HANDOFF_LIST, [key, true]);
  assert.equal(heldWriteReply.status, 409);
  f.state.held = false;

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed?: number; first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    t.diagnostic('plugin-panels handoff/hold slow-fs seed=' + String(trace.seed ?? '') + ' max ms=' + Math.max(...trace.first));
  }
});

test('ghosts:open-retirement verifies real retired plugin state and rejects non-retired, invalid, and owner-switched calls', async t => {
  const f = await fixture(t);
  const win = await f.openWindow();

  const missingReply = await win.post(OPEN_RETIREMENT, ['panel-alpha']);
  assert.equal(missingReply.status, 404);

  const invalidReply = await win.post(OPEN_RETIREMENT, ['../bad']);
  assert.equal(invalidReply.status, 400);

  const raw = { schemaVersion: 3, id: 'ios-simulator', name: 'Simulator', version: '1.0.0', minCindyVersion: '0.1.0', entry: 'main.js' };
  const validated = validateGhostManifest(raw);
  assert.ok(validated.ok);
  const dir = f.runtime.root('cindy-brain', raw.id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ghost.json'), JSON.stringify(raw));
  await new GhostInstallReceiptStore(() => f.runtime.root('ghost-install-state')).write(createGhostInstallReceipt({
    manifest: validated.manifest,
    localeResources: {},
    enabled: true,
    skillContentSha256: {},
    trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
  }));

  f.state.held = true;
  const retiredReply = await win.post(OPEN_RETIREMENT, ['ios-simulator']);
  assert.equal(retiredReply.status, 200);
  assert.deepEqual(((await retiredReply.json()) as { result: unknown }).result, { ok: true });
  f.state.held = false;

  commitVolatileAppSession('cloud', 'other-owner', true);
  const switchedReply = await win.post(OPEN_RETIREMENT, ['ios-simulator'], { ownerStamp: f.owner });
  assert.equal(switchedReply.status, 409);
});
