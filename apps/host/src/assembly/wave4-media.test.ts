import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import syncFs, { realpathSync } from 'node:fs';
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
import { withProfileWallpaperLock } from '../../../desktop/src/main/companionWallpaperCommandsCore.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { batchOneSources } from './wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { hostAssemblySources } from './wiring/index.js';
import { COMPANION_WALLPAPERS_CHANGED_CHANNEL } from '../../../desktop/src/shared/companionWallpapers.js';

const report = 'cindy-media:report-draft-urls';
const scan = 'cindy-media:storage-scan';
const entries = HOST_IPC_FAMILIES['wave4-media'];

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-media-')));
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
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'media-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  const eventHub = createEventHub();
  const services = {
    eventHub, account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, registerWave4Media: owners.registerMedia,
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
  };
  const batch = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0],
    { current } as Parameters<typeof batchOneSources>[1]);
  const source = batch.wallpaper!.source;
  assert.equal(source.mode, 'host');
  source.guardedFetch = async () => assert.fail('unexpected external network');
  (await owners.beginStartup())({ current, batch, rotate: async () => assert.fail(), im: { official: () => null } });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-media')!;
  const bindings = assembleHostFamilies([family], ctx)[family.family];
  const route = createHostIpcRoute({
    instanceId: 'media-host', entries, bindings, assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending,
  });

  const token = randomUUID();
  const control = 'internal:document-lifetime';
  const transport = { remote: false, abort: false, writes: 0 };
  const server = createHostServer({ instanceId: 'media-host', token, events: eventHub,
    requiresNativeOwnerEvent,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      if (request.channel === patch) transport.writes++;
      const invoke = () => route.handle(transport.abort ? { ...request, signal: AbortSignal.abort() } : request);
      const response = await (transport.remote
        ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: request.channel }, invoke) : invoke());
      if (!response.prepareReply || request.channel === control) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await state.beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  async function observe(options: {
    owner?: { dataOwnerId: string | null; ownerGeneration: number };
    native?: boolean;
    connection?: string;
  } = {}) {
    const stamp = options.owner ?? owner;
    const native = options.native !== false;
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + token,
      ...(native ? { 'x-cindy-host-instance': 'media-host' } : { origin: url }),
      ...(options.connection ? { 'x-cindy-model-connection': options.connection } : {}),
      ...(native ? {
        'x-cindy-host-owner': stamp.dataOwnerId ?? '',
        'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
      } : {}),
    };
    const events: Array<Record<string, unknown>> = [];
    const waiters = new Set<() => void>();
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent(event) {
        if (event && typeof event === 'object') {
          events.push(event as Record<string, unknown>);
          for (const wake of waiters) wake();
        }
      },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const pushes = () => events.filter(
      item => item.type === 'plugin_push' && item.channel === COMPANION_WALLPAPERS_CHANGED_CHANNEL,
    );
    const waitPush = (count: number) => new Promise<Array<Record<string, unknown>>>(resolve => {
      if (pushes().length >= count) { resolve(pushes()); return; }
      const check = () => {
        if (pushes().length >= count) {
          waiters.delete(check);
          resolve(pushes());
        }
      };
      waiters.add(check);
    });
    const waitEvent = (match: (item: Record<string, unknown>) => boolean) => new Promise<Record<string, unknown>>(resolve => {
      const existing = events.find(match);
      if (existing) { resolve(existing); return; }
      const check = () => {
        const found = events.find(match);
        if (found) {
          waiters.delete(check);
          resolve(found);
        }
      };
      waiters.add(check);
    });
    return { events, pushes, waitPush, waitEvent, close: () => stream.stop(), headers };
  }
  async function open() {
    const doc = randomUUID();
    const connection = randomUUID();
    const watched = await observe({ connection });
    const headers = { ...watched.headers };
    const post = async (channel: string, body: object, native = true) => {
      const entry = entries.find(item => item.channel === channel);
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
          ...(!native && { origin: 'https://example.invalid' }), ...(entry && { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) }) },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, body: await response.json() };
    };
    const opened = await post(control, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      invoke: (name: string, ...args: unknown[]) => post(name, { args, documentTicket: ticket }),
      noStream: () => { headers['x-cindy-model-connection'] = randomUUID(); },
      send: (urls: string[], native = true) => post(report, { args: [urls], documentTicket: ticket }, native),
      read: (draftUrls: string[] = []) => post(scan, { args: [{ draftUrls }], documentTicket: ticket }),
      retire: () => post(control, { operation: 'retire', ticket }),
      close: watched.close,
      events: watched.events,
      pushes: watched.pushes,
      waitPush: watched.waitPush,
    };
  }
  const hold = () => { state.held = true; ++state.generation; };
  return { image, raw, state, open, observe, hold, profile, owner, eventHub, release: occupancy.release,
    switchOwner, transport, owners, settings: path.join(profile, 'companion-wallpapers.json') };
}

