import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { normalizeCompanionWallpapers } from '../../../desktop/src/shared/companionWallpapers.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createEventHub } from '../events.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';

const notes = 'provider-share:read-received-notes';
const lsp = 'maker:lsp-mode:get';

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'saved-settings-'));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = { dataOwnerId: 'A', ownerGeneration: 1, pending: false, holdGeneration: 0 };
  const owner = () => ({ dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration });
  const admission = { readOwnerStamp: owner, isOwnerBoundaryPending: () => state.pending, profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => assert.fail('Settings read requested write admission') };
  const ctx = testAssemblyContext({ profileDir: profile, localDbAdmission: admission });
  const entries = HOST_IPC_FAMILIES['saved-settings'];
  const instanceId = 'saved-settings-test';
  const token = 'fixture-token';
  const ipcRoute = createHostIpcRoute({
    instanceId, entries, bindings: assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx)['saved-settings'],
    captureReplyScope: createHostReplyScopes(ctx), ...admission,
  });
  const server = createHostServer({ instanceId, token, ipcRoute, probe: () => ({}), events: createEventHub(),
    webAuth: createWebAuth(), isOwnerReady: () => true, getAuthState: () => ({ ...owner(), canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const responses: number[] = [];
  const delivery = { afterHttp() {} };
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + address.port, instanceId, token, readOwner: () => ({ ...owner(), canEnterApp: true }),
    isOwnerBoundaryPending: admission.isOwnerBoundaryPending, applyAuthState() {},
    async fetch(url, init) {
      const response = await fetch(url, init);
      if (entries.some(entry => hostIpcPath(entry.channel) === new URL(response.url).pathname)) {
        responses.push(response.status);
        delivery.afterHttp();
      }
      return response;
    },
  });
  const controller = new AbortController();
  const invoke = (key: string, ...args: unknown[]) => {
    const entry = findHostIpcEntry(key);
    assert.ok(entry);
    return proxy.invoke(entry, args, { id: 'test-document', signal: controller.signal });
  };
  return { root, profile, owner, state, responses, delivery, invoke, controller, ipcRoute, instanceId };
}

async function snapshot(root: string) {
  const entries = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(entries.map(async entry => {
    const file = path.join(root, entry);
    const stat = await fs.lstat(file, { bigint: true });
    return [entry, stat.ino, stat.mtimeNs, stat.isFile() ? await fs.readFile(file) : null];
  }));
}

test('retains the original WeChat v2 fingerprint and settings for older desktops', async t => {
  const f = await fixture(t);
  const channel = 'wechatBot:get-channel-settings:v2';
  assert.equal(hostIpcFingerprint(findHostIpcEntry(channel)!), '38450842a7916d65');
  const account = ownerScopedPath(f.profile, 'A');
  await fs.mkdir(account, { recursive: true });
  await fs.writeFile(path.join(account, 'wechat-channel.json'), JSON.stringify({
    version: 1, workingDir: null, syncDesktopReplies: true, longTaskProcessingNotice: false,
  }));
  assert.deepEqual(await f.invoke(channel), {
    version: 1, workingDir: null, workingDirAvailable: true, syncDesktopReplies: true,
  });
});

test('saved settings routes project saved settings and leave existing and missing account files untouched', async t => {
  const f = await fixture(t);
  const account = ownerScopedPath(f.profile, 'A');
  await fs.mkdir(account, { recursive: true });
  const wallpaper = { buddy: { wallpaperId: 'cindy-whisper', wallpaperOverlay: 39, wallpaperMotion: 'dynamic' } };
  await fs.writeFile(path.join(f.profile, 'companion-wallpapers.json'), JSON.stringify({ entries: wallpaper }));
  await fs.writeFile(path.join(f.profile, 'android-automation-settings.json'), '{"defaultDeviceSerial":"  fixture ","adbPathOverride":null}');
  await fs.writeFile(path.join(f.profile, 'lsp-mode-settings.json'), '{bad JSON');
  await fs.writeFile(path.join(account, 'provider-share-received-notes.json'), '{"notes":{"device":"  A\\nB  "}}');
  await fs.writeFile(path.join(account, 'wechat-channel.json'), JSON.stringify({ workingDir: f.root, companionBotId: 'buddy', syncDesktopReplies: true, longTaskProcessingNotice: false }));
  for (const entry of HOST_IPC_FAMILIES['saved-settings']) {
    for (const caller of ['device-link:peer', 'local-api:browser']) {
      const reply = await f.ipcRoute.handle({
        channel: entry.channel, caller, trustedNativeClient: false, headers: { [HOST_INSTANCE_HEADER]: f.instanceId },
      });
      assert.equal(reply.status, 403, entry.channel);
    }
  }
  const before = await snapshot(f.profile);
  assert.deepEqual(await f.invoke('companion-wallpapers:get'), normalizeCompanionWallpapers(wallpaper));
  assert.deepEqual(await f.invoke('maker:android:get-config'), {
    value: { defaultDeviceSerial: 'fixture', adbPathOverride: null }, defaults: { defaultDeviceSerial: null, adbPathOverride: null },
    customizedKeys: ['defaultDeviceSerial', 'adbPathOverride'], isCustomized: true,
  });
  assert.deepEqual(await f.invoke(lsp), { enabled: false });
  assert.deepEqual(await f.invoke(notes, f.owner()), { device: 'A B' });
  assert.deepEqual(await f.invoke('wechatBot:get-channel-settings'), {
    version: 1, workingDir: normalizeWorkingDirForStorage(f.root), companionBotId: 'buddy', workingDirAvailable: true,
  });
  assert.deepEqual(await f.invoke('wechatBot:get-channel-settings:v2'), {
    version: 1, workingDir: normalizeWorkingDirForStorage(f.root), companionBotId: 'buddy', workingDirAvailable: true,
    syncDesktopReplies: true,
  });
  const previous = f.owner();
  Object.assign(f.state, { dataOwnerId: 'B', ownerGeneration: 2 });
  await assert.rejects(f.invoke(notes, previous), /PRECONDITION_FAILED/);
  assert.deepEqual(await f.invoke(notes, f.owner()), {});
  assert.deepEqual(await f.invoke('wechatBot:get-channel-settings'), { version: 1, workingDir: null, workingDirAvailable: true });
  assert.deepEqual(await f.invoke('wechatBot:get-channel-settings:v2'), {
    version: 1, workingDir: null, workingDirAvailable: true, syncDesktopReplies: false,
  });
  assert.deepEqual(await snapshot(f.profile), before);
  assert.deepEqual(f.responses.slice(0, 5), [200, 200, 200, 200, 200]);
});

test('native settings never read another account via a redirected owner directory, file link or hardlink', async t => {
  const f = await fixture(t);
  const account = ownerScopedPath(f.profile, 'A');
  const other = ownerScopedPath(f.profile, 'B');
  await fs.mkdir(other, { recursive: true });
  const foreign = path.join(other, 'provider-share-received-notes.json');
  await fs.writeFile(foreign, '{"notes":{"private":"B"}}');
  await fs.symlink(other, account, 'junction');
  await assert.rejects(f.invoke(notes, f.owner()), /PERMISSION_DENIED/);
  await fs.unlink(account);
  await fs.mkdir(account);
  const file = path.join(account, path.basename(foreign));
  if (process.platform !== 'win32') {
    await fs.symlink(foreign, file);
    await assert.rejects(f.invoke(notes, f.owner()), /PRECONDITION_FAILED/);
    await fs.unlink(file);
  }
  await fs.link(foreign, file);
  await assert.rejects(f.invoke(notes, f.owner()), /PRECONDITION_FAILED/);
  assert.equal(await fs.readFile(foreign, 'utf8'), '{"notes":{"private":"B"}}');
});

test('an HTTP 200 for the previous generation or document cannot reach the window', async t => {
  const f = await fixture(t);
  for (const entry of HOST_IPC_FAMILIES['saved-settings']) {
    f.delivery.afterHttp = () => { f.state.dataOwnerId = 'B'; f.state.ownerGeneration++; f.state.dataOwnerId = 'A'; f.state.ownerGeneration++; };
    await assert.rejects(f.invoke(entry.channel, ...(entry.channel === notes ? [f.owner()] : [])), /OWNER_CHANGED/);
    assert.equal(f.responses.at(-1), 200);
  }
  f.delivery.afterHttp = () => f.controller.abort(new Error('document navigated'));
  await assert.rejects(f.invoke(lsp), /document navigated/);
  assert.equal(f.responses.at(-1), 200);
});

test('discards results from all five settings reads interrupted by a profile hold', async t => {
  const f = await fixture(t);
  await fs.mkdir(ownerScopedPath(f.profile, 'A'), { recursive: true });
  const open = fs.open.bind(fs);
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (args[0] === f.profile) f.state.holdGeneration += 2;
    return handle;
  });
  for (const entry of HOST_IPC_FAMILIES['saved-settings']) {
    const args = entry.channel === notes ? [f.owner()] : [];
    await assert.rejects(f.invoke(entry.channel, ...args), /PRECONDITION_FAILED/, entry.channel);
  }
  mock.mock.restore();
  assert.deepEqual(await f.invoke(lsp), { enabled: false });
});

