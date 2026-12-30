import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadDedicatedKey } from '../../../desktop/src/main/ssh-access/dedicatedKey.js';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { emptySshDeviceTarget, readSshDeviceAccessRecord } from '../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { withSshDirectoryWriteLease } from './directory-write-lease.js';
import { createDeviceControllerLifecycleCore } from './deviceControllerLifecycleCore.js';
import { createDeviceControllerOwner, type DeviceControllerBinding, type DeviceControllerPorts } from './deviceControllerOwner.js';

const channel = 'ssh-device-hosts:request';
const entry = findHostIpcEntry(channel)!;
const read = { operation: 'read' };
const restore = { operation: 'restore', deviceId: 'desktop' };
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43);

async function fixture(t: TestContext, fenced = true, lazy = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'ssh-device-owner-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const homeDir = join(root, 'controlled-home');
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource, join(homeDir, '.ssh'), join(homeDir, '.cindy', '.locks')])
    fs.mkdirSync(dir, { recursive: true });
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const state = {
    held: false, cycle: 1, writable: true, fence: true, ready: true, peer: true, missing: false,
    beforeReply: () => {}, beforePublish: () => {},
    probe: async () => false, drain: async () => {}, tunnel: null as number | null,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  configureAppDataDir(root);
  const ownerId = 'member';
  const login = (id = ownerId) => configureHostOwner({ userDataDir: profile, ownerId: id, mode: 'cloud' });
  login();
  const owner = getActiveDataOwnerPushStamp();
  const db = new Database(join(profile, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, ownerId);
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const file = ownerScopedUserDataPath('ssh-device-access.json');
  const key = ownerScopedUserDataPath('ssh-access', 'id_ed25519');
  const initial = JSON.stringify({ version: 1, keyDeviceId: null, targets: {
    desktop: { ...emptySshDeviceTarget(1), userDeleted: true },
  } });
  fs.writeFileSync(file, initial);
  const effects = { requests: [] as string[], probes: 0, keys: 0, writes: [] as string[], drained: 0 };
  const instance: DeviceControllerBinding['controllerInstance'] = {
    selfDeviceId: () => 'self', peer: id => state.peer && id === 'desktop' ? { desktop: true, name: 'Studio' } : null,
    controlDisabled: () => false,
    async invoke(id, request) {
      assert.equal(id, 'desktop');
      effects.requests.push(request.action);
      return { ok: true, result: { enabled: true, authorized: true, revision: 7, transports: ['tunnel'],
        endpoint: { user: 'fixture', port: 22, addresses: [{ host: '192.0.2.1', kind: 'lan' }], hostKeys: [publicKey] } } };
    },
    async probeAddress() { effects.probes++; return state.probe(); },
    async generateKeyPair() { effects.keys++; return { publicKey, privateKey: 'invalid fixture' }; },
    hostAliases: async () => new Map(), hostIdentityFile: async () => null, keyFileExists: async () => false,
    async upsertHost(spec, _, check) {
      state.beforePublish();
      check();
      assert.equal(spec.identityFile, key);
      assert.equal(spec.port, 42700);
      effects.writes.push(spec.alias);
      return 'created';
    },
    async renameHost() { throw new Error('unexpected rename'); },
    tunnels: {
      async ensure() { state.tunnel = 42700; return state.tunnel; },
      port: () => state.tunnel,
      retain(keep) { if (state.tunnel && !keep('desktop', state.tunnel)) state.tunnel = null; },
    },
    assertWritePorts() { assert.ok(state.ready); },
    async drain() { await state.drain(); effects.drained++; },
    log: { info() {}, warn() {} },
  };
  const binding = { ownerScope: activeOwnerScopeKey(), profile, generation: 1, controllerInstance: instance };
  const confirmations = createHostConfirmations({ current: () => true });
  const ports: DeviceControllerPorts = {
    directory: {
      homeDir, profileDir: profile, accountInfo: () => ({ homedir: homeDir }),
      captureWriteAdmission: () => () => assert.ok(state.writable),
      captureLaunchFence: fenced ? () => ({ profileDirs: [profile], assertCurrent() { assert.ok(state.fence); } }) : undefined,
    },
    admission: () => occupancy.admission, binding: () => state.missing ? null : binding,
    holdGeneration: () => state.cycle, captureDocument: confirmations.captureDocument,
  };
  const listeners = new Set<() => void>();
  const drains = new Set<() => Promise<void>>();
  const lifetime = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const link = {
    signal: lifetime.signal,
    self: () => instance.selfDeviceId(),
    changed(fn: () => void) {
      listeners.add(fn);
      waiting.resolve();
      return () => { listeners.delete(fn); };
    },
    onDrain(fn: () => Promise<void>) {
      drains.add(fn);
      return () => { drains.delete(fn); };
    },
  };
  let starts = 0;
  const handle = createDeviceControllerLifecycleCore(() => ({
    ports, link, check() { assert.ok(!state.missing); },
    create() { starts++; return { ...instance }; },
  }));
  const api = lazy ? {
    async close() {
      lifetime.abort();
      await Promise.all([...drains].map(fn => fn()));
    },
    request(ctx: Parameters<typeof handle>[1], input: unknown) { return handle([input], ctx); },
  } : await createDeviceControllerOwner(ports);
  const life = {
    waiting: waiting.promise,
    starts: () => starts,
    watchers: () => listeners.size,
    signal() { for (const fn of listeners) fn(); },
  };
  cleanup.push(api.close);
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], assertWritable: () => { assert.ok(occupancy.admission); occupancy.admission.assertCurrent(); }, readOwnerStamp: getActiveDataOwnerPushStamp,
    bindings: { async [channel](args, ctx) {
      const result = await api.request(ctx, args[0]);
      state.beforeReply();
      return result;
    } },
  });
  const handles = new Map<string, { retire(): void }>();
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: Parameters<typeof confirmations.connect>[1]) {
      const connection = confirmations.connect(caller, send);
      return Object.assign(() => connection(), {
        registerDocument(doc: string, deliver: typeof send) {
          const handle = connection.registerDocument(doc, owner, deliver);
          if (handle) handles.set(doc, handle);
          return handle;
        },
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': ownerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (name: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(name), {
        method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
      });
      return await response.json() as { ok: boolean; result?: Array<{ state: string; deviceId: string }> };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.ok(opened.ok);
    const call = (raw: object, documentTicket: unknown = opened.result) => post(channel, { documentTicket, args: [raw] });
    return { call, ticket: opened.result, retire: () => handles.get(document)!.retire(), stop: stream.stop };
  }
  const [one, two] = await Promise.all([window(), window()]);
  const changes = {
    missing: () => { state.missing = true; },
    instance: () => { binding.controllerInstance = { ...instance }; },
    generation: () => { binding.generation++; },
    scope: () => { binding.ownerScope += '-retired'; },
    profile: () => { binding.profile = homeDir; },
    hold: () => { state.held = true; },
    cycle: () => { state.cycle++; },
    admission: () => { state.writable = false; },
    fence: () => { state.fence = false; },
    ports: () => { state.ready = false; },
    peer: () => { state.peer = false; },
    self: () => { instance.selfDeviceId = () => 'different-device'; },
    disabled: () => { instance.controlDisabled = () => true; },
    account: () => login('other'),
    epoch: () => login(),
    database: () => setCurrentDbClient(client, ownerId),
    lease: () => occupancy.release(),
    document: () => one.retire(),
    controller: () => { void api.close(); },
  };
  const next = (generation = 2) => createDeviceControllerOwner({ ...ports,
    binding: () => ({ ...binding, generation, controllerInstance: replacement }) });
  const replacement = { ...instance };
  return { life, state, changes, one, two, api, ports, instance, initial, file, key, effects, next };
}

