import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildBotMemoryScopeKey, MakerMemoryManager } from '@cindy/maker-core';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
  ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { listBotProjectOptions } from '../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostCompanionAssembly } from '../agent/companion-assembly.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { createHostMemoryManager } from '../agent/memory.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';
import { wave4BotRecordsFamily } from './wave4-bot-records.js';
import { wireWave4BotRecords } from './wiring/wave4-bot-records.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';

test('companion memory and collaboration settings require the original writer and deliver committed changes to the original window', async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-settings-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const profile = path.join(root, 'CindyHost', 'global'), source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  let held = false, generation = 0;
  const occupancy = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => held);
  t.after(occupancy.release);
  const admission = occupancy.admission;
  assert.ok(admission);
  const database = openForkDatabase(profile);
  t.after(database.close);
  const owner = { dataOwnerId: database.owner, ownerGeneration: 1 };
  commitVolatileAppSession('cloud', database.owner, true);
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  database.raw.exec("CREATE TABLE bot_profiles(id TEXT, status TEXT, canonical_session_id TEXT, current_version INTEGER);" +
    "CREATE TABLE bot_profile_versions(bot_id TEXT,version INTEGER,capabilities_json TEXT);" +
    "INSERT INTO bot_profiles VALUES ('bot','active','session',1)");
  const manager = createHostMemoryManager({ userDataDir: profile, ownerId: database.owner });
  t.after(() => manager.dispose());
  const maker = { makerMemory: manager as MakerMemoryManager | undefined };
  const store = await MakerMemoryManager.withRequestAdmission(() => {}, () =>
    manager.getStore(buildBotMemoryScopeKey('bot'), { skipDisabledCheck: true }));
  const note = await store.write({ type: 'user', name: 'note', title: 'Note', description: 'Note', body: 'original' });
  assert.ok(note.ok);
  let currentOwner = owner;
  let onCapture: (() => void) | undefined;
  const localDbAdmission = { readOwnerStamp: () => currentOwner, isOwnerBoundaryPending: () => false,
    assertWritable() { admission.assertCurrent(); onCapture?.(); }, profileHoldGeneration: () => generation };
  const instanceId = randomUUID(), token = randomUUID(), connection = randomUUID();
  const idle = createWave4RuntimeOwners({ ...localDbAdmission, profileDir: profile, instanceId, admission: () => admission,
    heldReason: () => null, captureDocument: () => null, maker: () => null, orca: () => null });
  const assembly = testAssemblyContext({ profileDir: profile, admission, localDbAdmission,
    ...wireWave4BotRecords({ captureMaintenance: () => null, admission, agentGraph: { maker }, inputQueue: { refreshCompanionResources() {} },
      hostLog: createLogger('bot-settings-test'), captureWave4: idle.capture, eventHub: createEventHub(), servicePath: Promise.resolve(), companionAssembly: null, hostCompanionImCleanup: { assertCleanable: () => assert.fail('no companion is deleted here'), cleanupForBot: () => assert.fail('no companion is deleted here') } }) });
  const bindings = wave4BotRecordsFamily.bind(assembly);
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: localDbAdmission.readOwnerStamp,
    assertWritable: admission.assertCurrent });
  const confirmations = createHostConfirmations({ current: () => true });
  let afterHandler: (() => void | Promise<void>) | undefined;
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: localDbAdmission.readOwnerStamp,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(input: Parameters<typeof route.handle>[0]) {
      const result = await route.handle(input);
      if (entries.some(entry => entry.channel === input.channel)) await afterHandler?.();
      return result;
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
    'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const post = async (channel: string, body: object, doc = 'original') => {
    const entry = entries.find(item => item.channel === channel);
    const response = await fetch(endpoint + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': doc,
        ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ ...body, owner }),
    });
    return { status: response.status, body: await response.json() };
  };
  const reset = 'maker:collaboration-settings:reset', set = 'maker:collaboration-settings:set';
  const args = [{ key: 'workerIdleReleaseMinutes', value: 37 }];
  const file = path.join(profile, 'collaboration-settings.json');
  assert.equal((await post(set, { args })).status, 403);
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(endpoint + '/events' + query, { headers, signal }),
    onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  const open = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
  assert.equal(open.status, 200);
  const documentTicket = open.body.result;
  assert.equal((await post(set, { args, documentTicket }, 'other')).status, 403);
  const memory = (key: string, ...args: unknown[]) => post('local-db:bots:memory:' + key, { args, documentTicket });
  assert.equal((await post('local-db:bots:projects:set', { args: ['bot', 'f'.repeat(64), true], documentTicket })).status, 409);
  const list = await memory('list', 'bot', null);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.result.map((row: { filename: string }) => row.filename), [note.filename]);
  const read = await memory('read', 'bot', note.filename);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const edit = { botId: 'bot', filename: note.filename, expectedUpdatedAt: read.body.result.updatedAt, title: 'Changed', body: 'revised' };
  const folder = botProfileMemoryDir(ownerScopedUserDataPath(), 'bot');
  let retired = false;
  onCapture = () => {
    if (!retired && fs.readdirSync(folder).some(file => file.startsWith(note.filename + '.') && file.endsWith('.tmp'))) {
      retired = true;
      maker.makerMemory = undefined;
    }
  };
  assert.notEqual((await memory('update', edit)).status, 200);
  assert.equal(retired, true);
  maker.makerMemory = manager;
  onCapture = undefined;
  assert.equal((await memory('read', 'bot', note.filename)).body.result.body, 'original');
  afterHandler = () => { held = true; generation++; };
  const updated = await memory('update', edit);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.result.body, 'revised');
  held = false;
  const removed = await memory('delete', { botId: 'bot', filename: note.filename, expectedUpdatedAt: updated.body.result.updatedAt });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(fs.existsSync(path.join(folder, note.filename)), false);
  afterHandler = undefined;
  held = false;
  const captured = Promise.withResolvers<void>();
  let pending: ReturnType<typeof post> | undefined;
  await withCrossProcessLock(file + '.lock', { label: 'competing-writer' }, async lock => {
    assert.ok(lock.held);
    onCapture = captured.resolve;
    pending = post(set, { args, documentTicket });
    await Promise.race([captured.promise, pending.then(() => assert.fail('Request returned before writer admission'))]);
    generation++;
    onCapture = undefined;
  });
  assert.ok(pending);
  assert.notEqual((await pending).status, 200);
  assert.equal(fs.existsSync(file), false);
  held = true;
  assert.notEqual((await post(set, { args, documentTicket })).status, 200);
  assert.equal(fs.existsSync(file), false);
  held = false;
  afterHandler = () => { generation++; held = true; };
  const saved = await post(set, { args, documentTicket });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.result.workerIdleReleaseMinutes, 37);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workerIdleReleaseMinutes, 37);
  held = false;
  afterHandler = undefined;
  await context.test('remote Worker model changes preserve numeric overrides and reject invalid models without writing', async () => {
    const setModel = (value: unknown) => post(set, { args: [{ key: 'remoteWorkerModel', value }], documentTicket });
    const model = { agent: 'codex', model: 'gpt-5.5', effort: 'high' };
    const configured = await setModel(model);
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    assert.deepEqual(configured.body.result.remoteWorkerModel, model);
    const persisted = fs.readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(persisted), { workerIdleReleaseMinutes: 37, remoteWorkerModel: model });
    for (const invalid of [{ ...model, effort: 'unknown' }, { agent: 'acp', model: 'custom' }]) {
      const rejected = await setModel(invalid);
      assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
      assert.equal(rejected.body.error.code, 'INVALID_PARAMS');
      assert.equal(fs.readFileSync(file, 'utf8'), persisted);
    }
    const removedModel = await setModel(null);
    assert.equal(removedModel.status, 200, JSON.stringify(removedModel.body));
    assert.equal(Object.hasOwn(removedModel.body.result, 'remoteWorkerModel'), false);
    assert.equal(removedModel.body.result.workerIdleReleaseMinutes, 37);
    assert.deepEqual(removedModel.body.result.customizedKeys, ['workerIdleReleaseMinutes']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workerIdleReleaseMinutes: 37 });
  });
  afterHandler = () => { generation++; held = true; };
  const cleared = await post(reset, { args: [], documentTicket });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.result.isCustomized, false);
  assert.equal(fs.existsSync(file), false);
  held = false;
  afterHandler = async () => {
    const retired = await post('internal:document-lifetime', { operation: 'retire', ticket: documentTicket });
    assert.equal(retired.status, 200);
  };
  assert.equal((await post(set, { args, documentTicket })).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workerIdleReleaseMinutes, 37);
  afterHandler = undefined;
  assert.notEqual((await post(reset, { args: [], documentTicket })).status, 200);
  const next = await post('internal:document-lifetime', { operation: 'open', born: Date.now() }, 'next');
  assert.equal(next.status, 200);
  afterHandler = () => { currentOwner = { dataOwnerId: 'replacement', ownerGeneration: 2 }; };
  assert.equal((await post(reset, { args: [], documentTicket: next.body.result }, 'next')).status, 409);
  assert.equal(fs.existsSync(file), false);
  currentOwner = owner;
  afterHandler = () => occupancy.release();
  assert.equal((await post(set, { args, documentTicket: next.body.result }, 'next')).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workerIdleReleaseMinutes, 37);
});

