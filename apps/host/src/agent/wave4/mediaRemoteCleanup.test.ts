import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, hostIpcPath, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostServer } from '../../server.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createDraftProtection } from '../../../../desktop/src/main/cindy-media/storageMaintenanceCore.js';
import { captureSenderOutbox } from './mediaDraftProtector.js';
import { createMediaRemoteCleanup } from './mediaRemoteCleanup.js';

const remote = 'remote-media';
const entry: HostIpcEntry = {
  channel: 'media-test:cleanup', audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-cleanup-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
      assert.ok(sample.first.some((ms: number) => ms > 0));
      t.diagnostic('fs seed=' + sample.seed + ' delays-ms=' + sample.first.slice(0, 8).join(','));
    }
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureUserDataDir(profile);
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const events: string[] = [];
  const state = { owner: { dataOwnerId: 'A', ownerGeneration: 1 }, boundary: false, hold: 0, held: false,
    paused: false, pausedWrites: 0, fail: '', inventory: true, byUrl: false, checks: 0,
    settled: () => {}, beforePause: () => {}, afterFinish: () => {}, beforeReply: () => {}, afterSnapshot: () => {}, verify: () => {},
    request: new AbortController().signal };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.push(occupancy.release);
  const lease = occupancy.admission; assert.ok(lease);
  const migration = fs.readFileSync(new URL('../../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8');
  const db = new Database(path.join(profile, 'ledger.sqlite'));
  cleanup.push(() => db.close());
  db.exec(migration);
  const lock = path.join(profile, '.outbox-media.lock');
  db.function('observe_delete', () => {
    events.push(fs.existsSync(lock) ? 'delete' : 'unlocked');
    if (state.paused) state.pausedWrites++;
    return 1;
  });
  db.exec('CREATE TRIGGER observe_delete BEFORE DELETE ON media_blobs BEGIN SELECT observe_delete(); END');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const replace = () => setCurrentDbClient(client, 'A');
  replace();
  const swapDatabase = () => {
    const other = new Database(path.join(profile, 'successor.sqlite'));
    cleanup.push(() => other.close());
    other.exec(migration);
    setCurrentDbClient(createDbClientForHandle({ db: other, drizzle: drizzle(other, { schema }) }), 'A');
    cleanup.push(() => assert.deepEqual(other.prepare('SELECT hash FROM media_blobs').all(), []));
  };
  cleanup.push(() => clearCurrentDbClient());
  const readOwnerStamp = () => state.owner;
  const controllers = createHostConfirmations({ current: () => !state.boundary });
  cleanup.push(controllers.close);
  const authority = { readOwnerStamp, isOwnerBoundaryPending: () => state.boundary, profileHoldGeneration: () => state.hold,
    assertWritable: () => lease.assertCurrent() };
  const store = createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => profile });
  async function seed(label: string, ...origins: string[]) {
    const buffer = Buffer.from(label);
    const { hash, ext, url } = await store.writeBlob({ buffer, mimeType: 'image/png' });
    db.prepare('INSERT INTO media_blobs VALUES (?,?,?,?,?,0,0)').run(hash, ext, 'image/png', buffer.length, Number(!!origins.length));
    for (const id of origins) db.prepare('INSERT INTO media_refs(id,hash,ref_kind,ref_id,origin_id,created_at) VALUES (?,?,?,?,?,0)')
      .run(randomUUID(), hash, 'integration-cache', label, id);
    const file = store.resolveSafe(url).absPath;
    return { hash, url, file, exists(expected: boolean) {
      assert.equal(fs.existsSync(file), expected, label);
      assert.equal(Boolean(db.prepare('SELECT hash FROM media_blobs WHERE hash=?').get(hash)), expected, label);
    } };
  }
  const item = await seed('remote', remote);
  const params = { scope: remote, evictCacheHashes: [item.hash], zeroRefHashes: [] as string[], draftUrls: [] as string[],
    cleanTmpFiles: false, deadDirNames: [] as string[] };
  const queue = path.join(profile, 'desktop-remote-outbox.json');
  fs.writeFileSync(queue, JSON.stringify({ version: 1, nextSeq: 1, records: [] }));
  const saved = createDraftProtection(), windows = createDraftProtection();
  const draft = saved.enroll(1, 'A', {});
  draft.report(1, []);
  const memory = new Set([item.hash]);
  const run = createMediaRemoteCleanup({ authority, admission: () => lease, captureDocument: controllers.captureDocument,
    base: {
      log: { info() {}, warn() {}, error() {} },
      captureRemoteMediaOwner() {
        state.beforePause();
        return () => { if (state.fail === 'owner') throw Error('owner'); };
      },
      beginRemoteMediaCacheCleanup() {
        events.push('begin');
        if (state.fail === 'begin') throw Error('busy');
        if (state.fail === 'missing') return undefined as never;
        state.paused = true;
        return () => {
          events.push('finish');
          state.paused = false;
          state.afterFinish();
          if (state.fail === 'finish') throw Error('resume');
        };
      },
      clearRemoteMediaMemory() {
        events.push('clear');
        memory.clear();
        if (state.fail === 'clear') throw Error('memory');
      },
      async protection(urls) {
        const s = saved.snapshot();
        const live = new Set([...s.urls, ...urls].map(url => store.parseBlobUrl(url)!.hash));
        return { live, complete: s.complete, assertCurrent() { if (!s.isCurrent()) throw Error('saved'); } };
      },
    },
    async captureProtection(root, owner) {
      assert.equal(root, profile);
      assert.deepEqual(owner, state.owner);
      assert.ok(fs.existsSync(lock));
      const current = windows.snapshot();
      const disk = captureSenderOutbox(state.inventory ? [queue] : []);
      const urls = [...current.urls, ...disk.urls];
      const hashes = new Set(urls.map(url => store.parseBlobUrl(url)!.hash));
      if (state.paused) memory.add(item.hash);
      await state.afterSnapshot();
      return { complete: current.complete && disk.complete, ...(state.byUrl ? { urls } : { hashes }),
        assertCurrent() {
          state.checks++;
          state.verify();
          disk.assertCurrent();
          if (!current.isCurrent()) throw Error('window');
        } };
    },
  });
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries: [entry], readOwnerStamp, assertWritable: authority.assertWritable,
    bindings: { [entry.channel]: async ([input], ctx) => {
      state.request = ctx.signal;
      const result = await run(input as Parameters<typeof run>[0], ctx).finally(state.settled);
      await state.beforeReply();
      return result;
    } },
  });
  type Connect = Parameters<typeof controllers.connect>;
  const server = createHostServer({ instanceId, token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => !state.boundary,
    connectController(caller: Connect[0], send: Connect[1]) {
      const connection = controllers.connect(caller, send);
      const owner = readOwnerStamp();
      return Object.assign(() => connection(), {
        registerDocument: (id: string, deliver: Connect[1]) => connection.registerDocument(id, owner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let next = 0;
  async function open() {
    const owner = readOwnerStamp(), document = randomUUID(), stream = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(status) { if (status.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent: event => t.diagnostic('event ' + event.type),
    });
    cleanup.push(events.stop);
    await ready.promise;
    async function post(key: string, body: object, signal?: AbortSignal) {
      const response = await fetch(url + hostIpcPath(key), { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': document,
          'x-cindy-ipc-contract': hostIpcFingerprint(entry) }, signal, body: JSON.stringify({ owner, ...body }) });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    const report = windows.enroll(++next, 'A', events);
    cleanup.push(report.close);
    report.report(1, []);
    return { report, stop: events.stop,
      call: (input: object = params, other = ticket, signal?: AbortSignal) =>
        post(entry.channel, { args: [input], documentTicket: other }, signal),
      ticket,
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  const a = await open(), b = await open();
  function change(kind: string) {
    switch (kind) {
      case 'hold': state.held = true; state.hold++; break;
      case 'generation': state.hold++; break;
      case 'release': occupancy.release(); break;
      case 'db': replace(); break;
      case 'swap': swapDatabase(); break;
      case 'owner': state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'epoch': state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
      default: throw Error('change');
    }
  }
  function staleFiles() {
    const dir = path.join(profile, 'cc-agent', 'mivo');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(path.dirname(item.file), '.tmp-stale');
    for (const file of [path.join(dir, 'data'), tmp]) {
      fs.writeFileSync(file, 'old');
      fs.utimesSync(file, 1, 1);
    }
    params.cleanTmpFiles = true;
    params.deadDirNames.push('mivo');
    return { exists(expected: boolean) {
      assert.equal(fs.existsSync(dir), expected);
      assert.equal(fs.existsSync(tmp), expected);
    } };
  }
  return { a, b, item, params, seed, change, state, events, staleFiles, draft, saved, queue, db, memory };
}

const cycle = ['begin', 'clear', 'delete', 'finish', 'clear'];
const withheld = ['begin', 'clear', 'finish', 'clear'];

test('remote scope isolates integrations, zero references, dead directories and temporary files', async t => {
  const f = await fixture(t);
  const other = await f.seed('other', 'local'), shared = await f.seed('both', remote, 'local');
  const zero = await f.seed('orphan'), stale = f.staleFiles();
  f.params.evictCacheHashes.push(other.hash, shared.hash, zero.hash);
  f.params.zeroRefHashes.push(zero.hash);
  assert.equal((await f.b.call(f.params, f.a.ticket)).status, 403);
  assert.deepEqual(f.events, []);
  const reply = await f.a.call();
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.result.cacheEvicted, { deleted: 1, skipped: 3, freedBytes: 6 });
  assert.equal(reply.body.result.protectionComplete, true);
  assert.deepEqual(f.events, cycle);
  assert.equal(f.state.pausedWrites, 1);
  assert.equal(f.state.paused, false);
  assert.equal(f.memory.size, 0);
  f.item.exists(false);
  for (const file of [other, shared, zero, stale]) file.exists(true);
  assert.deepEqual(f.db.prepare('SELECT origin_id FROM media_refs WHERE hash=?').pluck().all(shared.hash), ['local']);
  t.diagnostic('remote response bytes=' + Buffer.byteLength(JSON.stringify(reply.body)));
});

test('full cleanup needs both sources for all four classes and never pauses remote writers', async t => {
  const f = await fixture(t);
  const cache = await f.seed('cache', 'local'), zero = await f.seed('orphan'), stale = f.staleFiles();
  const params = { ...f.params, scope: undefined, evictCacheHashes: [f.item.hash, cache.hash], zeroRefHashes: [zero.hash] };
  for (const source of [f.draft, f.b.report]) {
    source.suspend();
    const { result } = (await f.a.call(params)).body;
    assert.equal(result.protectionComplete, false);
    assert.deepEqual([result.cacheEvicted.skipped, result.zeroRef.skipped, result.deadDirs.skipped, result.tmpFilesSkipped], [2, 1, ['mivo'], 1]);
    for (const file of [f.item, cache, zero, stale]) file.exists(true);
    source.resume();
  }
  const reply = await f.b.call(params);
  const { result } = reply.body;
  assert.equal(result.protectionComplete, true);
  assert.deepEqual([result.cacheEvicted.deleted, result.zeroRef.deleted, result.deadDirs.removed, result.tmpFilesRemoved], [1, 1, ['mivo'], 1]);
  for (const file of [cache, zero, stale]) file.exists(false);
  f.item.exists(true);
  assert.deepEqual(f.events, ['delete', 'delete']);
  t.diagnostic('full response bytes=' + Buffer.byteLength(JSON.stringify(reply.body)));
});

test('merged live hashes include saved drafts, second window and inventory URLs', async t => {
  const f = await fixture(t);
  const saved = await f.seed('saved', remote);
  f.params.evictCacheHashes.push(saved.hash);
  f.draft.report(2, [saved.url]);
  f.b.report.report(2, [f.item.url]);
  for (const byUrl of [false, true]) {
    f.state.byUrl = byUrl;
    assert.equal((await f.a.call()).body.result.cacheEvicted.skipped, 2);
    f.item.exists(true);
    saved.exists(true);
  }
});

for (const reason of ['saved', 'window', 'inventory', 'queue', 'revision', 'late-window']) {
  test('incomplete protection prevents deletion for ' + reason, async t => {
    const f = await fixture(t);
    if (reason === 'saved') f.draft.suspend();
    if (reason === 'window') f.b.report.suspend();
    if (reason === 'inventory') f.state.inventory = false;
    f.state.verify = () => {
      if (f.state.checks !== 4) return;
      if (reason === 'queue') fs.appendFileSync(f.queue, ' ');
      if (reason === 'revision') f.draft.report(2, [f.item.url]);
      if (reason === 'late-window') f.b.report.report(2, [f.item.url]);
    };
    const reply = await f.a.call();
    assert.equal(reply.status, 200);
    assert.equal(reply.body.result.protectionComplete, false);
    assert.equal(reply.body.result.cacheEvicted.skipped, 1);
    assert.deepEqual(f.events, withheld);
    f.item.exists(true);
  });
}

for (const fail of ['begin', 'missing', 'clear', 'finish']) {
  test('paired cache recovery on ' + fail + ' failure', async t => {
    const f = await fixture(t);
    f.state.fail = fail;
    assert.notEqual((await f.a.call()).status, 200);
    assert.equal(f.state.paused, false);
    assert.deepEqual(f.events, fail === 'finish' ? cycle : fail === 'clear' ? withheld : ['begin']);
    f.item.exists(fail !== 'finish');
  });
}

for (const reason of ['hold', 'generation', 'db', 'swap', 'owner', 'epoch', 'release']) {
  test('before pause refuses ' + reason, async t => {
    const f = await fixture(t);
    f.state.beforePause = () => f.change(reason);
    assert.notEqual((await f.a.call()).status, 200);
    assert.deepEqual(f.events, []);
    f.item.exists(true);
  });
  test('under lock refuses ' + reason, async t => {
    const f = await fixture(t);
    f.state.afterSnapshot = () => f.change(reason);
    assert.notEqual((await f.a.call()).status, 200);
    assert.deepEqual(f.events, ['hold', 'generation'].includes(reason) ? withheld : withheld.slice(0, 3));
    f.item.exists(true);
  });
}

for (const reason of ['navigation', 'signal']) {
  test('during snapshot stops on ' + reason, async t => {
    const f = await fixture(t);
    const abort = new AbortController();
    const done = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    f.state.settled = finished.resolve;
    f.state.afterSnapshot = async () => {
      if (reason === 'navigation') await f.a.retire();
      else {
        f.state.request.addEventListener('abort', () => done.resolve(), { once: true });
        abort.abort();
        await done.promise;
      }
    };
    const call = f.a.call(f.params, f.a.ticket, abort.signal);
    if (reason === 'navigation') assert.notEqual((await call).status, 200);
    else {
      await assert.rejects(call, { name: 'AbortError' });
      await done.promise;
      await finished.promise;
    }
    assert.deepEqual(f.events, withheld);
    f.item.exists(true);
  });
}

for (const reason of ['hold', 'db', 'release', 'swap', 'owner', 'navigation', 'late-db']) {
  test('committed delivery after ' + reason, async t => {
    const f = await fixture(t);
    if (reason === 'navigation') f.state.beforeReply = f.a.retire;
    else if (reason === 'late-db') f.state.beforeReply = () => f.change('db');
    else f.state.afterFinish = () => f.change(reason);
    const reply = await f.a.call();
    assert.equal(reply.status === 200, reason === 'hold');
    if (reason === 'hold') assert.equal(reply.body.result.cacheEvicted.deleted, 1);
    assert.deepEqual(f.events, ['hold', 'navigation', 'late-db'].includes(reason) ? cycle : cycle.slice(0, 4));
    f.item.exists(false);
  });
}

test('full cleanup stops all physical removal after a saved revision changes under lock', async t => {
  const f = await fixture(t);
  const stale = f.staleFiles(), zero = await f.seed('zero');
  f.state.verify = () => { if (f.state.checks === 2) f.draft.report(2, [zero.url]); };
  const { body } = await f.a.call({ ...f.params, scope: undefined, zeroRefHashes: [zero.hash] });
  assert.equal(body.result.protectionComplete, false);
  assert.deepEqual([body.result.zeroRef.skipped, body.result.deadDirs.skipped, body.result.tmpFilesSkipped], [1, ['mivo'], 1]);
  stale.exists(true);
  zero.exists(true);
  assert.deepEqual(f.events, []);
});
