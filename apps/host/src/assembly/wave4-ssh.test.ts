import { EventEmitter } from 'node:events';
import { SSH_PROJECT_DIRECTORY_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/sshProjectDirectory.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createSshProjectWindowCore, isSshProjectDirectory } from '../../../desktop/src/main/host-window-adapters/sshProjectWindowCore.js';
import { createSshKeyActionWindowCore, isSshKeyAction } from '../../../desktop/src/main/host-window-adapters/sshKeyActionWindowCore.js';
import { captureSshAgentSession, captureSshKeySelection, createSshKeyOperations } from '../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.js';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { slowFsDelays, SLOW_FS_MARK } from '../loaders/test-slow-fs.js';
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
import { readSshConfigDetailed, type ExecOpts } from '@cindy/maker-remote-ssh';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.js';
import { createHostAutoReview } from '../agent/auto-review.js';
import { createHostProviderConfig } from '../agent/provider-config.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { wireSshDeviceHosts } from './ssh-device-hosts.js';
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

async function fixture(context: TestContext, omit: readonly string[] = []) {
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
    ...live.ports, targetedConfirmations: confirmations,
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
  const home = path.join(root, 'device-home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cindy', '.locks'), { recursive: true });
  const assembly = createHostAssemblyContext({
    ...sources,
    wave4SshDeviceHosts: wireSshDeviceHosts(services as unknown as Parameters<typeof wireSshDeviceHosts>[0], {
      homeDir: home, accountInfo: () => ({ homedir: home }),
      captureLaunchFence: () => ({ profileDirs: [profile], assertCurrent: () => assert.ok(state.live) }),
    }),
  });
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.equal(entries.length, 19);
  assert.ok(entries.some(entry => entry.channel === 'worktree:generate-name:v2'));
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  const offered = entries.filter(item => !omit.includes(item.channel));
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries: offered, bindings: Object.fromEntries(Object.entries(bindings).filter(([name]) => !omit.includes(name))), instanceId, assertWritable: writable.assertWritable, readOwnerStamp: getActiveDataOwnerPushStamp,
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
    for (const item of offered) {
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
      document, ticket, connection,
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
    received, access, settings: path.join(profile, 'device-link-settings.json'),
    connect(desktop = false) { return link = startLink(desktop); },
    retireRuntime: live.retire,
    db, url, token, instanceId, root, profile, admission, state, openWindow, release: occupancy.release, switchOwner, client, requests, hostSsh, autoReview,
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

const listKeys = 'maker:remote-ssh:list-local-keys';
const readKey = 'maker:remote-ssh:read-pubkey';
const preview = 'maker:remote-ssh:build-install-cmd';
const status = 'maker:remote-ssh:check-codex-auth';
const alias = { id: 'saved' };
const sample = 'invalid Zml4dHVyZQ== synthetic';
type Perturb = () => void | Promise<void>;

async function sshReadFixture(t: TestContext, projects = false) {
  const f = await fixture(t);
  const home = path.join(f.root, 'synthetic-home');
  const ssh = path.join(home, '.ssh');
  const key = path.join(ssh, 'pair');
  const pubkeyPath = key + '.pub';
  const config = path.join(f.root, 'config');
  const cli = path.join(home, '.codex');
  const profileAuth = path.join(f.profile, 'codex-home');
  for (const dir of [ssh, cli, profileAuth]) fs.mkdirSync(dir, { recursive: true });
  const identity = { uid: 42, username: 'synthetic', homedir: home };
  t.mock.method(os, 'userInfo', () => ({ ...identity, gid: 42, shell: null }));
  t.mock.method(os, 'homedir', () => home);
  const saved = new Map(['CODEX_HOME', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_ASKPASS', 'PATH']
    .map(name => [name, process.env[name]] as const));
  for (const name of saved.keys()) delete process.env[name];
  process.env.PATH = home;
  process.env.CODEX_HOME = cli;
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  fs.writeFileSync(key, 'not a key');
  fs.writeFileSync(pubkeyPath, sample + '\n');
  fs.writeFileSync(config, 'Host saved\n  HostName example.invalid\n  User fixture\n  Port 2222\n');
  const { pool } = f.hostSsh;
  const catalog = await readSshConfigDetailed(config, { managedConfigPath: path.join(f.root, 'managed') });
  pool.directory.hydrate(catalog.hosts, f.admission.assertCurrent);
  const host = pool.get(alias.id)!;
  assert.ok(host);
  const probe = {
    ready: true, epoch: 1, dispatches: 0, inputs: 0, dials: 0,
    stdout: 'EXISTS 1700000000', before: undefined as Perturb | undefined,
    after: undefined as Perturb | undefined,
  };
  const dial = () => { probe.dials++; assert.fail('Unexpected SSH connection'); };
  for (const method of ['connect', 'connectForCatalog', 'connectForExplicitAction'] as const)
    t.mock.method(pool, method, dial);
  t.mock.method(host, 'connect', dial);
  t.mock.method(host, 'getStatus', () => probe.ready ? 'ready' : 'disconnected');
  t.mock.method(host, 'captureReadyHostKey', async () => {
    const keyEpoch = probe.epoch;
    return { fingerprint: String(keyEpoch), assertCurrent: () => assert.equal(keyEpoch, probe.epoch) };
  });
  if (!projects) t.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    assert.equal(command, 'bash -l -s');
    assert.equal(opts.label, 'check codex auth');
    assert.equal(opts.maxOutputBytes, 4096);
    assert.ok(typeof opts.input === 'string' && !opts.input.includes('synthetic-secret'));
    await probe.before?.();
    opts.beforeDispatch!();
    probe.dispatches++;
    opts.beforeInput!();
    probe.inputs++;
    await probe.after?.();
    return { stdout: probe.stdout, stderr: '', exitCode: 0, signal: null };
  });
  t.after(() => {
    assert.equal(probe.dials, 0);
    assert.deepEqual(f.requests, []);
  });
  return { ...f, probe, identity, config, key, pubkeyPath, cli, profileAuth,
    readArgs: [{ pubkeyPath }], displayArgs: [{ ...alias, pubkeyPath }] };
}

test('SSH reads share only the original native selection and never execute a preview', async t => {
  const f = await sshReadFixture(t);
  const a = await f.openWindow(), b = await f.openWindow();
  await denied(await a.call(readKey, f.readArgs));
  const result = await read(await a.call(listKeys));
  assert.equal(result.agentAvailable, false);
  assert.equal(result.keys.length, 1);
  assert.deepEqual(result.keys[0], {
    privateKeyPath: f.key, pubkeyPath: f.pubkeyPath, type: 'invalid', comment: 'synthetic',
    inAgent: false, fingerprintSha256: 'SHA256:' + createHash('sha256').update('fixture').digest('base64').replace(/=+$/, ''),
    mtimeIso: fs.statSync(f.key, { bigint: true }).mtime.toISOString(),
  });
  await denied(await b.call(readKey, f.readArgs));
  await denied(await b.call(preview, f.displayArgs));
  await denied(await b.call(readKey, f.readArgs, a.ticket));
  await denied(await a.call(readKey, [{ pubkeyPath: f.key }]));
  await denied(await a.call(preview, [{ ...f.displayArgs[0], id: 'unknown' }]));
  const [content, displayed] = await Promise.all([
    a.call(readKey, f.readArgs).then(read),
    a.call(preview, f.displayArgs).then(read),
  ]);
  assert.deepEqual(content, { content: sample });
  assert.equal(displayed.platform, process.platform);
  assert.match(displayed.command, /ssh-copy-id -p 2222 .*pair\.pub.*fixture@example\.invalid/);
  assert.equal(f.probe.dispatches, 0);
  await a.retire();
  await denied(await a.call(readKey, f.readArgs));
  await denied(await b.call(readKey, f.readArgs));
});

