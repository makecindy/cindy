import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar } from '../agent/wave4/runtimeOwners.js';
import { batchOneSources } from './wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { EventEmitter } from 'node:events';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import manifest from '../../../desktop/src/shared/wallpaper-video-manifest.json';
import { WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, type WallpaperDownloadProgress } from '../../../desktop/src/shared/appearanceSettings.js';

const entries = HOST_IPC_FAMILIES['wave4-wallpaper'];
const id = 'cindy-studio';

function asset(kind: 'image' | 'video') {
  const ext = kind === 'image' ? '.webp' : '.mp4';
  const { sha256, bytes } = kind === 'image' ? manifest[id].image : manifest[id];
  return {
    kind, bytes, channel: 'appearance-settings:ensure-wallpaper-' + kind,
    sample: new URL('../../../desktop/src/renderer/assets/wallpapers/cindy-studio' + ext, import.meta.url),
    source: 'https://assets.example.invalid/wallpapers/' + sha256 + ext,
    url: hostBlobStore.blobUrl(sha256, ext, 'client-wallpaper'),
    file: () => hostBlobStore.resolveHashRef(sha256, ext, 'client-wallpaper').absPath,
  };
}

const image = asset('image');
const video = asset('video');

async function fixture(context: TestContext, profilePath: 'direct' | 'alias' = 'direct') {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-wallpaper-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const parent = path.join(root, 'CindyHost');
  const alias = path.join(root, 'host-alias');
  const profile = path.join(profilePath === 'alias' ? alias : parent, process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  if (profilePath === 'alias') {
    await fs.mkdir(parent);
    await fs.symlink(parent, alias, 'junction');
  }
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  const state = { held: false, generation: 0, cutover: true, pending: false,
    beforeSend: async () => {}, writing: () => {} };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = getActiveDataOwnerPushStamp();
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); state.writing(); };
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'media-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current, onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow),
  }));
  const eventHub = createEventHub();
  const services = {
    eventHub, account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, registerWave4Media: owners.registerMedia,
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority,
    assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
  };
  const batch = batchOneSources(services as unknown as Parameters<typeof batchOneSources>[0],
    { current } as Parameters<typeof batchOneSources>[1]);
  const source = batch.wallpaper!.source;
  assert.equal(source.mode, 'host');
  const requests: string[] = [];
  const download = { beforeBody: async () => {}, corrupt: false };
  source.cdn = () => 'https://assets.example.invalid';
  source.guardedFetch = async (url, init, check, approval, gate) => {
    await check();
    requests.push(url);
    assert.equal(approval?.targetUrl, url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    gate!();
    const asset = url.endsWith('.webp') ? image : video;
    assert.equal(url, asset.source);
    await download.beforeBody();
    const bytes = new Uint8Array(await fs.readFile(asset.sample));
    if (download.corrupt) bytes[0] ^= 1;
    return { response: new Response(bytes, { headers: { 'content-length': String(bytes.length) } }),
      release: async () => undefined };
  };
  (await owners.beginStartup())({ current, batch, rotate: async () => assert.fail(), im: { official: () => null } });
  t.after(owners.retire);
  const ctx = createHostAssemblyContext(hostAssemblySources(services as unknown as Parameters<typeof hostAssemblySources>[0]));
  const family = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-wallpaper')!;
  const bindings = assembleHostFamilies([family], ctx)[family.family];
  const route = createHostIpcRoute({
    instanceId: 'media-host', entries, bindings, assertWritable, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending,
  });

  const token = randomUUID();
  const control = 'internal:document-lifetime';
  const transport = { remote: false, abort: false, writes: 0 };
  const server = createHostServer({ instanceId: 'media-host', token, events: eventHub,
    nativeWindowPublicKey,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      if (request.channel !== control) transport.writes++;
      const invoke = () => route.handle(transport.abort ? { ...request, signal: AbortSignal.abort() } : request);
      const response = await (transport.remote
        ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: request.channel }, invoke) : invoke());
      if (!response.prepareReply || !response.body.ok || request.channel === control) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await state.beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });

  async function open(role: 'main' | 'secondary' | 'plugin' = 'main') {
    const instance = 'media-host';
    const lifetime = new AbortController();
    const stream = { instance, owner, id: randomUUID(), signal: lifetime.signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const received: WallpaperDownloadProgress[] = [];
    const progress = Promise.withResolvers<void>();
    const frame = {
      parent: null, frameToken: randomUUID(), isDestroyed: () => false, detached: false,
      url: role === 'plugin' ? 'file:///plugin.html' : 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
      send(name: string, event: WallpaperDownloadProgress) {
        assert.equal(name, WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL);
        received.push(event);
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
      wallpaperProgress: { owner: getActiveDataOwnerPushStamp, connection: () => stream, onReady: windows.ready },
      onEvent: event => assert.notEqual(event.type, 'host_wallpaper_progress'), onError: ready.reject,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState: state => { if (state.status === 'connected') ready.resolve(); },
    });
    t.after(() => events.stop());
    await ready.promise;
    const proxy = createHostIpcProxy({
      baseUrl: url, token, instanceId: instance, windows,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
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
    assert.equal(handlers.size, 2);
    const navigate = () => sender.emit('did-start-navigation', { isMainFrame: true });
    t.after(() => { navigate(); lifetime.abort(); });
    return {
      invoke: async (item: typeof image, ...args: unknown[]) => handlers.get(item.channel)!(event, ...args),
      ensure: async (item = image) => handlers.get(item.channel)!(event, id),
      navigate, received, progress: progress.promise,
      disconnect() { lifetime.abort(); events.stop(); },
    };
  }
  function pause(held: boolean) {
    state.held = held;
    state.generation++;
  }
  return { open, state, pause, download, requests, transport, switchOwner, profile };
}

function observePublications(t: TestContext) {
  const open = fs.open;
  const samples: { hash: string; bytes: number; elapsed: number; delay?: number }[] = [];
  const mark = Symbol.for('cindy.testSlowFs');
  const clock = Reflect.get(globalThis, mark) as { seed: number; first: number[] } | undefined;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const name = path.basename(String(args[0]));
    const hash = /^\.tmp-([0-9a-f]{64})-/.exec(name)?.[1];
    if (hash && args[1] === 'wx' && String(args[0]).includes('client-wallpaper')) {
      const write = handle.writeFile;
      t.mock.method(handle, 'writeFile', async (...input: Parameters<typeof write>) => {
        const index = clock?.first.length;
        const start = performance.now();
        const result = await write.apply(handle, input);
        samples.push({
          hash, bytes: Number((await handle.stat()).size), elapsed: performance.now() - start,
          delay: index !== undefined && Reflect.has(write, mark) ? clock?.first[index] : undefined,
        });
        return result;
      });
    }
    return handle;
  });
  return () => {
    assert.deepEqual(samples.map(s => s.hash), [manifest[id].image.sha256, manifest[id].sha256]);
    assert.deepEqual(samples.map(s => s.bytes), [image.bytes, video.bytes]);
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      assert.equal(clock?.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED ?? 1));
      assert.ok(samples.some(s => s.delay !== undefined && s.delay > 0 && s.elapsed > 0));
    }
    t.diagnostic('wallpaper publication ' + JSON.stringify({ seed: clock?.seed, samples }));
  };
}

