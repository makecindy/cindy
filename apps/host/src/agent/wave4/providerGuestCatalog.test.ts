import assert from 'node:assert/strict';
import { providerShareHostPeer } from '@cindy/device-link';
import { createHostShareDirectory, type HostShareDirectoryDeps } from '../provider-share-directory.js';
import { createHostProviderShareGuest, type HostProviderShareGuest, type HostReceivedSharesDeps } from '../provider-share-received.js';
import { createHostShareAccess, type ScopedShareRuntime } from './providerShareAccessCore.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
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

import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { providerShareAgentDeviceId } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { createParityServer, PARITY_ENDPOINT } from '../../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending, ownerScopedUserDataPath }
  from '../../../../desktop/src/main/appSessionState.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostServerApi } from '../../server-api.js';
import { onRemoteAgentLimitsChanged, readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { createProviderGuestCatalog } from './providerGuestCatalog.js';
import { createProviderShareRunLimitsLocal } from './providerShareRunLimitsLocalCore.js';

const catalog = 'maker:provider-share:received-catalogs';
const command = 'provider-share:command';
const ownerId = 'guest';
const visibility = { action: 'set-visibility', providerId: 'openai', visibility: { usage: true } };
const fast = { action: 'set-fast-policy', providerId: 'openai', allowFast: true };
const entries: HostIpcEntry[] = [catalog, command].map(channel => ({
  channel, nativeOnly: true, documentScope: 'connection', sender: 'trusted-app-renderer', contractVersion: 1,
  audience: ['local'], access: channel === catalog ? 'read' : 'write', params: [{ type: 'json' }], result: { type: 'json' },
}));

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

async function fixture(t: TestContext, boot = true, native = false, shared: boolean | 'linkless' = false) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'guest-catalog-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion()), importSource = path.join(tmp, 'empty');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  let held = false, generation = 0;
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
  const db = new Database(path.join(profile, 'providers.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const reinstall = () => setCurrentDbClient(client, ownerId);
  reinstall();
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });
  db.exec('CREATE TABLE changes (doc TEXT)');
  const writes = () => db.prepare('SELECT doc FROM changes ORDER BY rowid').all();
  const owner = getActiveDataOwnerPushStamp;
  const controllers = createHostConfirmations({ current: () => owner().dataOwnerId === ownerId });
  cleanup.after(() => controllers.close());
  const upstream = createParityServer();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, init: RequestInit, before?: () => void) => {
    before?.();
    return upstream.fetch(url, init);
  });
  type Hook = () => void | Promise<void>;
  const life = new AbortController();
  const state = {
    closes: 0, guarded: 0, detached: false,
    realm: 'global' as 'global' | 'cn', policy: 0, encrypted: false, epoch: 0, sent: 0, prepared: 0,
    changes: [] as string[], foreign: undefined as DocumentRegistration | undefined, remote: false, missing: false, noDirectory: false,
    sending: undefined as Hook | undefined, reading: undefined as Hook | undefined, prepare: undefined as Hook | undefined,
    committed: undefined as Hook | undefined, reply: undefined as Hook | undefined, lease, stamp: owner(),
    runLimits: undefined as ReturnType<typeof createProviderShareRunLimitsLocal> | undefined,
  };
  const docs = new Map<string, DocumentRegistration>(), queued = Promise.withResolvers<void>();
  const revocation: NonNullable<ReturnType<HostShareDirectoryDeps['revocation']>> = {
    capture: target => ({ state: 'current', target, stamp: String(state.closes) }),
    assertCurrent(capture) {
      if (capture.state !== 'current' || capture.stamp !== String(state.closes)) throw new Error('revoked');
    },
  };
  const link = {
    settingsRevocation: revocation,
    async invokeGuardedDeviceRead(read: Parameters<HostShareDirectoryDeps['read']>[0]) {
      assert.equal(read.peer, providerShareHostPeer('a', 'owner-mac-a'));
      assert.equal(read.channel, 'maker:provider:list');
      assert.equal(read.revocationStamp, String(state.closes));
      assert.deepEqual(read.args, [{ capabilities: ['test'] }]);
      await state.sending?.();
      read.assertCurrent();
      state.guarded++;
      await state.reading?.();
      return { ok: true as const, result: { providers: [{ id: 'anthropic', name: 'guarded' }] } };
    },
  };
  const received: HostReceivedSharesDeps = {
    serverApi: createHostServerApi({ token: () => 'fixture', refresh: async () => false,
      invalidate: async () => assert.fail('unexpected invalidation'), locale: () => 'en' }),
    authRealm: () => state.realm, ownerPushStamp: () => state.stamp, endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: activeOwnerScopeKey, ownerScopeKey: activeOwnerScopeKey, ownerLifetime: getDataOwnerLifetime,
    shareOwnerKey: activeOwnerScopeKey, isAuthenticated: () => !!owner().dataOwnerId,
    isBoundaryPending: isAppSessionBoundaryPending, isProfileHeld: () => held,
    encryptedSharing: () => state.encrypted, sharingPolicyGeneration: () => state.policy,
  };
  const share = {
    live: null as ScopedShareRuntime | null, guest: null as HostProviderShareGuest | null, listeners: new Set<() => void>(),
    starts: 0, stops: 0, reads: 0, linkCalls: 0, refreshes: [] as string[], onRefresh: undefined as ((reason: string) => void) | undefined,
  };
  function generationRuntime() {
    const guest = createHostProviderShareGuest(received);
    const runtime: ScopedShareRuntime = {
      current: () => share.live === runtime,
      receivedShares: {
        ...guest,
        requests: {
          ...guest.requests,
          refresh(reason) {
            share.refreshes.push(reason);
            share.onRefresh?.(reason);
            return guest.requests.refresh(reason);
          },
        },
      },
      shareDirectory: createHostShareDirectory({
        shares: guest, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending, holdGeneration: () => generation,
        revocation: () => state.detached ? null : revocation,
        read(read) { share.reads++; return link.invokeGuardedDeviceRead(read); },
      }),
      owned: { loaded: () => [], onChanged: () => () => {} },
    };
    return { runtime, guest };
  }
  function swap(next: ReturnType<typeof generationRuntime> | null) {
    if (share.guest) { share.guest.stop(); share.stops++; }
    share.live = next?.runtime ?? null;
    share.guest = next?.guest ?? null;
    if (next) { next.guest.start(); share.starts++; }
    for (const listener of [...share.listeners]) listener();
  }
  const access = createHostShareAccess({
    live: () => share.live,
    onRuntimeChanged(listener) {
      share.listeners.add(listener);
      return () => { share.listeners.delete(listener); };
    },
  });
  if (shared) cleanup.after(() => { if (share.guest) share.guest.stop(); });
  const service = createProviderGuestCatalog({
    deviceLink: shared === 'linkless' ? undefined : shared ? () => { share.linkCalls++; return link; }
      : native ? () => state.detached ? null : link : undefined,
    shared: shared ? { ...access, shareDirectory: () => state.noDirectory ? null : access.shareDirectory() } : undefined,
    lifetime: life.signal, holdGeneration: () => generation, sessionControl: { profile, current: () => state.lease },
    captureDocument(ctx, read, admission) {
      const capture = controllers.captureDocument(ctx, read, admission);
      if (capture) docs.set(capture.registration.document, capture.registration);
      if (docs.size === 2) queued.resolve();
      return capture;
    },
    received,
    async invokeShare(peer, channel, args, options) {
      assert.equal(peer, 'share:a');
      assert.equal(channel, 'maker:provider:list');
      assert.equal(args.length, 1);
      await state.sending?.();
      options!.preSend!();
      state.sent++;
      await state.reading?.();
      return { ok: true, result: { providers: [{ id: 'anthropic', name: 'Claude', connected: true,
        subscriptionAccount: { email: 'private@example.invalid' } }] } };
    },
    changed(stamp, action) { assert.deepEqual(stamp, owner()); state.changes.push(action); },
    local(doc, action) {
      const limits = state.runLimits?.(doc, action);
      if (limits) return state.foreign ? { ...limits, registration: state.foreign } : limits;
      if (action !== fast.action && action !== 'get-fast-policy') return;
      const epoch = state.epoch;
      return {
        registration: state.foreign ?? doc,
        assertCurrent() { assert.equal(epoch, state.epoch); },
        async prepare(input, scope) {
          assert.equal(scope.registration, doc);
          assert.equal(input.providerId, 'openai');
          state.prepared++;
          await state.prepare?.();
          if (action === 'get-fast-policy') return { result: { supported: true } };
          assert.deepEqual(input, fast);
          return { async commit(check) {
            check();
            db.prepare('INSERT INTO changes VALUES (?)').run(doc.document);
            await state.committed?.();
            return { allowFast: true };
          } };
        },
      };
    },
  });
  cleanup.after(service.close);
  const refresh = async (rows = ['a']) => {
    upstream.reply({ rows });
    if (shared && !share.live) swap(generationRuntime());
    service.start();
    await service.refresh();
  };
  if (boot) await refresh();
  const route = createHostIpcRoute({
    instanceId: 'host', entries, readOwnerStamp: owner, assertWritable: lease.assertCurrent,
    bindings: Object.fromEntries([catalog, command].map(channel => [channel, async (args: readonly unknown[],
      ctx: Parameters<typeof service[typeof command]>[1]) => {
      if (state.missing) ctx = { ...ctx, callerDocument: undefined };
      const invoke = () => service[channel as typeof catalog | typeof command](args, ctx);
      const result = await (state.remote ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, invoke) : invoke());
      await state.reply?.();
      return result;
    }])),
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
    const stamp = owner(), doc = randomUUID();
    const headers = {
      authorization: 'Bearer ' + secret, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(host + '/events' + query, { headers, signal }),
      onState(value) { if (value.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    cleanup.after(() => stream.stop());
    await ready.promise;
    async function post(channel: string, input: object, connection = headers['x-cindy-model-connection'] as string, web = false) {
      const response = await fetch(host + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(web ? { origin: host } : {}), 'content-type': 'application/json',
          'x-cindy-model-connection': connection, 'x-cindy-ipc-document': doc,
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]!) },
        body: JSON.stringify({ owner: stamp, ...input }),
      });
      const body = await response.json() as { result: unknown; error?: unknown };
      if (!response.ok) throw Error(response.status + ' ' + JSON.stringify(body.error));
      return body.result;
    }
    const ticket = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(typeof ticket, 'string');
    return { doc, connection: headers['x-cindy-model-connection'],
      guarded: () => post(catalog, { args: [{ capabilities: ['test'] }], documentTicket: ticket }),
      read: (includeCatalog = true) => post(catalog, { args: [{ includeCatalog }], documentTicket: ticket }),
      command: (raw: object, connection?: string, web = false) => post(command, { args: [raw], documentTicket: ticket }, connection, web),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  }
  return { a: await open(), b: await open(), docs, queued, refresh, state, life, service, upstream, writes, hold, reinstall,
    release: occupancy.release, resume() { held = false; }, open, share, swap, generationRuntime };
}

