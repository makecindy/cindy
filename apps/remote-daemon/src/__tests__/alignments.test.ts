/**
 * 测试价值
 * - 生产入口与可观察结果：验证独立远程守护进程与近期远桌优化线的 5 项对齐契约：
 *   (1) `op: "credential"` 自动解锁握手 + `authenticationSession` 门禁 + 解锁后 750ms 缓冲 + 认证期间阻断自升级；
 *   (2) 空闲 0 会话时彻底停掉 1s 常驻轮询（#15021），仅在有活跃会话期间启停；
 *   (3) `DeviceLinkEdge` 优先接入 `@cindy/agent-net` 局域网直连（含路径查询与换网重探）并在不可用时回退 WS 中转；
 *   (4) macOS `#15027` 参数构造（`--cursor-overlay` / `--post-unlock-delay-ms`）与 Windows/Linux `#15068` `StaticFrameCache` 静止帧/光标复用。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（第七节，对齐 #15013/#15021/#15027/#15049/#15068）。
 * - 现有覆盖缺口：新增自动解锁桥接、按需 tick、Agent-Net 边缘接入及静止帧缓存此前无独立单测。
 * - 最小失败输入：未认证对端跳过 credential 调 start 若放行即绕过锁屏门禁；0 会话仍有 tick 即违背省电契约。
 * - tier：unit（本地 loopback + 内存假适配器/假 socket，无真实等待，运行 < 1s）。
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AgentNetAppSocket } from '@cindy/agent-net';
import {
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
  type Envelope,
  type RemoteDesktopCursor,
} from '@cindy/device-link';
import type { RemoteCredentialProvider } from '../credentials/credentialProvider.js';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { DeviceLinkEdge } from '../edge/deviceLinkEdge.js';
import {
  buildMacOsH264CaptureArgs,
  createDefaultPlatformAdapter,
  StaticFrameCache,
} from '../platform/defaultAdapter.js';
import {
  POST_UNLOCK_CAPTURE_SETTLE_MS,
  RemoteDesktopService,
  type PlatformDesktopAdapter,
  type ResolveVideoSourceContext,
} from '../remoteDesktopService.js';
import type { NativeMediaClient } from '../media/nativeMediaClient.js';
import { computeDirectorySha256 } from '../upgrade/versionedStore.js';

describe('Remote Daemon alignments with #15013 / #15021 / #15027 / #15049 / #15068', () => {
  let tmpRoot = '';
  let daemon: RemoteDaemonServer | null = null;
  let edge: DeviceLinkEdge | null = null;
  let wss: WebSocketServer | null = null;

  it('rejects a production video offer without a real capture source instead of opening an empty stream', async () => {
    const adapter = createDefaultPlatformAdapter();
    await expect(adapter.resolveVideoSource!({
      lease: 'no-capture',
      display: { id: 'unavailable-display', name: 'Unavailable', width: 800, height: 600 },
      controlling: false,
    })).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    if (process.platform !== 'darwin') {
      await expect(adapter.listDisplays()).resolves.toEqual([]);
      await expect(adapter.canControl()).resolves.toBe(false);
    }
  });

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rd-align-'));
  });

  afterEach(async () => {
    edge?.stop();
    if (daemon) await daemon.close();
    if (wss) await new Promise<void>((resolve) => wss!.close(() => resolve()));
    edge = null;
    daemon = null;
    wss = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('enforces authenticationSession gate, handles op=credential auto-unlock, passes 750ms post-unlock settle, and blocks self-upgrade during auth', async () => {
    let clock = 10_000;
    const authSessions = new Map<string, string>();
    let lastUnlockedAt: number | null = null;
    let resolvedContext: ResolveVideoSourceContext | undefined;

    const credentialProvider: RemoteCredentialProvider = {
      authenticationSession: (peer) => authSessions.get(peer) ?? null,
      readLockState: vi.fn<RemoteCredentialProvider['readLockState']>(async () => (lastUnlockedAt ? 'unlocked' : 'locked')),
      prepare: vi.fn(async () => 'signed-host-descriptor-v1'),
      handleCredentialRequest: vi.fn<RemoteCredentialProvider['handleCredentialRequest']>(async (peer, raw, execute) => {
        const req = raw as { kind?: string; inner?: unknown };
        if (req.kind === 'open') {
          authSessions.set(peer, 'auth-sess-1');
          return { handle: 'h1', answer: 'ok' };
        }
        lastUnlockedAt = clock;
        const innerResult = await execute(req.inner);
        return { ciphertext: JSON.stringify(innerResult) };
      }),
      closePeer: async (peer) => {
        authSessions.delete(peer);
      },
      closeAll: async () => {
        authSessions.clear();
      },
      hasActiveAuthSessions: () => authSessions.size > 0,
      getLastUnlockedAt: () => lastUnlockedAt,
      dispose: () => {
        authSessions.clear();
      },
    };

    const fakeMedia = {
      ensureStarted: vi.fn(async () => ({ version: '0.1.0', protocol: 1 })),
      offer: vi.fn(async () => 'v=0\r\nfake-answer\r\n'),
      ice: vi.fn(async () => ({ attemptId: '1', candidates: [], next: 0, complete: true })),
      stop: vi.fn(async () => {}),
      setViewerHidden: vi.fn(async () => {}),
      setBackgroundViewing: vi.fn(async () => {}),
      sendChannelReply: vi.fn(),
      dispose: vi.fn(),
    } as unknown as NativeMediaClient;

    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [{ id: '1', name: 'Built-in', width: 1440, height: 900 }],
      canControl: async () => true,
      resolveVideoSource: async (_lease, _settings, ctx) => {
        resolvedContext = ctx;
        return { kind: 'external' };
      },
    };

    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'daemon'),
      version: '0.1.0',
      adapter,
      credentialProvider,
      mediaClient: fakeMedia,
      now: () => clock,
    });
    await daemon.start();

    const allowed = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
    for (const denied of [
      { remoteControlEnabled: false },
      { remoteDesktopEnabled: false },
      { revokedControllers: ['viewer-ios'] },
    ]) {
      daemon.updateSettings({ ...allowed, ...denied });
      for (const kind of ['status', 'prepare', 'open']) {
        await expect(daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
          { op: 'credential', version: 1, kind },
        ])).rejects.toThrow('DESKTOP_DISABLED');
      }
    }
    expect(credentialProvider.readLockState).not.toHaveBeenCalled();
    expect(credentialProvider.prepare).not.toHaveBeenCalled();
    expect(credentialProvider.handleCredentialRequest).not.toHaveBeenCalled();
    daemon.updateSettings(allowed);

    // 1. Unauthenticated peer cannot start remote desktop directly!
    await expect(
      daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
        { op: 'start', displayId: '1', control: true },
      ]),
    ).rejects.toThrow('DESKTOP_AUTHENTICATION_REQUIRED');

    // 2. Credential status + prepare work over REMOTE_DESKTOP_CHANNEL.
    const statusRes = await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      { op: 'credential', version: 1, kind: 'status' },
    ]);
    expect(statusRes).toEqual({ version: 1, state: 'locked' });

    const prepRes = await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      { op: 'credential', version: 1, kind: 'prepare' },
    ]);
    expect(prepRes).toEqual({ version: 1, ready: true, descriptor: 'signed-host-descriptor-v1' });

    // 3. Open credential session -> blocks daemon self-upgrade even before desktop lease starts!
    await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      { op: 'credential', version: 1, kind: 'open' },
    ]);
    const v2Dir = path.join(tmpRoot, 'v0.2.0');
    await fs.mkdir(v2Dir, { recursive: true });
    await fs.writeFile(path.join(v2Dir, 'daemon.mjs'), '// v0.2.0\n');
    const stageSnap = await daemon.upgradeController.stageUpgrade({
      version: '0.2.0',
      sourceDir: v2Dir,
      sha256: await computeDirectorySha256(v2Dir),
    });
    expect(stageSnap.status).toBe('staged-waiting-idle');
    expect(stageSnap.blockReasons).toContain('critical-remote-op-in-flight');

    // 4. Encrypted auto-unlock command starts remote desktop & triggers 750ms post-unlock settle on offer!
    const unlockedStart = (await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      {
        op: 'credential',
        version: 1,
        kind: 'message',
        inner: { op: 'start', displayId: '1', control: true },
      },
    ])) as { ciphertext: string };
    const lease = (JSON.parse(unlockedStart.ciphertext) as { lease: string }).lease;
    expect(lease).toBeTruthy();

    clock += 200; // Within post-unlock settle window
    await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      {
        op: 'offer',
        lease,
        sdp: 'v=0\r\nfake-offer\r\n',
        cursorOverlay: true,
        settings: { fps: 30, quality: 'auto', audio: false },
      },
    ]);
    expect(resolvedContext).toEqual({
      cursorOverlay: true,
      postUnlockDelayMs: POST_UNLOCK_CAPTURE_SETTLE_MS,
    });
  });

  it('fails closed on op=credential prepare/open when no credentialProvider is configured and stops 1s tick timer when idle', async () => {
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });

    // PR #15021: zero 1s polling while idle!
    service.start();
    expect(service.isTickTimerRunning()).toBe(false);

    // Fail-closed when no credential provider is configured.
    expect(
      await service.handleRequest('peer-1', { op: 'credential', version: 1, kind: 'status' }),
    ).toEqual({ version: 1, state: 'unavailable' });
    await expect(
      service.handleRequest('peer-1', { op: 'credential', version: 1, kind: 'prepare' }),
    ).rejects.toThrow('CREDENTIAL_UNAVAILABLE');

    // Arm tick ONLY while a remote desktop session is active, and clear immediately on stop!
    const started = (await service.handleRequest('peer-1', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as { lease: string };
    expect(service.isTickTimerRunning()).toBe(true);

    await service.handleRequest('peer-1', { op: 'stop', lease: started.lease });
    expect(service.isTickTimerRunning()).toBe(false);

    service.dispose();
  });

  it('connects DeviceLinkEdge via @cindy/agent-net direct transport (with path lookup + networkChanged) and falls back cleanly to WS relay', async () => {
    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'an-daemon'),
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
    });
    await daemon.start();

    // 1. Agent-Net socket path (LAN direct signaling)
    const networkChangedSpy = vi.fn();
    class FakeAgentNetSocket extends EventEmitter {
      readyState = 0;
      bufferedAmount = 0;
      deviceId = 'daemon-lan-1';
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
                  deviceId: 'daemon-lan-1',
                  userId: 'user-1',
                  serverTime: Date.now(),
                },
              }),
            );
          });
        }
      }
      close(): void {
        this.emit('close', 1000, Buffer.from(''));
      }
      terminate(): void {
        this.emit('close', 1006, Buffer.from(''));
      }
      pathTo(id: string): string {
        return id === 'iphone-lan' ? 'direct' : 'relay';
      }
      networkChanged(): void {
        networkChangedSpy();
      }
    }

    const fakeSock = new FakeAgentNetSocket();
    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => 'ws://127.0.0.1:1',
      getToken: async () => 'tok',
      agentNet: {
        openSocket: async () => {
          setImmediate(() => {
            fakeSock.readyState = 1;
            fakeSock.emit('open');
          });
          return fakeSock as unknown as AgentNetAppSocket;
        },
      },
    });
    edge.start();
    await new Promise<void>((resolve) => {
      if (daemon!.getStatus().deviceLinkConnected) return resolve();
      const off = edge!.client.onStatusChange((s) => {
        if (s === 'online') {
          off();
          resolve();
        }
      });
    });

    expect(edge.getTransportMode()).toBe('agent-net');
    expect(daemon.getStatus().deviceLinkTransport).toBe('agent-net');
    expect(edge.getPeerPath('iphone-lan')).toBe('direct');
    edge.notifyNetworkChanged();
    expect(networkChangedSpy).toHaveBeenCalledTimes(1);
    edge.stop();

    // 2. Fallback to WS relay when Agent-Net socket is unavailable
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss!.once('listening', () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === 'string') throw new Error('relay bind failed');
    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const env = JSON.parse(raw.toString('utf8')) as Envelope;
        if (env.kind === 'hello') {
          sock.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'hello-ack',
              payload: {
                serverProtocolVersion: PROTOCOL_VERSION,
                deviceId: 'daemon-ws-fallback',
                userId: 'user-1',
                serverTime: Date.now(),
              },
            }),
          );
        }
      });
    });

    edge = new DeviceLinkEdge({
      daemon,
      getWsUrl: () => `ws://127.0.0.1:${addr.port}`,
      getToken: async () => 'tok',
      agentNet: {
        openSocket: async () => null,
        fallbackToRelayWs: true,
      },
    });
    edge.start();
    await new Promise<void>((resolve) => {
      if (daemon!.getStatus().deviceLinkConnected) return resolve();
      const off = edge!.client.onStatusChange((s) => {
        if (s === 'online') {
          off();
          resolve();
        }
      });
    });
    expect(edge.getTransportMode()).toBe('relay-ws');
    expect(daemon.getStatus().deviceLinkTransport).toBe('relay-ws');
  });

  it('builds PR #15027 macOS H.264 capture args and reuses PR #15068 static frames and cursors', () => {
    expect(
      buildMacOsH264CaptureArgs(
        '69733248',
        { fps: 60, quality: 'hd', audio: false },
        { cursorOverlay: true, postUnlockDelayMs: 750 },
      ),
    ).toEqual([
      '69733248',
      '60',
      '8000000',
      '2560',
      '--cursor-overlay',
      '--post-unlock-delay-ms',
      '750',
    ]);

    const cache = new StaticFrameCache();
    // Reject `same: true` before any full frame exists.
    expect(cache.resolve({ same: true })).toBeNull();

    const cursor1: RemoteDesktopCursor = {
      visible: true,
      x: 0.25,
      y: 0.5,
      width: 18,
      height: 18,
      hotX: 1,
      hotY: 1,
      shape: 'default',
      png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    };
    expect(cache.resolve({ jpeg: 'FRAME1BASE64', cursor: cursor1 })).toEqual({
      jpeg: 'FRAME1BASE64',
      cursor: cursor1,
    });
    // Stationary frame with omitted cursor reuses both JPEG and cached cursor.
    expect(cache.resolve({ same: true })).toEqual({
      jpeg: 'FRAME1BASE64',
      cursor: cursor1,
    });
    // Stationary frame with moved cursor reuses JPEG and updates cursor.
    const cursor2: RemoteDesktopCursor = { ...cursor1, x: 0.75, shape: 'pointer' };
    expect(cache.resolve({ same: true, cursor: cursor2 })).toEqual({
      jpeg: 'FRAME1BASE64',
      cursor: cursor2,
    });
  });
});
