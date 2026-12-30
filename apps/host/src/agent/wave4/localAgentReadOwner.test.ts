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
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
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
import { createLocalAgentSettingsCore } from '../../../../desktop/src/main/local-agent/settingsCore.js';
import { formatLocalAgentConnectionCode, type LocalAgentDeveloperConnection } from '../../../../desktop/src/shared/localAgent.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createLocalAgentReadOwner, type LocalAgentReadBinding, type LocalAgentReadPorts } from './localAgentReadOwner.js';

const channel = 'test:local-agent-read';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'read',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const ready = { state: 'ready', code: formatLocalAgentConnectionCode({ port: 1234, instance: 'a'.repeat(43) }) } as const;
const grant = { id: 'grant', name: 'client', clientId: 'id', createVisibleSessions: true };
type Hook = () => void | Promise<void>;
type Action = 'connections' | 'developerConnection';
type Authority = { -readonly [K in keyof LocalAgentReadBinding]: LocalAgentReadBinding[K] } & { role: 'main' | 'secondary' };

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-read-')));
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
    active: true, held: false, generation: 0, device: false, starts: 0, lists: 0, codes: 0, completed: 0,
    value: ready as LocalAgentDeveloperConnection | null, running: true, failure: false, name: grant.name,
    queued: undefined as Hook | undefined, after: undefined as Hook | undefined, final: undefined as Hook | undefined,
    foreign: undefined as Authority | undefined, absent: false, wait: undefined as Hook | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });

  db.exec('CREATE TABLE probe (value TEXT); PRAGMA query_only=ON');
  const footprint = () => [db.prepare('SELECT total_changes()').pluck().get(), ...fs.readdirSync(dir).sort()];
  const forbidden = (): never => { throw new Error('Unexpected local agent mutation'); };
  const settings = createLocalAgentSettingsCore({
    current: () => !state.running ? undefined : Promise.resolve(state.wait?.()).then(() => ({
      captureGrantAuthority: () => () => state.running,
      connections: () => [{ ...grant, name: state.name, code: ready.code }],
      revoke: forbidden, revokeAll: forbidden, setCreateVisibleSessions: forbidden,
    })),
    startupFailure: () => state.failure ? Error(ready.code) : undefined,
    owner: () => 'A', boundaryPending: () => false, confirm: forbidden,
    operation: action => action(), t: forbidden,
  });
  const reads = {
    start() { state.starts++; },
    async connections(check: () => void) {
      state.lists++;
      const items = await settings.localAgentConnections(check);
      await state.after?.();
      return items;
    },
    async developerConnection(check: () => void) {
      state.codes++;
      check();
      const result = state.value;
      await state.after?.();
      return result;
    },
  };
  const windows = new Map<string, Omit<Authority, 'registration'> & { registration?: DocumentRegistration }>();
  const ports: LocalAgentReadPorts = {
    holdGeneration: () => state.generation, admission: () => lease,
    captureDocument: (ctx, check) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, check),
    current(registration) {
      if (state.absent) return null;
      const live = windows.get(registration.document);
      if (live && !live.registration) live.registration = registration;
      return state.foreign ?? (live?.registration ? { ...live, registration: live.registration } : null);
    },
  };
  const api = createLocalAgentReadOwner(ports);
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const action = args[0] as Action;
      const invoke = () => api[action](ctx);
      const pending = state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel }, invoke) : invoke();
      state.queued?.();
      const receipt = await pending;
      state.completed++;
      await state.final?.();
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
  async function window(developerWindow = true, role: Authority['role'] = 'main') {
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
    const post = async (key: string, body: object, extra = {}, signal?: AbortSignal) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', signal, headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const live: Omit<Authority, 'registration'> & { registration?: DocumentRegistration } = {
      window: {}, document: {}, owner: 'A',
      ownerGeneration: owner.ownerGeneration, profile, lease, developerWindow, role,
      serviceGeneration: 0, serviceInstance: randomUUID(), instanceKind: 'development', packaged: false, personalRuntime: false, reads,
    };
    windows.set(document, live);
    return {
      live, stream, ticket: opened.result,
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
      otherStream: () => post(channel, { documentTicket: opened.result, args: ['developerConnection'] },
        { 'x-cindy-model-connection': randomUUID() }),
      call: (action: Action = 'developerConnection', ticket = opened.result, signal?: AbortSignal) =>
        post(channel, { documentTicket: ticket, args: [action] }, {}, signal),
    };
  }
  return {
    state, window, client, footprint, ports, lease, occupancy, importSource,
    hold() { state.held = true; state.generation++; },
  };
}

