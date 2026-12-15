import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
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
import { batchTwoSources } from './wiring/services.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';

const family = 'wave4-credentials';
const channel = 'maker:llamacpp:files';
const repo = 'fixture/model';
const entries = HOST_IPC_FAMILIES[family];
const [entry] = entries;
const expected = [{ name: 'mini.gguf', size: 25 }];

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-credentials-')));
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

  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => switchOwner(null));
  switchOwner('owner-a');
  const readSessionOwnerStamp = getActiveDataOwnerPushStamp;
  const instanceId = randomUUID();
  const writable = createHostWriteAdmission(() => state.held ? 'Held' : null, isAppSessionBoundaryPending);
  const taskWriteAdmission = {
    readOwnerStamp: readSessionOwnerStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: writable.assertWritable, profileHoldGeneration: () => state.generation,
  };
  const owners = createWave4RuntimeOwners({
    ...taskWriteAdmission, instanceId, profileDir: profile, heldReason: writable.reason, admission: () => real,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readSessionOwnerStamp, lease),
    maker: () => null, orca: () => null,
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current: () => state.live }));
  const unused = () => assert.fail('Unexpected service call');
  const eventHub = createEventHub();
  const services = {
    eventHub, taskWriteAdmission, captureWave4: owners.capture, profileDir: profile, admission: real, readSessionOwnerStamp,
    assertHostIpcWritable: writable.assertWritable, hostWriteRefusal: writable.reason,
    runtime: { state: 'ready', get owner() { return readSessionOwnerStamp().dataOwnerId; } },
    inputQueue: { profileHoldGeneration: taskWriteAdmission.profileHoldGeneration }, profileHolds: createProfileHoldNotifier(),
    hostLog: { warn: unused }, ownerBoundary: { onStop: unused }, generatedImages: { retry: unused },
    interactionBroker: { pending: unused }, hostSessionStop: { ipc: unused }, hostAuxiliaryModels: { ipc: unused },
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current: () => state.live,
  } as Parameters<typeof batchTwoSources>[1]);
  let hits = 0;
  let stall: (() => Promise<void>) | undefined;
  const metadata = createServer(async (req, res) => {
    hits++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/api/models/fixture/model?blobs=true');
    await stall?.();
    res.end(JSON.stringify({ sha: 'a'.repeat(40), siblings: [
      { rfilename: 'mini.gguf', lfs: { size: 25, sha256: 'b'.repeat(64) } }, { rfilename: 'README.md' },
    ] }));
  });
  await new Promise<void>(resolve => metadata.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { metadata.closeAllConnections(); metadata.close(() => resolve()); }));
  const outbound = second.outbound;
  let outboundSignal: AbortSignal | null | undefined;
  second.outbound = (url, init, authorize) => {
    const upstream = new URL(String(url));
    assert.equal(upstream.origin, 'https://huggingface.co');
    outboundSignal = init?.signal;
    const port = (metadata.address() as import('node:net').AddressInfo).port;
    return outbound('http://127.0.0.1:' + port + upstream.pathname + upstream.search, init, authorize);
  };
  (await owners.beginStartup())({ current: () => state.live, rotate: unused, im: { official: () => null }, second });
  t.after(owners.retire);
  const sources = hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]);
  const assembly = createHostAssemblyContext(sources);
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  assert.equal(manifest.length, 1);
  const bindings = assembleHostFamilies(manifest, assembly)[family];
  assert.deepEqual(Object.keys(bindings), [channel]);
  const token = randomUUID();
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({
    log(event: { outcome: string }) { if (event.outcome === 'result_mismatch') mismatches.push(event.outcome); },
    entries, bindings, instanceId, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  let beforeSend: (() => void | Promise<void>) | undefined;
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
      const response = await route.handle(request);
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
    const post = async (name: string, body: object, doc = document, extra = {}, signal?: AbortSignal) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
      method: 'POST', signal, headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
        'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra }, body: JSON.stringify({ ...body, owner }),
    });
    assert.equal((await post(channel, { args: [repo] })).status, 403);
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
      list: (doc = document, documentTicket = ticket, extra = {}, signal?: AbortSignal) => post(channel, { args: [repo], documentTicket }, doc, extra, signal),
      async retire() {
        assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200);
      },
    };
  }
  return {
    state, openWindow, release: occupancy.release, switchOwner, hits: () => hits,
    beforeReply(hook: () => void | Promise<void>) { beforeSend = hook; },
    pauseUpstream() {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      stall = () => { entered.resolve(); return resume.promise; };
      t.after(() => resume.resolve());
      return { entered: entered.promise, resume: resume.resolve, signal: () => outboundSignal };
    },
    device: () => route.handle({ caller: 'device-link:peer', channel, headers: {}, body: { args: [repo] },
      signal: new AbortController().signal }),
  };
}

