import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { findHostIpcEntry, HOST_IPC_FAMILIES, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostReplyScopes } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.ts';
import type { EngineSessionUsageResult } from '../../../desktop/src/main/cindy-media/engineSessionUsageCore.ts';
import type { StorageReconcileResult, StorageStatsResult } from '../../../desktop/src/main/cindy-media/storageReadCore.ts';
import { holdError } from '../agent/profile-hold.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { resolveHostStartupOwner } from '../auth/startup-owner.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { acquireHostRuntimeLease, acquireHostServiceLease } from '../runtime-lock.ts';
import { ownerDatabasePath } from '../profile-path.mjs';
import { cindyMediaFamily } from '../assembly/cindy-media.ts';

const ownerId = 'fixture-owner-a';
const diskOnlyHash = 'ab'.repeat(32);
const ledgerOnlyHash = 'cd'.repeat(32);
const linkedHash = 'ef'.repeat(32);

function put(file: string, bytes: string, mtime?: Date) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

function fingerprint(root: string, { ignoreShm = false } = {}) {
  return fs.readdirSync(root, { recursive: true }).map(String).filter(file => !ignoreShm || !file.endsWith('-shm')).sort().map(file => {
    const absolute = path.join(root, file);
    const stat = fs.lstatSync(absolute);
    const content = stat.isSymbolicLink() ? fs.readlinkSync(absolute)
      : stat.isFile() ? createHash('sha256').update(fs.readFileSync(absolute)).digest('hex') : null;
    return [file, stat.mode, stat.mtimeMs, content];
  });
}

