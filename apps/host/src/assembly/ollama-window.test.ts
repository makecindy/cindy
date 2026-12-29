import '../loaders/test-home.mjs';
import { ServerResponse, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { wireLlamaCppLifecycle } from './wiring/llama-cpp/lifecycle.js';
import { ollamaFamily } from './maker-ollama.js';
import { wireWave4Credentials } from './wiring/wave4-credentials.js';
import type { HostAssemblyContext } from './context.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { modelProgressSender, registerModelProgress } from '../ipc/modelProgressCore.js';
import { createLocalModelService } from '../../../desktop/src/main/local-model-runtime/service.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../desktop/src/shared/localModelRuntime.js';
import { createHostRuntimeSelection } from '../agent/runtime-selection.js';
import { readManagedOllamaProvider } from '../../../desktop/src/main/local-model-runtime/managedOllamaProvider.js';
import { createHostPiNativeProviders, hostManagedLocalModelNotReady } from '../agent/pi-native-providers.js';

const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel.startsWith('maker:local-model:'));
const input = { providerId: MANAGED_OLLAMA_PROVIDER_ID, remoteHostId: null };
const model = 'fixture:latest';

async function fixture(t: TestContext) {
  const profileDir = await fs.mkdtemp(path.join(tmpdir(), 'ollama-windows-'));
  const layout = hostRuntimeLayout();
  const owner = { dataOwnerId: 'test', ownerGeneration: 1 };
  const readOwnerStamp = () => ({ ...owner });
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: 'test', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(db, 'test');
  let latest: AbortSignal | undefined;
  const confirmations = createHostConfirmations({ current: () => true, onRegistered(registration) { latest = registration.signal; } });
  async function retired() {
    assert.ok(latest);
    if (!latest.aborted) await once(latest, 'abort');
  }
  const state = {
    hold: 0, held: false, publications: 0, transfers: 0, services: 0, turns: false,
    archive: Buffer.from('archive'),
  };
  const assertWritable = () => { if (state.held) throw Error('held'); };

  const deletes: string[] = [];
  const late: (() => void)[] = [];
  const controls = {
    async version() {},
    async download(_signal: AbortSignal) {},
    async pull(_signal: AbortSignal) {},
  };
  const backend = createServer(async (req, res) => {
    if (req.url === '/api/version') await controls.version();
    if (req.method === 'DELETE') {
      let body = '';
      for await (const chunk of req) body += chunk;
      deletes.push(body);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.15.0', models: [], model_info: {} }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const endpoint = 'http://127.0.0.1:' + (backend.address() as AddressInfo).port;
  const previous = process.env.OLLAMA_MODELS;
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_MODELS;
    else process.env.OLLAMA_MODELS = previous;
  });
  process.env.OLLAMA_MODELS = path.join(profileDir, 'models');
  await fs.mkdir(path.join(process.env.OLLAMA_MODELS, 'blobs'), { recursive: true });
  const digest = createHash('sha256').update(state.archive).digest('hex');
  const launches = () => assert.fail('no model launch');
  const config = { list: async (options: { assertWritable(): void }) => options.assertWritable() };
  const taskWriteAdmission = { readOwnerStamp, profileHoldGeneration: () => state.hold,
    isOwnerBoundaryPending: () => false, assertWritable };
  let service!: ReturnType<typeof createLocalModelService>;
  const runtime = wireLlamaCppLifecycle(() => ({
    profileDir, taskWriteAdmission,
    inputQueue: { hasRunningTurns: () => state.turns },
    captureDocument: ctx => confirmations.captureDocument(ctx, readOwnerStamp, { assertCurrent: assertWritable }),
    providerConfig: config,
    hostProviderSettings: { broadcastProviderChanged: () => { state.publications++; } },

  }), {
    createOllama(opts) {
      state.services++;
      return service = createLocalModelService({
        ...opts, platform: 'darwin', arch: 'arm64',
        runtime: { appExists: () => false, openApp: launches, spawnSidecar: launches },
        probePreset: async () => false,
        fetchImpl: (url, init) => fetch(endpoint + new URL(url).pathname, init),
        waitForCancelledBlobs: async () => {},
        async streamPull(_name, emit, signal) {
          state.transfers++;
          late.push(() => emit({ status: 'late', error: 'late' }));
          emit({ status: 'pulling sha256:' + digest, digest: 'sha256:' + digest, completed: 1, total: 100 });
          assert.ok(signal);
          await controls.pull(signal);
          signal.throwIfAborted();
          emit({ status: 'success' });
        },
        installTransport: verify => ({
          fetchImpl: async (_url, init) => {
            verify();
            await controls.download(init!.signal!);
            return Response.json({ tag_name: 'v0.32.14', assets: [{
              name: 'ollama-darwin.tgz', size: state.archive.length, digest: 'sha256:' + digest,
              browser_download_url: 'https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz',
            }] });
          },
          request: async () => ({ response: new Response(state.archive, {
            headers: { 'Content-Length': String(state.archive.length) },
          }) }),
          async extract(_archive, destination) {
            await fs.mkdir(destination, { recursive: true });
            const file = path.join(destination, 'ollama');
            await fs.writeFile(file, 'inert');
            return file;
          },
        }),
      });
    },
  });
  const executor = runtime.start();
  const token = randomUUID();
  const instanceId = randomUUID();
  const sources = wireWave4Credentials({
    profileDir, taskWriteAdmission, admission: null, sessionControlAdmission: undefined, hostLog: createLogger('ollama-test'),
    llamaCppOwner: runtime.current, captureWave4: () => { throw Error('unexpected files call'); } });
  const bindings = ollamaFamily.bind(sources as HostAssemblyContext);
  assert.deepEqual(Object.keys(bindings).sort(), entries.map(entry => entry.channel).sort());
  assert.equal(entries.length, 10);
  let finished: (() => void) | undefined;
  const settlement = () => new Promise<void>(resolve => { finished = resolve; });
  const route = createHostIpcRoute({ entries, bindings, instanceId, readOwnerStamp, assertWritable,
    isOwnerBoundaryPending: () => false });
  const server = createHostServer({
    instanceId, token, nativeWindowPublicKey, events: createEventHub(), ipcRoute: {
      ...route,
      async handle(input: Parameters<typeof route.handle>[0]) {
        try { return await route.handle(input); }
        finally {
          if (input.channel === 'maker:local-model:pull' || input.channel === 'maker:local-model:delete') finished?.();
        }
      },
    }, readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, readOwnerStamp(), deliver) });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const detach = executor.onExecutorAttach({ id: randomUUID(), pid: process.pid });
  t.after(async () => {
    backend.closeAllConnections();
    backend.close();
    confirmations.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.close();
    clearCurrentDbClient(db);
    await db.dispose();
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 3 });
  });
  async function open(role: 'main' | 'secondary' | 'plugin' = 'main') {
    const instance = instanceId;
    const lifetime = new AbortController();
    const stream = { instance, owner: readOwnerStamp(), id: randomUUID(), signal: lifetime.signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const received: { name: string; phase: string; error?: string }[] = [];
    const progress = Promise.withResolvers<void>();
    const frame = {
      parent: null, frameToken: randomUUID(), isDestroyed: () => false, detached: false,
      url: role === 'plugin' ? 'file:///plugin.html' : 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
      send(name: string, event: { phase: string; error?: string }) {
        received.push({ name, phase: event.phase, error: event.error });
        progress.resolve();
      },
    };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, id: 1 });
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const windows = createHostWindowRoles({
      main: () => role === 'secondary' ? null : win, fromSender: () => win,
      secondary: () => role === 'secondary', trusted: candidate => candidate === win,
      shell: address => address === 'file:///index.html',
    });
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({
      confirmations: true,
      wallpaperProgress: { owner: readOwnerStamp, connection: () => stream, onReady: windows.ready },
      onEvent: event => assert.notEqual(event.type, 'host_model_progress'), onError: ready.reject,
      open: (query, signal) => fetch(baseUrl + '/events' + query, { headers, signal }),
      onState: state => { if (state.status === 'connected') ready.resolve(); },
    });
    t.after(() => events.stop());
    await ready.promise;
    const proxy = createHostIpcProxy({
      baseUrl, token, instanceId: instance, windows,
      readOwner: () => ({ ...readOwnerStamp(), canEnterApp: true }),
      applyAuthState() {}, modelConnection: () => stream,
    });
    type Registration = Parameters<typeof registerHostIpcProxies>[0];
    type Listener = Parameters<Registration['ipcMain']['handle']>[1];
    const event = { sender, senderFrame: frame } as unknown as Parameters<Listener>[0];
    const handlers = new Map<string, Listener>();
    const unexpected = () => assert.fail('unexpected sender');
    registerHostIpcProxies({
      entries, proxy,
      ipcMain: { removeHandler: name => { handlers.delete(name); }, handle: (name, fn) => { handlers.set(name, fn); } },
      admit: { 'trusted-app-renderer': e => { assert.equal(e, event); },
        'trusted-main-shell-renderer': unexpected, 'trusted-main-window-main-frame': unexpected },
    });
    assert.equal(handlers.size, 10);
    const navigate = () => sender.emit('did-start-navigation', { isMainFrame: true });
    t.after(() => { navigate(); lifetime.abort(); });
    return {
      call: async (key: string, ...args: unknown[]) => handlers.get('maker:local-model:' + key)!(event, ...args),
      navigate, received, progress: progress.promise,
      disconnect() { lifetime.abort(); events.stop(); },
    };
  }
  return { service, open, retired, settlement, late, profileDir, owner, state, controls, deletes, runtime, detach, executor };
}

