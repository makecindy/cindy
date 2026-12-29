import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, isAppSessionBoundaryPending, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { chatAttachmentOwnerCacheRoot } from '../../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { createMediaDraftProtector, type MediaDocument, type MediaDraftPorts } from './mediaDraftProtector.js';
import { createMediaProtectionInventory } from './mediaProtectionInventory.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';

const ownerId = 'owner';
const entry: HostIpcEntry = {
  channel: 'fixture:inventory', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write',
  params: [{ type: 'string' }, { type: 'json' }], result: { type: 'json' },
};

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function close(server: http.Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext, legacy = false) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'media-inventory-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let held = false;
  let generation = 0;
  const hold = () => { held = true; generation++; };
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.equal(fs.realpathSync.native(profile), profile); },
    async verifyRetirement(root) {
      assert.equal(root, profile);
      assert.deepEqual(fs.readdirSync(importSource), []);
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId });

  const db = new Database(path.join(profile, 'media.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const reinstall = () => setCurrentDbClient(client, ownerId);
  reinstall();
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });

  for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
    const old = process.env[name];
    process.env[name] = tmp;
    cleanup.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  db.exec('CREATE TABLE media_refs(file TEXT PRIMARY KEY)');
  const owner = getActiveDataOwnerPushStamp;
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const temp = path.join(tmp, 'cindy-no-session');
  const account = ownerScopedPath(profile, ownerId);
  const roots = [profile, account, ownerScopedPath(profile, 'other'), path.join(temp, '1')];
  const cache = chatAttachmentOwnerCacheRoot(profile, ownerId);
  fs.mkdirSync(cache, { recursive: true });
  const stage = () => {
    const file = path.join(cache, randomUUID() + '.bin');
    fs.writeFileSync(file, 'attachment');
    return file;
  };
  const victim = stage();
  const queue = (root: string) => path.join(root, 'desktop-remote-outbox.json');
  const composer = (root: string) => path.join(root, 'composer-drafts.json');
  const blob = (n: number) => 'cindy-media://blobs/' + String(n).repeat(64) + '.png';
  const protectedFiles = roots.flatMap((root, i) => {
    fs.mkdirSync(root, { recursive: true });
    const file = stage(), stagedPath = stage();
    fs.writeFileSync(queue(root), JSON.stringify({ version: 1, nextSeq: 2, records: [
      { kind: 'message', sessionId: 's', deviceId: 'device', clientId: 'c', createdAt: Date.now(),
        queued: { clientId: 'c', content: '', createdAt: 'now', attachments: [
          { id: 'a', name: 'a', category: 'image', url: blob(i), path: file },
        ] } },
    ] }));
    fs.writeFileSync(composer(root), JSON.stringify({ version: 1, drafts: {
      s: { sessionKey: 's', text: '', updatedAt: 1, revision: 1, attachments: [
        { id: 'a', name: 'a', size: 1, addedAt: 1, category: 'image', stagedPath, mediaUrl: blob(i + 4) },
      ] },
    } }));
    return [file, stagedPath];
  });
  const documents = new Map<object, MediaDocument>();
  const requests = new WeakMap<object, MediaDocument>();
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent, release: lease.release } : lease;
  let revision = 0;
  const ports: Parameters<typeof createMediaProtectionInventory>[0] = {
    profile, admission: () => admission, captureDocument: ctx => requests.get(ctx) ?? null,
    activeDocuments: () => ({ revision, documents: [...documents.values()] }),
    authority: { readOwnerStamp: owner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      assertWritable: () => lease.assertCurrent(), profileHoldGeneration: () => generation },
  };
  const state: { before?: () => void; after?: () => unknown; check?: () => void; reads: number } = { reads: 0 };
  const inventory = createMediaProtectionInventory(ports);
  const unexpected = (): never => assert.fail('Unexpected media capability');
  const captureMedia: MediaDraftPorts['captureMedia'] = () => ({
    database: client.drizzle, maintenance: unexpected, progress: unexpected,
    wallpaper: { cached: unexpected, temp: unexpected, cdn: unexpected, request: unexpected, log: console,
      publish: unexpected, download: unexpected },
    companion: { clear: unexpected, drop: unexpected, patch: unexpected, recycle: unexpected },
    clearGlobalWallpaper: unexpected, clearCustomSelectionUnlessPlaylistActive: unexpected, appearance: unexpected,
    source: { isPathAllowed: unexpected, realpath: unexpected, stat: unexpected, openSource: unexpected },
    openGrantedImage: unexpected, ownsSession: unexpected,
    canDiscard(file) {
      state.reads++;
      const referenced = db.prepare('SELECT 1 FROM media_refs WHERE file=?').get(file);
      state.before?.();
      return !referenced;
    },
  });
  const bridge = createMediaDraftProtector({ ...ports, captureMedia, captureOutbox: inventory.captureOutbox });
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner, assertWritable: () => lease.assertCurrent(),
    bindings: { [entry.channel]: async ([action, input], ctx) => {

      const captured = controllers.captureDocument(ctx, owner, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(captured);
      const { registration } = captured;
      if (!documents.has(registration)) {
        documents.set(registration, { documentId: registration.document, generation: ++revision,
          owner: registration.owner, identity: registration, signal: registration.signal,
          assertCurrent: () => registration.signal.throwIfAborted() });
        registration.signal.addEventListener('abort', () => { documents.delete(registration); revision++; }, { once: true });
      }
      const doc = documents.get(registration)!;
      requests.set(ctx, doc);
      if (action === 'join') return true;
      if (action === 'report') {
        bridge.enrollDocument(doc);
        inventory.reportDraftUrls(doc, input);
        return bridge.reportDraftUrls(doc, input);
      }
      if (action === 'cleanup') {
        await bridge.bindings['chat-attachment:cleanup']([input], ctx);
        return true;
      }
      return inventory.withSnapshot(ctx, async snapshot => {
        assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.sources) && Object.isFrozen(snapshot.urls));
        state.check = snapshot.assertCurrent;
        state.before?.();
        if (action === 'verify') snapshot.assertCurrent();
        if (action === 'forge') ({ ...snapshot, complete: true }).assertCurrent();
        await state.after?.();
        return { complete: snapshot.complete, urls: snapshot.urls, files: snapshot.stagedPaths, sources: snapshot.sources };
      });
    } },
  });
  const secret = randomUUID();
  const server = createHostServer({
    instanceId: 'host', token: secret, ipcRoute: route, events: createEventHub(), readSessionOwnerStamp: owner,
    isOwnerReady: () => !!owner().dataOwnerId,
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument(document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) {
          return disconnect.registerDocument(document, owner(), deliver);
        },
      });
    },
  });
  const host = await listen(server);
  cleanup.after(() => close(server));

  async function open() {
    const stream = new AbortController();
    const stamp = owner();
    const doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const events = await fetch(host + '/events?protocol=2&confirmations=1', { headers, signal: stream.signal });
    assert.equal(events.status, 200);
    const reading = events.text().catch(error => {
      if (!stream.signal.aborted) throw error;
    });
    cleanup.after(async () => { stream.abort(); await reading; });
    async function post(channel: string, input: object, connection: string = headers['x-cindy-model-connection'], web = false) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(web ? { origin: host } : {}), 'content-type': 'application/json', 'x-cindy-model-connection': connection,
          'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result?: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');

    const invoke = (action: string, input: object = [], connection?: string, web = false) =>
      post(entry.channel, { args: [action, input], documentTicket: ticket }, connection, web) as Promise<{
        complete: boolean; urls: string[]; files: string[]; sources: { path: string; revision: string | null }[];
      }>;
    await invoke('join');
    return { invoke, connection: headers['x-cindy-model-connection'],
      navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }) };
  }
  const a = await open();
  await a.invoke('report');
  return { open, a, state, roots, profile, temp, queue, composer, account, cache, blob, victim, protectedFiles,
    hold, reinstall, lease, db, stage };
}

