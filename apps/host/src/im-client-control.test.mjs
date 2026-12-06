import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostServer } from './server.mjs';
import { createHostTelegram } from './telegram.ts';
import { createHostDiscord } from './discord.ts';
import { createHostFeishu } from './feishu.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { createEventHub } from './events.mjs';
import { dataOwnerStorageKey } from '../../desktop/src/main/appSessionState.ts';
import { createOwnerScopedImSecretStore } from '../../desktop/src/main/im/ownerScopedSecretStore.ts';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { HOST_IM_LIST_BINDINGS, HOST_IM_STATUS_INVALIDATED } from '../../desktop/src/shared/imClientControl.ts';
import { createHostClient, startHostEventBridge } from '../../desktop/src/main/host-delegation.ts';
import { setHostClientMode } from '../../desktop/src/main/host-client-mode.ts';
import {
  configureClientImControl, createClientImBindingReader, createClientImControl, createClientImStatusRelay, registerUnsupportedClientHookControl, routePersonalImCall,
} from '../../desktop/src/main/im/clientImControl.ts';

const token = 'fixture-host-local-bearer';
const instanceId = 'fixture-im-host';
const oldOwner = Object.freeze({ dataOwnerId: 'fixture-im-owner', ownerGeneration: 7 });

async function withIngress(t, options) {
  const server = createHostServer({
    token, instanceId, readOwnerStamp: () => oldOwner, isOwnerReady: () => true,
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { client: createHostClient({ baseUrl, token, instanceId }), baseUrl, server };
}

// Unit, real loopback HTTP. A client setting action must enter the Host writer.
// Missing equivalent actions must reject before any local writer or HTTP call.
test('client personal transport actions use the Host once, and embedded or desktop-only channels stay local', async t => {
  const calls = [];
  const telegram = { status: { kind: 'connected', appId: '123' }, botUsername: 'fixtureBot' };
  const feishu = { status: { kind: 'connected' }, appId: 'cli_fixture', verdict: 'pending' };
  const discord = { status: { kind: 'connected' }, appId: '456' };
  const record = (provider, result) => body => {
    calls.push([provider, body.action]);
    return result;
  };
  const { client } = await withIngress(t, {
    telegramControl: record('telegram', telegram),
    feishuControl: record('feishu', feishu),
    discordControl: record('discord', discord),
  });
  configureClientImControl(createClientImControl(client, () => oldOwner));
  t.after(() => { configureClientImControl(undefined); setHostClientMode(false); });
  const localCalls = [];
  const call = (channel, payload) => routePersonalImCall(channel, () => { localCalls.push(channel); return 'embedded'; })(payload);
  const credentials = { token: '123:fixture', ownerUserId: '456' };
  setHostClientMode(false);
  assert.equal(call('telegramBot:set-config', credentials), 'embedded');
  setHostClientMode(true);
  assert.equal((await call('telegramBot:set-config', credentials)).status.kind, 'connected');
  await call('telegramBot:set-online', { online: false });
  await call('telegramBot:set-online', { online: true });
  await call('telegramBot:disconnect');
  assert.deepEqual(await call('feishuBot:save', { appId: 'cli_fixture', appSecret: 'fixture', service: 'feishu' }), { verdict: 'pending' });
  await call('feishuBot:reconnect');
  await call('feishuBot:clear');
  await call('discordBot:set-config', credentials);
  await call('discordBot:reconnect');
  await call('discordBot:set-channel-access', { channels: [] });
  await call('discordBot:disconnect');
  await assert.rejects(async () => call('feishuBot:registration-begin', {}), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(async () => call('telegramBot:set-persona', {}), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(async () => call('telegramBot:set-online', { online: 'false' }), { code: 'INVALID_PARAMS' });
  for (const channel of ['wecomBot:set-config', 'dingtalkBot:save', 'wechatBot:authorize']) {
    assert.equal(call(channel, {}), 'embedded');
  }
  assert.deepEqual(localCalls, ['telegramBot:set-config', 'wecomBot:set-config', 'dingtalkBot:save', 'wechatBot:authorize']);
  assert.deepEqual(calls, [
    ['telegram', 'connect'], ['telegram', 'offline'], ['telegram', 'online'], ['telegram', 'remove'],
    ['feishu', 'connect'], ['feishu', 'reconnect'], ['feishu', 'remove'],
    ['discord', 'connect'], ['discord', 'reconnect'], ['discord', 'set-channel-access'], ['discord', 'remove'],
  ]);
});

// Unit, real loopback HTTP. A previous owner generation or profile hold must
// prevent dispatch to the transport writer, even on a trusted bearer request.
test('IM settings reject stale owners and hold before writer dispatch and cannot start via a web origin', async t => {
  let hostOwner = oldOwner;
  let held = false;
  const calls = [];
  const { client, baseUrl } = await withIngress(t, {
    readOwnerStamp: () => hostOwner,
    profileHold: () => held ? 'fixture hold' : null,
    telegramControl: input => {
      calls.push(input.action);
      return { status: { kind: 'connected', appId: '123' } };
    },
  });
  const run = createClientImControl(client, () => oldOwner);
  held = true;
  await assert.rejects(() => run('telegram', 'telegramBot:set-online', { online: true }), { code: 'PRECONDITION_FAILED' });
  held = false;
  hostOwner = { ...oldOwner, ownerGeneration: oldOwner.ownerGeneration + 1 };
  await assert.rejects(() => run('telegram', 'telegramBot:set-config', { token: '123:fixture' }), { code: 'OWNER_CHANGED' });
  assert.deepEqual(calls, []);
  const blocked = await fetch(`${baseUrl}/control/im-client/telegram`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, origin: baseUrl },
    body: JSON.stringify({ action: 'online', owner: hostOwner }),
  });
  assert.equal(blocked.status, 403);
  assert.deepEqual(calls, []);
});

// Unit, real loopback HTTP. Even a read with a valid ingress owner must
// discard the result if the owner changes while awaiting the transport.
test('a Host binding snapshot is read-only and fenced against owner changes', async t => {
  let owner = oldOwner;
  let failRead = false;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const row = { channel: 'wecom', botContextId: 'fixture-bot', userId: 'fixture-person',
    scopeKey: '', targetSessionId: 'fixture-task', attachedAt: 1, attachedViaCardMessageId: null };
  const { client } = await withIngress(t, {
    profileHold: () => 'fixture hold',
    async telegramControl(input, scope) {
      assert.equal(scope.nativeClient, true);
      assert.equal(input.action, HOST_IM_LIST_BINDINGS);
      if (failRead) {
        failRead = false;
        throw createIpcError('PRECONDITION_FAILED', 'Fixture transient failure');
      }
      entered.resolve();
      await release.promise;
      return [row];
    },
  });
  const read = createClientImBindingReader(client, () => owner);
  const pending = assert.rejects(read(), { code: 'OWNER_CHANGED' });
  await entered.promise;
  owner = { ...oldOwner, ownerGeneration: oldOwner.ownerGeneration + 1 };
  release.resolve();
  await pending;
  owner = oldOwner;
  failRead = true;
  assert.deepEqual(await read(), [row]);
});

test('an IM status in flight returns owner change instead of a previous account status', async t => {
  let hostOwner = oldOwner;
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const { client } = await withIngress(t, {
    readOwnerStamp: () => hostOwner,
    async telegramControl() {
      entered.resolve();
      await unblock.promise;
      return { status: { kind: 'connected', appId: '123' } };
    },
  });
  const run = createClientImControl(client, () => oldOwner);
  const status = run('telegram', 'telegramBot:get-status');
  const failure = assert.rejects(status, { code: 'OWNER_CHANGED' });
  await entered.promise;
  hostOwner = { dataOwnerId: 'another-fixture-owner', ownerGeneration: 8 };
  unblock.resolve();
  await failure;
});

// Integration. A 401 after entering hold used to require restoring already
// overwritten secrets. Exercise the Host transport and the actual owner vault.
test('Telegram keeps the saved pair when a replacement handshake crosses hold', { timeout: 5000 }, async t => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-im-client-replace-'));
  const ownerStorageKey = () => dataOwnerStorageKey(oldOwner.dataOwnerId);
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 23)),
  });
  const { secrets, revision } = createOwnerScopedImSecretStore({
    ...credentials, ownerStorageKey, userDataDir: () => profileDir, isAvailable: () => true,
  });
  const saved = { token: '123456:fixture_saved', ownerUserId: '45678' };
  const next = { token: '876543:fixture_replacement', ownerUserId: '56789' };
  let rejectCredentialWrite = false;
  const encrypt = credentials.encrypt;
  credentials.encrypt = value => {
    if (rejectCredentialWrite && value === next.token) {
      rejectCredentialWrite = false;
      throw new Error('Fixture credential write failure');
    }
    return encrypt(value);
  };
  const polls = new Map();
  let hold = false;
  let holdGeneration = 0;
  let nextAccepted = false;
  let nextProbe;
  const telegram = createHostTelegram({
    profileDir, credentials, ownerId: oldOwner.dataOwnerId, isCurrent: () => true,
    assertWritable() { if (hold) throw createIpcError('PRECONDITION_FAILED', 'Fixture hold'); },
    attach: () => ({ async drain() {}, unregister() {} }),
    async fetch(input, init) {
      const [, bot, method] = new URL(String(input)).pathname.split('/');
      if (method === 'getUpdates') return new Promise((_, reject) => {
        if (init.signal.aborted) return reject(init.signal.reason);
        polls.set(bot, (polls.get(bot) ?? 0) + 1);
        init.signal.addEventListener('abort', () => {
          polls.set(bot, polls.get(bot) - 1);
          reject(init.signal.reason);
        }, { once: true });
      });
      if (bot === 'bot' + next.token && method === 'getMe') {
        nextProbe.entered.resolve();
        await nextProbe.release.promise;
        if (!nextAccepted) return Response.json({ ok: false, error_code: 401 }, { status: 401 });
      }
      return Response.json({ ok: true, result: method === 'getWebhookInfo' ? { url: '' } :
        method === 'getMe' ? { id: 123456, username: 'fixtureBot', is_bot: true } : true });
    },
  });
  t.after(async () => {
    hold = false;
    nextProbe?.release.resolve();
    await telegram.close();
    await rm(profileDir, { recursive: true, force: true });
  });
  const { client } = await withIngress(t, {
    profileHold: () => hold ? 'Fixture hold' : null, profileHoldGeneration: () => holdGeneration,
    telegramControl: telegram.control,
  });
  telegram.start();
  const run = createClientImControl(client, () => oldOwner);
  const replace = value => run('telegram', 'telegramBot:set-config', value);
  nextProbe = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const firstAttempt = assert.rejects(replace(next), { code: 'PRECONDITION_FAILED' });
  await nextProbe.entered.promise;
  holdGeneration++;
  nextProbe.release.resolve();
  await firstAttempt;
  assert.equal((await run('telegram', 'telegramBot:get-status')).status.kind, 'idle');
  assert.equal(secrets.read('telegram-bot-token'), null);
  assert.equal((await replace(saved)).status.kind, 'connected');
  const keys = ['telegram-bot-token', 'telegram-owner-user-id', 'telegram-bot-offline'];
  const savedRevisions = keys.map(revision);
  const assertSaved = () => {
    assert.equal(secrets.read('telegram-bot-token'), saved.token);
    assert.equal(secrets.read('telegram-owner-user-id'), saved.ownerUserId);
    assert.deepEqual(keys.map(revision), savedRevisions);
  };
  assert.equal((await run('telegram', 'telegramBot:get-status')).ownerUserId, saved.ownerUserId);
  const cli = await client.request('/control/telegram', { action: 'list', nativeClient: true });
  assert.equal(Object.hasOwn(cli, 'ownerUserId'), false);
  for (const valid of [false, true]) {
    nextAccepted = valid;
    nextProbe = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const rejected = assert.rejects(replace(next), { code: 'PRECONDITION_FAILED' });
    await nextProbe.entered.promise;
    assertSaved();
    hold = true;
    holdGeneration++;
    const paused = valid ? Promise.resolve() : telegram.pause();
    if (valid) hold = false; // Same owner and currently writable, but this request's epoch expired.
    nextProbe.release.resolve();
    await rejected;
    await paused;
    assertSaved();
    hold = false;
    telegram.start();
  }
  nextProbe.release.resolve();
  assert.equal(polls.get('bot' + saved.token), 1);
  rejectCredentialWrite = true;
  const failed = await replace(next);
  assert.equal(failed.saveErrorStatus.code, 'secret-unavailable');
  assert.equal(failed.status.kind, 'connected', 'the saved bot stays connected when only the candidate save fails');
  assert.equal(secrets.read(keys[0]), saved.token);
  assert.equal(secrets.read(keys[1]), saved.ownerUserId);
  assert.equal(polls.get('bot' + saved.token), 1, 'the original Telegram receiver must stay active after a failed save');
  assert.equal(polls.get('bot' + next.token) ?? 0, 0);
  assert.equal((await replace(next)).status.kind, 'connected');
  assert.equal(secrets.read('telegram-bot-token'), next.token);
  assert.equal(secrets.read('telegram-owner-user-id'), next.ownerUserId);
});