test('native Ollama operations share the managed runtime and isolate document progress', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const main = await f.open();
  const other = await f.open('secondary');
  assert.equal(f.state.services, 1);
  const plugin = await f.open('plugin');
  await assert.rejects(plugin.call('delete', model));
  await assert.rejects(main.call('install', { consent: false }));
  assert.deepEqual(f.deletes, []);
  await assert.rejects(hostManagedLocalModelNotReady(input), /LOCAL_OLLAMA_NOT_READY/);
  await hostManagedLocalModelNotReady({ ...input, remoteHostId: 'remote' });
  await hostManagedLocalModelNotReady({ ...input, providerId: 'custom' });
  assert.equal((await main.call('status') as { kind: string }).kind, 'ready');
  assert.equal((await main.call('start') as { kind: string }).kind, 'ready');
  assert.deepEqual(await main.call('ensure'), { ok: true, created: true });
  await hostManagedLocalModelNotReady(input, f.runtime.forGraph());
  await hostManagedLocalModelNotReady(input, f.runtime.preflight);
  assert.ok(await main.call('list'));
  assert.ok(await main.call('install', { consent: true }));
  assert.deepEqual(await main.call('pull', model), { ok: true });
  assert.ok(main.received.some(e => e.name === 'maker:local-model:pull-progress'), JSON.stringify(main.received));
  assert.ok(main.received.some(e => e.name === 'maker:local-model:install-progress'));
  assert.deepEqual(other.received, []);
  const selection = createHostRuntimeSelection({
    userDataDir: f.profileDir, pendingHandoff: { set: () => {}, readGeneration: () => 0 },
    listProviderViews: async () => [{ id: input.providerId, connected: true, source: 'custom',
      agents: ['pi'], models: { pi: [{ id: model }] }, routing: { pi: {} } }],
    llamaCppPreflight: f.runtime.preflight,
  } as unknown as Parameters<typeof createHostRuntimeSelection>[0]);
  const route = () => selection.admitLocalRoute({ providerId: input.providerId, model, agentKind: 'pi' });
  await route();
  const pi = createHostPiNativeProviders({
    userDataDir: f.profileDir, piBinaryPath: null,
    getCatalog: () => ({ providers: [] } as unknown as ReturnType<Parameters<typeof createHostPiNativeProviders>[0]['getCatalog']>),
    endpoint: () => 'http://127.0.0.1:1', claudeProxy: { isReady: () => true },
    isRequestDeltaEnabled: () => false,
    providerConfig: {
      list: async () => [await readManagedOllamaProvider()].filter(value => value !== null),
      readKey: () => null, grok: { hasGrokOAuthLogin: () => false },
      codexAccounts: { isOpenAiSubscriptionProviderId: () => false, codexAccountState: () => ({ authenticated: false }) },
    },
    llamaCppPreflight: f.runtime.forGraph(),
  });
  const resolve = () => pi.resolvePiNativeProviders({ ...input, workingDir: f.profileDir, model });
  const resolved = await resolve();
  assert.ok(resolved.providers.some(p => p.id === input.providerId || p.sourceProviderId === input.providerId));
  f.detach();
  await assert.rejects(route(), /LOCAL_OLLAMA_NOT_READY/);
  await assert.rejects(resolve(), /LOCAL_OLLAMA_NOT_READY/);
  await f.runtime.drain();
  f.executor.onExecutorAttach({ id: randomUUID(), pid: process.pid });
  assert.ok(await main.call('delete', model));
  assert.equal(f.deletes.length, 1);
  assert.equal(f.state.transfers, 1);
});

