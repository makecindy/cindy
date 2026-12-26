import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { iconDigest } from '../../../desktop/src/main/plugin-market/iconCacheSlotCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import type { HostGuardedOutboundFetch } from '../agent/wave4/iconPartition.js';
import { createWave4RuntimeOwners, type Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { deriveLinuxOsCryptKey } from '../credentials/oscrypt.mjs';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { pluginMarketIpcBindings } from '../ipc-bindings/plugin-market.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { hostAssemblySources } from './wiring/index.js';
import { completeProductionOwnerStartup, startHostProductionOwner } from './production-owner-startup.js';

const channel = 'plugin-market:cached-server-icon';
const lifetime = 'internal:document-lifetime';
const entry = HOST_IPC_FAMILIES['plugin-market']!.find(candidate => candidate.channel === channel)!;
const png = Buffer.from('89504e470d0a1a0a121212', 'hex');
const other = Buffer.from('89504e470d0a1a0a343434', 'hex');
const disk = { skip: process.platform === 'win32' };
const icon = (route = 'icon.png', fetch = true, bytes = png) =>
  ({ sha256: iconDigest(bytes), variant: 'full', url: 'https://icons.test/' + route, fetch });
const decoded = (value: unknown) => Buffer.from(String(value).replace(/^data:image\/png;base64,/, ''), 'base64');
function unexpected(): never { throw new Error('Unexpected operation'); }

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's10-icon-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  if (trace) {
    trace.first.splice(0);
    fs.mkdirSync(path.join(root, 'probe'));
    assert.ok(trace.first[0]! > 0);
    context.diagnostic('positive fs delay ms=' + trace.first[0]);
  }
  const state = { held: false, generation: 0, afterResponse: async () => {} };
  const hits: string[] = [];
  const icons = http.createServer((request, response) => {
    hits.push(request.url!);
    if (request.url === '/to-private') return void response.writeHead(302, { location: 'https://169.254.169.254/icon.png' }).end();
    if (request.url === '/cut') {
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': '64' });
      return void response.write(png.subarray(0, 4), () => response.destroy());
    }
    response.writeHead(200, { 'content-type': 'image/png' }).end(request.url === '/wrong' || request.url === '/other' ? other : png);
  });
  icons.listen(0, '127.0.0.1');
  await once(icons, 'listening');
  t.after(() => new Promise<void>(resolve => { icons.closeAllConnections(); icons.close(() => resolve()); }));
  const port = (icons.address() as AddressInfo).port;
  const outbound: HostGuardedOutboundFetch = async (url, init, beforeDispatch) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.hostname !== 'icons.test') throw new Error('Blocked: resolves to private/internal IP address');
    beforeDispatch();
    const response = await fetch('http://127.0.0.1:' + port + target.pathname, { signal: init.signal, redirect: 'manual' });
    await state.afterResponse();
    return { response, release: async () => {} };
  };
  const key = Promise.resolve(deriveLinuxOsCryptKey('s10-icon-fixture'));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  configureAppDataDir(root);

  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'), assertCurrent() {},
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  const lease = gate.admission!;
  t.after(gate.release);

  async function boot(ownerId = 'A', mode: 'complete' | 'host' | 'unleased' = 'complete') {
    const closers: Array<() => unknown> = [];
    const stop = async () => { while (closers.length) await closers.pop()!(); };
    t.after(stop);
    configureHostOwner({ userDataDir: profile, ownerId });
    closers.push(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
    const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    const client = createDbClientForHandle(opened);
    setCurrentDbClient(client, ownerId);
    closers.push(async () => { clearCurrentDbClient(client); await client.dispose(); opened.db.close(); });
    const owner = getActiveDataOwnerPushStamp();
    const queue = { profileHoldGeneration: () => state.generation };
    const original = createHostConfirmations({ current: () => true });
    closers.push(original.close);
    const owners = createWave4RuntimeOwners({
      instanceId: 'host', profileDir: profile, admission: () => lease, ...queue,
      heldReason: () => state.held ? 'held' : null, readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false, assertWritable: () => lease.assertCurrent(), maker: () => null, orca: () => null,
      captureDocument: (req, admitted) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, admitted),
    });
    const confirmations = owners.bindConfirmations(original);
    closers.push(owners.retire);
    const live = { owner, queue, graph: {}, realm: 'global', database: getCurrentDbClientSnapshot()!, originalLease: lease };
    const sources = { current: () => true, rotate: unexpected, im: { official: () => null }, batch: { realm: () => live.realm },
      second: { records: { busy: () => false }, publish() {}, captureDeviceAuthority: () => null } } as unknown as Wave4OwnerSources;
    const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: key });
    const start = async () => mode === 'complete'
      ? completeProductionOwnerStartup(await owners.beginStartup(), sources, {
        ...live, current: () => live, registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
        worktrees: createHostWorktreeLifecycle(profile), onCompensationError: unexpected, assertWritable: () => lease.assertCurrent(),
        iconPartition: { credentials, outbound }, finalization: {} as never,
      })
      : startHostProductionOwner(await owners.beginStartup(), sources, {
        ownerId, accountEpoch: owner.ownerGeneration, accountRealm: live.realm, fallbackRegion: () => live.realm,
        startupLease: mode === 'unleased' ? null : lease, originalDatabase: live.database, originalGraph: live.graph,
        readCurrent: () => ({ graph: live.graph, lease }), queue, worktrees: () => createHostWorktreeLifecycle(profile),
        assertWritable: () => lease.assertCurrent(), registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
        onCompensationError: unexpected, iconPartition: { credentials, outbound },
        orca: {} as never, drainHistories: unexpected, closeRuntime: unexpected, disposeSession: unexpected,
        clearSessionIntent: unexpected, pinned: {} as never, markManuallyRenamed: unexpected, acknowledgeSessionRead: unexpected,
      });
    let handle = await start();
    closers.push(() => handle?.dispose());
    const assembly = createHostAssemblyContext(hostAssemblySources({ profileDir: profile, admission: lease,
      taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
        assertWritable: lease.assertCurrent, profileHoldGeneration: queue.profileHoldGeneration },
      generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, inputQueue: {}, profileHolds: {},
      hostLog: { warn() {} }, ownerBoundary: {}, interactionBroker: {}, captureWave4: owners.capture } as never));
    const pluginMarket = { owner: () => { const stamp = getActiveDataOwnerPushStamp(); return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration }; },
      isBoundaryPending: isAppSessionBoundaryPending };
    const family = pluginMarketIpcBindings({ pluginMarket, cachedServerIcon: assembly.captureCachedServerIconOperation } as never);
    const route = createHostIpcRoute({ entries: [entry], instanceId: 'host', readOwnerStamp: getActiveDataOwnerPushStamp,
      assertWritable: () => lease.assertCurrent(), bindings: { [channel]: family[channel]! } });
    const token = randomUUID(), connection = randomUUID();
    const disconnected = Promise.withResolvers<void>();
    const server = createHostServer({ instanceId: 'host', token, events: createEventHub(), isOwnerReady: () => true,
      readSessionOwnerStamp: getActiveDataOwnerPushStamp, ipcRoute: route, connectController(caller: string, send: () => boolean) {
        const stop = confirmations.connect(caller, send), register = stop.registerDocument;
        return Object.assign(() => { stop(); disconnected.resolve(); }, stop,
          { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
      } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject, onEvent() {}, onState(next) { if (next.status === 'connected') ready.resolve(); } });
    closers.push(() => stream.stop());
    await ready.promise;
    async function window() {
      const doc = randomUUID();
      const post = (name: string, body: object, extra = {}) => fetch(url + '/api/ipc/' + encodeURIComponent(name), {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra }, body: JSON.stringify({ ...body, owner }) });
      const opened = await post(lifetime, { operation: 'open', born: Date.now() });
      assert.equal(opened.status, 200);
      const ticket = (await opened.json()).result;
      const call = async (input: unknown, extra = {}) => {
        const response = await post(channel, { args: [input], documentTicket: ticket }, extra);
        return { status: response.status, body: await response.json() };
      };
      const value = async (input: unknown) => {
        const reply = await call(input);
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        return reply.body.result as string | null;
      };
      return { call, value };
    }
    const restart = async () => { handle = await start(); };
    return { owner, window, restart, stop, family, handle: () => handle,
      async disconnect() { stream.stop(); await disconnected.promise; } };
  }
  const directory = (owner = 'A') => path.join(ownerScopedPath(profile, owner, 'plugin-market-icons'), 'global');
  const slots = (owner = 'A') => fs.existsSync(directory(owner)) ? fs.readdirSync(directory(owner)).sort() : null;
  const keys = () => fs.existsSync(path.join(profile, 'safe-storage'))
    ? fs.readdirSync(path.join(profile, 'safe-storage')).filter(name => name.startsWith('plugin_market_icon_partition_')) : [];
  const hold = () => { state.held = true; state.generation++; };
  return { state, hits, boot, directory, slots, keys, hold, profile };
}

