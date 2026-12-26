import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { WSClient } from '@wecom/aibot-node-sdk';
import { DWClient } from 'dingtalk-stream';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultDingTalkStreamClient,
  createDefaultWecomWSClient,
  createWecomIM,
  type IMHost,
} from './index.js';

afterEach(() => vi.restoreAllMocks());

it('stops DingTalk registration and reconnect before releasing the closing socket', async () => {
  const client = createDefaultDingTalkStreamClient({ appKey: 'bot', appSecret: 'fixture' });
  expect(client).toBeInstanceOf(DWClient);
  expect(client.config).toMatchObject({ clientId: 'bot', clientSecret: 'fixture', keepAlive: true, debug: false });
  const socket = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn() });
  Reflect.set(client, 'socket', socket);
  client.config.autoReconnect = true;
  const cancelled = expect(client.waitForRegistration!()).rejects.toMatchObject({ name: 'AbortError' });
  const released = vi.fn();
  const closing = client.disconnectAndWait!().then(released);
  try {
    await cancelled;
    await setImmediate();
    expect(client.config.autoReconnect).toBe(false);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(released).not.toHaveBeenCalled();
  } finally {
    socket.emit('close');
    await closing;
  }
  expect(released).toHaveBeenCalledTimes(1);
});

function wecomHost(): IMHost {
  const values = new Map([['wecom-bot-id', 'bot'], ['wecom-bot-secret', 'fixture']]);
  const unexpected = (): never => { throw new Error('unexpected side effect'); };
  return {
    secrets: { read: key => values.get(key) ?? null, isAvailable: () => true, write: unexpected, remove: unexpected },
    ipc: { handle: unexpected, broadcast: unexpected, throwIpcError: unexpected },
    paths: { feishuMediaDir: 'unused' },
    httpPostForm: unexpected,
  };
}

it.each(['default', 'injected'])('drains the %s WeCom client and rejects late handshakes', async mode => {
  const connect = vi.spyOn(WSClient.prototype, 'connect').mockReturnThis();
  const disconnect = vi.spyOn(WSClient.prototype, 'disconnect');
  const factory = vi.fn(createDefaultWecomWSClient);
  const im = createWecomIM(wecomHost(), { ipc: false, clientFactory: mode === 'injected' ? factory : undefined });
  await im.init();
  expect(factory).toHaveBeenCalledTimes(mode === 'injected' ? 1 : 0);
  expect(connect).toHaveBeenCalledTimes(1);
  const client = connect.mock.instances[0];
  expect(client).toBeInstanceOf(WSClient);
  const options = Reflect.get(client, 'options');
  expect(options).toMatchObject({ botId: 'bot', secret: 'fixture', maxReconnectAttempts: -1, maxAuthFailureAttempts: 3 });
  const request = { end: vi.fn(), destroy: vi.fn() };
  const socket = Object.assign(new EventEmitter(), { readyState: 1 });
  const finish = options.wsOptions.finishRequest;
  finish(request, socket);
  expect(request.end).toHaveBeenCalledTimes(1);
  const released = vi.fn();
  const closing = im.dispose(true).then(released);
  try {
    await setImmediate();
    expect(released).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    const lateSocket = new EventEmitter();
    finish(request, lateSocket);
    lateSocket.emit('close');
    expect(request.destroy).toHaveBeenCalledTimes(1);
    expect(request.end).toHaveBeenCalledTimes(1);
  } finally {
    socket.emit('close');
    await closing;
  }
  expect(released).toHaveBeenCalledTimes(1);
});

it('refuses strict WeCom handover when no socket was observed', async () => {
  vi.spyOn(WSClient.prototype, 'connect').mockReturnThis();
  const im = createWecomIM(wecomHost(), { ipc: false, clientFactory: createDefaultWecomWSClient });
  await im.init();
  await expect(im.dispose(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
});
