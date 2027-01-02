import { setImProjectPorts } from '../../../desktop/src/main/im/shared/imProjectPorts.js';
import { admitHostProfile } from './handover-admission.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { createFeishuIM } from '@cindy/im';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { directDeliveryFile, prepareDirectDelivery } from '../../../desktop/src/main/im/imessage/directDelivery.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, botProfiles, botSessionLinks, hookGroupMessages } from '../../../desktop/src/main/localDb/schema.ts';
import { bindImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.ts';
import { pluginEngineProviderId } from '../../../desktop/src/shared/pluginEngines.ts';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.ts';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.ts';
import { setControlProjectCatalogSource } from '../../../desktop/src/main/im/shared/controlProjects.ts';
import { addBotImConnectionRecord, readBotImConnection, removeBotImConnectionRecord, updateBotImConnectionRecord, secretKeyPrefixFor, setBotImConnectionFeishuReplySetting } from '../../../desktop/src/main/im/shared/botImConnectionStore.ts';
import { IM_PERSONAL_CHANNELS, IM_PERSONAL_RUNTIME_CHANNELS } from '../assembly/im-personal.ts';
import { IM_TEAMMATE_STAGE5_CHANNELS } from '../assembly/im-teammate-stage5.ts';
import { createHostFeishuRegistrationSource } from './im-personal-sources.ts';
import { createHostImSources } from './im-host-sources.ts';
import { serializeTeammateChange } from './im-teammate-sources.ts';

async function setup(t, physicalHold) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'im-host-source-'));
  const root = path.join(appData, 'CindyHost', resolveHostRegion());
  const importSource = path.join(appData, 'legacy-source');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(importSource);
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  if (physicalHold && process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = appData;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'fixture-A', true);
  const profile = fs.realpathSync(root);
  const occupancy = physicalHold ? await admitHostProfile(profile, hostRuntimeLayout().drizzleDir, {
    target: profile, ...(process.platform === 'linux' ? { importSource } : {}), assertCurrent() {},
    verifyRetirement: async dir => ({ profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => physicalHold.held) : await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const db = new Database(path.join(root, 'fixture.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, 'fixture-A');
  t.after(() => {
    setControlProjectCatalogSource(null);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (physicalHold && process.platform === 'linux') {
      if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
    }
    fs.rmSync(appData, { recursive: true, force: true });
  });
  for (const table of [sessions, botProfiles, botSessionLinks, hookGroupMessages])
    db.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(c => `"${c.name}" ${c.getSQLType()}`).join(',')})`);
  db.exec("INSERT INTO bot_profiles(id,status) VALUES ('bot','active'); INSERT INTO hook_group_messages(provider,chat_id,chat_name,sent_at) VALUES ('telegram-personal:42','-7','Group',1)");
  const live = new Map(), secrets = new Map(), events = [];
  let holdGeneration = 1;
  const reg = createHostFeishuRegistrationSource();
  const runtime = {
    assertCurrent: () => occupancy.admission.assertCurrent(),
    assertDeliveryCurrent: physicalHold && (() => occupancy.admission.assertDeliveryCurrent()),
    live: id => live.get(id),
    instantiate(record, check) {
      check();
      events.push('instantiate');
      const status = { kind: 'connected', appId: '42' };
      const transport = { kind: 'telegram', im: {
        getStatus: () => status, getConfigState: () => ({ ownerUserId: '42' }),
        setConfig: async ({ token }) => { check(); secrets.set(secretKeyPrefixFor(record.id) + 'telegram-bot-token', token); return { status }; },
      } };
      live.set(record.id, transport);
      return transport;
    },
    readSecret: key => secrets.get(key) ?? null, removeSecret: key => secrets.delete(key),
    broadcast: () => events.push('broadcast'), telegramContextId: () => '42',
    listAdoptable: async () => ({ bots: [{ channel: 'telegram', identity: 'fixture' }] }),
    channel: { emitChanged: () => { holdGeneration++; if (physicalHold) physicalHold.held = true; }, switchReplyTarget: () => assert.fail('requires adoption runtime') },
    postForm: async () => ({ status: 200, body: { device_code: 'd', user_code: 'u' } }),
    getJson: async () => ({ status: 200, body: { data: { scode: 's', auth_url: 'https://work.weixin.qq.com/fixture' } } }),
    feishuStatus: e => events.push(e), wecomStatus: (_owner, e) => events.push(e),
    feishuRegistration: reg.registration,
    authDeps: { listProviders: async () => [] }, pluginEngineName: () => 'Fixture',
  };
  const make = () => createHostImSources({
    admission: () => occupancy.admission, holder: () => ({ ownerId: 'fixture-A', holdGeneration }),
  }, runtime).bindings;
  const bindings = make();
  const call = (name, payload) => bindings[name]([payload]);
  return { root, db, client, make, call, bindings, runtime, secrets, live, events, reg, bump: () => holdGeneration++, occupancy };
}

function discordTransport() {
  return { kind: 'discord', im: {
    getStatus: () => ({ kind: 'connected', appId: 'discord-fixture' }),
    getOwnerUserId: () => 'fixture-user',
    listGuilds: () => [{ id: 'guild', name: 'Original', channels: [] }],
  } };
}

test('Host sources share one add winner across instances and use real group, access and delivery stores', async t => {
  const f = await setup(t);
  assert.deepEqual(Object.keys(f.bindings).sort(), [...IM_PERSONAL_CHANNELS.filter(k => !IM_PERSONAL_RUNTIME_CHANNELS.includes(k)),
    ...IM_TEAMMATE_STAGE5_CHANNELS.filter(k => k !== 'botImConnection:adopt')].sort());
  const payload = { botId: 'bot', channel: 'telegram', token: '123456:fixture_token_for_test_only', ownerUserId: '42' };
  const add = 'botImConnection:add';
  const [winner, loser] = await Promise.allSettled([f.call(add, payload), f.make()[add]([payload])]);
  assert.equal(winner.status, 'fulfilled', String(winner.reason));
  assert.match(loser.reason.message, /TOKEN_IN_USE/);
  assert.equal(f.live.size, 1);
  assert.equal(f.secrets.size, 1);
  assert.equal(f.events.filter(e => e === 'instantiate').length, 1);
  const { id } = winner.value.connection;
  const groups = [{ chatId: '-7', chatName: 'Group', activation: 'mention' }];
  assert.deepEqual((await f.call('botImConnection:list-groups', { id })).groups, groups);
  assert.deepEqual((await f.call('telegramBot:list-groups')).groups, groups);
  const broadcasts = f.events.filter(e => e === 'broadcast').length;
  assert.deepEqual(await f.call('botImConnection:set-group-activation', { id, chatId: '-7', mode: 'always' }),
    { connectionId: id, groups: [{ ...groups[0], activation: 'always' }] });
  assert.deepEqual(readBotImConnection(id).groupActivation, { '-7': 'always' });
  assert.equal(f.events.filter(e => e === 'broadcast').length, broadcasts + 1);
  await assert.rejects(f.call('botImConnection:set-group-activation', { id: '000000000001', chatId: '-7', mode: 'always' }), { code: 'NOT_FOUND' });
  await assert.rejects(f.call('botImConnection:set-group-activation', { id, chatId: 'general', mode: 'always' }), { code: 'INVALID_PARAMS' });
  assert.deepEqual((await f.call('botImConnection:set-group-activation', { id, chatId: '-7', mode: 'mention' })).groups, groups);
  assert.equal((await f.call('botImConnection:list-adoptable')).bots[0].identity, 'fixture');
  const discord = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  const access = { channels: [{ guildId: '123456789012345678', channelId: '223456789012345678' }] };
  f.live.set(discord.id, discordTransport());
  await f.call('botImConnection:set-discord-channel-access', { id: discord.id, access });
  assert.deepEqual(f.call('botImConnection:list-discord-channels', discord).access, access);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const config = { serverUrl: 'http://127.0.0.1:5678', ownerAddress: 'owner@example.test', chatGuids: ['any;-;owner@example.test'], listenHost: '127.0.0.1', listenPort: 18747 };
  f.secrets.set(secretKeyPrefixFor(im.id) + 'bluebubbles-config', JSON.stringify(config));
  assert.equal(f.call('botImConnection:get-imessage-config', im).listenPort, config.listenPort);
  await assert.rejects(f.call('botImConnection:update-imessage-config', { id: im.id, config }), { code: 'UNSUPPORTED_CAPABILITY' });
  const dir = ownerScopedUserDataPath('imessage', 'direct-deliveries', im.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture'), 'pending');
  await f.call('botImConnection:remove', im);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(f.call('botImConnection:list').connections.length, 2);
});

test('saving iMessage settings waits for a companion delete without blocking what that delete still has to do', async t => {
  const f = await setup(t);
  const im = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  let saving;
  await withBotProfileLocks(['bot'], async () => {
    saving = assert.rejects(f.call('botImConnection:update-imessage-config', { id: im.id, config: {} }), { code: 'NOT_FOUND' });
    const stuck = Promise.withResolvers();
    // real-wait: a blocked delete must fail here instead of hanging the whole file
    const timer = setTimeout(stuck.reject, 5_000, new Error('the delete is stuck behind the settings change'));
    await Promise.race([serializeTeammateChange(() => removeBotImConnectionRecord(im.id)), stuck.promise]).finally(() => clearTimeout(timer));
  });
  await saving;
  assert.equal(readBotImConnection(im.id), null);
});

test('Host personal project survives post-commit hold and refuses a stale project after an account round trip', async t => {
  const physicalHold = { held: false };
  const f = await setup(t, physicalHold);
  const project = { channel: 'telegram', projectDir: f.root };
  const catalog = { projects: [{ path: f.root, name: 'Project' }], isRemoved: () => false };
  setControlProjectCatalogSource(async () => catalog);
  let syncs = 0;
  setImProjectPorts({ syncProjectWorkspaces: async () => { syncs++; }, projectWorkspaces: () => ({}) });
  t.after(() => setImProjectPorts(null));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === ownerScopedUserDataPath('im-personal-channels.json')) physicalHold.held = true;
  });
  const expectedDir = normalizeWorkingDirForStorage(f.root);
  assert.equal((await f.call('imPersonalChannel:set-project', project)).projectDir, expectedDir);
  assert.equal(physicalHold.held, true);
  assert.equal(syncs, 0);
  let reads = 0;
  f.runtime.listAdoptable = async () => { reads++; return []; };
  await assert.rejects(async () => f.call('botImConnection:list-adoptable'));
  assert.equal(reads, 0);
  const persisted = ownerScopedUserDataPath('im-personal-channels.json');
  const bytes = fs.readFileSync(persisted);
  await assert.rejects(async () => f.call('imPersonalChannel:set-project', { ...project, projectDir: null }));
  assert.deepEqual(fs.readFileSync(persisted), bytes);
  physicalHold.held = false;
  assert.equal((await f.call('imPersonalChannel:get', project)).projectDir, expectedDir);
  const file = ownerScopedUserDataPath('im-personal-channels.json');
  const before = fs.readFileSync(file);
  for (const cut of ['hold', 'owner']) {
    const barrier = Promise.withResolvers();
    setControlProjectCatalogSource(() => barrier.promise);
    const pending = f.call('imPersonalChannel:set-project', { ...project, channel: 'discord' });
    if (cut === 'hold') f.bump();
    else {
      commitVolatileAppSession('cloud', 'fixture-B');
      commitVolatileAppSession('cloud', 'fixture-A');
    }
    barrier.resolve(catalog);
    await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('registration sources bind real Feishu and WeCom commands and cancel only the initiating run', async t => {
  const f = await setup(t);
  const im = createFeishuIM({
    secrets: { read: () => null, isAvailable: () => true, write: () => assert.fail('unexpected credentials') },
    ipc: { handle: f.reg.handle, broadcast: (_channel, payload) => f.events.push(payload) },
    httpPostForm: f.runtime.postForm, paths: { feishuMediaDir: f.root },
  });
  t.after(() => im.dispose());
  im.registerIpc();
  for (const prefix of ['feishuBot:registration-', 'botImConnection:feishu-registration-', 'botImConnection:wecom-registration-']) {
    const { runId, ok } = await f.call(prefix + 'begin', { botId: 'bot', service: 'feishu' });
    assert.equal(ok, true);
    const before = f.events.length;
    await f.call(prefix + 'cancel', { runId });
    assert.deepEqual(f.events.slice(before), [{ status: 'cancelled', runId }]);
  }
  assert.equal(f.secrets.size, 0);
});

test('Host checks both session routes and handles official binding actions without opening a browser', async t => {
  const f = await setup(t);
  const acp = { providerId: pluginEngineProviderId('example:fixture'), model: 'fixture' };
  t.after(bindImRuntimePorts({ readDefaults: () => ({ ...IM_DEFAULT_SETTINGS, agentKind: 'acp', agents: { ...IM_DEFAULT_SETTINGS.agents, acp } }) }));
  for (const channel of ['telegram', 'discord']) {
    const result = await f.call(channel + 'Bot:check-session-auth');
    assert.equal(result.ok, true);
    assert.equal(result.providerLabel, 'Fixture');
  }
  const binding = { state: 'confirmed', bindingId: 'b1', principalId: '42' };
  const hook = { telegram: { binding } };
  const manager = {
    snapshot: () => hook, providerBindStart: () => true, providerBindCancel: () => true,
    cancelPendingBind: () => f.events.push('cancel'), providerBindSelect: async () => f.events.push('select'),
    getTelegramBehavior: async () => ({ bindingId: 'b1', groupActivation: { '-7': 'always' } }),
  };
  f.runtime.manager = () => manager;
  const call = name => f.call('maker:hook-control:' + name, { provider: 'telegram', bindingId: 'b1' });
  for (const name of ['provider-bind-start', 'provider-bind-cancel', 'provider-bind-select', 'cancel-pending-bind'])
    assert.equal((await call(name)).hook, hook);
  await assert.rejects(call('provider-open-action'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal((await call('telegram-groups-list')).groups[0].activation, 'always');
  assert.deepEqual(f.events, ['select', 'cancel']);
});

test('Host rolls back a cancelled teammate registration after credentials were saved', async t => {
  const f = await setup(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers(), cleanup = Promise.withResolvers();
  f.runtime.postForm = async (_url, form) => ({ status: 200, body: form.get('action') === 'begin'
    ? { device_code: 'd', user_code: 'u', interval: 1 }
    : { client_id: 'app', client_secret: 'fixture' } });
  f.runtime.instantiate = record => {
    const transport = { kind: 'feishu', im: {
      async saveCredentials() {
        f.secrets.set(secretKeyPrefixFor(record.id) + 'feishu_bot_app_id', 'app');
        started.resolve();
        await resume.promise;
        return { verdict: 'connected' };
      },
    } };
    f.live.set(record.id, transport);
    return transport;
  };
  f.runtime.release = async (id, transport) => { assert.equal(f.live.get(id), transport); f.live.delete(id); };
  f.runtime.broadcast = () => cleanup.resolve();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runId } = await f.call('botImConnection:feishu-registration-begin', { botId: 'bot', service: 'feishu' });
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  await started.promise;
  await f.call('botImConnection:feishu-registration-cancel', { runId });
  resume.resolve();
  await cleanup.promise;
  assert.equal(f.secrets.size, 0);
  assert.equal(f.live.size, 0);
  assert.deepEqual(f.call('botImConnection:list').connections, []);
});

for (const channel of ['feishu', 'wecom']) {
  const prefix = 'botImConnection:' + channel + '-registration-';
  const input = { botId: 'bot', service: 'feishu' };
  test(channel + ' registration delivers success after hold advances at the final ledger publication', async t => {
    const f = await setup(t);
    const published = Promise.withResolvers();
    const ledger = ownerScopedUserDataPath('bot-im-connections.json');
    const rename = fs.renameSync;
    let bumps = 0, releases = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (to === ledger && Object.values(JSON.parse(fs.readFileSync(to, 'utf8')).connections).some(r => r.botContextId === 'route')) {
        bumps++;
        f.bump();
      }
    });
    const { getJson, postForm } = f.runtime;
    f.runtime.getJson = async url => url.includes('query_result')
      ? { status: 200, body: { data: { status: 'success', bot_info: { botid: 'wb', secret: 'fixture' } } } } : getJson(url);
    f.runtime.postForm = async (url, form) => form.get('action') === 'poll'
      ? { status: 200, body: { client_id: 'app', client_secret: 'fixture' } } : postForm(url, form);
    f.runtime.instantiate = record => {
      const store = () => f.secrets.set(secretKeyPrefixFor(record.id) + (channel === 'feishu' ? 'feishu_bot_app_id' : 'wecom-bot-id'), 'fixture');
      const transport = { kind: channel, im: {
        getStatus: () => ({ kind: 'connected', appId: 'route' }), getOwnerOpenId: () => null, getOwnerUserId: () => null,
        saveCredentials: async () => { store(); return { verdict: 'connected' }; },
        setConfig: async () => { store(); return {}; },
      } };
      f.live.set(record.id, transport);
      return transport;
    };
    f.runtime.release = async id => { releases++; f.live.delete(id); };
    f.runtime.broadcast = () => setImmediate(published.resolve);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { runId } = await f.call(prefix + 'begin', input);
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    await published.promise;
    assert.deepEqual({ bumps, releases, credentials: f.secrets.size, live: f.live.size,
      rows: f.call('botImConnection:list').connections.length, events: f.events },
    { bumps: 1, releases: 0, credentials: 1, live: 1, rows: 1, events: [{ runId, status: 'success' }] });
  });

  test(channel + ' immediate cancellation before bot lookup returns never requests a code', async t => {
    const f = await setup(t);
    let requests = 0;
    const fn = channel === 'feishu' ? 'postForm' : 'getJson';
    const original = f.runtime[fn];
    f.runtime[fn] = (...args) => { requests++; return original(...args); };
    const result = f.call(prefix + 'begin', input).then(() => 'started', e => e.code);
    await f.call(prefix + 'cancel', {});
    const outcome = await result;
    if (outcome === 'started') await f.call(prefix + 'cancel', {});
    assert.deepEqual({ outcome, requests, live: f.live.size, credentials: f.secrets.size },
      { outcome: 'PRECONDITION_FAILED', requests: 0, live: 0, credentials: 0 });
  });
}

test('iMessage removal preserves the original delivery and credentials when hold changes while waiting for the ledger lock', async t => {
  const f = await setup(t);
  const row = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
  const file = directDeliveryFile('bot', row.id, 'fixture', 'chat');
  prepareDirectDelivery(file, 'pending');
  const key = secretKeyPrefixFor(row.id) + 'bluebubbles-config';
  f.secrets.set(key, 'fixture');
  const ledger = ownerScopedUserDataPath('bot-im-connections.json');
  const before = fs.readFileSync(ledger);
  const delivery = fs.readFileSync(file);
  const waiting = Promise.withResolvers();
  let result;
  await withCrossProcessLock(ledger + '.lock', { label: 'im-remove', waitMs: 3000 }, async lock => {
    assert.ok(lock.held);
    const open = fs.promises.open;
    const spy = t.mock.method(fs.promises, 'open', async (name, ...args) => {
      if (name === ledger + '.lock') waiting.resolve();
      return open(name, ...args);
    });
    result = f.call('botImConnection:remove', row).then(() => 'removed', error => error.code);
    await waiting.promise;
    spy.mock.restore();
    f.bump();
  });
  assert.equal(await result, 'PRECONDITION_FAILED');
  assert.deepEqual(fs.readFileSync(ledger), before);
  assert.deepEqual([f.secrets.get(key), fs.existsSync(file)], ['fixture', true]);
  assert.deepEqual(fs.readFileSync(file), delivery);
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === ledger) {
      committed = true;
      f.bump();
    }
  });
  await f.call('botImConnection:remove', row);
  assert.ok(committed);
  assert.deepEqual([f.secrets.size, fs.existsSync(file), f.call('botImConnection:list').connections.length], [0, false, 0]);
});

for (const cut of ['valid', 'after ledger commit', 'before SQLite send']) {
  test('iMessage removal checks archive rights independently: ' + cut, async t => {
    const f = await setup(t);
    const { id } = await addBotImConnectionRecord({ botId: 'bot', channel: 'imessage' });
    const botContextId = 'imessage-' + id;
    await updateBotImConnectionRecord(id, { botContextId });
    f.db.exec("INSERT INTO sessions(id,status) VALUES ('lane','active')");
    f.db.prepare("INSERT INTO bot_session_links(bot_id,session_id,role,route_key) VALUES ('bot','lane','channel',?)")
      .run('im:imessage:' + botContextId + ':g:chat');
    const file = directDeliveryFile('bot', id, 'fixture', 'chat');
    prepareDirectDelivery(file, 'pending');
    f.secrets.set(secretKeyPrefixFor(id) + 'bluebubbles-config', 'fixture');
    const ledger = ownerScopedUserDataPath('bot-im-connections.json');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (to === ledger && cut === 'after ledger commit') f.bump();
    });
    let attempts = 0;
    const tx = f.client.tx.bind(f.client);
    t.mock.method(f.client, 'tx', (name, ...args) => {
      if (name === 'bots.archiveChannelLanes') {
        attempts++;
        if (cut === 'before SQLite send') f.bump();
      }
      return tx(name, ...args);
    });
    const result = await f.call('botImConnection:remove', { id });
    assert.deepEqual([result.connections, f.secrets.size, fs.existsSync(file)], [[], 0, false]);
    const archived = cut === 'valid';
    assert.equal(f.db.prepare("SELECT status FROM sessions WHERE id='lane'").get().status, archived ? 'archived' : 'active');
    assert.equal(f.db.prepare("SELECT archived_at FROM bot_session_links WHERE session_id='lane'").get().archived_at !== null, archived);
    assert.deepEqual(result.archivedSessionIds, archived ? ['lane'] : []);
    assert.equal(attempts, cut === 'after ledger commit' ? 0 : 1);
  });
}

test('teammate connection list and mutation payloads preserve personal Feishu reply overrides', async t => {
  const f = await setup(t);
  f.runtime.release = async id => { f.live.delete(id); };
  assert.equal(f.call('botImConnection:list').personalFeishuReply, undefined);
  assert.equal(await setBotImConnectionFeishuReplySetting({ id: 'personal', setting: 'progressCard', enabled: false }), true);
  assert.deepEqual(f.call('botImConnection:list').personalFeishuReply, { progressCard: false });
  const added = await f.call('botImConnection:add', { botId: 'bot', channel: 'telegram', token: '123456:fixture_token_for_test_only', ownerUserId: '42' });
  assert.deepEqual(added.personalFeishuReply, { progressCard: false });
  const removed = await f.call('botImConnection:remove', { id: added.connection.id });
  assert.deepEqual(removed.personalFeishuReply, { progressCard: false });
});

const accessCommand = 'botImConnection:set-discord-channel-access';
const discordAccess = { channels: [{ guildId: '123456789012345678', channelId: '223456789012345678' }] };

async function discordFixture(t) {
  const hold = { held: false };
  const f = await setup(t, hold);
  const row = await addBotImConnectionRecord({ botId: 'bot', channel: 'discord' });
  const transport = discordTransport();
  f.live.set(row.id, transport);
  const ledger = ownerScopedUserDataPath('bot-im-connections.json');
  const bytes = () => fs.readFileSync(ledger);
  const before = bytes();
  const published = () => JSON.parse(bytes()).connections[row.id].discordChannelAccess;
  let writes = 0, broadcasts = 0;
  const hooks = {};
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === ledger) {
      writes++;
      hooks.committed?.();
    }
  });
  f.runtime.broadcast = () => {
    broadcasts++;
    return hooks.notify?.(published());
  };
  return { ...f, hold, row, transport, hooks, ledger, before, bytes, published,
    counts: () => [writes, broadcasts], invoke: async () => f.call(accessCommand, { id: row.id, access: discordAccess }),
    reopen() {
      const db = new Database(path.join(f.root, 'fixture.sqlite'), { readonly: true });
      try { assert.equal(db.prepare('SELECT status FROM bot_profiles WHERE id=?').pluck().get('bot'), 'active'); }
      finally { db.close(); }
      return bytes();
    },
  };
}

for (const cut of ['missing live', 'missing broadcast', 'hold', 'replaced live', 'replaced broadcast', 'hold before rename', 'changed revision']) {
  test('Discord channel access rejects before publication: ' + cut, async t => {
    const f = await discordFixture(t);
    let expected = f.before;
    if (cut === 'missing live') f.live.delete(f.row.id);
    if (cut === 'missing broadcast') f.runtime.broadcast = undefined;
    if (cut === 'hold') f.hold.held = true;
    if (cut.startsWith('replaced') || cut === 'hold before rename') {
      const sync = fs.fsyncSync;
      let staged = false;
      t.mock.method(fs, 'fsyncSync', fd => {
        sync(fd);
        if (!fs.readdirSync(path.dirname(f.ledger)).some(name => name.startsWith('bot-im-connections.json.') && name.endsWith('.tmp'))) return;
        staged = true;
        if (cut === 'replaced live') f.live.set(f.row.id, discordTransport());
        else if (cut === 'replaced broadcast') f.runtime.broadcast = () => assert.fail('successor broadcast');
        else f.hold.held = true;
      });
      await assert.rejects(f.invoke());
      assert.ok(staged);
    } else if (cut === 'changed revision') {
      const waiting = Promise.withResolvers();
      const original = f.runtime.assertCurrent;
      f.runtime.assertCurrent = () => { original(); waiting.resolve(); };
      let result;
      await withCrossProcessLock(f.ledger + '.lock', { label: 'competing-writer', waitMs: 3000 }, async lock => {
        assert.ok(lock.held);
        result = f.invoke().then(() => null, error => error);
        await waiting.promise;
        await new Promise(resolve => setImmediate(resolve));
        const doc = JSON.parse(f.before);
        doc.connections[f.row.id].botContextId = 'replacement';
        expected = Buffer.from(JSON.stringify(doc));
        const tmp = f.ledger + '.other';
        fs.writeFileSync(tmp, expected);
        fs.renameSync(tmp, f.ledger);
      });
      assert.ok(await result);
    } else {
      await assert.rejects(f.invoke());
    }
    assert.deepEqual(f.reopen(), expected);
    assert.deepEqual(f.counts(), [cut === 'changed revision' ? 1 : 0, 0]);
  });
}

for (const cut of ['hold', 'notify fails', 'owner', 'generation', 'lease', 'abort']) {
  test('Discord channel access settles one publication: ' + cut, async t => {
    const trace = globalThis[Symbol.for('cindy.testSlowFs')];
    if (trace) trace.first.length = 0;
    const f = await discordFixture(t);
    const controller = new AbortController();
    const deliver = f.runtime.assertDeliveryCurrent;
    f.runtime.assertDeliveryCurrent = () => { controller.signal.throwIfAborted(); deliver(); };
    f.hooks.committed = () => {
      if (cut === 'hold') {
        f.hold.held = true;
        f.bump();
        f.transport.im.listGuilds = () => assert.fail('guilds read after commit');
      }
      if (cut === 'owner' || cut === 'generation') commitVolatileAppSession('cloud', 'fixture-B', true);
      if (cut === 'generation') commitVolatileAppSession('cloud', 'fixture-A', true);
      if (cut === 'lease') f.occupancy.admission.release();
      if (cut === 'abort') controller.abort();
    };
    let atNotification;
    f.hooks.notify = access => {
      atNotification = access;
      if (cut === 'notify fails') throw new Error('notification unavailable');
    };
    const canDeliver = cut === 'hold' || cut === 'notify fails';
    if (canDeliver) {
      const reply = await f.invoke();
      assert.deepEqual(reply.access, discordAccess);
      assert.equal(reply.guilds[0].name, 'Original');
      assert.equal(reply.online, true);
    } else {
      await assert.rejects(f.invoke());
    }
    assert.deepEqual(f.counts(), [1, canDeliver ? 1 : 0]);
    assert.deepEqual(atNotification, canDeliver ? discordAccess : undefined);
    assert.deepEqual(JSON.parse(f.reopen()).connections[f.row.id].discordChannelAccess, discordAccess);
    if (cut === 'hold' && process.env.CINDY_TEST_SLOW_FS === '1') {
      assert.ok(trace.first.some(ms => ms > 0));
      t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
    }
  });
}

test('Discord channel access holds the account queue until the original notification settles', async t => {
  const f = await discordFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const controller = new AbortController();
  const deliver = f.runtime.assertDeliveryCurrent;
  f.runtime.assertDeliveryCurrent = () => { controller.signal.throwIfAborted(); deliver(); };
  f.hooks.notify = () => {
    entered.resolve();
    return release.promise;
  };
  const first = f.invoke();
  await entered.promise;
  const second = f.call(accessCommand, { id: f.row.id, access: { channels: [] } });
  const outcomes = Promise.allSettled([first, second]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.counts(), [1, 1]);
    assert.deepEqual(f.published(), discordAccess);
    controller.abort();
  } finally {
    release.resolve();
  }
  const replies = await outcomes;
  assert.deepEqual(replies.map(result => result.status), ['rejected', 'rejected']);
  assert.deepEqual(f.counts(), [1, 1]);
  assert.deepEqual(JSON.parse(f.reopen()).connections[f.row.id].discordChannelAccess, discordAccess);
});