async function scanFixture(t: TestContext) {
  const f = await fixture(t);
  f.raw.exec(`
    CREATE TABLE sessions(title TEXT NOT NULL, summary TEXT);
    CREATE TABLE messages(content TEXT NOT NULL, agent_meta TEXT);
    CREATE TABLE bot_group_messages(content TEXT DEFAULT '', files_json TEXT DEFAULT '[]', attachments_json TEXT DEFAULT '[]');
    CREATE TABLE bot_group_plans(request_text TEXT DEFAULT '', attachments_json TEXT DEFAULT '[]');
  `);
  return f;
}

test('two native connections share protection until the last draft retires and no scan removes bytes', async t => {
  const f = await scanFixture(t);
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
  f.raw.prepare('INSERT INTO bot_group_plans(attachments_json) VALUES (?)').run(JSON.stringify([{ mediaUrl: url }]));
  await check(1);
  f.raw.exec('DELETE FROM bot_group_plans');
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
  const f = await scanFixture(t);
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
  const f = await scanFixture(t);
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
    const f = await scanFixture(t);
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

const patch = 'companion-wallpapers:set-patch';
const value = { wallpaperId: 'cindy-studio' };

test('the original wallpaper writer changes the shared profile for both documents', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const file = path.join(f.profile, 'appearance-settings.json');
  await fs.writeFile(file, JSON.stringify({ wallpaperId: 'custom', uiSize: 15 }));
  const removed = await a.invoke('appearance-settings:remove-wallpaper');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.result.wallpaperId, 'none');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).wallpaperId, 'none');
  const buddy = () => fs.readFile(f.settings, 'utf8').then(data => JSON.parse(data).entries);
  const saved = await a.invoke(patch, 'buddy', value);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.result.buddy.wallpaperId, value.wallpaperId);
  assert.deepEqual(await buddy(), saved.body.result);
  assert.deepEqual((await b.invoke('companion-wallpapers:reset', 'buddy')).body.result, {});
  await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });
  await fs.writeFile(f.settings, JSON.stringify({ entries: { buddy: {
    wallpaperId: 'custom', customWallpaperUrl: hostBlobStore.blobUrl('a'.repeat(64), '.webp', 'client-wallpaper'),
  } } }));
  assert.deepEqual((await a.invoke('companion-wallpapers:remove-wallpaper', 'buddy')).body.result, {});
  await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });
  assert.equal((await b.invoke(patch, 'buddy', value)).status, 200);
  assert.equal((await a.invoke('companion-wallpapers:delete-entry', 'buddy')).status, 200);
  await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });
});

test('no stream, remote controller, hold, aborted request and retired window cannot write the profile', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const denied = async (page: typeof a) => {
    assert.notEqual((await page.invoke(patch, 'buddy', value)).status, 200);
    await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });
  };
  a.noStream();
  await denied(a);
  f.transport.remote = true;
  await denied(b);
  assert.notEqual((await b.send([f.image.url])).status, 200);
  f.transport.remote = false;
  f.hold();
  await denied(b);
  f.state.held = false;
  f.transport.abort = true;
  await denied(b);
  f.transport.abort = false;
  await b.retire();
  await denied(b);
});

test('a queued patch cannot cross a hold cycle at the physical wallpaper lock', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const started = Promise.withResolvers<void>();
  let pending!: ReturnType<typeof a.invoke>;
  await withProfileWallpaperLock(f.profile, async () => {
    f.state.writing = started.resolve;
    pending = a.invoke(patch, 'buddy', value);
    await started.promise;
    f.hold();
    f.state.held = false;
  });
  assert.notEqual((await pending).status, 200);
  await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });
});

