import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import { createMediaBufferIngress, decodeMediaBuffer } from './mediaBufferIngress.js';

const entry: HostIpcEntry = {
  channel: 'media-fixture:from-buffer', audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }],
  result: { type: 'object', properties: { url: { type: 'string' }, filename: { type: 'string' } } },
};
const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const bytes = Buffer.from(data, 'base64');
const packet = { encoding: 'base64', byteLength: bytes.length, data };
const image = { buffer: packet, sessionId: 'draft', mimeType: 'image/png', suggestedName: '../ignored.png' };
const hash = createHash('sha256').update(bytes).digest('hex');
const receipt = { url: 'cindy-media://blobs/' + hash + '.png', filename: hash + '.png' };

async function fixture(t: TestContext, legacy = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-ingress-')));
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
  const state = { owner: { dataOwnerId: 'A', ownerGeneration: 1 }, boundary: false, hold: 0, held: false, commits: 0,
    afterCommit: () => {}, beforeReply: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.push(occupancy.release);
  const active = occupancy.admission;
  assert.ok(active);
  const lease = legacy ? { profile, release: active.release, assertCurrent: active.assertCurrent } : active;
  const migration = fs.readFileSync(new URL('../../../../desktop/drizzle/0070_woozy_harpoon.sql', import.meta.url), 'utf8');
  const db = new Database(path.join(profile, 'ledger.sqlite'));
  cleanup.push(() => db.close());
  db.exec(migration);
  db.function('observe_write', () => {
    state.commits++;
    queueMicrotask(() => state.afterCommit());
    return 1;
  });
  db.exec('CREATE TRIGGER observe_insert AFTER INSERT ON media_blobs BEGIN SELECT observe_write(); END; ' +
    'CREATE TRIGGER observe_update AFTER UPDATE ON media_blobs BEGIN SELECT observe_write(); END;');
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
  const ingest = createMediaBufferIngress({ authority, admission: () => lease, captureDocument: controllers.captureDocument });
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries: [entry], readOwnerStamp, assertWritable: authority.assertWritable,
    bindings: { [entry.channel]: async ([input], ctx) => {
      const result = await ingest(input, ctx);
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
    async function post(key: string, body: object, extra: Record<string, string> = {}) {
      const response = await fetch(url + hostIpcPath(key), { method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'x-cindy-ipc-document': document,
          'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra }, body: JSON.stringify({ owner, ...body }) });
      return { status: response.status, body: await response.json() };
    }
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    return { document, ticket, stream, stop: events.stop,
      call: (input: unknown = image, extra?: Record<string, string>, documentTicket = ticket) =>
        post(entry.channel, { args: [input], documentTicket }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  const blobs = path.join(profile, 'cindy-media', 'blobs');
  const files = () => fs.existsSync(blobs) ? fs.readdirSync(blobs, { recursive: true, withFileTypes: true })
    .filter(item => !item.isDirectory()).map(item => item.name) : [];
  const blob = path.join(blobs, hash.slice(0, 2), receipt.filename);
  const hold = () => { state.held = true; state.hold++; };
  const rows = () => db.prepare('SELECT hash, ext, bytes, mime_type, is_cache FROM media_blobs').all();
  function empty() {
    assert.equal(state.commits, 0);
    assert.deepEqual(rows(), []);
    assert.deepEqual(files(), []);
  }
  return { state, db, open, files, blob, rows, hold, empty, replace, swapDatabase, lease, route };
}

test('two native streams bind separate documents and only cache canonical bytes with their own ticket', async t => {
  const f = await fixture(t);
  const a = await f.open(), b = await f.open();
  for (const response of [await b.call(image, {}, a.ticket), await b.call(image, { 'x-cindy-model-connection': a.stream }),
    await a.call(image, { 'x-cindy-model-connection': '' }), await b.call(image, { origin: 'https://example.invalid' })])
    assert.equal(response.status, 403);
  f.empty();
  const first = await a.call();
  assert.deepEqual(first.body, { ok: true, result: receipt });
  assert.equal((await a.retire()).status, 200);
  assert.equal((await a.call()).status, 403);
  const second = await b.call();
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(f.files(), [receipt.filename]);
  assert.deepEqual(fs.readFileSync(f.blob), bytes);
  assert.deepEqual(f.rows(), [{ hash, ext: '.png', bytes: bytes.length, mime_type: 'image/png', is_cache: 0 }]);
  assert.equal(f.state.commits, 2);
});

test('bad encoding, padding, unused bits, truncation, false length and MIME never reach storage', async t => {
  const f = await fixture(t);
  const a = await f.open();
  for (const patch of [
    { encoding: 'BASE64' }, { data: 'data:image/png;base64,' + data }, { data: data.slice(0, -1) },
    { data: data.slice(0, -2) + 'J=' }, { data: data.replace('+', '-') }, { data: data.replace('+', ' ') },
    { data: data.slice(0, -4), byteLength: bytes.length - 2 }, { data: data.slice(0, -4) }, { data: data.slice(0, -1) + '='.repeat(2) }, { byteLength: '68' },
    { byteLength: bytes.length + 1 }, { byteLength: bytes.length - 3 }, { byteLength: 0 }, { byteLength: 2.5 },
    { data: 'AAAA', byteLength: 3 }, { byteLength: bytes.length - 1, data: data.slice(0, -3) + 'B==' },
  ]) {
    assert.equal((await a.call({ ...image, buffer: { ...packet, ...patch } })).status, 400);
  }
  assert.equal((await a.call({ ...image, mimeType: 'image/jpeg' })).status, 400);
  assert.equal((await a.call({ ...image, sourcePath: '/other' })).status, 400);
  f.empty();
});

test('canonical final quartets accept both padding widths and unpadded multiples of three', () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  for (const length of [1, 2, 3]) {
    const comment = Buffer.from([0x21, 0xfe, length, ...new Array(length).fill(65), 0]);
    const original = Buffer.concat([gif.subarray(0, -1), comment, gif.subarray(-1)]);
    const buffer = { encoding: 'base64', byteLength: original.length, data: original.toString('base64') };
    assert.deepEqual(decodeMediaBuffer({ ...image, mimeType: 'image/gif', buffer }).buffer, original);
  }
});

test('both size limits precede base64 allocation even at the final partial quartet', t => {
  const limit = 100 * 1024 * 1024;
  const length = Math.ceil(limit / 3) * 4;
  let attempts = 0;
  const original = Buffer.from;
  t.mock.method(Buffer, 'from', (...args: unknown[]) => {
    if (args[1] === 'base64') {
      attempts++;
      throw Error('unexpected decode');
    }
    return Reflect.apply(original, Buffer, args);
  });
  for (const [byteLength, size] of [[limit + 1, length], [1, length + 4]]) {
    const data = 'A'.repeat(size - 1) + '=';
    assert.throws(() => decodeMediaBuffer({ ...image, buffer: { ...packet, byteLength, data } }), /size limit/);
  }
  assert.equal(attempts, 0);
});

test('hold before admission or after staging leaves neither a blob nor temporary bytes', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.hold();
  assert.notEqual((await a.call()).status, 200);
  f.empty();
  f.state.held = false;
  const open = fs.promises.open;
  let staged = 0;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (!String(args[0]).includes('.tmp-' + hash)) return handle;
    const writeFile = handle.writeFile;
    t.mock.method(handle, 'writeFile', async (...writeArgs: Parameters<typeof writeFile>) => {
      await Reflect.apply(writeFile, handle, writeArgs);
      staged++;
      f.state.hold++;
    });
    return handle;
  });
  assert.notEqual((await a.call()).status, 200);
  assert.equal(staged, 1);
  f.empty();
});

for (const change of ['hold', 'release', 'account', 'generation', 'boundary', 'db', 'swap', 'navigation', 'disconnect']) {
  test('loss between blob publication and SQL removes the owned file: ' + change, async t => {
    const f = await fixture(t);
    const a = await f.open();
    const link = fs.promises.link;
    let published = 0;
    t.mock.method(fs.promises, 'link', async (...args: Parameters<typeof link>) => {
      await link(...args);
      if (args[1] !== f.blob) return;
      published++;
      switch (change) {
        case 'hold': f.hold(); break;
        case 'release': f.lease.release(); break;
        case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
        case 'generation': f.state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
        case 'boundary': f.state.boundary = true; break;
        case 'swap': f.swapDatabase(); break;
        case 'db': f.replace(); break;
        case 'navigation': assert.equal((await a.retire()).status, 200); break;
        case 'disconnect': {
          const life = f.route.authenticatedDocument(a.stream, a.document, f.state.owner);
          assert.ok(life);
          const closed = new Promise<void>(resolve => life.signal.addEventListener('abort', () => resolve(), { once: true }));
          a.stop();
          await closed;
        }
      }
    });
    assert.notEqual((await a.call()).status, 200);
    assert.equal(published, 1);
    f.empty();
  });
}

test('SQLite refusal compensates a new file but preserves identical prior content', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.db.exec("CREATE TRIGGER deny BEFORE INSERT ON media_blobs BEGIN SELECT RAISE(ABORT, 'declined'); END");
  assert.notEqual((await a.call()).status, 200);
  f.empty();
  fs.writeFileSync(f.blob, bytes, { flag: 'wx' });
  assert.notEqual((await a.call()).status, 200);
  assert.deepEqual(fs.readFileSync(f.blob), bytes);
  assert.deepEqual(f.files(), [receipt.filename]);
  assert.deepEqual(f.rows(), []);
});

for (const change of ['hold', 'legacy', 'release', 'account', 'generation', 'db', 'swap', 'late-db', 'late-navigation']) {
  test('committed bytes are never replayed and delivery checks the original scope: ' + change, async t => {
    const f = await fixture(t, change === 'legacy');
    const a = await f.open();
    f.state.afterCommit = () => {
      switch (change) {
        case 'legacy':
        case 'hold': f.hold(); break;
        case 'release': f.lease.release(); break;
        case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
        case 'generation': f.state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
        case 'swap': f.swapDatabase(); break;
        case 'db': f.replace(); break;
        case 'late-navigation': f.state.beforeReply = a.retire; break;
        case 'late-db': f.state.beforeReply = f.replace; break;
      }
    };
    const response = await a.call();
    if (change === 'hold') assert.deepEqual(response.body, { ok: true, result: receipt });
    else {
      assert.notEqual(response.status, 200);
      assert.equal(response.body.result, undefined);
    }
    assert.equal(f.state.commits, 1, 'SQLite writes for response ' + response.status);
    assert.deepEqual(fs.readFileSync(f.blob), bytes);
    assert.equal(f.rows().length, 1);
  });
}
