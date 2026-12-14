import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.ts';
import { providerShareReceivedNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { applyHostNewMakerWorktreePref, getHostNewMakerDefaultsByVendor } from '../agent/remote-draft-preferences.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.ts';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { hostAssemblySources } from './wiring/index.ts';
import { createSessionControlAdmission } from './wiring/services.ts';

const family = 'wave4-model-providers';
const entries = HOST_IPC_FAMILIES[family];
const memory = 'maker:sync-provider-model-memory';
const note = 'provider-share:set-received-note';
const scan = 'maker:provider:import:local-scan';
const edit = 'maker:provider:import:local-edit';
const preview = 'maker:provider:import:preview';
const cancel = 'maker:provider:import:cancel';
const detect = 'maker:provider:detect';
const list = 'maker:provider:models-fetch';
const probe = 'maker:provider:test-connection';
const snapshot = effort => ({ 'pi:*': { effortByModel: { m: effort }, fastByModel: {} } });

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(context) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'model-provider-route-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  for (const key of ['CINDY_HOST_APP_DATA_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    const original = process.env[key];
    process.env[key] = key === 'CINDY_HOST_APP_DATA_DIR' ? root : source;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired);
  let held = false, generation = 0;
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: retired,
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  const login = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  login('fixture');
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  const providerConfig = createHostProviderConfig({ profileDir: profile, ownerId: 'fixture', credentials,
    openExternal: () => assert.fail(), isProfileHeld: () => held, profileHoldGeneration: () => generation });
  t.after(() => providerConfig.close());
  const events = createEventHub();
  const pushes = [];
  let onPush;
  t.after(events.subscribe(event => { pushes.push(event); onPush?.(event); }));
  const owner = getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(gate.admission, getActiveDataOwnerPushStamp, onAppSessionInvalidated);
  t.after(sessionControlAdmission.dispose);
  const assertWritable = () => gate.admission.assertCurrent();
  const profileHoldGeneration = () => generation;
  const taskWriteAdmission = { assertWritable, profileHoldGeneration,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending };
  const services = { profileDir: profile, runtime: { state: 'ready', owner: 'fixture' }, account: { authenticated: true, realm: 'global' },
    providerConfig, taskWriteAdmission, sessionControlAdmission, admission: gate.admission, eventHub: events,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration }, hostSessionStop: { ipc: {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
    hostAuxiliaryModels: { ipc: {} }, hostLog: console };
  const ctx = createHostAssemblyContext(hostAssemblySources(services));
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === family), ctx)[family];
  const controllers = createHostConfirmations({ current: () => true });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries, bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable });
  const base = await listen(t, createHostServer({ instanceId, token, ipcRoute: route, events,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller, send) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (document, deliver) => disconnect.registerDocument(document, owner, deliver),
      });
    } }));
  t.after(() => controllers.close());
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
    'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const ready = Promise.withResolvers();
  const stream = startHostEventStream({ confirmations: true,
    open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
    onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  async function post(document, channel, body) {
    const entry = entries.find(e => e.channel === channel);
    const res = await fetch(base + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': document,
        ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) }, body: JSON.stringify({ owner, ...body }) });
    return { status: res.status, ...await res.json() };
  }
  async function open(document) {
    const response = await post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(response.status, 200, JSON.stringify(response));
    const call = (channel, args, name = document) => post(name, channel, { args, documentTicket: response.result });
    return { call, async run(channel, args) {
      const reply = await call(channel, args);
      assert.equal(reply.ok, true, channel + ' ' + JSON.stringify(reply.error));
      return reply.result;
    }, retire: () => post(document, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: response.result }) };
  }
  return { t, owner, source, login, open, pushes, bindings, hold(value) { held = value; generation++; },
    observe(fn) { onPush = fn; } };
}

