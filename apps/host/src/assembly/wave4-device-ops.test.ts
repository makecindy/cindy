import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFileCallerCapture, currentFileDocument } from '../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { answerCindyFileWindow, installCindyFileWindow, invokeCindyFileWindow } from '../../../desktop/src/main/cindy-files/cindyFileWindowCore.js';
import { createPendingCindyInstallQueue } from '../../../desktop/src/main/cindy-brain/openFileInstallCore.js';
import sync, { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { batchTwoSources } from './wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';

import { SETUP_SNAPSHOT_CHANNEL } from '@cindy/device-link';
import type { SetupWriter } from '../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.js';
import { createSetupTransferSource, requestSetupTransfer } from '../../../desktop/src/main/setup-migration/transfer.js';
import { pack as packSkillZip } from '../../../desktop/src/main/skillhub/zipPacker.js';
import { createOverrideSettingsFile, portableOverrideSettings } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import { answerSetupWindow, installSetupWindow, invokeSetupWindow } from '../../../desktop/src/main/setup-migration/setupWindowCore.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';

const guide = 'setup-migration:first-run-guide';
const preview = 'setup-migration:preview';
const prepare = 'maker:android:prepare-adb';
const adbPath = 'maker:android:set-adb-path';
const select = 'maker:android:set-default-device';
const status = 'maker:android:status';
const sources = 'setup-migration:sources';
const dismiss = 'setup-migration:dismiss';
const reset = 'task-export-directory:reset';
const taskManagement = 'task-management:request';
const entries = HOST_IPC_FAMILIES['wave4-device-ops'];

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-device-ops-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  const state = { held: false, generation: 0, cutover: true, pending: false,
    beforeSend: async () => {}, onProbe: (_command: string, _action: string) => {},
    onDirectory: async () => {}, downloads: 0, probes: 0, reads: 0, transportId: '5' };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = getActiveDataOwnerPushStamp();
  const account = ownerScopedUserDataPath();
  await fs.mkdir(account, { recursive: true });
  const raw = new Database(path.join(account, 'fixture.sqlite'));
  t.after(() => raw.close());
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, owner.dataOwnerId!);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); };
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'device-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  const eventHub = createEventHub();
  const services = {
    eventHub, account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, currentDeviceId: 'self',
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
  };
  const session = {
    epoch: 1, plans: 0, actions: [] as string[], onRead: async () => {},
    value: snapshot({ skills: [{ name: 'sample', version: '1', enabled: true, catalogScope: 'market', origin: 'installed' }] }),
  };
  const link = {
    listCompanionDevices: () => second.setup.listCompanionDevices(),
    captureRemoteAgentAccess(peer: string, read: boolean) {
      assert.equal(peer, 'peer');
      assert.equal(read, true);
      const epoch = session.epoch;
      const verify = () => { if (epoch !== session.epoch) throw Error('peer replaced'); };
      return Object.assign(verify, { assertDeliveryCurrent: verify });
    },
    async invokeRemoteWorker(id: string, channel: string, args: unknown[], before: () => void, fresh: boolean) {
      assert.equal(channel, SETUP_SNAPSHOT_CHANNEL);
      assert.equal(id, 'peer');
      assert.equal(fresh, true);
      before();
      const { action } = args[0] as { action: string };
      session.actions.push(action);
      if (action === 'caps') return { ok: true, result: { setupSnapshot: 1 } };
      await session.onRead();
      return { ok: true, result: session.value };
    },
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current, appPath: root, setupLink: () => link,
    async listCompanionDevices() {
      state.reads++;
      await state.onDirectory();
      const desktop = { deviceId: 'peer', name: 'Other', platform: 'darwin', online: true,
        isSelf: false, remoteControlEnabled: true, controlEnabled: true, lastSeenAt: null };
      return [desktop, { ...desktop, deviceId: 'self' }, { ...desktop, deviceId: 'mobile', platform: 'android' },
        { ...desktop, deviceId: 'idle', online: false }];
    },
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  const executable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  second.android.outboundFetch = async (_url, _init, authorize) => {
    authorize?.();
    state.downloads++;
    const zip = new JSZip().file('platform-tools/' + executable, 'isolated');
    return new Response(await zip.generateAsync({ type: 'arraybuffer' }));
  };
  second.android.probe = async (command, args) => {
    state.probes++;
    state.onProbe(command, args[0]);
    const valid = command.startsWith(profile + path.sep) && await fs.readFile(command, 'utf8').catch(() => '') === 'isolated';
    const stdout = valid ? args[0] === 'version' ? 'Android Debug Bridge version 1.0.41'
      : 'List of devices attached\nphone device transport_id:' + state.transportId + '\n' : '';
    return { stdout, stdoutBuffer: Buffer.from(stdout), stderr: '', exitCode: valid ? 0 : 1 };
  };
  (await owners.beginStartup())({ current, second, rotate: async () => assert.fail(), im: { official: () => null } });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-device-ops')!;
  const bindings = assembleHostFamilies([family], ctx)[family.family];
  const route = createHostIpcRoute({
    instanceId: 'device-host', entries, bindings, assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending,
  });

  const token = randomUUID();
  const control = 'internal:document-lifetime';
  const transport = { remote: false, abort: false, writes: 0 };
  const bridge = createPlatformClientBridge({ ownerId: owner.dataOwnerId!, assertCurrent() {
    if (!current()) throw Error('Retired owner');
  } });
  const server = createHostServer({ instanceId: 'device-host', token, events: eventHub,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    platformClient: () => bridge,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      if (request.channel === dismiss) transport.writes++;
      const invoke = () => route.handle(transport.abort ? { ...request, signal: AbortSignal.abort() } : request);
      const response = await (transport.remote
        ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: request.channel }, invoke) : invoke());
      if (!response.prepareReply || request.channel === control) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await state.beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function open() {
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'device-host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    t.after(() => stream.stop());
    await ready.promise;
    const post = async (channel: string, body: object, native = true) => {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
          ...(!native && { origin: 'https://example.invalid' }), ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    const opened = await post(control, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      doc, connection: headers['x-cindy-model-connection'],
      web: () => post(dismiss, { args: [{ kind: 'checklist' }], documentTicket: ticket }, false),
      invoke: (name: string, ...args: unknown[]) => post(name, { args, documentTicket: ticket }),
      noStream: () => { headers['x-cindy-model-connection'] = randomUUID(); },
      retire: () => post(control, { operation: 'retire', ticket }),
    };
  }
  const hold = () => { state.held = true; ++state.generation; };
  return { after: t.after, bridge, root, session, account, state, open, hold, profile, release: occupancy.release, switchOwner, transport, owners, services, owner, url, token,
    file: path.join(profile, executable), settings: path.join(profile, 'android-automation-settings.json'),
    migration: path.join(account, 'setup-migration-state.json'), directory: path.join(account, 'task-export-settings.json') };
}

async function read(file: string) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function absent(file: string) {
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
}

async function ok(reply: Promise<{ status: number; body: any }>) {
  const response = await reply;
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.result;
}

async function rejected(reply: Promise<{ status: number; body: any }>) {
  const response = await reply;
  assert.notEqual(response.status, 200);
  assert.equal(response.body.result, undefined);
}

test('ADB preparation publishes validated tools and discovery stays with its original window', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const ready = await ok(a.invoke(prepare));
  assert.equal(ready.ready, true);
  assert.equal(ready.source, 'prepared');
  assert.equal(await fs.readFile(ready.path, 'utf8'), 'isolated');
  assert.equal(f.state.downloads, 1);
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  const config = await ok(a.invoke(adbPath, { adbPathOverride: f.file }));
  assert.equal(config.value.adbPathOverride, f.file);
  assert.equal((await read(f.settings)).adbPathOverride, f.file);
  const found = await ok(a.invoke(status));
  assert.equal(found.devices[0].device_serial, 'phone');
  assert.equal(found.adb_path, f.file);
  const selection = { defaultDeviceSerial: 'phone' };
  await rejected(b.invoke(select, selection));
  f.state.transportId = '6';
  await rejected(a.invoke(select, selection));
  assert.equal((await read(f.settings)).defaultDeviceSerial ?? null, null);
  await ok(a.invoke(status));
  const selected = await ok(a.invoke(select, selection));
  assert.equal(selected.value.defaultDeviceSerial, 'phone');
  assert.equal((await read(f.settings)).defaultDeviceSerial, 'phone');
});

