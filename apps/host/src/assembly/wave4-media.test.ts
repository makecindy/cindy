import { EventEmitter } from 'node:events';
import { createBotGroupAttachmentStoreCore } from '../../../desktop/src/main/maker-ipc/botGroupAttachmentsCore.js';
import { createBotGroupOutboxStorage } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import { chatSendJournal } from '../../../desktop/src/main/maker-ipc/chatSendJournal.js';
import { ownerDatabasePath } from '../profile-path.mjs';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { createAttachmentSelection } from '../../../desktop/src/preload/attachmentSelectionCore.js';
import { attachmentTransferFile, forwardAttachment, type AttachmentTransfer } from '../../../desktop/src/main/cindy-media/attachmentTransferCore.js';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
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
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { mutateHostComposerDraft, resetHostComposerDraftsCacheForTest } from '../agent/composer-drafts.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { withProfileWallpaperLock } from '../../../desktop/src/main/companionWallpaperCommandsCore.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { drainReceiptBytes, type DrainRequest } from '../../../desktop/src/main/device-link/mediaWindowDrainCore.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createAttachmentCleanup } from '../agent/wave4/attachmentCleanupCore.js';
import { pinDirectory } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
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
const cleanup = 'cindy-media:storage-cleanup';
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
  const state = { held: false, generation: 0, cutover: true, pending: false, roster: false, windows: 0,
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
  const raw = new Database(ownerDatabasePath(profile, owner.dataOwnerId!));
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
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered: (registration, endorsement) => {
      owners.registerSessionWindow(registration, { role: endorsement.windowRole });
    },
  }));
  const eventHub = createEventHub();
  const services = {
    eventHub, account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, registerWave4Media: owners.registerMedia,
    get targetedConfirmations() { return state.roster ? confirmations : null; },
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable,
    inputQueue: { profileHoldGeneration, mediaProtection: () => ({ revision: 0, pending: 0, failed: false, texts: [] }) },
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
  const keys = generateKeyPairSync('ed25519');
  const platformClient = {
    async captureMediaClient() {
      return {
        channel: randomUUID(), sequence: 1, check() {},
        reserveHold(release: () => Promise<void>) {
          return async () => { await release(); };
        },
      };
    },
    async call(input: unknown) {
      const request = input as DrainRequest;
      if (request.method === 'media.drain') return sign(null, drainReceiptBytes(request), keys.privateKey).toString('base64url');
      throw new Error('unexpected platform call');
    },
  };
  const server = createHostServer({ instanceId: 'media-host', token, events: eventHub,
    requiresNativeOwnerEvent, nativeWindowPublicKey: keys.publicKey, platformClient: () => platformClient,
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
    let challenge: string | null = null;
    const stream = startHostEventStream({ confirmations: true,
      async open(query, signal) {
        const response = await fetch(url + '/events' + query, { headers, signal });
        challenge = response.headers.get('x-cindy-window-challenge');
        return response;
      },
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
    return { events, pushes, waitPush, waitEvent, close: () => stream.stop(), headers, challenge: () => challenge };
  }
  async function open(options: { bound?: boolean } = {}) {
    const time = Date.now().toString(16).padStart(12, '0');
    const doc = time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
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
    const born = Date.now();
    const role = state.windows++ ? 'secondary' as const : 'main' as const;
    const windowBinding = options.bound ? (() => {
      const challenge = watched.challenge();
      assert.ok(challenge);
      const message = ['cindy-window-open', 1, 2, 'media-host', connection, challenge, 1, doc, born,
        owner.dataOwnerId, owner.ownerGeneration, role];
      return { version: 1, streamId: connection, connectionGeneration: 1, documentId: doc, ownerStamp: owner, windowRole: role,
        proof: sign(null, Buffer.from(JSON.stringify(message)), keys.privateKey).toString('base64url') };
    })() : undefined;
    const opened = await post(control, { operation: 'open', born, ...(windowBinding && { windowBinding }) });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result;
    return {
      doc,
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
  return { image, raw, database, state, open, observe, hold, profile, owner, eventHub, release: occupancy.release,
    authority, lease, switchOwner, transport, owners, settings: path.join(profile, 'companion-wallpapers.json') };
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

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const clipboard = 'image-cache:from-buffer';
const fromPath = 'image-cache:from-path';
const stage = 'chat-attachment:stage';
const pasted = { sessionId: 'session', buffer: png, mimeType: 'image/png' };

async function attachmentFixture(t: TestContext) {
  const f = await fixture(t);
  const a = await f.open();
  const root = path.dirname(f.profile);
  const source = path.join(root, 'sample.png');
  const script = path.join(root, 'sample.cmd');
  await fs.writeFile(source, png);
  await fs.writeFile(script, 'synthetic');
  const handover = path.join(f.profile, 'media-handover');
  const selection = createAttachmentSelection(file => path.join(root, file.name));
  const controller = new AbortController();
  const document = { id: a.doc, signal: controller.signal };
  async function select(file: string) {
    const name = path.basename(file);
    const item = new File([new Uint8Array(await fs.readFile(file))], name);
    assert.equal(selection.remember(item), file);
    return selection.consume(file, name, file === script ? undefined : 'session');
  }
  async function forward(channel: string, input: unknown,
    invoke = (transfer: AttachmentTransfer) => a.invoke(channel, transfer)) {
    return await forwardAttachment(channel, [input], {
      profileDir: f.profile, document, readOwner: getActiveDataOwnerPushStamp, invoke,
    }) as Awaited<ReturnType<typeof a.invoke>>;
  }
  const count = () => f.raw.prepare('SELECT count(*) FROM media_blobs').pluck().get();
  return { ...f, a, root, source, script, select, selection, forward, handover, controller, count };
}

test('attachment ingress transfers selected bytes and deduplicates simultaneous path and buffer publication', async t => {
  const f = await attachmentFixture(t);
  const selected = await f.select(f.source);
  const [fromFile, fromPaste] = await Promise.all([f.forward(fromPath, selected), f.forward(clipboard, pasted)]);
  const hash = createHash('sha256').update(png).digest('hex');
  for (const response of [fromFile, fromPaste]) {
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result, { url: 'cindy-media://blobs/' + hash + '.png', filename: hash + '.png' });
    assert.deepEqual(await fs.readFile(hostBlobStore.resolveSafe(response.body.result.url).absPath), png);
  }
  assert.equal(f.count(), 2);
  assert.deepEqual(await fs.readdir(f.handover), []);
  await assert.rejects(f.selection.consume(f.source, 'sample.png'));
  await assert.rejects(f.forward(fromPath, { sourcePath: f.source, originalName: 'sample.png', sessionId: 'session' }));
  assert.notEqual((await f.a.invoke(fromPath, { sourcePath: f.source })).status, 200);
});

test('attachment ingress writes an inert staged copy under the owner and cleans the exclusive handover', async t => {
  const f = await attachmentFixture(t);
  const input = await f.select(f.script);
  const mark = Symbol.for('cindy.testSlowFs');
  const delay = Reflect.get(globalThis, mark);
  const samples: number[] = [];
  const open = fs.open;
  if (delay) t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.bin.part')) {
      const write = handle.writeFile;
      assert.ok(Reflect.has(write, mark));
      t.mock.method(handle, 'writeFile', async (...call: Parameters<typeof write>) => {
        const started = performance.now();
        await write.apply(handle, call);
        samples.push(performance.now() - started);
      });
    }
    return handle;
  });
  const result = await f.forward(stage, input);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const file = result.body.result.path;
  assert.ok(file.startsWith(path.join(f.profile, 'chat-attachment-cache') + path.sep));
  assert.ok(file.endsWith('-sample.cmd.bin'));
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  assert.deepEqual(await fs.readdir(f.handover), []);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(delay && samples.length === 1 && samples[0] > 0);
    t.diagnostic('stage seed=' + delay.seed + ' pid=' + process.pid + ' ms=' + samples[0].toFixed(3));
  }
});

test('attachment ingress rejects forged, misdirected, missing, aborted and modified transfers', async t => {
  const f = await attachmentFixture(t);
  const b = await f.open();
  const a = f.a;
  const result = await f.forward(fromPath, await f.select(f.source), async transfer => {
    for (const request of [
      b.invoke(fromPath, transfer), b.invoke(fromPath, { ...transfer, documentId: b.doc }), a.invoke(clipboard, transfer),
      a.invoke(fromPath, { ...transfer, name: '../file.png' }),
      a.invoke(fromPath, { ...transfer, transferId: '../sample.png' }),
      a.invoke(fromPath, { ...transfer, owner: { ...f.owner, ownerGeneration: f.owner.ownerGeneration + 1 } }),
    ]) assert.notEqual((await request).status, 200);
    f.transport.remote = true;
    assert.notEqual((await a.invoke(fromPath, transfer)).status, 200);
    f.transport.remote = false;
    f.transport.abort = true;
    assert.notEqual((await a.invoke(fromPath, transfer)).status, 200);
    f.transport.abort = false;
    await fs.writeFile(path.join(f.handover, attachmentTransferFile(transfer)), Buffer.from('changed'));
    return a.invoke(fromPath, transfer);
  });
  assert.notEqual(result.status, 200);
  assert.equal(f.count(), 1);
  assert.deepEqual(await fs.readdir(f.handover), []);
  assert.notEqual((await f.forward(clipboard, { ...pasted, mimeType: 'image/jpeg' })).status, 200);
  await assert.rejects(f.forward(clipboard, { ...pasted, transferId: randomUUID() }));
  a.noStream();
  assert.notEqual((await f.forward(clipboard, pasted)).status, 200);
  assert.equal(f.count(), 1);
});

test('attachment ingress refuses a hold cycle while waiting for the publication lock', async t => {
  const f = await attachmentFixture(t);
  const started = Promise.withResolvers<void>();
  let result!: ReturnType<typeof f.forward>;
  await createMediaPublicationLock(() => f.profile).withRootLock(async () => {
    f.state.writing = started.resolve;
    result = f.forward(clipboard, pasted);
    await started.promise;
    f.hold();
    f.state.held = false;
  });
  assert.notEqual((await result).status, 200);
  assert.equal(f.count(), 1);
  assert.deepEqual(await fs.readdir(f.handover), []);
});

for (const boundary of ['hold', 'retire', 'release', 'account', 'abort'] as const) {
  test('attachment ingress checks committed replies at ' + boundary, async t => {
    const f = await attachmentFixture(t);
    f.state.beforeSend = async () => {
      f.state.beforeSend = async () => {};
      assert.equal(f.count(), 2);
      if (boundary === 'hold') f.hold();
      if (boundary === 'retire') await f.a.retire();
      if (boundary === 'release') await f.release();
      if (boundary === 'account') f.switchOwner('synthetic-b');
      if (boundary === 'abort') f.controller.abort();
    };
    const result = f.forward(clipboard, pasted);
    if (boundary === 'account' || boundary === 'abort') await assert.rejects(result);
    else assert.equal((await result).status === 200, boundary === 'hold');
    assert.equal(f.count(), 2);
    assert.deepEqual(await fs.readdir(f.handover), []);
  });
}

const discardStage = 'chat-attachment:cleanup';
const discardFiles = 'image-cache:cleanup-files';
const discardSession = 'image-cache:cleanup-session';

async function cleanupFixture(t: TestContext) {
  const f = await attachmentFixture(t);
  const store = createImageCacheStore(() => f.profile);
  const queue = ownerScopedPath(f.profile, f.owner.dataOwnerId!, 'desktop-remote-outbox.json');
  await fs.mkdir(path.dirname(queue), { recursive: true });
  const saveQueue = (records: unknown[] = []) => fs.writeFile(queue, JSON.stringify({ version: 1, nextSeq: 2, records }));
  await saveQueue();
  f.raw.exec("CREATE TABLE messages(content TEXT, agent_meta TEXT); CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('session')");
  f.raw.exec("CREATE TABLE bot_group_messages(attachments_json TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]');" +
    'CREATE TABLE bot_group_plans(attachments_json TEXT NOT NULL)');
  assert.equal((await f.a.send([])).status, 200);
  const image = async (lifecycle: 'draft' | 'committed' = 'draft') => {
    const item = await store.writeBuffer({ ...pasted, lifecycle });
    return { ...item, file: store.resolveSafe(item.url).absPath };
  };
  const staged = async () => {
    const result = await f.forward(stage, await f.select(f.script));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.result.success, true);
    return String(result.body.result.path);
  };
  return { ...f, imageUrl: f.image.url, store, queue, saveQueue, image, staged };
}

