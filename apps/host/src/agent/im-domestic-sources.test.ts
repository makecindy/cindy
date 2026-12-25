import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import Database from 'better-sqlite3';
import type { IMMessageEvent } from '@cindy/im';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { writeImChatSettings } from '../../../desktop/src/main/im/shared/chatSettingsStore.js';
import { createDomesticImSources, type DomesticImSources } from './im-domestic-sources.js';

type Key = keyof ReturnType<typeof createDomesticImSources>['bindings'];
type Controllers = Parameters<DomesticImSources['attach']>[0];
const config = { botId: 'new-wecom', secret: 'synthetic-wecom' };
const ding = { appKey: 'new-ding', appSecret: 'synthetic-ding' };

function fixture(t: TestContext) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-domestic-'));
  const db = new Database(path.join(profileDir, 'account.sqlite'));
  db.exec("CREATE TABLE account (dataOwnerId TEXT, ownerGeneration INTEGER); INSERT INTO account VALUES ('A',1)");
  const stamp = db.prepare('SELECT * FROM account');
  const owner = { dataOwnerId: 'A', ownerGeneration: 1 };
  const slot = new AbortController();
  const bot = new AbortController();
  const caller = new AbortController();
  const values = new Map<string, string>();
  const states: string[] = [];
  const events: string[] = [];
  const calls = { http: 0, streams: 0, closes: 0, writes: 0, detached: 0 };
  const state = {
    hold: 1, profile: true, pending: false, blocked: false, slotHeld: false, auto: true, handed: true,
    beforeStream: () => {}, onEncrypt: () => {}, onChange: () => {}, onBroadcast: () => {},
  };
  class Socket extends EventEmitter {
    connect() { sockets.push(this); if (state.auto) queueMicrotask(() => { this.emit('connected'); this.emit('authenticated'); }); }
    disconnect() { ++calls.closes; }
    async disconnectAndWait() { this.disconnect(); }
  }
  const sockets: EventEmitter[] = [];
  let attached: Controllers | undefined;
  let reply: (() => boolean) | undefined;
  const assertDelivery = () => { if (!state.handed) throw new Error('not handed off'); };
  const lease = {
    owner: 'A', holder: 'host', signal: slot.signal, bot: 'personal', assertDelivery,
    assertCurrent() {
      assertDelivery();
      if (state.slotHeld) throw new Error('slot held');
    },
  } as const;
  const ports: DomesticImSources = {
    profileDir, readOwnerStamp: () => stamp.get() as typeof owner, isOwnerBoundaryPending: () => state.pending,
    profileHoldGeneration: () => state.hold,
    assertProfileCurrent() { if (!state.profile) throw new Error('lost profile'); },
    assertWritable() { if (state.blocked) throw new Error('held'); },
    slots: { dingtalk: { ...lease, platform: 'dingtalk' }, wecom: { ...lease, platform: 'wecom' } },
    captureBot: instance => ({ ...lease, ...instance, signal: bot.signal }),
    credentials: {
      encrypt(value) {
        state.onEncrypt();
        const id = randomUUID();
        values.set(id, value);
        calls.writes++;
        return id;
      },
      decrypt(id) { return values.get(id)!; },
    },
    attach(controllers) { attached = controllers; return () => { calls.detached++; }; },
    media: undefined, files: undefined,
    personalChannelChanged(name) { events.push(name); state.onChange(); },
    broadcast(key, payload) {
      if (key === 'wecomBot:registration-status') states.push((payload as { status: string }).status);
      state.onBroadcast();
    },
    fetch: async (input, _init, beforeDispatch) => {
      beforeDispatch?.();
      ++calls.http;
      const url = new URL(String(input));
      if (url.host === 'api.dingtalk.com') {
        state.beforeStream();
        return Response.json({ accessToken: 'synthetic' });
      }
      assert.equal(url.host, 'work.weixin.qq.com');
      return Response.json({ data: url.pathname.endsWith('generate')
        ? { scode: 'test', auth_url: 'https://work.weixin.qq.com/qr' }
        : { status: 'success', bot_info: { botid: config.botId, secret: config.secret } } });
    },
    stream: () => ({
      config: {}, connected: true, registered: true,
      registerCallbackListener() { return this; },
      async connect() { ++calls.streams; },
      disconnect() { ++calls.closes; },
      async disconnectAndWait() { this.disconnect(); }, socketCallBackResponse() {},
    }),
    socket: () => new Socket() as never,
  };
  const source = createDomesticImSources(ports);
  t.after(async () => {
    try { await source.dispose(); } finally { db.close(); fs.rmSync(profileDir, { recursive: true, force: true }); }
  });
  const invoke = async (key: Key, ...args: unknown[]) => source.bindings[key](args, {
    owner, signal: caller.signal, caller: 'local', registerReplyCheck(check) { reply = check; },
  });
  const disk = path.join(profileDir, 'safe-storage');
  const saved = () => fs.existsSync(disk) ? fs.readdirSync(disk).filter(name => name.endsWith('.enc')).sort() : [];
  const root = (id: string) => ownerScopedPath(profileDir, id);
  const switchAccount = (id: string) => db.prepare('UPDATE account SET dataOwnerId=?, ownerGeneration=ownerGeneration+1').run(id);
  return { source, ports, invoke, root, state, slot, bot, caller, events, calls, sockets, saved, states, switchAccount,
    attached: () => attached, canReply: () => reply?.() };
}

