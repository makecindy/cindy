import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { WebSocket, WebSocketServer } from 'ws';
import { createLlamaCppService, managedModelId } from '../../../desktop/src/main/local-model-runtime/llamaCppService.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import { isRetiredDesktop } from '../platform/desktop-process-presence.js';
import { createHostProfileCoexistenceMonitor } from '../agent/profile-coexistence.js';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import { hostManagedLocalModelNotReady } from '../agent/pi-native-providers.js';
import { createHostLlamaCppRuntime } from './llama-cpp.js';

const route = { providerId: MANAGED_LLAMACPP_PROVIDER_ID, remoteHostId: null };

async function fixture(t: TestContext, afterStart?: () => Promise<void>) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'llama-host-'));
  const beforeRemove: Array<() => Promise<void>> = [];
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const state = { generation: 0, held: false, activeTurn: false, failDispose: false, retired: false, starts: 0, stops: 0, cancels: 0 };
  const disposed = Promise.withResolvers<void>();
  let validate = async () => {};
  const runtime = createHostLlamaCppRuntime({
    profileDir,
    admission: {
      readOwnerStamp: () => ({ ...owner }), profileHoldGeneration: () => state.generation,
      assertWritable: () => { if (state.held) throw Error('held'); }, isOwnerBoundaryPending: () => false,
    },
    validateProvider: () => validate(),
    createService: () => {
      const service = createLlamaCppService(profileDir);
      return { ...service,
        start: async (_reload, check, writer) => {
          await writer!(async () => { await validate(); check?.(); state.starts++; });
          await afterStart?.();
        },
        dispose: async () => { if (state.failDispose) throw Error('STOP_TIMEOUT'); state.stops++; state.cancels++; disposed.resolve(); },
      };
    },
    hasActiveTurn: () => state.activeTurn, isRetired: () => state.retired,
    refreshCatalog: async () => {}, broadcastChanged: () => {},
  });
  t.after(async () => {
    try {
      await runtime.close();
    } finally {
      try {
        for (const cleanup of beforeRemove) await cleanup();
      } finally {
        await rm(profileDir, { recursive: true, force: true });
      }
    }
  });
  const ctx = { caller: 'local' as const, owner: { ...owner }, signal: new AbortController().signal };
  return { runtime, state, owner, ctx, profileDir, disposed: disposed.promise,
    validateWith(fn: () => Promise<void>) { validate = fn; },
    beforeRemove(fn: () => Promise<void>) { beforeRemove.push(fn); },
  };
}

test('preflight rejects a completed start when its executor disconnects before the reply', async t => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await fixture(t, () => { started.resolve(); return resume.promise; });
  const disconnect = f.runtime.onExecutorAttach({ id: 'first', pid: process.pid });
  const result = f.runtime.preflight(route);
  await started.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  disconnect();
  resume.resolve();
  await assert.rejects(result, /LOCAL_LLAMACPP_NOT_READY/);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.stops, 0);
  f.state.retired = true;
  t.mock.timers.tick(1_000);
  await f.disposed;
  assert.equal(f.state.stops, 1);
});

