import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { admitHostProfile } from '../handover-admission.ts';
import { createHostFeishuCompanionRoutes } from '../../feishu-companion-routes.ts';
import { createImTeammateTransportBridge } from './imTeammateTransportBridge.ts';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.ts';
import { IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.ts';
import { bindImRuntimePorts } from '../../../../desktop/src/main/im/shared/runtimePorts.ts';
import { getImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.ts';
import { addBotImConnectionRecord, secretKeyPrefixFor } from '../../../../desktop/src/main/im/shared/botImConnectionStore.ts';
import { WechatIM } from '../../../../desktop/src/main/im/wechat/WechatIMCore.ts';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../../../../desktop/src/main/im/wechat/channelSettings.ts';
import { captureDomesticImOwnership } from '../../../../desktop/src/main/im/domesticImOwnershipCore.ts';
import { runInScope } from '../../../../../packages/lizi-im/src/feishu/moduleScope.ts';
import { bindClient } from '../../../../../packages/lizi-im/src/feishu/outbound.ts';
import { loadFeishuSdk } from '../../../../../packages/lizi-im/src/feishu/sdk.ts';
import { createDiscordPlatformFixture } from '../../test-support/discord-platform.mjs';
import { until } from '../../test-support/hook-shared-prefs-fixture.ts';

const { defaultHttpInstance: larkDefaultHttp } = await loadFeishuSdk();

async function fixture(t, legacy = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-transports-'));
  const profileDir = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(root, 'old');
  const drizzle = path.join(profileDir, 'drizzle');
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = prior;
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
  fs.mkdirSync(source);
  fs.mkdirSync(drizzle, { recursive: true });
  const state = { held: false, hold: 0, retired: false, requests: 0, sockets: 0, closes: 0 };
  const proof = {
    target: profileDir, importSource: source,
    assertCurrent() { if (state.cutover) throw Error('CUTOVER'); },
    verifyRetirement: async profile => ({
      profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  };
  const profile = await admitHostProfile(profileDir, drizzle, proof, () => state.held);
  assert.ok(profile.admission);
  cleanup.push(profile.release);
  const lease = legacy ? { profile: profile.admission.profile, assertCurrent: profile.admission.assertCurrent } : profile.admission;
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'owner-a', true);
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'wechat.db'));
  db.exec('CREATE TABLE wechat_sync_state(binding_epoch TEXT, sync_cursor TEXT, is_active INTEGER)');
  cleanup.push(() => db.close());
  const client = { async queryOne(sql) { state.onQuery?.(); return db.prepare(sql).get(); } };
  const wechat = new WechatIM({
    host: {}, getDbClient: () => client, captureAccountGeneration: () => 1,
    isCompatibilityDisabled: () => false,
  });
  const controller = new AbortController();
  const profileHoldGeneration = () => state.hold;
  const scope = () => captureDomesticImOwnership({
    owner: () => 'owner-a', profileHoldGeneration,
    captureLease: (instance, holder) => ({
      ...instance, holder, signal: controller.signal, assertCurrent: lease.assertCurrent, assertDelivery: lease.assertDeliveryCurrent,
    }),
  }, 'host', 'wechat', 'personal');
  const resolvers = new Set();
  const routes = createHostFeishuCompanionRoutes({ root: dir, captureHome: async () => null });
  cleanup.push(bindImRuntimePorts({
    companionRoutes: routes.personal, translate: key => key,
    readDefaults: () => IM_DEFAULT_SETTINGS,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver(handler) {
      resolvers.add(handler);
      return () => resolvers.delete(handler);
    } },
  }));
  const codec = new Map();
  const credentials = {
    encrypt(value) { const id = randomUUID(); codec.set(id, value); state.onEncrypt?.(); return id; },
    decrypt(id) { return codec.get(id); },
  };
  const calls = [];
  class Socket extends EventEmitter {
    connect() { ++state.sockets; queueMicrotask(() => { this.emit('connected'); this.emit('authenticated'); }); }
    disconnect() { ++state.closes; }
  }
  const ports = {
    profileDir, lease, profileHoldGeneration, signal: controller.signal,
    media: () => undefined, files: () => undefined,
    credentials, wechat: () => ({ im: wechat, scope: scope() }),
    async fetch(url, init, check) {
      if (state.discord && new URL(url).origin === 'https://discord.com') {
        check();
        return state.discord.makeRequest(String(url), init);
      }
      assert.equal(new URL(url).hostname, 'api.dingtalk.com');
      state.beforeDispatch?.();
      check();
      ++state.requests;
      await state.reply;
      return Response.json({ accessToken: 'synthetic', expireIn: 7200 });
    },
    stream: () => ({
      config: {}, connected: true, registered: true,
      registerCallbackListener() { return this; },
      async connect() { ++state.sockets; },
      disconnect() { ++state.closes; }, socketCallBackResponse() {},
    }),
    socket: () => new Socket(),
  };
  const bridge = createImTeammateTransportBridge(ports);
  const hold = () => { state.held = true; state.hold++; };
  const expire = mode => {
    if (mode === 'account') commitVolatileAppSession('cloud', 'owner-b');
    if (mode === 'generation') commitVolatileAppSession('cloud', 'owner-a', true);
    if (mode === 'release') profile.release();
    if (mode === 'cutover') state.cutover = true;
    if (mode === 'abort') controller.abort();
    if (mode === 'retirement') state.retired = true;
    if (mode === 'hold') hold();
  };
  const current = () => { if (state.retired) throw Error('IM_RETIRED'); };
  const record = channel => addBotImConnectionRecord({ channel, botId: 'bot-' + channel });
  const open = async channel => {
    const row = await record(channel);
    const live = bridge.create(row, current);
    calls.push({ ...live, row });
    return { row, ...live };
  };
  cleanup.push(async () => {
    for (const { im, orchestrator } of calls) {
      try { await im.dispose(); } finally { orchestrator.unregister(); }
    }
    assert.equal(resolvers.size, 0);
  });
  const files = () => {
    const vault = path.join(profileDir, 'safe-storage');
    return fs.existsSync(vault) ? fs.readdirSync(vault) : [];
  };
  return { state, expire, bridge, files, open, record, current, dir, hold, ports, calls };
}

