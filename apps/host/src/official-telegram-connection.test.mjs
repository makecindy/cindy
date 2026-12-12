import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import {
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_PROVIDER_TELEGRAM,
  makePong, makeProviderBindState, makeProviderBindUpdate, makeWelcome, parseHookMessage, serializeHookMessage,
} from '../../../packages/slack-hook-protocol/src/index.ts';
import { readAuthEndpoints } from './auth/endpoints.mjs';
import { createHostOfficialTelegramConnection } from './official-telegram-connection.ts';
import { createSlackHookStore } from '../../desktop/src/main/hook-control/store.ts';

const CANARY = 'synthetic_telegram_one_time_canary'.padEnd(43, '_');
const LINK = 'https://t.me/cindy_fixture_bot?start=' + CANARY;
const CURRENT = {
  provider: 'telegram', replyTo: null, state: 'none', attemptId: null, bindingId: null,
  principalId: null, principalName: null, scopeId: null, scopeName: null,
  connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: [],
};

async function flushRelayFrames(socket) {
  const received = once(socket, 'pong');
  socket.ping();
  await received;
}

async function hookRelay(t, options = {}) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy-host-official-telegram-'));
  let upgrades = 0;
  let refreshes = 0;
  let currentOwner = true;
  const relay = new WebSocketServer({
    host: '127.0.0.1', port: 0,
    verifyClient(_info, accept) { accept(++upgrades > (options.unauthorizedUpgrades ?? 0), 401); },
  });
  const listening = once(relay, 'listening');
  const accountFingerprint = 'host-fixture-account';
  const lease = options.admission ? {
    current: !options.admissionLostBeforeStart,
    assertCurrent() { if (!this.current) throw Object.assign(new Error('Writer admission lost'), { code: 'WRITER_ADMISSION_LOST' }); },
  } : undefined;
  const settingsFile = path.join(root, options.explicitSettings ? 'slack-hook.json' : 'official-hook-settings.json');
  if (options.legacySettings) await writeFile(settingsFile, options.legacySettings);
  if (options.enabled) {
    createSlackHookStore({
      filePath: settingsFile, defaultUrl: () => '',
      getAccountFingerprint: () => accountFingerprint, log: { warn() {} },
    }).setProviderEnabled('telegram', true);
  }
  const frames = [];
  let hellos = 0;
  const initialState = Promise.withResolvers();
  const send = (socket, frame) => {
    const payload = serializeHookMessage(frame);
    assert.equal(parseHookMessage(payload).ok, true, 'the fixture produces a valid provider frame');
    socket.send(payload);
  };
  let acknowledgeCancel;
  const cancelled = new Promise(resolve => { acknowledgeCancel = resolve; });
  relay.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer synthetic-cindy-hook-account');
    socket.on('message', data => {
      const parsed = parseHookMessage(data.toString());
      assert.equal(parsed.ok, true);
      const frame = parsed.message;
      frames.push(frame);
      if (frame.type === 'hello') {
        assert.equal(frame.payload.deviceId, 'fixture-cloud-host');
        if (options.rejectIdentity) {
          socket.close(4001, CANARY);
          return;
        }
        hellos += 1;
        if (hellos === options.revokeAdmissionBeforeWelcomeOnHello) lease.current = false;
        send(socket, makeWelcome({ serverName: 'Fixture hook', features: [
          HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
          HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_PROVIDER_TELEGRAM,
        ] }));
        send(socket, makeProviderBindState(options.binding ?? CURRENT));
        relay.emit('fixture-welcomed', socket);
        initialState.resolve(socket);
      }
      if (frame.type === 'provider.bind.start') {
        if (options.retireOwnerOnBindStart) currentOwner = false;
        if (options.revokeAdmissionOnBindStart) lease.current = false;
        if (options.revokeAdmissionOnReplacement) lease.current = false;
        if (options.standbyOnBindStart) {
          socket.close(4000, 'device already connected');
          return;
        }
        send(socket, makeProviderBindUpdate({
          ...CURRENT,
          replyTo: frame.payload.requestId,
          state: options.replacement ? 'awaiting_confirmation' : 'pending',
          attemptId: 'fixture-attempt',
          connectUrl: options.replacement ? null : LINK,
          expiresAt: Date.now() + (options.bindExpiresInMs ?? 60_000),
          actions: options.replacement ? ['cancel'] : ['cancel', 'open_connect_url'],
        }));
      }
      if (frame.type === 'provider.bind.cancel') acknowledgeCancel(frame.payload.attemptId);
    });
  });
  await listening;
  const inboxFiles = [];
  const host = createHostOfficialTelegramConnection({
    onOfficialSettingsFile: (ownerRoot, file, fp, admitted) => inboxFiles.push({ ownerRoot, file, fp, admitted }),
    accountFingerprint,
    ownerRoot: root,
    isCurrent: () => currentOwner,
    assertWritable() {},
    getTelegramUrl: () => 'ws://127.0.0.1:' + relay.address().port,
    getAuthToken: async () => 'synthetic-cindy-hook-account',
    refreshAuthToken: async () => ++refreshes > 1 && options.refreshRecovers === true,
    deviceInfo: () => ({ deviceId: 'fixture-cloud-host', deviceName: 'Fixture device' }),
    agents: ['codex'],
    ...(lease && { admission: lease }),
    ...(options.explicitSettings && { settingsFile }),
    ...(options.dispatcher && { assemble: () => ({ dispatcher: options.dispatcher }) }),
  });
  t.after(async () => {
    host.close();
    for (const socket of relay.clients) socket.terminate();
    await new Promise(resolve => relay.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const expectedFile = path.join(root, lease ? 'slack-hook.json' : 'official-hook-settings.json');
  assert.equal(inboxFiles[0].ownerRoot, root);
  assert.equal(inboxFiles[0].file, options.explicitSettings ? settingsFile : expectedFile);
  assert.equal(inboxFiles[0].fp, accountFingerprint);
  assert.equal(inboxFiles[0].admitted(), !lease && !options.explicitSettings);
  host.start();
  if (options.closeOnStart) host.close();
  await host.preparation?.();
  return { host, lease, root, frames, cancelled, relay, send, initialState: initialState.promise, settingsFile,
    refreshes: () => refreshes, upgrades: () => upgrades };
}

test('expired official Telegram link closes the connection and stays disabled after restart', { timeout: 5_000 }, async t => {
  const { host, root, relay, upgrades } = await hookRelay(t, { bindExpiresInMs: 80 });
  await host.control('official-connect');
  const store = createSlackHookStore({
    filePath: path.join(root, 'official-hook-settings.json'), defaultUrl: () => '',
    getAccountFingerprint: () => 'host-fixture-account', log: { warn() {} },
  });
  for (let i = 0; i < 100 && store.get().telegramEnabled; i++) await delay(10);
  assert.equal(store.get().telegramEnabled, false);
  for (let i = 0; i < 100 && relay.clients.size; i++) await delay(10);
  assert.equal(relay.clients.size, 0);
  const beforeRestart = upgrades();
  host.close();
  const restarted = createHostOfficialTelegramConnection({
    ownerRoot: root, accountFingerprint: 'host-fixture-account', isCurrent: () => true,
    assertWritable() {}, getTelegramUrl: () => 'ws://127.0.0.1:' + relay.address().port,
    getAuthToken: async () => 'synthetic-cindy-hook-account', refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'fixture-cloud-host', deviceName: 'Fixture device' }), agents: ['codex'],
  });
  t.after(() => restarted.close());
  restarted.start();
  // real-wait: observe that the restarted loopback connection does not open.
  await delay(100);
  assert.equal(upgrades(), beforeRestart);
});