test('two native documents share one confirmed guest until the last retirement', async t => {
  const f = await fixture(t);
  const first = JSON.stringify(await f.a.read());
  assert.match(first, /Claude/);
  assert.doesNotMatch(first, /private@/);
  assert.equal(JSON.stringify(await f.b.read()), first);
  assert.doesNotMatch(JSON.stringify(await f.a.read(false)), /Claude/);
  assert.equal(f.state.sent, 2);
  assert.equal(f.service.receivedShares.state(), 'confirmed');
  assert.ok(f.service.receivedShares.list().length);
  const listed = f.service.receivedShares.list()[0];
  assert.equal(f.service.receivedShares.requests.find(listed.shareId)?.shareId, listed.shareId);
  assert.equal(f.service.receivedShares.requests.session().shareOfMember(listed.memberId), listed.shareId);
  assert.equal(f.service.receivedShares.requests.notifies(), false);
  f.hold();
  assert.throws(() => f.service.receivedShares.requests.session());
  await f.service.receivedShares.requests.refresh('approved');
  await f.service.receivedShares.requests.refreshAfterCurrent('left');
  f.resume();
  assert.equal(f.upstream.hits, 1);
  await f.a.retire();
  assert.equal(JSON.stringify(await f.b.read()), first);
  await f.b.retire();
  assert.equal(f.service.active(), false);
  const shares = f.service.receivedShares;
  assert.equal(shares.state(), 'unavailable');
  assert.deepEqual(shares.list(), []);
  assert.deepEqual(shares.list({ retainUnavailable: true }), []);
  assert.equal(shares.requests.find('a'), null);
  assert.throws(() => shares.requests.session(), /no longer available/);
  f.release();
  assert.throws(() => shares.requests.find('a'));
  assert.throws(() => shares.list());
  assert.throws(() => shares.list({ retainUnavailable: true }));
  assert.throws(() => shares.accessEpoch('a'));
  assert.throws(() => shares.state());
  assert.throws(f.service.start);
});