test('native provider documents isolate draft tickets, outbound probes and committed note delivery', { timeout: 60000 }, async context => {
  const f = await fixture(context);
  const a = await f.open('first'), b = await f.open('second');
  const requests = [];
  const baseUrl = await listen(f.t, createServer((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'model' }] }));
    }
  }));
  fs.writeFileSync(path.join(f.source, 'settings.json'), JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_MODEL: 'fixture-model',
  } }));
  const found = await a.run(scan, []);
  assert.ok(!JSON.stringify(found).includes('synthetic'));
  const item = found.items.find(entry => entry.source === 'claude-code');
  assert.ok(item, JSON.stringify(found.sources));
  const id = item.importId;
  const changes = { name: 'Edited', endpoints: item.endpoints.map(({ protocol, baseUrl }) => ({ protocol, baseUrl })) };
  for (const [channel, args] of [[edit, [id, changes]], [preview, [id]], [cancel, [id]]]) {
    assert.equal((await b.call(channel, args)).ok, false);
  }
  assert.equal((await a.run(edit, [id, changes])).name, 'Edited');
  assert.equal((await a.run(preview, [id, null])).name, 'Edited');
  assert.deepEqual(await a.run(cancel, [id]), { ok: true });
  assert.equal((await a.call(preview, [id])).ok, false);
  const spec = { baseUrl, agent: 'codex', authMethod: 'apiKey', apiKey: 'synthetic' };
  const detection = { ...spec, requestId: 'detect' };
  const connection = { kind: 'adhoc', spec: { ...spec, modelId: 'model', wireProtocol: 'openai-chat' } };
  assert.equal((await a.run(detect, [detection])).catalog.ok, true);
  const count = requests.length;
  assert.ok(count > 0);
  assert.equal((await a.run(list, [spec])).models[0].id, 'model');
  assert.ok(requests.length > count);
  assert.equal((await a.run(probe, [connection])).ok, true);
  assert.ok(requests.some(url => url.endsWith('/chat/completions')));
  const sent = requests.length;
  const args = [f.owner, 'shared', 'kept'];
  f.observe(event => { if (event.channel === 'provider-share:received-notes-changed') f.hold(true); });
  await a.run(note, args);
  assert.equal((await providerShareReceivedNotes.readStrict()).shared, 'kept');
  assert.equal(f.pushes.length, 1);
  assert.deepEqual(f.pushes[0].ownerStamp, f.owner);
  const cases = [[scan, []], [edit, [id, changes]], [preview, [id]], [cancel, [id]], [probe, [connection]],
    [list, [spec]], [detect, [detection]], [memory, [snapshot('low')]], [note, [f.owner, 'shared', 'lost']]];
  assert.equal(cases.length, entries.length);
  for (const [key, input] of cases) assert.notEqual((await a.call(key, input)).status, 200, key);
  f.hold(false);
  for (const [key, input] of cases) assert.equal((await a.call(key, input, 'second')).status, 403, key);
  assert.equal(requests.length, sent);
  assert.equal((await providerShareReceivedNotes.readStrict()).shared, 'kept');
  assert.equal(f.pushes.length, 1);
  await a.run(memory, [snapshot('high')]);
  const defaults = async () => (await getHostNewMakerDefaultsByVendor()).pi.providerModelMemory;
  assert.deepEqual(await defaults(), snapshot('high'));
  const queued = Promise.withResolvers(), started = Promise.withResolvers(), resume = Promise.withResolvers();
  const openFile = fs.promises.open;
  const spy = context.mock.method(fs.promises, 'open', async (target, ...rest) => {
    if (typeof target === 'string' && path.basename(target).startsWith('host-new-maker-defaults.json.')) {
      started.resolve();
      await resume.promise;
    }
    return openFile(target, ...rest);
  });
  const prior = applyHostNewMakerWorktreePref({ worktreeEnabled: true });
  await started.promise;
  const sync = f.bindings[memory];
  f.bindings[memory] = (...input) => { const result = sync(...input); queued.resolve(); return result; };
  const late = a.call(memory, [snapshot('low')]);
  try {
    await queued.promise;
    assert.equal((await a.retire()).status, 200);
  } finally { resume.resolve(); spy.mock.restore(); }
  await prior;
  assert.notEqual((await late).status, 200);
  assert.deepEqual(await defaults(), snapshot('high'));
  assert.equal(f.pushes.length, 2);
  await b.run(memory, [snapshot('low')]);
  assert.deepEqual(await defaults(), snapshot('low'));
  assert.equal(f.pushes.length, 3);
  f.login('other');
  assert.notEqual((await b.call(note, args)).status, 200);
  assert.equal(f.pushes.length, 3);
});
