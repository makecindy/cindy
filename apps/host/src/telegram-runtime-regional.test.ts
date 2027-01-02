import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configureOwnerContext } from '../../desktop/src/main/ownerContext.js';
import { createBlobStore } from '../../desktop/src/main/cindy-media/blobStore.js';
import { getScope } from '../../../packages/lizi-im/src/feishu/moduleScope.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { createCredentialStore } from './credentials/store.mjs';
import { hostOutbound } from './outbound.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { createHostTelegramRuntime, regionalInboundFiles } from './telegram-runtime.js';
import { createHostDiscord } from './discord.js';
import { createDiscordPlatformFixture } from './test-support/discord-platform.mjs';
import { imChatSource } from '../../desktop/src/main/im/shared/chatSources.js';
import { registerHostImChatSource } from './agent/imChatSettingsCore.js';

test('regional attachment revocation before creation or the first write leaves no data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'regional-staging-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }), fallbackBaseDir: () => root });
  const params = { integration: 'telegram' as const, buffer: Buffer.alloc(321), fileName: 'probe.bin' };
  const dir = path.join(root, 'im-attachments', 'telegram', 'staging');
  const mkdir = fs.mkdir;
  const open = fs.open;
  let revoked = false;
  let revokeAt = 'mkdir';
  let opens = 0;
  let bytes = 0;
  const files = regionalInboundFiles(() => { if (revoked) throw Error('revoked'); });
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (revokeAt === 'mkdir') revoked = true;
    return result;
  });
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    opens++;
    if (revokeAt === 'open') revoked = true;
    const write = file.writeFile.bind(file);
    t.mock.method(file, 'writeFile', async (...args: Parameters<typeof write>) => {
      const result = await write(...args);
      bytes += (await file.stat()).size;
      if (revokeAt === 'delivery') revoked = true;
      return result;
    });
    return file;
  });
  await assert.rejects(files.stage(params), /revoked/);
  assert.equal(opens, 0);
  revoked = false;
  revokeAt = 'open';
  await assert.rejects(files.stage(params), /revoked/);
  assert.equal(opens, 1);
  assert.equal(bytes, 0);
  assert.deepEqual(await fs.readdir(dir), []);
  revoked = false;
  revokeAt = 'delivery';
  await assert.rejects(files.stage(params), /revoked/);
  assert.equal(bytes, 321);
  assert.deepEqual(await fs.readdir(dir), []);
  revoked = false;
  revokeAt = '';
  const staged = await files.stage(params);
  assert.deepEqual(await fs.readFile(staged.absPath), params.buffer);
  await staged.discard();
});

test('a revoked sweep preserves an expired file while an authorized sweep removes it', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'regional-sweep-'));
  configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }), fallbackBaseDir: () => root });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: 'regional-sweep-fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, 'regional-sweep-fixture');
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const integration of ['discord', 'telegram'] as const) {
    const dir = path.join(root, 'im-attachments', integration, 'staging');
    const expired = path.join(dir, 'previous.bin');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(expired, 'previous');
    await fs.utimes(expired, new Date(0), new Date(0));
    let revoked = false;
    const inspected = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const lstat = fs.lstat;
    const scan = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
      const stat = await lstat(...args);
      if (args[0] === expired) {
        inspected.resolve();
        await resume.promise;
      }
      return stat;
    });
    const remove = fs.rm;
    const prune = t.mock.method(fs, 'rm', async (...args: Parameters<typeof remove>) => {
      await remove(...args);
      if (args[0] === expired) finished.resolve();
    });
    const files = regionalInboundFiles(() => {
      if (revoked) { finished.resolve(); throw Error('retired'); }
    });
    const staged = await files.stage({ integration, fileName: 'new.bin', buffer: Buffer.from('new') });
    await inspected.promise;
    revoked = integration === 'telegram';
    resume.resolve();
    await finished.promise;
    if (revoked) assert.equal(await fs.readFile(expired, 'utf8'), 'previous');
    else await assert.rejects(fs.stat(expired), { code: 'ENOENT' });
    scan.mock.restore();
    prune.mock.restore();
    await staged.discard();
  }
});

test('guarded media buffers recheck after opening the unique file and before the first byte', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'regional-blob-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createBlobStore({ getUserDataDir: () => root });
  const open = fs.open;
  let current = true;
  let deny = true;
  let bytesAtClose = -1;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[1] === 'wx') {
      current = !deny;
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        bytesAtClose = (await handle.stat()).size;
        await close();
      });
    }
    return handle;
  });
  const params = { buffer: Buffer.alloc(512, 7), mimeType: 'image/png',
    assertStillValid() { if (!current) throw Error('media retired'); } };
  await assert.rejects(store.writeBlob(params), /media retired/);
  assert.equal(bytesAtClose, 0);
  assert.ok(!(await fs.readdir(root, { recursive: true })).some(name => path.basename(name).startsWith('.tmp-')));
  current = true;
  deny = false;
  const stored = await store.writeBlob(params);
  assert.equal(bytesAtClose, 512);
  assert.deepEqual(await fs.readFile(store.resolveSafe(stored.url).absPath), params.buffer);
});