test('migration directory filters self and mobile, dismissal and export reset change only original files', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const result = await ok(a.invoke(sources));
  assert.deepEqual(result, [
    { deviceId: 'peer', name: 'Other', platform: 'darwin', online: true, lastSeenAt: null },
    { deviceId: 'idle', name: 'Other', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
  ]);
  assert.equal(f.state.reads, 1);
  await absent(f.migration);
  const lastRun = { sourceName: 'Other', finishedAt: 5, checklist: [{ id: 'p', label: 'Review', kind: 'plugin-manual' }] };
  await fs.writeFile(f.migration, JSON.stringify({ lastRun, pendingMigrationOffer: true }));
  await rejected(a.invoke(dismiss, { kind: 'checklist-item' }));
  assert.deepEqual(await ok(a.invoke(dismiss, { kind: 'pending-offer' })), { lastRun });
  await ok(a.invoke(dismiss, { kind: 'checklist-item', id: 'p' }));
  assert.equal((await read(f.migration)).lastRun.checklist[0].done, true);
  assert.deepEqual(await ok(a.invoke(dismiss, { kind: 'checklist' })), { lastRun: null });
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  await fs.writeFile(f.directory, '{}');
  assert.deepEqual(await ok(a.invoke(reset)), { path: null, exists: false, unreadable: false });
  await absent(f.directory);
});

test('native-only device actions reject browser, missing stream, Device Link, abort and retirement', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  await rejected(a.web());
  a.noStream();
  await rejected(a.invoke(dismiss, { kind: 'checklist' }));
  f.transport.remote = true;
  await rejected(b.invoke(prepare));
  await rejected(b.invoke(sources));
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  f.transport.remote = false;
  f.transport.abort = true;
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  f.transport.abort = false;
  await ok(b.retire());
  await rejected(b.invoke(dismiss, { kind: 'checklist' }));
  await absent(f.migration);
  assert.equal(f.state.probes + f.state.downloads + f.state.reads, 0);
});

test('hold prevents all five writes and dispatches no Android commands', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.directory, '{}');
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  f.hold();
  await rejected(a.invoke(prepare));
  await rejected(a.invoke(adbPath, { adbPathOverride: f.file }));
  await rejected(a.invoke(select, { defaultDeviceSerial: null }));
  await rejected(a.invoke(dismiss, { kind: 'checklist' }));
  await rejected(a.invoke(reset));
  await absent(f.settings);
  await absent(f.migration);
  assert.equal(await fs.readFile(f.directory, 'utf8'), '{}');
  assert.equal(f.state.probes + f.state.downloads, 0);
});

test('a hold cycle during tool validation prevents installation and cleans the stage', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.onProbe = file => {
    if (!file.includes('.adb-install-')) return;
    f.hold();
    f.state.held = false;
  };
  await rejected(a.invoke(prepare));
  assert.equal(f.state.generation, 1);
  assert.deepEqual(await fs.readdir(path.join(f.profile, 'android-platform-tools')), []);
});

test('revoking the device during final enumeration preserves Android settings', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.file, 'isolated', { mode: 0o755 });
  await ok(a.invoke(adbPath, { adbPathOverride: f.file }));
  await ok(a.invoke(status));
  const before = await fs.readFile(f.settings);
  f.state.onProbe = (_, action) => {
    if (action === 'devices') f.services.currentDeviceId = 'replacement';
  };
  await rejected(a.invoke(select, { defaultDeviceSerial: 'phone' }));
  assert.equal(f.services.currentDeviceId, 'replacement');
  assert.deepEqual(await fs.readFile(f.settings), before);
});

test('navigation during directory lookup returns no companion data', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  f.state.onDirectory = async () => { await ok(a.retire()); };
  await rejected(a.invoke(sources));
  assert.equal(f.state.reads, 1);
  f.state.onDirectory = async () => {};
  assert.equal((await ok(b.invoke(sources))).length, 2);
});

for (const boundary of ['hold', 'navigation', 'account', 'generation', 'release', 'device', 'retirement']) {
  test('a committed dismissal is delivered to its original owner across ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.open();
    let reached = false;
    f.state.beforeSend = async () => {
      reached = true;
      if (boundary === 'hold') f.hold();
      if (boundary === 'navigation') await ok(a.retire());
      if (boundary === 'account' || boundary === 'generation') f.switchOwner('synthetic-b');
      if (boundary === 'generation') f.switchOwner('synthetic-a');
      if (boundary === 'release') f.release();
      if (boundary === 'device') f.services.currentDeviceId = 'new';
      if (boundary === 'retirement') await f.owners.retire();
    };
    const reply = a.invoke(dismiss, { kind: 'checklist' });
    if (boundary === 'hold') assert.deepEqual(await ok(reply), { lastRun: null });
    else await rejected(reply);
    assert.ok(reached);
    assert.equal(f.transport.writes, 1);
    assert.equal((await read(f.migration)).suggestionDismissed, true);
  });
}

test('Android and export receipts survive only a post-commit hold', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await fs.writeFile(f.directory, '{}');
  f.state.beforeSend = async () => { f.hold(); };
  const installed = await ok(a.invoke(prepare));
  assert.equal(await fs.readFile(installed.path, 'utf8'), 'isolated');
  assert.ok(f.state.held);
  f.state.held = false;
  const saved = await ok(a.invoke(adbPath, { adbPathOverride: installed.path }));
  assert.equal(saved.value.adbPathOverride, installed.path);
  assert.ok(f.state.held);
  f.state.held = false;
  const cleared = await ok(a.invoke(reset));
  assert.equal(cleared.path, null);
  assert.ok(f.state.held);
  await absent(f.directory);
});

test('native proxy does not replay a committed dismissal after losing the response', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const stream = { id: a.connection, instance: 'device-host', owner: f.owner, signal: new AbortController().signal };
  let dropped = 0;
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
    async fetch(url, init) {
      const request = new URL(String(url));
      assert.equal(request.origin, f.url);
      const response = await fetch(url, init);
      if (decodeURIComponent(request.pathname).endsWith('/' + dismiss) && response.ok) {
        await response.json();
        dropped++;
        throw new TypeError('lost receipt');
      }
      return response;
    },
  });
  const entry = entries.find(item => item.channel === dismiss)!;
  await assert.rejects(proxy.invoke(entry, [{ kind: 'checklist' }], {
    id: randomUUID(), signal: new AbortController().signal,
  }), { code: 'RESULT_UNKNOWN' });
  assert.equal(dropped, 1);
  assert.equal(f.transport.writes, 1);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
});

test('task-management:request handles read, update, protect, reset and blocks wrong owner or hold over HTTP', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const stamp = { ownerId: f.owner.dataOwnerId!, ownerGeneration: f.owner.ownerGeneration };

  assert.deepEqual(await ok(a.invoke(taskManagement, { operation: 'read' })), { enabled: true, days: 7 });
  assert.deepEqual(await ok(a.invoke(taskManagement, {
    operation: 'update',
    owner: stamp,
    patch: { enabled: false, days: 12 },
  })), { enabled: false, days: 12 });
  assert.equal(await ok(a.invoke(taskManagement, {
    operation: 'protect',
    value: { ...stamp, viewed: ['task-1'], drafts: [] },
  })), undefined);
  await rejected(a.invoke(taskManagement, {
    operation: 'reset',
    owner: { ownerId: 'wrong-owner', ownerGeneration: stamp.ownerGeneration },
  }));
  f.hold();
  await rejected(a.invoke(taskManagement, { operation: 'read' }));
  await rejected(a.invoke(taskManagement, { operation: 'reset', owner: stamp }));
  f.state.held = false;
  assert.deepEqual(await ok(a.invoke(taskManagement, { operation: 'reset', owner: stamp })), { enabled: true, days: 7 });

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow);
    const sample = slow.first.find(ms => ms > 0);
    assert.ok(sample);
    t.diagnostic('seed=' + slow.seed + ' positive_ms=' + sample);
  }
});

type SetupTransferPort = ReturnType<Parameters<typeof createSetupMigrationService>[0]['transfer']>;

