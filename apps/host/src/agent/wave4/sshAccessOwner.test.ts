import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { createSshAccessTarget, type SshAccessSettings } from '../../../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { createSshAccessOwner } from './sshAccessOwner.js';

const channel = 'ssh-access:request';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write', awaitsAcceptedWork: true,
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const read = { operation: 'read' };
const enable = { operation: 'set-enabled', enabled: true };
const end = { operation: 'end-sessions' };

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ssh-access-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const ssh = path.join(root, 'isolated');
  for (const dir of [profile, importSource, ssh]) fs.mkdirSync(dir, { recursive: true });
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
    held: false, active: true, generation: 0, writable: true, legacy: false,
    writes: 0, terminated: 0, revoked: [] as string[], calls: 0,
    beforeCommit: undefined as (() => Promise<void>) | undefined,
    afterCommit: undefined as (() => void) | undefined,
    queued: undefined as (() => void) | undefined,
    onReply: undefined as ((scope: { registration: object }) => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'target.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  db.exec('CREATE TABLE settings(enabled INTEGER)');
  const settings: SshAccessSettings = { remoteControlEnabled: true, revokedControllers: [] };
  const unexpected = () => assert.fail('Unexpected remote dispatch');
  const target = createSshAccessTarget({
    platform: 'linux', profileKey: 'test', homeDir: () => ssh, ownerScope: () => 'A',
    recordPath: () => path.join(dir, 'access.json'),
    managedCloudInstance: () => false, detectCloudGuest: async () => false,
    readSettings: () => settings,
    writeEnabledOverride: async value => {
      state.writes++;
      db.prepare('INSERT INTO settings VALUES(?)').run(value === undefined ? null : Number(value));
      settings.sshAccessEnabled = value;
    },
    revokeDevice: async device => {
      state.revoked.push(device);
      settings.revokedControllers = [...settings.revokedControllers, device];
    },
    onlineDesktopPeers: () => [], sendAnnounce: unexpected, readDeviceDirectory: async () => [],
    readPublicIpv4: async () => null, probeSshd: async () => false,
    readEndpointFacts: async () => ({ user: 'test', port: 22, lanAddresses: [], mdnsName: null, hostKeys: [] }),
    terminator: {
      endsKeySessions: true,
      terminateFingerprints: async keys => ({ supported: true, terminated: keys.size, unmapped: 0 }),
      async terminateAll(check) {
        await state.beforeCommit?.();
        check?.();
        state.terminated++;
        return { supported: true, terminated: 1, unmapped: 0 };
      },
    },
    log: { info() {}, warn() {} },
  });
  cleanup.push(() => target.deactivate());
  await target.activate();
  const set = target.setEnabled;
  t.mock.method(target, 'setEnabled', async function (this: typeof target, ...args: Parameters<typeof set>) {
    assert.equal(this, target);
    state.calls++;
    assert.equal(typeof args[1], 'function');
    assert.equal(typeof args[2], 'function');
    const pending = set(...args);
    state.queued?.();
    const result = await pending;
    state.afterCommit?.();
    return result;
  });
  const legacy = { profile: lease.profile, assertCurrent: lease.assertCurrent };
  const device: { accessTarget: typeof target | null } = { accessTarget: target };
  const ports = {
    device: () => device,
    admission: () => state.legacy ? legacy : lease,
    holdGeneration: () => state.generation,
  };
  const bind = createSshAccessOwner(ports);
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID();
  const instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit() { assert.ok(state.writable); lease.assertCurrent(); } };
      assert.equal(bind('ssh-device-hosts:request', ctx, scope), null);
      const action = bind(channel, ctx, scope)!;
      const result = await action(args[0]);
      await assert.rejects(action(args[0]));
      await state.onReply?.(scope);
      return result;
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
    controllers.close();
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
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: unexpected,
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: {code: string} } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = opened.result;
    return {
      headers,
      call: (payload: unknown, extra = {}) => post(channel, { documentTicket, args: [payload] }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: documentTicket }),
    };
  }
  return { window, state, target, device, ports, db, client, release: occupancy.release,
    hold() { state.generation++; state.held = true; } };
}

test('all six original actions use the existing target, real record and SQLite settings', async t => {
  const f = await fixture(t);
  const a = await f.window();
  assert.equal((await a.call(read)).status, 200);
  const result = await a.call(enable);
  assert.equal(result.status, 200);
  assert.equal((result.result as { setting: boolean }).setting, true);
  assert.equal(f.db.prepare('SELECT enabled FROM settings').pluck().get(), 1);
  const encoded = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), randomBytes(32)]);
  const add = await a.call({ operation: 'add-key', publicKey: 'ssh-ed25519 ' + encoded.toString('base64'), label: 'sample' });
  assert.equal(add.status, 200);
  const { fingerprint } = add.result as { fingerprint: string };
  assert.match(fingerprint, /^SHA256:/);
  assert.equal((await f.target.readLocal()).manualKeys[0].label, 'sample');
  assert.equal((await a.call({ operation: 'remove-key', fingerprint })).status, 200);
  assert.deepEqual((await f.target.readLocal()).manualKeys, []);
  const removed = await a.call({ operation: 'remove-device', deviceId: 'phone' });
  assert.equal(removed.status, 200);
  assert.equal((removed.result as { revoked: boolean }).revoked, true);
  assert.deepEqual(f.state.revoked, ['phone']);
  const ended = await a.call(end);
  assert.equal(ended.status, 200);
  assert.equal((ended.result as { sessions: { terminated: number } }).sessions.terminated, 1);
  assert.equal(f.state.terminated, 1);
  assert.equal((await a.call({ operation: 'set-enabled', enabled: null })).status, 200);
  assert.equal(f.db.prepare('SELECT enabled FROM settings ORDER BY rowid DESC').pluck().get(), null);
  const slow = (globalThis as typeof globalThis & { [key: symbol]: { first: number[] } })[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs peak ms=' + Math.max(...slow.first));
  }
});