test('SSH reads reject non-native dispatch, unknown fields and held requests', async t => {
  const f = await sshReadFixture(t);
  const page = await f.openWindow();
  await read(await page.call(listKeys));
  const calls = [[listKeys, []], [readKey, f.readArgs], [preview, f.displayArgs], [status, [alias]]] as const;
  for (const [channel, args] of calls) {
    assert.equal((await page.plugin(channel, args[0])).status, 403);
    await denied(await page.call(channel, [{ ...args[0], extra: true }]));
  }
  f.state.device = true;
  for (const [channel, args] of calls) await denied(await page.call(channel, [...args]));
  f.state.device = false;
  f.hold();
  for (const [channel, args] of calls) await denied(await page.call(channel, [...args]));
  assert.equal(f.probe.dispatches, 0);
  assert.equal(entries.find(item => item.channel === 'maker:remote-ssh:sync-codex-auth')?.access, 'write');
  for (const directory of SSH_PROJECT_DIRECTORY_IPC) {
    assert.ok(entries.includes(directory));
    await denied(await page.call(directory.channel, [{ ...alias, path: project }]));
  }
});

test('Codex status checks only the ready pinned host and projects metadata', async t => {
  const f = await sshReadFixture(t);
  const w = await f.openWindow();
  f.probe.ready = false;
  await denied(await w.call(status, [alias]));
  f.probe.ready = true;
  await denied(await w.call(status, [{ id: 'missing' }]));
  assert.equal(f.probe.dispatches, 0);
  assert.deepEqual(await read(await w.call(status, [alias])), {
    localExists: false, remoteExists: true, remoteMtime: '2023-11-14T22:13:20.000Z',
  });
  f.probe.stdout = 'NOT_EXISTS';
  fs.writeFileSync(path.join(f.cli, 'auth.json'), 'synthetic-secret');
  assert.deepEqual(await read(await w.call(status, [alias])), {
    localExists: true, remoteExists: false, remoteMtime: null,
  });
  assert.equal(f.probe.inputs, 2);
  assert.equal(f.probe.dispatches, 2);
});

test('SSH reads reject a hold round trip before dispatch and deliver a completed check under hold', async t => {
  const f = await sshReadFixture(t);
  const page = await f.openWindow();
  f.probe.before = () => { f.hold(); f.state.held = false; };
  await denied(await page.call(status, [alias]));
  assert.equal(f.probe.dispatches, 0);
  f.probe.before = undefined;
  f.probe.after = f.hold;
  assert.equal((await read(await page.call(status, [alias]))).remoteExists, true);
  assert.equal(f.probe.dispatches, 1);
  f.state.held = false;
  const slow = Reflect.get(globalThis, SLOW_FS_MARK) as { seed: number; min: number; max: number } | undefined;
  let elapsed = 0;
  if (slow) {
    const directory = path.dirname(f.key);
    const readdir = fs.promises.readdir;
    const draw = slowFsDelays(slow.seed, Math.max(1, slow.min), Math.max(1, slow.max));
    t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof readdir>) => {
      const result = await readdir(...args);
      if (args[0] === directory) {
        const start = performance.now();
        // real-wait: Measure the seeded delay on the selected directory read before the hold transition.
        await delay(draw());
        elapsed = performance.now() - start;
      }
      return result;
    });
  }
  f.beforeReply(f.hold);
  await read(await page.call(listKeys));
  if (slow) {
    assert.ok(elapsed > 0);
    t.diagnostic('listLocalSshKeys.readdir seed=' + slow.seed + ' pid=' + process.pid + ' elapsedMs=' + elapsed.toFixed(3));
  }
  f.state.held = false;
  f.beforeReply(f.hold);
  assert.deepEqual(await read(await page.call(readKey, f.readArgs)), { content: sample });
});

for (const cause of ['key', 'public', 'config', 'account', 'retire', 'switch', 'db', 'release', 'pin', 'local', 'abort', 'target'] as const) {
  test('SSH reads discard late replies after a change to ' + cause, async t => {
    const f = await sshReadFixture(t);
    const page = await f.openWindow();
    await read(await page.call(listKeys));
    const abort = f.abort();
    let reached = false;
    f.beforeReply(async () => {
      reached = true;
      if (cause === 'abort') abort();
      if (cause === 'target') fs.writeFileSync(f.config, 'Host saved\n  HostName other.invalid\n');
      if (cause === 'key') fs.writeFileSync(f.key, 'changed synthetic pair');
      if (cause === 'public') fs.writeFileSync(f.pubkeyPath, 'invalid replacement');
      if (cause === 'config') fs.appendFileSync(f.config, '\n  Port 9999\n');
      if (cause === 'account') f.identity.uid++;
      if (cause === 'retire') await page.retire();
      if (cause === 'switch') f.switchOwner('owner-b');
      if (cause === 'db') { clearCurrentDbClient(f.client); setCurrentDbClient(f.client, 'owner-a'); }
      if (cause === 'release') f.release();
      if (cause === 'pin') f.probe.epoch++;
      if (cause === 'local') fs.writeFileSync(path.join(f.profileAuth, 'auth.json'), 'synthetic-secret');
    });
    if (cause === 'key' || cause === 'account') await denied(await page.call(readKey, f.readArgs));
    else if (cause === 'public') await denied(await page.call(listKeys));
    else if (cause === 'config') await denied(await page.call(preview, f.displayArgs));
    else {
      await denied(await page.call(status, [alias]));
      assert.equal(f.probe.dispatches, 1);
    }
    assert.ok(reached);
  });
}

const [statPath, listDirectory, makeDirectory] = SSH_PROJECT_DIRECTORY_IPC;
const project = '/srv/synthetic';
const child = project + '/child';