function paused() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  async function gate(signal?: AbortSignal) {
    entered.resolve();
    const stop = () => resume.reject(new Error('aborted'));
    if (signal?.aborted) throw new Error('aborted');
    signal?.addEventListener('abort', stop, { once: true });
    try { await resume.promise; }
    finally { signal?.removeEventListener('abort', stop); }
  }
  return { gate, entered: entered.promise, resume: resume.resolve };
}

test('only the initiating window pauses, resumes and cancels Ollama work', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const main = await f.open();
  const other = await f.open('secondary');
  const probe = paused();
  f.controls.version = probe.gate;
  const before = main.call('pull', model);
  await probe.entered;
  assert.deepEqual(await main.call('abort', 'cancel', model), { ok: true });
  probe.resume();
  assert.deepEqual(await before, { ok: true, stopped: 'cancel' });
  assert.equal(f.state.transfers, 0);
  f.controls.version = async () => {};
  const download = paused();
  f.controls.download = download.gate;
  const install = main.call('install', { consent: true });
  await download.entered;
  await main.progress;
  await assert.rejects(other.call('install-abort'));
  assert.deepEqual(await main.call('install-abort'), { ok: true });
  assert.deepEqual(await install, { ok: true, stopped: 'cancel' });
  for (const reason of ['pause', 'cancel', 'pause']) {
    const wait = paused();
    f.controls.pull = wait.gate;
    const pull = main.call('pull', model);
    await wait.entered;
    for (const delayed of f.late.slice(0, -1)) delayed();
    await assert.rejects(other.call('abort', reason, model));
    await assert.rejects(other.call('pull', model));
    assert.deepEqual((await other.call('list') as { pulls: unknown[] }).pulls, []);
    assert.deepEqual(await main.call('abort', reason, model), { ok: true });
    assert.deepEqual(await pull, { ok: true, stopped: reason });
    const { pausedPull } = await main.call('list') as { pausedPull: { name: string } | null };
    assert.equal(pausedPull?.name, reason === 'pause' ? model : undefined);
  }
  assert.deepEqual(await main.call('discard-paused', model), { ok: true });
  assert.equal((await main.call('list') as { pausedPull: unknown }).pausedPull, null);
  assert.deepEqual(other.received, []);
  assert.ok(main.received.every(event => event.error !== 'late'));
  assert.deepEqual(f.deletes, []);
});

