import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from 'dingtalk-stream';
import { WSClient } from '@wecom/aibot-node-sdk';
import { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { createIM } from '../createIM.js';
import { DingTalkIM } from '../dingtalk/index.js';
import { FeishuIM } from '../feishu/index.js';
import { loadFeishuSdk } from '../feishu/sdk.js';
import { WecomIM } from '../wecom/index.js';
import type { IMHost } from '../types.js';

function fixture() {
  const values: Record<string, string> = {
    'wecom-bot-id': 'bot', 'wecom-bot-secret': 'secret', 'wecom-owner-user-id': 'owner',
    'dingtalk-bot-app-key': 'bot', 'dingtalk-bot-app-secret': 'secret',
    'dingtalk-bot-owner-user-id': 'owner',
  };
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const host: IMHost = {
    secrets: { read: key => values[key] ?? null, isAvailable: () => true,
      write: vi.fn(() => { throw Error('unexpected write'); }), remove: vi.fn(() => { throw Error('unexpected remove'); }) },
    ipc: { handle: (k, fn) => { handlers.set(k, fn); }, broadcast() {}, throwIpcError(code) { throw Error(code); } },
    paths: { feishuMediaDir: 'unused' }, httpPostForm: () => { throw Error('unexpected request'); },
  };
  return { host, handlers };
}

const fetcher = async () => Response.json({ accessToken: 'test', expireIn: 3600 });
async function turn() {
  const jitter = Number(process.env.CINDY_TEST_JITTER_MS ?? 0);
  const start = performance.now();
  await delay(jitter);
  if (jitter) {
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(jitter - 1);
    process.stdout.write(`transport-jitter-ms=${elapsed.toFixed(2)}\n`);
  }
}
const message = { headers: { messageId: '1' }, data: JSON.stringify({
  conversationId: 'a', conversationType: '1', msgId: '1', msgtype: 'text',
  robotCode: 'bot', senderId: 'owner', senderStaffId: 'owner', text: { content: 'hello' },
}) } as DWClientDownStream;

class ControlledConnection extends EventEmitter {
  connected = false;
  entered = Promise.withResolvers<void>();
  closed = Promise.withResolvers<void>();
  disconnect = vi.fn(() => { this.connected = false; });
  async disconnectAndWait() { this.disconnect(); await this.closed.promise; }
}

class Stream extends ControlledConnection {
  config = { autoReconnect: true };
  registered = true;
  handshake = Promise.withResolvers<void>();
  callback?: (msg: DWClientDownStream) => void;
  socketCallBackResponse = vi.fn();
  registerCallbackListener(topic: string, cb: (msg: DWClientDownStream) => void) { if (topic === TOPIC_ROBOT) this.callback = cb; return this; }
  async connect() { this.entered.resolve(); await this.handshake.promise; this.connected = true; }
}

it('waits for a late original DingTalk handshake and its close before another startup', async () => {
  const first = new Stream();
  const create = vi.fn(() => first);
  const im = new DingTalkIM(fixture().host, { clientFactory: create, fetcher });
  const opening = expect(im.init(true)).rejects.toThrow();
  await first.entered.promise;
  expect(first.config.autoReconnect).toBe(false);
  let released = false;
  const drain = im.dispose(true).then(() => { released = true; });
  await expect(im.init(true)).rejects.toThrow();
  first.handshake.resolve();
  await opening;
  expect(first.disconnect.mock.calls.length).toBeGreaterThan(1);
  await turn();
  expect([released, first.connected, create.mock.calls.length]).toEqual([false, false, 1]);
  first.closed.resolve();
  await drain;
});

it('checks the connection and original account before ACK and drains already admitted lane work', async () => {
  const { host } = fixture();
  const client = new Stream();
  client.handshake.resolve();
  const entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
  let owner = 1, enteredCount = 0;
  host.accountScope = { capture: () => owner, isCurrent: id => id === owner, async run(_token, task) {
    enteredCount++; entered.resolve(); await leave.promise; return task();
  } };
  const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
  await im.init(true);
  owner++;
  client.callback!(message);
  await turn();
  expect([client.socketCallBackResponse.mock.calls.length, enteredCount]).toEqual([0, 0]);
  owner--;
  client.callback!(message);
  await entered.promise;
  let released = false;
  const drain = im.dispose(true).then(() => { released = true; });
  client.closed.resolve();
  client.callback!(message);
  await turn();
  expect([released, client.socketCallBackResponse.mock.calls.length, enteredCount]).toEqual([false, 1, 1]);
  leave.resolve();
  await drain;
});

it('keeps the failed original close available to retry and withholds aggregate startup', async () => {
  const stream = new Stream();
  stream.handshake.resolve();
  const close = vi.spyOn(stream, 'disconnectAndWait').mockRejectedValueOnce(Error('still open'));
  const im = createIM([new DingTalkIM(fixture().host, { clientFactory: () => stream, fetcher })]);
  await im.init(true);
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(im.init()).rejects.toThrow();
  expect(stream.connected).toBe(true);
  stream.closed.resolve();
  await im.dispose(true);
  expect([close.mock.calls.length, stream.connected]).toEqual([2, false]);
});

class SocketClient extends ControlledConnection {
  get isConnected() { return this.connected; }
  sendMessage = vi.fn();
  connect() { this.entered.resolve(); return this; }
}

it('requires WeCom authentication and closes a late connection without a lifecycle message', async () => {
  const { host } = fixture();
  const socket = new SocketClient();
  const factory = vi.fn((_options: unknown) => socket as unknown as WSClient);
  const im = new WecomIM(host, { clientFactory: factory, shouldAnnounceLifecycle: () => true });
  const start = expect(im.init(true)).rejects.toThrow();
  await socket.entered.promise;
  expect(factory.mock.calls[0]![0]).toMatchObject({ maxReconnectAttempts: -1, maxAuthFailureAttempts: 3 });
  let released = false;
  const drain = im.dispose(true).then(() => { released = true; });
  socket.connected = true;
  socket.emit('connected');
  socket.emit('authenticated');
  await turn();
  expect([released, socket.isConnected, factory.mock.calls.length]).toEqual([false, false, 1]);
  await expect(im.init(true)).rejects.toThrow();
  expect(socket.sendMessage).not.toHaveBeenCalled();
  socket.closed.resolve();
  await Promise.all([start, drain]);
});

it('retains the original WeCom client on failure and strictly drains it without the configured offline notice', async () => {
  const { host } = fixture();
  const socket = new SocketClient();
  socket.connect = () => {
    socket.connected = true;
    socket.emit('authenticated');
    return socket;
  };
  const im = new WecomIM(host, { clientFactory: () => socket as unknown as WSClient, shouldAnnounceLifecycle: () => true });
  const close = vi.spyOn(socket, 'disconnectAndWait').mockRejectedValueOnce(Error('socket held'));
  await im.init();
  expect(socket.sendMessage).toHaveBeenCalledTimes(1);
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(socket.isConnected).toBe(true);
  await expect(im.init()).rejects.toThrow();
  socket.closed.resolve();
  await im.dispose(true);
  expect([close.mock.calls.length, socket.sendMessage.mock.calls.length]).toEqual([2, 1]);
  expect(host.secrets.remove).not.toHaveBeenCalled();
});

it('rejects missing close or startup proof and preserves best-effort initialization', async () => {
  const { host } = fixture();
  const socket = Object.assign(new EventEmitter(), { connect() {}, disconnect: vi.fn() });
  const unverified = new WecomIM(host, { clientFactory: () => socket as unknown as WSClient });
  await unverified.init();
  await expect(unverified.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  const legacy = { init: vi.fn(async () => {}), registerIpc() {}, async dispose() {} };
  await expect(createIM([legacy]).init(true)).rejects.toThrow('IM_TRANSPORT_START_UNCONFIRMED');
  expect(legacy.init).not.toHaveBeenCalled();
  const im = createIM([new DingTalkIM(host, { fetcher: async () => new Response(null, { status: 401 }) })]);
  await im.init();
  await expect(im.init(true)).rejects.toThrow('IM_TRANSPORT_START_UNCONFIRMED');
  await im.dispose(true);
});

it('waits for the original WeCom registration poll and discards its late credential result', async () => {
  const { host, handlers } = fixture();
  vi.useFakeTimers();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<{ status: number; body: unknown }>();
  host.httpGetJson = async url => {
    if (url.includes('generate')) return { status: 200, body: { data: { scode: 's', auth_url: 'https://work.weixin.qq.com/web' } } };
    entered.resolve();
    return finish.promise;
  };
  try {
    const factory = vi.fn(() => { throw Error('late registration connected'); });
    const im = new WecomIM(host, { clientFactory: factory });
    im.registerIpc();
    await handlers.get('wecomBot:registration-begin')!();
    await vi.advanceTimersByTimeAsync(3100);
    await entered.promise;
    let released = false;
    const drain = im.dispose(true).then(() => { released = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(released).toBe(false);
    finish.resolve({ status: 200, body: { data: { status: 'success', bot_info: { botid: 'new', secret: 's' } } } });
    await drain;
    expect(factory).not.toHaveBeenCalled();
    expect(host.secrets.write).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(['dingtalk', 'wecom'])('confirms the actual %s SDK socket and keeps concurrent live connections at one', async platform => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
  let active = 0, peak = 0;
  const closed = Promise.withResolvers<void>();
  const subscribed = Promise.withResolvers<void>();
  const auth = Promise.withResolvers<void>();
  server.on('connection', socket => {
    peak = Math.max(peak, ++active);
    socket.once('close', () => { active--; closed.resolve(); });
    if (platform === 'dingtalk') {
      subscribed.resolve();
      void auth.promise.then(() => socket.send(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'REGISTERED' } })));
    }
    socket.on('message', async data => {
      const frame = JSON.parse(data.toString());
      if (frame.cmd === 'aibot_subscribe') {
        subscribed.resolve();
        await auth.promise;
        socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: 'ok' }));
      }
    });
  });
  const endpoint = vi.spyOn(DWClient.prototype, 'getEndpoint').mockImplementation(async function(this: DWClient) {
    Reflect.set(this, 'dw_url', url);
    return this;
  });
  const im = platform === 'dingtalk' ? new DingTalkIM(fixture().host, { fetcher }) :
    new WecomIM(fixture().host, { clientFactory: options => new WSClient({ ...options, wsUrl: url }) });
  const releaseClose = Promise.withResolvers<void>();
  const closeStarted = Promise.withResolvers<void>();
  const proto = platform === 'dingtalk' ? DWClient.prototype : WSClient.prototype;
  const original = proto.disconnect;
  const disconnect = vi.spyOn(proto, 'disconnect').mockImplementationOnce(function(this: WSClient & DWClient) {
    closeStarted.resolve();
    void releaseClose.promise.then(() => original.call(this));
  });
  try {
    let ready = false;
    const opening = im.init(true).then(() => { ready = true; });
    await subscribed.promise;
    await turn();
    expect(ready).toBe(false);
    auth.resolve();
    await opening;
    let released = false;
    const retiring = im.dispose(true).then(() => { released = true; });
    await closeStarted.promise;
    await turn();
    expect([active, released]).toEqual([1, false]);
    await expect(im.init(true)).rejects.toThrow();
    releaseClose.resolve();
    await retiring;
    await closed.promise;
    await im.init(true);
    expect(peak).toBe(1);
    await im.dispose(true);
  } finally {
    auth.resolve();
    releaseClose.resolve();
    disconnect.mockRestore();
    endpoint.mockRestore();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('reconnects a strictly started WeCom SDK socket after an established connection drops', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
  let connections = 0;
  const reauthenticated = Promise.withResolvers<void>();
  server.on('connection', socket => {
    const index = ++connections;
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.cmd !== 'aibot_subscribe') return;
      socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: 'ok' }));
      if (index === 1) setImmediate(() => socket.terminate());
      else reauthenticated.resolve();
    });
  });
  const statuses: string[] = [];
  const im = new WecomIM(fixture().host, {
    clientFactory: options => new WSClient({ ...options, wsUrl: url, reconnectInterval: 10 }),
  });
  im.onStatusChange(status => { statuses.push(status.kind); });
  try {
    await im.init(true);
    await reauthenticated.promise;
    await vi.waitFor(() => expect(im.getStatus().kind).toBe('connected'));
    expect(connections).toBe(2);
    expect(statuses).toContain('connecting');
    await im.dispose(true);
    expect(connections).toBe(2);
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('keeps backing off after a strictly started DingTalk connection drops and its first retry fails', async () => {
  vi.useFakeTimers();
  try {
    const streams = [new Stream(), new Stream(), new Stream()];
    for (const stream of streams) { stream.handshake.resolve(); stream.closed.resolve(); }
    vi.spyOn(streams[1]!, 'connect').mockRejectedValue(Error('network unavailable'));
    const create = vi.fn(() => streams[create.mock.calls.length - 1]!);
    const im = new DingTalkIM(fixture().host, { clientFactory: create, fetcher });
    await expect(im.init(true)).resolves.toBeUndefined();
    streams[0]!.connected = false;
    for (let elapsed = 0; elapsed < 30_000 && create.mock.calls.length < 3; elapsed += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(create).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(im.getStatus()).toMatchObject({ kind: 'connected' }));
    await im.dispose(true);
  } finally { vi.useRealTimers(); }
});

it('does not retry a failed strict DingTalk startup in the background', async () => {
  vi.useFakeTimers();
  try {
    const stream = new Stream();
    stream.handshake.resolve();
    stream.closed.resolve();
    vi.spyOn(stream, 'connect').mockRejectedValue(Error('network unavailable'));
    const create = vi.fn(() => stream);
    const im = new DingTalkIM(fixture().host, { clientFactory: create, fetcher });
    await expect(im.init(true)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(create).toHaveBeenCalledTimes(1);
    await im.dispose(true);
  } finally { vi.useRealTimers(); }
});

async function feishuWithGuard() {
  const { WSClient } = await loadFeishuSdk();
  const controller = new AbortController();
  const { host } = fixture();
  const im = new FeishuIM(host, {
    secretKeyPrefix: 'test-',
    ipc: false,
    requestGuard: { signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() },
  });
  im.getStatus();
  const state = [...im.scope.slots].find(([key]) => key.description === 'feishu.ws')![1] as { client: InstanceType<typeof WSClient> };
  const client = new WSClient({ appId: 'cli_0000000000000000', appSecret: 'fixture' });
  state.client = client;
  return { im, client, controller };
}

it('preserves strict close rejection when requestGuard aborts during an in-flight Feishu reconnect', async () => {
  const { im, client, controller } = await feishuWithGuard();
  Reflect.get(client, 'wsConfig').setWSInstance({ readyState: 3, removeAllListeners: vi.fn(), terminate: vi.fn() });
  Reflect.set(client, 'isConnecting', true);
  controller.abort();
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
});

it('preserves strict close rejection when requestGuard aborts with an unverifiable Feishu socket', async () => {
  const { im, client, controller } = await feishuWithGuard();
  Reflect.set(Reflect.get(client, 'wsConfig'), 'getWSInstance', undefined);
  vi.spyOn(client, 'close').mockImplementation(() => {});
  controller.abort();
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
});

it('waits for CLOSED on strict dispose after requestGuard aborts a closing Feishu socket', async () => {
  const { im, client, controller } = await feishuWithGuard();
  const socket = { readyState: 2, removeAllListeners: vi.fn(), terminate: vi.fn() };
  Reflect.get(client, 'wsConfig').setWSInstance(socket);
  const close = vi.spyOn(client, 'close');
  controller.abort();
  let settled = false;
  const disposing = im.dispose(true).then(() => { settled = true; });
  await turn();
  expect(settled).toBe(false);
  socket.readyState = 3;
  await disposing;
  expect(settled).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});

it('does not block non-strict dispose when requestGuard aborts a closing Feishu socket', async () => {
  const { im, client, controller } = await feishuWithGuard();
  const socket = { readyState: 2, removeAllListeners: vi.fn(), terminate: vi.fn() };
  Reflect.get(client, 'wsConfig').setWSInstance(socket);
  controller.abort();
  await expect(im.dispose(false)).resolves.toBeUndefined();
});