async function setupWindows(t: TestContext, port: Partial<Pick<SetupTransferPort, 'transfer' | 'importLocalSkill'>> = {}) {
  const f = await fixture(t);
  const client = new WebSocket(f.url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': 'device-host' },
  });
  const rpc = createHostPlatformRpc(client, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const request = op as Record<string, unknown>;
      if (request.method === 'identity') return { pid: process.pid, id: 'setup-window', protocol: 1 };
      if (request.method === 'ready') return true;
      assert.equal(request.method, 'setup.window');
      if (request.action === 'plan') f.session.plans++;
      return answerSetupWindow(request, signal);
    },
  });
  const disconnect = () => { rpc.close(); f.bridge.close(); };
  f.after(disconnect);
  await f.bridge.call({ method: 'ready' });
  const store = setupMigrationStateStore(f.account);
  const original = () => getActiveDataOwnerPushStamp().dataOwnerId;
  const unused = (): never => assert.fail('Unexpected migration effect');
  const state = {
    writes: [] as string[], progress: [] as string[], recent: true, now: 100,
    beforeWrite: async () => {}, beforeLookup: async () => {}, lost: false, generation: 1,
    writer: undefined as SetupWriter | undefined, installed: new Set<string>(), checks: 0, plansReady: false, afterCheck: async () => {},
  };
  const settingsPath = path.join(f.account, 'portable.json');
  const openSettings = () => createOverrideSettingsFile({
    filePath: () => settingsPath,
    label: 'setup-readback',
    defaults: { limit: 1 },
    normalize: raw => ({ limit: (raw as { limit: number }).limit }),
    log: { info() {}, warn() {} },
  });
  const settings = portableOverrideSettings(openSettings());
  const layoutPath = path.join(f.account, 'layout.json');
  const openLayout = () => createOverrideSettingsFile({
    filePath: () => layoutPath,
    label: 'setup-layout',
    defaults: { width: 1, theme: 'light' },
    normalize: raw => ({ width: (raw as { width: number }).width, theme: (raw as { theme: string }).theme }),
    log: { info() {}, warn() {} },
  });
  const layoutFile = openLayout();
  const layout = portableOverrideSettings(layoutFile);
  const createService = () => createSetupMigrationService({
    platform: 'darwin', now: () => state.now, ownerKey: original, hostClient: true,
    executionRoot: () => f.account,
    targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
    localSkills: async () => new Map(), providerIds: async () => new Set(), mcpIds: async () => new Set(),
    builtinTools: async () => new Map(), builtinKeys: () => new Set(), sshHostIds: unused,
    access: () => ({ remoteControlEnabled: false, keepAwake: false }),
    looksNew: async () => state.recent, legacyMigrated: () => false, checklistItemDone: () => false,
    listDevices: unused, invokeRemote: unused, settingsGroups: [{ id: 'collaboration', settings }, { id: 'layout', settings: layout }],
    readState: () => store.readStrict(), writeState: unused,
    updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value),
      { assertWritable: check, preserveDefaults: true, publishLocked }),
    source: {
      platform: 'darwin', now: Date.now, settingsGroups: [], readRendererPrefs: unused, readPlugins: unused,
      pluginSetupReady: unused, readMarketSources: unused, readSkills: unused, readMcpServers: unused,
      readProviders: unused, isUserProvider: unused, readBuiltinToolOverrides: unused, readAccess: unused,
      readHints: unused, readSshHosts: unused,
    },
    transfer: () => ({
      transfer: port.transfer ?? unused, createProvider: unused, createMcpServer: unused, hasBuiltinKey: unused, storeBuiltinKey: unused,
      pluginInstanceKey: unused, storePluginSecrets: unused, generateSshKey: unused, addSshHost: unused,
      importLocalSkill: port.importLocalSkill,
    }),
    apply: {
      marketNames: unused, addMarketSource: unused, pluginDetail: unused, installPlugin: unused,
      findGhost: () => null, setPluginEnabled: unused, setSkillEnabled: unused, pluginSetupMissing: unused,
      async findSkill(name) {
        await state.beforeLookup();
        return state.installed.has(name) ? { absolutePath: path.join(f.account, name),
          version: '1', catalogScope: 'market', enabled: true } : null;
      },
      async installSkill(name, _scope, writer) {
        state.writer = writer;
        await state.beforeWrite();
        state.writes.push(name);
        return { absolutePath: path.join(f.account, name) };
      },
    },
  });
  let service = createService();
  const bind = () => installSetupWindow({
    service, owner: original,
    capture(sender) {
      const generation = state.generation;
      const check = () => assert.equal(state.generation, generation);
      return { senderId: sender.id, document: sender, generation, assertCurrent: check, assertDelivery: check };
    },
  });
  bind();
  const restart = () => { service = createService(); bind(); };
  async function window(id: number) {
    const api = await f.open();
    const controller = new AbortController();
    const frame = { isDestroyed: () => false, detached: false, parent: null };
    const event = { sender: { id, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame } as unknown as Parameters<typeof invokeSetupWindow>[0];
    async function viaProxy(name: string, ...args: unknown[]) {
      const stream = { id: api.connection, instance: 'device-host', owner: f.owner, signal: controller.signal };
      const proxy = createHostIpcProxy({
        baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
        readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
      });
      const doc = { id: randomUUID(), signal: controller.signal };
      const entry = entries.find(item => item.channel === name)!;
      return invokeSetupWindow(event, doc, name, args, intent => proxy.invoke(entry, [intent], doc));
    }
    async function invoke(name: string, ...args: unknown[]) {
      return invokeSetupWindow(event, { id: api.doc, signal: controller.signal }, name, args, async payload => {
        state.plansReady ||= !!(payload as { consume?: string }).consume;
        const response = await api.invoke(name, payload);
        if (response.status !== 200) throw Error(JSON.stringify(response.body));
        if (name === preview && state.plansReady && (payload as { ticket?: string }).ticket) {
          ++state.checks;
          await state.afterCheck();
        }
        if (state.lost) throw Error('Lost receipt');
        return response.body.result;
      });
    }
    return { api, viaProxy, invoke, controller,
      async plan() {
        const plan = await invoke(preview, 'peer') as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationPlan;
        assert.deepEqual(plan.skills.map(item => item.key), ['skill:sample']);
        return { planId: plan.planId, keys: ['skill:sample'], approvedPluginKeys: [] };
      },
      apply: (request: unknown) => service.applyWindowRequest(request, id, unused, () => state.progress.push(api.doc)),
    };
  }
  return { ...f, restart, openSettings, settings, settingsPath, openLayout, layoutFile, layoutPath, ledger: path.join(f.account, 'setup-migration-apply.json'), disconnect, a: await window(1), b: await window(2), effects: state };
}

test('setup guide commits once on disk and dismissal shares the original owner file', async t => {
  const f = await setupWindows(t);
  const rename = sync.renameSync;
  let elapsed = 0;
  const publishes: string[] = [];
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.migration) {
      elapsed = performance.now() - start;
      publishes.push(to);
    }
  });
  const result = await f.a.invoke(guide) as Record<string, unknown>;
  assert.equal(result.migration, true);
  assert.equal((result.recommendedSource as { skills: number }).skills, 1);
  assert.deepEqual(f.session.actions, ['caps', 'snapshot']);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  assert.deepEqual(await f.b.invoke(guide), { show: false, migration: false, legacyMigrated: false });
  assert.deepEqual(publishes, [f.migration]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' setup-migration-state.json renameMs=' + elapsed.toFixed(3));
  }
  await ok(f.b.api.invoke(dismiss, { kind: 'checklist' }));
  assert.equal((await read(f.migration)).lastRun, null);
});

test('setup preview belongs to one window and one apply attempt with progress on the initiating document', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  await assert.rejects(f.b.apply(request));
  await rejected(f.b.api.invoke(preview, { deviceId: 'peer', consume: request.planId }));
  await assert.rejects(f.a.invoke(preview, { deviceId: 'peer', consume: request.planId }));
  const answers = await Promise.allSettled([f.a.apply(request), f.a.apply(request)]);
  assert.equal(answers.filter(item => item.status === 'fulfilled').length, 1, JSON.stringify(answers));
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.ok(f.effects.progress.length);
  assert.ok(f.effects.progress.every(doc => doc === f.a.api.doc));
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
});

test('setup rejects forged calls and unavailable, mobile or self targets before invoking the peer', async t => {
  const f = await setupWindows(t);
  await rejected(f.a.api.invoke(guide, { ticket: randomUUID() }));
  await rejected(f.a.api.invoke(preview, { ticket: randomUUID(), deviceId: 'peer' }));
  for (const id of ['idle', 'mobile', 'unknown', 'self']) await assert.rejects(f.a.invoke(preview, id));
  f.transport.remote = true;
  await assert.rejects(f.a.plan());
  f.transport.remote = false;
  f.transport.abort = true;
  await assert.rejects(f.a.invoke(guide));
  assert.deepEqual(f.session.actions, []);
  await absent(f.migration);
});

test('setup a source reconnect during snapshot cannot publish a guide, a stale preview or a migration', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  f.session.onRead = async () => { f.session.epoch++; };
  await assert.rejects(f.a.invoke(guide));
  await assert.rejects(f.a.plan());
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup rejects an in-flight preview on final client substitution, profile retirement or navigation', async t => {
  const f = await setupWindows(t);
  f.state.beforeSend = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.plan());
  f.state.beforeSend = async () => {};
  f.session.onRead = async () => { f.a.controller.abort(); };
  await assert.rejects(f.a.plan());
  f.session.onRead = async () => { f.switchOwner('synthetic-b'); };
  await assert.rejects(f.b.plan());
  await absent(f.migration);
});

test('setup admission and final delivery distinguish a hold during discovery from a hold after publication', async t => {
  const f = await setupWindows(t);
  f.session.onRead = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.a.invoke(guide));
  await absent(f.migration);
  f.session.onRead = async () => {};
  const request = await f.a.plan();
  f.state.beforeSend = async () => { f.hold(); };
  const result = await f.a.invoke(guide) as { show: boolean };
  assert.equal(result.show, true);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  f.state.held = false;
  f.state.beforeSend = async () => {};
  await assert.rejects(f.a.apply(request));
  assert.deepEqual(f.effects.writes, []);
});

