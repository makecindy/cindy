import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostAssemblyContext } from './context.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { sessionMutations } from './session-mutations.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, batchTwoSources } from './wiring/services.js';

const compact = 'maker:compact-session';
const lifetime = 'internal:document-lifetime';
const entries = HOST_IPC_FAMILIES['session-mutations'];
type Live = { capabilities: { manualCompact?: { supported: boolean } }; compactSession(instructions?: string, beforeDelivery?: () => Promise<void>): Promise<unknown> };

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-mutations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { leaseCurrent: true };
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'pi', model: 'stored-model', workingDir: root }),
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
    hub: { publish() {} },
  } as never);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => queue.isHeldForDesktop());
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
  t.after(() => queue.dispose());
  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => queue.profileHoldGeneration() };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => queue.profileHoldReason(), maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  const events = createEventHub();
  const refusal = () => queue.profileHoldReason();
  const services = { eventHub: events, hostWriteRefusal: refusal, runtime: { owner: owner.dataOwnerId },
    currentGateway: () => null, listProviders: async () => ({ providers: [] }), profileDir: profile, captureWave4: owners.capture,
    admission: occupancy.admission, taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: queue, profileHolds: {}, ownerBoundary: {}, interactionBroker: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) } };
  const source = { current: () => state.leaseCurrent, layout, idleMaintenance: () => null, sessionCreated() {} };
  const start = await owners.beginStartup();
  start({ ...source, rotate: async () => assert.fail(), im: { official: () => null },
    third: batchThreeSources(services as never, source as never), second: batchTwoSources(services as never, source as never) });
  t.after(owners.retire);
  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (record: { outcome: string }) => { if (record.outcome === 'result_mismatch') mismatches.push(record); },
    assertWritable: authority.assertWritable, bindings: sessionMutations.bind(assembly) });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(), 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }),
    });
    const device = () => route.handle({ channel: compact, caller: 'device', headers, body: { args: ['task'], owner } });
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent() {}, onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return { ticket, post, device, call: (args: unknown[]) => post(compact, { args, documentTicket: ticket }),
      retire: () => post(lifetime, { operation: 'retire', ticket }) };
  }
  async function live(id: string) {
    const session = await maker.createSession({ id, agentKind: 'pi', model: 'stored-model', workingDir: root }) as unknown as Live;
    session.capabilities.manualCompact = { supported: true };
    return session;
  }
  return { t, state, window, live, queue, maker };
}

async function body(response: Response) {
  const text = await response.text();
  return { status: response.status, ...JSON.parse(text) as { result?: unknown; error?: { code?: string } } };
}

test('a native window compacts its live task once through the Host route and admission', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const session = await f.live('task');
  const calls: unknown[] = [];
  session.compactSession = async (instructions, beforeDelivery) => {
    calls.push(instructions);
    await beforeDelivery!();
    calls.push('delivered');
    return { noop: false, tokensBefore: 120, estimatedTokensAfter: 40 };
  };
  assert.equal((await a.post(compact, { args: ['task'] })).status, 403);
  assert.equal((await b.post(compact, { args: ['task'], documentTicket: a.ticket })).status, 403);
  assert.equal((await a.device()).status, 403);
  assert.equal((await a.call(['task', 7])).status, 400);
  assert.deepEqual(calls, []);
  const done = await body(await a.call(['task', 'Keep the decision']));
  assert.equal(done.status, 200);
  assert.deepEqual(done.result, { noop: false, tokensBefore: 120, estimatedTokensAfter: 40 });
  assert.deepEqual(calls, ['Keep the decision', 'delivered']);
  assert.equal((await body(await a.call(['task']))).status, 200);
  assert.deepEqual(calls.slice(2), [undefined, 'delivered']);
  session.capabilities.manualCompact = { supported: false };
  assert.equal((await body(await a.call(['task']))).error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(calls.length, 4);
  assert.equal((await body(await a.call(['missing']))).status === 200, false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

for (const reason of ['held', 'hold', 'window', 'lease', 'account'] as const) {
  test('compaction is refused before delivery when the ' + reason + ' authority changes', async t => {
    const f = await fixture(t);
    const a = await f.window();
    const session = await f.live('task');
    const delivered: string[] = [];
    let interrupted = 0;
    session.compactSession = async (_instructions, beforeDelivery) => {
      interrupted++;
      if (reason === 'hold') f.queue.holdForDesktop('held');
      if (reason === 'window') assert.equal((await a.retire()).status, 200);
      if (reason === 'lease') f.state.leaseCurrent = false;
      if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
      await beforeDelivery!();
      delivered.push('sent');
      return { noop: true };
    };
    if (reason === 'held') f.queue.holdForDesktop('held');
    const refused = await body(await a.call(['task']));
    assert.notEqual(refused.status, 200);
    assert.ok(refused.error?.code, JSON.stringify(refused));
    assert.equal(interrupted, reason === 'held' ? 0 : 1);
    assert.deepEqual(delivered, []);
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    if (reason === 'lease') {
      f.state.leaseCurrent = true;
      assert.notEqual((await a.call(['task'])).status, 200);
      const b = await f.window();
      assert.notEqual((await b.call(['task'])).status, 200);
      assert.deepEqual(delivered, []);
      return;
    }
    assert.notEqual((await a.call(['task'])).status, 200);
    assert.deepEqual(delivered, []);
  });
}
