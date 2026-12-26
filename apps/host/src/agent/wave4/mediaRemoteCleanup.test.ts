import type { DocumentRegistration } from '../../assembly/request-document.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { remoteMediaTraffic } from '../../../../desktop/src/main/device-link/remoteMediaDrainCore.js';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { drainReceiptBytes, type DrainRequest } from '../../../../desktop/src/main/device-link/mediaWindowDrainCore.js';
import { createPlatformClientBridge } from '../../platform/client-bridge.js';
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
import { HistoryWriteIsolation } from '../history-write-isolation.js';
import { admitHostProfile } from '../handover-admission.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createDraftProtection } from '../../../../desktop/src/main/cindy-media/storageMaintenanceCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createMediaProtectionInventory } from './mediaProtectionInventory.js';
import { captureSenderOutbox } from './mediaDraftProtector.js';
import { createMediaRemoteCleanup } from './mediaRemoteCleanup.js';
import { captureMediaCleanupParticipants } from './mediaCleanupParticipantsCore.js';

const remote = 'remote-media';
const entry: HostIpcEntry = {
  channel: 'media-test:cleanup', audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
async function fixture(t: TestContext, separate = false, production = false) {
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
  const db = new Database(ownerDatabasePath(profile, 'A'));
  const openedLedger = fs.lstatSync(db.name, { bigint: true });
  cleanup.push(() => db.close());
  db.exec(migration);
  db.exec('ALTER TABLE media_refs ADD COLUMN label text');
  db.exec(`
    CREATE TABLE sessions(title TEXT DEFAULT '', summary TEXT);
    CREATE TABLE messages(content TEXT NOT NULL, agent_meta TEXT);
    CREATE TABLE agent_input_queue_snapshots(payload TEXT NOT NULL);
    CREATE TABLE bot_group_messages(content TEXT DEFAULT '', files_json TEXT DEFAULT '[]', attachments_json TEXT DEFAULT '[]');
    CREATE TABLE bot_group_plans(request_text TEXT DEFAULT '', attachments_json TEXT DEFAULT '[]');
  `);
  const lock = path.join(profile, '.outbox-media.lock');
  db.function('observe_delete', () => {
    events.push(fs.existsSync(lock) ? 'delete' : 'unlocked');
    try { remoteMediaTraffic.capture()(); } catch { state.pausedWrites++; }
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
  const participants = new Set<DocumentRegistration>();
  const witnesses = {
    revision: 0, invalid: '', released: 0, pauses: 0, enter: () => {},
    wait: async () => {}, refused: false,
  };
  const controllers = createHostConfirmations({
    current: () => !state.boundary,
    onRegistered(document) {
      participants.add(document);
      witnesses.revision++;
      document.signal.addEventListener('abort', () => {
        participants.delete(document);
        witnesses.revision++;
      }, { once: true });
    },
  });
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
  const queue = ownerScopedPath(profile, 'A', 'desktop-remote-outbox.json');
  fs.mkdirSync(path.dirname(queue), { recursive: true });
  fs.writeFileSync(queue, JSON.stringify({ version: 1, nextSeq: 1, records: [] }));
  const saved = createDraftProtection(), windows = createDraftProtection();
  const draft = saved.enroll(1, 'A', {});
  draft.report(1, []);
  const memory = new Set([item.hash]);
  const roster = () => Array.from(participants, doc => ({
    identity: doc, documentId: doc.document, generation: 1, owner: doc.owner,
    signal: doc.signal, assertCurrent: () => doc.signal.throwIfAborted(),
  }));
  const inventory = createMediaProtectionInventory({
    profile, authority, admission: () => lease, captureDocument: ctx => roster().find(d => d.documentId === ctx.callerDocument) ?? null,
    activeDocuments: () => ({ revision: witnesses.revision, documents: roster() }),
  });
  const ports: Parameters<typeof createMediaRemoteCleanup>[0] = { authority, admission: () => lease, captureDocument: controllers.captureDocument,
    participants: {
      captureWindowSet: controllers.captureWindowSet,
      captureProfiles() {
        const source = { root: profile, owner: { ...state.owner }, ledger: db.name,
          openedLedger: witnesses.invalid === 'inode' ? { ...openedLedger, ino: openedLedger.ino + 1n } : openedLedger };
        if (witnesses.invalid === 'foreign') source.owner.dataOwnerId = 'B';
        if (witnesses.invalid === 'path') source.root = importSource;
        if (witnesses.invalid === 'ledger') source.ledger = queue;
        return {
          complete: witnesses.invalid !== 'unknown',
          assertExclusive() { if (witnesses.invalid === 'unfenced') throw Error('writer not excluded'); },
          profiles: witnesses.invalid === 'extra' ? [source, { ...source, root: importSource }] : [source],
          assertCurrent() { if (witnesses.invalid === 'expired') throw Error('profile retired'); },
        };
      },
      capture() {
        const documents = Array.from(participants);
        if (witnesses.invalid === 'duplicate') documents.push(documents[0]);
        if (witnesses.invalid === 'omit') documents.shift();
        if (witnesses.invalid === 'omit-other') documents.pop();
        return { documents, revision: witnesses.revision, complete: witnesses.invalid !== 'incomplete' };
      },
      pause(document, operation, signal) {
        witnesses.pauses++;
        const second = document === [...participants][1];
        if (second && witnesses.invalid === 'partial') throw Error('no endpoint');
        return {
          drained: (async () => {
            if (second) {
              witnesses.enter();
              await witnesses.wait();
            }
            signal.throwIfAborted();
            return {
              operation: second && witnesses.invalid === 'replay' ? randomUUID() : operation,
              document: second && witnesses.invalid === 'other' ? [...participants][0] : document,
              writers: Number(second && witnesses.invalid === 'writer'),
              localEntries: Number(second && witnesses.invalid === 'memory'),
            };
          })(),
          assertCurrent() {
            if (witnesses.refused) throw Error('revoked');
            signal.throwIfAborted();
          },
          release() {
            witnesses.released++;
            if (second && witnesses.invalid === 'release') throw Error('release');
          },
        };
      },
    },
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
      const disk = state.inventory ? inventory.captureOutbox(root, owner) : captureSenderOutbox([]);
      const urls = [...current.urls, ...disk.urls];
      const hashes = new Set(urls.map(url => store.parseBlobUrl(url)!.hash));
      if (witnesses.invalid === 'hash') hashes.add('unknown');
      if (witnesses.invalid === 'url') urls.push('unknown');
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
  };
  const run = createMediaRemoteCleanup(ports);
  const fake = ports.participants;
  const scans: number[][] = [];
  const instanceId = randomUUID(), token = randomUUID();
  const route = createHostIpcRoute({ instanceId, entries: [entry], readOwnerStamp, assertWritable: authority.assertWritable,
    bindings: { [entry.channel]: async ([input], ctx) => {
      if (input === 'enroll') {
        inventory.reportDraftUrls(roster().find(doc => doc.documentId === ctx.callerDocument)!, []);
        return true;
      }
      state.request = ctx.signal;
      ports.participants = production ? await captureMediaCleanupParticipants({ profile, ledger: db.name, owner: { ...state.owner },
        windows: controllers, admission: () => lease, scanWriters: async () => scans.shift() ?? [] }) : fake;
      const result = await run(input as Parameters<typeof run>[0], ctx).finally(state.settled);
      await state.beforeReply();
      return result;
    } },
  });
  type Connect = Parameters<typeof controllers.connect>;
  const keys = generateKeyPairSync('ed25519');
  const bridge = createPlatformClientBridge({ ownerId: 'A', assertCurrent: () => assert.equal(state.boundary, false) });
  const peer = separate ? fork(new URL('../../test-support/media-drain-peer.ts', import.meta.url), [profile, db.name], {
    execArgv: ['--import', './src/loaders/test-slow-fs.ts', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs'],
  }) : undefined;
  async function send<T = unknown>(command: string, args = {}) {
    assert.ok(peer);
    const timeout = new AbortController();
    // real-wait: Bound the response from a separate Desktop process using its own clock.
    const timer = setTimeout(() => timeout.abort(), 30_000);
    const next = once(peer, 'message', { signal: timeout.signal }).finally(() => clearTimeout(timer));
    peer.send({ command, ...args });
    return (await next)[0] as T;
  }
  if (peer) cleanup.push(async () => {
    if (peer.exitCode !== null) return assert.fail('premature desktop exit');
    const closed = once(peer, 'exit');
    peer.send({ command: 'quit' });
    assert.equal((await closed)[0], 0);
  });
  const nativeWindowPublicKey = peer ? createPublicKey(await send<string>('key')) : keys.publicKey;
  const server = createHostServer({ instanceId, token, ipcRoute: route, events: createEventHub(),
    nativeWindowPublicKey, platformClient: () => bridge,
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
  const endpoint = url.replace('http:', 'ws:') + '/control/platform/socket';
  const transport = { endpoint, instanceId, token };
  if (peer) await send('connect', transport);
  else {
    const socket = new WebSocket(endpoint, { headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId } });
    const rpc = createHostPlatformRpc(socket, {
      assertCurrent() {},
      async execute(value: unknown) {
        const op = value as DrainRequest;
        if (op.method === 'media.drain') return sign(null, drainReceiptBytes(op), keys.privateKey).toString('base64url');
        return { id: 'desktop', protocol: 1, pid: process.pid, mediaChannel: randomUUID() };
      },
    });
    cleanup.push(() => rpc.close());
  }
  cleanup.push(() => bridge.close());
  await bridge.call({ method: 'ready' }, { signal: AbortSignal.timeout(5000) });
  let next = 0;
  async function open() {
    const owner = readOwnerStamp(), stream = randomUUID();
    const time = Date.now().toString(16).padStart(12, '0');
    const document = time.slice(0, 8) + '-' + time.slice(8) + '-7' + randomUUID().slice(15);
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    let challenge: string | null = null;
    const events = startHostEventStream({
      confirmations: true,
      async open(query, signal) {
        const response = await fetch(url + '/events' + query, { headers, signal });
        challenge = response.headers.get('x-cindy-window-challenge');
        return response;
      },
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
    assert.ok(challenge);
    const born = Date.now(), role = next ? 'secondary' : 'main';
    const window = { instanceId, streamId: stream, connectionGeneration: 1, documentId: document, owner };
    const message = ['cindy-window-open', 1, 2, instanceId, stream, challenge, 1, document, born,
      owner.dataOwnerId, owner.ownerGeneration, role];
    const proof = peer ? await send('enroll', { window, message }) :
      sign(null, Buffer.from(JSON.stringify(message)), keys.privateKey).toString('base64url');
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born, windowBinding: {
      version: 1, streamId: stream, connectionGeneration: 1, documentId: document, ownerStamp: owner, windowRole: role, proof,
    } });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    assert.equal((await post(entry.channel, { args: ['enroll'], documentTicket: ticket })).status, 200);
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
  assert.equal(participants.size, 2);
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
  const identity = { id: 'peer', pid: peer?.pid ?? process.pid };
  return { ports, scans, bridge, identity, send, profile, controllers, witnesses, a, b, item, params, seed, change, state, events, staleFiles, draft, saved, queue, db, memory };
}

const cycle = ['begin', 'clear', 'finish', 'clear', 'delete'];
const withheld = ['begin', 'clear', 'finish', 'clear'];

test('remote scope isolates integrations, zero references, dead directories and temporary files', async t => {
  const f = await fixture(t);
  const other = await f.seed('other', 'local'), shared = await f.seed('both', remote, 'local');
  const zero = await f.seed('orphan'), stale = f.staleFiles();
  f.params.evictCacheHashes.push(other.hash, shared.hash, zero.hash);
  f.params.zeroRefHashes.push(zero.hash);
  assert.equal((await f.b.call(f.params, f.a.ticket)).status, 403);
  assert.deepEqual(f.events, []);
  const unlink = fs.unlinkSync;
  const marks: number[] = [];
  const slow = process.env.CINDY_TEST_SLOW_FS === '1';
  if (slow) {
    assert.ok(Symbol.for('cindy.testSlowFs') in unlink);
    t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
      const start = performance.now();
      unlink(file);
      if (path.basename(String(file)) === path.basename(f.item.file)) marks.push(performance.now() - start);
    });
  }
  const reply = await f.a.call();
  assert.equal(reply.status, 200);
  if (slow) {
    assert.equal(marks.length, 1);
    assert.ok(marks[0] > 0);
    t.diagnostic(JSON.stringify({ pid: process.pid, seed: process.env.CINDY_TEST_SLOW_FS_SEED, unlinkMs: marks[0] }));
  }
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

test('full cleanup needs both sources for all four classes without clearing remote memory', async t => {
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
    assert.deepEqual(f.events, fail === 'finish' || fail === 'clear' ? withheld : ['begin']);
    f.item.exists(true);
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
    else f.state.beforeReply = () => f.change(reason);
    const reply = await f.a.call();
    assert.equal(reply.status === 200, reason === 'hold');
    if (reason === 'hold') assert.equal(reply.body.result.cacheEvicted.deleted, 1);
    assert.deepEqual(f.events, cycle);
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

test('every participant must acknowledge this operation and release its own pause', async t => {
  const f = await fixture(t);
  for (const failure of ['unknown', 'unfenced', 'extra', 'path', 'foreign', 'ledger', 'inode', 'incomplete', 'duplicate', 'omit', 'omit-other',
    'partial', 'release', 'replay', 'other', 'writer', 'memory']) {
    f.witnesses.invalid = failure;
    f.witnesses.released = f.witnesses.pauses = 0;
    assert.notEqual((await f.a.call()).status, 200, failure);
    assert.equal(f.witnesses.released, f.witnesses.pauses - Number(failure === 'partial'), failure);
    assert.deepEqual(f.events, []);
    f.item.exists(true);
  }
  f.witnesses.invalid = '';
  assert.equal((await f.a.call()).status, 200);
  f.item.exists(false);
});

test('foreign accounts, recovery copies and a changed profile inventory veto physical cleanup', async t => {
  const f = await fixture(t);
  for (const name of ['other.db', 'recovery.sqlite3', path.basename(f.db.name) + '.slimming-backup']) {
    const foreign = path.join(f.profile, name);
    fs.writeFileSync(foreign, 'unclassified', { flag: 'wx' });
    assert.notEqual((await f.a.call()).status, 200, name);
    f.item.exists(true);
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'unclassified');
    fs.unlinkSync(foreign);
  }
  const nested = path.join(f.profile, 'profiles', 'other');
  fs.mkdirSync(nested, { recursive: true });
  assert.notEqual((await f.a.call()).status, 200);
  f.item.exists(true);
  fs.rmdirSync(nested);
  fs.rmdirSync(path.dirname(nested));
  f.state.afterSnapshot = () => { f.witnesses.invalid = 'expired'; };
  assert.notEqual((await f.a.call()).status, 200);
  f.item.exists(true);
  f.witnesses.invalid = '';
  f.state.afterSnapshot = () => fs.writeFileSync(path.join(f.profile, 'other.db'), 'late');
  assert.notEqual((await f.a.call()).status, 200);
  f.item.exists(true);
});

for (const reason of ['revision', 'withdrawn', 'retire', 'hold', 'epoch', 'success']) {
  test('two-window cleanup waits outside the publication lock and rechecks ' + reason, async t => {
    const f = await fixture(t);
    const entered = Promise.withResolvers<void>(), barrier = Promise.withResolvers<void>();
    f.witnesses.enter = entered.resolve;
    f.witnesses.wait = () => barrier.promise;
    const pending = f.a.call();
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('premature reply'))]);
      assert.equal(fs.existsSync(path.join(f.profile, '.outbox-media.lock')), false);
      assert.deepEqual(f.events, []);
      f.item.exists(true);
      if (reason === 'revision') f.witnesses.revision++;
      else if (reason === 'withdrawn') f.witnesses.refused = true;
      else if (reason === 'retire') await f.b.retire();
      else if (reason !== 'success') f.change(reason);
    } finally { barrier.resolve(); }
    assert.equal((await pending).status === 200, reason === 'success');
    assert.equal(f.witnesses.released, 2);
    f.item.exists(reason !== 'success');
  });
}

test('failed local writer must settle before cleanup refuses and a fresh operation can retry', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), writer = Promise.withResolvers<void>();
  const valid = remoteMediaTraffic.capture();
  const pending = remoteMediaTraffic.track(valid, () => writer.promise);
  f.witnesses.enter = entered.resolve;
  const request = f.a.call();
  try {
    await Promise.race([entered.promise, request.then(() => assert.fail('missing window'))]);
    assert.throws(valid);
    assert.equal(f.witnesses.released, 0);
    f.item.exists(true);
  } finally { writer.resolve(); }
  await assert.rejects(pending, /REMOTE_MEDIA_CACHE_CLEARED/);
  assert.notEqual((await request).status, 200);
  assert.equal(f.witnesses.released, 2);
  assert.deepEqual(f.events, []);
  f.item.exists(true);
  assert.equal((await f.a.call()).status, 200);
  f.item.exists(false);
});

test('unknown inventory references never count as evidence of absence', async t => {
  const f = await fixture(t);
  for (const invalid of ['hash', 'url']) {
    f.state.byUrl = invalid === 'url';
    f.witnesses.invalid = invalid;
    const { body } = await f.a.call();
    assert.equal(body.result.protectionComplete, false);
    assert.equal(body.result.cacheEvicted.skipped, 1);
    f.item.exists(true);
  }
});

test('history isolation must be an idle, unchanged history database, not a disguised member ledger', async t => {
  const f = await fixture(t);
  const file = path.join(f.profile, 'history-write-isolation.db');
  const isolation = new HistoryWriteIsolation(file);
  try {
    const target = { resources: ['project'], executor: 'worker', baseline: 'version' };
    isolation.claim('first', target);
    assert.notEqual((await f.a.call()).status, 200);
    f.item.exists(true);
  } finally { isolation.close(); }
  const db = new Database(file);
  try {
    db.exec('DELETE FROM history_write; CREATE TABLE unknown (payload TEXT)');
    assert.notEqual((await f.a.call()).status, 200);
    f.item.exists(true);
    db.exec('DROP TABLE unknown');
    f.state.afterSnapshot = () => db.exec('CREATE TABLE messages (body TEXT)');
    assert.notEqual((await f.a.call()).status, 200);
    f.item.exists(true);
    f.state.afterSnapshot = () => {};
    db.exec('DROP TABLE messages');
    assert.equal((await f.a.call()).status, 200);
    f.item.exists(false);
  } finally { db.close(); }
});

test('stored references protect current, planned and queued media independently under the publication lock', async t => {
  const f = await fixture(t);
  const { url, file, hash } = f.item;
  for (const [table, column, value] of [
    ['sessions', 'summary', url],
    ['messages', 'content', JSON.stringify({ url })],
    ['bot_group_messages', 'content', url],
    ['bot_group_messages', 'attachments_json', JSON.stringify([{ path: file }])],
    ['bot_group_messages', 'files_json', JSON.stringify([file])],
    ['bot_group_plans', 'attachments_json', JSON.stringify([{ mediaUrl: url }])],
    ['agent_input_queue_snapshots', 'payload', JSON.stringify([{ url }])],
  ]) {
    f.db.prepare('INSERT INTO ' + table + '(' + column + ') VALUES (?)').run(value);
    const reply = await f.a.call();
    assert.equal(reply.body.result.cacheEvicted.skipped, 1, column);
    assert.equal(reply.body.result.protectionComplete, true);
    f.item.exists(true);
    f.db.exec('DELETE FROM ' + table);
  }
  f.db.prepare('INSERT INTO messages(content,agent_meta) VALUES (?,?)').run('', hash.replace(/^./, ch =>
    '%' + ch.charCodeAt(0).toString(16)));
  assert.equal((await f.b.call()).body.result.cacheEvicted.skipped, 1);
  f.db.exec('DELETE FROM messages');
  f.db.prepare('INSERT INTO bot_group_messages(files_json) VALUES (?)').run('broken');
  assert.equal((await f.a.call()).body.result.protectionComplete, false);
  f.item.exists(true);
  f.db.exec('DELETE FROM bot_group_messages');
  f.state.afterFinish = () => { f.db.prepare('INSERT INTO messages(content) VALUES (?)').run(url); };
  assert.equal((await f.a.call()).body.result.cacheEvicted.deleted, 0);
  f.item.exists(true);
  assert.ok(!f.events.includes('delete'));
  f.state.afterFinish = () => {};
  f.db.exec('DELETE FROM messages');
  assert.equal((await f.a.call()).body.result.cacheEvicted.deleted, 1);
  f.item.exists(false);
});

test('every reference recheck gets the first scan limits, and one oversized scan still keeps every file', async t => {
  const f = await fixture(t);
  const insert = f.db.prepare('INSERT INTO messages(content,agent_meta) VALUES (?,NULL)');
  const fill = f.db.transaction((count: number, bytes: number) => { for (let i = 0; i < count; i++) insert.run('x'.repeat(bytes)); });
  async function clean(label: string) {
    const items = [];
    for (let i = 0; i < 6; i++) items.push(await f.seed(label + '-' + i, 'local'));
    const { result } = (await f.b.call({ ...f.params, scope: undefined, evictCacheHashes: items.map(item => item.hash) })).body;
    return { result, items };
  }
  for (const [label, count, bytes] of [['bytes', 3, 3 * 1024 * 1024], ['rows', 10_000, 0]] as const) {
    f.db.exec('DELETE FROM messages');
    fill(count, bytes);
    const { result, items } = await clean(label);
    assert.equal(result.protectionComplete, true, label);
    assert.equal(result.cacheEvicted.deleted, 6, label);
    for (const item of items) item.exists(false);
  }
  for (const [label, count, bytes] of [['large-bytes', 6, 3 * 1024 * 1024], ['many-rows', 17_000, 0]] as const) {
    f.db.exec('DELETE FROM messages');
    fill(count, bytes);
    const { result, items } = await clean(label);
    assert.equal(result.protectionComplete, false, label);
    assert.equal(result.cacheEvicted.deleted, 0, label);
    for (const item of items) item.exists(true);
  }
});

test('recovery copies, late send intents and unbound event streams invalidate the cleanup', async t => {
  const f = await fixture(t);
  const disconnect = f.controllers.connect('pending-native', () => true);
  try {
    assert.notEqual((await f.a.call()).status, 200);
    f.item.exists(true);
  } finally { disconnect(); }
  for (const name of ['desktop-remote-outbox.json.bak', 'composer-drafts.json.bak',
    'bot-group-outbox/' + 'a'.repeat(64) + '.json.bak', 'chat-send-journal/' + 'b'.repeat(64) + '.json']) {
    const target = path.join(path.dirname(f.queue), name);
    const contents = JSON.stringify({ status: 'sending', files: [{ path: f.item.file }] });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    f.state.afterFinish = () => fs.writeFileSync(target, contents, { flag: 'wx' });
    const result = (await f.a.call()).body.result;
    assert.equal(result.cacheEvicted.deleted, 0, name);
    assert.equal(result.protectionComplete, false);
    assert.equal(fs.readFileSync(target, 'utf8'), contents);
    f.item.exists(true);
    fs.unlinkSync(target);
  }
  f.state.afterFinish = () => {};
  assert.equal((await f.a.call()).body.result.cacheEvicted.deleted, 1);
  f.item.exists(false);
});

test('completed group send journals do not block media cleanup', async t => {
  const f = await fixture(t, false, true);
  const endpoint = path.join(path.dirname(f.queue), 'chat-send-journal', 'a'.repeat(64));
  const journal = path.join(endpoint, 'b'.repeat(64) + '.json');
  fs.mkdirSync(endpoint, { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ version: 1, signature: 'c'.repeat(64), intent: { attachments: [{ url: f.item.url }] }, roomId: 'g' }));
  const pending = await f.a.call();
  assert.equal(pending.status, 200);
  assert.equal(pending.body.result.cacheEvicted.deleted, 0);
  f.item.exists(true);
  fs.writeFileSync(journal, JSON.stringify({ version: 1, signature: 'c'.repeat(64), receipt: 'message-1' }));
  const reply = await f.a.call();
  assert.equal(reply.status, 200);
  assert.equal(reply.body.result.protectionComplete, true);
  assert.equal(reply.body.result.cacheEvicted.deleted, 1);
  f.item.exists(false);
});

