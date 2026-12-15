import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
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
import { createDeviceControllerOwner, type DeviceControllerBinding, type DeviceControllerPorts } from './deviceControllerOwner.js';

const channel = 'fixture:device-hosts';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'read',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const read = { operation: 'read' };
const restore = { operation: 'restore', deviceId: 'desktop' };
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43);

async function fixture(t: TestContext, fenced = true) {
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
  const api = await createDeviceControllerOwner(ports);
  cleanup.push(api.close);
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp,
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
  return { state, changes, one, two, api, ports, instance, initial, file, key, effects, next };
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

for (const reason of ['hold', 'cycle', 'fence', 'document', 'database'] as const) {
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
  'database', 'document', 'controller'] as const) {
  test('final HTTP receipt on ' + reason, async t => {
    const f = await fixture(t);
    f.state.beforeReply = f.changes[reason];
    const committed = ['account', 'epoch', 'document', 'lease', 'database'].includes(reason);
    const reply = await f.one.call(committed ? restore : read);
    assert.equal(f.effects.writes.length, committed ? 1 : 0);
    assert.equal(reply.ok, reason === 'hold');
    assert.equal(reply.result?.length, reason === 'hold' ? 1 : undefined);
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