async function directoryFixture(t: TestContext) {
  const f = await sshReadFixture(t, true);
  const now = Date.now();
  f.db.prepare('INSERT INTO sessions (id,title,working_dir,project_dir,remote_host_id,workspace_kind,hidden_at,status,created_at,updated_at)' +
    " VALUES ('original', 'synthetic', ?, ?, ?, 'project', NULL, 'active', ?, ?)").run(project, project, alias.id, now, now);
  const local = path.join(f.root, 'remote');
  fs.mkdirSync(local);
  const history: string[] = [];
  const transport = {
    before: undefined as Perturb | undefined, after: undefined as Perturb | undefined,
    lose: false, replaced: false, mkdirMs: 0,
  };
  const host = f.hostSsh.pool.get(alias.id)!;
  t.mock.method(host, 'exec', async (command: string, opts: ExecOpts) => {
    const [mode, root, dev, ino, target] = command.slice(1, -1).split("' '").slice(-5);
    assert.equal(opts.label, 'ssh-directory-' + mode);
    assert.equal(root, project);
    assert.ok(target === project || target === child);
    await transport.before?.();
    opts.beforeDispatch!();
    history.push(mode);
    const info = fs.statSync(local, { bigint: true });
    const device = String(info.dev);
    const inode = String(info.ino + (transport.replaced ? 1n : 0n));
    const file = target === child ? path.join(local, 'child') : local;
    const failed = { stdout: '', exitCode: 65, signal: null, stderr: '' };
    if (mode !== 'select' && (dev !== device || ino !== inode)) return failed;
    if (mode === 'create') {
      const start = performance.now();
      fs.mkdirSync(file);
      transport.mkdirMs = performance.now() - start;
      if (transport.lose) throw new Error('synthetic lost receipt');
    }
    const kind = fs.existsSync(file) ? 'dir' : 'missing';
    if (kind === 'missing' && mode !== 'stat') return failed;
    const rows = mode === 'list' ? fs.readdirSync(file).map(name => [name, 'dir']) : [];
    await transport.after?.();
    return { stdout: JSON.stringify([project, device, inode, target, kind, rows]), stderr: '', exitCode: 0, signal: null };
  });
  const open = async () => {
    const page = await f.openWindow();
    const lifetime = new AbortController();
    const owner = getActiveDataOwnerPushStamp();
    const stream = { id: page.connection, instance: f.instanceId, owner, signal: lifetime.signal };
    const state = {
      stream, owner, trusted: true, pending: undefined as Perturb | undefined,
      approved: true, prompts: 0, ticket: '', phases: [] as string[],
    };
    const proxy = createHostIpcProxy({
      baseUrl: f.url, token: f.token, instanceId: f.instanceId,
      readOwner: () => ({ ...state.owner, canEnterApp: true }), applyAuthState() {},
      modelConnection: () => state.stream,
    });
    const frame = { frameToken: randomUUID(), detached: false };
    const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: frame, isDestroyed: () => false });
    const event = { sender, senderFrame: frame };
    const document = { abort: () => sender.emit('did-start-navigation', { isMainFrame: true }) };
    let caller!: { id: string; signal: AbortSignal };
    t.after(() => { document.abort(); lifetime.abort(); });
    const invoke = createSshProjectWindowCore<typeof event>({
      trusted: e => state.trusted && e.sender === sender,
      onBlur(e, expire) {
        e.sender.on('blur', expire);
        return () => { e.sender.off('blur', expire); };
      },
      owner: () => state.owner, connection: () => state.stream,
      async confirm(source, target, signal) {
        assert.equal(source, event);
        assert.equal(signal.aborted, false);
        assert.deepEqual(target, { user: 'fixture', hostname: 'example.invalid', port: 2222, root: project });
        state.prompts++;
        await state.pending?.();
        return state.approved;
      },
      async invoke(entry, args, original) {
        state.phases.push((args[1] as { phase: string }).phase);
        const reply = await proxy.invoke(entry, args, original);
        if ((reply as { selection?: { ticket: string } }).selection)
          state.ticket = (reply as { selection: { ticket: string } }).selection.ticket;
        return reply;
      },
    });
    type Registration = Parameters<typeof registerHostIpcProxies>[0];
    type Listener = Parameters<Registration['ipcMain']['handle']>[1];
    type Native = Parameters<Listener>[0];
    const handlers = new Map<string, Listener>();
    const unexpected = () => assert.fail('unexpected sender');
    registerHostIpcProxies({
      entries: entries.filter(entry => isSshProjectDirectory(entry.channel)), proxy,
      ipcMain: { removeHandler: name => { handlers.delete(name); }, handle: (name, fn) => { handlers.set(name, fn); } },
      admit: { 'trusted-app-renderer': e => { assert.equal(e, event); },
        'trusted-main-shell-renderer': unexpected, 'trusted-main-window-main-frame': unexpected },
      trackWebContents(track) { caller = track(sender as unknown as Native['sender']); },
      async invoke(e, entry, args, doc) {
        assert.equal(doc.id, caller.id);
        assert.equal(doc.signal, caller.signal);
        if (!isSshProjectDirectory(entry.channel)) assert.fail('missing directory diversion');
        return invoke(e as unknown as typeof event, entry, args, doc);
      },
    });
    assert.equal(handlers.size, 3);
    const renderer = async (entry: typeof statPath, ...args: unknown[]) =>
      handlers.get(entry.channel)!(event as unknown as Native, ...args);
    const action = (entry = statPath, target = project) => renderer(entry, { ...alias, path: target,
      ...(entry === statPath && target === project ? { intent: 'select-project' } : {}) });
    const direct = (entry: typeof statPath, target: string, phase: string, ticket: string) =>
      proxy.invoke(entry, [{ ...alias, path: target }, { phase, ticket }], caller);
    return { action, state, direct, event, sender, document, caller, invoke, lifetime, renderer };
  };
  return { ...f, transport, history, open, local };
}

test('SSH project original window selection binds all three operations and checks the physical root', async t => {
  const f = await directoryFixture(t);
  const a = await f.open();
  const b = await f.open();
  await assert.rejects(a.action(listDirectory));
  await assert.rejects(a.action(makeDirectory, child));
  for (const bad of ['~', '/', '/srv', project + '-other', project + '/../elsewhere', child])
    await assert.rejects(a.action(statPath, bad));
  await assert.rejects(a.renderer(statPath, { ...alias, path: project }));
  assert.deepEqual(a.state.phases, []);
  for (const path of [child, '/srv', project + '-other'])
    await assert.rejects(a.renderer(statPath, { ...alias, path, intent: 'select-project' }));
  assert.deepEqual(f.history, []);
  assert.equal(a.state.prompts, 0);
  assert.deepEqual(await a.action(), { kind: 'dir', resolvedPath: project });
  const ticket = a.state.ticket;
  assert.ok(ticket);
  await assert.rejects(a.direct(statPath, project, 'accept', ticket));
  await assert.rejects(b.direct(listDirectory, project, 'use', ticket));
  await assert.rejects(a.direct(makeDirectory, project + '-other', 'use', ticket));
  await assert.rejects(a.direct(makeDirectory, project, 'use', ticket));
  await assert.rejects(a.direct(makeDirectory, project + '/../outside', 'use', ticket));
  assert.deepEqual(await a.action(listDirectory), { resolvedPath: project, entries: [] });
  assert.deepEqual(await a.action(statPath, child), { kind: 'missing', resolvedPath: child });
  assert.deepEqual(await a.action(makeDirectory, child), { resolvedPath: child });
  assert.deepEqual(await a.action(statPath, child), { kind: 'dir', resolvedPath: child });
  assert.deepEqual(await a.action(listDirectory), { resolvedPath: project, entries: [{ name: 'child', kind: 'dir' }] });
  assert.deepEqual(f.history, ['select', 'stat', 'list', 'stat', 'create', 'stat', 'list']);
  assert.deepEqual(fs.readdirSync(f.local), ['child']);
  assert.equal(a.state.prompts, 1);
  f.transport.replaced = true;
  await assert.rejects(a.action(listDirectory));
});

