import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createHostServerApi } from '../server-api.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchOneSources, batchThreeSources, createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.js';
import { getCurrentDbClientSnapshot, clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { createHostAutoReview } from '../agent/auto-review.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostSshRuntime } from '../ssh/runtime.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.js';

const family = 'wave4-ssh';
const entries = HOST_IPC_FAMILIES[family];
const entry = entries[0];
const dismiss = 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade';
const generate = 'worktree:generate-name';
const task = { taskText: 'Fix the branch label' };
const manager = { hostId: 'isolated', agent: 'pi' };

let migratedDatabase: Buffer | undefined;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-ssh-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'import');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const state = { held: false, generation: 0, live: true, device: false, active: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const admission = occupancy.admission;
  assert.ok(admission);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  const instanceId = randomUUID();
  const original = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({
    profileDir: profile, instanceId, admission: () => admission, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: writable.assertWritable,
    heldReason: writable.reason, profileHoldGeneration: () => state.generation, orca: () => null, maker: () => maker,
    captureDocument: (request, lease) => confirmations.captureDocument(request, getActiveDataOwnerPushStamp, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const unused = (): never => assert.fail('Unexpected operation outside the SSH family');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  if (migratedDatabase) fs.writeFileSync(ownerDatabasePath(profile, 'owner-a'), migratedDatabase, { flag: 'wx' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = opened.db;
  migratedDatabase ??= db.serialize();
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-a');
  const owner = getCurrentDbClientSnapshot()!;
  t.after(() => { clearCurrentDbClient(client); db.close(); });
  const ownerRoot = ownerScopedUserDataPath();
  const isCurrent = () => state.active && readSessionOwnerStamp()?.dataOwnerId === 'owner-a' && getCurrentDbClientSnapshot() === owner;
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const holdGeneration = () => state.generation;
  const received: unknown[] = [];
  const requests: string[] = [];
  const local = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      requests.push(JSON.stringify(payload));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Fix branch label' } }] }));
    });
  });
  await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(() => { local.closeAllConnections(); return new Promise<void>(resolve => local.close(() => resolve())); });
  const endpoint = 'http://127.0.0.1:' + (local.address() as import('node:net').AddressInfo).port;
  fs.mkdirSync(ownerRoot, { recursive: true });
  setXdGatewayModels([{ id: 'deepseek/deepseek-v4-flash', agents: ['claude-code', 'codex', 'pi'] }]);
  t.after(() => setXdGatewayModels([]));
  fs.writeFileSync(ownerScopedUserDataPath('auxiliary-model-settings.json'), JSON.stringify({ models: ['litellm-deepseek-v4-flash'] }));
  getModelAccessCredentialsStore().setServerCredentials(endpoint);
  const serverApi = createHostServerApi({ token: () => 'fixture', locale: () => 'en', refresh: unused, invalidate: unused });
  const record = (message: string) => { received.push(message); };
  const log = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child() { return log; } };
  const maker = new Maker({ agents: {}, storage: new OwnerSessionStorage({ db: () => client }), logger: log });
  const providerConfig = createHostProviderConfig({ profileDir: profile, ownerId: 'owner-a', credentials, openExternal: unused });
  t.after(providerConfig.close);
  const autoReview = createHostAutoReview({ userDataDir: profile, providerConfig, logger: log,
    getMaker: () => maker,
    gateway: { endpoint, credential: 'synthetic' } as Parameters<typeof createHostAutoReview>[0]['gateway'] });
  const hostSsh = createHostSshRuntime({
    profileDir: profile, owner: getActiveDataOwnerPushStamp, db: getCurrentDbClientSnapshot, logger: log,
    configFiles: { user: path.join(root, 'config'), managed: path.join(root, 'managed') },
    isOwnerBoundaryPending: isAppSessionBoundaryPending, profileHold: writable.reason, holdGeneration, requestWindow: unused,
  }, {
    profileDir: profile, homeDir: root, deviceRecord: path.join(ownerRoot, 'devices'), maker: () => maker,
    busy: unused, controlDisabled: unused, gateway: unused, logger: log, bundle: { cc: '', pi: '' },
    publish(channel, payload) { received.push({ channel, payload }); },
  });
  t.after(() => hostSsh.close());
  const access = { authorized: true, ends: 0, beforeEnd: undefined as (() => Promise<void>) | undefined };
  function startLink(desktop = false) {
    const instance = createHostDeviceLink({
      ...(desktop && { settingsAuthority: 'desktop' as const }),
      profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'fixture',
      getWsUrl: unused, getToken: unused, canRegister: () => access.authorized,
      profileHold: writable.reason, profileHoldGeneration: holdGeneration,
      invoke: unused, subscribe: () => () => {}, createRuntimeSession: unused, closeRuntimeSession: unused,
      atContext: unused, abortRuntimeSession: unused, send: unused, preparePiSkillRuntime: unused,
      onProjectTaskStatus: unused, assertRemoteInputControlBoundary: unused, setExtraDirs: unused,
      piSubagent: { control: unused, stopDetachedTask: unused, getLiveSession: () => undefined },
      isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
      isSessionClaimed: async () => false, disableShareAvailability: async () => {},
      sshAccessMachine: {
        platform: 'linux', homeDir: () => path.join(root, 'synthetic-home'),
        detectCloudGuest: async () => false, probeSshd: async () => false,
        readEndpointFacts: async () => ({ user: 'test', port: 22, lanAddresses: [], mdnsName: null, hostKeys: [] }),
        readPublicIpv4: async () => null, connectTunnel: unused,
        terminator: {
          endsKeySessions: true,
          terminateFingerprints: async () => ({ supported: true, terminated: 0, unmapped: 0 }),
          async terminateAll(check) {
            await access.beforeEnd?.();
            check?.();
            access.ends++;
            return { supported: true, terminated: 1, unmapped: 0 };
          },
        },
      },
    });
    t.after(() => instance.stop());
    return instance;
  }
  let link: ReturnType<typeof startLink> | null = null;
  const live = createLiveRuntimePorts({
    lease: () => admission, holdGeneration, assertWritable: writable.assertWritable, device: () => link,
    memory: unused, gateway: unused, pluginRevision: unused, protection: unused,
  });
  live.beginStartup()({ current: isCurrent, credentials: { read: unused, write: unused, remove: unused, encrypt: unused, decrypt: unused } });
  t.after(live.retire);
  const services = {
    ...live.ports,
    hostSsh, layout, profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp, serverApi,
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable, profileHoldGeneration: holdGeneration },
    captureWave4: owners.capture, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: holdGeneration, profileHoldReason: writable.reason },
    profileHolds: createProfileHoldNotifier(), hostLog: log, ownerBoundary: createOwnerBoundaryStop({ beginStop: () => { state.active = false; } }),
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused }, agentGraph: { maker, autoReview }, currentGateway: () => null,
    account: { realm: 'global' }, currentSessionToken: 'fixture',
  };
  const third = batchThreeSources(services as unknown as Parameters<typeof batchThreeSources>[0], {
    current: isCurrent, layout: { ...layout, configDir: root }, plugins: unused,
    groupEntry: () => null, market: { catalog: unused }, refresh: unused, invalidate: unused, sessionCreated: unused,
    background: unused, getScheduler: unused, codexAuthInjection: unused, idleMaintenance: () => null,
  });
  const { realm, ssh, sshAccess } = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0],
    { current: isCurrent } as Parameters<typeof batchOneSources>[1]);
  (await owners.beginStartup())({ current: isCurrent, im: { official: unused }, rotate: unused, third, batch: { realm, ssh, sshAccess } });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 4);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({
    instanceId, token, events: eventHub, readSessionOwnerStamp, isOwnerReady: () => !!readSessionOwnerStamp(),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => {
        const owner = readSessionOwnerStamp();
        return owner && register(doc, owner, deliver);
      } });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const handle = () => route.handle(requestSignal
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      const response = await (state.device ? runDeviceLinkInvokeContext({
        controllerDeviceId: 'phone', channel: request.channel,
      }, handle) : handle());
      if (!entries.some(item => item.channel === request.channel) || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function openWindow() {
    const owner = getActiveDataOwnerPushStamp();
    const connection = randomUUID();
    const document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = async (name: string, body: object, doc = document, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(item => item.channel === name) ?? entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    for (const item of entries) {
      assert.equal(item.documentScope, 'connection');
      assert.equal(item.nativeOnly, true);
      assert.deepEqual(item.audience, ['local']);
      assert.equal((await post(item.channel, { args: [] })).status, 403, item.channel);
    }
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent(event) { received.push(event); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, ticket,
      call: (suffix: string, args: unknown[] = [], documentTicket = ticket) =>
        post(suffix, { args, documentTicket }),
      plugin: (name: string, input: unknown) =>
        post(name, { args: [input], documentTicket: ticket }, document, { origin: 'https://plugin.invalid' }),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    access, settings: path.join(profile, 'device-link-settings.json'),
    connect(desktop = false) { return link = startLink(desktop); },
    retireRuntime: live.retire,
    state, openWindow, release: occupancy.release, switchOwner, client, requests, hostSsh, autoReview,
    hold() { state.held = true; state.generation++; },
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abort() { const controller = new AbortController(); requestSignal = controller.signal; return () => controller.abort(); },
  };
}

async function read(response: Response) {
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data.error));
  assert.equal(data.ok, true);
  return data.result;
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.equal((await response.json()).result, undefined);
}

test('worktree naming uses the local model once and delivers after a same-account hold', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  assert.deepEqual(await read(await page.call(generate, [{ taskText: ' ' }])), { name: null });
  assert.equal(f.requests.length, 0);
  const model = f.autoReview.oneShot;
  const run = model.requestUtilityText.bind(model);
  t.mock.method(model, 'requestUtilityText', async (...args: Parameters<typeof run>) => {
    const result = await run(...args);
    f.hold();
    return result;
  });
  assert.deepEqual(await read(await page.call(generate, [task])), { name: 'fix-branch-label' });
  assert.equal(f.state.held, true);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].includes(task.taskText));
});

