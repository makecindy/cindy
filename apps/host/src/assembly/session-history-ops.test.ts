import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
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
import { sessionHistoryOps } from './session-history-ops.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources, batchTwoSources, createSessionControlAdmission } from './wiring/services.js';

const detect = 'maker:cross-agent:detect';
const convert = 'maker:cross-agent:convert';
const lifetime = 'internal:document-lifetime';
const entries = HOST_IPC_FAMILIES['session-history-ops'];
type Step = { itemId: string; status: string };

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-history-ops-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  const project = path.join(root, 'project');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  await mkdir(project);
  await writeFile(path.join(project, 'CLAUDE.md'), 'Use Claude Code conventions.\n');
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
  const hooks = { onStep: undefined as undefined | ((step: Step) => void) };
  const hub = {
    ...events,
    publish(event: Parameters<typeof events.publish>[0]) {
      if (event.type === 'plugin_push' && event.channel === 'maker:cross-agent:step') hooks.onStep?.(event.payload as Step);
      return events.publish(event);
    },
  };
  const control = createSessionControlAdmission(occupancy.admission,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
  t.after(() => control?.dispose());
  const services = { eventHub: hub, hostWriteRefusal: () => queue.profileHoldReason(), runtime: { owner: owner.dataOwnerId },
    currentGateway: () => null, listProviders: async () => ({ providers: [] }), profileDir: profile, captureWave4: owners.capture,
    admission: occupancy.admission, taskWriteAdmission: authority, generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} }, inputQueue: queue, profileHolds: createProfileHoldNotifier(), ownerBoundary: {},
    interactionBroker: { pending: () => [] }, sessionControlAdmission: control,
    hostLog: { warn: (message: string) => context.diagnostic(message), info() {}, error() {}, debug() {} } };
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
    assertWritable: authority.assertWritable, bindings: sessionHistoryOps.bind(assembly) });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  const steps: Step[] = [];
  const succeeded = Promise.withResolvers<void>();
  async function window() {
    const owner = readOwner();
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(), 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const post = (channel: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
      method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
        'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]) },
      body: JSON.stringify({ ...body, owner }),
    });
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject,
      onEvent(event) {
        if (event.type !== 'plugin_push' || event.channel !== 'maker:cross-agent:step') return;
        steps.push(event.payload as Step);
        if ((event.payload as Step).status === 'success') succeeded.resolve();
      },
      onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      call: (channel: string, args: unknown[]) => post(channel, { args, documentTicket: ticket }),
      device: (channel: string, args: unknown[]) => route.handle({ channel, caller: 'device', headers, body: { args, owner } }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }
  const target = path.join(project, 'AGENTS.md');
  return { state, window, queue, project, target, hooks, steps, succeeded: succeeded.promise, written: () => existsSync(target) };
}

async function body(response: Response) {
  const text = await response.text();
  return { status: response.status, ...JSON.parse(text) as { result?: any; error?: { code?: string } } };
}

test('a window converts only the items it detected and receives the step events', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const found = await body(await a.call(detect, [f.project, 'codex']));
  assert.equal(found.status, 200, JSON.stringify(found));
  assert.deepEqual(found.result.items.map((item: { id: string }) => item.id), ['agents-md:0']);
  const ignored = await body(await a.call(detect, ['relative/dir', 'codex']));
  assert.deepEqual([ignored.status, ignored.result], [200, { items: [] }]);
  const done = await body(await a.call(convert, [found.result.items]));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.deepEqual(done.result, { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
  assert.match(await readFile(f.target, 'utf8'), /^Use .+ conventions\.\n$/);
  await f.succeeded;
  assert.deepEqual(f.steps.map(step => [step.itemId, step.status]), [['agents-md:0', 'running'], ['agents-md:0', 'success']]);
  const repeat = await body(await a.call(convert, [found.result.items]));
  assert.deepEqual(repeat.result, { total: 1, successCount: 0, skippedCount: 1, failedCount: 0 });
});

test('conversion is refused for items another window or no window detected', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  const forged = [{ id: 'agents-md:0', kind: 'agents-md', direction: 'to-codex', label: 'x',
    source: path.join(f.project, 'CLAUDE.md'), target: f.target }];
  const unseen = await body(await b.call(convert, [forged]));
  assert.equal(unseen.error?.code, 'PRECONDITION_FAILED', JSON.stringify(unseen));
  const found = await body(await a.call(detect, [f.project, 'codex']));
  const other = await body(await b.call(convert, [found.result.items]));
  assert.equal(other.error?.code, 'PRECONDITION_FAILED', JSON.stringify(other));
  const malformed = await body(await a.call(convert, [[{ id: 'agents-md:0' }]]));
  assert.equal(malformed.error?.code, 'INVALID_PARAMS', JSON.stringify(malformed));
  for (const channel of [detect, convert]) {
    const linked = await f.window().then(w => w.device(channel, channel === detect ? [f.project, 'codex'] : [found.result.items]));
    assert.notEqual(linked.status, 200);
  }
  assert.equal(f.written(), false);
});

for (const reason of ['hold', 'lease', 'account', 'window'] as const) {
  test('conversion writes nothing when the ' + reason + ' authority changes after detection', async t => {
    const f = await fixture(t);
    const a = await f.window();
    const found = await body(await a.call(detect, [f.project, 'codex']));
    assert.equal(found.status, 200);
    if (reason === 'hold') f.queue.holdForDesktop('held');
    if (reason === 'lease') f.state.leaseCurrent = false;
    if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
    if (reason === 'window') assert.equal((await a.retire()).status, 200);
    const refused = await body(await a.call(convert, [found.result.items]));
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    assert.ok(refused.error?.code, JSON.stringify(refused));
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    assert.equal(f.written(), false);
  });
}

for (const reason of ['hold', 'lease', 'account'] as const) {
  test('a running conversion stops before its write when the ' + reason + ' authority changes', async t => {
    const f = await fixture(t);
    const a = await f.window();
    const found = await body(await a.call(detect, [f.project, 'codex']));
    f.hooks.onStep = step => {
      if (step.status !== 'running') return;
      if (reason === 'hold') f.queue.holdForDesktop('held');
      if (reason === 'lease') f.state.leaseCurrent = false;
      if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
    };
    const refused = await body(await a.call(convert, [found.result.items]));
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    assert.equal(f.written(), false);
  });
}
