import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { marketCloneSlug } from '../../../desktop/src/main/plugin-market/sources/index.js';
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
import { createSessionControlAdmission } from './wiring/services.js';
import type { Wave4MarketServices } from './wiring/wave4-market.js';

const family = 'wave4-market';
const channel = 'plugin-market:list-sources';
const entries = HOST_IPC_FAMILIES[family];
const entry = entries.find(item => item.channel === channel)!;

function seed(root: string, label: string) {
  const directory = ownerScopedUserDataPath('plugin-market');
  const local = path.join(root, label);
  const git = { type: 'git' as const, url: 'https://fixture.invalid/repo.git', ref: 'main', sparsePaths: ['plugins'] };
  const slot = path.join(directory, 'sources', marketCloneSlug(label + '-git', git));
  for (const source of [local, path.join(slot, 'versions', 'first')]) {
    const manifest = path.join(source, '.agents', 'plugins');
    fs.mkdirSync(manifest, { recursive: true });
    const plugin = path.join(source, 'plugins', 'alpha');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'ghost.json'), JSON.stringify({
      schemaVersion: 2, id: 'alpha', name: 'Alpha', version: '1.0.0', entry: 'main.js', slots: ['notify'],
    }));
    fs.writeFileSync(path.join(plugin, 'main.js'), 'export {}');
    fs.writeFileSync(path.join(manifest, 'marketplace.json'), JSON.stringify({
      name: source === local ? label : label + '-git', plugins: [{ name: 'alpha', source: 'plugins/alpha' }],
    }));
  }
  fs.writeFileSync(path.join(slot, 'current'), 'first');
  const sources = [{ name: label, source: { type: 'local', path: local } }, { name: label + '-git', source: git },
    { name: label + '-gone', source: { type: 'local', path: path.join(root, 'gone') } }]
    .map(value => ({ ...value, addedAt: '2026-12-14', lastSyncedAt: null, lastRevision: null }));
  fs.writeFileSync(path.join(directory, 'sources.v1.json.bak'), JSON.stringify({ schemaVersion: 1, sources }));
  const keyDir = path.join(directory, 'source-id', 'v1');
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(keyDir, 'key'), 'damaged');
  return sources.map((source, i) => ({
    ...source, pluginCount: i === 2 ? 0 : 1, skippedCount: 0, unreadableCount: 0,
    status: i === 2 ? 'error' : 'ok', errorCode: i === 2 ? 'MARKET_SOURCE_INVALID' : null,
  }));
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, stat.ino, stat.mtimeNs, stat.isFile() ? fs.readFileSync(file) : null];
  });
}

async function fixture(context: TestContext, legacy = false) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-market-')));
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
  const state = { held: false, generation: 0, live: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  const real = occupancy.admission;
  assert.ok(real);
  const admission = legacy ? { profile, release: real.release, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const expected = seed(root, 'first');
  const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(admission, readSessionOwnerStamp, onAppSessionInvalidated);
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const eventHub = createEventHub();
  let onCheck: (() => void) | undefined;
  const market = {
    profileDir: profile, admission, sessionControlAdmission, readSessionOwnerStamp,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: writable.assertWritable,
      profileHoldGeneration() { onCheck?.(); return state.generation; },
    },
  } satisfies Wave4MarketServices;
  const unused = () => assert.fail('Unexpected non-market service call');
  const services = {
    ...market, eventHub, assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp()?.dataOwnerId; } },
    inputQueue: { profileHoldGeneration: market.taskWriteAdmission.profileHoldGeneration },
    profileHolds: createProfileHoldNotifier(), hostLog: { warn: unused }, ownerBoundary: { onStop: unused },
    generatedImages: { retry: unused }, interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused },
    hostAuxiliaryModels: { ipc: unused },
  };
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.deepEqual(Object.keys(bindings), [channel]);
  const instanceId = randomUUID();
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  const confirmations = createHostConfirmations({ current: () => !!readSessionOwnerStamp() });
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
      const response = await route.handle(requestSignal && request.channel === channel
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      if (request.channel !== channel || !response.prepareReply) return response;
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
        'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    assert.equal((await post(channel, { args: [] })).status, 403);
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.ok(route.authenticatedDocument(connection, document, owner));
    return {
      document, ticket,
      list: (doc = document, documentTicket = ticket, extra = {}) => post(channel, { args: [], documentTicket }, doc, extra),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    state, expected, openWindow, release: occupancy.release, switchOwner,
    seedSecond: () => seed(root, 'second'), snapshot: () => snapshot(root),
    beforeReply(run: () => void | Promise<void>) { beforeSend = run; },
    abortBeforeReply(onAbort: () => void) {
      const controller = new AbortController();
      requestSignal = controller.signal;
      beforeSend = () => { onAbort(); controller.abort(); };
    },
    changeDuringRead() {
      let count = 0;
      onCheck = () => { if (++count === 3) state.generation++; };
    },
  };
}

async function listed(response: Response, expected: unknown) {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, result: expected });
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /first-git|second-git|fixture.invalid|marketplace.json/);
}

test('the registered native connection reads backup sources without repairing the store and isolates two windows', async t => {
  assert.equal(entry.nativeOnly, true);
  assert.equal(entry.documentScope, 'connection');
  const f = await fixture(t);
  const first = await f.openWindow();
  const second = await f.openWindow();
  const before = f.snapshot();
  await listed(await first.list(), f.expected);
  await denied(await second.list(first.document, first.ticket));
  await denied(await second.list(second.document, first.ticket));
  await denied(await first.list(first.document, first.ticket, { cookie: 'browser=1' }));
  await first.retire();
  await denied(await first.list());
  await listed(await second.list(), f.expected);
  assert.deepEqual(f.snapshot(), before);
});

test('a held profile or a changed hold during discovery refuses the read without repairing cold files', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  const before = f.snapshot();
  f.state.held = true;
  await denied(await window.list());
  f.state.held = false;
  f.changeDuringRead();
  await denied(await window.list());
  assert.equal(f.state.generation, 1);
  await listed(await window.list(), f.expected);
  assert.deepEqual(f.snapshot(), before);
});

test('a completed listing survives a new active hold, then a new read is refused', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  f.beforeReply(() => { f.state.generation++; f.state.held = true; });
  await listed(await window.list(), f.expected);
  assert.equal(f.state.held, true);
  await denied(await window.list());
});

for (const mode of ['release', 'cutover', 'retire', 'abort', 'switch', 'return'] as const) {
  test('withholds the finished listing before HTTP delivery on ' + mode, async t => {
    const f = await fixture(t);
    const window = await f.openWindow();
    let reached = false;
    if (mode === 'abort') f.abortBeforeReply(() => { reached = true; });
    else f.beforeReply(async () => {
      reached = true;
      if (mode === 'release') f.release();
      if (mode === 'cutover') f.state.live = false;
      if (mode === 'retire') await window.retire();
      if (mode === 'switch' || mode === 'return') f.switchOwner('owner-b');
      if (mode === 'return') f.switchOwner('owner-a');
    });
    await denied(await window.list());
    assert.ok(reached);
    if (mode === 'switch') {
      const expected = f.seedSecond();
      const second = await f.openWindow();
      await listed(await second.list(), expected);
      await denied(await window.list());
    }
  });
}

test('legacy admission still requires the original strict lease at delivery', async t => {
  const f = await fixture(t, true);
  const window = await f.openWindow();
  await listed(await window.list(), f.expected);
  f.beforeReply(() => { f.state.held = true; });
  await denied(await window.list());
  assert.equal(f.state.held, true);
});