test('guest snapshots and read helpers answer during hold, the directory retry does not, and both end with the guest', async t => {
  const f = await fixture(t);
  await f.a.read();
  const shares = f.service.receivedShares;
  const listed = shares.list()[0];
  const recovery = { ownerStamp: shares.snapshot().ownerStamp, regions: [] };
  assert.equal(shares.snapshot(recovery).active, true);
  const sequence = shares.reads.changeSequence();
  assert.equal(sequence, shares.snapshot().receivedChangeSequence);
  f.hold();
  assert.equal(shares.snapshot().active, true);
  assert.equal(shares.reads.changeSequence(), sequence);
  assert.throws(() => shares.reads.resolveWhenReady(providerShareAgentDeviceId(listed.shareId), { retryDirectory: true }),
    /no longer available|WRITER_STILL_RUNNING/);
  f.resume();
  await f.a.retire();
  await f.b.retire();
  assert.throws(() => shares.snapshot(), /no longer available/);
  assert.throws(() => shares.reads.resolveWhenReady(providerShareAgentDeviceId(listed.shareId), { retryDirectory: true }),
    /no longer available/);
  f.release();
  assert.throws(() => shares.reads.changeSequence());
});

test('management uses the real visibility file and an original document transaction', async t => {
  const f = await fixture(t);
  await f.a.command(visibility);
  assert.equal(JSON.parse(fs.readFileSync(ownerScopedUserDataPath('provider-share-visibility.json'), 'utf8')).providers.openai.usage, true);
  assert.deepEqual(await f.b.command({ action: 'get-visibility', providerId: 'openai' }), { usage: true, quota: false, revision: 1 });
  assert.deepEqual(await f.b.command({ action: 'get-credential-consent', shareId: 'a' }), { skip: false });
  assert.deepEqual(await f.a.command(fast), { allowFast: true });
  assert.deepEqual(f.writes(), [{ doc: f.a.doc }]);
  assert.deepEqual(f.state.changes, ['set-visibility', 'set-fast-policy']);
});

