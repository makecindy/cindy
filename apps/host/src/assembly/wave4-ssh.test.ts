import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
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
import { batchOneSources, batchThreeSources, createSessionControlAdmission } from './wiring/services.js';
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
  const services = {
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
  const { realm, ssh } = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0],
    { current: isCurrent } as Parameters<typeof batchOneSources>[1]);
  (await owners.beginStartup())({ current: isCurrent, im: { official: unused }, rotate: unused, third, batch: { realm, ssh } });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 3);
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