test('account change during official Telegram connect clears the pending enabled state', { timeout: 5_000 }, async t => {
  const { host, root } = await hookRelay(t, { retireOwnerOnBindStart: true });
  await assert.rejects(host.control('official-connect'), /Account changed/);
  const store = createSlackHookStore({
    filePath: path.join(root, 'official-hook-settings.json'), defaultUrl: () => '',
    getAccountFingerprint: () => 'host-fixture-account', log: { warn() {} },
  });
  assert.equal(store.get().telegramEnabled, false);
});

test('a Host whose writer admission is already lost does not connect official channels on start', { timeout: 5_000 }, async t => {
  const { upgrades } = await hookRelay(t, {
    admission: true, enabled: true, explicitSettings: true, admissionLostBeforeStart: true,
  });
  // real-wait: an absent loopback connection has no event to await.
  await delay(100);
  assert.equal(upgrades(), 0);
});

test('a resumed Host whose writer admission was lost does not reconnect official channels', { timeout: 5_000 }, async t => {
  const { host, upgrades, lease } = await hookRelay(t, { admission: true, enabled: true, explicitSettings: true });
  // real-wait: the loopback relay accepts the first connection asynchronously.
  for (let i = 0; i < 100 && upgrades() === 0; i++) await delay(10);
  assert.equal(upgrades(), 1);
  await host.pause();
  lease.current = false;
  host.start();
  // real-wait: an absent loopback connection has no event to await.
  await delay(100);
  assert.equal(upgrades(), 1);
});