test('attachment cleanup binds staged receipts, refuses another window and protects its live draft', async t => {
  const f = await cleanupFixture(t);
  const file = await f.staged();
  const b = await f.open();
  const clean = () => f.a.invoke(discardStage, [file]);
  assert.notEqual((await clean()).status, 200);
  assert.equal((await b.send([])).status, 200);
  assert.equal((await b.invoke(discardStage, [file])).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  assert.equal((await b.send([file])).status, 200);
  assert.equal((await clean()).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  await b.retire();
  const removed = await clean();
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(syncFs.existsSync(file), false);
  assert.equal(await fs.readFile(f.script, 'utf8'), 'synthetic');
});

test('attachment cleanup refuses replacement, missing sender ledger and corrupt queue inventory', async t => {
  const f = await cleanupFixture(t);
  const file = await f.staged();
  const clean = () => f.a.invoke(discardStage, [file]);
  await fs.unlink(f.queue);
  assert.notEqual((await clean()).status, 200);
  await fs.writeFile(f.queue, '{');
  assert.notEqual((await clean()).status, 200);
  await f.saveQueue();
  f.raw.exec("INSERT INTO agent_input_queue_snapshots VALUES('s','{}',0)");
  assert.notEqual((await clean()).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  f.raw.exec('DELETE FROM agent_input_queue_snapshots');
  await fs.rename(file, file + '.old');
  await fs.writeFile(file, 'successor');
  assert.notEqual((await clean()).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'successor');
});

test('attachment cleanup checks outbox, saved drafts and persisted message before deleting a staged file', async t => {
  const f = await cleanupFixture(t);
  const file = await f.staged();
  const clean = () => f.a.invoke(discardStage, [file]);
  const record = { kind: 'message', sessionId: 'session', deviceId: 'device', clientId: 'c', createdAt: Date.now(),
    queued: { clientId: 'c', content: '', createdAt: 'now', attachments: [{ id: 'a', name: 'a', category: 'file', path: file }] } };
  await f.saveQueue([record]);
  const queued = await clean();
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  await f.saveQueue();
  const draft = path.join(path.dirname(f.queue), 'composer-drafts.json');
  await fs.writeFile(draft, JSON.stringify({ version: 1, drafts: {
    s: { sessionKey: 's', text: '', updatedAt: 1, revision: 1, attachments: [
      { id: 'a', name: 'a', size: 1, addedAt: 1, category: 'file', stagedPath: file },
    ] },
  } }));
  assert.equal((await clean()).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  await fs.unlink(draft);
  f.raw.prepare('INSERT INTO messages VALUES (?,NULL)').run(JSON.stringify({ path: file }));
  assert.equal((await clean()).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  f.raw.exec('DELETE FROM messages');
  assert.equal((await clean()).status, 200);
  assert.equal(syncFs.existsSync(file), false);
});

test('attachment cleanup removes only unreferenced draft pairs of the original session', async t => {
  const f = await cleanupFixture(t);
  const a = await f.image(), b = await f.image(), c = await f.image('committed');
  const other = await f.open();
  await other.send([a.url]);
  const result = await f.a.invoke(discardFiles, [a.url, b.url, c.url, f.imageUrl, b.file, 'xdt-image://session/../other']);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(syncFs.existsSync(b.file), false);
  assert.equal(syncFs.existsSync(b.file + '.xdt-meta.json'), false);
  assert.deepEqual(await fs.readFile(a.file), png);
  assert.deepEqual(await fs.readFile(c.file), png);
  assert.equal((await f.a.invoke(discardSession, 'session')).status, 200);
  await other.send([]);
  assert.equal((await f.a.invoke(discardSession, 'session')).status, 200);
  assert.deepEqual(await fs.readFile(a.file), png);
  assert.deepEqual(await fs.readFile(c.file), png);
});

test('attachment cleanup protects an entire session with a queued image and revalidates database ownership', async t => {
  const f = await cleanupFixture(t);
  const a = await f.image(), b = await f.image();
  const clean = () => f.a.invoke(discardSession, 'session');
  f.raw.prepare('INSERT INTO agent_input_queue_snapshots VALUES(?,?,0)').run('session', JSON.stringify([{ url: a.url }]));
  assert.equal((await clean()).status, 200);
  for (const file of [a.file, b.file]) assert.deepEqual(await fs.readFile(file), png);
  f.raw.exec('DELETE FROM agent_input_queue_snapshots; DELETE FROM sessions');
  assert.notEqual((await clean()).status, 200);
  f.raw.exec("INSERT INTO sessions VALUES('session')");
  const otherDb = ownerDatabasePath(f.profile, 'other');
  await fs.writeFile(otherDb, 'unknown');
  assert.notEqual((await clean()).status, 200);
  await fs.unlink(otherDb);
  const extra = path.join(path.dirname(b.file), 'other-file');
  await fs.writeFile(extra, 'other');
  assert.notEqual((await clean()).status, 200);
  assert.equal(await fs.readFile(extra, 'utf8'), 'other');
  await fs.unlink(extra);
  for (const file of [a.file, b.file]) assert.deepEqual(await fs.readFile(file), png);
  f.state.beforeSend = async () => { f.hold(); };
  const result = await clean();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(syncFs.existsSync(f.store.getSessionDir('session')), false);
});

test('attachment cleanup refuses a stale account, missing metadata or an incomplete window report', async t => {
  const f = await cleanupFixture(t);
  const a = await f.image();
  const clean = () => f.a.invoke(discardFiles, [a.url]);
  await f.a.send(['attachment-inventory:incomplete']);
  assert.notEqual((await clean()).status, 200);
  await f.a.send([]);
  await fs.unlink(a.file + '.xdt-meta.json');
  assert.notEqual((await clean()).status, 200);
  f.switchOwner('synthetic-b');
  assert.notEqual((await clean()).status, 200);
  assert.deepEqual(await fs.readFile(a.file), png);
});

test('attachment cleanup serializes with publication and refuses a hold generation change', async t => {
  const f = await cleanupFixture(t);
  const staged = await f.staged();
  const ready = Promise.withResolvers<void>();
  let request!: ReturnType<typeof f.a.invoke>;
  await createMediaPublicationLock(() => f.profile).withRootLock(async () => {
    f.state.writing = ready.resolve;
    request = f.a.invoke(discardStage, [staged]);
    await ready.promise;
    f.hold();
    f.state.held = false;
  });
  assert.notEqual((await request).status, 200);
  assert.equal(await fs.readFile(staged, 'utf8'), 'synthetic');
});

test('attachment ingress consumes only the original selection and invalidates a pending read on owner change', async () => {
  let now = 1;
  const file = new File(['data'], 'sample.png');
  const selection = createAttachmentSelection(() => 'original', () => now);
  const path = selection.remember(file);
  await assert.rejects(selection.consume(path, 'forged.png'), /PERMISSION_DENIED/);
  const reading = selection.consume(path, file.name);
  selection.clear();
  await assert.rejects(reading, /PRECONDITION_FAILED/);
  await assert.rejects(selection.consume(path, file.name), /PERMISSION_DENIED/);
  selection.remember(file);
  now += 300_000;
  await assert.rejects(selection.consume(path, file.name), /PERMISSION_DENIED/);
  const unc = createAttachmentSelection(() => '\\\\fixture\\file.png');
  await assert.rejects(unc.consume(unc.remember(file), file.name), /PERMISSION_DENIED/);
});

test('attachment ingress denies a profile source before creating a handover or invoking the host', async t => {
  const f = await attachmentFixture(t);
  const original = await f.select(f.source);
  const selectedPath = path.join(f.profile, original.name);
  await fs.writeFile(selectedPath, png);
  let calls = 0;
  await assert.rejects(f.forward(fromPath, { ...original, selectedPath }, async () => {
    calls++;
    throw new Error('unexpected host dispatch');
  }), /PERMISSION_DENIED/);
  assert.equal(calls, 0);
  assert.equal(syncFs.existsSync(f.handover), false);
  assert.deepEqual(await fs.readFile(selectedPath), png);
});

test('attachment ingress rejects reuse of a still present transfer before the desktop unlinks it', async t => {
  const f = await attachmentFixture(t);
  const result = await f.forward(stage, await f.select(f.script), async transfer => {
    const first = await f.a.invoke(stage, transfer);
    assert.equal(first.status, 200);
    assert.equal(first.body.result.success, true);
    assert.equal((await fs.readdir(f.handover)).length, 1);
    assert.notEqual((await f.a.invoke(stage, transfer)).status, 200);
    return first;
  });
  const file = result.body.result.path;
  assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)]);
  assert.deepEqual(await fs.readdir(f.handover), []);
});

test('attachment ingress withdraws an uncommitted staged copy on hold during the write', async t => {
  const f = await attachmentFixture(t);
  const input = await f.select(f.script);
  let copied = false;
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.bin.part')) {
      const write = handle.writeFile;
      t.mock.method(handle, 'writeFile', async (...call: Parameters<typeof write>) => {
        await write.apply(handle, call);
        copied = true;
        f.hold();
      });
    }
    return handle;
  });
  const response = await f.forward(stage, input);
  assert.ok(copied);
  assert.notEqual(response.body.result?.success, true);
  const root = path.join(f.profile, 'chat-attachment-cache');
  const owner = await fs.readdir(root);
  assert.equal(owner.length, 1);
  assert.deepEqual(await fs.readdir(path.join(root, owner[0])), []);
  assert.deepEqual(await fs.readdir(f.handover), []);
  assert.equal(await fs.readFile(f.script, 'utf8'), 'synthetic');
});

