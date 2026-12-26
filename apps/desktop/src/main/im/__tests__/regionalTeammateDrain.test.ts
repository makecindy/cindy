import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { EventDispatcher, WSClient } from '@larksuiteoapi/node-sdk';
import { ConnectionRetry, withConnectionRetryGuard } from '@cindy/im/connection-retry';
import { bindImRuntimePorts, type ImRuntimePorts } from '../shared/runtimePorts.js';
import * as account from '../accountBoundary.js';
import { createBotImTransports } from '../hostCore.js';
import { createBotImTransport } from '../shared/botImTransportFactoryCore.js';
import { wireFeishuOrchestrator } from '../feishu/index.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG, wireTelegramOrchestrator } from '../telegram/index.js';
import { FEISHU_ORCHESTRATOR_CONFIG } from '../shared/feishuOrchestratorConfig.js';
import { DISCORD_ORCHESTRATOR_CONFIG, wireDiscordOrchestrator } from '../discord/index.js';
import { createImOrchestrator } from '../shared/orchestrator.js';
import type { ImChannelAdapter } from '../shared/types.js';
import { createRegionalTeammateDrain } from '../regionalTeammateDrainCore.js';
import { BlueBubblesIM, DiscordIM, FeishuIM, TelegramIM, type IMHost } from '@cindy/im';
import * as locks from '@cindy/maker-core/runtime-owner-lock';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRegionalClientGate, quiesceRegionalSessions, type RegionalPlatform } from '../regionalClientHandoff.js';
import { createRegionalOwnership } from '../regionalOwnershipCore.js';
import { createTeammateImRuntime, type LiveInstance, type BotImTransportInstance } from '../shared/botImConnectionRuntimeCore.js';

vi.mock('../shared/channelDefaultRouteSync', () => ({ createImChannelDefaultRouteSync: () => ({}) }));
vi.mock('../shared/sessionRepo', () => ({ createImSessionRepo: () => ({}) }));
vi.mock('../shared/cardBuilders', () => ({ createCardBuilders: () => ({}) }));
vi.mock('../shared/turnRunner', () => ({ createTurnRunner: () => ({}) }));
vi.mock('../shared/slashCommands', () => ({ createSlashHandlers: () => ({}) }));