test('setup lost consume response burns the plan without repeating any side effect', async t => {
  const f = await setupWindows(t);
  const attempt = await f.a.plan();
  f.effects.lost = true;
  await assert.rejects(f.a.apply(attempt), /Lost receipt/);
  f.effects.lost = false;
  await assert.rejects(f.a.apply(attempt));
  await rejected(f.a.api.invoke(preview, { deviceId: 'peer', consume: attempt.planId }));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup platform disconnect expires the original plan', async t => {
  const f = await setupWindows(t);
  const attempt = await f.a.plan();
  f.disconnect();
  await assert.rejects(f.a.apply(attempt));
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup stale owner, peer or lease cannot consume a previously delivered plan', async t => {
  const f = await setupWindows(t);
  for (const invalidate of [
    () => { f.effects.now += 31 * 60_000; },
    () => { f.effects.generation++; },
    () => { f.session.epoch++; },
    () => { f.release(); },
  ]) {
    const attempt = await f.a.plan();
    invalidate();
    await assert.rejects(f.a.apply(attempt));
  }
  assert.deepEqual(f.effects.writes, []);
  await absent(f.migration);
});

test('setup guide compare and swap preserves a dismissal made in another document during discovery', async t => {
  const f = await setupWindows(t);
  f.session.onRead = async () => { await ok(f.b.api.invoke(dismiss, { kind: 'checklist' })); };
  assert.equal((await f.a.invoke(guide) as { show: boolean }).show, false);
  assert.equal((await read(f.migration)).suggestionDismissed, true);
  assert.equal((await f.a.invoke(guide, { recheck: true }) as { show: boolean }).show, true);
});

test('setup negotiated native proxy returns the original plan without exposing the snapshot or transport ticket', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.viaProxy(preview, 'peer', { forceRefresh: true }) as Record<string, unknown>;
  assert.equal(typeof plan.planId, 'string');
  assert.equal('snapshot' in plan || 'ticket' in plan, false);
  await f.a.apply({ planId: plan.planId, keys: ['skill:sample'], approvedPluginKeys: [] });
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup failed discovery preserves the first-run opportunity and a pending offer clears only for this owner', async t => {
  const f = await setupWindows(t);
  f.state.onDirectory = async () => { throw Error('no directory'); };
  await assert.rejects(f.a.invoke(guide));
  await absent(f.migration);
  f.state.onDirectory = async () => {};
  f.session.onRead = async () => { throw Error('offline'); };
  const answer = await f.a.invoke(guide) as { migration: boolean };
  assert.equal(answer.migration, false);
  assert.equal((await read(f.migration)).pendingMigrationOffer, true);
  f.effects.recent = false;
  const hidden = await f.b.invoke(guide, { pendingOnly: true }) as { show: boolean };
  assert.equal(hidden.show, false);
  assert.ok(!(await read(f.migration)).pendingMigrationOffer);
});

test('setup selected items settle independently but a partial attempt cannot be replayed', async t => {
  const f = await setupWindows(t);
  const original = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [original, { ...original, name: 'second' }] });
  const plan = await f.a.invoke(preview, 'peer') as { planId: string };
  const request = { planId: plan.planId, keys: ['skill:sample', 'skill:second'], approvedPluginKeys: [] };
  let writes = 0;
  f.effects.beforeWrite = async () => { if (++writes === 2) throw Error('Unavailable'); };
  const answer = await f.a.apply(request);
  assert.deepEqual(answer.results.map(item => item.outcome), ['done', 'failed']);
  await assert.rejects(f.a.apply(request));
  assert.equal(writes, 2);
  const ledger = await read(f.ledger);
  assert.deepEqual(ledger.current.effects.map((entry: { result: string }) => entry.result),
    ['returned', 'unknown', 'returned']);
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup rejects inline credentials before handing a snapshot to the window', async t => {
  const f = await setupWindows(t);
  const server = { id: 'docs', name: 'Docs', transport: 'http' as const,
    url: 'https://docs.invalid', headers: {}, hasToken: true };
  for (const value of [
    snapshot({ mcpServers: [{ ...server, headers: { Authorization: 'synthetic' } }] }),
    snapshot({ mcpServers: [{ ...server, url: server.url + '/?key=synthetic' }] }),
    snapshot({ providers: [{ id: 'test', name: 'Test', auth: 'apiKey',
      config: { id: 'test', runtimes: { sample: { headers: { 'custom-header': 'synthetic' } } } } }] }),
    snapshot({ settings: [{ id: 'memory', values: { nested: { access_token: 'synthetic' } } }] }),
  ]) {
    f.session.value = value;
    await assert.rejects(f.a.invoke(preview, 'peer'), /SETUP_SNAPSHOT_INVALID/);
  }
  assert.equal(f.session.plans, 0);
  f.session.value = snapshot({ mcpServers: [server] });
  await f.a.invoke(preview, 'peer');
  assert.equal(f.session.plans, 1);
});

const cindy = 'cindy-files:open';

async function importWindow(t: TestContext) {
  const f = await fixture(t);
  t.mock.method(os, 'homedir', () => f.root);
  const themes = path.join(f.root, '.cindy', 'themes');
  const index = path.join(themes, '.packages', 'installed.json');
  const file = path.join(f.root, 'sample.cindy');
  const zip = new JSZip()
    .file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['light.json'] }))
    .file('light.json', JSON.stringify({ id: 'mist', name: 'Mist', type: 'light', colors: { surface: '#ffffff' } }));
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  await fs.writeFile(file, bytes);
  const frame = { parent: null, detached: false, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), { id: 12, mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame } as unknown as Parameters<typeof invokeCindyFileWindow>[0];
  const queue = createPendingCindyInstallQueue<number>({
    document: () => currentFileDocument(event.sender), readTargetId: id => id,
    notifyTarget() {}, reportNotificationFailure: () => assert.fail(),
  });
  const issue = () => {
    assert.ok(queue.queuePendingCindyInstall(file, sender.id, f.owner, getActiveDataOwnerPushStamp));
    return { pendingInstallId: queue.peekPendingCindyInstall(sender.id)!.id };
  };
  const state = {
    authorized: true, approvals: 0, broadcasts: 0, lastTicket: '',
    approve: async () => true, before: async (_action: unknown) => {}, onBroadcast: () => {},
  };
  const client = new WebSocket(f.url.replace('http:', 'ws:') + '/control/platform/socket', {
    headers: { authorization: 'Bearer ' + f.token, 'x-cindy-host-instance': 'device-host' },
  });
  const rpc = createHostPlatformRpc(client, {
    assertCurrent() {},
    async execute(op: unknown, signal: AbortSignal) {
      const request = op as Record<string, unknown>;
      if (request.method === 'identity') return { pid: process.pid, id: 'import-window', protocol: 1 };
      if (request.method === 'ready') return true;
      assert.equal(request.method, 'cindy.file');
      await state.before(request.action);
      return answerCindyFileWindow(request, signal);
    },
  });
  f.after(() => { rpc.close(); f.bridge.close(); });
  await f.bridge.call({ method: 'ready' });
  const a = await f.open(), b = await f.open();
  installCindyFileWindow({
    capture: createFileCallerCapture(() => getActiveDataOwnerPushStamp().dataOwnerId, () => {}),
    themes: () => themes,
    claimPendingInstall: queue.claimSelection,
    async confirm(origin, source) {
      assert.equal(origin, event);
      assert.equal(source, file);
      state.approvals++;
      return state.approve();
    },
    async broadcastThemes(check) {
      check();
      await fs.access(index);
      state.onBroadcast();
      check();
      state.broadcasts++;
    },
    reportFailure() { assert.fail(); },
  });
  const lifetime = new AbortController();
  const open = (input: unknown, window = a) => invokeCindyFileWindow(event, { id: a.doc, signal: lifetime.signal },
    [input], () => state.authorized, async ticket => {
      state.lastTicket = ticket;
      const reply = await window.invoke(cindy, { ticket });
      if (reply.status !== 200) throw Error('Import denied: ' + JSON.stringify(reply.body));
      return reply.body.result;
    });
  return { ...f, a, b, file, bytes, index, event, ui: state, importFile: open, issue, lifetime, sender };
}

