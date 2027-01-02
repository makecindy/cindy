import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  MAX_FRAME_BYTES,
  desktopStunServers,
  REMOTE_DESKTOP_CHANNEL,
  type DesktopInput,
  type DesktopVideoIceConfig,
} from '@cindy/device-link';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { discoverRemoteDaemon, RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { computeDirectorySha256 } from '../upgrade/versionedStore.js';
import { NativeMediaClient } from '../media/nativeMediaClient.js';
import { REMOTE_DAEMON_LOAD_VIDEO_ICE } from '../protocol.js';
import type { PlatformDesktopAdapter } from '../remoteDesktopService.js';

const mediaEvents = vi.hoisted(() => ({ stopped: undefined as ((lease: string, reason: string) => void) | undefined }));

vi.mock('../media/nativeMediaClient.js', async (importOriginal) => {
  const media = await importOriginal<typeof import('../media/nativeMediaClient.js')>();
  return {
    ...media,
    NativeMediaClient: class extends media.NativeMediaClient {
      constructor(options: ConstructorParameters<typeof media.NativeMediaClient>[0]) {
        super(options);
        mediaEvents.stopped = options?.callbacks?.onStopped;
      }
    },
  };
});

describe('RemoteDaemonServer + RemoteDaemonBridgeClient upgrade continuity', () => {
  let tmpRoot = '';
  let daemon: RemoteDaemonServer | null = null;
  let desktopV1: RemoteDaemonBridgeClient | null = null;
  let desktopV2: RemoteDaemonBridgeClient | null = null;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-bridge-'));
  });

  afterEach(async () => {
    desktopV1?.disconnect();
    desktopV2?.disconnect();
    if (daemon) await daemon.close();
    desktopV1 = null;
    desktopV2 = null;
    daemon = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it.each(['1.0.0', '1.0.0.rabcdef012345'])('binds a macOS supervisor restart of release %s to the attached desktop, its parent process and the idle window', async (version) => {
    const rootDir = path.join(tmpRoot, 'mac-standby');
    const server = new RemoteDaemonServer({
      rootDir, version, disconnectGraceMs: 0,
      adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => false },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();
    const { endpoint, token } = (await discoverRemoteDaemon(rootDir))!;
    const url = endpoint.url + '/api/remote-desktop/prepare-mac-standby';
    expect((await fetch(url, { method: 'POST' })).status).toBe(401);
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', desktopStandby: true, appVersion: '1.0.0', onInvoke: async () => null,
    });
    await desktopV1.connect();
    expect(desktopV1.matchesDesktopVersion).toBe(true);
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-daemon-instance': endpoint.instanceId };
    expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ supervisorPid: process.ppid }) })).status).toBe(403);
    expect(await desktopV1.prepareMacStandby(process.pid)).toBe(false);
    const active = vi.spyOn(server.remoteDesktop, 'hasActiveSession').mockReturnValue(true);
    expect(await desktopV1.prepareMacStandby(process.ppid)).toBe(false);
    active.mockReturnValue(false);
    expect(await desktopV1.prepareMacStandby(process.ppid)).toBe(process.platform === 'darwin');
    if (process.platform === 'darwin') {
      await expect(server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [{ op: 'start' }])).rejects.toThrow('DESKTOP_BUSY');
    }
  });

  it('keeps video diagnostics local, authenticated and bound to the current lease', async () => {
    const rootDir = path.join(tmpRoot, 'local-video');
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform, listDisplays: async () => [], canControl: async () => false,
    } });
    daemon = server;
    await server.start();
    const { endpoint, token } = (await discoverRemoteDaemon(rootDir))!;
    const url = endpoint.url + '/api/remote-desktop/video-stats';
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-daemon-instance': endpoint.instanceId };
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { ...headers, origin: 'https://example.invalid' } })).status).toBe(403);
    const stats = vi.spyOn(server.remoteDesktop.media, 'videoStats');
    expect(await (await fetch(url, { headers })).json()).toBeNull();
    expect(stats).not.toHaveBeenCalled();
    const active = { lease: 'old', peer: 'viewer', displayId: '1', controlling: true, connectedAt: 1 };
    const current = vi.spyOn(server.remoteDesktop, 'getActiveSummary').mockReturnValue(active);
    const sample = { pid: 17, stream: 'stream', hd60: true, directUhdFrames: 55, otherFrames: 0 };
    stats.mockResolvedValue(sample);
    expect(await (await fetch(url, { headers })).json()).toEqual(sample);
    stats.mockImplementationOnce(async () => {
      current.mockReturnValue({ ...active, lease: 'new' });
      return sample;
    });
    expect(await (await fetch(url, { headers })).json()).toBeNull();
    expect(stats).toHaveBeenLastCalledWith('old');
  });

  it('uses the authorized offer peer and region over the local bridge, and falls back to STUN', async () => {
    const rootDir = path.join(tmpRoot, 'offer-ice');
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform,
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
    daemon = server;
    await server.start();
    const offer = vi.spyOn(NativeMediaClient.prototype, 'offer').mockResolvedValue('answer-sdp');
    const udp = { urls: ['turn:example.test:3478?transport=udp'], username: 'test', credential: 'test' };
    const stun = { urls: ['stun:example.test:3478'] };
    const tcp = { urls: ['turns:example.test:5349?transport=tcp'], username: 'test', credential: 'test' };
    const mixed = {
      urls: ['stun:example.test:3478', 'turns:example.test:5349?transport=tcp'],
      username: 'test',
      credential: 'test',
    };
    const loadDesktopVideoIce = vi.fn(async (): Promise<DesktopVideoIceConfig> => ({
      kind: 'grouped', expiresAt: Date.now() + 600_000,
      groups: [
        { region: 'example-mixed', iceServers: [mixed], iceTransportPolicy: 'all' },
        { region: 'example-turns', iceServers: [tcp], iceTransportPolicy: 'all' },
        { region: 'example-udp', iceServers: [udp], iceTransportPolicy: 'all' },
      ],
    }));
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null, loadDesktopVideoIce,
    });
    await desktopV1.connect();
    await expect(server.routeInboundInvoke('viewer', REMOTE_DAEMON_LOAD_VIDEO_ICE, []))
      .rejects.toThrow('REMOTE_INVOKE_CHANNEL_FORBIDDEN');
    const { lease } = await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1' },
    ]) as { lease: string };
    await expect(server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }]))
      .resolves.toMatchObject({ iceRegion: true, iceTransportPolicy: true });
    const negotiate = (iceRegion: string, iceRoute?: string) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease, attemptId: 'attempt-1', sdp: 'v=0\r\n', iceRegion, iceRoute },
    ]);
    await expect(negotiate('example-mixed')).resolves.toEqual({ sdp: 'answer-sdp' });
    expect(loadDesktopVideoIce).toHaveBeenCalledExactlyOnceWith('viewer');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([mixed]);
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(false);
    await negotiate('example-mixed', 'relay');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([mixed]);
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(true);
    await negotiate('example-turns', 'relay');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([tcp]);
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(true);
    await negotiate('example-udp');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([udp]);
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(false);
    await negotiate('example-udp', 'relay');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([udp]);
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(true);
    await negotiate('example-mixed', 'direct');
    expect(loadDesktopVideoIce).toHaveBeenCalledTimes(5);
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(false);
    await negotiate('unknown');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
    expect(offer.mock.lastCall?.[0].relayOnly).toBe(false);
    loadDesktopVideoIce.mockImplementationOnce(async () => ({ kind: 'stun' }));
    await expect(negotiate('example-mixed', 'relay')).rejects.toThrow('DESKTOP_RELAY_UNAVAILABLE');
    loadDesktopVideoIce.mockImplementationOnce(async () => ({
      kind: 'flat', expiresAt: Date.now() + 600_000, iceServers: [], iceTransportPolicy: 'all',
    }));
    await expect(negotiate('example-mixed', 'relay')).rejects.toThrow('DESKTOP_RELAY_UNAVAILABLE');
    loadDesktopVideoIce.mockImplementationOnce(async () => ({
      kind: 'flat', expiresAt: Date.now() + 600_000, iceServers: [stun], iceTransportPolicy: 'all',
    }));
    await expect(negotiate('example-mixed', 'relay')).rejects.toThrow('DESKTOP_RELAY_UNAVAILABLE');
    desktopV2 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'host', appVersion: '2.0.0', onInvoke: async () => null,
    });
    await desktopV2.connect();
    await negotiate('example-udp');
    expect(loadDesktopVideoIce).toHaveBeenCalledTimes(9);
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
    await expect(negotiate('example-udp', 'relay')).rejects.toThrow('DESKTOP_RELAY_UNAVAILABLE');
  });

  it('acknowledges only a confirmed retirement of the requested video attempt and keeps the lease', async () => {
    const server = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'retire-ice'),
      adapter: {
        platform: process.platform,
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();
    const invoke = (request: object) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [request]);
    const { lease } = await invoke({ op: 'start', displayId: '1' }) as { lease: string };
    const offer = (attemptId: string) => invoke({ op: 'offer', lease, attemptId, sdp: 'v=0\r\n' });
    const retire = (attemptId: string) =>
      invoke({ op: 'ice', lease, attemptId, candidates: [], after: 0, retire: true });
    vi.spyOn(NativeMediaClient.prototype, 'offer').mockResolvedValue('answer-sdp');
    const ice = vi.spyOn(NativeMediaClient.prototype, 'ice');
    const close = vi.spyOn(NativeMediaClient.prototype, 'retire')
      .mockImplementationOnce(async (_, check) => {
        check();
        throw new Error('DESKTOP_VIDEO_TIMEOUT');
      });
    const ping = vi.spyOn(NativeMediaClient.prototype, 'ping').mockImplementationOnce(async () => {
      mediaEvents.stopped?.(lease, 'command-stop');
      return 'pong';
    });
    await offer('timed-out');
    await expect(retire('timed-out')).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
    await expect(offer('primary')).resolves.toEqual({ sdp: 'answer-sdp' });
    expect(ping).toHaveBeenCalledOnce();
    const entered = new EventEmitter();
    const started = once(entered, 'closing');
    close.mockImplementationOnce(async (target, check) => {
      check();
      expect(target).toBe(lease);
      await new Promise<void>((resolve) => entered.emit('closing', resolve));
      mediaEvents.stopped?.(target, 'command-stop');
    });
    const pending = retire('primary');
    const [complete] = await started;
    await expect(offer('too-early')).rejects.toThrow('DESKTOP_VIDEO_BUSY');
    complete();
    await expect(pending).resolves.toEqual({ attemptId: 'primary', next: 0, candidates: [], complete: true });
    await expect(offer('backup')).resolves.toEqual({ sdp: 'answer-sdp' });
    await expect(retire('primary')).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
    mediaEvents.stopped?.(lease, 'ice-failed');
    await expect(retire('backup')).resolves.toEqual({ attemptId: 'backup', next: 0, candidates: [], complete: true });
    expect(ice).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
    expect(ping).toHaveBeenCalledOnce();
    expect(server.getStatus().activeRemoteDesktop?.lease).toBe(lease);
  });

  it('keeps slow channel and action replies alive after the ordinary bridge timeout (#15119)', async () => {
    const rootDir = path.join(tmpRoot, 'invoke-budget');
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => false,
    } });
    daemon = server;
    await server.start();
    const upstream = new EventEmitter();
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', appVersion: '1.0.0',
      onInvoke: (_src, channel) => new Promise((resolve) => upstream.emit('invoke', channel, resolve)),
    });
    await desktopV1.connect();

    const forward = async (channel: string, args: unknown[] = []) => {
      const received = once(upstream, 'invoke');
      const outcome = server.routeInboundInvoke('controller', channel, args).then(
        (value) => ({ value }), (error: Error) => ({ error: error.message }),
      );
      const [receivedChannel, reply] = await received as [string, (value: unknown) => void];
      expect(receivedChannel).toBe(channel);
      return { outcome, reply };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ordinary = await forward('maker:list-active');
      const slowChannel = await forward('worktree:create');
      const slowAction = await forward('sidebar-settings:set-project-info', [{ create: true, repositoryUrl: 'https://example.invalid/test.git' }]);
      const mobileSchedule = await forward('maker:schedule:list');
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(ordinary.outcome).resolves.toEqual({ error: 'UPSTREAM_INVOKE_TIMEOUT' });
      ordinary.reply('late reply');
      slowChannel.reply('worktree ready');
      slowAction.reply('project ready');
      mobileSchedule.reply('schedule ready');
      await expect(slowChannel.outcome).resolves.toEqual({ value: 'worktree ready' });
      await expect(slowAction.outcome).resolves.toEqual({ value: 'project ready' });
      await expect(mobileSchedule.outcome).resolves.toEqual({ value: 'schedule ready' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects non-loopback bind hosts and unauthorized local API requests', async () => {
    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    };
    expect(
      () =>
        new RemoteDaemonServer({
          rootDir: path.join(tmpRoot, 'bad-host'),
          host: '0.0.0.0',
          adapter,
        }),
    ).toThrow(/REMOTE_DAEMON_NON_LOOPBACK_FORBIDDEN/);

    daemon = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'auth-daemon'),
      adapter,
    });
    const endpoint = await daemon.start();

    const healthRes = await fetch(`${endpoint.url}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect('instanceId' in healthJson).toBe(false);
    expect('activeRemoteDesktop' in healthJson).toBe(false);

    const crossOriginHealth = await fetch(`${endpoint.url}/health`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(crossOriginHealth.status).toBe(403);

    const noAuth = await fetch(`${endpoint.url}/api/status`);
    expect(noAuth.status).toBe(401);
    const unauthenticatedStop = await fetch(`${endpoint.url}/api/remote-desktop/stop-lease`, { method: 'POST' });
    expect(unauthenticatedStop.status).toBe(401);

    const utf8BadToken = await fetch(`${endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${'é'.repeat(daemon.token.length)}`,
        'x-cindy-daemon-instance': endpoint.instanceId,
      },
    });
    expect(utf8BadToken.status).toBe(401);

    const missingInstance = await fetch(`${endpoint.url}/api/status`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(missingInstance.status).toBe(401);

    const badInstance = await fetch(`${endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'x-cindy-daemon-instance': 'wrong-instance',
      },
    });
    expect(badInstance.status).toBe(401);

    await expect(
      daemon.routeInboundInvoke('viewer-mac', 'shell:open-path', ['/etc/passwd']),
    ).rejects.toThrow(/REMOTE_INVOKE_CHANNEL_FORBIDDEN/);

    const okRes = await fetch(`${endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'x-cindy-daemon-instance': endpoint.instanceId,
      },
    });
    expect(okRes.status).toBe(200);
  });

  it('local Disconnect stops only the named lease and blocks automatic viewer resume (#15119)', async () => {
    const rootDir = path.join(tmpRoot, 'stop-lease');
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform,
      listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
      canControl: async () => true,
    } });
    server.updateSettings({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] });
    daemon = server;
    await server.start();
    desktopV1 = new RemoteDaemonBridgeClient({ rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null });
    await desktopV1.connect();

    const start = (extra = {}) => server.routeInboundInvoke('same-viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', ...extra },
    ]) as Promise<{ lease: string }>;
    const first = await start();
    const current = await start({ takeover: true });
    expect(current.lease).not.toBe(first.lease);
    await expect(desktopV1.stopRemoteDesktopLease(first.lease)).resolves.toBe(false);
    expect(server.getStatus().activeRemoteDesktop?.lease).toBe(current.lease);
    expect(mediaEvents.stopped).toBeTypeOf('function');
    mediaEvents.stopped?.(current.lease, 'ice-failed');
    desktopV1.disconnect();
    desktopV2 = new RemoteDaemonBridgeClient({ rootDir, kind: 'desktop', appVersion: '2.0.0', onInvoke: async () => null });
    await desktopV2.connect();
    const welcomeLease = desktopV2.currentRemoteDesktop?.lease;
    expect(welcomeLease).toBe(current.lease);
    await expect(desktopV2.stopRemoteDesktopLease(welcomeLease!)).resolves.toBe(true);
    expect(server.getStatus().activeRemoteDesktop).toBeNull();
    await expect(start({ resume: true })).rejects.toThrow('DESKTOP_STOPPED');
  });

  it('keeps the new display when the last capture acknowledges its stop during the replacement offer', async () => {
    const server = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'switch-before-stop-ack'),
      adapter: {
        platform: process.platform,
        listDisplays: async () => ['1', '2'].map(id => ({ id, name: id, width: 1280, height: 720 })),
        canControl: async () => true,
        switchInput: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();
    const invoke = (request: object) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [request]);
    const { lease } = await invoke({ op: 'start', displayId: '1', control: true }) as { lease: string };
    const stopped = Promise.withResolvers<void>();
    const stop = vi.spyOn(NativeMediaClient.prototype, 'stop').mockReturnValueOnce(stopped.promise).mockResolvedValue();
    vi.spyOn(NativeMediaClient.prototype, 'offer')
      .mockResolvedValueOnce('first')
      .mockImplementationOnce(async () => {
        mediaEvents.stopped?.(lease, 'command-stop');
        stopped.resolve();
        return 'second';
      });
    const offer = (attemptId: string) => invoke({ op: 'offer', lease, attemptId, sdp: 'v=0\r\n' });
    await expect(offer('first')).resolves.toEqual({ sdp: 'first' });
    await expect(invoke({ op: 'switchDisplay', lease, displayId: '2' })).resolves.toMatchObject({
      lease, controlling: true, display: { id: '2' },
    });
    expect(stop).toHaveBeenCalledWith(lease);
    await expect(offer('second')).resolves.toEqual({ sdp: 'second' });
    expect(stop).toHaveBeenCalledTimes(1);
    await invoke({ op: 'stop', lease });
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('stops the active session when macOS screen sharing is stopped by the user and allows starting sharing again', async () => {
    const server = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'capture-user-stop'),
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();
    const nativeOffer = vi.spyOn(NativeMediaClient.prototype, 'offer').mockResolvedValue('answer-sdp');

    const start = (extra = {}) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', ...extra },
    ]) as Promise<{ lease: string }>;
    const offer = (lease: string) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease, sdp: 'v=0\r\n' },
    ]);

    const first = await start();
    await expect(offer(first.lease)).resolves.toEqual({ sdp: 'answer-sdp' });
    expect(server.getStatus().activeRemoteDesktop?.lease).toBe(first.lease);

    mediaEvents.stopped?.(first.lease, 'capture-user-stopped');
    expect(server.getStatus().activeRemoteDesktop).toBeNull();
    await expect(offer(first.lease)).rejects.toThrow('DESKTOP_STOPPED');
    await expect(start({ resume: true })).rejects.toThrow('DESKTOP_STOPPED');

    const second = await start();
    expect(second.lease).not.toBe(first.lease);
    await expect(offer(second.lease)).resolves.toEqual({ sdp: 'answer-sdp' });
    expect(server.getStatus().activeRemoteDesktop?.lease).toBe(second.lease);
    expect(nativeOffer).toHaveBeenCalledTimes(2);
  });

  it('stops the replacement native stream when late capture-user-stopped arrives on the same lease', async () => {
    const server = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'user-stop-replacement-native-stop'),
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [
          { id: '1', name: 'Main', width: 1280, height: 720 },
          { id: '2', name: 'Side', width: 1280, height: 720 },
        ],
        canControl: async () => true,
        resolveVideoSource: async () => ({ kind: 'h264-command', executable: '/bin/sh', args: ['-c', 'exit 0'] }),
      },
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    });
    daemon = server;
    await server.start();
    const stop = vi.spyOn(NativeMediaClient.prototype, 'stop').mockResolvedValue();
    const entered = new EventEmitter();
    const inFlightReady = once(entered, 'offer');
    vi.spyOn(NativeMediaClient.prototype, 'offer')
      .mockResolvedValueOnce('answer-1')
      .mockResolvedValueOnce('answer-2')
      .mockImplementationOnce(() => new Promise((resolve) => entered.emit('offer', resolve)));

    const first = await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', multiDisplay: true },
    ]) as { lease: string };
    const second = await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '2', multiDisplay: true },
    ]) as { lease: string };
    await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease: first.lease, sdp: 'v=0\r\n' },
    ]);
    await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease: second.lease, sdp: 'v=0\r\n' },
    ]);

    const pendingReplacement = server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease: first.lease, sdp: 'v=0\r\n' },
    ]).catch((error: unknown) => error);
    const [finishReplacement] = await inFlightReady;

    mediaEvents.stopped?.(first.lease, 'capture-user-stopped');
    expect(server.getStatus().activeRemoteDesktop).toBeNull();
    expect(stop).toHaveBeenCalledWith(first.lease);
    expect(stop).toHaveBeenCalledWith(second.lease);

    const stopCountBeforeResolve = stop.mock.calls.length;
    finishReplacement('late-replacement-answer');
    expect(await pendingReplacement).toBeInstanceOf(Error);
    expect(stop.mock.calls.length).toBeGreaterThan(stopCountBeforeResolve);
    expect(stop).toHaveBeenLastCalledWith(first.lease);
  });

  it.each(['disconnect', 'revoke', 'takeover', 'media-stopped'] as const)(
    'does not restart capture when an obsolete native offer returns after %s', async (event) => {
      const startVideoPump = vi.fn<NonNullable<PlatformDesktopAdapter['startVideoPump']>>();
      const stopVideoPump = vi.fn();
      const server = new RemoteDaemonServer({ rootDir: path.join(tmpRoot, 'offer-retirement'), adapter: {
        platform: 'linux',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
        startVideoPump,
        stopVideoPump,
      }, initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] } });
      daemon = server;
      await server.start();
      const stop = vi.spyOn(NativeMediaClient.prototype, 'stop').mockResolvedValue();
      const { lease } = await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
        { op: 'start', displayId: '1' },
      ]) as { lease: string };
      const entered = new EventEmitter();
      const nativeReady = once(entered, 'offer');
      const nativeOffer = vi.spyOn(NativeMediaClient.prototype, 'offer').mockImplementationOnce(() =>
        new Promise((resolve) => entered.emit('offer', resolve)),
      ).mockResolvedValue('current-answer');
      const negotiate = (peer: string, currentLease: string) => server.routeInboundInvoke(peer, REMOTE_DESKTOP_CHANNEL, [
        { op: 'offer', lease: currentLease, sdp: 'v=0\r\n' },
      ]);
      const late = negotiate('viewer', lease).catch((error: unknown) => error);
      const [finishOffer] = await nativeReady;
      let replacement: string | undefined;
      if (event === 'disconnect') expect(server.remoteDesktop.stopLeaseByUser(lease)).toBe(true);
      if (event === 'revoke') server.updateSettings({ revokedControllers: ['viewer'] });
      if (event === 'media-stopped') {
        await expect(negotiate('viewer', lease)).rejects.toThrow('DESKTOP_VIDEO_BUSY');
        mediaEvents.stopped?.(lease, 'ice-failed');
      }
      if (event === 'takeover') {
        const next = await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
          { op: 'start', displayId: '1', takeover: true },
        ]) as { lease: string };
        replacement = next.lease;
        await expect(negotiate('viewer', replacement)).resolves.toEqual({ sdp: 'current-answer' });
      }
      const lastStop = stop.mock.calls.length;
      const lastPumpStop = stopVideoPump.mock.calls.length;
      finishOffer('late-answer');
      expect(await late).toBeInstanceOf(Error);
      expect(startVideoPump.mock.calls.map(([current]) => current.lease)).toEqual(replacement ? [replacement] : []);
      expect(stop.mock.calls).toHaveLength(lastStop);
      expect(stopVideoPump.mock.calls).toHaveLength(lastPumpStop);
      expect(nativeOffer).toHaveBeenCalledTimes(replacement ? 2 : 1);
      if (event === 'media-stopped') {
        await expect(negotiate('viewer', lease)).resolves.toEqual({ sdp: 'current-answer' });
        expect(startVideoPump.mock.lastCall?.[0].lease).toBe(lease);
      }
    },
  );

  it('waits for upstream work to finish and a full quiet period even after the caller times out', async () => {
    const rootDir = path.join(tmpRoot, 'business-upgrade');
    const upstream = new EventEmitter();
    let clock = 100_000;
    const resumed = vi.fn(async () => {
      await expect(server.routeInboundInvoke('controller', 'maker:list-active', [])).rejects.toThrow('CINDY_DAEMON_UPGRADING');
    });
    const server = new RemoteDaemonServer({
      rootDir,
      version: '0.1.0',
      adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => false },
      disconnectGraceMs: 60_000,
      now: () => clock,
      onRequestRestart: resumed,
    });
    daemon = server;
    await server.start();
    const onInvoke = vi.fn((_src, _channel, args: unknown[]) => {
      if (args[0] === 'held') return new Promise((resolve) => upstream.emit('held', resolve));
      return Promise.resolve('not held');
    });
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke,
      onUpgradeStateChanged: (upgrade) => {
        if (upgrade.blockReasons.includes('disconnect-grace-period')) upstream.emit('drained');
      },
    });
    await desktopV1.connect();
    const payload = path.join(tmpRoot, 'business-release');
    await fs.mkdir(payload);
    await fs.writeFile(path.join(payload, 'daemon.mjs'), '// upgrade payload');
    const sha256 = await computeDirectorySha256(payload);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const received = once(upstream, 'held');
      const result = server.routeInboundInvoke('controller', 'maker:list-active', ['held']).catch((error: Error) => error.message);
      const [reply] = await received as [(value: unknown) => void];
      const staged = await server.upgradeController.stageUpgrade({ version: '0.2.0', sourceDir: payload, sha256 });
      expect(staged.blockReasons).toContain('critical-remote-op-in-flight');
      clock += 30_000;
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(result).resolves.toBe('UPSTREAM_INVOKE_TIMEOUT');
      expect(server.upgradeController.evaluateBlockReasons()).toContain('critical-remote-op-in-flight');

      const drained = once(upstream, 'drained');
      reply('late result');
      await drained;
      clock += 59_999;
      await server.upgradeController.tryApplyIfIdle();
      expect(server.upgradeController.evaluateBlockReasons()).toEqual(['disconnect-grace-period']);
      expect(resumed).not.toHaveBeenCalled();
      clock += 1;
      await server.upgradeController.tryApplyIfIdle();
      expect(resumed).toHaveBeenCalledOnce();
      expect(onInvoke).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds the upgrade while a viewer starts and refuses a new lease once restart is committed', async () => {
    let finishDisplayProbe!: () => void;
    const displayProbe = new Promise<void>((resolve) => { finishDisplayProbe = resolve; });
    let displayProbeStarted!: () => void;
    const startedProbe = new Promise<void>((resolve) => { displayProbeStarted = resolve; });
    const displays = [{ id: '1', name: 'Main', width: 1280, height: 720 }];
    const request = { op: 'start', displayId: '1', control: false };
    const attemptsDuringRestart: string[] = [];
    const server = new RemoteDaemonServer({
      rootDir: path.join(tmpRoot, 'starting-daemon'),
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      disconnectGraceMs: 0,
      adapter: {
        platform: 'darwin',
        listDisplays: async () => {
          displayProbeStarted();
          await displayProbe;
          return displays;
        },
        canControl: async () => false,
      },
      onRequestRestart: async () => {
        finishDisplayProbe();
        try {
          await server.routeInboundInvoke('late-viewer', REMOTE_DESKTOP_CHANNEL, [request]);
          attemptsDuringRestart.push('admitted');
        } catch (error) {
          attemptsDuringRestart.push((error as Error).message);
        }
      },
    });
    daemon = server;
    await server.start();
    const payload = path.join(tmpRoot, 'race-release');
    await fs.mkdir(payload);
    await fs.writeFile(path.join(payload, 'daemon.mjs'), '// upgrade payload');
    const sha256 = await computeDirectorySha256(payload);

    const opening = server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [request]);
    await startedProbe;
    const staged = await server.upgradeController.stageUpgrade({ version: '0.2.0', sourceDir: payload, sha256 })
      .finally(finishDisplayProbe);
    const lease = await opening as { lease: string };
    expect(staged.status).toBe('staged-waiting-idle');
    expect(staged.blockReasons).toContain('critical-remote-op-in-flight');
    expect(attemptsDuringRestart).toEqual([]);

    await server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [{ op: 'stop', lease: lease.lease }]);
    await server.upgradeController.waitForPendingApply();
    expect(attemptsDuringRestart).toEqual(['DESKTOP_BUSY']);
    expect(server.remoteDesktop.hasActiveSession()).toBe(false);
  });

  it('keeps remote desktop 100% live while Cindy Desktop upgrades, and defers daemon upgrade until viewer disconnects', async () => {
    const receivedInputs: DesktopInput[] = [];
    const daemonRestarts: string[] = [];
    let clock = 2_000_000;

    const adapter: PlatformDesktopAdapter = {
      platform: 'darwin',
      listDisplays: async () => [{ id: 'disp-1', name: 'Studio Display', width: 1920, height: 1080 }],
      canControl: async () => true,
      injectInput: (events) => {
        receivedInputs.push(...events);
      },
    };

    const daemonRoot = path.join(tmpRoot, 'daemon');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      disconnectGraceMs: 60_000,
      now: () => clock,
      adapter,
      onRequestRestart: (targetVersion) => {
        daemonRestarts.push(targetVersion);
      },
    });
    await daemon.start();

    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.0.0',
      onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.0.0', channel }),
    });
    const welcome1 = await desktopV1.connect();
    expect(welcome1.daemonVersion).toBe('0.1.0');
    expect(welcome1.activeRemoteDesktop).toBeNull();

    const started = (await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: 'disp-1', control: true },
    ])) as { lease: string; controlling: boolean };
    expect(started.lease).toBeTruthy();
    expect(started.controlling).toBe(true);

    const biz1 = await daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []);
    expect(biz1).toEqual({ handledBy: 'desktop-1.0.0', channel: 'maker:list-active' });

    desktopV1.prepareForAppUpgrade('1.1.0');
    await new Promise((resolve) => setImmediate(resolve));
    desktopV1.disconnect();
    await new Promise((resolve) => setImmediate(resolve));

    const hbDuringUpgrade = (await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'heartbeat', lease: started.lease },
    ])) as { controlling: boolean };
    expect(hbDuringUpgrade.controlling).toBe(true);

    await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      {
        op: 'input',
        lease: started.lease,
        sequence: 1,
        events: [{ kind: 'move', x: 0.4, y: 0.6 }],
      },
    ]);
    expect(receivedInputs).toEqual([{ kind: 'move', x: 0.4, y: 0.6 }]);

    await expect(
      daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []),
    ).rejects.toThrow(/CINDY_APP_UPGRADING|CINDY_UPSTREAM_DISCONNECTED/);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);

    desktopV2 = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.1.0',
      onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.1.0', channel }),
    });
    const welcome2 = await desktopV2.connect();
    expect(welcome2.activeRemoteDesktop?.lease).toBe(started.lease);
    expect(welcome2.activeRemoteDesktop?.peer).toBe('viewer-mac');

    const biz2 = await daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []);
    expect(biz2).toEqual({ handledBy: 'desktop-1.1.0', channel: 'maker:list-active' });

    const v2Payload = path.join(tmpRoot, 'daemon-v0.2.0');
    await fs.mkdir(v2Payload, { recursive: true });
    await fs.writeFile(path.join(v2Payload, 'daemon.mjs'), '// v0.2.0\n', 'utf8');
    const sha256 = await computeDirectorySha256(v2Payload);

    const stageSnap = await desktopV2.stageDaemonUpgrade({
      version: '0.2.0',
      sourceDir: v2Payload,
      sha256,
    });
    expect(stageSnap.status).toBe('staged-waiting-idle');
    expect(stageSnap.blockReasons).toEqual(['remote-desktop-active']);
    expect(daemonRestarts).toHaveLength(0);

    await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'stop', lease: started.lease },
    ]);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(false);

    const duringGrace = await daemon.upgradeController.tryApplyIfIdle();
    expect(duringGrace.applied).toBe(false);
    expect(duringGrace.reasons).toEqual(['disconnect-grace-period']);

    clock += 61_000;
    const afterGrace = await daemon.upgradeController.tryApplyIfIdle();
    expect(afterGrace.applied).toBe(true);
    expect(daemonRestarts).toEqual(['0.2.0']);
  });
  it('rejects an oversized push at the bridge and keeps delivering later pushes (#15119)', async () => {
    const rootDir = path.join(tmpRoot, 'oversized-push');
    const delivered: Array<{ target: string; channel: string; payload: unknown }> = [];
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => false,
    }, onPushToRemote: (target, channel, payload) => delivered.push({ target, channel, payload }) });
    daemon = server;
    await server.start();
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null,
    });
    await desktopV1.connect();

    let rejected: unknown;
    try {
      desktopV1.sendPush('viewer', 'maker:event', { blob: 'x'.repeat(MAX_FRAME_BYTES) });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(DeviceLinkError);
    expect((rejected as DeviceLinkError).code).toBe('PAYLOAD_TOO_LARGE');
    expect(delivered).toEqual([]);

    desktopV1.sendPush('viewer', 'maker:event', { ok: true });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered).toEqual([{ target: 'viewer', channel: 'maker:event', payload: { ok: true } }]);
  });

  it('contains an edge push failure instead of killing the daemon (#15119)', async () => {
    const rootDir = path.join(tmpRoot, 'push-failure');
    const received: string[] = [];
    let resolveSecond!: () => void;
    const deliveredTwice = new Promise<void>((resolve) => { resolveSecond = resolve; });
    const server = new RemoteDaemonServer({ rootDir, adapter: {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => false,
    }, onPushToRemote: (_target, channel) => {
      received.push(channel);
      if (received.length === 1) throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'too large');
      if (received.length === 2) resolveSecond();
    } });
    daemon = server;
    await server.start();
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'desktop', appVersion: '1.0.0', onInvoke: async () => null,
    });
    await desktopV1.connect();

    desktopV1.sendPush('viewer', 'first:channel', { ok: true });
    desktopV1.sendPush('viewer', 'second:channel', { ok: true });
    await deliveredTwice;
    expect(received).toEqual(['first:channel', 'second:channel']);
  });

  it('expires stuck upstreamUpgrading after grace window and reconciles capabilities back to disconnected', async () => {
    const rootDir = path.join(tmpRoot, 'stuck-upgrade-grace');
    let clock = 5_000_000;
    const reconciled: string[][] = [];
    const server = new RemoteDaemonServer({
      rootDir,
      now: () => clock,
      upstreamUpgradeGraceMs: 180_000,
      adapter: {
        platform: process.platform,
        listDisplays: async () => [],
        canControl: async () => false,
      },
    });
    server.attachEdgeManager({
      setStandby: () => {},
      dispose: () => {},
      reconcileUpstreamCapabilities: (caps: string[]) => { reconciled.push([...caps]); },
    } as never);
    daemon = server;
    await server.start();

    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir,
      kind: 'desktop',
      appVersion: '1.0.0',
      capabilities: ['cap-a'],
      onInvoke: async () => ({ ok: true }),
    });
    await desktopV1.connect();
    reconciled.length = 0;

    desktopV1.prepareForAppUpgrade('1.1.0');
    await vi.waitFor(() => expect(server.getStatus().upstream.upgrading).toBe(true));
    desktopV1.disconnect();
    await vi.waitFor(() => expect(server.getStatus().upstream.attached).toBe(false));
    expect(server.getStatus().upstream.upgrading).toBe(true);
    expect(reconciled).toEqual([]);
    await expect(
      server.routeInboundInvoke('viewer-mac', 'sidebar-settings:get-project-aliases', []),
    ).rejects.toThrow('CINDY_APP_UPGRADING');

    clock += 180_000;
    await expect(
      server.routeInboundInvoke('viewer-mac', 'sidebar-settings:get-project-aliases', []),
    ).rejects.toThrow('CINDY_UPSTREAM_DISCONNECTED');
    expect(server.getStatus().upstream.upgrading).toBe(false);
    expect(reconciled).toEqual([[]]);

    desktopV2 = new RemoteDaemonBridgeClient({
      rootDir,
      kind: 'desktop',
      appVersion: '1.1.0',
      capabilities: ['cap-b'],
      onInvoke: async () => ({ ok: true }),
    });
    await desktopV2.connect();
    desktopV2.prepareForAppUpgrade('1.2.0');
    await vi.waitFor(() => expect(server.getStatus().upstream.upgrading).toBe(true));
    expect(server.getUpstreamCapabilities()).toEqual([]);

    clock += 180_000;
    expect(server.getStatus().upstream.upgrading).toBe(false);
    expect(server.getUpstreamCapabilities()).toEqual(['cap-b']);

    desktopV2.prepareForAppUpgrade('1.3.0');
    await vi.waitFor(() => expect(server.getStatus().upstream.upgrading).toBe(true));
    await server.close();
    daemon = null;
    expect(server.getStatus().upstream.upgrading).toBe(false);
    expect(reconciled).toEqual([[], ['cap-b']]);
  });
});
