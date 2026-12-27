import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { IMHost } from '@cindy/im';
import type { WechatTransport } from '@cindy/wechat-ilink';
import { activeOwnerScopeKey, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createBotImConnectionAdd } from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import { addBotImConnectionRecord, listBotImConnections, readBotImConnection, removeBotImConnectionRecord, secretKeyPrefixFor, updateBotImConnectionRecord } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { readPersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { readWechatChannelSettings, writeWechatWorkingDir } from '../../../desktop/src/main/im/wechat/channelSettings.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { createWechatMediaStaging } from '../../../desktop/src/main/im/wechat/mediaStagingCore.js';
import { decodeWechatSilkToWav } from '../../../desktop/src/main/im/wechat/silkDecoder.js';
import { createImPersonalBindings } from '../assembly/im-personal.js';
import { WecomGroupNotificationCore } from '../../../desktop/src/main/wecomGroupNotificationCore.js';
import { createPersonalAdoption } from '../../../desktop/src/main/im/shared/botImPersonalAdoptionCore.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostDomesticSources, createHostPersonalSources } from './im-electron-decoupled-sources.js';

const webhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=dummy-key';
function unexpected(): never { throw new Error('unexpected operation'); }
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-sources-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'fixture', true);
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const controller = new AbortController();
  const state = {
    owner: 'fixture', lease: true, instance: true, hold: 0, paused: false, sends: 0, writes: 0, begins: 0, starts: 0,
    stops: 0, clears: 0, screen: [] as string[], events: [] as string[],
    at: (_point: string) => {}, stopped: async () => {}, authorization: Promise.resolve(), failAdd: false,
  };
  const account = {
    owner: state.owner, ownerRoot, signal: controller.signal,
    assertRetained() { if (state.owner !== this.owner || !state.lease) throw Error('lease lost'); },
    assertWritable() { if (state.paused) throw Error('paused'); },
    holdGeneration: () => state.hold,
  };
  const values = new Map<string, string>();
  const store = createOwnerScopedImSecretStore({
    userDataDir: () => root, ownerStorageKey: () => 'fixture', isAvailable: () => true,
    encrypt(value) { const id = randomUUID(); values.set(id, value); return id; },
    decrypt: id => values.get(id) ?? unexpected(), readOnlyRecovery: true,
  });
  const secrets = {
    ...store.secrets,
    write(key: string, value: string) {
      state.writes++;
      const saved = store.secrets.write(key, value);
      state.at(key);
      return saved;
    },
  };
  const change = (mode: string) => {
    if (mode === 'lease') state.lease = false;
    else if (mode === 'account') state.owner = 'successor';
    else if (mode === 'retire') controller.abort();
    else if (mode === 'hold') state.hold++;
    else unexpected();
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { cleanup, root, account, ownerRoot, state, secrets, change };
}

