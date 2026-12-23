import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { DEFAULT_APPEARANCE_SETTINGS, normalizeAppearanceSettings } from '../../../../desktop/src/shared/appearanceSettings.js';
import manifest from '../../../../desktop/src/shared/wallpaper-video-manifest.json';
import { createOverrideSettingsFile } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createWallpaperSettingsOwner } from '../../../../desktop/src/main/wallpaperSettingsOwnerCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { admitHostProfile } from '../handover-admission.js';
import { createWallpaperRuntime, type WallpaperRuntimePorts } from './wallpaperRuntime.js';

const scene = 'cindy-studio';
const patch = { wallpaperId: scene };
const studio = manifest[scene];
const cdn = 'https://assets.example.invalid/cindy';
const original = 'document-A';

async function fixture(t: TestContext, legacy = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g4-wallpaper-')));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const close: Array<() => void> = [];
  t.after(async () => {
    for (const release of close.reverse()) release();
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'retired');
  const temp = path.join(root, 'temp');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  await fs.mkdir(temp);
  const state = {
    held: false, generation: 0, owner: 'A', epoch: 1, authorized: true, writer: true, boundary: false,
    cutover: true, cdn: cdn as string | null, check() {}, transfer: (): void | Promise<void> => undefined,
    corrupt: false, requests: 0,
  };
  const occupied = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent() { assert.ok(state.cutover); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  close.push(occupied.release);
  const real = occupied.admission;
  assert.ok(real);
  const lease = legacy ? { profile, assertCurrent: real.assertCurrent, release: real.release } : real;
  const file = path.join(profile, 'companion-wallpapers.json');
  const globalFile = path.join(profile, 'custom-wallpaper.json');
  const store = createOverrideSettingsFile({
    filePath: () => path.join(profile, 'appearance-settings.json'),
    defaults: DEFAULT_APPEARANCE_SETTINGS, normalize: normalizeAppearanceSettings, label: 'appearance',
    log: { info: () => undefined, warn: () => undefined },
  });
  const appearance = { read: store.readStrict, updateAtomic: store.updateAtomic, referencedWallpapers: () => [] };
  const owner = () => ({ dataOwnerId: state.owner, ownerGeneration: state.epoch });
  const events: { document: string; loaded: number }[] = [];
  const abort = new AbortController();
  const replies: Array<() => boolean> = [];
  const context: HostIpcHandlerContext = {
    caller: 'local', callerDocument: original, owner: owner(), signal: abort.signal,
    assertCallerAuthorized() { state.check(); assert.ok(state.authorized); },
    registerReplyCheck(check) { replies.push(check); },
  };
  const ports: WallpaperRuntimePorts = {
    profile, admission: () => lease,
    authority: {
      readOwnerStamp: owner, isOwnerBoundaryPending: () => state.boundary,
      assertWritable: () => assert.ok(!state.held), profileHoldGeneration: () => state.generation,
    },
    assertWriterCurrent: () => assert.ok(state.writer),
    progress: (document, event) => events.push({ document, loaded: event.loaded }),
    source: {
      mode: 'host', appearance, temp, cdn: () => state.cdn,
      async guardedFetch(url, init, before, approval, gate) {
        await before();
        state.requests++;
        assert.equal(approval?.targetUrl, url);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        const ext = url.endsWith('.mp4') ? '.mp4' : '.webp';
        const asset = ext === '.mp4' ? studio : studio.image;
        assert.equal(url, cdn + '/wallpapers/' + asset.sha256 + ext);
        const bytes = await fs.readFile(new URL('../../../../desktop/src/renderer/assets/wallpapers/cindy-studio' + ext, import.meta.url));
        if (state.corrupt) bytes[0] ^= 1;
        gate!();
        await state.transfer();
        return { response: new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } }),
          release: async () => undefined };
      },
    },
  };
  const runtime = createWallpaperRuntime(ports);
  close.push(runtime.close);
  const capture = () => runtime.capture(context);
  const commit = () => capture().companion('set-patch', 'buddy', patch);
  const cache = createBlobStore({ getUserDataDir: () => profile });
  const image = cache.resolveHashRef(studio.image.sha256, '.webp', 'client-wallpaper').absPath;
  const video = cache.resolveHashRef(studio.sha256, '.mp4', 'client-wallpaper').absPath;
  return { state, profile, temp, file, globalFile, appearance, ports, context, abort, events, runtime, capture, commit,
    replies, image, video, cache, release: occupied.release };
}