// Integration. Seed the owner vault, then leave a candidate login blocked on
// Discord REST until Host has entered hold and begun pausing the transport.
test('Discord rejects a held credential replacement without touching the saved pair', { timeout: 5000 }, async t => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-im-discord-replace-'));
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 24)),
  });
  const { secrets, revision } = createOwnerScopedImSecretStore({
    ...credentials, userDataDir: () => profileDir, ownerStorageKey: () => dataOwnerStorageKey(oldOwner.dataOwnerId),
    isAvailable: () => true,
  });
  const keys = ['discord-bot-token', 'discord-owner-user-id'];
  const saved = { token: 'fixture.old.token', ownerUserId: '123456789012345678' };
  const candidate = { token: 'fixture.next.token', ownerUserId: '223456789012345678' };
  assert.equal(secrets.write(keys[0], saved.token), true);
  assert.equal(secrets.write(keys[1], saved.ownerUserId), true);
  const original = keys.map(revision);
  const startup = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  let generation = 0;
  const discord = createHostDiscord({
    profileDir, ownerRoot: profileDir, ownerId: oldOwner.dataOwnerId, credentials,
    isCurrent: () => true,
    assertWritable() { if (held) throw createIpcError('PRECONDITION_FAILED', 'Fixture hold'); },
    async makeRequest(_url, init) {
      if (new Headers(init.headers).get('authorization') === 'Bot ' + candidate.token) {
        entered.resolve();
        await release.promise;
      }
      return Response.json({ message: 'Fixture 401' }, { status: 401 });
    },
    attach(im) {
      const unregister = im.onStatusChange(status => { if (status.kind === 'error') startup.resolve(); });
      return { async drain() {}, unregister };
    },
  });
  t.after(async () => {
    release.resolve();
    held = false;
    await discord.close();
    await rm(profileDir, { recursive: true, force: true });
  });
  const { client } = await withIngress(t, {
    profileHold: () => held ? 'Fixture hold' : null, profileHoldGeneration: () => generation,
    discordControl: discord.control,
  });
  discord.start();
  await startup.promise;
  const invoke = createClientImControl(client, () => oldOwner);
  const refused = assert.rejects(invoke('discord', 'discordBot:set-config', candidate), { code: 'PRECONDITION_FAILED' });
  await entered.promise;
  held = true;
  generation++;
  const paused = discord.pause();
  release.resolve();
  await refused;
  await paused;
  assert.deepEqual(keys.map(key => secrets.read(key)), [saved.token, saved.ownerUserId]);
  assert.deepEqual(keys.map(revision), original);
});