function domestic(t: TestContext, delivery?: 'split' | 'legacy') {
  const f = fixture();
  const { account, state, secrets } = f;
  const sql = new Database(path.join(f.ownerRoot, 'wechat.sqlite'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) });
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER, list_preview TEXT,
    list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);`);
  sql.exec(fs.readFileSync(new URL('../../../desktop/drizzle/0082_daffy_calypso.sql', import.meta.url), 'utf8'));
  const connected = Promise.withResolvers<void>();
  const host: IMHost = {
    secrets, paths: { feishuMediaDir: f.ownerRoot }, httpPostForm: unexpected,
    ipc: { handle: unexpected, throwIpcError: unexpected, broadcast(_name, payload) {
      if ((payload as { phase: string }).phase === 'connected') connected.resolve();
    } },
  };
  const transport: WechatTransport = {
    async beginAuthorization() { state.begins++; return { id: 'test', qrCodeUrl: 'https://fixture.invalid/qr', createdAt: 1 }; },
    async waitAuthorization() {
      await state.authorization;
      state.at('authorized');
      return { token: 'fixture', botId: 'wechat-id', userId: 'test', baseUrl: 'https://fixture.invalid' };
    },
    async notifyStart() { state.starts++; },
    async notifyStop() { state.stops++; },
    poll: (_, signal) => new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    sendMessage: unexpected, getTypingTicket: unexpected, setTyping: unexpected, downloadMedia: unexpected,
    uploadMedia: unexpected, sendMedia: unexpected,
  };
  const source = createHostDomesticSources({
    account, botFor: () => 'personal',
    authority: { owner: () => state.owner, profileHoldGeneration: account.holdGeneration,
      captureLease: (instance, holder) => ({ ...instance, holder, signal: account.signal, assertCurrent() {
        if (delivery && state.paused) throw Error('paused');
        if (!state.instance) throw Error('instance retired');
        account.assertRetained();
      }, ...(delivery === 'split' ? { assertDeliveryCurrent() {
        if (!state.instance) throw Error('instance retired');
        account.assertRetained();
      } } : {}) }) },
    wechat: { host, getDbClient: () => db, createTransport: () => transport, isCompatibilityDisabled: () => false,
      captureAccountGeneration: () => 1, isAccountGenerationCurrent: n => n === 1 && state.owner === account.owner },
    settings: { withLocks: (_, run) => run(), async botActive() { state.at('lookup'); return true; },
      changed() { state.events.push('changed'); state.at('published'); } },
    async fetch(url, init, check) {
      assert.equal(url, webhook);
      assert.equal(init.redirect, 'manual');
      state.at('outbound');
      check();
      state.sends++;
      state.at('sent');
      return Response.json({ errcode: 0 });
    },
    providers: { wecom: unexpected, dingtalk: unexpected, async clearPersonalChannel(_, owner, check) {
      check();
      assert.equal(owner, 'fixture');
      state.clears++;
    } },
  });
  t.after(async () => {
    try { await source.runtime.dispose(); } finally { sql.close(); f.cleanup(); }
  });
  return { ...f, ...source, connected: connected.promise, screen: async (url: string) => { state.screen.push(url); },
    active: () => sql.prepare('SELECT count(*) FROM wechat_sync_state WHERE is_active=1').pluck().get() };
}

test('all five group operations share the encrypted store and send through the captured transport', async t => {
  const { invoke, state, secrets } = domestic(t);
  assert.deepEqual(await invoke('wecomGroupNotification:get-state', []), { configured: false, enabled: false });
  assert.deepEqual(await invoke('wecomGroupNotification:save-and-test', [webhook, 'test']),
    { configured: true, enabled: true, maskedKey: '••••-key' });
  assert.deepEqual(await invoke('wecomGroupNotification:get-state', []), { configured: true, enabled: true, maskedKey: '••••-key' });
  assert.deepEqual(await invoke('wecomGroupNotification:test', ['another']), { ok: true });
  assert.equal(state.sends, 2);
  await invoke('wecomGroupNotification:set-enabled', [false]);
  assert.equal(secrets.read('wecom-group-notification-enabled'), 'false');
  await invoke('wecomGroupNotification:clear', []);
  assert.equal(secrets.read('wecom-group-webhook-url'), null);
});

test('six WeChat commands use the original opener, SQLite binding, owner settings and unbind cleanup', async t => {
  const { invoke, ownerRoot, state, connected, active, screen, secrets } = domestic(t);
  await assert.rejects(invoke('wechatBot:authorize', []), /screen unavailable/);
  assert.equal(state.begins, 0);
  writeWechatWorkingDir(ownerRoot, ownerRoot);
  await invoke('wechatBot:set-companion', ['teammate']);
  await invoke('wechatBot:reset-working-directory', []);
  assert.equal(readWechatChannelSettings(ownerRoot).workingDir, null);
  assert.equal(readWechatChannelSettings(ownerRoot).companionBotId, 'teammate');
  await assert.rejects(invoke('wechatBot:set-working-directory', ['']), /WECHAT_WORKING_DIR_INVALID/);
  await invoke('wechatBot:set-working-directory', [ownerRoot]);
  assert.equal(readWechatChannelSettings(ownerRoot).workingDir, normalizeWorkingDirForStorage(fs.realpathSync.native(ownerRoot)));
  await invoke('wechatBot:reset-working-directory', []);
  await invoke('wechatBot:authorize', [], screen);
  await connected;
  assert.deepEqual(state.screen, ['https://fixture.invalid/qr']);
  assert.equal(active(), 1);
  assert.ok(secrets.read('wechat_data_key_v1'));
  assert.equal((await invoke('wechatBot:get-state', []) as { bound: boolean }).bound, true);
  await invoke('wechatBot:cancel-authorization', []);
  await invoke('wechatBot:unbind', []);
  assert.equal(active(), 0);
  assert.equal(secrets.read('wechat_data_key_v1'), null);
  assert.deepEqual([state.starts, state.stops, state.clears], [1, 1, 1]);
});

for (const mode of ['hold', 'account', 'lease', 'retire']) {
  test(`group queued send rejects ${mode} before dispatch`, async t => {
    const { invoke, state, change } = domestic(t);
    const saving = invoke('wecomGroupNotification:save-and-test', [webhook, 'test']);
    change(mode);
    await assert.rejects(saving);
    assert.deepEqual([state.sends, state.writes], [0, 0]);
  });
  test(`group receipt after commit rechecks ${mode}`, async t => {
    const { invoke, state, change } = domestic(t);
    state.at = point => { if (point === 'wecom-group-notification-enabled') change(mode); };
    const saving = invoke('wecomGroupNotification:save-and-test', [webhook, 'test']);
    if (mode === 'hold') assert.ok((await saving as { enabled: boolean }).enabled);
    else await assert.rejects(saving);
    assert.deepEqual([state.sends, state.writes], [1, 2]);
  });
  test(`WeChat authorization refuses late credentials after ${mode}`, async t => {
    const { invoke, state, active, screen, change } = domestic(t);
    const response = Promise.withResolvers<void>();
    state.authorization = response.promise;
    await invoke('wechatBot:authorize', [], screen);
    change(mode);
    response.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(state.screen, ['https://fixture.invalid/qr']);
    assert.deepEqual([active(), state.writes, state.starts], [0, 0, 0]);
  });
  test(`WeChat companion lookup loses ${mode} before publishing`, async t => {
    const { invoke, state, change, ownerRoot } = domestic(t);
    state.at = point => { if (point === 'lookup') change(mode); };
    await assert.rejects(invoke('wechatBot:set-companion', ['bot']));
    assert.equal(fs.existsSync(path.join(ownerRoot, 'wechat-channel.json')), false);
    assert.deepEqual(state.events, []);
  });
}

function matchesWechatSettings(ownerRoot: string, candidate: unknown): boolean {
  if (typeof candidate !== 'string' || path.basename(candidate) !== 'wechat-channel.json') return false;
  const owner = fs.statSync(ownerRoot, { bigint: true });
  const directory = fs.statSync(path.dirname(candidate), { bigint: true });
  return directory.dev === owner.dev && directory.ino === owner.ino;
}

test('hold after WeChat settings rename still delivers the bound companion', async t => {
  const { invoke, state, ownerRoot } = domestic(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (matchesWechatSettings(ownerRoot, to)) state.hold++;
  });
  const result = await invoke('wechatBot:set-companion', ['bot']);
  assert.equal(state.hold, 1);
  assert.equal((result as { companionBotId: string }).companionBotId, 'bot');
});

test('revocation while waiting for the webhook reply prevents credential persistence', async t => {
  const { invoke, state } = domestic(t);
  state.at = point => { if (point === 'sent') state.hold++; };
  await assert.rejects(invoke('wecomGroupNotification:save-and-test', [webhook, 'test']));
  assert.deepEqual([state.sends, state.writes], [1, 0]);
});

function personal(t: TestContext) {
  const f = fixture();
  t.after(f.cleanup);
  const { account, state, secrets } = f;
  assert.ok(secrets.write('telegram-bot-token', 'fixture-personal'));
  assert.ok(secrets.write('telegram-owner-user-id', '42'));
  state.writes = 0;
  const admission = { assertCurrent: () => account.assertRetained() };
  const transport = {
    getConfigState: () => ({ botUsername: 'fixture', ownerUserId: '42' }),
    getStatus: () => ({ kind: 'connected', appId: 'fixture' }),
    async setConfig(config: { token: string }) {
      assert.equal(config.token, 'fixture-personal');
      if (state.failAdd) throw Error('connect failed');
      state.events.push('configure');
      return { status: this.getStatus() };
    },
  };
  const connections = createBotImConnectionAdd({
    assertWritable: () => account.assertWritable(), readBotStatus: async () => 'active',
    identityInUse: () => listBotImConnections().length > 0,
    addRecord: addBotImConnectionRecord, updateRecord: updateBotImConnectionRecord, removeRecord: removeBotImConnectionRecord,
    readRecord: readBotImConnection, live: () => undefined, instantiateMissing: false,
    instantiate: () => ({ kind: 'telegram', im: transport }) as never,
    release: async () => {}, purgeSecrets() {}, readSecret: secrets.read, secretKeyPrefix: secretKeyPrefixFor,
    listKnownGroups: unexpected, withBotLock: (_, run) => run(), broadcast() { state.at('adopted'); }, listPayload: () => ({ connections: [] }),
  });
  const reply = {
    activeOwnerScopeKey, isAppSessionBoundaryPending: () => false, assertWritable: () => account.assertWritable(),
    findBotImConnectionByIdentity: () => listBotImConnections()[0],
  };
  const transports = {
    isReady: () => true, telegramGroupActivation: () => undefined, personal: { telegram: {
      identity: () => 'fixture', async stop() { state.stops++; state.at('stop'); await state.stopped(); },
      async start() { state.starts++; }, async clear() { state.clears++; state.at('clear'); },
    } },
  };
  const desktop = createPersonalAdoption({
    ...reply, secrets, clearPersonalChannelChoice: () => false,
    keys: { telegram: ['telegram-bot-token', 'telegram-owner-user-id'], wecom: [], dingtalk: [], feishu: [], imessage: [], discord: [] },
    assertBotImConnectionAddable: async () => { assert.equal(listBotImConnections().length, 0); },
    addBotImConnection: connections.add, removeBotImConnection: unexpected,
  });
  desktop.configureBotImPersonalAdoption(transports);
  const source = createHostPersonalSources({
    account, secrets, connections: reply, transports,
    channels: {
      syncProjectWorkspaces: async () => {}, listProjects: async () => [], projectAlias: () => null, projectModel: async () => null,
      readBotStatus: async () => 'active', withBotLocks: (_, run) => run(),
      emitChanged() { state.events.push('changed'); }, log: { info() {}, warn() {} },
    },
  });
  assert.deepEqual(Object.keys(source), ['personalChannel']);
  const routes = createImPersonalBindings({
    admission: () => admission, personal: unexpected, connections: () => null, personalChannel: source.personalChannel,
  });
  const adopt = () => desktop.adoptPersonalBot({ botId: 'buddy', channel: 'telegram' });
  const select = async () => routes['imPersonalChannel:set-companion']([{ companionBotId: 'buddy', channel: 'telegram' }], undefined as never);
  return { ...f, adopt, select, choice: () => readPersonalChannelChoice('telegram', f.ownerRoot).companionBotId };
}

for (const first of ['adopt', 'switch']) {
  test(`shared exclusion while ${first} is stopping the personal bot`, async t => {
    const { state, adopt, select, choice, secrets } = personal(t);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    state.stopped = async () => { if (state.stops === 1) { entered.resolve(); await resume.promise; } };
    const pending = first === 'adopt' ? adopt() : select();
    await entered.promise;
    try { await assert.rejects(first === 'adopt' ? select() : adopt(), /ADOPT_IN_PROGRESS/); }
    finally { resume.resolve(); }
    await pending;
    assert.equal(state.stops, 1);
    if (first === 'adopt') {
      assert.deepEqual(listBotImConnections().map(c => c.botId), ['buddy']);
      assert.equal(secrets.read('telegram-bot-token'), null);
      assert.equal(choice(), null);
      assert.deepEqual([state.starts, state.clears], [0, 1]);
    } else {
      assert.equal(choice(), 'buddy');
      assert.deepEqual(listBotImConnections(), []);
      assert.equal(secrets.read('telegram-bot-token'), 'fixture-personal');
      assert.deepEqual([state.starts, state.clears], [1, 0]);
    }
  });
}

for (const mode of ['hold', 'account', 'lease', 'retire']) {
  test(`switch does not write or restart after ${mode} during stop`, async t => {
    const { state, select, change, choice } = personal(t);
    state.at = point => { if (point === 'stop') change(mode); };
    await assert.rejects(select());
    assert.deepEqual([state.stops, state.starts, state.writes, state.clears], [1, 0, 0, 0]);
    assert.equal(choice(), null);
    assert.deepEqual(listBotImConnections(), []);
    assert.deepEqual(state.events, []);
  });
}

test('failed adoption restores credentials and starts the original personal transport once', async t => {
  const { state, adopt, secrets } = personal(t);
  state.failAdd = true;
  await assert.rejects(adopt(), /CONNECT_FAILED/);
  assert.equal(secrets.read('telegram-bot-token'), 'fixture-personal');
  assert.deepEqual(listBotImConnections(), []);
  assert.deepEqual([state.stops, state.starts], [1, 1]);
});

test('personal switch returns the committed setting after hold without restarting the bot', async t => {
  const { state, select, choice } = personal(t);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    if (to.endsWith('im-personal-channels.json')) state.hold++;
  });
  await select();
  assert.equal(choice(), 'buddy');
  assert.deepEqual([state.hold, state.starts], [1, 0]);
});

test('dispatch guard crosses the final transport wait before sending a webhook', async t => {
  const { invoke, state } = domestic(t);
  state.at = point => { if (point === 'outbound') state.lease = false; };
  await assert.rejects(invoke('wecomGroupNotification:save-and-test', [webhook, 'test']), /lease lost/);
  assert.deepEqual([state.sends, state.writes], [0, 0]);
});

test('a retired bot lease refuses group delivery even if its account still owns the profile', async t => {
  const { invoke, state } = domestic(t);
  state.at = point => { if (point === 'wecom-group-notification-enabled') state.instance = false; };
  await assert.rejects(invoke('wecomGroupNotification:save-and-test', [webhook, 'test']), /instance retired/);
  assert.equal(state.writes, 2);
});

test('hold after the unbind transaction returns success without subsequent cleanup writes', async t => {
  const { invoke, connected, active, state, screen, secrets } = domestic(t);
  await invoke('wechatBot:authorize', [], screen);
  await connected;
  const original = secrets.remove;
  t.mock.method(secrets, 'remove', (key: string) => {
    original(key);
    if (key.startsWith('wechat_credentials_')) state.hold++;
  });
  assert.deepEqual(await invoke('wechatBot:unbind', []), { ok: true });
  assert.equal(active(), 0);
  assert.ok(secrets.read('wechat_data_key_v1'));
  assert.deepEqual([state.hold, state.clears], [1, 0]);
});

const urlKey = 'wecom-group-webhook-url';
const enabledKey = 'wecom-group-notification-enabled';
const oldWebhook = webhook.replace('dummy-key', 'previous');
test('clear refuses EPERM on a disabled legacy webhook without re-enabling it', async t => {
  const { invoke, secrets } = domestic(t);
  assert.ok(secrets.write(urlKey, oldWebhook));
  assert.ok(secrets.write(enabledKey, 'false'));
  const unlink = fs.unlinkSync;
  let failures = 0;
  t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (String(file).endsWith(urlKey + '.enc')) {
      failures++;
      throw Object.assign(Error('denied'), { code: 'EPERM' });
    }
    return unlink(file);
  });
  const failed = await invoke('wecomGroupNotification:clear', []).then(() => false, () => true);
  assert.equal(failures, 1);
  assert.deepEqual([failed, secrets.read(enabledKey), await invoke('wecomGroupNotification:get-state', [])],
    [true, 'false', { configured: true, enabled: false, maskedKey: '••••ious' }]);
});

for (const initial of ['missing', 'disabled']) {
  test('interrupted webhook replacement keeps prior state for ' + initial, async t => {
    const { invoke, secrets, state } = domestic(t);
    if (initial === 'disabled') {
      assert.ok(secrets.write(urlKey, oldWebhook));
      assert.ok(secrets.write(enabledKey, 'false'));
    }
    const before = await invoke('wecomGroupNotification:get-state', []);
    state.at = key => { if (key === urlKey) state.hold++; };
    await assert.rejects(invoke('wecomGroupNotification:save-and-test', [webhook, 'test']));
    assert.equal(state.hold, 1);
    const reopened = new WecomGroupNotificationCore(unexpected, secrets);
    assert.deepEqual(reopened.getState(), before);
    assert.deepEqual(await invoke('wecomGroupNotification:get-state', []), before);
    state.at = () => {};
    if (initial === 'disabled') {
      await invoke('wecomGroupNotification:set-enabled', [true]);
      assert.equal(secrets.read(urlKey), oldWebhook);
    } else {
      await assert.rejects(invoke('wecomGroupNotification:test', ['test']), /NOT_CONFIGURED/);
      assert.equal(state.sends, 1);
    }
  });

  test('failed enable marker leaves prior webhook intact for ' + initial, async t => {
    const { invoke, secrets } = domestic(t);
    if (initial === 'disabled') {
      assert.ok(secrets.write(urlKey, oldWebhook));
      assert.ok(secrets.write(enabledKey, 'false'));
    }
    const before = await invoke('wecomGroupNotification:get-state', []);
    const write = secrets.write;
    const mock = t.mock.method(secrets, 'write', (key: string, value: string) => key !== enabledKey && write(key, value));
    await assert.rejects(invoke('wecomGroupNotification:save-and-test', [webhook, 'test']), /SAVE_FAILED/);
    mock.mock.restore();
    assert.deepEqual(new WecomGroupNotificationCore(unexpected, secrets).getState(), before);
    await invoke('wecomGroupNotification:save-and-test', [webhook, 'test']);
    assert.deepEqual(new WecomGroupNotificationCore(unexpected, secrets).getState(),
      { configured: true, enabled: true, maskedKey: '••••-key' });
    await invoke('wecomGroupNotification:set-enabled', [false]);
    assert.equal(secrets.read(urlKey), webhook);
    assert.equal(secrets.read(enabledKey), 'false');
  });
}

test('replacing an explicitly enabled webhook commits once and delivers after hold', async t => {
  const { invoke, secrets, state } = domestic(t);
  assert.ok(secrets.write(urlKey, oldWebhook));
  assert.ok(secrets.write(enabledKey, 'true'));
  state.writes = 0;
  state.at = key => { if (key === urlKey) state.hold++; };
  const result = await invoke('wecomGroupNotification:save-and-test', [webhook, 'test']);
  assert.deepEqual([state.hold, state.writes, secrets.read(urlKey)], [1, 1, webhook]);
  assert.deepEqual(result, { configured: true, enabled: true, maskedKey: '••••-key' });
});

for (const operation of ['reset', 'switch', 'directory']) {
  test('WeChat rejects EIO during ' + operation + ' and preserves the binding', async t => {
    const { invoke, ownerRoot } = domestic(t);
    writeWechatWorkingDir(ownerRoot, ownerRoot);
    await invoke('wechatBot:set-companion', ['teammate']);
    const file = path.join(ownerRoot, 'wechat-channel.json');
    const read = fs.readFileSync;
    const before = read(file);
    let failures = 0;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      if (!failures && matchesWechatSettings(ownerRoot, args[0])) {
        failures++;
        throw Object.assign(Error('read error'), { code: 'EIO' });
      }
      return read(...args);
    });
    const failed = await (async () => {
      if (operation === 'directory') return writeWechatWorkingDir(path.dirname(ownerRoot), ownerRoot);
      if (operation === 'switch') return invoke('wechatBot:set-companion', ['other', { allowReassign: true }]);
      return invoke('wechatBot:reset-working-directory', []);
    })().then(() => false, (error: NodeJS.ErrnoException) => error.code === 'EIO');
    assert.equal(failures, 1);
    assert.deepEqual([failed, fs.existsSync(file) && read(file).equals(before)], [true, true]);
  });
}

test('Host ESM WeChat media staging decodes SILK voice attachments without __dirname', async t => {
  const f = fixture();
  const sql = new Database(path.join(f.ownerRoot, 'wechat-media.sqlite'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) });
  sql.exec(`CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);`);
  t.after(() => {
    sql.close();
    f.cleanup();
  });

  const desktopRequire = createRequire(new URL('../../../desktop/package.json', import.meta.url));
  const { encode } = desktopRequire('silk-wasm') as {
    encode(input: Uint8Array, sampleRate: number): Promise<{ data: Uint8Array }>;
  };
  const pcm = new Int16Array(480);
  const encoded = await encode(new Uint8Array(pcm.buffer), 24_000);
  const layout = hostRuntimeLayout();
  assert.ok(fs.existsSync(layout.wechatSilkWorker));

  const transport: WechatTransport = {
    beginAuthorization: unexpected,
    waitAuthorization: unexpected,
    notifyStart: unexpected,
    notifyStop: unexpected,
    poll: unexpected,
    sendMessage: unexpected,
    getTypingTicket: unexpected,
    setTyping: unexpected,
    uploadMedia: unexpected,
    sendMedia: unexpected,
    async downloadMedia() {
      return encoded.data;
    },
  };

  for (const decodeSilkToWav of [
    undefined,
    (silk: Uint8Array, signal: AbortSignal) => decodeWechatSilkToWav(silk, signal, layout.wechatSilkWorker),
  ]) {
    const staging = createWechatMediaStaging({
      ownerPath: (...parts) => path.join(f.ownerRoot, ...parts),
      blobStore: hostBlobStore,
      ingestMedia: params => hostMediaIngest.ingestMedia(params, db.drizzle),
      decodeSilkToWav,
    });
    const staged = await staging.stageWechatTaskMedia({
      bindingEpoch: 'epoch-1',
      taskId: randomUUID(),
      sessionId: 'wechat-session-1',
      media: [{ kind: 'voice', voiceEncoding: 6, fileName: 'voice.silk' }],
      transport,
      signal: new AbortController().signal,
      now: Date.now(),
    });
    assert.deepEqual(staged.unsupportedMedia, []);
    assert.equal(staged.attachments.length, 1);
    assert.equal(staged.attachments[0]?.mimeType, 'audio/wav');
    const wavBytes = fs.readFileSync(staged.attachments[0]!.absPath);
    assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavBytes.subarray(8, 12).toString('ascii'), 'WAVE');
  }

  const releaseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-silk-layout-')));
  t.after(() => fs.rmSync(releaseRoot, { recursive: true, force: true }));
  const layoutBundle = path.join(releaseRoot, 'bin', 'runtime-layout.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../runtime-layout.mjs', import.meta.url))],
    outfile: layoutBundle,
    platform: 'node',
    format: 'esm',
    bundle: true,
    define: {
      __CINDY_HOST_RELEASE__: JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        modules: process.versions.modules,
        version: '1.0.0',
      }),
    },
  });
  const { hostRuntimeLayout: packagedLayout } = await import(pathToFileURL(layoutBundle).href);
  assert.equal(packagedLayout().wechatSilkWorker, path.join(releaseRoot, 'bin', 'silk-worker.mjs'));
});

for (const delivery of ['split', 'legacy'] as const) {
  test('WeChat uses ' + delivery + ' lease after a committed reset without a follow-up write', async t => {
    const { invoke, state, ownerRoot } = domestic(t, delivery);
    writeWechatWorkingDir(ownerRoot, ownerRoot);
    state.at = point => { if (point === 'published') state.paused = true; };
    const result = invoke('wechatBot:reset-working-directory', []);
    if (delivery === 'legacy') await assert.rejects(result, /paused/);
    else assert.equal((await result as { workingDir: string | null }).workingDir, null);
    await assert.rejects(invoke('wechatBot:set-companion', ['new']), /paused/);
    assert.deepEqual(state.events, ['changed']);
    assert.equal(readWechatChannelSettings(ownerRoot).companionBotId, undefined);
  });
}