test('SSH project refuses renderer proofs, cross-window approval, parallel selection and cancelled replay', async t => {
  const f = await directoryFixture(t);
  const a = await f.open();
  const b = await f.open();
  const input = { ...alias, path: project };
  for (const phase of ['offer', 'accept', 'cancel', 'use']) {
    await assert.rejects(a.renderer(statPath, input, { phase, ticket: randomUUID() }));
    await assert.rejects(a.renderer(statPath, { ...input, phase }));
  }
  await assert.rejects(a.invoke(a.event, statPath, [{ ...input, ticket: randomUUID() }], a.caller));
  a.state.trusted = false;
  await assert.rejects(a.action());
  a.state.trusted = true;
  await assert.rejects(a.invoke({ ...a.event, senderFrame: b.sender.mainFrame }, statPath, [input], a.caller));
  assert.deepEqual(a.state.phases, []);
  a.state.approved = false;
  a.state.pending = async () => {
    await assert.rejects(a.action());
    await assert.rejects(b.direct(statPath, project, 'accept', a.state.ticket));
    await assert.rejects(a.direct(statPath, child, 'accept', a.state.ticket));
    await assert.rejects(a.direct(listDirectory, project, 'use', a.state.ticket));
  };
  await assert.rejects(a.action());
  assert.deepEqual(a.state.phases, ['offer', 'cancel']);
  await assert.rejects(a.direct(statPath, project, 'accept', a.state.ticket));
  await assert.rejects(a.action(makeDirectory, child));
  assert.deepEqual(f.history, []);
  const late = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  b.state.pending = () => { entered.resolve(); return late.promise; };
  const selection = b.action();
  await Promise.race([entered.promise, selection.then(() => assert.fail('Premature selection'))]);
  b.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  try { await assert.rejects(selection); } finally { late.resolve(); }
  assert.deepEqual(b.state.phases, ['offer']);
  assert.deepEqual(f.history, []);
});

for (const loss of ['project', 'config', 'target', 'hold', 'device', 'frame', 'document', 'stream', 'blur'] as const) {
  test('SSH project revalidates ' + loss + ' across the native decision before any dispatch', async t => {
    const f = await directoryFixture(t);
    const a = await f.open();
    a.state.pending = () => {
      switch (loss) {
        case 'project': f.db.prepare('UPDATE sessions SET hidden_at = 1').run(); break;
        case 'config': fs.appendFileSync(f.config, '\n# revision'); break;
        case 'target': f.probe.epoch++; break;
        case 'hold': f.hold(); f.state.held = false; break;
        case 'device': f.state.device = true; break;
        case 'blur': a.sender.emit('blur'); break;
        case 'frame': a.sender.mainFrame = { ...a.sender.mainFrame }; break;
        case 'document': a.document.abort(); break;
        case 'stream': a.state.stream = { ...a.state.stream }; break;
      }
    };
    await assert.rejects(a.action());
    assert.equal(a.state.prompts, 1);
    assert.deepEqual(f.history, []);
  });
}

test('SSH project hold at dispatch creates nothing, a lost mkdir receipt is read back without replay', async t => {
  const f = await directoryFixture(t);
  const a = await f.open();
  await a.action();
  let reached = false;
  f.transport.before = () => { reached = true; f.hold(); };
  await assert.rejects(a.action(makeDirectory, child));
  assert.ok(reached);
  assert.deepEqual(fs.readdirSync(f.local), []);
  f.state.held = false;
  f.transport.before = undefined;
  await assert.rejects(a.direct(makeDirectory, child, 'use', a.state.ticket));
  await a.action();
  f.transport.lose = true;
  assert.deepEqual(await a.action(makeDirectory, child), { resolvedPath: child });
  assert.deepEqual(await a.action(makeDirectory, child), { resolvedPath: child });
  assert.deepEqual(f.history, ['select', 'stat', 'select', 'stat', 'create', 'verify', 'verify']);
});

test('SSH project holds after creation preserve the receipt and invalidate the next dispatch', async t => {
  const f = await directoryFixture(t);
  const a = await f.open();
  await a.action();
  const slow = Reflect.get(globalThis, SLOW_FS_MARK) as { seed: number; min: number; max: number } | undefined;
  const samples: number[] = [];
  if (slow) {
    const original = fs.promises.readFile;
    const draw = slowFsDelays(slow.seed, Math.max(1, slow.min), Math.max(1, slow.max));
    t.mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof original>) => {
      const result = await original(...args);
      if (args[0] === f.config) {
        const start = performance.now();
        // real-wait: Measure the seeded delay at the actual configuration reread before directory dispatch.
        await delay(draw());
        samples.push(performance.now() - start);
      }
      return result;
    });
  }
  f.beforeReply(f.hold);
  assert.deepEqual(await a.action(makeDirectory, child), { resolvedPath: child });
  assert.equal(f.state.held, true);
  if (slow) {
    assert.ok(samples.length > 0 && samples.every(ms => ms > 0));
    assert.ok(f.transport.mkdirMs > 0);
    t.diagnostic('SSH.config.readFile seed=' + slow.seed + ' pid=' + process.pid +
      ' elapsedMs=' + samples.map(ms => ms.toFixed(3)) + ' simulated.mkdirMs=' + f.transport.mkdirMs.toFixed(3));
  }
  f.state.held = false;
  await assert.rejects(a.action(listDirectory));
  assert.deepEqual(f.history, ['select', 'stat', 'create']);
});

for (const loss of ['release', 'account', 'db', 'reconnect', 'disconnect', 'project', 'document', 'abort', 'blur'] as const) {
  test('SSH project suppresses late success on ' + loss + ' without repeating the write', async t => {
    const f = await directoryFixture(t);
    const a = await f.open();
    await a.action();
    const abort = f.abort();
    let reached = false;
    f.beforeReply(() => {
      reached = true;
      switch (loss) {
        case 'release': f.release(); break;
        case 'account': f.switchOwner('owner-b'); f.switchOwner('owner-a'); break;
        case 'db': clearCurrentDbClient(f.client); setCurrentDbClient(f.client, 'owner-a'); break;
        case 'reconnect': f.probe.epoch++; break;
        case 'blur': a.sender.emit('blur'); break;
        case 'disconnect': a.lifetime.abort(); break;
        case 'project': f.db.prepare("UPDATE sessions SET status='deleted'").run(); break;
        case 'document': a.document.abort(); break;
        case 'abort': abort(); break;
      }
    });
    await assert.rejects(a.action(makeDirectory, child));
    assert.ok(reached);
    assert.deepEqual(f.history, ['select', 'stat', 'create']);
    assert.deepEqual(fs.readdirSync(f.local), ['child']);
  });
}

test('SSH project blur retires the grant even after refocus and passive probes cannot reopen it', async t => {
  const f = await directoryFixture(t);
  const a = await f.open();
  await a.action();
  a.sender.emit('blur');
  a.sender.emit('focus');
  await assert.rejects(a.renderer(statPath, { ...alias, path: project }));
  await assert.rejects(a.action(listDirectory));
  await assert.rejects(a.action(makeDirectory, child));
  assert.equal(a.state.prompts, 1);
  assert.deepEqual(f.history, ['select', 'stat']);
  assert.equal(a.sender.listenerCount('blur'), 0);
  await a.action();
  assert.equal(a.state.prompts, 2);
  a.document.abort();
  assert.equal(a.caller.signal.aborted, true);
  assert.equal(a.sender.listenerCount('blur'), 0);
});