test('native main and secondary requests publish manifest assets and re-open both caches without network', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open('secondary');
  const verify = observePublications(t);
  for (const item of [image, video]) {
    assert.equal(await a.ensure(item), item.url);
    assert.deepEqual(await fs.readFile(item.file()), await fs.readFile(item.sample));
    assert.equal(await b.ensure(item), item.url);
  }
  assert.deepEqual(f.requests, [image.source, video.source]);
  assert.equal(f.transport.writes, 4);
  verify();
  for (const w of [a, b]) {
    for (const item of [image, video]) {
      assert.ok(w.received.some(v => v.wallpaperId === id && v.kind === item.kind && v.total === item.bytes));
    }
  }
});

test('an admitted profile alias delivers both wallpapers and reuses their physical cache', async t => {
  const f = await fixture(t, 'alias');
  const a = await f.open();
  assert.notEqual(realpathSync.native(f.profile), f.profile);
  for (const item of [image, video]) {
    assert.equal(await a.ensure(item), item.url);
    assert.deepEqual(await fs.readFile(item.file()), await fs.readFile(item.sample));
    assert.equal(await a.ensure(item), item.url);
  }
  assert.deepEqual(f.requests, [image.source, video.source]);
});

test('redirecting the media profile alias invalidates the reply even when the lease stays current', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const alias = f.profile + '-alias';
  const other = f.profile + '-other';
  await fs.mkdir(other);
  await fs.symlink(f.profile, alias, 'junction');
  configureUserDataDir(alias);
  f.state.beforeSend = async () => {
    await fs.unlink(alias);
    await fs.symlink(other, alias, 'junction');
  };
  await assert.rejects(a.ensure());
  assert.equal(realpathSync.native(alias), other);
  f.state.beforeSend = async () => {};
  configureUserDataDir(f.profile);
  assert.equal(await a.ensure(), image.url);
  assert.deepEqual(f.requests, [image.source]);
});

test('a redirected cache shard cannot deliver even the original file through a profile alias', async t => {
  const f = await fixture(t, 'alias');
  const a = await f.open();
  const shard = path.dirname(image.file());
  const moved = path.join(f.profile, 'moved-shard');
  f.state.beforeSend = async () => {
    await fs.rename(shard, moved);
    await fs.symlink(moved, shard, 'junction');
  };
  await assert.rejects(a.ensure());
  assert.ok((await fs.lstat(shard)).isSymbolicLink());
  assert.deepEqual(await fs.readFile(image.file()), await fs.readFile(image.sample));
});