async function fixture(context: TestContext) {
  const t: TestContext = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-media-http-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  function openLedger(userId: string) {
    const filename = ownerDatabasePath(profile, userId);
    const db = new Database(filename);
    t.after(() => { if (db.open) db.close(); });
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec(`
      CREATE TABLE media_blobs (
        hash TEXT PRIMARY KEY, ext TEXT NOT NULL, mime_type TEXT NOT NULL, bytes INTEGER NOT NULL,
        is_cache INTEGER NOT NULL, created_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL
      );
      CREATE TABLE media_refs (hash TEXT NOT NULL, ref_kind TEXT NOT NULL, origin_id TEXT);
    `);
    const read = new Database(filename, { fileMustExist: true });
    read.pragma('query_only = ON');
    t.after(() => { if (read.open) read.close(); });
    const client = createDbClientForHandle({ db: read, drizzle: drizzle(read) });
    return { db, read, client, filename };
  }

  const { db, read, client, filename } = openLedger(ownerId);
  db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 9, 1, 1, 1)").run(ledgerOnlyHash);
  db.prepare("INSERT INTO media_refs VALUES (?, 'integration-cache', 'remote-media')").run(ledgerOnlyHash);
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient());

  let owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let windowOwner = owner;
  const instanceId = 'fixture-media';
  const assembly = testAssemblyContext({
    profileDir: profile,
    localDbAdmission: {
      readOwnerStamp: () => owner,
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 1,
      assertWritable: () => { throw holdError('Fixture profile is held'); },
    },
  });
  const route = createHostIpcRoute({
    instanceId,
    entries: HOST_IPC_FAMILIES['cindy-media'],
    captureReplyScope: createHostReplyScopes(assembly, [cindyMediaFamily], []),
    bindings: cindyMediaFamily.bind(assembly),
    readOwnerStamp: () => owner,
    assertWritable: () => { throw holdError('Fixture profile is held'); },
  });
  const token = 'synthetic-media-test-token';
  const server = createHostServer({
    instanceId, token, isOwnerReady: () => true, ipcRoute: route, probe: () => ({}),
    webAuth: createWebAuth(), events: createEventHub(), getAuthState: () => ({ ...owner, canEnterApp: true }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const replies: { status: number; body: { error: { code: string } } }[] = [];
  const proxy = createHostIpcProxy({
    instanceId, token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }),
    applyAuthState: state => { windowOwner = state as typeof windowOwner; },
    fetch: async (url, options) => {
      const result = await fetch(url, options);
      if (['cindy-media:storage-reconcile', 'cindy-media:storage-stats', 'image-cache:read-base64'].some(channel =>
        url === baseUrl + hostIpcPath(channel))) {
        replies.push({ status: result.status, body: await result.clone().json() });
      }
      return result;
    },
  });
  return {
    root, profile, client, db, read, filename, replies, openLedger, cleanup: t,
    call: <Channel extends keyof MediaResults>(channel: Channel) =>
      proxy.invoke(findHostIpcEntry(channel)!, [], { id: 'doc', signal: new AbortController().signal }) as Promise<MediaResults[Channel]>,
    route,
    readImage: (url: string) => proxy.invoke(findHostIpcEntry('image-cache:read-base64')!, [{ url }], {
      id: 'doc', signal: new AbortController().signal,
    }),
    switchOwner: () => { owner = { dataOwnerId: 'fixture-owner-b', ownerGeneration: 2 }; },
    attachOwner(userId: string, nextClient: typeof client) {
      owner = { dataOwnerId: userId, ownerGeneration: owner.ownerGeneration + 1 };
      windowOwner = owner;
      configureHostOwner({ userDataDir: profile, ownerId: userId });
      setCurrentDbClient(nextClient, userId);
    },
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

type MediaResults = {
  'cindy-media:engine-session-usage': EngineSessionUsageResult;
  'cindy-media:storage-stats': StorageStatsResult;
  'cindy-media:storage-reconcile': StorageReconcileResult;
};

function tryLink(t: TestContext, target: string, link: string, isDirectory = false) {
  try {
    fs.symlinkSync(target, link, isDirectory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(code!)) throw error;
    t.skip('Fixture filesystem cannot create the requested link (' + code + ')');
    return false;
  }
}

test('held profile returns owner media stats and path-safe reconciliation without business writes', async t => {
  const { root, profile, call } = await fixture(t);
  const old = new Date('2024-01-01T00:00:00Z');
  const blobRoot = path.join(profile, 'cindy-media', 'blobs');
  put(path.join(blobRoot, 'ab', diskOnlyHash + '.png'), 'disk', old);
  put(path.join(blobRoot, 'ab', '.tmp-abandoned'), 'temporary');
  put(path.join(root, 'external', linkedHash + '.png'), 'outside', old);
  if (!tryLink(t, path.join(root, 'external'), path.join(blobRoot, 'ef'), true)) return;
  const linkedFileHash = 'ab' + 'f'.repeat(62);
  if (!tryLink(t, path.join(root, 'external', linkedHash + '.png'), path.join(blobRoot, 'ab', linkedFileHash + '.png'))) return;
  put(path.join(profile, 'cc-agent', 'images', 'legacy'), 'old');
  put(path.join(profile, 'cc-agent', 'mivo', 'legacy'), 'dead', old);
  put(path.join(chatAttachmentOwnerCacheRoot(profile, ownerId), 'owner-a.dat'), 'aaaa');
  put(path.join(chatAttachmentOwnerCacheRoot(profile, 'fixture-owner-b'), 'owner-b.dat'), 'other account');
  if (!tryLink(t, path.join(root, 'external'), path.join(profile, 'cc-agent', '@cindy'), true)) return;
  const before = fingerprint(root, { ignoreShm: true });

  const stats = await call('cindy-media:storage-stats');
  assert.deepEqual(stats.blobs, { totalCount: 1, totalBytes: 9, cacheCount: 1, cacheBytes: 9 });
  assert.deepEqual(stats.remoteMedia, { bytes: 9, fileCount: 1 });
  assert.deepEqual(stats.fixedCaches, {
    legacyImages: { bytes: 3, fileCount: 1 }, chatAttachments: { bytes: 4, fileCount: 1 },
  });
  assert.deepEqual(stats.deadDirs.map(dir => [dir.name, dir.bytes, dir.eligible]), [
    ['@cindy/image-media', 0, false], ['mivo-media', 0, false], ['mivo', 4, true],
  ]);
  assert.deepEqual(await call('cindy-media:storage-reconcile'), {
    success: true,
    orphanCount: 1,
    orphanBytes: 4,
    missingCount: 1,
    strayCount: 2,
    tmpFileCount: 1,
    orphanSamples: [],
    missingSamples: [ledgerOnlyHash + '.png'],
  });
  assert.deepEqual(fingerprint(root, { ignoreShm: true }), before);
});

test('held image reads use the current ledger or the precise historical task attachment', async t => {
  const f = await fixture(t);
  const peer = f.openLedger('fixture-owner-b');
  const session = 'old-local-task';
  const legacy = 'xdt-image://' + session + '/before-ledger.png';
  const generated = 'xdt-image://' + session + '/tool-result.png';
  for (const db of [f.db, peer.db]) {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, remote_host_id TEXT, agent_device_id TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT)`);
    db.prepare('INSERT INTO sessions(id) VALUES (?)').run(session);
  }
  const add = f.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)');
  add.run('old-attachment', session, 'user', JSON.stringify({ images: [{ url: legacy }] }));
  add.run('old-result', session, 'tool_result', JSON.stringify(JSON.stringify({ xdt_image_url: generated })));
  peer.db.prepare("INSERT INTO messages VALUES ('copied', ?, 'user', ?)").run(session, JSON.stringify({ text: legacy }));
  const cacheDir = path.join(f.profile, 'cc-agent', 'images', session);
  put(path.join(cacheDir, 'before-ledger.png'), 'legacy');
  put(path.join(cacheDir, 'tool-result.png'), 'result');
  const hash = createHash('sha256').update('bytes').digest('hex');
  const managed = 'cindy-media://blobs/' + hash + '.png';
  const shared = 'xdt-image://feishu-media-images/saved.png';
  putBlob(f.profile, hash, 'bytes');
  put(path.join(f.profile, 'cc-agent', 'feishu-media', 'images', 'saved.png'), 'bytes');
  f.db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 5, 1, 1, 1)").run(hash);
  const before = fingerprint(f.root, { ignoreShm: true });
  for (const [url, data] of [[managed, 'bytes'], [shared, 'bytes'], [legacy, 'legacy'], [generated, 'result']] as const) {
    assert.deepEqual(await f.readImage(url), { base64: Buffer.from(data).toString('base64'), mimeType: 'image/png' });
  }
  f.attachOwner('fixture-owner-b', peer.client);
  for (const url of [managed, shared, legacy, generated, f.filename]) {
    await assert.rejects(f.readImage(url), { code: 'NOT_FOUND' });
    assert.deepEqual(f.replies.at(-1)?.body.error, { code: 'NOT_FOUND', message: 'Image is unavailable for this account' });
  }
  assert.deepEqual(fingerprint(f.root, { ignoreShm: true }), before);
});

test('pre-ledger integration images need an exact local reference in the current account history', async t => {
  const f = await fixture(t);
  const peer = f.openLedger('fixture-owner-b');
  const referenced = 'xdt-image://lizi-art-media-images/a.png';
  const peerOnly = 'xdt-image://lizi-art-media-images/b.png';
  const remoteOnly = 'xdt-image://lizi-art-media-images/c.png';
  const linked = 'xdt-image://lizi-art-media-images/d.png';
  for (const db of [f.db, peer.db]) {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, remote_host_id TEXT, agent_device_id TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT)`);
    db.prepare('INSERT INTO sessions(id) VALUES (?)').run('local-task');
  }
  f.db.prepare("INSERT INTO sessions(id, remote_host_id) VALUES ('remote-task', 'other-host')").run();
  const add = f.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)');
  add.run('art', 'local-task', 'tool_result', JSON.stringify(JSON.stringify({ xdt_image_urls: [referenced, linked] })));
  add.run('remote', 'remote-task', 'tool_result', JSON.stringify(JSON.stringify({ xdt_image_url: remoteOnly })));
  peer.db.prepare("INSERT INTO messages VALUES ('peer', 'local-task', 'user', ?)").run(JSON.stringify({ images: [{ url: peerOnly }] }));
  peer.db.prepare("INSERT INTO messages VALUES ('copied', 'local-task', 'user', ?)").run(JSON.stringify({ text: referenced }));
  const directory = path.join(f.profile, 'cc-agent', 'lizi-art-media', 'images');
  for (const name of ['a.png', 'b.png', 'c.png']) put(path.join(directory, name), 'art');
  const outside = path.join(f.profile, 'unrelated', 'art.png');
  put(outside, 'art');
  const canLink = tryLink(t, outside, path.join(directory, 'd.png'));
  const before = fingerprint(f.root, { ignoreShm: true });
  assert.deepEqual(await f.readImage(referenced), { base64: Buffer.from('art').toString('base64'), mimeType: 'image/png' });
  for (const url of [peerOnly, remoteOnly, ...(canLink ? [linked] : [])]) {
    await assert.rejects(f.readImage(url), { code: 'NOT_FOUND' });
  }
  f.attachOwner('fixture-owner-b', peer.client);
  await assert.rejects(f.readImage(referenced), { code: 'NOT_FOUND' });
  assert.deepEqual(await f.readImage(peerOnly), { base64: Buffer.from('art').toString('base64'), mimeType: 'image/png' });
  assert.deepEqual(fingerprint(f.root, { ignoreShm: true }), before);
});