test('an unstarted guest and an unconfirmed list cannot return empty success', async t => {
  const f = await fixture(t, false);
  await assert.rejects(f.a.read());
  assert.equal(f.upstream.hits, 0);
  f.upstream.replyHeld({ rows: ['a'] });
  f.service.start();
  const refresh = f.service.refresh();
  try { await assert.rejects(f.a.read()); } finally { f.upstream.release(); await refresh; }
  assert.equal(f.state.sent, 0);
  await f.a.read();
  f.life.abort();
  assert.equal(f.service.active(), false);
  await assert.rejects(f.b.read());
});

test('remote and unauthenticated calls never reach local management', async t => {
  const f = await fixture(t);
  f.state.missing = true;
  await assert.rejects(f.a.command(fast), /PERMISSION_DENIED/);
  f.state.missing = false;
  f.state.remote = true;
  await assert.rejects(f.a.command(fast), /PERMISSION_DENIED/);
  await assert.rejects(f.a.command(visibility), /PERMISSION_DENIED/);
  f.state.remote = false;
  await assert.rejects(f.a.command(fast, f.b.connection), /403/);
  await assert.rejects(f.a.command(fast, randomUUID()), /403/);
  await assert.rejects(f.a.command(fast, undefined, true), /403/);
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.state.changes, []);
});

test('missing local actions and unknown actions fail explicitly', async t => {
  const f = await fixture(t);
  await assert.rejects(f.a.command({ action: 'leave', memberId: 'member-a' }), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(f.a.command({ action: 'other' }), /INVALID_PARAMS/);
  assert.deepEqual(f.state.changes, []);
});

test('a different window cannot lend its authority to a command', async t => {
  const f = await fixture(t);
  await f.b.read(false);
  f.state.foreign = f.docs.get(f.b.doc);
  assert.ok(f.state.foreign);
  await assert.rejects(f.a.command(fast));
  assert.equal(f.state.prepared, 0);
  assert.deepEqual(f.writes(), []);
});

test('revocation interrupts the in-flight catalog before the peer answers', async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.state.reading = () => { started.resolve(); return pending.promise; };
  const rejected = assert.rejects(f.a.read());
  await started.promise;
  await f.refresh([]);
  try { await rejected; } finally { pending.resolve(); }
  assert.deepEqual(await f.b.read(), { ready: true, shares: [] });
});

test('regrant of the same share cannot authorize the old HTTP reply', async t => {
  const f = await fixture(t);
  f.state.reply = async () => { await f.refresh([]); await f.refresh(); };
  await assert.rejects(f.a.read());
  assert.equal(f.state.sent, 1);
});

test('unconfirmed policy rejects even a previously confirmed empty catalog', async t => {
  const f = await fixture(t);
  await f.refresh([]);
  f.state.reply = () => { f.state.encrypted = true; };
  await assert.rejects(f.a.read());
  await assert.rejects(f.a.read());
});

test('hold prior to dispatch sends nothing', async t => {
  const f = await fixture(t);
  f.state.sending = f.hold;
  await assert.rejects(f.a.read());
  await assert.rejects(f.b.read());
  await assert.rejects(f.b.command(visibility));
  assert.equal(f.state.sent, 0);
  assert.equal(fs.existsSync(ownerScopedUserDataPath('provider-share-visibility.json')), false);
});