test('Cindy file imports publish the approved bytes once and read back after a lost reply', async t => {
  const f = await importWindow(t);
  const rename = sync.renameSync;
  const elapsed: number[] = [];
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.index) elapsed.push(performance.now() - start);
  });
  await rejected(f.a.invoke(cindy, f.file));
  await rejected(f.a.invoke(cindy, { ticket: randomUUID() }));
  assert.deepEqual(await f.importFile({ ticket: randomUUID() }), { type: 'cancelled' });
  f.ui.approve = async () => false;
  assert.deepEqual(await f.importFile(f.file), { type: 'cancelled' });
  await absent(f.index);
  f.ui.approve = async () => true;
  f.state.beforeSend = async () => { f.ui.authorized = false; };
  const request = f.issue();
  await assert.rejects(f.importFile(request));
  assert.equal(f.ui.broadcasts, 0);
  f.state.beforeSend = async () => {};
  f.ui.authorized = true;
  assert.deepEqual(await f.importFile(request), { type: 'cancelled' });
  const digest = createHash('sha256').update(f.bytes).digest('hex');
  assert.deepEqual((await read(f.index)).themes, [{ id: 'mist', packageSha256: digest, themePath: 'light.json' }]);
  const filename = path.join(path.dirname(f.index), digest, 'light.json');
  assert.equal((await read(filename)).colors.surface, '#ffffff');
  const receipt = await f.importFile(f.file);
  assert.deepEqual(receipt, { type: 'theme', names: ['Mist'] });
  assert.equal(f.ui.approvals, 2);
  assert.equal(f.ui.broadcasts, 1);
  assert.equal(elapsed.length, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed[0] > 0);
    t.diagnostic('cindy seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' installed.json renameMs=' + elapsed[0].toFixed(3));
  }
  await rejected(f.a.invoke(cindy, { ticket: f.ui.lastTicket }));
  await fs.writeFile(filename, 'replaced');
  assert.deepEqual(await f.importFile(f.issue()), { type: 'invalid' });
  assert.equal(f.ui.broadcasts, 1);
});

test('Cindy file pending claim and ordinary path bind the selected plugin digest without installing', async t => {
  const f = await importWindow(t);
  const bytes = await new JSZip().file('ghost.json', '{}').generateAsync({ type: 'nodebuffer' });
  await fs.writeFile(f.file, bytes);
  const expected = { type: 'plugin', selection: {
    filePath: f.file, packageSha256: createHash('sha256').update(bytes).digest('hex'),
  } };
  const request = f.issue();
  assert.deepEqual(await f.importFile(request), expected);
  assert.equal(f.ui.approvals, 0);
  assert.deepEqual(await f.importFile(request), { type: 'cancelled' });
  assert.deepEqual(await f.importFile(f.file), expected);
  await assert.rejects(f.importFile(f.file, f.b));
  assert.equal(f.ui.approvals, 1);
  f.ui.approve = async () => {
    await fs.rename(f.file, f.file + '.old');
    await fs.writeFile(f.file, bytes);
    return true;
  };
  await assert.rejects(f.importFile(f.file));
  assert.equal(f.ui.broadcasts, 0);
  await absent(f.index);
});

test('Cindy file aborts publication on transient hold, navigation, owner change or lost authorization', async t => {
  const f = await importWindow(t);
  for (const invalidate of [
    () => { f.hold(); f.state.held = false; },
    () => { f.sender.emit('did-navigate', {}, 'next'); },
    () => { f.ui.authorized = false; },
    () => { f.switchOwner('synthetic-next'); },
  ]) {
    let entered = false;
    f.ui.authorized = true;
    f.ui.before = async action => {
      if (action === 'publish') { entered = true; invalidate(); }
    };
    await assert.rejects(f.importFile(f.file));
    assert.equal(entered, true);
    await absent(f.index);
    assert.equal(f.ui.broadcasts, 0);
  }
});

test('Cindy file delivers after post-commit hold but never broadcasts into a retired document', async t => {
  const f = await importWindow(t);
  f.state.beforeSend = async () => { f.hold(); };
  assert.deepEqual(await f.importFile(f.issue()), { type: 'theme', names: ['Mist'] });
  assert.equal(f.ui.broadcasts, 1);
  f.state.held = false;
  f.state.beforeSend = async () => {};
  f.ui.onBroadcast = () => f.lifetime.abort();
  await assert.rejects(f.importFile(f.file));
  assert.equal(f.ui.broadcasts, 1);
});

test('Cindy file native proxy sends only the selection ticket and does not retry a dropped publication', async t => {
  const f = await importWindow(t);
  const stream = { id: f.a.connection, instance: 'device-host', owner: f.owner, signal: new AbortController().signal };
  let dispatched = 0;
  const proxy = createHostIpcProxy({
    baseUrl: f.url, token: f.token, instanceId: stream.instance, modelConnection: () => stream,
    readOwner: () => ({ ...f.owner, canEnterApp: true }), applyAuthState() { assert.fail(); },
    async fetch(url, init) {
      const request = new URL(String(url));
      assert.equal(request.origin, f.url);
      const response = await fetch(url, init);
      if (decodeURIComponent(request.pathname).endsWith('/' + cindy) && response.ok) {
        const { args } = JSON.parse(String(init?.body));
        assert.equal(args.length, 1);
        assert.deepEqual(Object.keys(args[0]), ['ticket']);
        assert.equal(args[0].ticket.length, 36);
        await response.json();
        dispatched++;
        throw new TypeError('lost package receipt');
      }
      return response;
    },
  });
  let invoke!: Parameters<Parameters<typeof registerHostIpcProxies>[0]['ipcMain']['handle']>[1];
  const entry = entries.find(item => item.channel === cindy)!;
  registerHostIpcProxies({
    ipcMain: { removeHandler() {}, handle(_name, handler) { invoke = handler; } },
    proxy, entries: [entry],
    admit: {
      'trusted-app-renderer': event => assert.equal(event, f.event),
      'trusted-main-shell-renderer': () => assert.fail(),
      'trusted-main-window-main-frame': () => assert.fail(),
    },
  });
  await assert.rejects(async () => invoke(f.event, f.file), { code: 'RESULT_UNKNOWN' });
  assert.equal(dispatched, 1);
  assert.equal(f.ui.approvals, 1);
  assert.equal(f.ui.broadcasts, 0);
  assert.equal((await read(f.index)).themes[0].id, 'mist');
});

test('Cindy file checks hold just before index swap and verifies the committed index before broadcasting', async t => {
  const f = await importWindow(t);
  const write = sync.writeFileSync;
  let held = false;
  const open = sync.openSync;
  let temp: number | undefined;
  t.mock.method(sync, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]).startsWith(f.index + '.') && String(args[0]).endsWith('.tmp')) temp = fd;
    return fd;
  });
  t.mock.method(sync, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (args[0] === temp && !held) { held = true; f.hold(); f.state.held = false; }
  });
  await assert.rejects(f.importFile(f.issue()));
  assert.ok(held);
  await absent(f.index);
  const rename = sync.renameSync;
  let swapped = false;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === f.index) { swapped = true; write(to, '{}'); }
  });
  assert.deepEqual(await f.importFile(f.issue()), { type: 'invalid' });
  assert.ok(swapped);
  assert.equal(f.ui.broadcasts, 0);
});

test('setup drains the original writer before taking a new selection and invalidates earlier previews', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  const concurrent = await f.b.plan();
  const stale = await f.b.plan();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.effects.beforeWrite = async () => { entered.resolve(); await finish.promise; };
  const writing = f.a.apply(first);
  try {
    await Promise.race([entered.promise, writing.then(() => assert.fail('writer never called'))]);
    await assert.rejects(f.b.apply(concurrent));
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    assert.deepEqual(f.effects.writes, []);
  } finally {
    finish.resolve();
    await writing;
  }
  await assert.rejects(f.b.apply(stale));
  assert.deepEqual(f.effects.writes, ['sample']);
  const contents = await fs.readFile(f.ledger, 'utf8');
  assert.doesNotMatch(contents, /sample|peer|synthetic-a|skill:|absolutePath/);
  assert.equal(JSON.parse(contents).current.settled, true);
});

test('setup a hold cycle during lookup blocks dispatch even when resumed before the next effect', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  f.effects.beforeLookup = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, []);
  assert.deepEqual((await read(f.ledger)).current.effects, []);
  await absent(f.migration);
});

test('setup disconnect after the first effect preserves uncertainty and requires a fresh preview', async t => {
  const f = await setupWindows(t);
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [skill, { ...skill, name: 'second' }] });
  const plan = await f.a.invoke(preview, 'peer') as { planId: string };
  const selection = { planId: plan.planId, keys: ['skill:sample', 'skill:second'], approvedPluginKeys: [] };
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(selection));
  const interrupted = (await read(f.ledger)).current;
  assert.equal(interrupted.settled, false);
  assert.equal(interrupted.effects.length, 1);
  assert.equal(interrupted.effects[0].result, 'pending');
  assert.deepEqual(f.effects.progress, [f.a.api.doc]);
  await absent(f.migration);
  await assert.rejects(f.a.apply(selection));
  f.effects.beforeWrite = async () => {};
  const next = await f.b.invoke(preview, 'peer') as { planId: string };
  assert.deepEqual(f.effects.writes, ['sample']);
  await f.b.apply({ ...selection, planId: next.planId, keys: ['skill:second'] });
  const receipt = await read(f.ledger);
  assert.deepEqual(receipt.interrupted, interrupted);
  assert.notEqual(receipt.current.run, interrupted.run);
  assert.deepEqual(f.effects.writes, ['sample', 'second']);
});