test('Desktop process disconnect during pause preserves the ledger and unblocks local caching', async t => {
  const f = await fixture(t, true);
  await f.send('mode', { mode: 'disconnect' });
  assert.notEqual((await f.a.call()).status, 200);
  f.item.exists(true);
  assert.equal(await f.send('after-disconnect'), 1);
  assert.equal(f.bridge.status().inFlight, 0);
  assert.ok(!f.events.includes('delete'));
});

test('Desktop process drains both windows and the persistent cache before a fresh signed retry', async t => {
  const f = await fixture(t, true);
  const sample = await f.send<{ hash: string; pid: number; seed?: string; writeMs: number }>('write');
  const { hash } = sample;
  assert.notEqual(sample.pid, process.pid);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.equal(sample.seed, process.env.CINDY_TEST_SLOW_FS_SEED);
    assert.ok(sample.writeMs > 0);
    t.diagnostic(JSON.stringify(sample));
  }
  assert.match(hash, /^[0-9a-f]{64}$/);
  const row = () => f.db.prepare('SELECT hash FROM media_refs WHERE origin_id=? AND hash=?').pluck().get(remote, hash);
  assert.equal(row(), hash);
  const pending = f.a.call();
  assert.equal(await f.send('entered'), 2);
  f.item.exists(true);
  assert.deepEqual(f.events, []);
  assert.match(await f.send<string>('finish'), /REMOTE_MEDIA_CACHE_CLEARED/);
  assert.notEqual((await pending).status, 200);
  for (const mode of ['missing', 'epoch', 'opened', 'lost', 'replay']) {
    await f.send('mode', { mode });
    assert.notEqual((await f.a.call()).status, 200, mode);
    f.item.exists(true);
    assert.equal(row(), hash);
  }
  await f.send('mode', { mode: 'late' });
  const interrupt = new AbortController();
  const late = f.a.call(f.params, f.a.ticket, interrupt.signal);
  await Promise.race([f.send('waiting'), late.then(() => assert.fail('unfinished drain'))]);
  interrupt.abort();
  await assert.rejects(late, { name: 'AbortError' });
  assert.equal(await f.send('resume'), true);
  f.item.exists(true);
  assert.equal(await f.send('mode', { mode: '' }), 0);
  for (const change of ['new-window', 'refill', 'read']) {
    f.state.afterSnapshot = () => f.send(change);
    const reply = await f.a.call();
    assert.equal(reply.body.result.protectionComplete, false, change);
    assert.equal(reply.body.result.cacheEvicted.deleted, 0, change);
    f.item.exists(true);
  }
  f.state.afterSnapshot = () => {};
  await f.send('mode', { mode: 'drop-hold' });
  assert.equal((await f.a.call()).body.result.protectionComplete, false);
  assert.equal(await f.send('read'), true);
  f.item.exists(true);
  await f.send('mode', { mode: 'new-reference' });
  assert.equal((await f.a.call()).body.result.cacheEvicted.deleted, 0);
  assert.equal(f.db.prepare('SELECT content FROM messages').pluck().get(), 'cindy-media://blobs/' + f.item.hash + '.png');
  f.item.exists(true);
  f.db.exec('DELETE FROM messages');
  await f.send('mode', { mode: 'in-flight' });
  assert.equal((await f.a.call()).body.result.cacheEvicted.deleted, 1);
  assert.equal(await f.send('excluded'), true);
  f.item.exists(false);
  assert.equal(row(), hash);
  assert.equal(await f.send('read'), true);
});