// Unit, real HTTP. The headers begin a request whose body finishes only after
// a complete hold cycle. The writer must not see that old request.
test('an IM write cannot enter after a hold during request body arrival', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  let generation = 0;
  let writes = 0;
  const { baseUrl } = await withIngress(t, {
    readOwnerStamp: () => { entered.resolve(); return oldOwner; },
    profileHoldGeneration: () => generation,
    telegramControl: () => { writes++; return { status: { kind: 'idle' } }; },
  });
  const body = JSON.stringify({ action: 'offline', owner: oldOwner });
  const response = Promise.withResolvers();
  const outgoing = request(baseUrl + '/control/im-client/telegram', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, async res => {
    let raw = '';
    for await (const chunk of res) raw += chunk;
    response.resolve({ status: res.statusCode, body: JSON.parse(raw) });
  });
  t.after(() => outgoing.destroy());
  outgoing.on('error', response.reject);
  outgoing.flushHeaders();
  await entered.promise;
  generation++;
  outgoing.end(body);
  assert.deepEqual(await response.promise, { status: 409, body: { error: 'PRECONDITION_FAILED' } });
  assert.equal(writes, 0);
});

test('in-flight IM settings distinguish unavailable runtime from changed owner', { timeout: 5000 }, async t => {
  for (const boundary of ['write', 'read-result', 'read-error']) {
    for (const change of ['pause', 'not-ready', 'owner-generation']) {
      await t.test(boundary + ': ' + change, async t => {
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        let owner = oldOwner;
        let ready = true;
        let writes = 0;
        const { client, server } = await withIngress(t, {
          readOwnerStamp: () => owner,
          isOwnerReady: () => ready,
          telegramControl: async (_body, { assertWritable }) => {
            entered.resolve();
            await release.promise;
            if (boundary === 'write') { assertWritable(); writes++; }
            if (boundary === 'read-error') throw createIpcError('INVALID_PARAMS', 'Fixture transport failure');
            return { status: { kind: 'idle' } };
          },
        });
        const invoke = createClientImControl(client, () => oldOwner);
        const result = boundary === 'write' ? invoke('telegram', 'telegramBot:set-online', { online: false })
          : invoke('telegram', 'telegramBot:get-status');
        const failure = assert.rejects(result, { code: change === 'owner-generation' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED' });
        await entered.promise;
        const drained = change === 'pause' ? server.pauseOwnerRequests() : undefined;
        if (change === 'not-ready') ready = false;
        if (change === 'owner-generation') owner = { ...oldOwner, ownerGeneration: oldOwner.ownerGeneration + 1 };
        release.resolve();
        await failure;
        await drained;
        assert.equal(writes, 0);
      });
    }
  }
});

// Integration. Use a Feishu transport double to move pending → connected.
// The production Host publishes an invalidation and Main re-reads over HTTP.
test('an attached settings window receives the late Feishu status and drops stale or private invalidations', { timeout: 5000 }, async t => {
  const events = createEventHub();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-im-client-status-'));
  let nextStatus = Promise.withResolvers();
  const sent = [];
  let windowOwner = oldOwner;
  let transportStatus = { kind: 'idle' };
  let recipientOpenId = null;
  let readCount = 0;
  let statusListener;
  const feishu = createHostFeishu({
    profileDir, ownerId: oldOwner.dataOwnerId, isCurrent: () => true, assertWritable() {},
    credentials: { encrypt: s => s, decrypt: s => s },
    attach: () => ({ async drain() {}, unregister() {} }),
    onStatusInvalidated() {
      events.publish({ type: 'plugin_push', channel: HOST_IM_STATUS_INVALIDATED,
        ownerStamp: oldOwner, payload: { provider: 'feishu' } });
    },
    createIm() {
      return {
        async init() {}, async pause() {}, async dispose() {},
        async saveCredentials() { transportStatus = { kind: 'connecting' }; return { verdict: 'pending' }; },
        getStatus: () => transportStatus, getOwnerOpenId: () => recipientOpenId,
        onSettingsStateChange(listener) { statusListener = listener; return () => { statusListener = undefined; }; },
      };
    },
  });
  t.after(async () => { await feishu.close(); await rm(profileDir, { recursive: true, force: true }); });
  const { client, baseUrl } = await withIngress(t, {
    events,
    feishuControl(body, scope) {
      if (body.action === 'list' && ++readCount === 1) {
        throw createIpcError('PRECONDITION_FAILED', 'Fixture transient failure');
      }
      return feishu.control(body, scope);
    },
  });
  const run = createClientImControl(client, () => windowOwner);
  const relay = createClientImStatusRelay(run, () => windowOwner, (channel, state) => {
    sent.push([channel, state]);
    nextStatus.resolve();
  });
  const ready = Promise.withResolvers();
  const stop = startHostEventBridge({ baseUrl, token, instanceId, broadcast() {},
    onConnectionState: state => { if (state.status === 'connected') ready.resolve(); },
    onPluginPush: (channel, payload, stamp) => { if (channel === HOST_IM_STATUS_INVALIDATED) relay(payload, stamp); },
  });
  t.after(stop);
  feishu.start();
  await ready.promise;
  assert.deepEqual(await run('feishu', 'feishuBot:save', { appId: 'cli_0000000000000001', appSecret: 'fixture', service: 'feishu' }), { verdict: 'pending' });
  windowOwner = null;
  relay({ provider: 'feishu' }, oldOwner);
  windowOwner = oldOwner;
  relay({ provider: 'feishu' }, { ...oldOwner, ownerGeneration: 6 });
  assert.equal(readCount, 0);
  transportStatus = { kind: 'connected' };
  statusListener?.();
  await nextStatus.promise;
  assert.deepEqual(sent, [['feishuBot:status-change', { status: 'connected', error: null, ownerOpenId: null }]]);
  assert.equal(readCount, 2);

  nextStatus = Promise.withResolvers();
  recipientOpenId = 'ou_fixture';
  statusListener?.();
  await nextStatus.promise;
  assert.deepEqual(sent.at(-1), ['feishuBot:status-change', { status: 'connected', error: null, ownerOpenId: 'ou_fixture' }]);
  assert.equal(readCount, 3);

  const abort = new AbortController();
  try {
    const runtime = events.replay({ since: null, runtime: null }).runtime;
    const res = await fetch(baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, {
      headers: { authorization: 'Bearer ' + token }, signal: abort.signal,
    });
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('"phase":"ready"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString();
    }
    assert.match(text, /host_event_hidden/);
    assert.doesNotMatch(text, /host:im-status-invalidated|fixture-im-owner/);
  } finally { abort.abort(); }
});

// Integration, real HTTP. A saved Discord bot is offline and therefore has no live guilds;
// the settings view still gets the embedded channel-list result shape.
test('an offline Discord channel list has a status and empty guilds', { timeout: 5000 }, async t => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-im-client-discord-'));
  const credentials = { encrypt: s => s, decrypt: s => s };
  const { secrets } = createOwnerScopedImSecretStore({
    ...credentials, userDataDir: () => profileDir, ownerStorageKey: () => dataOwnerStorageKey(oldOwner.dataOwnerId),
    isAvailable: () => true,
  });
  const savedOwner = '123456789012345678';
  assert.equal(secrets.write('discord-bot-token', 'fixture.invalid.token'), true);
  assert.equal(secrets.write('discord-owner-user-id', savedOwner), true);
  const offline = Promise.withResolvers();
  const discord = createHostDiscord({
    profileDir, ownerRoot: profileDir, ownerId: oldOwner.dataOwnerId,
    credentials, isCurrent: () => true, assertWritable() {},
    makeRequest: async () => new Response('{"message":"fixture invalid token"}', {
      status: 401, headers: { 'Content-Type': 'application/json' },
    }),
    attach(transport) {
      const unregister = transport.onStatusChange(status => {
        if (status.kind === 'error') offline.resolve();
      });
      return { async drain() {}, unregister };
    },
  });
  t.after(async () => { await discord.close(); await rm(profileDir, { recursive: true, force: true }); });
  discord.start();
  const { client } = await withIngress(t, { discordControl: discord.control });
  const run = createClientImControl(client, () => oldOwner);
  await offline.promise;
  assert.equal((await run('discord', 'discordBot:get-status')).ownerUserId, savedOwner);
  const result = await run('discord', 'discordBot:list-channels');
  assert.equal(result.status.kind, 'error');
  assert.deepEqual(result.guilds, []);
});

// Unit. Register the actual compatibility channels and exercise the callbacks
// that the desktop's trusted Main IPC handler invokes.
test('old official IM setup channels return the same typed refusal', () => {
  const handlers = new Map();
  registerUnsupportedClientHookControl((channel, handler) => handlers.set(channel, handler));
  for (const action of ['set-lifecycle-announcement', 'telegram-behavior-get', 'telegram-groups-list']) {
    assert.throws(() => handlers.get('maker:hook-control:' + action)?.(), { code: 'UNSUPPORTED_CAPABILITY' });
  }
});