test('only the original document can dispatch either operation and a hold prevents dispatch', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const calls = [[dismiss, manager], [generate, task]] as const;
  for (const [name, input] of calls) {
    await denied(await a.call(name, [input], b.ticket));
    assert.equal((await a.plugin(name, input)).status, 403);
  }
  f.state.device = true;
  for (const [name, input] of calls) await denied(await b.call(name, [input]));
  f.state.device = false;
  await a.retire();
  for (const [name, input] of calls) await denied(await a.call(name, [input]));
  f.hold();
  for (const [name, input] of calls) await denied(await b.call(name, [input]));
  assert.equal(f.hostSsh.management, undefined);
  assert.equal(f.requests.length, 0);
  f.state.held = false;
  assert.deepEqual(await read(await b.call(dismiss, [manager])), { ok: true });
  assert.deepEqual(await read(await b.call(generate, [task])), { name: 'fix-branch-label' });
  assert.equal(f.requests.length, 1);
});

test('the live manager receives the requested agent once, even when delivery is lost', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  assert.deepEqual(await read(await page.call(generate, [{ taskText: '' }])), { name: null });
  const api = f.hostSsh.management;
  assert.ok(api);
  const dispatch = t.mock.method(api, 'dismissPending');
  await denied(await page.call(dismiss, [{ ...manager, agent: 'unknown' }]));
  await denied(await page.call(dismiss, [{ ...manager, command: 'extra' }]));
  f.hold();
  await denied(await page.call(dismiss, [manager]));
  assert.equal(dispatch.mock.callCount(), 0);
  f.state.held = false;
  f.beforeReply(f.hold);
  assert.deepEqual(await read(await page.call(dismiss, [manager])), { ok: true });
  assert.equal(f.state.held, true);
  f.state.held = false;
  f.beforeReply(page.retire);
  await denied(await page.call(dismiss, [{ ...manager, agent: 'cc' }]));
  assert.deepEqual(dispatch.mock.calls.map(call => call.arguments), [['isolated', 'pi'], ['isolated', 'cc']]);
});