test('restore refreshes a real deleted host and a second restore cannot publish twice', async t => {
  const f = await fixture(t);
  assert.equal((await f.one.call(read)).result?.[0].state, 'user-deleted');
  assert.equal((await f.two.call(restore)).ok, true);
  assert.equal((await f.one.call(read)).result?.[0].state, 'ready');
  assert.equal((await f.one.call(restore)).ok, true);
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  assert.equal(f.effects.keys, 1);
  assert.equal(f.effects.probes, 1);
  assert.equal(f.effects.writes.length, 1);
  assert.equal(f.state.tunnel, 42700);
  assert.equal(fs.readFileSync(f.key, 'utf8'), 'invalid fixture');
  const stored = await readSshDeviceAccessRecord(f.file);
  assert.equal(stored.record?.targets.desktop.hostAdded, true);
  assert.equal(stored.record?.targets.desktop.userDeleted, false);
  await f.api.close();
  assert.equal(f.state.tunnel, null);
});

test('missing controller fails explicitly even with a valid file', async t => {
  const f = await fixture(t);
  f.changes.missing();
  await assert.rejects(createDeviceControllerOwner(f.ports));
  assert.equal((await f.one.call(read)).ok, false);
});

test('window tickets cannot be exchanged', async t => {
  const f = await fixture(t);
  assert.equal((await f.two.call(restore, f.one.ticket)).ok, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
});

test('only the two device host operations reach the controller', async t => {
  const f = await fixture(t);
  for (const operation of ['list', 'refresh', 'enable', 'disable', 'remove', 'reconnect', 'restore']) {
    assert.equal((await f.one.call({ operation })).ok, false);
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
});

test('unfenced controller can only read', async t => {
  const f = await fixture(t, false);
  assert.equal((await f.one.call(read)).result?.[0].state, 'user-deleted');
  assert.equal((await f.one.call(restore)).ok, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
});

test('single owner rejects both concurrent and recycled registrations', async t => {
  const f = await fixture(t);
  await assert.rejects(f.next());
  await f.api.close();
  await assert.rejects(f.next(1));
  await assert.rejects(createDeviceControllerOwner({ ...f.ports, binding: () => ({ ...f.ports.binding()!, generation: 2 }) }));
  const successor = await f.next();
  try {
    await f.api.close();
    assert.equal((await f.one.call(read)).ok, false);
    assert.equal(f.effects.drained, 1);
  } finally { await successor.close(); }
});

test('draining controller keeps ownership until probe and port shutdown finish', async t => {
  const f = await fixture(t);
  const probing = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  const draining = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let started = false;
  f.state.probe = () => { probing.resolve(); return release.promise; };
  f.state.drain = () => { started = true; draining.resolve(); return finish.promise; };
  const request = f.one.call(restore);
  try {
    await Promise.race([probing.promise, request.then(() => assert.fail('missing probe'))]);
    const closing = f.api.close();
    await turn();
    assert.equal(started, false);
    release.resolve(false);
    await draining.promise;
    await assert.rejects(f.next());
    finish.resolve();
    await closing;
    assert.equal((await request).ok, false);
    assert.equal(f.effects.writes.length, 0);
    await (await f.next()).close();
  } finally { release.resolve(false); finish.resolve(); }
});

for (const reason of ['hold', 'admission', 'fence', 'ports', 'peer', 'profile', 'lease', 'instance', 'generation',
  'scope', 'database', 'document', 'controller'] as const) {
  test('refuse before restore on ' + reason, async t => {
    const f = await fixture(t);
    if (reason === 'document') assert.ok((await f.one.call(read)).ok);
    f.changes[reason]();
    assert.equal((await f.one.call(restore)).ok, false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    assert.equal(fs.existsSync(f.key), false);
    assert.equal(f.effects.requests.length, 0);
  });
}

for (const port of ['generateKeyPair', 'probeAddress', 'upsertHost', 'invoke', 'ensure'] as const) {
  test('missing write port ' + port, async t => {
    const f = await fixture(t);
    Object.assign(port === 'ensure' ? f.instance.tunnels : f.instance, { [port]: undefined });
    assert.equal((await f.one.call(restore)).ok, false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
  });
}

for (const reason of ['hold', 'cycle', 'fence', 'document', 'database', 'self', 'peer', 'disabled'] as const) {
  test('record publication rechecks ' + reason, async t => {
    const f = await fixture(t);
    const original = fsp.writeFile;
    let writes = 0;
    t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof original>) => {
      await original(...args);
      if (String(args[0]).startsWith(f.file + '.')) { writes++; f.changes[reason](); }
    });
    assert.equal((await f.one.call(restore)).ok, false);
    assert.equal(writes, 1);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    assert.equal(f.effects.writes.length, 0);
  });
}

test('post rename hold preserves receipt and prevents follow-up writes', async t => {
  const f = await fixture(t);
  const rename = fsp.rename;
  let published = 0;
  t.mock.method(fsp, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === f.file) { published++; f.changes.hold(); }
  });
  assert.equal((await f.one.call(restore)).ok, true);
  assert.equal(published, 1);
  assert.equal((await readSshDeviceAccessRecord(f.file)).record?.targets.desktop.userDeleted, false);
  assert.equal(f.effects.keys, 0);
  assert.equal(f.effects.requests.length, 0);
});

test('host registration checks the fence again at publication', async t => {
  const f = await fixture(t);
  f.state.beforePublish = f.changes.fence;
  assert.equal((await f.one.call(restore)).ok, true);
  assert.equal(f.state.fence, false);
  assert.equal(f.effects.writes.length, 0);
  assert.equal((await readSshDeviceAccessRecord(f.file)).record?.targets.desktop.hostAdded, false);
});

for (const reason of ['hold', 'account', 'epoch', 'profile', 'lease', 'instance', 'generation', 'scope',
  'database', 'document', 'controller', 'self', 'peer', 'disabled'] as const) {
  test('final HTTP receipt on ' + reason, async t => {
    const f = await fixture(t);
    f.state.beforeReply = f.changes[reason];
    const committed = ['account', 'epoch', 'document', 'lease', 'database', 'peer', 'disabled'].includes(reason);
    const reply = await f.one.call(committed ? restore : read);
    assert.equal(f.effects.writes.length, committed ? 1 : 0);
    assert.equal(reply.ok, reason === 'hold');
    assert.equal(reply.result?.length, reason === 'hold' ? 1 : undefined);
    if (reason === 'document') {
      f.state.beforeReply = () => {};
      const committedBytes = fs.readFileSync(f.file);
      assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
      assert.equal((await f.two.call(restore)).result?.[0].state, 'ready');
      assert.deepEqual(fs.readFileSync(f.file), committedBytes);
      assert.deepEqual(f.effects.requests, ['status', 'enroll']);
      assert.equal(f.effects.writes.length, 1);
    }
  });
}

test('hold during refresh blocks the next record publication', async t => {
  const f = await fixture(t);
  const original = fsp.writeFile;
  let writes = 0;
  t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof original>) => {
    await original(...args);
    if (String(args[0]).startsWith(f.file + '.') && ++writes === 2) f.changes.hold();
  });
  assert.equal((await f.one.call(restore)).ok, true);
  assert.equal(writes, 2);
  assert.equal((await readSshDeviceAccessRecord(f.file)).record?.keyDeviceId, null);
});