test('a cold read through the Host route creates nothing, and a route without the owner partition stays unavailable', disk, async t => {
  const f = await fixture(t);
  const host = await f.boot();
  const window = await host.window();
  assert.equal(await window.value(icon('icon.png', false)), null);
  assert.equal(await window.value({ ...icon(), url: null }), null);
  const { sha256, variant } = icon();
  assert.equal(await window.value({ sha256, variant }), null);
  assert.equal(fs.existsSync(path.join(f.profile, 'owners')) && fs.readdirSync(path.join(f.profile, 'owners'), { recursive: true })
    .some(name => String(name).includes('plugin-market-icons')), false);
  assert.deepEqual(f.keys(), []);
  assert.deepEqual(f.hits, []);
  const unstreamed = await window.call(icon(), { 'x-cindy-model-connection': randomUUID() });
  assert.deepEqual([unstreamed.status, unstreamed.body.error.code], [403, 'audience_denied']);
  assert.equal((await window.call(icon(), { origin: 'http://127.0.0.1' })).status, 403);
  const unbound = pluginMarketIpcBindings({ pluginMarket: { owner: () => host.owner, isBoundaryPending: () => false } } as never);
  await assert.rejects(async () => unbound[channel]!([icon()], { owner: host.owner } as never), { code: 'PRECONDITION_FAILED', message: /Icon cache unavailable/ });
  await assert.rejects(async () => host.family[channel]!([icon()], { owner: host.owner, caller: 'local', signal: new AbortController().signal } as never),
    { code: 'PRECONDITION_FAILED', message: /Icon cache unavailable/ });
  assert.deepEqual(f.hits, []);
});