test('image read rejects changed blob contents and a linked historical image', async t => {
  const f = await fixture(t);
  const hash = createHash('sha256').update('bytes').digest('hex');
  f.db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 5, 0, 1, 1)").run(hash);
  putBlob(f.profile, hash, 'other');
  await assert.rejects(f.readImage('cindy-media://blobs/' + hash + '.png'), { code: 'NOT_FOUND' });

  const root = path.join(f.profile, 'cc-agent', 'images');
  const outside = path.join(f.profile, 'unrelated');
  put(path.join(outside, 'image.png'), 'bytes');
  fs.mkdirSync(root, { recursive: true });
  if (!tryLink(t, outside, path.join(root, 'task'), true)) return;
  const before = fingerprint(f.root, { ignoreShm: true });
  await assert.rejects(f.readImage('xdt-image://task/image.png'), { code: 'NOT_FOUND' });
  assert.deepEqual(fingerprint(f.root, { ignoreShm: true }), before);
});

test('image bytes are withheld if the same owner replaces the database before HTTP delivery', async t => {
  const f = await fixture(t);
  const hash = createHash('sha256').update('bytes').digest('hex');
  f.db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 5, 0, 1, 1)").run(hash);
  putBlob(f.profile, hash, 'bytes');
  const handle = f.route.handle;
  let prepared = 0;
  t.mock.method(f.route, 'handle', async (request: Parameters<typeof handle>[0]) => {
    const result = await handle(request);
    if (request.channel === 'image-cache:read-base64' && result.body.ok) {
      prepared++;
      setCurrentDbClient(f.client, ownerId);
    }
    return result;
  });
  await assert.rejects(f.readImage('cindy-media://blobs/' + hash + '.png'), { code: 'OWNER_CHANGED' });
  assert.ok(prepared > 0);
  assert.ok(f.replies.length > 0 && f.replies.every(reply => reply.status === 409 && !('result' in reply.body)));
});

test('a missing fixed cache stays absent and a linked ancestor is never counted', async t => {
  const { root, profile, call } = await fixture(t);
  const before = fingerprint(profile, { ignoreShm: true });
  const initial = await call('cindy-media:storage-stats');
  assert.deepEqual(initial.fixedCaches.chatAttachments, { bytes: 0, fileCount: 0 });
  assert.deepEqual(fingerprint(profile, { ignoreShm: true }), before);

  const external = path.join(root, 'other-profile');
  put(path.join(chatAttachmentOwnerCacheRoot(external, ownerId), 'unrelated.dat'), 'outside');
  if (!tryLink(t, chatAttachmentCacheRoot(external), chatAttachmentCacheRoot(profile), true)) return;
  const linked = fingerprint(root, { ignoreShm: true });
  const stats = await call('cindy-media:storage-stats');
  assert.deepEqual(stats.fixedCaches.chatAttachments, { bytes: 0, fileCount: 0 });
  assert.deepEqual(fingerprint(root, { ignoreShm: true }), linked);
});