test('wallpaper IPC denies renderer paths, arbitrary downloads, unsigned roles, devices and aborted writes', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const unsigned = await f.open('plugin');
  for (const item of [image, video]) {
    await assert.rejects(unsigned.ensure(item));
    await assert.rejects(a.invoke(item, ''));
    await assert.rejects(a.invoke(item, '../../file'));
    await assert.rejects(a.invoke(item, 'constructor'));
    await assert.rejects(a.invoke(item, id, { downloadId: randomUUID() }));
    await assert.rejects(a.invoke(item, { id, url: item.source, windowRole: 'main' }));
    f.transport.remote = true;
    await assert.rejects(a.ensure(item));
    f.transport.remote = false;
    f.transport.abort = true;
    await assert.rejects(a.ensure(item));
    f.transport.abort = false;
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(unsigned.received, []);
  assert.deepEqual(a.received, []);
});

test('same asset joins a single transfer, a retired participant cannot receive the survivor’s completion', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const b = await f.open('secondary');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.download.beforeBody = async () => { entered.resolve(); await resume.promise; };
  const first = a.ensure();
  const premature = () => assert.fail('completed before the transport released its body');
  try {
    await Promise.race([entered.promise, first.then(premature)]);
    const second = b.ensure();
    await Promise.race([b.progress, second.then(premature)]);
    const cancelled = assert.rejects(first);
    a.navigate();
    resume.resolve();
    await cancelled;
    assert.equal(await second, image.url);
    assert.deepEqual(f.requests, [image.source]);
    assert.ok(!a.received.some(event => event.loaded === image.bytes));
    assert.ok(b.received.some(event => event.loaded === image.bytes));
    assert.deepEqual(await fs.readFile(image.file()), await fs.readFile(image.sample));
  } finally {
    resume.resolve();
  }
});

test('held transfers cannot publish after resume and a new generation can download again', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.pause(true);
  await assert.rejects(a.ensure());
  assert.deepEqual(f.requests, []);
  f.pause(false);
  f.download.beforeBody = async () => { f.pause(true); f.pause(false); };
  await assert.rejects(a.ensure());
  await assert.rejects(fs.stat(image.file()), { code: 'ENOENT' });
  f.download.beforeBody = async () => {};
  assert.equal(await a.ensure(), image.url);
  assert.deepEqual(f.requests, [image.source, image.source]);
});

test('a hold after the cache link preserves the committed URL without another publication', async t => {
  const f = await fixture(t);
  const a = await f.open();
  const original = fs.link;
  let links = 0;
  t.mock.method(fs, 'link', async (...args: Parameters<typeof original>) => {
    await original(...args);
    if (args[1] === image.file()) {
      links++;
      f.pause(true);
    }
  });
  assert.equal(await a.ensure(), image.url);
  assert.ok(f.state.held);
  await assert.rejects(a.ensure());
  f.pause(false);
  assert.equal(await a.ensure(), image.url);
  assert.equal(links, 1);
  assert.deepEqual(f.requests, [image.source]);
});

for (const edge of ['switch', 'generation', 'lease', 'pending', 'navigate', 'disconnect', 'hold', 'replace'] as const) {
  test('published video is rechecked at the original window reply across ' + edge, async t => {
    const f = await fixture(t);
    const a = await f.open();
    let replies = 0;
    f.state.beforeSend = async () => {
      replies++;
      assert.equal((await fs.stat(video.file())).size, video.bytes);
      switch (edge) {
        case 'switch': f.switchOwner('synthetic-b'); break;
        case 'generation': f.switchOwner('synthetic-b'); f.switchOwner('synthetic-a'); break;
        case 'lease': f.state.cutover = false; break;
        case 'pending': f.state.pending = true; break;
        case 'navigate': a.navigate(); break;
        case 'disconnect': a.disconnect(); break;
        case 'hold': f.pause(true); break;
        case 'replace':
          await fs.rename(video.file(), video.file() + '.previous');
          await fs.writeFile(video.file(), Buffer.alloc(video.bytes));
          break;
      }
    };
    if (edge === 'hold') assert.equal(await a.ensure(video), video.url);
    else await assert.rejects(a.ensure(video));
    assert.equal(replies, 1);
    assert.deepEqual(f.requests, [video.source]);
    const bytes = await fs.readFile(video.file());
    assert.deepEqual(bytes, edge === 'replace' ? Buffer.alloc(video.bytes) : await fs.readFile(video.sample));
  });
}

test('a corrupt download keeps the preview and retry does not trust a substituted cache link', async t => {
  const f = await fixture(t);
  const a = await f.open();
  f.download.corrupt = true;
  assert.equal(await a.ensure(), null);
  await assert.rejects(fs.stat(image.file()), { code: 'ENOENT' });
  f.download.corrupt = false;
  assert.equal(await a.ensure(), image.url);
  const alias = path.join(f.profile, 'second-link');
  await fs.link(image.file(), alias);
  await assert.rejects(a.ensure());
  assert.deepEqual(await fs.readFile(alias), await fs.readFile(image.sample));
});
