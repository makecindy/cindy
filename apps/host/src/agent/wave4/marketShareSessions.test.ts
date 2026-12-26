import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { ghostInstallApprovalToken } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { createHostGhostManager } from '../../plugins-installed.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServerApi } from '../../server-api.js';
import { createHostServer } from '../../server.mjs';
import { createSnapshotProcess } from '../../snapshot-process.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createAccountMarketOwnerBridge } from './accountMarketOwnerBridge.js';
import { createMarketShareSessions } from './marketShareSessions.js';

const ownerId = 'owner';
const upload = '/api/local-plugin-shares/uploads';
const put = '/dev-local/member-upload';
const publish = '/api/shares';
const snapshotId = 'S'.repeat(32);
const pluginId = 'c' + 'a'.repeat(24);
const operation = 'original-local-share';
const shareId = 's'.repeat(32);
const entry: HostIpcEntry = {
  channel: 'fixture:market-share', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write',
  params: [{ type: 'string' }], result: { type: 'json' },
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
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'market-session-')));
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
  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId });
  cleanup.after(() => manager.disposeNotificationIndex());
  const source = await writeTestCindyPackage(path.join(tmp, 'tool.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'shared-tool', name: 'Shared tool', kind: 'chip',
    version: '1.0.0', entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  });
  const installed = await manager.install(source, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok(!('rejection' in installed));
  const instance = installedGhostStoragePart(installed.ghost);
  const expected = { version: '1.0.0', approvalToken: ghostInstallApprovalToken(installed.ghost.approval) };
  const ledger = new PluginMarketLedger(path.join(ownerScopedPath(profile, ownerId), 'plugin-market', 'ledger.v1.json'));
  const revise = () => ledger.upsertInstallation({ pluginId, ghostId: 'another', releaseId: 'release-1',
    version: '1.0.0', sha256: 'b'.repeat(64), scope: 'public', organizationId: null, source: 'market',
    installed: true, updatedAt: new Date().toISOString() });
  const db = new Database(path.join(tmp, 'fixture.db'));
  cleanup.after(() => db.close());
  db.exec('CREATE TABLE vault (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const store = {
    read(id: string) { return (db.prepare('SELECT value FROM vault WHERE id = ?').pluck().get(id) as string | undefined) ?? null; },
    write(id: string, value: string) { db.prepare('INSERT OR REPLACE INTO vault VALUES (?, ?)').run(id, value); },
    remove(id: string) { db.prepare('DELETE FROM vault WHERE id = ?').run(id); },
  };
  store.write(ownerId, randomUUID());
  const token = () => store.read(ownerId)!;
  const snapshot = {
    schemaVersion: 1, snapshotId, ghostId: 'shared-tool', version: expected.version, name: 'Shared tool',
    description: null, author: null, icon: null, createdAt: '2026-10-28T00:00:00.000Z', sizeBytes: 1,
    sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64),
  };
  const paths: string[] = [];
  const state = {
    beforeReply: undefined as undefined | ((route: string) => void | Promise<void>),
    retired: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(),
    afterLocalCall: undefined as undefined | (() => Promise<void>),
    prematureClose: false, returnedId: snapshotId, uploaded: '', closes: 0, callers: [] as number[],
    unavailableRoute: '',
  };
  const upstream = http.createServer(async (req, res) => {
    const route = req.url!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    paths.push(route);
    await state.beforeReply?.(route);
    if (route === state.unavailableRoute) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    const json = (value: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (route === put) {
      assert.equal(req.method, 'PUT');
      assert.equal(req.headers.authorization, undefined);
      state.uploaded = createHash('sha256').update(bytes).digest('hex');
      return json({});
    }
    const body = bytes.length ? JSON.parse(bytes.toString()) : {};
    const anonymous = route === publish && body.kind === 'plugin' && !body.includeAttribution;
    assert.ok(anonymous ? !req.headers.authorization : req.headers.authorization === 'Bearer ' + token());
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    if (route === '/api/local-plugin-shares/' + snapshotId) return json({ ...snapshot, snapshotId: state.returnedId });
    if (route === '/api/local-plugin-shares/check') return json({ status: 'upload_required', contentSha256: body.contentSha256 });
    if (route === upload) {
      Object.assign(snapshot, { sha256: body.sha256, contentSha256: body.contentSha256, sizeBytes: body.sizeBytes });
      return json({ status: 'uploading', snapshotId, expiresAt, putUrl: base + put,
        headers: { 'Content-Type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' } });
    }
    if (route === upload + '/' + snapshotId + '/commit') return json({ status: 'ready', snapshotId, expiresAt, snapshot });
    assert.equal(route, publish);
    return json({ schemaVersion: 1, kind: body.kind, shareId, includeAttribution: body.includeAttribution,
      url: base + '/s/' + shareId, imageSvg: '<svg />', snapshot, plugin: { schemaVersion: 1, pluginId,
        name: 'Example', description: null, author: null, version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } });
  });
  const base = await listen(upstream);
  cleanup.after(() => close(upstream));
  const owner = getActiveDataOwnerPushStamp;
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const account = createAccountMarketOwnerBridge({
    store, profileDir: profile, buildRegion: 'global', admission: () => admission,
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = owner();
      return { id, epoch, realm: 'global', passportId: id && 'passport-' + id };
    },
    document: () => assert.fail('Unexpected lifecycle call'),
    profileHoldGeneration: () => generation, assertWritable: () => lease.assertCurrent(),
    accessToken: token, clientOptions: () => assert.fail('Unexpected authentication request'),
    logWarn: message => assert.fail(message),
  });
  cleanup.after(() => account.close());
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const sessions = createMarketShareSessions({
    account: { registerShare(sources, registration) {
      state.callers.push(registration.caller);
      registration.signal.addEventListener('abort', () => state.retired.resolve(), { once: true });
      const delegate = account.registerShare(sources, registration);
      let active = 0;
      return {
        ...delegate,
        async 'plugin-market:prepare-local-share'(...args) {
          active++;
          try { return await delegate['plugin-market:prepare-local-share'](...args); }
          finally { await state.afterLocalCall?.(); active--; }
        },
        async close() {
          state.prematureClose ||= active > 0;
          await delegate.close();
          state.closes++;
          state.closed.resolve();
        },
      };
    } },
    sources: {
      manager: () => manager, tempRoot: tmp, packaged: false, version: '1.0.0',
      endpoints: () => ({ plugin: base, share: base, region: 'global', realm: 'global', membership: 'first' }),
      request: createHostServerApi({ token, locale: () => 'zh-CN',
        refresh: async () => assert.fail('Unexpected refresh'), invalidate: async () => assert.fail('Unexpected invalidation') }),
    },
    scope(ctx) {
      const captured = controllers.captureDocument(ctx, owner, { assertCurrent: lease.assertDeliveryCurrent });
      if (!captured) return null;
      const before = generation;
      return { ...captured, assertBeforeCommit() {
        captured.assertCurrent();
        lease.assertCurrent();
        assert.equal(before, generation);
      } };
    },
  });
  cleanup.after(() => sessions.close());
  const route = createHostIpcRoute({
    instanceId: 'host', entries: [entry], readOwnerStamp: owner, assertWritable: () => lease.assertCurrent(),
    bindings: { [entry.channel]: async ([input], ctx) => {
      const [action, id = operation, binding] = String(input).split(':');
      switch (action) {
        case 'public': return sessions['plugin-market:prepare-share'](ctx, pluginId, { includeAttribution: false });
        case 'detail': return sessions['plugin-market:local-share-detail'](ctx, snapshotId);
        case 'prepare':
        case 'confirm': return sessions['plugin-market:prepare-local-share'](
          ctx, instance, id, { includeAttribution: false }, binding ? { ...expected, approvalToken: binding } : expected, action === 'confirm');
        case 'release':
          await sessions['plugin-market:release-local-share'](ctx, id);
          return true;
        default: assert.fail('Unexpected operation');
      }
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
    async function post(channel: string, input: object, connection: string = headers['x-cindy-model-connection']) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-cindy-model-connection': connection,
          'x-cindy-ipc-document': doc, 'x-cindy-ipc-contract': hostIpcFingerprint(entry) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result?: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    return {
      connection: headers['x-cindy-model-connection'],
      invoke: (action: string, connection?: string) => post(entry.channel, { args: [action], documentTicket: ticket }, connection),
      share: (action: string, id: string, approvalToken = '') =>
        post(entry.channel, { args: [[action, id, approvalToken].join(':')], documentTicket: ticket }),
      navigate: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
      disconnect: () => stream.abort(),
    };
  }
  return { open, state, paths, snapshot, hold, revise, manager, release: occupancy.release, sessions,
    staging: () => fs.readdirSync(tmp).filter(f => f.startsWith('cindy-local-share-')),
    url: base + '/s/' + shareId };
}

test('two native documents keep their own caller and only the issuer releases a pending confirmation', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open();
  await assert.rejects(a.invoke('public', randomUUID()), /403/);
  await assert.rejects(a.invoke('public', b.connection));
  await assert.rejects(a.invoke('public', ''), /403/);
  assert.deepEqual(f.paths, []);
  assert.deepEqual(await a.invoke('prepare'), { confirmationRequired: true });
  assert.deepEqual(await b.invoke('detail'), f.snapshot);
  await assert.rejects(b.invoke('release'));
  await assert.rejects(b.invoke('confirm'));
  const shared = await a.invoke('confirm');
  assert.equal((shared as { url: string }).url, f.url);
  assert.equal(f.state.uploaded, f.snapshot.sha256);
  assert.deepEqual(f.staging(), []);
  assert.equal(await a.invoke('release'), true);
  await assert.rejects(a.invoke('confirm'));
  assert.equal(f.paths.filter(p => p === publish).length, 1);
  assert.equal(f.state.callers.length, 2);
  assert.equal(new Set(f.state.callers).size, 2);
  assert.ok(f.state.callers.every(n => Number.isSafeInteger(n) && n > 0));
  await a.navigate();
  await f.state.closed.promise;
  await assert.rejects(a.invoke('public'));
  assert.deepEqual(await b.invoke('detail'), f.snapshot);
  assert.equal(f.state.closes, 1);
});

test('a changed installation revision between upload allocation and PUT prevents sending any package bytes', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await a.invoke('prepare');
  f.state.beforeReply = route => { if (route === upload) f.revise(); };
  await assert.rejects(a.invoke('confirm'));
  assert.equal(f.paths.at(-1), upload);
  assert.equal(f.state.uploaded, '');
  await f.sessions.close();
  assert.deepEqual(f.staging(), []);
});