let profile: string;
const releases: Array<() => void> = [];
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => join(profile, name),
  activeOwnerScopeKey: () => 'account', isAppSessionBoundaryPending: () => false,
}));
beforeEach(() => {
  profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-drain-')));
  const acquire = locks.createSqliteExclusiveFileLock;
  vi.spyOn(locks, 'createSqliteExclusiveFileLock').mockImplementation((...args) => {
    const lock = acquire(...args);
    releases.push(() => { if (lock.isHeld()) lock.release(); });
    return lock;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  rmSync(profile, { recursive: true, force: true });
});

const channels = ['discord', 'telegram', 'feishu', 'imessage', 'dingtalk', 'wecom'] as const;
const id = (index: number) => String(index + 1).padStart(12, '0');

function fixture() {
  const gate = createRegionalClientGate();
  const calls: string[] = [];
  const modes: (boolean | undefined)[] = [];
  const closing = Promise.withResolvers<void>();
  const startedClose = Promise.withResolvers<void>();
  const edit = Promise.withResolvers<string>();
  const unexpected = (): never => { throw new Error('unexpected side effect'); };
  const state = { busy: false, failure: false, personalFailure: false, sessionFailure: false };
  const connections = Object.fromEntries(channels.map((channel, i) =>
    [id(i), { channel, botId: 'team', botContextId: null, createdAt: i + 1 }]));
  writeFileSync(join(profile, 'bot-im-connections.json'), JSON.stringify({ connections }));
  const runtime = createTeammateImRuntime({
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }, activeOwnerScopeKey: () => 'account', isAppSessionBoundaryPending: () => false,
    captureWriter: () => () => {}, credentials: { read: () => null, remove: unexpected },
    readBotProfileStatus: () => edit.promise, assertWritable: vi.fn(), archiveLanes: unexpected,
    directDeliveryDirectory: unexpected, clearDirectDeliveries: unexpected, readWechatChannelSettings: unexpected,
    writeWechatBinding: unexpected, updateRoutingIdentity: unexpected, onConnectionsChanged: unexpected,
    onWechatSettingsChanged: unexpected,
  });
  runtime.configureBotImConnectionRuntime({
    create(record) {
      const channel = record.channel;
      const im = {
        onStatusChange: () => () => {},
        async init() { calls.push('start:' + channel); },
        async reconnect() { calls.push('reconnect:' + channel); },
        async dispose(strict?: boolean) {
          calls.push('close:' + channel);
          modes.push(strict);
          if (channel === 'telegram') {
            startedClose.resolve();
            await closing.promise;
            if (state.failure) throw new Error('socket failed');
          }
        },
      };
      const orchestrator = {
        turnRunner: { hasActiveWork: () => channel === 'discord' && state.busy },
        async disposeAllSessions() {
          calls.push('sessions:' + channel);
          if (channel === 'discord' && state.sessionFailure) throw new Error('session cleanup failed');
        },
        unregister() { calls.push('exit:' + channel); },
      };
      return gate.wrapTeammate(channel, { im, orchestrator, kind: channel }, () => record.id) as unknown as BotImTransportInstance;
    },
    removeWechatCompanionBinding: vi.fn(), settingsIdentity: vi.fn(), listKnownGroups: vi.fn(),
  });
  const identity = { dataOwnerId: 'account', realm: 'cn', ownerGeneration: 3, profile, instance: 'desktop' };
  const lifetime = { assertCurrent() {} };
  const control = { ...lifetime, assertConnectionCurrent() {}, peerInstance: 'host', connectionId: 'test' };
  const peer = { ...control, peerInstance: 'desktop' };
  const host = createRegionalOwnership('host', { ...identity, instance: 'host' }, lifetime,
    { preflight() {}, assertActive() {}, assertRecovery() {}, assertDrained() {} });
  const enable = () => gate.enable({
    identity, lifetime, control, imStarted: () => true, serialize: job => job(),
    proxy: { authorize: vi.fn(), cancelAuthorization: vi.fn(), chooseDirectory: vi.fn() },
    personal: (['wechat', 'wecom', 'dingtalk'] as RegionalPlatform[]).map(platform => ({
      platform, identity: () => platform, async start() {}, async close() {
        calls.push('personal:' + platform);
        if (platform === 'wechat' && state.personalFailure) throw new Error('close failed');
      },
    })),
    teammates: { ...runtime.regionalTeammates, start: runtime.startBotImConnections },
    quiesce: async () => { calls.push('quiesce'); },
  });
  return { enable, gate, host, peer, edit, calls, modes, closing, startedClose, state, runtime, team: runtime.regionalTeammates };
}

it('fences the full roster before waiting and releases only after sessions, transports and WeChat drain', async () => {
  const { gate, enable, host, peer, edit, runtime, calls, modes, team, state, closing, startedClose } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  expect(calls).toEqual(channels.map(channel => 'start:' + channel));
  const original = runtime.live(id(2))!;
  if (original.kind !== 'feishu') throw Error('missing Feishu');
  state.busy = true;
  const input = { channel: 'telegram' as const, token: 'fixture', ownerUserId: 'user', botId: 'team' };
  const inbound = Promise.withResolvers<void>();
  const accepted = gate.runInbound('discord', () => inbound.promise, 'teammate');
  const queued = expect(runtime.assertBotImConnectionAddable(input)).rejects.toThrow('IM_TEAMMATES_FENCED');
  await setImmediate();
  const pending = gate.handover('move', 1);
  await expect(runtime.startBotImConnections()).rejects.toThrow();
  await expect(runtime.addBotImConnection(input)).rejects.toThrow();
  await expect(runtime.setBotImDiscordChannelAccess(id(0), {})).rejects.toThrow();
  await expect(original.im.reconnect()).rejects.toThrow();
  expect(gate.runInbound('telegram', () => 1, 'teammate')).toBeUndefined();
  expect(gate.runInbound('wechat', () => 1)).toBeUndefined();
  await setImmediate();
  expect(calls).toHaveLength(6);
  edit.resolve('active');
  await queued;
  await setImmediate();
  expect(calls).toHaveLength(6);
  inbound.resolve();
  await accepted;
  await startedClose.promise;
  await setImmediate();
  expect(calls).not.toContain('sessions:discord');
  expect(calls).not.toContain('exit:telegram');
  expect(team.teammatesDrained()).toBeUndefined();
  expect(host.query(peer, 'move')?.phase).toBe('prepare');
  await expect(host.take(peer, 'move', 2)).rejects.toThrow();
  const jitter = Number(process.env.CINDY_TEST_JITTER_MS ?? 0);
  if (jitter) {
    const start = performance.now();
    await delay(jitter);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThan(0);
    process.stdout.write(`drain-delay-ms=${elapsed}\n`);
  }
  state.busy = false;
  closing.resolve();
  const receipt = await pending;
  expect(receipt.phase).toBe('drained');
  expect(team.teammatesDrained()).toEqual({ operationId: 'move', epoch: 2, generation: 3 });
  for (const patch of [{ epoch: 3 }, { operationId: 'another' }, { generation: 4 }])
    expect(() => team.assertDrained({ ...receipt, ...patch })).toThrow();
  expect(runtime.instances.size).toBe(0);
  expect(modes).toEqual(Array(6).fill(true));
  expect(calls).toContain('personal:wechat');
  for (const channel of channels)
    expect(calls.filter(s => s.endsWith(':' + channel) && !s.startsWith('personal:')))
      .toEqual(['start:', 'close:', 'sessions:', 'exit:'].map(prefix => prefix + channel));
  await host.take(peer, 'move', 2);
  host.abort(peer, 'move', 2);
  await gate.reclaim('back', 2);
  expect(team.teammatesDrained()).toBeUndefined();
  expect(runtime.instances.size).toBe(6);
  await expect(original.im.reconnect()).rejects.toThrow();
  expect(calls.filter(s => s.startsWith('start:'))).toHaveLength(12);
  await gate.handover('finish', 3);
});

it.each(['failure', 'timeout'])('keeps the lock and identifies the unconfirmed transport on %s', async kind => {
  const { gate, enable, host, peer, runtime, team, state, closing, startedClose, calls } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = expect(gate.handover('move', 1)).rejects.toThrow(id(1));
  await startedClose.promise;
  if (kind === 'timeout') await vi.advanceTimersByTimeAsync(31000);
  else { state.failure = true; closing.resolve(); }
  await pending;
  expect(gate.phase()).toBe('quarantined');
  await expect(gate.handover('move', 1)).rejects.toThrow(id(1));
  await expect(runtime.startBotImConnections()).rejects.toThrow();
  await expect(gate.handover('other', 1)).rejects.toThrow();
  await expect(gate.handover('move', 2)).rejects.toThrow();
  expect(team.teammatesDrained()).toBeUndefined();
  await expect(host.take(peer, 'move', 2)).rejects.toThrow();
  state.failure = false;
  closing.resolve();
  await setImmediate();
  expect(team.teammatesDrained()).toBeUndefined();
  expect(host.query(peer, 'move')?.phase).toBe('prepare');
  const retry = gate.handover('move', 1);
  const joined = gate.handover('move', 1);
  const [first, second] = await Promise.all([retry, joined]);
  expect(first.phase).toBe('drained');
  expect(second).toEqual(first);
  expect(team.teammatesDrained()).toEqual({ operationId: 'move', epoch: 2, generation: 3 });
  expect(Object.isFrozen(team.teammatesDrained())).toBe(true);
  expect(calls.filter(c => c === 'close:telegram')).toHaveLength(kind === 'failure' ? 3 : 1);
  expect(calls.filter(c => c === 'close:discord')).toHaveLength(1);
  for (const channel of channels) expect(calls.filter(c => c === 'exit:' + channel)).toHaveLength(1);
  await host.take(peer, 'move', 2);
  host.abort(peer, 'move', 2);
});

it('keeps ordinary startup and shutdown when handover is disabled', async () => {
  const { runtime, calls, modes, team, closing, enable } = fixture();
  closing.resolve();
  await runtime.startBotImConnections();
  expect(enable).toThrow('IM_TEAMMATES_ALREADY_STARTED');
  await runtime.stopBotImConnections();
  expect(calls.filter(c => c.startsWith('close:'))).toHaveLength(6);
  expect(runtime.instances.size).toBe(0);
  expect(team.enabled()).toBe(false);
  expect(modes).toEqual(Array(6).fill(undefined));
});

function feishu() {
  const host = { paths: { feishuMediaDir: 'unused' }, secrets: { read: () => null }, ipc: { broadcast: vi.fn() } };
  const im = new FeishuIM(host as unknown as IMHost, { secretKeyPrefix: 'test-', ipc: false });
  im.getStatus();
  const state = [...im.scope.slots].find(([key]) => key.description === 'feishu.ws')![1] as { client: WSClient };
  const client = new WSClient({ appId: 'cli_0000000000000000', appSecret: 'fixture' });
  state.client = client;
  return { im, client };
}

it('waits for CLOSED on the original Lark socket after the SDK removes its listeners', async () => {
  const { im, client } = feishu();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const peer = once(server, 'connection');
  const socket = new WebSocket('ws://127.0.0.1:' + (server.address() as AddressInfo).port);
  try {
    await once(socket, 'open');
    const [remote] = await peer;
    const closed = once(remote, 'close');
    Reflect.get(client, 'wsConfig').setWSInstance(socket);
    await im.dispose(true);
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    await closed;
    expect(remote.readyState).toBe(WebSocket.CLOSED);
  } finally {
    socket.terminate();
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('rejects an in-flight Lark reconnect even if force close resets isConnecting', async () => {
  const { im, client } = feishu();
  Reflect.get(client, 'wsConfig').setWSInstance({ readyState: WebSocket.CLOSED, removeAllListeners: vi.fn(), terminate: vi.fn() });
  Reflect.set(client, 'isConnecting', true);
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(Reflect.get(client, 'isConnecting')).toBe(false);
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
});

it('requires evidence even on repeat strict shutdown and keeps default disposal compatible', async () => {
  const { im, client } = feishu();
  Reflect.set(Reflect.get(client, 'wsConfig'), 'getWSInstance', undefined);
  vi.spyOn(client, 'close').mockImplementation(() => {});
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(feishu().im.dispose()).resolves.toBeUndefined();
});

it('prevents a Discord gateway retry during the 1200 ms wait for an admitted edit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const connect = vi.fn(async () => { throw new Error('controlled offline'); });
  const host = { paths: { feishuMediaDir: 'unused' }, ipc: { broadcast: vi.fn() },
    secrets: { isAvailable: () => true, read: (k: string) => k.endsWith('discord-bot-token') ? 'fixture' : null } };
  const im = new DiscordIM(host as unknown as IMHost, {
    secretKeyPrefix: 'bot-im-000000000001-', ipc: false, gatewayFactory: () => ({ connect, destroy: vi.fn() }) as never,
  });
  const table: LiveInstance[] = [];
  const team = createRegionalTeammateDrain(() => table, async () => { await im.dispose(); table.pop(); });
  team.enable(vi.fn());
  table.push({ record: { id: id(0) }, transport: { kind: 'discord', im } } as LiveInstance);
  const view = team.protect(table[0]!.transport, vi.fn());
  if (view.kind !== 'discord') throw Error('missing Discord');
  await view.im.init();
  expect(connect).toHaveBeenCalledTimes(1);
  const edit = Promise.withResolvers<void>();
  const job = team.guard(() => edit.promise)();
  await setImmediate();
  const drain = team.drain({ operationId: 'move', epoch: 2, generation: 3 }, async () => {});
  await expect(view.im.reconnect()).rejects.toThrow('IM_TEAMMATES_FENCED');
  await vi.advanceTimersByTimeAsync(1200);
  expect(team.teammatesDrained()).toBeUndefined();
  edit.resolve();
  await job;
  await drain;
  expect(connect).toHaveBeenCalledTimes(1);
});

it('checks the original instance before scheduling and dispatch while leaving unguarded timers alone', async () => {
  vi.useFakeTimers();
  let current = false;
  const random = vi.fn(() => 0);
  const retry = vi.fn();
  const timer = withConnectionRetryGuard(() => { if (!current) throw Error('retired'); }, () => new ConnectionRetry({ random }));
  timer.schedule(retry);
  expect(random).not.toHaveBeenCalled();
  current = true;
  timer.schedule(retry);
  expect(random).toHaveBeenCalledOnce();
  current = false;
  new ConnectionRetry().schedule(retry);
  await vi.advanceTimersByTimeAsync(1200);
  expect(retry).toHaveBeenCalledOnce();
});

const round = { operationId: 'transfer', generation: 5, epoch: 12 };

it('waits for every concurrent release, retains the fence and retries only the failed row', async () => {
  const live = new Set<LiveInstance>();
  const slow = Promise.withResolvers<void>();
  const calls: string[] = [];
  let fail = true;
  const team = createRegionalTeammateDrain(() => [...live], async entry => {
    calls.push(entry.record.id);
    if (entry.record.id === id(1)) await slow.promise;
    else if (fail) throw new Error('offline');
    live.delete(entry);
  });
  team.enable(vi.fn());
  for (const key of [id(0), id(1)]) live.add({ record: { id: key } } as LiveInstance);
  const finish = vi.fn(async () => {});
  const settled = vi.fn();
  const result = team.drain(round, finish).catch(settled);
  await setImmediate();
  expect(settled).not.toHaveBeenCalled();
  slow.resolve();
  await result;
  expect(settled).toHaveBeenCalledOnce();
  expect(finish).not.toHaveBeenCalled();
  expect(team.check).toThrow('IM_TEAMMATES_FENCED');
  expect(team.resume).toThrow();
  for (const patch of [{ generation: 6 }, { epoch: 13 }, { operationId: 'other' }])
    await expect(team.drain({ ...round, ...patch }, finish)).rejects.toThrow();
  expect(calls).toEqual([id(0), id(1)]);
  fail = false;
  await team.drain(round, finish);
  expect(calls).toEqual([id(0), id(1), id(0)]);
  expect(finish).toHaveBeenCalledOnce();
  expect(team.teammatesDrained()).toEqual(round);
});

it('does not overlap a timed out finish or certify its late completion', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const team = createRegionalTeammateDrain(() => [], vi.fn());
  team.enable(vi.fn());
  const slow = Promise.withResolvers<void>();
  const finish = vi.fn(() => slow.promise);
  const result = expect(team.drain(round, finish)).rejects.toThrow('IM_TEAMMATES_DRAIN_TIMEOUT');
  await vi.advanceTimersByTimeAsync(30001);
  await result;
  await expect(team.drain(round, finish)).rejects.toThrow();
  expect(finish).toHaveBeenCalledOnce();
  slow.resolve();
  await setImmediate();
  expect(team.teammatesDrained()).toBeUndefined();
  expect(team.check).toThrow();
  await team.drain(round, finish);
  expect(finish).toHaveBeenCalledTimes(2);
  expect(team.teammatesDrained()).toEqual(round);
});

it.each(['pending', 'inbound', 'live'])('rechecks %s after finish before issuing a proof', async kind => {
  const row = { record: { id: id(1) } } as LiveInstance;
  const job = Promise.withResolvers<void>();
  let busy = false;
  const team = createRegionalTeammateDrain(() => busy && kind === 'live' ? [row] : [], vi.fn(),
    () => busy && kind === 'pending' ? [job.promise] : []);
  team.enable(vi.fn());
  const inbound = () => busy && kind === 'inbound' ? [job.promise] : [];
  await expect(team.drain(round, async () => { busy = true; }, inbound)).rejects.toThrow();
  expect(team.teammatesDrained()).toBeUndefined();
  busy = false;
  job.resolve();
  await team.drain(round, async () => {}, inbound);
  busy = true;
  expect(() => team.assertDrained(round)).toThrow();
});

it('accepts a verifiably idle Lark client without a socket only after force close succeeds', async () => {
  const { im, client } = feishu();
  const close = vi.spyOn(client, 'close');
  expect(Reflect.get(client, 'isConnecting')).toBe(false);
  expect(Reflect.get(client, 'wsConfig').getWSInstance() == null).toBe(true);
  await im.dispose(true);
  expect(close).toHaveBeenCalledWith({ force: true });
});

it.each(['missing', 'connecting', 'successor', 'throw'])('requires stable Lark evidence after close: %s', async kind => {
  const { im, client } = feishu();
  const config = Reflect.get(client, 'wsConfig');
  vi.spyOn(client, 'close').mockImplementation(() => {
    if (kind === 'missing') Reflect.set(config, 'getWSInstance', undefined);
    if (kind === 'connecting') Reflect.set(client, 'isConnecting', true);
    if (kind === 'successor') config.setWSInstance({ readyState: WebSocket.OPEN });
    if (kind === 'throw') throw new Error('force failed');
  });
  await expect(im.dispose(true)).rejects.toThrow();
});

it('retains a timed out Lark socket until the original handle becomes CLOSED', async () => {
  const { im, client } = feishu();
  const socket = { readyState: Number(WebSocket.CLOSING), removeAllListeners: vi.fn(), terminate: vi.fn() };
  Reflect.get(client, 'wsConfig').setWSInstance(socket);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const result = expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await vi.advanceTimersByTimeAsync(15001);
  await result;
  expect(Reflect.get(client, 'wsConfig').getWSInstance()).toBeNull();
  let done = false;
  const retried = im.dispose(true).then(() => { done = true; }, error => error);
  await vi.advanceTimersByTimeAsync(25);
  expect(done).toBe(false);
  socket.readyState = WebSocket.CLOSED;
  await vi.advanceTimersByTimeAsync(20);
  expect(await retried).toBeUndefined();
  expect(done).toBe(true);
});

it.each(['draining', 'quarantined', 'remote'])('fences the real iMessage teammate but preserves personal Discord, Telegram and Feishu while %s', async phase => {
  const { gate, enable, state, startedClose, closing } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  const host = { paths: { feishuMediaDir: profile }, secrets: { read: () => null } } as unknown as IMHost;
  const discord = new DiscordIM(host);
  const telegram = new TelegramIM(host);
  const feishu = new FeishuIM(host, { ipc: false });
  const personal = new Map<string, DiscordIM | TelegramIM | FeishuIM>([
    ['discord', discord], ['telegram', telegram], ['feishu', feishu],
  ]);
  const callbacks = [...personal.values()].map(im => ({
    messages: vi.spyOn(im, 'onMessage'), cards: vi.spyOn(im, 'onCardAction'),
  }));
  const dispatch = vi.fn(gate.runInbound);
  const detach = bindImRuntimePorts({
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => vi.fn() },
    runInbound: dispatch, personalTransport: (channel: string) => personal.get(channel),
  } as unknown as ImRuntimePorts);
  const capture = vi.spyOn(account, 'captureImAccountGeneration').mockReturnValue(null);
  const unexpected = (): never => { throw new Error('unexpected transport side effect'); };
  const bots = createBotImTransports(host, {
    storage: () => ({ read: () => null, write: unexpected }), receiver: unexpected, botName: unexpected,
    translate: unexpected, telegramExpired: unexpected, discordExpired: unexpected, resolveImageUrl: unexpected,
    shouldAnnounceFeishuLifecycle: unexpected, discordGatewayOptions: {}, requestAttachment: unexpected,
    finalTextStorage: unexpected, dingTalkFetch: unexpected,
  });
  const inbound = vi.spyOn(BlueBubblesIM.prototype, 'onMessage');
  const team = createBotImTransport({
    id: id(3), channel: 'imessage', botId: 'team', botContextId: null, createdAt: 1,
  }, bots, {} as Parameters<typeof createBotImTransport>[2]);
  const options = { companionBotId: () => 'team', adapterPorts: { ui: { cards: { project: {} } } } as never };
  const bindings = [
    wireDiscordOrchestrator(discord, DISCORD_ORCHESTRATOR_CONFIG, options),
    wireTelegramOrchestrator(telegram, TELEGRAM_ORCHESTRATOR_CONFIG, options),
    wireFeishuOrchestrator(feishu, FEISHU_ORCHESTRATOR_CONFIG, options),
  ];
  const receive = () => inbound.mock.calls[0]![0]({ chatId: 'iMessage;+;group', source: 'personal' } as never);
  try {
    await receive();
    expect(capture).toHaveBeenCalledTimes(1);
    state.failure = phase === 'quarantined';
    const move = gate.handover('move', 1);
    await startedClose.promise;
    if (phase !== 'draining') {
      closing.resolve();
      if (state.failure) await expect(move).rejects.toThrow(id(1));
      else await move;
    }
    try {
      expect(gate.phase()).toBe(phase);
      capture.mockClear();
      await receive();
      expect.soft(capture).not.toHaveBeenCalled();
      expect.soft(dispatch).toHaveBeenLastCalledWith('imessage', expect.any(Function), 'teammate');
      for (const { messages, cards } of callbacks) {
        capture.mockClear();
        await messages.mock.calls[0]![0]({} as never);
        await cards.mock.calls[0]![0]({} as never);
        expect(capture).toHaveBeenCalledTimes(2);
      }
    } finally {
      closing.resolve();
      if (phase === 'draining') await move;
    }
  } finally {
    for (const binding of bindings) binding.unregister();
    team.orchestrator.unregister();
    detach();
  }
});

it('identifies dedicated Feishu messages as teammate inbound even without a personal transport', async () => {
  const host = { paths: { feishuMediaDir: profile }, secrets: { read: () => null } } as unknown as IMHost;
  const im = new FeishuIM(host, { ipc: false });
  const messages = vi.spyOn(im, 'onMessage');
  const dispatch = vi.fn();
  const unexpected = (): never => { throw new Error('unexpected transport'); };
  const detach = bindImRuntimePorts({
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => vi.fn() },
    runInbound: dispatch,
  } as unknown as ImRuntimePorts);
  try {
    const transport = createBotImTransport({
      id: id(3), channel: 'feishu', botId: 'team', botContextId: null, createdAt: 1,
    }, {
      createBotFeishuIM: () => im, createBotTelegramIM: unexpected, createBotDiscordIM: unexpected,
      createBotWecomIM: unexpected, createBotDingTalkIM: unexpected, createBotIMessageIM: unexpected,
    }, { feishu: { ui: { cards: { project: {} } } } as never, telegram: unexpected, discord: unexpected });
    try {
      await messages.mock.calls[0]![0]({} as never);
      expect(dispatch).toHaveBeenCalledWith('feishu', expect.any(Function), 'teammate');
    } finally {
      transport.orchestrator.unregister();
    }
  } finally {
    detach();
    await im.dispose();
  }
});

