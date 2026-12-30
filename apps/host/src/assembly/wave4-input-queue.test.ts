import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createWave4RuntimeOwners, createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { bindInputTextEdit } from './input-text-edit.js';
import { bindInputQueue } from './wave4-input-queue.js';
import { batchAccount, batchOneSources, createSessionControlAdmission } from './wiring/services.js';

const lifetime = 'internal:document-lifetime';
const entries = [...HOST_IPC_FAMILIES['wave4-input-queue']!, ...HOST_IPC_FAMILIES['input-text-edit']!];

function bindQueueEdits(capture: Parameters<typeof bindInputQueue>[0]) {
  return { ...bindInputQueue(capture), ...bindInputTextEdit(capture) };
}
type Projection = { pendingQueue: { clientId: string; text: string }[]; queueEditLocks: string[]; queueInteractionLocks: string[]; turnInProgress?: boolean };
type Reply = { status: number; body: { result?: Projection; error?: { code?: string } } };

function launchPair() {
  const parent = Object.assign(new EventEmitter(), { connected: true, env: { CINDY_HOST_WINDOW_IPC: '1' },
    send(packet: object) { parent.emit('packet', packet); } });
  return parent as unknown as NodeJS.Process;
}

async function pairedKey(instanceId: string) {
  const host = launchPair(), desktop = launchPair();
  desktop.once('packet', packet => host.emit('message', packet));
  host.once('packet', () => announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, desktop));
  return receiveHostWindowKey(instanceId, host);
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const delayTrace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delayTrace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-input-queue-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  await mkdir(profile, { recursive: true });
  await mkdir(path.join(root, 'source'));
  const state = { held: false, generation: 0 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: path.join(root, 'source'), assertCurrent() {},
    async verifyRetirement(target) { return { profile: target, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const readOwner = getActiveDataOwnerPushStamp;
  const events = createEventHub();
  const maker = createFakeMaker();
  const sessionControlAdmission = createSessionControlAdmission(lease, readOwner, onAppSessionInvalidated)!;
  t.after(() => sessionControlAdmission.dispose());
  const hooks = { readSession: async () => {}, persist: async () => {}, admitted() {} };
  const clearedNotifications: Array<{ id: string; boundary: number }> = [];
  const queue = createInputQueue({
    getMaker: () => maker, statDirectory: async () => ({ isDirectory: () => true }), hub: events,
    async readSession(id: string) {
      await hooks.readSession();
      return { id, status: 'active', agentKind: 'claude-code', model: 'stored-model', workingDir: root,
        providerId: 'xd', permissionMode: 'ask', planModeEnabled: false };
    },
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent() {}, admitLocalRoute: async () => {},
    onSessionCleared: (id: string, boundary: number) => { clearedNotifications.push({ id, boundary }); },
    sessionControlAdmission, readOwnerStamp: readOwner, loadQueueSnapshot: loadAgentInputQueueSnapshot,
    async persistQueueSnapshot(...args: Parameters<typeof saveAgentInputQueueSnapshot>) {
      await saveAgentInputQueueSnapshot(...args);
      await hooks.persist();
    },
  });
  t.after(() => queue.dispose());
  const cancelled: string[] = [];
  const cancelGate = { wait: async () => {} };
  queue.bindCancelStartupWait(async (id: string, assertWritable: () => void) => {
    await cancelGate.wait();
    assertWritable();
    cancelled.push(id);
  });
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: lease.assertCurrent, profileHoldGeneration: () => state.generation };
  const services = {
    profileDir: profile, layout: { ...layout, configDir: root }, runtime: { owner: 'fixture' },
    admission: lease, taskWriteAdmission: authority, sessionControlAdmission, eventHub: events,
    inputQueue: Object.create(queue, { sessionControls: { value(writer: unknown) {
      const controls = queue.sessionControls(writer);
      hooks.admitted();
      return controls;
    } } }),
    get account() { return { authenticated: !!readOwner().dataOwnerId, realm: 'global' }; },
    currentSessionToken: randomUUID(), accountUser: { id: 'fixture', passportId: 'passport' }, hostLog: { warn() {} },
  } as unknown as Parameters<typeof batchOneSources>[0];
  const account = batchAccount(services, { read: () => null, write() {}, remove() {} } as never, () => 'device',
    { withRefreshFlight: (_, renew) => renew() });
  const batch = batchOneSources(services, { current: () => true, account, config: {} as never, modelAccess: {} as never,
    invalidateBot() {}, fallback: async () => assert.fail(), observeControl: () => assert.fail(),
    modelGroups: { handlers: { switchOffer: async () => assert.fail() }, projectBinding: () => null } });
  const registered = new Map<string, string>();
  const original = createHostConfirmations({ current: () => true,
    onRegistered: createWave4WindowRegistrar((registration, binding) => {
      owners.registerSessionWindow(registration, binding);
      registered.set(registration.document, binding.role);
    }) });
  t.after(original.close);
  const owners = createWave4RuntimeOwners({ signedOut: async () => account, ...authority, profileDir: profile,
    instanceId: 'host-a', admission: () => lease, heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease), maker: () => null, orca: () => null });
  const confirmations = owners.bindConfirmations(original);
  (await owners.beginStartup())({ current: () => true, rotate: () => assert.fail('rotate'), im: { official: () => null }, batch });
  t.after(owners.retire);
  const instance = 'host-a', token = randomUUID();
  const ipcRoute = createHostIpcRoute({ entries, bindings: bindQueueEdits(req => owners.capture(req)), instanceId: instance,
    readOwnerStamp: readOwner, assertWritable: () => { assert.ok(!state.held); lease.assertCurrent(); } });
  const server = createHostServer({ instanceId: instance, token, ipcRoute, events: createEventHub(),
    nativeWindowPublicKey: await pairedKey(instance), readSessionOwnerStamp: readOwner,
    probe: async () => ({ pid: process.pid, runtime: { state: 'ready' } }),
    connectController(caller: string, send: () => boolean) {
      const disconnect = confirmations.connect(caller, send), register = disconnect.registerDocument;
      return Object.assign(disconnect, { registerDocument: (id: string, deliver: () => boolean) => {
        const stamp = readOwner();
        return stamp.dataOwnerId ? register(id, stamp, deliver) : null;
      } });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function window(role: 'main' | 'secondary' | 'tool') {
    const owner = readOwner();
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const frame = { parent: null, isDestroyed: () => false, send() {},
      url: 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : role === 'tool' ? '?tool=1' : '') };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({ main: () => role === 'main' ? win : null, fromSender: () => win,
      secondary: () => role === 'secondary', trusted: candidate => candidate === win, shell: address => address === 'file:///index.html' });
    const ready = Promise.withResolvers<void>();
    const live = startHostEventStream({ confirmations: true, onEvent() {}, onError: ready.reject,
      wallpaperProgress: { owner: readOwner, connection: () => stream, onReady: port => roles.ready(port) },
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState: value => { if (value.status === 'connected') ready.resolve(); } });
    t.after(() => live.stop());
    await ready.promise;
    const born = Date.now(), ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
    const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    async function post(channel: string, body: object): Promise<Reply> {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST',
        headers: { ...headers, 'x-cindy-ipc-document': doc.id, 'content-type': 'application/json',
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}) },
        body: JSON.stringify({ ...body, owner }) });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(lifetime, { operation: 'open', born, windowBinding: proof?.metadata });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as unknown as string;
    return {
      doc, proof, disconnect: () => live.stop(),
      call: (channel: string, ...args: unknown[]) => post(channel, { args, documentTicket: ticket }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }

  async function session(id: string, rows: string[] = []) {
    opened.db.prepare("INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES (?, 'desktop', 'active', 1, 1)").run(id);
    queue.orcaCoordinator().setExecutionPaused(id, true);
    for (const clientId of rows) await queue.enqueue(id, { clientId, text: clientId });
  }
  const stored = async (id: string) => (await loadAgentInputQueueSnapshot(id)).map(row => row.text);
  const clearedAt = (id: string) => opened.db.prepare('SELECT cleared_at FROM sessions WHERE id = ?').pluck().get(id);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(delayTrace && delayTrace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...delayTrace.first));
  }
  return { t, state, queue, maker, owners, registered, hooks, cancelled, cancelGate, clearedNotifications, opened, window, session, stored, clearedAt,
    projection: (id: string) => queue.projection(id) as Projection };
}