for (const freeze of [false, true]) {
  test('media upgrade boundary audit ' + freeze, async t => {
    const f = await fixture(t, true);
    let preparing: Promise<string> | undefined;
    let active = 0;
    if (freeze) f.state.afterFinish = () => {
      active = f.bridge.status().inFlight;
      preparing = f.bridge.control('prepare', f.identity).then(() => 'prepared', error => error.message);
    };
    const first = (await f.a.call()).status;
    f.state.afterFinish = () => {};
    const preparation = await preparing;
    if (preparation === 'prepared') await f.bridge.control('cancel', f.identity);
    const probe = await f.send('probe');
    const retry = (await f.a.call()).status;
    const gate = f.bridge.status();
    t.diagnostic(JSON.stringify({ freeze, first, active, preparation, probe, retry, gate }));
    assert.equal(probe, 'available');
    assert.equal(first, 200);
    assert.equal(retry, 200);
    assert.equal(f.events.filter(event => event === 'delete').length, 1);
    f.item.exists(false);
    assert.deepEqual(gate, { attached: true, paused: false, inFlight: 0, waiting: 0 });
    if (freeze) {
      assert.equal(active, 1);
      assert.equal(preparation, 'PLATFORM_OPERATIONS_BUSY');
    }
    assert.deepEqual(await f.bridge.control('prepare', f.identity), f.identity);
    assert.equal(f.bridge.status().paused, true);
    assert.deepEqual(await f.bridge.control('cancel', f.identity), { resumed: true });
    assert.equal(await f.send('probe'), 'available');
    assert.equal((await f.a.call()).status, 200);
  });
}