test('all five setting operations share physical settings, preserve references and never evict the cache', async t => {
  const f = await fixture(t);
  const stored = await f.cache.writeBlob({ buffer: Buffer.from('privacy-cover'), mimeType: 'image/webp', scope: 'client-wallpaper' });
  const url = stored.url;
  await fs.writeFile(f.globalFile, JSON.stringify({ url }));
  await fs.writeFile(f.file, JSON.stringify({ entries: { buddy: { customWallpaperUrl: url } } }));
  await fs.writeFile(path.join(f.profile, 'window-behavior-settings.json'), JSON.stringify({ privacyScreenCustomImageUrl: url }));
  const call = f.capture();
  assert.equal((await f.commit())?.buddy.wallpaperId, scene);
  assert.deepEqual(await call.companion('reset', 'buddy'), { buddy: { customWallpaperUrl: url } });
  assert.deepEqual(await call.companion('remove-wallpaper', 'buddy'), {});
  assert.ok(call.references().includes(url));
  await f.commit();
  assert.deepEqual(await call.companion('delete-entry', 'buddy'), {});
  assert.equal(existsSync(f.file), false);
  assert.equal((await call.remove()).wallpaperId, 'none');
  assert.equal(existsSync(f.globalFile), false);
  assert.ok(call.references().includes(url));
  assert.ok(existsSync(f.cache.resolveHashRef(stored.hash, '.webp', 'client-wallpaper').absPath));
  await fs.rm(path.join(f.profile, 'window-behavior-settings.json'));
  assert.ok(!call.references().includes(url));
  assert.ok(f.replies.every(check => check()));
});

test('a hold, hold cycle, account boundary or lease release before rename publishes no settings', async t => {
  for (const edge of ['held', 'generation', 'owner', 'release', 'writer', 'boundary'] as const) {
    const f = await fixture(t);
    let tripped = false;
    f.state.check = () => {
      if (tripped || !readdirSync(f.profile).some(name => name.startsWith('companion-wallpapers.json.') && name.endsWith('.tmp'))) return;
      tripped = true;
      if (edge === 'release') f.release();
      else if (edge === 'generation') f.state.generation++;
      else if (edge === 'owner') f.state.owner = 'B';
      else if (edge === 'writer') f.state.writer = false;
      else f.state[edge] = true;
    };
    await assert.rejects(f.commit());
    assert.ok(tripped, edge);
    assert.equal(existsSync(f.file), false, edge);
    assert.deepEqual(readdirSync(f.profile).filter(name => name.endsWith('.tmp')), []);
  }
});

test('the new lease delivers after a committed hold while the old lease is conservative', async t => {
  for (const legacy of [false, true]) {
    const f = await fixture(t, legacy);
    f.state.check = () => {
      if (existsSync(f.file)) { f.state.held = true; f.state.generation++; }
    };
    if (legacy) await assert.rejects(f.commit());
    else assert.equal((await f.commit())?.buddy.wallpaperId, scene);
    assert.ok(f.state.held);
    assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).entries.buddy.wallpaperId, scene);
    assert.equal(f.replies[0](), !legacy);
    assert.throws(f.capture);
  }
});

test('delivery and the final reply reject retired documents, accounts, cutover and lost leases', async t => {
  for (const edge of ['epoch', 'authorized', 'abort', 'cutover', 'release'] as const) {
    const f = await fixture(t);
    f.state.check = () => {
      if (!existsSync(f.file)) return;
      if (edge === 'release') f.release();
      else if (edge === 'abort') f.abort.abort();
      else if (edge === 'epoch') f.state.epoch++;
      else f.state[edge] = false;
    };
    await assert.rejects(f.commit());
    assert.ok(existsSync(f.file), edge);
    assert.equal(f.replies[0](), false);
  }
});

test('the original Desktop writer remains exclusive and stale requests cannot reach its successor', async t => {
  const f = await fixture(t);
  assert.throws(() => createWallpaperRuntime(f.ports));
  const stale = f.capture();
  f.runtime.close();
  const settings = createWallpaperSettingsOwner(f.profile, f.appearance, f.cache.blobUrl, undefined, () => []);
  let delegated = 0;
  const runtime = createWallpaperRuntime({ ...f.ports, source: { mode: 'desktop', writer: {
    ...settings,
    companion(...args) { delegated++; return settings.companion(...args); },
    ensure: async () => assert.fail('Unexpected download'),
  } } });
  try {
    f.runtime.close();
    await assert.rejects(stale.companion('set-patch', 'old', patch));
    assert.equal(existsSync(f.file), false);
    await runtime.capture(f.context).companion('set-patch', 'new', patch);
    assert.equal(delegated, 1);
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(f.file, 'utf8')).entries), ['new']);
  } finally { runtime.close(); }
});