test('both original documents wait for local identity and share one controller', async t => {
  const f = await fixture(t, true, true);
  f.instance.selfDeviceId = () => null;
  const request = f.one.call(restore);
  await f.life.waiting;
  assert.equal(f.life.starts(), 0);
  assert.deepEqual(f.effects.requests, []);
  f.instance.selfDeviceId = () => 'local';
  f.life.signal();
  const second = f.two.call(read);
  const response = await request; assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal((await second).ok, true);
  assert.equal(f.life.starts(), 1);
  assert.equal(f.life.watchers(), 0);
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  await f.api.close();
  assert.equal(f.effects.drained, 1);
  assert.equal(f.state.tunnel, null);
});

for (const reason of ['document', 'controller', 'cycle', 'missing', 'account'] as const) {
  test('identity wait refuses retirement before startup: ' + reason, async t => {
    const f = await fixture(t, true, true);
    f.instance.selfDeviceId = () => null;
    const request = f.one.call(restore);
    await f.life.waiting;
    f.changes[reason]();
    f.instance.selfDeviceId = () => 'local';
    f.life.signal();
    assert.equal((await request).ok, false);
    assert.equal(f.life.starts(), 0);
    assert.equal(f.life.watchers(), 0);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
  });
}

for (const edge of ['private', 'known-hosts'] as const) {
  test('publication rechecks peer while staging ' + edge, async t => {
    const f = await fixture(t);
    const original = fsp.writeFile;
    let intercepted = 0;
    t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof original>) => {
      await original(...args);
      if (edge === 'private' ? String(args[0]).startsWith(f.key + '.') : String(args[0]).includes('.cindy_known_hosts.cindy-')) {
        intercepted++;
        f.changes.disabled();
      }
    });
    assert.equal((await f.one.call(restore)).ok, false);
    assert.equal(intercepted, 1);
    assert.equal(fs.existsSync(edge === 'private' ? f.key : join(f.ports.directory.homeDir, '.ssh', 'cindy_known_hosts')), false);
    assert.equal(f.effects.writes.length, 0);
  });
}

