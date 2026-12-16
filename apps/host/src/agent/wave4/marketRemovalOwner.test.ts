import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import { PluginMarketApi } from '../../../../desktop/src/main/plugin-market/api.js';
import { PluginMarketLedger } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { PluginMarketService } from '../../../../desktop/src/main/plugin-market/service.js';
import type { PluginMarketServicePorts } from '../../../../desktop/src/main/plugin-market/servicePorts.js';
import { createMarketRemovalFeed, createMarketRemovalOwner, type MarketRemovalPorts } from './marketRemovalOwner.js';

const channel = 'plugin-market:consume-removal-notice';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};

const removed = { count: 1, name: 'Example' };
const endpoint = () => 'https://market.invalid';
const timestamp = '2026-08-03T08:00:00.000Z';
type Source = NonNullable<ReturnType<MarketRemovalPorts['runtime']>>;
type Hook = () => void;

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'market-removal-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const state = {
    active: true, held: false, generation: 0, refreshes: 0, valid: true, device: false,
    queued: undefined as Hook | undefined, completed: undefined as Hook | undefined,
    pushed: undefined as Hook | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });

  db.exec('CREATE TABLE evidence (id INTEGER PRIMARY KEY)');
  const pluginRoot = join(dir, 'cindy-brain');
  fs.mkdirSync(pluginRoot, { recursive: true });
  const manager = new GhostManager({ getRootDir: () => pluginRoot, getOwnerContextKey: () => 'cloud:A:1' });
  cleanup.push(() => manager.disposeNotificationIndex());
  const ledger = new PluginMarketLedger(join(dir, 'plugin-market', 'ledger.v1.json'));
  const removals: Array<{ pluginId: string; ghostId: string; action: string; removedAt: string;
    organizationId: string; scope: 'organization' }> = [];
  const api = new PluginMarketApi(async <T>(url: string) => {
    assert.ok(url.startsWith('/api/plugins?'));
    state.refreshes++;
    return { schemaVersion: 2, plugins: [], removals, nextCursor: null } as T;
  }, () => '1.0.0', endpoint);
  const denied = () => assert.fail('unexpected effect');
  const effects: NonNullable<PluginMarketServicePorts['desktopEffects']> = {
    async uninstallGhostAndCleanup(id, options, track) {
      assert.ok(track && options?.skipMarketLedger && options.confirmed?.physicalId === id);
      await track(async commit => {
        options.assertCurrent?.();
        await manager.uninstall(id, { assertCurrent: options.assertCurrent });
        assert.equal(fs.existsSync(join(pluginRoot, id)), false);
        commit();
      });
    },
    confirmLegacyLibraryReattach: denied, hasAdditionalGhostActivity: denied, hasPendingGhostCalls: denied,
    hasRunningGhostCindyWork: denied, hasRunningGhostErrand: denied, installOrUpdateMarketGhostPackage: denied,
    isBuiltinGhostRemovedByUser: denied, refreshPluginUsageBindings: denied, republishGhostRoster: denied,
    packCustomMarketPlugin: denied, commitCustomMarketPlugin: denied, tempRoot: denied, selectDirectory: denied,
    downloadVerifiedPlugin: denied, capturePluginUsageOperationReporter: denied,
  };
  const ports: PluginMarketServicePorts = {
    endpoint, getAuthState: () => ({ ...owner, mode: 'cloud', isAuthenticated: true, user: null }),
    getAccessToken: () => 'fixture', locale: () => 'en', getGhostManager: () => manager,
    readInitializedGhostUninstallRoster: () => manager.readUninstallRoster(),
    isGhostAvailableForActiveSession: () => true, builtinSeedYieldsToStoreVersion: denied,
    defaultInstallSubject: session => session.dataOwnerId!, desktopEffects: effects,
  };
  function create(opts = ports) { return new PluginMarketService(api, ledger, undefined, undefined, opts); }
  const service = create();
  const retired = new AbortController();
  const feed = createMarketRemovalFeed();
  const signals = new Set<(service: PluginMarketService) => void>();
  const source = {
    service, ledger, retired: retired.signal, owner: { ...owner }, current: () => state.valid,
    onSnapshotSettled(fn: (service: PluginMarketService) => void) {
      signals.add(fn);
      const release = feed.onSnapshotSettled(fn);
      return () => { release(); signals.delete(fn); };
    },
  };
  let runtime: Source = source;
  const pushes: string[] = [];
  const bindings: MarketRemovalPorts = {
    runtime: () => runtime, admission: () => lease,
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => state.generation, assertWritable: lease.assertCurrent },
    captureDocument: (ctx, admission) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, admission),
    publish(registration, event, payload) {
      assert.equal(event, 'plugin-market:removal-notice-available');
      assert.equal(payload, undefined);
      pushes.push(registration.document);
      state.pushed?.();
    },
  };
  const notices = createMarketRemovalOwner(bindings);
  cleanup.push(notices.close);
  function signal(origin = service) { for (const listener of signals) listener(origin); }
  async function remove(n = 1, reject = false) {
    const ghostId = 'example-' + n, pluginId = 'c' + String(n).repeat(24);
    const ghost = join(pluginRoot, '_ns', 'acme', ghostId);
    fs.mkdirSync(ghost, { recursive: true });
    fs.writeFileSync(join(ghost, 'ghost.json'), JSON.stringify({ schemaVersion: 3, minCindyVersion: '0.1.61',
      id: ghostId, name: removed.name, version: '1.0.0', kind: 'chip', entry: 'main.js', notify: true }));
    fs.writeFileSync(join(ghost, 'main.js'), '');
    const item = { pluginId, ghostId, namespace: 'acme', scope: 'organization' as const, organizationId: 'org-1' };
    ledger.upsertInstallation({ ...item, releaseId: 'c' + 'a'.repeat(24), version: '1.0.0', sha256: 'b'.repeat(64),
      source: 'market', installed: true, updatedAt: timestamp });
    assert.ok(manager.list().some(row => row.manifest.id === ghostId));
    removals.push({ ...item, action: 'purge', removedAt: timestamp });
    const pending = feed.observe(service, service.snapshot({ legacyCatalog: true }).then(snapshot => {
      assert.equal(snapshot.unavailableReason, null);
      if (reject) throw new Error('refresh interrupted');
      return snapshot;
    }));
    if (reject) await assert.rejects(pending, /refresh interrupted/);
    else await pending;
    assert.equal(ledger.installationForGhost(ghostId)?.installed, false);
    assert.equal(fs.existsSync(ghost), false);
    assert.equal(service.hasPendingRemovalNotice(), true);
  }
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      if (args[0] === 'subscribe') { notices.subscribe(ctx); return true; }
      const invoke = () => notices.consumeRemovalNotice(ctx);
      const pending = state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel }, invoke) : invoke();
      state.queued?.();
      const receipt = await pending;
      await state.completed?.();
      return receipt;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      document,
      withoutStream: () => post(channel, { documentTicket: opened.result, args: ['consume'] },
        { 'x-cindy-model-connection': randomUUID() }),
      call: (action = 'consume') => post(channel, { documentTicket: opened.result, args: [action] }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }
  return { state, window, service, create, source, signal, signals, notices, bindings, pushes, remove, retired,
    ledger, occupancy, client, controllers, ports, db, dir,
    replaceRuntime() { runtime = { ...source }; },
    hold() { state.held = true; state.generation++; },
  };
}