test('a completed read and write remain deliverable across hold', async t => {
  const f = await fixture(t);
  f.state.reply = f.hold;
  assert.match(JSON.stringify(await f.a.read()), /Claude/);
  f.resume();
  f.state.committed = f.hold;
  assert.deepEqual(await f.a.command(fast), { allowFast: true });
  f.resume();
  await f.a.command(visibility);
  assert.deepEqual(f.writes(), [{ doc: f.a.doc }]);
  assert.deepEqual(f.state.changes, [fast.action, visibility.action]);
});

test('one write queue spans both original documents and checks the waiting generation', async t => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.state.prepare = () => { started.resolve(); return pending.promise; };
  const first = assert.rejects(f.a.command(fast));
  await started.promise;
  const second = assert.rejects(f.b.command(fast));
  await f.queued.promise;
  assert.equal(f.state.prepared, 1);
  f.hold(); f.resume();
  pending.resolve();
  await Promise.all([first, second]);
  assert.equal(f.state.prepared, 1);
  assert.deepEqual(f.writes(), []);
});

for (const cause of ['policy', 'db', 'lease', 'realm', 'owner', 'retire', 'close', 'permission', 'hold', 'resumed']) {
  for (const phase of ['prepare', 'reading', 'reply']) {
    if (phase !== 'prepare' && ['permission', 'hold', 'resumed'].includes(cause)) continue;
    test(phase + ' rechecks ' + cause, async t => {
      const f = await fixture(t);
      f.state[phase as 'prepare' | 'reading' | 'reply'] = async () => {
        if (cause === 'policy') f.state.policy++;
        if (cause === 'db') f.reinstall();
        if (cause === 'lease') f.state.lease = { ...f.state.lease };
        if (cause === 'realm') f.state.realm = 'cn';
        if (cause === 'owner') f.state.stamp = { ...f.state.stamp, ownerGeneration: f.state.stamp.ownerGeneration + 1 };
        if (cause === 'retire') await f.a.retire();
        if (cause === 'close') f.service.close();
        if (cause === 'permission') f.state.epoch++;
        if (cause === 'hold' || cause === 'resumed') f.hold();
        if (cause === 'resumed') f.resume();
      };
      await assert.rejects(phase === 'reading' ? f.a.read() : f.a.command(fast));
      if (cause === 'owner') assert.throws(f.service.refresh);
      assert.equal(f.writes().length, phase === 'reply' ? 1 : 0);
      assert.equal(f.state.changes.length, phase === 'reply' ? 1 : 0);
    });
  }
}