test('attachment cleanup preserves published blobs even without an inventory', async t => {
  const f = await attachmentFixture(t);
  const image = await f.forward(clipboard, pasted);
  const url = image.body.result.url;
  const response = await f.a.invoke(discardFiles, [url]);
  assert.equal(response.status, 200);
  assert.deepEqual(await fs.readFile(hostBlobStore.resolveSafe(url).absPath), png);
  assert.equal(f.count(), 2);
});

test('attachment cleanup refuses malformed queue entries and keeps sessions with missing referenced files', async t => {
  const f = await cleanupFixture(t);
  const item = await f.image();
  f.raw.exec("INSERT INTO agent_input_queue_snapshots VALUES('session','[null]',0)");
  assert.notEqual((await f.a.invoke(discardFiles, [item.url])).status, 200);
  f.raw.exec("DELETE FROM agent_input_queue_snapshots");
  f.raw.prepare('INSERT INTO messages VALUES (?,?)').run('text', JSON.stringify({ url: 'xdt-image://session/absent.png' }));
  assert.equal((await f.a.invoke(discardSession, 'session')).status, 200);
  assert.deepEqual(await fs.readFile(item.file), png);
  f.raw.exec("DELETE FROM messages");
  f.raw.prepare('INSERT INTO messages VALUES (?,NULL)').run(encodeURIComponent(item.url));
  assert.equal((await f.a.invoke(discardFiles, [item.url])).status, 200);
  assert.deepEqual(await fs.readFile(item.file), png);
});