const ok = (reply: Reply) => { assert.equal(reply.status, 200, JSON.stringify(reply.body)); return reply.body.result!; };
const refused = (reply: Reply) => assert.notEqual(reply.status, 200, JSON.stringify(reply.body));

function gate() {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let armed = true;
  return { entered: entered.promise, release: () => release.resolve(),
    async wait() { if (!armed) return; armed = false; entered.resolve(); await release.promise; } };
}

test('input queue controls write only from a registered session window and route each lock to its own window', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'locks';
  await f.session(id, ['row']);
  const a = await f.window('main'), b = await f.window('secondary'), tool = await f.window('tool');
  assert.equal(tool.proof, undefined);
  refused(await tool.call('maker:input:set-edit-lock', id, 'row', true));
  refused(await tool.call('maker:input:set-interaction-lock', id, 'composer', true));
  assert.deepEqual(f.projection(id).queueEditLocks, []);
  assert.deepEqual(ok(await a.call('maker:input:set-edit-lock', id, 'row', true)).queueEditLocks, ['row']);
  assert.ok(ok(await b.call('maker:input:set-interaction-lock', id, 'composer', true)).queueInteractionLocks.includes('composer'));
  assert.equal(f.registered.get(a.doc.id), 'main');
  assert.equal(f.registered.get(b.doc.id), 'secondary');
  refused(await b.call('maker:input:set-interaction-lock', id, 'execution-pause', false));
  refused(await b.call('maker:input:set-edit-lock', id, '', true));
  ok(await a.retire());
  assert.deepEqual(f.projection(id).queueEditLocks, []);
  assert.ok(f.projection(id).queueInteractionLocks.includes('composer'));
  refused(await a.call('maker:input:set-edit-lock', id, 'row', true));
  assert.deepEqual(f.projection(id).queueEditLocks, []);
  ok(await b.call('maker:input:set-interaction-lock', id, 'composer', false));
  assert.ok(!f.projection(id).queueInteractionLocks.includes('composer'));
  ok(await b.call('maker:input:set-interaction-lock', id, 'review-panel', true));
  ok(await b.call('maker:input:set-edit-lock', id, 'row', true));
  assert.ok(f.projection(id).queueInteractionLocks.includes('review-panel'));
  ok(await b.retire());
  assert.ok(!f.projection(id).queueInteractionLocks.includes('review-panel'));
  assert.deepEqual(f.projection(id).queueEditLocks, []);
});

