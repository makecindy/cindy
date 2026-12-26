import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import type { AgentNetAppSocket } from '@cindy/agent-net';
import {
  PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS,
  humanizeRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2,
  MACHINE_STATUS_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  MAX_FRAME_BYTES,
  DeviceLinkError,
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_DESKTOP_CHANNEL,
  SERVER_CAPABILITY_NOTIFY,
  decodeTransportJson,
  encodeReliableFrames,
  isTransportSkipPayload,
  parseTransportPayload,
  providerShareHostPeer,
  type Envelope,
  type PresenceSnapshot,
} from '@cindy/device-link';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { DeviceLinkEdge } from '../edge/deviceLinkEdge.js';
import { RemoteDaemonEdgeManager } from '../edge/edgeManager.js';
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
import type { PlatformDesktopAdapter } from '../remoteDesktopService.js';

interface RelayHarness {
  url: string;
  waitConnection: () => Promise<WsSocket>;
  nextFrame: (predicate: (env: Envelope) => boolean) => Promise<Envelope>;
  sendToDaemon: (env: Envelope) => void;
  dropConnection: () => void;
  close: () => Promise<void>;
}

async function createLoopbackRelay(capabilities: string[] = [SERVER_CAPABILITY_NOTIFY]): Promise<RelayHarness> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === 'string') throw new Error('relay bind failed');

  let activeSocket: WsSocket | null = null;
  const connWaiters: Array<(sock: WsSocket) => void> = [];
  const receivedFrames: Envelope[] = [];
  const frameWaiters: Array<{
    predicate: (env: Envelope) => boolean;
    resolve: (env: Envelope) => void;
  }> = [];

  wss.on('connection', (sock) => {
    activeSocket = sock;
    for (const resolve of connWaiters.splice(0)) resolve(sock);
    sock.on('message', (raw) => {
      const env = JSON.parse(raw.toString('utf8')) as Envelope;
      if (env.kind === 'hello') {
        const ack: Envelope = {
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId: 'daemon-dev-1',
            userId: 'user-1',
            serverTime: Date.now(),
            capabilities,
          },
        };
        sock.send(JSON.stringify(ack));
      }
      const matchIdx = frameWaiters.findIndex((w) => w.predicate(env));
      if (matchIdx >= 0) {
        const [waiter] = frameWaiters.splice(matchIdx, 1);
        waiter.resolve(env);
      } else {
        receivedFrames.push(env);
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    waitConnection: () =>
      activeSocket
        ? Promise.resolve(activeSocket)
        : new Promise<WsSocket>((resolve) => connWaiters.push(resolve)),
    nextFrame: (predicate) => {
      const idx = receivedFrames.findIndex(predicate);
      if (idx >= 0) {
        const [found] = receivedFrames.splice(idx, 1);
        return Promise.resolve(found);
      }
      return new Promise<Envelope>((resolve) => frameWaiters.push({ predicate, resolve }));
    },
    sendToDaemon: (env) => {
      if (!activeSocket) throw new Error('no active daemon socket');
      activeSocket.send(JSON.stringify(env));
    },
    dropConnection: () => {
      activeSocket?.terminate();
      activeSocket = null;
    },
    close: async () => {
      activeSocket?.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

describe('DeviceLinkEdge relay wire protocol and continuity', () => {
  let tmpRoot = '';
  let relay: RelayHarness | null = null;
  let daemon: RemoteDaemonServer | null = null;
  let edge: DeviceLinkEdge | null = null;
  let desktop: RemoteDaemonBridgeClient | null = null;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dl-edge-'));
  });

  afterEach(async () => {
    desktop?.disconnect();
    edge?.stop();
    if (daemon) await daemon.close();
    if (relay) await relay.close();
    desktop = null;
    edge = null;
    daemon = null;
    relay = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it.each(['LINK_NOT_OPEN', 'BACKPRESSURE', 'PAYLOAD_TOO_LARGE'] as const)(
    'contains %s while sending results and still serves the next controller', async (code) => {
      const transport = await createLoopbackRelay();
      relay = transport;
      const rootDir = path.join(tmpRoot, 'reply-delivery');
      const server = new RemoteDaemonServer({ rootDir, adapter: {
        platform: 'darwin', listDisplays: async () => [], canControl: async () => false,
      }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
      daemon = server;
      await server.start();
      const oversized = code === 'PAYLOAD_TOO_LARGE';
      const result = oversized ? 'x'.repeat(MAX_FRAME_BYTES) : 'completed';
      const onInvoke = vi.fn().mockResolvedValueOnce(result).mockRejectedValueOnce(new Error('upstream failed'))
        .mockResolvedValueOnce('next-result');
      desktop = new RemoteDaemonBridgeClient({ rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke });
      await desktop.connect();
      const running = new DeviceLinkEdge({ daemon: server, getWsUrl: () => transport.url, getToken: async () => 'fixture' });
      edge = running;
      const send = running.client.sendInvokeResult.bind(running.client);
      const attempted = vi.fn((peer: string, id: string, reply: Parameters<typeof send>[2]) => {
        if (peer === 'first' && !oversized) throw new DeviceLinkError(code, 'delivery failed');
        send(peer, id, reply);
      });
      running.client.sendInvokeResult = attempted;
      running.start();
      const open = async (peer: string) => {
        const accepted = transport.nextFrame((env) => env.kind === 'link-accept' && env.dst === peer);
        transport.sendToDaemon({ v: PROTOCOL_VERSION, kind: 'link-open', src: peer, dst: 'daemon-dev-1', id: 'open-' + peer,
          payload: { controllerName: 'Fixture', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0' } });
        await accepted;
      };
      await transport.nextFrame((env) => env.kind === 'hello');
      await open('first');
      await open('second');
      const invoke = (peer: string, id: string, channel: string = MACHINE_STATUS_CHANNEL) => transport.sendToDaemon({
        v: PROTOCOL_VERSION, kind: 'invoke', src: peer, dst: 'daemon-dev-1', id, payload: { channel, args: [] },
      });
      const tooLarge = oversized
        ? transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'completed')
        : null;
      invoke('first', 'completed');
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledTimes(oversized ? 2 : 1));
      expect(attempted.mock.calls[0]).toEqual(['first', 'completed', { ok: true, result }]);
      if (tooLarge) {
        expect((await tooLarge).payload).toMatchObject({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE' } });
      }
      invoke('first', 'failed');
      await vi.waitFor(() => expect(attempted).toHaveBeenCalledWith('first', 'failed', {
        ok: false, error: { code: 'IPC_ERROR', message: 'upstream failed' },
      }));
      invoke('first', 'blocked', 'fixture-disallowed');
      const next = transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'next');
      invoke('second', 'next');
      expect((await next).payload).toEqual({ ok: true, result: 'next-result' });
      expect(attempted.mock.calls.map(([, id]) => id)).toEqual([
        'completed', ...(oversized ? ['completed'] : []), 'failed', 'blocked', 'next',
      ]);
      expect(onInvoke).toHaveBeenCalledTimes(3);
    },
  );

  it('replies with errors controllers retry as transient while the Cindy app detaches for an upgrade', async () => {
    const transport = await createLoopbackRelay();
    relay = transport;
    const server = new RemoteDaemonServer({ rootDir: path.join(tmpRoot, 'app-detached'), adapter: {
      platform: 'darwin', listDisplays: async () => [], canControl: async () => false,
    }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
    daemon = server;
    await server.start();
    const onInvoke = vi.fn(() => new Promise<never>(() => {}));
    const app = new RemoteDaemonBridgeClient({ rootDir: path.join(tmpRoot, 'app-detached'), kind: 'desktop', appVersion: '1.0.0', onInvoke });
    desktop = app;
    await app.connect();
    const running = new DeviceLinkEdge({ daemon: server, getWsUrl: () => transport.url, getToken: async () => 'fixture' });
    edge = running;
    running.start();
    await transport.nextFrame((env) => env.kind === 'hello');
    const accepted = transport.nextFrame((env) => env.kind === 'link-accept' && env.dst === 'controller');
    transport.sendToDaemon({ v: PROTOCOL_VERSION, kind: 'link-open', src: 'controller', dst: 'daemon-dev-1', id: 'open-controller',
      payload: { controllerName: 'Fixture', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0' } });
    await accepted;
    const invoke = (id: string) => {
      const reply = transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === id);
      transport.sendToDaemon({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'controller', dst: 'daemon-dev-1', id,
        payload: { channel: MACHINE_STATUS_CHANNEL, args: [] } });
      return reply;
    };

    const inFlight = invoke('in-flight');
    await vi.waitFor(() => expect(onInvoke).toHaveBeenCalledTimes(1));
    app.prepareForAppUpgrade('1.1.0');
    app.disconnect();
    const replies = [(await inFlight).payload, (await invoke('after-detach')).payload];

    for (const reply of replies) {
      expect(reply).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
      const { message } = (reply as { error: { message: string } }).error;
      expect(PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS).toContain(message);
      const desktopRenderer = new Error(`Error invoking remote method 'device-link:invoke': Error: ${message}`);
      const mobile = new Error(message);
      for (const error of [desktopRenderer, mobile]) {
        expect(isTransientRemoteError(error)).toBe(true);
        expect(humanizeRemoteError(error)).toBe('网络或被控端暂时不可用，可以稍后重新同步。');
      }
    }
    expect(onInvoke).toHaveBeenCalledTimes(1);
  });

  it('enforces link-open/allowlist gates, routes remote desktop locally during Cindy upgrade, and survives transient relay loss', async () => {
    relay = await createLoopbackRelay();
    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [{ id: 'd1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    };

    const daemonRoot = path.join(tmpRoot, 'daemon');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter,
    });
    await daemon.start();

    const local = { agentDeviceId: 'workstation', name: 'Workstation' };
    const readCatalog = vi.fn(() => ({ locations: [local, { agentDeviceId: 'share:fixture', name: 'Revocable' }] }));
    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.0.0',
      onInvoke: async (_src, channel) => channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL
        ? readCatalog() : { ok: true, from: 'desktop-upstream', channel },
    });
    await desktop.connect();

    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'test-relay-token',
      deviceName: 'MacBook-Pro',
    });
    const relayUnderlay = (edge.client as unknown as {
      opts?: { reliablePeerTransport?: () => boolean };
    }).opts?.reliablePeerTransport;
    expect(relayUnderlay).toBeUndefined();

    const helloPromise = relay.nextFrame((e) => e.kind === 'hello');
    edge.start();
    const hello = await helloPromise;
    expect((hello.payload as { deviceName?: string }).deviceName).toBe('MacBook-Pro');

    await new Promise<void>((resolve) => {
      if (daemon!.getStatus().deviceLinkConnected) return resolve();
      const off = edge!.client.onStatusChange((s) => {
        if (s === 'online') {
          off();
          resolve();
        }
      });
    });
    expect(daemon.getStatus().deviceLinkConnected).toBe(true);
    expect(daemon.getStatus().selfDeviceId).toBe('daemon-dev-1');

    const acceptPromise = relay.nextFrame((e) => e.kind === 'link-accept');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-1',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: {
        controllerName: 'Dash iPhone',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [],
      },
    });
    const accept = await acceptPromise;
    expect(accept.dst).toBe('viewer-iphone');

    for (const agentDeviceId of ['share:fixture', null]) {
      const id = agentDeviceId ?? 'ordinary-catalog';
      const frame = relay.nextFrame(e => e.kind === 'invoke-result' && e.id === id);
      relay.sendToDaemon({ v: PROTOCOL_VERSION, kind: 'invoke', id, src: 'viewer-iphone', dst: 'daemon-dev-1',
        payload: { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{ agentDeviceId }] } });
      const { payload } = await frame;
      if (agentDeviceId) {
        expect(payload).toMatchObject({ ok: false, error: { message: expect.stringContaining('[UNSUPPORTED_CAPABILITY]') } });
        expect(readCatalog).not.toHaveBeenCalled();
      } else {
        expect(payload).toEqual({ ok: true, result: { locations: [local] } });
        expect(readCatalog).toHaveBeenCalledOnce();
      }
    }

    const blockedPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-bad');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-bad',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { channel: 'shell:open-path', args: ['/etc/passwd'] },
    });
    const blocked = await blockedPromise;
    expect((blocked.payload as { ok: boolean; error?: { code: string } }).ok).toBe(false);
    expect((blocked.payload as { error?: { code: string } }).error?.code).toBe('CHANNEL_NOT_ALLOWED');

    const bizPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-biz');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-biz',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { channel: MACHINE_STATUS_CHANNEL, args: [] },
    });
    const bizRes = await bizPromise;
    expect(bizRes.payload).toEqual({
      ok: true,
      result: { ok: true, from: 'desktop-upstream', channel: MACHINE_STATUS_CHANNEL },
    });

    const rdStartPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-rd-start');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-rd-start',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: {
        channel: REMOTE_DESKTOP_CHANNEL,
        args: [{ op: 'start', displayId: 'd1', control: true }],
      },
    });
    const rdStart = (await rdStartPromise).payload as { ok: boolean; result: { lease: string } };
    expect(rdStart.ok).toBe(true);
    const lease = rdStart.result.lease;

    desktop.prepareForAppUpgrade('1.1.0');
    await new Promise((r) => setImmediate(r));
    desktop.disconnect();
    await new Promise((r) => setImmediate(r));

    const rdHbPromise = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-rd-hb');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-rd-hb',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'heartbeat', lease }] },
    });
    const rdHb = (await rdHbPromise).payload as { ok: boolean; result: { controlling: boolean } };
    expect(rdHb.ok).toBe(true);
    expect(rdHb.result.controlling).toBe(true);

    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { reason: 'transport-timeout' },
    });
    await new Promise((r) => setImmediate(r));
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);

    await daemon.updateSettings({ revokedControllers: ['bad-peer'] });
    const revokedOpenClose = relay.nextFrame(
      (e) => e.kind === 'link-close' && e.dst === 'bad-peer',
    );
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-bad',
      src: 'bad-peer',
      dst: 'daemon-dev-1',
      payload: {
        controllerName: 'Revoked Phone',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [],
      },
    });
    const closedBad = await revokedOpenClose;
    expect((closedBad.payload as { reason?: string }).reason).toBe('revoked');

    await daemon.updateSettings({ revokedControllers: ['bad-peer', 'viewer-iphone'] });
    const revokedInvokePromise = relay.nextFrame(
      (e) => e.kind === 'invoke-result' && e.id === 'inv-revoked',
    );
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-revoked',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { channel: MACHINE_STATUS_CHANNEL, args: [] },
    });
    const revokedRes = (await revokedInvokePromise).payload as {
      ok: boolean;
      error?: { code: string };
    };
    expect(revokedRes.ok).toBe(false);
    expect(revokedRes.error?.code).toBe('ACCESS_REVOKED');
    await daemon.updateSettings({ revokedControllers: ['bad-peer'] });

    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { reason: 'user-closed' },
    });
    await new Promise((r) => setImmediate(r));
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(false);
  });

  it('serves Agent-Net and legacy relay peers concurrently when legacy compatibility is enabled and blocks legacy WS in encrypted-only mode', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'dual-transport');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    await daemon.start();

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1],
      onInvoke: async (src, channel) => ({ servedFor: src, channel }),
    });
    await desktop.connect();

    class DualFakeAgentNetSocket extends EventEmitter {
      readyState = 0;
      bufferedAmount = 0;
      deviceId = 'daemon-dev-1';
      readonly sent: Envelope[] = [];
      private readonly waiters: Array<{ pred: (e: Envelope) => boolean; resolve: (e: Envelope) => void }> = [];

      send(raw: string): void {
        const env = JSON.parse(raw) as Envelope;
        if (env.kind === 'hello') {
          queueMicrotask(() => {
            this.emit(
              'message',
              JSON.stringify({
                v: PROTOCOL_VERSION,
                kind: 'hello-ack',
                payload: {
                  serverProtocolVersion: PROTOCOL_VERSION,
                  deviceId: 'daemon-dev-1',
                  userId: 'user-1',
                  serverTime: Date.now(),
                  capabilities: [SERVER_CAPABILITY_NOTIFY],
                },
              }),
            );
          });
        }
        const idx = this.waiters.findIndex((w) => w.pred(env));
        if (idx >= 0) {
          const [waiter] = this.waiters.splice(idx, 1);
          waiter.resolve(env);
        } else {
          this.sent.push(env);
        }
      }
      nextSent(pred: (e: Envelope) => boolean): Promise<Envelope> {
        const idx = this.sent.findIndex(pred);
        if (idx >= 0) {
          const [found] = this.sent.splice(idx, 1);
          return Promise.resolve(found);
        }
        return new Promise<Envelope>((resolve) => this.waiters.push({ pred, resolve }));
      }
      deliver(env: Envelope): void {
        this.emit('message', JSON.stringify(env));
      }
      knowsPeer(peer: string): boolean {
        return peer === 'agentnet-peer';
      }
      supports(peer: string): boolean {
        return peer === 'agentnet-peer';
      }
      pathTo(): string {
        return 'direct';
      }
      close(): void {
        this.emit('close', 1000, Buffer.from(''));
      }
      terminate(): void {
        this.emit('close', 1006, Buffer.from(''));
      }
    }

    const agentNetSock = new DualFakeAgentNetSocket();
    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'agent-net-local-node',
      getLegacyToken: async () => 'legacy-short-jwt',
      agentNet: {
        fallbackToRelayWs: true,
        openSocket: async () => {
          setImmediate(() => {
            agentNetSock.readyState = 1;
            agentNetSock.emit('open');
          });
          return agentNetSock as unknown as AgentNetAppSocket;
        },
      },
    });
    const legacyHello = relay.nextFrame((e) => e.kind === 'hello');
    const primaryHello = agentNetSock.nextSent((e) => e.kind === 'hello');
    edge.start();
    await Promise.all([legacyHello, primaryHello]);
    await vi.waitFor(() => {
      expect(daemon!.getStatus().deviceLinkConnected).toBe(true);
      expect(edge!.getLegacyConnection()?.getStatus()).toBe('online');
    });

    const anAccept = agentNetSock.nextSent((e) => e.kind === 'link-accept' && e.dst === 'agentnet-peer');
    agentNetSock.deliver({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-an',
      src: 'agentnet-peer',
      dst: 'daemon-dev-1',
      payload: { controllerName: 'AN Laptop', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0' },
    });
    expect(((await anAccept).payload as { capabilities?: string[] }).capabilities).toContain(
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
    );

    const anReply = agentNetSock.nextSent((e) => e.kind === 'invoke-result' && e.id === 'inv-an');
    agentNetSock.deliver({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-an',
      src: 'agentnet-peer',
      dst: 'daemon-dev-1',
      payload: { channel: MACHINE_STATUS_CHANNEL, args: [] },
    });
    expect((await anReply).payload).toEqual({
      ok: true,
      result: { servedFor: 'agentnet-peer', channel: MACHINE_STATUS_CHANNEL },
    });

    const legAccept = relay.nextFrame((e) => e.kind === 'link-accept' && e.dst === 'legacy-phone');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-leg',
      src: 'legacy-phone',
      dst: 'daemon-dev-1',
      payload: { controllerName: 'Legacy Phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0' },
    });
    expect((await legAccept).dst).toBe('legacy-phone');
    expect(edge.hasDirectDesktopFilePath('agentnet-peer')).toBe(true);
    expect(edge.hasDirectDesktopFilePath('legacy-phone')).toBe(false);
    expect(edge.hasDirectDesktopFilePath('unknown')).toBe(false);

    const legReply = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-leg');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-leg',
      src: 'legacy-phone',
      dst: 'daemon-dev-1',
      payload: { channel: MACHINE_STATUS_CHANNEL, args: [] },
    });
    expect((await legReply).payload).toEqual({
      ok: true,
      result: { servedFor: 'legacy-phone', channel: MACHINE_STATUS_CHANNEL },
    });

    const legPush = relay.nextFrame((e) => e.kind === 'push' && e.dst === 'legacy-phone');
    edge.sendPush('legacy-phone', 'sessions:changed', { count: 1 });
    expect((await legPush).payload).toEqual({ channel: 'sessions:changed', payload: { count: 1 } });

    const notifyFrame = relay.nextFrame((e) => e.kind === 'notify');
    expect(edge.sendNotify({
      notificationId: 'notify-dual',
      category: 'session-done',
      title: 'Dual transport',
      deepLink: 'cindy://sessions/dual',
      collapseId: 'dual',
    })).toBe(true);
    expect((await notifyFrame).payload).toMatchObject({ notificationId: 'notify-dual' });
    expect(agentNetSock.sent.some((e) => e.kind === 'notify')).toBe(false);

    const probeAccept = relay.nextFrame((e) => e.kind === 'link-accept' && e.dst === 'an-over-legacy');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-open',
      id: 'open-probe',
      src: 'an-over-legacy',
      dst: 'daemon-dev-1',
      payload: {
        controllerName: 'AN Probe',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.0.0',
        capabilities: ['agent-net-node-v2'],
      },
    });
    await probeAccept;

    const blockedLegacy = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'inv-an-legacy');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'invoke',
      id: 'inv-an-legacy',
      src: 'an-over-legacy',
      dst: 'daemon-dev-1',
      payload: { channel: MACHINE_STATUS_CHANNEL, args: [] },
    });
    expect((await blockedLegacy).payload).toEqual({
      ok: false,
      error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' },
    });

    edge.stop();

    const legacyWsSpy = vi.fn();
    const encSock = new DualFakeAgentNetSocket();
    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'agent-net-local-node',
      createWebSocket: () => {
        legacyWsSpy();
        throw new Error('must not open legacy ws in encrypted-only mode');
      },
      agentNet: {
        fallbackToRelayWs: false,
        openSocket: async () => {
          setImmediate(() => {
            encSock.readyState = 1;
            encSock.emit('open');
          });
          return encSock as unknown as AgentNetAppSocket;
        },
      },
    });
    edge.start();
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    expect(edge.getLegacyConnection()).toBeNull();
    expect(legacyWsSpy).not.toHaveBeenCalled();
    const agentNetUnderlay = (edge.client as unknown as {
      opts?: { reliablePeerTransport?: () => boolean };
    }).opts?.reliablePeerTransport;
    expect(agentNetUnderlay?.()).toBe(true);

    expect(edge.sendNotify({
      notificationId: 'notify-enc',
      category: 'session-done',
      title: 'Encrypted only',
      deepLink: 'cindy://sessions/enc',
      collapseId: 'enc',
    })).toBe(true);
    expect(encSock.sent.some((e) => e.kind === 'notify')).toBe(true);
    expect(legacyWsSpy).not.toHaveBeenCalled();
  });

  it('negotiates dynamic upstream capabilities in link-accept and resets non-desktop peers when capabilities shrink outside upgrade', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'cap-negotiation');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: 'd1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      onInvoke: async () => ({ ok: true }),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Cap-Mac',
      wsUrl: relay.url,
      accessToken: 'cap-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      const openPeer = async (peer: string, id: string, capabilities: string[] = []) => {
        const acceptPromise = relay!.nextFrame((e) => e.kind === 'link-accept' && e.dst === peer);
        relay!.sendToDaemon({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id,
          src: peer,
          dst: 'daemon-dev-1',
          payload: { controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities },
        });
        return (await acceptPromise).payload as { capabilities?: string[] };
      };

      const bizAccept = await openPeer('biz-peer', 'open-biz');
      expect(bizAccept.capabilities).toEqual([
        DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
        DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
      ]);

      await openPeer('rd-peer', 'open-rd');
      const rdStart = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'rd-start');
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'rd-start',
        src: 'rd-peer',
        dst: 'daemon-dev-1',
        payload: { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: 'd1', control: true }] },
      });
      expect(((await rdStart).payload as { ok: boolean }).ok).toBe(true);

      desktop.prepareForAppUpgrade('2.1.0');
      await new Promise((r) => setImmediate(r));
      desktop.disconnect();
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.attached).toBe(false));

      const upgradeAccept = await openPeer('during-upgrade-peer', 'open-during-upgrade');
      expect(upgradeAccept.capabilities).toEqual([]);
      const phoneAccept = await openPeer('phone-peer', 'open-phone', [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT]);
      expect(phoneAccept.capabilities).toContain(DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2);
      expect(phoneAccept.capabilities).not.toContain(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1);

      const bizReset = relay.nextFrame(
        (e) => e.kind === 'link-close' && e.dst === 'biz-peer',
      );
      desktop = new RemoteDaemonBridgeClient({
        rootDir: daemonRoot,
        kind: 'host',
        appVersion: '2.1.0',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        onInvoke: async () => ({ ok: true }),
      });
      await desktop.connect();

      const resetFrame = await bizReset;
      expect((resetFrame.payload as { reason?: string }).reason).toBe('transport-timeout');
      expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);
      expect(desktop.currentInboundLinks.some((l) => l.srcDeviceId === 'rd-peer')).toBe(true);
      expect(desktop.currentInboundLinks.some((l) => l.srcDeviceId === 'biz-peer')).toBe(false);
    } finally {
      edgeManager.dispose();
    }
  });

  it('resets non-desktop inbound links with transport-timeout when upgraded upstream reattaches with identical capabilities while keeping active remote desktop open', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'upgrade-reattach-reset');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [{ id: 'd1', name: 'Main', width: 1280, height: 720 }], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const sameCaps = [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1];
    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      capabilities: sameCaps,
      onInvoke: async () => ({ ok: true }),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Upgrade-Mac',
      wsUrl: relay.url,
      accessToken: 'upgrade-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      const openPeer = async (peer: string, id: string) => {
        const acceptPromise = relay!.nextFrame((e) => e.kind === 'link-accept' && e.dst === peer);
        relay!.sendToDaemon({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id,
          src: peer,
          dst: 'daemon-dev-1',
          payload: { controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
        });
        return (await acceptPromise).payload as { capabilities?: string[] };
      };

      expect((await openPeer('biz-peer', 'open-biz-same')).capabilities).toEqual(sameCaps);
      await openPeer('rd-peer', 'open-rd-same');
      const rdStart = relay.nextFrame((e) => e.kind === 'invoke-result' && e.id === 'rd-start-same');
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        id: 'rd-start-same',
        src: 'rd-peer',
        dst: 'daemon-dev-1',
        payload: { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: 'd1', control: true }] },
      });
      expect(((await rdStart).payload as { ok: boolean }).ok).toBe(true);

      desktop.prepareForAppUpgrade('2.1.0');
      await new Promise((r) => setImmediate(r));
      desktop.disconnect();
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.attached).toBe(false));

      expect((await openPeer('during-upgrade-peer', 'open-during-same')).capabilities).toEqual([]);

      const bizReset = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'biz-peer');
      const duringReset = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'during-upgrade-peer');
      desktop = new RemoteDaemonBridgeClient({
        rootDir: daemonRoot,
        kind: 'desktop',
        appVersion: '2.1.0',
        capabilities: sameCaps,
        onInvoke: async () => ({ ok: true }),
      });
      await desktop.connect();

      expect(((await bizReset).payload as { reason?: string }).reason).toBe('transport-timeout');
      expect(((await duringReset).payload as { reason?: string }).reason).toBe('transport-timeout');
      expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);
      expect(desktop.currentInboundLinks.some((l) => l.srcDeviceId === 'rd-peer')).toBe(true);
      expect(desktop.currentInboundLinks.some((l) => l.srcDeviceId === 'biz-peer')).toBe(false);
      expect(desktop.currentInboundLinks.some((l) => l.srcDeviceId === 'during-upgrade-peer')).toBe(false);
    } finally {
      edgeManager.dispose();
    }
  });

  it('resets inbound links that negotiated while upgrading when the upgrade grace expires with upstream still attached', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'upgrade-grace-attached-reset');
    let clock = 5_000_000;
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      now: () => clock,
      upstreamUpgradeGraceMs: 180_000,
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const sameCaps = [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1];
    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      capabilities: sameCaps,
      onInvoke: async () => ({ ok: true }),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Upgrade-Mac',
      wsUrl: relay.url,
      accessToken: 'upgrade-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      const openPeer = async (peer: string, id: string) => {
        const acceptPromise = relay!.nextFrame((e) => e.kind === 'link-accept' && e.dst === peer);
        relay!.sendToDaemon({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id,
          src: peer,
          dst: 'daemon-dev-1',
          payload: { controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
        });
        return (await acceptPromise).payload as { capabilities?: string[] };
      };

      desktop.prepareForAppUpgrade('2.1.0');
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.upgrading).toBe(true));
      expect((await openPeer('during-upgrade-peer', 'open-during-attached')).capabilities).toEqual([]);

      clock += 180_000;
      expect(daemon!.getStatus().upstream.upgrading).toBe(false);
      expect(edgeManager.edge!.getInboundLinks()).toEqual([]);
      const reset = await relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'during-upgrade-peer');
      expect((reset.payload as { reason?: string }).reason).toBe('transport-timeout');
      expect((await openPeer('during-upgrade-peer', 'reopen-after-grace')).capabilities).toEqual(sameCaps);
    } finally {
      edgeManager.dispose();
    }
  });

  it('preserves the replacement link-open reliable offer when upgrade grace expires lazily during reopen', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'upgrade-grace-lazy-reopen');
    let clock = 5_000_000;
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      now: () => clock,
      upstreamUpgradeGraceMs: 180_000,
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const sameCaps = [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1];
    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      capabilities: sameCaps,
      onInvoke: async () => ({ ok: true }),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Upgrade-Mac',
      wsUrl: relay.url,
      accessToken: 'upgrade-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      const sentCloses: string[] = [];
      const origSend = edgeManager.edge!.client.closeLink.bind(edgeManager.edge!.client);
      edgeManager.edge!.client.closeLink = (dst, reason, direction, requestId) => {
        sentCloses.push(`${dst}:${reason}`);
        return origSend(dst, reason, direction, requestId);
      };

      const openPeer = async (peer: string, id: string, streamId: string) => {
        const acceptPromise = relay!.nextFrame((e) => e.kind === 'link-accept' && e.dst === peer && e.id === id);
        relay!.sendToDaemon({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id,
          src: peer,
          dst: 'daemon-dev-1',
          payload: {
            controllerName: peer,
            protocolVersion: PROTOCOL_VERSION,
            appVersion: '2.0.0',
            capabilities: [
              DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
              DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
            ],
            transportStreamId: streamId,
            transportBaseSeq: 1,
          },
        });
        return (await acceptPromise).payload as {
          capabilities?: string[];
          transportStreamId?: string;
          transportBaseSeq?: number;
        };
      };

      desktop.prepareForAppUpgrade('2.1.0');
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.upgrading).toBe(true));

      const initialAccept = await openPeer('reopen-peer', 'open-1', 'stream-1');
      expect(initialAccept.capabilities).toEqual(
        expect.arrayContaining([
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        ]),
      );
      expect(initialAccept.capabilities).not.toEqual(expect.arrayContaining(sameCaps));

      await openPeer('idle-peer', 'open-idle', 'stream-idle');
      const idleClose = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'idle-peer');

      clock += 180_000;
      const reopenAccept = await openPeer('reopen-peer', 'reopen-2', 'stream-2');

      expect(reopenAccept.capabilities).toEqual(
        expect.arrayContaining([
          ...sameCaps,
          DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
          DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
        ]),
      );
      expect(typeof reopenAccept.transportStreamId).toBe('string');
      expect(typeof reopenAccept.transportBaseSeq).toBe('number');
      expect(sentCloses).toEqual(['idle-peer:transport-timeout']);
      expect(((await idleClose).payload as { reason?: string }).reason).toBe('transport-timeout');
      expect(daemon.getStatus().upstream.upgrading).toBe(false);
      expect(edgeManager.edge!.getInboundLinks().map((l) => l.srcDeviceId)).toEqual(['reopen-peer']);

      desktop.prepareForAppUpgrade('2.2.0');
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.upgrading).toBe(true));
      const dupInitial = await openPeer('dup-peer', 'dup-open-1', 'stream-dup-1');
      expect(dupInitial.capabilities).not.toEqual(expect.arrayContaining(sameCaps));

      clock += 180_000;
      const dupClose = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'dup-peer');
      let dupResentAccept = false;
      void relay.nextFrame((e) => e.kind === 'link-accept' && e.dst === 'dup-peer' && e.id === 'dup-open-1').then(() => {
        dupResentAccept = true;
      });
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        id: 'dup-open-1',
        src: 'dup-peer',
        dst: 'daemon-dev-1',
        payload: {
          controllerName: 'dup-peer',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '2.0.0',
          capabilities: [
            DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
            DEVICE_LINK_CAPABILITY_RELIABLE_LINK_CONFIRM,
          ],
          transportStreamId: 'stream-dup-1',
          transportBaseSeq: 1,
        },
      });
      expect(((await dupClose).payload as { reason?: string }).reason).toBe('transport-timeout');
      await openPeer('sentinel-peer', 'sentinel-open', 'stream-sentinel');
      expect(dupResentAccept).toBe(false);
      expect(edgeManager.edge!.getInboundLinks().map((l) => l.srcDeviceId)).not.toContain('dup-peer');
    } finally {
      edgeManager.dispose();
    }
  });

  it('forwards outbound link/invoke/close and inbound presence/push/link-close across the daemon bridge and fails closed on disallowed channels or disconnect', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'outbound-bridge');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const presences: PresenceSnapshot[] = [];
    const pushes: Array<{ srcDeviceId: string; channel: string; payload: unknown }> = [];
    const closes: Array<{ srcDeviceId: string; reason?: string }> = [];

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async () => ({ ok: true }),
      onPeerPresence: (snap) => presences.push(snap),
      onRemotePush: (ev) => pushes.push(ev),
      onRemoteLinkClose: (ev) => closes.push(ev),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Controller-Mac',
      wsUrl: relay.url,
      accessToken: 'ctrl-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      const outOpenFrame = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'remote-mac');
      const openPromise = desktop.openOutboundLink('remote-mac', {
        controllerName: 'Controller-Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.0.0',
        capabilities: [],
      });
      const sentOpen = await outOpenFrame;
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: sentOpen.id,
        src: 'remote-mac',
        dst: 'daemon-dev-1',
        payload: { appVersion: '2.0.0', allowlistHash: 'h', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] },
      });
      const accepted = await openPromise;
      expect(accepted.capabilities).toEqual([DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1]);

      const outInvFrame = relay.nextFrame((e) => e.kind === 'invoke' && e.dst === 'remote-mac');
      const invPromise = desktop.invokeOutbound('remote-mac', { channel: MACHINE_STATUS_CHANNEL, args: [] });
      const sentInv = await outInvFrame;
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: sentInv.id,
        src: 'remote-mac',
        dst: 'daemon-dev-1',
        payload: { ok: true, result: { cpu: 12 } },
      });
      expect(await invPromise).toEqual({ ok: true, result: { cpu: 12 } });

      await expect(
        desktop.invokeOutbound('remote-mac', { channel: 'shell:open-path', args: ['/etc/passwd'] }),
      ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });

      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: {
          deviceId: 'remote-mac',
          online: true,
          remoteControlEnabled: true,
          busy: false,
        },
      });
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'remote-mac',
        dst: 'daemon-dev-1',
        payload: { channel: 'sessions:changed', payload: { added: 's1' } },
      });
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'remote-mac',
        dst: 'daemon-dev-1',
        payload: { reason: 'user' },
      });
      await vi.waitFor(() => {
        expect(presences).toContainEqual(expect.objectContaining({ deviceId: 'remote-mac', online: true }));
        expect(pushes).toEqual([{ srcDeviceId: 'remote-mac', channel: 'sessions:changed', payload: { added: 's1' } }]);
        expect(closes).toEqual([{ srcDeviceId: 'remote-mac', reason: 'user' }]);
      });

      const notifyFrame = relay.nextFrame((e) => e.kind === 'notify');
      expect(desktop.sendNotify({
        notificationId: 'notify-bridge',
        category: 'session-needs-reply',
        title: 'Bridge notify',
        deepLink: 'cindy://sessions/bridge',
        collapseId: 'bridge',
      })).toBe(true);
      expect((await notifyFrame).payload).toMatchObject({ notificationId: 'notify-bridge' });

      const outCloseFrame = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'remote-mac');
      desktop.closeOutboundLink('remote-mac', 'user');
      expect((await outCloseFrame).payload).toEqual({ reason: 'user' });

      const pending = desktop.openOutboundLink('slow-peer', {
        controllerName: 'Controller-Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.0.0',
        capabilities: [],
      });
      desktop.disconnect();
      await expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    } finally {
      edgeManager.dispose();
    }
  });

  it('forwards the raw relay frame id of inbound pushes across the daemon bridge, including share host pushes, and omits it when the frame has none', async () => {
    relay = await createLoopbackRelay([SERVER_CAPABILITY_NOTIFY, PROVIDER_SHARE_RELAY_CAPABILITY]);
    const daemonRoot = path.join(tmpRoot, 'push-frame-id');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();
    const pushes: Array<{ srcDeviceId: string; channel: string; payload: unknown; id?: string }> = [];
    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async () => ({ ok: true }),
      onRemotePush: (ev) => pushes.push(ev),
    });
    await desktop.connect();
    await edgeManager.applyConfig({ mode: 'delegated-relay', deviceName: 'Guest-Mac', wsUrl: relay.url, accessToken: 'guest-token' });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));
    try {
      relay.sendToDaemon({
        v: PROTOCOL_VERSION, kind: 'push', id: 'frame-share-1', src: 'owner-pc', dst: 'daemon-dev-1',
        providerShare: { shareId: 'share-1', source: { role: 'host' }, target: { role: 'guest', memberId: 'member-1' } },
        payload: { channel: 'maker:provider:changed', payload: {} },
      } as Envelope);
      relay.sendToDaemon({
        v: PROTOCOL_VERSION, kind: 'push', id: 'frame-plain-1', src: 'remote-mac', dst: 'daemon-dev-1',
        payload: { channel: 'sessions:changed', payload: { added: 's1' } },
      });
      relay.sendToDaemon({
        v: PROTOCOL_VERSION, kind: 'push', src: 'remote-mac', dst: 'daemon-dev-1',
        payload: { channel: 'sessions:changed', payload: { added: 's2' } },
      });
      await vi.waitFor(() => expect(pushes).toHaveLength(3));
      expect(pushes).toEqual([
        { srcDeviceId: providerShareHostPeer('share-1', 'owner-pc'), channel: 'maker:provider:changed', payload: {}, id: 'frame-share-1' },
        { srcDeviceId: 'remote-mac', channel: 'sessions:changed', payload: { added: 's1' }, id: 'frame-plain-1' },
        { srcDeviceId: 'remote-mac', channel: 'sessions:changed', payload: { added: 's2' } },
      ]);
      expect(Object.hasOwn(pushes[2], 'id')).toBe(false);
    } finally {
      edgeManager.dispose();
    }
  });

  it('re-verifies outbound preSend on daemon dequeue/openLink and fails closed when daemon lacks capability', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'outbound-presend');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async () => ({ ok: true, result: {} }),
    });
    await desktop.connect();

    await edgeManager.applyConfig({
      mode: 'delegated-relay',
      deviceName: 'Controller-Mac',
      wsUrl: relay.url,
      accessToken: 'ctrl-token',
    });
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    try {
      let openChecks = 0;
      let coldAuthorized = true;
      const coldOpenFrames: Envelope[] = [];
      const origWaiters = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'cold-peer');
      void origWaiters.then((frame) => coldOpenFrames.push(frame)).catch(() => {});

      await expect(
        desktop.openOutboundLink(
          'cold-peer',
          {
            controllerName: 'Controller-Mac',
            protocolVersion: PROTOCOL_VERSION,
            appVersion: '2.0.0',
            capabilities: [],
          },
          5_000,
          {
            preSend: () => {
              openChecks += 1;
              if (openChecks === 1) {
                coldAuthorized = false;
                return;
              }
              if (!coldAuthorized) throw new Error('PLUGIN_REVOKED');
            },
          },
        ),
      ).rejects.toThrow('PLUGIN_REVOKED');
      expect(openChecks).toBe(2);
      expect(coldOpenFrames).toHaveLength(0);

      const outOpenFrame = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'remote-mac');
      const openPromise = desktop.openOutboundLink('remote-mac', {
        controllerName: 'Controller-Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
      });
      const sentOpen = await outOpenFrame;
      relay.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'link-accept',
        id: sentOpen.id,
        src: 'remote-mac',
        dst: 'daemon-dev-1',
        payload: { appVersion: '2.0.0', allowlistHash: 'h', capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] },
      });
      await openPromise;

      const sentInvokes: Envelope[] = [];
      const collectInvokes = (targetCount: number) =>
        new Promise<void>((resolve) => {
          const waitNext = () => {
            if (sentInvokes.length >= targetCount) {
              resolve();
              return;
            }
            void relay!.nextFrame((e) => e.kind === 'invoke' && e.dst === 'remote-mac').then((frame) => {
              sentInvokes.push(frame);
              waitNext();
            });
          };
          waitNext();
        });

      const fillSlotsDone = collectInvokes(4);
      const occupying = Array.from({ length: 4 }, (_, idx) =>
        desktop!.invokeOutbound('remote-mac', {
          channel: 'maker:provider:list',
          args: [{ slot: idx }],
        }, 10_000),
      );
      await fillSlotsDone;
      expect(sentInvokes).toHaveLength(4);

      let queuedAuthorized = true;
      let queuedChecks = 0;
      const onQueuedWritten = vi.fn();
      const extraFrame = relay.nextFrame((e) => e.kind === 'invoke' && e.dst === 'remote-mac');
      let leakedExtraFrame = false;
      void extraFrame.then(() => { leakedExtraFrame = true; }).catch(() => {});

      const invokeSpy = vi.spyOn(edgeManager.edge!, 'invokeOutbound');
      const queuedRequest = desktop.invokeOutbound(
        'remote-mac',
        { channel: 'maker:provider:list', args: [{ slot: 'revoked-while-queued' }] },
        10_000,
        {
          onRequestWritten: onQueuedWritten,
          preSend: () => {
            queuedChecks += 1;
            if (!queuedAuthorized) throw new Error('PLUGIN_REVOKED');
          },
        },
      );

      await vi.waitFor(() => expect(invokeSpy).toHaveBeenCalledTimes(1));
      expect(queuedChecks).toBe(1);
      expect(onQueuedWritten).not.toHaveBeenCalled();
      expect(leakedExtraFrame).toBe(false);

      queuedAuthorized = false;
      for (const frame of sentInvokes) {
        relay.sendToDaemon({
          v: PROTOCOL_VERSION,
          kind: 'invoke-result',
          id: frame.id,
          src: 'remote-mac',
          dst: 'daemon-dev-1',
          payload: { ok: true, result: { providers: [] } },
        });
      }
      await Promise.all(occupying);

      await expect(queuedRequest).rejects.toMatchObject({ message: 'PLUGIN_REVOKED', inFlight: false });
      expect(queuedChecks).toBe(2);
      expect(onQueuedWritten).not.toHaveBeenCalled();
      expect(leakedExtraFrame).toBe(false);

      const legacyTmp = path.join(tmpRoot, 'legacy-daemon-presend');
      await fs.mkdir(legacyTmp, { recursive: true });
      const { WebSocketServer } = await import('ws');
      const legacyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve) => legacyServer.once('listening', () => resolve()));
      const legacyPort = (legacyServer.address() as { port: number }).port;
      const legacyMessages: unknown[] = [];
      legacyServer.on('connection', (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string; id?: string };
          legacyMessages.push(msg);
          if (msg.type === 'outbound-invoke') {
            ws.send(JSON.stringify({ type: 'outbound-invoke-result', id: msg.id, ok: false,
              errorCode: 'LINK_NOT_OPEN', error: 'legacy result without delivery tracking' }));
          }
          if (msg.type === 'hello') {
            ws.send(JSON.stringify({
              type: 'welcome',
              protocolVersion: 1,
              daemonVersion: '0.0.9',
              instanceId: 'legacy-instance',
              activeRemoteDesktop: null,
              upgrade: {
                runningVersion: '0.0.9',
                stagedVersion: null,
                previousVersion: null,
                status: 'idle',
                blockReasons: [],
                stagedAt: null,
                lastBusyAt: null,
                disconnectGraceMs: 0,
                applyAttempts: 0,
              },
            }));
          }
        });
      });
      const { buildRemoteDaemonPaths } = await import('../paths.js');
      const legacyPaths = buildRemoteDaemonPaths(legacyTmp);
      await fs.mkdir(path.dirname(legacyPaths.endpointFile), { recursive: true });
      await fs.mkdir(path.dirname(legacyPaths.tokenFile), { recursive: true });
      await fs.writeFile(legacyPaths.tokenFile, `${'a'.repeat(64)}\n`, 'utf8');
      await fs.writeFile(
        legacyPaths.endpointFile,
        JSON.stringify({
          protocolVersion: 1,
          daemonVersion: '0.0.9',
          instanceId: 'legacy-instance',
          url: `http://127.0.0.1:${legacyPort}`,
          wsUrl: `ws://127.0.0.1:${legacyPort}/ws`,
          pid: process.pid,
          startedAt: Date.now(),
          installRoot: legacyTmp,
          activeVersionDir: null,
          platform: process.platform,
        }),
        'utf8',
      );
      const legacyClient = new RemoteDaemonBridgeClient({
        rootDir: legacyTmp,
        kind: 'desktop',
        appVersion: '2.0.0',
        onInvoke: async () => ({ ok: true, result: {} }),
      });
      try {
        await legacyClient.connect();
        await expect(
          legacyClient.openOutboundLink(
            'remote-mac',
            { controllerName: 'Controller-Mac', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
            5_000,
            { preSend: () => {} },
          ),
        ).rejects.toMatchObject({ code: 'VERSION_MISMATCH' });
        await expect(
          legacyClient.invokeOutbound(
            'remote-mac',
            { channel: 'maker:provider:list', args: [] },
            5_000,
            { preSend: () => {} },
          ),
        ).rejects.toMatchObject({ code: 'VERSION_MISMATCH' });
        expect(legacyMessages.filter((m) => (m as { type?: string }).type !== 'hello')).toEqual([]);
        const onLegacyWritten = vi.fn();
        await expect(legacyClient.invokeOutbound('remote-mac', { channel: 'maker:provider:list', args: [] },
          5_000, { onRequestWritten: onLegacyWritten })).rejects.toMatchObject({ code: 'LINK_NOT_OPEN', inFlight: true });
        expect(onLegacyWritten).not.toHaveBeenCalled();
      } finally {
        legacyClient.disconnect();
        await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
      }
    } finally {
      edgeManager.dispose();
    }
  });

  it('re-verifies desktop preSend before signed-relay deferred link-open flush and LINK_OPEN_LOST resend', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'outbound-presend-deferred');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });

    const peerStates = new Map<string, 'needed' | 'ready'>();
    const signingSession = {};
    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'signed-token',
      deviceName: 'Controller-Mac',
      frameAuth: () => ({
        sign: () => ({ signature: 'unit' }),
        verify: () => true,
        peerChallenge: {
          session: signingSession,
          state: (peer: string) => peerStates.get(peer) ?? 'ready',
        },
      }),
    });
    daemon.attachEdgeManager({
      edge,
      setStandby: () => {},
      reconcileUpstreamCapabilities: () => {},
      dispose: () => edge?.stop(),
    } as unknown as RemoteDaemonEdgeManager);
    await daemon.start();
    edge.start();
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async () => ({ ok: true, result: {} }),
    });
    await desktop.connect();

    peerStates.set('signed-peer', 'needed');
    const signedOpenFrames: Envelope[] = [];
    void relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'signed-peer')
      .then((frame) => signedOpenFrames.push(frame))
      .catch(() => {});
    const challengeProbe = relay.nextFrame(
      (e) => e.kind === 'push' && e.dst === 'signed-peer'
        && (e.payload as { channel?: string } | undefined)?.channel === 'device-link:relay-auth',
    );

    let signedAuthorized = true;
    let signedChecks = 0;
    const signedPending = desktop.openOutboundLink(
      'signed-peer',
      { controllerName: 'Controller-Mac', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
      5_000,
      {
        preSend: () => {
          signedChecks += 1;
          if (!signedAuthorized) throw new Error('PLUGIN_REVOKED');
        },
      },
    );
    await challengeProbe;
    expect(signedChecks).toBe(2);
    expect(signedOpenFrames).toHaveLength(0);

    signedAuthorized = false;
    peerStates.set('signed-peer', 'ready');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'push',
      id: 'relay-auth-resp-1',
      src: 'signed-peer',
      dst: 'daemon-dev-1',
      payload: { channel: 'device-link:relay-auth', payload: { type: 'response' } },
    });

    await expect(signedPending).rejects.toThrow('PLUGIN_REVOKED');
    expect(signedChecks).toBe(3);
    expect(signedOpenFrames).toHaveLength(0);

    peerStates.set('lost-peer', 'ready');
    const firstLostOpen = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'lost-peer');
    let lostAuthorized = true;
    let lostChecks = 0;
    const lostPending = desktop.openOutboundLink(
      'lost-peer',
      { controllerName: 'Controller-Mac', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
      5_000,
      {
        preSend: () => {
          lostChecks += 1;
          if (!lostAuthorized) throw new Error('PLUGIN_REVOKED');
        },
      },
    );
    const sentFirst = await firstLostOpen;
    expect(lostChecks).toBe(2);

    const resentFrames: Envelope[] = [];
    void relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'lost-peer')
      .then((frame) => resentFrames.push(frame))
      .catch(() => {});

    lostAuthorized = false;
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sentFirst.id,
      payload: { code: 'LINK_OPEN_LOST', message: 'lost', dst: 'lost-peer' },
    });

    await expect(lostPending).rejects.toThrow('PLUGIN_REVOKED');
    expect(lostChecks).toBe(3);
    expect(resentFrames).toHaveLength(0);

    peerStates.set('ok-resend-peer', 'ready');
    const firstOkOpen = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'ok-resend-peer');
    let okChecks = 0;
    const okPending = desktop.openOutboundLink(
      'ok-resend-peer',
      { controllerName: 'Controller-Mac', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
      5_000,
      { preSend: () => { okChecks += 1; } },
    );
    const sentOkFirst = await firstOkOpen;
    expect(okChecks).toBe(2);

    const secondOkOpen = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'ok-resend-peer');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'relay-error',
      id: sentOkFirst.id,
      payload: { code: 'LINK_OPEN_LOST', message: 'lost', dst: 'ok-resend-peer' },
    });
    const sentOkSecond = await secondOkOpen;
    expect(sentOkSecond.id).toBe(sentOkFirst.id);
    expect(okChecks).toBe(3);
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: sentOkSecond.id,
      src: 'ok-resend-peer',
      dst: 'daemon-dev-1',
      payload: { appVersion: '2.0.0', allowlistHash: 'h', capabilities: [] },
    });
    await expect(okPending).resolves.toMatchObject({ appVersion: '2.0.0' });
  });

  it('re-verifies desktop preSend before first wire write of reliable-transport queued directory invokes', async () => {
    relay = await createLoopbackRelay();
    const daemonRoot = path.join(tmpRoot, 'outbound-presend-reliable');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });

    const peerStates = new Map<string, 'needed' | 'ready'>([['reliable-peer', 'ready']]);
    const signingSession = {};
    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'signed-reliable-token',
      deviceName: 'Controller-Mac',
      frameAuth: () => ({
        sign: () => ({ signature: 'unit' }),
        verify: () => true,
        peerChallenge: {
          session: signingSession,
          state: (peer: string) => peerStates.get(peer) ?? 'ready',
        },
      }),
    });
    daemon.attachEdgeManager({
      edge,
      setStandby: () => {},
      reconcileUpstreamCapabilities: () => {},
      dispose: () => edge?.stop(),
    } as unknown as RemoteDaemonEdgeManager);
    await daemon.start();
    edge.start();
    await vi.waitFor(() => expect(daemon!.getStatus().deviceLinkConnected).toBe(true));

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '2.0.0',
      onInvoke: async () => ({ ok: true, result: {} }),
    });
    await desktop.connect();

    const openFramePromise = relay.nextFrame((e) => e.kind === 'link-open' && e.dst === 'reliable-peer');
    const opening = desktop.openOutboundLink(
      'reliable-peer',
      {
        controllerName: 'Controller-Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.0.0',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
      },
      5_000,
    );
    const openFrame = await openFramePromise;
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-accept',
      id: openFrame.id,
      src: 'reliable-peer',
      dst: 'daemon-dev-1',
      payload: {
        appVersion: '2.0.0',
        allowlistHash: 'h',
        capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
        transportStreamId: 'stream-reliable-presend-1',
      },
    });
    await expect(opening).resolves.toMatchObject({ transportStreamId: 'stream-reliable-presend-1' });

    peerStates.set('reliable-peer', 'needed');
    const firstProbe = relay.nextFrame(
      (e) => e.kind === 'push' && e.dst === 'reliable-peer'
        && (e.payload as { channel?: string } | undefined)?.channel === 'device-link:relay-auth',
    );
    const seq1Frames: Envelope[] = [];
    const seq1SkipPromise = relay.nextFrame((e) => {
      if (e.kind !== 'invoke' || e.dst !== 'reliable-peer') return false;
      seq1Frames.push(e);
      const parsed = parseTransportPayload(e.payload);
      return parsed !== null && parsed.meta.seq === 1;
    });

    let revokedAuthorized = true;
    let revokedChecks = 0;
    const revokedInvoke = desktop.invokeOutbound(
      'reliable-peer',
      { channel: 'maker:provider:list', args: [] },
      5_000,
      {
        preSend: () => {
          revokedChecks += 1;
          if (!revokedAuthorized) throw new Error('PLUGIN_REVOKED');
        },
      },
    );
    await firstProbe;
    expect(revokedChecks).toBe(2);
    expect(seq1Frames).toHaveLength(0);

    revokedAuthorized = false;
    peerStates.set('reliable-peer', 'ready');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'push',
      id: 'reliable-auth-resp-1',
      src: 'reliable-peer',
      dst: 'daemon-dev-1',
      payload: { channel: 'device-link:relay-auth', payload: { type: 'response' } },
    });

    await expect(revokedInvoke).rejects.toThrow('PLUGIN_REVOKED');
    expect(revokedChecks).toBe(3);

    const seq1Wire = await seq1SkipPromise;
    const seq1Parsed = parseTransportPayload(seq1Wire.payload);
    expect(seq1Parsed).not.toBeNull();
    const seq1Inner = decodeTransportJson(seq1Parsed!.data, seq1Parsed!.meta.segment?.totalBytes);
    expect(isTransportSkipPayload(seq1Inner)).toBe(true);
    expect(seq1Frames).toHaveLength(1);

    peerStates.set('reliable-peer', 'needed');
    const secondProbe = relay.nextFrame(
      (e) => e.kind === 'push' && e.dst === 'reliable-peer'
        && (e.payload as { channel?: string } | undefined)?.channel === 'device-link:relay-auth',
    );
    const seq2InvokePromise = relay.nextFrame((e) => {
      if (e.kind !== 'invoke' || e.dst !== 'reliable-peer') return false;
      const parsed = parseTransportPayload(e.payload);
      return parsed !== null && parsed.meta.seq === 2;
    });

    let okChecks = 0;
    const onRequestWritten = vi.fn();
    let writtenResolve!: () => void;
    const written = new Promise<void>(resolve => { writtenResolve = resolve; });
    const okInvoke = desktop.invokeOutbound(
      'reliable-peer',
      { channel: 'maker:provider:list', args: [] },
      5_000,
      { preSend: () => { okChecks += 1; }, onRequestWritten: () => { onRequestWritten(); writtenResolve(); } },
    );
    await secondProbe;
    expect(okChecks).toBe(2);
    expect(onRequestWritten).not.toHaveBeenCalled();

    peerStates.set('reliable-peer', 'ready');
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'push',
      id: 'reliable-auth-resp-2',
      src: 'reliable-peer',
      dst: 'daemon-dev-1',
      payload: { channel: 'device-link:relay-auth', payload: { type: 'response' } },
    });

    const seq2Wire = await seq2InvokePromise;
    await written;
    expect(onRequestWritten).toHaveBeenCalledOnce();
    expect(okChecks).toBe(3);
    const seq2Parsed = parseTransportPayload(seq2Wire.payload);
    expect(seq2Parsed).not.toBeNull();
    const seq2Inner = decodeTransportJson(seq2Parsed!.data, seq2Parsed!.meta.segment?.totalBytes) as { channel?: string };
    expect(seq2Inner.channel).toBe('maker:provider:list');

    const replyFrames = encodeReliableFrames(
      {
        v: PROTOCOL_VERSION,
        kind: 'invoke-result',
        id: seq2Wire.id,
        src: 'reliable-peer',
        dst: 'daemon-dev-1',
        payload: { ok: true, result: [{ id: 'anthropic' }] },
      },
      'stream-reliable-presend-1',
      1,
    );
    for (const frame of replyFrames) {
      relay.sendToDaemon(frame);
    }
    await expect(okInvoke).resolves.toEqual({ ok: true, result: [{ id: 'anthropic' }] });
    expect(onRequestWritten).toHaveBeenCalledOnce();
  });
});
