import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import * as Lark from '@larksuiteoapi/node-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { createDefaultDingTalkStreamClient, DingTalkIM, type DingTalkStreamClient } from '../dingtalk/index.js';
import { feishuEvents } from '../feishu/events.js';
import { setHost } from '../feishu/moduleScope.js';
import { loadFeishuSdk } from '../feishu/sdk.js';
import * as feishu from '../feishu/wsClient.js';
import type { IMHost, IMStatus } from '../types.js';
import { createDefaultWecomWSClient, WecomIM } from '../wecom/index.js';

const LOOPBACK = '127.0.0.1';
const RECOVERY_BUDGET_SECONDS = 120;
const TIMEOUT_MS = 15_000;

interface Gateway {
  url: string;
  handshakes: number;
  unanswered: Set<Duplex>;
  dropLiveSocket(): void;
  close(): Promise<void>;
}

interface Channel {
  start(gateway: Gateway): Promise<unknown>;
  stop(): Promise<unknown>;
  replace(): Promise<unknown>;
  statuses: IMStatus[];
}

async function startGateway({ silentHandshake = 0, silentAuthentication = 0 }): Promise<Gateway> {
  const live: WebSocket[] = [];
  const raw = new Set<Duplex>();
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  const gateway: Gateway = {
    url: '',
    handshakes: 0,
    unanswered: new Set(),
    dropLiveSocket: () => live.at(-1)?.terminate(),
    close: async () => {
      for (const socket of raw) socket.destroy();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  server.on('upgrade', (request, socket, head) => {
    gateway.handshakes += 1;
    raw.add(socket);
    socket.on('error', () => socket.destroy());
    const attempt = gateway.handshakes;
    if (attempt === silentHandshake) {
      gateway.unanswered.add(socket);
      socket.once('close', () => gateway.unanswered.delete(socket));
      socket.once('end', () => socket.destroy());
      socket.resume();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      live.push(ws);
      ws.on('message', (data, isBinary) => {
        if (isBinary || attempt === silentAuthentication) return;
        const frame = JSON.parse(data.toString()) as { headers: { req_id: string } };
        ws.send(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  gateway.url = `ws://${LOOPBACK}:${(server.address() as AddressInfo).port}/ws`;
  return gateway;
}

function memoryHost(entries: Record<string, string>): IMHost {
  const secrets = new Map(Object.entries(entries));
  return {
    secrets: {
      read: (name) => secrets.get(name) ?? null,
      write: (name, value) => {
        secrets.set(name, value);
        return true;
      },
      remove: (name) => void secrets.delete(name),
      isAvailable: () => true,
    },
    ipc: {
      throwIpcError: (_code, message) => {
        throw new Error(message);
      },
      handle: () => {},
      broadcast: () => {},
    },
    paths: { feishuMediaDir: '/unused', wecomMediaDir: '/unused' },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
}

function feishuChannel(): Channel {
  const statuses: IMStatus[] = [];
  const record = (status: IMStatus) => void statuses.push(status);
  const connect = (appId: string) => feishu.start(
    { appId, appSecret: 'fake-secret', service: 'feishu' },
    { announceLifecycle: false },
  );
  return {
    statuses,
    start: async (gateway) => {
      const silent = () => {};
      setHost(memoryHost({}), { trace: silent, debug: silent, info: silent, warn: silent, error: silent, fatal: silent });
      await loadFeishuSdk();
      vi.spyOn(Lark.defaultHttpInstance, 'request').mockImplementation(async (options) => {
        if (!options.url?.includes('/callback/ws/endpoint')) return { bot: { open_id: 'ou_fake_bot' } };
        return {
          code: 0,
          msg: 'ok',
          data: {
            URL: `${gateway.url}?device_id=dev-1&service_id=42`,
            ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 120, ReconnectNonce: 30 },
          },
        };
      });
      vi.spyOn(Lark.defaultHttpInstance, 'post').mockResolvedValue({ code: 0, tenant_access_token: 'fake-token', expire: 7200 });
      feishuEvents.on('imStatus', record);
      await connect('cli_a1b2c3d4e5f60708');
    },
    replace: () => connect('cli_b1b2c3d4e5f60708'),
    stop: async () => {
      feishuEvents.off('imStatus', record);
      await feishu.stop({ announceOffline: false });
    },
  };
}

function dingtalkHost(): IMHost {
  return memoryHost({ 'dingtalk-bot-app-key': 'fake-key', 'dingtalk-bot-app-secret': 'fake-secret' });
}

const dingtalkFetcher = async () => new Response(JSON.stringify({ accessToken: 'fake-token', expireIn: 7200 }));

function dingtalkChannel(waitForEndpoint?: () => Promise<void>): Channel {
  const statuses: IMStatus[] = [];
  let im: DingTalkIM | undefined;
  return {
    statuses,
    start: (gateway) => {
      im = new DingTalkIM(
        dingtalkHost(),
        {
          fetcher: dingtalkFetcher,
          clientFactory: (credentials) => {
            const client = createDefaultDingTalkStreamClient(credentials);
            Object.assign(client, {
              getEndpoint: async () => {
                await waitForEndpoint?.();
                return Object.assign(client, { dw_url: gateway.url });
              },
            });
            return client;
          },
        },
      );
      im.onStatusChange((status) => void statuses.push(status));
      return im.init();
    },
    stop: async () => im?.dispose(),
    replace: async () => im?.saveCredentials({ appKey: 'next-key', appSecret: 'next-secret' }),
  };
}

function wecomChannel(): Channel {
  const statuses: IMStatus[] = [];
  let im: WecomIM | undefined;
  return {
    statuses,
    start: (gateway) => {
      im = new WecomIM(
        memoryHost({
          'wecom-bot-id': 'fake-bot',
          'wecom-bot-secret': 'fake-secret',
          'wecom-lifecycle-announcement': '0',
        }),
        { clientFactory: (options) => createDefaultWecomWSClient({ ...options, wsUrl: gateway.url }) },
      );
      im.onStatusChange((status) => void statuses.push(status));
      return im.init();
    },
    stop: async () => im?.dispose(),
    replace: async () => im?.setConfig({ botId: 'next-bot', secret: 'next-secret' }),
  };
}

async function flushIo(): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function advanceUntil(done: () => boolean, seconds: number): Promise<void> {
  await flushIo();
  for (let elapsed = 0; elapsed < seconds && !done(); elapsed += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    await flushIo();
  }
}

function allowLoopbackOnly(): void {
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = (first as { host?: string } | undefined)?.host;
    if (host !== LOOPBACK) throw new Error(`external network blocked: ${host}`);
    return Reflect.apply(connect, this, args) as net.Socket;
  } as typeof connect);
}

function driveHttpTimeoutsWithFakeClock(): void {
  const request = http.request;
  vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, ...rest: unknown[]) => {
    const { timeout, ...untimed } = options;
    const pending = Reflect.apply(request, http, [untimed, ...rest]) as http.ClientRequest;
    if (timeout) {
      const timer = setTimeout(() => pending.emit('timeout'), timeout);
      pending.once('upgrade', () => clearTimeout(timer));
      pending.once('close', () => clearTimeout(timer));
    }
    return pending;
  }) as typeof http.request);
}

let gateway: Gateway | undefined;
let channel: Channel | undefined;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  allowLoopbackOnly();
  driveHttpTimeoutsWithFakeClock();
});

afterEach(async () => {
  await channel?.stop();
  channel = undefined;
  await gateway?.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CHANNELS = [
  ['feishu', feishuChannel],
  ['dingtalk', dingtalkChannel],
  ['wecom', wecomChannel],
] as const;

async function connectThenStall(create: () => Channel, fault: Parameters<typeof startGateway>[0]) {
  const server = await startGateway(fault);
  gateway = server;
  const active = create();
  channel = active;
  const current = () => active.statuses.at(-1)?.kind;

  const started = active.start(server);
  await advanceUntil(() => current() === 'connected', 5);
  await started;
  expect(current()).toBe('connected');
  expect(server.handshakes).toBe(1);

  server.dropLiveSocket();
  await advanceUntil(() => server.handshakes === 2, 30);
  expect(server.handshakes).toBe(2);
  expect(current()).toBe('connecting');
  return { server, active, current };
}

it.each(CHANNELS)('%s leaves connecting after a reconnect handshake gets no answer', async (_name, create) => {
  const { current } = await connectThenStall(create, { silentHandshake: 2 });

  await advanceUntil(() => current() === 'connected', RECOVERY_BUDGET_SECONDS);
  expect(current(), `status ${RECOVERY_BUDGET_SECONDS}s after the stalled handshake`).toBe('connected');
});

it('wecom recovers when the handshake succeeds but authentication gets no answer', async () => {
  const { server, active, current } = await connectThenStall(wecomChannel, { silentAuthentication: 2 });

  await advanceUntil(() => current() === 'connected', RECOVERY_BUDGET_SECONDS);
  expect(current()).toBe('connected');
  expect(server.handshakes).toBe(3);
  expect(active.statuses.map(({ kind }) => kind)).not.toContain('conflict');
});

it.each(CHANNELS.slice(1))('%s keeps an established connection past the deadline', async (_name, create) => {
  const { server, current } = await connectThenStall(create, { silentHandshake: 2 });
  await advanceUntil(() => current() === 'connected', RECOVERY_BUDGET_SECONDS);
  const { handshakes } = server;

  await advanceUntil(() => false, 40);
  expect(current()).toBe('connected');
  expect(server.handshakes).toBe(handshakes);
});

it.each(CHANNELS)('%s releases the stalled handshake and its timers when stopped', async (_name, create) => {
  const { server, active, current } = await connectThenStall(create, { silentHandshake: 2 });
  expect(server.unanswered.size).toBe(1);

  await active.stop();
  await flushIo();
  expect(server.unanswered.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);

  await advanceUntil(() => false, 60);
  expect(server.handshakes).toBe(2);
  if (create !== feishuChannel) expect(current()).toBe('idle');
});

it.each(CHANNELS)('%s replaces credentials without the stalled handshake touching the new connection', async (_name, create) => {
  const { server, active, current } = await connectThenStall(create, { silentHandshake: 2 });
  await advanceUntil(() => false, 5);

  const replaced = active.replace();
  await advanceUntil(() => current() === 'connected', 5);
  await replaced;
  expect(server.unanswered.size).toBe(0);
  expect(server.handshakes).toBe(3);
  const seen = active.statuses.length;

  await advanceUntil(() => false, 12);
  expect(server.handshakes).toBe(3);
  expect(active.statuses.slice(seen)).toEqual([]);
});

it('feishu does not revive a first handshake that was stopped before it was answered', async () => {
  const server = gateway = await startGateway({ silentHandshake: 1 });
  channel = feishuChannel();
  const started = channel.start(server);
  await advanceUntil(() => server.handshakes === 1, 5);

  await channel.stop();
  await started;
  await flushIo();
  expect(server.unanswered.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  await advanceUntil(() => false, 60);
  expect(server.handshakes).toBe(1);
  expect(feishu.getCurrentStatus()).toBe('idle');
});

it('dingtalk starts the handshake deadline only after a pending endpoint request returns', async () => {
  const server = gateway = await startGateway({ silentHandshake: 2 });
  const endpoint = Promise.withResolvers<void>();
  let requests = 0;
  const active = channel = dingtalkChannel(async () => {
    if (server.handshakes === 1) {
      requests += 1;
      await endpoint.promise;
    }
  });
  const current = () => active.statuses.at(-1)?.kind;
  const started = active.start(server);
  await advanceUntil(() => current() === 'connected', 5);
  await started;
  server.dropLiveSocket();
  await advanceUntil(() => requests === 1, 30);
  await advanceUntil(() => false, 60);
  expect(requests).toBe(1);
  expect(server.handshakes).toBe(1);
  expect(current()).toBe('connecting');

  endpoint.resolve();
  await flushIo();
  expect(server.handshakes).toBe(2);
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
  expect(current()).toBe('connecting');
  await vi.advanceTimersByTimeAsync(1);
  await flushIo();
  expect(current()).toBe('error');
  await advanceUntil(() => current() === 'connected', 10);
  expect(server.handshakes).toBe(3);
  expect(current()).toBe('connected');
});

it('dingtalk clears the pending handshake timer when credentials are replaced', async () => {
  const { active, current } = await connectThenStall(dingtalkChannel, { silentHandshake: 2 });
  const replaced = active.replace();
  await advanceUntil(() => current() === 'connected', 5);
  await replaced;
  await active.stop();
  await flushIo();
  expect(vi.getTimerCount()).toBe(0);
});

class ManualStream implements DingTalkStreamClient {
  connected = false;
  registered = false;
  config = { autoReconnect: true };
  opening = Promise.withResolvers<void>();
  disconnect = vi.fn(() => { this.connected = false; });
  socketCallBackResponse = vi.fn();
  registerCallbackListener() { return this; }
  connect() { return this.opening.promise; }
  open() { this.connected = true; this.opening.resolve(); }
}

function manualDingTalk() {
  const streams: ManualStream[] = [];
  const statuses: IMStatus[] = [];
  const im = new DingTalkIM(dingtalkHost(), {
    fetcher: dingtalkFetcher,
    clientFactory: () => {
      const stream = new ManualStream();
      streams.push(stream);
      return stream;
    },
  });
  im.onStatusChange((status) => void statuses.push(status));
  channel = { statuses, start: () => im.init(), stop: () => im.dispose(), replace: async () => {} };
  return { im, streams, statuses };
}

it.each(['resolve', 'reject'] as const)('dingtalk closes a timed-out connection and ignores its late %s', async (outcome) => {
  const { im, streams, statuses } = manualDingTalk();
  const started = im.init();
  await flushIo();
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
  expect(streams[0].disconnect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await started;
  expect(streams[0].disconnect).toHaveBeenCalledTimes(1);
  expect(statuses.at(-1)).toEqual({ kind: 'error', reason: 'DINGTALK_STREAM_CONNECTION_FAILED' });

  await advanceUntil(() => streams.length === 2, 5);
  expect(streams.map(({ config }) => config.autoReconnect)).toEqual([false, false]);
  streams[1].open();
  await flushIo();
  expect(statuses.at(-1)?.kind).toBe('connected');
  const seen = statuses.length;

  if (outcome === 'resolve') streams[0].open();
  else streams[0].opening.reject(new Error('late failure'));
  await flushIo();
  await advanceUntil(() => false, 60);
  expect(streams[0].connected).toBe(false);
  expect(streams[0].disconnect).toHaveBeenCalledTimes(outcome === 'resolve' ? 2 : 1);
  expect(streams[1].connected).toBe(true);
  expect(streams[1].disconnect).not.toHaveBeenCalled();
  expect(statuses.slice(seen)).toEqual([]);
  expect(streams).toHaveLength(2);
});

it.each(['dispose', 'clearCredentials'] as const)('dingtalk clears the deadline on %s while a connection is still opening', async (action) => {
  const { im, streams, statuses } = manualDingTalk();
  const started = im.init();
  await flushIo();
  expect(vi.getTimerCount()).toBe(1);

  await im[action]();
  expect(vi.getTimerCount()).toBe(0);
  streams[0].open();
  await started;
  await flushIo();
  expect(streams[0].connected).toBe(false);
  expect(statuses.at(-1)?.kind).toBe('idle');
  expect(streams).toHaveLength(1);
});
