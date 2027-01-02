import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { DownloadError } from '../../../desktop/src/main/downloader/types.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createLlamaCppService } from '../../../desktop/src/main/local-model-runtime/llamaCppService.js';
import { assertManagedLlamaCppProvider } from '../../../desktop/src/main/local-model-runtime/managedLlamaCppProvider.js';
import { llamaCppPlatform } from '../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js';
import { MANAGED_LLAMACPP_PROVIDER_ID, type LlamaCppSnapshot } from '../../../desktop/src/shared/llamaCpp.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { windowsTarBin } from '../../../desktop/src/main/local-model-runtime/windowsTarBin.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { wireLlamaCppLifecycle } from './wiring/llama-cpp/lifecycle.js';
import { llamaCppWindowFamily } from './maker-llamacpp.js';
import { wireWave4Credentials } from './wiring/wave4-credentials.js';
import type { HostAssemblyContext } from './context.js';

const input = { repo: 'test/repo', file: 'fixture.gguf' };
const secondInput = { repo: 'test/repo', file: 'second.gguf' };
const model = Buffer.from('inert fixture');
const secondModel = Buffer.from('second inert fixture');
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel.startsWith('maker:llamacpp:') && !entry.channel.endsWith(':files'));

async function fixture(t: TestContext, metadataError?: Error) {
  const profileDir = await fs.mkdtemp(path.join(tmpdir(), 'llama-windows-'));
  const layout = hostRuntimeLayout();
  const owner = { dataOwnerId: 'test', ownerGeneration: 1 };
  const readOwnerStamp = () => ({ ...owner });
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: 'test', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(db, 'test');
  const stored = () => opened.db.prepare('SELECT * FROM custom_providers WHERE id = ?').get(MANAGED_LLAMACPP_PROVIDER_ID);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  const releasePort = async () => {
    if (reservation.listening) {
      await new Promise<void>((resolve, reject) =>
        reservation.close(error => error ? reject(error) : resolve()));
    }
  };
  t.after(releasePort);
  const confirmations = createHostConfirmations({ current: () => true, onRegistered() {} });
  const state = {
    metadataStatus: 200, hold: 0, held: false, publications: 0, transfers: 0, services: 0, turns: false,
    gate: async (_signal: AbortSignal) => {}, archive: Buffer.from('archive'),
  };
  const assertWritable = () => { if (state.held) throw Error('held'); };
  const suffix = llamaCppPlatform(process.platform, process.arch);
  const name = 'llama-b123-bin-' + suffix;
  const assetUrl = 'https://github.com/ggml-org/llama.cpp/releases/download/b123/' + name;
  const config = { list: async (options: { assertWritable(): void }) => options.assertWritable() };
  const runtime = wireLlamaCppLifecycle(() => ({
    profileDir, taskWriteAdmission: { readOwnerStamp, profileHoldGeneration: () => state.hold,
      isOwnerBoundaryPending: () => false, assertWritable },
    inputQueue: { hasRunningTurns: () => state.turns },
    captureDocument: ctx => confirmations.captureDocument(ctx, readOwnerStamp, { assertCurrent: assertWritable }),
    providerConfig: config,
    hostProviderSettings: { broadcastProviderChanged: () => { state.publications++; } },
  }), {
    createService: () => {
      state.services++;
      return createLlamaCppService(profileDir, undefined, assertManagedLlamaCppProvider, port);
    },
    downloads: check => ({
      fetch: async url => {
        check();
        if (String(url).startsWith('https://api.github.com/')) return Response.json([{ tag_name: 'b123',
          assets: [{ name, size: state.archive.length, digest: 'sha256:' + sha(state.archive), browser_download_url: assetUrl }] }]);
        assert.match(String(url), /\/api\/models\/test\/repo/);
        if (metadataError) return new Response(new ReadableStream({
          start(controller) { controller.error(metadataError); },
        }));
        if (state.metadataStatus !== 200) return new Response(null, { status: state.metadataStatus });
        return Response.json({ sha: '0'.repeat(40), siblings: [
          { rfilename: input.file, lfs: { size: model.length, sha256: sha(model) } },
          { rfilename: secondInput.file, lfs: { size: secondModel.length, sha256: sha(secondModel) } },
        ] });
      },
      transfer: async options => {
        const bytes = options.url === assetUrl ? state.archive : options.url.endsWith(secondInput.file) ? secondModel : model;
        assert.equal(options.sha256, sha(bytes));
        state.transfers++;
        await state.gate(options.signal!);
        await fs.writeFile(options.targetPath, bytes);
        return { path: options.targetPath, size: bytes.length, sha256: sha(bytes), fromCache: false, durationMs: 0, resumedFromBytes: 0 };
      },
    }),
  });
  const executor = runtime.start();
  const token = randomUUID();
  const instanceId = randomUUID();
  const sources = wireWave4Credentials({ llamaCppOwner: runtime.current, captureWave4: () => { throw Error('unexpected files call'); } } as unknown as Parameters<typeof wireWave4Credentials>[0]);
  const bindings = llamaCppWindowFamily.bind(sources as HostAssemblyContext);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  assert.equal(entries.length, 7);
  const route = createHostIpcRoute({ entries, bindings, instanceId, readOwnerStamp, assertWritable,
    isOwnerBoundaryPending: () => false });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route, readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, readOwnerStamp(), deliver) });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const streams: AbortController[] = [];
  t.after(async () => {
    for (const stream of streams) stream.abort();
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.close();
    clearCurrentDbClient(db);
    await db.dispose();
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 3 });
  });
  async function window() {
    const id = randomUUID();
    const controller = new AbortController();
    streams.push(controller);
    const stream = { id, signal: controller.signal, owner: readOwnerStamp(), instance: instanceId };
    const response = await fetch(baseUrl + '/events?protocol=2&confirmations=1', { signal: stream.signal, headers: {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    await reader.read();
    void (async () => { try { while (!(await reader.read()).done); } catch {} controller.abort(); })();
    const proxy = createHostIpcProxy({ baseUrl, instanceId, token, modelConnection: () => stream as never,
      readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {} });
    const life = new AbortController();
    const document = { id: randomUUID(), signal: life.signal };
    const call = (name: string, ...args: unknown[]) => proxy.invoke(
      entries.find(entry => entry.channel === 'maker:llamacpp:' + name)!, args, document);
    return { call, status: () => call('status') as Promise<LlamaCppSnapshot>, close: () => { proxy.retireDocument?.(document.id); life.abort(); }, disconnect: () => controller.abort() };
  }
  const first = await window();
  assert.equal(stored(), undefined);
  await first.call('ensure');
  assert.ok(stored());
  return { first, window, runtime, executor, owner, state, stored, profileDir, releasePort, root: path.join(profileDir, 'llamacpp-runtime') };
}

for (const [error, message] of [
  [new TypeError('terminated'), /DOWNLOAD_NETWORK/],
  [new DOMException('expired', 'TimeoutError'), /DOWNLOAD_TIMEOUT/],
] as const) {
  test('local model proxy preserves body error ' + error.name, async t => {
    const { first, state } = await fixture(t, error);
    await assert.rejects(first.call('download', input), message);
    assert.equal(state.transfers, 0);
  });
}

test('local model proxy preserves transfer failures across retries', async t => {
  const { first, state } = await fixture(t);
  for (const [error, message] of [
    [new DownloadError('HTTP_4XX', 'missing', undefined, 404), /DOWNLOAD_NOT_FOUND/],
    [new DownloadError('HTTP_4XX', 'gone', undefined, 410), /DOWNLOAD_NOT_FOUND/],
    [new DownloadError('URL_POLICY', 'redirect'), /DOWNLOAD_BLOCKED/],
    [new DownloadError('SIZE', 'mismatch'), /DOWNLOAD_SIZE/],
    [new DownloadError('HTTP_5XX', 'unavailable', undefined, 503), /DOWNLOAD_FAILED/],
  ] as const) {
    state.gate = async () => { throw error; };
    await assert.rejects(first.call('download', input), message);
  }
});

test('local model proxy preserves metadata errors and allows retry', async t => {
  const { first, state } = await fixture(t);
  for (const status of [401, 403, 404]) {
    state.metadataStatus = status;
    await assert.rejects(first.call('download', input), status === 404 ? /MODEL_NOT_FOUND/ : /DOWNLOAD_FORBIDDEN/);
  }
  assert.equal(state.transfers, 0);
  state.metadataStatus = 200;
  await first.call('download', input);
  assert.equal(state.transfers, 1);
});

test('local model proxy publishes once through the managed provider and polls only in the originating document', { timeout: 25_000 }, async t => {
  const { first, window, state, stored } = await fixture(t);
  const other = await window();
  const arrived = Promise.withResolvers<void>();
  state.gate = async signal => {
    arrived.resolve();
    await once(signal, 'abort');
    signal.throwIfAborted();
  };
  const transfer = first.call('download', input);
  await Promise.race([arrived.promise, transfer.then(() => assert.fail())]);
  assert.equal((await first.status()).operation?.model?.repo, input.repo);
  assert.equal((await other.status()).operation, undefined);
  await assert.rejects(other.call('cancel', 'pause'));
  await assert.rejects(other.call('stop'));
  await assert.rejects(other.call('download', input));
  await first.call('cancel', 'pause');
  assert.equal((await first.status()).operation?.paused, true);
  state.gate = async () => {};
  await first.call('cancel', 'resume');
  await transfer;
  assert.equal(state.transfers, 2);
  assert.equal(state.publications, 2);
  assert.equal(state.services, 1);
  assert.match(JSON.stringify(stored()), /fixture\.gguf/);
  assert.equal((await first.status()).models.length, 1);
});

test('the same proxy installs a synthetic archive, starts a loopback fixture and stops it', { timeout: 25_000 }, async t => {
  const { state, runtime, executor, first, profileDir, releasePort } = await fixture(t);
  const script = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const archive = path.join(profileDir, 'synthetic.tar');
  await fs.writeFile(path.join(profileDir, script), '#!' + process.execPath +
    "\nrequire('node:http').createServer((_,r)=>r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')\n");
  execFileSync(process.platform === 'win32' ? windowsTarBin() : '/usr/bin/tar', ['-cf', archive, '-C', profileDir, script]);
  state.archive = await fs.readFile(archive);
  await first.call('install');
  assert.equal((await first.status()).installed, true);
  await first.call('install');
  assert.equal(state.transfers, 1);
  await first.call('download', input);
  await assert.rejects(first.call('start'));
  if (process.platform !== 'win32') {
    executor.onExecutorAttach({ id: 'test', pid: process.pid });
    await assert.rejects(first.call('start'), /PORT_CONFLICT/);
    await releasePort();
    await first.call('start');
    assert.equal((await first.status()).running, true);
    await runtime.preflight({ providerId: MANAGED_LLAMACPP_PROVIDER_ID, remoteHostId: null });
    state.turns = true;
    await assert.rejects(first.call('stop'), /BUSY/);
    state.turns = false;
  }
  await first.call('stop');
  assert.equal((await first.status()).running, false);
  assert.equal(state.services, 1);
});

for (const event of ['cancel', 'close', 'disconnect', 'shutdown', 'hold', 'switch'] as const) {
  test('a suspended model transfer releases its writer after ' + event, { timeout: 20_000 }, async t => {
    const { state, first, root, runtime, owner, stored } = await fixture(t);
    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    state.gate = async signal => {
      entered.resolve();
      await once(signal, 'abort');
      aborted.resolve();
      signal.throwIfAborted();
    };
    const work = first.call('download', input);
    await Promise.race([entered.promise, work.then(() => assert.fail())]);
    const blocked = assert.rejects(work);
    if (event === 'switch') {
      owner.ownerGeneration++;
      owner.dataOwnerId = 'next';
      await runtime.close();
    } else if (event === 'hold') {
      state.held = true;
      state.hold++;
      await runtime.drain();
    } else if (event === 'shutdown') await runtime.close();
    else if (event === 'cancel') await first.call('cancel');
    else first[event]();
    await aborted.promise;
    await blocked;
    await runtime.close();
    assert.equal(state.publications, 1);
    assert.doesNotMatch(JSON.stringify(stored()), /fixture\.gguf/);
    const items = await fs.readdir(root);
    assert.ok(!items.some(name => /lock|download-/.test(name)), items.join(','));
    assert.deepEqual(await fs.readdir(path.join(root, 'models')), []);
  });
}

test('a profile hold during an active turn resolves and still cancels the suspended transfer', { timeout: 20_000 }, async t => {
  const { state, first, root, runtime } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  state.gate = async signal => {
    entered.resolve();
    await once(signal, 'abort');
    aborted.resolve();
    signal.throwIfAborted();
  };
  const work = first.call('download', input);
  await Promise.race([entered.promise, work.then(() => assert.fail())]);
  const blocked = assert.rejects(work, /OPERATION_CANCELLED/);
  state.turns = true;
  try {
    await runtime.drain();
    await aborted.promise;
    await blocked;
  } finally {
    state.turns = false;
    state.gate = async () => {};
  }
  await runtime.close();
  assert.equal(state.publications, 1);
  const items = await fs.readdir(root);
  assert.ok(!items.some(name => /lock|download-/.test(name)), items.join(','));
  assert.deepEqual(await fs.readdir(path.join(root, 'models')), []);
});

for (const event of ['cancel', 'retire', 'hold-cycle', 'account'] as const) {
  test('the final model rename rejects ' + event + ' after staging metadata', { timeout: 20_000 }, async t => {
    const { state, first, root, owner, runtime } = await fixture(t);
    const cancelled = Promise.withResolvers<void>();
    state.gate = async signal => signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    const write = fs.writeFile;
    const staged = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hooked = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
      await write(...args);
      if (path.basename(String(args[0])) === 'model.json') {
        staged.resolve();
        await resume.promise;
      }
    });
    syncBuiltinESMExports();
    const work = first.call('download', input);
    const blocked = assert.rejects(work);
    let cancelling: Promise<unknown> | undefined;
    try {
      await Promise.race([staged.promise, work.then(() => assert.fail())]);
      if (event === 'cancel' || event === 'retire') {
        if (event === 'cancel') cancelling = first.call('cancel', 'cancel');
        else first.close();
        await cancelled.promise;
      } else if (event === 'hold-cycle') state.hold++;
      else owner.ownerGeneration++;
    } finally {
      resume.resolve();
      hooked.mock.restore();
      syncBuiltinESMExports();
    }
    await blocked;
    await cancelling;
    await runtime.close();
    assert.equal(state.publications, 1);
    assert.deepEqual(await fs.readdir(path.join(root, 'models')), []);
  });
}