test('eleven real commands share their controllers, scoped storage and personal cleanup', async t => {
  const f = fixture(t);
  assert.equal(Object.keys(f.source.bindings).length, 11);
  for (const id of ['A', 'B']) {
    fs.mkdirSync(f.root(id), { recursive: true });
    for (const channel of ['wecom', 'dingtalk'] as const)
      writePersonalChannelChoice(channel, { companionBotId: 'previous' }, f.root(id));
  }
  await f.source.start('wecom');
  await f.source.start('dingtalk');
  assert.partialDeepStrictEqual(await f.invoke('dingtalkBot:save', ding), { appKey: ding.appKey, hasSecret: true });
  assert.partialDeepStrictEqual(await f.invoke('dingtalkBot:get-state'), { appKey: ding.appKey });
  await f.invoke('dingtalkBot:reconnect');
  assert.equal(f.calls.streams, 2);
  assert.partialDeepStrictEqual(await f.invoke('wecomBot:set-config', config), { botId: config.botId });
  assert.deepEqual(await f.invoke('wecomBot:set-lifecycle-announcement', { enabled: false }), { ok: true, lifecycleAnnouncement: false });
  assert.partialDeepStrictEqual(await f.invoke('wecomBot:get-status'), { botId: config.botId, lifecycleAnnouncement: false });
  await f.invoke('wecomBot:reconnect');
  assert.equal(f.sockets.length, 2);
  assert.equal(f.saved().length, 5);
  assert.equal(f.calls.writes, 5);
  await f.invoke('dingtalkBot:clear');
  await f.invoke('wecomBot:disconnect');
  assert.equal(f.saved().length, 1);
  assert.deepEqual(f.events, ['dingtalk', 'wecom']);
  for (const channel of ['dingtalk', 'wecom'] as const) {
    assert.equal(readPersonalChannelChoice(channel, f.root('A')).companionBotId, null);
    assert.equal(readPersonalChannelChoice(channel, f.root('B')).companionBotId, 'previous');
  }
  await f.source.dispose();
  assert.equal(f.calls.detached, 1);
  assert.equal(f.canReply(), false);
});

for (const mode of ['cancel', 'late-cancel', 'success', 'replaced', 'retired', 'hold', 'generation'] as const) {
  test(`registration ${mode} while opening the socket`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t);
    f.state.auto = false;
    const begin = await f.invoke('wecomBot:registration-begin') as { ok: boolean; runId: number };
    assert.equal(begin.ok, true);
    t.mock.timers.tick(3100);
    await setImmediate();
    assert.equal(f.calls.http, 2);
    assert.equal(f.sockets.length, 1);
    const cancel = (runId: number) => f.invoke('wecomBot:registration-cancel', { runId });
    if (mode === 'cancel') {
      assert.deepEqual(await cancel(begin.runId), { ok: true });
      assert.deepEqual(f.states, ['cancelled']);
      assert.equal(f.calls.closes, 1);
    }
    if (mode === 'retired') f.slot.abort();
    if (mode === 'hold') ++f.state.hold;
    if (mode === 'generation') { f.switchAccount('B'); f.switchAccount('A'); }
    if (mode === 'replaced') {
      await f.invoke('wecomBot:registration-begin');
      await cancel(begin.runId);
    }
    if (mode === 'success') await cancel(begin.runId + 1);
    f.sockets[0]!.emit('connected');
    if (mode === 'late-cancel') await cancel(begin.runId);
    await setImmediate();
    if (mode === 'success') {
      assert.deepEqual(f.states, ['success']);
      await cancel(begin.runId);
      assert.equal(f.calls.closes, 0);
      assert.equal(f.saved().length, 2);
      f.bot.abort();
      assert.equal(f.calls.closes, 1);
    } else {
      assert.deepEqual(f.saved(), []);
      assert.equal(f.calls.writes, 0);
      assert.equal(f.calls.closes, 1);
      assert.ok(!f.states.includes('success'));
    }
    const draining = f.source.dispose();
    t.mock.timers.tick(3100);
    await draining;
  });
}