async function groupFixture(t: TestContext, retain = async () => async () => {}) {
  const f = await cleanupFixture(t);
  const file = await f.staged();
  const owner = { dataOwnerId: f.owner.dataOwnerId!, generation: f.owner.ownerGeneration };
  const ownerDir = ownerScopedPath(f.profile, owner.dataOwnerId);
  const root = path.join(ownerDir, 'bot-group-outbox');
  const attachment = { id: 'local', name: 'sample.cmd', category: 'file', path: file, mimeType: 'application/octet-stream' };
  const store = createBotGroupAttachmentStoreCore({
    db: () => f.database, blobStore: hostBlobStore, ownerRoot: () => ownerDir,
  });
  const prepare = () => store.prepare({ groupId: 'g', attachments: [attachment] });
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const createStorage = () => createBotGroupOutboxStorage({
    currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => root,
    retain, release() {}, legacyPolicy: 'preserve',
  });
  const storage = createStorage();
  const command = (args: object) => storage.command(sender, { owner, ...args });
  const entry = {
    input: { groupId: 'g', clientId: 'c', text: 'test', mentions: { all: false, botIds: [] } },
    createdAt: 1, draft: 'test', signature: 'signature', attachmentScope: 'g', after: 0,
    tracked: [], attachments: [], status: 'sending', files: [attachment],
  };
  const enqueue = (files: unknown[] = entry.files) =>
    command({ action: 'enqueue', entry: { ...entry, files }, enqueueOperationId: 'one' });
  const clean = () => f.a.invoke(discardStage, [file]);
  const kept = async () => {
    const response = await clean();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  };
  const removed = async () => {
    const response = await clean();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(syncFs.existsSync(file), false);
  };
  return { ...f, file, attachment, prepare, ownerDir, outboxDir: root, sender, createStorage, enqueue, command, clean, kept, removed };
}

