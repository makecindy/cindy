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
    const adapter = createDefaultPlatformAdapter({
      env: {},
      mediaBinaryPath: path.join(tmpRoot, 'missing-media'),
      inputBinaryPath: path.join(tmpRoot, 'missing-input'),
      macCaptureBinaryPath: path.join(tmpRoot, 'missing-capture'),
    });
    await expect(adapter.resolveVideoSource!({
      lease: 'no-capture',
      display: { id: 'unavailable-display', name: 'Unavailable', width: 800, height: 600 },
      controlling: false,
    })).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    await expect(adapter.listDisplays()).resolves.toEqual([]);
    await expect(adapter.canControl()).resolves.toBe(false);
    await expect(adapter.canCapture!()).resolves.toBe(false);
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

  it('takes one preview from the live Mac capture during startup and drops a replaced attempt', async () => {
    let now = 10_000;
    const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const deferred = Promise.withResolvers<string>();
    const reading = Promise.withResolvers<void>();
    const startupPreview = vi.fn(async () => {
      reading.resolve();
      return deferred.promise;
    });
    const readFrame = vi.fn(async () => 'snapshot');
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '3', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => false,
        readFrame,
        resolveVideoSource: async () => ({ kind: 'h264-command', executable: 'capture' }),
      },
      mediaClient: {
        offer: async () => 'v=0\r\n', stop: vi.fn(async () => {}), dispose: vi.fn(), startupPreview,
      } as unknown as NativeMediaClient,
      now: () => now,
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    try {
      const { lease } = await service.handleRequest('viewer', {
        op: 'start', displayId: '3', control: false,
      }) as { lease: string };
      const frame = () => service.handleRequest('viewer', { op: 'frame', lease });
      const offer = (attemptId: string) => service.handleRequest('viewer', { op: 'offer', lease, attemptId, sdp: 'v=0\r\n' });
      await offer('old');
      now += 350;
      const stale = frame();
      await reading.promise;
      await offer('new');
      deferred.resolve('old-preview');
      await expect(stale).resolves.toEqual({ jpeg: null });
      startupPreview.mockResolvedValueOnce('new-preview');
      now += 350;
      const result = await frame();
      expect(startupPreview).toHaveBeenCalledTimes(2);
      expect(startupPreview).toHaveBeenLastCalledWith(lease, 'new');
      expect(result).toEqual({ jpeg: 'new-preview' });
      now += 350;
      await expect(frame()).resolves.toEqual({ jpeg: null });
      expect(startupPreview).toHaveBeenCalledTimes(2);
      expect(readFrame).not.toHaveBeenCalled();
      now += 2500;
      await expect(frame()).resolves.toEqual({ jpeg: 'snapshot' });
    } finally {
      date.mockRestore();
      deferred.resolve('old-preview');
      service.dispose();
    }
  });

  it('runs independent display and control probes concurrently without caching permissions', async () => {
    const displays = Promise.withResolvers<never[]>();
    const listDisplays = vi.fn(() => displays.promise);
    const canControl = vi.fn(async () => false);
    const service = new RemoteDesktopService({
      adapter: { platform: 'darwin', listDisplays, canControl },
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    try {
      const first = service.handleRequest('viewer', { op: 'capabilities' });
      await vi.waitFor(() => expect(listDisplays).toHaveBeenCalledOnce());
      expect(canControl).toHaveBeenCalledOnce();
      displays.resolve([]);
      await expect(first).resolves.toMatchObject({ canControl: false });
      canControl.mockResolvedValue(true);
      await expect(service.handleRequest('viewer', { op: 'capabilities' })).resolves.toMatchObject({ canControl: true });
    } finally {
      displays.resolve([]);
      service.dispose();
    }
  });

  it('keeps macOS preview capture out of video startup and restores it on timeout, failure and lease replacement', async () => {
    let now = 10000;
    const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const opening = Promise.withResolvers<string>();
    const preview = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const latePreview = Promise.withResolvers<void>();
    const lateReading = Promise.withResolvers<void>();
    let pending: AbortSignal | undefined;
    const readFrame = vi.fn(async (_display: string, _cursor?: boolean, signal?: AbortSignal) => {
      pending = signal;
      reading.resolve();
      await preview.promise;
      return 'preview';
    });
    const offer = vi.fn(async () => opening.promise);
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '3', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => false,
        readFrame,
        resolveVideoSource: async () => ({ kind: 'h264-command', executable: 'capture' }),
      },
      mediaClient: { offer, stop: vi.fn(async () => {}), dispose: vi.fn() } as unknown as NativeMediaClient,
      now: () => now,
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    const start = async () => (await service.handleRequest('viewer', {
      op: 'start', displayId: '3', control: false,
    }) as { lease: string }).lease;
    let lease = await start();
    const frame = () => service.handleRequest('viewer', { op: 'frame', lease });
    const connect = () => service.handleRequest('viewer', { op: 'offer', lease, sdp: 'v=0\r\n' });
    try {
      const early = frame();
      await reading.promise;
      const answer = connect();
      await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
      expect(pending?.aborted).toBe(true);
      preview.resolve();
      await expect(early).resolves.toEqual({ jpeg: null });
      now += 350;
      await expect(frame()).resolves.toEqual({ jpeg: null });
      now += 3000;
      await expect(frame()).resolves.toEqual({ jpeg: 'preview' });
      now += 350;
      readFrame.mockImplementationOnce(async (_display, _cursor, signal) => {
        pending = signal;
        lateReading.resolve();
        await latePreview.promise;
        return 'stale preview';
      });
      const late = frame();
      await lateReading.promise;
      expect(pending?.aborted).toBe(false);
      opening.resolve('v=0\r\n');
      await answer;
      latePreview.resolve();
      await expect(late).resolves.toEqual({ jpeg: null });
      expect(pending?.aborted).toBe(true);
      now += 350;
      await expect(frame()).resolves.toEqual({ jpeg: null });
      expect(readFrame).toHaveBeenCalledTimes(3);
      now += 3000;
      await expect(frame()).resolves.toEqual({ jpeg: 'preview' });
      offer.mockRejectedValueOnce(new Error('capture unavailable'));
      await expect(connect()).rejects.toThrow('capture unavailable');
      now += 350;
      await expect(frame()).resolves.toEqual({ jpeg: 'preview' });
      await connect();
      await service.handleRequest('viewer', { op: 'stop', lease });
      lease = await start();
      now += 350;
      await expect(frame()).resolves.toEqual({ jpeg: 'preview' });
    } finally {
      opening.resolve('v=0\r\n');
      preview.resolve();
      latePreview.resolve();
      date.mockRestore();
      service.dispose();
    }
  });

  it('aborts an in-flight macOS preview snapshot when the lease stops before a new session starts', async () => {
    let now = 10000;
    const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const firstDone = Promise.withResolvers<void>();
    const signals: Array<AbortSignal | undefined> = [];
    const readFrame = vi.fn(async (_display: string, _cursor?: boolean, signal?: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) {
        await firstDone.promise;
        return 'first';
      }
      return 'second';
    });
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '3', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => false,
        readFrame,
        resolveVideoSource: async () => ({ kind: 'h264-command', executable: 'capture' }),
      },
      mediaClient: { offer: vi.fn(async () => 'v=0\r\n'), stop: vi.fn(async () => {}), dispose: vi.fn() } as unknown as NativeMediaClient,
      now: () => now,
      getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
    });
    try {
      const { lease } = await service.handleRequest('viewer', {
        op: 'start', displayId: '3', control: false,
      }) as { lease: string };
      const first = service.handleRequest('viewer', { op: 'frame', lease });
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]?.aborted).toBe(false);
      await service.handleRequest('viewer', { op: 'stop', lease });
      expect(signals[0]?.aborted).toBe(true);
      firstDone.resolve();
      await expect(first).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
      const next = await service.handleRequest('viewer', {
        op: 'start', displayId: '3', control: false,
      }) as { lease: string };
      now += 350;
      await expect(service.handleRequest('viewer', { op: 'frame', lease: next.lease })).resolves.toEqual({ jpeg: 'second' });
    } finally {
      firstDone.resolve();
      date.mockRestore();
      service.dispose();
    }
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

    await expect(
      daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
        { op: 'start', displayId: '1', control: true },
      ]),
    ).rejects.toThrow('DESKTOP_AUTHENTICATION_REQUIRED');

    const statusRes = await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      { op: 'credential', version: 1, kind: 'status' },
    ]);
    expect(statusRes).toEqual({ version: 1, state: 'locked' });

    const prepRes = await daemon.routeInboundInvoke('viewer-ios', REMOTE_DESKTOP_CHANNEL, [
      { op: 'credential', version: 1, kind: 'prepare' },
    ]);
    expect(prepRes).toEqual({ version: 1, ready: true, descriptor: 'signed-host-descriptor-v1' });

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

    clock += 200;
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

    service.start();
    expect(service.isTickTimerRunning()).toBe(false);

    expect(
      await service.handleRequest('peer-1', { op: 'credential', version: 1, kind: 'status' }),
    ).toEqual({ version: 1, state: 'unavailable' });
    await expect(
      service.handleRequest('peer-1', { op: 'credential', version: 1, kind: 'prepare' }),
    ).rejects.toThrow('CREDENTIAL_UNAVAILABLE');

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
    await vi.waitFor(() => {
      expect(daemon!.getStatus().deviceLinkConnected).toBe(true);
    });
    expect(edge.getTransportMode()).toBe('relay-ws');
    expect(daemon.getStatus().deviceLinkTransport).toBe('relay-ws');
  });

  it('keeps automatic and saver capture limits while allowing native 4K on macOS', () => {
    for (const fps of [30, 60] as const) {
      const args = (quality: 'saver' | 'auto' | 'hd') =>
        buildMacOsH264CaptureArgs('12', { fps, quality, audio: false });
      expect(args('hd')).toEqual(['12', String(fps), '8000000', '3840']);
      expect(args('auto')).toEqual(['12', String(fps), '4000000', '2560']);
      expect(args('saver')).toEqual(['12', String(fps), '1800000', '1600']);
    }
    expect(buildMacOsH264CaptureArgs('12')).toEqual(['12', '30', '4000000', '2560']);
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
      '3840',
      '--cursor-overlay',
      '--post-unlock-delay-ms',
      '750',
    ]);

    const cache = new StaticFrameCache();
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
    expect(cache.resolve({ same: true })).toEqual({
      jpeg: 'FRAME1BASE64',
      cursor: cursor1,
    });
    const cursor2: RemoteDesktopCursor = { ...cursor1, x: 0.75, shape: 'pointer' };
    expect(cache.resolve({ same: true, cursor: cursor2 })).toEqual({
      jpeg: 'FRAME1BASE64',
      cursor: cursor2,
    });
  });
});