for (const mode of ['hold', 'profile', 'owner', 'generation', 'boundary', 'retired', 'caller', 'handoff'] as const) {
  test(`committed lifecycle receipt checks ${mode} without replay`, async t => {
    const f = fixture(t);
    f.state.onBroadcast = () => queueMicrotask(() => {
      if (mode === 'hold') { f.state.hold++; f.state.blocked = true; f.state.slotHeld = true; }
      if (mode === 'profile') f.state.profile = false;
      if (mode === 'owner') f.switchAccount('B');
      if (mode === 'generation') { f.switchAccount('B'); f.switchAccount('A'); }
      if (mode === 'boundary') f.state.pending = true;
      if (mode === 'retired') f.slot.abort();
      if (mode === 'caller') f.caller.abort();
      if (mode === 'handoff') f.state.handed = false;
    });
    const result = f.invoke('wecomBot:set-lifecycle-announcement', { enabled: false });
    if (mode === 'hold') assert.deepEqual(await result, { ok: true, lifecycleAnnouncement: false });
    else await assert.rejects(result);
    assert.equal(f.canReply(), mode === 'hold');
    assert.equal(f.saved().length, 1);
    assert.equal(f.calls.writes, 1);
    f.switchAccount('B');
    assert.equal(f.canReply(), false);
  });
}

test('hold during validation prevents stream creation, and during encryption prevents publication', async t => {
  const f = fixture(t);
  f.state.beforeStream = () => { f.state.hold++; };
  await assert.rejects(f.invoke('dingtalkBot:save', ding));
  assert.equal(f.calls.streams, 0);
  assert.equal(f.calls.writes, 0);
  f.state.onEncrypt = () => { f.state.hold++; };
  await assert.rejects(f.invoke('wecomBot:set-lifecycle-announcement', { enabled: true }));
  assert.deepEqual(f.saved(), []);
});

test('a transferred bot loses its socket and the old grant cannot persist a late open', async t => {
  const f = fixture(t);
  f.state.auto = false;
  const result = f.invoke('wecomBot:set-config', config);
  assert.equal(f.sockets.length, 1);
  f.bot.abort();
  f.sockets[0]!.emit('connected');
  await assert.rejects(result);
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.writes, 0);
});

test('a later cleanup needs fresh admission, completed cleanup retains its receipt', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.root('A'), { recursive: true });
  writePersonalChannelChoice('wecom', { companionBotId: 'previous' }, f.root('A'));
  await f.invoke('wecomBot:set-config', config);
  f.state.onBroadcast = () => queueMicrotask(() => f.state.hold++);
  await assert.rejects(f.invoke('wecomBot:disconnect'));
  assert.equal(readPersonalChannelChoice('wecom', f.root('A')).companionBotId, 'previous');
  f.state.onBroadcast = () => {};
  f.state.onChange = () => { f.state.hold++; };
  await f.invoke('wecomBot:disconnect');
  assert.deepEqual(f.events, ['wecom']);
  assert.equal(f.canReply(), true);
});

for (const reason of ['boundary', 'profile', 'hold', 'slot-hold', 'account', 'slot', 'retired'] as const) {
  test(`all commands fail before dispatch after ${reason}`, async t => {
    const f = fixture(t);
    if (reason === 'boundary') f.state.pending = true;
    if (reason === 'profile') f.state.profile = false;
    if (reason === 'hold') f.state.blocked = true;
    if (reason === 'slot-hold') f.state.slotHeld = true;
    if (reason === 'account') f.switchAccount('B');
    if (reason === 'slot') f.slot.abort();
    if (reason === 'retired') await f.source.dispose();
    for (const key of Object.keys(f.source.bindings) as Key[])
      await assert.rejects(f.invoke(key, key === 'dingtalkBot:save' ? ding : config));
    assert.equal(f.calls.http + f.calls.streams + f.calls.writes + f.sockets.length, 0);
    assert.deepEqual(f.saved(), []);
  });
}