test('a competing profile lock prevents the proxy from starting a transfer', async t => {
  const { first, root, state } = await fixture(t);
  await withCrossProcessLock(path.join(root, 'runtime-writer.lock'), { label: 'model fixture', waitMs: 0 }, async lock => {
    assert.ok(lock.held);
    await assert.rejects(first.call('download', input), /BUSY/);
    assert.equal(state.transfers, 0);
    assert.equal(state.publications, 1);
  });
  await first.call('download', input);
  assert.equal(state.transfers, 1);
  assert.equal(state.publications, 2);
});

test('a late executor and retired preflight cannot start the replacement owner', async t => {
  const { runtime, first, executor, state } = await fixture(t);
  const old = runtime.forGraph();
  const route = { providerId: MANAGED_LLAMACPP_PROVIDER_ID, remoteHostId: null };
  await runtime.close();
  assert.equal(runtime.current(), null);
  await assert.rejects(first.call('download', input));
  const replacement = runtime.start();
  const late = executor.onExecutorAttach({ id: 'late', pid: process.pid });
  await assert.rejects(old(route));
  await assert.rejects(runtime.preflight(route), /LOCAL_LLAMACPP_NOT_READY/);
  const disconnect = replacement.onExecutorAttach({ id: 'late', pid: process.pid });
  late();
  await assert.rejects(runtime.preflight(route), /NOT_INSTALLED/);
  disconnect();
  assert.equal(state.publications, 1);
  assert.equal(state.transfers, 0);
});