test('each saved record installs a distinct real companion route without personal IPC', async t => {
  const f = await fixture(t);
  for (const channel of ['imessage', 'feishu', 'telegram', 'wecom', 'discord', 'dingtalk', 'telegram']) {
    const { row, im, kind, orchestrator } = await f.open(channel);
    assert.equal(kind, channel);
    assert.equal(orchestrator.adapter.im, im);
    assert.equal(getImOrchestrator(channel + '#' + row.id)?.adapter, orchestrator.adapter);
    assert.equal(orchestrator.turnRunner.companionBotIdFor('context'), row.botId);
    assert.throws(() => f.bridge.create({ ...row, botId: 'other' }, f.current), /IM_CONNECTION_CHANGED/);
    await im.init();
    assert.equal(im.getStatus().kind, channel === 'imessage' ? 'error' : 'idle', channel);
  }
  assert.deepEqual(f.files(), []);
  assert.equal(f.state.requests + f.state.sockets, 0);
});

test('teammate retirement drains all channels without reading retired credentials for final status', async t => {
  const f = await fixture(t);
  for (const channel of ['imessage', 'feishu', 'telegram', 'dingtalk', 'wecom', 'discord']) {
    await f.open(channel);
  }
  f.expire('retirement');
  while (f.calls.length) {
    const { im, orchestrator, kind, row } = f.calls.shift();
    try { await im.dispose(); } finally { orchestrator.unregister(); }
    assert.ok(!getImOrchestrator(kind + '#' + row.id), kind);
  }
  assert.equal(f.state.requests + f.state.sockets, 0);
  assert.deepEqual(f.files(), []);
});

test('a teammate Discord bot restored by Host never announces going online or offline, even with the saved preference on', async t => {
  const f = await fixture(t);
  const { row, im } = await f.open('discord');
  const prefix = secretKeyPrefixFor(row.id);
  const marker = prefix + 'discord-bot-runtime-active';
  const { secrets } = im.host;
  assert.equal(secrets.write(prefix + 'discord-bot-lifecycle-announcement', 'true'), true);
  assert.equal(secrets.write(marker, String(Date.now())), true);
  await im.init();
  assert.equal(secrets.read(marker), null);
  assert.equal(secrets.write(marker, String(Date.now())), true);
  await im.dispose();
  assert.equal(secrets.read(marker), null);
  assert.equal(secrets.read(prefix + 'discord-bot-lifecycle-announcement'), 'true');
  assert.equal(f.state.requests + f.state.sockets, 0);
});

