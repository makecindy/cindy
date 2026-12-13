import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import * as legacyDeadDirs from '../../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { createDesktopRemoteOutboxStore } from '../../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { admitHostProfile } from '../handover-admission.js';
import { captureSenderOutbox, createMediaDraftProtector, type MediaDocument, type MediaDraftPorts } from './mediaDraftProtector.js';

async function fixture(t: TestContext, legacy = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'media-drafts-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const documents = new Map<object, MediaDocument>();
  const close: Array<() => void> = [];
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    for (const release of close.reverse()) release();
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'retired');
  const source = path.join(root, 'authorized.png');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  await fs.writeFile(source, 'image');
  const state = { held: false, hold: 0, owner: 'A', epoch: 1, authorized: true, cutover: true,
    complete: true, opened: 0, onCommit: () => {}, onOpen: () => {}, onDiscard: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  close.push(occupancy.release);
  const active = occupancy.admission;
  assert.ok(active);
  const lease = legacy ? { profile, assertCurrent: active.assertCurrent, release: active.release } : active;
  const raw = new Database(path.join(profile, 'test.sqlite'));
  close.push(() => raw.close());
  raw.exec(await fs.readFile(new URL('../../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8'));
  const database = drizzle(raw, { schema });
  const store = createBlobStore({ getUserDataDir: () => profile });
  const queue = path.join(profile, 'desktop-remote-outbox.json');
  const owner = () => ({ dataOwnerId: state.owner, ownerGeneration: state.epoch });
  const events: object[] = [];
  const unexpected = (): never => assert.fail('Unexpected port');
  const ports: MediaDraftPorts = {
    profile, admission: () => lease,
    authority: { readOwnerStamp: owner, isOwnerBoundaryPending: () => false,
      assertWritable: () => assert.ok(!state.held), profileHoldGeneration: () => state.hold },
    captureDocument: ctx => documents.get(ctx) ?? null,
    captureOutbox: (dir, stamp) => {
      assert.equal(dir, profile);
      assert.deepEqual(stamp, owner());
      return captureSenderOutbox(state.complete ? [queue] : []);
    },
    captureMedia: doc => ({
      database, progress: () => events.push(doc.identity),
      wallpaper: { cached: unexpected, temp: unexpected, cdn: unexpected, request: unexpected, log: console,
        publish: unexpected, download: unexpected },
      companion: { clear: unexpected, drop: unexpected, patch: unexpected, recycle: unexpected },
      clearGlobalWallpaper: unexpected, clearCustomSelectionUnlessPlaylistActive: unexpected, appearance: unexpected,
      ownsSession: id => id === 'session', canDiscard: () => { state.onDiscard(); return true; },
      openGrantedImage: async file => {
        assert.equal(doc.documentId, 'cleaner');
        assert.equal(file, source);
        state.opened++;
        const handle = await fs.open(file);
        state.onOpen();
        return handle;
      },
      source: { isPathAllowed: file => file === source, realpath: fs.realpath, stat: file => fs.stat(file, { bigint: true }),
        async openSource(file) {
          assert.equal(file, source);
          const handle = await fs.open(file);
          return { stat: () => handle.stat({ bigint: true }), close: () => handle.close(),
            copyTo: async target => target.writeFile(await handle.readFile()) };
        } },
      maintenance: check => ({ protection: async () => ({ complete: true, live: new Set() }),
        legacyRoot: () => profile, legacyDeadDirs, blobStore: store,
        log: { info: () => state.onCommit(), warn: console.warn, error: console.error },
        captureRemoteMediaOwner: () => check, beginRemoteMediaCacheCleanup: () => check }),
    }),
  };
  const bridge = createMediaDraftProtector(ports);
  const outbox = createDesktopRemoteOutboxStore({
    resolveOwnerScope: () => state.owner, resolveFilePath: () => queue, resolveProfileRoot: () => profile,
    withMediaLock: work => bridge.capture(cleaner.context()).withOutboxMediaLock(work),
  });
  function enroll(documentId: string, generation = 1) {
    const lifetime = new AbortController();
    const doc: MediaDocument = { documentId, generation, owner: owner(), identity: {}, signal: lifetime.signal,
      assertCurrent: () => lifetime.signal.throwIfAborted() };
    const retire = bridge.enrollDocument(doc);
    close.push(retire);
    const replies: Array<() => boolean> = [];
    const request = new AbortController();
    function context() {
      const ctx: HostIpcHandlerContext = { caller: 'local', callerDocument: documentId, owner: doc.owner,
        signal: request.signal, assertCallerAuthorized: () => assert.ok(state.authorized),
        registerReplyCheck: check => replies.push(check) };
      documents.set(ctx, doc);
      return ctx;
    }
    const call = async (channel: string, ...args: unknown[]) => bridge.bindings[channel](args, context());
    return { doc, retire, context, call, replies, request, leave: () => lifetime.abort(),
      report: (urls: unknown) => call('cindy-media:report-draft-urls', urls) };
  }
  const cleaner = enroll('cleaner');
  await cleaner.report([]);
  const { call } = cleaner;
  async function ingest() {
    const { url } = await call('image-cache:from-path', { sourcePath: source }) as { url: string };
    const { hash, absPath } = store.resolveSafe(url);
    raw.prepare('UPDATE media_blobs SET created_at=0,last_access_at=0').run();
    const clean = async () => {
      const result = await call('cindy-media:storage-cleanup', { zeroRefHashes: [hash] }) as {
        zeroRef: { deleted: number }; protectionComplete: boolean };
      return result.zeroRef.deleted;
    };
    return { url, hash, absPath, clean };
  }
  const stage = async () => (await call('chat-attachment:stage', {
    sourcePath: source, suggestedName: 'test.exe',
  }) as { path: string }).path;
  return { bridge, ports, profile, state, enroll, raw, source, cleaner, events, call, ingest, stage, outbox, queue,
    count: () => raw.prepare('SELECT count(*) FROM media_blobs').pluck().get(), release: occupancy.release };
}

test('two original documents protect one SQLite blob across requests and bridge consumers until both retire', async t => {
  const f = await fixture(t);
  const first = f.enroll('one');
  const second = f.enroll('two');
  const image = await f.ingest();
  assert.equal(await image.clean(), 0);
  await first.report([image.url]);
  const other = createMediaDraftProtector(f.ports);
  assert.ok(other.reportDraftUrls(second.doc, [image.url]));
  const old = await other.capture(f.cleaner.context()).captureProtection();
  assert.ok(old.complete && old.hashes.has(image.hash));
  first.leave();
  assert.throws(old.assertCurrent);
  assert.equal(await image.clean(), 0);
  assert.equal(f.count(), 1);
  assert.equal(await fs.readFile(image.absPath, 'utf8'), 'image');
  second.retire();
  assert.equal(await image.clean(), 1);
  assert.equal(f.count(), 0);
  assert.ok(!existsSync(image.absPath));
});

test('navigation, retirement and an account round trip reject stale reports without displacing the successor', async t => {
  const f = await fixture(t);
  const image = await f.ingest();
  const old = f.enroll('window');
  await old.report([image.url]);
  const current = f.enroll('window', 2);
  await current.report([]);
  old.retire();
  assert.equal(f.bridge.reportDraftUrls(old.doc, [image.url]), false);
  await assert.rejects(old.report([image.url]));
  const snapshot = () => f.bridge.capture(f.cleaner.context()).captureProtection();
  assert.equal((await snapshot()).hashes.size, 0);
  const before = await snapshot();
  await current.report([image.url]);
  assert.throws(before.assertCurrent);
  assert.equal(await image.clean(), 0);
  current.leave();
  assert.equal(f.bridge.reportDraftUrls(current.doc, [image.url]), false);
  const another = f.enroll('third');
  const pending = f.bridge.capture(another.context());
  f.state.owner = 'B';
  f.state.epoch++;
  assert.equal(f.bridge.reportDraftUrls(another.doc, [image.url]), false);
  assert.throws(pending.assertDeliveryCurrent);
  f.state.owner = 'A';
  f.state.epoch++;
  assert.equal(f.bridge.reportDraftUrls(another.doc, [image.url]), false);
  const fresh = f.enroll('third');
  await fresh.report([]);
  assert.equal((await f.bridge.capture(fresh.context()).captureProtection()).hashes.size, 0);
});

test('sender outbox publication invalidates old snapshots and protects real blobs and staged attachments', async t => {
  const f = await fixture(t);
  const image = await f.ingest();
  const staged = await f.stage();
  const old = await f.bridge.capture(f.cleaner.context()).captureProtection();
  await f.outbox.upsert({ kind: 'message', sessionId: 's', deviceId: 'device', clientId: 'c', createdAt: Date.now(),
    queued: { clientId: 'c', content: '', createdAt: 'now', attachments: [
      { id: 'a', name: 'a', category: 'image', url: image.url, path: staged },
    ] } });
  assert.throws(old.assertCurrent);
  assert.deepEqual(f.outbox.getAllProtectedMediaUrlsSync(), [image.url]);
  assert.equal(await image.clean(), 0);
  await f.call('chat-attachment:cleanup', [staged]);
  assert.ok(existsSync(staged) && existsSync(image.absPath));
  assert.equal(await f.outbox.removeSession('s'), 1);
  f.state.complete = false;
  assert.equal(await image.clean(), 0);
  await f.call('chat-attachment:cleanup', [staged]);
  assert.ok(existsSync(staged));
  f.state.complete = true;
  await f.call('chat-attachment:cleanup', [staged]);
  assert.ok(!existsSync(staged));
  assert.equal(await image.clean(), 1);
});

test('cache cleanup filters individual files, protects the whole session and rechecks staged paths before unlink', async t => {
  const f = await fixture(t);
  const images = createImageCacheStore(() => f.profile);
  const input = { sessionId: 'session', buffer: Buffer.from('image'), mimeType: 'image/png' };
  const first = await images.writeBuffer(input);
  const second = await images.writeBuffer(input);
  const doc = f.enroll('draft');
  await doc.report([first.url]);
  await f.call('image-cache:cleanup-files', [first.url, second.url]);
  await f.call('image-cache:cleanup-session', 'session');
  assert.ok(existsSync(images.resolveSafe(first.url).absPath));
  assert.ok(!existsSync(images.resolveSafe(second.url).absPath));
  const staged = await f.stage();
  f.state.onDiscard = () => { f.bridge.reportDraftUrls(doc.doc, [staged]); };
  await assert.rejects(f.call('chat-attachment:cleanup', [staged]));
  f.state.onDiscard = () => {};
  await f.call('chat-attachment:cleanup', [staged]);
  assert.ok(existsSync(staged));
  await doc.report([]);
  await f.call('image-cache:cleanup-session', 'session');
  assert.ok(!existsSync(images.getSessionDir('session')));
});

test('write admission covers the original hold and the image grant across the asynchronous open', async t => {
  const f = await fixture(t);
  f.state.held = true;
  await assert.rejects(f.ingest());
  assert.equal(f.state.opened, 0);
  f.state.held = false;
  f.state.onOpen = () => f.state.hold++;
  await assert.rejects(f.ingest());
  assert.equal(f.count(), 0);
  assert.ok(!existsSync(path.join(f.profile, 'cindy-media', 'blobs')));
  f.state.onOpen = () => {};
  const staged = await f.stage();
  f.state.onDiscard = () => { f.state.held = true; };
  await assert.rejects(f.call('chat-attachment:cleanup', [staged]));
  assert.ok(existsSync(staged));
});

test('real profile admission delivers committed cleanup and original-window progress across hold alone', async t => {
  const f = await fixture(t);
  const image = await f.ingest();
  const capture = f.bridge.capture(f.cleaner.context());
  f.state.onCommit = () => { f.state.held = true; f.state.hold++; };
  assert.equal(await image.clean(), 1);
  assert.ok(f.state.held);
  assert.equal(f.count(), 0);
  assert.ok(!existsSync(image.absPath));
  assert.throws(capture.assertCurrent);
  capture.assertDeliveryCurrent();
  const reply = f.cleaner.replies.at(-1)!;
  assert.ok(reply());
  const progress = () => capture.progress?.({ wallpaperId: 'cindy-window', kind: 'image', loaded: 1, total: 1 });
  progress();
  assert.deepEqual(f.events, [f.cleaner.doc.identity]);
  f.state.authorized = false;
  assert.throws(progress);
  assert.equal(reply(), false);
  f.state.authorized = true;
  f.cleaner.leave();
  assert.throws(progress);
  assert.equal(f.events.length, 1);
});

test('release, cutover loss, abort and document substitution refuse delivery and reads', async t => {
  const f = await fixture(t);
  const ctx = f.cleaner.context();
  const capture = f.bridge.capture(ctx);
  const other = f.enroll('other');
  const aborted = f.bridge.capture(other.context());
  other.request.abort();
  assert.throws(aborted.assertDeliveryCurrent);
  f.state.cutover = false;
  assert.throws(capture.assertDeliveryCurrent);
  f.state.cutover = true;
  f.cleaner.retire();
  await assert.rejects(capture.openGrantedImage(f.source));
  assert.equal(f.state.opened, 0);
  const live = f.enroll('last');
  const pending = f.bridge.capture(live.context());
  f.release();
  assert.throws(pending.assertDeliveryCurrent);
});

test('a lease without the delivery method conservatively rechecks write authority', async t => {
  const f = await fixture(t, true);
  const request = f.bridge.capture(f.cleaner.context());
  f.state.held = true;
  assert.throws(request.assertDeliveryCurrent);
  assert.throws(request.assertCurrent);
});

test('a queued sender loses admission under the lock, and unpublished work cannot advance the media revision', async t => {
  const f = await fixture(t);
  const scope = f.bridge.capture(f.cleaner.context());
  const before = await scope.captureProtection();
  const pending = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const first = scope.withOutboxMediaLock(async () => { entered.resolve(); await pending.promise; });
  await entered.promise;
  let writes = 0;
  const second = scope.withOutboxMediaLock(async publish => { publish(); ++writes; });
  f.state.hold++;
  pending.resolve();
  await first;
  await assert.rejects(second);
  assert.equal(writes, 0);
  assert.throws(before.assertCurrent);
  const next = f.bridge.capture(f.cleaner.context());
  await assert.rejects(next.withOutboxMediaLock(async publish => { f.state.held = true; publish(); }));
  assert.ok(!existsSync(path.join(f.profile, '.outbox-media-revision')));
});

test('incomplete reports and unreadable sender data fail closed until fresh evidence is available', async t => {
  const f = await fixture(t);
  const image = await f.ingest();
  await f.cleaner.report([null]);
  assert.equal(await image.clean(), 0);
  await f.cleaner.report([]);
  await fs.writeFile(f.queue, '{');
  assert.equal(await image.clean(), 0);
  assert.ok(existsSync(image.absPath));
  await fs.unlink(f.queue);
  assert.equal(await image.clean(), 1);
});