async function savedTunnel(t: TestContext) {
  const f = await fixture(t, true, true);
  const target = { ...emptySshDeviceTarget(1), alias: 'cindy-studio', displayName: 'Studio',
    status: 'ready', hostAdded: true, endpoint: {
      hostname: '127.0.0.1', port: 42700, transport: 'tunnel', user: 'fixture', hostKeys: [publicKey],
    } };
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, keyDeviceId: null, targets: { desktop: target } }));
  let epoch = 0;
  f.instance.capturePeer = () => {
    const captured = epoch;
    return () => assert.equal(epoch, captured, 'peer retired');
  };
  const changes = new Set<() => Promise<void>>();
  Object.assign(f.instance, {
    onPeerChange(fn: () => Promise<void>) {
      changes.add(fn);
      return () => changes.delete(fn);
    },
  });
  return { ...f, revoke() { epoch++; }, subscribed: () => changes.size,
    notify: () => Promise.all([...changes].map(fn => fn())) };
}

test('saved tunnel rejects a revoked generation between probe and direct publication', async t => {
  const f = await savedTunnel(t);
  f.state.probe = async () => { f.revoke(); return true; };
  const response = await f.one.call(read);
  assert.equal(f.effects.probes, 1);
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  assert.equal(fs.existsSync(join(f.ports.directory.homeDir, '.ssh', 'cindy_known_hosts')), false);
  assert.deepEqual(f.effects.writes, []);
  assert.notEqual(response.result?.[0].state, 'ready');
});