for (const boundary of ['hold', 'navigation', 'owner generation', 'release', 'retirement']) {
  test('a committed wallpaper patch is sent once and checked before delivery across ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.open();
    let committed = false;
    f.state.beforeSend = async () => {
      committed = true;
      if (boundary === 'hold') f.hold();
      if (boundary === 'navigation') await a.retire();
      if (boundary === 'owner generation') {
        f.switchOwner('synthetic-b');
        f.switchOwner('synthetic-a');
      }
      if (boundary === 'release') f.release();
      if (boundary === 'retirement') await f.owners.retire();
    };
    const result = await a.invoke(patch, 'buddy', value);
    assert.ok(committed);
    assert.equal(f.transport.writes, 1);
    assert.equal(JSON.parse(await fs.readFile(f.settings, 'utf8')).entries.buddy.wallpaperId, value.wallpaperId);
    if (boundary === 'hold') {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.result.buddy.wallpaperId, value.wallpaperId);
    } else {
      assert.notEqual(result.status, 200);
      assert.equal(result.body.result, undefined);
    }
  });
}

test('companion wallpaper mutations broadcast the full map to same-owner windows and isolate other accounts, old generations, web and closed streams', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  const closed = await f.open();
  const otherAccount = await f.observe({ owner: { dataOwnerId: 'synthetic-b', ownerGeneration: f.owner.ownerGeneration } });
  const staleGeneration = await f.observe({ owner: { dataOwnerId: f.owner.dataOwnerId, ownerGeneration: f.owner.ownerGeneration - 1 } });
  const webClient = await f.observe({ native: false });

  assert.equal((await closed.retire()).status, 200);
  closed.close();

  const savedA = await a.invoke(patch, 'buddy-a', { wallpaperId: 'cindy-studio' });
  assert.equal(savedA.status, 200, JSON.stringify(savedA.body));
  const savedB = await a.invoke(patch, 'buddy-b', { wallpaperId: 'dune-dawn' });
  assert.equal(savedB.status, 200, JSON.stringify(savedB.body));

  const resetA = await b.invoke('companion-wallpapers:reset', 'buddy-a');
  assert.equal(resetA.status, 200, JSON.stringify(resetA.body));
  assert.deepEqual(Object.keys(resetA.body.result), ['buddy-b']);

  const customUrl = hostBlobStore.blobUrl('b'.repeat(64), '.webp', 'client-wallpaper');
  await fs.writeFile(f.settings, JSON.stringify({
    entries: {
      'buddy-a': { wallpaperId: 'custom', customWallpaperUrl: customUrl },
      'buddy-b': { wallpaperId: 'dune-dawn' },
      'buddy-c': { wallpaperId: 'cindy-studio' },
    },
  }));
  const removedA = await a.invoke('companion-wallpapers:remove-wallpaper', 'buddy-a');
  assert.equal(removedA.status, 200, JSON.stringify(removedA.body));
  assert.deepEqual(Object.keys(removedA.body.result).sort(), ['buddy-b', 'buddy-c']);

  const deletedB = await a.invoke('companion-wallpapers:delete-entry', 'buddy-b');
  assert.equal(deletedB.status, 200, JSON.stringify(deletedB.body));
  assert.equal(deletedB.body.result, undefined);

  const deletedC = await b.invoke('companion-wallpapers:delete-entry', 'buddy-c');
  assert.equal(deletedC.status, 200, JSON.stringify(deletedC.body));
  assert.equal(deletedC.body.result, undefined);
  await assert.rejects(fs.stat(f.settings), { code: 'ENOENT' });

  const [pushesA, pushesB] = await Promise.all([a.waitPush(6), b.waitPush(6)]);
  assert.equal(pushesA.length, 6);
  assert.equal(pushesB.length, 6);
  for (const list of [pushesA, pushesB]) {
    assert.deepEqual(list.map(item => Object.keys(item.payload as Record<string, unknown>).sort()), [
      ['buddy-a'],
      ['buddy-a', 'buddy-b'],
      ['buddy-b'],
      ['buddy-b', 'buddy-c'],
      ['buddy-c'],
      [],
    ]);
    assert.equal((list[4].payload as Record<string, { wallpaperId?: string }>)['buddy-c']?.wallpaperId, 'cindy-studio');
    assert.deepEqual(list[5].payload, {});
    for (const item of list) assert.deepEqual(item.ownerStamp, f.owner);
  }

  f.eventHub.publish({ type: 'settings_changed', domain: 'layout', value: { sentinel: true } });
  await webClient.waitEvent(item => item.type === 'settings_changed' && item.domain === 'layout');
  assert.equal(closed.pushes().length, 0);
  assert.equal(otherAccount.pushes().length, 0);
  assert.equal(staleGeneration.pushes().length, 0);
  assert.equal(webClient.pushes().length, 0);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});