for (const [channel, input] of [[generate, task], [dismiss, manager]] as const) {
  for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return', 'epoch'] as const) {
    test(channel + ' losing ' + mode + ' at delivery suppresses the receipt without replay', async t => {
      const f = await fixture(t);
      const page = await f.openWindow();
      assert.deepEqual(await read(await page.call(generate, [{ taskText: '' }])), { name: null });
      const api = f.hostSsh.management;
      assert.ok(api);
      const dispatch = t.mock.method(api, 'dismissPending');
      const abort = f.abort();
      let reached = false;
      f.beforeReply(async () => {
        reached = true;
        if (mode === 'abort') abort();
        if (mode === 'release') f.release();
        if (mode === 'cutover') f.state.live = false;
        if (mode === 'retire') await page.retire();
        if (mode === 'switch' || mode === 'return') f.switchOwner('owner-b');
        if (mode === 'return') f.switchOwner('owner-a');
        if (mode === 'epoch') { clearCurrentDbClient(f.client); setCurrentDbClient(f.client, 'owner-a'); }
      });
      await denied(await page.call(channel, [input]));
      assert.ok(reached);
      assert.equal(f.requests.length, channel === generate ? 1 : 0);
      assert.equal(dispatch.mock.callCount(), channel === dismiss ? 1 : 0);
    });
  }
}