for (const cause of ['permission', 'lease', 'retire', 'hold', 'resumed']) {
  for (const action of ['set-run-limits', 'reset-run-limits'] as const) {
    test(action + ' refuses ' + cause + ' that lands while waiting for the limits file lock', { timeout: 60_000 }, async t => {
      const f = await fixture(t);
      let checks = 0, retried = 0;
      const retrying = Promise.withResolvers<void>();
      const count = () => { checks++; if (retried && checks >= retried) retrying.resolve(); };
      const committing = Promise.withResolvers<void>();
      const usage = { total: 1, devices: 1, largestDevice: 1 };
      f.state.runLimits = createProviderShareRunLimitsLocal({
        limits: { read: readRemoteAgentLimitsState, save: saveRemoteAgentLimits },
        usage: () => usage,
        assertCurrent() { count(); assert.equal(f.state.epoch, 0); },
      });
      await f.a.command({ action: 'set-run-limits', limits: { perDevice: 3 } });
      f.state.runLimits = createProviderShareRunLimitsLocal({
        limits: { read: readRemoteAgentLimitsState, save: saveRemoteAgentLimits },
        usage: () => { committing.resolve(); return usage; },
        assertCurrent() { count(); assert.equal(f.state.epoch, 0); },
      });
      const file = ownerScopedUserDataPath('remote-agent-limits.json');
      const before = fs.readFileSync(file);
      let notified = 0;
      t.after(onRemoteAgentLimitsChanged(() => { notified++; }));
      const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const holder = withCrossProcessLock(file + '.lock', { label: 'fixture-limits', waitMs: 10_000 }, async status => {
        assert.ok(status.held);
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const pending = assert.rejects(f.a.command(action === 'set-run-limits' ? { action, limits: { perDevice: 4 } } : { action }));
      await committing.promise;
      const waiting = checks;
      retried = waiting + 2;
      if (checks >= retried) retrying.resolve();
      await retrying.promise;
      if (cause === 'permission') f.state.epoch++;
      if (cause === 'lease') f.state.lease = { ...f.state.lease };
      if (cause === 'retire') await f.a.retire();
      if (cause === 'hold' || cause === 'resumed') f.hold();
      if (cause === 'resumed') f.resume();
      release.resolve();
      await holder;
      await pending;
      assert.ok(checks >= waiting + 2, 'the write rechecked the transaction while it waited for the lock');
      assert.deepEqual(fs.readFileSync(file), before);
      assert.equal(notified, 0);
      assert.deepEqual(f.state.changes, ['set-run-limits']);
    });
  }
}

for (const shared of [false, true]) {
  const label = shared ? ' (shared share runtime)' : '';
  test('native share directory binds the confirmed member and never falls back to general invoke' + label, async t => {
    const f = await fixture(t, true, true, shared);
    assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
    assert.match(JSON.stringify(await f.b.command({ action: 'received-snapshot' })), /owner-mac-a/);
    f.state.detached = true;
    if (shared) assert.deepEqual((await f.b.guarded() as { shares: { shareId: string; catalog: unknown }[] }).shares
      .map(row => [row.shareId, row.catalog]), [['a', null]]);
    else await assert.rejects(f.b.guarded());
    assert.equal(f.state.guarded, 1);
    assert.equal(f.state.sent, 0);
    assert.equal(f.share.linkCalls, 0);
  });

  for (const phase of ['sending', 'reading', 'reply'] as const) {
    test('native share directory rejects close and reopen at ' + phase + label, async t => {
      const f = await fixture(t, true, true, shared);
      f.state[phase] = () => { f.state.closes++; };
      await assert.rejects(f.a.guarded());
      assert.equal(f.state.guarded, phase === 'sending' ? 0 : 1);
      assert.equal(f.state.sent, 0);
      f.state[phase] = undefined;
      assert.match(JSON.stringify(await f.b.guarded()), /guarded/);
    });
  }
}

test('run limits go through the Host local core, the real limits file and the original document only', async t => {
  const f = await fixture(t);
  let usage: { total: number; devices: number; largestDevice: number } | null = { total: 1, devices: 1, largestDevice: 1 };
  f.state.runLimits = createProviderShareRunLimitsLocal({
    limits: { read: readRemoteAgentLimitsState, save: saveRemoteAgentLimits },
    usage: () => usage,
    assertCurrent: () => assert.equal(f.state.epoch, 0),
  });
  const file = ownerScopedUserDataPath('remote-agent-limits.json');
  const set = { action: 'set-run-limits', limits: { perDevice: 2 } };
  assert.deepEqual(await f.a.command(set), {
    ...readRemoteAgentLimitsState(), usage: { total: 1, devices: 1, largestDevice: 1 },
  });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).perDevice, 2);
  assert.equal((await f.b.command({ action: 'get-run-limits' }) as { value: { perDevice: number } }).value.perDevice, 2);
  assert.deepEqual(f.state.changes, ['set-run-limits']);
  const before = fs.readFileSync(file, 'utf8');
  const reset = { action: 'reset-run-limits' };
  f.state.remote = true;
  await assert.rejects(f.a.command(reset), /PERMISSION_DENIED/);
  f.state.remote = false;
  await assert.rejects(f.a.command(reset, f.b.connection), /403/);
  await f.b.read(false);
  f.state.foreign = f.docs.get(f.b.doc);
  await assert.rejects(f.a.command(reset));
  f.state.foreign = undefined;
  f.state.epoch++;
  await assert.rejects(f.a.command(reset));
  f.state.epoch = 0;
  usage = null;
  await assert.rejects(f.a.command(reset), /PRECONDITION_FAILED/);
  f.state.runLimits = createProviderShareRunLimitsLocal({
    limits: { read: readRemoteAgentLimitsState, save: saveRemoteAgentLimits },
    usage: () => { f.hold(); return { total: 0, devices: 0, largestDevice: 0 }; },
    assertCurrent() {},
  });
  await assert.rejects(f.a.command(reset));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(f.state.changes, ['set-run-limits']);
});