test('one real market purge reaches the original subscriber and is consumed once', async t => {
  const f = await fixture(t), a = await f.window();
  assert.equal((await a.call('subscribe')).ok, true);
  assert.deepEqual(f.pushes, []);
  await f.remove();
  assert.deepEqual(f.pushes, [a.document]);
  const receipt = await a.call();
  assert.deepEqual(receipt.result, removed, JSON.stringify(receipt));
  assert.equal(f.service.hasPendingRemovalNotice(), false);
  assert.equal((await a.call()).result, null);
  f.signal();
  assert.deepEqual(f.pushes, [a.document]);
  assert.equal(f.state.refreshes, 1);
});

test('two windows race for a batch and the next purge has a fresh receipt', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  await f.remove();
  await f.remove(2);
  const batch = { count: 2, name: null };
  const arrived: unknown[] = [];
  f.state.completed = () => { arrived.push(f.service.hasPendingRemovalNotice()); };
  const receipts = await Promise.all([a.call(), b.call()]);
  assert.ok(receipts.every(reply => reply.ok));
  assert.deepEqual(receipts.map(reply => reply.result).filter(Boolean), [batch]);
  assert.deepEqual(arrived, [false, false]);
  assert.equal(receipts.filter(reply => reply.result === null).length, 1);
  await f.remove(3);
  assert.deepEqual((await b.call()).result, removed);
  assert.equal(f.state.refreshes, 3);
});

test('pending before subscription signals on attachment and survives navigation', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  await f.remove();
  assert.equal((await a.call('subscribe')).ok, true);
  assert.equal((await b.call('subscribe')).ok, true);
  assert.deepEqual(f.pushes, [a.document, b.document]);
  assert.equal((await a.retire()).ok, true);
  f.signal();
  assert.deepEqual(f.pushes, [a.document, b.document, b.document]);
  assert.equal((await a.call()).ok, false);
  assert.deepEqual((await b.call()).result, removed);
});

test('another snapshot source cannot signal or drain the captured pool', async t => {
  const f = await fixture(t), a = await f.window();
  await f.remove();
  assert.equal((await a.call('subscribe')).ok, true);
  const foreign = f.create();
  f.signal(foreign);
  assert.deepEqual(f.pushes, [a.document]);
  f.source.service = foreign;
  assert.equal((await a.call()).ok, false);
  assert.deepEqual(f.service.consumeRemovalNotice(), removed);
  assert.equal(f.signals.size, 0);
});