const generateKey = 'maker:remote-ssh:generate-key';
const loadKey = 'maker:remote-ssh:add-key-to-agent';
const keyLoaded = { success: true, failureReason: null, errorHint: null, stderr: '' };

async function keyAgent(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'k-')));
  const pipe = process.platform === 'win32';
  const address = pipe ? String.raw`\\.\pipe\cindy-host-key-action-` + randomUUID() : path.join(root, 'a');
  const received: string[] = [];
  let generation = 0;
  let server!: net.Server;
  const listen = () => new Promise<void>((resolve, reject) => {
    server = net.createServer(socket => {
      let text = '';
      socket.setEncoding('utf8').on('data', chunk => {
        text += chunk;
        if (text.endsWith('\n')) {
          received.push(text.slice(0, -1));
          socket.end('ok');
        }
      });
    });
    server.once('error', reject).listen(address, () => resolve());
  });
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  await listen();
  t.after(async () => { await close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    address, received, pipeIdentity: () => `agent-${generation}`,
    async replace() {
      await close();
      if (!pipe) fs.rmSync(address, { force: true });
      generation++;
      await listen();
    },
  };
}

async function keyFixture(context: TestContext, omit: readonly string[] = [], options: { noAgent?: boolean } = {}) {
  const f = await fixture(context, omit);
  const t = lifoCleanup(context);
  const agent = await keyAgent(context);
  const home = path.join(f.root, 'synthetic-home');
  const directory = path.join(home, '.ssh');
  fs.mkdirSync(directory, { recursive: true });
  const identity = { uid: 42, username: 'synthetic', homedir: home };
  context.mock.method(os, 'userInfo', () => ({ ...identity, gid: 42, shell: null }));
  context.mock.method(os, 'homedir', () => home);
  const savedEnv = new Map(['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_ASKPASS', 'PATH']
    .map(name => [name, process.env[name]] as const));
  for (const name of savedEnv.keys()) delete process.env[name];
  process.env.PATH = home;
  t.after(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const page = await f.openWindow();
  const lifetime = new AbortController();
  const state = {
    stream: { id: page.connection, instance: f.instanceId, owner: getActiveDataOwnerPushStamp(), signal: lifetime.signal },
    owner: getActiveDataOwnerPushStamp() as ReturnType<typeof getActiveDataOwnerPushStamp> | null,
    session: 'login-1', trusted: true, phases: [] as string[], writes: 0, loads: [] as string[],
    result: keyLoaded as { success: boolean; failureReason: string | null; errorHint: string | null; stderr: string },
    at: undefined as { phase: string; run: Perturb } | undefined,
    duringWrite: undefined as Perturb | undefined,
    duringLoad: undefined as Perturb | undefined,
    gate: undefined as Promise<void> | undefined,
  };
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: f.instanceId,
    readOwner: () => ({ ...state.owner!, canEnterApp: !!state.owner }), applyAuthState() {},
    modelConnection: () => state.stream,
  });
  const frame = { frameToken: randomUUID(), detached: false };
  const sender = Object.assign(new EventEmitter(), { id: 3, mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame };
  const navigate = () => sender.emit('did-start-navigation', { isMainFrame: true });
  let caller!: { id: string; signal: AbortSignal };
  t.after(() => { navigate(); lifetime.abort(); });
  const keys = {
    directory,
    async list(scan?: { check(): void; selected(key: ReturnType<typeof captureSshKeySelection>): void }) {
      for (const name of fs.readdirSync(directory).filter(file => file.endsWith('.pub')).sort()) {
        scan?.check();
        scan?.selected(captureSshKeySelection(directory, path.join(directory, name)));
      }
      return [];
    },
    async generate(input: { name?: string }, admitted?: () => void, target = directory, onExecuted?: () => void) {
      admitted?.();
      state.writes++;
      onExecuted?.();
      const file = path.join(target, input.name ?? 'cindy');
      await fs.promises.writeFile(file, 'inert private fixture', { flag: 'wx' });
      await fs.promises.writeFile(file + '.pub', 'ssh-ed25519 AAAA fixture', { flag: 'wx' });
      await state.duringWrite?.();
      return { privateKeyPath: file, pubkeyPath: file + '.pub', pubkeyContent: 'ssh-ed25519 AAAA fixture', fingerprintSha256: null };
    },
    async load(input: { privateKeyPath: string }, dispatch?: () => void, onExecuted?: () => void) {
      dispatch?.();
      state.loads.push(path.basename(input.privateKeyPath));
      onExecuted?.();
      await new Promise<void>((resolve, reject) => {
        let reply = '';
        const client = net.connect(agent.address, () => client.write(path.basename(input.privateKeyPath) + '\n'));
        client.setEncoding('utf8').on('data', chunk => { reply += chunk; });
        client.once('error', reject).once('close', () => {
          if (reply === 'ok') resolve();
          else reject(Error('Missing agent acknowledgement'));
        });
      });
      await state.duringLoad?.();
      return { ...state.result };
    },
  } as unknown as Parameters<typeof createSshKeyActionWindowCore>[0]['keys'];
  const invoke = createSshKeyActionWindowCore<typeof event>({
    trusted: e => state.trusted && e.sender === sender,
    owner: () => state.owner, session: () => state.session, connection: () => state.stream,
    captureAgent: () => options.noAgent
      ? captureSshAgentSession(() => undefined, 'darwin')
      : captureSshAgentSession(() => agent.address, process.platform, agent.pipeIdentity),
    createOperations: createSshKeyOperations, keys,
    async invoke(entry, args, original) {
      const phase = (args[1] as { phase?: string } | undefined)?.phase;
      if (phase) state.phases.push(phase);
      if (phase === 'begin') await state.gate;
      if (phase && state.at?.phase === phase) f.beforeReply(state.at.run);
      return proxy.invoke(entry, args, original);
    },
  });
  type Registration = Parameters<typeof registerHostIpcProxies>[0];
  type Listener = Parameters<Registration['ipcMain']['handle']>[1];
  type Native = Parameters<Listener>[0];
  const handlers = new Map<string, Listener>();
  const unexpected = () => assert.fail('unexpected sender');
  registerHostIpcProxies({
    entries: entries.filter(entry => isSshKeyAction(entry.channel)), proxy,
    ipcMain: { removeHandler: name => { handlers.delete(name); }, handle: (name, fn) => { handlers.set(name, fn); } },
    admit: { 'trusted-app-renderer': e => { assert.equal(e, event); },
      'trusted-main-shell-renderer': unexpected, 'trusted-main-window-main-frame': unexpected },
    trackWebContents(track) { caller = track(sender as unknown as Native['sender']); },
    async invoke(e, entry, args, doc) {
      assert.equal(doc.id, caller.id);
      if (!isSshKeyAction(entry.channel)) assert.fail('missing key action diversion');
      return invoke(e as unknown as typeof event, entry, args, doc);
    },
  });
  assert.equal(handlers.size, 5);
  const renderer = async (channel: string, ...args: unknown[]): Promise<unknown> => handlers.get(channel)!(event as unknown as Native, ...args);
  const direct = (channel: string, args: unknown[]) =>
    proxy.invoke(entries.find(entry => entry.channel === channel)!, args, caller);
  const files = () => fs.readdirSync(directory).sort();
  return { ...f, agent, state, sender, invoke, renderer, direct, files, navigate, lifetime, directory, page, caller: () => caller };
}