test('a shared share runtime serves every document without being started, stopped or polled by the catalog', async t => {
  const f = await fixture(t, true, true, true);
  assert.equal(f.share.starts, 1);
  assert.equal(f.upstream.hits, 1);
  assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
  assert.match(JSON.stringify(await f.b.guarded()), /guarded/);
  assert.equal(f.share.reads, 2);
  assert.equal(f.service.receivedShares.state(), 'confirmed');
  assert.equal(f.service.receivedShares.list()[0]?.shareId, 'a');
  assert.equal(f.service.receivedShares.requests.find('a')?.shareId, 'a');
  assert.equal(f.service.active(), true);
  await f.a.retire();
  await f.b.retire();
  assert.equal(f.service.active(), false);
  assert.equal(f.service.receivedShares.state(), 'unavailable');
  assert.throws(() => f.service.receivedShares.snapshot(), /no longer available/);
  assert.deepEqual(f.service.receivedShares.list(), []);
  assert.equal(f.service.receivedShares.requests.find('a'), null);
  assert.equal(f.share.guest?.state(), 'confirmed');
  assert.equal(f.share.guest?.list()[0]?.shareId, 'a');
  const c = await f.open();
  assert.match(JSON.stringify(await c.guarded()), /guarded/);
  assert.equal(f.upstream.hits, 1, 'a confirmed shared runtime is read as is when the catalog resumes');
  assert.equal(f.share.refreshes.includes('resume'), false);
  f.life.abort();
  await assert.rejects(c.guarded());
  assert.equal(f.share.stops, 0);
  assert.equal(f.share.guest?.state(), 'confirmed');
  assert.equal(f.share.starts, 1);
  assert.equal(f.share.linkCalls, 0);
  assert.equal(f.state.sent, 0);
});

test('an unconfirmed shared runtime gets exactly one refresh when the catalog resumes', async t => {
  const f = await fixture(t, true, true, true);
  assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
  await f.a.retire();
  assert.equal(f.service.active(), false);
  f.share.refreshes.length = 0;
  f.upstream.replyHeld({ rows: ['a'] });
  f.swap(f.generationRuntime());
  assert.equal(f.upstream.hits, 2);
  assert.equal(f.share.guest?.state(), 'unavailable');
  const c = await f.open();
  const resumed = new Promise<string>(resolve => { f.share.onRefresh = resolve; });
  const read = c.guarded();
  assert.equal(await resumed, 'resume');
  f.upstream.release();
  assert.match(JSON.stringify(await read), /guarded/);
  assert.equal(f.upstream.hits, 2, 'the resume joins the runtime load already in flight');
  assert.match(JSON.stringify(await c.guarded()), /guarded/);
  assert.deepEqual(f.share.refreshes, ['resume']);
  assert.equal(f.upstream.hits, 2);
  assert.equal(f.share.stops, 1);
  assert.equal(f.share.starts, 2);
});

for (const phase of ['sending', 'reading', 'reply'] as const) {
  test('a share runtime generation change at ' + phase + ' rejects the read and the next one uses the new generation', async t => {
    const f = await fixture(t, true, true, true);
    const before = f.share.live;
    f.state[phase] = async () => {
      f.state[phase] = undefined;
      f.upstream.reply({ rows: ['a'] });
      f.swap(f.generationRuntime());
      await f.share.guest!.refresh('boot');
    };
    await assert.rejects(f.a.guarded());
    assert.equal(f.state.guarded, phase === 'sending' ? 0 : 1);
    assert.notEqual(f.share.live, before);
    assert.match(JSON.stringify(await f.b.guarded()), /guarded/);
    assert.equal(f.share.reads, 2);
    assert.equal(f.state.sent, 0);
  });
}

test('without a current share runtime the catalog refuses and never falls back to its own guest, link or invoke', async t => {
  const f = await fixture(t, true, true, true);
  assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
  const hits = f.upstream.hits, reads = f.share.reads;
  f.swap(null);
  await assert.rejects(f.a.guarded(), /no longer available/);
  await assert.rejects(f.b.guarded(), /no longer available/);
  await assert.rejects(f.a.read(), /no longer available/);
  await assert.rejects(f.a.command({ action: 'received' }), /no longer available/);
  await assert.rejects(f.a.command({ action: 'received-snapshot' }), /no longer available/);
  const shares = f.service.receivedShares;
  assert.equal(shares.state(), 'unavailable');
  assert.deepEqual(shares.list(), []);
  assert.equal(shares.requests.find('a'), null);
  assert.equal(shares.requests.notifies(), false);
  await shares.requests.refresh('approved');
  assert.throws(() => shares.accessEpoch('a'), /no longer available/);
  assert.throws(() => shares.snapshot(), /no longer available/);
  assert.throws(() => shares.reads.changeSequence(), /no longer available/);
  assert.throws(() => shares.requests.session(), /no longer available/);
  assert.throws(() => f.service.refresh(), /no longer available/);
  assert.equal(f.service.active(), false);
  assert.equal(f.upstream.hits, hits);
  assert.equal(f.share.reads, reads);
  assert.equal(f.state.sent, 0);
  assert.equal(f.share.linkCalls, 0);
  await f.refresh();
  assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
});

