import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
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
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current, appPath: root,
    async listCompanionDevices() {
      state.reads++;
      await state.onDirectory();
      const desktop = { deviceId: 'peer', name: 'Other', platform: 'darwin', online: true,
        isSelf: false, remoteControlEnabled: true, controlEnabled: true, lastSeenAt: null };
      return [desktop, { ...desktop, deviceId: 'self' }, { ...desktop, deviceId: 'mobile', platform: 'android' },
        { ...desktop, deviceId: 'idle', online: false }];
    },
  } as Parameters<typeof batchTwoSources>[1]);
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
  const server = createHostServer({ instanceId: 'device-host', token, events: eventHub,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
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
      connection: headers['x-cindy-model-connection'],
      web: () => post(dismiss, { args: [{ kind: 'checklist' }], documentTicket: ticket }, false),
      invoke: (name: string, ...args: unknown[]) => post(name, { args, documentTicket: ticket }),
      noStream: () => { headers['x-cindy-model-connection'] = randomUUID(); },
      retire: () => post(control, { operation: 'retire', ticket }),
    };
  }
  const hold = () => { state.held = true; ++state.generation; };
  return { state, open, hold, profile, release: occupancy.release, switchOwner, transport, owners, services, owner, url, token,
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