for (const reason of ['navigation', 'owner', 'lease', 'window', 'stream'] as const) {
  test('setup rejects late completion on ' + reason + ' retirement', async t => {
    const f = await setupWindows(t);
    const plan = await f.a.plan();
    f.effects.beforeWrite = async () => {
      switch (reason) {
        case 'navigation': f.a.controller.abort(); break;
        case 'owner': f.switchOwner('synthetic-b'); break;
        case 'lease': await f.release(); break;
        case 'window': await f.a.api.retire(); break;
        case 'stream': f.disconnect(); break;
      }
    };
    await assert.rejects(f.a.apply(plan));
    assert.deepEqual(f.effects.writes, ['sample']);
    assert.deepEqual(f.effects.progress, [f.a.api.doc]);
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    await absent(f.migration);
  });
}

test('setup lost final reply cannot roll back or repeat a settled run', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  const rename = sync.renameSync;
  let delay = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.ledger) delay = performance.now() - start;
  });
  f.effects.afterCheck = async () => {
    if (sync.existsSync(f.ledger) && (await read(f.ledger)).current.settled) f.effects.lost = true;
  };
  await assert.rejects(f.a.apply(plan), /Lost receipt/);
  assert.ok(f.effects.checks > 1);
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  const receipt = (await read(f.ledger)).current;
  assert.equal(receipt.settled, true);
  assert.deepEqual(receipt.effects.map((entry: { result: string }) => entry.result), ['returned', 'returned']);
  f.effects.lost = false;
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, ['sample']);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(delay > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' setup-migration-apply.json renameMs=' + delay.toFixed(3));
  }
});

test('setup unreadable receipt cannot be replaced by a concurrent or fresh attempt', async t => {
  const f = await setupWindows(t);
  const request = await f.a.plan();
  await fs.writeFile(f.ledger, '{"current":');
  await assert.rejects(f.a.apply(request));
  await assert.rejects(f.b.plan());
  assert.equal(await fs.readFile(f.ledger, 'utf8'), '{"current":');
  assert.deepEqual(f.effects.writes, []);
});

test('setup new preview cannot redispatch an unresolved operation without reconciliation', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(first));
  assert.deepEqual(f.effects.writes, ['sample']);
  const prior = (await read(f.ledger)).current;
  assert.equal(prior.effects[0].result, 'pending');
  f.effects.beforeWrite = async () => {};
  const next = await f.b.plan();
  assert.notEqual(first.planId, next.planId);
  const retry = await f.b.apply(next);
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
});

test('setup a no-write interruption cannot hide a prior unresolved dispatch from the ledger', async t => {
  const f = await setupWindows(t);
  const first = await f.a.plan();
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(first));
  const prior = (await read(f.ledger)).current;
  assert.equal(prior.effects[0].result, 'pending');
  f.effects.beforeWrite = async () => {};
  const second = await f.b.plan();
  f.effects.beforeLookup = async () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.b.apply(second));
  const mid = await read(f.ledger);
  assert.deepEqual(mid.interrupted, prior);
  assert.equal(mid.current.effects.length, 0);
  f.effects.beforeLookup = async () => {};
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [skill, { ...skill, name: 'second' }] });
  const next = await f.a.invoke(preview, 'peer') as { planId: string };
  await f.a.apply({ planId: next.planId, keys: ['skill:second'], approvedPluginKeys: [] });
  assert.deepEqual(f.effects.writes, ['sample', 'second']);
  const ledger = await read(f.ledger);
  assert.deepEqual(ledger.interrupted, prior);
});

test('setup restart verifies the previous target before releasing an uncertain installation', async t => {
  const f = await setupWindows(t);
  f.effects.beforeWrite = async () => { ++f.session.epoch; };
  await assert.rejects(f.a.apply(await f.a.plan()));
  f.restart();
  f.effects.beforeWrite = async () => {};
  f.effects.installed.add('sample');
  f.effects.beforeLookup = async () => { ++f.session.epoch; };
  await assert.rejects(f.b.apply(await f.b.plan()));
  assert.equal((await read(f.ledger)).interrupted.effects[0].result, 'pending');
  f.effects.beforeLookup = async () => {};
  const skill = f.session.value.skills[0];
  f.session.value = snapshot({ skills: [{ ...skill, version: '2' }] });
  assert.equal((await f.b.apply(await f.b.plan())).results[0].outcome, 'failed');
  f.session.value = snapshot({ skills: [skill] });
  const confirmed = await f.b.apply(await f.b.plan());
  assert.equal(confirmed.results[0].outcome, 'skipped');
  assert.deepEqual(f.effects.writes, ['sample']);
  f.restart();
  f.effects.installed.clear();
  assert.equal((await f.a.apply(await f.a.plan())).results[0].outcome, 'done');
  assert.deepEqual(f.effects.writes, ['sample', 'sample']);
});

test('setup a returned result with no matching domain readback cannot be replayed after restart', async t => {
  const f = await setupWindows(t);
  await f.a.apply(await f.a.plan());
  const original = (await read(f.ledger)).current;
  assert.equal(original.settled, true);
  assert.equal(original.effects[0].result, 'returned');
  f.restart();
  const retry = await f.b.apply(await f.b.plan());
  assert.equal(retry.results[0].code, 'PRECONDITION_FAILED');
  assert.deepEqual(f.effects.writes, ['sample']);
});

function priorRun(source: string, key: string) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  return { run: randomUUID(), settled: false, source: hash(source),
    effects: [{ key: hash(key), result: 'pending' }] };
}

test('setup legacy main and backup both survive interleaved attempts across devices and selections', async t => {
  const f = await setupWindows(t);
  const first = priorRun('peer', 'skill:sample');
  const second = priorRun('peer', 'skill:second');
  const third = priorRun('other', 'skill:third');
  await fs.writeFile(f.ledger, JSON.stringify({ current: second, interrupted: third }));
  await fs.writeFile(f.ledger + '.bak', JSON.stringify({ current: first }));
  const skill = f.session.value.skills[0];
  const names = ['sample', 'second', 'third'];
  f.session.value = snapshot({ skills: names.map(name => ({ ...skill, name })) });
  const select = async () => {
    const plan = await f.b.invoke(preview, 'peer') as { planId: string };
    return f.b.apply({ planId: plan.planId, keys: names.map(name => 'skill:' + name), approvedPluginKeys: [] });
  };
  assert.deepEqual((await select()).results.map(item => item.outcome), ['failed', 'failed', 'done']);
  f.restart();
  assert.deepEqual((await select()).results.map(item => item.outcome), ['failed', 'failed', 'failed']);
  assert.deepEqual(f.effects.writes, ['third']);
  const ledger = await read(f.ledger);
  for (const prior of [first, second, third]) {
    assert.deepEqual([ledger.interrupted, ...ledger.outstanding].find(entry => entry.run === prior.run), prior);
  }
});

test('setup refuses a malformed backup and exhausted recovery budget without evicting older effects', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'skill:older');
  const contents = JSON.stringify({ current: prior });
  await fs.writeFile(f.ledger, contents);
  await fs.writeFile(f.ledger + '.bak', '{}');
  await assert.rejects(f.a.plan());
  const backup = priorRun('peer', 'skill:extra');
  backup.effects = Array.from({ length: 8192 }, (_, i) => priorRun('peer', 'skill:' + i).effects[0]);
  const previous = JSON.stringify({ current: backup });
  await fs.writeFile(f.ledger + '.bak', previous);
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.equal(await fs.readFile(f.ledger, 'utf8'), contents);
  assert.equal(await fs.readFile(f.ledger + '.bak', 'utf8'), previous);
  assert.deepEqual(f.effects.writes, []);
});

for (const change of ['hold', 'device', 'owner'] as const) {
  test('setup final receipt checks ' + change + ' after durable settlement', async t => {
    const f = await setupWindows(t);
    const plan = await f.a.plan();
    let committed = false;
    f.state.beforeSend = async () => {
      if (!sync.existsSync(f.ledger) || !(await read(f.ledger)).current.settled) return;
      committed = true;
      if (change === 'hold') f.hold();
      if (change === 'device') f.session.epoch++;
      if (change === 'owner') f.switchOwner('synthetic-b');
    };
    if (change === 'hold') assert.equal((await f.a.apply(plan)).results[0].outcome, 'done');
    else await assert.rejects(f.a.apply(plan));
    assert.ok(committed);
    assert.deepEqual(f.effects.writes, ['sample']);
    assert.equal((await read(f.ledger)).current.settled, true);
    await assert.rejects(f.a.apply(plan));
  });
}