test('saved tunnel waits for peer presence then restores once and unsubscribes on close', async t => {
  const f = await savedTunnel(t);
  f.state.peer = false;
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  assert.equal(f.state.tunnel, null);
  assert.deepEqual(f.effects.requests, []);
  f.state.peer = true;
  await Promise.all([f.notify(), f.notify()]);
  assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
  assert.equal(f.state.tunnel, 42700);
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  assert.equal(f.effects.writes.length, 1);
  assert.equal(f.subscribed(), 1);
  await f.api.close();
  assert.equal(f.subscribed(), 0);
  assert.equal(f.state.tunnel, null);
  await f.notify();
  assert.equal(f.effects.writes.length, 1);
});

test('saved tunnel drains notifications without writing during hold or after retirement', async t => {
  const f = await savedTunnel(t);
  f.state.peer = false;
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  f.state.peer = true;
  f.changes.hold();
  await f.notify();
  assert.deepEqual(f.effects.requests, []);
  f.state.held = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  f.state.probe = () => { entered.resolve(); return release.promise; };
  const refreshing = f.notify();
  await entered.promise;
  const closing = f.api.close();
  await turn();
  assert.equal(f.effects.drained, 0);
  release.resolve(true);
  await Promise.all([refreshing, closing]);
  assert.equal(f.effects.drained, 1);
  assert.equal(f.subscribed(), 0);
  assert.equal(fs.existsSync(join(f.ports.directory.homeDir, '.ssh', 'cindy_known_hosts')), false);
  assert.deepEqual(f.effects.writes, []);
});

test('saved tunnel queues peer presence while the directory writer is busy', async t => {
  const f = await savedTunnel(t);
  f.state.peer = false;
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  f.state.peer = true;
  await withSshDirectoryWriteLease(f.ports.directory, async () => {
    await Promise.all([f.notify(), f.notify()]);
    assert.deepEqual(f.effects.requests, []);
  });
  await t.waitFor(async () => {
    assert.equal(f.effects.writes.length, 1);
    assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
  }, { timeout: 10_000 });
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
});

function captureSavedTunnelRetry(t: TestContext) {
  const realSetTimeout = globalThis.setTimeout;
  let fireRetry: (() => void) | undefined;
  const timer = t.mock.method(globalThis, 'setTimeout', ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(callback, delay, ...args);
    if (delay !== undefined && delay >= 27_000 && delay <= 33_000) {
      assert.equal(fireRetry, undefined, 'expected one scheduled SSH retry');
      fireRetry = () => {
        clearTimeout(handle);
        callback(...args);
      };
    }
    return handle;
  }) as typeof setTimeout);
  return () => {
    assert.ok(fireRetry, 'expected the SSH retry to be scheduled');
    timer.mock.restore();
    fireRetry();
  };
}