test('revoking a model window while probing prevents DELETE through the public proxy', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  for (const kind of ['navigation', 'connection', 'hold', 'executor', 'account', 'shutdown']) {
    const win = await f.open();
    const waiting = paused();
    f.controls.version = waiting.gate;
    const end = f.settlement();
    const failed = assert.rejects(win.call('delete', model));
    await Promise.race([waiting.entered, failed.then(() => assert.fail('request refused before probe ' + kind))]);
    if (kind === 'navigation') win.navigate();
    if (kind === 'connection') win.disconnect();
    if (kind === 'hold') f.state.hold++;
    if (kind === 'executor') f.detach();
    if (kind === 'account') f.owner.ownerGeneration++;
    const closed = kind === 'shutdown' ? f.runtime.close() : undefined;
    if (kind === 'navigation' || kind === 'connection') await f.retired();
    waiting.resume();
    await failed;
    await end;
    win.disconnect();
    await closed;
    assert.deepEqual(f.deletes, [], kind);
    if (kind === 'executor') {
      await f.runtime.drain();
      f.executor.onExecutorAttach({ id: randomUUID(), pid: process.pid });
    }
  }
});

test('disconnect, hold and exit abort the old pull before late data can reach another window', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const peer = await f.open('secondary');
  for (const kind of ['connection', 'navigation', 'hold', 'exit']) {
    const win = await f.open();
    const wait = paused();
    f.controls.pull = wait.gate;
    const end = f.settlement();
    const failed = assert.rejects(win.call('pull', model));
    await Promise.race([wait.entered, failed.then(() => assert.fail('request refused before pull ' + kind))]);
    await win.progress;
    const before = win.received.length;
    if (kind === 'connection') win.disconnect();
    if (kind === 'navigation') win.navigate();
    if (kind === 'hold') {
      f.state.hold++;
      await f.runtime.drain();
    }
    if (kind === 'exit') await f.runtime.close();
    await failed;
    await end;
    win.disconnect();
    for (const delayed of f.late) delayed();
    assert.equal(win.received.length, before);
    assert.deepEqual(peer.received, []);
    assert.equal(f.state.publications, 0);
    assert.deepEqual(f.deletes, []);
  }
});