test('setup a competing ledger change before dispatch is not overwritten', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'skill:foreign');
  const bytes = JSON.stringify({ current: prior });
  f.effects.beforeLookup = async () => { await fs.writeFile(f.ledger, bytes); };
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.deepEqual(f.effects.writes, []);
  assert.equal(await fs.readFile(f.ledger, 'utf8'), bytes);
});

test('setup pending provider cannot fall back to the renderer or suppress an independent skill', async t => {
  const f = await setupWindows(t);
  const prior = priorRun('peer', 'provider:demo');
  await fs.writeFile(f.ledger, JSON.stringify({ current: prior }));
  f.session.value = snapshot({ skills: f.session.value.skills, providers: [
    { id: 'demo', name: 'Demo', auth: 'apiKey', config: { id: 'demo' } },
  ] });
  const selection = await f.a.plan();
  const result = await f.a.apply({ ...selection, keys: [...selection.keys, 'provider:demo'] });
  assert.deepEqual(result.handledKeys, ['provider:demo']);
  assert.deepEqual(result.results.find(item => item.key === 'provider:demo'),
    { key: 'provider:demo', outcome: 'failed', code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.effects.writes, ['sample']);
  assert.deepEqual((await read(f.ledger)).interrupted, prior);
});

test('setup reconciles under the settings lock without trusting stale preferences or overwriting a later choice', async t => {
  const f = await setupWindows(t);
  const rename = sync.renameSync;
  let delay = 0;
  let writes = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === f.settingsPath) {
      if (++writes === 1) delay = performance.now() - start;
    }
  });
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const apply = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] });
  };
  assert.equal((await apply()).results[0].outcome, 'done');
  assert.equal(writes, 1);
  assert.deepEqual(f.settings.readCustomized(), { limit: 3 });
  await f.openSettings().writePatchAtomic({ limit: 9 });
  assert.equal((await apply()).results[0].outcome, 'failed');
  assert.deepEqual(f.openSettings().readStrict(), { limit: 9 });
  await f.openSettings().writePatchAtomic({ limit: 3 });
  assert.equal((await apply()).results[0].outcome, 'skipped');
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  assert.equal(writes, 3);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(delay > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' portable.json renameMs=' + delay.toFixed(3));
  }
});

for (const boundary of ['settings', 'summary'] as const) {
  for (const revoke of ['hold', 'device'] as const) {
    test('setup revalidates ' + revoke + ' after acquiring the ' + boundary + ' writer', async t => {
      const f = await setupWindows(t);
      f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
      const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
      const target = boundary === 'settings' ? f.settingsPath : f.migration;
      const open = fs.open;
      let changed = false;
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[0] === target + '.lock' && args[1] === 'wx') {
          changed = true;
          if (revoke === 'device') f.session.epoch++;
          else { f.hold(); f.state.held = false; }
        }
        return handle;
      });
      await assert.rejects(f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] }));
      assert.equal(changed, true);
      await absent(target);
      assert.equal((await read(f.ledger)).current.settled, false);
      if (boundary === 'summary') assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
    });
  }
}

test('setup delivers once when hold starts at the summary rename', async t => {
  const f = await setupWindows(t);
  const plan = await f.a.plan();
  const rename = sync.renameSync;
  let publications = 0;
  t.mock.method(sync, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to === f.migration) { publications++; f.hold(); }
  });
  assert.equal((await f.a.apply(plan)).results[0].outcome, 'done');
  assert.equal(publications, 1);
  assert.equal((await read(f.ledger)).current.settled, true);
  assert.equal((await read(f.migration)).lastRun.sourceDeviceId, 'peer');
  f.state.held = false;
  await assert.rejects(f.a.apply(plan));
  assert.deepEqual(f.effects.writes, ['sample']);
});

test('setup excludes a live writer in another process and recovers after exit between publish and receipt', async t => {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const previewSettings = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return { planId, keys: ['settings:collaboration'], approvedPluginKeys: [] };
  };
  const old = await previewSettings();
  const worker = new URL('../test-support/setup-migration-process.ts', import.meta.url);
  const child = fork(worker, [f.account], {
    execArgv: [...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
      '--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  try {
    const [state] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(state, 'published');
    assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
    assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
    await assert.rejects(f.a.apply(old), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(previewSettings());
  } finally {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exit, [0, null]);
  }
  const lock = f.ledger + '.lock';
  const past = new Date(Date.now() - 60_000);
  await fs.utimes(lock, past, past);
  const original = await fs.stat(f.settingsPath, { bigint: true });
  f.restart();
  const next = await f.a.apply(await previewSettings());
  assert.equal(next.results[0].outcome, 'skipped');
  assert.equal((await read(f.ledger)).current.settled, true);
  assert.equal((await read(f.ledger)).interrupted, undefined);
  const recovered = await fs.stat(f.settingsPath, { bigint: true });
  assert.equal(recovered.ino, original.ino);
  assert.equal(recovered.mtimeNs, original.mtimeNs);
  await absent(lock);
});

test('setup install guard expires with the effect and rechecks a changed peer before install', async t => {
  const f = await setupWindows(t);
  f.effects.beforeWrite = async () => {
    const writer = f.effects.writer;
    assert.ok(writer);
    writer.assertCurrent();
    await writer.check();
    f.session.epoch++;
    await writer.check();
  };
  await assert.rejects(f.a.apply(await f.a.plan()));
  assert.deepEqual(f.effects.writes, []);
  const writer = f.effects.writer;
  assert.ok(writer);
  assert.throws(writer.assertCurrent);
  await assert.rejects(writer.check());
  assert.equal((await read(f.ledger)).current.effects[0].result, 'pending');
  await absent(f.migration);
});

test('setup hold after settings publication prevents the next write and resumes by locked readback', async t => {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'collaboration', values: { limit: 3 } }] });
  const apply = async () => {
    const { planId } = await f.a.invoke(preview, 'peer') as { planId: string };
    return f.a.apply({ planId, keys: ['settings:collaboration'], approvedPluginKeys: [] });
  };
  let interrupted = false;
  f.state.beforeSend = async () => {
    if (!interrupted && sync.existsSync(f.settingsPath)) {
      interrupted = true;
      f.hold();
    }
  };
  await assert.rejects(apply());
  assert.ok(interrupted);
  assert.deepEqual(f.openSettings().readStrict(), { limit: 3 });
  await absent(f.migration);
  const original = await fs.stat(f.settingsPath, { bigint: true });
  f.state.held = false;
  f.restart();
  assert.equal((await apply()).results[0].outcome, 'skipped');
  assert.equal((await fs.stat(f.settingsPath, { bigint: true })).mtimeNs, original.mtimeNs);
  assert.equal((await read(f.ledger)).current.settled, true);
});