const PROJECTS = 'local-db:bots:projects:set', SYNC = 'maker:companion-cloud:set-sync';

async function records(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-records-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const state = { held: false, generation: 0, live: true, stamp: null as HostIpcOwnerStamp | null };
  const occupancy = await admitHostProfile(profile, root, { target: profile, importSource: source,
    assertCurrent() {}, verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const { db } = opened;
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  db.prepare('INSERT INTO recent_workdirs(path,last_used_at) VALUES (?,1)').run(folder);
  db.prepare("INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES ('example','example',1,1,1)").run();
  db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES ('v1','example',1,'{}',1)").run();
  const [project] = await listBotProjectOptions([], [{ path: folder, exists: true }], [], () => [], () => {});
  const readOwner = () => state.stamp ?? getActiveDataOwnerPushStamp();
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => lease.assertCurrent(), profileHoldGeneration: () => state.generation };
  const unused = (): never => assert.fail('Unexpected credential or network operation');
  const facts = { owner: activeOwnerScopeKey(), realm: 'global', device: 'self', endpoint: 'https://example.invalid',
    snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: true, authenticated: true, authClosed: false,
    graphReady: true, runtimeReady: true, boundaryPending: false };
  const companion = createHostCompanionAssembly({
    facts: () => facts,
    input: { profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held, hasPendingQueuedWork: () => false },
    entry: { async readRegistry() {
      return { enabled: true, humanActorId: 'member', directRoomClaim: false, companionStore: false,
        actors: new Map(), registeredActors: [], assertCurrent() {}, ageMs: () => 0, isFresh: () => true };
    }, invalidate() {}, setIdentityBlocked() {} },
    async request(_route: string, _url: string, _signal: AbortSignal, method = 'GET') { assert.equal(method, 'GET'); return []; },
    openSocket: unused, token: () => null, refreshToken: unused,
    local: () => ({ profileDir: profile, readEffectiveBotModelChain: async () => [], validateTaskModel: async () => true,
      listMcpServers: async () => [], projectIo: {}, memory: () => null, remoteControlEnabled: () => false }),
    coordination: { listDevices: async () => [], receiveVersion: () => 0, uploadAvatar: unused },
    supportsProjectAutomation: () => false, changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {},
    media: () => ({}), log: { warn() {}, info() {} },
  } as unknown as Parameters<typeof createHostCompanionAssembly>[0]);
  t.after(() => companion.stop());
  companion.refresh();
  await companion.runtime()!.refresh();
  const events: string[] = [];
  let committed: (() => void) | undefined;
  let admitted: (() => void) | undefined;
  const instanceId = randomUUID(), token = randomUUID();
  const owners = createWave4RuntimeOwners({ ...authority, profileDir: profile, instanceId, admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument(req, check) {
      const captured = confirmations.captureDocument(req, readOwner, check);
      const run = admitted;
      admitted = undefined;
      run?.();
      return captured;
    } });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current: () => state.live }));
  t.after(confirmations.close);
  (await owners.beginStartup())({ current: () => state.live, rotate: () => assert.fail('Unexpected key rotation'),
    im: { official: () => null }, batch: { realm: () => 'global', records: { companion: () => companion,
      publish: (channel, payload) => { events.push(channel + '/' + payload.botId); }, invalidateBot: id => {
        events.push(id);
        const run = committed;
        committed = undefined;
        run?.();
      } } } });
  t.after(owners.retire);
  assert.ok(HOST_FAMILY_ASSEMBLY.includes(wave4BotRecordsFamily));
  const assembly = testAssemblyContext({ profileDir: profile, admission: lease, localDbAdmission: authority,
    ...wireWave4BotRecords({ captureMaintenance: () => null, admission: lease, agentGraph: null, inputQueue: { refreshCompanionResources() {} },
      hostLog: createLogger('bot-records-test'), captureWave4: owners.capture, eventHub: createEventHub(), servicePath: Promise.resolve(), companionAssembly: null, hostCompanionImCleanup: { assertCleanable: () => assert.fail('no companion is deleted here'), cleanupForBot: () => assert.fail('no companion is deleted here') } }) });
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ instanceId, entries, bindings: wave4BotRecordsFamily.bind(assembly), readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: () => lease.assertCurrent(),
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); } });
  let beforeSend: (() => void | Promise<void>) | undefined;
  let abort: AbortSignal | undefined;
  let deviceLink = false;
  const server = createHostServer({ instanceId, token, events: createEventHub(), isOwnerReady: () => true, readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, readOwner(), deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const input = abort && request.channel !== 'internal:document-lifetime' ? { ...request, signal: AbortSignal.any([request.signal, abort]) } : request;
      const response = await (deviceLink ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: request.channel },
        () => route.handle(input)) : route.handle(input));
      if (!response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => {
        const perturb = beforeSend;
        beforeSend = undefined;
        abort = undefined;
        await perturb?.();
        return finalize;
      } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function openWindow() {
    const owner = readOwner(), connection = randomUUID(), document = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const send = async (channel: string, body: object) => {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
          ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await send(PROJECTS, { args: ['example', project.id, true] })).status, 403);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await send('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket: string = opened.body.result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return { document, ticket,
      call: (channel: string, args: unknown[], documentTicket = ticket) => send(channel, { args, documentTicket }),
      retire: async () => assert.equal((await send('internal:document-lifetime', { operation: 'retire', ticket })).status, 200),
      async navigate() {
        stream.stop();
        const deadline = Date.now() + 10_000;
        while (route.authenticatedDocument(connection, document, owner)) {
          if (Date.now() > deadline) assert.fail('document survived navigation');
          await new Promise(resolve => setImmediate(resolve));
        }
      },
    };
  }
  const workbench = path.join(botProfileDir(ownerScopedUserDataPath(), 'example'), 'workbench.json');
  if (trace && process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
  return { state, events, project, folder, companion, openWindow, release: occupancy.release,
    linked: () => fs.existsSync(workbench) ? fs.readFileSync(workbench, 'utf8').includes(JSON.stringify(folder).slice(1, -1)) : false,
    version: () => db.prepare("SELECT current_version FROM bot_profiles WHERE id='example'").pluck().get(),
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    afterCommit(run: () => void) { committed = run; },
    afterAdmission(run: () => void) { admitted = run; },
    abortBeforeReply() { const controller = new AbortController(); abort = controller.signal; beforeSend = () => controller.abort(); },
    viaDeviceLink(value: boolean) { deviceLink = value; },
    hold() { state.generation++; state.held = true; companion.hold(); },
    async resume() { state.held = false; companion.refresh(); await companion.runtime()!.refresh(); },
  };
}