test('a manager revision change rejects a stale allocation before PUT', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await a.invoke('prepare');
  const initial = f.manager.installationRevision();
  f.state.beforeReply = async route => {
    if (route === upload) await f.manager.migrateLegacyApprovalsOnce();
  };
  await assert.rejects(a.invoke('confirm'));
  assert.equal(f.manager.installationRevision(), initial + 1);
  assert.equal(f.paths.at(-1), upload);
  assert.equal(f.state.uploaded, '');
});

test('snapshot identity is checked against the request after a successful upstream read', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.returnedId = 'Z'.repeat(32);
  await assert.rejects(a.invoke('detail'));
  assert.deepEqual(f.paths, ['/api/local-plugin-shares/' + snapshotId]);
});

for (const cause of ['navigation', 'disconnect'] as const) {
  test(cause + ' aborts the request, drains staging and closes the registered share once', async t => {
    const f = await fixture(t);
    const a = await f.open();
    await a.invoke('prepare');
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.beforeReply = async route => {
      if (route === upload) {
        f.state.afterLocalCall = () => resume.promise;
        entered.resolve();
        await resume.promise;
      }
    };
    const pending = assert.rejects(a.invoke('confirm'));
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('Allocation did not start'))]);
      assert.equal(f.staging().length, 1);
      if (cause === 'navigation') await a.navigate();
      else a.disconnect();
      await f.state.retired.promise;
      assert.equal(f.state.closes, 0);
    } finally { resume.resolve(); }
    await pending;
    await f.state.closed.promise;
    assert.equal(f.state.prematureClose, false);
    await f.sessions.close();
    await f.sessions.close();
    assert.equal(f.state.closes, 1);
    assert.deepEqual(f.staging(), []);
    assert.equal(f.paths.at(-1), upload);
  });
}