it('binds message and card admission to the original orchestrator during drain and remote ownership', async () => {
  const { gate, enable, closing, startedClose } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  const known = new Map<string, object>();
  const detach = bindImRuntimePorts({
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => vi.fn() },
    runInbound: gate.runInbound, personalTransport: (channel: string) => known.get(channel),
  } as unknown as ImRuntimePorts);
  const capture = vi.spyOn(account, 'captureImAccountGeneration').mockReturnValue(null);
  function wire(channel: string, teammate: boolean, matched = !teammate) {
    type Callback = (event: unknown) => unknown;
    let message!: Callback;
    let card!: Callback;
    const im = {
      onMessage(handler: Callback) { message = handler; return vi.fn(); },
      onCardAction(handler: Callback) { card = handler; return vi.fn(); },
    };
    const adapter = { channel, im, sessions: { source: channel }, companionLane: vi.fn(),
      output: { kind: 'rich-card', im }, ui: {} } as unknown as ImChannelAdapter;
    if (matched) known.set(channel, im);
    const options = {
      instanceKey: teammate ? channel + Number(matched) : undefined,
      companionBotId: () => 'team', inboundSource: teammate && matched ? 'teammate' as const : undefined,
    };
    const instance = createImOrchestrator(adapter, options);
    return {
      unregister: instance.unregister,
      async receive(allowed: boolean) {
        for (const handler of [message, card]) {
          capture.mockClear();
          await handler({ companionBotId: teammate ? undefined : 'team', source: 'personal' });
          expect(capture).toHaveBeenCalledTimes(allowed ? 1 : 0);
        }
      },
    };
  }
  const external = ['feishu', 'telegram', 'discord', 'slack'];
  const personal = external.map(channel => wire(channel, false));
  const blocked = [wire('discord', true, true), wire('imessage', false, false), ...external.map(channel => wire(channel, true)),
    ...['wecom', 'dingtalk', 'wechat'].map(channel => wire(channel, false))];
  async function verifyFence() {
    for (const im of personal) await im.receive(true);
    for (const im of blocked) await im.receive(false);
    expect(gate.runInbound('discord', () => true)).toBeUndefined();
  }
  const transfer = gate.handover('move', 1);
  try {
    await startedClose.promise;
    await verifyFence();
    closing.resolve();
    await transfer;
    expect(gate.phase()).toBe('remote');
    await verifyFence();
  } finally {
    closing.resolve();
    await transfer;
    for (const im of [...personal, ...blocked]) im.unregister();
    detach();
  }
});