test('a replaced DB snapshot or a switched account rejects the in-flight media read', async t => {
  const { profile, client, call, replies, switchOwner } = await fixture(t);
  const blobRoot = path.join(profile, 'cindy-media', 'blobs');
  fs.mkdirSync(blobRoot, { recursive: true });
  const readdir = fs.promises.readdir;
  let enter: () => void;
  let release: () => void;
  t.mock.method(fs.promises, 'readdir', async (file: Parameters<typeof readdir>[0], ...args: Tail<Parameters<typeof readdir>>) => {
    if (file === blobRoot) {
      const gate = new Promise<void>(resolve => { release = resolve; });
      enter();
      await gate;
    }
    return readdir(file, ...args);
  });
  async function whileReading(action: () => void) {
    const started = new Promise<void>(resolve => { enter = resolve; });
    const read = call('cindy-media:storage-reconcile');
    await started;
    try { action(); } finally { release!(); }
    await assert.rejects(read, { code: 'OWNER_CHANGED' });
  }

  await whileReading(() => setCurrentDbClient(client, ownerId));
  assert.equal(replies.at(-1)!.status, 409);
  assert.equal(replies.at(-1)!.body.error.code, 'OWNER_CHANGED');
  await whileReading(switchOwner);
  assert.equal(replies.at(-1)!.status, 409);
  assert.equal(replies.at(-1)!.body.error.code, 'owner_scope_changed');
});

function assertOrphans(report: StorageReconcileResult, count: number, bytes: number, incomplete = false) {
  assert.equal(report.orphanCount, count);
  assert.equal(report.orphanBytes, bytes);
  assert.deepEqual(report.orphanSamples, []);
  assert.equal(report.orphanScanIncomplete ?? false, incomplete);
}

const reconcile = 'cindy-media:storage-reconcile';
const stats = 'cindy-media:storage-stats';
const oldMediaDate = new Date('2024-01-01T00:00:00Z');
function putBlob(profile: string, hash: string, data: string) {
  put(path.join(profile, 'cindy-media', 'blobs', hash.slice(0, 2), hash + '.png'), data, oldMediaDate);
}

function takeLeases({ cleanup, profile }: Awaited<ReturnType<typeof fixture>>, userId: string, mode: string, persisted = false) {
  const acquire = (open: () => ReturnType<typeof acquireHostServiceLease>) => {
    const lease = open();
    assert.equal(lease.held, true);
    cleanup.after(() => lease.release());
  };
  if (persisted) {
    for (const name of ['cindy-host-service.lock.db', 'cindy-host-runtime-' + userId + '.lock.db']) {
      const db = new Database(path.join(profile, name));
      try { db.exec('CREATE TABLE ownership_lock (id INTEGER PRIMARY KEY NOT NULL)'); } finally { db.close(); }
    }
  }
  if (mode !== 'runtime') acquire(() => acquireHostServiceLease(profile));
  if (mode !== 'service') acquire(() => acquireHostRuntimeLease(profile, userId));
}

for (const mode of ['service', 'runtime', 'both']) {
  test('a definite four-byte orphan remains countable with the ' + mode + ' Host lease', async t => {
    const f = await fixture(t);
    putBlob(f.profile, diskOnlyHash, 'disk');
    takeLeases(f, ownerId, mode);
    const before = fingerprint(f.profile, { ignoreShm: true });
    assertOrphans(await f.call(reconcile), 1, 4);
    assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
  });
}

test('persisted service and runtime lock databases do not hide definite orphans', async t => {
  const f = await fixture(t);
  putBlob(f.profile, diskOnlyHash, 'disk');
  takeLeases(f, ownerId, 'both', true);
  const before = fingerprint(f.profile, { ignoreShm: true });
  assertOrphans(await f.call(reconcile), 1, 4);
  assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
});

test('a failed drafts scan withholds orphans while retaining missing-blob diagnostics', async t => {
  const f = await fixture(t);
  putBlob(f.profile, diskOnlyHash, 'disk');
  put(ownerScopedPath('composer-drafts.json'), '{');
  const report = await f.call(reconcile);
  assert.equal(report.success, true);
  assertOrphans(report, 0, 0, true);
  assert.equal(report.missingCount, 1);
  assert.deepEqual(report.missingSamples, [ledgerOnlyHash + '.png']);
});

for (const state of ['pending boundary', 'unavailable owner'] as const) {
  test('reconciliation withholds orphans when draft protection has a ' + state, async t => {
    const f = await fixture(t);
    putBlob(f.profile, diskOnlyHash, 'disk');
    assertOrphans(await f.call(reconcile), 1, 4);
    if (state === 'pending boundary') f.cleanup.after(beginAppSessionBoundary());
    else configureHostOwner({ userDataDir: f.profile, ownerId: null });
    const report = await f.call(reconcile);
    assertOrphans(report, 0, 0, true);
    assert.deepEqual(report.missingSamples, [ledgerOnlyHash + '.png']);
  });
}

