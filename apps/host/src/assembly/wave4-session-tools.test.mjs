import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createHostMemoryManager } from '../agent/memory.ts';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { createHostAssemblyContext } from './context.ts';
import { assembleHostFamilies, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { hostAssemblySources } from './wiring/index.ts';
import { createLiveRuntimePorts } from './wiring/services.ts';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-tools-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  await fs.mkdir(profile, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0 };
  const changeHold = () => { state.held = !state.held; state.generation++; };
  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const db = new Database(ownerScopedUserDataPath('fixture.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner');
  const manager = createHostMemoryManager({ userDataDir: profile, ownerId: 'owner' });
  const events = createEventHub();
  const holdGeneration = () => state.generation;
  const live = createLiveRuntimePorts({ lease: () => lease, holdGeneration,
    assertWritable: lease.assertCurrent, memory: () => manager });
  live.beginStartup()({ current: () => getActiveDataOwnerPushStamp().dataOwnerId === 'owner' });
  const sources = hostAssemblySources({
    ...live.ports, profileDir: profile, admission: lease, eventHub: events, runtime: { owner: 'owner' },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, generatedImages: {}, interactionBroker: {},
    profileHolds: {}, ownerBoundary: {}, hostLog: console, inputQueue: { profileHoldGeneration: holdGeneration },
    assertHostIpcWritable: lease.assertCurrent, taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false, profileHoldGeneration: holdGeneration, assertWritable: lease.assertCurrent },
  });
  const ctx = createHostAssemblyContext(sources);
  const family = 'wave4-session-tools';
  const families = HOST_FAMILY_ASSEMBLY.filter(f => f.family === family);
  const bindings = assembleHostFamilies(families, ctx)[family];
  const route = createHostIpcRoute({ instanceId: 'host', entries: HOST_IPC_FAMILIES[family],
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: ctx.assertWritable, bindings });
  const token = randomUUID();
  const controllers = createHostConfirmations({ current: () => true });
  const streams = [];
  const server = createHostServer({ instanceId: 'host', token, ipcRoute: route, events,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller, send) {
      const off = controllers.connect(caller, send);
      return Object.assign(() => off(), { registerDocument: (id, publish) => off.registerDocument(id, getActiveDataOwnerPushStamp(), publish) });
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    for (const stream of streams) stream.stop();
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    live.retire();
    manager.dispose();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  async function openWindow() {
    const id = randomUUID(), doc = randomUUID(), ready = Promise.withResolvers();
    const owner = getActiveDataOwnerPushStamp();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(s) { if (s.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    streams.push(stream);
    await ready.promise;
    const post = async (channel, body, extra = {}) => {
      const entry = findHostIpcEntry(channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), { method: 'POST', headers: { ...headers,
        'content-type': 'application/json', 'x-cindy-ipc-document': doc, ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }), ...extra },
        body: JSON.stringify({ owner, ...body }) });
      return { status: response.status, ...await response.json() };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200, JSON.stringify(opened));
    return { doc, id, ticket: opened.result, send: (channel, args, extra = {}) => post(channel, { args, documentTicket: opened.result }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }) };
  }
  return { profile, manager, openWindow, changeHold, release: occupancy.release };
}

const feedback = 'maker:help:feedback:create';
const reset = 'maker:maker-memory:reset';
const input = { question: 'q', answer: '', title: 't', body: 'detail', locale: 'en' };

test('only the original native document can save feedback or reset the active account memory', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const file = path.join(f.profile, 'help-feedback-drafts.json');
  const drafts = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  const note = ownerScopedUserDataPath('user-memory', 'note.md');
  await fs.mkdir(path.dirname(note), { recursive: true });
  await fs.writeFile(note, 'remember');
  for (const [channel, args] of [[feedback, [input]], [reset, []]]) {
    assert.equal((await a.send(channel, args, { 'x-cindy-model-connection': b.id })).status, 403);
    assert.equal((await a.send(channel, args, { cookie: 'web' })).status, 403);
  }
  f.changeHold();
  assert.notEqual((await a.send(feedback, [input])).status, 200);
  assert.notEqual((await a.send(reset, [])).status, 200);
  await assert.rejects(fs.stat(file, { bigint: true }), { code: 'ENOENT' });
  assert.equal(await fs.readFile(note, 'utf8'), 'remember');
  f.changeHold();
  const first = await a.send(feedback, [input]);
  assert.equal(first.status, 200);
  assert.deepEqual(await drafts(), [first.result]);
  assert.equal((await b.send(reset, [])).result.removedCount, 1);
  await assert.rejects(fs.stat(note, { bigint: true }), { code: 'ENOENT' });
  assert.equal((await a.retire()).status, 200);
  assert.equal((await a.send(feedback, [input])).status, 403);
  const rename = fs.rename.bind(fs);
  let afterPublish = f.changeHold;
  t.mock.method(fs, 'rename', async (...paths) => {
    await rename(...paths);
    if (paths[1] === file) afterPublish();
  });
  const second = await b.send(feedback, [input]);
  assert.equal(second.status, 200);
  assert.deepEqual(await drafts(), [first.result, second.result]);
  f.changeHold();
  afterPublish = () => commitVolatileAppSession('cloud', 'successor', true);
  assert.notEqual((await b.send(feedback, [input])).status, 200);
  assert.equal((await drafts()).length, 3);
  const slow = globalThis[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sample = slow.first.find(ms => ms > 0);
    assert.ok(sample);
    t.diagnostic('seed=' + slow.seed + ' positive_ms=' + sample);
  }
});

test('retiring a document before draft publication and releasing a lease after commit are distinguished', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const file = path.join(f.profile, 'help-feedback-drafts.json');
  const writeFile = fs.writeFile.bind(fs);
  let staged = false;
  t.mock.method(fs, 'writeFile', async (...args) => {
    await writeFile(...args);
    if (!staged && String(args[0]).startsWith(file + '.')) {
      staged = true;
      assert.equal((await a.retire()).status, 200);
    }
  });
  assert.notEqual((await a.send(feedback, [input])).status, 200);
  assert.ok(staged);
  assert.deepEqual((await fs.readdir(f.profile)).filter(name => name.startsWith('help-feedback-drafts')), []);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (...args) => {
    await rename(...args);
    if (args[1] === file) f.release();
  });
  assert.notEqual((await b.send(feedback, [input])).status, 200);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).length, 1);
});

test('memory removal checks the original writer at deletion and delivers a completed reset during hold', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const note = ownerScopedUserDataPath('user-memory', 'note.md');
  await fs.mkdir(path.dirname(note), { recursive: true });
  await fs.writeFile(note, 'preserve');
  const resetAll = f.manager.resetAll.bind(f.manager);
  let holdBeforeRemoval = true;
  t.mock.method(f.manager, 'resetAll', async check => {
    const result = await resetAll(() => {
      if (holdBeforeRemoval) f.changeHold();
      check();
    });
    f.changeHold();
    return result;
  });
  assert.notEqual((await a.send(reset, [])).status, 200);
  assert.equal(await fs.readFile(note, 'utf8'), 'preserve');
  f.changeHold();
  holdBeforeRemoval = false;
  const response = await a.send(reset, []);
  assert.equal(response.status, 200);
  assert.deepEqual(response.result, { removedCount: 1 });
  await assert.rejects(fs.stat(note, { bigint: true }), { code: 'ENOENT' });
});
