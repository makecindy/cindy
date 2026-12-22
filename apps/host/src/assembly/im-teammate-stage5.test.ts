import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { BotImConnectionRecord } from '../../../desktop/src/shared/botImConnection.js';
import type { BotImConnectionAddPorts } from '../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import { createImTeammateStage5, IM_TEAMMATE_STAGE5_CHANNELS, type ImTeammateStage5Ports } from './im-teammate-stage5.js';

async function fixture(t: TestContext, options: { opener?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-im-teammate-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const file = path.join(root, 'bot-im-connections.json');
  const records = new Map<string, BotImConnectionRecord>();
  const persist = () => writeFile(file, JSON.stringify([...records.values()]));
  await persist();
  const state = { leased: true, ownerId: 'owner-a', holdGeneration: 1, starts: 0, opened: [] as string[], refreshes: 0, wecomAdds: 0, revokeOnDefaults: false,
    successor: null as BotImConnectionAddPorts | null, feishuPayload: null as { assertWritable?: () => void } | null,
    onAdopt: () => {}, onWecomAdd: () => {}, onSetConfig: () => {}, wecomSwapped: false, wecomClosed: false, removals: { original: [] as string[], successor: [] as string[] } };
  const admission = { assertCurrent() { if (!state.leased) throw new Error('lease retired'); } };
  let hook = (_stage: string) => {};
  const telegram = {
    setConfig: async () => { state.starts += 1; state.onSetConfig(); return { status: { kind: 'connected' } }; },
    getStatus: () => ({ kind: 'connected' }), onStatusChange: () => () => {}, botContextId: 'tg-1',
    getConfigState: () => ({ botUsername: 'bot', ownerUserId: '42' }),
  };
  const live = new Map<string, unknown>();
  const connections: BotImConnectionAddPorts = {
    assertWritable: () => undefined,
    readBotStatus: async () => 'active',
    identityInUse: channel => [...records.values()].some(record => record.channel === channel),
    addRecord: async input => {
      const record = { id: String(records.size + 1).padStart(12, '0'), botId: input.botId, channel: input.channel, createdAt: 1 } as BotImConnectionRecord;
      records.set(record.id, record);
      await persist();
      hook('recorded');
      return record;
    },
    updateRecord: async (id, patch) => { records.set(id, { ...records.get(id)!, ...patch } as BotImConnectionRecord); await persist(); return records.get(id)!; },
    removeRecord: async id => { records.delete(id); await persist(); },
    readRecord: id => records.get(id) ?? null,
    live: id => live.get(id) as never,
    instantiate: record => { const transport = { kind: record.channel, im: telegram }; live.set(record.id, transport); return transport as never; },
    release: async id => { live.delete(id); },
    purgeSecrets: () => undefined,
    readSecret: () => JSON.stringify({ serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'a@example.com', listenHost: '127.0.0.1', listenPort: 4321, chatGuids: ['iMessage;-;+15550100'] }),
    secretKeyPrefix: id => `${id}:`,
    listKnownGroups: async () => [],
    withBotLock: (_botId, run) => run(),
    instantiateMissing: true,
    broadcast: () => undefined,
    listPayload: () => ({ connections: [] }) as never,
  };
  let selectReply: Promise<void> = Promise.resolve();
  const manager = {
    providerBindStart: () => true, providerBindCancel: () => true, providerBindSelect: () => selectReply,
    openProviderAction: async () => true, cancelPendingBind: () => undefined,
    getTelegramBehavior: async () => ({ bindingId: 'b1', groupActivation: {} }),
    snapshot: () => ({ telegram: { binding: null } }),
  };
  let polled: ((value: unknown) => void) | null = null;
  const wecomPort = (removals: string[]) => ({
    readBotStatus: async () => 'active', ownerKey: () => 'local-owner', isOwnerBoundaryPending: () => false, assertWritable: () => undefined,
    request: async () => ({ scode: 'sc', verificationUrl: 'u', qrPageUrl: 'q', expiresIn: 600, interval: 1 }) as never,
    poll: () => new Promise(done => { polled = done; }) as never,
    addConnection: async () => { state.wecomAdds += 1; state.onWecomAdd(); return { connection: { id: 'bic_w' } }; },
    removeConnection: async (id: string) => { removals.push(id); }, onStatus: () => undefined, log: { warn: () => undefined },
  });
  const wecom = { original: wecomPort(state.removals.original), successor: wecomPort(state.removals.successor) };
  const activations: Array<{ input: unknown; guard: () => void }> = [];
  const ports: ImTeammateStage5Ports = {
    admission: () => admission,
    holder: () => ({ ownerId: state.ownerId, holdGeneration: state.holdGeneration }),
    connections: () => state.successor ?? connections,
    groupActivation: () => async (input, guard) => {
      activations.push({ input, guard });
      guard();
      return { connectionId: input.id, groups: [{ chatId: input.chatId, chatName: null, activation: input.mode }] };
    },
    adoption: () => ({ listAdoptable: async () => ({ bots: [] }), adopt: async (_payload, guard, assertCommittedOwner) => {
      guard();
      state.onAdopt();
      assertCommittedOwner();
      return { ok: true };
    } }),
    wecom: () => (state.wecomClosed ? null : wecom[state.wecomSwapped ? 'successor' : 'original']),
    sessionAuth: () => ({
      config: () => ({}) as never,
      resolveDefaults: (async () => { if (state.revokeOnDefaults) state.leased = false; return { agentKind: 'pi', model: 'm', providerId: 'p1' }; }) as never,
      checkAuth: async (_row, _snapshot, deps) => { await deps.listProviders(); return { ok: true, missing: null }; },
      authDeps: { listProviders: async () => { state.refreshes += 1; return []; } } as never,
      pluginEngineName: () => null,
    }),
    telegramGroups: () => async () => ({ groups: [] }),
    feishuRegistration: () => async (channel: string, payload: unknown) => { state.feishuPayload = payload as never; return { ok: true, channel }; },
    official: () => ({ manager: () => manager as never, listKnownGroups: async () => [], userScreenOpener: options.opener ?? false }),
  };
  const surface = createImTeammateStage5(ports);
  const call = (channel: (typeof IM_TEAMMATE_STAGE5_CHANNELS)[number], payload?: unknown) =>
    Promise.resolve().then(() => surface.bindings[channel]([payload], {} as never));
  return {
    state, records, file, live, surface, call, ports, activations,
    on(next: (stage: string) => void) { hook = next; },
    deliver: (url: string) => surface.deliverOfficialUrl('telegram', url, opened => { state.opened.push(opened); }),
    setSelectReply(next: Promise<void>) { selectReply = next; },
    landWecom: () => polled?.({ status: 'success', result: { botId: 'wb', secret: 's' } }),
  };
}

const telegramInput = { botId: 'bot-1', channel: 'telegram', token: '123456:AAAAAAAAAAAAAAAAAAAAAAAA', ownerUserId: '42' };
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test('exposes exactly the 21 teammate keys and stays closed without a writer admission or runtime holder', async t => {
  assert.equal(new Set(IM_TEAMMATE_STAGE5_CHANNELS).size, 21);
  const f = await fixture(t);
  const closed = createImTeammateStage5({ ...f.ports, admission: () => null });
  for (const channel of IM_TEAMMATE_STAGE5_CHANNELS)
    await assert.rejects(Promise.resolve().then(() => closed.bindings[channel]([{ id: 'bic_1', provider: 'telegram' }], {} as never)), /UNSUPPORTED_CAPABILITY/);
  const noRuntime = createImTeammateStage5({ ...f.ports, connections: () => null });
  await assert.rejects(Promise.resolve().then(() => noRuntime.bindings['botImConnection:add']([telegramInput], {} as never)), /UNSUPPORTED_CAPABILITY/);
});

test('T1: a hold change after the record lands rolls back with zero transport starts and identical JSON bytes', async t => {
  const f = await fixture(t);
  const before = await readFile(f.file);
  f.on(stage => { if (stage === 'recorded') f.state.holdGeneration += 1; });
  await assert.rejects(f.call('botImConnection:add', telegramInput), /IM writer changed/);
  assert.equal(f.state.starts, 0);
  assert.deepEqual(await readFile(f.file), before);
  f.on(() => {});
  await f.call('botImConnection:add', telegramInput);
  assert.equal(f.state.starts, 1);
  await assert.rejects(f.call('botImConnection:add', telegramInput), /TOKEN_IN_USE/);
  assert.equal(f.state.starts, 1);
});

test('T1: an account switch mid-add never touches or returns the successor connections', async t => {
  const f = await fixture(t);
  const touched: string[] = [];
  f.on(stage => {
    if (stage !== 'recorded') return;
    f.state.ownerId = 'owner-b';
    f.state.successor = new Proxy({}, { get: (_target, key) => { touched.push(String(key)); return () => undefined; } }) as BotImConnectionAddPorts;
  });
  await assert.rejects(f.call('botImConnection:add', telegramInput), /IM writer changed/);
  assert.deepEqual(touched, []);
  assert.equal(f.state.starts, 0);
});

test('T3: the Feishu QR registration carries the original write lease into the background run', async t => {
  const f = await fixture(t);
  await f.call('feishuBot:registration-begin', { service: 'feishu' });
  assert.doesNotThrow(() => f.state.feishuPayload?.assertWritable?.());
  f.state.holdGeneration += 1;
  assert.throws(() => f.state.feishuPayload?.assertWritable?.(), /IM writer changed/);
});

test('group activation validates its target, needs the teammate writer and hands the live guard to the commit', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call('botImConnection:set-group-activation', { id: 'bad', chatId: '-100', mode: 'always' }), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.call('botImConnection:set-group-activation', { id: '000000000001', chatId: 'not a chat', mode: 'always' }), { code: 'INVALID_PARAMS' });
  assert.equal(f.activations.length, 0);
  assert.deepEqual(await f.call('botImConnection:set-group-activation', { id: '000000000001', chatId: '-100', mode: 'always' }),
    { connectionId: '000000000001', groups: [{ chatId: '-100', chatName: null, activation: 'always' }] });
  assert.deepEqual(f.activations[0]!.input, { id: '000000000001', chatId: '-100', mode: 'always' });
  f.state.holdGeneration += 1;
  assert.throws(() => f.activations[0]!.guard(), /IM writer changed/);
  const closed = createImTeammateStage5({ ...f.ports, groupActivation: () => null });
  await assert.rejects(Promise.resolve().then(() => closed.bindings['botImConnection:set-group-activation']([
    { id: '000000000001', chatId: '-100', mode: 'always' }], {} as never)), /UNSUPPORTED_CAPABILITY/);
  assert.equal(f.activations.length, 1);
});

