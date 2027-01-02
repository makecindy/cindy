import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.ts';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.ts';
import { writePersonalChannelChoice } from '../../desktop/src/main/im/shared/personalChannelStore.ts';
import { initLogger } from '../../desktop/src/main/logger.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { publishHostEndpoint } from './control.mjs';
import { runFeishuCommand } from './feishu-cli.mjs';
import { createHostFeishu } from './feishu.ts';
import { createHostServer } from './server.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('Feishu CLI stores owner secrets, survives restart, and removes both brands without leaking a canary', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-feishu-'));
  const logDir = path.join(profile, 'logs');
  initLogger({ logDir, level: 'debug', isPackaged: true, version: 'feishu-fixture' });
  const ownerId = 'synthetic-feishu-owner';
  const ownerRoot = path.join(profile, 'owners', dataOwnerStorageKey(ownerId));
  const appSecret = 'synthetic-feishu-secret-canary-123456';
  const key = Buffer.alloc(16, 41);
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(key) });
  let runtime;
  let connected = 0;
  let paused = 0;
  let unregistered = 0;
  let failReconnect = false;
  let current = true;
  let writable = true;
  const buildRuntime = () => createHostFeishu({
    profileDir: profile, ownerRoot, ownerId, credentials,
    isCurrent: () => current,
    assertWritable() { if (!writable) throw new Error('synthetic hold'); },
    media: {}, files: {},
    attach: () => ({ async drain() {}, unregister() { unregistered++; } }),
    createIm(host) {
      let status = { kind: 'idle' };
      const configured = () => Boolean(host.secrets.read('feishu_bot_app_id') && host.secrets.read('feishu_bot_app_secret'));
      return {
        async init() {
          host.secrets.read('feishu_bot_service');
          if (configured()) { connected++; status = { kind: 'connected' }; }
        },
        async reconnect() {
          if (failReconnect) {
            status = { kind: 'error', reason: `Rejected ${appSecret}` };
            return { verdict: 'error' };
          }
          if (configured()) { connected++; status = { kind: 'connected' }; return { verdict: 'connected' }; }
          status = { kind: 'idle' };
          return { verdict: 'error' };
        },
        async saveCredentials({ appId, appSecret: secret, service, ownerOpenId }) {
          host.createLogger('feishu-sdk').error(`Rejected secret: ${secret}`);
          assert.equal(host.secrets.write('feishu_bot_app_id', appId), true);
          assert.equal(host.secrets.write('feishu_bot_app_secret', secret), true);
          assert.equal(host.secrets.write('feishu_bot_service', service), true);
          if (ownerOpenId) assert.equal(host.secrets.write('feishu_bot_owner_open_id', ownerOpenId), true);
          connected++;
          status = { kind: 'connected' };
          return { verdict: 'connected' };
        },
        async clearCredentials() {
          for (const name of ['feishu_bot_app_id', 'feishu_bot_app_secret', 'feishu_bot_service', 'feishu_bot_owner_open_id']) host.secrets.remove(name);
          status = { kind: 'idle' };
        },
        async pause() { paused++; status = { kind: 'idle' }; },
        async dispose() {},
        getStatus: () => status,
        getBotAppId: () => host.secrets.read('feishu_bot_app_id'),
        getOwnerOpenId: () => host.secrets.read('feishu_bot_owner_open_id'),
      };
    },
  });
  runtime = buildRuntime();
  const server = createHostServer({
    token: 'synthetic-local-bearer', instanceId: 'feishu-fixture',
    isOwnerReady: () => true,
    feishuControl: body => runtime.control(body),
  });
  const address = await listen(server);
  await fs.writeFile(path.join(profile, 'host-api-token'), 'synthetic-local-bearer', { mode: 0o600 });
  const removeEndpoint = publishHostEndpoint(profile, address, 'feishu-fixture');
  t.after(async () => {
    await runtime?.close();
    removeEndpoint();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true });
  });
  const cli = (args, secret = '') => runFeishuCommand(profile, args, Readable.from(secret ? [secret + '\n'] : []));
  const noCanary = result => assert.equal(JSON.stringify(result).includes(appSecret), false);

  runtime.start();
  assert.deepEqual(await cli(['list']), { status: { kind: 'idle' }, appId: null, service: 'feishu', ownerConfigured: false });
  await assert.rejects(() => runFeishuCommand(profile, ['connect', 'feishu', 'cli_0000000000000001'], { isTTY: true }), /hidden stdin/);
  await assert.rejects(() => cli(['connect', 'feishu', 'cli_0000000000000001'], 'bad\u0000secret'), /Invalid Feishu app secret/);
  const wrongInstance = await fetch(`${address}/control/feishu`, { method: 'POST', headers: {
    authorization: 'Bearer synthetic-local-bearer', 'x-cindy-host-instance': 'wrong', 'content-type': 'application/json',
  }, body: JSON.stringify({ action: 'list' }) });
  assert.equal(wrongInstance.status, 409);
  const browser = await fetch(`${address}/control/feishu`, { method: 'POST', headers: {
    authorization: 'Bearer synthetic-local-bearer', 'x-cindy-host-instance': 'feishu-fixture',
    origin: 'https://example.invalid', 'content-type': 'application/json',
  }, body: JSON.stringify({ action: 'list' }) });
  assert.equal(browser.status, 403);

  const cnLinked = await cli(['connect', 'feishu', 'cli_0000000000000002'], appSecret);
  assert.equal(cnLinked.appId, 'cli_0000000000000002');
  assert.equal(cnLinked.service, 'feishu');
  noCanary(cnLinked);
  const linked = await cli(['connect', 'lark', 'cli_0000000000000001', '--owner-open-id', 'ou_test_owner'], appSecret);
  assert.equal(linked.appId, 'cli_0000000000000001');
  assert.equal(linked.service, 'lark');
  assert.equal((await cli(['list'])).ownerConfigured, true);
  noCanary(linked);
  const secretFiles = await fs.readdir(path.join(profile, 'safe-storage'));
  const secretFile = secretFiles.find(name => name.includes('feishu_bot_app_secret'));
  assert.ok(secretFile);
  assert.equal((await fs.readFile(path.join(profile, 'safe-storage', secretFile), 'utf8')).includes(appSecret), false);
  assert.deepEqual(await runtime.listAdoptable(), { bots: [{ channel: 'feishu', identity: 'cli_0000000000000001', service: 'lark' }] });

  await runtime.close();
  runtime = buildRuntime();
  const storage = path.join(profile, 'safe-storage');
  const backedUp = new Map();
  for (const key of ['app_id', 'app_secret', 'service']) {
    const name = `im_owner_${dataOwnerStorageKey(ownerId)}_feishu_bot_${key}.enc`;
    const file = path.join(storage, name);
    backedUp.set(file, await fs.readFile(file));
    await fs.rename(file, file + '.bak');
  }
  const beforeList = (await fs.readdir(storage)).sort();
  const state = await runtime.control({ action: 'list' }, { nativeClient: true });
  assert.deepEqual(state, {
    status: { kind: 'idle' }, appId: 'cli_0000000000000001', service: 'lark',
    ownerConfigured: true, ownerOpenId: 'ou_test_owner',
  });
  assert.equal(runtime.chatSource(() => {}).configuredBotId(), 'cli_0000000000000001');
  assert.deepEqual((await fs.readdir(storage)).sort(), beforeList);
  for (const [file, bytes] of backedUp) assert.deepEqual(await fs.readFile(file + '.bak'), bytes);
  assert.equal(connected, 2);

  runtime.start();
  await new Promise(resolve => setImmediate(resolve));
  for (const [file, bytes] of backedUp) {
    assert.deepEqual(await fs.readFile(file), bytes);
    await assert.rejects(fs.access(file + '.bak'), { code: 'ENOENT' });
  }
  assert.equal(connected, 3);
  noCanary(await cli(['list']));
  failReconnect = true;
  const failed = await cli(['reconnect']);
  assert.deepEqual(failed.status, { kind: 'error', code: 'FEISHU_CONNECTION_FAILED' });
  noCanary(failed);
  failReconnect = false;
  writable = false;
  assert.equal((await fetch(`${address}/control/feishu`, { method: 'POST', headers: {
    authorization: 'Bearer synthetic-local-bearer', 'x-cindy-host-instance': 'feishu-fixture',
    'content-type': 'application/json',
  }, body: JSON.stringify({ action: 'list' }) })).status, 500);
  writable = true;
  assert.equal((await cli(['remove'])).appId, null);
  assert.equal(runtime.chatSource(() => {}).configuredBotId(), null);
  await runtime.close();
  runtime = buildRuntime();
  runtime.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await cli(['list'])).appId, null);
  assert.equal(connected, 3);
  assert.ok(paused >= 2);
  assert.ok(unregistered >= 2);
  assert.equal(current, true);

  await server.pauseOwnerRequests();
  const held = await fetch(`${address}/control/feishu`, { method: 'POST', headers: {
    authorization: 'Bearer synthetic-local-bearer', 'x-cindy-host-instance': 'feishu-fixture',
    'content-type': 'application/json',
  }, body: JSON.stringify({ action: 'list' }) });
  assert.equal(held.status, 409);
  noCanary(await held.json());

  const logNames = (await fs.readdir(logDir)).filter(name => name.endsWith('.log'));
  for (const name of logNames) assert.equal((await fs.readFile(path.join(logDir, name), 'utf8')).includes(appSecret), false);
});

