import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { recordBlob } from '../../../desktop/src/main/cindy-media/ledger.js';
import { createMediaPublicationLock } from '../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { mutateHostComposerDraft, resetHostComposerDraftsCacheForTest } from '../agent/composer-drafts.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';

const report = 'cindy-media:report-draft-urls';
const scan = 'cindy-media:storage-scan';
const entries = HOST_IPC_FAMILIES['wave4-media'];

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-media-')));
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
    beforeSend: async () => {}, writing: () => {} };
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
  t.after(resetHostComposerDraftsCacheForTest);
  const owner = getActiveDataOwnerPushStamp();
  const raw = new Database(path.join(profile, 'media.sqlite'));
  t.after(() => raw.close());
  raw.exec(await fs.readFile(new URL('../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8'));
  raw.exec('CREATE TABLE agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
  const database = drizzle(raw, { schema });
  const client = createDbClientForHandle({ db: raw, drizzle: database });
  setCurrentDbClient(client, owner.dataOwnerId!);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const image = await hostBlobStore.writeBlob({ buffer: Buffer.from('unsent'), mimeType: 'image/png' });
  await recordBlob(image, database);
  raw.exec('UPDATE media_blobs SET created_at=0,last_access_at=0');
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); state.writing(); };
  const services = {
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration },
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
  };
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-media')!;
  const bindings = assembleHostFamilies([family], ctx)[family.family];
  const route = createHostIpcRoute({
    instanceId: 'media-host', entries, bindings, assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending,
  });
  const confirmations = createHostConfirmations({ current: () => true });
  const token = randomUUID();
  const server = createHostServer({ instanceId: 'media-host', token, events: createEventHub(),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const response = await route.handle(request);
      if (!response.prepareReply || ![scan, report].includes(request.channel)) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await state.beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function open() {
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'media-host', 'x-cindy-model-connection': randomUUID(),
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
    const control = 'internal:document-lifetime';
    const opened = await post(control, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      send: (urls: string[], native = true) => post(report, { args: [urls], documentTicket: ticket }, native),
      read: (draftUrls: string[] = []) => post(scan, { args: [{ draftUrls }], documentTicket: ticket }),
      retire: () => post(control, { operation: 'retire', ticket }),
    };
  }
  const hold = () => { state.held = true; ++state.generation; };
  return { image, raw, state, open, hold, profile, release: occupancy.release, switchOwner };
}

test('two native connections share protection until the last draft retires and no scan removes bytes', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const { hash, url } = f.image;
  assert.equal(entries.find(item => item.channel === report)?.ipcKind, 'event');
  assert.equal((await a.send([url], false)).status, 403);
  const check = async (count: number, drafts?: string[]) => {
    const { status, body } = await a.read(drafts);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.result.success, true, JSON.stringify(body));
    assert.equal(body.result.protectionComplete, false);
    assert.equal(body.result.zeroRef.protectedCount, count, JSON.stringify(body));
    assert.deepEqual(body.result.zeroRef.hashes, count ? [] : [hash]);
  };
  await check(0);
  await check(1, [url]);
  for (const window of [a, b]) {
    const response = await window.send([url]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  assert.equal((await a.send([])).status, 200);
  await check(1);
  assert.equal((await b.retire()).status, 200);
  assert.notEqual((await b.send([url])).status, 200);
  await check(0);
  f.raw.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run('session', JSON.stringify({ url }), 0);
  await check(1);
  f.raw.exec('DELETE FROM agent_input_queue_snapshots');
  await check(0);
  const saved = await mutateHostComposerDraft({
    op: 'addAttachment', sessionKey: 'session', attachment: {
      id: 'draft', name: 'draft.png', mimeType: 'image/png', ext: '.png', size: f.image.bytes, category: 'image', mediaUrl: url,
    },
  }, { caller: 'remote', sourceDeviceId: 'test-device' });
  assert.ok(saved.applied);
  await check(1);
  f.raw.exec('DROP TABLE agent_input_queue_snapshots');
  const failed = await a.read();
  assert.notEqual(failed.status, 200);
  assert.ok(!JSON.stringify(failed.body).includes(hash));
  assert.equal(await fs.readFile(hostBlobStore.resolveSafe(url).absPath, 'utf8'), 'unsent');
  assert.equal(f.raw.prepare('SELECT count(*) FROM media_blobs').pluck().get(), 1);
});

test('a draft replacement queued behind publication cannot cross a hold cycle', async t => {
  const f = await fixture(t);
  const a = await f.open();
  assert.equal((await a.send([f.image.url])).status, 200);
  const started = Promise.withResolvers<void>();
  let pending!: ReturnType<typeof a.send>;
  await createMediaPublicationLock(() => f.profile).withRootLock(async () => {
    f.state.writing = started.resolve;
    pending = a.send([]);
    await started.promise;
    f.hold();
    f.state.held = false;
  });
  assert.notEqual((await pending).status, 200);
  assert.equal((await a.read()).body.result.zeroRef.protectedCount, 1);
  f.state.pending = true;
  assert.notEqual((await a.send([])).status, 200);
  f.state.pending = false;
  assert.equal((await a.read()).body.result.zeroRef.protectedCount, 1);
});

test('hold after the event or scan delivers the receipt but refuses new replacements', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.beforeSend = async () => f.hold();
  assert.equal((await a.send([f.image.url])).status, 200);
  assert.equal(f.state.held, true);
  assert.notEqual((await a.send([])).status, 200);
  f.state.held = false;
  const result = await a.read();
  assert.equal(result.status, 200);
  assert.equal(f.state.held, true);
  assert.equal(result.body.result.zeroRef.protectedCount, 1);
});

for (const boundary of ['navigation', 'account', 'release', 'cutover']) {
  test(`a completed scan cannot deliver hashes after ${boundary}`, async t => {
    const f = await fixture(t);
    const a = await f.open();
    let reached = false;
    f.state.beforeSend = async () => {
      reached = true;
      if (boundary === 'navigation') assert.equal((await a.retire()).status, 200);
      if (boundary === 'account') f.switchOwner('synthetic-b');
      if (boundary === 'release') f.release();
      if (boundary === 'cutover') f.state.cutover = false;
    };
    const read = await a.read();
    assert.ok(reached);
    assert.notEqual(read.status, 200);
    assert.ok(!JSON.stringify(read.body).includes(f.image.hash));
  });
}
