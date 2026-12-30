import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkClient, type DeviceLinkClientOptions, type WsLike } from '../client.js';
import { RoutedDeviceLinkClient } from '../routedClient.js';
import { PROTOCOL_VERSION, type Envelope } from '../protocol.js';
import { createDirectRuntimeBridge, createDirectRuntimeHost } from '../directRuntimeBridge.js';
import type { DirectRuntime, DirectRuntimeEvents } from '../directNegotiation.js';

type Handler = (...args: unknown[]) => void;

class RelayWs implements WsLike {
  readonly sent: Envelope[] = [];
  bufferedAmount = 0;
  private readonly handlers = new Map<string, Handler[]>();

  constructor(private readonly relay: TestRelay, readonly ownerId: string) {}

  send(data: string): void {
    const env = JSON.parse(data) as Envelope;
    this.sent.push(env);
    this.relay.route(this.ownerId, this, env);
  }

  close(code = 1000, reason = ''): void {
    this.emit('close', code, reason);
  }

  terminate(): void {
    this.emit('close', 1006, '');
  }

  on(event: string, cb: (...args: never[]) => void): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb as Handler]);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }

  push(env: Envelope): void {
    this.emit('message', { toString: () => JSON.stringify(env) });
  }
}

class TestRelay {
  private readonly members = new Map<string, RelayWs | null>();
  private readonly queue: Array<{ ws: RelayWs; env: Envelope } | { dst: string; env: Envelope }> = [];

  makeWebSocket(deviceId: string): RelayWs {
    const ws = new RelayWs(this, deviceId);
    this.members.set(deviceId, ws);
    setTimeout(() => {
      if (this.members.get(deviceId) === ws) ws.emit('open');
    }, 0);
    return ws;
  }

  disconnect(deviceId: string, code = 1006): void {
    const ws = this.members.get(deviceId);
    if (!ws) return;
    this.members.set(deviceId, null);
    ws.emit('close', code, code === 1012 ? 'service restart' : 'network lost');
  }

  route(senderId: string, ws: RelayWs, env: Envelope): void {
    if (env.kind === 'hello') {
      this.queue.push({
        ws,
        env: {
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: senderId, userId: 'u1' },
        },
      });
      return;
    }
    if (env.kind === 'ping') {
      this.queue.push({ ws, env: { v: PROTOCOL_VERSION, kind: 'pong' } });
      return;
    }
    if (!env.dst) return;
    this.queue.push({ dst: env.dst, env: { ...env, src: senderId } });
  }

  async settle(yieldControl: () => Promise<void> = async () => { await Promise.resolve(); }): Promise<void> {
    let idle = 0;
    while (idle < 3) {
      const item = this.queue.shift();
      if (!item) {
        idle += 1;
        await yieldControl();
        continue;
      }
      idle = 0;
      if ('ws' in item) {
        if (this.members.get(item.ws.ownerId) === item.ws) item.ws.push(item.env);
      } else {
        this.members.get(item.dst)?.push(item.env);
      }
      await yieldControl();
    }
  }
}

class MemoryDirectRuntime {
  readonly sessions = new Map<string, Array<{ events: DirectRuntimeEvents; closed: boolean }>>();
  createRuntime(): DirectRuntime {
    const native: DirectRuntime = {
      create: (id, events) => {
        const row = { events, closed: false };
        const pair = this.sessions.get(id) ?? [];
        this.sessions.set(id, pair);
        pair.push(row);
        return {
          offer: async () => id,
          accept: async () => id,
          answer: async () => { queueMicrotask(() => pair.forEach(p => { if (!p.closed) p.events.open(); })); },
          send: (text) => {
            if (row.closed) throw new Error('closed');
            const other = pair.find(p => p !== row);
            if (other && !other.closed) setTimeout(() => other.events.message(text), 0);
          },
          bufferedAmount: 0,
          close: () => pair.forEach(p => { if (!p.closed) { p.closed = true; p.events.closed(); } }),
        };
      },
    };
    const bridge = createDirectRuntimeBridge();
    const host = createDirectRuntimeHost(native, event => bridge.receive(event));
    const detach = bridge.attach(command => { void host.command(command); });
    return { ...bridge.runtime, suspend: () => { detach(); host.dispose(); } };
  }
}

function options(
  relay: TestRelay,
  deviceId: string,
  extra: Partial<DeviceLinkClientOptions> = {},
): DeviceLinkClientOptions {
  return {
    getWsUrl: () => 'ws://test/api/device-link/ws',
    getToken: async () => 'jwt-token',
    getHello: () => ({
      deviceName: deviceId,
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: () => relay.makeWebSocket(deviceId),
    timing: {
      reconnectBaseMs: 1_000_000_000,
      reconnectMaxMs: 1_000_000_000,
      pingIntervalMs: 1_000_000_000,
      pongMissLimit: 4,
      requestTimeoutMs: 2_000,
      transportRetryIntervalMs: 60_000,
    },
    ...extra,
  };
}

describe('RoutedDeviceLinkClient offline direct path', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([1012, 1006])(
    'reports the retained offline direct path carried by a routed peer connection after relay %s',
    async (code) => {
      const primaryRelay = new TestRelay();
      const legacyRelay = new TestRelay();
      const rtc = new MemoryDirectRuntime();
      const host = new DeviceLinkClient(options(legacyRelay, 'host', {
        directRuntime: rtc.createRuntime(),
        retainDirectPathsOnRelayLoss: true,
      }));
      const controller = new RoutedDeviceLinkClient(
        options(primaryRelay, 'controller', {
          directRuntime: rtc.createRuntime(),
          retainDirectPathsOnRelayLoss: true,
        }),
        undefined,
        {
          active: () => true,
          useForPeer: peer => peer === 'host',
          options: options(legacyRelay, 'controller', {
            directRuntime: rtc.createRuntime(),
            retainDirectPathsOnRelayLoss: true,
          }),
        },
      );
      const pump = async () => {
        for (let i = 0; i < 3; i++) {
          await primaryRelay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
          await legacyRelay.settle(async () => { await vi.advanceTimersByTimeAsync(1); });
        }
      };
      host.onFrame((env) => {
        if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: '1', allowlistHash: 'hash' });
      });
      try {
        host.start();
        controller.start();
        await pump();
        expect([host.getStatus(), controller.getStatus()]).toEqual(['online', 'online']);
        const opened = controller.openLink('host', { controllerName: 'test', protocolVersion: 1, appVersion: '1' });
        await pump();
        await opened;
        const routedConnection = controller.connectionFor('host');
        expect(routedConnection).not.toBe(controller);
        await pump();
        expect(routedConnection.getPeerPath('host')).toBe('direct');
        expect(routedConnection.hasOfflineDirectPath('host')).toBe(false);

        legacyRelay.disconnect('controller', code);
        await pump();
        expect(routedConnection.getStatus()).not.toBe('online');
        expect(routedConnection.hasOfflineDirectPath('host')).toBe(true);
        expect(controller.hasOfflineDirectPath('host')).toBe(true);

        const replacement = routedConnection.attachDirectPath('host', {
          bufferedAmount: 0,
          send() {},
          close() {},
        });
        replacement.closed();
        expect(controller.hasOfflineDirectPath('host')).toBe(false);
      } finally {
        host.stop();
        controller.stop();
      }
    },
  );
});