test('personal registration stays on the original instance and all captured resources retire together', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'regional-personal-'));
  const ownerId = 'regional-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, ownerId);
  const owner = getCurrentDbClientSnapshot()!;
  const ambient = getScope();
  let generation = 0;
  const runtime = await createHostTelegramRuntime({
    profileDir: profile, ownerId, ownerRoot: ownerScopedPath(profile, ownerId), owner,
    credentials: await createCredentialStore({ userDataDir: profile, codec: {
      encrypt() { throw Error('unexpected credential write'); }, decrypt() { throw Error('unexpected credential read'); },
    } }),
    isCurrent: () => getCurrentDbClientSnapshot() === owner, assertWritable() {},
    input: { canSettleTurnControls: () => true, profileHoldGeneration: () => generation },
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } },
    maker: {}, autoReview: { oneShot: {} }, listProviders: async () => [], readGatewayKey: () => 'test-key',
    pendingHandoff: {}, interactions: {}, publish() {}, sessionCreated() {},
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => {
    await runtime.close();
    clearCurrentDbClient(client);
    await client.dispose();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const check = () => {};
  assert.throws(() => runtime.captureRegionalResources(check), /retired/);
  await runtime.start();
  const resources = runtime.captureRegionalResources(check);
  assert.equal(getScope(), ambient);
  assert.equal(resources.telegramContextId(), '');
  assert.equal(resources.authDeps.readXdGatewayApiKey(), 'test-key');
  const personal = resources.personalFeishuIm()!;
  assert.equal(personal.getBotAppId(), null);
  assert.deepEqual(Object.keys(personal).sort(), ['getBotAppId', 'getOwnerOpenId', 'getStatus']);
  const notices: unknown[] = [];
  const invoke = resources.feishuRegistration(value => notices.push(value))!;
  const send = t.mock.method(hostOutbound, 'guardedOutboundFetch', async (_url: string, init: RequestInit, check: () => void) => {
    check();
    assert.equal(init.method, 'POST');
    assert.equal((init.body as URLSearchParams).get('action'), 'begin');
    return { response: Response.json({ error: 'fixture-response' }, { status: 400 }), release() {} };
  });
  const begin = await invoke('feishuBot:registration-begin', { service: 'invalid' });
  assert.match(JSON.stringify(begin), /INVALID_PAYLOAD/);
  assert.equal(send.mock.callCount(), 0);
  assert.match(JSON.stringify(await invoke('feishuBot:registration-begin', { service: 'feishu' })), /fixture-response/);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(await invoke('feishuBot:registration-cancel', {}), { ok: true });
  assert.equal(notices.length, 1);
  const media = resources.media(check);
  const files = resources.files(check);
  assert.equal(await media.getCachedImage('telegram', 'missing'), null);
  generation++;
  assert.throws(() => resources.telegramContextId(), /retired/);
  const next = runtime.captureRegionalResources(check);
  await runtime.pause();
  await runtime.start();
  assert.throws(() => next.authDeps.listProviders(), /retired/);
  assert.throws(() => personal.getStatus(), /retired/);
  for (const transport of Object.values(resources.personal)) {
    assert.ok(transport);
    assert.throws(() => transport.identity(), /retired/);
    assert.throws(() => transport.isBusy(), /retired/);
    for (const run of [transport.stop, transport.start, transport.clear]) await assert.rejects(run(), /retired/);
  }
  await assert.rejects(invoke('feishuBot:registration-cancel', {}), /retired/);
  assert.equal(notices.length, 1);
  await assert.rejects(media.getCachedImage('telegram', 'missing'), /retired/);
  await assert.rejects(files.stage({ integration: 'telegram', buffer: Buffer.alloc(1), fileName: 'stale' }), /retired/);
  await assert.rejects(resources.reportDeliveryFailure('session', 'failure', check), /retired/);
});

async function regionalDiscord(t: import('node:test').TestContext, beforeReady?: () => Promise<void>) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'regional-discord-'));
  const platform = await createDiscordPlatformFixture({ beforeReady });
  let im: Parameters<Parameters<typeof createHostDiscord>[0]['attach']>[0] | undefined;
  const host = createHostDiscord({
    profileDir, ownerRoot: path.join(profileDir, 'owner'), ownerId: 'regional-discord-fixture',
    credentials: await createCredentialStore({ userDataDir: profileDir, codec: {
      encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
    } }),
    isCurrent: () => true, assertWritable() {}, media: {} as never, files: {} as never, resolveImageUrl: url => url,
    attach(transport) { im = transport; return { async drain() {}, unregister() {} }; },
    makeRequest: platform.makeRequest as never,
  });
  t.after(async () => {
    try { await host.close(); }
    finally { await platform.close(); await fs.rm(profileDir, { recursive: true, force: true }); }
  });
  const status = (kind: string) => new Promise<void>(resolve => {
    if (im!.getStatus().kind === kind) return resolve();
    const off = im!.onStatusChange(next => {
      if (next.kind !== kind) return;
      off();
      resolve();
    });
  });
  const closed = async () => {
    for (let round = 0; platform.connected && round < 200; round++) {
      // real-wait: the platform fixture exposes only its server-side socket count, with no close event to await.
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(platform.connected, 0);
  };
  host.start();
  await host.control({ action: 'connect', token: platform.token, ownerUserId: platform.ownerUserId });
  await status('connected');
  assert.equal(platform.opens, 1);
  const retired = { now: false };
  const personal = host.regionalPersonal(() => { if (retired.now) throw new Error('Regional resources retired'); }, () => false);
  return { platform, personal, retired, status, closed, im: () => im! };
}

