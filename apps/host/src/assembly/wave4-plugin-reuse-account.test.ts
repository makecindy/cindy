import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { GhostAccountReuseGroup } from '../../../desktop/src/shared/pluginAccountReuse.js';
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

const channel = 'ghosts:reuse-account';
const reusableChannel = 'ghosts:reusable-accounts';
const lifetime = 'internal:document-lifetime';
const host = 'api.example.invalid';
const inject = { header: 'Authorization', format: 'Bearer {value}' };
const oauth = {
  authorizeUrl: 'https://' + host + '/auth',
  tokenUrl: 'https://' + host + '/token',
  scopes: ['read'],
  clientId: 'fixture',
  redirectPort: 43117,
};

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'wave4-plugin-reuse-'));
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
  const state = { held: false, generation: 1, leaseCurrent: true, writes: 0 };
  const pushes: Array<{ channel: string; payload: unknown }> = [];
  let afterVaultWrite: ((key: string) => void) | undefined;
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
  const instanceId = 'reuse-host';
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

  async function install(id: string, options: { source?: boolean } = {}) {
    const pkg = await writeTestCindyPackage(path.join(root, id + '.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id,
      name: id,
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      settingsHtml: 'settings.html',
      network: {
        hosts: [host],
        secrets: [
          { key: 'login', label: 'Login', source: 'oauth', oauth, inject },
          { key: 'pat', label: 'PAT', inject },
        ],
        ...(options.source && {
          connections: [{ key: 'server', label: 'Server', hint: 'Server', inject }],
        }),
      },
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    }, { 'main.js': 'export default 1;', 'settings.html': '<main></main>' });
    const installed = await manager.install(pkg, {
      namespace: 'local',
      uiCapabilityApproved: true,
    });
    assert.ok(!('rejection' in installed), JSON.stringify(installed));
    return installedGhostStoragePart(installed.ghost);
  }

  const sourceId = await install('reuse-source', { source: true });
  const targetId = await install('reuse-target');
  const asleepId = await install('reuse-asleep');

  const baseStore = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const credentials = {
    read: (key: string) => baseStore.read(key),
    write(key: string, value: string) {
      baseStore.write(key, value);
      state.writes++;
      afterVaultWrite?.(key);
    },
    remove(key: string) {
      state.writes++;
      return baseStore.remove(key);
    },
  };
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
    publish(eventChannel, payload) { pushes.push({ channel: eventChannel, payload }); },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
  });
  t.after(() => runtime.close());

  assert.ok(runtime.secret.storeGhostSecret(sourceId, 'pat', 'fixture-saved-token'));
  assert.ok(runtime.secret.storeGhostSecret(
    sourceId,
    'server-connections',
    JSON.stringify({ connections: [{ id: 'conn-1', host, label: 'Server One' }] }),
  ));
  assert.ok(runtime.secret.storeGhostSecret(sourceId, 'server-token-conn-1', 'fixture-conn-token'));
  assert.ok(runtime.secret.storeGhostSecret(
    sourceId,
    'login-accounts',
    JSON.stringify({ accounts: [{ id: 'oauth-1', label: 'Primary OAuth', status: 'connected', authScopes: ['read'] }] }),
  ));
  await runtime.setEnabled(asleepId, false);
  assert.equal(runtime.getGhost(asleepId)?.enabled, false);
  state.writes = 0;
  pushes.length = 0;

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
    currentSessionToken: null,
    accountUser: null,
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
    isOwnerCurrent: stamp => stamp.dataOwnerId === 'fixture' && stamp.ownerGeneration === readOwner().ownerGeneration,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    publishPush() {},
    validateTaskConfig: async () => assert.fail('unexpected task config'),
    getProvisionIdentity: () => null,
    getAuxiliaryModelLabel: () => null,
    getBuiltinGhostsDir: () => path.join(root, 'builtin'),
  });
  const reusableEntry = findHostIpcEntry(reusableChannel)!;
  const entries = [...HOST_IPC_FAMILIES['wave4-plugin-lifecycle'], reusableEntry];
  const ghostsBound = ghostsIpcBindings(testAssemblyContext({ getGhostsIpcService: () => ghostsService }));
  const route = createHostIpcRoute({
    entries,
    instanceId,
    readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable,
    bindings: {
      ...Object.fromEntries(HOST_IPC_FAMILIES['wave4-plugin-lifecycle'].map(({ channel: key }) => [
        key,
        async (args: readonly unknown[], request: Parameters<typeof bound[string]>[1]) => {
          const value = await bound[key]!(args, request);
          await afterCall?.();
          return value;
        },
      ])),
      [reusableChannel]: ghostsBound[reusableChannel]!,
    },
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
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const entry = findHostIpcEntry(channel)!;

  async function window() {
    const doc = randomUUID();
    const connection = randomUUID();
    const headersFor = (stamp = readOwner()) => ({
      authorization: 'Bearer ' + serverToken,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': stamp.dataOwnerId!,
      'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    });
    const post = (
      targetChannel: string,
      body: object,
      options: { signal?: AbortSignal; document?: string; contract?: string; stamp?: ReturnType<typeof readOwner> } = {},
    ) => {
      const targetEntry = entries.find(item => item.channel === targetChannel) ?? entry;
      const stamp = options.stamp ?? owner;
      return fetch(url + '/api/ipc/' + encodeURIComponent(targetChannel), {
        method: 'POST',
        headers: {
          ...headersFor(stamp),
          'x-cindy-ipc-document': options.document ?? doc,
          'content-type': 'application/json',
          'x-cindy-ipc-contract': options.contract ?? hostIpcFingerprint(targetEntry),
        },
        body: JSON.stringify({ ...body, owner: stamp }),
        signal: options.signal,
      });
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers: headersFor(owner), signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result as string;
    return {
      doc,
      ticket,
      headers: headersFor(owner),
      post,
      reuse: (id: unknown, payload: unknown, signal?: AbortSignal) =>
        post(channel, { args: [id, payload], documentTicket: ticket }, { signal }),
      listReusable: async (id: string) => {
        const res = await post(reusableChannel, { args: [id] });
        assert.equal(res.status, 200);
        return (await res.json()).result as GhostAccountReuseGroup[];
      },
      retire: () => post(lifetime, { operation: 'retire', ticket }),
      disconnect: () => stream.stop(),
    };
  }

  return {
    state,
    pushes,
    runtime,
    manager,
    route,
    entry,
    owner,
    sourceId,
    targetId,
    asleepId,
    window,
    release: occupancy.release,
    setAfterVaultWrite(fn?: (key: string) => void) { afterVaultWrite = fn; },
    setAfterCall(fn?: () => void | Promise<void>) { afterCall = fn; },
  };
}

test('ghosts:reuse-account contract validates connect, disconnect and result shapes strictly', () => {
  const entry = findHostIpcEntry(channel);
  assert.ok(entry);
  assert.equal(entry.nativeOnly, true);
  assert.equal(entry.documentScope, 'connection');
  assert.equal(entry.access, 'write');
  assert.equal(entry.awaitsAcceptedWork, true);

  const validArgs: unknown[][] = [
    ['target', { kind: 'connect', secretKey: 'pat', source: { kind: 'secret', instanceKey: 'source', secretKey: 'pat', accountId: 'saved' } }],
    ['target', { kind: 'connect', secretKey: 'pat', source: { kind: 'connection', instanceKey: 'source', secretKey: 'server', accountId: 'conn-1' } }],
    ['target', { kind: 'connect', secretKey: 'login', source: { instanceKey: 'source', secretKey: 'login', accountId: 'oauth-1' } }],
    ['target', { kind: 'disconnect', secretKey: 'pat', accountId: 'saved' }],
  ];
  for (const args of validArgs) {
    assert.equal(checkHostIpcArgs(entry, args), null, JSON.stringify(args));
  }

  const invalidArgs: unknown[][] = [
    [],
    ['target'],
    ['   ', { kind: 'disconnect', secretKey: 'pat', accountId: 'saved' }],
    ['target', { kind: 'connect', secretKey: 'pat' }],
    ['target', { kind: 'connect', secretKey: 'pat', source: { kind: 'oauth', instanceKey: 'source', secretKey: 'pat', accountId: 'saved' } }],
    ['target', { kind: 'connect', secretKey: 'pat', source: { instanceKey: 'source', secretKey: 'pat', accountId: 'saved', extra: true } }],
    ['target', { kind: 'disconnect', secretKey: 'pat' }],
    ['target', { kind: 'disconnect', secretKey: '   ', accountId: 'saved' }],
    ['target', { kind: 'remove', secretKey: 'pat', accountId: 'saved' }],
  ];
  for (const args of invalidArgs) {
    assert.notEqual(checkHostIpcArgs(entry, args), null, 'accepted ' + JSON.stringify(args));
  }

  assert.equal(checkHostIpcValue(entry.result, { ok: true }, channel), null);
  assert.equal(checkHostIpcValue(entry.result, { ok: false, error: 'INVALID_CONFIG' }, channel), null);
  for (const bad of [{}, { ok: true, error: 'INVALID_CONFIG' }, { ok: false }, { ok: false, error: '' }, { ok: true, extra: 1 }]) {
    assert.notEqual(checkHostIpcValue(entry.result, bad, channel), null, 'accepted ' + JSON.stringify(bad));
  }
});

test('ghosts:reuse-account connects and disconnects saved secrets, connections and OAuth accounts end-to-end', async t => {
  const f = await fixture(t);
  const a = await f.window();

  const savedConnect = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'pat', accountId: 'saved' },
  });
  assert.equal(savedConnect.status, 200);
  assert.deepEqual((await savedConnect.json()).result, { ok: true });
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat')?.value, 'fixture-saved-token');
  assert.equal(f.pushes.filter(item => item.channel === 'ghosts:changed').length, 1);

  const afterSavedConnect = await a.listReusable(f.targetId);
  assert.equal(afterSavedConnect.find(g => g.key === 'pat')?.accounts.length, 1);

  const savedDisconnect = await a.reuse(f.targetId, {
    kind: 'disconnect',
    secretKey: 'pat',
    accountId: 'saved',
  });
  assert.equal(savedDisconnect.status, 200);
  assert.deepEqual((await savedDisconnect.json()).result, { ok: true });
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat'), null);
  assert.equal(f.pushes.filter(item => item.channel === 'ghosts:changed').length, 2);

  const connConnect = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'connection', instanceKey: f.sourceId, secretKey: 'server', accountId: 'conn-1' },
  });
  assert.equal(connConnect.status, 200);
  assert.deepEqual((await connConnect.json()).result, { ok: true });
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat')?.value, 'fixture-conn-token');

  const connDisconnect = await a.reuse(f.targetId, {
    kind: 'disconnect',
    secretKey: 'pat',
    accountId: 'conn-1',
  });
  assert.equal(connDisconnect.status, 200);
  assert.deepEqual((await connDisconnect.json()).result, { ok: true });
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat'), null);

  const oauthConnect = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'login',
    source: { instanceKey: f.sourceId, secretKey: 'login', accountId: 'oauth-1' },
  });
  assert.equal(oauthConnect.status, 200);
  assert.deepEqual((await oauthConnect.json()).result, { ok: true });

  const oauthReconnect = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'login',
    source: { instanceKey: f.sourceId, secretKey: 'login', accountId: 'oauth-1' },
  });
  assert.equal(oauthReconnect.status, 200);
  assert.deepEqual((await oauthReconnect.json()).result, { ok: true });

  const afterOauth = await a.listReusable(f.targetId);
  const linkedAccounts = afterOauth.find(g => g.key === 'login')?.accounts ?? [];
  assert.equal(linkedAccounts.length, 1);

  const oauthDisconnect = await a.reuse(f.targetId, {
    kind: 'disconnect',
    secretKey: 'login',
    accountId: linkedAccounts[0]!.id,
  });
  assert.equal(oauthDisconnect.status, 200);
  assert.deepEqual((await oauthDisconnect.json()).result, { ok: true });
  assert.equal((await a.listReusable(f.targetId)).find(g => g.key === 'login')?.accounts.length, 0);

  const missingOauth = await a.reuse(f.targetId, {
    kind: 'disconnect',
    secretKey: 'login',
    accountId: 'missing-account',
  });
  assert.equal(missingOauth.status, 404);

  const badSource = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'missing', accountId: 'saved' },
  });
  assert.equal(badSource.status, 200);
  assert.deepEqual((await badSource.json()).result, { ok: false, error: 'INVALID_CONFIG' });

  const asleepConnect = await a.reuse(f.asleepId, {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'pat', accountId: 'saved' },
  });
  assert.equal(asleepConnect.status, 403);

  const missingSecret = await a.reuse(f.targetId, {
    kind: 'disconnect',
    secretKey: 'unknown-secret',
    accountId: 'saved',
  });
  assert.equal(missingSecret.status, 404);

  const missingPlugin = await a.reuse('missing-plugin', {
    kind: 'disconnect',
    secretKey: 'pat',
    accountId: 'saved',
  });
  assert.equal(missingPlugin.status, 409);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    t.diagnostic('reuse-account slow-fs max ms=' + Math.max(...trace.first));
  }
});