async function layoutWindows(t: TestContext) {
  const f = await setupWindows(t);
  f.session.value = snapshot({ settings: [{ id: 'layout', values: { width: 5, theme: 'dark' } }] });
  const customized = () => portableOverrideSettings(f.openLayout()).readCustomized();
  const request = (planId: string) => ({ planId, keys: ['settings:layout'], approvedPluginKeys: [] });
  const migrate = async (window: typeof f.a = f.a) => {
    const plan = await window.invoke(preview, 'peer') as import('../../../desktop/src/shared/setupMigration.js').SetupMigrationPlan;
    const state = plan.settings.find(item => item.key === 'settings:layout')?.state;
    return { state, results: (await window.apply(request(plan.planId))).results };
  };
  await f.layoutFile.writePatchAtomic({ theme: 'blue' });
  const first = await migrate();
  assert.equal(first.state, 'ready');
  assert.deepEqual(first.results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(customized(), { width: 5, theme: 'blue' });
  await f.layoutFile.writePatchAtomic({ theme: 'light' });
  assert.deepEqual(customized(), { width: 5 });
  return { ...f, customized, migrate, request };
}

test('setup a key kept during migration and later cleared to default is migrated again like the desktop main line', async t => {
  const f = await layoutWindows(t);
  const second = await f.migrate();
  assert.equal(second.state, 'ready');
  assert.deepEqual(second.results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.equal((await read(f.ledger)).current.settled, true);
  const third = await f.migrate();
  assert.deepEqual(third.results, [{ key: 'settings:layout', outcome: 'skipped' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.doesNotMatch(await fs.readFile(f.ledger, 'utf8'), /width|theme|dark|blue|layout/);
});

for (const change of ['reverted', 'edited', 'source', 'legacy'] as const) {
  test('setup an earlier settings receipt is still refused when the migrated value was ' + change, async t => {
    const f = await layoutWindows(t);
    let expected: Record<string, unknown> = { width: 5 };
    if (change === 'reverted') {
      await f.layoutFile.writePatchAtomic({ width: 1 });
      expected = {};
    }
    if (change === 'edited') {
      await f.layoutFile.writePatchAtomic({ width: 7 });
      expected = { width: 7 };
    }
    if (change === 'source') f.session.value = snapshot({ settings: [{ id: 'layout', values: { width: 6, theme: 'dark' } }] });
    if (change === 'legacy') {
      const ledger = await read(f.ledger);
      assert.ok(ledger.current.effects.some((entry: { written?: string[] }) => entry.written?.length === 1));
      for (const run of [ledger.current, ledger.interrupted, ...(ledger.outstanding ?? [])]) {
        for (const entry of run?.effects ?? []) delete entry.written;
      }
      await fs.writeFile(f.ledger, JSON.stringify(ledger), { mode: 0o600 });
    }
    const before = await fs.readFile(f.layoutPath).catch(() => null);
    const second = await f.migrate();
    assert.equal(second.state, 'ready');
    assert.deepEqual(second.results, [{ key: 'settings:layout', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    assert.deepEqual(f.customized(), expected);
    assert.deepEqual(await fs.readFile(f.layoutPath).catch(() => null), before);
  });
}

test('setup the resumed write for a cleared kept key stops on an account switch at the settings writer', async t => {
  const f = await layoutWindows(t);
  const open = fs.open;
  let locks = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.layoutPath + '.lock' && args[1] === 'wx' && ++locks === 2) f.switchOwner('synthetic-b');
    return handle;
  });
  const before = await fs.readFile(f.layoutPath).catch(() => null);
  await assert.rejects(f.migrate());
  assert.equal(locks, 2);
  assert.deepEqual(f.customized(), { width: 5 });
  assert.deepEqual(await fs.readFile(f.layoutPath).catch(() => null), before);
  assert.equal((await read(f.ledger)).current.settled, false);
});

test('setup the resumed write for a cleared kept key excludes a concurrent attempt and writes once', async t => {
  const f = await layoutWindows(t);
  const first = await f.a.invoke(preview, 'peer') as { planId: string };
  const concurrent = await f.b.invoke(preview, 'peer') as { planId: string };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const open = fs.open;
  let locks = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.layoutPath + '.lock' && args[1] === 'wx' && ++locks === 2) {
      entered.resolve();
      await finish.promise;
    }
    return handle;
  });
  const writing = f.a.apply(f.request(first.planId));
  try {
    await Promise.race([entered.promise, writing.then(() => assert.fail('resumed write never started'))]);
    await assert.rejects(f.b.apply(f.request(concurrent.planId)));
    assert.deepEqual(f.customized(), { width: 5 });
  } finally {
    finish.resolve();
  }
  assert.deepEqual((await writing).results, [{ key: 'settings:layout', outcome: 'done' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
  assert.deepEqual((await f.migrate(f.b)).results, [{ key: 'settings:layout', outcome: 'skipped' }]);
  assert.deepEqual(f.customized(), { width: 5, theme: 'dark' });
});

async function peerTransferWindows(t: TestContext) {
  const source = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'setup-peer-source-')));
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  await fs.mkdir(path.join(source, 'sample'));
  await fs.writeFile(path.join(source, 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Synthetic\n---\nSynthetic sample\n');
  const wire = {
    allow: false, confirms: 0, packs: 0, requests: 0, installs: [] as string[],
    fail: undefined as undefined | ((action: string, reply: () => Promise<unknown>) => Promise<unknown>),
  };
  const peer = createSetupTransferSource({
    ownerKey: () => 'synthetic-peer', requesterName: async () => 'This', describeSecrets: async () => [],
    describeSshHosts: async () => [], describeSkills: async names => [...names],
    async packSkill(name) {
      wire.packs++;
      return packSkillZip(path.join(source, name), { timeoutMs: 30_000 });
    },
    sshKeyFingerprint: () => null,
    async confirm() {
      wire.confirms++;
      return wire.allow;
    },
    collectSecrets: async () => assert.fail('Unexpected secrets'), authorizeSsh: async () => assert.fail('Unexpected SSH'),
  });
  const answer = async (op: unknown) => {
    try {
      return await peer(op, 'controller');
    } catch (error) {
      const code = /\b(?:SETUP|SKILL)_[A-Z0-9_]+\b/.exec((error as Error).message)?.[0] ?? 'SETUP_SOURCE_UNAVAILABLE';
      throw Object.assign(new Error(`[${code}] setup transfer unavailable`), { code: 'IPC_ERROR' });
    }
  };
  const f = await setupWindows(t, {
    transfer: input => requestSetupTransfer({
      randomId: randomUUID,
      invoke: async (_target, op) => {
        const action = (op as { action: string }).action;
        if (action === 'transfer') wire.requests++;
        return wire.fail ? wire.fail(action, () => answer(op)) : answer(op);
      },
    }, { deviceId: 'peer', ...input }),
    async importLocalSkill(name, archive) {
      assert.ok(archive.length > 0);
      wire.installs.push(name);
      return { absolutePath: path.join(source, 'installed', name) };
    },
  });
  f.session.value = snapshot({ transfer: 2, skills: [
    { name: 'sample', version: null, enabled: true, catalogScope: null, origin: null },
  ] });
  const ledger = async () => (await read(f.ledger)) as {
    current: { settled: boolean; effects: { key: string; result: string }[] };
  };
  const step = async () => (await ledger()).current.effects.find(entry => entry.key === createHash('sha256').update('transfer|skill:sample').digest('hex'))?.result;
  return { ...f, wire, ledger, step };
}

test('setup a refusal on the source computer lets a fresh preview ask again and installs the Skill once', async t => {
  const f = await peerTransferWindows(t);
  const first = await f.a.plan();
  const refused = await f.a.apply(first);
  assert.deepEqual(refused.results, [{ key: 'skill:sample', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.packs, f.wire.installs.length], [1, 1, 0, 0]);
  assert.equal(await f.step(), 'returned');
  assert.equal((await f.ledger()).current.settled, true);
  f.wire.allow = true;
  const again = await f.b.plan();
  assert.notEqual(again.planId, first.planId);
  const retry = await f.b.apply(again);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'done' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.packs], [2, 2, 1]);
  assert.deepEqual(f.wire.installs, ['sample']);
  assert.ok((await f.ledger()).current.effects.every(entry => entry.result === 'returned'));
});

for (const [name, code, message, allowed] of [
  ['a timeout that mentions the refusal', 'INVOKE_TIMEOUT', 'lost response while waiting for SETUP_TRANSFER_DECLINED or acceptance', false],
  ['a reset link that mentions the refusal', 'PEER_RESET', 'lost response while waiting for SETUP_TRANSFER_DECLINED or acceptance', false],
  ['a plain timeout', 'INVOKE_TIMEOUT', 'lost response', false],
  ['a lost reply after the source allowed', 'INVOKE_TIMEOUT', 'lost response after SETUP_TRANSFER_DECLINED', true],
  ['an unreadable reply after the source allowed', 'IPC_ERROR', '[INTERNAL] invalid invoke result transfer: SETUP_TRANSFER_DECLINED', true],
] as const) {
  test(`setup ${name} stays unknown and is not requested again after a fresh preview`, async t => {
    const f = await peerTransferWindows(t);
    f.wire.allow = allowed;
    f.wire.fail = async (action, reply) => {
      if (action !== 'transfer') return reply();
      if (allowed) await reply();
      throw Object.assign(new Error(message), { code });
    };
    const first = await f.a.plan();
    const answer = await f.a.apply(first);
    assert.equal(answer.results[0].outcome, 'failed');
    assert.equal(await f.step(), 'unknown');
    const again = await f.b.plan();
    assert.notEqual(again.planId, first.planId);
    const retry = await f.b.apply(again);
    assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'failed', code: 'PRECONDITION_FAILED' }]);
    assert.deepEqual([f.wire.requests, f.wire.confirms, f.wire.installs.length], [1, allowed ? 1 : 0, 0]);
  });
}

test('setup a refusal while fetching an allowed Skill does not reuse the old approval on the next preview', async t => {
  const f = await peerTransferWindows(t);
  f.wire.allow = true;
  f.wire.fail = async (action, reply) => {
    if (action !== 'skill-chunk') return reply();
    f.wire.fail = undefined;
    throw Object.assign(new Error('[SETUP_TRANSFER_DECLINED] setup transfer unavailable'), { code: 'IPC_ERROR' });
  };
  const first = await f.a.plan();
  const refused = await f.a.apply(first);
  assert.deepEqual(refused.results, [{ key: 'skill:sample', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' }]);
  assert.equal(await f.step(), 'returned');
  assert.deepEqual(f.wire.installs, []);
  const again = await f.b.plan();
  const retry = await f.b.apply(again);
  assert.deepEqual(retry.results, [{ key: 'skill:sample', outcome: 'done' }]);
  assert.deepEqual([f.wire.requests, f.wire.confirms], [2, 2]);
  assert.deepEqual(f.wire.installs, ['sample']);
});