test('a stopped personal Discord bot comes back online when the regional handoff starts it again', { timeout: 30_000 }, async t => {
  const { platform, personal, status, closed } = await regionalDiscord(t);
  assert.equal(personal.identity(), platform.appId);
  await personal.stop();
  await closed();
  assert.equal(personal.identity(), null);
  await personal.start();
  await status('connected');
  assert.equal(platform.opens, 2);
  assert.equal(platform.connected, 1);
  assert.equal(personal.identity(), platform.appId);
  await personal.stop();
  await personal.start();
  await status('connected');
  assert.equal(platform.opens, 3);
});

test('a retired regional check refuses to restart the stopped Discord bot', { timeout: 30_000 }, async t => {
  const { platform, personal, retired, closed, im } = await regionalDiscord(t);
  await personal.stop();
  await closed();
  retired.now = true;
  await assert.rejects(personal.start(), /retired/);
  assert.equal(platform.opens, 1);
  assert.equal(platform.connected, 0);
  assert.equal(im().getStatus().kind, 'idle');
});

test('a regional check that retires during the Discord handshake refuses the restart and leaves no live gateway', { timeout: 30_000 }, async t => {
  const armed = { now: false };
  let fixture: Awaited<ReturnType<typeof regionalDiscord>> | undefined;
  fixture = await regionalDiscord(t, async () => { if (armed.now) fixture!.retired.now = true; });
  const { platform, personal, closed, im } = fixture;
  await personal.stop();
  await closed();
  armed.now = true;
  await assert.rejects(personal.start(), /retired/);
  await closed();
  assert.equal(im().getStatus().kind, 'idle');
  assert.throws(() => personal.identity(), /retired/);
});

test('the personal runtime registers its chat sources while it holds the owner and withdraws them by reference', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'personal-chat-sources-'));
  const ownerId = 'chat-source-fixture';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, ownerId);
  const owner = getCurrentDbClientSnapshot()!;
  let current = true;
  const runtime = await createHostTelegramRuntime({
    profileDir: profile, ownerId, ownerRoot: ownerScopedPath(profile, ownerId), owner,
    credentials: await createCredentialStore({ userDataDir: profile, codec: {
      encrypt() { throw Error('unexpected credential write'); }, decrypt() { throw Error('unexpected credential read'); },
    } }),
    isCurrent: () => current && getCurrentDbClientSnapshot() === owner, assertWritable() {},
    input: { canSettleTurnControls: () => true, profileHoldGeneration: () => 0 },
    selection: { imSessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } },
    maker: {}, autoReview: { oneShot: {} }, listProviders: async () => [], readGatewayKey: () => 'test-key',
    pendingHandoff: {}, interactions: {}, publish() {}, sessionCreated() {},
  } as unknown as Parameters<typeof createHostTelegramRuntime>[0]);
  t.after(async () => {
    await runtime.close();
    clearCurrentDbClient(client);
    await client.dispose();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const channels = ['telegram', 'feishu', 'discord'] as const;
  for (const channel of channels) assert.equal(imChatSource(channel), null);
  await runtime.start();
  const first = channels.map(channel => imChatSource(channel)!);
  for (const source of first) {
    assert.ok(source);
    assert.equal(source.botId(), null);
    assert.equal(source.connected(), false);
  }
  assert.deepEqual(await first[0].known!('987654'), []);
  assert.equal(first[0].members!.get('-100123'), false);
  current = false;
  for (const source of first) assert.throws(() => source.botId(), /Account changed/);
  current = true;
  await runtime.pause();
  for (const channel of channels) assert.equal(imChatSource(channel), null);
  for (const source of first) assert.throws(() => source.botId(), /retired/);
  await runtime.start();
  const second = channels.map(channel => imChatSource(channel)!);
  for (const [index, source] of second.entries()) assert.ok(source && source !== first[index]);
  const stale = registerHostImChatSource('telegram', { botId: () => 'stale', connected: () => false }, () => {});
  const newer = { botId: () => 'newer', connected: () => false };
  const releaseNewer = registerHostImChatSource('telegram', newer, () => {});
  stale();
  assert.equal(imChatSource('telegram'), newer);
  releaseNewer();
  assert.equal(imChatSource('telegram'), null);
  assert.equal(imChatSource('feishu'), second[1]);
  await runtime.close();
  for (const channel of channels) assert.equal(imChatSource(channel), null);
});