test('ghosts:reuse-account enforces original window, caller trust, contract fingerprint and document retirement', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  const payload = {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'pat', accountId: 'saved' },
  };

  assert.equal((await a.post(channel, { args: [f.targetId, payload] })).status, 403);
  assert.equal((await b.post(channel, { args: [f.targetId, payload], documentTicket: a.ticket })).status, 403);
  assert.equal((await a.post(channel, { args: [f.targetId, payload], documentTicket: a.ticket }, { contract: '0'.repeat(16) })).status, 409);
  assert.equal((await a.post(channel, { args: [f.targetId, { kind: 'connect' }], documentTicket: a.ticket })).status, 400);
  assert.equal((await f.route.handle({
    channel,
    caller: 'device',
    trustedNativeClient: true,
    headers: { ...a.headers, 'x-cindy-ipc-document': a.doc, 'x-cindy-ipc-contract': hostIpcFingerprint(f.entry) },
    body: { args: [f.targetId, payload], documentTicket: a.ticket, owner: f.owner },
  })).status, 403);
  assert.equal((await f.route.handle({
    channel,
    caller: 'local',
    trustedNativeClient: false,
    headers: { ...a.headers, 'x-cindy-ipc-document': a.doc, 'x-cindy-ipc-contract': hostIpcFingerprint(f.entry) },
    body: { args: [f.targetId, payload], documentTicket: a.ticket, owner: f.owner },
  })).status, 403);
  assert.equal(f.state.writes, 0);

  const lockEntered = Promise.withResolvers<void>();
  const lockRelease = Promise.withResolvers<void>();
  const holding = f.runtime.authorization.withMutationLock(f.targetId, () => {
    lockEntered.resolve();
    return lockRelease.promise;
  });
  await lockEntered.promise;
  const queued = a.reuse(f.targetId, payload);
  assert.equal((await a.retire()).status, 200);
  lockRelease.resolve();
  await holding;
  assert.notEqual((await queued).status, 200);
  assert.equal(f.state.writes, 0);
  assert.equal(f.pushes.length, 0);
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat'), null);

  const nextDoc = randomUUID();
  const opened = await a.post(lifetime, { operation: 'open', born: Date.now() }, { document: nextDoc });
  assert.equal(opened.status, 200);
  const nextTicket = (await opened.json()).result as string;
  assert.notEqual((await a.reuse(f.targetId, payload)).status, 200);
  const renewed = await a.post(channel, { args: [f.targetId, payload], documentTicket: nextTicket }, { document: nextDoc });
  assert.equal(renewed.status, 200);
  assert.deepEqual((await renewed.json()).result, { ok: true });

  const abortEntered = Promise.withResolvers<void>();
  const abortRelease = Promise.withResolvers<void>();
  const abortLock = f.runtime.authorization.withMutationLock(f.targetId, () => {
    abortEntered.resolve();
    return abortRelease.promise;
  });
  await abortEntered.promise;
  const cancel = new AbortController();
  const writesBeforeAbort = f.state.writes;
  const aborted = assert.rejects(
    b.reuse(f.targetId, { kind: 'disconnect', secretKey: 'pat', accountId: 'saved' }, cancel.signal),
    { name: 'AbortError' },
  );
  cancel.abort();
  abortRelease.resolve();
  await abortLock;
  await aborted;
  assert.equal(f.state.writes, writesBeforeAbort);
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat')?.value, 'fixture-saved-token');
});