test('a delayed install result cannot publish after an owner generation change or shutdown', { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const manifest = path.join(f.profileDir, 'ollama-runtime', 'current.json');
  for (const kind of ['owner', 'shutdown']) {
    const win = await f.open();
    const wait = paused();
    f.controls.download = () => wait.gate();
    const rejected = assert.rejects(win.call('install', { consent: true }));
    await wait.entered;
    await win.progress;
    const before = win.received.length;
    if (kind === 'owner') f.owner.ownerGeneration++;
    let settled = false;
    const draining = (kind === 'owner' ? f.runtime.drain() : f.runtime.close()).then(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    wait.resume();
    await Promise.all([rejected, draining]);
    await assert.rejects(fs.stat(manifest), { code: 'ENOENT' });
    assert.equal(win.received.length, before);
    assert.equal(f.state.publications, 0);
    win.disconnect();
  }
});

test('model, wallpaper and market subscriptions coexist and retire independently on the same stream', async t => {
  const connection = new AbortController();
  const document = new AbortController();
  const ownerStamp = { dataOwnerId: 'synthetic', ownerGeneration: 1 };
  const streamId = randomUUID();
  const documentId = '00000000-0000-7000-8000-000000000001';
  const operationId = randomUUID();
  const stream = { id: streamId, owner: ownerStamp, signal: connection.signal };
  const received: string[] = [];
  const ready = Promise.withResolvers<import('@cindy/maker-shared/host-event-stream').HostWallpaperStream>();
  let send!: (frame: object) => void;
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    send = frame => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
  } });
  const events = startHostEventStream({
    confirmations: true,
    open: async () => new Response(body, { headers: { 'x-cindy-event-protocol': '2', 'x-cindy-wallpaper-progress': '1' } }),
    wallpaperProgress: { connection: () => stream, owner: () => ownerStamp, onReady: ready.resolve },
    onState() {}, onError: ready.reject, onEvent: () => received.push('unexpected'),
  });
  t.after(() => events.stop());
  for (const phase of ['start', 'ready']) send({ type: 'host_stream', runtime: 'test', seq: 0, phase, reason: 'initial' });
  const port = await ready.promise;
  assert.ok(port.models && port.subscribeMarketInstallProgress);
  const off = port.models(documentId, operationId, 'install', document.signal, () => received.push('model'));
  port.subscribe(documentId, 'wall', document.signal, () => received.push('wall'));
  port.subscribeMarketInstallProgress(documentId, document.signal, () => received.push('market'));
  const batch = async (stamp = ownerStamp) => {
    const base = { documentId, streamId, ownerStamp: stamp };
    send({ ...base, type: 'host_model_progress', operationId, kind: 'install', progress: { phase: 'starting', done: false } });
    send({ ...base, type: 'host_wallpaper_progress', downloadId: 'wall', progress: { wallpaperId: 'test', kind: 'image', loaded: 1, total: 2 } });
    send({ ...base, type: 'host_market_install_progress', progress: { pluginId: 'test',
      download: { phase: 'downloading', loaded: 1, total: 2, percent: 50, speedBps: 1, etaSeconds: 1 } } });
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await batch({ ...ownerStamp, ownerGeneration: 2 });
  assert.equal(received.length, 0);
  await batch();
  assert.deepEqual(received.splice(0), ['model', 'wall', 'market']);
  off();
  await batch();
  assert.deepEqual(received.splice(0), ['wall', 'market']);
  port.models(documentId, operationId, 'install', document.signal, () => received.push('late'));
  document.abort();
  await batch();
  assert.equal(received.length, 0);
  connection.abort();
  assert.ok(port.signal.aborted);
  assert.throws(() => port.models?.(documentId, operationId, 'install', new AbortController().signal, () => {}));
});