test('T4: Host refuses an iMessage update when it does not hold the listener', async t => {
  const f = await fixture(t);
  f.records.set('00000000beef', { id: '00000000beef', botId: 'bot-1', channel: 'imessage', createdAt: 1 } as BotImConnectionRecord);
  await assert.rejects(f.call('botImConnection:update-imessage-config', { id: '00000000beef', config: { serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'b@example.com', listenHost: '127.0.0.1', listenPort: 4321, chatGuids: ['iMessage;-;+15550100'] } }), /UNSUPPORTED_CAPABILITY/);
  assert.equal(f.live.size, 0);
});

test('T3: a WeCom success that lands after a hold change adds no connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  await f.call('botImConnection:wecom-registration-begin', { botId: 'bot-1' });
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  f.state.holdGeneration += 1;
  f.landWecom();
  await settle();
  assert.equal(f.state.wecomAdds, 0);
  await f.call('botImConnection:wecom-registration-begin', { botId: 'bot-1' });
  t.mock.timers.tick(1000);
  await settle();
  f.landWecom();
  await settle();
  assert.equal(f.state.wecomAdds, 1);
});

test('T3: a WeCom rollback stays on the original executor and stops once the lease is lost', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const cancel = () => f.surface.bindings['botImConnection:wecom-registration-cancel']([{}], {} as never);
  for (const swap of [() => { f.state.holdGeneration += 1; }, cancel]) {
    await f.call('botImConnection:wecom-registration-begin', { botId: 'bot-1' });
    t.mock.timers.tick(1000);
    await settle();
    f.state.onWecomAdd = () => { f.state.wecomSwapped = true; swap(); };
    f.landWecom();
    await settle();
    f.state.wecomSwapped = false;
  }
  assert.deepEqual(f.state.removals, { original: ['bic_w'], successor: [] });
});