test('strict schema, original window and no fallback target', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  const key = 'x-cindy-model-connection';
  assert.notEqual((await a.call(enable, { [key]: b.headers[key] })).status, 200);
  assert.equal((await a.call({ ...enable, deviceId: 'phone' })).error?.code, 'INVALID_PARAMS');
  assert.equal((await b.call({ operation: 'set-enabled', enabled: 1 })).error?.code, 'INVALID_PARAMS');
  f.device.accessTarget = null;
  assert.equal((await a.call(enable)).error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(f.state.calls, 0);
  assert.equal(f.state.writes, 0);
});

for (const change of ['hold', 'hold-cycle', 'permission', 'release', 'account', 'target', 'device', 'database', 'retire']) {
  test('queued setter refuses ' + change + ' before SQLite', async t => {
    const f = await fixture(t);
    const a = await f.window();
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    f.state.beforeCommit = () => { entered.resolve(); return unblock.promise; };
    const blocking = f.target.endAllSessions();
    await entered.promise;
    f.state.queued = queued.resolve;
    const response = a.call(enable);
    try {
      await Promise.race([queued.promise, response.then(() => assert.fail('setter never queued'))]);
      switch (change) {
        case 'hold': f.hold(); break;
        case 'hold-cycle': f.hold(); f.state.held = false; break;
        case 'permission': f.state.writable = false; break;
        case 'release': await f.release(); break;
        case 'account': commitVolatileAppSession('cloud', 'B', true); break;
        case 'target': f.device.accessTarget = { ...f.target }; break;
        case 'device': f.ports.device = () => ({ ...f.device }); break;
        case 'database': setCurrentDbClient(f.client, 'A'); break;
        case 'retire': await a.retire(); break;
      }
    } finally {
      unblock.resolve();
      await blocking;
    }
    assert.notEqual((await response).status, 200);
    assert.equal(f.state.writes, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) FROM settings').pluck().get(), 0);
  });
}

for (const legacy of [false, true]) {
  test('post-commit hold uses delivery admission, legacy=' + legacy, async t => {
    const f = await fixture(t);
    const a = await f.window();
    f.state.legacy = legacy;
    f.state.afterCommit = f.hold;
    const response = await a.call(enable);
    assert.equal(response.status === 200, !legacy);
    assert.equal(f.state.writes, 1);
  });
}

for (const change of ['database', 'registration', 'account', 'lease', 'target', 'retire']) {
  test('final reply rejects changed ' + change, async t => {
    const f = await fixture(t);
    const a = await f.window();
    const b = await f.window();
    let other!: object;
    f.state.onReply = scope => { other = scope.registration; };
    assert.equal((await b.call(read)).status, 200);
    f.state.onReply = async scope => {
      if (change === 'retire') await a.retire();
      if (change === 'database') setCurrentDbClient(f.client, 'A');
      if (change === 'registration') scope.registration = other;
      if (change === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (change === 'lease') f.state.legacy = true;
      if (change === 'target') f.device.accessTarget = null;
    };
    assert.notEqual((await a.call(enable)).status, 200);
    assert.equal(f.state.writes, 1);
  });
}

test('lost reply cannot repeat a side effect, only original window can reconcile', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const b = await f.window();
  f.state.afterCommit = () => { throw new Error('lost'); };
  assert.notEqual((await a.call(enable)).status, 200);
  f.state.afterCommit = undefined;
  assert.equal((await b.call(read)).status, 200);
  for (const window of [a, b]) assert.equal((await window.call(enable)).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.state.calls, 1);
  assert.equal(f.state.writes, 1);
  f.state.onReply = () => { f.state.legacy = true; };
  assert.notEqual((await a.call(read)).status, 200);
  f.state.legacy = false;
  f.state.onReply = undefined;
  assert.equal((await a.call(enable)).error?.code, 'PRECONDITION_FAILED');
  assert.equal(((await a.call(read)).result as { setting: boolean }).setting, true);
  assert.equal((await a.call(enable)).status, 200);
  assert.equal(f.state.writes, 2);
  f.state.onReply = () => { throw new Error('reply lost'); };
  assert.notEqual((await a.call(end)).status, 200);
  f.state.onReply = undefined;
  assert.equal((await a.call(end)).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.state.terminated, 1);
  await a.retire();
  assert.equal((await b.call(read)).status, 200);
  assert.equal((await b.call(end)).status, 200);
  assert.equal(f.state.terminated, 2);
});