const accessChannel = 'ssh-access:request';
const accessRead = { operation: 'read' };
const enableAccess = { operation: 'set-enabled', enabled: true };
const removeDevice = { operation: 'remove-device', deviceId: 'synthetic-phone' };
const endSessions = { operation: 'end-sessions' };

test('SSH access uses the active Device Link across all six local operations and cold settings reads', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const run = async (input: object) => read(await page.call(accessChannel, [input]));
  await denied(await page.call(accessChannel, [accessRead]));
  f.connect();
  assert.equal((await run(accessRead)).customized, false);
  assert.equal((await run(enableAccess)).setting, true);
  const saved = () => JSON.parse(fs.readFileSync(f.settings, 'utf8'));
  assert.equal(saved().sshAccessEnabled, true);
  assert.equal((await run({ ...enableAccess, enabled: null })).customized, false);
  assert.equal(Object.hasOwn(saved(), 'sshAccessEnabled'), false);
  const encoded = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 5)]);
  const added = await run({ operation: 'add-key', publicKey: 'ssh-ed25519 ' + encoded.toString('base64'), label: 'fixture' });
  const key = (await run(accessRead)).manualKeys[0];
  assert.equal(key.fingerprint, added.fingerprint);
  assert.equal(key.label, 'fixture');
  assert.deepEqual((await run({ operation: 'remove-key', fingerprint: key.fingerprint })).manualKeys, []);
  assert.equal((await run(removeDevice)).revoked, true);
  assert.deepEqual(saved().revokedControllers, [removeDevice.deviceId]);
  assert.equal((await run(endSessions)).sessions.terminated, 1);
  assert.equal(f.access.ends, 1);
  assert.deepEqual(f.requests, []);
});

test('SSH access refuses a desktop writer, an unrelated caller and a retired instance', async t => {
  const f = await fixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const desktop = f.connect(true);
  await denied(await a.call(accessChannel, [enableAccess]));
  await desktop.stop();
  const link = f.connect();
  await denied(await a.call(accessChannel, [enableAccess], b.ticket));
  await denied(await a.plugin(accessChannel, enableAccess));
  f.state.device = true;
  await denied(await b.call(accessChannel, [enableAccess]));
  f.state.device = false;
  f.access.authorized = false;
  await denied(await b.call(accessChannel, [enableAccess]));
  f.access.authorized = true;
  await link.stop();
  await denied(await b.call(accessChannel, [enableAccess]));
  assert.equal(fs.existsSync(f.settings), false);
});

function watchStaging(t: TestContext, stage: () => void) {
  const write = fs.writeFileSync;
  const elapsed: number[] = [];
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    const start = performance.now();
    write(...args);
    if (typeof args[0] !== 'number' || typeof args[1] !== 'string' ||
        !/("sshAccessEnabled": true|"synthetic-phone")/.test(args[1])) return;
    elapsed.push(performance.now() - start);
    stage();
  });
  return () => {
    assert.equal(elapsed.length, 1);
    const mark = Symbol.for('cindy.testSlowFs');
    const slow = Reflect.get(globalThis, mark);
    if (slow) {
      assert.ok(Reflect.has(write, mark));
      assert.ok(elapsed[0]! > 0);
      t.diagnostic(`SSH.access seed=${slow.seed} pid=${process.pid} settingWriteMs=${elapsed[0]!.toFixed(3)}`);
    }
  };
}

