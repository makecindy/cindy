import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Lark from '@larksuiteoapi/node-sdk';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

import { feishuEvents } from '../events.js';
import { setHost } from '../moduleScope.js';
import * as ownerGuard from '../ownerGuard.js';
import { loadFeishuSdk } from '../sdk.js';
import * as storage from '../storage.js';
import * as wsClient from '../wsClient.js';
import type { IMHost } from '../../types.js';

beforeAll(async () => {
  await loadFeishuSdk();
});

const TEST_CREDENTIALS = {
  appId: 'cli_a1b2c3d4e5f60708',
  appSecret: 'test-app-secret',
  service: 'feishu' as const,
};

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

function encodeLengthDelimited(fieldNumber: number, bytes: Uint8Array): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function encodeStringField(fieldNumber: number, value: string): number[] {
  return encodeLengthDelimited(fieldNumber, Buffer.from(value, 'utf8'));
}

function encodeFrame(frame: {
  seqId?: number;
  logId?: number;
  service: number;
  method: number;
  headers: Array<{ key: string; value: string }>;
  payload?: Uint8Array;
}): Buffer {
  const out: number[] = [
    ...encodeVarint((1 << 3) | 0),
    ...encodeVarint(frame.seqId ?? 0),
    ...encodeVarint((2 << 3) | 0),
    ...encodeVarint(frame.logId ?? 0),
    ...encodeVarint((3 << 3) | 0),
    ...encodeVarint(frame.service),
    ...encodeVarint((4 << 3) | 0),
    ...encodeVarint(frame.method),
  ];
  for (const header of frame.headers) {
    const headerBytes = Uint8Array.from([
      ...encodeStringField(1, header.key),
      ...encodeStringField(2, header.value),
    ]);
    out.push(...encodeLengthDelimited(5, headerBytes));
  }
  if (frame.payload) {
    out.push(...encodeLengthDelimited(8, frame.payload));
  }
  return Buffer.from(out);
}

function readVarint(buf: Buffer, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result >>> 0, pos];
    shift += 7;
  }
  return [result >>> 0, pos];
}

function decodeHeaders(buf: Buffer): Array<{ key: string; value: string }> {
  const headers: Array<{ key: string; value: string }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, afterTag] = readVarint(buf, pos);
    pos = afterTag;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      [, pos] = readVarint(buf, pos);
    } else if (wireType === 2) {
      const [len, afterLen] = readVarint(buf, pos);
      const slice = buf.subarray(afterLen, afterLen + len);
      pos = afterLen + len;
      if (fieldNumber === 5) {
        let hPos = 0;
        let key = '';
        let value = '';
        while (hPos < slice.length) {
          const [hTag, afterHTag] = readVarint(slice, hPos);
          hPos = afterHTag;
          const hField = hTag >>> 3;
          const [hLen, afterHLen] = readVarint(slice, hPos);
          const text = slice.subarray(afterHLen, afterHLen + hLen).toString('utf8');
          hPos = afterHLen + hLen;
          if (hField === 1) key = text;
          if (hField === 2) value = text;
        }
        headers.push({ key, value });
      }
    } else {
      break;
    }
  }
  return headers;
}

async function flushIo(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitForCondition(predicate: () => boolean, maxTicks = 80): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('condition did not become true within allotted I/O ticks');
}

interface MockFeishuGateway {
  endpointUrl: string;
  endpointHits: number;
  connections: WsSocket[];
  pingsPerConnection: number[];
  setEndpointBehavior: (
    behavior:
      | { kind: 'ok'; clientConfig?: { PingInterval: number; ReconnectCount: number; ReconnectInterval: number; ReconnectNonce: number } }
      | { kind: 'stall' }
      | { kind: 'conflict' },
  ) => void;
  setPongEnabled: (enabled: boolean, pongConfig?: { PingInterval: number; ReconnectCount: number; ReconnectInterval: number; ReconnectNonce: number }) => void;
  pushTextMessage: (socket: WsSocket, messageId: string, text: string) => void;
  close: () => Promise<void>;
}