test('update content commits to SQLite only while its original window, writer and owner stay current', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'content';
  await f.session(id, ['row', 'other']);
  const a = await f.window('main'), b = await f.window('secondary');
  refused(await a.call('maker:input:update-content', id, 'row', { clientId: 'other', text: 'mismatch' }));
  assert.deepEqual(ok(await a.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'edited' }))
    .pendingQueue.map(row => row.text), ['edited', 'other']);
  assert.deepEqual(await f.stored(id), ['edited', 'other']);
  for (const loss of ['window', 'hold', 'owner'] as const) {
    const g = gate();
    f.hooks.readSession = g.wait;
    const page = loss === 'window' ? a : b;
    const pending = page.call('maker:input:update-content', id, 'other', { clientId: 'other', text: 'lost-' + loss });
    await g.entered;
    if (loss === 'window') ok(await a.retire());
    if (loss === 'hold') f.state.generation++;
    if (loss === 'owner') commitVolatileAppSession('cloud', 'successor');
    g.release();
    refused(await pending);
    assert.deepEqual(await f.stored(id), ['edited', 'other'], loss);
    f.hooks.readSession = async () => {};
  }
});

test('a committed content edit is delivered across a later hold but a retired window loses its receipt', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'receipt';
  await f.session(id, ['row']);
  const a = await f.window('main'), b = await f.window('secondary');
  f.hooks.persist = async () => { f.hooks.persist = async () => {}; f.state.generation++; };
  assert.deepEqual(ok(await a.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'held-after' }))
    .pendingQueue.map(row => row.text), ['held-after']);
  assert.deepEqual(await f.stored(id), ['held-after']);
  f.hooks.persist = async () => { f.hooks.persist = async () => {}; ok(await b.retire()); };
  const late = await b.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'retired-receipt' });
  refused(late);
  assert.deepEqual(await f.stored(id), ['retired-receipt']);
});