test('image and video use manifest hashes, the original document, and the physical cache', async t => {
  const f = await fixture(t);
  const call = f.capture();
  await assert.rejects(call.ensure('../escape', 'image'), /INVALID_PARAMS/);
  assert.equal(f.state.requests, 0);
  for (const kind of ['image', 'video'] as const) {
    const asset = kind === 'image' ? studio.image : studio;
    const ext = kind === 'image' ? '.webp' : '.mp4';
    const url = f.cache.blobUrl(asset.sha256, ext, 'client-wallpaper');
    assert.equal(await call.ensure(scene, kind), url);
    assert.equal(await call.ensure(scene, kind), url);
    assert.equal(f.events.at(-1)?.loaded, asset.bytes);
  }
  assert.ok(f.events.every(event => event.document === original));
  assert.equal(f.state.requests, 2);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

test('a revoked download does not publish or forward progress after navigation', async t => {
  const f = await fixture(t);
  let count = -1;
  f.state.transfer = () => { count = f.events.length; f.state.authorized = false; };
  await assert.rejects(f.capture().ensure(scene, 'image'));
  assert.equal(f.events.length, count);
  assert.equal(existsSync(f.image), false);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

test('held after cache publication delivers the original URL and gates further requests', async t => {
  const f = await fixture(t);
  f.state.check = () => { if (existsSync(f.video)) f.state.held = true; };
  assert.equal(await f.capture().ensure(scene, 'video'), f.cache.blobUrl(studio.sha256, '.mp4', 'client-wallpaper'));
  assert.ok(f.state.held);
  assert.throws(f.capture);
  f.state.authorized = false;
  assert.equal(f.replies[0](), false);
});

test('a hold after the global reset delivers the result without starting a selection write', async t => {
  const f = await fixture(t);
  await f.appearance.updateAtomic(() => ({ wallpaperId: 'custom' }));
  await fs.writeFile(f.globalFile, JSON.stringify({ url: f.cache.blobUrl('a'.repeat(64), '.mp4', 'client-wallpaper') }));
  f.state.check = () => { if (!existsSync(f.globalFile)) f.state.held = true; };
  const result = await f.capture().remove();
  assert.ok(f.state.held);
  assert.equal(result.wallpaperId, 'custom');
  assert.equal(existsSync(f.globalFile), false);
});

test('a hold at the last cache write leaves neither target nor staged bytes', async t => {
  const f = await fixture(t);
  const parent = path.dirname(f.image);
  f.state.check = () => {
    if (existsSync(parent) && readdirSync(parent).some(name => name.startsWith('.tmp-'))) f.state.held = true;
  };
  await assert.rejects(f.capture().ensure(scene, 'image'));
  assert.ok(f.state.held);
  assert.deepEqual(await fs.readdir(parent), []);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

test('a replaced physical cache cannot receive a transfer already in flight', async t => {
  if (process.platform === 'win32') return t.skip('Native directory pin prevents the replacement');
  const f = await fixture(t);
  const parent = path.dirname(f.image);
  await fs.mkdir(parent, { recursive: true });
  f.state.transfer = () => {
    renameSync(parent, parent + '-old');
    mkdirSync(parent);
  };
  await assert.rejects(f.capture().ensure(scene, 'image'));
  assert.deepEqual(await fs.readdir(parent), []);
  assert.deepEqual(await fs.readdir(parent + '-old'), []);
});

test('corrupt response bytes never become a wallpaper URL', async t => {
  const f = await fixture(t);
  f.state.corrupt = true;
  assert.equal(await f.capture().ensure(scene, 'image'), null);
  assert.ok(f.state.requests > 0 && f.state.requests <= 3);
  assert.equal(existsSync(f.image), false);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function windowContext(f: Awaited<ReturnType<typeof fixture>>, document: string) {
  const state = { authorized: true };
  const abort = new AbortController();
  const context: HostIpcHandlerContext = {
    caller: 'local',
    callerDocument: document,
    owner: { dataOwnerId: f.state.owner, ownerGeneration: f.state.epoch },
    signal: abort.signal,
    assertCallerAuthorized() { assert.ok(state.authorized); },
  };
  return { state, abort, context };
}

test('overlapping requests share one download while keeping per-window progress and authorization', async t => {
  const f = await fixture(t);
  const started = deferred();
  const release = deferred();
  f.state.transfer = async () => { started.resolve(); await release.promise; };
  const a = windowContext(f, 'document-A');
  const b = windowContext(f, 'document-B');
  const first = f.runtime.capture(a.context).ensure(scene, 'image');
  await started.promise;
  const second = f.runtime.capture(b.context).ensure(scene, 'image');
  release.resolve();
  const url = f.cache.blobUrl(studio.image.sha256, '.webp', 'client-wallpaper');
  assert.deepEqual(await Promise.all([first, second]), [url, url]);
  assert.equal(f.state.requests, 1);
  assert.equal(f.events.filter(event => event.document === 'document-A').at(-1)?.loaded, studio.image.bytes);
  assert.equal(f.events.filter(event => event.document === 'document-B').at(-1)?.loaded, studio.image.bytes);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

test('revoking or aborting one overlapping window preserves the shared download for the other', async t => {
  for (const mode of ['revoke', 'abort'] as const) {
    const f = await fixture(t);
    const started = deferred();
    const release = deferred();
    f.state.transfer = async () => { started.resolve(); await release.promise; };
    const a = windowContext(f, 'document-A');
    const b = windowContext(f, 'document-B');
    const first = f.runtime.capture(a.context).ensure(scene, 'image');
    await started.promise;
    const second = f.runtime.capture(b.context).ensure(scene, 'image');
    const eventsBefore = f.events.filter(event => event.document === 'document-A').length;
    if (mode === 'revoke') {
      a.state.authorized = false;
      release.resolve();
    } else {
      a.abort.abort(new Error('Window A closed'));
      await assert.rejects(first);
      release.resolve();
    }
    const url = f.cache.blobUrl(studio.image.sha256, '.webp', 'client-wallpaper');
    if (mode === 'revoke') await assert.rejects(first);
    assert.equal(await second, url);
    assert.equal(f.state.requests, 1);
    assert.equal(f.events.filter(event => event.document === 'document-A').length, eventsBefore);
    assert.equal(f.events.filter(event => event.document === 'document-B').at(-1)?.loaded, studio.image.bytes);
    assert.equal(existsSync(f.image), true);
    assert.deepEqual(await fs.readdir(f.temp), []);
  }
});

test('revoking all overlapping windows prevents cache publication and cleans staged files', async t => {
  const f = await fixture(t);
  const started = deferred();
  const release = deferred();
  f.state.transfer = async () => { started.resolve(); await release.promise; };
  const a = windowContext(f, 'document-A');
  const b = windowContext(f, 'document-B');
  const first = f.runtime.capture(a.context).ensure(scene, 'image');
  await started.promise;
  const second = f.runtime.capture(b.context).ensure(scene, 'image');
  a.state.authorized = false;
  b.state.authorized = false;
  release.resolve();
  await assert.rejects(first);
  await assert.rejects(second);
  assert.equal(f.state.requests, 1);
  assert.equal(existsSync(f.image), false);
  assert.deepEqual(await fs.readdir(f.temp), []);
});

test('switching account or hold generation never shares or rescues an in-flight download', async t => {
  for (const mode of ['account-switch', 'hold-generation'] as const) {
    const f = await fixture(t);
    const started = deferred();
    const release = deferred();
    f.state.transfer = async () => { started.resolve(); await release.promise; };
    const a = windowContext(f, 'document-A');
    const first = f.runtime.capture(a.context).ensure(scene, 'image');
    await started.promise;
    if (mode === 'account-switch') {
      f.state.owner = 'B';
      f.state.epoch = 2;
      f.state.generation = 2;
    } else {
      f.state.generation = 1;
    }
    f.state.cdn = null;
    const b = windowContext(f, 'document-B');
    const second = f.runtime.capture(b.context).ensure(scene, 'image');
    release.resolve();
    assert.equal(await second, null, mode);
    await assert.rejects(first);
    assert.equal(f.state.requests, 1, mode);
    assert.equal(existsSync(f.image), false, mode);
    assert.deepEqual(await fs.readdir(f.temp), []);
  }
});

test('a new request immediately after sole-participant abort starts a fresh download', async t => {
  const f = await fixture(t);
  const started = deferred();
  const release = deferred();
  let calls = 0;
  f.state.transfer = async () => {
    calls++;
    if (calls === 1) {
      started.resolve();
      await release.promise;
    }
  };
  const a = windowContext(f, 'document-A');
  const first = f.runtime.capture(a.context).ensure(scene, 'image');
  await started.promise;
  a.abort.abort(new Error('Window A closed'));
  const b = windowContext(f, 'document-B');
  const second = f.runtime.capture(b.context).ensure(scene, 'image');
  release.resolve();
  await assert.rejects(first);
  assert.equal(await second, f.cache.blobUrl(studio.image.sha256, '.webp', 'client-wallpaper'));
  assert.equal(f.state.requests, 2);
  assert.equal(existsSync(f.image), true);
  assert.deepEqual(await fs.readdir(f.temp), []);
});