test('both companion record keys commit through the original window and stay isolated between two windows', async t => {
  const f = await records(t);
  const a = await f.openWindow(), b = await f.openWindow();
  const link = await a.call(PROJECTS, ['example', f.project.id, true]);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.result.find((row: { path: string }) => row.path === f.folder).linked, true);
  assert.deepEqual(f.events, ['maker:bot-workbench:changed/example', 'example']);
  assert.equal((await b.call(PROJECTS, ['example', f.project.id, false], a.ticket)).status, 403);
  assert.equal(f.linked(), true);
  const unlink = await b.call(PROJECTS, ['example', f.project.id, false]);
  assert.equal(unlink.status, 200, JSON.stringify(unlink.body));
  assert.equal(f.linked(), false);
  f.viaDeviceLink(true);
  assert.equal((await a.call(PROJECTS, ['example', f.project.id, true])).status, 409);
  assert.equal((await a.call(SYNC, ['example', false])).status, 409);
  f.viaDeviceLink(false);
  assert.equal(f.linked(), false);
  assert.equal(f.version(), 1);
  const paused = await a.call(SYNC, ['example', false]);
  assert.deepEqual([paused.status, paused.body.result], [200, { ok: true }]);
  assert.equal(f.version(), 2);
  const settings = await b.call('maker:collaboration-settings:set', [{ key: 'workerSoftLimit', value: 3 }]);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(f.events.length, 4);
});