test('SSH key actions run once through the original window and keep the legacy replies', async t => {
  const f = await keyFixture(t);
  assert.deepEqual(await f.renderer(generateKey, { name: 'first', passphrase: 'pp-synthetic' }), {
    result: { privateKeyPath: path.join(f.directory, 'first'), pubkeyPath: path.join(f.directory, 'first.pub'),
      pubkeyContent: 'ssh-ed25519 AAAA fixture', fingerprintSha256: null },
    agentLoaded: true, agentErrorHint: null, agentFailureReason: null,
  });
  assert.deepEqual(f.state.phases, ['offer', 'begin', 'settle']);
  f.state.result = { success: false, failureReason: 'bad-passphrase', errorHint: 'pp-synthetic rejected', stderr: 'noise' };
  const failed = await f.renderer(generateKey, { name: 'second', passphrase: 'pp-synthetic' }) as Record<string, unknown>;
  assert.equal(failed.agentLoaded, false);
  assert.equal(failed.agentFailureReason, 'bad-passphrase');
  assert.ok(!JSON.stringify(failed).includes('pp-synthetic'));
  f.state.result = keyLoaded;
  assert.deepEqual(await f.renderer(loadKey, { privateKeyPath: path.join(f.directory, 'second') }),
    { result: { ...keyLoaded } });
  assert.deepEqual(f.files(), ['first', 'first.pub', 'second', 'second.pub']);
  assert.equal(f.state.writes, 2);
  assert.deepEqual(f.state.loads, ['first', 'second', 'second']);
  assert.deepEqual(f.agent.received, ['first', 'second', 'second']);
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: path.join(f.root, 'outside') }));
  assert.equal(f.state.loads.length, 3);
});

test('SSH key actions generate without an agent and report the unavailable load', async t => {
  const f = await keyFixture(t, [], { noAgent: true });
  assert.deepEqual(await f.renderer(generateKey, { name: 'solo' }), {
    result: { privateKeyPath: path.join(f.directory, 'solo'), pubkeyPath: path.join(f.directory, 'solo.pub'),
      pubkeyContent: 'ssh-ed25519 AAAA fixture', fingerprintSha256: null },
    agentLoaded: false, agentErrorHint: 'SSH agent or key changed', agentFailureReason: 'agent_unavailable',
  });
  assert.deepEqual(f.state.phases, ['offer', 'begin', 'settle']);
  assert.equal(f.state.writes, 1);
  assert.deepEqual(f.state.loads, []);
  assert.deepEqual(f.agent.received, []);
  assert.deepEqual(f.files(), ['solo', 'solo.pub']);
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: path.join(f.directory, 'solo') }));
  assert.deepEqual(f.state.loads, []);
});

test('SSH key steps cannot be forged by the renderer, another document or a replay', async t => {
  const f = await keyFixture(t);
  await assert.rejects(f.renderer(generateKey, {}, { phase: 'begin' }));
  await assert.rejects(f.renderer(generateKey, { name: 'x', extra: true }));
  for (const args of [[{ name: 'legacy' }], [{}], [{}, { phase: 'begin', requestId: randomUUID() }],
    [{}, { phase: 'settle', requestId: randomUUID() }], [{ name: 'x' }, { phase: 'offer' }]])
    await assert.rejects(f.direct(generateKey, args));
  const offered = await f.direct(generateKey, [{}, { phase: 'offer' }]) as { requestId: string };
  const other = await f.openWindow();
  await denied(await other.call(generateKey, [{}, { phase: 'begin', requestId: offered.requestId }]));
  await denied(await f.page.call(generateKey, [{}, { phase: 'begin', requestId: offered.requestId }], other.ticket));
  await assert.rejects(f.direct(loadKey, [{}, { phase: 'begin', requestId: offered.requestId }]));
  assert.deepEqual(await f.direct(generateKey, [{}, { phase: 'begin', requestId: offered.requestId }]),
    { requestId: offered.requestId, begun: true });
  await assert.rejects(f.direct(generateKey, [{}, { phase: 'begin', requestId: offered.requestId }]));
  assert.deepEqual(await f.direct(generateKey, [{}, { phase: 'settle', requestId: offered.requestId }]),
    { requestId: offered.requestId, settled: true });
  await assert.rejects(f.direct(generateKey, [{}, { phase: 'settle', requestId: offered.requestId }]));
  f.state.trusted = false;
  await assert.rejects(f.renderer(generateKey, { name: 'untrusted' }));
  f.state.trusted = true;
  const gate = Promise.withResolvers<void>();
  f.state.gate = gate.promise;
  const first = f.renderer(generateKey, { name: 'one' });
  await assert.rejects(f.renderer(generateKey, { name: 'two' }));
  gate.resolve();
  await first;
  assert.equal(f.state.writes, 1);
  assert.deepEqual(f.files(), ['one', 'one.pub']);
});

for (const loss of ['hold', 'release', 'account', 'login', 'agent', 'navigate', 'untrust', 'disconnect'] as const) {
  for (const phase of ['offer', 'begin'] as const) {
    if (phase === 'offer' && (loss === 'login' || loss === 'agent')) continue;
    test('SSH key action stops before the native write on ' + loss + ' at ' + phase, async t => {
      const f = await keyFixture(t);
      let reached = false;
      f.state.at = { phase, async run() {
        reached = true;
        switch (loss) {
          case 'hold': f.hold(); break;
          case 'release': f.release(); break;
          case 'account': f.switchOwner('owner-b'); f.switchOwner('owner-a'); break;
          case 'login': f.state.session = 'login-2'; break;
          case 'agent': await f.agent.replace(); break;
          case 'navigate': f.navigate(); break;
          case 'untrust': f.state.trusted = false; break;
          case 'disconnect': f.lifetime.abort(); break;
        }
      } };
      await assert.rejects(f.renderer(generateKey, { name: 'late' }));
      assert.ok(reached);
      assert.equal(f.state.writes, 0);
      assert.deepEqual(f.files(), []);
      assert.deepEqual(f.agent.received, []);
    });
  }
}

