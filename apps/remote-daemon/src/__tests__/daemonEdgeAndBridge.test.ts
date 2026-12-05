/**
 * 测试价值
 * - 生产入口与可观察结果：验证 RemoteDaemonServer + RemoteDaemonBridgeClient 的鉴权边界、
 *   Cindy Desktop 升级断连与重连期间远程桌面会话 0 中断存活、业务 RPC 返回 CINDY_APP_UPGRADING
 *   并在新版 Cindy 重连后自动恢复，以及新版 Cindy 暂存远程守护进程升级时受活跃远桌阻断直至空闲再升级。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（升级 Cindy 不断远程桌面；远程桌面无人连着再升级）。
 * - 现有覆盖缺口：端到端桥接路由与双侧独立升级生命周期此前无测试覆盖。
 * - 最小失败输入：Desktop 调用 prepareForAppUpgrade 后断开连接，若守护进程停止远桌则心跳/输入失败。
 * - tier：unit（本地 loopback 0 端口 + 内存假媒体，无真实等待，运行 < 1s）。
 */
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
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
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
    const tcp = { urls: ['turns:example.test:5349?transport=tcp'], username: 'test', credential: 'test' };
    const loadDesktopVideoIce = vi.fn(async (): Promise<DesktopVideoIceConfig> => ({
      kind: 'grouped', expiresAt: Date.now() + 600_000,
      groups: [{ region: 'example-tcp', iceServers: [tcp] }, { region: 'example-udp', iceServers: [udp, tcp] }],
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
    const negotiate = (iceRegion: string) => server.routeInboundInvoke('viewer', REMOTE_DESKTOP_CHANNEL, [
      { op: 'offer', lease, attemptId: 'attempt-1', sdp: 'v=0\r\n', iceRegion },
    ]);
    await expect(negotiate('example-udp')).resolves.toEqual({ sdp: 'answer-sdp' });
    expect(loadDesktopVideoIce).toHaveBeenCalledExactlyOnceWith('viewer');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual([udp]);
    await negotiate('example-tcp');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
    await negotiate('unknown');
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
    desktopV2 = new RemoteDaemonBridgeClient({
      rootDir, kind: 'host', appVersion: '2.0.0', onInvoke: async () => null,
    });
    await desktopV2.connect();
    await negotiate('example-udp');
    expect(loadDesktopVideoIce).toHaveBeenCalledTimes(3);
    expect(offer.mock.lastCall?.[0].iceServers).toEqual(desktopStunServers());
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
    // Unauthenticated /health must not leak instanceId or session activity.
    expect('instanceId' in healthJson).toBe(false);
    expect('activeRemoteDesktop' in healthJson).toBe(false);

    // Reject browser cross-origin / DNS-rebinding requests carrying Origin.
    const crossOriginHealth = await fetch(`${endpoint.url}/health`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(crossOriginHealth.status).toBe(403);

    const noAuth = await fetch(`${endpoint.url}/api/status`);
    expect(noAuth.status).toBe(401);
    const unauthenticatedStop = await fetch(`${endpoint.url}/api/remote-desktop/stop-lease`, { method: 'POST' });
    expect(unauthenticatedStop.status).toBe(401);

    // Multi-byte UTF-8 token of equal UTF-16 length must never throw RangeError / crash daemon.
    const utf8BadToken = await fetch(`${endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${'é'.repeat(daemon.token.length)}`,
        'x-cindy-daemon-instance': endpoint.instanceId,
      },
    });
    expect(utf8BadToken.status).toBe(401);

    // Missing x-cindy-daemon-instance header must fail closed even with valid Bearer token.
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

    // Non-allowlisted channels must be blocked before reaching upstream.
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

    // 1. Cindy Desktop v1.0.0 attaches as upstream.
    desktopV1 = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.0.0',
      onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.0.0', channel }),
    });
    const welcome1 = await desktopV1.connect();
    expect(welcome1.daemonVersion).toBe('0.1.0');
    expect(welcome1.activeRemoteDesktop).toBeNull();

    // 2. Remote viewer opens a live remote desktop session directly on the daemon.
    const started = (await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: 'disp-1', control: true },
    ])) as { lease: string; controlling: boolean };
    expect(started.lease).toBeTruthy();
    expect(started.controlling).toBe(true);

    // Ordinary business RPC routes to Cindy Desktop v1.0.0.
    const biz1 = await daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []);
    expect(biz1).toEqual({ handledBy: 'desktop-1.0.0', channel: 'maker:list-active' });

    // 3. User clicks "Upgrade Cindy" INSIDE the remote desktop!
    // Desktop notifies daemon and exits (simulating full Cindy.app quit & replace).
    desktopV1.prepareForAppUpgrade('1.1.0');
    // Flush WS message before closing socket.
    await new Promise((resolve) => setImmediate(resolve));
    desktopV1.disconnect();
    await new Promise((resolve) => setImmediate(resolve));

    // 4. WHILE CINDY DESKTOP IS COMPLETELY DOWN FOR UPGRADE:
    //    - Remote desktop heartbeat and mouse/keyboard input MUST keep working!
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

    //    - Business RPC returns clean transient CINDY_APP_UPGRADING without dropping remote desktop!
    await expect(
      daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []),
    ).rejects.toThrow(/CINDY_APP_UPGRADING|CINDY_UPSTREAM_DISCONNECTED/);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(true);

    // 5. Upgraded Cindy Desktop v1.1.0 starts up and attaches to the SAME running daemon!
    desktopV2 = new RemoteDaemonBridgeClient({
      rootDir: daemonRoot,
      kind: 'desktop',
      appVersion: '1.1.0',
      onInvoke: async (_src, channel) => ({ handledBy: 'desktop-1.1.0', channel }),
    });
    const welcome2 = await desktopV2.connect();
    expect(welcome2.activeRemoteDesktop?.lease).toBe(started.lease);
    expect(welcome2.activeRemoteDesktop?.peer).toBe('viewer-mac');

    // Business RPC seamlessly resumes on Cindy Desktop v1.1.0!
    const biz2 = await daemon.routeInboundInvoke('viewer-mac', 'maker:list-active', []);
    expect(biz2).toEqual({ handledBy: 'desktop-1.1.0', channel: 'maker:list-active' });

    // 6. Desktop v1.1.0 also carries a newer Remote Daemon v0.2.0 and stages it ->
    //    MUST stay deferred while the remote desktop viewer is still connected!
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

    // 7. Viewer finally disconnects from remote desktop.
    await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'stop', lease: started.lease },
    ]);
    expect(daemon.remoteDesktop.hasActiveSession()).toBe(false);

    // Still within 60s grace period -> no restart yet.
    const duringGrace = await daemon.upgradeController.tryApplyIfIdle();
    expect(duringGrace.applied).toBe(false);
    expect(duringGrace.reasons).toEqual(['disconnect-grace-period']);

    // Once grace window elapses -> daemon applies v0.2.0 cleanly!
    clock += 61_000;
    const afterGrace = await daemon.upgradeController.tryApplyIfIdle();
    expect(afterGrace.applied).toBe(true);
    expect(daemonRestarts).toEqual(['0.2.0']);
  });
  it('rejects an oversized push at the bridge and keeps delivering later pushes (#15119)', async () => {
    // Codex review c6973ad: forwarding an oversized push used to cross the bridge
    // and throw inside the daemon's synchronous listener. Verify the producer's
    // synchronous rejection runs first and the bridge still carries ordinary frames.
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
    // A daemon-side PAYLOAD_TOO_LARGE used to escape the socket listener as an
    // uncaught exception, terminating unrelated remote-desktop sessions. The next
    // frame on the same upstream must still be handled.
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
});