test('saved tunnel delayed retry acquires a new writer after the original lease expires', async t => {
  const f = await savedTunnel(t);
  const invoke = f.instance.invoke;
  let failed = false;
  f.instance.invoke = async (...args) => {
    if (!failed) {
      failed = true;
      throw new Error('temporary transport failure');
    }
    return invoke(...args);
  };
  const fireRetry = captureSavedTunnelRetry(t);
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  assert.equal(failed, true);
  assert.equal(f.effects.writes.length, 0);
  fireRetry();
  await t.waitFor(async () => {
    assert.equal(f.effects.writes.length, 1);
    assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
  }, { timeout: 10_000 });
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
});

test('saved tunnel retains a fired retry across temporary write refusal', async t => {
  const f = await savedTunnel(t);
  const invoke = f.instance.invoke;
  let attempts = 0;
  f.instance.invoke = async (...args) => {
    if (++attempts === 1) throw new Error('temporary transport failure');
    return invoke(...args);
  };
  const refused = Promise.withResolvers<void>();
  f.instance.log.warn = () => refused.resolve();
  const fireRetry = captureSavedTunnelRetry(t);
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  f.state.writable = false;
  fireRetry();
  await refused.promise;
  assert.equal(attempts, 1);
  assert.equal(f.effects.writes.length, 0);
  f.state.writable = true;
  await t.waitFor(async () => {
    assert.equal(f.effects.writes.length, 1);
    assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
  }, { timeout: 10_000 });
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
});

test('saved tunnel keeps peer presence arriving during a refused flush', async t => {
  const f = await savedTunnel(t);
  f.state.peer = false;
  assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
  const capture = f.ports.directory.captureWriteAdmission;
  let interrupted = false;
  f.ports.directory.captureWriteAdmission = () => {
    if (!interrupted) {
      interrupted = true;
      f.state.peer = true;
      void f.notify();
      throw new Error('temporary refusal');
    }
    return capture();
  };
  await f.notify();
  assert.equal(interrupted, true);
  await t.waitFor(async () => {
    assert.equal(f.effects.writes.length, 1);
    assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
  }, { timeout: 10_000 });
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
});

for (const atStartup of [true, false]) {
  test('saved tunnel records control-off ' + (atStartup ? 'at startup' : 'on settings change') + ' and recovers on enable', async t => {
    const f = await savedTunnel(t);
    let disabled = atStartup;
    f.instance.controlDisabled = () => disabled;
    if (!atStartup) {
      assert.equal((await f.one.call(read)).result?.[0].state, 'ready');
      assert.equal(f.state.tunnel, 42700);
      disabled = true;
      await f.notify();
    }
    assert.equal((await f.one.call(read)).result?.[0].state, 'control-off');
    assert.equal(f.state.tunnel, null);
    const previous = atStartup ? 0 : 1;
    assert.equal(f.effects.writes.length, previous);
    assert.equal(f.effects.requests.length, previous * 2);
    disabled = false;
    await f.notify();
    assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
    assert.equal(f.state.tunnel, 42700);
    assert.equal(f.effects.writes.length, previous + 1);
  });
}

test('saved tunnel direct host records control-off and rechecks on enable', async t => {
  const f = await savedTunnel(t);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  saved.targets.desktop.endpoint = { ...saved.targets.desktop.endpoint, transport: 'direct', hostname: '192.0.2.1', port: 22 };
  fs.writeFileSync(f.file, JSON.stringify(saved));
  let disabled = false;
  f.instance.controlDisabled = () => disabled;
  assert.equal((await f.one.call(read)).result?.[0].state, 'ready');
  disabled = true;
  await f.notify();
  assert.equal((await f.one.call(read)).result?.[0].state, 'control-off');
  assert.deepEqual(f.effects.requests, []);
  disabled = false;
  await f.notify();
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
});