for (const loss of ['hold', 'account', 'login', 'agent', 'lost', 'navigate', 'disconnect', 'untrust', 'desktop-owner'] as const) {
  test('SSH key action after the write settles once without repeating it on ' + loss, async t => {
    const f = await keyFixture(t);
    f.state.duringWrite = async () => {
      f.state.duringWrite = undefined;
      if (loss === 'hold') f.hold();
      if (loss === 'account') { f.switchOwner('owner-b'); f.switchOwner('owner-a'); }
      if (loss === 'login') f.state.session = 'login-2';
      if (loss === 'agent') await f.agent.replace();
      if (loss === 'lost') { const lose = f.abort(); f.state.at = { phase: 'settle', run: lose }; }
      if (loss === 'navigate') f.navigate();
      if (loss === 'disconnect') f.lifetime.abort();
      if (loss === 'untrust') f.state.trusted = false;
      if (loss === 'desktop-owner') f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 1 };
    };
    const outcome = await f.renderer(generateKey, { name: 'once' }).then(value => ({ value }), (error: { code?: string }) => ({ error }));
    assert.equal(f.state.writes, 1);
    assert.deepEqual(f.files(), ['once', 'once.pub']);
    if (loss === 'agent') {
      assert.ok('value' in outcome);
      assert.equal((outcome.value as { agentLoaded: boolean }).agentLoaded, false);
      assert.deepEqual(f.agent.received, []);
      assert.deepEqual(f.state.phases, ['offer', 'begin', 'settle']);
    } else {
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, 'RESULT_UNKNOWN');
      if (loss === 'hold' || loss === 'account' || loss === 'lost') {
        assert.deepEqual(f.state.loads, ['once']);
        assert.deepEqual(f.state.phases, ['offer', 'begin', 'settle']);
      } else {
        assert.deepEqual(f.agent.received, []);
        if (loss === 'login') assert.deepEqual(f.state.phases, ['offer', 'begin', 'settle']);
      }
    }
  });
}

test('SSH key load enforces original list-local-keys selection and rejects unlisted or replaced keys', async t => {
  const f = await keyFixture(t);
  const existing = path.join(f.directory, 'existing');
  fs.writeFileSync(existing, 'inert private fixture');
  fs.writeFileSync(existing + '.pub', 'ssh-ed25519 AAAA fixture\n');
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), (e: { code?: string }) => e.code === 'PRECONDITION_FAILED');
  assert.deepEqual(f.state.loads, []);
  assert.deepEqual(f.state.phases, ['offer', 'settle']);

  const listed = await f.renderer(listKeys) as { keys: { privateKeyPath: string; pubkeyPath: string }[]; agentAvailable: boolean };
  assert.equal(listed.keys.length, 1);
  assert.equal(listed.keys[0].privateKeyPath, existing);
  assert.deepEqual(await f.renderer(readKey, { pubkeyPath: existing + '.pub' }), { content: 'ssh-ed25519 AAAA fixture' });
  await denied(await f.page.call(readKey, [{ pubkeyPath: existing + '.pub' }]));

  f.state.result = { success: false, failureReason: 'bad_passphrase', errorHint: 'bad passphrase', stderr: '' };
  const bad = await f.renderer(loadKey, { privateKeyPath: existing, passphrase: 'wrong' }) as { result: { success: boolean; failureReason: string } };
  assert.equal(bad.result.success, false);
  assert.equal(bad.result.failureReason, 'bad_passphrase');
  f.state.result = keyLoaded;
  assert.deepEqual(await f.renderer(loadKey, { privateKeyPath: existing, passphrase: 'right' }), { result: { ...keyLoaded } });
  assert.deepEqual(f.state.loads, ['existing', 'existing']);

  const addedLater = path.join(f.directory, 'later');
  fs.writeFileSync(addedLater, 'inert private fixture');
  fs.writeFileSync(addedLater + '.pub', 'ssh-ed25519 AAAA later\n');
  f.state.phases.length = 0;
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: addedLater }), (e: { code?: string }) => e.code === 'PRECONDITION_FAILED');
  assert.deepEqual(f.state.loads, ['existing', 'existing']);
  assert.deepEqual(f.state.phases, ['offer', 'settle']);

  const tempPriv = path.join(f.directory, 'existing.swap');
  fs.writeFileSync(tempPriv, 'replaced private key');
  fs.renameSync(tempPriv, existing);
  f.state.phases.length = 0;
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), (e: { code?: string }) => e.code === 'PRECONDITION_FAILED');
  assert.deepEqual(f.state.loads, ['existing', 'existing']);
  assert.deepEqual(f.state.phases, ['offer', 'settle']);

  await f.renderer(listKeys);
  const tempPub = path.join(f.directory, 'existing.pub.swap');
  fs.writeFileSync(tempPub, 'ssh-ed25519 BBBB replaced\n');
  fs.renameSync(tempPub, existing + '.pub');
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), (e: { code?: string }) => e.code === 'PRECONDITION_FAILED');
  assert.deepEqual(f.state.loads, ['existing', 'existing']);

  await f.renderer(listKeys);
  const made = await f.renderer(generateKey, { name: 'fresh' }) as { result: { privateKeyPath: string } };
  fs.writeFileSync(made.result.privateKeyPath, 'tampered generated key content');
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: made.result.privateKeyPath }), (e: { code?: string }) => e.code === 'PRECONDITION_FAILED');
  assert.deepEqual(f.state.loads, ['existing', 'existing', 'fresh']);

  await f.renderer(listKeys);
  f.navigate();
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), (e: { code?: string }) => e.code === 'PERMISSION_DENIED');
  assert.equal(f.sender.listenerCount('did-start-navigation'), 1);
});

for (const loss of ['hold', 'account', 'login', 'agent', 'replace', 'lost', 'navigate', 'disconnect', 'untrust', 'desktop-owner'] as const) {
  test('SSH key load reports RESULT_UNKNOWN without repeating after native dispatch on ' + loss, async t => {
    const f = await keyFixture(t);
    const existing = path.join(f.directory, 'load-target');
    fs.writeFileSync(existing, 'inert private fixture');
    fs.writeFileSync(existing + '.pub', 'ssh-ed25519 AAAA load-target\n');
    await f.renderer(listKeys);
    f.state.phases.length = 0;
    f.state.duringLoad = async () => {
      f.state.duringLoad = undefined;
      if (loss === 'hold') f.hold();
      if (loss === 'account') { f.switchOwner('owner-b'); f.switchOwner('owner-a'); }
      if (loss === 'login') f.state.session = 'login-2';
      if (loss === 'agent') await f.agent.replace();
      if (loss === 'replace') fs.writeFileSync(existing, 'rewritten during load');
      if (loss === 'lost') { const lose = f.abort(); f.state.at = { phase: 'settle', run: lose }; }
      if (loss === 'navigate') f.navigate();
      if (loss === 'disconnect') f.lifetime.abort();
      if (loss === 'untrust') f.state.trusted = false;
      if (loss === 'desktop-owner') f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 1 };
    };
    const outcome = await f.renderer(loadKey, { privateKeyPath: existing }).then(value => ({ value }), (error: { code?: string }) => ({ error }));
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, 'RESULT_UNKNOWN');
    assert.deepEqual(f.state.loads, ['load-target']);
    assert.deepEqual(f.agent.received, ['load-target']);
  });
}