test('a hold before dispatch prevents work, but a committed share survives hold without replay', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.beforeReply = route => { if (route === publish) f.hold(); };
  assert.equal((await a.invoke('public') as { url: string }).url, f.url);
  await assert.rejects(a.invoke('public'));
  assert.deepEqual(f.paths, [publish]);
});

for (const cause of ['lease', 'account'] as const) {
  test(cause + ' loss during publication invalidates the reply and prevents a second dispatch', async t => {
    const f = await fixture(t);
    const a = await f.open();
    f.state.beforeReply = route => {
      if (route !== publish) return;
      if (cause === 'lease') f.release();
      else commitVolatileAppSession('cloud', 'other', true);
    };
    await assert.rejects(a.invoke('public'));
    await assert.rejects(a.invoke('public'));
    assert.deepEqual(f.paths, [publish]);
  });
}

test('a hold after local publication delivers the original link and never repeats the PUT', async t => {
  const f = await fixture(t);
  const a = await f.open();
  await a.invoke('prepare');
  f.state.beforeReply = route => { if (route === publish) f.hold(); };
  assert.equal((await a.invoke('confirm') as { url: string }).url, f.url);
  await assert.rejects(a.invoke('confirm'));
  assert.equal(f.paths.filter(route => route === put).length, 1);
  assert.equal(f.paths.filter(route => route === publish).length, 1);
});