for (const verify of ['read', 'refresh']) {
  test('saved tunnel recovers ' + verify + ' after transient identity failure at scheduling', async t => {
    const f = await savedTunnel(t);
    let arm = true, fail = false, failures = 0;
    f.instance.controlDisabled = () => {
      if (arm) { arm = false; fail = true; }
      return false;
    };
    f.instance.selfDeviceId = () => {
      if (!fail) return 'self';
      fail = false;
      failures++;
      return null;
    };
    f.state.peer = false;
    assert.equal((await f.one.call(read)).result?.[0].state, 'pending');
    f.state.peer = true;
    await f.notify();
    assert.equal(failures, 1);
    if (verify === 'read') {
      const response = await f.two.call(read);
      assert.equal(response.ok, true);
      assert.equal(response.result?.[0].deviceId, 'desktop');
    } else {
      await t.waitFor(() => assert.equal(f.effects.writes.length, 1), { timeout: 10_000 });
      assert.deepEqual(f.effects.requests, ['status', 'enroll']);
    }
  });
}

test('saved tunnel retries startup capture without another peer event', async t => {
  const f = await savedTunnel(t);
  let arm = true, fail = false, failures = 0;
  f.instance.controlDisabled = () => {
    if (arm) { arm = false; fail = true; }
    return false;
  };
  f.instance.selfDeviceId = () => {
    if (!fail) return 'self';
    fail = false;
    failures++;
    return null;
  };
  const response = await f.one.call(read);
  assert.equal(failures, 1);
  assert.equal(response.ok, true);
  await t.waitFor(() => assert.equal(f.effects.writes.length, 1), { timeout: 10_000 });
  assert.deepEqual(f.effects.requests, ['status', 'enroll']);
  assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
});

test('saved tunnel key repair survives a synchronous microtask capture failure', async t => {
  const f = await savedTunnel(t);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  saved.targets.other = { ...saved.targets.desktop, alias: 'cindy-other', displayName: 'Other', enrolledFingerprint: 'SHA256:' + 'A'.repeat(43),
    endpoint: { ...saved.targets.desktop.endpoint, transport: 'direct', hostname: '192.0.2.2', port: 22 } };
  fs.writeFileSync(f.file, JSON.stringify(saved));
  let fail = false, failures = 0;
  f.instance.log.info = message => {
    if (message.includes('created its dedicated key')) queueMicrotask(() => { fail = true; });
  };
  f.instance.selfDeviceId = () => {
    if (!fail) return 'self';
    failures++;
    fail = false;
    return null;
  };
  f.instance.peer = id => ({ desktop: true, name: id === 'desktop' ? 'Studio' : 'Other' });
  const invoke = f.instance.invoke;
  const repaired: string[] = [];
  f.instance.invoke = async (id, request, check) => {
    if (id === 'other') repaired.push(request.action);
    return invoke('desktop', request, check);
  };
  const response = await f.one.call(read);
  assert.equal(failures, 1);
  assert.equal(response.ok, true);
  await t.waitFor(() => assert.deepEqual(repaired, ['status', 'enroll']), { timeout: 10_000 });
  assert.equal((await f.two.call(read)).ok, true);
});

test('saved tunnel preserves the previous key pair on refusal and rotates on retry', async t => {
  const f = await savedTunnel(t);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, keyDeviceId: 'previous-device' }));
  fs.mkdirSync(dirname(f.key), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f.key, 'previous fixture', { mode: 0o600 });
  fs.writeFileSync(f.key + '.pub', publicKey);
  const old = await loadDedicatedKey(dirname(f.key));
  assert.ok(old);
  const original = fsp.writeFile;
  let refused = false;
  t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof original>) => {
    await original(...args);
    if (!refused && String(args[0]).startsWith(f.key + '.')) {
      refused = true;
      f.state.writable = false;
    }
  });
  const fireRetry = captureSavedTunnelRetry(t);
  await f.one.call(read);
  assert.equal(refused, true);
  assert.equal((await loadDedicatedKey(dirname(f.key)))?.fingerprint === old.fingerprint, true);
  assert.equal(fs.readFileSync(f.key, 'utf8') === 'previous fixture', true);
  assert.deepEqual(f.effects.requests, []);
  f.state.writable = true;
  fireRetry();
  await t.waitFor(() => assert.equal(f.effects.writes.length, 1), { timeout: 10_000 });
  assert.equal(f.effects.keys, 2);
  assert.equal(fs.readFileSync(f.key, 'utf8') === 'invalid fixture', true);
  assert.equal((await f.two.call(read)).result?.[0].state, 'ready');
});