test('media upgrade waits for a matching release receipt and retries only the original release', async t => {
  const f = await fixture(t, true);
  f.draft.report(2, [f.item.url]);
  for (const mode of ['missing-release', 'lost-release', 'wrong-release']) {
    await f.send('mode', { mode });
    assert.notEqual((await f.a.call()).status, 200, mode);
    assert.equal(f.bridge.status().inFlight, 1);
    await assert.rejects(f.bridge.control('prepare', f.identity), /PLATFORM_OPERATIONS_BUSY/);
    const probe = await f.send<string>('probe');
    if (mode === 'missing-release') assert.match(probe, /REMOTE_MEDIA_CACHE_CLEARED/);
    else assert.equal(probe, 'available');
    await f.send('mode', { mode: '' });
    assert.equal((await f.b.call()).status, 200);
    assert.equal(f.bridge.status().inFlight, 0);
    assert.equal(await f.send('probe'), 'available');
    f.item.exists(true);
  }
  await f.send('mode', { mode: 'delayed-release' });
  const cleanup = f.a.call();
  try {
    await Promise.race([f.send('waiting'), cleanup.then(() => assert.fail('release not acknowledged'))]);
    await assert.rejects(f.bridge.control('prepare', f.identity), /PLATFORM_OPERATIONS_BUSY/);
    assert.notEqual((await f.b.call()).status, 200);
  } finally { await f.send('release-reply'); }
  assert.equal((await cleanup).status, 200);
  assert.equal(f.bridge.status().inFlight, 0);
  await f.bridge.control('prepare', f.identity);
  assert.notEqual((await f.a.call()).status, 200);
  await f.bridge.control('cancel', f.identity);
  assert.equal(await f.send('probe'), 'available');
  f.item.exists(true);
});