for (const loss of ['hold', 'account', 'login', 'agent', 'replace', 'navigate', 'untrust', 'disconnect'] as const) {
  test('SSH key load rejects before native dispatch on ' + loss + ' at begin', async t => {
    const f = await keyFixture(t);
    const existing = path.join(f.directory, 'before-load');
    fs.writeFileSync(existing, 'inert private fixture');
    fs.writeFileSync(existing + '.pub', 'ssh-ed25519 AAAA before-load\n');
    await f.renderer(listKeys);
    f.state.at = { phase: 'begin', async run() {
      if (loss === 'hold') f.hold();
      if (loss === 'account') { f.switchOwner('owner-b'); f.switchOwner('owner-a'); }
      if (loss === 'login') f.state.session = 'login-2';
      if (loss === 'agent') await f.agent.replace();
      if (loss === 'replace') fs.writeFileSync(existing, 'rewritten during begin');
      if (loss === 'navigate') f.navigate();
      if (loss === 'untrust') f.state.trusted = false;
      if (loss === 'disconnect') f.lifetime.abort();
    } };
    const outcome = await f.renderer(loadKey, { privateKeyPath: existing }).then(value => ({ value }), (error: { code?: string }) => ({ error }));
    assert.ok('error' in outcome, loss);
    assert.notEqual(outcome.error.code, 'RESULT_UNKNOWN', loss);
    assert.deepEqual(f.state.loads, [], loss);
    assert.deepEqual(f.agent.received, [], loss);
  });
}

test('SSH key action refuses a Host without the capability instead of using the Desktop writer', async t => {
  const f = await keyFixture(t, [generateKey, loadKey]);
  const existing = path.join(f.directory, 'k');
  fs.writeFileSync(existing, 'inert private fixture');
  fs.writeFileSync(existing + '.pub', 'ssh-ed25519 AAAA k\n');
  const unsupported = (error: { code?: string }) => error.code === 'UNSUPPORTED_CAPABILITY';
  await assert.rejects(f.renderer(generateKey, { name: 'k' }), unsupported);
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), unsupported);
  await assert.rejects(f.renderer(generateKey), unsupported);
  const listed = await f.renderer(listKeys) as { keys: { privateKeyPath: string }[] };
  assert.equal(listed.keys.length, 1);
  await assert.rejects(f.renderer(loadKey, { privateKeyPath: existing }), unsupported);
  assert.equal(f.state.writes, 0);
  assert.deepEqual(f.state.loads, []);
  assert.deepEqual(f.files(), ['k', 'k.pub']);
  assert.deepEqual(f.state.phases, ['offer', 'offer', 'offer', 'offer']);
});

const devices = 'ssh-device-hosts:request';

test('device hosts cold launch binds the real SSH runtime and waits for the Device Link identity', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  await denied(await window.call(devices, [accessRead]));
  assert.equal(f.hostSsh.management, undefined);
  const link = f.connect();
  let id: string | null = null;
  const listening = Promise.withResolvers<() => void>();
  t.mock.method(link.sshController, 'self', () => id);
  t.mock.method(link.sshController, 'changed', (listener: () => void) => {
    listening.resolve(listener);
    return () => {};
  });
  const first = window.call(devices, [accessRead]);
  const wake = await listening.promise;
  id = 'local-desktop';
  wake();
  assert.deepEqual(await read(await first), []);
  assert.ok(f.hostSsh.management);
  await denied(await window.call(devices, [{ operation: 'restore', deviceId: id }]));
  await denied(await window.call(devices, [{ operation: 'restore', deviceId: 'unknown-peer' }]));
  await denied(await window.plugin(devices, accessRead));
  await link.stop();
  await denied(await window.call(devices, [accessRead]));
});

test('device restore publishes a managed alias through the authenticated Host route and denies stale replies', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const link = f.connect();
  const file = ownerScopedUserDataPath('ssh-device-access.json');
  const { emptySshDeviceTarget } = await import('../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js');
  fs.writeFileSync(file, JSON.stringify({ version: 1, keyDeviceId: null,
    targets: { desktop: { ...emptySshDeviceTarget(1), userDeleted: true } } }));
  let epoch = 1;
  const calls: string[] = [];
  t.mock.method(link.sshController, 'self', () => 'local');
  t.mock.method(link.sshController, 'peer', (id: string) => id === 'desktop' ? { desktop: true, name: 'Studio' } : null);
  t.mock.method(link.sshController, 'guard', () => {
    const issued = epoch;
    return () => assert.equal(epoch, issued);
  });
  t.mock.method(link, 'invokeRemoteWorker', async (id: string, _channel: string, args: Array<{ action: string }>, check: () => void) => {
    check();
    assert.equal(id, 'desktop');
    calls.push(args[0]!.action);
    return { ok: true, result: { enabled: true, authorized: true, revision: 7, transports: ['tunnel'],
      endpoint: { user: 'fixture', port: 22, addresses: [], hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43)] } } };
  });
  const restore = { operation: 'restore', deviceId: 'desktop' };
  assert.equal((await read(await page.call(devices, [accessRead])))[0].state, 'user-deleted');
  await read(await page.call(devices, [restore]));
  const result = await read(await page.call(devices, [accessRead]));
  assert.deepEqual(calls, ['status', 'enroll']);
  assert.equal(result[0].state, 'ready', JSON.stringify(f.received.filter(m => typeof m === 'string' && m.includes('ssh-access'))));
  assert.equal(result[0].alias, 'cindy-studio');
  const config = path.join(f.root, 'device-home', '.ssh', 'config');
  assert.match(fs.readFileSync(config, 'utf8'), /Include/i);
  f.beforeReply(() => { epoch++; });
  await denied(await page.call(devices, [restore]));
  assert.deepEqual(calls, ['status', 'enroll']);
});

test('device restore names the managed host after the peer in the Host SSH list', async t => {
  const f = await fixture(t);
  const page = await f.openWindow();
  const link = f.connect();
  const file = ownerScopedUserDataPath('ssh-device-access.json');
  const { emptySshDeviceTarget } = await import('../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js');
  fs.writeFileSync(file, JSON.stringify({ version: 1, keyDeviceId: null,
    targets: { desktop: { ...emptySshDeviceTarget(1), userDeleted: true } } }));
  t.mock.method(link.sshController, 'self', () => 'local');
  t.mock.method(link.sshController, 'peer', (id: string) => id === 'desktop' ? { desktop: true, name: 'Studio' } : null);
  t.mock.method(link.sshController, 'guard', () => () => {});
  t.mock.method(link, 'invokeRemoteWorker', async (id: string, _channel: string, args: Array<{ action: string }>, check: () => void) => {
    check();
    assert.equal(id, 'desktop');
    return { ok: true, result: { enabled: true, authorized: true, revision: 7, transports: ['tunnel'],
      endpoint: { user: 'fixture', port: 22, addresses: [], hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43)] } } };
  });
  await read(await page.call(devices, [{ operation: 'restore', deviceId: 'desktop' }]));
  const config = await readSshConfigDetailed(path.join(f.root, 'device-home', '.ssh', 'config'),
    { managedConfigPath: path.join(f.root, 'device-home', '.ssh', 'cindy.conf') });
  assert.equal(config.diagnostic, null);
  f.hostSsh.pool.directory.hydrate(config.hosts, f.admission.assertCurrent);
  const listed = await f.hostSsh.management!.list();
  const host = listed.hosts.find(entry => entry.config.id === 'cindy-studio');
  assert.equal(host?.config.displayName, 'Studio', JSON.stringify(listed));
});