test('ghosts:reuse-account blocks queued hold, source disable, account switch and late reply, while preserving committed hold receipt', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  const connect = {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'pat', accountId: 'saved' },
  };

  f.state.held = true;
  f.state.generation++;
  assert.notEqual((await a.reuse(f.targetId, connect)).status, 200);
  assert.equal(f.state.writes, 0);
  f.state.held = false;

  const holdEntered = Promise.withResolvers<void>();
  const holdRelease = Promise.withResolvers<void>();
  const holdLock = f.runtime.authorization.withMutationLock(f.targetId, () => {
    holdEntered.resolve();
    return holdRelease.promise;
  });
  await holdEntered.promise;
  const queuedHold = a.reuse(f.targetId, connect);
  f.state.held = true;
  f.state.generation++;
  holdRelease.resolve();
  await holdLock;
  assert.notEqual((await queuedHold).status, 200);
  assert.equal(f.state.writes, 0);
  assert.equal(f.pushes.length, 0);
  f.state.held = false;

  const disableEntered = Promise.withResolvers<void>();
  const disableRelease = Promise.withResolvers<void>();
  const disableLock = f.runtime.authorization.withMutationLock(f.targetId, () => {
    disableEntered.resolve();
    return disableRelease.promise;
  });
  await disableEntered.promise;
  const queuedDisable = a.reuse(f.targetId, connect);
  await f.runtime.setEnabled(f.sourceId, false);
  assert.equal(f.runtime.getGhost(f.sourceId)?.enabled, false);
  disableRelease.resolve();
  await disableLock;
  const disabledRes = await queuedDisable;
  if (disabledRes.status === 200) {
    assert.deepEqual((await disabledRes.json()).result, { ok: false, error: 'INVALID_CONFIG' });
  }
  assert.equal(f.state.writes, 0);
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat'), null);
  await f.runtime.setEnabled(f.sourceId, true);
  assert.equal(f.runtime.getGhost(f.sourceId)?.enabled, true);

  f.setAfterVaultWrite(key => {
    if (!key.includes('reused-credential') && !key.includes('hint') && key.endsWith('_pat')) {
      f.state.held = true;
      f.state.generation++;
    }
  });
  const committedWhileHeld = await a.reuse(f.targetId, connect);
  f.setAfterVaultWrite(undefined);
  assert.equal(committedWhileHeld.status, 200);
  assert.deepEqual((await committedWhileHeld.json()).result, { ok: true });
  assert.equal(f.state.held, true);
  assert.equal(f.runtime.authorization.resolveSavedCredential(f.targetId, 'pat')?.value, 'fixture-saved-token');
  assert.notEqual((await a.reuse(f.targetId, { kind: 'disconnect', secretKey: 'pat', accountId: 'saved' })).status, 200);
  f.state.held = false;

  f.setAfterCall(() => { commitVolatileAppSession('cloud', 'successor', true); });
  const lateAccountSwitch = await b.reuse(f.targetId, { kind: 'disconnect', secretKey: 'pat', accountId: 'saved' });
  f.setAfterCall(undefined);
  assert.notEqual(lateAccountSwitch.status, 200);
  assert.notEqual((await b.reuse(f.targetId, connect)).status, 200);
  commitVolatileAppSession('cloud', 'fixture', true);
  assert.notEqual((await b.reuse(f.targetId, connect)).status, 200);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    t.diagnostic('reuse-account hold/switch slow-fs max ms=' + Math.max(...trace.first));
  }
});

test('ghosts:reuse-account rejects calls after profile occupancy lease is released', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.release();
  const res = await a.reuse(f.targetId, {
    kind: 'connect',
    secretKey: 'pat',
    source: { kind: 'secret', instanceKey: f.sourceId, secretKey: 'pat', accountId: 'saved' },
  });
  assert.notEqual(res.status, 200);
  assert.equal(f.state.writes, 0);
});