test('createHostFeishu wires requestGuard to reject paused, held, and closed runs and aborts on close', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-feishu-guard-'));
  const ownerId = 'synthetic-feishu-guard';
  const ownerRoot = path.join(profile, 'owners', dataOwnerStorageKey(ownerId));
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 42)) });
  let current = true;
  let writable = true;
  let capturedOpts;
  const runtime = createHostFeishu({
    profileDir: profile, ownerRoot, ownerId, credentials,
    isCurrent: () => current,
    assertWritable() { if (!writable) throw new Error('HELD'); },
    media: {}, files: {},
    attach: () => ({ async drain() {}, unregister() {} }),
    createIm(_host, opts) {
      capturedOpts = opts;
      return {
        async init() {},
        async reconnect() { return { verdict: 'connected' }; },
        async pause() {},
        async dispose() {},
        getStatus: () => ({ kind: 'idle' }),
        getBotAppId: () => null,
        getOwnerOpenId: () => null,
      };
    },
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  assert.ok(capturedOpts?.requestGuard);
  assert.throws(() => capturedOpts.requestGuard.assertCurrent(), /Feishu is paused/);
  assert.equal(capturedOpts.shouldAnnounceLifecycle(), false);
  runtime.start();
  assert.doesNotThrow(() => capturedOpts.requestGuard.assertCurrent());
  assert.equal(capturedOpts.shouldAnnounceLifecycle(), true);
  writable = false;
  assert.throws(() => capturedOpts.requestGuard.assertCurrent(), /HELD/);
  assert.equal(capturedOpts.shouldAnnounceLifecycle(), false);
  writable = true;
  await runtime.pause();
  assert.throws(() => capturedOpts.requestGuard.assertCurrent(), /Feishu is paused/);
  assert.equal(capturedOpts.requestGuard.signal.aborted, false);
  runtime.start();
  assert.doesNotThrow(() => capturedOpts.requestGuard.assertCurrent());
  current = false;
  assert.throws(() => capturedOpts.requestGuard.assertCurrent(), /Account changed/);
  await runtime.close();
  assert.equal(capturedOpts.requestGuard.signal.aborted, true);
});