test('concurrent windows serialize queue edits and an aborted request never commits', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'concurrent';
  await f.session(id, ['row']);
  const a = await f.window('main'), b = await f.window('secondary');
  const results = await Promise.all([
    a.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'from-a' }),
    b.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'from-b' }),
    a.call('maker:input:set-interaction-lock', id, 'composer', true),
  ]);
  results.forEach(ok);
  assert.deepEqual(await f.stored(id), ['from-b']);
  const g = gate();
  f.hooks.readSession = g.wait;
  const pending = b.call('maker:input:update-content', id, 'row', { clientId: 'row', text: 'disconnected' });
  await g.entered;
  b.disconnect();
  await t.waitFor(async () => refused(await b.call('maker:input:set-interaction-lock', 'probe', 'composer', true)), { timeout: 5000 });
  g.release();
  refused(await pending);
  f.hooks.readSession = async () => {};
  ok(await a.call('maker:input:set-edit-lock', id, 'row', true));
  assert.deepEqual(await f.stored(id), ['from-b']);
  assert.deepEqual(f.projection(id).queueEditLocks, ['row']);
});

test('clear session writes the SQLite boundary only for its original window', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'clear';
  await f.session(id, ['row']);
  const a = await f.window('main'), b = await f.window('secondary');
  refused(await a.call('maker:input:clear-session', id, 'not-a-time'));
  for (const loss of ['window', 'hold'] as const) {
    const g = gate();
    f.hooks.persist = g.wait;
    const queued = f.queue.enqueue(id, { clientId: 'gate-' + loss, text: 'gate-' + loss });
    await g.entered;
    const page = loss === 'window' ? a : b;
    const admitted = Promise.withResolvers<void>();
    f.hooks.admitted = admitted.resolve;
    const pending = page.call('maker:input:clear-session', id);
    await admitted.promise;
    f.hooks.admitted = () => {};
    if (loss === 'window') ok(await a.retire()); else f.state.generation++;
    g.release();
    await queued;
    refused(await pending);
    assert.equal(f.clearedAt(id), null, loss);
  }
  assert.deepEqual(await f.stored(id), ['row', 'gate-window', 'gate-hold']);
  f.hooks.persist = async () => { f.hooks.persist = async () => {}; f.state.generation++; };
  const at = new Date(Date.now() - 1000).toISOString();
  assert.deepEqual(ok(await b.call('maker:input:clear-session', id, at)).pendingQueue, []);
  assert.equal(f.clearedAt(id), Date.parse(at));
  assert.deepEqual(await f.stored(id), []);
  f.state.held = true;
  refused(await b.call('maker:input:clear-session', id));
  assert.equal(f.clearedAt(id), Date.parse(at));
});

test('a queued compact dispatches only while the window that requested it is still current', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'compact';
  await f.session(id);
  f.queue.orcaCoordinator().setExecutionPaused(id, false);
  const a = await f.window('main'), b = await f.window('secondary');
  const opts = { agentKind: 'claude-code', workingDir: '/tmp', model: 'stored-model' };
  refused(await a.call('maker:input:compact', id, 'bad'));
  ok(await a.call('maker:input:compact', id, opts, { userName: 'Dash' }));
  const runtime = f.maker.getSession(id)!;
  const finish = async (count: number) => {
    runtime.emit({ type: 'done', data: {}, sessionTurnGeneration: runtime.generation, sessionInstanceId: runtime.instanceId });
    await t.waitFor(() => assert.equal(runtime.sent.length, count), { timeout: 5000 });
  };
  assert.deepEqual(runtime.sent, ['/compact']);
  assert.equal((runtime.sendOptions[0] as { userName?: string }).userName, 'Dash');
  assert.equal(ok(await b.call('maker:input:compact', id, opts)).turnInProgress, true);
  await finish(2);
  assert.equal(ok(await b.call('maker:input:compact', id, opts)).turnInProgress, true);
  ok(await b.retire());
  await finish(2);
  await t.waitFor(() => assert.equal(f.projection(id).turnInProgress, false), { timeout: 5000 });
  assert.deepEqual(runtime.sent, ['/compact', '/compact']);
  f.state.held = true;
  refused(await a.call('maker:input:compact', id, opts));
  f.state.held = false;
  ok(await a.retire());
  refused(await a.call('maker:input:compact', id, opts));
  assert.deepEqual(runtime.sent, ['/compact', '/compact']);
});

