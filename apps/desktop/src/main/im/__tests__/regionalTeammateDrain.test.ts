import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { ConnectionRetry, withConnectionRetryGuard } from '@cindy/im/connection-retry';
import { createRegionalTeammateDrain } from '../regionalTeammateDrainCore.js';
import { DiscordIM, FeishuIM, type IMHost } from '@cindy/im';
import * as locks from '@cindy/maker-core/runtime-owner-lock';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRegionalClientGate, type RegionalPlatform } from '../regionalClientHandoff.js';
import { createRegionalOwnership } from '../regionalOwnershipCore.js';
import { createTeammateImRuntime, type LiveInstance, type BotImTransportInstance } from '../shared/botImConnectionRuntimeCore.js';

let profile: string;
const releases: Array<() => void> = [];
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (name: string) => join(profile, name),
  activeOwnerScopeKey: () => 'account', isAppSessionBoundaryPending: () => false,
}));
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'team-drain-'));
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
  const state = { busy: false, failure: false };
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
        async disposeAllSessions() { calls.push('sessions:' + channel); },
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
      platform, identity: () => platform, async start() {}, async close() { calls.push('personal:' + platform); },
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
  const accepted = gate.runInbound('discord', () => inbound.promise);
  const queued = expect(runtime.assertBotImConnectionAddable(input)).rejects.toThrow('IM_TEAMMATES_FENCED');
  await setImmediate();
  const pending = gate.handover('move', 1);
  await expect(runtime.startBotImConnections()).rejects.toThrow();
  await expect(runtime.addBotImConnection(input)).rejects.toThrow();
  await expect(runtime.setBotImDiscordChannelAccess(id(0), {})).rejects.toThrow();
  await expect(original.im.reconnect()).rejects.toThrow();
  expect(gate.runInbound('telegram', () => 1)).toBeUndefined();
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
  const { gate, enable, host, peer, runtime, team, state, closing, startedClose } = fixture();
  enable();
  await gate.reclaim('boot', 0);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending = expect(gate.handover('move', 1)).rejects.toThrow(id(1));
  await startedClose.promise;
  if (kind === 'timeout') await vi.advanceTimersByTimeAsync(31000);
  else { state.failure = true; closing.resolve(); }
  await pending;
  closing.resolve();
  await setImmediate();
  expect(gate.phase()).toBe('quarantined');
  await expect(gate.handover('move', 1)).rejects.toThrow(id(1));
  await expect(runtime.startBotImConnections()).rejects.toThrow();
  expect(team.teammatesDrained()).toBeUndefined();
  await expect(host.take(peer, 'move', 2)).rejects.toThrow();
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
});

it('requires evidence even on repeat strict shutdown and keeps default disposal compatible', async () => {
  const { im } = feishu();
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