for (const persisted of [false, true]) {
  test('a released ' + (persisted ? 'persisted' : 'fresh') + ' runtime lease does not hide a later orphan', async t => {
    const f = await fixture(t);
    const formerOwner = 'former-fixture-owner';
    if (persisted) {
      const db = new Database(path.join(f.profile, 'cindy-host-runtime-' + formerOwner + '.lock.db'));
      try { db.exec('CREATE TABLE ownership_lock (id INTEGER PRIMARY KEY NOT NULL)'); } finally { db.close(); }
    }
    const lease = acquireHostRuntimeLease(f.profile, formerOwner);
    assert.equal(lease.held, true);
    lease.release();
    const before = ledgerFingerprint(lease.lockPath);
    assert.equal(before[0]![2] > 0n, persisted);
    assert.deepEqual(before.slice(1), [null, null, null]);
    takeLeases(f, ownerId, 'both');
    putBlob(f.profile, diskOnlyHash, 'disk');
    assertOrphans(await f.call(reconcile), 1, 4);
    assert.deepEqual(ledgerFingerprint(lease.lockPath), before);
    put(lease.lockPath + '-journal', 'unverified rollback sidecar');
    assertOrphans(await f.call(reconcile), 0, 0, true);
  });
}

test('acquiring a runtime lease on a lease-shaped account ledger does not hide its references', async t => {
  const f = await fixture(t);
  const peer = f.openLedger('host-runtime-collision.lock');
  peer.db.prepare("INSERT INTO media_refs VALUES (?, 'fixture', 'fixture')").run(diskOnlyHash);
  peer.read.close();
  peer.db.close();
  takeLeases(f, 'collision', 'runtime');
  putBlob(f.profile, diskOnlyHash, 'disk');
  const before = ledgerFingerprint(peer.filename);
  assertOrphans(await f.call(reconcile), 0, 0, true);
  assert.deepEqual(ledgerFingerprint(peer.filename), before);
});

test('switching accounts with Host leases never exposes a checkpointed shared blob as an orphan', async t => {
  const f = await fixture(t);
  const newOwner = 'fixture-owner-b';
  const next = f.openLedger(newOwner);
  f.read.close();
  f.db.close();
  f.attachOwner(newOwner, next.client);
  takeLeases(f, newOwner, 'both');
  assertOrphans(await f.call(reconcile), 0, 0);
  putBlob(f.profile, ledgerOnlyHash, 'account A media');
  const before = fingerprint(f.profile, { ignoreShm: true });
  assertOrphans(await f.call(reconcile), 0, 0);
  assert.equal(JSON.stringify(f.replies.at(-1)).includes(ledgerOnlyHash), false);
  assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
});

test('a checkpointed ledger for an explicit owner with a lease-shaped name leaves the result unknown', async t => {
  const f = await fixture(t);
  const owner = await resolveHostStartupOwner({
    explicitOwner: 'host-runtime-inactive-fixture.lock', userDataDir: f.profile,
  } as Parameters<typeof resolveHostStartupOwner>[0]);
  assert.equal(owner.mode, 'explicit');
  const peer = f.openLedger(owner.ownerId!);
  peer.db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 4, 0, 1, 1)").run(diskOnlyHash);
  peer.db.prepare("INSERT INTO media_refs VALUES (?, 'fixture', 'fixture')").run(diskOnlyHash);
  peer.read.close();
  peer.db.close();
  takeLeases(f, ownerId, 'both');
  putBlob(f.profile, diskOnlyHash, 'disk');
  const before = ledgerFingerprint(peer.filename);
  assert.ok(before[0]![2] > 0n);
  assert.deepEqual(before.slice(1), [null, null, null]);
  assertOrphans(await f.call(reconcile), 0, 0, true);
  assert.equal(JSON.stringify(f.replies.at(-1)).includes(diskOnlyHash), false);
  assert.deepEqual(ledgerFingerprint(peer.filename), before);
});

test('held reconciliation does not trust an inactive ledger while an in-memory rollback transaction is open', async t => {
  const f = await fixture(t);
  const file = ownerDatabasePath(f.profile, 'inactive-rollback-fixture');
  const writer = new Database(file);
  f.cleanup.after(() => writer.close());
  writer.exec(`
    PRAGMA page_size=1024;
    PRAGMA journal_mode=MEMORY;
    PRAGMA cache_size=8;
    CREATE TABLE media_blobs(hash TEXT);
    CREATE TABLE media_refs(hash TEXT, sequence INTEGER, padding BLOB);
  `);
  const add = writer.prepare('INSERT INTO media_refs VALUES (?, 0, zeroblob(720))');
  writer.transaction(() => {
    for (let row = 0; row < 256; row++) add.run('10'.repeat(32));
  })();
  putBlob(f.profile, diskOnlyHash, 'disk');

  const committed = ledgerFingerprint(file);
  writer.exec('BEGIN IMMEDIATE');
  try {
    writer.prepare('UPDATE media_refs SET hash=?, sequence=1 WHERE rowid=1').run(diskOnlyHash);
    writer.exec('UPDATE media_refs SET sequence=1');
    const pending = ledgerFingerprint(file);
    assert.notEqual(pending[0]![3], committed[0]![3], 'uncommitted pages reached the main file');
    assert.deepEqual(pending.slice(1), [null, null, null]);
    const report = await f.call(reconcile);
    assert.deepEqual(ledgerFingerprint(file), pending);
    assertOrphans(report, 0, 0, true);
  } finally {
    writer.exec('ROLLBACK');
  }
  assert.equal(ledgerFingerprint(file)[0]![3], committed[0]![3]);
  assertOrphans(await f.call(reconcile), 0, 0, true);
});