test('real profile, owner and no-session queues and drafts protect staged paths under the publication lock', async t => {
  const f = await fixture(t);
  const b = await f.open();
  await b.invoke('report', [f.victim]);
  const snapshot = await f.a.invoke('verify');
  assert.ok(snapshot.complete);
  assert.deepEqual(new Set(snapshot.files), new Set(f.protectedFiles));
  assert.deepEqual(new Set(snapshot.urls), new Set([...f.protectedFiles.map((_, i) => f.blob(i)), f.victim]));
  for (const root of f.roots) for (const file of [root, f.queue(root), f.composer(root)]) {
    assert.ok(snapshot.sources.find(s => s.path === file)?.revision);
  }
  assert.throws(f.state.check!);
  await f.a.invoke('cleanup', [...f.protectedFiles, f.victim]);
  assert.ok([...f.protectedFiles, f.victim].every(file => fs.existsSync(file)));
  await b.invoke('report');
  f.db.prepare('INSERT INTO media_refs VALUES (?)').run(f.victim);
  await f.a.invoke('cleanup', [f.victim]);
  assert.ok(fs.existsSync(f.victim));
  f.db.exec('DELETE FROM media_refs');
  await f.a.invoke('cleanup', [f.victim]);
  assert.ok(!fs.existsSync(f.victim));
});

test('unreported second window blocks removal until a fresh report or document retirement', async t => {
  const f = await fixture(t);
  const b = await f.open();
  assert.equal((await f.a.invoke('inspect')).complete, false);
  await assert.rejects(f.a.invoke('cleanup', [f.victim]));
  assert.ok(fs.existsSync(f.victim));
  await assert.rejects(f.a.invoke('verify', [], b.connection), /403/);
  await assert.rejects(f.a.invoke('verify', [], randomUUID()), /403/);
  await assert.rejects(f.a.invoke('verify', [], undefined, true), /403/);
  await b.navigate();
  assert.ok((await f.a.invoke('verify')).complete);
});