for (const table of ['bot_group_messages', 'bot_group_plans']) {
  test('attachment cleanup preserves group reference in ' + table, async t => {
    const f = await groupFixture(t);
    const result = await f.prepare();
    assert.ok(result.ok);
    assert.equal(result.attachments[0].path, f.file);
    f.raw.prepare('INSERT INTO ' + table + '(attachments_json) VALUES (?)').run(JSON.stringify(result.attachments));
    result.commit();
    await f.kept();
    f.raw.exec('DELETE FROM ' + table);
    await f.removed();
  });
}

test('attachment cleanup preserves group reference in the sending outbox', async t => {
  const f = await groupFixture(t);
  assert.equal((await f.enqueue()).accepted, true);
  const [name] = await fs.readdir(f.outboxDir);
  const row = JSON.parse(await fs.readFile(path.join(f.outboxDir, name), 'utf8'));
  assert.equal(row.files[0].path, f.file);
  assert.equal(row.status, 'sending');
  await f.kept();
  await f.command({ action: 'remove', groupId: 'g', clientId: 'c', entryRevision: row.entryRevision });
  await f.removed();
});

test('attachment cleanup keeps a group preparation until discarded without publishing it', async t => {
  const f = await groupFixture(t);
  const result = await f.prepare();
  assert.ok(result.ok);
  try { await f.kept(); } finally { await result.discard(); }
  await f.removed();
});

test('attachment cleanup protects an enqueue awaiting retention before its first file publication', async t => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await groupFixture(t, async () => {
    entered.resolve();
    await resume.promise;
    return async () => {};
  });
  const pending = f.enqueue();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('enqueue did not retain'))]);
    assert.equal(syncFs.existsSync(f.outboxDir), false);
    await f.kept();
  } finally {
    resume.resolve();
    await pending;
  }
  await f.kept();
});

test('attachment cleanup protects prepared-only media through failure, restart and retry', async t => {
  const f = await groupFixture(t);
  await f.enqueue([]);
  const id = { groupId: 'g', clientId: 'c' };
  const { execution } = await f.command({ action: 'claim', ...id });
  assert.ok(execution);
  await f.command({ action: 'prepared', execution, prepared: [f.attachment], attachments: [] });
  await f.kept();
  await f.command({ action: 'fail', execution, errorKey: 'network', retryable: true });
  await f.kept();
  const restarted = f.createStorage();
  const owner = execution.owner;
  const snapshot = await restarted.command(f.sender, { owner, action: 'snapshot' });
  const row = snapshot.entries[0];
  assert.equal(row.status, 'failed');
  assert.deepEqual(row.prepared, [f.attachment]);
  const retry = await restarted.command(f.sender, { owner, action: 'retry', ...id, entryRevision: row.entryRevision });
  assert.equal(retry.entry?.status, 'sending');
  await f.kept();
});

test('attachment cleanup keeps a recoverable group backup and refuses a corrupt or replaced inventory', async t => {
  const f = await groupFixture(t);
  await f.enqueue([]);
  const [name] = await fs.readdir(f.outboxDir);
  const file = path.join(f.outboxDir, name);
  const row = JSON.parse(await fs.readFile(file, 'utf8'));
  const backup = file + '.bak';
  const body = JSON.stringify({ ...row, prepared: [f.attachment] });
  await fs.writeFile(backup, body);
  await f.kept();
  await fs.writeFile(backup, '{');
  assert.notEqual((await f.clean()).status, 200);
  assert.equal(await fs.readFile(backup, 'utf8'), '{');
  await fs.unlink(backup);
  f.raw.function('publish_backup', () => {
    syncFs.writeFileSync(backup, body);
    return '[]';
  });
  f.raw.exec("DROP TABLE bot_group_plans; CREATE VIEW bot_group_plans AS SELECT publish_backup() AS attachments_json");
  assert.notEqual((await f.clean()).status, 200);
  assert.equal(await fs.readFile(backup, 'utf8'), body);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'synthetic');
});