async function startMockFeishuGateway(): Promise<MockFeishuGateway> {
  const defaultConfig = {
    PingInterval: 120,
    ReconnectCount: -1,
    ReconnectInterval: 120,
    ReconnectNonce: 30,
  };
  let endpointBehavior:
    | { kind: 'ok'; clientConfig?: typeof defaultConfig }
    | { kind: 'stall' }
    | { kind: 'conflict' } = { kind: 'ok', clientConfig: defaultConfig };
  let pongEnabled = true;
  let pongClientConfig = {
    PingInterval: 270,
    ReconnectCount: -1,
    ReconnectInterval: 90,
    ReconnectNonce: 30,
  };

  const pendingResponses = new Set<http.ServerResponse>();
  const connections: WsSocket[] = [];
  const pingsPerConnection: number[] = [];
  let endpointHits = 0;

  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    if (req.url === '/callback/ws/endpoint') {
      endpointHits += 1;
      if (endpointBehavior.kind === 'stall') {
        pendingResponses.add(res);
        res.on('close', () => pendingResponses.delete(res));
        return;
      }
      if (endpointBehavior.kind === 'conflict') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 1000040350, msg: 'exceed_conn_limit', data: {} }));
        return;
      }
      const addr = server.address() as AddressInfo;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            URL: `ws://127.0.0.1:${addr.port}/ws?device_id=dev-1&service_id=42`,
            ClientConfig: endpointBehavior.clientConfig ?? defaultConfig,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_test_12345678' } }));
  });

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const connIndex = connections.length;
    connections.push(ws);
    pingsPerConnection.push(0);
    ws.on('message', (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      const headers = decodeHeaders(buf);
      const type = headers.find((h) => h.key === 'type')?.value;
      if (type === 'ping') {
        pingsPerConnection[connIndex] += 1;
        if (pongEnabled) {
          ws.send(
            encodeFrame({
              service: 42,
              method: 0,
              headers: [{ key: 'type', value: 'pong' }],
              payload: Buffer.from(JSON.stringify(pongClientConfig), 'utf8'),
            }),
          );
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    endpointUrl: `http://127.0.0.1:${port}`,
    get endpointHits() {
      return endpointHits;
    },
    connections,
    pingsPerConnection,
    setEndpointBehavior: (behavior) => {
      endpointBehavior = behavior;
    },
    setPongEnabled: (enabled, pongConfig) => {
      pongEnabled = enabled;
      if (pongConfig) pongClientConfig = pongConfig;
    },
    pushTextMessage: (socket, messageId, text) => {
      const eventBody = {
        schema: '2.0',
        header: {
          event_id: `ev_${messageId}`,
          event_type: 'im.message.receive_v1',
          create_time: String(Date.now()),
          token: 'test-token',
          app_id: TEST_CREDENTIALS.appId,
          tenant_key: 'tenant-1',
        },
        event: {
          sender: { sender_id: { open_id: 'ou_owner_verified' } },
          message: {
            message_id: messageId,
            chat_id: 'oc_p2p_chat',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text }),
          },
        },
      };
      socket.send(
        encodeFrame({
          service: 42,
          method: 1,
          headers: [
            { key: 'type', value: 'event' },
            { key: 'message_id', value: messageId },
            { key: 'sum', value: '1' },
            { key: 'seq', value: '0' },
            { key: 'trace_id', value: `trace_${messageId}` },
          ],
          payload: Buffer.from(JSON.stringify(eventBody), 'utf8'),
        }),
      );
    },
    close: async () => {
      for (const res of pendingResponses) {
        res.destroy();
      }
      pendingResponses.clear();
      for (const ws of connections) {
        if (ws.readyState !== ws.CLOSED) {
          ws.terminate();
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Feishu real Lark.WSClient liveness and reconnect recovery', () => {
  let gateway: MockFeishuGateway | null = null;
  let requestSpy: { mockRestore(): void } | null = null;
  const logSpies = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const secrets = new Map<string, string>();
    const host: IMHost = {
      secrets: {
        read: (key) => secrets.get(key) ?? null,
        write: (key, value) => {
          secrets.set(key, value);
          return true;
        },
        remove: (key) => {
          secrets.delete(key);
        },
        isAvailable: () => true,
      },
      ipc: {
        throwIpcError: (_code, message) => {
          throw new Error(message);
        },
        handle: () => {},
        broadcast: () => {},
      },
      paths: {
        feishuMediaDir: '/tmp/cindy-feishu-liveness-test',
      },
      httpPostForm: async () => ({ status: 200, body: {} }),
    };
    setHost(host, logSpies);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await wsClient.stop({ announceOffline: false, reason: 'liveness-test-reset' });
    wsClient.resetInboundDedupeForTest();
    ownerGuard.clear();
    storage.writeOwnerOpenId('ou_owner_verified');
    ownerGuard.loadFromDisk();
    gateway = await startMockFeishuGateway();
    const baseUrl = gateway.endpointUrl;
    const origRequest = Lark.defaultHttpInstance.request.bind(Lark.defaultHttpInstance);
    requestSpy = vi.spyOn(Lark.defaultHttpInstance, 'request').mockImplementation((opts) => {
      const next = { ...opts };
      if (typeof next.url === 'string' && next.url.includes('/callback/ws/endpoint')) {
        next.url = `${baseUrl}/callback/ws/endpoint`;
      } else if (typeof next.url === 'string' && next.url.includes('/open-apis/bot/v3/info')) {
        return Promise.resolve({ bot: { open_id: 'ou_bot_test_12345678' } });
      }
      return origRequest(next);
    });
  });

  afterEach(async () => {
    await wsClient.stop({ announceOffline: false, reason: 'liveness-test-cleanup' });
    requestSpy?.mockRestore();
    requestSpy = null;
    if (gateway) {
      await gateway.close();
      gateway = null;
    }
    vi.useRealTimers();
  });

  it('recovers from a half-open silent socket within 45s despite 120s/270s server PingInterval and delivers new messages', async () => {
    const receivedTexts: string[] = [];
    const onMessage = (ev: { text: string }) => receivedTexts.push(ev.text);
    const reconnected = Promise.withResolvers<void>();
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'connected') reconnected.resolve();
    };
    feishuEvents.on('message', onMessage);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);

    try {
      const started = wsClient.start(TEST_CREDENTIALS, { announceLifecycle: false });
      await expect(started).resolves.toBe('connected');
      expect(gateway!.connections).toHaveLength(1);
      if (gateway!.pingsPerConnection[0] === 0) await once(gateway!.connections[0], 'message');
      expect(gateway!.pingsPerConnection[0]).toBe(1);
      await flushIo();

      gateway!.setPongEnabled(false);

      await vi.advanceTimersByTimeAsync(29_999);
      await flushIo();
      expect(gateway!.pingsPerConnection[0]).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitForCondition(() => gateway!.pingsPerConnection[0] === 2);

      await vi.advanceTimersByTimeAsync(14_999);
      await flushIo();
      expect(gateway!.connections.length).toBe(1);

      gateway!.setPongEnabled(true);
      await vi.advanceTimersByTimeAsync(1);
      await flushIo();
      expect(wsClient.getCurrentStatus()).toBe('reconnecting');
      expect(logSpies.warn).toHaveBeenCalledWith(
        '[feishu/sdk-warn]',
        expect.stringContaining('no pong/inbound within 15s of last ping'),
      );

      feishuEvents.on('status', onStatus);
      await vi.advanceTimersByTimeAsync(2_500);
      await reconnected.promise;
      expect(gateway!.connections).toHaveLength(2);
      expect(wsClient.getCurrentStatus()).toBe('connected');
      await flushIo();

      gateway!.pushTextMessage(gateway!.connections[1], 'om_after_recover_1', 'back online');
      await waitForCondition(() => receivedTexts.includes('back online'));
      expect(receivedTexts).toEqual(['back online']);
    } finally {
      randomSpy.mockRestore();
      feishuEvents.off('message', onMessage);
      feishuEvents.off('status', onStatus);
    }
  });

  it('retries within 15s instead of 120s after /callback/ws/endpoint times out during a network blip', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.2);
    try {
      gateway!.setEndpointBehavior({ kind: 'stall' });
      const started = wsClient.start(TEST_CREDENTIALS, { announceLifecycle: false });
      await waitForCondition(() => gateway!.endpointHits === 1);

      await vi.advanceTimersByTimeAsync(8_000);
      await expect(started).resolves.toBe('error');

      await vi.advanceTimersByTimeAsync(7_000);
      await flushIo();

      await vi.advanceTimersByTimeAsync(1_000);
      await waitForCondition(() => gateway!.endpointHits === 2);

      await vi.advanceTimersByTimeAsync(15_000);
      await flushIo();

      gateway!.setEndpointBehavior({ kind: 'ok' });
      await vi.advanceTimersByTimeAsync(15_000);
      await waitForCondition(() => gateway!.endpointHits === 3 && wsClient.getCurrentStatus() === 'connected');
      expect(gateway!.connections.length).toBe(1);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('keeps pingInterval strictly above pingTimeout when server pushes a too-short PingInterval', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.2);
    try {
      gateway!.setEndpointBehavior({
        kind: 'ok',
        clientConfig: {
          PingInterval: 10,
          ReconnectCount: -1,
          ReconnectInterval: 120,
          ReconnectNonce: 30,
        },
      });
      gateway!.setPongEnabled(true, {
        PingInterval: 10,
        ReconnectCount: -1,
        ReconnectInterval: 120,
        ReconnectNonce: 30,
      });

      const started = wsClient.start(TEST_CREDENTIALS, { announceLifecycle: false });
      await waitForCondition(() => gateway!.connections.length === 1 && gateway!.pingsPerConnection[0] === 1);
      await expect(started).resolves.toBe('connected');
      await flushIo();

      gateway!.setPongEnabled(false);

      await vi.advanceTimersByTimeAsync(19_999);
      await flushIo();
      expect(gateway!.pingsPerConnection[0]).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitForCondition(() => gateway!.pingsPerConnection[0] === 2);

      gateway!.setPongEnabled(true);
      await vi.advanceTimersByTimeAsync(15_000);
      await flushIo();
      expect(wsClient.getCurrentStatus()).toBe('reconnecting');
      expect(logSpies.warn).toHaveBeenCalledWith(
        '[feishu/sdk-warn]',
        expect.stringContaining('no pong/inbound within 15s of last ping'),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      await waitForCondition(() => gateway!.connections.length === 2 && wsClient.getCurrentStatus() === 'connected');
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('still stops immediately on exceed_conn_limit without triggering a reconnect storm', async () => {
    const onConflict = vi.fn();
    feishuEvents.on('conflict', onConflict);
    try {
      gateway!.setEndpointBehavior({ kind: 'conflict' });
      const started = wsClient.start(TEST_CREDENTIALS, { announceLifecycle: false });
      await expect(started).resolves.toBe('conflict');
      expect(wsClient.getCurrentStatus()).toBe('conflict');
      expect(onConflict).toHaveBeenCalledOnce();

      const hitsAtConflict = gateway!.endpointHits;
      await vi.advanceTimersByTimeAsync(60_000);
      await flushIo();
      expect(gateway!.endpointHits).toBe(hitsAtConflict);
    } finally {
      feishuEvents.off('conflict', onConflict);
    }
  });
});
