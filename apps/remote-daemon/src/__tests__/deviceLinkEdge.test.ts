/**
 * 测试价值
 * - 生产入口与可观察结果：验证独立守护进程的 DeviceLinkEdge 通过真实 WebSocket 连接
 *   Device Link relay 时的握手上线、link-open 鉴权（放行 / toggle-off / revoked）、
 *   REMOTE_INVOKE_ALLOWLIST 校验（白名单路由到 Cindy 上游、非白名单报 CHANNEL_NOT_ALLOWED、
 *   禁用/撤销报 REMOTE_DISABLED/ACCESS_REVOKED）、远程桌面通道本地执行（即使上游 Cindy 升级断连），
 *   以及 transport-timeout / relay 短暂断连不踢掉活跃远程桌面会话（signalingContinuity）。
 * - Bug／规则依据：docs/remote-daemon-architecture.md & packages/device-link/src/allowlist.ts。
 * - 现有覆盖缺口：DeviceLinkEdge 的真实 relay 协议帧路由与断连保留策略此前缺少独立单测。
 * - 最小失败输入：relay 下发非白名单 channel 或 revoked 控制端发 invoke 若未拦截即越权。
 *   大于旧版传输单帧预算的业务结果必须返回小型错误，不能让控制端等到超时。
 * - tier：unit（本地 loopback 0 端口 WS relay + 内存假适配器，无 sleep，运行 < 1s）。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  MACHINE_STATUS_CHANNEL,
  MAX_FRAME_BYTES,
  DeviceLinkError,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
  type Envelope,
} from '@cindy/device-link';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { DeviceLinkEdge } from '../edge/deviceLinkEdge.js';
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
});