test('a valid start survives cancellation of the first probe', async t => {
  const f = await fixture(t);
  const wait = paused();
  f.controls.version = wait.gate;
  const first = new AbortController();
  const started = f.service.start({ signal: first.signal });
  await wait.entered;
  const other = f.service.start({ signal: new AbortController().signal });
  first.abort();
  wait.resume();
  await assert.rejects(started);
  assert.equal((await other).kind, 'ready');
});

test('probe pause refuses a fictitious checkpoint and still permits cancel', async t => {
  const f = await fixture(t);
  const win = await f.open();
  const wait = paused();
  f.controls.version = wait.gate;
  const pending = win.call('pull', model);
  try {
    await wait.entered;
    await assert.rejects(win.call('abort', 'pause', model), /SESSION_RUNNING/);
    await win.call('abort', 'cancel', model);
  } finally {
    wait.resume();
    await pending;
  }
  assert.equal(f.state.transfers, 0);
});

test('a competing Ollama file writer preserves the busy code', async t => {
  const f = await fixture(t);
  const win = await f.open();
  await withCrossProcessLock(path.join(homedir(), '.cindy-ollama-writer.lock'), { label: 'fixture', waitMs: 0 }, async lock => {
    assert.ok(lock.held);
    await assert.rejects(win.call('start'), /SESSION_RUNNING/);
  });
});

test('retired progress and backpressure cannot fail the operation', () => {
  const registration = { signal: new AbortController().signal, document: randomUUID() } as import('./request-document.js').DocumentRegistration;
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  let retired = true;
  const life = { id: registration.document, assertCurrent() { if (retired) throw Error('retired'); } };
  registerModelProgress(response, { id: randomUUID(), current: () => true }, registration, life, () => true);
  const send = modelProgressSender(registration);
  assert.ok(send);
  send(randomUUID(), 'install', { phase: 'success', done: true });
  retired = false;
  Object.defineProperty(response, 'writableNeedDrain', { value: true });
  send(randomUUID(), 'install', { phase: 'success', done: true });
  assert.equal(response.writableLength, 0);
});