test('delivers a completed settings read after a hold change for the same account', async t => {
  const f = await fixture(t);
  const entry = findHostIpcEntry(lsp)!;
  const response = await f.ipcRoute.handle({
    channel: lsp, caller: 'local-api:desktop', trustedNativeClient: true,
    headers: { [HOST_INSTANCE_HEADER]: f.instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: { owner: f.owner(), args: [] },
  });
  assert.equal(response.status, 200);
  const deliver = await response.prepareReply!();
  f.state.holdGeneration += 2;
  assert.equal(deliver().status, 200);
});

test('rejects a profile replaced at its original path before the first settings request', async t => {
  const f = await fixture(t);
  await fs.rename(f.profile, f.profile + '-original');
  await fs.mkdir(f.profile);
  await fs.writeFile(path.join(f.profile, 'lsp-mode-settings.json'), '{"enabled":true}');
  await assert.rejects(f.invoke(lsp), /PERMISSION_DENIED|OWNER_CHANGED/);
});

test('rechecks the pinned profile when a prepared reply is delivered after an ancestor is redirected', async t => {
  const f = await fixture(t);
  const entry = findHostIpcEntry(lsp)!;
  const response = await f.ipcRoute.handle({
    channel: lsp, caller: 'local-api:desktop', trustedNativeClient: true,
    headers: { [HOST_INSTANCE_HEADER]: f.instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: { owner: f.owner(), args: [] },
  });
  assert.equal(response.status, 200);
  const deliver = await response.prepareReply!();
  const other = await fs.mkdtemp(path.join(path.dirname(f.root), 'settings-alternative-'));
  await fs.mkdir(path.join(other, 'profile'));
  await fs.rename(f.root, f.root + '-original');
  t.after(async () => {
    await fs.rm(f.root + '-original', { recursive: true, force: true });
    await fs.rm(other, { recursive: true, force: true });
  });
  await fs.symlink(other, f.root, 'junction');
  assert.equal(deliver().status, 409);
});

test('WeChat reports foreign owner directories and linked paths unavailable while allowing real workspaces', async t => {
  const f = await fixture(t);
  const account = ownerScopedPath(f.profile, 'A');
  const other = ownerScopedPath(f.profile, 'B');
  const work = path.join(f.root, 'workspace');
  await fs.mkdir(account, { recursive: true });
  await fs.mkdir(other);
  await fs.mkdir(work);
  await fs.mkdir(path.join(work, 'child'));
  const link = path.join(f.root, 'linked-workspace');
  await fs.symlink(work, link, 'junction');
  async function available(dir: string) {
    await fs.writeFile(path.join(account, 'wechat-channel.json'), JSON.stringify({ workingDir: dir }));
    return (await f.invoke('wechatBot:get-channel-settings') as { workingDirAvailable: boolean }).workingDirAvailable;
  }
  for (const dir of [account, work]) assert.equal(await available(dir), true);
  const rejected = [];
  for (const dir of [other, path.join(other, 'missing'), link, path.join(link, 'child')]) {
    rejected.push(await available(dir));
  }
  assert.deepEqual(rejected, [false, false, false, false]);
});

test('requires an attestation for the opened settings descriptor against the original profile', async t => {
  const f = await fixture(t);
  const file = path.join(f.profile, 'lsp-mode-settings.json');
  const otherProfile = path.join(f.root, 'unrelated-profile');
  await fs.mkdir(otherProfile);
  const other = path.join(otherProfile, 'lsp-mode-settings.json');
  await fs.writeFile(file, '{"enabled":true}');
  await fs.writeFile(other, '{}');
  const unrelated = await fs.open(other, 'r');
  t.after(() => unrelated.close());
  const open = fs.open.bind(fs);
  let substituteDirectory = false;
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (substituteDirectory && args[0] === f.profile) return open(otherProfile, args[1]);
    const handle = await open(...args);
    if (args[0] !== file) return handle;
    return new Proxy(handle, { get(target, property) {
      if (property === 'fd') return unrelated.fd;
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    } });
  });
  await assert.rejects(f.invoke(lsp), /PRECONDITION_FAILED/);
  substituteDirectory = true;
  await assert.rejects(f.invoke(lsp), /PERMISSION_DENIED/);
  mock.mock.restore();
  assert.deepEqual(await f.invoke(lsp), { enabled: true });
});

test('WeChat reports another account attachment cache as unavailable regardless of its existence', async t => {
  const f = await fixture(t);
  const account = ownerScopedPath(f.profile, 'A');
  const ownCache = chatAttachmentOwnerCacheRoot(f.profile, 'A');
  const foreignCache = chatAttachmentOwnerCacheRoot(f.profile, 'B');
  await fs.mkdir(account, { recursive: true });
  await fs.mkdir(ownCache, { recursive: true });
  await fs.mkdir(foreignCache);
  const results = [];
  for (const workingDir of [ownCache, foreignCache, path.join(foreignCache, 'missing')]) {
    await fs.writeFile(path.join(account, 'wechat-channel.json'), JSON.stringify({ workingDir }));
    const response = await f.invoke('wechatBot:get-channel-settings') as { workingDirAvailable: boolean };
    results.push(response.workingDirAvailable);
  }
  assert.deepEqual(results, [true, false, false]);
});
