/**
 * 测试价值
 * - 生产入口与可观察结果：验证独立守护进程的 DeviceLinkEdge 通过真实 WebSocket 连接
 *   Device Link relay 时的握手上线、link-open 鉴权（放行 / toggle-off / revoked）、
 *   REMOTE_INVOKE_ALLOWLIST 校验（白名单路由到 Cindy 上游、非白名单报 CHANNEL_NOT_ALLOWED、
 *   禁用/撤销报 REMOTE_DISABLED/ACCESS_REVOKED）、远程桌面通道本地执行（即使上游 Cindy 升级断连），
 *   以及 transport-timeout / relay 短暂断连不踢掉活跃远程桌面会话（signalingContinuity），
 *   并行 Agent-Net + 旧版 relay 兼容双通道与加密隔离，动态上游能力协商与断连复核，
 *   以及经守护进程桥接的出站链路/RPC/推送与 presence 转发。
 * - Bug／规则依据：docs/remote-daemon-architecture.md & packages/device-link/src/allowlist.ts。
 * - 现有覆盖缺口：DeviceLinkEdge 的真实 relay 协议帧路由、双通道兼容、上游能力协商、
 *   以及出站双向转发此前缺少独立单测。
 * - 最小失败输入：relay 下发非白名单 channel 或 revoked 控制端发 invoke 若未拦截即越权；
 *   Agent-Net 模式下旧版对端或出站控制若被截断/错路由、或能力在无升级断桥后未重置即破坏接管契约。
 *   大于旧版传输单帧预算的业务结果必须返回小型错误，不能让控制端等到超时。
 * - tier：unit（本地 loopback 0 端口 WS relay + 内存假适配器，无 sleep，运行 < 1s）。
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import type { AgentNetAppSocket } from '@cindy/agent-net';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  MACHINE_STATUS_CHANNEL,
  MAX_FRAME_BYTES,
  MAX_TRANSPORT_PENDING_MESSAGES,
  DeviceLinkError,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  SERVER_CAPABILITY_NOTIFY,
  decodeTransportJson,
  encodeReliableFrames,
  isTransportSkipPayload,
  parseTransportPayload,
  sharedTaskGuestPeer,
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

async function createLoopbackRelay(): Promise<RelayHarness> {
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
            capabilities: [SERVER_CAPABILITY_NOTIFY],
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

    desktop = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.0.0',
      onInvoke: async (_src, channel) => ({ ok: true, from: 'desktop-upstream', channel }),
    });
    await desktop.connect();

    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => relay!.url,
      getToken: async () => 'test-relay-token',
      deviceName: 'MacBook-Pro',
    });
    // A single relay WebSocket keeps connection-wide timeout recovery; only
    // Agent-Net's independently reliable peer streams opt into peer isolation.
    const relayUnderlay = (edge.client as unknown as {
      opts?: { reliablePeerTransport?: () => boolean };
    }).opts?.reliablePeerTransport;
    expect(relayUnderlay).toBeUndefined();

    const helloPromise = relay.nextFrame((e) => e.kind === 'hello');
    edge.start();
    const hello = await helloPromise;
    expect((hello.payload as { deviceName?: string }).deviceName).toBe('MacBook-Pro');

    // Wait for hello-ack processing via status callback.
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

    // 1. Authorized link-open -> link-accept.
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

    // 2. Disallowed channel -> CHANNEL_NOT_ALLOWED.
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

    // 3. Allowlisted business channel -> routed to attached Cindy Desktop upstream.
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

    // 4. Remote desktop start -> handled locally in daemon and survives Desktop disconnect!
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

    // Heartbeat over relay still succeeds while Desktop is completely disconnected!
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

    // 5. transport-timeout link-close must NOT terminate the active remote desktop lease!
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { reason: 'transport-timeout' },
    });
    await new Promise((r) => setImmediate(r));
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);

    // 6. Revoked peer is denied on link-open (link-close: revoked) and on invoke (ACCESS_REVOKED)!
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

    // 7. Explicit peer link-close ends the remote desktop session cleanly.
    relay.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'link-close',
      src: 'viewer-iphone',
      dst: 'daemon-dev-1',
      payload: { reason: 'user-closed' },
    });
    // Allow event loop microtask turn to process frame.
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

    // 1. Agent-Net peer opens and invokes on primary transport.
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

    // 2. Simultaneously, non-Agent-Net legacy phone opens, invokes, and receives push over legacy WS relay!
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

    // Phone notifications ride the relay connection (one transport, no duplicates),
    // even while Agent-Net is the primary.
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

    // 3. Agent-Net-capable peer attempting business invoke on legacy WS is rejected (Encrypted transport required).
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

    // 4. Encrypted-only mode (`fallbackToRelayWs: false`) must never open a legacy WS socket.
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
    // Agent-Net-only still multiplexes per-peer reliable streams: retry
    // exhaustion must reset the stalled peer, not close the whole node.
    const agentNetUnderlay = (edge.client as unknown as {
      opts?: { reliablePeerTransport?: () => boolean };
    }).opts?.reliablePeerTransport;
    expect(agentNetUnderlay?.()).toBe(true);

    // With no relay connection, notifications use the Agent-Net primary.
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

      // During an app upgrade, existing links stay open while a new link-open advertises [].
      desktop.prepareForAppUpgrade('2.1.0');
      await new Promise((r) => setImmediate(r));
      desktop.disconnect();
      await vi.waitFor(() => expect(daemon!.getStatus().upstream.attached).toBe(false));

      const upgradeAccept = await openPeer('during-upgrade-peer', 'open-during-upgrade');
      expect(upgradeAccept.capabilities).toEqual([]);

      // Reattach with reduced capabilities (without history-view-v1): biz-peer is reset with transport-timeout,
      // while rd-peer (holding an active remote desktop session) is preserved!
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
      // 1. Outbound openLink -> relay receives link-open, responds link-accept.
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

      // 2. Outbound allowlisted invoke -> relay receives invoke, responds invoke-result.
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

      // 3. Outbound disallowed channel -> rejected locally with CHANNEL_NOT_ALLOWED.
      await expect(
        desktop.invokeOutbound('remote-mac', { channel: 'shell:open-path', args: ['/etc/passwd'] }),
      ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });

      // 4. Incoming presence, push, and link-close frames propagate to Desktop callbacks.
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

      // 4b. Phone notifications forwarded over the bridge reach the daemon edge and relay.
      const notifyFrame = relay.nextFrame((e) => e.kind === 'notify');
      expect(desktop.sendNotify({
        notificationId: 'notify-bridge',
        category: 'session-needs-reply',
        title: 'Bridge notify',
        deepLink: 'cindy://sessions/bridge',
        collapseId: 'bridge',
      })).toBe(true);
      expect((await notifyFrame).payload).toMatchObject({ notificationId: 'notify-bridge' });

      // 5. Outbound closeLink -> relay receives link-close.
      const outCloseFrame = relay.nextFrame((e) => e.kind === 'link-close' && e.dst === 'remote-mac');
      desktop.closeOutboundLink('remote-mac', 'user');
      expect((await outCloseFrame).payload).toEqual({ reason: 'user' });

      // 6. Bridge disconnect rejects in-flight outbound requests immediately with NOT_CONNECTED.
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

  // 测试价值
  // - 生产入口与可观察结果：经真实 `DeviceLinkEdge` + `RemoteDaemonServer` + `RemoteDaemonBridgeClient` 委托链路，
  //   在上游 `onInvoke` 返回合成 JPEG 像素的夹具下，验证同账号缩略图请求在正常、撤权、访客、发送背压与断链重连后
  //   均不会触发抓屏、不会让任何合成像素进入桥接/中继/可靠 pending 队列，且回包均为无像素 `unavailable` 或明确错误码；
  //   同时验证即便直接调用 `bridgeClient.handleInvoke` 返回合成像素，跨进程桥接层也会在发送前剥离为无像素 `unavailable`。
  // - Bug／规则依据：PR #15383 合入 #15119 后复审指出，独立守护进程委托路径经异步桥接与普通可靠队列发包，无法在最终写帧前同步复核隐私授权。
  // - 现有覆盖缺口：此前无测试覆盖 `DeviceLinkEdge` / `RemoteDaemonServer` / `RemoteDaemonBridgeClient` 对 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL` 的 fail-closed 边界。
  // - 最小失败输入：向 `DeviceLinkEdge` 发 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL` 请求且上游 `onInvoke` 返回合成 JPEG 帧。
  // - tier：unit（本地 loopback WS relay + 内存假适配器）。
  it('fails closed without queueing or leaking thumbnail pixels across daemon edge, revocation, backpressure, reconnect, and bridge handoff', async () => {
    const SYNTHETIC_JPEG = 'SYNTHETIC_DAEMON_EDGE_THUMBNAIL_JPEG_BASE64';
    const syntheticPixelReply = {
      version: 1 as const,
      status: 'ok' as const,
      format: 'jpeg' as const,
      dataBase64: SYNTHETIC_JPEG,
      width: 320,
      height: 180,
      capturedAt: '2026-12-04T00:00:00.000Z',
    };
    const transport = await createLoopbackRelay();
    relay = transport;
    const rootDir = path.join(tmpRoot, 'thumbnail-fail-closed');
    const server = new RemoteDaemonServer({
      rootDir,
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [],
        canControl: async () => false,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();

    const onInvoke = vi.fn().mockResolvedValue(syntheticPixelReply);
    desktop = new RemoteDaemonBridgeClient({ rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke });
    await desktop.connect();

    const running = new DeviceLinkEdge({ daemon: server, getWsUrl: () => transport.url, getToken: async () => 'fixture' });
    edge = running;
    const waitOnline = () => new Promise<void>((resolve) => {
      if (running.client.getStatus() === 'online') return resolve();
      const off = running.client.onStatusChange((s) => {
        if (s === 'online') {
          off();
          resolve();
        }
      });
    });
    running.start();
    await transport.nextFrame((env) => env.kind === 'hello');
    await waitOnline();

    // 1. Authorized same-account controller -> pixel-free unavailable, zero upstream invoke.
    const openReliableLink = async (requestId: string): Promise<string> => {
      const acceptPromise = transport.nextFrame((env) => env.kind === 'link-accept' && env.dst === 'ctrl-thumb');
      transport.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'link-open',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        id: requestId,
        payload: {
          controllerName: 'ThumbCtrl',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
          transportStreamId: 'stream-ctrl-thumb',
        },
      });
      const acceptFrame = await acceptPromise;
      const streamId = (acceptFrame.payload as { transportStreamId?: string } | undefined)?.transportStreamId;
      expect(streamId).toBeTruthy();
      transport.sendToDaemon({
        v: PROTOCOL_VERSION,
        kind: 'push',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        payload: {
          channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
          payload: { streamId: streamId!, ackSeq: 0, linkRequestId: requestId },
        },
      });
      return streamId!;
    };
    const daemonStreamId = await openReliableLink('open-thumb-1');

    const thumbReq = [{ version: 1, maxWidth: 320, format: 'jpeg' }];
    const decodeResult = (env: Envelope) => {
      const wrapped = parseTransportPayload(env.payload);
      return wrapped ? JSON.parse(wrapped.data) : env.payload;
    };

    const reply1Promise = transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'thumb-1');
    for (const frame of encodeReliableFrames(
      {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        id: 'thumb-1',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: thumbReq },
      },
      'stream-ctrl-thumb',
      1,
    )) {
      transport.sendToDaemon(frame);
    }
    const reply1 = decodeResult(await reply1Promise);
    expect(reply1).toEqual({
      ok: true,
      result: { version: 1, status: 'unavailable', capturedAt: expect.any(String) },
    });
    expect(JSON.stringify(reply1)).not.toContain(SYNTHETIC_JPEG);
    expect(onInvoke).not.toHaveBeenCalled();

    // 2. Scoped guest peer -> CHANNEL_NOT_ALLOWED, zero pixels, zero upstream invoke.
    const guestId = sharedTaskGuestPeer('task-1', 'member-1', 'guest-1');
    await expect(
      server.routeInboundInvoke(guestId, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, thumbReq),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });
    expect(onInvoke).not.toHaveBeenCalled();

    // 3. Revoked controller -> ACCESS_REVOKED, zero pixels, zero upstream invoke.
    await server.updateSettings({ revokedControllers: ['ctrl-thumb'] });
    const revokedReplyPromise = transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'thumb-revoked');
    for (const frame of encodeReliableFrames(
      {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        id: 'thumb-revoked',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: thumbReq },
      },
      'stream-ctrl-thumb',
      2,
    )) {
      transport.sendToDaemon(frame);
    }
    const revokedReply = decodeResult(await revokedReplyPromise);
    expect(revokedReply).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(JSON.stringify(revokedReply)).not.toContain(SYNTHETIC_JPEG);

    // 4a. Real freshly-full reliable queue BACKPRESSURE -> deferred fallback is retained and the ORIGINAL
    // requestId (`thumb-bp`) is delivered once an ACK frees queue capacity, with zero pixels anywhere.
    await server.updateSettings({ revokedControllers: [] });
    const peerTransport = (running.client as unknown as {
      peerTransport: Map<string, {
        nextSeq: number;
        pending: Map<number, { envelope: Envelope }>;
        deferredEphemeralFallbacks?: Map<string, { payload: unknown; expiresAt: number }>;
      }>;
    }).peerTransport.get('ctrl-thumb')!;
    while (peerTransport.pending.size < MAX_TRANSPORT_PENDING_MESSAGES) {
      running.client.sendInvokeResult('ctrl-thumb', `fill-${peerTransport.pending.size}`, { ok: true, result: 'busy' });
    }
    const maxFilledSeq = peerTransport.nextSeq - 1;
    for (const frame of encodeReliableFrames(
      {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        id: 'thumb-bp',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: thumbReq },
      },
      'stream-ctrl-thumb',
      3,
    )) {
      transport.sendToDaemon(frame);
    }
    await vi.waitFor(() => expect(peerTransport.deferredEphemeralFallbacks?.has('thumb-bp')).toBe(true));
    expect(JSON.stringify(Array.from(peerTransport.pending.values()))).not.toContain(SYNTHETIC_JPEG);
    expect(JSON.stringify(Array.from(peerTransport.deferredEphemeralFallbacks!.values()))).not.toContain(SYNTHETIC_JPEG);

    // Controller ACKs the saturated queue -> ORIGINAL `thumb-bp` pixel-free unavailable is emitted on wire.
    const bpReplyPromise = transport.nextFrame((env) => env.kind === 'invoke-result' && env.id === 'thumb-bp');
    transport.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'ctrl-thumb',
      dst: 'daemon-dev-1',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: daemonStreamId, ackSeq: maxFilledSeq },
      },
    });
    const bpReply = decodeResult(await bpReplyPromise);
    expect(bpReply).toEqual({
      ok: true,
      result: { version: 1, status: 'unavailable', capturedAt: expect.any(String) },
    });
    expect(JSON.stringify(bpReply)).not.toContain(SYNTHETIC_JPEG);
    expect(peerTransport.deferredEphemeralFallbacks?.size ?? 0).toBe(0);

    // 4b. Un-ACKed discardable push + shared socket BACKPRESSURE + relay disconnect & reconnect ->
    // replayPending drops stale push and delivers the ORIGINAL deferred `thumb-bp-reconnect` unavailable without any new ACK or pixels.
    transport.sendToDaemon({
      v: PROTOCOL_VERSION,
      kind: 'push',
      src: 'ctrl-thumb',
      dst: 'daemon-dev-1',
      payload: {
        channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
        payload: { streamId: daemonStreamId, ackSeq: peerTransport.nextSeq - 1 },
      },
    });
    await vi.waitFor(() => expect(peerTransport.pending.size).toBe(0));
    running.client.sendPush('ctrl-thumb', 'maker:event', { idx: 0 });
    expect(peerTransport.pending.size).toBe(1);
    const activeClientWs = (running.client as unknown as { ws: { bufferedAmount: number } | null }).ws!;
    Object.defineProperty(activeClientWs, 'bufferedAmount', {
      value: 32 * 1024 * 1024,
      configurable: true,
    });
    for (const frame of encodeReliableFrames(
      {
        v: PROTOCOL_VERSION,
        kind: 'invoke',
        src: 'ctrl-thumb',
        dst: 'daemon-dev-1',
        id: 'thumb-bp-reconnect',
        payload: { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: thumbReq },
      },
      'stream-ctrl-thumb',
      4,
    )) {
      transport.sendToDaemon(frame);
    }
    await vi.waitFor(() => expect(peerTransport.deferredEphemeralFallbacks?.has('thumb-bp-reconnect')).toBe(true));

    const reconnectHello = transport.nextFrame((env) => env.kind === 'hello');
    const reconnectedOnline = new Promise<void>((resolve) => {
      let sawOffline = false;
      const off = running.client.onStatusChange((s) => {
        if (s !== 'online') sawOffline = true;
        else if (sawOffline) {
          off();
          resolve();
        }
      });
    });
    transport.dropConnection();
    await reconnectHello;
    await reconnectedOnline;
    expect(JSON.stringify(Array.from(peerTransport.pending.values()))).not.toContain(SYNTHETIC_JPEG);
    expect(JSON.stringify(Array.from(peerTransport.deferredEphemeralFallbacks!.values()))).not.toContain(SYNTHETIC_JPEG);

    const replyAfterReconnectPromise = transport.nextFrame(
      (env) => env.kind === 'invoke-result' && env.id === 'thumb-bp-reconnect',
    );
    await openReliableLink('open-thumb-2');
    const replyAfterReconnect = decodeResult(await replyAfterReconnectPromise);
    expect(replyAfterReconnect).toEqual({
      ok: true,
      result: { version: 1, status: 'unavailable', capturedAt: expect.any(String) },
    });
    expect(JSON.stringify(replyAfterReconnect)).not.toContain(SYNTHETIC_JPEG);
    expect(peerTransport.deferredEphemeralFallbacks?.size ?? 0).toBe(0);
    expect(onInvoke).not.toHaveBeenCalled();

    // 5. Defense-in-depth: even direct bridgeClient.handleInvoke strips synthetic pixels before crossing IPC.
    const bridgeSent: unknown[] = [];
    const bridgeInternal = desktop as unknown as {
      send: (msg: unknown) => void;
      handleInvoke: (id: string, src: string, ch: string, args: unknown[]) => Promise<void>;
    };
    const origBridgeSend = bridgeInternal.send.bind(desktop);
    bridgeInternal.send = (msg: unknown) => {
      bridgeSent.push(msg);
      origBridgeSend(msg);
    };
    await bridgeInternal.handleInvoke('bridge-direct-1', 'ctrl-thumb', REMOTE_DESKTOP_THUMBNAIL_CHANNEL, thumbReq);
    expect(onInvoke).toHaveBeenCalledTimes(1);
    expect(bridgeSent).toContainEqual({
      type: 'invoke-result',
      id: 'bridge-direct-1',
      ok: true,
      result: { version: 1, status: 'unavailable', capturedAt: expect.any(String) },
    });
    expect(JSON.stringify(bridgeSent)).not.toContain(SYNTHETIC_JPEG);
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 RemoteDaemonServer + RemoteDaemonBridgeClient + DeviceLinkEdge + MockRelay，
  //   直调生产 openOutboundLink / invokeOutbound，观测到达 relay 的真实远端帧。
  // - 规则/Bug 依据：Review #14634 (6193109919) P2：启用独立守护进程后，队列等待发送槽位或冷链路建链期间插件被撤权，
  //   守护进程必须在出队派发前向桌面复验调用授权（无法复验时 fail-closed 拒绝），不得再发出远端目录或建链帧。
  // - 现有覆盖缺口：此前 deviceLinkEdge.test.ts 与 remoteInvokeSendGuard.test.ts 仅覆盖普通透传或内嵌 client 路径，
  //   未覆盖独立守护进程队列等待撤权、冷链路建链撤权及旧守护进程缺少复验能力时的 fail-closed。
  // - 最小失败输入：12 个并发 maker:provider:list 占满远端发送槽位后，第 13 个带 preSend 的目录请求入队期间撤权；
  //   旧实现在出队时不会复验 preSend，会向 relay 发出第 13 个 invoke 帧。
  // - tier：integration（真实本地 loopback WS 守护进程桥接 + 真实 DeviceLinkClient 调度器 + 模拟 relay）。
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
      // 1. Cold-link openOutboundLink revoked before daemon dispatch -> rejected with zero link-open frames on relay.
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
                // Passes desktop handoff, then revokes before daemon pre-send verification runs.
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

      // 2. Establish link to remote-mac, fill all 4 background invokeScheduler slots (`MAX_BACKGROUND_ACTIVE = 4`),
      //    then enqueue a 5th `maker:provider:list` read with `preSend` and revoke authorization before a slot frees up.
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

      // Enqueue the 5th request with preSend; it passes desktop handoff and parks in daemon's InvokeScheduler.
      let queuedAuthorized = true;
      let queuedChecks = 0;
      const extraFrame = relay.nextFrame((e) => e.kind === 'invoke' && e.dst === 'remote-mac');
      let leakedExtraFrame = false;
      void extraFrame.then(() => { leakedExtraFrame = true; }).catch(() => {});

      const invokeSpy = vi.spyOn(edgeManager.edge!, 'invokeOutbound');
      const queuedRequest = desktop.invokeOutbound(
        'remote-mac',
        { channel: 'maker:provider:list', args: [{ slot: 'revoked-while-queued' }] },
        10_000,
        {
          preSend: () => {
            queuedChecks += 1;
            if (!queuedAuthorized) throw new Error('PLUGIN_REVOKED');
          },
        },
      );

      // Wait until the daemon has actually received and enqueued the 5th request in InvokeScheduler.
      await vi.waitFor(() => expect(invokeSpy).toHaveBeenCalledTimes(1));
      expect(queuedChecks).toBe(1);
      expect(leakedExtraFrame).toBe(false);

      // Revoke plugin authorization while queued, then finish the 4 occupying requests so the 5th dequeues.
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

      await expect(queuedRequest).rejects.toThrow('PLUGIN_REVOKED');
      expect(queuedChecks).toBe(2);
      expect(leakedExtraFrame).toBe(false);

      // 3. Fail closed when connected to an older daemon that does not advertise outboundPreSendCheck.
      const legacyTmp = path.join(tmpRoot, 'legacy-daemon-presend');
      await fs.mkdir(legacyTmp, { recursive: true });
      const { WebSocketServer } = await import('ws');
      const legacyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve) => legacyServer.once('listening', () => resolve()));
      const legacyPort = (legacyServer.address() as { port: number }).port;
      const legacyMessages: unknown[] = [];
      legacyServer.on('connection', (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string };
          legacyMessages.push(msg);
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
      } finally {
        legacyClient.disconnect();
        await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
      }
    } finally {
      edgeManager.dispose();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 RemoteDaemonServer + RemoteDaemonBridgeClient + DeviceLinkEdge（带签名中继 peerChallenge）+ loopback relay，
  //   直调生产 openOutboundLink，验证签名认证延迟发送（flushRelayChallenge）与 LINK_OPEN_LOST 补发前均重新向桌面核对插件授权。
  // - 规则/Bug 依据：Review #14634 (6193563105) P2：此前 openLink 首次异步校验后只存同步 WS 连接检查，延迟发送或补发建链帧时
  //   桌面仍在线但插件已撤权会被漏放行。
  // - 现有覆盖缺口：此前守护进程集成测试仅覆盖普通中继冷建链与调度队列，未覆盖签名中继延迟发送与 LINK_OPEN_LOST 补发边界。
  // - 最小失败输入：1) peerChallenge='needed' 期间撤权再完成挑战；2) 首次 link-open 发出后撤权再触发 LINK_OPEN_LOST；
  //   旧代码会在两处继续向 relay 发出 link-open。
  // - tier：integration（真实 loopback WS 桥接 + 真实 DeviceLinkClient 签名认证队列与重发状态机）。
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

    // 1. Signed-relay challenge defers link-open; plugin is revoked while Desktop WS stays online before challenge completes.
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
    // Wait until link-open passed initial desktop + daemon checks and parked in relayChallenges (probe emitted).
    await challengeProbe;
    expect(signedChecks).toBe(2);
    expect(signedOpenFrames).toHaveLength(0);

    // Revoke plugin while Desktop stays connected, then complete peer challenge to trigger flushRelayChallenge.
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

    // 2. LINK_OPEN_LOST resend: initial link-open sent, plugin revoked before resend -> cancelled with zero resent frames.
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

    // 3. Control: when authorization stays valid on LINK_OPEN_LOST, resend re-checks and succeeds on link-accept.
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

  // 测试价值
  // - 生产入口与可观察结果：真实 RemoteDaemonServer + RemoteDaemonBridgeClient + DeviceLinkEdge（带签名中继 peerChallenge）
  //   与已协商 reliable-transport-v1 的对端链路，直调生产 invokeOutbound 发送 maker:provider:list：
  //   验证入队在可靠待发队列等待签名挑战的目录 invoke 在首次物理写出前会复核桌面 preSendAsync：
  //   若等待期间撤权，请求以 PLUGIN_REVOKED 失败、不发任何业务帧、且该 seq 以 transport-skip 退休不卡后续流；
  //   若仍获授权，则在同条可靠流上按序发出业务帧并收到可靠 invoke-result。
  // - 规则/Bug 依据：Review #14634 (6193809984) P1：此前 reliable 队列的 retryPending/sendReliableFrames 仅检查签名会话与过期，
  //   未在未写出可靠请求首次物理写出前复核 preSend/preSendAsync。
  // - 现有覆盖缺口：此前守护进程集成测试仅覆盖未协商可靠传输的认证队列建链帧，未覆盖可靠传输队列里等待 peerChallenge 的目录 invoke。
  // - 最小失败输入：可靠链路就绪后将 peerChallenge 切回 needed，目录 invoke 入 reliable pending 期间撤权，完成挑战后旧代码会直接写出业务帧。
  // - tier：integration（真实 loopback WS 桥接 + 真实可靠传输与签名认证状态机）。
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

    // 1. Negotiate a real reliable-transport-v1 outbound link with 'reliable-peer'.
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

    // 2. Peer challenge reverts to 'needed': directory invoke queues unsent in reliable peer.pending.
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

    // Revoke plugin while Desktop WS stays connected, then complete peer challenge.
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

    // Reliable seq=1 must have been retired with a transport-skip placeholder, never a business invoke.
    const seq1Wire = await seq1SkipPromise;
    const seq1Parsed = parseTransportPayload(seq1Wire.payload);
    expect(seq1Parsed).not.toBeNull();
    const seq1Inner = decodeTransportJson(seq1Parsed!.data, seq1Parsed!.meta.segment?.totalBytes);
    expect(isTransportSkipPayload(seq1Inner)).toBe(true);
    expect(seq1Frames).toHaveLength(1);

    // 3. Control: while still authorized on the SAME reliable stream, a queued directory invoke
    //    re-verifies desktop preSend, sends seq=2 business invoke, and resolves cleanly.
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
    const okInvoke = desktop.invokeOutbound(
      'reliable-peer',
      { channel: 'maker:provider:list', args: [] },
      5_000,
      { preSend: () => { okChecks += 1; } },
    );
    await secondProbe;
    expect(okChecks).toBe(2);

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
    expect(okChecks).toBe(3);
    const seq2Parsed = parseTransportPayload(seq2Wire.payload);
    expect(seq2Parsed).not.toBeNull();
    const seq2Inner = decodeTransportJson(seq2Parsed!.data, seq2Parsed!.meta.segment?.totalBytes) as { channel?: string };
    expect(seq2Inner.channel).toBe('maker:provider:list');

    // Answer with a reliable invoke-result on the peer's stream.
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
  });
});