test('production participants replace window pauses with the signed Desktop drain and still delete', async t => {
  const f = await fixture(t, false, true);
  const reply = await f.a.call();
  assert.equal(reply.status, 200);
  assert.equal(reply.body.result.protectionComplete, true);
  assert.equal(reply.body.result.cacheEvicted.deleted, 1);
  assert.equal(f.witnesses.pauses, 0);
  f.item.exists(false);
});

test('a Desktop writer found after the hold is confirmed keeps every file until a clean retry', async t => {
  const f = await fixture(t, false, true);
  f.scans.push([], [4242]);
  const refused = await f.a.call();
  assert.notEqual(refused.body.result?.protectionComplete, true);
  assert.equal(f.events.includes('delete'), false);
  f.item.exists(true);
  f.scans.length = 0;
  assert.equal((await f.a.call()).body.result.protectionComplete, true);
  f.item.exists(false);
});

for (const signal of ['instance record', 'singleton lock']) {
  test('a Desktop that starts between confirmation and removal is refused: ' + signal, async t => {
    const f = await fixture(t, false, true);
    let started = false;
    f.state.verify = () => {
      if (started) return;
      started = true;
      if (signal === 'singleton lock') fs.symlinkSync('host-4242', path.join(f.profile, 'SingletonLock'));
      else {
        fs.mkdirSync(path.join(f.profile, '.dev-instances'), { recursive: true });
        fs.writeFileSync(path.join(f.profile, '.dev-instances', '4242.json'), '{}');
      }
    };
    const reply = await f.a.call();
    assert.ok(started);
    assert.notEqual(reply.body.result?.protectionComplete, true);
    assert.equal(f.events.includes('delete'), false);
    f.item.exists(true);
  });
}