async function attachThroughBridge(t: TestContext, runtime: Awaited<ReturnType<typeof fixture>>['runtime'], id: string, sharedBridge?: ReturnType<typeof createPlatformClientBridge>,
  beforeAccept?: (socket: WebSocket) => void) {
  const bridge = sharedBridge ?? createPlatformClientBridge({ ownerId: id, assertCurrent() {}, onExecutorAttach: runtime.onExecutorAttach });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
  await once(client, 'open');
  const peer = (await accepted)[0] as WebSocket;
  const rpc = createHostPlatformRpc(client, { assertCurrent() {}, execute: async () => ({ protocol: 1, id, pid: process.pid }) });
  t.after(async () => { rpc.close(); bridge.close(); client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeAccept?.(peer);
  await bridge.accept(peer);
  return async (reason?: 'account-switch' | 'logout') => {
    const closed = once(peer, 'close');
    if (reason === 'account-switch') bridge.close();
    else if (reason === 'logout') client.close(1000);
    else client.terminate();
    await closed;
  };
}

for (const reason of ['account-switch', 'logout', 'reconnect', 'quit', 'crash'] as const) {
  test(`client process ownership on ${reason}`, { timeout: 8_000 }, async t => {
    const f = await fixture(t);
    const disconnect = await attachThroughBridge(t, f.runtime, 'first');
    await hostManagedLocalModelNotReady(route, f.runtime.preflight);
    assert.equal(f.state.starts, 1);
    if (reason === 'logout') t.mock.timers.enable({ apis: ['setTimeout'] });
    if (reason === 'crash') f.state.retired = true;
    await disconnect(reason === 'account-switch' || reason === 'logout' ? reason : undefined);
    if (reason === 'logout') t.mock.timers.tick(6_000);
    if (reason === 'quit') f.state.retired = true;
    if (reason === 'account-switch') {
      f.owner.dataOwnerId = 'b';
      await attachThroughBridge(t, f.runtime, 'second');
    }
    if (reason === 'reconnect') await attachThroughBridge(t, f.runtime, 'first');
    if (reason === 'quit' || reason === 'crash') {
      await f.disposed;
      assert.deepEqual([f.state.stops, f.state.cancels], [1, 1]);
    } else {
      assert.deepEqual([f.state.stops, f.state.cancels], [0, 0]);
    }
  });
}

test('with no attached executor the Pi route cannot start a managed process', async t => {
  const f = await fixture(t);
  await assert.rejects(hostManagedLocalModelNotReady(route), /LOCAL_LLAMACPP_NOT_READY/);
  await assert.rejects(hostManagedLocalModelNotReady(route, f.runtime.preflight), /LOCAL_LLAMACPP_NOT_READY/);
  await hostManagedLocalModelNotReady({ ...route, remoteHostId: 'ssh' }, f.runtime.preflight);
  assert.equal(f.state.starts, 0);
  assert.equal(isRetiredDesktop({ id: 'here', pid: process.pid }), false);
});

test('the profile writer serializes separate runtimes and rejects an entire intervening hold cycle before spawn', async t => {
  const f = await fixture(t);
  const second = createHostLlamaCppRuntime({
    profileDir: f.profileDir, admission: { assertWritable() {}, profileHoldGeneration: () => 0,
      readOwnerStamp: () => f.owner, isOwnerBoundaryPending: () => false },
    hasActiveTurn: () => false, validateProvider: async () => {}, refreshCatalog: async () => {}, broadcastChanged() {},
  });
  t.after(() => second.close());
  second.onExecutorAttach({ id: 'other', pid: process.pid });
  f.runtime.onExecutorAttach({ id: 'first', pid: process.pid });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.validateWith(async () => { entered.resolve(); await release.promise; });
  const pending = f.runtime.family.bind()['maker:llamacpp:start']([], f.ctx);
  await entered.promise;
  try {
    await assert.rejects(second.family.bind()['maker:llamacpp:start']([], f.ctx), /BUSY/);
    f.state.generation += 2;
  } finally { release.resolve(); }
  await assert.rejects(pending, /ownership changed/);
  assert.equal(f.state.starts, 0);
  assert.deepEqual(await readdir(path.join(f.profileDir, 'llamacpp-runtime')), []);
});

test('hold drains an idle runtime, keeps active turns and blocks the previous owner', async t => {
  const f = await fixture(t);
  f.runtime.onExecutorAttach({ id: 'first', pid: process.pid });
  await f.runtime.preflight(route);
  f.state.activeTurn = true;
  await assert.rejects(f.runtime.prepareDesktopHold(), /BUSY/);
  assert.equal(f.state.stops, 0);
  f.state.activeTurn = false;
  f.state.held = true;
  await f.runtime.prepareDesktopHold();
  assert.equal(f.state.stops, 1);
  await assert.rejects(f.runtime.preflight(route), /held/);
  f.state.held = false;
  f.owner.ownerGeneration++;
  await assert.rejects(f.runtime.family.bind()['maker:llamacpp:ensure']([], f.ctx), /OWNER_CHANGED/);
  assert.equal(f.state.starts, 1);
});

test('a parent-format installed runtime releases its actual loopback listener for a direct Desktop',
  { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const root = path.join(f.profileDir, 'llamacpp-runtime');
  const model = { id: managedModelId('test/repo', 'first.gguf'), repo: 'test/repo', file: 'first.gguf', size: 4 };
  const directory = path.join(root, 'models', model.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'model.json'), JSON.stringify(model));
  const bin = path.join(root, 'listener');
  const listener = "require('node:http').createServer((_,r)=>r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')";
  await writeFile(`${bin}.cjs`, listener);
  await writeFile(bin, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o700 });
  const manifest = JSON.stringify({ version: 'fixture', binary: 'listener' });
  await writeFile(path.join(root, 'current.json'), manifest);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const service = createLlamaCppService(f.profileDir, undefined, undefined, port);
  const host = createHostLlamaCppRuntime({ profileDir: f.profileDir,
    admission: { readOwnerStamp: () => f.owner, isOwnerBoundaryPending: () => false, assertWritable() {}, profileHoldGeneration: () => 0 },
    createService: () => service, validateProvider: async () => {}, hasActiveTurn: () => false, refreshCatalog: async () => {}, broadcastChanged() {},
  });
  t.after(() => host.close());
  host.onExecutorAttach({ id: 'active', pid: process.pid });
  assert.deepEqual((await service.snapshot()).models, [model]);
  await host.preflight(route);
  await host.preflight(route);
  assert.equal((await service.snapshot()).canManageRuntime, true);
  let peers = [process.pid];
  const monitor = createHostProfileCoexistenceMonitor({
    scan: async () => peers, registryDir: f.profileDir, message: 'desktop', isCurrent: () => true,
    log: { warn() {} }, getPlugins: () => null, refreshPlugins: async () => {}, setState() {}, onInputReleased() {},
    input: {
      isHeldForDesktop: () => f.state.held,
      holdForDesktop() { f.state.held = true; },
      async releaseDesktopHold() { f.state.held = false; return true; },
    },
    holdHandoff: host.prepareDesktopHold,
  });
  t.after(() => monitor.stop());
  await monitor.scanNow();
  assert.equal(f.state.held, true);
  assert.equal((await service.snapshot()).running, false);
  peers = [];
  await monitor.scanNow();
  await monitor.scanNow();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.held, false);
  assert.equal(await readFile(path.join(root, 'current.json'), 'utf8'), manifest);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

test('ensure and status preserve the stored managed connection, including under a read-only hold', async t => {
  const { createDbClientForHandle } = await import('../../../desktop/src/main/localDb/client/createDbClientForHandle.js');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../../desktop/src/main/localDb/client/current.js');
  const { openOwnerDatabase } = await import('../../../desktop/src/main/localDb/startupCore.js');
  const { hostRuntimeLayout } = await import('../runtime-layout.mjs');
  const f = await fixture(t);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: f.profileDir, ownerId: 'a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  f.beforeRemove(async () => { clearCurrentDbClient(client); await client.dispose(); });
  setCurrentDbClient(client, 'a');
  const bind = f.runtime.family.bind();
  await bind['maker:llamacpp:ensure']([], f.ctx);
  const row = () => opened.db.prepare('SELECT * FROM custom_providers WHERE id = ?').get(MANAGED_LLAMACPP_PROVIDER_ID);
  const original = row();
  assert.ok(original);
  const snapshot = await bind['maker:llamacpp:status']([], f.ctx);
  assert.deepEqual(snapshot.models, []);
  f.state.held = true;
  const changes = () => opened.db.prepare('SELECT total_changes() AS total').get();
  const before = changes();
  assert.deepEqual((await bind['maker:llamacpp:status']([], f.ctx)).models, snapshot.models);
  await assert.rejects(bind['maker:llamacpp:ensure']([], f.ctx), /held/);
  assert.deepEqual(row(), original);
  assert.deepEqual(changes(), before);
  f.state.held = false;
  for (const action of ['pause', 'resume', 'cancel']) await bind['maker:llamacpp:cancel']([action], f.ctx);
  await assert.rejects(bind['maker:llamacpp:cancel'](['invalid'], f.ctx));
  await bind['maker:llamacpp:stop']([], f.ctx);
});

test('an unconfirmed profile or executable cannot start through Host preflight', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const root = path.join(f.profileDir, 'llamacpp-runtime');
  const outside = await mkdtemp(path.join(tmpdir(), 'other-model-profile-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  f.runtime.onExecutorAttach({ id: 'test', pid: process.pid });
  await symlink(outside, root);
  await assert.rejects(f.runtime.preflight(route), /RUNTIME_OWNED_ELSEWHERE/);
  assert.deepEqual(await readdir(outside), []);
  await rm(root);
  await mkdir(root);
  await symlink(process.execPath, path.join(root, 'binary'));
  await writeFile(path.join(root, 'current.json'), JSON.stringify({ version: 'old', binary: 'binary' }));
  await assert.rejects(f.runtime.preflight(route), /RUNTIME_OWNED_ELSEWHERE/);
  assert.equal(f.state.starts, 0);
});

test('a delayed close from the replaced socket cannot retire its reattached executor', async t => {
  const f = await fixture(t);
  const id = { id: 'same', pid: process.pid };
  const old = f.runtime.onExecutorAttach(id);
  const current = f.runtime.onExecutorAttach(id);
  old();
  await f.runtime.preflight(route);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.stops, 0);
  f.state.retired = true;
  current();
  old();
  current();
  await f.disposed;
  assert.equal(f.state.stops, 1);
});

test('a replacement socket that closes during retirement never becomes an attached executor', async t => {
  const f = await fixture(t);
  let count = 0;
  const entered = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<boolean>();
  const bridge = createPlatformClientBridge({ ownerId: 'a', assertCurrent() {},
    isRetired: () => { entered.resolve(); return retired.promise; },
    onExecutorAttach(id) { count++; return f.runtime.onExecutorAttach(id); },
  });
  const disconnect = await attachThroughBridge(t, f.runtime, 'old', bridge);
  await disconnect();
  const peer = Promise.withResolvers<WebSocket>();
  const pending = attachThroughBridge(t, f.runtime, 'new', bridge, peer.resolve);
  await entered.promise;
  const socket = await peer.promise;
  const closed = once(socket, 'close');
  socket.terminate();
  await closed;
  retired.resolve(true);
  await assert.rejects(pending, /PLATFORM_CLIENT_INVALID/);
  assert.equal(count, 1);
  await assert.rejects(f.runtime.preflight(route), /LOCAL_LLAMACPP_NOT_READY/);
});

test('status reads the snapshot after a failed drain without reconciling the provider', async t => {
  const f = await fixture(t);
  f.runtime.onExecutorAttach({ id: 'first', pid: process.pid });
  await f.runtime.preflight(route);
  f.state.failDispose = true;
  await assert.rejects(f.runtime.prepareDesktopHold(), /STOP_TIMEOUT/);
  const status = await f.runtime.family.bind()['maker:llamacpp:status']([], f.ctx);
  assert.deepEqual(status.models, []);
  f.state.failDispose = false;
  await f.runtime.preflight(route);
  assert.equal(f.state.starts, 2);
});

test('reuseOnly preflight rejects when the server is stopped without starting it', async t => {
  const f = await fixture(t);
  f.runtime.onExecutorAttach({ id: 'first', pid: process.pid });
  await assert.rejects(f.runtime.preflight(route, { reuseOnly: true }), /BUSY/);
  assert.equal(f.state.starts, 0);
});