test('closing during preparation keeps legacy settings unchanged and prevents restart', { timeout: 5_000 }, async t => {
  const legacySettings = '{"enabled":true}\n';
  const { host, settingsFile, upgrades } = await hookRelay(t, {
    admission: true, explicitSettings: true, legacySettings, closeOnStart: true,
  });
  host.start();
  await host.preparation();
  assert.equal(await readFile(settingsFile, 'utf8'), legacySettings);
  assert.throws(() => host.officialSettings(), /Official IM connection is closed/);
  assert.equal(host.status().status, 'disabled');
  assert.equal(upgrades(), 0);
});

test('an official connection drops late binding updates and refuses writes through a retained store after lease loss', { timeout: 5_000 }, async t => {
  const binding = {
    ...CURRENT, state: 'confirmed', bindingId: 'current-binding', principalId: 'fixture-user',
    scopeId: 'fixture-scope', scopeName: 'cindy_fixture_bot', actions: ['revoke'],
  };
  const { host, lease, settingsFile, initialState, send } = await hookRelay(t, {
    admission: true, explicitSettings: true, enabled: true, binding,
  });
  const socket = await initialState;
  await flushRelayFrames(socket);
  const { store, manager } = host.officialSettings();
  assert.equal(store.get().telegramBindingCache.bindingId, binding.bindingId);
  const before = await readFile(settingsFile, 'utf8');
  lease.current = false;
  send(socket, makeProviderBindUpdate({ ...binding, bindingId: 'late-binding' }));
  await flushRelayFrames(socket);
  assert.equal(manager.snapshot().telegram.binding.bindingId, binding.bindingId);
  assert.throws(() => store.setProviderEnabled('telegram', false), { code: 'WRITER_ADMISSION_LOST' });
  assert.equal(await readFile(settingsFile, 'utf8'), before);
});

