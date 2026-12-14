import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { PROTOCOL_VERSION } from '@cindy/device-link';
import { RemoteDaemonServer } from '../../../remote-daemon/src/edge/daemonServer.js';
import { RemoteDaemonEdgeManager, type RevocableEdgeCredentialStore } from '../../../remote-daemon/src/edge/edgeManager.js';
import { attachHostToRemoteDaemon, type AttachedHostRemoteDaemonBridge } from '../remote-daemon-bridge.js';
import { createHostEdgeRetirement } from './remote-daemon-revocation.js';

async function fixture(t: TestContext, environment = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-edge-'));
  const rootDir = path.join(dir, 'daemon');
  const intent = path.join(dir, 'host-edge-revocation.pending');
  const journal = path.join(rootDir, 'state', 'edge-revocation.json');
  const proof = path.join(rootDir, 'state', 'edge-revocation-proof.json');
  const disk = path.join(dir, 'fixture.json');
  const env = Object.entries(process.env).filter(([key]) => key.startsWith('CINDY_REMOTE_DAEMON_'));
  for (const [key] of env) delete process.env[key];
  const warnings: string[] = [];
  const host = () => createHostEdgeRetirement(dir, message => warnings.push(message));
  let clears = 0;
  let failClear = false;
  const save = (data: unknown) => fs.writeFileSync(disk, JSON.stringify(data), { mode: 0o600 });
  const store: RevocableEdgeCredentialStore = {
    async read() { return JSON.parse(fs.readFileSync(disk, 'utf8')); },
    async write(value) { save(value); },
    async clear() {
      if (failClear) throw new Error('disk unavailable');
      clears++;
      save(null);
    },
  };
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let daemon: RemoteDaemonServer;
  let edge: RemoteDaemonEdgeManager;
  let bridge: AttachedHostRemoteDaemonBridge;
  async function stop() {
    bridge?.dispose();
    edge?.dispose();
    await daemon?.close();
  }
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith('CINDY_REMOTE_DAEMON_')) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(env));
    await stop();
    for (const socket of relay.clients) socket.terminate();
    relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(relay, 'listening');
  const address = relay.address();
  assert(address && typeof address !== 'string');
  const deviceId = 'same-device';
  const original = {
    mode: 'self-hosted-relay' as const, deviceName: 'fixture', relayId: 'local', deviceId, ownerPublicKey: '',
    baseUrl: 'http://127.0.0.1:' + address.port, wsUrl: 'ws://127.0.0.1:' + address.port, credential: randomUUID(),
  };
  let userId = 'original';
  const events = new EventEmitter();
  let hellos = 0;
  const nextHello = () => once(events, 'hello', { signal: AbortSignal.timeout(8000) });
  relay.on('connection', socket => socket.on('message', raw => {
    if (JSON.parse(raw.toString()).kind !== 'hello') return;
    hellos++;
    events.emit('hello');
    socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
      payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId, userId, serverTime: Date.now() } }));
  }));
  async function start() {
    daemon = new RemoteDaemonServer({
      rootDir, version: '1.0.0',
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] },
    });
    edge = new RemoteDaemonEdgeManager({ daemon, credentialStore: environment ? undefined : store });
    daemon.attachEdgeManager(edge);
    await daemon.start();
    const resumed = await edge.startFromEnvOrStore();
    await attach();
    return resumed;
  }
  async function attach() {
    const connection = await attachHostToRemoteDaemon({ rootDir, hostVersion: '1.0.0', onInvoke: async () => assert.fail() });
    assert(connection);
    bridge = connection;
  }
  if (environment) Object.assign(process.env, {
    CINDY_REMOTE_DAEMON_EDGE_MODE: original.mode, CINDY_REMOTE_DAEMON_DEVICE_ID: deviceId,
    CINDY_REMOTE_DAEMON_EDGE_WS_URL: original.wsUrl, CINDY_REMOTE_DAEMON_EDGE_TOKEN: original.credential,
  });
  save(null);
  await start();
  if (!environment) await bridge!.configureEdge(original);
  if (!hellos) await nextHello();
  const id = bridge!.client.revocationId;
  assert.match(id!, /^[a-f0-9]{64}$/);
  return {
    host, intent, attach, id: id!, get bridge() { return bridge; }, get clears() { return clears; },
    failCleanup() { failClear = true; },
    async retire(fault?: 'primary' | 'both') {
      const rename = fs.renameSync;
      if (fault) fs.renameSync = (from, to) => {
        if (to === journal || (fault === 'both' && to === proof)) throw Object.assign(new Error('disk'), { code: 'EIO' });
        return rename(from, to);
      };
      try {
        const result = await host().retire(bridge, 'account-switch');
        const files = [intent, journal, proof].filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
        assert(!JSON.stringify([warnings, files, result, bridge.client.currentEdgeState]).includes(original.credential));
        return result;
      } finally { fs.renameSync = rename; }
    },
    async restart(successor: boolean) {
      await stop();
      failClear = false;
      if (successor) {
        userId = 'successor';
        if (environment) process.env.CINDY_REMOTE_DAEMON_EDGE_TOKEN = randomUUID();
        else save({ ...original, credential: randomUUID() });
      }
      const before = hellos;
      const resumed = await start();
      assert.equal(resumed, successor);
      if (resumed && hellos === before) await nextHello();
      assert.equal(hellos - before, Number(successor));
    },
  };
}