test('startup restores the original credentials only for the recorded owner', async t => {
  const f = fixture(t);
  await f.invoke('dingtalkBot:save', ding);
  await f.invoke('wecomBot:set-config', config);
  await f.source.dispose();
  const restart = createDomesticImSources(f.ports);
  try {
    await restart.start('dingtalk');
    await restart.start('wecom');
    assert.equal(f.sockets.length, 2);
    assert.equal(f.calls.streams, 2);
    assert.equal(f.calls.writes, 4);
  } finally { await restart.dispose(); }
  f.switchAccount('B');
  assert.throws(() => createDomesticImSources(f.ports), /UNSUPPORTED_CAPABILITY/);
  const next = createDomesticImSources({ ...f.ports, slots: {
    wecom: { ...f.ports.slots.wecom, owner: 'B' }, dingtalk: { ...f.ports.slots.dingtalk, owner: 'B' },
  } });
  try {
    await next.start('dingtalk');
    await next.start('wecom');
    assert.equal(f.sockets.length, 2);
    assert.equal(f.calls.streams, 2);
    assert.equal(f.calls.writes, 4);
  } finally { await next.dispose(); }
});

test('cancelling an in-flight caller releases its pending socket but not a handed off one', async t => {
  const f = fixture(t);
  f.state.auto = false;
  const result = f.invoke('wecomBot:set-config', config);
  assert.equal(f.sockets.length, 1);
  const rejected = assert.rejects(result);
  f.caller.abort();
  await setImmediate();
  assert.equal(f.calls.closes, 1);
  await rejected;
  assert.deepEqual(f.saved(), []);
  const g = fixture(t);
  await g.invoke('wecomBot:set-config', config);
  g.caller.abort();
  assert.equal(g.calls.closes, 0);
  assert.equal(g.canReply(), false);
});

test('personal WeCom companion member admission follows the selected buddy and group switch', async t => {
  const f = fixture(t);
  await f.invoke('wecomBot:set-config', config);
  const wecom = f.attached()!.wecom;
  assert.equal(wecom.presetOwnerUserId('owner'), true);
  const received: IMMessageEvent[] = [];
  wecom.onMessage(event => { received.push(event); });
  const root = f.root('A');
  const chatId = 'wr-companion';
  const settingsKey = (buddy: string) => `companion.${createHash('sha256')
    .update(JSON.stringify([config.botId, buddy])).digest('hex')}`;
  const sendGroup = async (id: string, sender: string) => {
    f.sockets.at(-1)!.emit('message.text', {
      body: {
        msgid: id, aibotid: config.botId, chattype: 'group', chatid: chatId,
        from: { userid: sender }, msgtype: 'text', text: { content: id },
      },
    });
    for (let i = 0; i < 6; i += 1) await setImmediate();
  };

  writePersonalChannelChoice('wecom', { companionBotId: 'buddy-a' }, root);
  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: true }, null, root);
  await sendGroup('member-a', 'member');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [['member-a', false]]);

  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: false }, null, root);
  await sendGroup('member-off', 'member');
  assert.equal(received.length, 1);

  writeImChatSettings('wecom', settingsKey('buddy-a'), chatId, { members: true }, null, root);
  writePersonalChannelChoice('wecom', { companionBotId: 'buddy-b' }, root);
  await sendGroup('member-other-buddy', 'member');
  assert.equal(received.length, 1);

  writeImChatSettings('wecom', settingsKey('buddy-b'), chatId, { members: true }, null, root);
  await sendGroup('member-b', 'member');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [['member-a', false], ['member-b', false]]);

  writePersonalChannelChoice('wecom', { companionBotId: null }, root);
  await sendGroup('member-no-buddy', 'member');
  assert.equal(received.length, 2);

  await sendGroup('owner-message', 'owner');
  assert.deepEqual(received.map(event => [event.text, event.speaker?.isOwner]), [
    ['member-a', false], ['member-b', false], ['owner-message', true],
  ]);
});