test('T3: releasing the Host IM runtime during WeCom polling retires cleanly without unhandled rejection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  await f.call('botImConnection:wecom-registration-begin', { botId: 'bot-1' });
  f.state.wecomClosed = true;
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(rejections, []);
  assert.equal(f.state.wecomAdds, 0);
});

test('adopt: a committed adoption is delivered across a hold renewal of the same owner but not to another owner', async t => {
  const f = await fixture(t);
  f.state.onAdopt = () => { f.state.holdGeneration += 1; };
  assert.deepEqual(await f.call('botImConnection:adopt', {}), { ok: true });
  f.state.onAdopt = () => { f.state.ownerId = 'owner-b'; };
  await assert.rejects(f.call('botImConnection:adopt', {}), /IM writer changed/);
  f.state.ownerId = 'owner-a';
  f.state.onAdopt = () => { f.state.leased = false; };
  await assert.rejects(f.call('botImConnection:adopt', {}), /lease retired/);
});

test('T1: a rollback purges nothing once the original admission is retired while the transport is released', async t => {
  for (const retire of [true, false]) {
    const f = await fixture(t);
    const port = f.ports.connections()!;
    const purged = t.mock.method(port, 'purgeSecrets');
    const removed = t.mock.method(port, 'removeRecord');
    t.mock.method(port, 'release', async () => { f.state.leased = !retire; });
    f.state.onSetConfig = () => { f.state.holdGeneration += 1; };
    await assert.rejects(f.call('botImConnection:add', telegramInput), /IM writer changed/);
    assert.deepEqual([purged.mock.callCount(), removed.mock.callCount()], retire ? [0, 0] : [1, 1]);
  }
});