test('delete-entry delivers the committed map across a post-commit hold and suppresses broadcast when authority is lost before publish', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  assert.equal((await a.invoke(patch, 'buddy-a', value)).status, 200);
  assert.equal((await a.invoke(patch, 'buddy-b', { wallpaperId: 'dune-dawn' })).status, 200);
  await Promise.all([a.waitPush(2), b.waitPush(2)]);

  f.state.beforeSend = async () => f.hold();
  const deleted = await a.invoke('companion-wallpapers:delete-entry', 'buddy-a');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.result, undefined);
  assert.equal(f.state.held, true);
  const pushesB = await b.waitPush(3);
  assert.deepEqual(Object.keys(pushesB[2].payload as Record<string, unknown>), ['buddy-b']);

  f.state.beforeSend = async () => {};
  f.state.held = false;
  const started = Promise.withResolvers<void>();
  let pending!: ReturnType<typeof a.invoke>;
  await withProfileWallpaperLock(f.profile, async () => {
    f.state.writing = started.resolve;
    pending = a.invoke('companion-wallpapers:delete-entry', 'buddy-b');
    await started.promise;
    f.switchOwner('synthetic-b');
  });
  assert.notEqual((await pending).status, 200);
  assert.equal(b.pushes().length, 3);
  assert.equal(JSON.parse(await fs.readFile(f.settings, 'utf8')).entries['buddy-b'].wallpaperId, 'dune-dawn');
});

test('delete-entry broadcasts the committed snapshot even when reopening the file would fail', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  await fs.writeFile(f.settings, JSON.stringify({ entries: { removed: value, kept: value } }));
  const { renameSync, openSync } = syncFs;
  let committed = false, reopens = 0;
  t.mock.method(syncFs, 'renameSync', (...args: Parameters<typeof renameSync>) => {
    renameSync(...args);
    if (args[1] === f.settings) committed = true;
  });
  t.mock.method(syncFs, 'openSync', (...args: Parameters<typeof openSync>) => {
    if (committed && args[0] === f.settings) {
      reopens++;
      throw Object.assign(new Error('settings busy after rename'), { code: 'EBUSY' });
    }
    return openSync(...args);
  });
  const deleted = await a.invoke('companion-wallpapers:delete-entry', 'removed');
  assert.ok(committed);
  const { entries } = JSON.parse(await fs.readFile(f.settings, 'utf8'));
  assert.deepEqual(Object.keys(entries), ['kept']);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.result, undefined);
  assert.equal(reopens, 0);
  for (const page of [a, b]) assert.deepEqual((await page.waitPush(1))[0].payload, entries);
});

test('delete-entry rejects a failed publication without emitting a deletion to either window', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  const original = JSON.stringify({ entries: { kept: value, other: value } });
  await fs.writeFile(f.settings, original);
  const { renameSync } = syncFs;
  const fault = t.mock.method(syncFs, 'renameSync', (...args: Parameters<typeof renameSync>) => {
    if (args[1] === f.settings) throw Object.assign(new Error('publication failed'), { code: 'EIO' });
    return renameSync(...args);
  });
  const denied = await a.invoke('companion-wallpapers:delete-entry', 'kept');
  fault.mock.restore();
  assert.notEqual(denied.status, 200);
  assert.equal(await fs.readFile(f.settings, 'utf8'), original);
  const next = await b.invoke(patch, 'next', value);
  assert.equal(next.status, 200);
  for (const page of [a, b]) assert.deepEqual((await page.waitPush(1))[0].payload, next.body.result);
});