function refused(reply: { status: number; result: unknown }) {
  assert.notEqual(reply.status, 200);
  assert.ok(!JSON.stringify(reply).includes(ready.code));
  assert.equal(reply.result, undefined);
}

test('two native streams share cold settings without starting a second server or exposing codes in grants', async t => {
  const f = await fixture(t);
  const ordinary = await f.window(false), dev = await f.window(true, 'secondary');
  const { state } = f;
  const before = f.footprint();
  state.running = false;
  state.value = { state: 'stopped' };
  assert.deepEqual((await ordinary.call('connections')).result, []);
  assert.deepEqual((await dev.call()).result, state.value);
  assert.equal(state.starts, 0);
  state.failure = true;
  refused(await ordinary.call('connections'));
  state.failure = false;
  state.running = true;
  for (const next of ['starting', 'host-in-use', 'failed', 'owner-unavailable'] as const) {
    state.value = Object.assign({ state: next }, { code: ready.code });
    assert.deepEqual((await dev.call()).result, { state: next });
  }
  state.value = ready;
  assert.deepEqual((await dev.call()).result, ready);
  assert.deepEqual((await ordinary.call('connections')).result, [grant]);
  assert.deepEqual((await dev.call('connections')).result, [grant]);
  state.name = ready.code;
  refused(await ordinary.call('connections'));
  assert.equal(state.starts, 0);
  assert.deepEqual(f.footprint(), before);
  const stats = (globalThis as unknown as Record<symbol, { first: number[] }>)[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(stats && stats.first.some(ms => ms > 0));
    t.diagnostic('positive-delay-ms=' + Math.max(...stats.first));
  }
});

test('neither role, a copied registration nor a ticket from another stream authorizes a read', async t => {
  const f = await fixture(t);
  const main = await f.window(false), secondary = await f.window(false, 'secondary');
  refused(await main.call());
  refused(await secondary.call());
  refused(await secondary.call('developerConnection', main.ticket));
  refused(await main.otherStream());
  assert.equal(f.state.codes, 0);
  main.live.developerWindow = true;
  main.live.instanceKind = 'installed';
  refused(await main.call());
  main.live.instanceKind = 'development';
  main.live.packaged = true;
  refused(await main.call());
  main.live.packaged = false;
  f.state.device = true;
  refused(await main.call());
  f.state.device = false;
  f.state.absent = true;
  refused(await main.call());
  f.state.absent = false;
  for (const generation of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    main.live.serviceGeneration = generation;
    refused(await main.call());
  }
  main.live.serviceGeneration = 0;
  for (const instance of ['', 'not-a-service', '00000000-0000-0000-0000-000000000000']) {
    main.live.serviceInstance = instance;
    refused(await main.call());
  }
  main.live.serviceInstance = randomUUID();
  f.state.foreign = { ...main.live, registration: { ...main.live.registration! } };
  refused(await main.call());
  assert.equal(f.state.codes, 0);
  assert.equal(f.state.starts, 0);
});

test('rechecks the physical profile on both sides and never returns a malformed service result', async t => {
  const f = await fixture(t), a = await f.window();
  const { profile } = a.live;
  a.live.profile = f.importSource;
  refused(await a.call());
  a.live.profile = profile;
  configureUserDataDir(f.importSource);
  refused(await a.call());
  configureUserDataDir(profile);
  assert.equal(f.state.codes, 0);
  f.state.value = { state: 'ready', code: 'invalid' };
  refused(await a.call());
  f.state.value = null;
  assert.equal((await a.call()).result, null);
});

test('strict admission rejects holds before dispatch, including a hold already released in the queue', async t => {
  const f = await fixture(t), a = await f.window();
  f.hold();
  refused(await a.call());
  refused(await a.call('connections'));
  f.state.held = false;
  f.state.queued = () => { f.hold(); f.state.held = false; };
  refused(await a.call());
  refused(await a.call('connections'));
  f.state.queued = f.hold;
  refused(await a.call());
  assert.equal(f.state.codes + f.state.lists, 0);
});

