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
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 1, boundaryPending: false }), fallbackBaseDir: () => root });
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
