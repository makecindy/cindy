import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBotMemoryScopeKey, MakerMemoryManager } from '@cindy/maker-core';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { createHostMemoryManager } from '../agent/memory.js';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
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
  const assembly = testAssemblyContext({ profileDir: profile, admission, localDbAdmission,
    ...wireWave4BotRecords({ admission, agentGraph: { maker }, inputQueue: { refreshCompanionResources() {} }, hostLog: createLogger('bot-settings-test') }) });
  const bindings = wave4BotRecordsFamily.bind(assembly);
  const entries = HOST_IPC_FAMILIES['wave4-bot-records']!;
  const instanceId = randomUUID(), token = randomUUID(), connection = randomUUID();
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