test('attachment cleanup protects send journal intent until a durable receipt supersedes it', async t => {
  const f = await groupFixture(t);
  const journal = chatSendJournal('synthetic', () => true);
  journal.save('key', 'signature', { attachments: [f.attachment] }, 'g');
  assert.ok(syncFs.existsSync(path.join(f.ownerDir, 'chat-send-journal')));
  await f.kept();
  journal.confirm('key', 'signature', 'message');
  const mark = Symbol.for('cindy.testSlowFs');
  const delay = Reflect.get(globalThis, mark);
  const unlink = syncFs.unlinkSync;
  const elapsed: number[] = [];
  if (delay) t.mock.method(syncFs, 'unlinkSync', (target: syncFs.PathLike) => {
    const start = performance.now();
    unlink(target);
    if (path.basename(String(target)) === path.basename(f.file)) elapsed.push(performance.now() - start);
  });
  await f.removed();
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(delay && Reflect.has(unlink, mark) && elapsed.length === 1 && elapsed[0] > 0);
    t.diagnostic('discard seed=' + delay.seed + ' pid=' + process.pid + ' ms=' + elapsed[0].toFixed(3));
  }
});

test('attachment cleanup protects legacy group files and refuses incomplete group SQL', async t => {
  const f = await groupFixture(t);
  f.raw.prepare("INSERT INTO bot_group_messages VALUES ('[]',?)").run(JSON.stringify([f.file]));
  await f.kept();
  f.raw.exec("DELETE FROM bot_group_messages; INSERT INTO bot_group_plans VALUES ('[null]')");
  assert.notEqual((await f.clean()).status, 200);
  f.raw.exec('DROP TABLE bot_group_plans');
  assert.notEqual((await f.clean()).status, 200);
  assert.equal(await fs.readFile(f.file, 'utf8'), 'synthetic');
});

test('attachment cleanup keeps references still present in a live storage snapshot after file replacement', async t => {
  const f = await groupFixture(t);
  await f.enqueue();
  const [name] = await fs.readdir(f.outboxDir);
  await fs.writeFile(path.join(f.outboxDir, name), 'null');
  await f.kept();
  assert.deepEqual((await f.command({ action: 'snapshot' })).entries[0].files, [f.attachment]);
});

test('attachment cleanup keeps only the files still referenced by the other window after outbox removal', async t => {
  const f = await groupFixture(t);
  const b = await f.open();
  assert.equal((await b.send([f.file])).status, 200);
  await f.enqueue();
  await f.command({ action: 'remove', groupId: 'g', clientId: 'c', entryRevision: 1 });
  await f.kept();
  assert.equal((await b.send([])).status, 200);
  await f.removed();
});