test('an unreadable ledger leaves the orphan count unknown and legacy paths stay private', async t => {
  const f = await fixture(t);
  put(path.join(f.profile, 'cindy-media', 'blobs', 'ab', diskOnlyHash + '.png'), 'unknown',
    new Date('2024-01-01T00:00:00Z'));
  put(ownerDatabasePath(f.profile, 'fixture-unreadable'), 'not a SQLite database');
  const add = f.db.prepare("INSERT INTO media_blobs VALUES (?, ?, 'image/png', 1, 0, 1, 1)");
  add.run('/tmp/private-fixture', '.png');
  add.run('C:\\private-fixture', '.png');
  add.run('21'.repeat(32), '/private-fixture');
  const before = fingerprint(f.profile, { ignoreShm: true });
  const report = await f.call('cindy-media:storage-reconcile');
  assert.equal(report.orphanCount, 0);
  assert.equal(report.orphanScanIncomplete, true);
  assert.deepEqual(report.orphanSamples, []);
  assert.equal(report.missingCount, 4);
  assert.deepEqual(report.missingSamples, [ledgerOnlyHash + '.png']);
  assert.equal(JSON.stringify(f.replies.at(-1)).includes('private-fixture'), false);
  assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
});

test('fixed-cache hard links count once and unowned shared inodes are not counted', async t => {
  const f = await fixture(t);
  const cache = chatAttachmentOwnerCacheRoot(f.profile, ownerId);
  const file = path.join(cache, 'a.bin');
  put(file, 'owned');
  fs.mkdirSync(path.join(cache, 'deep'));
  fs.linkSync(file, path.join(cache, 'deep', 'alias.bin'));
  const outside = path.join(f.root, 'outside.bin');
  put(outside, 'unowned', new Date('2024-01-01T00:00:00Z'));
  fs.linkSync(outside, path.join(cache, 'outside.bin'));
  const bucket = path.join(f.profile, 'cindy-media', 'blobs', 'ab');
  fs.mkdirSync(bucket, { recursive: true });
  fs.linkSync(outside, path.join(bucket, diskOnlyHash + '.png'));
  const stats = await f.call('cindy-media:storage-stats');
  assert.deepEqual(stats.fixedCaches.chatAttachments, { bytes: 5, fileCount: 1 });
  const report = await f.call('cindy-media:storage-reconcile');
  assert.equal(report.orphanCount, 0);
  assert.equal(report.orphanScanIncomplete, true);
});

test('cache and blob enumerations refuse results from replaced directories', async t => {
  const f = await fixture(t);
  const cache = chatAttachmentOwnerCacheRoot(f.profile, ownerId);
  const bucket = path.join(f.profile, 'cindy-media', 'blobs', 'ab');
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(bucket, { recursive: true });
  const replace = new Set([cache, bucket]);
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir: string, ...args: Tail<Parameters<typeof readdir>>) => {
    if (replace.delete(dir)) {
      fs.renameSync(dir, dir + '-retired');
      fs.mkdirSync(dir);
      put(path.join(dir, 'unexpected.bin'), 'changed');
    }
    return readdir(dir, ...args);
  });
  await assert.rejects(f.call('cindy-media:storage-stats'), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.call('cindy-media:storage-reconcile'), { code: 'PRECONDITION_FAILED' });
});

for (const channel of ['cindy-media:storage-stats', 'cindy-media:storage-reconcile'] as const) {
  test(channel + ' first WAL read preserves the main DB, WAL and business changes counter', async t => {
    const f = await fixture(t);
    assert.ok(fs.statSync(f.filename + '-wal').size > 32);
    assert.ok(fs.existsSync(f.filename + '-shm'));
    const before = fingerprint(f.profile, { ignoreShm: true });
    const changes = f.read.prepare<[], { count: number }>('SELECT total_changes() AS count').get()!.count;
    const report = await f.call(channel);
    assert.equal(report.success, true);
    assert.equal(f.read.prepare<[], { count: number }>('SELECT total_changes() AS count').get()!.count, changes);
    assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
    assert.ok(fs.existsSync(f.filename + '-shm'));
  });
}

test('a checkpointed inactive WAL ledger can confirm a definite orphan without opening sidecars', async t => {
  const f = await fixture(t);
  const foreign = ownerDatabasePath(f.profile, 'inactive # fixture');
  const db = new Database(foreign);
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE media_blobs (hash TEXT); CREATE TABLE media_refs (hash TEXT)');
  } finally { db.close(); }
  assert.equal(fs.existsSync(foreign + '-wal'), false);
  putBlob(f.profile, diskOnlyHash, 'disk');
  const before = fingerprint(f.profile, { ignoreShm: true });
  assertOrphans(await f.call(reconcile), 1, 4);
  assert.equal(fs.existsSync(foreign + '-shm'), false);
  assert.deepEqual(fingerprint(f.profile, { ignoreShm: true }), before);
});