for (const cause of ['hold', 'lease', 'account'] as const) {
  test(cause + ' during allocation prevents PUT and publication', async t => {
    const f = await fixture(t);
    const a = await f.open();
    await a.invoke('prepare');
    f.state.beforeReply = route => {
      if (route !== upload) return;
      if (cause === 'lease') f.release();
      else if (cause === 'hold') f.hold();
      else commitVolatileAppSession('cloud', 'other', true);
    };
    await assert.rejects(a.invoke('confirm'));
    assert.equal(f.paths.at(-1), upload);
    assert.equal(f.state.uploaded, '');
    await f.sessions.close();
    assert.deepEqual(f.staging(), []);
  });
}

test('an older admission without a delivery check conservatively rechecks hold on reply', async t => {
  const f = await fixture(t, true);
  const a = await f.open();
  f.state.beforeReply = route => { if (route === publish) f.hold(); };
  await assert.rejects(a.invoke('public'));
  assert.deepEqual(f.paths, [publish]);
});

test('new local share ids rejected before an operation exists return their slots', async t => {
  const f = await fixture(t);
  const a = await f.open();
  for (let n = 0; n < 9; n++) await assert.rejects(a.share('prepare', 'rejected-share-' + n, 'not-an-approval-token'), /INVALID_PARAMS/);
  assert.deepEqual(f.paths, []);
  const id = 'accepted-share-after-rejections';
  assert.deepEqual(await a.share('prepare', id), { confirmationRequired: true });
  assert.equal((await a.share('confirm', id) as { url: string }).url, f.url);
  assert.equal(await a.share('release', id), true);
});

test('new local share ids that fail after the operation exists are released on both sides', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.state.unavailableRoute = '/api/local-plugin-shares/check';
  for (let n = 0; n < 9; n++) await assert.rejects(a.share('prepare', 'unchecked-share-' + n), /SHARE_READ_FAILED/);
  await assert.rejects(a.share('confirm', 'unchecked-share-0'));
  f.state.unavailableRoute = '';
  const id = 'accepted-share-after-failures';
  assert.deepEqual(await a.share('prepare', id), { confirmationRequired: true });
  assert.equal((await a.share('confirm', id) as { url: string }).url, f.url);
  assert.equal(await a.share('release', id), true);
  assert.deepEqual(f.staging(), []);
});

test('a failed retry keeps the slot and operation of an established local share id', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const id = 'established-share-retry';
  assert.deepEqual(await a.share('prepare', id), { confirmationRequired: true });
  f.state.unavailableRoute = upload;
  await assert.rejects(a.share('confirm', id), /SHARE_READ_FAILED/);
  f.state.unavailableRoute = '';
  assert.equal((await a.share('confirm', id) as { url: string }).url, f.url);
  assert.equal(f.paths.filter(p => p === '/api/local-plugin-shares/check').length, 1);
  assert.equal(await a.share('release', id), true);
  await assert.rejects(a.share('confirm', id), /Original market sharing document unavailable/);
  await assert.rejects(a.share('prepare', id, 'not-an-approval-token'), /INVALID_PARAMS/);
  await assert.rejects(a.share('confirm', id), /Original market sharing document unavailable/);
});