test('storage cleanup is a Host write that keeps every file without the window roster, from a remote device or from an unbound window', async t => {
  const f = await scanFixture(t);
  assert.ok(entries.some(entry => entry.channel === cleanup && entry.access === 'write'));
  const a = await f.open();
  const blob = hostBlobStore.resolveSafe(f.image.url).absPath;
  const params = { draftUrls: [], zeroRefHashes: [f.image.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false };
  const kept = async () => {
    await fs.access(blob);
    assert.ok(f.raw.prepare('SELECT 1 FROM media_blobs WHERE hash=?').get(f.image.hash));
  };
  assert.notEqual((await a.invoke(cleanup, params)).status, 200);
  await kept();
  f.state.roster = true;
  f.transport.remote = true;
  assert.notEqual((await a.invoke(cleanup, params)).status, 200);
  await kept();
  f.transport.remote = false;
  const reply = await a.invoke(cleanup, params);
  assert.notEqual(reply.status, 200, JSON.stringify(reply.body));
  await kept();
});

test('storage cleanup deletes unreferenced blobs for a bound window through the production Host binding', async t => {
  const f = await scanFixture(t);
  f.state.roster = true;
  const queue = ownerScopedPath(f.profile, f.owner.dataOwnerId!, 'desktop-remote-outbox.json');
  await fs.mkdir(path.dirname(queue), { recursive: true });
  await fs.writeFile(queue, JSON.stringify({ version: 1, nextSeq: 1, records: [] }));
  const a = await f.open({ bound: true });
  assert.equal((await a.send([])).status, 200);
  const blob = hostBlobStore.resolveSafe(f.image.url).absPath;
  const params = { draftUrls: [], zeroRefHashes: [f.image.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false };
  const reply = await a.invoke(cleanup, params);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.result.protectionComplete, true);
  assert.equal(reply.body.result.zeroRef.deleted, 1);
  assert.equal(syncFs.existsSync(blob), false);
  assert.equal(f.raw.prepare('SELECT 1 FROM media_blobs WHERE hash=?').get(f.image.hash), undefined);
});

test('attachment cleanup scales past 8 MiB and 8192 historical messages while protecting trailing references', async t => {
  const f = await cleanupFixture(t);
  const kept = await f.staged();
  const dropped = await f.staged();
  const keptImage = await f.image();
  const droppedImage = await f.image();
  const filler = 'x'.repeat(1200);
  const insert = f.raw.prepare('INSERT INTO messages VALUES (?, ?)');
  f.raw.transaction(() => {
    for (let i = 0; i < 8500; i++) insert.run(filler, null);
    insert.run(JSON.stringify({ path: kept }), JSON.stringify({ url: keptImage.url }));
  })();
  const stagedResult = await f.a.invoke(discardStage, [kept, dropped]);
  assert.equal(stagedResult.status, 200, JSON.stringify(stagedResult.body));
  assert.equal(await fs.readFile(kept, 'utf8'), 'synthetic');
  assert.equal(syncFs.existsSync(dropped), false);
  const imageResult = await f.a.invoke(discardFiles, [keptImage.url, droppedImage.url]);
  assert.equal(imageResult.status, 200, JSON.stringify(imageResult.body));
  assert.deepEqual(await fs.readFile(keptImage.file), png);
  assert.equal(syncFs.existsSync(droppedImage.file), false);
});

test('attachment cleanup tolerates invalid percent sequences and literal incomplete sentinel in messages while decoding adjacent references', async t => {
  const f = await cleanupFixture(t);
  const kept = await f.image();
  const dropped = await f.image();
  f.raw.prepare('INSERT INTO messages VALUES (?, ?)').run('attachment-inventory:incomplete', 'git log --format=%ad %FF %C0%AF %E0%A4');
  f.raw.prepare('INSERT INTO messages VALUES (?, NULL)').run('%FF%2F' + encodeURIComponent(kept.url));
  const result = await f.a.invoke(discardFiles, [kept.url, dropped.url]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(await fs.readFile(kept.file), png);
  assert.equal(syncFs.existsSync(dropped.file), false);
  f.raw.exec('DELETE FROM messages');
  f.raw.prepare('INSERT INTO messages VALUES (?, NULL)').run('xdt-image%3A%2F%2Fsession%2F%FFfile.png');
  assert.equal((await f.a.invoke(discardSession, 'session')).status, 200);
  assert.deepEqual(await fs.readFile(kept.file), png);
});

test('attachment cleanup still fails closed on oversized or non-text message metadata', async t => {
  const f = await cleanupFixture(t);
  const file = await f.staged();
  f.raw.prepare('INSERT INTO messages VALUES (?, ?)').run('ok', Buffer.from('binary'));
  assert.notEqual((await f.a.invoke(discardStage, [file])).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
  f.raw.exec('DELETE FROM messages');
  f.raw.prepare('INSERT INTO messages VALUES (?, ?)').run('ok', 'a'.repeat(8 * 1024 * 1024 + 1));
  assert.notEqual((await f.a.invoke(discardStage, [file])).status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), 'synthetic');
});

test('attachment cleanup normalizes long backslash runs, scans min rowid, retries concurrent updates and handles overlapping cleanup', async t => {
  const f = await cleanupFixture(t);
  const minRowKept = await f.staged();
  const kept = await f.staged();
  const lateKept = await f.staged();
  const dropped = await f.staged();
  const backslashes = '\\'.repeat(100_000) + 'x';
  const densePercent = encodeURIComponent(' '.repeat(100_000));
  const insert = f.raw.prepare('INSERT INTO messages(rowid, content, agent_meta) VALUES (?, ?, ?)');
  f.raw.transaction(() => {
    insert.run(-9223372036854775808n, JSON.stringify({ path: minRowKept }), null);
    for (let i = 1; i <= 600; i++) insert.run(i, 'row-' + i, null);
    insert.run(601, backslashes + '\\/' + kept, densePercent);
    insert.run(602, '\\/' + '\\n'.repeat(100_000) + '\\\\/' + kept, null);
  })();
  let injected = false;
  const originalPrepare = f.raw.prepare.bind(f.raw);
  const prepareSpy = t.mock.method(f.raw, 'prepare', (sql: string) => {
    if (!injected && sql.includes('FROM messages WHERE rowid > ?')) {
      injected = true;
      originalPrepare('UPDATE messages SET content = ? WHERE rowid = 1').run(JSON.stringify({ path: lateKept }));
    }
    return originalPrepare(sql);
  });
  const [first, second] = await Promise.all([
    f.a.invoke(discardStage, [minRowKept, kept, lateKept, dropped]),
    f.a.invoke(discardStage, [dropped, kept]),
  ]);
  prepareSpy.mock.restore();
  assert.equal(injected, true);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(await fs.readFile(minRowKept, 'utf8'), 'synthetic');
  assert.equal(await fs.readFile(kept, 'utf8'), 'synthetic');
  assert.equal(await fs.readFile(lateKept, 'utf8'), 'synthetic');
  assert.equal(syncFs.existsSync(dropped), false);
});

test('attachment cleanup fails closed when withMemberDatabase returns fresh connections and chunks sparse group history', async t => {
  const f = await cleanupFixture(t);
  const kept = await f.staged();
  const dropped = await f.staged();
  const insertGroup = f.raw.prepare('INSERT INTO bot_group_messages(attachments_json, files_json) VALUES (?, ?)');
  f.raw.transaction(() => {
    for (let i = 0; i < 650; i++) insertGroup.run('[]', '[]');
    insertGroup.run('[]', JSON.stringify([kept]));
  })();
  const groupNextQueries: string[] = [];
  const originalPrepare = f.raw.prepare.bind(f.raw);
  const prepareSpy = t.mock.method(f.raw, 'prepare', (sql: string) => {
    if (sql.includes('FROM bot_group_messages WHERE rowid > ?')) groupNextQueries.push(sql);
    return originalPrepare(sql);
  });
  const chunked = await f.a.invoke(discardStage, [kept, dropped]);
  prepareSpy.mock.restore();
  assert.equal(chunked.status, 200, JSON.stringify(chunked.body));
  assert.ok(groupNextQueries.length >= 1);
  assert.equal(await fs.readFile(kept, 'utf8'), 'synthetic');
  assert.equal(syncFs.existsSync(dropped), false);

  const historyQueries: string[] = [];
  const absentSpy = t.mock.method(f.raw, 'prepare', (sql: string) => {
    if (sql.includes('FROM messages') || sql.includes('FROM bot_group_messages')) historyQueries.push(sql);
    return originalPrepare(sql);
  });
  const absentSession = await f.a.invoke(discardSession, 'session');
  absentSpy.mock.restore();
  assert.equal(absentSession.status, 200, JSON.stringify(absentSession.body));
  assert.deepEqual(historyQueries, []);

  const guarded = await f.staged();
  const snapshot = getCurrentDbClientSnapshot();
  assert.ok(snapshot);
  let opens = 0;
  const reopenClient = {
    ...snapshot.client,
    withMemberDatabase<T>(operation: (db: Database.Database) => T): T {
      opens++;
      const fresh = new Database(f.raw.name, { fileMustExist: true, timeout: 0 });
      try { return operation(fresh); } finally { fresh.close(); }
    },
  };
  setCurrentDbClient(reopenClient, f.owner.dataOwnerId!);
  try {
    assert.equal((await f.a.send([])).status, 200);
    const rejected = await f.a.invoke(discardStage, [guarded]);
    assert.ok(opens >= 2);
    assert.notEqual(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(await fs.readFile(guarded, 'utf8'), 'synthetic');
  } finally {
    setCurrentDbClient(snapshot.client, f.owner.dataOwnerId!);
  }
});

test('attachment cleanup logs throttled controlled diagnostics on cache inspection failures and exempts ENOENT', async t => {
  const f = await cleanupFixture(t);
  const secretSession = 'sess-secret-999';
  f.raw.prepare('INSERT INTO sessions VALUES (?)').run(secretSession);
  const item = await f.store.writeBuffer({ ...pasted, sessionId: secretSession, lifecycle: 'draft' });
  const itemFile = f.store.resolveSafe(item.url).absPath;
  const cacheRoot = f.store.getCacheRoot();
  const sessionDir = f.store.getSessionDir(secretSession);
  const sessionDirIno = syncFs.lstatSync(sessionDir, { bigint: true }).ino;

  const docId = randomUUID();
  const warnings: string[] = [];
  let clock = 1_000;
  let failPinPath: string | null = cacheRoot;
  const registry = createHostDocumentRegistry(() => 1_000);
  const streamAbort = new AbortController();
  t.after(() => streamAbort.abort());
  const scopeInfo = {
    stream: { id: 'diag-stream', signal: streamAbort.signal },
    document: docId,
    instance: 'media-host',
    owner: f.owner,
  };
  const ticket = registry.control(scopeInfo, 'open', 1_000, undefined, undefined);
  const docAbort = new AbortController();
  t.after(() => docAbort.abort());
  const registration = { owner: f.owner, document: docId, signal: docAbort.signal };
  const wave4Scope = {
    registration,
    document: {
      documentId: docId,
      generation: 1,
      identity: registration,
      signal: docAbort.signal,
      owner: f.owner,
      assertCurrent: () => docAbort.signal.throwIfAborted(),
    },
    assertBeforeCommit: () => f.authority.assertWritable(),
    assertCurrent: () => docAbort.signal.throwIfAborted(),
  };
  const makeRequest = () => {
    const req = {
      caller: 'local' as const,
      callerDocument: docId,
      nativeHostInstance: 'media-host',
      owner: f.owner,
      signal: docAbort.signal,
      assertCallerAuthorized: () => {},
      registerReplyCheck: () => {},
    };
    registry.bind(req, scopeInfo, ticket, () => true, true, []);
    return req as unknown as Parameters<ReturnType<typeof createAttachmentCleanup>['cleanup']>[2];
  };

  const cleanupService = createAttachmentCleanup({
    profile: f.profile,
    authority: f.authority,
    admission: () => f.lease,
    capture: () => wave4Scope as unknown as Parameters<typeof createAttachmentCleanup>[0]['capture'] extends (ctx: never) => infer R ? R : never,
    log: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')) },
    now: () => clock,
    pin: (root, directory, options) => {
      if (failPinPath !== null && path.resolve(directory) === path.resolve(failPinPath)) {
        throw Object.assign(new Error(`raw secret ${f.profile} ${secretSession}`), { code: 'EACCES' });
      }
      return pinDirectory(root, directory, options);
    },
  });
  cleanupService.report(
    wave4Scope as unknown as Parameters<ReturnType<typeof createAttachmentCleanup>['report']>[0],
    makeRequest(),
    [],
  );

  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], 'attachment_cleanup.inspect_session_cache stage=pin_cache_root code=EACCES');
  assert.equal(warnings[0].includes(f.profile), false);
  assert.equal(warnings[0].includes(secretSession), false);
  assert.equal(warnings[0].includes('raw secret'), false);

  clock += 60_000;
  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 2);
  assert.equal(warnings[1], 'attachment_cleanup.inspect_session_cache stage=pin_cache_root code=EACCES suppressed=1');

  failPinPath = sessionDir;
  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 3);
  assert.equal(warnings[2], 'attachment_cleanup.inspect_session_cache stage=pin_session_dir code=EACCES');

  failPinPath = null;

  const originalReaddirSync = syncFs.readdirSync.bind(syncFs);
  let readdirError: Error | null = Object.assign(new Error(`emfile leak ${f.profile} ${secretSession}`), { code: 'EMFILE' });
  const readdirSpy = t.mock.method(syncFs, 'readdirSync', ((target: syncFs.PathLike, options?: unknown) => {
    if (readdirError && typeof target === 'string') {
      const stat = syncFs.statSync(target, { bigint: true, throwIfNoEntry: false });
      if (stat?.ino === sessionDirIno) throw readdirError;
    }
    return originalReaddirSync(target, options as never);
  }) as typeof syncFs.readdirSync);

  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 4);
  assert.equal(warnings[3], 'attachment_cleanup.inspect_session_cache stage=read_session_dir code=EMFILE');

  readdirError = Object.assign(new Error(`custom leak ${f.profile}`), { code: 'UNLISTED_SECRET_CODE' });
  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 5);
  assert.equal(warnings[4], 'attachment_cleanup.inspect_session_cache stage=read_session_dir code=UNKNOWN_ERROR');
  assert.equal(warnings[4].includes('UNLISTED_SECRET_CODE'), false);
  assert.equal(warnings[4].includes('custom leak'), false);

  readdirError = Object.assign(new Error(`vanished ${secretSession}`), { code: 'ENOENT' });
  await assert.rejects(() => cleanupService.cleanup(discardSession, secretSession, makeRequest()));
  assert.equal(warnings.length, 5);

  readdirSpy.mock.restore();
  assert.deepEqual(await fs.readFile(itemFile), png);
});