test('a teammate Discord bot connected by hand on Host stays silent when Host later stops or hands it over', async t => {
  for (const preference of [null, 'true']) {
    await t.test(preference ?? 'unset', async t => {
      const platform = await createDiscordPlatformFixture();
      t.after(platform.close);
      const f = await fixture(t);
      f.state.discord = platform;
      const { row, im } = await f.open('discord');
      const prefix = secretKeyPrefixFor(row.id);
      const { secrets } = im.host;
      if (preference) assert.equal(secrets.write(prefix + 'discord-bot-lifecycle-announcement', preference), true);
      await im.init();
      const linked = await im.setConfig({ token: platform.token, ownerUserId: platform.ownerUserId });
      assert.equal(linked.status.kind, 'connected');
      await until(() => platform.dmTexts().length === 1);
      assert.equal(secrets.read(prefix + 'discord-bot-runtime-active'), null);
      await im.dispose();
      await im.init();
      await until(() => im.getStatus().kind === 'connected');
      await im.dispose();
      assert.deepEqual(platform.dmTexts(), ['settings.discordBot.ownerNotice.linked']);
      assert.equal(secrets.read(prefix + 'discord-bot-runtime-active'), null);
      assert.equal(secrets.read(prefix + 'discord-bot-lifecycle-announcement'), preference);
    });
  }
});

const ding = { appKey: 'fixture-app', appSecret: 'synthetic-ding' };
test('DingTalk HTTP and WeCom sockets publish only inside their own secret prefixes', async t => {
  const f = await fixture(t);
  const a = await f.open('dingtalk');
  const b = await f.open('wecom');
  await a.im.saveCredentials(ding);
  await b.im.setConfig({ botId: 'fixture-wecom', secret: 'synthetic-wecom' });
  for (const { im, row } of [a, b]) {
    assert.equal(im.getStatus().kind, 'connected');
    assert.ok(f.files().some(file => file.includes(secretKeyPrefixFor(row.id))));
  }
  assert.equal(f.state.requests, 1);
  assert.equal(f.state.sockets, 2);
  assert.equal(f.bridge.settingsIdentity().wecomBotId, null);
  f.expire('abort');
  assert.ok(f.state.closes >= 2);
});

test('retirement, account boundaries and lost admission prevent dispatch and vault publication', async t => {
  for (const mode of ['retirement', 'hold', 'generation', 'account', 'cutover', 'release', 'abort']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      const { im, orchestrator } = await f.open('dingtalk');
      const next = await f.record('wecom');
      f.expire(mode);
      assert.throws(() => f.bridge.create(next, f.current));
      assert.throws(() => orchestrator.adapter.sessions.ensureWorkingDir('late'));
      assert.equal(fs.existsSync(path.join(ownerScopedUserDataPath(), 'im-working-dir')), false);
      await assert.rejects(im.saveCredentials(ding));
      assert.equal(f.state.requests + f.state.sockets, 0);
      assert.deepEqual(f.files(), []);
    });
  }
});

test('a hold during encoding prevents publication of the staged DingTalk secret', async t => {
  const f = await fixture(t);
  const { im } = await f.open('dingtalk');
  f.state.onEncrypt = () => {
    assert.equal(f.state.sockets, 1);
    f.hold();
  };
  await assert.rejects(im.saveCredentials(ding));
  assert.ok(f.state.held);
  assert.deepEqual(f.files(), []);
  assert.equal(f.state.sockets, 1);
  assert.equal(f.state.closes, 1);
  assert.equal(im.getStatus().kind, 'idle');
});

test('DingTalk rechecks the original owner at final HTTP dispatch and after a pending probe', async t => {
  for (const when of ['dispatch', 'response']) {
    await t.test(when, async t => {
      const f = await fixture(t);
      const { im } = await f.open('dingtalk');
      const reply = Promise.withResolvers();
      const reached = Promise.withResolvers();
      f.state.reply = reply.promise;
      f.state.beforeDispatch = () => {
        reached.resolve();
        if (when === 'dispatch') f.hold();
      };
      const result = im.saveCredentials(ding);
      const rejection = assert.rejects(result);
      await reached.promise;
      if (when === 'response') f.expire('account');
      reply.resolve();
      await rejection;
      assert.equal(f.state.requests, when === 'dispatch' ? 0 : 1);
      assert.equal(f.state.sockets, 0);
      assert.deepEqual(f.files(), []);
    });
  }
});

test('WeChat rechecks queued unbind before changing the original account file', async t => {
  const f = await fixture(t);
  writeWechatCompanionBinding('bot', f.dir);
  f.state.onQuery = f.hold;
  await assert.rejects(f.bridge.removeWechatCompanionBinding(() => writeWechatCompanionBinding(null, f.dir), () => true));
  assert.equal(readWechatChannelSettings(f.dir).companionBotId, 'bot');
});