test('T5: Host never opens a browser, drops URLs for a stale lane and does not hand select results to B', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call('maker:hook-control:provider-open-action', { provider: 'telegram', action: 'connect' }), /UNSUPPORTED_CAPABILITY/);
  await f.call('maker:hook-control:provider-bind-start', { provider: 'telegram' });
  f.deliver('https://t.me/x');
  const withOpener = await fixture(t, { opener: true });
  await withOpener.call('maker:hook-control:provider-bind-start', { provider: 'telegram' });
  withOpener.state.ownerId = 'owner-b';
  withOpener.deliver('https://t.me/y');
  assert.deepEqual([...f.state.opened, ...withOpener.state.opened], []);
  const held = await fixture(t, { opener: true });
  await held.call('maker:hook-control:provider-bind-start', { provider: 'telegram' });
  held.deliver('https://t.me/z');
  assert.deepEqual(held.state.opened, ['https://t.me/z']);
  let reply!: () => void;
  f.setSelectReply(new Promise<void>(done => { reply = done; }));
  const selected = f.call('maker:hook-control:provider-bind-select', { provider: 'feishu', bindingId: 'b1' });
  await new Promise(resolve => setImmediate(resolve));
  f.state.holdGeneration += 1;
  reply();
  await assert.rejects(selected, /IM writer changed/);
});

test('T5: session auth refreshes providers at most once and not at all after the lease is retired', async t => {
  const f = await fixture(t);
  await f.call('telegramBot:check-session-auth');
  assert.equal(f.state.refreshes, 1);
  f.state.revokeOnDefaults = true;
  await assert.rejects(f.call('discordBot:check-session-auth'), /lease retired/);
  assert.equal(f.state.refreshes, 1);
});