test('a reconnect welcomed after the writer admission was lost stays disconnected and flushes no buffered results', { timeout: 8_000 }, async t => {
  const connectedSends = [];
  const dispatcher = {
    onConnected(connectionId, sendBuffered) { connectedSends.push(connectionId); sendBuffered(makePong()); },
    onDisconnected() {},
    activateAccount() {},
    async deactivateAccount() {},
    dispose() {},
    setEmojiReactionsMode() {},
    settleAckReactions() {},
    onMessageOpResult() {},
  };
  const { host, relay, frames, initialState } = await hookRelay(t, {
    admission: true, explicitSettings: true, enabled: true, dispatcher, revokeAdmissionBeforeWelcomeOnHello: 2,
    binding: {
      ...CURRENT, state: 'confirmed', bindingId: 'current-binding', principalId: 'fixture-user',
      scopeId: 'fixture-scope', scopeName: 'cindy_fixture_bot', actions: ['revoke'],
    },
  });
  const first = await initialState;
  await flushRelayFrames(first);
  assert.deepEqual(connectedSends, ['slack:host-fixture-account:telegram']);
  assert.equal(host.status().status, 'connected');
  const reconnected = once(relay, 'fixture-welcomed');
  first.close(1012, 'fixture restart');
  const [second] = await reconnected;
  const framesAtLateWelcome = frames.length;
  await Promise.race([flushRelayFrames(second), once(second, 'close')]);
  assert.equal(frames.at(framesAtLateWelcome - 1).type, 'hello');
  assert.equal(frames.length, framesAtLateWelcome);
  assert.equal(connectedSends.length, 1);
  assert.notEqual(host.status().status, 'connected');
});

test('a disconnect wakes an official binding wait after writer admission is lost', { timeout: 5_000 }, async t => {
  const { host, frames } = await hookRelay(t, {
    admission: true, revokeAdmissionOnBindStart: true, standbyOnBindStart: true,
  });
  await assert.rejects(host.control('official-connect'), /Writer admission lost/);
  assert.equal(host.status().status, 'standby');
  assert.ok(!frames.some(frame => frame.type === 'provider.bind.cancel'));
});

test('a replacement confirmation seen after the writer admission was lost sends no cancel', { timeout: 5_000 }, async t => {
  const { host, frames } = await hookRelay(t, { admission: true, replacement: true, revokeAdmissionOnReplacement: true });
  await assert.rejects(host.control('official-connect'), /Writer admission lost/);
  // real-wait: a cancel that is never sent has no event to await.
  await delay(100);
  assert.ok(!frames.some(frame => frame.type === 'provider.bind.cancel'));
});

test('losing the writer admission during official Telegram connect leaves the shared settings as they were', { timeout: 5_000 }, async t => {
  const { host, root } = await hookRelay(t, { admission: true, revokeAdmissionOnBindStart: true });
  await assert.rejects(host.control('official-connect'), /Writer admission lost/);
  const store = createSlackHookStore({
    filePath: path.join(root, 'slack-hook.json'), defaultUrl: () => '',
    getAccountFingerprint: () => 'host-fixture-account', log: { warn() {} },
  });
  assert.equal(store.get().telegramEnabled, true);
  assert.deepEqual(await readdir(root), ['slack-hook.json']);
});

test('an official Telegram authorization link is returned only by its local connect operation', { timeout: 5_000 }, async t => {
  const { host, root, cancelled } = await hookRelay(t);
  const result = await host.control('official-connect');
  assert.equal(result.link, LINK);
  assert.ok(result.expiresAt > Date.now());
  const status = await host.control('official-list');
  assert.equal(status.bindingState, 'pending');
  assert.ok(!JSON.stringify({ status, projection: host.status() }).includes(CANARY));
  for (const file of await readdir(root)) {
    assert.ok(!(await readFile(path.join(root, file), 'utf8')).includes(CANARY));
  }
  assert.deepEqual(await host.control('official-cancel'), { cancelled: true });
  assert.equal(await cancelled, 'fixture-attempt');
});

test('an official Telegram Host refuses to replace an existing confirmed binding', { timeout: 5_000 }, async t => {
  const { host, frames } = await hookRelay(t, { binding: {
    ...CURRENT, state: 'confirmed', bindingId: 'other-binding', principalId: 'other-user',
    scopeId: 'fixture-scope', scopeName: 'cindy_fixture_bot', actions: ['revoke'],
  } });
  await assert.rejects(host.control('official-connect'), /already has a binding/);
  assert.equal((await host.control('official-list')).bindingId, 'other-binding');
  assert.ok(!frames.some(frame => frame.type === 'provider.bind.start' || frame.type === 'provider.bind.revoke'));
});