test('cancel usage-limit wait rechecks its original window before taking the stored wait', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'wait';
  await f.session(id);
  const a = await f.window('main'), b = await f.window('secondary');
  ok(await b.call('maker:input:cancel-usage-limit-wait', id, { expectedClearBoundaryMs: null }));
  assert.deepEqual(f.cancelled, [id]);
  for (const loss of ['window', 'hold'] as const) {
    const g = gate();
    f.cancelGate.wait = g.wait;
    const page = loss === 'window' ? a : b;
    const pending = page.call('maker:input:cancel-usage-limit-wait', id);
    await g.entered;
    if (loss === 'window') ok(await a.retire()); else f.state.generation++;
    g.release();
    refused(await pending);
    assert.deepEqual(f.cancelled, [id], loss);
  }
});

test('update text keeps the message reference device, ignores local trusted contexts and stamps a local edit', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'text-refs';
  await f.session(id);
  const message = { sessionId: 's2', messageClientId: 'm1', deviceId: 'dev-B' };
  await f.queue.enqueue(id, { clientId: 'row', text: 'see cindy://session/s2?message=m1', sessionRefs: [message],
    fromMobileClient: true, sourceDevice: { id: 'phone', name: 'Phone' } });
  const a = await f.window('main');
  const text = 'edited: see cindy://session/s2?message=m1 and cindy://session/s3';
  const forged = [{ sessionId: 's2', messageClientId: 'm1', deviceId: 'dev-B', forged: 'trusted-context-marker' }];
  ok(await a.call('maker:input:update-text', id, 'row', text, [message], forged, { sessionRefDevices: { s3: 'dev-C' } }));
  const [row] = await loadAgentInputQueueSnapshot(id);
  assert.equal(row?.text, text);
  assert.deepEqual(row?.sessionRefs, [message]);
  assert.deepEqual(row?.sessionRefDevices, { s3: 'dev-C' });
  assert.equal(row?.fromMobileClient, undefined);
  assert.equal(row?.sourceDevice, undefined);
  assert.ok(!JSON.stringify(row).includes('trusted-context-marker'));
  ok(await a.call('maker:input:update-text', id, 'row', 'legacy edit cindy://session/s2?message=m1'));
  const [legacy] = await loadAgentInputQueueSnapshot(id);
  assert.equal(legacy?.text, 'legacy edit cindy://session/s2?message=m1');
  assert.deepEqual(legacy?.sessionRefs, [message]);
  ok(await a.call('maker:input:update-text', id, 'row', 'gap edit cindy://session/s3', null, null, { sessionRefDevices: { s3: 'dev-C' } }));
  const [gap] = await loadAgentInputQueueSnapshot(id);
  assert.equal(gap?.text, 'gap edit cindy://session/s3');
  assert.equal(gap?.sessionRefs, undefined);
  assert.deepEqual(gap?.sessionRefDevices, { s3: 'dev-C' });
  ok(await a.call('maker:input:update-text', id, 'row', '   '));
  assert.deepEqual(await f.stored(id), ['gap edit cindy://session/s3']);
});

test('update text refuses malformed references and unknown rows without persisting', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'text-params';
  await f.session(id, ['row']);
  const a = await f.window('main');
  const many = Array.from({ length: 9 }, (_, index) => ({ sessionId: 's' + index }));
  for (const args of [
    [id, 'row', 1], [id, 'row', 'x', many], [id, 'row', 'x', [{ sessionId: 's' }, { sessionId: 's' }]],
    [id, 'row', 'x', [{ sessionId: 's', deviceId: '' }]], [id, 'row', 'x', [{ sessionId: 's', messageClientId: 7 }]],
    ['', 'row', 'x'], [id, '', 'x'],
  ]) {
    const reply = await a.call('maker:input:update-text', ...args);
    refused(reply);
    assert.equal(reply.body.error?.code, 'INVALID_PARAMS', JSON.stringify(args));
  }
  assert.deepEqual(ok(await a.call('maker:input:update-text', id, 'missing', 'ghost')).pendingQueue.map(row => row.text), ['row']);
  assert.deepEqual(await f.stored(id), ['row']);
});