test('a share runtime generation change interrupts the in-flight read before the peer answers', async t => {
  const f = await fixture(t, true, true, true);
  const pending = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.state.reading = () => { started.resolve(); return pending.promise; };
  const rejected = assert.rejects(f.a.guarded());
  await started.promise;
  f.state.reading = undefined;
  f.upstream.reply({ rows: ['a'] });
  const swapped = performance.now();
  f.swap(f.generationRuntime());
  const loaded = f.share.guest!.refresh('boot');
  try { await rejected; } finally { pending.resolve(); }
  assert.ok(performance.now() - swapped < 5_000, 'the change subscription cancels the read instead of the 10 second catalog timeout');
  await loaded;
  assert.match(JSON.stringify(await f.b.guarded()), /guarded/);
  assert.equal(f.state.guarded, 2);
  assert.equal(f.share.reads, 2);
});

test('a shared runtime without a share directory refuses instead of using general invoke', async t => {
  const f = await fixture(t, true, true, true);
  f.state.noDirectory = true;
  await assert.rejects(f.a.guarded(), /no longer available/);
  assert.equal(f.state.sent, 0);
  assert.equal(f.state.guarded, 0);
  assert.equal(f.share.linkCalls, 0);
  f.state.noDirectory = false;
  assert.match(JSON.stringify(await f.a.guarded()), /guarded/);
});

test('a hold before dispatch through a shared share runtime sends nothing and leaves the runtime running', async t => {
  const f = await fixture(t, true, true, true);
  f.state.sending = f.hold;
  await assert.rejects(f.a.guarded());
  await assert.rejects(f.b.guarded());
  assert.equal(f.state.guarded, 0);
  assert.equal(f.state.sent, 0);
  assert.equal(f.share.stops, 0);
  f.state.sending = undefined;
  f.resume();
  assert.match(JSON.stringify(await f.b.guarded()), /guarded/);
  assert.equal(f.state.guarded, 1);
});

test('catalog requests and reads follow the current share runtime generation', async t => {
  const f = await fixture(t, true, true, true);
  const shares = f.service.receivedShares;
  const first = f.share.guest!;
  assert.equal(shares.reads.changeSequence(), first.reads.changeSequence());
  assert.equal(shares.accessEpoch('a'), first.accessEpoch('a'));
  f.upstream.reply({ rows: ['a'] });
  await shares.requests.refresh('approved');
  assert.equal(f.upstream.hits, 2);
  f.upstream.reply({ rows: ['a', 'b'] });
  f.swap(f.generationRuntime());
  await f.share.guest!.refresh('boot');
  assert.notEqual(f.share.guest, first);
  assert.deepEqual(shares.list().map(row => row.shareId), ['a', 'b']);
  assert.equal(shares.reads.changeSequence(), f.share.guest!.reads.changeSequence());
  f.upstream.reply({ rows: ['a', 'b'] });
  await f.service.refresh();
  assert.equal(f.upstream.hits, 4);
  assert.deepEqual(first.list(), []);
});

test('received commands read the pinned generation and a generation change voids their reply', async t => {
  const f = await fixture(t, true, true, 'linkless');
  assert.match(JSON.stringify(await f.a.command({ action: 'received-snapshot' })), /owner-mac-a/);
  f.upstream.reply({ rows: ['a'] }, { rows: ['a'] });
  assert.match(JSON.stringify(await f.a.command({ action: 'received' })), /owner-mac-a/);
  await f.share.guest!.requests.refreshAfterCurrent('settle');
  assert.equal(f.upstream.hits, 3);
  assert.equal(f.share.guest!.state(), 'confirmed');
  f.state.reply = async () => {
    f.state.reply = undefined;
    f.upstream.reply({ rows: ['a'] });
    f.swap(f.generationRuntime());
    await f.share.guest!.refresh('boot');
    assert.equal(f.share.guest!.state(), 'confirmed');
  };
  await assert.rejects(f.b.command({ action: 'received-snapshot' }), /PRECONDITION_FAILED|owner_scope_changed|409/);
  assert.match(JSON.stringify(await f.b.command({ action: 'received-snapshot' })), /owner-mac-a/);
  f.swap(null);
  await assert.rejects(f.b.command({ action: 'received-snapshot' }), /no longer available/);
});

test('only the guest catalog loads its source core', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const users = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file))
    .filter(file => /providerGuestCatalogSourceCore/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users, [path.join('agent', 'wave4', 'providerGuestCatalog.ts')]);
});
