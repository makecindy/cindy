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
import { chatAttachmentOwnerCacheRoot } from '../../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { createMediaFileGrants } from './mediaFileGrants.js';

const stage = 'attachment-stage', image = 'image-from-path';
const entry: HostIpcEntry = {
  channel: 'media-test:files', audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const bytes = Buffer.from(data, 'base64');
const hash = createHash('sha256').update(bytes).digest('hex');
const receipt = { url: 'cindy-media://blobs/' + hash + '.png', filename: hash + '.png' };

async function fixture(t: TestContext, purpose = image) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'file-grant-')));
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
  const lease = occupancy.admission; assert.ok(lease);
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
  const folder = path.join(root, 'chosen');
  const file = path.join(folder, purpose === image ? 'image.png' : 'script.js');
  fs.mkdirSync(folder); fs.writeFileSync(file, bytes);
  const approval = new AbortController();
  const selected = new Set<string>();
  const grants = createMediaFileGrants({ authority, admission: () => lease, captureDocument: controllers.captureDocument,
    takeSelection(registration, kind) {
      return selected.delete(registration.document) && kind === purpose ? { file, signal: approval.signal } : null;
    },
  });
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries: [entry], readOwnerStamp, assertWritable: authority.assertWritable,
    bindings: { [entry.channel]: async ([input], ctx) => {
      const { action, ticket } = input as { action: string; ticket: string };
      if (action === 'issue') return grants.issue(ctx, purpose === image ? image : stage);
      const result = action === stage ? await grants.stageAttachment(ticket, ctx) : await grants.ingestImageFromPath(ticket, ctx);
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
      issue: async () => {
        selected.add(document);
        const response = await post(entry.channel, { args: [{ action: 'issue' }], documentTicket: ticket });
        return response.body.result as string | undefined;
      },
      call: (grant?: unknown, action = purpose) => post(entry.channel, { args: [{ action, ticket: grant }], documentTicket: ticket }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  const blobs = path.join(profile, 'cindy-media', 'blobs');
  const cache = chatAttachmentOwnerCacheRoot(profile, 'A');
  const files = (base = purpose === image ? blobs : cache) => fs.existsSync(base) ? fs.readdirSync(base, { recursive: true, withFileTypes: true })
    .filter(item => !item.isDirectory()).map(item => item.name) : [];
  const blob = path.join(blobs, hash.slice(0, 2), receipt.filename);
  const hold = () => { state.held = true; state.hold++; };
  const rows = () => db.prepare('SELECT hash, ext, bytes, mime_type, is_cache FROM media_blobs').all();
  function empty() {
    assert.equal(state.commits, 0); assert.deepEqual(rows(), []);
    assert.deepEqual([...files(blobs), ...files(cache)], []);
  }
  return { state, db, open, files, blob, rows, hold, empty, replace, swapDatabase, lease, route, cache, folder, file, approval };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Window = Awaited<ReturnType<Fixture['open']>>;

async function issue(a: Window) {
  const ticket = await a.issue();
  assert.ok(ticket);
  return ticket;
}
function rejected(reply: Awaited<ReturnType<Window['call']>>) {
  assert.ok(reply.status !== 200 || reply.body.result.success === false);
}

for (const purpose of [image, stage]) {
  test(purpose + ' requires a selected file, original window, purpose and one-use ticket', async t => {
    const f = await fixture(t, purpose), a = await f.open(), b = await f.open();
    rejected(await a.call(undefined, 'issue'));
    rejected(await a.call());
    rejected(await a.call(f.file));
    const ticket = await issue(a);
    rejected(await b.call(ticket));
    rejected(await a.call(ticket, purpose === image ? stage : image));
    f.empty();
    const { body } = await a.call(ticket);
    if (purpose === image) {
      assert.deepEqual(body, { ok: true, result: receipt });
      assert.deepEqual(fs.readFileSync(f.blob), bytes);
      assert.equal(f.rows().length, 1);
    } else {
      assert.equal(body.result?.success, true, JSON.stringify(body));
      assert.equal(path.dirname(body.result.path), f.cache);
      assert.deepEqual(fs.readFileSync(body.result.path), bytes);
    }
    rejected(await a.call(ticket));
    assert.equal(f.files().length, 1);
    assert.equal(f.state.commits, purpose === image ? 1 : 0);
  });

  test(purpose + ' rejects oversize, symlinks, new inode, edits and directories', async t => {
    const f = await fixture(t, purpose), a = await f.open();
    const saved = f.folder + '-saved';
    fs.truncateSync(f.file, 100 * 1024 * 1024 + 1);
    assert.equal(await a.issue(), undefined);
    fs.writeFileSync(f.file, bytes);
    let ticket = await issue(a);
    fs.renameSync(f.folder, saved);
    fs.symlinkSync(saved, f.folder, 'dir');
    assert.equal(await a.issue(), undefined);
    rejected(await a.call(ticket));
    fs.unlinkSync(f.folder);
    fs.renameSync(saved, f.folder);
    ticket = await issue(a);
    fs.renameSync(f.file, saved);
    fs.symlinkSync(saved, f.file);
    assert.equal(await a.issue(), undefined);
    rejected(await a.call(ticket));
    fs.unlinkSync(f.file);
    fs.renameSync(saved, f.file);
    ticket = await issue(a);
    fs.renameSync(f.file, saved);
    fs.writeFileSync(f.file, bytes);
    rejected(await a.call(ticket));
    ticket = await issue(a);
    fs.writeFileSync(f.file, Buffer.alloc(bytes.length));
    rejected(await a.call(ticket));
    ticket = await issue(a);
    fs.unlinkSync(f.file);
    fs.mkdirSync(f.file);
    rejected(await a.call(ticket));
    f.empty();
  });

  for (const change of ['hold', 'release', 'db', 'account', 'revoke', 'navigation', 'disconnect', 'epoch']) {
    test(purpose + ' rejects outstanding grant after ' + change, async t => {
      const f = await fixture(t, purpose), a = await f.open(), ticket = await issue(a);
      switch (change) {
        case 'hold': f.hold(); break;
        case 'epoch': f.state.hold++; break;
        case 'release': f.lease.release(); break;
        case 'db': f.replace(); break;
        case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
        case 'revoke': f.approval.abort(); break;
        case 'navigation': assert.equal((await a.retire()).status, 200); break;
        case 'disconnect': {
          const life = f.route.authenticatedDocument(a.stream, a.document, f.state.owner);
          assert.ok(life);
          const closed = new Promise<void>(resolve => life.signal.addEventListener('abort', () => resolve(), { once: true }));
          a.stop();
          await closed;
        }
      }
      rejected(await a.call(ticket));
      f.empty();
    });
  }

  for (const change of ['edit', 'truncate', 'descriptor', 'hold', 'revoke', 'db', 'release', 'account']) {
    test(purpose + ' drops in-flight bytes on ' + change, async t => {
      const f = await fixture(t, purpose), a = await f.open(), ticket = await issue(a);
      const open = fs.promises.open;
      let read = 0;
      t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (path.basename(String(args[0])) !== path.basename(f.file)) return handle;
        assert.ok(!fs.constants.O_NOFOLLOW || (Number(args[1]) & fs.constants.O_NOFOLLOW));
        const original = handle.read.bind(handle);
        const stat = handle.stat.bind(handle);
        if (change === 'descriptor') t.mock.method(handle, 'stat', async () => {
          const snapshot = await stat({ bigint: true });
          if (read) snapshot.ctimeNs++;
          return snapshot;
        });
        t.mock.method(handle, 'read', async (...input: Parameters<typeof original>) => {
          const result = await original(...input);
          read++;
          switch (change) {
            case 'edit': fs.writeFileSync(f.file, Buffer.alloc(bytes.length)); break;
            case 'truncate': fs.truncateSync(f.file, 1); break;
            case 'hold': f.hold(); break;
            case 'revoke': f.approval.abort(); break;
            case 'db': f.swapDatabase(); break;
            case 'release': f.lease.release(); break;
            case 'account': f.state.owner = { dataOwnerId: 'A', ownerGeneration: 3 }; break;
          }
          return result;
        });
        return handle;
      });
      rejected(await a.call(ticket));
      assert.equal(read, 1);
      f.empty();
    });
  }

  for (const change of ['hold', 'release', 'db', 'account', 'navigation']) {
    test(purpose + ' committed delivery after ' + change, async t => {
      const f = await fixture(t, purpose), a = await f.open(), ticket = await issue(a);
      const changeScope = async () => {
        switch (change) {
          case 'hold': f.hold(); break;
          case 'release': f.lease.release(); break;
          case 'db': f.replace(); break;
          case 'account': f.state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
          case 'navigation': await a.retire(); break;
        }
      };
      if (purpose === image && change !== 'navigation') f.state.afterCommit = changeScope;
      else f.state.beforeReply = changeScope;
      const response = await a.call(ticket);
      if (change !== 'hold') rejected(response);
      else if (purpose === image) assert.deepEqual(response.body.result, receipt);
      else assert.deepEqual(fs.readFileSync(response.body.result.path), bytes);
      assert.equal(f.files().length, 1);
      assert.equal(f.state.commits, purpose === image ? 1 : 0);
    });
  }
}

test('image publication compensates hold before SQL and preserves existing content on refusal', async t => {
  const f = await fixture(t), a = await f.open();
  const link = fs.promises.link;
  t.mock.method(fs.promises, 'link', async (...args: Parameters<typeof link>) => {
    await link(...args);
    if (args[1] === f.blob) f.hold();
  }, { times: 1 });
  rejected(await a.call(await issue(a)));
  assert.equal(f.state.held, true);
  f.empty();
  f.state.held = false;
  f.db.exec("CREATE TRIGGER deny BEFORE INSERT ON media_blobs BEGIN SELECT RAISE(ABORT, 'declined'); END");
  rejected(await a.call(await issue(a)));
  f.empty();
  fs.writeFileSync(f.blob, bytes, { flag: 'wx' });
  rejected(await a.call(await issue(a)));
  assert.deepEqual(fs.readFileSync(f.blob), bytes);
});