test('the reboot witness, profile lock files and the ledger manifest stay outside the single ledger check', async t => {
  const f = await fixture(t, false, true);
  const names = [
    'handover-reboot.sqlite', 'handover-reboot.sqlite-journal', 'device-link-ownership-A.lock.db',
    'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite', 'regional-im-0a1b.lock.sqlite',
    path.basename(f.db.name) + '.migration-runtime.json',
  ];
  for (const name of names) fs.writeFileSync(path.join(f.profile, name), '', { flag: 'wx' });
  const alias = path.join(path.dirname(f.profile), 'alias.lock.db');
  fs.linkSync(path.join(f.profile, 'device-link-ownership-A.lock.db'), alias);
  assert.notEqual((await f.a.call()).body.result?.protectionComplete, true);
  assert.equal(f.events.includes('delete'), false);
  f.item.exists(true);
  fs.unlinkSync(alias);
  const reply = await f.a.call();
  assert.equal(reply.body.result.protectionComplete, true);
  assert.equal(reply.body.result.cacheEvicted.deleted, 1);
  f.item.exists(false);
  for (const name of names) assert.ok(fs.existsSync(path.join(f.profile, name)), name);
});

test('remote cleanup stays complete after releasing a drained traffic pause before removal', async t => {
  const f = await fixture(t);
  f.ports.base.beginRemoteMediaCacheCleanup = () => remoteMediaTraffic.pause();
  const reply = await f.a.call();
  assert.equal(reply.status, 200);
  assert.equal(reply.body.result.protectionComplete, true);
  assert.equal(reply.body.result.cacheEvicted.deleted, 1);
  f.item.exists(false);
});
