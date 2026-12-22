import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import { createLlamaCppService } from '../../../desktop/src/main/local-model-runtime/llamaCppService.js';
import { createHostLlamaCppRuntime } from './llama-cpp.js';

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'host-start-'));
  const root = path.join(dir, 'llamacpp-runtime');
  await fs.mkdir(root);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  await fs.writeFile(path.join(root, 'current.json'), JSON.stringify({ version: 'test', binary: 'server' }));
  await fs.writeFile(path.join(root, 'server'), '#!' + process.execPath +
    "\nrequire('node:http').createServer((_,r)=>r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')\n", { mode: 0o700 });
  const state = { generation: 0, validate: async () => {} };
  const owner = { dataOwnerId: 'test', ownerGeneration: 1 };
  const service = createLlamaCppService(dir, undefined, () => state.validate(), port);
  const host = createHostLlamaCppRuntime({ profileDir: dir, createService: () => service, validateProvider: async () => {},
    hasActiveTurn: () => false, refreshCatalog: async () => {}, broadcastChanged() {},
    admission: { assertWritable() {}, profileHoldGeneration: () => state.generation, readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false } });
  host.onExecutorAttach({ id: 'test', pid: process.pid });
  const ctx = { caller: 'local' as const, owner, signal: new AbortController().signal };
  const preflight = () => host.preflight({ providerId: MANAGED_LLAMACPP_PROVIDER_ID, remoteHostId: null });
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await host.close(); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  return { host, service, state, root, port, preflight, spawn, ctx };
}

for (const action of ['join', 'stop', 'cancel'] as const) {
  test('concurrent Host preflight and ' + action, { skip: process.platform === 'win32', timeout: 12_000 }, async t => {
    const f = await fixture(t);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.validate = async () => { entered.resolve(); await resume.promise; };
    const first = f.preflight();
    const outcome = Promise.allSettled([first]);
    await entered.promise;
    const observed = Promise.withResolvers<void>();
    const method = action === 'join' ? 'start' : action;
    const original = f.service[method];
    t.mock.method(f.service, method, (...args: []) => {
      observed.resolve();
      return Reflect.apply(original, f.service, args);
    });
    const next = action === 'join' ? f.preflight() : f.host.family.bind()['maker:llamacpp:' + action as 'maker:llamacpp:stop']([], f.ctx);
    try { await Promise.race([observed.promise, next]); } finally { resume.resolve(); }
    await next;
    assert.equal((await outcome)[0]!.status, action === 'join' ? 'fulfilled' : 'rejected');
    assert.equal(f.spawn.mock.callCount(), action === 'join' ? 1 : 0);
  });
}

for (const point of ['spawn', 'owner'] as const) {
  test('a complete hold cycle immediately before ' + point, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    if (point === 'spawn') {
      const close = Server.prototype.close;
      t.mock.method(Server.prototype, 'close', function (this: Server, ...args: Parameters<typeof close>) {
        const address = this.address();
        if (typeof address === 'object' && address?.port === f.port) f.state.generation += 2;
        return close.apply(this, args);
      });
    } else {
      const fetch = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
        const response = await fetch(...args);
        if (response.ok) f.state.generation += 2;
        return response;
      });
    }
    await assert.rejects(f.preflight(), /ownership changed/);
    assert.equal(f.spawn.mock.callCount(), point === 'spawn' ? 0 : 1);
    await assert.rejects(fs.stat(path.join(f.root, 'server-owner.json')), { code: 'ENOENT' });
    assert.equal((await f.service.snapshot()).running, false);
  });
}

test('stop rechecks authority after yielding and preserves a running child', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.preflight();
  const admitted = f.state.generation;
  const stopping = f.service.stop(undefined, () => { assert.equal(f.state.generation, admitted, 'hold changed'); });
  f.state.generation++;
  await assert.rejects(stopping, /hold changed/);
  assert.equal((await f.service.snapshot()).running, true);
});

test('the writer never publishes a lock record after the hold generation advances', async t => {
  const f = await fixture(t);
  const open = fs.open;
  let records = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]) === path.join(f.root, 'runtime-writer.lock') && args[1] === 'wx') {
      f.state.generation += 2;
      const writeFile = handle.writeFile.bind(handle);
      t.mock.method(handle, 'writeFile', (...input: Parameters<typeof writeFile>) => { records++; return writeFile(...input); });
    }
    return handle;
  });
  await assert.rejects(f.host.family.bind()['maker:llamacpp:start']([], f.ctx), /ownership changed/);
  assert.equal(records, 0);
});

test('direct Host stop verifies the layout before taking the writer lock', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await fs.symlink(path.join(f.root, 'server'), path.join(f.root, 'models.ini'));
  await assert.rejects(f.host.family.bind()['maker:llamacpp:stop']([], f.ctx), /RUNTIME_OWNED_ELSEWHERE/);
});