test('a controlled fetch publishes once into the private partition and a restarted Host reads it back byte for byte', disk, async t => {
  const f = await fixture(t);
  const first = await f.boot();
  assert.deepEqual(decoded(await (await first.window()).value(icon())), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.equal(f.keys().length, 1);
  const [slot] = f.slots()!;
  assert.match(slot!, /\.icon$/);
  assert.equal(fs.statSync(path.join(f.directory(), slot!)).mode & 0o077, 0);
  assert.equal(fs.statSync(f.directory()).mode & 0o077, 0);
  await first.stop();
  const second = await f.boot();
  assert.deepEqual(decoded(await (await second.window()).value(icon('icon.png', false))), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.deepEqual(f.slots(), [slot]);
});

test('two windows share one publication, a new owner generation closes the old one and a replaced directory is refused', disk, async t => {
  const f = await fixture(t);
  const host = await f.boot();
  const [left, right] = [await host.window(), await host.window()];
  const results = await Promise.all([left.value(icon()), right.value(icon()), left.value(icon()), right.value(icon())]);
  for (const result of results) assert.deepEqual(decoded(result), png);
  assert.deepEqual(f.slots()!.filter(name => !name.endsWith('.icon')), []);
  assert.equal(f.slots()!.length, 1);
  assert.equal(f.keys().length, 1);
  const released = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  f.state.afterResponse = async () => { reached.resolve(); await released.promise; };
  const pending = left.call(icon('other', true, other));
  await reached.promise;
  const retired = host.handle()!;
  const restarted = host.restart();
  released.resolve();
  assert.notEqual((await pending).status, 200);
  await restarted;
  await retired.dispose();
  f.state.afterResponse = async () => {};
  assert.equal(f.slots()!.length, 1);
  assert.deepEqual(decoded(await (await host.window()).value(icon('icon.png', false))), png);
  fs.renameSync(f.directory(), f.directory() + '.old');
  fs.mkdirSync(f.directory(), { mode: 0o700 });
  const replaced = await host.window();
  assert.equal((await replaced.call(icon())).body.error?.code, 'PRECONDITION_FAILED');
  assert.notEqual((await replaced.call(icon('icon.png', false))).status, 200);
  assert.deepEqual(fs.readdirSync(f.directory()), []);
  assert.deepEqual(f.hits, ['/icon.png', '/other']);
});

test('accounts with the same digest never read each other slot', disk, async t => {
  const f = await fixture(t);
  const a = await f.boot('A');
  assert.deepEqual(decoded(await (await a.window()).value(icon())), png);
  await a.stop();
  const b = await f.boot('B');
  const window = await b.window();
  assert.equal(await window.value(icon('icon.png', false)), null);
  assert.deepEqual(decoded(await window.value(icon('other', true, other))), other);
  const [copied] = f.slots('A')!;
  fs.copyFileSync(path.join(f.directory('A'), copied!), path.join(f.directory('B'), copied!));
  assert.equal(await window.value(icon('icon.png', false)), null);
  assert.equal(f.keys().length, 2);
  assert.deepEqual(f.hits, ['/icon.png', '/other']);
});

test('wrong digests, out-of-bounds redirects and interrupted downloads publish nothing and cache no error', disk, async t => {
  const f = await fixture(t);
  const host = await f.boot();
  const window = await host.window();
  const digest = (fill: string) => Buffer.from('89504e470d0a1a0a' + fill.repeat(3), 'hex');
  assert.equal(await window.value(icon('wrong', true, digest('56'))), null);
  assert.equal(await window.value(icon('to-private', true, digest('57'))), null);
  assert.equal(await window.value(icon('cut')), null);
  assert.equal(await window.value({ ...icon(), url: 'http://icons.test/icon.png' }), null);
  assert.equal(await window.value(icon()), null);
  assert.deepEqual(f.slots()?.filter(name => name.endsWith('.icon')) ?? [], []);
  assert.deepEqual(f.hits, ['/wrong', '/to-private', '/cut']);
  const retired = host.handle()!;
  await host.restart();
  await retired.dispose();
  assert.deepEqual(decoded(await (await host.window()).value(icon())), png);
  assert.deepEqual(f.hits, ['/wrong', '/to-private', '/cut', '/icon.png']);
  assert.deepEqual(f.slots()!.filter(name => !name.endsWith('.icon')), []);
});

test('a hold before the write publishes nothing, a hold after the commit delivers once, and lost authority refuses', disk, async t => {
  const f = await fixture(t);
  const host = await f.boot();
  const window = await host.window();
  f.hold();
  assert.notEqual((await window.call(icon())).status, 200);
  assert.deepEqual(f.hits, []);
  f.state.held = false;
  f.state.afterResponse = async () => f.hold();
  assert.notEqual((await window.call(icon())).status, 200);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.deepEqual(f.slots()?.filter(name => name.endsWith('.icon')) ?? [], []);
  f.state.held = false;
  f.state.afterResponse = async () => {};
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
    unlink(target);
    if (/txn-.*\.journal$/.test(String(target)) && !f.state.held) f.hold();
  });
  const committed = await host.window();
  assert.deepEqual(decoded(await committed.value(icon())), png);
  assert.equal(f.state.held, true);
  assert.deepEqual(f.hits, ['/icon.png', '/icon.png']);
  t.mock.restoreAll();
  f.state.held = false;
  const live = await host.window();
  await host.disconnect();
  const dropped = await live.call(icon('icon.png', false));
  assert.deepEqual([dropped.status, dropped.body.error?.code], [403, 'audience_denied']);
  commitVolatileAppSession('cloud', 'B');
  assert.notEqual((await live.call(icon('other', true, other))).status, 200);
  assert.deepEqual(f.hits, ['/icon.png', '/icon.png']);
  assert.equal(f.slots()!.filter(name => name.endsWith('.icon')).length, 1);
});