test('replacement confirmation cancels only the new official Telegram attempt', { timeout: 5_000 }, async t => {
  const { host, frames, cancelled } = await hookRelay(t, { replacement: true });
  await assert.rejects(host.control('official-connect'), /requested replacement confirmation/);
  assert.equal(await cancelled, 'fixture-attempt');
  assert.ok(!frames.some(frame => frame.type === 'provider.bind.revoke'));
});

test('the Host reads the regional official hook endpoint and refuses a plaintext override', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-host-hook-manifest-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const writeManifest = (file, telegramHookWsUrl, discordHookWsUrl) => writeFile(path.join(root, file), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', telegramHookWsUrl, discordHookWsUrl,
  }));
  await Promise.all([
    writeManifest('endpoint.json', 'wss://cn-hook.invalid', 'wss://cn-hook.invalid/discord'),
    writeManifest('endpoint.global.json', 'wss://global-hook.invalid/telegram', 'wss://global-hook.invalid/discord'),
  ]);
  assert.equal(readAuthEndpoints('cn', root).telegramHookWsUrl, 'wss://cn-hook.invalid/');
  assert.equal(readAuthEndpoints('global', root).telegramHookWsUrl, 'wss://global-hook.invalid/telegram');
  assert.equal(readAuthEndpoints('cn', root).discordHookWsUrl, 'wss://cn-hook.invalid/discord');
  assert.equal(readAuthEndpoints('global', root).discordHookWsUrl, 'wss://global-hook.invalid/discord');
  await writeManifest('endpoint.json', 'ws://127.0.0.1/telegram', 'ws://127.0.0.1/discord');
  assert.equal(readAuthEndpoints('cn', root).telegramHookWsUrl, undefined);
  assert.equal(readAuthEndpoints('cn', root).discordHookWsUrl, undefined);
});

test('hello identity rejection retains the stage and code without the close reason', { timeout: 5_000 }, async t => {
  const { host, frames } = await hookRelay(t, { rejectIdentity: true });
  await assert.rejects(host.control('official-connect'), /connection was rejected/);
  const status = await host.control('official-list');
  assert.deepEqual(status.rejection, { stage: 'hello', code: 4001 });
  assert.ok(!JSON.stringify(status).includes(CANARY));
  assert.equal(frames.filter(frame => frame.type === 'hello').length, 1);
});

test('an enabled Host retries a temporary refresh failure and allows an explicit reconnect', { timeout: 8_000 }, async t => {
  const binding = {
    ...CURRENT, state: 'confirmed', bindingId: 'saved-binding', principalId: 'fixture-user',
    scopeId: 'fixture-scope', scopeName: 'cindy_fixture_bot', actions: ['revoke'],
  };
  const { host, relay, refreshes } = await hookRelay(t, {
    enabled: true, unauthorizedUpgrades: 2, refreshRecovers: true, binding,
  });
  const waitFor = async predicate => {
    for (let i = 0; i < 160; i++) {
      const status = await host.control('official-list');
      if (predicate(status)) return status;
      await delay(20);
    }
    assert.fail('Official Telegram did not reach the expected status');
  };
  const connected = status => status.status === 'connected' && status.bindingId === binding.bindingId;
  const first = await waitFor(status => connected(status) || status.rejection);
  assert.equal(first.rejection, undefined);
  assert.equal(refreshes(), 2);
  for (const socket of relay.clients) socket.close(4001, CANARY);
  const rejected = await waitFor(status => status.rejection);
  assert.deepEqual(rejected.rejection, { stage: 'hello', code: 4001 });
  await host.control('official-online');
  const final = await waitFor(connected);
  assert.equal(final.rejection, undefined);
});