test('a hold before the write leaves no record, and a hold after the commit still delivers that one receipt', async t => {
  const f = await records(t);
  const window = await f.openWindow();
  f.state.held = true;
  assert.notEqual((await window.call(PROJECTS, ['example', f.project.id, true])).status, 200);
  assert.notEqual((await window.call(SYNC, ['example', false])).status, 200);
  assert.deepEqual([f.linked(), f.version(), f.events], [false, 1, []]);
  f.state.held = false;
  for (const [channel, args] of [[PROJECTS, ['example', f.project.id, true]], [SYNC, ['example', false]]] as const) {
    f.afterAdmission(() => { f.state.held = true; });
    const refused = await window.call(channel, [...args]);
    assert.ok(refused.status >= 400, channel);
    assert.deepEqual([f.linked(), f.version(), f.events], [false, 1, []]);
    f.state.held = false;
  }
  f.afterCommit(() => f.hold());
  const link = await window.call(PROJECTS, ['example', f.project.id, true]);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.deepEqual([f.linked(), f.events.length], [true, 2]);
  assert.notEqual((await window.call(PROJECTS, ['example', f.project.id, false])).status, 200);
  assert.deepEqual([f.linked(), f.events.length], [true, 2]);
  await f.resume();
  f.beforeReply(() => f.hold());
  const paused = await window.call(SYNC, ['example', false]);
  assert.deepEqual([paused.status, paused.body.result, f.version()], [200, { ok: true }, 2]);
});