test('a discovery-only service cannot stand in for the maintenance service', async t => {
  const f = await fixture(t);
  f.notices.close();
  f.source.service = f.create({ ...f.ports, desktopEffects: undefined });
  assert.throws(() => createMarketRemovalOwner(f.bindings));
  assert.equal(f.signals.size, 0);
});

test('one service has one live owner and retains its original database binding', async t => {
  const f = await fixture(t);
  assert.throws(() => createMarketRemovalOwner(f.bindings));
  assert.equal(f.signals.size, 1);
  f.notices.close();
  setCurrentDbClient(f.client, 'A');
  assert.throws(() => createMarketRemovalOwner(f.bindings));
  assert.equal(f.signals.size, 0);
});

test('device invocation through a native transport cannot consume the pool', async t => {
  const f = await fixture(t), a = await f.window();
  await f.remove();
  f.state.device = true;
  assert.equal((await a.call()).ok, false);
  f.state.device = false;
  assert.deepEqual((await a.call()).result, removed);
});

function invalidations(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    hold: f.hold,
    generation: () => f.state.generation++,
    owner: () => commitVolatileAppSession('cloud', 'B', true),
    epoch: () => commitVolatileAppSession('cloud', 'A', true),
    lease: () => f.occupancy.release(),
    database: () => setCurrentDbClient(f.client, 'A'),
    document: () => f.controllers.retireDocuments(),
    runtime: f.replaceRuntime,
    service: () => { f.source.service = f.create(); },
    ledger: () => { f.source.ledger = new PluginMarketLedger(join(f.dir, 'another.json')); },
    closed: f.notices.close,
    retired: () => f.retired.abort(),
  };
}

for (const fault of ['hold', 'generation', 'owner', 'epoch', 'lease', 'database', 'document', 'runtime',
  'service', 'ledger', 'closed', 'retired'] as const) {
  test('before dequeue rejects ' + fault + ' without losing the notice', async t => {
    const f = await fixture(t), a = await f.window();
    await f.remove();
    f.state.queued = invalidations(f)[fault];
    const reply = await a.call();
    if (fault === 'owner') commitVolatileAppSession('cloud', 'A', true);
    assert.equal(f.service.hasPendingRemovalNotice(), true);
    assert.equal(reply.ok, false);
    if (fault === 'generation') {
      f.state.queued = undefined;
      assert.deepEqual((await a.call()).result, removed);
    }
  });

  test('after consumption checks ' + fault + ' before HTTP delivery', async t => {
    const f = await fixture(t), a = await f.window();
    await f.remove();
    f.state.completed = invalidations(f)[fault];
    const reply = await a.call();
    if (fault === 'owner') commitVolatileAppSession('cloud', 'A', true);
    assert.equal(f.service.hasPendingRemovalNotice(), false);
    if (fault === 'hold' || fault === 'generation') {
      assert.deepEqual(reply.result, removed, JSON.stringify(reply));
    } else assert.equal(reply.ok, false);
  });
}

for (const fault of ['current', 'owner', 'account', 'closed', 'retired', 'database'] as const) {
  test('availability rechecks ' + fault + ' between subscribers and detaches', async t => {
    const f = await fixture(t), a = await f.window(), b = await f.window();
    await a.call('subscribe'); await b.call('subscribe');
    const notify = [...f.signals][0]!;
    f.state.pushed = () => {
      if (fault === 'current') f.state.valid = false;
      else if (fault === 'owner') f.source.owner = { ...f.source.owner, dataOwnerId: 'B' };
      else if (fault === 'account') commitVolatileAppSession('cloud', 'A', true);
      else invalidations(f)[fault]();
    };
    await f.remove();
    notify(f.service);
    assert.deepEqual(f.pushes, [a.document]);
    assert.equal(f.signals.size, 0);
  });
}

test('failed maintenance still signals a completed purge without replaying it', async t => {
  const f = await fixture(t), a = await f.window();
  await a.call('subscribe');
  await f.remove(1, true);
  assert.deepEqual(f.pushes, [a.document]);
  assert.deepEqual((await a.call()).result, removed);
  assert.equal(f.state.refreshes, 1);
});

test('a document ticket cannot consume without the original native stream', async t => {
  const f = await fixture(t), a = await f.window();
  await f.remove();
  assert.equal((await a.withoutStream()).ok, false);
  assert.deepEqual((await a.call()).result, removed);
});

test('failed delivery to one subscriber preserves the notice for another', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  await a.call('subscribe'); await b.call('subscribe');
  f.state.pushed = () => { f.state.pushed = undefined; throw new Error('window closed'); };
  await f.remove();
  f.signal();
  assert.deepEqual(f.pushes, [a.document, b.document, b.document]);
  assert.deepEqual((await b.call()).result, removed);
});