test('createHostFeishu group guests follow the selected companion member settings', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-feishu-companion-'));
  const ownerId = 'synthetic-feishu-companion';
  const ownerRoot = path.join(profile, 'owners', dataOwnerStorageKey(ownerId));
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 43)) });
  const botId = 'cli_companion_bot';
  const chatId = 'oc_companion';
  let capturedOpts;
  const runtime = createHostFeishu({
    profileDir: profile, ownerRoot, ownerId, credentials,
    isCurrent: () => true,
    assertWritable() {},
    media: {}, files: {},
    attach: () => ({ async drain() {}, unregister() {} }),
    createIm(_host, opts) {
      capturedOpts = opts;
      return {
        async init() {}, async reconnect() { return { verdict: 'connected' }; }, async pause() {}, async dispose() {},
        getStatus: () => ({ kind: 'connected' }),
        getBotAppId: () => botId,
        getOwnerOpenId: () => 'ou_owner',
        onSettingsStateChange: () => () => {},
        registerIpc() {},
      };
    },
  });
  t.after(async () => {
    await runtime.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const guests = capturedOpts.guests;
  assert.equal(typeof guests, 'function');
  const settingsKey = buddy => `companion.${createHash('sha256').update(JSON.stringify([botId, buddy])).digest('hex')}`;
  assert.equal(guests(chatId), false);

  writePersonalChannelChoice('feishu', { companionBotId: 'buddy-a' }, ownerRoot);
  writeImChatSettings('feishu', settingsKey('buddy-a'), chatId, { members: true }, null, ownerRoot);
  assert.equal(guests(chatId), true);
  assert.equal(guests('oc_other'), false);

  writeImChatSettings('feishu', settingsKey('buddy-a'), chatId, { members: false }, null, ownerRoot);
  assert.equal(guests(chatId), false);

  writeImChatSettings('feishu', settingsKey('buddy-a'), chatId, { members: true }, null, ownerRoot);
  writePersonalChannelChoice('feishu', { companionBotId: 'buddy-b' }, ownerRoot);
  assert.equal(guests(chatId), false);
  writeImChatSettings('feishu', settingsKey('buddy-b'), chatId, { members: true }, null, ownerRoot);
  assert.equal(guests(chatId), true);

  writePersonalChannelChoice('feishu', { companionBotId: null }, ownerRoot);
  assert.equal(guests(chatId), false);
});