test('only a completed WeChat change can cross a hold under the original delivery lease', async t => {
  for (const mode of ['hold', 'account', 'release', 'cutover', 'abort', 'legacy']) {
    await t.test(mode, async t => {
      const f = await fixture(t, mode === 'legacy');
      writeWechatCompanionBinding('bot', f.dir);
      let writes = 0;
      const receipt = f.bridge.removeWechatCompanionBinding(() => {
        writeWechatCompanionBinding(null, f.dir);
        ++writes;
        f.expire(mode === 'legacy' ? 'hold' : mode);
      }, () => true);
      if (mode === 'hold') await receipt;
      else await assert.rejects(receipt);
      assert.equal(writes, 1);
      assert.equal(readWechatChannelSettings(f.dir).companionBotId ?? null, null);
    });
  }
});

const feishuCreds = { appId: 'cli_teammate_guard', appSecret: 'synthetic-feishu', service: 'feishu' };

test('connected Feishu instance rejects late sendText once expired before dispose', async t => {
  for (const mode of ['retirement', 'hold', 'generation', 'account', 'cutover', 'release', 'abort', 'unregister']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      const { im, orchestrator } = await f.open('feishu');
      const originalAdapter = larkDefaultHttp.defaults.adapter;
      t.after(() => { larkDefaultHttp.defaults.adapter = originalAdapter; });
      let sent = 0;
      larkDefaultHttp.defaults.adapter = async config => {
        const ok = data => ({ config, data, status: 200, statusText: 'OK', headers: {} });
        if (config.url?.endsWith('/tenant_access_token/internal')) {
          return ok({ code: 0, tenant_access_token: 'synthetic-feishu-token', expire: 3600 });
        }
        sent++;
        return ok({ code: 0, data: { message_id: 'om_' + sent } });
      };
      runInScope(im.scope, () => bindClient(feishuCreds));
      await im.sendText('ou_target', 'before-expiry');
      assert.equal(sent, 1);
      if (mode === 'unregister') orchestrator.unregister();
      else f.expire(mode);
      await assert.rejects(im.sendText('ou_target', 'late-after-expiry'));
      assert.equal(sent, 1);
    });
  }
});

test('connected Feishu instance rechecks guard between token exchange and message dispatch', async t => {
  for (const mode of ['hold', 'account']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      const { im } = await f.open('feishu');
      const originalAdapter = larkDefaultHttp.defaults.adapter;
      t.after(() => { larkDefaultHttp.defaults.adapter = originalAdapter; });
      let tokenExchanges = 0;
      let sent = 0;
      larkDefaultHttp.defaults.adapter = async config => {
        const ok = data => ({ config, data, status: 200, statusText: 'OK', headers: {} });
        if (config.url?.endsWith('/tenant_access_token/internal')) {
          tokenExchanges++;
          f.expire(mode);
          return ok({ code: 0, tenant_access_token: 'synthetic-feishu-token', expire: 3600 });
        }
        sent++;
        return ok({ code: 0, data: { message_id: 'om_unexpected' } });
      };
      runInScope(im.scope, () => bindClient(feishuCreds));
      await assert.rejects(im.sendText('ou_target', 'blocked-after-token'));
      assert.equal(tokenExchanges, 1);
      assert.equal(sent, 0);
    });
  }
});

test('connected Feishu instance cancels in-flight sendText on lifetime abort or unregister', async t => {
  for (const mode of ['abort', 'unregister']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      const { im, orchestrator } = await f.open('feishu');
      const originalAdapter = larkDefaultHttp.defaults.adapter;
      t.after(() => { larkDefaultHttp.defaults.adapter = originalAdapter; });
      const reached = Promise.withResolvers();
      let observedSignal;
      larkDefaultHttp.defaults.adapter = async config => {
        if (config.url?.endsWith('/tenant_access_token/internal')) {
          return { config, data: { code: 0, tenant_access_token: 'synthetic-feishu-token', expire: 3600 }, status: 200, statusText: 'OK', headers: {} };
        }
        observedSignal = config.signal;
        reached.resolve();
        return new Promise((_resolve, reject) => {
          config.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED', config }));
          }, { once: true });
        });
      };
      runInScope(im.scope, () => bindClient(feishuCreds));
      const pending = im.sendText('ou_target', 'inflight');
      await reached.promise;
      assert.ok(observedSignal);
      assert.equal(observedSignal.aborted, false);
      if (mode === 'unregister') orchestrator.unregister();
      else f.expire('abort');
      await assert.rejects(pending);
      assert.equal(observedSignal.aborted, true);
    });
  }
});