test('update text commits only while its window, writer and owner stay current and two windows serialize', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'text-loss';
  await f.session(id, ['row', 'other']);
  const a = await f.window('main'), b = await f.window('secondary');
  (await Promise.all([a.call('maker:input:update-text', id, 'row', 'from-a'), b.call('maker:input:update-text', id, 'row', 'from-b')])).forEach(ok);
  assert.deepEqual(await f.stored(id), ['from-b', 'other']);
  for (const loss of ['window', 'hold', 'owner'] as const) {
    const g = gate();
    f.hooks.readSession = g.wait;
    const page = loss === 'window' ? a : b;
    const ahead = page.call('maker:input:update-content', id, 'other', { clientId: 'other', text: 'ahead-' + loss });
    await g.entered;
    const admitted = Promise.withResolvers<void>();
    f.hooks.admitted = admitted.resolve;
    const pending = page.call('maker:input:update-text', id, 'row', 'lost-' + loss, [{ sessionId: 's2', messageClientId: 'm1', deviceId: 'dev-B' }]);
    try {
      assert.equal(await Promise.race([admitted.promise.then(() => 'admitted' as const),
        pending.then(() => 'settled' as const, () => 'settled' as const)]), 'admitted', loss);
    } catch (error) {
      g.release();
      await Promise.allSettled([ahead, pending]);
      throw error;
    } finally {
      f.hooks.admitted = () => {};
    }
    if (loss === 'window') ok(await a.retire());
    if (loss === 'hold') f.state.generation++;
    if (loss === 'owner') commitVolatileAppSession('cloud', 'successor');
    g.release();
    refused(await ahead);
    refused(await pending);
    assert.deepEqual(await f.stored(id), ['from-b', 'other'], loss);
    f.hooks.readSession = async () => {};
  }
});

test('input queue controls refuse device-link callers before reading the queue', async () => {
  const bindings = bindQueueEdits(() => assert.fail('owner captured'));
  const req = { owner: { dataOwnerId: 'fixture', ownerGeneration: 1 } } as unknown as HostIpcHandlerContext;
  for (const [channel, binding] of Object.entries(bindings)) {
    await assert.rejects(async () => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => binding(['s'], req)),
      { code: 'PERMISSION_DENIED' }, channel);
  }
  assert.equal(Object.keys(bindings).sort().join(), entries.map(entry => entry.channel).sort().join());
});

test('companion clear boundary advances monotonically, preserves later session state on repeat, and clearSession notifies companion sync', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const id = 'companion-clear';
  await f.session(id, ['queued-before-clear']);
  f.opened.db.prepare('UPDATE sessions SET sdk_session_id = ?, list_preview = ?, list_message_count = ? WHERE id = ?')
    .run('sdk-old', 'old preview', 4, id);

  await assert.rejects(
    () => f.queue.applyCompanionClearBoundary(id, 5_000, () => { throw new Error('HOME_LOST'); }),
    /HOME_LOST/,
  );
  assert.equal(f.clearedAt(id), null);

  const first = await f.queue.applyCompanionClearBoundary(id, 5_000, () => {});
  assert.equal(first, true);
  assert.equal(f.clearedAt(id), 5_000);
  assert.deepEqual(await f.stored(id), []);
  const afterFirst = f.opened.db.prepare('SELECT sdk_session_id, list_preview, list_message_count FROM sessions WHERE id = ?').get(id) as { sdk_session_id: string | null; list_preview: string | null; list_message_count: number | null };
  assert.equal(afterFirst.sdk_session_id, null);
  assert.equal(afterFirst.list_preview, null);
  assert.equal(afterFirst.list_message_count, null);

  f.opened.db.prepare('UPDATE sessions SET sdk_session_id = ?, list_preview = ?, list_message_count = ? WHERE id = ?')
    .run('sdk-new', 'post-clear preview', 9, id);
  const repeated = await f.queue.applyCompanionClearBoundary(id, 5_000, () => {});
  assert.equal(repeated, false);
  const older = await f.queue.applyCompanionClearBoundary(id, 3_000, () => {});
  assert.equal(older, false);
  const preserved = f.opened.db.prepare('SELECT sdk_session_id, list_preview, list_message_count FROM sessions WHERE id = ?').get(id) as { sdk_session_id: string | null; list_preview: string | null; list_message_count: number | null };
  assert.equal(preserved.sdk_session_id, 'sdk-new');
  assert.equal(preserved.list_preview, 'post-clear preview');
  assert.equal(preserved.list_message_count, 9);

  const win = await f.window('main');
  const nextAt = new Date(10_000).toISOString();
  ok(await win.call('maker:input:clear-session', id, nextAt));
  assert.equal(f.clearedAt(id), 10_000);
  assert.deepEqual(f.clearedNotifications, [{ id, boundary: 10_000 }]);
});