for (const mode of ['switch', 'generation', 'release', 'retire', 'navigate', 'abort'] as const) {
  test('a committed record receipt is withheld and never replayed after ' + mode, async t => {
    const f = await records(t);
    const window = await f.openWindow();
    let reached = false;
    if (mode === 'abort') { f.abortBeforeReply(); reached = true; }
    else f.beforeReply(async () => {
      reached = true;
      const owner = getActiveDataOwnerPushStamp();
      if (mode === 'switch') f.state.stamp = { dataOwnerId: 'replacement', ownerGeneration: owner.ownerGeneration + 1 };
      if (mode === 'generation') f.state.stamp = { ...owner, ownerGeneration: owner.ownerGeneration + 1 };
      if (mode === 'release') f.release();
      if (mode === 'retire') await window.retire();
      if (mode === 'navigate') await window.navigate();
    });
    const link = await window.call(PROJECTS, ['example', f.project.id, true]);
    assert.notEqual(link.status, 200, JSON.stringify(link.body));
    assert.ok(reached);
    assert.deepEqual([f.linked(), f.events], [true, ['maker:bot-workbench:changed/example', 'example']]);
    if (mode === 'abort') {
      const fresh = await window.call(PROJECTS, ['example', f.project.id, true]);
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
      assert.equal(f.events.length, 4);
      f.abortBeforeReply();
      assert.notEqual((await window.call(PROJECTS, ['example', f.project.id, false])).status, 200);
      assert.deepEqual([f.linked(), f.events.length], [false, 6]);
      const missing = await window.call(PROJECTS, ['example', 'e'.repeat(64), true]);
      assert.deepEqual([missing.status, missing.body.error?.code], [404, 'NOT_FOUND']);
      assert.deepEqual([f.linked(), f.events.length], [false, 6]);
      return;
    }
    const refused = { switch: 'owner_scope_changed', generation: 'owner_scope_changed', release: 'PRECONDITION_FAILED',
      retire: 'PERMISSION_DENIED', navigate: 'audience_denied' }[mode];
    for (const [channel, args] of [[PROJECTS, ['example', f.project.id, true]], [SYNC, ['example', false]]] as const) {
      const again = await window.call(channel, [...args]);
      assert.deepEqual([again.status >= 400, again.body.error?.code], [true, refused], channel);
    }
    assert.deepEqual([f.events.length, f.version()], [2, 1]);
  });
}
