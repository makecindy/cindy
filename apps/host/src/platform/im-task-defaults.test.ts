import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { createWindowImTaskDefaults } from '../../../desktop/src/shared/imTaskDefaultsCore.js';
import { createImTaskDefaultsReader } from '../assembly/im-bindings.js';
import { createHostServer } from '../server.mjs';
import { createPlatformClientBridge } from './client-bridge.js';

const prefs = { model: 'model-a', providerId: 'provider-a', permissionMode: 'plan', effort: 'high', fastMode: 'ultrafast' };
const original = { dataOwnerId: 'account-a', ownerGeneration: 1 };
const headers = { authorization: 'Bearer fixture', 'x-cindy-host-instance': 'fixture' };

async function fixture(t: TestContext, supports = true) {
  let owner = original;
  let hold = 0;
  let held = false;
  let windowOwner: typeof original | undefined;
  const window = createWindowImTaskDefaults(() => windowOwner ?? owner);
  const bridge = createPlatformClientBridge({ ownerId: owner.dataOwnerId, assertCurrent() {} });
  const lost = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<WebSocket>();
  const server = createHostServer({ instanceId: 'fixture', token: 'fixture', platformClient: () => ({
    ...bridge, accept(socket: WebSocket) {
      accepted.resolve(socket);
      socket.once('close', lost.resolve);
      return bridge.accept(socket);
    },
  }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/control/platform/socket';
  const socket = new WebSocket(url, { headers });
  let calls = 0;
  let beforeReply: (() => Promise<void>) | undefined;
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(op: unknown) {
      assert.ok(op && typeof op === 'object' && 'method' in op);
      if (op.method === 'identity') return { pid: process.pid, id: 'desktop', protocol: 1, imTaskDefaults: supports };
      if (op.method === 'ready' || op.method === 'freeze' || op.method === 'resume') return true;
      assert.equal(op.method, 'im.readTaskDefaults');
      calls++;
      const snapshot = window.read();
      await beforeReply?.();
      return snapshot ?? null;
    },
  });
  t.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });
  const read = createImTaskDefaultsReader({
    owner: () => owner, holdGeneration: () => hold,
    assertCurrent() { if (held) throw Error('hold'); },
    read: bridge.readImTaskDefaults,
  });
  return { window, read, url, socket, serverSocket: await accepted.promise,
    setWindowOwner: (next: typeof original) => { windowOwner = next; },
    upgrade: (action: 'prepare' | 'cancel') => bridge.control(action, { id: 'desktop', pid: process.pid }),
    waiting: () => bridge.status().waiting,
    lost: lost.promise, calls: () => calls,
    setOwner: (next: typeof owner) => { owner = next; },
    setHold: (active: boolean) => { held = active; hold++; },
    latch() {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeReply = async () => { entered.resolve(); await release.promise; };
      return { entered: entered.promise, release: release.resolve };
    },
  };
}

test('IM tasks use the latest five preferences from the connected owner window', async t => {
  const f = await fixture(t);
  f.window.receive(prefs, original);
  assert.deepEqual(await f.read(), prefs);
  const next = { ...prefs, permissionMode: 'ask', model: 'model-b', providerId: null, fastMode: false };
  f.window.receive(next, original);
  f.window.receive({ ...prefs, permissionMode: 'bogus' }, original);
  f.window.receive(prefs, { ...original, ownerGeneration: 0 });
  assert.deepEqual(await f.read(), next);
  assert.equal(f.calls(), 2);
  f.setOwner({ ...original, ownerGeneration: 3 });
  assert.equal(await f.read(), undefined);
});

test('IM task defaults preserve the fallback with an older desktop and require a native socket', async t => {
  const f = await fixture(t, false);
  f.window.receive(prefs, original);
  assert.equal(await f.read(), undefined);
  assert.equal(f.calls(), 0);
  for (const override of [{ origin: 'http://localhost' }, { authorization: '' }, { 'x-cindy-host-instance': 'other' }]) {
    const client = new WebSocket(f.url, { headers: { ...headers, ...override } });
    client.on('error', () => {});
    const [, response] = await once(client, 'unexpected-response');
    assert.equal(response.statusCode, 403);
    response.resume();
    client.terminate();
  }
});

test('IM task defaults reject A to B to A and hold/resume during a real socket read', async t => {
  const f = await fixture(t);
  f.window.receive(prefs, original);
  for (const boundary of ['owner', 'hold']) {
    const latch = f.latch();
    const reading = f.read();
    await latch.entered;
    if (boundary === 'owner') {
      f.setOwner({ dataOwnerId: 'account-b', ownerGeneration: 2 });
      f.setOwner({ ...original, ownerGeneration: 3 });
      f.window.receive(prefs, { ...original, ownerGeneration: 3 });
    } else {
      f.setHold(true);
      await assert.rejects(f.read(), /hold/);
      f.setHold(false);
    }
    latch.release();
    await assert.rejects(reading, /IM task defaults changed/);
  }
  assert.deepEqual(await f.read(), prefs);
});

test('IM task creation drops a disconnected client and expires defaults after route selection', async t => {
  const f = await fixture(t);
  f.window.receive(prefs, original);
  const checks: Array<() => void> = [];
  assert.deepEqual(await f.read(check => checks.push(check)), prefs);
  checks.forEach(check => check());
  f.socket.terminate();
  await f.lost;
  assert.throws(() => checks.forEach(check => check()), /PLATFORM_CLIENT_CHANGED/);
  assert.equal(await f.read(), undefined);
});

test('a paused Desktop supplies no defaults and queues no read for later', async t => {
  const f = await fixture(t);
  f.window.receive(prefs, original);
  await f.upgrade('prepare');
  const reading = f.read();
  const waiting = f.waiting();
  await f.upgrade('cancel');
  assert.equal(await reading, undefined);
  assert.equal(waiting, 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(await f.read(), prefs);
});

test('a desktop snapshot for another owner aborts the current read', async t => {
  const f = await fixture(t);
  const other = { ...original, dataOwnerId: 'account-b' };
  f.setWindowOwner(other);
  f.window.receive(prefs, other);
  await assert.rejects(f.read(), { code: 'PRECONDITION_FAILED' });
});

test('the read deadline rejects even while the connected Desktop has not answered', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 2500);
    return controller.signal;
  });
  const latch = f.latch();
  let failure: unknown;
  const reading = f.read().catch(error => { failure = error; });
  await latch.entered;
  const reason = new DOMException('deadline', 'TimeoutError');
  controller.abort(reason);
  await drain();
  const atDeadline = failure;
  latch.release();
  await reading;
  assert.equal(atDeadline, reason);
});

test('a socket closing on delivery invalidates the returned snapshot immediately', async t => {
  const f = await fixture(t);
  f.window.receive(prefs, original);
  f.serverSocket.once('message', () => f.serverSocket.close());
  await assert.rejects(f.read(), /PLATFORM_CLIENT_CHANGED/);
});

test('IM preference snapshots bound model and provider IDs independently', async t => {
  const f = await fixture(t);
  const limit = { ...prefs, model: 'm'.repeat(512), providerId: 'p'.repeat(2048) };
  f.window.receive(limit, original);
  assert.deepEqual(await f.read(), limit);
  for (const invalid of [{ ...limit, model: limit.model + 'x' }, { ...limit, providerId: limit.providerId + 'x' }]) {
    f.window.receive(invalid, original);
    assert.deepEqual(await f.read(), limit);
  }
});