test('confirmed logout removes the intent and a repeated proof lookup never clears twice', async t => {
  const f = await fixture(t);
  assert.equal((await f.host().retire(f.bridge, 'logout')).status, 'confirmed');
  assert.equal(fs.existsSync(f.intent), false);
  await f.restart(false);
  assert.equal((await f.bridge.client.reconcileEdgeRevocation(f.id)).status, 'confirmed');
  assert.equal(f.clears, 1);
});

for (const environment of [false, true]) for (const successor of [false, true]) {
  test('primary marker failure survives restart, environment=' + environment + ', successor=' + successor, async t => {
    const f = await fixture(t, environment);
    assert.equal((await f.retire('primary')).status, 'pending_reconcile');
    assert.equal(fs.readFileSync(f.intent, 'utf8'), f.id);
    assert.equal(f.clears, 0);
    await f.restart(successor);
    assert.equal(f.clears, Number(!environment && !successor));
    assert.equal(await f.host().reconcile(f.bridge, () => true), true);
    assert.equal(fs.existsSync(f.intent), false);
    assert.equal((await f.bridge.client.reconcileEdgeRevocation('0'.repeat(64))).status, 'failed');
    assert.equal(f.clears, Number(!environment && !successor));
  });
}

test('two failed marker destinations cannot yield a receipt for a successor', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.retire('both'), { status: 'failed', reason: 'marker_failed' });
  await f.restart(true);
  assert.equal(await f.host().reconcile(f.bridge, () => true), false);
  assert.equal(fs.readFileSync(f.intent, 'utf8'), f.id);
  assert.equal(f.clears, 0);
});

test('cleanup retry requires the same Host boundary and same physical intent at settlement', async t => {
  const f = await fixture(t);
  f.failCleanup();
  assert.equal((await f.retire()).status, 'pending_reconcile');
  await f.restart(false);
  let checks = 0;
  assert.equal(await f.host().reconcile(f.bridge, () => ++checks === 1), false);
  assert.equal(fs.existsSync(f.intent), true);
  assert.equal(await f.host().reconcile(f.bridge, () => {
    if (++checks === 4) {
      fs.renameSync(f.intent, f.intent + '.prior');
      fs.writeFileSync(f.intent, f.id);
    }
    return true;
  }), false);
  assert.equal(fs.existsSync(f.intent), true);
  assert.equal(await f.host().reconcile(f.bridge, () => true), true);
  assert.equal(f.clears, 1);
});

for (const timeout of [false, true]) {
  test('lost revoke response with timeout=' + timeout + ' retries only the same request', async t => {
    const f = await fixture(t);
    const request = globalThis.fetch;
    let calls = 0;
    const started = Date.now();
    globalThis.fetch = async (input, init) => {
      const response = await request(input, init);
      if (!String(input).endsWith('/api/edge/revoke') || ++calls !== 1) return response;
      await response.arrayBuffer();
      if (timeout && !init?.signal?.aborted) await once(init!.signal!, 'abort');
      throw new Error('response unavailable');
    };
    try { assert.equal((await f.retire()).status, 'pending_reconcile'); }
    finally { globalThis.fetch = request; }
    if (timeout) assert(Date.now() - started >= 1900);
    assert.equal(calls, 2);
    assert.equal(f.clears, 1);
    await f.restart(true);
    assert.equal(await f.host().reconcile(f.bridge, () => true), true);
    assert.equal(f.clears, 1);
  });
}

test('same-owner upgrade preserves the edge, account changes require a receipt', async t => {
  const f = await fixture(t);
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'other'), false);
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'original'), true);
  assert.equal(f.clears, 0);
  await f.attach();
  assert.equal((await f.retire('primary')).status, 'pending_reconcile');
  await f.attach();
  assert.equal(f.host().handoff(f.bridge, '1.1.0', 'original', 'original'), false);
  assert.equal(await f.host().reconcile(f.bridge, () => true), true);
  assert.equal(f.clears, 1);
  assert.equal(fs.existsSync(f.intent), false);
});