test('an automation message leaves only through a started connection of the same account and writer', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-feishu-notify-'));
  const ownerId = 'synthetic-feishu-notify-owner';
  const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 42)) });
  const state = { current: true, writable: true };
  const sent = [];
  const runtime = createHostFeishu({
    profileDir: profile, ownerRoot: path.join(profile, 'owners', dataOwnerStorageKey(ownerId)), ownerId, credentials,
    isCurrent: () => state.current,
    assertWritable() { if (!state.writable) throw new Error('synthetic hold'); },
    media: {}, files: {}, attach: () => ({ async drain() {}, unregister() {} }),
    createIm: () => ({
      async init() {}, async pause() {}, async dispose() {},
      getStatus: () => ({ kind: 'connected', appId: 'cli_0000000000000001' }),
      getOwnerOpenId: () => 'ou_owner', getBotAppId: () => 'cli_0000000000000001',
      async sendMarkdownText(openId, text) { sent.push([openId, text]); },
    }),
  });
  t.after(async () => { state.current = state.writable = true; await runtime.close(); await fs.rm(profile, { recursive: true, force: true }); });
  let callerCurrent = true;
  const port = runtime.notifications(() => { if (!callerCurrent) throw new Error('caller retired'); });
  await assert.rejects(port.sendToOwner('ou_owner', 'too early'), /IM_NOT_READY/);
  runtime.start();
  await port.whenReady();
  assert.equal(port.ownerOpenId(), 'ou_owner');
  const order = [];
  await port.sendToOwner('ou_owner', 'report', async () => { order.push('beforeSend'); });
  assert.deepEqual(order, ['beforeSend']);
  state.writable = false;
  let heldBeforeSendCalled = false;
  await assert.rejects(port.sendToOwner('ou_owner', 'held', async () => { heldBeforeSendCalled = true; }), /synthetic hold/);
  assert.equal(heldBeforeSendCalled, false);
  state.writable = true; state.current = false;
  await assert.rejects(port.sendToOwner('ou_owner', 'other account'), /Account changed/);
  state.current = true; callerCurrent = false;
  await assert.rejects(port.sendToOwner('ou_owner', 'stale'), /caller retired/);
  assert.throws(() => port.ownerOpenId(), /caller retired/);
  await runtime.pause();
  callerCurrent = true;
  await assert.rejects(port.sendToOwner('ou_owner', 'paused'), /IM_NOT_READY/);
  assert.deepEqual(sent, [['ou_owner', 'report']]);
});