test('inactive ledger lookups exclude blob and reference matches across candidate batches', async t => {
  const f = await fixture(t);
  const peer = f.openLedger('peer-multiple-batches');
  const candidateHashes = Array.from({ length: 257 }, (_, index) => index.toString(16).padStart(64, '0'));
  try {
    peer.db.exec('CREATE INDEX media_refs_hash_idx ON media_refs(hash)');
    peer.db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', 4, 0, 1, 1)").run(candidateHashes[0]);
    const add = peer.db.prepare("INSERT INTO media_refs VALUES (?, 'fixture', 'fixture')");
    add.run(candidateHashes[256]);
    add.run(candidateHashes[256]);
    add.run(ledgerOnlyHash);
  } finally {
    peer.read.close();
    peer.db.close();
  }
  for (const hash of candidateHashes) putBlob(f.profile, hash, 'disk');
  const before = ledgerFingerprint(peer.filename);
  assertOrphans(await f.call(reconcile), 255, 1020);
  assert.deepEqual(ledgerFingerprint(peer.filename), before);
});

function openForeignWal({ cleanup }: Awaited<ReturnType<typeof fixture>>, file: string) {
  const db = new Database(file);
  cleanup.after(() => { if (db.open) db.close(); });
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE media_blobs (hash TEXT); CREATE TABLE media_refs (hash TEXT)');
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.prepare('INSERT INTO media_refs VALUES (?)').run(diskOnlyHash);
  return db;
}

function ledgerFingerprint(file: string): ([bigint, bigint, bigint, string] | null)[] {
  return ['', '-wal', '-shm', '-journal'].map(suffix => {
    const entry = file + suffix;
    const stat = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.ino, stat.mtimeNs, stat.size, createHash('sha256').update(fs.readFileSync(entry)).digest('hex')] : null;
  });
}

for (const mode of ['empty SHM', 'copied SHM']) {
  test('held reconciliation leaves the inactive WAL and ' + mode + ' byte-for-byte intact', async t => {
    const f = await fixture(t);
    const sourcePath = path.join(f.root, 'source.sqlite');
    const source = openForeignWal(f, sourcePath);
    const foreign = ownerDatabasePath(f.profile, 'fixture-copied');
    for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(sourcePath + suffix, foreign + suffix);
    if (mode === 'empty SHM') fs.truncateSync(foreign + '-shm', 0);
    source.close();
    assert.ok(fs.statSync(foreign + '-wal').size > 32);
    putBlob(f.profile, diskOnlyHash, 'disk');
    const before = ledgerFingerprint(foreign);
    const report = await f.call(reconcile);
    assert.deepEqual(ledgerFingerprint(foreign), before);
    assertOrphans(report, 0, 0, true);
  });
}

test('held reconciliation creates no sidecar when an inactive writer closes during preflight', async t => {
  const f = await fixture(t);
  const foreign = ownerDatabasePath(f.profile, 'fixture-finishing');
  const writer = openForeignWal(f, foreign);
  putBlob(f.profile, diskOnlyHash, 'disk');
  let afterClose: ReturnType<typeof ledgerFingerprint> | undefined;
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file: Parameters<typeof lstat>[0], ...args: Tail<Parameters<typeof lstat>>) => {
    const stat = lstat(file, ...args);
    if (file === foreign + '-journal' && writer.open) {
      writer.close();
      afterClose = ledgerFingerprint(foreign);
    }
    return stat;
  });
  const report = await f.call(reconcile);
  assert.ok(afterClose, 'the inactive writer closed after the sidecar observations began');
  assert.deepEqual(afterClose.slice(1), [null, null, null]);
  assert.deepEqual(ledgerFingerprint(foreign), afterClose);
  assertOrphans(report, 0, 0, true);
});

test('held reconciliation stays physically read-only when WAL appears after preflight', async t => {
  const f = await fixture(t);
  const sourcePath = path.join(f.root, 'source.sqlite');
  const source = openForeignWal(f, sourcePath);
  const foreign = ownerDatabasePath(f.profile, 'fixture-late-write');
  fs.copyFileSync(sourcePath, foreign);
  putBlob(f.profile, diskOnlyHash, 'disk');
  let afterPublish: ReturnType<typeof ledgerFingerprint> | undefined;
  let published = false;
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file: Parameters<typeof lstat>[0], ...args: Tail<Parameters<typeof lstat>>) => {
    const stat = lstat(file, ...args);
    if (file === foreign + '-journal' && !published) {
      published = true;
      fs.copyFileSync(sourcePath + '-wal', foreign + '-wal');
      fs.writeFileSync(foreign + '-shm', '');
      afterPublish = ledgerFingerprint(foreign);
    }
    return stat;
  });
  const report = await f.call(reconcile);
  assert.ok(afterPublish, 'the inactive WAL appeared after the sidecar observations');
  assert.deepEqual(ledgerFingerprint(foreign), afterPublish);
  assertOrphans(report, 0, 0, true);
});