test('hold before a starting service reads grants refuses, hold after the read still delivers', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.wait = f.hold;
  refused(await a.call('connections'));
  f.state.held = false;
  f.state.wait = undefined;
  f.state.after = f.hold;
  assert.deepEqual((await a.call('connections')).result, [grant]);
  f.state.held = false;
  assert.deepEqual((await a.call()).result, ready);
  assert.equal(f.state.codes, 1);
  assert.equal(f.state.lists, 2);
});

test('a lease without the delivery method conservatively checks current admission', async t => {
  const f = await fixture(t), a = await f.window();
  const legacy = { profile: f.lease.profile, assertCurrent: f.lease.assertCurrent };
  a.live.lease = legacy;
  f.ports.admission = () => legacy;
  f.state.after = f.hold;
  refused(await a.call());
  assert.equal(f.state.codes, 1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const changes: Record<string, (f: Fixture, live: Omit<Authority, 'registration'>) => void> = {
  window: (_, live) => { live.window = {}; },
  document: (_, live) => { live.document = {}; },
  service: (_, live) => { live.serviceGeneration++; },
  restart: (_, live) => { live.serviceInstance = randomUUID(); },
  instance: (_, live) => { live.reads = { ...live.reads }; },
  generation: (_, live) => { live.ownerGeneration++; },
  owner: (_, live) => { live.owner = 'B'; },
  developer: (_, live) => { live.developerWindow = false; },
  kind: (_, live) => { live.instanceKind = 'installed'; },
  packaged: (_, live) => { live.packaged = true; },
  personal: (_, live) => { live.personalRuntime = true; },
  lease: (_, live) => { live.lease = { ...live.lease }; },
  profile: (f, live) => { live.profile = f.importSource; },
  database: f => { setCurrentDbClient(f.client, 'A'); },
  boundary: () => { beginAppSessionBoundary()(); },
  relogin: () => { commitVolatileAppSession('cloud', 'A', true); },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  release: f => { f.occupancy.release(); },
};
for (const [name, change] of Object.entries(changes)) {
  test('withholds the developer reply after ' + name + ' changes', async t => {
    const f = await fixture(t), a = await f.window();
    f.state.after = () => change(f, a.live);
    refused(await a.call());
    assert.equal(f.state.codes, 1);
    assert.equal(f.state.completed, 0);
  });
}

test('checks the original recipient again between handler completion and HTTP send', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  await b.call();
  f.state.final = () => { f.state.foreign = { ...b.live, registration: b.live.registration! }; };
  refused(await a.call());
  f.state.foreign = undefined;
  f.state.final = () => { a.live.serviceGeneration++; };
  refused(await a.call('connections'));
  f.state.final = () => { a.live.developerWindow = false; };
  refused(await a.call());
  assert.equal(f.state.completed, 4);
});

test('retiring a document while reading rejects its code and leaves its peer live', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  f.state.after = async () => { assert.equal((await a.retire()).status, 200); };
  refused(await a.call());
  f.state.after = undefined;
  refused(await a.call());
  assert.deepEqual((await b.call()).result, ready);
  assert.equal(f.state.codes, 2);
});

test('disconnect revokes the original stream while a service result is pending', async t => {
  const f = await fixture(t), a = await f.window();
  await a.call('connections');
  const { signal } = a.live.registration!;
  f.state.after = async () => {
    const stopped = once(signal, 'abort');
    a.stream.stop();
    await stopped;
  };
  refused(await a.call());
  assert.equal(f.state.completed, 1);
});

test('aborting the caller discards a delayed response', async t => {
  const f = await fixture(t), a = await f.window();
  const request = new AbortController();
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.after = () => { arrived.resolve(); return release.promise; };
  const pending = a.call('developerConnection', a.ticket, request.signal);
  await arrived.promise;
  request.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release.resolve();
  assert.equal(f.state.codes, 1);
});

test('queued reads cannot migrate to a replacement service or pass a pending account boundary', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.queued = () => { a.live.serviceGeneration++; };
  refused(await a.call());
  refused(await a.call('connections'));
  f.state.queued = undefined;
  const end = beginAppSessionBoundary();
  try {
    refused(await a.call());
    refused(await a.call('connections'));
  } finally { end(); }
  assert.equal(f.state.codes + f.state.lists, 0);
});

test('a completed read cannot cross an admission replacement or a database reinstall at final delivery', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.final = () => { setCurrentDbClient(f.client, 'A'); };
  refused(await a.call());
  const next = { ...f.lease };
  f.state.final = () => { f.ports.admission = () => next; };
  refused(await a.call());
  assert.equal(f.state.completed, 2);
});