test('preflight reuses a healthy running server during active and paused downloads while still blocking cold starts and install', { timeout: 25_000 }, async t => {
  const { state, runtime, executor, first, profileDir, releasePort } = await fixture(t);
  const route = { providerId: MANAGED_LLAMACPP_PROVIDER_ID, remoteHostId: null };
  const script = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const archive = path.join(profileDir, 'synthetic-preflight.tar');
  await fs.writeFile(path.join(profileDir, script), '#!' + process.execPath +
    "\nrequire('node:http').createServer((_,r)=>r.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')\n");
  execFileSync(process.platform === 'win32' ? windowsTarBin() : '/usr/bin/tar', ['-cf', archive, '-C', profileDir, script]);
  state.archive = await fs.readFile(archive);

  const installEntered = Promise.withResolvers<void>();
  const releaseInstall = Promise.withResolvers<void>();
  state.gate = async signal => {
    installEntered.resolve();
    await Promise.race([releaseInstall.promise, once(signal, 'abort')]);
    signal.throwIfAborted();
  };
  const installWork = first.call('install');
  try {
    await Promise.race([installEntered.promise, installWork.then(() => assert.fail())]);
    await assert.rejects(runtime.preflight(route), /BUSY/);
  } finally {
    releaseInstall.resolve();
  }
  await installWork;

  const coldDownloadEntered = Promise.withResolvers<void>();
  const releaseColdDownload = Promise.withResolvers<void>();
  state.gate = async signal => {
    coldDownloadEntered.resolve();
    await Promise.race([releaseColdDownload.promise, once(signal, 'abort')]);
    signal.throwIfAborted();
  };
  executor.onExecutorAttach({ id: 'test', pid: process.pid });
  const firstDownload = first.call('download', input);
  try {
    await Promise.race([coldDownloadEntered.promise, firstDownload.then(() => assert.fail())]);
    await assert.rejects(runtime.preflight(route), /BUSY/);
    assert.equal((await first.status()).running, false);
  } finally {
    releaseColdDownload.resolve();
  }
  await firstDownload;

  if (process.platform !== 'win32') {
    await releasePort();
    await first.call('start');
    assert.equal((await first.status()).running, true);

    const downloadEntered = Promise.withResolvers<void>();
    state.gate = async signal => {
      downloadEntered.resolve();
      await once(signal, 'abort');
      signal.throwIfAborted();
    };
    const secondDownload = first.call('download', secondInput);
    await Promise.race([downloadEntered.promise, secondDownload.then(() => assert.fail())]);
    assert.equal((await first.status()).operation?.model?.file, secondInput.file);
    await runtime.preflight(route);
    await assert.rejects(first.call('start'), /BUSY/);

    await first.call('cancel', 'pause');
    assert.equal((await first.status()).operation?.paused, true);
    await runtime.preflight(route);

    state.gate = async () => {};
    await first.call('cancel', 'resume');
    await secondDownload;
    assert.equal((await first.status()).running, true);
    assert.equal((await first.status()).models.length, 2);
    assert.equal(state.services, 1);

    await first.call('stop');
    assert.equal((await first.status()).running, false);
  }
});