test('missing owner queue cannot borrow a real queue from another account or a placeholder', async t => {
  const f = await fixture(t);
  fs.unlinkSync(f.queue(f.account));
  assert.equal((await f.a.invoke('inspect')).complete, false);
  await assert.rejects(f.a.invoke('cleanup', [f.victim]));
  for (const root of f.roots) if (root !== f.account) fs.unlinkSync(f.queue(root));
  assert.equal((await f.a.invoke('inspect')).complete, false);
  assert.ok(fs.existsSync(f.victim));
});

test('incomplete inventory cannot authorize cleanup even with a forged complete flag', async t => {
  const f = await fixture(t);
  fs.unlinkSync(f.queue(f.account));
  assert.equal((await f.a.invoke('inspect', { complete: true })).complete, false);
  await assert.rejects(f.a.invoke('forge', { complete: true }));
});

test('unreadable queues, malformed drafts and linked files never count as clean', async t => {
  const f = await fixture(t);
  const draft = f.composer(f.profile);
  const file = f.queue(f.roots[3]);
  const saved = fs.readFileSync(file);
  fs.writeFileSync(file, '{"version":1}');
  await assert.rejects(f.a.invoke('cleanup', [f.victim]));
  fs.writeFileSync(file, saved);
  fs.writeFileSync(draft, '{"version":1,"drafts":{"s":{}}}');
  await assert.rejects(f.a.invoke('cleanup', [f.victim]));
  fs.unlinkSync(draft);
  fs.linkSync(file, draft);
  await assert.rejects(f.a.invoke('inspect'));
  fs.unlinkSync(draft);
  fs.symlinkSync(f.account, path.join(f.temp, 'link'), 'junction');
  await assert.rejects(f.a.invoke('inspect'));
  assert.ok(fs.existsSync(f.victim));
});

for (const cause of ['new root', 'directory replacement', 'new file', 'removed file', 'edited file', 'publication', 'hold']) {
  test('last check before unlink rejects ' + cause, async t => {
    const f = await fixture(t);
    const empty = path.join(f.temp, '2');
    fs.mkdirSync(empty);
    const revision = createMediaPublicationLock(() => f.profile).revisionPath();
    f.state.before = () => {
      f.state.before = undefined;
      if (cause === 'new root') fs.mkdirSync(path.join(f.temp, '3'));
      if (cause === 'directory replacement') {
        fs.renameSync(empty, path.join(f.profile, 'moved'));
        fs.mkdirSync(empty);
      }
      if (cause === 'new file') fs.copyFileSync(f.composer(f.profile), f.composer(empty));
      if (cause === 'removed file') fs.unlinkSync(f.composer(f.profile));
      if (cause === 'edited file') fs.appendFileSync(f.composer(f.account), ' ');
      if (cause === 'publication') fs.writeFileSync(revision, randomUUID());
      if (cause === 'hold') f.hold();
    };
    await assert.rejects(f.a.invoke('cleanup', [f.victim]));
    assert.equal(f.state.reads, 1);
    assert.ok(fs.existsSync(f.victim));
  });
}

test('published revision and physical lock cover collection and the final write guard', async t => {
  const f = await fixture(t);
  const lock = createMediaPublicationLock(() => f.profile);
  await lock.withMediaLock(async publish => publish());
  const snapshot = await f.a.invoke('verify');
  assert.ok(snapshot.sources.find(s => s.path === lock.revisionPath())?.revision);
  f.state.before = () => fs.writeFileSync(path.join(f.profile, '.outbox-media.lock'), JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
  await assert.rejects(f.a.invoke('verify'));
});

test('a read may finish across hold alone while the next cleanup cannot start', async t => {
  const f = await fixture(t);
  f.state.after = f.hold;
  assert.ok((await f.a.invoke('verify')).complete);
  await assert.rejects(f.a.invoke('cleanup', [f.victim]));
  assert.equal(f.state.reads, 0);
  assert.ok(fs.existsSync(f.victim));
});

for (const cause of ['legacy hold', 'reinstall', 'release', 'navigation', 'owner', 'generation', 'directory']) {
  test('read delivery refuses ' + cause, async t => {
    const f = await fixture(t, cause === 'legacy hold');
    f.state.after = async () => {
      if (cause === 'legacy hold') f.hold();
      if (cause === 'reinstall') f.reinstall();
      if (cause === 'release') await f.lease.release();
      if (cause === 'navigation') await f.a.navigate();
      if (cause === 'owner') commitVolatileAppSession('cloud', 'other', true);
      if (cause === 'generation') commitVolatileAppSession('cloud', ownerId, true);
      if (cause === 'directory') fs.mkdirSync(path.join(f.temp, '4'));
    };
    await assert.rejects(f.a.invoke('verify'));
    assert.ok(f.state.check);
  });
}