it('preserves successful shutdown steps across a failed session and a failed personal close', async () => {
  const { gate, enable, closing, calls, state, team } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  closing.resolve();
  state.sessionFailure = true;
  await expect(gate.handover('move', 1)).rejects.toThrow(id(0));
  state.sessionFailure = false;
  state.personalFailure = true;
  await expect(gate.handover('move', 1)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(gate.phase()).toBe('quarantined');
  expect(team.teammatesDrained()).toBeUndefined();
  expect(calls.filter(c => c === 'personal:wechat')).toHaveLength(1);
  state.personalFailure = false;
  expect((await gate.handover('move', 1)).phase).toBe('drained');
  expect(calls.filter(c => c === 'close:discord')).toHaveLength(1);
  expect(calls.filter(c => c === 'sessions:discord')).toHaveLength(2);
  expect(calls.filter(c => c === 'personal:wechat')).toHaveLength(2);
  expect(calls.filter(c => c === 'personal:wecom')).toHaveLength(1);
});

it('rejects a successor socket installed between confirmation and clearing the SDK client', async () => {
  const { im, client } = feishu();
  const config = Reflect.get(client, 'wsConfig');
  const close = client.close.bind(client);
  vi.spyOn(client, 'close').mockImplementation(options => {
    close(options);
    queueMicrotask(() => config.setWSInstance({ readyState: WebSocket.OPEN }));
  });
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
});

it('waits for all personal sessions when one channel fails before another has finished', async () => {
  const slow = Promise.withResolvers<void>();
  const failed = vi.fn();
  const result = quiesceRegionalSessions([
    { channel: 'wechat', async disposeAllSessions() { throw new Error('not stopped'); } },
    { channel: 'wecom', disposeAllSessions: () => slow.promise },
  ]).catch(failed);
  await setImmediate();
  expect(failed).not.toHaveBeenCalled();
  slow.resolve();
  await result;
  expect(failed).toHaveBeenCalledWith(new Error('not stopped'));
});

it('retries a failed force close with observable idle state and the same client', async () => {
  const { im, client } = feishu();
  const close = vi.spyOn(client, 'close').mockImplementationOnce(() => { throw new Error('not closed'); });
  await expect(im.dispose(true)).rejects.toThrow('not closed');
  await expect(im.dispose(true)).resolves.toBeUndefined();
  expect(close).toHaveBeenCalledTimes(2);
});

it('keeps the original inbound queue and immutable transfer identity across retries', async () => {
  const team = createRegionalTeammateDrain(() => [], vi.fn());
  team.enable(vi.fn());
  const active = Promise.withResolvers<void>();
  const original = { ...round };
  let busy = false;
  const first = team.drain(original, async () => { throw new Error('not ready'); }, () => busy ? [active.promise] : []);
  original.epoch++;
  await expect(first).rejects.toThrow('not ready');
  await expect(team.drain(original, vi.fn())).rejects.toThrow();
  busy = true;
  const finish = vi.fn(async () => {});
  const next = team.drain(round, finish);
  await setImmediate();
  expect(finish).not.toHaveBeenCalled();
  busy = false;
  active.resolve();
  await next;
  await team.drain(round, finish);
  expect(finish).toHaveBeenCalledOnce();
  expect(team.teammatesDrained()).toEqual(round);
});

it('rolls back a failed Feishu add but blocks handover while the SDK is fetching connection config', async () => {
  const config = Promise.withResolvers<{ ok: boolean }>();
  const connect = vi.fn(async () => true);
  const gate = createRegionalClientGate();
  const removedSecrets: string[] = [];
  writeFileSync(join(profile, 'bot-im-connections.json'), JSON.stringify({ connections: {} }));
  const runtime = createTeammateImRuntime({
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    activeOwnerScopeKey: () => 'account',
    isAppSessionBoundaryPending: () => false,
    captureWriter: () => () => {},
    credentials: { read: () => null, remove: key => removedSecrets.push(key) },
    readBotProfileStatus: async () => 'active',
    assertWritable: vi.fn(),
    archiveLanes: async () => [],
    directDeliveryDirectory: () => profile,
    clearDirectDeliveries: vi.fn(),
    readWechatChannelSettings: () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
    writeWechatBinding: vi.fn(),
    updateRoutingIdentity: async () => null,
    onConnectionsChanged: vi.fn(),
    onWechatSettingsChanged: vi.fn(),
  });
  runtime.configureBotImConnectionRuntime({
    create(record) {
      const { im, client } = feishu();
      vi.spyOn(im, 'saveCredentials').mockImplementation(async () => {
        Reflect.set(client, 'pullConnectConfig', () => config.promise);
        Reflect.set(client, 'connect', connect);
        Reflect.set(client, 'communicate', vi.fn());
        await client.start({ eventDispatcher: new EventDispatcher({}) });
        return { verdict: 'error' as const };
      });
      const orchestrator = {
        turnRunner: { hasActiveWork: () => false },
        async disposeAllSessions() {},
        unregister: vi.fn(),
      };
      return gate.wrapTeammate(record.channel, { im, orchestrator, kind: 'feishu' }, () => record.id) as unknown as BotImTransportInstance;
    },
    removeWechatCompanionBinding: vi.fn(),
    settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, discordToken: null, wecomBotId: null, dingtalkAppKey: null }),
    listKnownGroups: async () => [],
  });
  const identity = { dataOwnerId: 'account', realm: 'cn', ownerGeneration: 3, profile, instance: 'desktop' };
  const lifetime = { assertCurrent() {} };
  const control = { ...lifetime, assertConnectionCurrent() {}, peerInstance: 'host', connectionId: 'test' };
  gate.enable({
    identity, lifetime, control, imStarted: () => true, serialize: job => job(),
    proxy: { authorize: vi.fn(), cancelAuthorization: vi.fn(), chooseDirectory: vi.fn() },
    personal: (['wechat', 'wecom', 'dingtalk'] as RegionalPlatform[]).map(platform => ({
      platform, identity: () => platform, async start() {}, async close() {},
    })),
    teammates: { ...runtime.regionalTeammates, start: runtime.startBotImConnections },
    quiesce: async () => {},
  });
  await gate.reclaim('boot', 0);

  await expect(runtime.addBotImConnection({
    botId: 'team', channel: 'feishu', appId: 'cli_0000000000000000', appSecret: 'fixture', service: 'feishu',
  })).rejects.toThrow('CONNECT_FAILED: error');
  expect(runtime.buildBotImConnectionListPayload().connections).toEqual([]);
  expect(runtime.instances.size).toBe(0);
  expect(removedSecrets.length).toBeGreaterThan(0);
  await expect(gate.handover('move', 1)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(gate.phase()).toBe('quarantined');
  config.resolve({ ok: true });
  await setImmediate();
  expect(connect).toHaveBeenCalledOnce();
});

it('finishes best-effort stopBotImConnections(false) across remaining teammates when one close fails while regional handoff is enabled', async () => {
  const { gate, enable, runtime, calls, modes, state, closing } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  state.failure = true;
  closing.resolve();

  await runtime.stopBotImConnections(false);
  expect(calls.filter(c => c.startsWith('close:'))).toHaveLength(channels.length);
  expect(modes).toEqual(channels.map(() => true));
  expect(runtime.instances.size).toBe(0);

  await expect(runtime.stopBotImConnections(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  state.failure = false;
  await runtime.stopBotImConnections(true);
});