for (const action of [enableAccess, removeDevice]) {
  for (const loss of ['hold cycle', 'authorization', 'owner', 'database']) {
    test(`SSH access ${action.operation} rejects ${loss} between staging and publication`, async t => {
      const f = await fixture(t);
      f.connect();
      const page = await f.openWindow();
      await read(await page.call(accessChannel, [accessRead]));
      const measured = watchStaging(t, () => {
        if (loss === 'authorization') f.access.authorized = false;
        if (loss === 'owner') f.switchOwner('owner-b');
        if (loss === 'hold cycle') { f.hold(); f.state.held = false; }
        if (loss === 'database') setCurrentDbClient(f.client, 'owner-a');
      });
      await denied(await page.call(accessChannel, [action]));
      measured();
      assert.equal(fs.existsSync(f.settings), false);
      assert.ok(!fs.readdirSync(path.dirname(f.settings)).some(file => file.startsWith('device-link-settings.json.') && file.endsWith('.tmp')));
      assert.equal(f.access.ends, 0);
    });
  }
}

test('SSH access queued on the original instance cannot commit after document retirement', async t => {
  const f = await fixture(t);
  const link = f.connect();
  const a = await f.openWindow(), b = await f.openWindow();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.access.beforeEnd = () => { entered.resolve(); return release.promise; };
  const first = b.call(accessChannel, [endSessions]);
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('terminator was not entered'))]);
    const queued = Promise.withResolvers<void>();
    const capture = link.captureLocalSshAccess;
    t.mock.method(link, 'captureLocalSshAccess', (...args: Parameters<typeof capture>) => {
      const run = capture(...args);
      assert.ok(run);
      return (input: unknown) => {
        const result = run(input);
        queued.resolve();
        return result;
      };
    });
    const pending = a.call(accessChannel, [enableAccess]);
    await Promise.race([queued.promise, pending.then(() => assert.fail('request was not dispatched'))]);
    await a.retire();
    release.resolve();
    await denied(await pending);
    assert.equal((await read(await first)).sessions.terminated, 1);
    assert.equal(f.access.ends, 1);
    assert.equal(fs.existsSync(f.settings), false);
  } finally { release.resolve(); }
});

test('SSH access same-account hold allows one receipt; concurrent writes and lost replies require original readback', async t => {
  const f = await fixture(t);
  f.connect();
  const a = await f.openWindow(), b = await f.openWindow();
  const measured = watchStaging(t, () => {});
  f.beforeReply(f.hold);
  assert.equal((await read(await a.call(accessChannel, [enableAccess]))).setting, true);
  assert.equal(f.state.held, true);
  f.state.held = false;
  await denied(await a.call(accessChannel, [enableAccess]));
  assert.equal((await read(await a.call(accessChannel, [accessRead]))).setting, true);
  measured();
  const pair = await Promise.all([a, b].map(page => page.call(accessChannel, [endSessions])));
  assert.equal(pair.filter(result => result.ok).length, 1);
  assert.equal(f.access.ends, 1);
  await read(await a.call(accessChannel, [accessRead]));
  await read(await b.call(accessChannel, [accessRead]));
  f.beforeReply(() => { f.access.authorized = false; });
  await denied(await a.call(accessChannel, [endSessions]));
  f.access.authorized = true;
  assert.equal((await read(await b.call(accessChannel, [accessRead]))).lastSessionCleanup.terminated, 1);
  await denied(await b.call(accessChannel, [endSessions]));
  await denied(await a.call(accessChannel, [endSessions]));
  assert.equal(f.access.ends, 2);
  assert.equal((await read(await a.call(accessChannel, [accessRead]))).lastSessionCleanup.terminated, 1);
});

for (const loss of ['replacement', 'retirement', 'lease', 'window', 'account', 'runtime']) {
  test('SSH access refuses late delivery after ' + loss, async t => {
    const f = await fixture(t);
    const link = f.connect();
    const page = await f.openWindow();
    let reached = false;
    f.beforeReply(async () => {
      reached = true;
      if (loss === 'replacement') f.connect();
      if (loss === 'retirement') await link.stop();
      if (loss === 'lease') f.release();
      if (loss === 'window') await page.retire();
      if (loss === 'account') f.switchOwner('owner-b');
      if (loss === 'runtime') f.retireRuntime();
    });
    await denied(await page.call(accessChannel, [removeDevice]));
    assert.ok(reached);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.settings, 'utf8')).revokedControllers, [removeDevice.deviceId]);
  });
}