async function denied(response: Response) {
  assert.ok(response.status >= 400, String(response.status));
  assert.doesNotMatch(await response.text(), /mini\.gguf/);
}

async function listed(response: Response) {
  assert.deepEqual([response.status, await response.json()], [200, { ok: true, result: expected }]);
}

test('only a live native document can list model files, with independent tickets for sibling windows', async t => {
  assert.deepEqual(entries.map(item => item.channel), [channel]);
  assert.equal(entry.nativeOnly, true);
  assert.equal(entry.documentScope, 'connection');
  const f = await fixture(t);
  const first = await f.openWindow();
  const second = await f.openWindow();
  assert.equal((await f.device()).status, 403);
  await denied(await second.list(first.document, first.ticket));
  await denied(await second.list(second.document, first.ticket));
  await denied(await first.list(first.document, first.ticket, { cookie: 'browser=1' }));
  assert.equal(f.hits(), 0);
  await listed(await first.list());
  await first.retire();
  await denied(await first.list());
  await listed(await second.list());
  assert.equal(f.hits(), 2);
});

test('a pre-dispatch hold sends nothing and a hold after the listing permits exactly one delivery', async t => {
  const f = await fixture(t);
  const window = await f.openWindow();
  f.state.held = true;
  await denied(await window.list());
  assert.equal(f.hits(), 0);
  f.state.held = false;
  const upstream = f.pauseUpstream();
  const listing = window.list();
  await upstream.entered;
  f.state.held = true;
  f.state.generation++;
  upstream.resume();
  await listed(await listing);
  assert.equal(f.hits(), 1);
  f.state.held = false;
  f.beforeReply(() => { f.state.held = true; f.state.generation++; });
  await listed(await window.list());
  await denied(await window.list());
  assert.equal(f.hits(), 2);
});

for (const mode of ['release', 'retire', 'switch', 'return'] as const) {
  test('withholds completed metadata before delivery on ' + mode, async t => {
    const f = await fixture(t);
    const window = await f.openWindow();
    f.beforeReply(async () => {
      if (mode === 'retire') return window.retire();
      if (mode === 'release') return f.release();
      f.switchOwner('other');
      if (mode === 'return') f.switchOwner('owner-a');
    });
    await denied(await window.list());
    assert.equal(f.hits(), 1);
  });
}

for (const mode of ['abort', 'navigate'] as const) {
  test('cancels the in-flight repository request on ' + mode, { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const window = await f.openWindow();
    const upstream = f.pauseUpstream();
    const controller = new AbortController();
    const pending = window.list(window.document, window.ticket, {}, controller.signal);
    const rejected = mode === 'abort' ? assert.rejects(pending, { name: 'AbortError' }) : undefined;
    await upstream.entered;
    const signal = upstream.signal();
    assert.ok(signal);
    const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(5000) });
    try {
      if (mode === 'abort') controller.abort();
      else await window.retire();
      await aborted;
    } finally {
      upstream.resume();
    }
    if (rejected) await rejected;
    else await denied(await pending);
    assert.equal(f.hits(), 1);
  });
}