test('startHostProductionOwner wires iconPartition through the Host route and keeps unleased startup refused', disk, async t => {
  const f = await fixture(t);
  const unleased = await f.boot('A', 'unleased');
  assert.equal(unleased.handle(), undefined);
  const refused = await (await unleased.window()).call(icon('icon.png', false));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED');
  assert.match(String(refused.body.error?.message), /Icon cache unavailable/);
  assert.deepEqual(f.hits, []);
  assert.deepEqual(f.keys(), []);
  assert.equal(f.slots(), null);
  await unleased.stop();

  const first = await f.boot('A', 'host');
  assert.ok(first.handle());
  const firstWindow = await first.window();
  assert.equal(await firstWindow.value(icon('icon.png', false)), null);
  assert.deepEqual(f.hits, []);
  assert.deepEqual(f.keys(), []);
  assert.equal(f.slots(), null);
  assert.deepEqual(decoded(await firstWindow.value(icon())), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.equal(f.keys().length, 1);
  const [slot] = f.slots()!;
  assert.match(slot!, /\.icon$/);
  await first.stop();

  const second = await f.boot('A', 'host');
  assert.deepEqual(decoded(await (await second.window()).value(icon('icon.png', false))), png);
  assert.deepEqual(f.hits, ['/icon.png']);
  assert.deepEqual(f.slots(), [slot]);
});

test('Windows refuses private icon writes through the Host route without fetching', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const window = await (await f.boot()).window();
  assert.notEqual((await window.call(icon())).status, 200);
  assert.deepEqual(f.hits, []);
  assert.equal(f.slots(), null);
});