for (const location of ['fixed cache', 'blob root', 'blob bucket']) {
  test('a vanishing ' + location + ' during enumeration returns HTTP 409', async t => {
    const f = await fixture(t);
    const bucket = path.join(f.profile, 'cindy-media', 'blobs', 'ab');
    const cache = chatAttachmentOwnerCacheRoot(f.profile, ownerId);
    fs.mkdirSync(bucket, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    const target = location === 'fixed cache' ? cache : location === 'blob root' ? path.dirname(bucket) : bucket;
    const readdir = fs.promises.readdir;
    let removed = false;
    t.mock.method(fs.promises, 'readdir', async (dir: Parameters<typeof readdir>[0], ...args: Tail<Parameters<typeof readdir>>) => {
      if (dir === target && !removed) {
        fs.renameSync(dir, dir + '-retired');
        removed = true;
      }
      return readdir(dir, ...args);
    });
    const channel = location === 'fixed cache' ? stats : reconcile;
    await assert.rejects(f.call(channel), { code: 'PRECONDITION_FAILED' });
    assert.equal(removed, true);
    assert.equal(f.replies.at(-1)!.status, 409);
  });
}

test('cindy-media:engine-session-usage scans local engine files read-only over Host HTTP and rejects owner switch', async t => {
  const f = await fixture(t);
  f.db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      working_dir TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      agent_kind TEXT NOT NULL,
      remote_host_id TEXT,
      agent_device_id TEXT,
      cleared_at INTEGER,
      user_send_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_meta TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const piExclusive = path.join(f.root, 'pi', 'exclusive.jsonl');
  const piShared = path.join(f.root, 'pi', 'shared.jsonl');
  put(piExclusive, 'x'.repeat(320));
  put(piShared, 'y'.repeat(180));
  put(`${f.filename}.slimming-backup`, 'b'.repeat(512));

  const insert = f.db.prepare(
    `INSERT INTO sessions (id, title, status, sdk_session_id, agent_kind, created_at, updated_at)
     VALUES (?, ?, 'active', ?, 'pi', 1000, ?)`,
  );
  insert.run('s-1', 'Exclusive Pi', piExclusive, 2000);
  insert.run('s-2', 'Shared Pi A', piShared, 3000);
  insert.run('s-3', 'Shared Pi B', piShared, 4000);
  const before = fingerprint(f.root, { ignoreShm: true });

  const usage = await f.call('cindy-media:engine-session-usage');
  assert.equal(usage.success, true);
  assert.equal(usage.totalBytes, 500);
  assert.equal(usage.reclaimableBytes, 320);
  assert.equal(usage.sharedOrAmbiguousBytes, 180);
  assert.equal(usage.totalFiles, 2);
  assert.equal(usage.sessionCount, 3);
  assert.deepEqual(usage.backups, { bytes: 512, fileCount: 1 });
  assert.deepEqual(usage.sessions.map(row => [row.sessionId, row.bytes, row.hasSharedFiles]), [
    ['s-1', 320, false],
    ['s-3', 180, true],
    ['s-2', 180, true],
  ]);
  assert.deepEqual(fingerprint(f.root, { ignoreShm: true }), before);

  f.switchOwner();
  await assert.rejects(f.call('cindy-media:engine-session-usage'), { code: 'OWNER_CHANGED' });
});

test('cindy-media:engine-session-usage does not fall back to unscoped Codex homes when thread-index location is damaged', async t => {
  const f = await fixture(t);
  f.db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      working_dir TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      agent_kind TEXT NOT NULL,
      remote_host_id TEXT,
      agent_device_id TEXT,
      cleared_at INTEGER,
      user_send_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_meta TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const threadId = '019a1111-2222-7333-8444-555555555555';
  const codexHome = path.join(f.profile, 'codex-home');
  const rollout = path.join(codexHome, 'sessions', '2026', '12', '10', `rollout-2026-12-10T00-00-00-${threadId}.jsonl`);
  put(rollout, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n' + 'z'.repeat(400));
  const stateDb = new Database(path.join(codexHome, 'state_5.sqlite'));
  stateDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, sandbox_policy TEXT, approval_mode TEXT, tokens_used INTEGER, has_user_event INTEGER, archived INTEGER, archived_at INTEGER, git_sha TEXT, git_branch TEXT, git_origin_url TEXT, cli_version TEXT, first_user_message TEXT, agent_nickname TEXT, agent_role TEXT, memory_mode TEXT)');
  stateDb.prepare('INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, archived, cli_version, first_user_message, memory_mode) VALUES (?, ?, 1, 1, \'cli\', \'openai\', \'/repo\', \'Codex\', \'{}\', \'never\', 0, 1, 0, \'1\', \'\', \'enabled\')').run(threadId, rollout);
  stateDb.close();

  const ownerHash = createHash('sha256').update(ownerId).digest('hex');
  const locationFile = path.join(f.profile, 'codex-accounts', ownerHash, 'thread-index', 'locations', `${threadId}.json`);
  put(locationFile, '{damaged-location-index');

  f.db.prepare(
    `INSERT INTO sessions (id, title, status, sdk_session_id, agent_kind, created_at, updated_at)
     VALUES ('s-codex-damaged', 'Damaged Codex', 'active', ?, 'codex', 1000, 2000)`,
  ).run(threadId);
  const before = fingerprint(f.root, { ignoreShm: true });

  const usage = await f.call('cindy-media:engine-session-usage');
  assert.equal(usage.success, true);
  assert.equal(usage.totalBytes, 0);
  assert.equal(usage.sessionCount, 0);
  assert.deepEqual(fingerprint(f.root, { ignoreShm: true }), before);
});
